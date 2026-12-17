// SPDX-License-Identifier: AGPL-3.0-only
//! P8.30 acceptance against a scripted IMAP server: the adapter's server search never drops a match while its
//! page claims to be the last one.
//!
//! Expected behaviour comes from the `SearchPage` contract (`provider-core`: "token for the next page") and the
//! P8 review finding: a page the adapter fills before every match was returned must carry a `next_page`, and
//! following the pages yields every match exactly once (INBOX first, then the other folders, newest UID first).
//! A folder-scoped query searches only that folder. A page token from an older UIDVALIDITY restarts that folder
//! from the top; a token for a folder the account does not have is `cursor_invalid`.
//!
//! The scripted server answers every `UID SEARCH` alike, so INBOX (UIDVALIDITY 9) and Archive (UIDVALIDITY 7)
//! each match UIDs 1–5.

mod support;

use std::collections::HashSet;
use std::sync::Arc;

use domain::id::{FolderId, MailboxAccountId, OrganizationId};
use domain::provider::OpaqueCursor;
use provider_core::{AccountRef, ProviderAdapter, ProviderErrorKind, ProviderKey, ProviderQuery};
use provider_imap::{
    AdapterConfig, Credentials, ImapAdapter, ImapServer, Login, LoginSource, Security,
};
use support::{Loopback, Script, Server, ServerTls, loopback_guard, start, test_cert};

const HOST: &str = "mail.example.test";

fn account() -> AccountRef {
    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct: MailboxAccountId = "01900000-0000-7000-8000-0000000000a1".parse().unwrap();
    AccountRef::new(org, acct)
}

fn inbox_id() -> FolderId {
    "01900000-0000-7000-8000-000000001000".parse().unwrap()
}

fn archive_id() -> FolderId {
    "01900000-0000-7000-8000-000000002000".parse().unwrap()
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
        "* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n* 5 EXISTS\r\n\
         * OK [UIDVALIDITY {uidvalidity}] UIDs valid\r\n* OK [UIDNEXT 6] Predicted next UID\r\n"
    )
}

fn script() -> Script {
    Script::new(ServerTls::Implicit, "IMAP4rev1")
        .reply(
            "LIST",
            "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n\
             * LIST (\\HasNoChildren \\Archive) \"/\" \"Archive\"\r\n",
            "OK LIST completed",
        )
        .reply(
            "EXAMINE \"INBOX\"",
            &mailbox(9),
            "OK [READ-ONLY] EXAMINE completed",
        )
        .reply(
            "EXAMINE \"ARCHIVE\"",
            &mailbox(7),
            "OK [READ-ONLY] EXAMINE completed",
        )
        .reply(
            "UID SEARCH",
            "* SEARCH 1 2 3 4 5\r\n",
            "OK SEARCH completed",
        )
}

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
    adapter.use_folder_map([("INBOX", inbox_id()), ("Archive", archive_id())]);
    (imap, adapter)
}

/// `(folder, uidvalidity, uid)` of each hit.
fn keys(hits: &[ProviderKey]) -> Vec<(FolderId, u32, u32)> {
    hits.iter()
        .map(|k| match k {
            ProviderKey::Imap(k) => (k.folder, k.uidvalidity.get(), k.uid.get()),
            other => panic!("not an IMAP key: {other:?}"),
        })
        .collect()
}

#[tokio::test]
async fn a_full_page_names_the_next_one_and_the_pages_cover_every_match() {
    let (_imap, adapter) = adapter().await;
    let acct = account();
    let (i, a) = (inbox_id(), archive_id());
    let mut pages = Vec::new();
    let mut page = None;
    loop {
        let mut q = ProviderQuery::new("rapor", 3);
        q.page = page.take();
        let result = adapter.search(&acct, q).await.expect("search");
        pages.push(keys(&result.hits));
        match result.next_page {
            Some(next) => page = Some(next),
            None => break,
        }
        assert!(pages.len() < 10, "the pages must end");
    }
    assert_eq!(
        pages,
        [
            vec![(i, 9, 5), (i, 9, 4), (i, 9, 3)],
            vec![(i, 9, 2), (i, 9, 1), (a, 7, 5)],
            vec![(a, 7, 4), (a, 7, 3), (a, 7, 2)],
            vec![(a, 7, 1)],
        ]
    );
    let all: HashSet<_> = pages.iter().flatten().collect();
    assert_eq!(all.len(), 10, "every match exactly once");
}

#[tokio::test]
async fn a_page_that_holds_every_match_is_the_last() {
    let (_imap, adapter) = adapter().await;
    let result = adapter
        .search(&account(), ProviderQuery::new("rapor", 10))
        .await
        .expect("search");
    assert_eq!(result.hits.len(), 10);
    assert_eq!(result.next_page, None);
}

#[tokio::test]
async fn a_folder_scoped_search_reads_only_that_folder() {
    let (imap, adapter) = adapter().await;
    let mut q = ProviderQuery::new("rapor", 200);
    q.folder = Some(archive_id());
    let result = adapter.search(&account(), q).await.expect("search");
    let a = archive_id();
    assert_eq!(
        keys(&result.hits),
        [(a, 7, 5), (a, 7, 4), (a, 7, 3), (a, 7, 2), (a, 7, 1)]
    );
    assert_eq!(result.next_page, None);
    let examined: Vec<String> = imap
        .commands()
        .into_iter()
        .map(|(_, l)| l)
        .filter(|l| l.contains("EXAMINE"))
        .collect();
    assert!(
        examined.iter().all(|l| l.ends_with("EXAMINE \"Archive\"")),
        "{examined:?}"
    );
}

#[tokio::test]
async fn a_stale_or_foreign_page_token_is_handled() {
    let (_imap, adapter) = adapter().await;
    let i = inbox_id();
    // UIDVALIDITY 8 is not INBOX's epoch any more: INBOX is searched again from the top.
    let mut q = ProviderQuery::new("rapor", 3);
    q.page = Some(OpaqueCursor::new(format!("imapsrch1.{i}.8.3")).unwrap());
    let result = adapter.search(&account(), q).await.expect("search");
    assert_eq!(keys(&result.hits), [(i, 9, 5), (i, 9, 4), (i, 9, 3)]);
    assert!(result.next_page.is_some());
    // A folder this account does not have, or a malformed token, is `cursor_invalid`.
    for bad in [
        "imapsrch1.01900000-0000-7000-8000-000000009999.9.3".to_owned(),
        format!("imapsrch1.{i}.9"),
        format!("imapsrch1.{i}.0.3"),
        "imapsnap1.0.0.0".to_owned(),
    ] {
        let mut q = ProviderQuery::new("rapor", 3);
        q.page = Some(OpaqueCursor::new(bad.clone()).unwrap());
        let e = adapter.search(&account(), q).await.expect_err(&bad);
        assert_eq!(e.kind(), ProviderErrorKind::CursorInvalid, "{bad}");
    }
}
