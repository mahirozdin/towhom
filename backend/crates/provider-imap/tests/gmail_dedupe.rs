// SPDX-License-Identifier: AGPL-3.0-only
//! P20.11 acceptance against a scripted Gmail account (`support::gmail`): one Gmail message is one message whose
//! locations are all folders that hold it (docs/development/live-mvp/p20-trust.md, ADR-0031). Expected values come from
//! the ADR:
//!
//! * the key is the Drafts copy, else `\All`, else Trash or Spam, else INBOX, Sent, other labels by folder id;
//! * a copy that leaves a folder is an update without that folder; a message is gone only when no folder holds it;
//! * a changed key is reported as the old key gone, then the message under the new one;
//! * an action finds the copy it needs from the canonical key and names the canonical key after it;
//! * a search returns a message once, under that key, also in a process that never synced.

mod support;

use std::num::NonZeroU32;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use domain::provider::ImapKey;
use provider_core::{
    AccountRef, OpaqueCursor, ProviderAction, ProviderAdapter, ProviderCommand, ProviderError,
    ProviderErrorKind, ProviderKey, ProviderQuery, ProviderRef, RemoteChange, RemoteMessage,
};
use provider_imap::{
    AdapterConfig, Credentials, ImapAdapter, ImapServer, Login, LoginSource, Security,
};
use support::gmail::{
    ALL, CAPS, Change, DRAFTS, GmailBox, IMPORTANT, INBOX, LABEL, SENT, SPAM, STARRED, TRASH, epoch,
};
use support::{Loopback, Script, Server, ServerTls, loopback_guard, start, test_cert};

const HOST: &str = "imap.gmail.test";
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

fn account_of(n: u8) -> AccountRef {
    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct: MailboxAccountId = format!("01900000-0000-7000-8000-0000000000a{n}")
        .parse()
        .unwrap();
    AccountRef::new(org, acct)
}

/// INBOX has the highest folder id: neither the key nor the read order may depend on it being first.
fn folder_id(name: &str) -> FolderId {
    let n = if name == INBOX { 99 } else { epoch(name) };
    format!("01900000-0000-7000-8000-0000000010{n}")
        .parse()
        .unwrap()
}

struct Env {
    gmail: Arc<Mutex<GmailBox>>,
    once: Arc<Mutex<Vec<(String, String, String)>>>,
    srv: Server,
    adapter: ImapAdapter<Loopback, TestLogin>,
    account: AccountRef,
    cursor: Option<OpaqueCursor>,
}

impl Env {
    async fn new(gmail: GmailBox) -> Self {
        Self::on(gmail, 1, 500).await
    }

    async fn paged(gmail: GmailBox) -> Self {
        Self::on(gmail, 1, 1).await
    }

    async fn on(gmail: GmailBox, n: u8, page_size: usize) -> Self {
        let gmail = Arc::new(Mutex::new(gmail));
        let mut script = Script::new(ServerTls::Implicit, CAPS);
        script.gmail = Some(gmail.clone());
        let once = script.once.clone();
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
        config.page_size = page_size;
        config.short_round = Duration::from_millis(20);
        let account = account_of(n);
        let adapter = ImapAdapter::new(account, Arc::new(loopback_guard()), config, TestLogin);
        let env = Self {
            gmail,
            once,
            srv,
            adapter,
            account,
            cursor: None,
        };
        env.map_folders().await;
        env
    }

    async fn map_folders(&self) {
        let listed = self.adapter.list_folders(&self.account).await.unwrap();
        self.adapter.use_folder_map(
            listed
                .iter()
                .map(|(id, ..)| (id.as_str(), folder_id(id.as_str()))),
        );
    }

    /// The next attempt to open `folder` gets a `NO` that says nothing about its existence.
    fn refuse_once(&self, folder: &str) {
        let line = format!("EXAMINE \"{folder}\"").to_ascii_uppercase();
        let no = (line, String::new(), "NO [SERVERBUG] try later".to_owned());
        self.once.lock().unwrap().push(no);
    }

    fn gmail(&self) -> std::sync::MutexGuard<'_, GmailBox> {
        self.gmail.lock().unwrap()
    }

    /// The key of the message's copy in `folder` as the server has it now.
    fn key_in(&self, id: u64, folder: &str) -> ProviderKey {
        let uid = self.gmail().mail(id).copies[folder];
        self.key(id, folder, uid)
    }

    fn key(&self, id: u64, folder: &str, uid: u32) -> ProviderKey {
        ProviderKey::Imap(ImapKey {
            account: self.account.account(),
            folder: folder_id(folder),
            uidvalidity: NonZeroU32::new(epoch(folder)).unwrap(),
            uid: NonZeroU32::new(uid).unwrap(),
            gm_msgid: Some(id),
        })
    }

    async fn snapshot(&mut self) -> Vec<RemoteMessage> {
        let page = self.adapter.bootstrap(&self.account, None).await.unwrap();
        self.cursor = page.delta_cursor;
        page.messages
    }

    async fn delta(&mut self) -> Vec<RemoteChange> {
        let cursor = self.cursor.take().expect("a snapshot first");
        let page = self.adapter.changes(&self.account, cursor).await.unwrap();
        self.cursor = Some(page.cursor);
        page.changes
    }

    async fn act(
        &self,
        key: &ProviderKey,
        action: ProviderAction,
    ) -> Result<(bool, Option<ProviderKey>), ProviderErrorKind> {
        self.act_out_of(key, action, None).await
    }

    /// `label`: the folder the message is not in afterwards (P22.33).
    async fn act_out_of(
        &self,
        key: &ProviderKey,
        action: ProviderAction,
        label: Option<&str>,
    ) -> Result<(bool, Option<ProviderKey>), ProviderErrorKind> {
        let op: OperationId = "01900000-0000-7000-8000-0000000000c1".parse().unwrap();
        self.adapter
            .apply(
                &ProviderCommand::new(op, ProviderRef::new(self.account, key.clone()), action)
                    .out_of(label.map(folder_id)),
            )
            .await
            .map(|o| (o.applied, o.new_key))
            .map_err(|e| e.kind())
    }

    fn folders_of(&self, id: u64) -> Vec<&'static str> {
        self.gmail().mail(id).copies.keys().copied().collect()
    }

    async fn search(&self, text: &str, folder: Option<&str>, limit: u32) -> Vec<ProviderKey> {
        let mut hits = Vec::new();
        let mut page = None;
        for _ in 0..50 {
            let mut q = ProviderQuery::new(text, limit);
            q.folder = folder.map(folder_id);
            q.page = page.take();
            let r = self.adapter.search(&self.account, q).await.unwrap();
            assert!(r.hits.len() <= limit as usize);
            hits.extend(r.hits);
            match r.next_page {
                Some(next) => page = Some(next),
                None => return hits,
            }
        }
        panic!("the search never ends");
    }
}

fn ids(folders: &[&str]) -> Vec<FolderId> {
    let mut v: Vec<FolderId> = folders.iter().map(|f| folder_id(f)).collect();
    v.sort();
    v
}

fn to(folder: &str) -> ProviderAction {
    ProviderAction::Move {
        to: folder_id(folder),
    }
}

fn with(id: u64, folders: &[&'static str]) -> GmailBox {
    let mut g = GmailBox::default();
    g.add(id, "fatura", folders);
    g
}

#[track_caller]
fn upsert(change: &RemoteChange) -> &RemoteMessage {
    match change {
        RemoteChange::Upsert(m) => m,
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn four_copies_are_one_message_under_its_all_mail_key() {
    let mut e = Env::new(with(GM, &[INBOX, IMPORTANT, STARRED])).await;
    let messages = e.snapshot().await;
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].key, e.key_in(GM, ALL));
    assert_eq!(
        messages[0].locations,
        ids(&[INBOX, ALL, IMPORTANT, STARRED])
    );
    assert_eq!(
        messages[0].thread.as_ref().unwrap().as_str(),
        GM.to_string()
    );
    assert_eq!(
        messages[0].headers.message_id.as_deref(),
        Some(format!("m{GM}@example.test").as_str())
    );
    // The headers are read once per message, not once per copy.
    let header_reads = e
        .srv
        .commands()
        .iter()
        .filter(|(_, l)| l.contains("HEADER.FIELDS"))
        .count();
    assert_eq!(header_reads, 1);
    assert!(e.delta().await.is_empty());
}

#[tokio::test]
async fn a_copy_that_leaves_a_folder_is_an_update_and_the_last_one_a_deletion() {
    let mut e = Env::new(with(GM, &[INBOX, IMPORTANT, STARRED])).await;
    e.snapshot().await;
    let key = e.key_in(GM, ALL);
    e.gmail().take(GM, INBOX);
    let changes = e.delta().await;
    assert_eq!(changes.len(), 1);
    assert_eq!(upsert(&changes[0]).key, key);
    assert_eq!(
        upsert(&changes[0]).locations,
        ids(&[ALL, IMPORTANT, STARRED])
    );
    // A new label is an update too, and a read mark in every copy is one.
    e.gmail().put(GM, LABEL);
    e.gmail().mail(GM).seen = true;
    let changes = e.delta().await;
    assert_eq!(changes.len(), 1);
    assert!(upsert(&changes[0]).flags.seen);
    assert_eq!(
        upsert(&changes[0]).locations,
        ids(&[ALL, IMPORTANT, STARRED, LABEL])
    );
    // Deleted for good.
    e.gmail().mails.clear();
    assert_eq!(e.delta().await, [RemoteChange::Vanished(key)]);
}

#[tokio::test]
async fn trash_in_another_client_and_back_never_leaves_two_messages() {
    let mut e = Env::new(with(GM, &[INBOX, LABEL])).await;
    e.snapshot().await;
    for (folder, canonical, locations) in [
        (TRASH, TRASH, vec![TRASH]),
        (INBOX, ALL, vec![INBOX, ALL, LABEL]),
        (SPAM, SPAM, vec![SPAM]),
    ] {
        let old = {
            let copies = e.gmail().mail(GM).copies.clone();
            let folder = [ALL, TRASH].into_iter().find(|f| copies.contains_key(f));
            e.key_in(GM, folder.unwrap())
        };
        e.gmail().put(GM, folder);
        let changes = e.delta().await;
        assert_eq!(changes.len(), 2, "{folder}");
        assert_eq!(changes[0], RemoteChange::Vanished(old));
        let new = upsert(&changes[1]);
        assert_eq!(new.key, e.key_in(GM, canonical));
        assert_eq!(new.locations, ids(&locations));
        assert!(new.headers.message_id.is_some(), "a new row needs its keys");
    }
}

#[tokio::test]
async fn with_all_mail_hidden_the_fixed_order_names_the_key() {
    for (folders, canonical) in [
        (vec![INBOX, LABEL, SENT], INBOX),
        (vec![LABEL, SENT], SENT),
        (vec![LABEL, STARRED], STARRED),
    ] {
        let mut g = with(GM, &folders);
        g.hidden = vec![ALL];
        let mut e = Env::new(g).await;
        let messages = e.snapshot().await;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].key, e.key_in(GM, canonical), "{canonical}");
        assert_eq!(messages[0].locations, ids(&folders));
    }
}

#[tokio::test]
async fn two_accounts_with_the_same_gmail_id_stay_apart() {
    let mut a = Env::on(with(GM, &[INBOX]), 1, 500).await;
    let mut b = Env::on(with(GM, &[INBOX]), 2, 500).await;
    let (ma, mb) = (a.snapshot().await, b.snapshot().await);
    assert_eq!((ma.len(), mb.len()), (1, 1));
    assert_eq!(ma[0].key.account(), a.account.account());
    assert_eq!(mb[0].key.account(), b.account.account());
}

#[tokio::test]
async fn a_draft_keeps_its_drafts_key() {
    let mut g = with(GM, &[DRAFTS]);
    g.add(7, "fatura", &[INBOX]);
    let mut e = Env::new(g).await;
    let messages = e.snapshot().await;
    assert_eq!(messages.len(), 2);
    let draft = messages.iter().find(|m| m.key == e.key_in(GM, DRAFTS));
    assert_eq!(draft.expect("draft").locations, ids(&[DRAFTS, ALL]));
    // The search finds it once, under the same key, also as a hit of All Mail.
    let both = [e.key_in(GM, DRAFTS), e.key_in(7, ALL)];
    assert_eq!(e.search("fatura", None, 50).await, both);
    let mut in_all = e.search("fatura", Some(ALL), 50).await;
    in_all.sort();
    let mut both = both.to_vec();
    both.sort();
    assert_eq!(in_all, both);
}

#[tokio::test]
async fn mail_that_moves_while_the_folders_are_read_gets_no_label_key() {
    // It arrives after INBOX was read: seen in All Mail, the label follows. Its key never changes.
    let mut g = with(GM, &[INBOX]);
    g.meanwhile = vec![(INBOX, Change::Arrive(8, vec![INBOX]))];
    let mut e = Env::new(g).await;
    let messages = e.snapshot().await;
    let new = messages.iter().find(|m| m.key == e.key_in(8, ALL));
    assert_eq!(new.expect("arrived").locations, ids(&[ALL]));
    let changes = e.delta().await;
    assert_eq!(changes.len(), 1);
    assert_eq!(upsert(&changes[0]).key, e.key_in(8, ALL));
    assert_eq!(upsert(&changes[0]).locations, ids(&[ALL, INBOX]));

    // It goes to Trash after INBOX was read: one message, under its Trash key.
    let old = e.key_in(GM, ALL);
    e.gmail().meanwhile = vec![(INBOX, Change::Trash(GM))];
    let changes = e.delta().await;
    assert_eq!(changes.len(), 2);
    assert_eq!(changes[0], RemoteChange::Vanished(old));
    assert_eq!(upsert(&changes[1]).key, e.key_in(GM, TRASH));
}

#[tokio::test]
async fn an_all_mail_that_cannot_be_opened_fails_the_run_instead_of_changing_keys() {
    let mut g = with(GM, &[INBOX]);
    g.refused = vec![ALL];
    let e = Env::new(g).await;
    let failed = e.adapter.bootstrap(&e.account, None).await.unwrap_err();
    assert_eq!(failed.kind(), ProviderErrorKind::Transient);
}

#[tokio::test]
async fn an_all_mail_that_refuses_once_fails_that_run_only() {
    // P20.12
    let mut e = Env::new(with(GM, &[INBOX])).await;
    e.refuse_once(ALL);
    let failed = e.adapter.bootstrap(&e.account, None).await.unwrap_err();
    assert_eq!(failed.kind(), ProviderErrorKind::Transient);
    e.snapshot().await;
    e.gmail().mail(GM).seen = true;
    e.refuse_once(ALL);
    let cursor = e.cursor.clone().expect("cursor");
    let failed = e.adapter.changes(&e.account, cursor).await.unwrap_err();
    assert_eq!(failed.kind(), ProviderErrorKind::Transient);
    let changes = e.delta().await;
    assert_eq!(changes.len(), 1);
    assert_eq!(upsert(&changes[0]).key, e.key_in(GM, ALL));
}

#[tokio::test]
async fn what_was_read_corrects_what_is_remembered_of_a_refused_folder() {
    // P20.12: INBOX refuses while another client trashes one message and brings another back.
    let mut g = with(GM, &[INBOX]);
    g.add(8, "geri gelen", &[TRASH]);
    let mut e = Env::new(g).await;
    e.snapshot().await;
    let old = e.key_in(GM, ALL);
    e.gmail().put(GM, TRASH);
    e.refuse_once(INBOX);
    let changes = e.delta().await;
    assert_eq!(changes.len(), 2);
    assert_eq!(changes[0], RemoteChange::Vanished(old));
    assert_eq!(upsert(&changes[1]).key, e.key_in(GM, TRASH));
    assert_eq!(upsert(&changes[1]).locations, ids(&[TRASH]));

    let old = e.key_in(8, TRASH);
    e.gmail().put(8, INBOX);
    e.refuse_once(TRASH);
    let changes = e.delta().await;
    assert!(
        changes.contains(&RemoteChange::Vanished(old)),
        "{changes:?}"
    );
    let back = changes.iter().find_map(|c| match c {
        RemoteChange::Upsert(m) if m.key == e.key_in(8, ALL) => Some(m),
        _ => None,
    });
    assert_eq!(back.expect("back").locations, ids(&[INBOX, ALL]));
}

#[tokio::test]
async fn a_message_archived_before_inbox_refuses_does_not_come_back() {
    // P20.12: the adapter remembers INBOX as it last read it, and the user's own archive came after that.
    let mut e = Env::new(with(GM, &[INBOX, LABEL])).await;
    e.snapshot().await;
    let key = e.key_in(GM, ALL);
    assert_eq!(e.act(&key, ProviderAction::Archive).await, Ok((true, None)));
    for _ in 0..2 {
        e.refuse_once(INBOX);
        assert_eq!(e.snapshot().await[0].locations, ids(&[ALL, LABEL]));
        e.refuse_once(INBOX);
        let seen = e.gmail().mail(GM).seen;
        e.gmail().mail(GM).seen = !seen;
        let changes = e.delta().await;
        assert_eq!(changes.len(), 1);
        assert_eq!(upsert(&changes[0]).locations, ids(&[ALL, LABEL]));
    }
}

#[tokio::test]
async fn a_folder_missing_from_one_of_two_lists_keeps_its_special_use() {
    // P20.12: the worker asks a second time and keeps a folder that one of the lists has.
    let mut e = Env::new(with(GM, &[INBOX])).await;
    let short = "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n";
    let list = ("LIST".to_owned(), short.to_owned(), "OK done".to_owned());
    let map: Vec<(String, FolderId)> = e
        .adapter
        .list_folders(&e.account)
        .await
        .unwrap()
        .iter()
        .map(|(id, ..)| (id.as_str().to_owned(), folder_id(id.as_str())))
        .collect();
    e.once.lock().unwrap().push(list);
    assert_eq!(e.adapter.list_folders(&e.account).await.unwrap().len(), 1);
    e.adapter
        .use_folder_map(map.iter().map(|(name, id)| (name.as_str(), *id)));
    assert_eq!(e.snapshot().await[0].key, e.key_in(GM, ALL));
}

#[tokio::test]
async fn a_draft_is_not_reported_under_another_key_while_drafts_refuses() {
    // P20.12: a fresh adapter cannot know the draft's canonical copy, so it says nothing about the draft.
    let mut g = with(GM, &[INBOX]);
    g.add(8, "taslak", &[DRAFTS]);
    let mut e = Env::new(g).await;
    e.refuse_once(DRAFTS);
    let messages = e.snapshot().await;
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].key, e.key_in(GM, ALL));
    // The run that can read Drafts again takes a whole snapshot (P20 review r1).
    let cursor = e.cursor.take().expect("cursor");
    let again = e.adapter.changes(&e.account, cursor).await.unwrap_err();
    assert_eq!(again.kind(), ProviderErrorKind::CursorInvalid);
    let drafts = e.key_in(8, DRAFTS);
    assert!(e.snapshot().await.iter().any(|m| m.key == drafts));
}

#[tokio::test]
async fn a_copy_that_left_a_folder_unread_since_the_start_leaves_the_store_too() {
    // P20 review r1: the store still says INBOX, another client archived the message and this process starts new. Its
    // first snapshot cannot read INBOX, so the store keeps that location; nobody here knows it, so no delta can take it
    // back. The run that reads INBOX again asks for a whole snapshot, whose page says that nothing is in INBOX.
    let mut e = Env::new(with(GM, &[LABEL])).await;
    e.refuse_once(INBOX);
    let page = e.adapter.bootstrap(&e.account, None).await.unwrap();
    assert_eq!(page.unreadable, ids(&[INBOX]));
    // Still refused: that run goes on without it.
    e.cursor = page.delta_cursor;
    e.refuse_once(INBOX);
    assert!(e.delta().await.is_empty());
    let cursor = e.cursor.take().expect("cursor");
    let again = e.adapter.changes(&e.account, cursor).await.unwrap_err();
    assert_eq!(again.kind(), ProviderErrorKind::CursorInvalid);
    let page = e.adapter.bootstrap(&e.account, None).await.unwrap();
    assert!(page.unreadable.is_empty());
    assert_eq!(page.messages[0].locations, ids(&[ALL, LABEL]));
    // From here on the deltas follow INBOX as usual.
    e.cursor = page.delta_cursor;
    assert!(e.delta().await.is_empty());
}

#[tokio::test]
async fn a_move_to_all_mail_takes_the_message_out_of_inbox() {
    // P20 review r1: the row's key already names the All Mail copy, but the message is in INBOX too.
    let mut e = Env::new(with(GM, &[INBOX, LABEL])).await;
    e.snapshot().await;
    let key = e.key_in(GM, ALL);
    assert_eq!(e.act(&key, to(ALL)).await, Ok((true, None)));
    assert_eq!(e.folders_of(GM), [LABEL, ALL]);
    let changes = e.delta().await;
    assert_eq!(changes.len(), 1);
    assert_eq!(upsert(&changes[0]).key, key);
    assert_eq!(upsert(&changes[0]).locations, ids(&[ALL, LABEL]));
    // Once more: it is where it should be. The undo brings it back.
    assert_eq!(e.act(&key, to(ALL)).await, Ok((false, None)));
    assert_eq!(e.act(&key, to(INBOX)).await, Ok((true, None)));
    assert_eq!(e.folders_of(GM), [LABEL, INBOX, ALL]);
    // Gone from the account: an error, never "done".
    e.gmail().mails.clear();
    assert_eq!(e.act(&key, to(ALL)).await, Err(ProviderErrorKind::NotFound));
}

#[tokio::test]
async fn archive_and_its_undo_keep_the_key_before_and_after_a_sync() {
    let mut e = Env::new(with(GM, &[INBOX, LABEL])).await;
    e.snapshot().await;
    let key = e.key_in(GM, ALL);
    for synced in [true, false] {
        assert_eq!(e.act(&key, ProviderAction::Archive).await, Ok((true, None)));
        assert_eq!(e.folders_of(GM), [LABEL, ALL]);
        if synced {
            let changes = e.delta().await;
            assert_eq!(changes.len(), 1);
            assert_eq!(upsert(&changes[0]).locations, ids(&[ALL, LABEL]));
        }
        assert_eq!(e.act(&key, to(INBOX)).await, Ok((true, None)));
        assert_eq!(e.folders_of(GM), [LABEL, INBOX, ALL]);
        if synced {
            let changes = e.delta().await;
            assert_eq!(changes.len(), 1);
            assert_eq!(upsert(&changes[0]).key, key);
            assert_eq!(upsert(&changes[0]).locations, ids(&[ALL, INBOX, LABEL]));
        }
    }
}

#[tokio::test]
async fn trash_from_the_canonical_key_and_back_names_each_new_key() {
    for folders in [vec![INBOX, LABEL], vec![LABEL]] {
        let mut e = Env::new(with(GM, &folders)).await;
        e.snapshot().await;
        let old = e.key_in(GM, ALL);
        let done = e.act(&old, ProviderAction::Trash).await;
        assert_eq!(e.folders_of(GM), [TRASH]);
        let trashed = e.key_in(GM, TRASH);
        assert_eq!(done, Ok((true, Some(trashed.clone()))));
        let changes = e.delta().await;
        assert_eq!(changes[0], RemoteChange::Vanished(old));
        assert_eq!(upsert(&changes[1]).key, trashed);
        assert_eq!(changes.len(), 2);

        // Back: the All Mail copy has a new UID, and that is the key.
        let done = e.act(&trashed, to(INBOX)).await;
        assert_eq!(e.folders_of(GM), [LABEL, INBOX, ALL]);
        let new = e.key_in(GM, ALL);
        assert_eq!(done, Ok((true, Some(new.clone()))));
        let changes = e.delta().await;
        assert_eq!(changes[0], RemoteChange::Vanished(trashed));
        assert_eq!(upsert(&changes[1]).key, new);
        assert_eq!(changes.len(), 2);
    }
    // Trashed by another client since the last sync: in the desired state, no error.
    let mut e = Env::new(with(GM, &[INBOX])).await;
    e.snapshot().await;
    let old = e.key_in(GM, ALL);
    e.gmail().put(GM, TRASH);
    assert_eq!(e.act(&old, ProviderAction::Trash).await, Ok((false, None)));
    // Gone for good: an error.
    e.gmail().mails.clear();
    assert_eq!(
        e.act(&old, ProviderAction::Trash).await,
        Err(ProviderErrorKind::NotFound)
    );
}

#[tokio::test]
async fn a_move_to_a_label_leaves_inbox_and_keeps_the_other_labels() {
    // From INBOX by a move; a message that is only archived is copied.
    for folders in [vec![INBOX, STARRED], vec![STARRED]] {
        let mut e = Env::new(with(GM, &folders)).await;
        e.snapshot().await;
        let key = e.key_in(GM, ALL);
        assert_eq!(e.act(&key, to(LABEL)).await, Ok((true, None)));
        assert_eq!(e.folders_of(GM), [LABEL, STARRED, ALL]);
        let changes = e.delta().await;
        assert_eq!(changes.len(), 1);
        assert_eq!(upsert(&changes[0]).key, key);
    }
    // Spam takes every copy.
    let mut e = Env::new(with(GM, &[INBOX, STARRED])).await;
    e.snapshot().await;
    let done = e.act(&e.key_in(GM, ALL), to(SPAM)).await;
    assert_eq!(done, Ok((true, Some(e.key_in(GM, SPAM)))));
}

/// P22.33: the undo of a move to a label takes that label away, before and after a sync; the others stay.
#[tokio::test]
async fn the_undo_of_a_move_to_a_label_takes_the_label_away() {
    for synced in [true, false] {
        for (folders, home) in [
            (vec![INBOX, STARRED, IMPORTANT], INBOX),
            (vec![STARRED], STARRED),
            (vec![], ALL),
        ] {
            let mut e =
                Env::new(with(GM, if folders.is_empty() { &[ALL] } else { &folders })).await;
            e.snapshot().await;
            let before = e.folders_of(GM);
            let key = e.key_in(GM, ALL);
            assert_eq!(e.act(&key, to(LABEL)).await, Ok((true, None)));
            assert!(e.folders_of(GM).contains(&LABEL));
            if synced {
                e.delta().await;
            }
            let back = e.act_out_of(&key, to(home), Some(LABEL)).await;
            assert_eq!(back, Ok((true, None)), "{home}");
            assert_eq!(e.folders_of(GM), before, "{home}");
            e.delta().await;
            // Asked for again: nothing changes, and it is no error.
            let again = e.act_out_of(&key, to(home), Some(LABEL)).await;
            assert!(matches!(again, Ok((_, None))), "{home}: {again:?}");
            assert_eq!(e.folders_of(GM), before, "{home}");
            assert!(e.delta().await.is_empty());
        }
    }
    // Without the folder it leaves, a move keeps every label.
    let e = Env::new(with(GM, &[INBOX, LABEL])).await;
    let key = e.key_in(GM, ALL);
    assert_eq!(e.act(&key, to(INBOX)).await, Ok((true, None)));
    assert_eq!(e.folders_of(GM), [LABEL, INBOX, ALL]);
}

/// Only a label can be taken away, and only with a visible All Mail: else the message is back and the command says that
/// it is not all done.
#[tokio::test]
async fn a_label_that_cannot_be_taken_away_is_not_reported_as_gone() {
    let mut g = with(GM, &[STARRED, LABEL]);
    g.hidden = vec![ALL];
    let e = Env::new(g).await;
    let key = e.key_in(GM, STARRED);
    assert_eq!(
        e.act_out_of(&key, to(INBOX), Some(LABEL)).await,
        Err(ProviderErrorKind::Unsupported)
    );
    assert_eq!(e.folders_of(GM), [LABEL, INBOX, STARRED, ALL]);

    let e = Env::new(with(GM, &[SENT])).await;
    let key = e.key_in(GM, ALL);
    for never in [SENT, ALL] {
        assert_eq!(
            e.act_out_of(&key, to(INBOX), Some(never)).await,
            Err(ProviderErrorKind::Unsupported)
        );
    }
    assert_eq!(e.folders_of(GM), [INBOX, SENT, ALL]);
    // Trash takes every label along, and a move to a label leaves INBOX by itself.
    assert!(e.act_out_of(&key, to(LABEL), Some(INBOX)).await.is_ok());
    assert_eq!(e.folders_of(GM), [LABEL, SENT, ALL]);
    assert!(e.act_out_of(&key, to(TRASH), Some(LABEL)).await.is_ok());
    assert_eq!(e.folders_of(GM), [TRASH]);
}

#[tokio::test]
async fn with_all_mail_hidden_a_move_names_the_canonical_key_after_it() {
    let mut g = with(GM, &[INBOX, STARRED]);
    g.hidden = vec![ALL];
    let mut e = Env::new(g).await;
    e.snapshot().await;
    // INBOX was the key; of the labels left, Starred has the lower folder id.
    let done = e.act(&e.key_in(GM, INBOX), to(LABEL)).await;
    let key = e.key_in(GM, STARRED);
    assert_eq!(done, Ok((true, Some(key.clone()))));
    let changes = e.delta().await;
    assert_eq!(upsert(changes.last().unwrap()).key, key);
}

/// A snapshot of one message per page: `act` runs after the first page was served.
async fn pages(e: &mut Env, act: ProviderAction, key: ProviderKey) -> Vec<RemoteMessage> {
    let first = e.adapter.bootstrap(&e.account, None).await.unwrap();
    assert!(first.messages.iter().all(|m| m.key != key));
    e.act(&key, act).await.unwrap();
    let mut out = Vec::new();
    let mut next = first.next_page;
    while let Some(token) = next.take() {
        let page = e.adapter.bootstrap(&e.account, Some(token)).await.unwrap();
        out.extend(page.messages);
        next = page.next_page;
        e.cursor = page.delta_cursor;
    }
    out
}

#[tokio::test]
async fn an_action_between_two_snapshot_pages_is_in_the_later_page() {
    let gmail = || {
        let mut g = GmailBox::default();
        // Newest first: 9, then 2.
        g.add(9, "x", &[INBOX]);
        g.add(2, "x", &[INBOX, LABEL]);
        g
    };
    // Read in one copy is read in all, and the next delta has nothing left to report.
    let mut e = Env::paged(gmail()).await;
    let key = e.key_in(2, ALL);
    let served = pages(&mut e, ProviderAction::SetSeen(true), key.clone()).await;
    assert_eq!(served.len(), 1);
    assert!(served[0].flags.seen);
    assert!(e.delta().await.is_empty());
    // Archived: served without INBOX, under the same key.
    let mut e = Env::paged(gmail()).await;
    let served = pages(&mut e, ProviderAction::Archive, key.clone()).await;
    assert_eq!(served[0].key, key);
    assert_eq!(served[0].locations, ids(&[ALL, LABEL]));
    // Deleted: the old key names nothing any more; the delta brings the new one.
    let mut e = Env::paged(gmail()).await;
    let served = pages(&mut e, ProviderAction::Trash, key).await;
    assert!(served.is_empty(), "{served:?}");
    let changes = e.delta().await;
    assert_eq!(upsert(changes.last().unwrap()).key, e.key_in(2, TRASH));
}

#[tokio::test]
async fn a_message_with_three_labels_is_one_hit_also_without_a_sync() {
    let mut g = with(GM, &[INBOX, LABEL, STARRED]);
    g.add(2, "başka fatura", &[LABEL]);
    g.add(3, "fatura", &[SENT]);
    g.add(4, "fatura", &[TRASH]);
    g.add(5, "Çay faturası İğdır", &[INBOX]);
    let e = Env::new(g).await;
    let hits = e.search("fatura", None, 50).await;
    let key = |id, folder| e.key_in(id, folder);
    assert_eq!(
        hits,
        [
            key(5, ALL),
            key(3, ALL),
            key(2, ALL),
            key(GM, ALL),
            key(4, TRASH)
        ]
    );
    // A folder filter keeps only that label.
    assert_eq!(
        e.search("fatura", Some(LABEL), 50).await,
        [key(2, ALL), key(GM, ALL)]
    );
    assert_eq!(
        e.search("fatura", Some(INBOX), 50).await,
        [key(5, ALL), key(GM, ALL)]
    );
    assert_eq!(e.search("fatura", Some(SENT), 50).await, [key(3, ALL)]);
    assert_eq!(e.search("fatura", Some(STARRED), 50).await, [key(GM, ALL)]);
    assert_eq!(e.search("fatura", Some(TRASH), 50).await, [key(4, TRASH)]);
    assert_eq!(e.search("İğdır", Some(INBOX), 50).await, [key(5, ALL)]);
    // Pages of any size hold the same hits in the same order.
    for limit in [1, 2, 3] {
        assert_eq!(e.search("fatura", None, limit).await, hits, "{limit}");
    }
}

#[tokio::test]
async fn with_all_mail_hidden_a_search_still_names_each_message_once() {
    let mut g = with(GM, &[INBOX, LABEL, STARRED]);
    g.add(2, "fatura", &[LABEL]);
    g.add(3, "fatura", &[LABEL, SENT]);
    g.hidden = vec![ALL];
    let e = Env::new(g).await;
    let hits = [e.key_in(GM, INBOX), e.key_in(3, SENT), e.key_in(2, LABEL)];
    for limit in [1, 2, 50] {
        assert_eq!(e.search("fatura", None, limit).await, hits, "{limit}");
    }
    assert_eq!(
        e.search("fatura", Some(LABEL), 50).await,
        [e.key_in(3, SENT), e.key_in(2, LABEL), e.key_in(GM, INBOX)]
    );
}

/// P21.17: the first page after a short round found something. It reads INBOX and the folders that name the key, so new
/// mail never gets the key of its INBOX copy; the labels come with the full page after it.
#[tokio::test]
async fn the_quick_page_after_a_find_names_the_canonical_key() {
    let mut e = Env::new(with(GM, &[INBOX])).await;
    e.snapshot().await;
    let wait = Duration::from_secs(20);
    assert_eq!(e.adapter.wait_for_change(wait).await, Ok(true), "opened");
    let new = GM + 1;
    e.gmail().add(new, "yeni", &[INBOX, LABEL]);
    let news = ("NOOP".into(), "* 7 EXISTS\r\n".into(), "OK Success".into());
    e.once.lock().unwrap().push(news);
    e.adapter.watch_closely(true);
    assert_eq!(e.adapter.wait_for_change(wait).await, Ok(true));

    let before = e.srv.commands().len();
    let page = e
        .adapter
        .changes(&e.account, e.cursor.take().unwrap())
        .await
        .unwrap();
    assert!(page.more);
    assert_eq!(page.changes.len(), 1);
    assert_eq!(upsert(&page.changes[0]).key, e.key_in(new, ALL));
    assert_eq!(upsert(&page.changes[0]).locations, ids(&[INBOX, ALL]));
    let opened: Vec<String> = e.srv.commands()[before..]
        .iter()
        .filter_map(|(_, l)| Some(l.split_once("EXAMINE \"")?.1.trim_end_matches('"').into()))
        .collect();
    assert_eq!(opened[..2], [INBOX, ALL], "labels before All Mail");
    assert!(opened.iter().all(|f| f != LABEL), "{opened:?}");

    e.cursor = Some(page.cursor);
    let rest = e.delta().await;
    assert_eq!(rest.len(), 1);
    assert_eq!(upsert(&rest[0]).key, e.key_in(new, ALL));
    assert_eq!(upsert(&rest[0]).locations, ids(&[INBOX, ALL, LABEL]));
    assert!(e.delta().await.is_empty());
}
