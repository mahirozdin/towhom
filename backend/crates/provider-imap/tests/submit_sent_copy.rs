// SPDX-License-Identifier: AGPL-3.0-only
//! P8.27 acceptance against a scripted IMAP server and a scripted SMTP submission server: after a definite SMTP
//! accept the adapter removes the draft only when a sender-side copy in Sent is confirmed
//! (`.claude/rules/sync-send.md`). Otherwise the draft stays, so the sender never loses the only copy.
//!
//! * `ClientAppends`, a `\Drafts` mailbox but a Sent folder without a special-use marker (none mapped): no
//!   `APPEND`, and no `\Deleted` store or `UID EXPUNGE` on the draft.
//! * `ClientAppends`, Sent mapped, the `APPEND` refused: the draft stays.
//! * `ClientAppends`, Sent mapped, the `APPEND` accepted: the draft is removed (`UID EXPUNGE` of exactly its UID).
//! * `ProviderSaves`: the draft is removed only when Sent holds a message with the submission's `Message-ID`,
//!   looked up from Sent's `UIDNEXT` taken before the submission.
//!
//! P20.04 (ADR-0031): the mail goes out under a `Message-ID` of its own, `<operation@from-domain>` — on the wire, in
//! the appended Sent copy and in the Sent lookup — and nothing else of the draft changes; `remove_draft` removes only
//! the draft itself.
//!
//! P20.20: `file_sent_copy` appends the copy that was refused at the submission, without a second submission.
//!
//! P20.08: the lookup before a send reads each message of Sent once per epoch, and confirms a remembered hit at the
//! provider.

mod support;

use std::sync::{Arc, Mutex};

use domain::capability::SentCopy;
use domain::error::ProviderErrorKind;
use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use provider_core::{AccountRef, ProviderAdapter, ProviderRef, SubmissionOutcome};
use provider_imap::{
    AdapterConfig, Credentials, ImapAdapter, ImapServer, Login, LoginSource, Security, SmtpServer,
};
use support::smtp::{AfterData, SmtpScript, start as start_smtp};
use support::{LiveFolder, Script, ScriptFolder, ServerTls, loopback_guard, start, test_cert};

const HOST: &str = "mail.example.test";
const MESSAGE_ID: &str = "<p827-draft@towhom.test>";
/// The id the submission carries: the operation at the `From` domain.
const OUTGOING_ID: &str = "<01900000-0000-7000-8000-0000000000d1@example.test>";

fn account() -> AccountRef {
    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct: MailboxAccountId = "01900000-0000-7000-8000-0000000000a1".parse().unwrap();
    AccountRef::new(org, acct)
}

fn op() -> OperationId {
    "01900000-0000-7000-8000-0000000000d1".parse().unwrap()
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

fn draft_raw() -> String {
    format!(
        "From: Alice <alice@example.test>\r\nTo: Bob <bob@example.test>\r\nSubject: P8.27\r\n\
         Message-ID: {MESSAGE_ID}\r\nDate: Wed, 16 Dec 2026 10:00:00 +0000\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\nThe only copy.\r\n"
    )
}

/// What the scripted IMAP server lists: `Drafts` always carries `\Drafts`; `Sent Items` carries `\Sent` only
/// when `sent_marked`.
fn imap_script(sent_marked: bool) -> Script {
    imap_script_of(sent_marked, &draft_raw())
}

/// [`imap_script`] whose draft (UID 5) is `raw`.
fn imap_script_of(sent_marked: bool, raw: &str) -> Script {
    let sent_attr = if sent_marked { "\\Sent " } else { "" };
    let mailbox = "* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n* 1 EXISTS\r\n\
                   * OK [UIDVALIDITY 7] UIDs valid\r\n* OK [UIDNEXT 10] Predicted next UID\r\n";
    Script::new(ServerTls::Implicit, "IMAP4rev1 UIDPLUS SPECIAL-USE")
        .reply(
            "LIST",
            &format!(
                "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n\
                 * LIST (\\HasNoChildren \\Drafts) \"/\" \"Drafts\"\r\n\
                 * LIST ({sent_attr}\\HasNoChildren) \"/\" \"Sent Items\"\r\n"
            ),
            "OK LIST completed",
        )
        .reply("EXAMINE", mailbox, "OK [READ-ONLY] EXAMINE completed")
        .reply("SELECT", mailbox, "OK [READ-WRITE] SELECT completed")
        .reply(
            "UID FETCH 5 (UID FLAGS BODY.PEEK[])",
            &format!(
                "* 1 FETCH (UID 5 FLAGS (\\Draft \\Seen) BODY[] {{{}}}\r\n{raw})\r\n",
                raw.len()
            ),
            "OK UID FETCH completed",
        )
        // The Sent lookup finds nothing unless a test overrides it.
        .listing(1, "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])", "")
        .listing(10, "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])", "")
        .reply("APPEND", "", "OK [APPENDUID 7 10] APPEND completed")
        .reply("UID STORE", "", "OK STORE completed")
        .reply("UID EXPUNGE", "", "OK EXPUNGE completed")
}

/// The scripted servers with an adapter over them, and the key of the draft (`Drafts`, UIDVALIDITY 7, UID 5).
struct Setup {
    imap: support::Server,
    smtp: support::smtp::SmtpServerHandle,
    adapter: ImapAdapter<support::Loopback, TestLogin>,
    folders: Vec<FolderId>,
}

impl Setup {
    async fn new(script: Script, smtp: SmtpScript, sent_copy: SentCopy) -> Self {
        let cert = test_cert(&[HOST]);
        let imap = start(script, &cert).await;
        let smtp = start_smtp(smtp, &cert).await;
        let mut config = AdapterConfig::new(
            ImapServer {
                host: HOST.into(),
                port: imap.port,
                security: Security::ImplicitTls,
            },
            Some(SmtpServer {
                host: HOST.into(),
                port: smtp.port,
                security: Security::ImplicitTls,
            }),
        );
        config.trust = cert.trust();
        config.sent_copy = sent_copy;
        let acct = account();
        let adapter = ImapAdapter::new(acct, Arc::new(loopback_guard()), config, TestLogin);
        let listed = adapter.list_folders(&acct).await.expect("list folders");
        let names: Vec<String> = listed
            .iter()
            .map(|(id, ..)| id.as_str().to_owned())
            .collect();
        assert_eq!(names, ["INBOX", "Drafts", "Sent Items"]);
        let folders: Vec<FolderId> = (0..names.len())
            .map(|i| {
                format!("01900000-0000-7000-8000-0000000010{i:02x}")
                    .parse()
                    .unwrap()
            })
            .collect();
        adapter.use_folder_map(
            names
                .iter()
                .map(String::as_str)
                .zip(folders.iter().copied()),
        );
        Self {
            imap,
            smtp,
            adapter,
            folders,
        }
    }

    /// UID 5 of folder `folder` (index in `INBOX`, `Drafts`, `Sent Items`) in epoch `uidvalidity`.
    fn key(&self, folder: usize, uidvalidity: u32) -> ProviderRef {
        ProviderRef::new(
            account(),
            provider_core::ProviderKey::Imap(domain::provider::ImapKey {
                account: account().account(),
                folder: self.folders[folder],
                uidvalidity: uidvalidity.try_into().unwrap(),
                uid: 5.try_into().unwrap(),
                gm_msgid: None,
            }),
        )
    }

    async fn submit(&self) -> Result<SubmissionOutcome, provider_core::ProviderError> {
        self.adapter.submit(&self.key(1, 7), op()).await
    }

    fn commands(&self) -> Vec<String> {
        self.imap.commands().into_iter().map(|(_, l)| l).collect()
    }
}

fn smtp_script() -> SmtpScript {
    SmtpScript::new(ServerTls::Implicit, &["AUTH PLAIN LOGIN", "8BITMIME"])
}

/// P21.06: the limit the servers announce is known without a sign-in at the submission server and without a mail.
#[tokio::test]
async fn the_message_limit_is_the_smaller_announced_one() {
    let announcing = |ehlo: &[&str], imap: &str| {
        let mut script = imap_script(true);
        script.caps_post_auth = format!("{} {imap}", script.caps_post_auth);
        (script, SmtpScript::new(ServerTls::Implicit, ehlo))
    };
    for (size, append, limit) in [
        ("SIZE 35882577", "", Some(35_882_577)),
        ("SIZE 35882577", "APPENDLIMIT=20000000", Some(20_000_000)),
        ("SIZE", "", None),
        ("SIZE 0", "", None),
    ] {
        let (imap, smtp) = announcing(&["AUTH PLAIN LOGIN", size], append);
        let t = Setup::new(imap, smtp, SentCopy::ProviderSaves).await;
        assert_eq!(
            t.adapter.message_limit(&account()).await.expect("limit"),
            limit,
            "{size} {append}"
        );
        assert!(t.smtp.payloads().is_empty());
    }
}

/// P21.06: a refusal for the size, before or after `DATA`, is final and has its own code; another `552` has not.
#[tokio::test]
async fn a_size_refusal_at_submission_has_its_own_code() {
    let blocked = "552 5.7.0 This message was blocked";
    let too_big = "552 5.3.4 Your message exceeded the size limits";
    for (smtp, kind) in [
        (
            smtp_script().reply("MAIL", too_big),
            ProviderErrorKind::MessageTooLarge,
        ),
        (
            smtp_script().reply("MAIL", blocked),
            ProviderErrorKind::Permanent,
        ),
        (ends_with(too_big), ProviderErrorKind::MessageTooLarge),
        (ends_with(blocked), ProviderErrorKind::Permanent),
    ] {
        let t = Setup::new(imap_script(true), smtp, SentCopy::ProviderSaves).await;
        assert_eq!(t.submit().await.unwrap_err().kind(), kind);
        assert!(!draft_removed(&t.commands()));
    }
}

fn ends_with(reply: &str) -> SmtpScript {
    let mut script = smtp_script();
    script.after_data = AfterData::Reply(reply.into());
    script
}

/// P21.06: a mailbox that takes no message of this size (`[TOOBIG]`, or over its `APPENDLIMIT`).
#[tokio::test]
async fn a_draft_the_mailbox_refuses_for_its_size_has_its_own_code() {
    let toobig = imap_script(true).once("APPEND", "", "NO [TOOBIG] Message too large");
    let mut limited = imap_script(true);
    limited.caps_post_auth += " APPENDLIMIT=10";
    for script in [toobig, limited] {
        let t = Setup::new(script, smtp_script(), SentCopy::ProviderSaves).await;
        let draft = provider_core::DraftMessage::new(draft_raw().into_bytes());
        let refused = t.adapter.save_draft(&account(), &draft, None).await;
        assert_eq!(
            refused.unwrap_err().kind(),
            ProviderErrorKind::MessageTooLarge
        );
    }
}

/// Runs one submission of the draft (`Drafts`, UIDVALIDITY 7, UID 5) and returns every IMAP command line.
async fn submit(script: Script, sent_copy: SentCopy) -> Vec<String> {
    let t = Setup::new(script, smtp_script(), sent_copy).await;
    assert_eq!(
        t.submit().await.expect("submit"),
        SubmissionOutcome::Accepted
    );
    assert_eq!(t.smtp.payloads().len(), 1, "submitted once over SMTP");
    t.commands()
}

/// The one submitted message.
fn wire(t: &Setup) -> String {
    let payloads = t.smtp.payloads();
    assert_eq!(payloads.len(), 1);
    String::from_utf8(payloads[0].clone()).unwrap()
}

/// Sent (from `UIDNEXT` 10 on) holds one message with `id`.
fn sent_holds(script: Script, id: &str) -> Script {
    let header = format!("Message-ID: {id}\r\n\r\n");
    script.listing(
        10,
        "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
        &format!(
            "* 2 FETCH (UID 10 BODY[HEADER.FIELDS (MESSAGE-ID)] {{{}}}\r\n{header})\r\n",
            header.len()
        ),
    )
}

/// P22.45: the accept is told when the server gave it; the Sent copy, the draft and the goodbye come after it. A refused
/// submission and one without a final reply tell nothing.
#[tokio::test]
async fn an_accept_is_told_before_the_sent_copy_and_the_draft_are_dealt_with() {
    for mode in [SentCopy::ClientAppends, SentCopy::ProviderSaves] {
        let mut script = imap_script(true);
        if mode == SentCopy::ProviderSaves {
            script = sent_holds(script, OUTGOING_ID);
        }
        let t = Setup::new(script, smtp_script(), mode).await;
        let told: Mutex<Vec<(usize, bool)>> = Mutex::default();
        let tell = || {
            let goodbye = t.smtp.lines().iter().any(|l| l == "QUIT");
            told.lock().unwrap().push((t.commands().len(), goodbye));
        };
        let sent = t.adapter.submit_telling(&t.key(1, 7), op(), &tell).await;
        assert_eq!(sent, Ok(SubmissionOutcome::Accepted));
        let told = told.lock().unwrap().clone();
        let [(at, false)] = told[..] else {
            panic!("once, before QUIT: {told:?}")
        };
        let cmds = t.commands();
        let (before, after) = cmds.split_at(at);
        assert!(!appended(before) && !draft_removed(before), "{before:?}");
        assert_eq!(appended(after), mode == SentCopy::ClientAppends);
        assert!(draft_removed(after), "{after:?}");
        println!(
            "{mode:?}: {} IMAP commands before the accept, {} after it",
            before.len(),
            after.len()
        );
    }
    let mut silent = smtp_script();
    silent.after_data = AfterData::Close;
    for smtp in [smtp_script().reply("MAIL", "451 later"), silent] {
        let t = Setup::new(imap_script(true), smtp, SentCopy::ClientAppends).await;
        let tell = || panic!("nothing was accepted");
        let sent = t.adapter.submit_telling(&t.key(1, 7), op(), &tell).await;
        assert!(sent.is_err());
    }
}

fn appended(cmds: &[String]) -> bool {
    cmds.iter().any(|l| l.contains(" APPEND "))
}

fn draft_removed(cmds: &[String]) -> bool {
    cmds.iter()
        .any(|l| l.contains("UID STORE") || l.contains("UID EXPUNGE") || l.ends_with(" EXPUNGE"))
}

#[tokio::test]
async fn client_appends_without_a_mapped_sent_folder_keeps_the_draft() {
    let cmds = submit(imap_script(false), SentCopy::ClientAppends).await;
    assert!(!appended(&cmds), "nowhere to append: {cmds:?}");
    assert!(
        !draft_removed(&cmds),
        "the draft is the only sender-side copy and must stay: {cmds:?}"
    );
}

#[tokio::test]
async fn client_appends_with_a_refused_sent_append_keeps_the_draft() {
    let script = imap_script(true).reply("APPEND", "", "NO [OVERQUOTA] Quota exceeded");
    let cmds = submit(script, SentCopy::ClientAppends).await;
    assert!(appended(&cmds), "{cmds:?}");
    assert!(!draft_removed(&cmds), "no confirmed Sent copy: {cmds:?}");
}

#[tokio::test]
async fn client_appends_with_a_confirmed_sent_copy_removes_the_draft() {
    let cmds = submit(imap_script(true), SentCopy::ClientAppends).await;
    assert!(
        cmds.iter()
            .any(|l| l.contains("APPEND \"Sent Items\" (\\Seen)")),
        "{cmds:?}"
    );
    assert!(
        cmds.iter()
            .any(|l| l.ends_with("UID STORE 5 +FLAGS.SILENT (\\Deleted)")),
        "{cmds:?}"
    );
    assert!(
        cmds.iter().any(|l| l.ends_with("UID EXPUNGE 5")),
        "{cmds:?}"
    );
}

#[tokio::test]
async fn provider_saves_without_a_found_sent_copy_keeps_the_draft() {
    let cmds = submit(imap_script(true), SentCopy::ProviderSaves).await;
    assert!(!appended(&cmds), "the provider keeps the copy: {cmds:?}");
    assert!(
        cmds.iter().any(|l| l.contains("UID SEARCH UID 10:*")),
        "looked up from Sent's UIDNEXT before the submission: {cmds:?}"
    );
    assert!(!draft_removed(&cmds), "no confirmed Sent copy: {cmds:?}");
}

#[tokio::test]
async fn provider_saves_without_a_mapped_sent_folder_keeps_the_draft() {
    let cmds = submit(imap_script(false), SentCopy::ProviderSaves).await;
    assert!(!appended(&cmds), "{cmds:?}");
    assert!(
        !draft_removed(&cmds),
        "nothing to confirm against: {cmds:?}"
    );
}

#[tokio::test]
async fn provider_saves_with_a_found_sent_copy_removes_the_draft() {
    let script = sent_holds(imap_script(true), OUTGOING_ID);
    let cmds = submit(script, SentCopy::ProviderSaves).await;
    assert!(!appended(&cmds), "{cmds:?}");
    assert!(
        cmds.iter().any(|l| l.ends_with("UID EXPUNGE 5")),
        "{cmds:?}"
    );
}

#[tokio::test]
async fn the_mail_carries_its_own_message_id_and_nothing_else_changes() {
    let t = Setup::new(imap_script(true), smtp_script(), SentCopy::ProviderSaves).await;
    t.submit().await.expect("submit");
    assert_ne!(OUTGOING_ID, MESSAGE_ID);
    assert_eq!(wire(&t), draft_raw().replace(MESSAGE_ID, OUTGOING_ID));
}

#[tokio::test]
async fn a_sent_message_with_only_the_drafts_id_keeps_the_draft() {
    let cmds = submit(
        sent_holds(imap_script(true), MESSAGE_ID),
        SentCopy::ProviderSaves,
    )
    .await;
    assert!(
        !draft_removed(&cmds),
        "not the mail that was sent: {cmds:?}"
    );
}

#[tokio::test]
async fn the_appended_sent_copy_carries_the_mails_message_id() {
    let t = Setup::new(imap_script(true), smtp_script(), SentCopy::ClientAppends).await;
    t.submit().await.expect("submit");
    let copies = t.imap.literals();
    assert_eq!(copies.len(), 1, "one Sent copy");
    assert_eq!(
        String::from_utf8(copies[0].clone()).unwrap(),
        draft_raw().replace(MESSAGE_ID, OUTGOING_ID)
    );
}

#[tokio::test]
async fn a_reply_keeps_its_threading_headers_and_its_bcc_stays_off_the_wire() {
    let draft = format!(
        "From: Alice <alice@example.test>\r\nTo: Bob <bob@example.test>\r\nBcc: carol@example.test\r\n\
         Subject: =?UTF-8?B?xLDFn8OnaSDDvGNyZXRpIMSxxJ/DvMWfw7bDpw==?=\r\n\
         In-Reply-To: <parent@other.test>\r\n\
         References: <root@other.test>\r\n <mid@other.test>\r\n\t<parent@other.test>\r\n\
         message-id:\r\n {MESSAGE_ID}\r\nDate: Wed, 16 Dec 2026 10:00:00 +0000\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\nMessage-ID: {MESSAGE_ID} in the body stays.\r\n"
    );
    let sent = draft.replace(
        &format!("message-id:\r\n {MESSAGE_ID}\r\n"),
        &format!("Message-ID: {OUTGOING_ID}\r\n"),
    );
    let t = Setup::new(
        imap_script_of(true, &draft),
        smtp_script(),
        SentCopy::ClientAppends,
    )
    .await;
    t.submit().await.expect("submit");
    assert_eq!(wire(&t), sent.replace("Bcc: carol@example.test\r\n", ""));
    assert!(
        t.smtp
            .lines()
            .iter()
            .any(|l| l.contains("carol@example.test")),
        "the blind recipient is in the envelope"
    );
    assert_eq!(
        String::from_utf8(t.imap.literals()[0].clone()).unwrap(),
        sent,
        "the Sent copy keeps Bcc"
    );
}

#[tokio::test]
async fn an_internationalized_from_domain_gets_an_ascii_message_id() {
    // The draft composer puts the sender's domain into the draft's own id, so that one is not ASCII either.
    for (draft_id, outgoing_domain) in [
        ("<d1@örnek.test>", "towhom.invalid"),
        ("<d1@mail.example.test>", "mail.example.test"),
    ] {
        let draft = draft_raw()
            .replace("alice@example.test", "ayşe@örnek.test")
            .replace(MESSAGE_ID, draft_id);
        let t = Setup::new(
            imap_script_of(true, &draft),
            SmtpScript::new(
                ServerTls::Implicit,
                &["AUTH PLAIN LOGIN", "8BITMIME", "SMTPUTF8"],
            ),
            SentCopy::ProviderSaves,
        )
        .await;
        t.submit().await.expect("submit");
        let expected = format!("<{}@{outgoing_domain}>", op());
        assert_eq!(wire(&t), draft.replace(draft_id, &expected));
    }
}

#[tokio::test]
async fn a_draft_without_one_usable_id_or_with_the_mails_id_is_refused_before_smtp() {
    let line = format!("Message-ID: {MESSAGE_ID}\r\n");
    for draft in [
        draft_raw().replace(&line, ""),
        draft_raw().replace(&line, "Message-ID: \r\n"),
        draft_raw().replace(
            &line,
            &format!("{line}Message-ID: <second@towhom.test>\r\n"),
        ),
        // One id for both: Gmail would keep no Sent copy, so nothing is sent.
        draft_raw().replace(MESSAGE_ID, OUTGOING_ID),
        draft_raw().replace(MESSAGE_ID, &OUTGOING_ID.replace("example", "EXAMPLE")),
    ] {
        let t = Setup::new(
            imap_script_of(true, &draft),
            smtp_script(),
            SentCopy::ProviderSaves,
        )
        .await;
        let e = t.submit().await.expect_err("refused");
        assert_eq!(e.kind(), provider_core::ProviderErrorKind::Permanent);
        assert!(t.smtp.commands().is_empty(), "nothing reached SMTP");
        assert!(!draft_removed(&t.commands()));
    }
}

#[tokio::test]
async fn the_announced_message_id_is_the_submitted_one_on_every_attempt() {
    // Attempt 1 is refused before the message is sent, attempt 2 goes out: the id asked for before each attempt (from
    // a header fetch) is the one on the wire.
    let raw = draft_raw();
    let head = &raw[..raw.find("\r\n\r\n").unwrap() + 4];
    let draft_id = MESSAGE_ID.trim_matches(['<', '>']);
    let refusing = Setup::new(
        imap_script(true),
        smtp_script().reply("MAIL", "451 4.3.0 try again later"),
        SentCopy::ProviderSaves,
    )
    .await;
    let accepting = Setup::new(imap_script(true), smtp_script(), SentCopy::ProviderSaves).await;
    for t in [&refusing, &accepting] {
        let id = t
            .adapter
            .outgoing_message_id(&account(), op(), head.as_bytes(), draft_id)
            .await
            .unwrap();
        assert_eq!(id, OUTGOING_ID);
    }
    let e = refusing.submit().await.expect_err("451");
    assert_eq!(e.kind(), provider_core::ProviderErrorKind::Transient);
    assert!(refusing.smtp.payloads().is_empty());
    accepting.submit().await.expect("submit");
    assert!(wire(&accepting).contains(&format!("\r\nMessage-ID: {OUTGOING_ID}\r\n")));
}

#[tokio::test]
async fn a_refused_sent_copy_is_filed_later_without_a_second_submission() {
    // Bcc and non-ASCII text: the later copy is the one the submission would have filed.
    let draft = draft_raw()
        .replace("To: Bob", "Bcc: carol@example.test\r\nTo: Bob")
        .replace("The only copy.", "Tek kopya: \u{15f}\u{131}\u{11f}.");
    let script =
        imap_script_of(true, &draft).once("APPEND", "", "NO [UNAVAILABLE] Try again later");
    let t = Setup::new(script, smtp_script(), SentCopy::ClientAppends).await;
    assert_eq!(t.submit().await, Ok(SubmissionOutcome::Accepted));
    let refused = t.imap.literals().len();
    t.adapter
        .file_sent_copy(&t.key(1, 7), op())
        .await
        .expect("filed");
    let copies = t.imap.literals();
    assert_eq!(copies.len(), refused + 1, "one more APPEND");
    assert_eq!(
        String::from_utf8(copies[refused].clone()).unwrap(),
        draft.replace(MESSAGE_ID, OUTGOING_ID)
    );
    let cmds = t.commands();
    let last = cmds.iter().rfind(|l| l.contains(" APPEND ")).unwrap();
    assert!(last.contains("APPEND \"Sent Items\" (\\Seen)"), "{last}");
    assert_eq!(t.smtp.payloads().len(), 1, "one submission");
    assert!(!draft_removed(&cmds), "the worker removes the draft later");
}

#[tokio::test]
async fn a_sent_copy_is_filed_only_when_it_is_missing_and_ours_to_file() {
    let header = format!("Message-ID: {OUTGOING_ID}\r\n\r\n");
    // The refused APPEND did store the copy (its answer was lost).
    let present = imap_script(true).listing(
        1,
        "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
        &format!(
            "* 1 FETCH (UID 1 BODY[HEADER.FIELDS (MESSAGE-ID)] {{{}}}\r\n{header})\r\n",
            header.len()
        ),
    );
    let gone = imap_script(true).once(
        "UID FETCH 5 (UID FLAGS BODY.PEEK[])",
        "",
        "OK UID FETCH completed",
    );
    for (script, copy, expected, case) in [
        (present, SentCopy::ClientAppends, Ok(()), "already there"),
        (
            imap_script(true),
            SentCopy::ProviderSaves,
            Ok(()),
            "the provider keeps it",
        ),
        (
            gone,
            SentCopy::ClientAppends,
            Err(ProviderErrorKind::NotFound),
            "draft gone",
        ),
        (
            imap_script(false),
            SentCopy::ClientAppends,
            Err(ProviderErrorKind::Unsupported),
            "no Sent folder",
        ),
    ] {
        let t = Setup::new(script, smtp_script(), copy).await;
        let filed = t.adapter.file_sent_copy(&t.key(1, 7), op()).await;
        assert_eq!(filed.map_err(|e| e.kind()), expected, "{case}");
        assert!(!appended(&t.commands()), "{case}: {:?}", t.commands());
        assert!(t.smtp.commands().is_empty(), "{case}");
    }
}

/// The header fetch of UID 5 answers `raw`'s header block (`None`: the UID is gone).
fn uid5_header(raw: Option<&str>) -> Script {
    let untagged = raw.map_or(String::new(), |raw| {
        let head = &raw[..raw.find("\r\n\r\n").unwrap() + 4];
        format!(
            "* 1 FETCH (UID 5 FLAGS (\\Draft \\Seen) BODY[HEADER] {{{}}}\r\n{head})\r\n",
            head.len()
        )
    });
    imap_script(true).reply(
        "UID FETCH 5 (UID FLAGS BODY.PEEK[HEADER])",
        &untagged,
        "OK UID FETCH completed",
    )
}

#[tokio::test]
async fn remove_draft_expunges_exactly_the_draft() {
    let raw = draft_raw();
    let t = Setup::new(
        uid5_header(Some(&raw)),
        smtp_script(),
        SentCopy::ProviderSaves,
    )
    .await;
    t.adapter
        .remove_draft(&t.key(1, 7), MESSAGE_ID.trim_matches(['<', '>']))
        .await
        .expect("removed");
    let cmds = t.commands();
    let writes: Vec<&str> = cmds
        .iter()
        .filter(|l| l.contains("STORE") || l.contains("EXPUNGE"))
        .map(|l| l.split_once(' ').unwrap().1)
        .collect();
    assert_eq!(
        writes,
        ["UID STORE 5 +FLAGS.SILENT (\\Deleted)", "UID EXPUNGE 5"]
    );
}

#[tokio::test]
async fn remove_draft_touches_nothing_that_is_not_the_draft() {
    let raw = draft_raw();
    let other = raw.replace(MESSAGE_ID, "<another@towhom.test>");
    let without = raw.replace(&format!("Message-ID: {MESSAGE_ID}\r\n"), "");
    // (what UID 5 holds, folder index, UIDVALIDITY of the key)
    for (header, folder, epoch, case) in [
        (Some(other.as_str()), 1, 7, "another message at that UID"),
        (Some(without.as_str()), 1, 7, "a message without an id"),
        (None, 1, 7, "already gone"),
        (Some(raw.as_str()), 1, 6, "another UIDVALIDITY"),
        (Some(raw.as_str()), 0, 7, "not the Drafts folder"),
        (Some(raw.as_str()), 2, 7, "the Sent folder"),
    ] {
        let t = Setup::new(uid5_header(header), smtp_script(), SentCopy::ProviderSaves).await;
        t.adapter
            .remove_draft(&t.key(folder, epoch), MESSAGE_ID.trim_matches(['<', '>']))
            .await
            .unwrap_or_else(|e| panic!("{case}: {e}"));
        assert!(!draft_removed(&t.commands()), "{case}: {:?}", t.commands());
    }
}

/// Sent holds the UIDs 1 to `n` (Message-IDs `<m{uid}@example.test>`); the handle changes it while the server runs.
async fn sent_of(n: u32) -> (Setup, Arc<Mutex<LiveFolder>>) {
    let live = Arc::<Mutex<LiveFolder>>::default();
    let mut script = imap_script(true);
    script.folder = Some(ScriptFolder {
        uids: (1..=n).collect(),
        live: live.clone(),
        ..ScriptFolder::default()
    });
    (
        Setup::new(script, smtp_script(), SentCopy::ProviderSaves).await,
        live,
    )
}

/// The UIDs in Sent whose Message-ID is `<m{n}@example.test>`.
async fn lookup(t: &Setup, n: u32) -> Vec<u32> {
    t.adapter
        .find_by_message_id(&account(), t.folders[2], &format!("m{n}@example.test"))
        .await
        .expect("lookup")
        .into_iter()
        .map(|k| match k {
            provider_core::ProviderKey::Imap(k) => k.uid.get(),
            other => panic!("not an IMAP key: {other:?}"),
        })
        .collect()
}

/// The message commands sent since `from`, without their tags.
fn uid_commands(t: &Setup, from: usize) -> Vec<String> {
    t.commands()[from..]
        .iter()
        .filter_map(|l| l.split_once(' ').map(|(_, r)| r.to_owned()))
        .filter(|l| l.starts_with("UID "))
        .collect()
}

#[tokio::test]
async fn a_second_sent_lookup_reads_only_newer_messages() {
    let (t, live) = sent_of(5_000).await;
    assert_eq!(lookup(&t, 9_999).await, Vec::<u32>::new());
    // The copy of an earlier send arrived meanwhile.
    live.lock().unwrap().waiting.push(5_001);
    let before = t.commands().len();
    assert_eq!(lookup(&t, 5_001).await, [5_001]);
    let items = "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])";
    assert_eq!(
        uid_commands(&t, before),
        [
            "UID SEARCH UID 5001:*".to_owned(),
            format!("UID FETCH 5001 {items}")
        ]
    );
    // An older message is still found: remembered, then read again to be sure.
    let before = t.commands().len();
    assert_eq!(lookup(&t, 42).await, [42]);
    assert_eq!(
        uid_commands(&t, before),
        [
            "UID SEARCH UID 5002:*".to_owned(),
            format!("UID FETCH 42 {items}")
        ]
    );
}

#[tokio::test]
async fn a_remembered_sent_message_that_was_expunged_is_no_hit() {
    let (t, live) = sent_of(20).await;
    assert_eq!(lookup(&t, 7).await, [7]);
    live.lock().unwrap().gone.push(7);
    assert_eq!(lookup(&t, 7).await, Vec::<u32>::new());
    assert_eq!(lookup(&t, 8).await, [8]);
}

#[tokio::test]
async fn a_new_uidvalidity_reads_the_whole_of_sent_again() {
    let (t, live) = sent_of(20).await;
    assert_eq!(lookup(&t, 7).await, [7]);
    live.lock().unwrap().epoch = Some(10);
    let before = t.commands().len();
    assert_eq!(lookup(&t, 7).await, [7]);
    assert_eq!(uid_commands(&t, before)[0], "UID SEARCH UID 1:*");
}

#[tokio::test]
async fn a_failed_sent_lookup_forgets_nothing_and_skips_nothing() {
    let (t, live) = sent_of(20).await;
    live.lock().unwrap().hang_up = true;
    t.adapter
        .find_by_message_id(&account(), t.folders[2], "m7@example.test")
        .await
        .expect_err("connection lost");
    live.lock().unwrap().hang_up = false;
    assert_eq!(lookup(&t, 7).await, [7]);
}
