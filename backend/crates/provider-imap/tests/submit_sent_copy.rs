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

mod support;

use std::sync::Arc;

use domain::capability::SentCopy;
use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use provider_core::{AccountRef, ProviderAdapter, ProviderRef, SubmissionOutcome};
use provider_imap::{
    AdapterConfig, Credentials, ImapAdapter, ImapServer, Login, LoginSource, Security, SmtpServer,
};
use support::smtp::{SmtpScript, start as start_smtp};
use support::{Script, ServerTls, loopback_guard, start, test_cert};

const HOST: &str = "mail.example.test";
const MESSAGE_ID: &str = "<p827-draft@towhom.test>";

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
    let sent_attr = if sent_marked { "\\Sent " } else { "" };
    let raw = draft_raw();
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
        .reply(
            "UID FETCH 1:* (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
            "",
            "OK UID FETCH completed",
        )
        .reply(
            "UID FETCH 10:* (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
            "",
            "OK UID FETCH completed",
        )
        .reply("APPEND", "", "OK [APPENDUID 7 10] APPEND completed")
        .reply("UID STORE", "", "OK STORE completed")
        .reply("UID EXPUNGE", "", "OK EXPUNGE completed")
}

/// Runs one submission of the draft (`Drafts`, UIDVALIDITY 7, UID 5) and returns every IMAP command line.
async fn submit(script: Script, sent_copy: SentCopy) -> Vec<String> {
    let cert = test_cert(&[HOST]);
    let imap = start(script, &cert).await;
    let smtp = start_smtp(
        SmtpScript::new(ServerTls::Implicit, &["AUTH PLAIN LOGIN", "8BITMIME"]),
        &cert,
    )
    .await;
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
    let ids: Vec<FolderId> = (0..names.len())
        .map(|i| {
            format!("01900000-0000-7000-8000-0000000010{i:02x}")
                .parse()
                .unwrap()
        })
        .collect();
    adapter.use_folder_map(names.iter().map(String::as_str).zip(ids.iter().copied()));
    let draft = provider_core::ProviderKey::Imap(domain::provider::ImapKey {
        account: acct.account(),
        folder: ids[1],
        uidvalidity: 7.try_into().unwrap(),
        uid: 5.try_into().unwrap(),
        gm_msgid: None,
    });
    let outcome = adapter
        .submit(&ProviderRef::new(acct, draft), op())
        .await
        .expect("submit");
    assert_eq!(outcome, SubmissionOutcome::Accepted);
    assert_eq!(smtp.payloads().len(), 1, "submitted once over SMTP");
    imap.commands().into_iter().map(|(_, l)| l).collect()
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
        cmds.iter()
            .any(|l| l.contains("UID FETCH 10:* (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])")),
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
    let header = format!("Message-ID: {MESSAGE_ID}\r\n\r\n");
    let script = imap_script(true).reply(
        "UID FETCH 10:* (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
        &format!(
            "* 2 FETCH (UID 10 BODY[HEADER.FIELDS (MESSAGE-ID)] {{{}}}\r\n{header})\r\n",
            header.len()
        ),
        "OK UID FETCH completed",
    );
    let cmds = submit(script, SentCopy::ProviderSaves).await;
    assert!(!appended(&cmds), "{cmds:?}");
    assert!(
        cmds.iter().any(|l| l.ends_with("UID EXPUNGE 5")),
        "{cmds:?}"
    );
}
