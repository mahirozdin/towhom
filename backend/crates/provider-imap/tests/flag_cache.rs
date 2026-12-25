// SPDX-License-Identifier: AGPL-3.0-only
//! P8.28 acceptance against a scripted IMAP server: consecutive desired-state flag actions on one message
//! between two deltas each reach the provider (`.claude/rules/sync-send.md`: actions carry a desired state,
//! never a toggle).
//!
//! Mark read → Mark unread (and Flag → Unflag) before the next delta sends both stores, and the provider ends in the
//! last requested state. A repeat is written too (P20 review r1): another client may have changed the flag since,
//! which the adapter cannot know before its next delta.

mod support;

use std::sync::Arc;

use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use provider_core::{
    AccountRef, ProviderAction, ProviderAdapter, ProviderCommand, ProviderKey, ProviderRef,
};
use provider_imap::{
    AdapterConfig, Credentials, ImapAdapter, ImapServer, Login, LoginSource, Security,
};
use support::{Script, ServerTls, loopback_guard, start, test_cert};

const HOST: &str = "mail.example.test";

fn account() -> AccountRef {
    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct: MailboxAccountId = "01900000-0000-7000-8000-0000000000a1".parse().unwrap();
    AccountRef::new(org, acct)
}

fn op(n: u8) -> OperationId {
    format!("01900000-0000-7000-8000-0000000000{n:02x}")
        .parse()
        .unwrap()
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

/// INBOX (UIDVALIDITY 9) holds UID 4, unread and unflagged; every store is accepted.
fn script() -> Script {
    let mailbox = "* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n* 1 EXISTS\r\n\
                   * OK [UIDVALIDITY 9] UIDs valid\r\n* OK [UIDNEXT 5] Predicted next UID\r\n";
    Script::new(ServerTls::Implicit, "IMAP4rev1 UIDPLUS")
        .reply(
            "LIST",
            "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n",
            "OK LIST completed",
        )
        .reply("EXAMINE", mailbox, "OK [READ-ONLY] EXAMINE completed")
        .reply("SELECT", mailbox, "OK [READ-WRITE] SELECT completed")
        .listing(1, "(UID FLAGS)", "* 1 FETCH (UID 4 FLAGS ())\r\n")
        .reply(
            "UID FETCH 4 (UID RFC822.SIZE INTERNALDATE)",
            "* 1 FETCH (UID 4 RFC822.SIZE 12 INTERNALDATE \"09-Dec-2026 10:00:00 +0000\")\r\n",
            "OK done",
        )
        .reply("UID FETCH 4 (UID BODY.PEEK[HEADER.FIELDS", "", "OK done")
        .reply("UID STORE", "", "OK STORE completed")
}

/// Takes a snapshot of INBOX, applies `actions` in order to UID 4 and returns the `UID STORE` lines sent.
async fn run(actions: &[ProviderAction]) -> Vec<String> {
    let cert = test_cert(&[HOST]);
    let imap = start(script(), &cert).await;
    let mut config = AdapterConfig::new(
        ImapServer {
            host: HOST.into(),
            port: imap.port,
            security: Security::ImplicitTls,
        },
        None,
    );
    config.trust = cert.trust();
    let acct = account();
    let adapter = ImapAdapter::new(acct, Arc::new(loopback_guard()), config, TestLogin);
    adapter.list_folders(&acct).await.expect("list folders");
    adapter.use_folder_map([("INBOX", inbox_id())]);
    let page = adapter.bootstrap(&acct, None).await.expect("snapshot");
    assert_eq!(page.messages.len(), 1);
    let msg = &page.messages[0];
    assert!(!msg.flags.seen && !msg.flags.flagged, "{msg:?}");
    let ProviderKey::Imap(key) = &msg.key else {
        panic!("not an IMAP key: {:?}", msg.key)
    };
    assert_eq!((key.uidvalidity.get(), key.uid.get()), (9, 4));
    for (i, action) in actions.iter().enumerate() {
        let command = ProviderCommand::new(
            op(u8::try_from(i).unwrap() + 1),
            ProviderRef::new(acct, msg.key.clone()),
            *action,
        );
        adapter.apply(&command).await.expect("apply");
    }
    imap.commands()
        .into_iter()
        .map(|(_, l)| l)
        .filter(|l| l.contains("UID STORE"))
        .map(|l| l.split_once(' ').map(|(_, r)| r.to_owned()).unwrap_or(l))
        .collect()
}

#[tokio::test]
async fn mark_read_then_unread_before_the_next_delta_writes_both() {
    let stores = run(&[
        ProviderAction::SetSeen(true),
        ProviderAction::SetSeen(false),
    ])
    .await;
    assert_eq!(
        stores,
        [
            "UID STORE 4 +FLAGS.SILENT (\\Seen)",
            "UID STORE 4 -FLAGS.SILENT (\\Seen)",
        ],
        "the provider must end unread"
    );
}

#[tokio::test]
async fn flag_then_unflag_before_the_next_delta_writes_both() {
    let stores = run(&[
        ProviderAction::SetFlagged(true),
        ProviderAction::SetFlagged(false),
    ])
    .await;
    assert_eq!(
        stores,
        [
            "UID STORE 4 +FLAGS.SILENT (\\Flagged)",
            "UID STORE 4 -FLAGS.SILENT (\\Flagged)",
        ],
        "the provider must end unflagged"
    );
}

#[tokio::test]
async fn a_repeat_of_the_state_just_written_is_written_again() {
    let stores = run(&[
        ProviderAction::SetSeen(true),
        ProviderAction::SetSeen(true),
        ProviderAction::SetFlagged(true),
        ProviderAction::SetSeen(false),
        ProviderAction::SetFlagged(true),
    ])
    .await;
    assert_eq!(
        stores,
        [
            "UID STORE 4 +FLAGS.SILENT (\\Seen)",
            "UID STORE 4 +FLAGS.SILENT (\\Seen)",
            "UID STORE 4 +FLAGS.SILENT (\\Flagged)",
            "UID STORE 4 -FLAGS.SILENT (\\Seen)",
            "UID STORE 4 +FLAGS.SILENT (\\Flagged)",
        ]
    );
}
