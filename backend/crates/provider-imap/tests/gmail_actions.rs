// SPDX-License-Identifier: AGPL-3.0-only
//! P20.09a acceptance against a scripted Gmail IMAP server: archive and "back to INBOX" through the adapter
//! (docs/development/live-mvp/p20-trust.md, ADR-0031). Expected behaviour comes from the ADR and its live observations:
//!
//! * Archive moves the message's INBOX copy to the `\All` folder, found by special use (its name is localized), whatever
//!   copy the action names. A message that is not in INBOX is already archived. Without a visible `\All` or without
//!   `MOVE` archive is unsupported. No label store, `\Deleted` or `EXPUNGE` is ever sent for it.
//! * Back to INBOX is a copy from `\All` (the All Mail copy stays); from Trash and Spam it is a move, and the message's
//!   new key is its All Mail copy, looked up again (P20.11: one message is one row under that key).
//! * A UID the server no longer has moves nothing although the answer is `OK`: the message is looked up again by its
//!   Gmail id before anything is called done.
//! * Undo before the next sync still names the key from before the action: the adapter follows the message to where it
//!   moved it, and a move to the folder the key names is "already there" only when the message is there.
//! * Another server keeps the `\Archive` folder and the plain move.

mod support;

use std::num::NonZeroU32;
use std::sync::Arc;

use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use domain::provider::ImapKey;
use provider_core::{
    AccountRef, CommandOutcome, ProviderAction, ProviderAdapter, ProviderCommand, ProviderError,
    ProviderErrorKind, ProviderKey, ProviderRef,
};
use provider_imap::{
    AdapterConfig, Credentials, ImapAdapter, ImapServer, Login, LoginSource, MailboxName, Security,
};
use support::{Loopback, Script, Server, ServerTls, loopback_guard, start, test_cert};

const HOST: &str = "imap.gmail.test";
const GMAIL: &str = "IMAP4rev1 IDLE X-GM-EXT-1 UIDPLUS MOVE SPECIAL-USE LIST-EXTENDED";
/// "Tüm Postalar", "Çöp Kutusu" as the server names them (modified UTF-7).
const ALL: &str = "[Gmail]/T&APw-m Postalar";
const TRASH: &str = "[Gmail]/&AMcA9g-p Kutusu";
const SPAM: &str = "[Gmail]/Spam";
const LABEL: &str = "Projeler";
const GM: u64 = 1_278_455_344_230_334_865;

struct TestLogin;

impl LoginSource for TestLogin {
    async fn login(&self) -> Result<Login, ProviderError> {
        Ok(Login::Password(Credentials::password(
            "alice@example.test",
            "correct horse",
        )))
    }
}

fn account() -> AccountRef {
    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct: MailboxAccountId = "01900000-0000-7000-8000-0000000000a1".parse().unwrap();
    AccountRef::new(org, acct)
}

fn nz(n: u32) -> NonZeroU32 {
    NonZeroU32::new(n).unwrap()
}

/// `(name, special use, UIDVALIDITY)`; the UIDVALIDITY also gives the folder its id.
const FOLDERS: [(&str, &str, u32); 5] = [
    ("INBOX", "", 11),
    (ALL, "\\All ", 12),
    (TRASH, "\\Trash ", 13),
    (SPAM, "\\Junk ", 14),
    (LABEL, "", 15),
];

fn folder_id(name: &str) -> FolderId {
    let (_, _, n) = FOLDERS.iter().find(|(f, _, _)| *f == name).unwrap();
    format!("01900000-0000-7000-8000-0000000010{n}")
        .parse()
        .unwrap()
}

/// The key of the test message's copy `uid` in `folder`.
fn copy(folder: &str, uid: u32) -> ProviderKey {
    let (_, _, epoch) = FOLDERS.iter().find(|(f, _, _)| *f == folder).unwrap();
    ProviderKey::Imap(ImapKey {
        account: account().account(),
        folder: folder_id(folder),
        uidvalidity: nz(*epoch),
        uid: nz(uid),
        gm_msgid: Some(GM),
    })
}

/// A server with `caps` that lists every folder of [`FOLDERS`] except `hidden`.
fn script(caps: &str, hidden: Option<&str>) -> Script {
    let shown = || FOLDERS.iter().filter(|(f, _, _)| Some(*f) != hidden);
    let list: String = shown()
        .map(|(f, special, _)| format!("* LIST ({special}\\HasNoChildren) \"/\" \"{f}\"\r\n"))
        .collect();
    let mut s = Script::new(ServerTls::Implicit, caps).reply("LIST", &list, "OK Success");
    for (f, _, epoch) in shown() {
        let state = format!("* 1 EXISTS\r\n* OK [UIDVALIDITY {epoch}] ok\r\n");
        s = s
            .reply(
                &format!("SELECT \"{f}\""),
                &state,
                "OK [READ-WRITE] Success",
            )
            .reply(
                &format!("EXAMINE \"{f}\""),
                &state,
                "OK [READ-ONLY] Success",
            );
    }
    s.reply("UID STORE", "", "OK Success")
        .reply("UID EXPUNGE", "", "OK Success")
}

async fn adapter(
    script: Script,
    chosen: Option<&str>,
) -> (Server, ImapAdapter<Loopback, TestLogin>) {
    let cert = test_cert(&[HOST]);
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
    config.archive = chosen.map(MailboxName::new);
    let adapter = ImapAdapter::new(account(), Arc::new(loopback_guard()), config, TestLogin);
    let listed = adapter.list_folders(&account()).await.expect("list");
    adapter.use_folder_map(
        listed
            .iter()
            .map(|(id, ..)| (id.as_str(), folder_id(id.as_str()))),
    );
    (srv, adapter)
}

async fn act(
    adapter: &ImapAdapter<Loopback, TestLogin>,
    key: ProviderKey,
    action: ProviderAction,
) -> Result<CommandOutcome, ProviderErrorKind> {
    let op: OperationId = "01900000-0000-7000-8000-0000000000c1".parse().unwrap();
    adapter
        .apply(&ProviderCommand::new(
            op,
            ProviderRef::new(account(), key),
            action,
        ))
        .await
        .map_err(|e| e.kind())
}

fn back() -> ProviderAction {
    ProviderAction::Move {
        to: folder_id("INBOX"),
    }
}

fn applied(new_key: Option<ProviderKey>) -> Result<CommandOutcome, ProviderErrorKind> {
    Ok(CommandOutcome {
        applied: true,
        new_key,
    })
}

/// The `SELECT` and `UID` commands, without their tags. Nothing here may touch a label or remove a message.
fn commands(srv: &Server) -> Vec<String> {
    let all: Vec<String> = srv
        .commands()
        .into_iter()
        .map(|(_, l)| l.split_once(' ').map_or(l.clone(), |(_, r)| r.to_owned()))
        .collect();
    for l in &all {
        for never in ["X-GM-LABELS", "\\Deleted", "EXPUNGE"] {
            assert!(!l.contains(never), "{l}");
        }
    }
    all.into_iter()
        .filter(|l| l.starts_with("SELECT") || l.starts_with("UID"))
        .collect()
}

fn select(folder: &str) -> String {
    format!("SELECT \"{folder}\"")
}

fn search() -> String {
    format!("UID SEARCH X-GM-MSGID {GM}")
}

#[tokio::test]
async fn archive_moves_the_inbox_copy_to_the_localized_all_mail() {
    let s = script(GMAIL, None).reply("UID MOVE 4 ", "* OK [COPYUID 12 4 40] ok\r\n", "OK Success");
    let (srv, a) = adapter(s, None).await;
    assert_eq!(
        act(&a, copy("INBOX", 4), ProviderAction::Archive).await,
        applied(Some(copy(ALL, 40)))
    );
    assert_eq!(
        commands(&srv),
        [select("INBOX"), format!("UID MOVE 4 \"{ALL}\"")]
    );
}

#[tokio::test]
async fn archive_of_another_copy_finds_the_one_in_inbox() {
    for key in [copy(ALL, 40), copy(LABEL, 7)] {
        let s = script(GMAIL, None)
            .reply(&search(), "* SEARCH 4\r\n", "OK Success")
            .reply("UID MOVE 4 ", "* OK [COPYUID 12 4 40] ok\r\n", "OK Success");
        let (srv, a) = adapter(s, None).await;
        // The named copy itself did not move.
        assert_eq!(act(&a, key, ProviderAction::Archive).await, applied(None));
        assert_eq!(
            commands(&srv),
            [select("INBOX"), search(), format!("UID MOVE 4 \"{ALL}\"")]
        );
    }
}

#[tokio::test]
async fn a_message_that_is_not_in_inbox_is_already_archived() {
    let s = script(GMAIL, None).reply(&search(), "* SEARCH\r\n", "OK Success");
    let (srv, a) = adapter(s, None).await;
    assert_eq!(
        act(&a, copy(ALL, 40), ProviderAction::Archive).await,
        Ok(CommandOutcome {
            applied: false,
            new_key: None
        })
    );
    assert_eq!(commands(&srv), [select("INBOX"), search()]);
}

#[tokio::test]
async fn without_all_mail_or_move_archive_is_unsupported() {
    let no_move = GMAIL.replace(" MOVE", "");
    for (script, chosen) in [
        (script(GMAIL, Some(ALL)), None),
        (script(&no_move, None), None),
        // Not even into a chosen folder: that would be a copy and an expunge.
        (script(&no_move, None), Some(LABEL)),
    ] {
        let (srv, a) = adapter(script, chosen).await;
        assert_eq!(
            act(&a, copy("INBOX", 4), ProviderAction::Archive).await,
            Err(ProviderErrorKind::Unsupported)
        );
        assert_eq!(commands(&srv), [""; 0]);
    }
}

#[tokio::test]
async fn a_chosen_archive_folder_gets_the_inbox_copy() {
    let s = script(GMAIL, None)
        .reply(&search(), "* SEARCH 4\r\n", "OK Success")
        .reply("UID MOVE 4 ", "* OK [COPYUID 15 4 8] ok\r\n", "OK Success");
    let (srv, a) = adapter(s, Some(LABEL)).await;
    assert_eq!(
        act(&a, copy(ALL, 40), ProviderAction::Archive).await,
        applied(None)
    );
    assert_eq!(
        commands(&srv).last(),
        Some(&format!("UID MOVE 4 \"{LABEL}\""))
    );
}

#[tokio::test]
async fn back_to_inbox_is_a_copy_from_all_mail() {
    let copied = "OK [COPYUID 11 40 9] Success";
    let s = script(GMAIL, None).reply("UID COPY 40 ", "", copied);
    let (srv, a) = adapter(s, None).await;
    // The All Mail copy keeps its key.
    assert_eq!(act(&a, copy(ALL, 40), back()).await, applied(None));
    assert_eq!(
        commands(&srv),
        [select(ALL), "UID COPY 40 \"INBOX\"".to_owned()]
    );

    // From a label: the copy in All Mail is the source, and the label stays.
    let s = script(GMAIL, None)
        .reply(&search(), "* SEARCH 40\r\n", "OK Success")
        .reply("UID COPY 40 ", "", copied);
    let (srv, a) = adapter(s, None).await;
    assert_eq!(act(&a, copy(LABEL, 7), back()).await, applied(None));
    assert_eq!(
        commands(&srv),
        [select(ALL), search(), "UID COPY 40 \"INBOX\"".to_owned()]
    );

    // Neither at its UID nor anywhere else in All Mail: never reported as done.
    let s = script(GMAIL, None)
        .reply("UID COPY 40 ", "", "OK Success")
        .reply(&search(), "* SEARCH\r\n", "OK Success");
    let (_srv, a) = adapter(s, None).await;
    assert_eq!(
        act(&a, copy(ALL, 40), back()).await,
        Err(ProviderErrorKind::NotFound)
    );

    // All Mail hidden from IMAP: the copy the action names is the source.
    let s = script(GMAIL, Some(ALL)).reply("UID COPY 7 ", "", "OK [COPYUID 11 7 9] Success");
    let (srv, a) = adapter(s, None).await;
    assert_eq!(act(&a, copy(LABEL, 7), back()).await, applied(None));
    assert_eq!(
        commands(&srv),
        [select(LABEL), "UID COPY 7 \"INBOX\"".to_owned()]
    );
}

#[tokio::test]
async fn back_to_inbox_from_trash_or_spam_is_a_move() {
    for folder in [TRASH, SPAM] {
        let (_, _, epoch) = FOLDERS.iter().find(|(f, _, _)| *f == folder).unwrap();
        let s = script(GMAIL, None)
            .reply("UID MOVE 5 ", "* OK [COPYUID 11 5 9] ok\r\n", "OK Success")
            .reply(&search(), "* SEARCH 41\r\n", "OK Success");
        let (srv, a) = adapter(s, None).await;
        // The message's key is its All Mail copy (P20.11), which has a new UID now.
        assert_eq!(
            act(&a, copy(folder, 5), back()).await,
            applied(Some(copy(ALL, 41))),
            "{epoch}"
        );
        assert_eq!(
            commands(&srv),
            [select(folder), "UID MOVE 5 \"INBOX\"".to_owned(), search()]
        );
    }
}

#[tokio::test]
async fn a_uid_that_left_inbox_is_looked_up_again() {
    // Archived, brought back (UID 9) and archived again before the next sync: the key still says 4.
    let s = script(GMAIL, None)
        .reply("UID MOVE 4 ", "", "OK Success")
        .reply(&search(), "* SEARCH 9\r\n", "OK Success")
        .reply("UID MOVE 9 ", "* OK [COPYUID 12 9 40] ok\r\n", "OK Success");
    let (srv, a) = adapter(s, None).await;
    assert_eq!(
        act(&a, copy("INBOX", 4), ProviderAction::Archive).await,
        applied(Some(copy(ALL, 40)))
    );
    assert_eq!(
        commands(&srv),
        [
            select("INBOX"),
            format!("UID MOVE 4 \"{ALL}\""),
            search(),
            format!("UID MOVE 9 \"{ALL}\"")
        ]
    );
}

#[tokio::test]
async fn an_ok_that_left_the_message_in_inbox_is_not_an_archive() {
    // The refuted label store was answered `OK` too: without `COPYUID` the inbox itself is asked.
    let s = script(GMAIL, None)
        .reply("UID MOVE 4 ", "", "OK Success")
        .reply(&search(), "* SEARCH 4\r\n", "OK Success");
    let (_srv, a) = adapter(s, None).await;
    assert_eq!(
        act(&a, copy("INBOX", 4), ProviderAction::Archive).await,
        Err(ProviderErrorKind::Permanent)
    );
    // Gone from INBOX: archived, only the new place is unknown.
    let s = script(GMAIL, None)
        .reply("UID MOVE 4 ", "", "OK Success")
        .reply(&search(), "* SEARCH\r\n", "OK Success");
    let (_srv, a) = adapter(s, None).await;
    assert_eq!(
        act(&a, copy("INBOX", 4), ProviderAction::Archive).await,
        Ok(CommandOutcome {
            applied: false,
            new_key: None
        })
    );
}

#[tokio::test]
async fn an_old_epoch_or_a_key_without_the_gmail_id_never_moves_another_message() {
    let with = |uidvalidity: u32, gm_msgid: Option<u64>| match copy("INBOX", 4) {
        ProviderKey::Imap(k) => ProviderKey::Imap(ImapKey {
            uidvalidity: nz(uidvalidity),
            gm_msgid,
            ..k
        }),
        other => other,
    };
    // UID 4 of an old epoch may be another message now: the Gmail id decides.
    let s = script(GMAIL, None)
        .reply(&search(), "* SEARCH 9\r\n", "OK Success")
        .reply("UID MOVE 9 ", "* OK [COPYUID 12 9 40] ok\r\n", "OK Success");
    let (srv, a) = adapter(s, None).await;
    let old = act(&a, with(10, Some(GM)), ProviderAction::Archive).await;
    assert_eq!(old, applied(Some(copy(ALL, 40))));
    assert_eq!(
        commands(&srv),
        [select("INBOX"), search(), format!("UID MOVE 9 \"{ALL}\"")]
    );
    // Neither the epoch nor the id: nothing is moved.
    let (srv, a) = adapter(script(GMAIL, None), None).await;
    assert_eq!(
        act(&a, with(10, None), ProviderAction::Archive).await,
        Err(ProviderErrorKind::CursorInvalid)
    );
    assert_eq!(commands(&srv), [""; 0]);
    // No id in the key: it is read from the message first.
    let s = script(GMAIL, None)
        .reply(
            "UID FETCH 4 (UID X-GM-MSGID)",
            &format!("* 1 FETCH (UID 4 X-GM-MSGID {GM})\r\n"),
            "OK Success",
        )
        .reply("UID MOVE 4 ", "* OK [COPYUID 12 4 40] ok\r\n", "OK Success");
    let (_srv, a) = adapter(s, None).await;
    assert_eq!(
        act(&a, with(11, None), ProviderAction::Archive).await,
        applied(Some(copy(ALL, 40)))
    );
}

#[tokio::test]
async fn the_synced_state_names_the_inbox_copy_without_a_search() {
    let line = format!("* 1 FETCH (UID 4 X-GM-MSGID {GM} FLAGS ())\r\n");
    let s = script(GMAIL, None)
        .listing(1, "(UID FLAGS X-GM-MSGID", &line)
        .reply(
            "UID FETCH 4 (UID RFC822.SIZE",
            &format!(
                "* 1 FETCH (UID 4 X-GM-MSGID {GM} X-GM-THRID {GM} RFC822.SIZE 12 INTERNALDATE \
                 \"09-Dec-2026 10:00:00 +0000\")\r\n"
            ),
            "OK Success",
        )
        .reply("UID FETCH 4 (UID BODY.PEEK[HEADER.FIELDS", "", "OK Success")
        .reply("UID MOVE 4 ", "* OK [COPYUID 12 4 4] ok\r\n", "OK Success");
    let (srv, a) = adapter(s, None).await;
    let page = a.bootstrap(&account(), None).await.expect("snapshot");
    assert_eq!(page.messages.len(), 1, "one message with a copy per folder");
    let before = commands(&srv).len();
    assert_eq!(
        act(&a, copy(ALL, 4), ProviderAction::Archive).await,
        applied(None)
    );
    assert_eq!(
        commands(&srv)[before..],
        [select("INBOX"), format!("UID MOVE 4 \"{ALL}\"")]
    );
}

#[tokio::test]
async fn another_server_keeps_the_archive_folder_and_the_plain_move() {
    let mut s = script("IMAP4rev1 UIDPLUS MOVE", None);
    s.replies.retain(|(p, _, _)| p != "LIST");
    let s = s
        .reply(
            "LIST",
            &format!(
                "* LIST () \"/\" \"INBOX\"\r\n* LIST (\\Archive) \"/\" \"{LABEL}\"\r\n\
                 * LIST (\\All) \"/\" \"{ALL}\"\r\n"
            ),
            "OK Success",
        )
        .reply("UID MOVE 4 ", "* OK [COPYUID 15 4 8] ok\r\n", "OK Success")
        .reply("UID MOVE 8 ", "* OK [COPYUID 11 8 9] ok\r\n", "OK Success");
    let (srv, a) = adapter(s, None).await;
    assert_eq!(
        act(&a, copy("INBOX", 4), ProviderAction::Archive).await,
        applied(Some(copy(LABEL, 8)))
    );
    assert_eq!(
        act(&a, copy(LABEL, 8), back()).await,
        applied(Some(copy("INBOX", 9)))
    );
    assert_eq!(
        commands(&srv),
        [
            select("INBOX"),
            format!("UID MOVE 4 \"{LABEL}\""),
            select(LABEL),
            "UID MOVE 8 \"INBOX\"".to_owned()
        ]
    );
}

fn unchanged() -> Result<CommandOutcome, ProviderErrorKind> {
    Ok(CommandOutcome {
        applied: false,
        new_key: None,
    })
}

#[tokio::test]
async fn undo_before_the_next_sync_moves_the_message_back() {
    // Deleted: the stored key still says INBOX, the message is in Trash. Back in INBOX its key is the All Mail copy.
    let s = script(GMAIL, None)
        .reply("UID MOVE 4 ", "* OK [COPYUID 13 4 5] ok\r\n", "OK Success")
        .reply("UID MOVE 5 ", "* OK [COPYUID 11 5 9] ok\r\n", "OK Success")
        .reply("UID MOVE 9 ", "* OK [COPYUID 13 9 6] ok\r\n", "OK Success")
        .reply("UID MOVE 6 ", "* OK [COPYUID 11 6 10] ok\r\n", "OK Success")
        // Asked in INBOX and in All Mail alike.
        .reply(&search(), "* SEARCH 9\r\n", "OK Success");
    let (srv, a) = adapter(s, None).await;
    let key = || copy("INBOX", 4);
    for (action, new_key) in [
        (ProviderAction::Trash, copy(TRASH, 5)),
        (back(), copy(ALL, 9)),
        // Once more, still with the first key.
        (ProviderAction::Trash, copy(TRASH, 6)),
        (back(), copy(ALL, 9)),
    ] {
        assert_eq!(act(&a, key(), action).await, applied(Some(new_key)));
    }
    assert_eq!(
        commands(&srv),
        [
            select("INBOX"),
            format!("UID MOVE 4 \"{TRASH}\""),
            select(TRASH),
            "UID MOVE 5 \"INBOX\"".to_owned(),
            search(),
            select("INBOX"),
            search(),
            format!("UID MOVE 9 \"{TRASH}\""),
            select(TRASH),
            "UID MOVE 6 \"INBOX\"".to_owned(),
            search(),
        ]
    );

    // Archived: back from All Mail, which keeps its copy.
    let s = script(GMAIL, None)
        .reply("UID MOVE 4 ", "* OK [COPYUID 12 4 40] ok\r\n", "OK Success")
        .reply("UID COPY 40 ", "", "OK [COPYUID 11 40 9] Success");
    let (srv, a) = adapter(s, None).await;
    assert_eq!(
        act(&a, key(), ProviderAction::Archive).await,
        applied(Some(copy(ALL, 40)))
    );
    assert_eq!(act(&a, key(), back()).await, applied(None));
    assert_eq!(
        commands(&srv)[2..],
        [select(ALL), "UID COPY 40 \"INBOX\"".to_owned()]
    );
}

#[tokio::test]
async fn a_move_to_the_folder_the_key_names_is_done_only_when_the_message_is_there() {
    // It never left INBOX.
    let s = script(GMAIL, None).reply("UID SEARCH", "* SEARCH 4\r\n", "OK Success");
    let (srv, a) = adapter(s, None).await;
    assert_eq!(act(&a, copy("INBOX", 4), back()).await, unchanged());
    assert!(!commands(&srv).iter().any(|c| c.starts_with("UID MOVE")));

    // It left and nobody knows where to (no COPYUID, or another process moved it): never reported as done.
    for found in ["* SEARCH\r\n", "* SEARCH 3\r\n"] {
        let s = script("IMAP4rev1 MOVE", None)
            .reply("UID MOVE 4 ", "", "OK Success")
            .reply("UID SEARCH", found, "OK Success");
        let (_srv, a) = adapter(s, None).await;
        assert_eq!(
            act(&a, copy("INBOX", 4), ProviderAction::Trash).await,
            applied(None)
        );
        assert_eq!(
            act(&a, copy("INBOX", 4), back()).await,
            Err(ProviderErrorKind::NotFound)
        );
    }
}
