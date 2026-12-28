// SPDX-License-Identifier: AGPL-3.0-only
//! P7.07 acceptance against scripted IMAP servers (blueprint §7.5, `.claude/rules/sync-send.md`):
//!
//! * Mutations only on a mailbox opened read-write with `SELECT`, bound to the caller's UIDVALIDITY: an
//!   `EXAMINE`d mailbox, a `[READ-ONLY]` `SELECT` or another epoch sends nothing.
//! * Flags are a desired state (`+FLAGS.SILENT` / `-FLAGS.SILENT`), never a toggle.
//! * `UID MOVE` with the `COPYUID` mapping (untagged, RFC 6851); without MOVE, `UID COPY` + `\Deleted` +
//!   `UID EXPUNGE` of exactly the copied UIDs (UIDPLUS); without UIDPLUS the copies are only flagged
//!   `\Deleted`. A plain (global) `EXPUNGE` is never sent; a failed copy marks nothing. A move that was interrupted after
//!   its copy is finished when it is asked for again (P20 root cause, `tests/user_work.rs`).
//! * Archive map: chosen folder > Gmail's `\All` folder > `\Archive`; Gmail archive is `UID MOVE` from INBOX,
//!   never a label store, `\Deleted` or `EXPUNGE`; without `MOVE` or a visible `\All` it is unavailable (ADR-0031).
//! * Search: user values are IMAP strings (a quote or CRLF cannot change the command), `CHARSET UTF-8` for
//!   non-ASCII, `SEARCH` and `ESEARCH` results, newest-`limit` truncation, Gmail `X-GM-RAW` only on Gmail.

mod support;

use std::num::NonZeroU32;

use provider_core::ProviderErrorKind;
use provider_imap::{
    ArchiveTarget, Credentials, DeleteOutcome, DraftSaved, ImapError, ImapServer, ImapSession,
    Limits, MailboxName, MoveMethod, ReplacedDraft, SearchDate, SearchQuery, Security, SystemFlag,
    archive_target,
};
use support::{Script, Server, ServerTls, loopback_guard, start, test_cert};

const HOST: &str = "imap.example.test";
const SELECT_INBOX: &str = "* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n* 9 EXISTS\r\n\
* OK [UIDVALIDITY 77] UIDs valid\r\n* OK [UIDNEXT 20] next\r\n";

fn nz(n: u32) -> NonZeroU32 {
    NonZeroU32::new(n).unwrap()
}

fn uv() -> NonZeroU32 {
    nz(77)
}

fn script(caps: &str) -> Script {
    Script::new(ServerTls::Implicit, caps)
        .reply("SELECT", SELECT_INBOX, "OK [READ-WRITE] SELECT completed")
        .reply("EXAMINE", SELECT_INBOX, "OK [READ-ONLY] EXAMINE completed")
        .reply("UID STORE", "", "OK STORE completed")
        .reply("UID EXPUNGE", "* 3 EXPUNGE\r\n", "OK EXPUNGE completed")
        .reply("EXPUNGE", "", "OK EXPUNGE completed")
}

async fn open(script: Script) -> (Server, ImapSession) {
    let cert = test_cert(&[HOST]);
    let srv = start(script, &cert).await;
    let mut s = ImapSession::connect(
        &loopback_guard(),
        &ImapServer {
            host: HOST.into(),
            port: srv.port,
            security: Security::ImplicitTls,
        },
        &cert.trust(),
        Limits::default(),
    )
    .await
    .expect("connect");
    s.login(&Credentials::password(
        "alice@example.test",
        "correct horse",
    ))
    .await
    .expect("login");
    (srv, s)
}

/// The command lines after login (tags stripped).
fn sent(srv: &Server) -> Vec<String> {
    srv.commands()
        .into_iter()
        .map(|(_, l)| l.split_once(' ').map(|(_, r)| r.to_owned()).unwrap_or(l))
        .skip_while(|l| !l.starts_with("LOGIN"))
        .skip(1)
        .filter(|l| l != "CAPABILITY")
        .collect()
}

fn assert_no_global_expunge(srv: &Server) {
    for l in sent(srv) {
        assert!(
            !l.eq_ignore_ascii_case("EXPUNGE") && !l.eq_ignore_ascii_case("CLOSE"),
            "global expunge sent: {l}"
        );
    }
}

fn inbox() -> MailboxName {
    MailboxName::new("INBOX")
}

#[tokio::test]
async fn mutations_need_a_writable_mailbox_of_the_same_epoch() {
    let (srv, mut s) = open(script("IMAP4rev1 MOVE UIDPLUS")).await;
    let archive = MailboxName::new("Archive");
    // Nothing selected.
    assert_eq!(
        s.set_flag(uv(), &[nz(3)], SystemFlag::Seen, true).await,
        Err(ImapError::NotSelected)
    );
    // Read-only EXAMINE (the sync path) is never enough.
    s.examine(&inbox()).await.expect("examine");
    assert_eq!(
        s.move_messages(uv(), &[nz(3)], &archive).await,
        Err(ImapError::NotSelected)
    );
    // Another UIDVALIDITY epoch: the UIDs may name other messages.
    s.select(&inbox()).await.expect("select");
    let err = s.delete_permanently(nz(76), &[nz(3)]).await.unwrap_err();
    assert_eq!(err, ImapError::UidValidityMismatch);
    assert_eq!(
        ImapError::UidValidityMismatch.kind(),
        ProviderErrorKind::CursorInvalid
    );
    assert_eq!(
        s.move_messages(uv(), &[nz(3)], &inbox()).await,
        Err(ImapError::InvalidRequest)
    );
    let cmds = sent(&srv);
    assert!(
        cmds.iter().all(|l| !l.starts_with("UID")),
        "a refused mutation sends nothing: {cmds:?}"
    );
}

#[tokio::test]
async fn read_only_select_is_refused() {
    let s = script("IMAP4rev1 MOVE UIDPLUS").reply(
        "SELECT",
        SELECT_INBOX,
        "OK [READ-ONLY] shared folder",
    );
    let (_srv, mut s) = open(s).await;
    assert_eq!(s.select(&inbox()).await, Err(ImapError::PermissionDenied));
    assert_eq!(
        s.set_flag(uv(), &[nz(1)], SystemFlag::Seen, true).await,
        Err(ImapError::NotSelected)
    );
}

#[tokio::test]
async fn flags_are_a_desired_state() {
    let (srv, mut s) = open(script("IMAP4rev1")).await;
    s.select(&inbox()).await.expect("select");
    s.set_flag(uv(), &[nz(9), nz(3), nz(4), nz(3)], SystemFlag::Seen, true)
        .await
        .expect("seen");
    s.set_flag(uv(), &[nz(5)], SystemFlag::Flagged, false)
        .await
        .expect("unflag");
    s.set_flag(uv(), &[], SystemFlag::Answered, true)
        .await
        .expect("empty is a no-op");
    let cmds = sent(&srv);
    assert_eq!(
        cmds[1..],
        [
            "UID STORE 3:4,9 +FLAGS.SILENT (\\Seen)",
            "UID STORE 5 -FLAGS.SILENT (\\Flagged)",
        ]
    );
}

#[tokio::test]
async fn move_uses_move_and_copyuid() {
    let s = script("IMAP4rev1 MOVE UIDPLUS").reply(
        "UID MOVE",
        "* OK [COPYUID 501 3:4,9 100:102] Moved\r\n* 3 EXPUNGE\r\n* 3 EXPUNGE\r\n* 7 EXPUNGE\r\n",
        "OK MOVE completed",
    );
    let (srv, mut s) = open(s).await;
    s.select(&inbox()).await.expect("select");
    let out = s
        .move_messages(uv(), &[nz(9), nz(3), nz(4)], &MailboxName::new("Archive"))
        .await
        .expect("move");
    assert_eq!(out.method, MoveMethod::Move);
    assert_eq!(out.dest_uidvalidity, Some(nz(501)));
    assert_eq!(
        out.mapping,
        [(nz(3), nz(100)), (nz(4), nz(101)), (nz(9), nz(102))]
    );
    assert_eq!(sent(&srv)[1..], ["UID MOVE 3:4,9 \"Archive\""]);
    assert_no_global_expunge(&srv);
}

#[tokio::test]
async fn copy_and_safe_delete_with_uidplus() {
    let s = script("IMAP4rev1 UIDPLUS").reply(
        "UID COPY",
        "",
        "OK [COPYUID 501 3,9 40,41] COPY completed",
    );
    let (srv, mut s) = open(s).await;
    s.select(&inbox()).await.expect("select");
    let out = s
        .move_messages(uv(), &[nz(3), nz(9)], &MailboxName::new("Archive"))
        .await
        .expect("move");
    assert_eq!(out.method, MoveMethod::CopyExpunge);
    assert_eq!(out.mapping, [(nz(3), nz(40)), (nz(9), nz(41))]);
    assert_eq!(
        sent(&srv)[1..],
        [
            "STATUS \"Archive\" (UIDNEXT UIDVALIDITY)",
            "UID COPY 3,9 \"Archive\"",
            "UID STORE 3,9 +FLAGS.SILENT (\\Deleted)",
            "UID EXPUNGE 3,9",
        ]
    );
    assert_no_global_expunge(&srv);
}

#[tokio::test]
async fn copy_without_uidplus_only_marks_deleted() {
    let s = script("IMAP4rev1").reply("UID COPY", "", "OK COPY completed");
    let (srv, mut s) = open(s).await;
    s.select(&inbox()).await.expect("select");
    let out = s
        .move_messages(uv(), &[nz(3)], &MailboxName::new("Archive"))
        .await
        .expect("move");
    assert_eq!(out.method, MoveMethod::CopyMarkDeleted);
    assert!(out.mapping.is_empty() && out.dest_uidvalidity.is_none());
    assert_eq!(
        s.delete_permanently(uv(), &[nz(5)]).await,
        Ok(DeleteOutcome::MarkedDeleted)
    );
    assert_eq!(
        sent(&srv)[1..],
        [
            "STATUS \"Archive\" (UIDNEXT UIDVALIDITY)",
            "UID COPY 3 \"Archive\"",
            "UID STORE 3 +FLAGS.SILENT (\\Deleted)",
            "UID STORE 5 +FLAGS.SILENT (\\Deleted)",
        ]
    );
    assert_no_global_expunge(&srv);
}

#[tokio::test]
async fn failed_copy_marks_nothing() {
    let s =
        script("IMAP4rev1 UIDPLUS").reply("UID COPY", "", "NO [TRYCREATE] Mailbox does not exist");
    let (srv, mut s) = open(s).await;
    s.select(&inbox()).await.expect("select");
    assert_eq!(
        s.move_messages(uv(), &[nz(3)], &MailboxName::new("Gone"))
            .await,
        Err(ImapError::NoSuchMailbox)
    );
    let tried = [
        "STATUS \"Gone\" (UIDNEXT UIDVALIDITY)",
        "UID COPY 3 \"Gone\"",
    ];
    assert_eq!(sent(&srv)[1..], tried);
    // A refused copy left nothing to look for.
    let gone = MailboxName::new("Gone");
    let again = s.move_messages(uv(), &[nz(3)], &gone).await;
    assert_eq!(again, Err(ImapError::NoSuchMailbox));
    assert_eq!(sent(&srv)[3..], tried);
}

/// P20 root cause: the removal of two messages was refused after their copy. Asked for again, the copy that is still in
/// the destination is not made again; the one that left it is.
#[tokio::test]
async fn a_move_asked_for_again_copies_only_what_the_destination_does_not_hold() {
    let s = script("IMAP4rev1 UIDPLUS")
        .once("UID STORE", "", "NO [LIMIT] later")
        .reply(
            "UID FETCH 3,9 (UID FLAGS RFC822.SIZE)",
            "* 1 FETCH (UID 3 FLAGS (\\Flagged) RFC822.SIZE 300)\r\n\
             * 2 FETCH (UID 9 FLAGS () RFC822.SIZE 900)\r\n",
            "OK done",
        )
        .reply(
            "UID FETCH 40 (UID FLAGS RFC822.SIZE)",
            "* 7 FETCH (UID 40 FLAGS (\\Flagged) RFC822.SIZE 300)\r\n",
            "OK done",
        )
        .reply("UID SEARCH (UID 40:40 ", "* SEARCH 40\r\n", "OK done")
        .reply("UID SEARCH (UID 41:41 ", "* SEARCH\r\n", "OK done")
        .reply("UID COPY 3,9", "", "OK [COPYUID 77 3,9 40,41] done")
        .reply("UID COPY 9 ", "", "OK [COPYUID 77 9 42] done");
    let (srv, mut s) = open(s).await;
    s.select(&inbox()).await.expect("select");
    let archive = MailboxName::new("Archive");
    let uids = [nz(3), nz(9)];
    assert_eq!(
        s.move_messages(uv(), &uids, &archive).await,
        Err(ImapError::Throttled)
    );
    let from = sent(&srv).len();
    let out = s.move_messages(uv(), &uids, &archive).await.expect("move");
    assert_eq!(out.dest_uidvalidity, Some(uv()));
    assert_eq!(out.mapping, [(nz(3), nz(40)), (nz(9), nz(42))]);
    assert_eq!(
        sent(&srv)[from..],
        [
            "UID FETCH 3,9 (UID FLAGS RFC822.SIZE)",
            "EXAMINE \"Archive\"",
            "UID SEARCH (UID 40:40 UNDELETED)",
            "UID FETCH 40 (UID FLAGS RFC822.SIZE)",
            "EXAMINE \"Archive\"",
            "UID SEARCH (UID 41:41 UNDELETED)",
            "SELECT \"INBOX\"",
            "STATUS \"Archive\" (UIDNEXT UIDVALIDITY)",
            "UID COPY 9 \"Archive\"",
            "UID STORE 3,9 +FLAGS.SILENT (\\Deleted)",
            "UID EXPUNGE 3,9",
        ]
    );
    assert_no_global_expunge(&srv);
    // Finished: the same UIDs start over, without a look into the destination.
    let from = sent(&srv).len();
    s.move_messages(uv(), &uids, &archive).await.expect("move");
    assert!(sent(&srv)[from].starts_with("STATUS"));
}

/// Another equal message may have been copied since: a copy that was never reported cannot be told from it.
#[tokio::test]
async fn a_later_copy_into_the_destination_makes_an_unreported_one_doubtful() {
    let next = "* STATUS \"Archive\" (UIDNEXT 40 UIDVALIDITY 77)\r\n";
    let s = script("IMAP4rev1")
        .reply("STATUS", next, "OK done")
        .once("UID STORE 3", "", "NO [LIMIT] later")
        .reply("UID COPY", "", "OK COPY completed");
    let (srv, mut s) = open(s).await;
    s.select(&inbox()).await.expect("select");
    let archive = MailboxName::new("Archive");
    let refused = s.move_messages(uv(), &[nz(3)], &archive).await;
    assert_eq!(refused, Err(ImapError::Throttled));
    s.move_messages(uv(), &[nz(9)], &archive)
        .await
        .expect("move");
    let from = sent(&srv).len();
    s.move_messages(uv(), &[nz(3)], &archive)
        .await
        .expect("move");
    assert!(sent(&srv)[from].starts_with("STATUS"));
    let copies = sent(&srv);
    let copies = copies.iter().filter(|c| c.starts_with("UID COPY 3 "));
    assert_eq!(copies.count(), 2);
}

#[tokio::test]
async fn copyuid_larger_than_the_request_is_a_protocol_error() {
    let s = script("IMAP4rev1 UIDPLUS").reply(
        "UID COPY",
        "",
        "OK [COPYUID 501 1:5 40:44] COPY completed",
    );
    let (_srv, mut s) = open(s).await;
    s.select(&inbox()).await.expect("select");
    assert_eq!(
        s.copy(uv(), &[nz(3)], &MailboxName::new("Archive")).await,
        Err(ImapError::Protocol)
    );
}

#[tokio::test]
async fn delete_permanently_expunges_only_its_uids() {
    let (srv, mut s) = open(script("IMAP4rev1 UIDPLUS")).await;
    s.select(&MailboxName::new("Trash")).await.expect("select");
    assert_eq!(
        s.delete_permanently(uv(), &[nz(8), nz(7)]).await,
        Ok(DeleteOutcome::Expunged)
    );
    assert_eq!(
        sent(&srv)[1..],
        ["UID STORE 7:8 +FLAGS.SILENT (\\Deleted)", "UID EXPUNGE 7:8"]
    );
    assert_no_global_expunge(&srv);
}

const GMAIL: &str = "IMAP4rev1 X-GM-EXT-1 UIDPLUS MOVE SPECIAL-USE LIST-EXTENDED ESEARCH";
const LIST: &str = "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n\
* LIST (\\Archive \\HasNoChildren) \"/\" \"Old\"\r\n\
* LIST (\\HasNoChildren) \"/\" \"Projects\"\r\n\
* LIST (\\Noselect) \"/\" \"Shared\"\r\n\
* LIST (\\All \\HasNoChildren) \"/\" \"[Gmail]/T&APw-m Postalar\"\r\n";

#[tokio::test]
async fn archive_map_and_gmail_archive() {
    let s = script(GMAIL)
        .reply("LIST", LIST, "OK LIST completed")
        .reply(
            "UID MOVE 4:5 ",
            "* OK [COPYUID 12 4:5 40:41] ok\r\n",
            "OK MOVE completed",
        );
    let (srv, mut s) = open(s).await;
    let boxes = s.list_mailboxes().await.expect("list");
    let caps = s.capabilities().clone();
    let plain = provider_imap::ImapCapabilities::from_atoms(["IMAP4rev1"]);
    let no_move = provider_imap::ImapCapabilities::from_atoms(["IMAP4rev1", "X-GM-EXT-1"]);
    let projects = MailboxName::new("Projects");
    let all = ArchiveTarget::AllMail(MailboxName::new("[Gmail]/T&APw-m Postalar"));
    // Preset or user choice wins; a missing or non-selectable choice is not replaced silently.
    assert_eq!(
        archive_target(&caps, &boxes, Some(&projects)),
        ArchiveTarget::Folder(projects.clone())
    );
    assert_eq!(
        archive_target(&plain, &boxes, Some(&MailboxName::new("Shared"))),
        ArchiveTarget::Unavailable
    );
    // Gmail: the `\All` folder by its special use; hidden from IMAP, or without `MOVE`, there is no archive.
    assert_eq!(archive_target(&caps, &boxes, None), all);
    assert_eq!(
        archive_target(&caps, &boxes[..4], None),
        ArchiveTarget::Unavailable
    );
    for chosen in [None, Some(&projects)] {
        assert_eq!(
            archive_target(&no_move, &boxes, chosen),
            ArchiveTarget::Unavailable
        );
    }
    assert_eq!(
        archive_target(&plain, &boxes, None),
        ArchiveTarget::Folder(MailboxName::new("Old"))
    );
    assert_eq!(
        archive_target(&plain, &boxes[2..], None),
        ArchiveTarget::Unavailable
    );

    s.select(&inbox()).await.expect("select");
    let moved = s
        .archive(uv(), &[nz(4), nz(5)], &all)
        .await
        .expect("archive")
        .expect("a move");
    assert_eq!(moved.method, MoveMethod::Move);
    assert_eq!(moved.mapping, [(nz(4), nz(40)), (nz(5), nz(41))]);
    assert_eq!(
        s.archive(uv(), &[nz(4)], &ArchiveTarget::Unavailable).await,
        Err(ImapError::InvalidRequest)
    );
    s.select(&MailboxName::new("[Gmail]/Starred"))
        .await
        .expect("select");
    assert_eq!(
        s.archive(uv(), &[nz(4)], &all).await,
        Err(ImapError::NotSelected)
    );
    let cmds = sent(&srv);
    let uid_commands: Vec<&String> = cmds.iter().filter(|l| l.starts_with("UID")).collect();
    assert_eq!(
        uid_commands,
        ["UID MOVE 4:5 \"[Gmail]/T&APw-m Postalar\""],
        "no label store, \\Deleted or EXPUNGE"
    );
}

#[tokio::test]
async fn a_gmail_archive_without_move_sends_nothing() {
    let (srv, mut s) = open(script("IMAP4rev1 X-GM-EXT-1 UIDPLUS")).await;
    s.select(&inbox()).await.expect("select");
    for target in [
        ArchiveTarget::AllMail(MailboxName::new("[Gmail]/All Mail")),
        ArchiveTarget::Folder(MailboxName::new("Projects")),
    ] {
        assert_eq!(
            s.archive(uv(), &[nz(4)], &target).await,
            Err(ImapError::Unsupported)
        );
    }
    assert!(sent(&srv).iter().all(|l| !l.starts_with("UID")));
}

#[tokio::test]
async fn search_values_are_strings_and_results_are_bounded() {
    let s = script("IMAP4rev1").reply(
        "UID SEARCH",
        "* SEARCH 4 12 9 30 31 (MODSEQ 77)\r\n",
        "OK SEARCH completed",
    );
    let (srv, mut s) = open(s).await;
    assert_eq!(
        s.search(&SearchQuery::All, 10).await,
        Err(ImapError::NotSelected)
    );
    s.examine(&inbox()).await.expect("examine");
    let q = SearchQuery::And(vec![
        SearchQuery::From("x\" OR ALL".into()),
        SearchQuery::Or(
            Box::new(SearchQuery::Subject("a\r\nb".into())),
            Box::new(SearchQuery::Seen(false)),
        ),
        SearchQuery::Since(SearchDate::new(2026, 12, 1).unwrap()),
    ]);
    let r = s.search(&q, 3).await.expect("search");
    assert_eq!(r.uidvalidity, uv());
    assert_eq!(r.uids, [nz(12), nz(30), nz(31)]);
    assert_eq!(r.total, 5);
    assert!(r.truncated());
    let r = s
        .search(&SearchQuery::Subject("Çalışma ğüşiöç".into()), 100)
        .await
        .expect("utf-8 search");
    assert!(!r.truncated());
    assert_eq!(
        s.search(&SearchQuery::GmailRaw("has:attachment".into()), 10)
            .await,
        Err(ImapError::Unsupported)
    );
    let cmds = sent(&srv);
    let searches: Vec<&String> = cmds
        .iter()
        .filter(|l| l.starts_with("UID SEARCH"))
        .collect();
    assert_eq!(searches.len(), 2, "{cmds:?}");
    assert_eq!(
        searches[0],
        "UID SEARCH (FROM \"x\\\" OR ALL\" OR SUBJECT <literal 4> UNSEEN SINCE 1-Dec-2026)"
    );
    assert_eq!(
        searches[1],
        &format!(
            "UID SEARCH CHARSET UTF-8 SUBJECT <literal {}>",
            "Çalışma ğüşiöç".len()
        )
    );
    // EXAMINE only: searching never opens the mailbox read-write.
    assert!(cmds.iter().all(|l| !l.starts_with("SELECT")));
}

#[tokio::test]
async fn gmail_raw_search_and_esearch() {
    let s = script(GMAIL).reply(
        "UID SEARCH",
        "* ESEARCH (TAG \"T0004\") UID ALL 7:9,20 COUNT 4\r\n",
        "OK SEARCH completed (Success)",
    );
    let (srv, mut s) = open(s).await;
    s.examine(&inbox()).await.expect("examine");
    let r = s
        .search(&SearchQuery::GmailRaw("has:attachment from:ana".into()), 50)
        .await
        .expect("x-gm-raw");
    assert_eq!(r.uids, [7, 8, 9, 20].map(nz));
    assert_eq!(r.total, 4);
    assert!(sent(&srv).contains(&"UID SEARCH X-GM-RAW \"has:attachment from:ana\"".to_owned()));
}

#[tokio::test]
async fn refused_search_is_typed() {
    let s = script("IMAP4rev1").reply("UID SEARCH", "", "NO [BADCHARSET (US-ASCII)] charset");
    let (_srv, mut s) = open(s).await;
    s.examine(&inbox()).await.expect("examine");
    let err = s
        .search(&SearchQuery::Text("ü".into()), 10)
        .await
        .unwrap_err();
    assert_eq!(err, ImapError::CommandRefused);
    assert!(!err.to_string().contains("charset"));
}

// P8.09 (blueprint §8.5): a draft is appended to Drafts with `\Draft` + `\Seen`; an edit appends the new version
// first and then removes exactly the previous copy's UID — never a global `EXPUNGE`, never across epochs.
#[tokio::test]
async fn save_draft_appends_then_removes_only_the_previous_copy() {
    let drafts = MailboxName::new("Drafts");
    let raw = b"From: a@example.test\r\nSubject: draft\r\n\r\nhello\r\n";
    let s =
        script("IMAP4rev1 UIDPLUS").reply("APPEND", "", "OK [APPENDUID 77 31] APPEND completed");
    let (srv, mut s) = open(s).await;
    let first = s.save_draft(&drafts, raw, None).await.expect("save");
    assert_eq!(
        first,
        DraftSaved {
            appended: Some((uv(), nz(31))),
            replaced: ReplacedDraft::Nothing
        }
    );
    let edit = s
        .save_draft(&drafts, raw, Some((uv(), nz(30))))
        .await
        .expect("edit");
    assert_eq!(
        edit.replaced,
        ReplacedDraft::Removed(DeleteOutcome::Expunged)
    );
    let cmds = sent(&srv);
    let n = raw.len();
    assert_eq!(
        cmds,
        [
            format!("APPEND \"Drafts\" (\\Draft \\Seen) <literal {n}>"),
            format!("APPEND \"Drafts\" (\\Draft \\Seen) <literal {n}>"),
            "SELECT \"Drafts\"".to_owned(),
            "UID STORE 30 +FLAGS.SILENT (\\Deleted)".to_owned(),
            "UID EXPUNGE 30".to_owned(),
        ]
    );
    assert_no_global_expunge(&srv);

    // A new Drafts epoch: the old UID may name another message, so nothing is removed.
    let stale = s
        .save_draft(&drafts, raw, Some((nz(76), nz(30))))
        .await
        .expect("stale");
    assert_eq!(stale.replaced, ReplacedDraft::StaleEpoch);
    assert!(
        !sent(&srv)[5..].iter().any(|l| l.starts_with("UID")),
        "nothing removed across epochs"
    );
}

#[tokio::test]
async fn save_draft_without_uidplus_marks_the_previous_copy_and_refused_append_removes_nothing() {
    let drafts = MailboxName::new("Drafts");
    let s = script("IMAP4rev1").reply("APPEND", "", "OK APPEND completed");
    let (srv, mut s) = open(s).await;
    let saved = s
        .save_draft(&drafts, b"Subject: x\r\n\r\ny\r\n", Some((uv(), nz(4))))
        .await
        .expect("save");
    assert_eq!(saved.appended, None);
    assert_eq!(
        saved.replaced,
        ReplacedDraft::Removed(DeleteOutcome::MarkedDeleted)
    );
    assert_eq!(
        sent(&srv).last().unwrap(),
        "UID STORE 4 +FLAGS.SILENT (\\Deleted)"
    );
    assert_no_global_expunge(&srv);

    let s = script("IMAP4rev1 UIDPLUS").reply("APPEND", "", "NO [OVERQUOTA] quota exceeded");
    let (srv, mut s) = open(s).await;
    assert!(
        s.save_draft(&drafts, b"Subject: x\r\n\r\ny\r\n", Some((uv(), nz(4))))
            .await
            .is_err()
    );
    assert!(
        sent(&srv)
            .iter()
            .all(|l| !l.starts_with("UID") && !l.starts_with("SELECT")),
        "the previous copy stays when the new one was not written"
    );
}
