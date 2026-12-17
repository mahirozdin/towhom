// SPDX-License-Identifier: AGPL-3.0-only
//! P8.34 acceptance against a scripted Gmail IMAP server: a provider search on an adapter that has only the
//! folder map (the API process's adapter, which never ran a sync) returns the same canonical keys sync stored.
//!
//! Expected behaviour comes from the identity rule (`.claude/rules/sync-send.md`: "IMAP identity is
//! `(account, mailbox, uidvalidity, uid)`, Gmail additionally `X-GM-MSGID`") and the P8 review finding: the
//! service looks search hits up by exact key, so a Gmail hit without its `X-GM-MSGID` matches no synced
//! message and is dropped. The search hit must therefore carry the message's `X-GM-MSGID` as the server
//! reports it; a server without `X-GM-EXT-1` keeps keys without one (covered by `search_paging.rs`).

mod support;

use std::num::NonZeroU32;
use std::sync::Arc;

use domain::id::{FolderId, MailboxAccountId, OrganizationId};
use domain::provider::ImapKey;
use provider_core::{AccountRef, ProviderAdapter, ProviderKey, ProviderQuery};
use provider_imap::{
    AdapterConfig, Credentials, ImapAdapter, ImapServer, Login, LoginSource, Security,
};
use support::{Loopback, Script, Server, ServerTls, loopback_guard, start, test_cert};

const HOST: &str = "imap.gmail.test";

const GMAIL_CAPS: &str = "IMAP4rev1 UNSELECT IDLE NAMESPACE QUOTA ID XLIST CHILDREN X-GM-EXT-1 UIDPLUS \
COMPRESS=DEFLATE ENABLE MOVE CONDSTORE ESEARCH UTF8=ACCEPT LIST-EXTENDED LIST-STATUS LITERAL- SPECIAL-USE \
APPENDLIMIT=35651584 AUTH=XOAUTH2 AUTH=PLAIN AUTH=OAUTHBEARER";

fn account() -> AccountRef {
    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct: MailboxAccountId = "01900000-0000-7000-8000-0000000000a1".parse().unwrap();
    AccountRef::new(org, acct)
}

fn inbox_id() -> FolderId {
    "01900000-0000-7000-8000-000000001000".parse().unwrap()
}

fn all_mail_id() -> FolderId {
    "01900000-0000-7000-8000-000000003000".parse().unwrap()
}

fn nz(n: u32) -> NonZeroU32 {
    NonZeroU32::new(n).unwrap()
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

fn mailbox(uidvalidity: u32) -> String {
    format!(
        "* FLAGS (\\Answered \\Flagged \\Draft \\Deleted \\Seen $NotPhishing $Phishing)\r\n\
         * OK [PERMANENTFLAGS ()] Flags permitted.\r\n* OK [UIDVALIDITY {uidvalidity}] UIDs valid.\r\n\
         * 3 EXISTS\r\n* 0 RECENT\r\n* OK [UIDNEXT 40] Predicted next UID.\r\n"
    )
}

fn script() -> Script {
    let mut script = Script::new(ServerTls::Implicit, GMAIL_CAPS)
        .reply(
            "LIST",
            "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n\
             * LIST (\\HasChildren \\Noselect) \"/\" \"[Gmail]\"\r\n\
             * LIST (\\All \\HasNoChildren) \"/\" \"[Gmail]/All Mail\"\r\n",
            "OK Success",
        )
        .reply(
            "EXAMINE \"INBOX\"",
            &mailbox(11),
            "OK [READ-ONLY] INBOX selected. (Success)",
        )
        .reply(
            "EXAMINE \"[GMAIL]/ALL MAIL\"",
            &mailbox(12),
            "OK [READ-ONLY] [Gmail]/All Mail selected. (Success)",
        )
        .reply("UID SEARCH", "* SEARCH 37 39\r\n", "OK SEARCH completed")
        // The server reports the items in its own order and may push an unrelated FETCH without a UID.
        .reply(
            "UID FETCH 37,39 (UID X-GM-MSGID)",
            "* 1 FETCH (X-GM-MSGID 1278455344230334865 UID 37)\r\n\
             * 3 FETCH (FLAGS (\\Seen))\r\n\
             * 2 FETCH (UID 39 X-GM-MSGID 1278455344230334866)\r\n",
            "OK Success",
        );
    script.caps_post_auth = GMAIL_CAPS.replace(" AUTH=XOAUTH2 AUTH=PLAIN AUTH=OAUTHBEARER", "");
    script
}

/// An adapter in the API process's state: folders listed and mapped, no snapshot or delta run.
async fn adapter() -> (Server, ImapAdapter<Loopback, TestLogin>) {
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
    adapter.use_folder_map([("INBOX", inbox_id()), ("[Gmail]/All Mail", all_mail_id())]);
    (imap, adapter)
}

fn key(folder: FolderId, uidvalidity: u32, uid: u32, gm_msgid: u64) -> ProviderKey {
    ProviderKey::Imap(ImapKey {
        account: account().account(),
        folder,
        uidvalidity: nz(uidvalidity),
        uid: nz(uid),
        gm_msgid: Some(gm_msgid),
    })
}

#[tokio::test]
async fn gmail_search_hits_carry_the_x_gm_msgid_sync_stored() {
    let (imap, adapter) = adapter().await;
    let mut q = ProviderQuery::new("invoice", 50);
    q.folder = Some(inbox_id());
    let result = adapter.search(&account(), q).await.expect("search");
    assert_eq!(
        result.hits,
        [
            key(inbox_id(), 11, 39, 1_278_455_344_230_334_866),
            key(inbox_id(), 11, 37, 1_278_455_344_230_334_865),
        ]
    );
    assert_eq!(result.next_page, None);
    // The identity read is read-only and never touches the message state (no FLAGS / BODY[] item).
    let fetches: Vec<String> = imap
        .commands()
        .into_iter()
        .map(|(_, l)| l)
        .filter(|l| l.contains("FETCH"))
        .collect();
    assert_eq!(fetches.len(), 1, "{fetches:?}");
    assert!(
        fetches[0].ends_with("UID FETCH 37,39 (UID X-GM-MSGID)"),
        "{fetches:?}"
    );
}

#[tokio::test]
async fn every_folder_of_an_account_wide_gmail_search_carries_x_gm_msgid() {
    let (_imap, adapter) = adapter().await;
    let result = adapter
        .search(&account(), ProviderQuery::new("invoice", 50))
        .await
        .expect("search");
    assert_eq!(
        result.hits,
        [
            key(inbox_id(), 11, 39, 1_278_455_344_230_334_866),
            key(inbox_id(), 11, 37, 1_278_455_344_230_334_865),
            key(all_mail_id(), 12, 39, 1_278_455_344_230_334_866),
            key(all_mail_id(), 12, 37, 1_278_455_344_230_334_865),
        ]
    );
}
