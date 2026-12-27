// SPDX-License-Identifier: AGPL-3.0-only
//! P20.06 acceptance against a scripted IMAP server: the user's work during a listing, between its pages and during an
//! IDLE (docs/development/live-mvp/p20-trust.md, ADR-0032).
//!
//! * One long first listing gives the command connection away between two chunks: an action that starts meanwhile
//!   reaches the server before the listing ends, on the same connection, and the listing stays complete.
//! * What the adapter changed since the listing is corrected in the pages not served yet: a message moved away is gone,
//!   a flag is as written. Pages already served do not shift.
//! * The opposite action afterwards still reaches the server.
//! * The same holds for a delta page that was read before the action.
//! * A flag another client changed since the last sync is unknown here: the action writes the wanted state anyway.
//! * While the folder listing fails, the stored special uses stand in for it.
//! * A wait for a notice that is kept while user work runs leaves its connection usable: no second login, and a later
//!   notice still arrives. Its first open is a notice itself: what changed before it is never announced.
//! * P20.13 (ADR-0033): a refused password is presented once by one adapter, whatever connection asks next, and the wait
//!   for a notice reports the refusal instead of sleeping.
//! * P20.31: a connection the server closed while it was idle is reported as lost, with its code, whether the server said
//!   goodbye or not; the check before a draft save finds it with one `NOOP` and nothing is appended to it.
//! * P20 review r2: a delete that lost its connection between the copy and the removal (no `MOVE`) is finished when it is
//!   asked for again; Trash gets no second copy, and only an identical message there counts as the first one.

mod support;

use std::sync::Arc;
use std::time::Duration;

use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use provider_core::{
    AccountRef, ProviderAction, ProviderAdapter, ProviderCommand, ProviderErrorKind, ProviderKey,
    ProviderRef, RemoteChange, RemoteMessage,
};
use provider_imap::{
    AdapterConfig, Credentials, ImapAdapter, ImapServer, Login, LoginSource, Security, SpecialUse,
};
use support::{
    IdleMode, Loopback, Script, ScriptFolder, Server, ServerTls, TestCert, loopback_guard, start,
    test_cert,
};

const HOST: &str = "mail.example.test";

fn account() -> AccountRef {
    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct: MailboxAccountId = "01900000-0000-7000-8000-0000000000a1".parse().unwrap();
    AccountRef::new(org, acct)
}

fn inbox_id() -> FolderId {
    "01900000-0000-7000-8000-000000001000".parse().unwrap()
}

struct TestLogin;

impl LoginSource for TestLogin {
    async fn login(&self) -> Result<Login, provider_core::ProviderError> {
        Ok(Login::Password(Credentials::password(
            "alice@example.test",
            "correct horse",
        )))
    }
}

/// INBOX (the only mapped folder) holds `uids`, all read and unflagged; an Archive folder exists.
fn script(uids: Vec<u32>) -> Script {
    let select = "* 1 EXISTS\r\n* OK [UIDVALIDITY 9] ok\r\n";
    let mut script = Script::new(ServerTls::Implicit, "IMAP4rev1 UIDPLUS MOVE IDLE")
        .reply(
            "LIST",
            "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n\
             * LIST (\\HasNoChildren \\Archive) \"/\" \"Archive\"\r\n",
            "OK LIST completed",
        )
        .reply("SELECT", select, "OK [READ-WRITE] SELECT completed")
        .reply("UID STORE", "", "OK STORE completed")
        .reply("UID MOVE", "", "OK MOVE completed");
    script.folder = Some(ScriptFolder {
        uids,
        ..ScriptFolder::default()
    });
    script
}

async fn adapter(
    srv: &Server,
    cert: &TestCert,
    page_size: usize,
) -> ImapAdapter<Loopback, TestLogin> {
    let mut config = AdapterConfig::new(
        ImapServer {
            host: HOST.into(),
            port: srv.port,
            security: Security::ImplicitTls,
        },
        None,
    );
    config.trust = cert.trust();
    config.page_size = page_size;
    let adapter = ImapAdapter::new(account(), Arc::new(loopback_guard()), config, TestLogin);
    adapter
        .list_folders(&account())
        .await
        .expect("list folders");
    adapter.use_folder_map([("INBOX", inbox_id())]);
    adapter
}

fn uid(m: &RemoteMessage) -> u32 {
    let ProviderKey::Imap(key) = &m.key else {
        panic!("not an IMAP key: {:?}", m.key)
    };
    key.uid.get()
}

/// The key of the INBOX message `n`.
fn message_key(n: u32) -> ProviderKey {
    ProviderKey::Imap(domain::provider::ImapKey {
        account: account().account(),
        folder: inbox_id(),
        uidvalidity: 9.try_into().unwrap(),
        uid: n.try_into().unwrap(),
        gm_msgid: None,
    })
}

/// Applies `action` to the INBOX message `n`.
async fn act(adapter: &ImapAdapter<Loopback, TestLogin>, n: u32, action: ProviderAction) {
    let op: OperationId = "01900000-0000-7000-8000-0000000000c1".parse().unwrap();
    let command = ProviderCommand::new(op, ProviderRef::new(account(), message_key(n)), action);
    let done = adapter.apply(&command).await.expect("apply");
    assert!(done.applied, "{action:?} on {n}");
}

/// The command lines without their tags.
fn commands(srv: &Server) -> Vec<String> {
    srv.commands()
        .into_iter()
        .map(|(_, l)| l.split_once(' ').map_or(l.clone(), |(_, r)| r.to_owned()))
        .collect()
}

async fn until(srv: &Server, what: &str, prefix: &str) {
    until_count(srv, what, prefix, 1).await;
}

async fn until_count(srv: &Server, what: &str, prefix: &str, n: usize) {
    for _ in 0..1_000 {
        if commands(srv)
            .iter()
            .filter(|c| c.starts_with(prefix))
            .count()
            >= n
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("never happened: {what}");
}

#[tokio::test]
async fn user_work_runs_between_the_chunks_of_one_listing() {
    let cert = test_cert(&[HOST]);
    let mut script = script((1..=2_500).collect());
    // Each chunk of 500 answers takes about 50 ms.
    script.pace = Some((100, Duration::from_millis(10)));
    let srv = start(script, &cert).await;
    let adapter = adapter(&srv, &cert, 10_000).await;
    let user = async {
        // The first chunk is on its way: it says that 3 is in INBOX and that 4 has no flag.
        until(&srv, "the first chunk is asked", "UID FETCH 1:500 ").await;
        act(&adapter, 3, ProviderAction::Archive).await;
        act(&adapter, 4, ProviderAction::SetFlagged(true)).await;
    };
    let account = account();
    let (page, ()) = tokio::join!(adapter.bootstrap(&account, None), user);
    let page = page.expect("snapshot");

    // The listing is complete and says what the user did meanwhile.
    let expected: Vec<u32> = (1..=2_500).filter(|u| *u != 3).collect();
    assert_eq!(page.messages.iter().map(uid).collect::<Vec<_>>(), expected);
    let flagged: Vec<u32> = page
        .messages
        .iter()
        .filter(|m| m.flags.flagged)
        .map(uid)
        .collect();
    assert_eq!(flagged, [4]);
    assert!(
        page.messages
            .iter()
            .all(|m| m.flags.seen && m.size == 100 && m.headers.message_id.is_some())
    );

    // Both actions went out between two chunks of the listing, on the one connection.
    let cmds = commands(&srv);
    let at = |prefix: &str| {
        cmds.iter()
            .position(|c| c.starts_with(prefix))
            .unwrap_or_else(|| panic!("{prefix}: {cmds:?}"))
    };
    let last_flags = at("UID FETCH 2001:2500 (UID FLAGS");
    assert!(at("UID MOVE 3 ") < last_flags, "{cmds:?}");
    assert!(at("UID STORE 4 ") < last_flags, "{cmds:?}");
    assert_eq!(srv.accepted(), 1);

    // The opposite action reaches the server too.
    act(&adapter, 4, ProviderAction::SetFlagged(false)).await;
    assert_eq!(
        commands(&srv).last().map(String::as_str),
        Some("UID STORE 4 -FLAGS.SILENT (\\Flagged)")
    );
}

#[tokio::test]
async fn pages_not_served_yet_say_what_the_user_did_since_the_listing() {
    let cert = test_cert(&[HOST]);
    let srv = start(script((1..=7).collect()), &cert).await;
    let adapter = adapter(&srv, &cert, 2).await;
    let mut page = adapter.bootstrap(&account(), None).await.expect("page 1");
    assert_eq!(page.messages.iter().map(uid).collect::<Vec<_>>(), [1, 2]);
    // One message of a served page, two of later ones.
    act(&adapter, 1, ProviderAction::Archive).await;
    act(&adapter, 4, ProviderAction::Archive).await;
    act(&adapter, 5, ProviderAction::SetSeen(false)).await;
    let mut rest = Vec::new();
    while let Some(next) = page.next_page.take() {
        page = adapter
            .bootstrap(&account(), Some(next))
            .await
            .expect("next page");
        rest.extend(page.messages.iter().map(|m| (uid(m), m.flags.seen)));
    }
    assert_eq!(rest, [(3, true), (5, false), (6, true), (7, true)]);
    assert!(page.delta_cursor.is_some());
    // The adapter still knows the moved ones, so the next delta reports them as vanished.
    let known: Vec<u32> = adapter
        .known_uids(inbox_id())
        .into_iter()
        .map(|u| u.get())
        .collect();
    assert_eq!(known, [1, 2, 3, 4, 5, 6, 7]);
}

#[tokio::test]
async fn a_delta_page_read_before_the_action_does_not_undo_it() {
    let cert = test_cert(&[HOST]);
    let mut script = script((1..=300).collect());
    script.pace = Some((100, Duration::from_millis(10)));
    let srv = start(script, &cert).await;
    let adapter = adapter(&srv, &cert, 10_000).await;
    // Two folders (the scripted server shows the same messages in both); INBOX is read first.
    let other: FolderId = "01900000-0000-7000-8000-000000002000".parse().unwrap();
    adapter.use_folder_map([("INBOX", inbox_id()), ("Other", other)]);
    let page = adapter.bootstrap(&account(), None).await.expect("snapshot");
    // The server keeps saying `\Seen`, so the next delta reports both messages of INBOX as changed.
    for n in [4, 5] {
        act(&adapter, n, ProviderAction::SetSeen(false)).await;
    }
    let user = async {
        until_count(&srv, "the delta reads INBOX", "UID SEARCH", 3).await;
        // Both wait for the connection, which INBOX gives away before the other folder is read.
        tokio::join!(
            act(&adapter, 4, ProviderAction::Archive),
            act(&adapter, 5, ProviderAction::SetFlagged(true))
        );
    };
    let account = account();
    let cursor = page.delta_cursor.expect("one page");
    let (delta, ()) = tokio::join!(adapter.changes(&account, cursor), user);
    let changed: Vec<(u32, bool, bool)> = delta
        .expect("delta")
        .changes
        .iter()
        .map(|c| match c {
            RemoteChange::Upsert(m) => (uid(m), m.flags.seen, m.flags.flagged),
            RemoteChange::Vanished(k) => panic!("{k:?} is still there"),
        })
        .collect();
    assert_eq!(changed, [(5, true, true)]);
}

/// The user's work runs before the delta, so what this adapter last read may be old (P20 review r1): another client
/// marked the message unread and unflagged meanwhile, and the action must still reach the provider.
#[tokio::test]
async fn an_action_is_written_although_the_last_sync_showed_the_wanted_state() {
    let cert = test_cert(&[HOST]);
    let srv = start(script(vec![4]), &cert).await;
    let adapter = adapter(&srv, &cert, 100).await;
    let page = adapter.bootstrap(&account(), None).await.expect("snapshot");
    assert!(page.messages[0].flags.seen && !page.messages[0].flags.flagged);
    act(&adapter, 4, ProviderAction::SetSeen(true)).await;
    act(&adapter, 4, ProviderAction::SetFlagged(false)).await;
    let stores: Vec<String> = commands(&srv)
        .into_iter()
        .filter(|c| c.starts_with("UID STORE"))
        .collect();
    assert_eq!(
        stores,
        [
            "UID STORE 4 +FLAGS.SILENT (\\Seen)",
            "UID STORE 4 -FLAGS.SILENT (\\Flagged)"
        ]
    );
}

#[tokio::test]
async fn stored_special_uses_stand_in_for_a_failing_listing() {
    let cert = test_cert(&[HOST]);
    let mut script = script(vec![4]);
    script.replies.retain(|(prefix, _, _)| prefix != "LIST");
    let script = script.reply("LIST", "", "NO [UNAVAILABLE] try later");
    let srv = start(script, &cert).await;
    let mut config = AdapterConfig::new(
        ImapServer {
            host: HOST.into(),
            port: srv.port,
            security: Security::ImplicitTls,
        },
        None,
    );
    config.trust = cert.trust();
    let adapter = ImapAdapter::new(account(), Arc::new(loopback_guard()), config, TestLogin);
    assert!(adapter.list_folders(&account()).await.is_err());
    let trash: FolderId = "01900000-0000-7000-8000-000000003000".parse().unwrap();
    let command = ProviderCommand::new(
        "01900000-0000-7000-8000-0000000000c1".parse().unwrap(),
        ProviderRef::new(account(), message_key(4)),
        ProviderAction::Trash,
    );
    adapter.use_folder_map([("INBOX", inbox_id()), ("Deleted", trash)]);
    assert_eq!(
        adapter.apply(&command).await.unwrap_err().kind(),
        ProviderErrorKind::Unsupported,
        "without the roles nobody knows which folder is the trash"
    );
    adapter.use_stored_folders([
        ("INBOX", inbox_id(), None),
        ("Deleted", trash, Some(SpecialUse::Trash)),
    ]);
    act(&adapter, 4, ProviderAction::Trash).await;
    assert_eq!(
        commands(&srv).last().map(String::as_str),
        Some("UID MOVE 4 \"Deleted\"")
    );
}

#[tokio::test]
async fn a_wait_kept_during_user_work_leaves_its_connection_usable() {
    let cert = test_cert(&[HOST]);
    let mut script = script(vec![4]);
    // The server announces mail 400 ms into an IDLE.
    script.idle = vec![IdleMode::Later(
        Duration::from_millis(400),
        "* 2 EXISTS\r\n".to_owned(),
    )];
    let srv = start(script, &cert).await;
    let adapter = adapter(&srv, &cert, 100).await;
    // P20 review r1: IDLE does not repeat what changed before its connection opened INBOX, so the open is a notice.
    assert_eq!(
        adapter.wait_for_change(Duration::from_millis(200)).await,
        Ok(true),
        "the connection is new"
    );
    assert!(!commands(&srv).iter().any(|c| c == "IDLE"));
    let user = async {
        until(&srv, "the IDLE runs", "IDLE").await;
        act(&adapter, 4, ProviderAction::SetFlagged(true)).await;
    };
    let (notice, ()) = tokio::join!(adapter.wait_for_change(Duration::from_millis(200)), user);
    assert_eq!(notice, Ok(false));
    assert_eq!(
        adapter.wait_for_change(Duration::from_secs(20)).await,
        Ok(true),
        "the later notice arrives"
    );
    let cmds = commands(&srv);
    let count = |p: &str| cmds.iter().filter(|c| c.starts_with(p)).count();
    // One connection for the commands, one for the IDLE; both IDLEs ended with DONE.
    assert_eq!((srv.accepted(), count("LOGIN")), (2, 2));
    assert_eq!((count("IDLE"), count("DONE")), (2, 2));
}

#[tokio::test]
async fn a_refused_password_is_presented_once_per_adapter() {
    let cert = test_cert(&[HOST]);
    let mut script = script(vec![4]);
    script.password = "another password".into();
    let srv = start(script, &cert).await;
    let mut config = AdapterConfig::new(
        ImapServer {
            host: HOST.into(),
            port: srv.port,
            security: Security::ImplicitTls,
        },
        None,
    );
    config.trust = cert.trust();
    let adapter = ImapAdapter::new(account(), Arc::new(loopback_guard()), config, TestLogin);
    let wait = tokio::time::timeout(
        Duration::from_secs(20),
        adapter.wait_for_change(Duration::from_secs(3_600)),
    );
    let account = account();
    let (listed, waited) = tokio::join!(adapter.list_folders(&account), wait);
    let refused = listed.unwrap_err();
    assert_eq!(refused.kind(), ProviderErrorKind::Unauthorized);
    assert!(refused.sign_in_refused());
    assert!(waited.expect("no sleep").unwrap_err().sign_in_refused());
    assert!(adapter.list_folders(&account).await.is_err());
    let logins = commands(&srv)
        .iter()
        .filter(|c| c.starts_with("LOGIN"))
        .count();
    assert_eq!(logins, 1);
}

#[tokio::test]
async fn a_connection_closed_while_idle_is_told_from_other_failures() {
    let cert = test_cert(&[HOST]);
    let script = script(vec![4]).reply("NOOP", "", "OK NOOP completed");
    let once = script.once.clone();
    let srv = start(script, &cert).await;
    let adapter = adapter(&srv, &cert, 50).await;
    let next = |prefix: &str, untagged: &str, tagged: &str| {
        let reply = (prefix.to_owned(), untagged.to_owned(), tagged.to_owned());
        once.lock().unwrap().push(reply);
    };

    adapter.check_connection().await.expect("still open");
    assert_eq!(srv.accepted(), 1);
    assert_eq!(commands(&srv).last().map(String::as_str), Some("NOOP"));
    for goodbye in ["* BYE Session expired\r\n", ""] {
        let before = srv.accepted();
        next("", goodbye, "");
        let e = adapter.check_connection().await.unwrap_err();
        assert_eq!(e.kind(), ProviderErrorKind::Transient);
        assert!(e.connection_lost(), "{}", e.code());
        assert!(["imap_connection_closed", "imap_io"].contains(&e.code()));
        // The next call opens a new connection.
        adapter.check_connection().await.expect("a new connection");
        assert_eq!(srv.accepted(), before + 1);
    }

    // An answer of the server is not a lost connection.
    next("LIST", "", "NO [UNAVAILABLE] later");
    let e = adapter.list_folders(&account()).await.unwrap_err();
    assert!(!e.connection_lost());
    assert!(e.code().starts_with("imap_"), "{}", e.code());
}

fn trash_id() -> FolderId {
    "01900000-0000-7000-8000-000000001001".parse().unwrap()
}

/// `* 1 FETCH` of the whole message `uid`.
fn whole(uid: u32, raw: &str) -> String {
    let n = raw.len();
    format!("* 1 FETCH (UID {uid} FLAGS () BODY[] {{{n}}}\r\n{raw})\r\n")
}

/// A server without `MOVE`: message 5 of INBOX, copied to Trash as 40 before the connection was lost. `there` is what
/// Trash holds under that UID on the next connection.
fn lost_after_copy(caps: &str, there: &str) -> Script {
    let mail = "Subject: Taslak\r\n\r\nMerhaba\r\n";
    assert_eq!(there.len(), mail.len());
    let look = format!(
        "UID SEARCH (UNDELETED LARGER {} SMALLER {})",
        mail.len() - 1,
        mail.len() + 1
    );
    let size = format!("* 1 FETCH (UID 5 RFC822.SIZE {})\r\n", mail.len());
    let opened = |epoch: u32| format!("* 1 EXISTS\r\n* OK [UIDVALIDITY {epoch}] ok\r\n");
    Script::new(ServerTls::Implicit, caps)
        .reply(
            "LIST",
            "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n\
             * LIST (\\HasNoChildren \\Trash) \"/\" \"Trash\"\r\n",
            "OK LIST completed",
        )
        .reply("SELECT", &opened(9), "OK [READ-WRITE] SELECT completed")
        .reply("EXAMINE \"INBOX\"", &opened(9), "OK EXAMINE completed")
        .reply("EXAMINE \"Trash\"", &opened(12), "OK EXAMINE completed")
        .reply("UID FETCH 5 (UID RFC822.SIZE)", &size, "OK done")
        .reply(
            "UID FETCH 5 (UID FLAGS BODY.PEEK[])",
            &whole(5, mail),
            "OK done",
        )
        .reply(&look, "* SEARCH\r\n", "OK done")
        .later(&look, "* SEARCH 40\r\n", "OK done")
        .reply("UID FETCH 40 ", &whole(40, there), "OK done")
        .reply("UID COPY 5 ", "", "OK [COPYUID 12 5 41] COPY completed")
        .reply("UID STORE", "", "OK STORE completed")
        .reply("UID EXPUNGE", "", "OK EXPUNGE completed")
        // The connection closes before the source is marked.
        .once("UID STORE", "", "")
}

/// Deletes message 5 twice, as the client does after a lost connection, and returns where it arrived.
async fn delete_twice(srv: &Server, cert: &TestCert) -> u32 {
    let adapter = adapter(srv, cert, 100).await;
    adapter.use_folder_map([("INBOX", inbox_id()), ("Trash", trash_id())]);
    let op: OperationId = "01900000-0000-7000-8000-0000000000c1".parse().unwrap();
    let target = ProviderRef::new(account(), message_key(5));
    let command = ProviderCommand::new(op, target, ProviderAction::Trash);
    let e = adapter.apply(&command).await.expect_err("lost");
    assert!(e.connection_lost());
    let done = adapter.apply(&command).await.expect("deleted");
    let Some(ProviderKey::Imap(key)) = done.new_key else {
        panic!("no new key")
    };
    assert_eq!((key.folder, key.uidvalidity.get()), (trash_id(), 12));
    key.uid.get()
}

fn count(srv: &Server, prefix: &str) -> usize {
    let all = commands(srv);
    all.iter().filter(|c| c.starts_with(prefix)).count()
}

#[tokio::test]
async fn a_delete_lost_after_its_copy_is_finished_without_a_second_copy() {
    let cert = test_cert(&[HOST]);
    for caps in ["IMAP4rev1 UIDPLUS", "IMAP4rev1"] {
        let there = "Subject: Taslak\r\n\r\nMerhaba\r\n";
        let srv = start(lost_after_copy(caps, there), &cert).await;
        assert_eq!(delete_twice(&srv, &cert).await, 40, "{caps}");
        assert_eq!(count(&srv, "UID COPY"), 1, "{caps}");
        assert_eq!(count(&srv, "UID STORE 5 +FLAGS.SILENT (\\Deleted)"), 2);
        let expunged = usize::from(caps.contains("UIDPLUS"));
        assert_eq!(count(&srv, "UID EXPUNGE 5"), expunged);
        // The source is opened read-write again before it is marked.
        let all = commands(&srv);
        let opened = all.iter().rposition(|c| c.starts_with("SELECT \"INBOX\""));
        assert!(opened > all.iter().rposition(|c| c.starts_with("EXAMINE")));
    }
}

/// An earlier revision of the draft in Trash can have the same length: it is not the copy, and the delete keeps both.
#[tokio::test]
async fn a_message_of_the_same_size_in_trash_is_not_taken_for_the_copy() {
    let cert = test_cert(&[HOST]);
    let other = "Subject: Taslak\r\n\r\nGunaydi\r\n";
    let srv = start(lost_after_copy("IMAP4rev1 UIDPLUS", other), &cert).await;
    assert_eq!(delete_twice(&srv, &cert).await, 41);
    assert_eq!(count(&srv, "UID COPY"), 2);
}
