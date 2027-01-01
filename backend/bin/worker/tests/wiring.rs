// SPDX-License-Identifier: AGPL-3.0-only
//! P8.14 acceptance: the sync worker wiring against PostgreSQL (blueprint §8.1–§8.5, ADR-0007, I-06, I-07, I-09;
//! `.claude/rules/sync-send.md`, `.claude/rules/credentials.md`).
//!
//! Expected behaviour comes from docs/architecture/sync.md ("Sync worker wiring") and the sync/send rule:
//!
//! * a claimed account gets its folder map from the provider's mailboxes, then provider mail lands in `messages`
//!   with one `message.created` event each; a later notice brings flag changes and expunges;
//! * a `mail.action` job (desired state recorded by `POST /v1/actions`) is applied at the provider and its operation
//!   becomes `applied`; an account-level refusal (`rate_limited` + `Retry-After`) leaves the operation `pending`
//!   and retries the job no earlier than the provider asked; a message that no longer exists fails the operation
//!   (`not_found`) without touching the rest;
//! * a refused provider cursor re-snapshots the account and converges to the provider's state;
//! * a worker whose account lease was taken over writes nothing more and cannot claim the account's jobs; the new
//!   holder runs them;
//! * a scheduled send whose provider draft vanished (edited by another client) is paused (`draft_changed`) and the
//!   user's clients get an `operation.updated` change; a revoked credential cancels scheduled sends
//!   (`credentials_revoked`);
//! * a backfill job steps through stored metadata, keeps its state only field-encrypted in the job record (no
//!   content, I-06) and completes;
//! * a call longer than the lease keeps the account (heartbeat); a hung one loses it, also when no other worker
//!   exists; a running submission is never cut; a sink that wants no bodies costs no fetch (P20.07);
//! * the worker writes the connection state (P20.13, ADR-0033): `connected` after a sync that succeeded, `auth_required`
//!   after one refused mailbox sign-in, which also ends every attempt and costs the waiting work nothing, `degraded`
//!   after two provider failures in a row, the second one soon after the first (P23.06); the API process signs in neither for such an account;
//! * a message that ToWhom moved keeps its row (P20.10, ADR-0031): the row takes the provider's new key and folder with
//!   the operation's result, so the next sync neither deletes nor creates anything and an undo names the new place;
//! * a Gmail message is one row whatever its labels (P20.11): archive, delete and their undo keep it, before and after
//!   a sync, through the real IMAP adapter against a scripted Gmail account;
//! * a folder that refuses to open once, or is missing from one list, loses nothing: the archive is tried again and only
//!   a folder missing from two lists in a row is deleted (P20.12);
//! * the wait asks the provider often only while somebody has the app open (P21.17): from the first subscriber to the last
//!   one, whatever process serves them, and never longer than the mark's lifetime; not while the provider throttles;
//! * the process loop claims, syncs, and releases the lease on shutdown.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use domain::capability::Capabilities;
use domain::command::SendState;
use domain::error::ProviderErrorKind;
use domain::id::{
    DraftId, FolderId, MailboxAccountId, MembershipId, OperationId, OrganizationId, Uuid,
};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{ImapKey, JmapKey, OpaqueId, ProviderKey};
use provider_core::fake::{FakeAccount, FakeProvider, Op, ScriptedFailure};
use provider_core::{
    AccountRef, ChangePage, CommandOutcome, DraftMessage, FetchFields, MessagePayload,
    OpaqueCursor, Progress, ProviderAdapter, ProviderCommand, ProviderDraftRef, ProviderError,
    ProviderQuery, ProviderRef, RemoteMessage, SearchPage, SnapshotPage, SubmissionOutcome,
    ThreadHeaders,
};
use provider_sync::backfill::{BackfillPlan, BackfillState, BackfillStatus, Position};
use provider_sync::folders::{FolderMap, FolderRole, RemoteFolder};
use provider_sync::pg::PgSendStore;
use provider_sync::pipeline::ReconcilePolicy;
use provider_sync::send::{SendConfig, SendEngine, SendRequest, SendStore};
use provider_sync::{BodySink, NoBodies};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};
use storage::jobs::{self, Lane, NewJob};
use tokio::sync::{Notify, watch};
use worker::WorkerError;
use worker::account::{AccountConfig, AccountWorker, Clock, CycleReport};
use worker::actions::ActionResult;
use worker::connector::{ConnectError, Connector, MailboxAdapter};
use worker::jobs::{decode_backfill, encode_backfill, enqueue_backfill};
use worker::keys::FieldRoots;
use worker::process::{Ended, Worker, WorkerConfig};

#[path = "../../../crates/provider-imap/tests/support/mod.rs"]
mod imap_support;

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const MEMBER_A: &str = "01900000-0000-7000-8000-0000000000a3";
/// 2026-12-09T08:00:00Z.
const T0: i64 = 1_796_803_200_000;
const ROOT: &[u8] = b"p8.14-test-field-root-secret-0123456789abcdef";
const CANARY: &str = "CANARY-WORKER-9d2e";

fn org() -> OrganizationId {
    ORG_A.parse().unwrap()
}
fn acct() -> MailboxAccountId {
    ACCT_A.parse().unwrap()
}
fn account() -> AccountRef {
    AccountRef::new(org(), acct())
}
fn roots() -> FieldRoots {
    FieldRoots::new(vec![(1, ROOT.to_vec())], 1).expect("roots")
}
fn uuid(n: u64) -> Uuid {
    format!("01900000-0000-7000-8000-{n:012x}").parse().unwrap()
}

fn key(n: u32) -> ProviderKey {
    ProviderKey::Jmap(JmapKey {
        account: acct(),
        email_id: OpaqueId::new(format!("e{n}")).unwrap(),
    })
}

/// A mailbox without a special-use role (a user folder).
fn user_folder(id: &str, name: &str) -> RemoteFolder {
    RemoteFolder {
        role: None,
        ..remote(id, name, FolderRole::Inbox)
    }
}

fn remote(id: &str, name: &str, role: FolderRole) -> RemoteFolder {
    RemoteFolder {
        provider_id: OpaqueId::new(id).unwrap(),
        name: name.to_owned(),
        path: None,
        parent: None,
        role: Some(role),
        uidvalidity: None,
    }
}

// ---------------------------------------------------------------- test adapter and connector

/// The fake provider behind the worker's ports: the fake account is registered with the folder ids the worker's
/// folder map assigned (as a real adapter maps provider mailbox ids to ToWhom folder ids).
struct TestAdapter {
    fake: Arc<FakeProvider>,
    folders: Vec<RemoteFolder>,
    created: Arc<Mutex<Vec<RemoteFolder>>>,
    map: Arc<Mutex<Option<FolderMap>>>,
    notice: Arc<Notify>,
    on_submit: Arc<Mutex<Option<SubmitHook>>>,
    after_accept: Arc<Mutex<Option<SubmitHook>>>,
    ends_waits: Arc<AtomicBool>,
    wait_over: Arc<Notify>,
    commanding: Arc<AtomicBool>,
    on_fetch: Arc<Mutex<Option<SubmitHook>>>,
    on_headers: Arc<Mutex<Option<SubmitHook>>>,
    on_list: Arc<Mutex<Option<SubmitHook>>>,
    on_bootstrap: Arc<Mutex<Option<SubmitHook>>>,
    calls: Calls,
    imap_ids: Arc<AtomicBool>,
    removals: Removals,
    list_down: Arc<AtomicBool>,
    lost: Lost,
    lists: Lists,
    password: Password,
    imap: Imap,
}

/// How many of the next `list_folders` and `check_connection` calls find their connection lost (P20.31).
#[derive(Clone, Default)]
struct Lost(Arc<AtomicU64>);

impl Lost {
    fn next(&self, calls: u64) {
        self.0.store(calls, Ordering::SeqCst);
    }
    fn check(&self) -> Result<(), ProviderError> {
        let take = |n: u64| n.checked_sub(1);
        match self.0.try_update(Ordering::SeqCst, Ordering::SeqCst, take) {
            Ok(_) => Err(ProviderError::new(ProviderErrorKind::Transient).as_connection_lost()),
            Err(_) => Ok(()),
        }
    }
}

/// The mailbox lists to answer with next instead of the whole one.
type Lists = Arc<Mutex<std::collections::VecDeque<Vec<RemoteFolder>>>>;

/// The provider as an IMAP account shows itself (P20.10): messages carry IMAP keys, so a move gives a new one, and a
/// snapshot is one listing that is served in pages; a message moved since is left out of the pages not served yet.
#[derive(Clone, Default)]
struct Imap {
    on: Arc<AtomicBool>,
    listing: Arc<Mutex<Vec<RemoteMessage>>>,
    delta: Arc<Mutex<Option<OpaqueCursor>>>,
    /// The keys the commands named, in order.
    named: Arc<Mutex<Vec<ProviderKey>>>,
    /// The keys that moves replaced.
    gone: Arc<Mutex<Vec<ProviderKey>>>,
    /// The new key to report instead of the real one for the next command.
    answer: Arc<Mutex<Option<Option<ProviderKey>>>>,
    /// Each runs once: after the folders were listed, when a page is ready to be returned, before the next delta is
    /// read, and after the provider did a command.
    on_listed: Arc<Mutex<Option<SubmitHook>>>,
    on_page: Arc<Mutex<Option<SubmitHook>>>,
    on_changes: Arc<Mutex<Option<SubmitHook>>>,
    on_applied: Arc<Mutex<Option<SubmitHook>>>,
}

async fn run_hook(hook: &Mutex<Option<SubmitHook>>) {
    let hook = hook.lock().unwrap().take();
    if let Some(hook) = hook {
        hook().await;
    }
}

impl Imap {
    async fn bootstrap(
        &self,
        fake: &FakeProvider,
        a: &AccountRef,
        page: Option<OpaqueCursor>,
    ) -> provider_core::Result<SnapshotPage> {
        const PAGE: usize = 4;
        let from = match page {
            Some(token) => token.expose().parse().expect("a page token"),
            None => {
                let mut all = Vec::new();
                let mut p = fake.bootstrap(a, None).await?;
                loop {
                    all.append(&mut p.messages);
                    let Some(next) = p.next_page else { break };
                    p = fake.bootstrap(a, Some(next)).await?;
                }
                *self.listing.lock().unwrap() = all;
                *self.delta.lock().unwrap() = p.delta_cursor;
                run_hook(&self.on_listed).await;
                0
            }
        };
        let page = {
            let all = self.listing.lock().unwrap();
            let gone = self.gone.lock().unwrap();
            let to = (from + PAGE).min(all.len());
            let more = to < all.len();
            SnapshotPage {
                messages: all[from..to]
                    .iter()
                    .filter(|m| !gone.contains(&m.key))
                    .cloned()
                    .collect(),
                next_page: more.then(|| OpaqueCursor::new(to.to_string()).unwrap()),
                delta_cursor: self.delta.lock().unwrap().clone().filter(|_| !more),
                unreadable: Vec::new(),
            }
        };
        run_hook(&self.on_page).await;
        Ok(page)
    }
}

/// Whether the provider refuses the account's password, and how often it was presented since (P20.13). The adapter
/// has no memory of its own here: every refused call counts as a sign-in.
#[derive(Clone, Default)]
struct Password {
    refused: Arc<AtomicBool>,
    logins: Arc<AtomicU64>,
    /// The refusal comes from the token store: the OAuth grant was withdrawn.
    withdrawn: Arc<AtomicBool>,
}

impl Password {
    fn refuse(&self, refuse: bool) {
        self.logins.store(0, Ordering::SeqCst);
        self.refused.store(refuse, Ordering::SeqCst);
    }
    fn check(&self) -> Result<(), ProviderError> {
        if !self.refused.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.logins.fetch_add(1, Ordering::SeqCst);
        let source = if self.withdrawn.load(Ordering::SeqCst) {
            provider_core::ErrorSource::Vault
        } else {
            provider_core::ErrorSource::Mailbox
        };
        Err(ProviderError::new(ProviderErrorKind::Unauthorized).from_source(source))
    }
    fn logins(&self) -> u64 {
        self.logins.load(Ordering::SeqCst)
    }
}

/// What reached the provider: snapshots started (`bootstrap(None)`), messages fetched, commands answered (P20.07),
/// change notices waited for, and the order of the listing, delta and user calls (P20.06).
#[derive(Clone, Default)]
struct Calls {
    snapshots: Arc<AtomicU64>,
    fetches: Arc<AtomicU64>,
    answered: Progress,
    waits: Arc<AtomicU64>,
    /// How long each of them was to be at most.
    lengths: Arc<Mutex<Vec<Duration>>>,
    /// Every change of `watch_closely` (P21.17), how often it was said, and what `throttled_until` answers.
    closely: Arc<Mutex<Vec<bool>>>,
    closely_said: Arc<AtomicU64>,
    throttled: Arc<Mutex<Option<std::time::Instant>>>,
    log: Arc<Mutex<Vec<&'static str>>>,
}

impl Calls {
    fn note(&self, call: &'static str) {
        self.log.lock().unwrap().push(call);
    }
    /// The calls since the last look.
    fn take(&self) -> Vec<&'static str> {
        std::mem::take(&mut *self.log.lock().unwrap())
    }
}

/// The `remove_draft` calls that reached the provider, and the failures to answer the next ones with (P20.04).
#[derive(Clone, Default)]
struct Removals {
    calls: Arc<Mutex<Vec<ProviderKey>>>,
    failures: Arc<Mutex<Vec<ProviderErrorKind>>>,
}

/// The id a mail of `op` carries when [`Env::with_imap_ids`] is on (without angle brackets).
fn outgoing_id(op: OperationId) -> String {
    format!("out-{op}@example.test")
}

/// Runs once, when the next submission reaches the provider (before it is accepted).
type SubmitHook = Box<dyn FnOnce() -> std::pin::Pin<Box<dyn Future<Output = ()> + Send>> + Send>;

impl ProviderAdapter for TestAdapter {
    fn capabilities(
        &self,
        a: &AccountRef,
    ) -> impl Future<Output = provider_core::Result<Capabilities>> + Send {
        self.fake.capabilities(a)
    }
    fn message_limit(
        &self,
        _: &AccountRef,
    ) -> impl Future<Output = provider_core::Result<Option<u64>>> + Send {
        self.calls.note("message_limit");
        std::future::ready(Ok(Some(35_000_000)))
    }
    fn bootstrap(
        &self,
        a: &AccountRef,
        p: Option<OpaqueCursor>,
    ) -> impl Future<Output = provider_core::Result<SnapshotPage>> + Send {
        self.calls.note("bootstrap");
        if p.is_none() {
            self.calls.snapshots.fetch_add(1, Ordering::SeqCst);
        }
        let hook = self.on_bootstrap.lock().unwrap().take();
        let (fake, a) = (self.fake.clone(), *a);
        let password = self.password.clone();
        let imap = self.imap.clone();
        async move {
            if let Some(hook) = hook {
                hook().await;
            }
            password.check()?;
            if imap.on.load(Ordering::SeqCst) {
                return imap.bootstrap(&fake, &a, p).await;
            }
            fake.bootstrap(&a, p).await
        }
    }
    fn changes(
        &self,
        a: &AccountRef,
        c: OpaqueCursor,
    ) -> impl Future<Output = provider_core::Result<ChangePage>> + Send {
        self.calls.note("changes");
        let refused = self.password.check();
        let (fake, a, imap) = (self.fake.clone(), *a, self.imap.clone());
        async move {
            refused?;
            run_hook(&imap.on_changes).await;
            fake.changes(&a, c).await
        }
    }
    fn fetch_message(
        &self,
        m: &ProviderRef,
        f: FetchFields,
    ) -> impl Future<Output = provider_core::Result<MessagePayload>> + Send {
        self.calls.fetches.fetch_add(1, Ordering::SeqCst);
        let hook = self.on_fetch.lock().unwrap().take();
        let fake = self.fake.clone();
        let m = m.clone();
        let password = self.password.clone();
        async move {
            if let Some(hook) = hook {
                hook().await;
            }
            password.check()?;
            fake.fetch_message(&m, f).await
        }
    }
    fn fetch_headers(
        &self,
        m: &[ProviderRef],
    ) -> impl Future<Output = provider_core::Result<Vec<Option<MessagePayload>>>> + Send {
        let (refused, headers) = (self.password.check(), self.fake.fetch_headers(m));
        let hook = self.on_headers.clone();
        async move {
            run_hook(&hook).await;
            refused?;
            headers.await
        }
    }
    fn search(
        &self,
        a: &AccountRef,
        q: ProviderQuery,
    ) -> impl Future<Output = provider_core::Result<SearchPage>> + Send {
        self.fake.search(a, q)
    }
    fn apply(
        &self,
        c: &ProviderCommand,
    ) -> impl Future<Output = provider_core::Result<CommandOutcome>> + Send {
        self.calls.note("apply");
        let refused = self.password.check();
        let applied = refused.is_ok().then(|| self.fake.apply(c));
        let imap = self.imap.clone();
        let named = c.target.key().clone();
        async move {
            refused?;
            imap.named.lock().unwrap().push(named.clone());
            let mut outcome = applied.expect("not refused").await?;
            if outcome.new_key.is_some() {
                imap.gone.lock().unwrap().push(named);
            }
            if let Some(answer) = imap.answer.lock().unwrap().take() {
                outcome.new_key = answer;
            }
            run_hook(&imap.on_applied).await;
            Ok(outcome)
        }
    }
    fn save_draft(
        &self,
        a: &AccountRef,
        d: &DraftMessage,
        r: Option<&ProviderKey>,
    ) -> impl Future<Output = provider_core::Result<ProviderKey>> + Send {
        self.fake.save_draft(a, d, r)
    }
    fn submit(
        &self,
        d: &ProviderDraftRef,
        k: OperationId,
    ) -> impl Future<Output = provider_core::Result<SubmissionOutcome>> + Send {
        self.calls.note("submit");
        let hook = self.on_submit.lock().unwrap().take();
        let fake = self.fake.clone();
        let d = d.clone();
        let password = self.password.clone();
        async move {
            if let Some(hook) = hook {
                hook().await;
            }
            password.check()?;
            fake.submit(&d, k).await
        }
    }
    async fn submit_telling(
        &self,
        d: &ProviderDraftRef,
        k: OperationId,
        accepted: &(dyn Fn() + Send + Sync),
    ) -> provider_core::Result<SubmissionOutcome> {
        let outcome = self.submit(d, k).await?;
        let hook = self.after_accept.lock().unwrap().take();
        if let Some(hook) = hook {
            accepted();
            hook().await;
        }
        Ok(outcome)
    }
    fn find_by_message_id(
        &self,
        a: &AccountRef,
        f: FolderId,
        id: &str,
    ) -> impl Future<Output = provider_core::Result<Vec<ProviderKey>>> + Send {
        self.fake.find_by_message_id(a, f, id)
    }
    async fn outgoing_message_id(
        &self,
        _: &AccountRef,
        op: OperationId,
        _: &[u8],
        draft_id: &str,
    ) -> provider_core::Result<String> {
        Ok(if self.imap_ids.load(Ordering::SeqCst) {
            outgoing_id(op)
        } else {
            draft_id.to_owned()
        })
    }
    async fn remove_draft(&self, d: &ProviderDraftRef, id: &str) -> provider_core::Result<()> {
        if !self.imap_ids.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.removals.calls.lock().unwrap().push(d.key().clone());
        if let Some(kind) = self.removals.failures.lock().unwrap().pop() {
            return Err(ProviderError::new(kind));
        }
        assert!(
            id.starts_with('m') && id.ends_with("@example.test"),
            "the draft's own id, not the mail's: {id}"
        );
        self.fake.vanish(d.account(), d.key());
        Ok(())
    }
    /// Like IMAP on a server that keeps no copy: one with [`outgoing_id`] in Sent, unless it is there.
    async fn file_sent_copy(
        &self,
        d: &ProviderDraftRef,
        op: OperationId,
    ) -> provider_core::Result<()> {
        if !self.imap_ids.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.calls.note("file_sent_copy");
        self.fake.file_sent_copy(d, op).await?;
        let sent = self.map.lock().unwrap().as_ref().unwrap().get("sent");
        let (sent, id) = (sent.expect("Sent"), outgoing_id(op));
        let there = self.fake.find_by_message_id(d.account(), sent, &id).await?;
        if there.is_empty() {
            let n = 9_000 + u32::from(op.uuid().as_bytes()[15]);
            let copy = RemoteMessage {
                key: key(n),
                thread: None,
                locations: vec![sent],
                flags: MessageFlags::default(),
                received_at: Timestamp(T0),
                size: 1,
                headers: ThreadHeaders {
                    message_id: Some(id),
                    ..ThreadHeaders::default()
                },
            };
            self.fake.deliver(d.account(), copy, b"x".to_vec());
        }
        Ok(())
    }
}

impl MailboxAdapter for TestAdapter {
    async fn list_folders(&self, _: &AccountRef) -> Result<Vec<RemoteFolder>, ProviderError> {
        self.calls.note("list");
        run_hook(&self.on_list).await;
        if self.list_down.load(Ordering::SeqCst) {
            return Err(ProviderError::new(ProviderErrorKind::Transient));
        }
        self.lost.check()?;
        self.password.check()?;
        if let Some(list) = self.lists.lock().unwrap().pop_front() {
            return Ok(list);
        }
        let created = self.created.lock().unwrap().clone();
        Ok(self.folders.iter().cloned().chain(created).collect())
    }

    fn use_folder_map(&self, map: &FolderMap) {
        let mut held = self.map.lock().unwrap();
        if held.is_none() {
            let id = |p: &str| map.get(p).expect("mapped folder");
            self.fake.add_account(
                FakeAccount::new(
                    org(),
                    acct(),
                    Capabilities {
                        drafts: true,
                        ..Capabilities::default()
                    },
                    id("inbox"),
                    id("trash"),
                )
                .with_drafts(id("drafts")),
            );
        }
        *held = Some(map.clone());
    }

    fn use_stored_folders(&self, map: &FolderMap, roles: &BTreeMap<String, FolderRole>) {
        assert_eq!(roles.get("drafts"), Some(&FolderRole::Drafts), "{roles:?}");
        assert_eq!(roles.get("trash"), Some(&FolderRole::Trash), "{roles:?}");
        self.use_folder_map(map);
    }

    async fn check_connection(&self) -> Result<(), ProviderError> {
        self.calls.note("check");
        self.lost.check()
    }

    async fn wait_for_change(&self, max: Duration) -> Result<bool, ProviderError> {
        self.calls.waits.fetch_add(1, Ordering::SeqCst);
        self.password.check()?;
        self.calls.lengths.lock().unwrap().push(max);
        let ends = self.ends_waits.load(Ordering::SeqCst);
        tokio::select! {
            r = tokio::time::timeout(max, self.notice.notified()) => Ok(r.is_ok()),
            () = self.wait_over.notified(), if ends => Ok(false),
        }
    }

    fn end_wait(&self) {
        self.wait_over.notify_waiters();
    }

    fn commanding(&self) -> bool {
        self.commanding.load(Ordering::SeqCst)
    }

    fn watch_closely(&self, on: bool) {
        self.calls.closely_said.fetch_add(1, Ordering::SeqCst);
        let mut said = self.calls.closely.lock().unwrap();
        if said.last().copied().unwrap_or(false) != on {
            said.push(on);
        }
    }

    fn throttled_until(&self) -> Option<std::time::Instant> {
        *self.calls.throttled.lock().unwrap()
    }

    fn progress(&self) -> Progress {
        self.calls.answered.clone()
    }
}

#[derive(Clone)]
struct Env {
    fake: Arc<FakeProvider>,
    map: Arc<Mutex<Option<FolderMap>>>,
    notice: Arc<Notify>,
    on_submit: Arc<Mutex<Option<SubmitHook>>>,
    /// Runs once after the provider accepted the next submission, before the call returns: IMAP files and tidies then.
    after_accept: Arc<Mutex<Option<SubmitHook>>>,
    /// `end_wait` ends the running wait, as on IMAP.
    ends_waits: Arc<AtomicBool>,
    wait_over: Arc<Notify>,
    /// What `commanding` answers.
    commanding: Arc<AtomicBool>,
    on_fetch: Arc<Mutex<Option<SubmitHook>>>,
    /// Run once, inside the next header read and the next folder listing.
    on_headers: Arc<Mutex<Option<SubmitHook>>>,
    on_list: Arc<Mutex<Option<SubmitHook>>>,
    /// Runs once, inside the next snapshot call (the account's folder map is known by then).
    on_bootstrap: Arc<Mutex<Option<SubmitHook>>>,
    calls: Calls,
    extra: Vec<RemoteFolder>,
    /// Mailboxes created at the provider after the adapters were made (another client), shared by all of them.
    created: Arc<Mutex<Vec<RemoteFolder>>>,
    /// `list_folders` fails (transient) while this is set.
    list_down: Arc<AtomicBool>,
    lost: Lost,
    lists: Lists,
    /// The submitted mail gets a `Message-ID` of its own and drafts are removed on request (IMAP/SMTP, P20.04).
    imap_ids: Arc<AtomicBool>,
    removals: Removals,
    password: Password,
    imap: Imap,
    /// The connector answers with this error while it is set.
    connect_fails: Arc<Mutex<Option<ConnectError>>>,
}

impl Env {
    fn new() -> Self {
        Self {
            fake: Arc::new(FakeProvider::new(4)),
            map: Arc::new(Mutex::new(None)),
            notice: Arc::new(Notify::new()),
            on_submit: Arc::new(Mutex::new(None)),
            after_accept: Arc::default(),
            ends_waits: Arc::default(),
            wait_over: Arc::default(),
            commanding: Arc::default(),
            on_fetch: Arc::new(Mutex::new(None)),
            on_headers: Arc::default(),
            on_list: Arc::default(),
            on_bootstrap: Arc::new(Mutex::new(None)),
            calls: Calls::default(),
            extra: Vec::new(),
            created: Arc::new(Mutex::new(Vec::new())),
            imap_ids: Arc::new(AtomicBool::new(false)),
            removals: Removals::default(),
            list_down: Arc::new(AtomicBool::new(false)),
            lost: Lost::default(),
            lists: Lists::default(),
            password: Password::default(),
            imap: Imap::default(),
            connect_fails: Arc::default(),
        }
    }
    /// The account submits like IMAP/SMTP: the mail carries [`outgoing_id`].
    fn with_imap_ids(self) -> Self {
        self.imap_ids.store(true, Ordering::SeqCst);
        self
    }
    /// The account also has a Sent mailbox.
    fn with_sent(mut self) -> Self {
        self.extra.push(remote("sent", "Sent", FolderRole::Sent));
        self
    }
    fn adapter(&self) -> TestAdapter {
        TestAdapter {
            fake: self.fake.clone(),
            folders: vec![
                remote("inbox", "Inbox", FolderRole::Inbox),
                remote("trash", "Trash", FolderRole::Trash),
                remote("drafts", "Drafts", FolderRole::Drafts),
            ]
            .into_iter()
            .chain(self.extra.iter().cloned())
            .collect(),
            created: self.created.clone(),
            map: self.map.clone(),
            notice: self.notice.clone(),
            on_submit: self.on_submit.clone(),
            after_accept: self.after_accept.clone(),
            ends_waits: self.ends_waits.clone(),
            wait_over: self.wait_over.clone(),
            commanding: self.commanding.clone(),
            on_fetch: self.on_fetch.clone(),
            on_headers: self.on_headers.clone(),
            on_list: self.on_list.clone(),
            on_bootstrap: self.on_bootstrap.clone(),
            calls: self.calls.clone(),
            imap_ids: self.imap_ids.clone(),
            removals: self.removals.clone(),
            list_down: self.list_down.clone(),
            lost: self.lost.clone(),
            lists: self.lists.clone(),
            password: self.password.clone(),
            imap: self.imap.clone(),
        }
    }
    /// The account is an IMAP one ([`Imap`]).
    fn imap(self) -> Self {
        self.imap.on.store(true, Ordering::SeqCst);
        self
    }
    fn folder(&self, p: &str) -> FolderId {
        self.map.lock().unwrap().as_ref().unwrap().get(p).unwrap()
    }
    /// The IMAP key of UID `uid` in the folder `p`.
    fn uid(&self, p: &str, uid: u32) -> ProviderKey {
        ProviderKey::Imap(ImapKey {
            account: acct(),
            folder: self.folder(p),
            uidvalidity: 1.try_into().unwrap(),
            uid: uid.try_into().unwrap(),
            gm_msgid: None,
        })
    }
    fn msg(&self, n: u32) -> RemoteMessage {
        let imap = self.imap.on.load(Ordering::SeqCst);
        RemoteMessage {
            key: if imap { self.uid("inbox", n) } else { key(n) },
            thread: (!imap).then(|| OpaqueId::new(format!("t{n}")).unwrap()),
            locations: vec![self.folder("inbox")],
            flags: MessageFlags::default(),
            received_at: Timestamp(T0 - 3_600_000 * i64::from(n)),
            size: 500 + u64::from(n),
            headers: ThreadHeaders::default(),
        }
    }
    fn deliver(&self, n: u32) {
        self.fake.deliver(
            &account(),
            self.msg(n),
            format!("Subject: s{n}\r\n\r\n{CANARY} {n} İşçi 日本\r\n").into_bytes(),
        );
    }
}

struct TestConnector {
    env: Env,
    revoked: AtomicBool,
}

impl Connector for TestConnector {
    type Adapter = TestAdapter;
    async fn connect(&self, _: &AccountRef) -> Result<TestAdapter, ConnectError> {
        if let Some(e) = *self.env.connect_fails.lock().unwrap() {
            return Err(e);
        }
        if self.revoked.load(Ordering::SeqCst) {
            Err(ConnectError::Revoked)
        } else {
            Ok(self.env.adapter())
        }
    }
}

#[derive(Clone, Default)]
struct CountingBodies(Arc<AtomicU64>);

impl BodySink for CountingBodies {
    fn accept(&self, _: &ProviderRef, _: MessagePayload) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

// ---------------------------------------------------------------- database

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate"); // changes nothing on a migrated_db
    let sql = format!(
        "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{ORG_A}', 'company', 'Org', 'eu');
         INSERT INTO users (id, identity_issuer, identity_subject, locale)
         VALUES ('01900000-0000-7000-8000-000000000001', 'https://id.example.test', 'u1', 'en');
         INSERT INTO memberships (id, organization_id, user_id, role, status)
         VALUES ('{MEMBER_A}', '{ORG_A}', '01900000-0000-7000-8000-000000000001', 'owner', 'active');
         INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
             external_identity_hash, identity_key_version, email_enc, connection_state)
         VALUES ('{ACCT_A}', '{ORG_A}', 'personal', 'fastmail', 'jmap', decode(lpad(to_hex(1), 64, '0'), 'hex'), 1,
                 decode('01' || repeat('ab', 48), 'hex'), 'connected');"
    );
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

async fn app_pool(db: &PgPool) -> PgPool {
    let login = harness::login_pool(db, APP_ROLE).await.expect("app login");
    let pool = PgPoolOptions::new()
        .max_connections(8)
        .after_connect(|conn, _| {
            Box::pin(async move {
                conn.execute(AssertSqlSafe(format!("SET ROLE {APP_ROLE}")))
                    .await
                    .map(|_| ())
            })
        })
        .connect_with(login.connect_options().as_ref().clone())
        .await
        .expect("app pool");
    login.close().await;
    pool
}

fn clock(at: &Arc<AtomicI64>) -> Clock {
    let at = at.clone();
    Arc::new(move || at.load(Ordering::SeqCst))
}

fn config() -> AccountConfig {
    AccountConfig {
        send: SendConfig {
            undo_window_ms: 10_000,
            max_attempts: 3,
            retry_base_ms: 1_000,
            retry_max_ms: 8_000,
        },
        backfill_steps: 1,
        // Only between the phases and pages, unless a test asks for more ([`quick`]).
        user_work_every: Duration::from_secs(3_600),
        ..AccountConfig::default()
    }
}

/// [`config`] that looks for due user work every few real milliseconds (P20.06).
fn quick() -> AccountConfig {
    AccountConfig {
        user_work_every: Duration::from_millis(5),
        watched_every: Duration::from_millis(5),
        ..config()
    }
}

async fn claim(pool: &PgPool, owner: &str, now: i64) -> connection_manager::lease::AccountLease {
    let m = connection_manager::lease::LeaseManager::new(pool.clone(), owner).unwrap();
    m.claim(10, 600_000, now)
        .await
        .unwrap()
        .pop()
        .expect("lease")
}

fn account_worker(
    pool: &PgPool,
    owner: &str,
    lease: connection_manager::lease::AccountLease,
    env: &Env,
    bodies: CountingBodies,
    clock: Clock,
) -> AccountWorker<TestAdapter, CountingBodies> {
    account_worker_with(pool, owner, lease, env, bodies, clock, config())
}

fn account_worker_with(
    pool: &PgPool,
    owner: &str,
    lease: connection_manager::lease::AccountLease,
    env: &Env,
    bodies: CountingBodies,
    clock: Clock,
    config: AccountConfig,
) -> AccountWorker<TestAdapter, CountingBodies> {
    let r = roots();
    AccountWorker::new(
        pool.clone(),
        owner,
        lease,
        env.adapter(),
        bodies,
        r.keyring(org()).unwrap(),
        r.keyring(org()).unwrap(),
        config,
        clock,
    )
    .expect("worker")
}

/// Records a desired-state action and its `mail.action` job the way `POST /v1/actions` does.
async fn record_action(
    pool: &PgPool,
    op: Uuid,
    action: &str,
    messages: &[Uuid],
    value: Option<bool>,
    now: i64,
) -> Uuid {
    record_action_with(pool, op, action, messages, value, now, 8).await
}

/// [`record_action`] with the job's attempt budget.
async fn record_action_with(
    pool: &PgPool,
    op: Uuid,
    action: &str,
    messages: &[Uuid],
    value: Option<bool>,
    now: i64,
    max_attempts: u32,
) -> Uuid {
    record(pool, op, (action, value, None), messages, now, max_attempts).await
}

async fn record(
    pool: &PgPool,
    op: Uuid,
    (action, value, target): (&str, Option<bool>, Option<FolderId>),
    messages: &[Uuid],
    now: i64,
    max_attempts: u32,
) -> Uuid {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(ORG_A)
        .execute(&mut *tx)
        .await
        .unwrap();
    let ids: Vec<String> = messages.iter().map(|m| m.to_string()).collect();
    sqlx::query(
        "INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, action,
                                       message_ids, desired_value, requested_by_membership_id, target_folder_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid[], $8, $9::uuid, $10::uuid)",
    )
    .bind(op.to_string())
    .bind(ORG_A)
    .bind(ACCT_A)
    .bind(format!("k-{op}"))
    .bind(vec![7u8; 32])
    .bind(action)
    .bind(&ids)
    .bind(value)
    .bind(MEMBER_A)
    .bind(target.map(|f| f.to_string()))
    .execute(&mut *tx)
    .await
    .unwrap();
    let mut job = NewJob::new(org(), "mail.action", Lane::Interactive);
    job.account = Some(acct());
    job.ref_id = Some(op);
    job.max_attempts = max_attempts;
    let id = jobs::enqueue(&mut tx, &job, now).await.unwrap().id;
    tx.commit().await.unwrap();
    id
}

async fn message_id(db: &PgPool, n: u32) -> Uuid {
    let id: String = sqlx::query_scalar("SELECT id::text FROM messages WHERE provider_key = $1")
        .bind(format!("jmap:e{n}"))
        .fetch_one(db)
        .await
        .unwrap();
    id.parse().unwrap()
}

async fn op_state(db: &PgPool, op: Uuid) -> (String, Option<String>) {
    let r = sqlx::query("SELECT state, result_code FROM operation_dedupe WHERE id = $1::uuid")
        .bind(op.to_string())
        .fetch_one(db)
        .await
        .unwrap();
    (r.get(0), r.get(1))
}

async fn job_row(db: &PgPool, id: Uuid) -> (String, i64) {
    let r = sqlx::query(
        "SELECT status, (extract(epoch FROM next_run_at) * 1000)::bigint FROM jobs WHERE id = $1::uuid",
    )
    .bind(id.to_string())
    .fetch_one(db)
    .await
    .unwrap();
    (r.get(0), r.get(1))
}

async fn live_keys(db: &PgPool) -> Vec<(String, i16)> {
    sqlx::query(
        "SELECT provider_key, flags FROM messages
          WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL AND provider_key LIKE 'jmap:%' ORDER BY 1",
    )
    .bind(ACCT_A)
    .fetch_all(db)
    .await
    .unwrap()
    .iter()
    .map(|r| (r.get(0), r.get(1)))
    .collect()
}

async fn events(db: &PgPool, kind: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM change_log WHERE mailbox_account_id = $1::uuid AND kind = $2",
    )
    .bind(ACCT_A)
    .bind(kind)
    .fetch_one(db)
    .await
    .unwrap()
}

// ---------------------------------------------------------------- tests

#[test]
fn backfill_record_round_trips_and_refuses_garbage() {
    let plan = BackfillPlan {
        recent_since: Timestamp(T0 - 86_400_000),
        history_since: Some(Timestamp(T0 - 10 * 86_400_000)),
        full_archive: true,
        batch: 7,
    };
    let state = BackfillState {
        stage: 2,
        after: Some(Position {
            received_at: Timestamp(-5),
            key: "jmap:a:b|c İş".to_owned(),
        }),
        stage_done: 3,
        fetched: 9,
        skipped: 1,
        status: BackfillStatus::Paused,
    };
    let text = encode_backfill(&plan, &state);
    assert!(!text.contains("İş"), "key text is hex-encoded: {text}");
    assert_eq!(decode_backfill(&text), Some((plan, state)));
    let fresh = BackfillState::start();
    let p2 = BackfillPlan::new(Timestamp(T0));
    assert_eq!(
        decode_backfill(&encode_backfill(&p2, &fresh)),
        Some((p2, fresh))
    );
    for bad in [
        "",
        "bf1",
        "bf2|1|-|0|50|0|-|-|0|0|0|running",
        "bf1|x|-|0|50|0|-|-|0|0|0|running",
        "bf1|1|-|2|50|0|-|-|0|0|0|running",
        "bf1|1|-|0|50|0|-|zz|0|0|0|running",
        "bf1|1|-|0|50|0|-|-|0|0|0|sleeping",
    ] {
        assert_eq!(decode_backfill(bad), None, "{bad}");
    }
}

#[tokio::test]
async fn claimed_account_syncs_folders_delta_actions_and_reconciles() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let lease = claim(&pool, "worker-a", T0).await;
    let mut w = account_worker(
        &pool,
        "worker-a",
        lease,
        &env,
        CountingBodies::default(),
        clock(&now),
    );

    // Taking the account: folder map from the provider's mailboxes.
    w.start().await.expect("start");
    let folders: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM folders WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL",
    )
    .bind(ACCT_A)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(folders, 3);

    // First run: the snapshot of what the provider holds.
    for n in 1..=6 {
        env.deliver(n);
    }
    assert!(w.hint());
    let r = w.cycle().await.expect("cycle");
    assert!(r.delta.expect("delta ran").caught_up);
    assert_eq!(live_keys(&db).await.len(), 6);
    assert_eq!(events(&db, "message.created").await, 6);

    // A notice with nothing new: no new event.
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(events(&db, "message.created").await, 6);
    // No hint: no delta run at all.
    assert_eq!(w.cycle().await.unwrap().delta, None);

    // Provider-side change and expunge come in with the next hint.
    let mut m2 = env.msg(2);
    m2.flags.flagged = true;
    env.fake.deliver(&account(), m2, b"x".to_vec());
    env.fake.vanish(&account(), &key(6));
    w.hint();
    w.cycle().await.unwrap();
    let rows = live_keys(&db).await;
    assert_eq!(rows.len(), 5);
    assert!(rows.contains(&("jmap:e2".to_owned(), 2)), "{rows:?}");
    assert_eq!(events(&db, "message.deleted").await, 1);

    // mail.action: applied at the provider, operation applied, job done; the next delta shows the flag.
    let m1 = message_id(&db, 1).await;
    let op1 = uuid(0xa001);
    let job1 = record_action(&pool, op1, "set_read", &[m1], Some(true), T0).await;
    let r = w.cycle().await.unwrap();
    assert_eq!(r.actions, vec![ActionResult::Applied]);
    assert_eq!(op_state(&db, op1).await, ("applied".to_owned(), None));
    assert_eq!(job_row(&db, job1).await.0, "done");
    w.hint();
    w.cycle().await.unwrap();
    assert!(live_keys(&db).await.contains(&("jmap:e1".to_owned(), 1)));

    // Rate limited: the operation stays pending and the job waits at least the provider's Retry-After.
    let m3 = message_id(&db, 3).await;
    let op2 = uuid(0xa002);
    env.fake.script(
        &account(),
        Op::Apply,
        ScriptedFailure::new(ProviderErrorKind::RateLimited).retry_after(Duration::from_secs(120)),
    );
    let job2 = record_action(&pool, op2, "set_flagged", &[m3], Some(true), T0).await;
    let r = w.cycle().await.unwrap();
    assert_eq!(
        r.actions,
        vec![ActionResult::Deferred {
            code: "rate_limited",
            retry_after_ms: Some(120_000)
        }]
    );
    assert_eq!(op_state(&db, op2).await.0, "pending");
    let (status, due) = job_row(&db, job2).await;
    assert_eq!(status, "retry");
    assert!(due >= T0 + 120_000, "due {due}");
    // Not due yet: nothing runs. Once due: applied (replaying desired state is safe).
    assert!(w.cycle().await.unwrap().actions.is_empty());
    now.store(due, Ordering::SeqCst);
    assert_eq!(
        w.cycle().await.unwrap().actions,
        vec![ActionResult::Applied]
    );
    assert_eq!(op_state(&db, op2).await.0, "applied");

    // A message gone locally fails the operation (`not_found`); the other message is still applied.
    let m4 = message_id(&db, 4).await;
    let op3 = uuid(0xa003);
    record_action(&pool, op3, "set_read", &[uuid(0xdead), m4], Some(true), due).await;
    assert_eq!(
        w.cycle().await.unwrap().actions,
        vec![ActionResult::Failed("not_found")]
    );
    assert_eq!(
        op_state(&db, op3).await,
        ("failed".to_owned(), Some("not_found".to_owned()))
    );
    w.hint();
    w.cycle().await.unwrap();
    assert!(live_keys(&db).await.contains(&("jmap:e4".to_owned(), 1)));

    // A refused cursor: scoped re-snapshot, converging to the provider (e5 vanished meanwhile).
    env.fake.vanish(&account(), &key(5));
    env.fake.invalidate_cursors(&account());
    w.hint();
    let r = w.cycle().await.unwrap();
    assert!(r.delta.unwrap().restarted);
    let keys: Vec<String> = live_keys(&db).await.into_iter().map(|(k, _)| k).collect();
    assert_eq!(keys, ["jmap:e1", "jmap:e2", "jmap:e3", "jmap:e4"]);

    // Nothing stored holds content (I-06).
    let leaked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM (SELECT row_to_json(t)::text AS j FROM messages t UNION ALL
                               SELECT row_to_json(t)::text FROM change_log t UNION ALL
                               SELECT row_to_json(t)::text FROM jobs t UNION ALL
                               SELECT row_to_json(t)::text FROM sync_states t) x WHERE strpos(j, $1) > 0",
    )
    .bind(CANARY)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(leaked, 0);
}

#[tokio::test]
async fn a_taken_over_worker_is_fenced_and_never_claims_the_account_jobs() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let lease_a = claim(&pool, "worker-a", T0).await;
    let mut a = account_worker(
        &pool,
        "worker-a",
        lease_a,
        &env,
        CountingBodies::default(),
        clock(&now),
    );
    a.start().await.unwrap();
    env.deliver(1);
    a.hint();
    a.cycle().await.unwrap();

    // A's lease expires and B takes the account over.
    now.store(T0 + 601_000, Ordering::SeqCst);
    let lease_b = claim(&pool, "worker-b", T0 + 601_000).await;
    assert!(lease_b.epoch > a.lease().epoch);
    let m1 = message_id(&db, 1).await;
    let op = uuid(0xb001);
    record_action(&pool, op, "set_read", &[m1], Some(true), T0 + 601_000).await;
    env.deliver(2);
    a.hint();
    assert_eq!(a.cycle().await.unwrap_err(), WorkerError::LeaseLost);
    assert_eq!(a.run_actions().await.unwrap_err(), WorkerError::LeaseLost);
    assert_eq!(
        live_keys(&db).await.len(),
        1,
        "the fenced worker wrote nothing"
    );
    assert_eq!(op_state(&db, op).await.0, "pending");

    let mut b = account_worker(
        &pool,
        "worker-b",
        lease_b,
        &env,
        CountingBodies::default(),
        clock(&now),
    );
    b.start().await.unwrap();
    b.hint();
    let r = b.cycle().await.unwrap();
    assert_eq!(r.actions, vec![ActionResult::Applied]);
    assert_eq!(live_keys(&db).await.len(), 2);
}

#[tokio::test]
async fn vanished_scheduled_draft_pauses_and_notifies_and_revocation_cancels() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let lease = claim(&pool, "worker-a", T0).await;
    let mut w = account_worker(
        &pool,
        "worker-a",
        lease.clone(),
        &env,
        CountingBodies::default(),
        clock(&now),
    );
    w.start().await.unwrap();
    w.hint();
    w.cycle().await.unwrap();

    let store = PgSendStore::new(pool.clone());
    let adapter = env.adapter();
    let engine = SendEngine::new(&adapter, &store, config().send);
    let a = account();
    let member: MembershipId = MEMBER_A.parse().unwrap();
    let at = T0 + 3_600_000;
    let mut scheduled = Vec::new();
    for n in 1..=2u64 {
        let draft = DraftId::from_uuid(uuid(0xd000 + n));
        engine
            .create_draft(
                &a,
                draft,
                member,
                &DraftMessage::new(format!("Subject: d{n}\r\n\r\n{CANARY}\r\n").into_bytes()),
            )
            .await
            .unwrap();
        let req = SendRequest {
            operation: OperationId::from_uuid(uuid(0xe000 + n)),
            draft,
            draft_revision: 1,
            idempotency_key: format!("s{n}"),
            digest: [n as u8; 32],
            requested_by: member,
            undo_window_ms: None,
        };
        scheduled.push(
            engine
                .schedule_send(&a, &req, Timestamp(at), Timestamp(T0))
                .await
                .unwrap(),
        );
    }
    w.hint();
    w.cycle().await.unwrap();

    // Another client replaced draft 1: its copy vanishes; the delta pauses that send and tells the clients.
    env.fake.vanish(&a, &scheduled[0].draft_key);
    w.hint();
    let r = w.cycle().await.unwrap();
    assert_eq!(r.paused.len(), 1);
    assert_eq!(r.paused[0].operation, scheduled[0].operation);
    assert_eq!(r.paused[0].state, SendState::ProviderDraft);
    let note = sqlx::query(
        "SELECT entity_id::text, safe_payload->>'result_code', safe_payload->>'send_state' FROM change_log
          WHERE kind = 'operation.updated'",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(note.len(), 1);
    assert_eq!(
        note[0].get::<String, _>(0),
        scheduled[0].operation.to_string()
    );
    assert_eq!(
        note[0].get::<Option<String>, _>(1).as_deref(),
        Some("draft_changed")
    );
    assert_eq!(env.fake.sent_count(&a), 0);

    // The credential is revoked: the process cancels the remaining scheduled send and lets go of the account.
    let connector = TestConnector {
        env: env.clone(),
        revoked: AtomicBool::new(true),
    };
    let process = Worker::new(
        pool.clone(),
        "worker-a",
        connector,
        CountingBodies::default(),
        roots(),
        WorkerConfig::default(),
        clock(&now),
    )
    .unwrap();
    let (_tx, rx) = watch::channel(false);
    assert_eq!(process.drive(lease, rx).await, Ended::Revoked);
    let s2 = store
        .send(&a, scheduled[1].operation)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (s2.state, s2.result_code.as_deref()),
        (SendState::Cancelled, Some("credentials_revoked"))
    );
    // The paused send is cancelled as well (a paused scheduled send is cancellable on revoke): one change for the
    // pause, one per cancelled send.
    assert_eq!(events(&db, "operation.updated").await, 3);
    let s1 = store
        .send(&a, scheduled[0].operation)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(s1.state, SendState::Cancelled);
    assert_eq!(env.fake.sent_count(&a), 0);
    let owner: Option<String> = sqlx::query_scalar(
        "SELECT lease_owner FROM connection_leases WHERE mailbox_account_id = $1::uuid",
    )
    .bind(ACCT_A)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(owner, None, "lease released");
    // P20.13: without a credential nobody claims the account again until the user reconnects it.
    assert_eq!(state(&db).await, "auth_required");
    assert!(process.claim().await.unwrap().is_empty());
}

#[tokio::test]
async fn backfill_job_steps_with_sealed_state_and_completes() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let lease = claim(&pool, "worker-a", T0).await;
    let bodies = CountingBodies::default();
    let mut w = account_worker(&pool, "worker-a", lease, &env, bodies.clone(), clock(&now));
    w.start().await.unwrap();
    for n in 1..=5 {
        env.deliver(n);
    }
    w.hint();
    w.cycle().await.unwrap();
    let before = bodies.0.load(Ordering::SeqCst);

    let keys = roots().keyring(org()).unwrap();
    let mut plan = BackfillPlan::new(Timestamp(T0 - 2 * 3_600_000 - 1));
    plan.batch = 2;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(ORG_A)
        .execute(&mut *tx)
        .await
        .unwrap();
    let job = enqueue_backfill(&mut tx, &keys, acct(), &plan, T0)
        .await
        .unwrap()
        .id;
    tx.commit().await.unwrap();

    // One step per cycle: two recent messages, state kept sealed in the job record, job back in the queue.
    assert_eq!(w.cycle().await.unwrap().backfilled, 2);
    assert_eq!(job_row(&db, job).await.0, "ready");
    let sealed: Vec<u8> =
        sqlx::query_scalar("SELECT cursor_hint_enc FROM jobs WHERE id = $1::uuid")
            .bind(job.to_string())
            .fetch_one(&db)
            .await
            .unwrap();
    assert!(
        !String::from_utf8_lossy(&sealed).contains("bf1"),
        "state is encrypted"
    );
    let mut total = 2;
    for _ in 0..10 {
        total += w.cycle().await.unwrap().backfilled;
        if job_row(&db, job).await.0 == "done" {
            break;
        }
    }
    assert_eq!(job_row(&db, job).await.0, "done");
    // Recent stage: e1 and e2 (newer than the window start); the flagged stage holds nothing.
    assert_eq!(total, 2);
    assert_eq!(bodies.0.load(Ordering::SeqCst) - before, 2);
}

/// P8.31: a backfill that finishes in the cycle that fetched its only message keeps the final counters in the job
/// record, so `GET /v1/accounts/{id}/backfill` reports `done` with what was fetched (not `fetched = 0`).
#[tokio::test]
async fn backfill_finishing_in_one_cycle_persists_its_final_counters() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let lease = claim(&pool, "worker-a", T0).await;
    let bodies = CountingBodies::default();
    let r = roots();
    let mut w = AccountWorker::new(
        pool.clone(),
        "worker-a",
        lease,
        env.adapter(),
        bodies.clone(),
        r.keyring(org()).unwrap(),
        r.keyring(org()).unwrap(),
        AccountConfig {
            backfill_steps: 8,
            ..config()
        },
        clock(&now),
    )
    .expect("worker");
    w.start().await.unwrap();
    env.deliver(1);
    w.hint();
    w.cycle().await.unwrap();

    let keys = roots().keyring(org()).unwrap();
    let plan = BackfillPlan::new(Timestamp(T0 - 2 * 3_600_000 - 1));
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(ORG_A)
        .execute(&mut *tx)
        .await
        .unwrap();
    let job = enqueue_backfill(&mut tx, &keys, acct(), &plan, T0)
        .await
        .unwrap()
        .id;
    tx.commit().await.unwrap();

    // One cycle fetches the single recent message and runs every stage to the end.
    assert_eq!(w.cycle().await.unwrap().backfilled, 1);
    assert_eq!(job_row(&db, job).await.0, "done");

    let sealed: Vec<u8> =
        sqlx::query_scalar("SELECT cursor_hint_enc FROM jobs WHERE id = $1::uuid")
            .bind(job.to_string())
            .fetch_one(&db)
            .await
            .unwrap();
    let (_, state) = provider_sync::backfill_job::open(&keys, acct(), &sealed).unwrap();
    assert_eq!(state.status, BackfillStatus::Done);
    assert_eq!(
        state.fetched, 1,
        "the stored state carries the final fetched count"
    );

    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(ORG_A)
        .execute(&mut *tx)
        .await
        .unwrap();
    let view = provider_sync::backfill_job::view(&mut tx, &keys, acct())
        .await
        .unwrap()
        .expect("a backfill");
    tx.rollback().await.unwrap();
    assert_eq!(view.status, provider_sync::backfill_job::ViewStatus::Done);
    assert_eq!(view.fetched, 1);
    assert_eq!(view.skipped, 0);
}

#[tokio::test]
async fn process_claims_syncs_and_releases_on_shutdown() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let env = Env::new();
    let connector = TestConnector {
        env: env.clone(),
        revoked: AtomicBool::new(false),
    };
    let wall: Clock = Arc::new(storage::jobs::now_ms);
    let config = WorkerConfig {
        claim_every: Duration::from_millis(50),
        poll: Duration::from_millis(100),
        ..WorkerConfig::default()
    };
    let process = Arc::new(
        Worker::new(
            pool.clone(),
            "worker-p",
            connector,
            CountingBodies::default(),
            roots(),
            config,
            wall,
        )
        .unwrap(),
    );
    let (tx, rx) = watch::channel(false);
    let p = process.clone();
    let run = tokio::spawn(async move { p.run(rx).await });

    // Wait for the folder map, then deliver; the poll brings the mail in.
    for _ in 0..100 {
        if env.map.lock().unwrap().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    env.deliver(1);
    env.deliver(2);
    env.notice.notify_one();
    let mut synced = 0;
    for _ in 0..100 {
        synced = live_keys(&db).await.len();
        if synced == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(synced, 2);
    tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(10), run)
        .await
        .expect("stops")
        .unwrap()
        .unwrap();
    let owner: Option<String> = sqlx::query_scalar(
        "SELECT lease_owner FROM connection_leases WHERE mailbox_account_id = $1::uuid",
    )
    .bind(ACCT_A)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(owner, None, "lease released on shutdown");
}

/// A worker with one synced account holding messages e1..=e`n` (P8 review r1 tests).
async fn synced(
    pool: &PgPool,
    env: &Env,
    now: &Arc<AtomicI64>,
    n: u32,
) -> AccountWorker<TestAdapter, CountingBodies> {
    synced_with(pool, env, now, n, config()).await
}

async fn synced_with(
    pool: &PgPool,
    env: &Env,
    now: &Arc<AtomicI64>,
    n: u32,
    config: AccountConfig,
) -> AccountWorker<TestAdapter, CountingBodies> {
    let lease = claim(pool, "worker-a", T0).await;
    let mut w = account_worker_with(
        pool,
        "worker-a",
        lease,
        env,
        CountingBodies::default(),
        clock(now),
        config,
    );
    w.start().await.unwrap();
    for i in 1..=n {
        env.deliver(i);
    }
    w.hint();
    w.cycle().await.unwrap();
    w
}

/// Live folders of the account and the stored locations of message e`n`.
async fn folder_count(db: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM folders WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL",
    )
    .bind(ACCT_A)
    .fetch_one(db)
    .await
    .unwrap()
}

async fn locations(db: &PgPool, n: u32) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT l.folder_id::text FROM message_locations l JOIN messages m ON m.id = l.message_id
          WHERE m.provider_key = $1 ORDER BY 1",
    )
    .bind(format!("jmap:e{n}"))
    .fetch_all(db)
    .await
    .unwrap()
}

#[tokio::test]
async fn a_folder_created_after_the_claim_is_mapped_on_the_next_delta_and_periodic_snapshot() {
    // P8.29 (P8 review): a mailbox created in another client after the account was taken must reach the folder map
    // on a normal delta run (no refused cursor, no new claim), so its messages keep their location; the same holds
    // for a periodic reconciliation snapshot. Without a hint nothing runs (no delta, no enumeration).
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    // Reconciliation every minute, well inside the 10-minute lease.
    let lease = claim(&pool, "worker-a", T0).await;
    let r = roots();
    let mut w = AccountWorker::new(
        pool.clone(),
        "worker-a",
        lease,
        env.adapter(),
        CountingBodies::default(),
        r.keyring(org()).unwrap(),
        r.keyring(org()).unwrap(),
        AccountConfig {
            reconcile: ReconcilePolicy::every(60_000),
            ..config()
        },
        clock(&now),
    )
    .expect("worker");
    w.start().await.unwrap();
    env.deliver(1);
    env.deliver(2);
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(live_keys(&db).await.len(), 2);
    assert_eq!(folder_count(&db).await, 3);
    let created_before = events(&db, "folder.created").await;

    // Another client creates "Projekte İş 日本" at the provider.
    env.created
        .lock()
        .unwrap()
        .push(user_folder("projects", "Projekte İş 日本"));
    assert_eq!(w.cycle().await.unwrap().delta, None);
    assert!(
        env.map
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .get("projects")
            .is_none()
    );

    // A notice: a normal delta run (the cursor is accepted) maps the new mailbox first.
    w.hint();
    let r = w.cycle().await.unwrap();
    let delta = r.delta.expect("delta ran");
    assert!(!delta.restarted && !r.reconciled, "{delta:?}");
    assert_eq!(folder_count(&db).await, 4);
    assert_eq!(events(&db, "folder.created").await, created_before + 1);
    let projects = env.folder("projects");

    // A message filed there by the other client comes in with that location.
    let mut m3 = env.msg(3);
    m3.locations = vec![projects];
    env.fake
        .deliver(&account(), m3, b"Subject: s3\r\n\r\nx\r\n".to_vec());
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(locations(&db, 3).await, vec![projects.to_string()]);

    // A second mailbox created before the periodic reconciliation is mapped by that snapshot run.
    env.created
        .lock()
        .unwrap()
        .push(user_folder("receipts", "Receipts"));
    now.store(T0 + 120_000, Ordering::SeqCst);
    w.hint();
    let r = w.cycle().await.unwrap();
    assert!(r.reconciled);
    assert_eq!(folder_count(&db).await, 5);
    assert!(
        env.map
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .get("receipts")
            .is_some()
    );
    // The snapshot kept every message and its location.
    assert_eq!(live_keys(&db).await.len(), 3);
    assert_eq!(locations(&db, 3).await, vec![projects.to_string()]);
}

/// P20.26: the undo of an archive names every folder the message had. A folder deleted since the request, or one of
/// another account, is left out; the message still comes back to the others.
#[tokio::test]
async fn a_move_with_further_folders_brings_a_message_back_to_each_of_them() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let mut env = Env::new();
    env.extra.push(user_folder("work", "İş"));
    env.extra.push(user_folder("bills", "Faturalar"));
    let mut w = synced(&pool, &env, &now, 1).await;
    let m = message_id(&db, 1).await;
    let (inbox, work, bills) = (env.folder("inbox"), env.folder("work"), env.folder("bills"));
    let mut both = vec![inbox.to_string(), work.to_string()];
    both.sort();
    let stray = uuid(0xf0f0);

    record_action(&pool, uuid(0xa101), "trash", &[m], None, T0).await;
    let back = uuid(0xa102);
    record(&pool, back, ("move", None, Some(inbox)), &[m], T0, 8).await;
    sqlx::query("UPDATE operation_dedupe SET also_folder_ids = $2::uuid[] WHERE id = $1::uuid")
        .bind(back.to_string())
        .bind(vec![bills.to_string(), stray.to_string(), work.to_string()])
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE folders SET deleted_at = now() WHERE id = $1::uuid")
        .bind(bills.to_string())
        .execute(&db)
        .await
        .unwrap();
    let done = w.cycle().await.unwrap().actions;
    assert_eq!(done, [ActionResult::Applied, ActionResult::Applied]);
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(locations(&db, 1).await, both);
}

#[tokio::test]
async fn an_action_job_out_of_attempts_fails_its_operation() {
    // P8 review r1: an account-level refusal on the last attempt dead-letters the job; the operation must not stay
    // `pending` (the client would show `accepted` forever) but fail with the refusal's code.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced(&pool, &env, &now, 1).await;
    let m1 = message_id(&db, 1).await;
    let op = uuid(0xc001);
    env.fake.script(
        &account(),
        Op::Apply,
        ScriptedFailure::new(ProviderErrorKind::RateLimited).retry_after(Duration::from_secs(60)),
    );
    let job = record_action_with(&pool, op, "set_read", &[m1], Some(true), T0, 1).await;
    let r = w.cycle().await.unwrap();
    assert_eq!(r.actions, vec![ActionResult::Failed("rate_limited")]);
    assert_eq!(job_row(&db, job).await.0, "dead");
    assert_eq!(
        op_state(&db, op).await,
        ("failed".to_owned(), Some("rate_limited".to_owned()))
    );
}

#[tokio::test]
async fn a_newer_action_never_overtakes_an_older_one_waiting_to_retry() {
    // P8 review r1: read, then unread. The read is deferred (Retry-After); the unread must wait behind it, in the
    // same claim and in later ones, so the user's last action is the one that stands.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced(&pool, &env, &now, 2).await;
    let (m1, m2) = (message_id(&db, 1).await, message_id(&db, 2).await);

    // Both queued before the cycle: the first is deferred, the second is handed back unrun.
    env.fake.script(
        &account(),
        Op::Apply,
        ScriptedFailure::new(ProviderErrorKind::RateLimited).retry_after(Duration::from_secs(120)),
    );
    let (read, unread) = (uuid(0xd101), uuid(0xd102));
    record_action(&pool, read, "set_read", &[m1], Some(true), T0).await;
    let unread_job = record_action(&pool, unread, "set_read", &[m1], Some(false), T0).await;
    let r = w.cycle().await.unwrap();
    assert_eq!(
        r.actions,
        vec![ActionResult::Deferred {
            code: "rate_limited",
            retry_after_ms: Some(120_000)
        }]
    );
    assert_eq!(op_state(&db, unread).await.0, "pending");
    assert_ne!(job_row(&db, unread_job).await.0, "done");

    // A later action of the account waits too while the older one is not due.
    let flag = uuid(0xd103);
    record_action(&pool, flag, "set_flagged", &[m2], Some(true), T0).await;
    assert!(w.cycle().await.unwrap().actions.is_empty());
    assert_eq!(op_state(&db, unread).await.0, "pending");

    // Once due: oldest first, so the unread is applied last and stands.
    now.store(T0 + 121_000, Ordering::SeqCst);
    let r = w.cycle().await.unwrap();
    assert_eq!(
        r.actions,
        vec![
            ActionResult::Applied,
            ActionResult::Applied,
            ActionResult::Applied
        ]
    );
    for op in [read, unread, flag] {
        assert_eq!(op_state(&db, op).await.0, "applied");
    }
    w.hint();
    w.cycle().await.unwrap();
    let rows = live_keys(&db).await;
    assert!(rows.contains(&("jmap:e1".to_owned(), 0)), "{rows:?}");
    assert!(rows.contains(&("jmap:e2".to_owned(), 2)), "{rows:?}");
}

/// Queues an immediate send of a fresh draft `n` (undo window from `now`), the way `POST /v1/drafts/{id}/send` does.
async fn immediate_send(pool: &PgPool, env: &Env, n: u64, now: i64) -> OperationId {
    let store = PgSendStore::new(pool.clone());
    let adapter = env.adapter();
    let engine = SendEngine::new(&adapter, &store, config().send);
    let member: MembershipId = MEMBER_A.parse().unwrap();
    let draft = DraftId::from_uuid(uuid(0xf000 + n));
    engine
        .create_draft(
            &account(),
            draft,
            member,
            &DraftMessage::new(
                format!("Message-ID: <m{n}@example.test>\r\nSubject: d{n}\r\n\r\n{CANARY}\r\n")
                    .into_bytes(),
            ),
        )
        .await
        .unwrap();
    let req = SendRequest {
        operation: OperationId::from_uuid(uuid(0xf100 + n)),
        draft,
        draft_revision: 1,
        idempotency_key: format!("now{n}"),
        digest: [n as u8; 32],
        requested_by: member,
        undo_window_ms: None,
    };
    engine
        .request_send(&account(), &req, Timestamp(now))
        .await
        .unwrap()
        .operation
}

#[tokio::test]
async fn a_worker_that_lost_its_lease_mid_cycle_submits_nothing_more() {
    // P8 review r1: the lease expires while a submission is in flight and worker B takes the account. A must stop
    // before the next provider call: one mailbox is never driven by two workers.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut a = synced(&pool, &env, &now, 0).await;
    for n in 1..=3 {
        immediate_send(&pool, &env, n, T0).await;
    }
    now.store(T0 + 11_000, Ordering::SeqCst);
    let (pool_b, now_b) = (pool.clone(), now.clone());
    *env.on_submit.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move {
            now_b.store(T0 + 601_000, Ordering::SeqCst);
            claim(&pool_b, "worker-b", T0 + 601_000).await;
        })
    }));
    assert_eq!(a.cycle().await.unwrap_err(), WorkerError::LeaseLost);
    assert_eq!(
        env.fake.sent_count(&account()),
        1,
        "no submission after the takeover"
    );
}

#[tokio::test]
async fn an_accepted_send_is_reconciled_when_its_copy_shows_up_in_sent() {
    // P8 review r1: after the submission the next sync sees the copy in Sent (same Message-ID as the provider
    // draft): the send becomes `sent_reconciled` (GET /v1/operations: reconciled, provider_confirmed) and the clients
    // get an `operation.updated`. A Message-ID match outside Sent proves nothing.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();
    let ops = [
        immediate_send(&pool, &env, 1, T0).await,
        immediate_send(&pool, &env, 2, T0).await,
    ];
    // The adapter reads the drafts' Message-IDs when it syncs them (the fake stores drafts without headers).
    for (n, op) in [(1u32, ops[0]), (2, ops[1])] {
        let send = store.send(&a, op).await.unwrap().unwrap();
        let mut meta = env.msg(n);
        meta.key = send.draft_key.clone();
        meta.locations = vec![env.folder("drafts")];
        meta.flags = MessageFlags {
            seen: true,
            draft: true,
            ..MessageFlags::default()
        };
        meta.headers.message_id = Some(format!("m{n}@example.test"));
        // The provider keeps the draft's header block (the pre-submission Sent check reads its Message-ID).
        env.fake.deliver(
            &a,
            meta,
            format!("Message-ID: <m{n}@example.test>\r\nSubject: d{n}\r\n\r\n").into_bytes(),
        );
    }
    w.hint();
    w.cycle().await.unwrap();
    now.store(T0 + 11_000, Ordering::SeqCst);
    let r = w.cycle().await.unwrap();
    assert_eq!(r.submitted.len(), 2);
    assert!(r.submitted.iter().all(|s| s.state == SendState::Accepted));

    // The copy of send 1 lands in Sent; a message with send 2's Message-ID lands in the Inbox only.
    let mut copy = env.msg(31);
    copy.locations = vec![env.folder("sent")];
    copy.headers.message_id = Some("m1@example.test".to_owned());
    env.fake.deliver(&a, copy, b"x".to_vec());
    let mut other = env.msg(32);
    other.headers.message_id = Some("m2@example.test".to_owned());
    env.fake.deliver(&a, other, b"x".to_vec());
    let before = events(&db, "operation.updated").await;
    w.hint();
    w.cycle().await.unwrap();
    let s1 = store.send(&a, ops[0]).await.unwrap().unwrap();
    let s2 = store.send(&a, ops[1]).await.unwrap().unwrap();
    assert_eq!(s1.state, SendState::SentReconciled);
    assert_eq!(s2.state, SendState::Accepted);
    assert_eq!(events(&db, "operation.updated").await, before + 1);
    // Idempotent: another cycle changes nothing.
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(events(&db, "operation.updated").await, before + 1);
}

#[tokio::test]
async fn a_dead_lettered_action_job_never_leaves_its_operation_pending() {
    // P8 review r2: the job's dead letter and the operation's failure are separate writes. A worker that dies (or
    // loses the lease) between them, or a final attempt whose job lease expires and is dead-lettered by the reaper,
    // must still end with a failed operation: the next claim settles it from the dead letter.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced(&pool, &env, &now, 1).await;
    let m1 = message_id(&db, 1).await;
    let (crashed, expired) = (uuid(0xc201), uuid(0xc202));
    let crashed_job =
        record_action_with(&pool, crashed, "set_read", &[m1], Some(true), T0, 1).await;
    let expired_job =
        record_action_with(&pool, expired, "set_flagged", &[m1], Some(true), T0, 1).await;

    // Another worker leases both final attempts: it dead-letters the first and dies before touching the operation;
    // the lease of the second runs out.
    let other =
        storage::jobs::JobQueue::new(pool.clone(), "worker-x", storage::jobs::Backoff::default())
            .unwrap();
    let leased = other
        .claim(&[Lane::Interactive], 10, 1_000, T0)
        .await
        .unwrap();
    assert_eq!(leased.len(), 2);
    let first = leased.iter().find(|j| j.id == crashed_job).unwrap();
    other
        .fail(
            first,
            storage::jobs::Failure::Retryable {
                code: "rate_limited",
                retry_after_ms: None,
            },
            T0,
        )
        .await
        .unwrap();
    assert_eq!(job_row(&db, crashed_job).await.0, "dead");
    assert_eq!(op_state(&db, crashed).await.0, "pending");

    now.store(T0 + 5_000, Ordering::SeqCst);
    w.cycle().await.unwrap();
    assert_eq!(job_row(&db, expired_job).await.0, "dead");
    assert_eq!(
        op_state(&db, crashed).await,
        ("failed".to_owned(), Some("rate_limited".to_owned()))
    );
    assert_eq!(
        op_state(&db, expired).await,
        ("failed".to_owned(), Some("lease_expired".to_owned()))
    );
    // Idempotent: a later cycle leaves the outcome as it is.
    w.cycle().await.unwrap();
    assert_eq!(
        op_state(&db, crashed).await.1.as_deref(),
        Some("rate_limited")
    );
}

#[tokio::test]
async fn a_scheduled_send_is_not_submitted_after_the_lease_is_lost_during_its_draft_check() {
    // P8 review r2: the lease is renewed before the due scheduled send, then the provider draft check stalls until
    // the lease expires and worker B takes the account. A must not move the send to `submitting` nor submit it.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let adapter = env.adapter();
    let engine = SendEngine::new(&adapter, &store, config().send);
    let member: MembershipId = MEMBER_A.parse().unwrap();
    let draft = DraftId::from_uuid(uuid(0xd301));
    engine
        .create_draft(
            &account(),
            draft,
            member,
            &DraftMessage::new(format!("Subject: later\r\n\r\n{CANARY}\r\n").into_bytes()),
        )
        .await
        .unwrap();
    let req = SendRequest {
        operation: OperationId::from_uuid(uuid(0xd401)),
        draft,
        draft_revision: 1,
        idempotency_key: "later".to_owned(),
        digest: [9; 32],
        requested_by: member,
        undo_window_ms: None,
    };
    let at = T0 + 60_000;
    let scheduled = engine
        .schedule_send(&account(), &req, Timestamp(at), Timestamp(T0))
        .await
        .unwrap();
    now.store(at, Ordering::SeqCst);
    let (pool_b, now_b) = (pool.clone(), now.clone());
    let stall: SubmitHook = Box::new(move || {
        Box::pin(async move {
            now_b.store(T0 + 700_000, Ordering::SeqCst);
            claim(&pool_b, "worker-b", T0 + 700_000).await;
        })
    });
    // The first header fetch reads the draft's Message-ID for the pre-submission Sent check; the second is the
    // scheduled send's draft check, which stalls past the lease.
    let next = env.on_fetch.clone();
    *env.on_fetch.lock().unwrap() = Some(Box::new(move || {
        *next.lock().unwrap() = Some(stall);
        Box::pin(async {})
    }));
    assert_eq!(w.run_sends().await.unwrap_err(), WorkerError::LeaseLost);
    assert_eq!(
        env.fake.sent_count(&account()),
        0,
        "no submission after the takeover"
    );
    let s = store
        .send(&account(), scheduled.operation)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(s.state, SendState::Scheduled);
}

/// A message `n` in the Sent mailbox carrying `Message-ID: <m{id}@example.test>`.
fn sent_copy(env: &Env, n: u32, id: u64) {
    sent_copy_of(env, n, format!("m{id}@example.test"));
}

/// A message `n` in the Sent mailbox carrying the `Message-ID` `id`.
fn sent_copy_of(env: &Env, n: u32, id: String) {
    let mut copy = env.msg(n);
    copy.locations = vec![env.folder("sent")];
    copy.headers.message_id = Some(id);
    env.fake.deliver(&account(), copy, b"x".to_vec());
}

#[tokio::test]
async fn a_sent_copy_reconciles_an_unsynced_draft_and_an_unknown_outcome() {
    // P8 review r2: (1) the draft is submitted without the sync ever storing its Message-ID, the provider removes it
    // and files a copy in Sent under another key: the copy alone must reconcile the send. (2) The SMTP reply after
    // DATA is lost (`unknown_outcome`); a later sync finds the copy in Sent: the send was delivered after all.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();

    let unsynced = immediate_send(&pool, &env, 1, T0).await;
    now.store(T0 + 11_000, Ordering::SeqCst);
    let r = w.cycle().await.unwrap();
    assert_eq!(r.submitted.len(), 1);
    assert_eq!(r.submitted[0].state, SendState::Accepted);
    let draft_key = store.send(&a, unsynced).await.unwrap().unwrap().draft_key;
    env.fake.vanish(&a, &draft_key);
    sent_copy(&env, 41, 1);
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(
        store.send(&a, unsynced).await.unwrap().unwrap().state,
        SendState::SentReconciled
    );

    let ambiguous = immediate_send(&pool, &env, 2, T0 + 11_000).await;
    env.fake.script(
        &a,
        Op::Submit,
        ScriptedFailure::new(ProviderErrorKind::AmbiguousSubmission),
    );
    now.store(T0 + 22_000, Ordering::SeqCst);
    let r = w.cycle().await.unwrap();
    assert_eq!(r.submitted[0].state, SendState::UnknownOutcome);
    sent_copy(&env, 42, 2);
    let before = events(&db, "operation.updated").await;
    w.hint();
    let r = w.cycle().await.unwrap();
    assert_eq!(r.confirmed.len(), 1);
    assert_eq!(
        store.send(&a, ambiguous).await.unwrap().unwrap().state,
        SendState::SentReconciled
    );
    assert_eq!(events(&db, "operation.updated").await, before + 1);
}

#[tokio::test]
async fn an_older_sent_message_with_the_same_message_id_never_confirms_a_send() {
    // P8 review r2/r3: Sent already holds a message with the draft's Message-ID (an earlier send of the same message,
    // a client-made copy). It is no evidence of this submission. A second copy that shows up later carries the same
    // Message-ID and cannot be told apart from the older one by anything the provider guarantees (keys change on a
    // UIDVALIDITY reset, local discovery time says nothing about arrival): the Message-ID is ambiguous evidence and
    // the send stays `accepted`, never falsely confirmed.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();
    sent_copy(&env, 43, 3);
    w.hint();
    w.cycle().await.unwrap();

    let op = immediate_send(&pool, &env, 3, T0).await;
    // The sync stores the draft with its Message-ID (the adapter reads it; the fake stores drafts without headers).
    let mut meta = env.msg(3);
    meta.key = store.send(&a, op).await.unwrap().unwrap().draft_key;
    meta.locations = vec![env.folder("drafts")];
    meta.headers.message_id = Some("m3@example.test".to_owned());
    env.fake.deliver(
        &a,
        meta,
        b"Message-ID: <m3@example.test>\r\nSubject: d3\r\n\r\n".to_vec(),
    );
    w.hint();
    w.cycle().await.unwrap();
    now.store(T0 + 11_000, Ordering::SeqCst);
    let r = w.cycle().await.unwrap();
    assert_eq!(r.submitted[0].state, SendState::Accepted);
    w.hint();
    let r = w.cycle().await.unwrap();
    assert!(r.confirmed.is_empty());
    assert_eq!(
        store.send(&a, op).await.unwrap().unwrap().state,
        SendState::Accepted
    );

    sent_copy(&env, 44, 3);
    w.hint();
    let r = w.cycle().await.unwrap();
    assert!(r.confirmed.is_empty());
    assert_eq!(
        store.send(&a, op).await.unwrap().unwrap().state,
        SendState::Accepted
    );
}

#[tokio::test]
async fn an_older_sent_copy_synced_late_never_confirms_an_undelivered_send() {
    // P8 review r3 (referee repro): Sent at the provider already holds an unrelated message with the draft's
    // Message-ID that the sync has not stored yet. The submission is ambiguous and delivers nothing; the next sync
    // stores the old copy with a fresh local `created_at`. Local discovery time is no evidence of the submission.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();
    // An older message with the same Message-ID is already in Sent at the provider, not yet synced.
    sent_copy(&env, 48, 8);
    let op = immediate_send(&pool, &env, 8, T0).await;
    env.fake.script(
        &a,
        Op::Submit,
        ScriptedFailure::new(ProviderErrorKind::AmbiguousSubmission),
    );
    now.store(T0 + 11_000, Ordering::SeqCst);
    let r = w.cycle().await.unwrap();
    assert_eq!(r.submitted[0].state, SendState::UnknownOutcome);
    // No new copy reaches Sent. The sync now discovers the old one.
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(
        store.send(&a, op).await.unwrap().unwrap().state,
        SendState::UnknownOutcome,
        "an older Sent copy is no evidence of this submission"
    );
}

#[tokio::test]
async fn a_sent_message_the_provider_removed_before_the_submission_never_confirms_it() {
    // P8 review r3: the store still holds a Sent message with the draft's Message-ID that the provider removed before
    // the submission (the sync has not seen the expunge yet). The pre-submission check finds nothing at the provider,
    // so the send records its check; the stale local row was stored before that check and proves nothing.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();
    sent_copy(&env, 49, 9);
    w.hint();
    w.cycle().await.unwrap();
    env.fake.vanish(&a, &env.msg(49).key);

    let op = immediate_send(&pool, &env, 9, T0).await;
    env.fake.script(
        &a,
        Op::Submit,
        ScriptedFailure::new(ProviderErrorKind::AmbiguousSubmission),
    );
    now.store(T0 + 11_000, Ordering::SeqCst);
    let sent = w.run_sends().await.unwrap();
    assert_eq!(sent[0].state, SendState::UnknownOutcome);
    let checked: bool = sqlx::query_scalar(
        "SELECT message_id_hash IS NOT NULL AND sent_checked_at IS NOT NULL FROM operation_dedupe
          WHERE id = $1::uuid",
    )
    .bind(op.to_string())
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(
        checked,
        "the provider confirmed Sent held no such Message-ID"
    );
    assert!(w.reconcile_sent().await.unwrap().is_empty());
    assert_eq!(
        store.send(&a, op).await.unwrap().unwrap().state,
        SendState::UnknownOutcome
    );
}

/// Stores send `op`'s draft `n` the way the sync does (the adapter reads its Message-ID; the fake stores drafts without
/// headers) and keeps the draft's header block at the provider (the pre-submission Sent check reads its Message-ID).
async fn sync_draft(
    pool: &PgPool,
    w: &mut AccountWorker<TestAdapter, CountingBodies>,
    env: &Env,
    op: OperationId,
    n: u32,
) {
    let store = PgSendStore::new(pool.clone());
    let mut meta = env.msg(n);
    meta.key = store.send(&account(), op).await.unwrap().unwrap().draft_key;
    meta.locations = vec![env.folder("drafts")];
    meta.flags = MessageFlags {
        seen: true,
        draft: true,
        ..MessageFlags::default()
    };
    meta.headers.message_id = Some(format!("m{n}@example.test"));
    env.fake.deliver(
        &account(),
        meta,
        format!("Message-ID: <m{n}@example.test>\r\nSubject: d{n}\r\n\r\n").into_bytes(),
    );
    w.hint();
    w.cycle().await.unwrap();
}

#[tokio::test]
async fn a_transient_sent_check_failure_postpones_the_submission_until_the_check_succeeds() {
    // P8 review r3 (P8-R3-1): a synced draft, no duplicate in Sent. The pre-submission Sent lookup fails transiently.
    // Submitting anyway would leave the send without its Sent-check evidence, so its genuine Sent copy could never
    // confirm it. The submission waits on the transient-retry path instead (`retry_wait`, the submit backoff: 1 s
    // after the first attempt), the check runs again, and the send that is then submitted reaches `sent_reconciled`.
    // A check that keeps failing uses up the same attempts as a failing submission and ends `permanent`, unsent.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();
    let op = immediate_send(&pool, &env, 5, T0).await;
    sync_draft(&pool, &mut w, &env, op, 5).await;

    env.fake.script(
        &a,
        Op::FindByMessageId,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    now.store(T0 + 11_000, Ordering::SeqCst);
    let r = w.cycle().await.unwrap();
    assert_eq!(
        env.fake.sent_count(&a),
        0,
        "no submission without the Sent check"
    );
    assert_eq!(r.submitted.len(), 1);
    assert_eq!(r.submitted[0].state, SendState::RetryWait);
    assert_eq!(r.submitted[0].due_at, Timestamp(T0 + 12_000));
    assert_eq!(r.submitted[0].result_code.as_deref(), Some("transient"));

    now.store(T0 + 12_000, Ordering::SeqCst);
    let r = w.cycle().await.unwrap();
    assert_eq!(r.submitted[0].state, SendState::Accepted);
    assert_eq!(env.fake.sent_count(&a), 1);
    // The genuine copy lands in Sent: it confirms the send.
    sent_copy(&env, 45, 5);
    w.hint();
    let r = w.cycle().await.unwrap();
    assert_eq!(r.confirmed.len(), 1);
    assert_eq!(
        store.send(&a, op).await.unwrap().unwrap().state,
        SendState::SentReconciled
    );

    // A draft header fetch that keeps failing: attempts 1 and 2 wait (1 s, 2 s), the third is the last (max 3).
    let op = immediate_send(&pool, &env, 6, T0 + 12_000).await;
    for _ in 0..3 {
        env.fake.script(
            &a,
            Op::Fetch,
            ScriptedFailure::new(ProviderErrorKind::Transient),
        );
    }
    let mut at = T0 + 23_000;
    for (state, next) in [
        (SendState::RetryWait, 1_000),
        (SendState::RetryWait, 2_000),
        (SendState::Permanent, 0),
    ] {
        now.store(at, Ordering::SeqCst);
        let sent = w.run_sends().await.unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].operation, op);
        assert_eq!(sent[0].state, state);
        at += next;
    }
    assert_eq!(
        env.fake.sent_count(&a),
        1,
        "the failing check never submitted"
    );
}

#[tokio::test]
async fn an_older_sent_copy_whose_message_id_differs_only_in_case_never_confirms_a_send() {
    // P8 review r2 (P8-R2-3): Sent at the provider already holds an older, unsynced message with `M8@example.test`;
    // the draft carries `m8@example.test`. The reconciliation hash treats both ids alike (normalized), so the
    // pre-submission provider lookup must as well: it finds the older copy and records no evidence. The submission
    // is accepted, nothing new reaches Sent, and the later sync of the old copy never confirms the send.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();
    let mut old = env.msg(50);
    old.locations = vec![env.folder("sent")];
    old.headers.message_id = Some("M8@example.test".to_owned());
    env.fake.deliver(&a, old, b"x".to_vec());
    let op = immediate_send(&pool, &env, 8, T0).await;
    now.store(T0 + 11_000, Ordering::SeqCst);
    let sent = w.run_sends().await.unwrap();
    assert_eq!(sent[0].state, SendState::Accepted);
    w.hint();
    w.cycle().await.unwrap();
    w.hint();
    let r = w.cycle().await.unwrap();
    assert!(r.confirmed.is_empty());
    assert_eq!(
        store.send(&a, op).await.unwrap().unwrap().state,
        SendState::Accepted,
        "an older Sent copy is no evidence of this submission"
    );
}

// ---------------------------------------------------------------- the mail's own Message-ID (P20.04, ADR-0031)

/// What the send record of `op` keeps of the removal of its draft: settled, tries.
async fn removal(db: &PgPool, op: OperationId) -> (bool, i32) {
    sqlx::query_as(
        "SELECT draft_removed_at IS NOT NULL, draft_remove_attempts FROM operation_dedupe WHERE id = $1::uuid",
    )
    .bind(op.to_string())
    .fetch_one(db)
    .await
    .unwrap()
}

#[tokio::test]
async fn the_sent_check_and_the_reconciliation_use_the_mails_own_message_id() {
    // Sent already holds a message with the *draft's* id (Gmail shows a draft's id only there when an older client
    // submitted it): it says nothing about this mail. The check is clear, the outcome after DATA is unknown, and only
    // the copy with the mail's id confirms it. Nothing is submitted twice.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent().with_imap_ids();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();
    sent_copy(&env, 61, 1);
    let op = immediate_send(&pool, &env, 1, T0).await;
    env.fake.script(
        &a,
        Op::Submit,
        ScriptedFailure::new(ProviderErrorKind::AmbiguousSubmission)
            .effect(provider_core::fake::Effect::After),
    );
    now.store(T0 + 11_000, Ordering::SeqCst);
    let r = w.cycle().await.unwrap();
    assert_eq!(r.submitted[0].state, SendState::UnknownOutcome);
    let checked: bool = sqlx::query_scalar(
        "SELECT message_id_hash IS NOT NULL AND sent_checked_at IS NOT NULL
                AND draft_message_id_hash <> message_id_hash FROM operation_dedupe WHERE id = $1::uuid",
    )
    .bind(op.to_string())
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(checked, "the check was clear and recorded the mail's id");

    // The older message (synced now) and a later one with the draft's id confirm nothing; the draft stays.
    sent_copy(&env, 62, 1);
    w.hint();
    let r = w.cycle().await.unwrap();
    assert!(r.confirmed.is_empty());
    assert_eq!(env.fake.draft_count(&a), 1);
    assert!(env.removals.calls.lock().unwrap().is_empty());

    sent_copy_of(&env, 63, outgoing_id(op));
    w.hint();
    let r = w.cycle().await.unwrap();
    assert_eq!(r.confirmed.len(), 1);
    assert_eq!(
        store.send(&a, op).await.unwrap().unwrap().state,
        SendState::SentReconciled
    );
    assert_eq!(env.fake.sent_count(&a), 1, "never submitted again");
}

#[tokio::test]
async fn every_attempt_of_a_send_checks_and_records_the_same_message_id() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent().with_imap_ids();
    let mut w = synced(&pool, &env, &now, 0).await;
    let a = account();
    let op = immediate_send(&pool, &env, 2, T0).await;
    env.fake.script(
        &a,
        Op::Submit,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    let mut hashes: Vec<Vec<u8>> = Vec::new();
    for (at, state) in [
        (T0 + 11_000, SendState::RetryWait),
        (T0 + 12_000, SendState::Accepted),
    ] {
        now.store(at, Ordering::SeqCst);
        assert_eq!(w.run_sends().await.unwrap()[0].state, state);
        hashes.push(
            sqlx::query_scalar("SELECT message_id_hash FROM operation_dedupe WHERE id = $1::uuid")
                .bind(op.to_string())
                .fetch_one(&db)
                .await
                .unwrap(),
        );
    }
    assert_eq!(hashes[0], hashes[1]);
    sent_copy_of(&env, 64, outgoing_id(op));
    w.hint();
    assert_eq!(w.cycle().await.unwrap().confirmed.len(), 1);
}

#[tokio::test]
async fn the_draft_goes_once_when_the_sent_copy_appears_later_and_restarts_do_not_repeat_it() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent().with_imap_ids();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();
    let arrives = immediate_send(&pool, &env, 1, T0).await;
    let never = immediate_send(&pool, &env, 2, T0).await;
    now.store(T0 + 11_000, Ordering::SeqCst);
    assert_eq!(w.cycle().await.unwrap().submitted.len(), 2);
    // No Sent copy yet: both drafts stay.
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(env.fake.draft_count(&a), 2);

    // The copy of the first mail arrives; the first removal fails, the next cycle removes the draft.
    let key = store.send(&a, arrives).await.unwrap().unwrap().draft_key;
    env.removals
        .failures
        .lock()
        .unwrap()
        .push(ProviderErrorKind::Transient);
    sent_copy_of(&env, 65, outgoing_id(arrives));
    w.hint();
    let r = w.cycle().await.unwrap();
    assert_eq!((r.confirmed.len(), r.drafts_settled), (1, 0));
    assert_eq!(env.fake.draft_count(&a), 2);
    assert_eq!(removal(&db, arrives).await, (false, 1));
    let state = || async { store.send(&a, arrives).await.unwrap().unwrap().state };
    assert_eq!(state().await, SendState::SentReconciled);
    assert_eq!(w.cycle().await.unwrap().drafts_settled, 1);
    assert_eq!(env.fake.draft_count(&a), 1, "only the unconfirmed draft");
    assert_eq!(removal(&db, arrives).await, (true, 2));
    assert_eq!(*env.removals.calls.lock().unwrap(), [key.clone(), key]);

    // Two restarts: no further removal; the send still answers and its draft row stays.
    for (n, owner) in [(1, "worker-b"), (2, "worker-c")] {
        let at = T0 + n * 700_000;
        now.store(at, Ordering::SeqCst);
        let lease = claim(&pool, owner, at).await;
        let mut next = account_worker(
            &pool,
            owner,
            lease,
            &env,
            CountingBodies::default(),
            clock(&now),
        );
        next.start().await.unwrap();
        next.hint();
        assert_eq!(next.cycle().await.unwrap().drafts_settled, 0);
    }
    assert_eq!(env.removals.calls.lock().unwrap().len(), 2);
    assert_eq!(state().await, SendState::SentReconciled);
    assert_eq!(
        store.send(&a, never).await.unwrap().unwrap().state,
        SendState::Accepted
    );
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM provider_drafts")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(rows, 2);
}

#[tokio::test]
async fn a_draft_removal_is_tried_five_times_and_spares_what_is_not_the_draft() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent().with_imap_ids();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();
    let mut ops = Vec::new();
    for n in 1..=4 {
        ops.push(immediate_send(&pool, &env, n, T0).await);
    }
    now.store(T0 + 11_000, Ordering::SeqCst);
    assert_eq!(w.cycle().await.unwrap().submitted.len(), 4);
    let key = |op: OperationId| {
        let store = &store;
        async move { store.send(&a, op).await.unwrap().unwrap().draft_key }
    };
    // 1 keeps failing; 2 was deleted by the user; another message has the key of 3; 4 was sent by an older version
    // (no recorded draft id).
    env.fake.vanish(&a, &key(ops[1]).await);
    let mut other = env.msg(70);
    other.key = key(ops[2]).await;
    other.locations = vec![env.folder("drafts")];
    env.fake.deliver(
        &a,
        other,
        b"Message-ID: <another@example.test>\r\n\r\n".to_vec(),
    );
    db.execute(AssertSqlSafe(format!(
        "UPDATE operation_dedupe SET draft_message_id_hash = NULL WHERE id = '{}'",
        ops[3]
    )))
    .await
    .unwrap();
    *env.removals.failures.lock().unwrap() = vec![ProviderErrorKind::Transient; 9];
    for (n, op) in ops.iter().enumerate() {
        sent_copy_of(&env, 71 + n as u32, outgoing_id(*op));
    }
    w.hint();
    assert_eq!(w.cycle().await.unwrap().confirmed.len(), 4);
    for _ in 0..8 {
        w.cycle().await.unwrap();
    }
    let failing = key(ops[0]).await;
    assert_eq!(*env.removals.calls.lock().unwrap(), vec![failing; 5]);
    assert_eq!(removal(&db, ops[0]).await, (false, 5));
    for op in &ops[1..] {
        assert!(removal(&db, *op).await.0, "settled without a removal");
    }
    for op in &ops {
        assert_eq!(
            store.send(&a, *op).await.unwrap().unwrap().state,
            SendState::SentReconciled
        );
    }
    // Drafts 1, 3 (now another message) and 4 are still there.
    assert_eq!(env.fake.draft_count(&a), 3);
}

// ---------------------------------------------------------------- the missing Sent copy (P20.20)

/// The Sent checks of all sends were made `minutes` ago.
async fn checked_ago(db: &PgPool, minutes: u32) {
    db.execute(AssertSqlSafe(format!(
        "UPDATE operation_dedupe SET sent_checked_at = now() - interval '{minutes} minutes'
          WHERE sent_checked_at IS NOT NULL"
    )))
    .await
    .unwrap();
}

async fn copy_attempts(db: &PgPool, op: OperationId) -> i32 {
    sqlx::query_scalar("SELECT sent_copy_attempts FROM operation_dedupe WHERE id = $1::uuid")
        .bind(op.to_string())
        .fetch_one(db)
        .await
        .unwrap()
}

/// How often a copy was asked for since the last look.
fn filings(env: &Env) -> usize {
    let calls = env.calls.take();
    calls.iter().filter(|c| **c == "file_sent_copy").count()
}

async fn copies(env: &Env, op: OperationId) -> usize {
    env.fake
        .find_by_message_id(&account(), env.folder("sent"), &outgoing_id(op))
        .await
        .unwrap()
        .len()
}

#[tokio::test]
async fn a_missing_sent_copy_is_filed_later_and_the_mail_is_never_sent_again() {
    // The provider accepted the mail, then the connection was lost: no copy in Sent, the draft still in Drafts.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent().with_imap_ids();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();
    let op = immediate_send(&pool, &env, 1, T0).await;
    now.store(T0 + 11_000, Ordering::SeqCst);
    assert_eq!(
        w.cycle().await.unwrap().submitted[0].state,
        SendState::Accepted
    );
    w.cycle().await.unwrap();
    assert_eq!(filings(&env), 0, "a fresh send is left alone");

    // The first try fails too; the second one waits longer.
    checked_ago(&db, 4).await;
    env.fake.script(
        &a,
        Op::FileSentCopy,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    assert_eq!(w.cycle().await.unwrap().copies_settled, 0);
    assert_eq!((filings(&env), copy_attempts(&db, op).await), (1, 1));
    w.cycle().await.unwrap();
    assert_eq!(filings(&env), 0, "not again at once");
    checked_ago(&db, 7).await;
    assert_eq!(w.cycle().await.unwrap().copies_settled, 1);
    assert_eq!((filings(&env), copies(&env, op).await), (1, 1));

    w.hint();
    let r = w.cycle().await.unwrap();
    assert_eq!((r.confirmed.len(), r.drafts_settled), (1, 1));
    assert_eq!(
        store.send(&a, op).await.unwrap().unwrap().state,
        SendState::SentReconciled
    );
    assert_eq!(env.fake.draft_count(&a), 0);

    checked_ago(&db, 600).await;
    now.store(T0 + 700_000, Ordering::SeqCst);
    let lease = claim(&pool, "worker-b", T0 + 700_000).await;
    let bodies = CountingBodies::default();
    let mut next = account_worker(&pool, "worker-b", lease, &env, bodies, clock(&now));
    next.start().await.unwrap();
    next.hint();
    next.cycle().await.unwrap();
    assert_eq!((filings(&env), copies(&env, op).await), (0, 1));
    assert_eq!(env.fake.sent_count(&a), 1, "submitted once");
}

#[tokio::test]
async fn a_sent_copy_is_filed_only_for_an_accepted_send_with_the_same_draft_and_five_times_at_most()
{
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent().with_imap_ids();
    let mut w = synced(&pool, &env, &now, 0).await;
    let store = PgSendStore::new(pool.clone());
    let a = account();
    // The reply after DATA was lost: nobody knows whether this mail left.
    let unknown = immediate_send(&pool, &env, 1, T0).await;
    env.fake.script(
        &a,
        Op::Submit,
        ScriptedFailure::new(ProviderErrorKind::AmbiguousSubmission),
    );
    now.store(T0 + 11_000, Ordering::SeqCst);
    let r = w.cycle().await.unwrap();
    assert_eq!(r.submitted[0].state, SendState::UnknownOutcome);
    let mut ops = Vec::new();
    for n in 2..=6 {
        ops.push(immediate_send(&pool, &env, n, T0).await);
    }
    assert_eq!(w.cycle().await.unwrap().submitted.len(), 5);
    let [gone, other_draft, other_mail, older, failing] = ops[..] else {
        unreachable!()
    };
    let draft = store.send(&a, gone).await.unwrap().unwrap().draft_key;
    env.fake.vanish(&a, &draft);
    for (column, value, op) in [
        (
            "draft_message_id_hash",
            "decode(repeat('ab', 32), 'hex')",
            other_draft,
        ),
        (
            "message_id_hash",
            "decode(repeat('ab', 32), 'hex')",
            other_mail,
        ),
        // Sent by a version that recorded no draft id.
        ("draft_message_id_hash", "NULL", older),
    ] {
        db.execute(AssertSqlSafe(format!(
            "UPDATE operation_dedupe SET {column} = {value} WHERE id = '{op}'"
        )))
        .await
        .unwrap();
    }
    for _ in 0..9 {
        env.fake.script(
            &a,
            Op::FileSentCopy,
            ScriptedFailure::new(ProviderErrorKind::Transient),
        );
    }
    checked_ago(&db, 600).await;
    filings(&env);
    let mut settled = 0;
    for _ in 0..9 {
        settled += w.cycle().await.unwrap().copies_settled;
    }
    assert_eq!(settled, 3, "gone, another draft, another mail");
    assert_eq!(filings(&env), 5, "only the failing one, five times");
    for op in ops.iter().chain([&unknown]) {
        assert_eq!(copies(&env, *op).await, 0);
    }
    assert_eq!(copy_attempts(&db, unknown).await, 0);
    assert_eq!(copy_attempts(&db, failing).await, 5);
    assert_eq!(
        store.send(&a, failing).await.unwrap().unwrap().state,
        SendState::Accepted
    );
    assert_eq!(env.fake.draft_count(&a), 5, "every other draft stays");
}

// ---------------------------------------------------------------- API provider port (P8 review r1)

struct CountingConnector {
    env: Env,
    connects: Arc<AtomicU64>,
    revoked: AtomicBool,
}

impl Connector for CountingConnector {
    type Adapter = TestAdapter;
    async fn connect(&self, _: &AccountRef) -> Result<TestAdapter, ConnectError> {
        self.connects.fetch_add(1, Ordering::SeqCst);
        if self.revoked.load(Ordering::SeqCst) {
            Err(ConnectError::Revoked)
        } else {
            Ok(self.env.adapter())
        }
    }
}

/// P8.24 (first wired in P8 review r1): the API process's provider port opens an account through the connector, hands it the
/// folder map the worker stored (live folders only), so a draft lands in the stored Drafts folder; an open account
/// is reused, a failed call drops it (the next call connects again), and a revoked credential is `unauthorized`.
#[tokio::test(flavor = "multi_thread")]
async fn the_api_provider_port_opens_accounts_with_the_stored_folder_map() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let ids = [
        ("inbox", "01900000-0000-7000-8000-0000000000f1", "NULL"),
        ("trash", "01900000-0000-7000-8000-0000000000f2", "NULL"),
        ("drafts", "01900000-0000-7000-8000-0000000000f3", "NULL"),
        ("old", "01900000-0000-7000-8000-0000000000f4", "now()"),
    ];
    for (provider_id, id, deleted) in ids {
        db.execute(AssertSqlSafe(format!(
            "INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, deleted_at)
             VALUES ('{id}', '{ORG_A}', '{ACCT_A}', '{provider_id}', '{provider_id}', {deleted})"
        )))
        .await
        .expect("folder");
    }
    let pool = app_pool(&db).await;
    let env = Env::new();
    let connects = Arc::new(AtomicU64::new(0));
    let port = worker::routing::ConnectedAccounts::new(
        CountingConnector {
            env: env.clone(),
            connects: connects.clone(),
            revoked: AtomicBool::new(false),
        },
        pool.clone(),
    );

    port.save_draft(
        &account(),
        &DraftMessage::new(b"Subject: d\r\n\r\nx\r\n".to_vec()),
        None,
    )
    .await
    .expect("draft saved through the stored folder map");
    let folder = |id: &str| FolderId::from_uuid(id.parse::<Uuid>().unwrap());
    assert_eq!(env.folder("drafts"), folder(ids[2].1));
    assert_eq!(env.folder("inbox"), folder(ids[0].1));
    assert_eq!(
        env.map.lock().unwrap().as_ref().unwrap().len(),
        3,
        "a deleted folder is not in the map"
    );
    assert_eq!(env.fake.draft_count(&account()), 1);
    // P8.24: the stream source path (body, attachments, remote images) reads the message through the same port.
    env.deliver(1);
    let body = port
        .fetch_message(&ProviderRef::new(account(), key(1)), FetchFields::Full)
        .await
        .expect("message fetched through the open account");
    assert!(String::from_utf8_lossy(body.raw()).contains(CANARY));
    // P20.08: the bulk header read stays one call to the adapter, not one per message.
    env.deliver(2);
    let refs = [1, 2, 999].map(|n| ProviderRef::new(account(), key(n)));
    let headers = port.fetch_headers(&refs).await.expect("headers");
    assert_eq!(
        headers.iter().map(Option::is_some).collect::<Vec<_>>(),
        [true, true, false]
    );
    assert_eq!(
        env.fake
            .calls(&account(), provider_core::fake::Op::FetchHeaders),
        1
    );
    port.capabilities(&account()).await.expect("capabilities");
    assert_eq!(
        connects.load(Ordering::SeqCst),
        1,
        "the open account is reused"
    );
    assert_eq!(port.open_count(), 1);

    // A failed call drops the open account; the next call connects again.
    let missing = ProviderRef::new(account(), key(999));
    assert!(
        port.fetch_message(&missing, FetchFields::Full)
            .await
            .is_err()
    );
    assert_eq!(port.open_count(), 0);
    port.capabilities(&account()).await.expect("reopened");
    assert_eq!(connects.load(Ordering::SeqCst), 2);

    // Revoked credential → unauthorized.
    let revoked = worker::routing::ConnectedAccounts::new(
        CountingConnector {
            env: Env::new(),
            connects: Arc::new(AtomicU64::new(0)),
            revoked: AtomicBool::new(true),
        },
        pool,
    );
    let e = revoked.capabilities(&account()).await.unwrap_err();
    assert_eq!(e.kind(), ProviderErrorKind::Unauthorized);
    assert_eq!(revoked.open_count(), 0);
}

/// P8.32 (P8 review): an account the API port already holds open must see a folder the worker synced afterwards
/// (and lose one the worker deleted) on its next call, without waiting for the open account to expire or
/// connecting again, so provider search covers the new folder.
#[tokio::test(flavor = "multi_thread")]
async fn the_api_provider_port_refreshes_the_folder_map_of_an_open_account() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let insert = |provider_id: &'static str, id: &'static str| {
        let db = db.clone();
        async move {
            db.execute(AssertSqlSafe(format!(
                "INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name)
                 VALUES ('{id}', '{ORG_A}', '{ACCT_A}', '{provider_id}', '{provider_id}')"
            )))
            .await
            .expect("folder");
        }
    };
    insert("inbox", "01900000-0000-7000-8000-0000000000f1").await;
    insert("trash", "01900000-0000-7000-8000-0000000000f2").await;
    insert("drafts", "01900000-0000-7000-8000-0000000000f3").await;
    let pool = app_pool(&db).await;
    let env = Env::new();
    let connects = Arc::new(AtomicU64::new(0));
    let port = worker::routing::ConnectedAccounts::new(
        CountingConnector {
            env: env.clone(),
            connects: connects.clone(),
            revoked: AtomicBool::new(false),
        },
        pool,
    );
    // The fake provider has no search; every call of the port goes through the same open-account path.
    port.capabilities(&account()).await.expect("opened");
    assert_eq!(connects.load(Ordering::SeqCst), 1);
    assert!(
        env.map
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .get("projects")
            .is_none()
    );

    // Another client creates "Projekte İş 日本"; the worker syncs it into the folder table.
    env.created
        .lock()
        .unwrap()
        .push(user_folder("projects", "Projekte İş 日本"));
    insert("projects", "01900000-0000-7000-8000-0000000000f5").await;
    port.capabilities(&account()).await.expect("reused");
    let projects = FolderId::from_uuid(
        "01900000-0000-7000-8000-0000000000f5"
            .parse::<Uuid>()
            .unwrap(),
    );
    assert_eq!(
        env.map.lock().unwrap().as_ref().unwrap().get("projects"),
        Some(projects),
        "the open account sees the newly synced folder"
    );
    assert_eq!(connects.load(Ordering::SeqCst), 1, "no reconnect needed");

    // The worker deletes it again: the next call drops it from the map.
    db.execute(AssertSqlSafe(format!(
        "UPDATE folders SET deleted_at = now() WHERE provider_id = 'projects' AND mailbox_account_id = '{ACCT_A}'"
    )))
    .await
    .expect("delete");
    port.capabilities(&account()).await.expect("capabilities");
    assert!(
        env.map
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .get("projects")
            .is_none()
    );
    assert_eq!(env.map.lock().unwrap().as_ref().unwrap().len(), 3);
    assert_eq!(connects.load(Ordering::SeqCst), 1);
}

/// P10.13: the process's push gateways reach the reminder due pass. Expected (docs/architecture/sync.md "Snooze,
/// follow-up and working hours"): without a gateway a due snooze waits unclaimed; with the gateway it is claimed
/// once and its member's registered browser gets one opaque wake-up (kind `mail`, no preview).
#[tokio::test]
async fn due_reminders_are_pushed_through_the_process_gateways() {
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use events::push::{MockGateway, PushGateways, Subscription};
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let user = "01900000-0000-7000-8000-000000000001";
    // The member reads the account and has one browser registered for Web Push.
    let device = uuid(0xd0);
    let mut key = vec![4u8];
    key.extend([7u8; 64]);
    let sub = Subscription::WebPush {
        endpoint: "https://push.example.test/send/worker".to_owned(),
        p256dh: URL_SAFE_NO_PAD.encode(&key),
        auth: URL_SAFE_NO_PAD.encode([7u8; 16]),
    };
    let sealed = sub.seal(&roots().keyring(org()).unwrap(), device).unwrap();
    db.execute(AssertSqlSafe(format!(
        "INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                                     grantee_team_id, scope, granted_by_membership_id)
         VALUES ('{grant}', '{ORG_A}', '{ACCT_A}', 'member', '{MEMBER_A}', NULL, 'manage', '{MEMBER_A}')",
        grant = uuid(0x9a)
    )))
    .await
    .expect("grant");
    sqlx::query(
        "INSERT INTO devices (id, organization_id, user_id, device_id, platform, push_channel, push_token_enc)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'browser-1', 'web', 'web_push', $4)",
    )
    .bind(device.to_string())
    .bind(ORG_A)
    .bind(user)
    .bind(&sealed)
    .execute(&db)
    .await
    .expect("device");
    // The user is signed in on that browser: push reaches only devices with a live session.
    sqlx::query(
        "INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at)
         VALUES (uuidv7(), $1::uuid, 'browser-1', 'web', now(), now() + interval '1 day')",
    )
    .bind(user)
    .execute(&db)
    .await
    .expect("session");

    let lease = claim(&pool, "worker-r", T0).await;
    let mut w = account_worker(
        &pool,
        "worker-r",
        lease,
        &env,
        CountingBodies::default(),
        clock(&now),
    );
    w.start().await.expect("start");
    env.deliver(1);
    w.hint();
    w.cycle().await.expect("cycle");
    let message = message_id(&db, 1).await;
    db.execute(AssertSqlSafe(format!(
        "INSERT INTO snoozes (id, organization_id, user_id, mailbox_account_id, message_id, due_at)
         VALUES ('{id}', '{ORG_A}', '{user}', '{ACCT_A}', '{message}', to_timestamp({at}))",
        id = uuid(0x5001),
        at = (T0 - 60_000) / 1000
    )))
    .await
    .expect("snooze");

    // No gateway: due, but waiting unclaimed.
    let pass = w.run_reminders().await.expect("pass");
    assert_eq!((pass.notified, pass.deferred), (0, 1), "{pass:?}");

    // The process's gateway: claimed once, one opaque wake-up to the browser.
    let gw = MockGateway::new();
    let w = w.with_push(PushGateways {
        web_push: Some(gw.clone()),
        apns: None,
        fcm: None,
    });
    let pass = w.run_reminders().await.expect("pass");
    assert_eq!((pass.notified, pass.deferred), (1, 0), "{pass:?}");
    let sent = gw.sent();
    assert_eq!(sent.len(), 1, "one wake-up to the registered browser");
    assert_eq!(sent[0].0, sub);
    let payload = String::from_utf8(sent[0].1.clone()).unwrap();
    assert!(
        payload.contains("\"t\":\"mail\"") && !payload.contains("\"p\""),
        "{payload}"
    );
    // At most once: the next pass sends nothing.
    let pass = w.run_reminders().await.expect("pass");
    assert_eq!((pass.notified, gw.sent().len()), (0, 1));
}

// ---------------------------------------------------------------- P20.07: the first sync survives

type Process<B> = Worker<TestConnector, B>;

/// A worker process on a moved clock: its heartbeat looks every few real milliseconds.
fn process<B: BodySink + Send + Sync + 'static>(
    pool: &PgPool,
    owner: &str,
    env: &Env,
    now: &Arc<AtomicI64>,
    bodies: B,
) -> Arc<Process<B>> {
    process_with(pool, owner, env, now, bodies, Duration::from_millis(10))
}

/// [`process`] with the pause before a failed account is tried again.
fn process_with<B: BodySink + Send + Sync + 'static>(
    pool: &PgPool,
    owner: &str,
    env: &Env,
    now: &Arc<AtomicI64>,
    bodies: B,
    retry_after: Duration,
) -> Arc<Process<B>> {
    let connector = TestConnector {
        env: env.clone(),
        revoked: AtomicBool::new(false),
    };
    let config = WorkerConfig {
        claim_every: Duration::from_millis(20),
        poll: Duration::from_millis(20),
        retry_after,
        first_retry_after: Duration::from_millis(10),
        heartbeat: Duration::from_millis(5),
        account: quick(),
        ..WorkerConfig::default()
    };
    Arc::new(
        Worker::new(
            pool.clone(),
            owner,
            connector,
            bodies,
            roots(),
            config,
            clock(now),
        )
        .unwrap(),
    )
}

/// `(owner, epoch, expiry in Unix ms)` of the account's lease row.
async fn lease_row(db: &PgPool) -> (Option<String>, i64, i64) {
    sqlx::query_as(
        "SELECT lease_owner, lease_epoch, COALESCE((extract(epoch FROM lease_expires_at) * 1000)::bigint, 0)
           FROM connection_leases WHERE mailbox_account_id = $1::uuid",
    )
    .bind(ACCT_A)
    .fetch_one(db)
    .await
    .unwrap()
}

/// Polls `check` (real time, bounded) until it holds.
async fn eventually<F: Future<Output = bool>>(what: &str, mut check: impl FnMut() -> F) {
    for _ in 0..1_000 {
        if check().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never happened: {what}");
}

/// Moves the clock by `secs` in steps of 10 s; before each next step the heartbeat has renewed whatever was due
/// (a renewal is due after a third of 90 s, so more than 60 s are left then).
async fn advance_renewed(db: &PgPool, now: &AtomicI64, secs: i64, each: impl Fn()) {
    for _ in 0..secs / 10 {
        let at = now.fetch_add(10_000, Ordering::SeqCst) + 10_000;
        each();
        eventually("the heartbeat renews the lease", || async move {
            lease_row(db).await.2 - at > 60_000
        })
        .await;
    }
}

async fn wait_synced(db: &PgPool, n: usize) {
    eventually("the messages are stored", || async move {
        live_keys(db).await.len() == n
    })
    .await;
}

#[tokio::test]
async fn a_first_sync_longer_than_the_lease_keeps_the_account() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let (env_h, db_h, pool_h, now_h) = (env.clone(), db.clone(), pool.clone(), now.clone());
    *env.on_bootstrap.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move {
            env_h.deliver(1);
            env_h.deliver(2);
            // 100 s without a sign of life from the provider, longer than the 90 s lease.
            advance_renewed(&db_h, &now_h, 100, || {}).await;
            let b =
                connection_manager::lease::LeaseManager::new(pool_h.clone(), "worker-b").unwrap();
            let taken = b.claim(10, 90_000, now_h.load(Ordering::SeqCst)).await;
            assert_eq!(taken, Ok(vec![]), "the account is still driven");
            // Ten more minutes in which the provider keeps answering commands: slow is not hung.
            let answered = env_h.calls.answered.clone();
            advance_renewed(&db_h, &now_h, 600, move || answered.tick()).await;
        })
    }));
    let a = process(&pool, "worker-a", &env, &now, CountingBodies::default());
    let lease = a.claim().await.unwrap().pop().expect("lease");
    let (stop, stopped) = watch::channel(false);
    let driven = tokio::spawn({
        let a = a.clone();
        async move { a.drive(lease, stopped).await }
    });
    wait_synced(&db, 2).await;
    assert_eq!(env.calls.snapshots.load(Ordering::SeqCst), 1);
    let (owner, epoch, _) = lease_row(&db).await;
    assert_eq!((owner.as_deref(), epoch), (Some("worker-a"), 1));

    stop.send(true).unwrap();
    assert_eq!(driven.await.unwrap(), Ended::Shutdown);
    // The task is over: nothing renews (or takes back) the lease.
    now.fetch_add(60_000, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(lease_row(&db).await, (None, 1, 0));
}

/// Lets the next snapshot call hang for good.
fn hang_next_snapshot(env: &Env) {
    let env_h = env.clone();
    *env.on_bootstrap.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move {
            env_h.deliver(1);
            std::future::pending::<()>().await;
        })
    }));
}

/// Waits until the hanging snapshot runs, then moves the clock past the watchdog and the lease that follows.
async fn hang_past_the_lease(db: &PgPool, env: &Env, now: &AtomicI64) {
    eventually("the snapshot runs", || async {
        env.calls.snapshots.load(Ordering::SeqCst) == 1
            && env.on_bootstrap.lock().unwrap().is_none()
    })
    .await;
    // Up to 5 minutes without progress the lease is renewed.
    advance_renewed(db, now, 270, || {}).await;
    // Then no longer: the last renewal was at most 5 minutes after the start and lasts 90 s.
    for _ in 0..13 {
        now.fetch_add(10_000, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

#[tokio::test]
async fn a_hung_account_goes_to_another_worker_and_the_first_writes_nothing() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    hang_next_snapshot(&env);
    let a = process(&pool, "worker-a", &env, &now, CountingBodies::default());
    let lease = a.claim().await.unwrap().pop().expect("lease");
    let (stop, stopped) = watch::channel(false);
    let driven = tokio::spawn({
        let (a, stopped) = (a.clone(), stopped.clone());
        async move { a.drive(lease, stopped).await }
    });
    hang_past_the_lease(&db, &env, &now).await;

    let b = process(&pool, "worker-b", &env, &now, CountingBodies::default());
    let lease_b = b.claim().await.unwrap().pop().expect("taken over");
    assert_eq!(lease_b.epoch, 2);
    let ended = tokio::time::timeout(Duration::from_secs(10), driven).await;
    assert_eq!(ended.expect("the hung task ends").unwrap(), Ended::Stalled);
    assert!(live_keys(&db).await.is_empty());
    let checkpoints: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_states")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(checkpoints, 0, "the first worker wrote nothing");

    let driven = tokio::spawn({
        let b = b.clone();
        async move { b.drive(lease_b, stopped).await }
    });
    wait_synced(&db, 1).await;
    stop.send(true).unwrap();
    assert_eq!(driven.await.unwrap(), Ended::Shutdown);
}

#[tokio::test]
async fn a_single_worker_ends_its_hung_task_and_claims_the_account_again() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    hang_next_snapshot(&env);
    let a = process(&pool, "worker-a", &env, &now, CountingBodies::default());
    let (stop, stopped) = watch::channel(false);
    let run = tokio::spawn({
        let a = a.clone();
        async move { a.run(stopped).await }
    });
    hang_past_the_lease(&db, &env, &now).await;
    wait_synced(&db, 1).await;
    let (owner, epoch, _) = lease_row(&db).await;
    assert_eq!((owner.as_deref(), epoch), (Some("worker-a"), 2));
    stop.send(true).unwrap();
    run.await.unwrap().unwrap();
}

#[tokio::test]
async fn a_worker_never_claims_an_account_it_still_drives() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let a = process(&pool, "worker-a", &env, &now, CountingBodies::default());
    let lease = a.claim().await.unwrap().pop().expect("lease");
    // The lease ran out (no heartbeat: the task has not started yet), but this process still has the account.
    now.fetch_add(100_000, Ordering::SeqCst);
    assert_eq!(a.claim().await.unwrap(), vec![]);
    assert_eq!(lease_row(&db).await.1, lease.epoch, "the epoch stays");
    // Another worker takes it; then the task of the first ends and the account is free for it again.
    let b = process(&pool, "worker-b", &env, &now, CountingBodies::default());
    assert_eq!(b.claim().await.unwrap().pop().expect("lease").epoch, 2);
    let (_stop, stopped) = watch::channel(false);
    assert_eq!(a.drive(lease, stopped).await, Ended::LeaseLost);
    now.fetch_add(100_000, Ordering::SeqCst);
    assert_eq!(a.claim().await.unwrap().pop().expect("lease").epoch, 3);
}

#[tokio::test]
async fn a_submission_running_during_a_takeover_ends_normally_and_is_not_repeated() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let a = process(&pool, "worker-a", &env, &now, CountingBodies::default());
    let lease = a.claim().await.unwrap().pop().expect("lease");
    let (stop, stopped) = watch::channel(false);
    let driven_a = tokio::spawn({
        let (a, stopped) = (a.clone(), stopped.clone());
        async move { a.drive(lease, stopped).await }
    });
    eventually("the folder map is known", || async {
        env.map.lock().unwrap().is_some()
    })
    .await;
    let (submitting, answer) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let (s, w) = (submitting.clone(), answer.clone());
    *env.on_submit.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move {
            s.notify_one();
            w.notified().await;
        })
    }));
    let op = immediate_send(&pool, &env, 1, T0).await;
    now.fetch_add(11_000, Ordering::SeqCst);
    submitting.notified().await;

    // The server does not answer the submission for longer than the watchdog and the lease.
    for _ in 0..45 {
        now.fetch_add(10_000, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let b = process(&pool, "worker-b", &env, &now, CountingBodies::default());
    let lease_b = b.claim().await.unwrap().pop().expect("taken over");
    let driven_b = tokio::spawn({
        let b = b.clone();
        async move { b.drive(lease_b, stopped).await }
    });
    let (db_s, op_s) = (&db, op.to_string());
    let state = || async {
        sqlx::query_scalar::<_, String>(
            "SELECT send_state FROM operation_dedupe WHERE id = $1::uuid",
        )
        .bind(&op_s)
        .fetch_one(db_s)
        .await
        .unwrap()
    };
    eventually("the new holder records the unknown outcome", || async {
        state().await == "unknown_outcome"
    })
    .await;
    assert!(!driven_a.is_finished(), "a running submission is never cut");

    answer.notify_one();
    let ended = tokio::time::timeout(Duration::from_secs(10), driven_a).await;
    assert_eq!(ended.expect("ends").unwrap(), Ended::LeaseLost);
    assert_eq!(env.fake.sent_count(&account()), 1, "submitted once");
    assert_eq!(state().await, "unknown_outcome", "the old holder is fenced");
    stop.send(true).unwrap();
    assert_eq!(driven_b.await.unwrap(), Ended::Shutdown);
    assert_eq!(env.fake.sent_count(&account()), 1);
}

/// Syncs three messages and runs a backfill through a worker process with `bodies`; the messages fetched.
async fn fetches_with<B: BodySink + Send + Sync + 'static>(server: &TestServer, bodies: B) -> u64 {
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let env_h = env.clone();
    *env.on_bootstrap.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move { (1..=3).for_each(|n| env_h.deliver(n)) })
    }));
    let a = process(&pool, "worker-a", &env, &now, bodies);
    let (stop, stopped) = watch::channel(false);
    let run = tokio::spawn({
        let a = a.clone();
        async move { a.run(stopped).await }
    });
    wait_synced(&db, 3).await;
    let keys = roots().keyring(org()).unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(ORG_A)
        .execute(&mut *tx)
        .await
        .unwrap();
    let plan = BackfillPlan::new(Timestamp(T0 - 30 * 86_400_000));
    let job = enqueue_backfill(&mut tx, &keys, acct(), &plan, T0)
        .await
        .unwrap()
        .id;
    tx.commit().await.unwrap();
    let db_j = &db;
    eventually("the backfill is done", || async move {
        job_row(db_j, job).await.0 == "done"
    })
    .await;
    stop.send(true).unwrap();
    run.await.unwrap().unwrap();
    env.calls.fetches.load(Ordering::SeqCst)
}

#[tokio::test]
async fn a_worker_whose_sink_wants_no_bodies_downloads_none() {
    let server = TestServer::shared().await.expect("test database");
    assert_eq!(fetches_with(&server, NoBodies).await, 0);
    // A real sink gets the three prefetched and the three backfilled ones.
    assert_eq!(fetches_with(&server, CountingBodies::default()).await, 6);
}

// ---------------------------------------------------------------- P20.06: user work first

/// `(send_state, attempts)` of a send.
async fn send_row(db: &PgPool, op: OperationId) -> (String, i32) {
    sqlx::query_as("SELECT send_state, attempts FROM operation_dedupe WHERE id = $1::uuid")
        .bind(op.to_string())
        .fetch_one(db)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_failing_delta_does_not_hold_back_a_due_send() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced(&pool, &env, &now, 1).await;
    let op = immediate_send(&pool, &env, 1, T0).await;
    now.store(T0 + 11_000, Ordering::SeqCst);
    env.fake.script(
        &account(),
        Op::Changes,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    w.hint();
    assert_eq!(
        w.cycle().await.unwrap_err(),
        WorkerError::Provider(ProviderErrorKind::Transient),
        "the cycle still reports the sync error"
    );
    assert_eq!(env.fake.sent_count(&account()), 1);
    assert_eq!(send_row(&db, op).await.0, "accepted");
}

#[tokio::test]
async fn actions_and_sends_reach_the_provider_before_the_delta() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced(&pool, &env, &now, 1).await;
    immediate_send(&pool, &env, 1, T0).await;
    let m = message_id(&db, 1).await;
    record_action(&pool, uuid(0xa601), "set_read", &[m], Some(true), T0).await;
    now.store(T0 + 11_000, Ordering::SeqCst);
    env.calls.take();
    w.hint();
    let r = w.cycle().await.unwrap();
    assert_eq!(env.calls.take(), ["apply", "submit", "list", "changes"]);
    assert_eq!(r.actions, [ActionResult::Applied]);
    assert_eq!(r.submitted.len(), 1);
}

#[tokio::test]
async fn a_send_that_falls_due_during_a_snapshot_leaves_before_the_next_page() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced(&pool, &env, &now, 9).await;
    immediate_send(&pool, &env, 1, T0).await;
    // A refused cursor lists the messages again, in three pages of four; the send falls due while the first one is read.
    now.store(T0 + 5_000, Ordering::SeqCst);
    let n = now.clone();
    *env.on_bootstrap.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move { n.store(T0 + 11_000, Ordering::SeqCst) })
    }));
    env.fake.invalidate_cursors(&account());
    env.calls.take();
    w.hint();
    let r = w.cycle().await.unwrap();
    assert!(r.delta.expect("delta ran").caught_up);
    assert_eq!(
        env.calls.take(),
        [
            "list",
            "changes",
            "bootstrap",
            "submit",
            "bootstrap",
            "bootstrap",
            "changes",
            "list"
        ]
    );
    assert_eq!(env.fake.sent_count(&account()), 1);
}

#[tokio::test]
async fn a_worker_that_lost_its_lease_between_two_pages_reads_no_further_page() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced(&pool, &env, &now, 9).await;
    immediate_send(&pool, &env, 1, T0).await;
    now.store(T0 + 5_000, Ordering::SeqCst);
    let n = now.clone();
    *env.on_bootstrap.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move { n.store(T0 + 11_000, Ordering::SeqCst) })
    }));
    // The takeover happens while the send of the pause between page 1 and page 2 is submitted.
    let (pool_b, now_b) = (pool.clone(), now.clone());
    *env.on_submit.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move {
            now_b.store(T0 + 601_000, Ordering::SeqCst);
            claim(&pool_b, "worker-b", T0 + 601_000).await;
        })
    }));
    env.fake.invalidate_cursors(&account());
    env.calls.take();
    w.hint();
    assert_eq!(w.cycle().await.unwrap_err(), WorkerError::LeaseLost);
    assert_eq!(env.calls.take(), ["list", "changes", "bootstrap", "submit"]);
    assert_eq!(env.fake.sent_count(&account()), 1);
}

/// Records a send of draft `n` scheduled for `at`; its record.
async fn scheduled_send(
    pool: &PgPool,
    env: &Env,
    n: u64,
    at: i64,
) -> provider_sync::send::SendRecord {
    let store = PgSendStore::new(pool.clone());
    let adapter = env.adapter();
    let engine = SendEngine::new(&adapter, &store, config().send);
    let member: MembershipId = MEMBER_A.parse().unwrap();
    let draft = DraftId::from_uuid(uuid(0xd600 + n));
    let raw = format!("Message-ID: <m{n}@example.test>\r\nSubject: d{n}\r\n\r\n{CANARY}\r\n");
    engine
        .create_draft(
            &account(),
            draft,
            member,
            &DraftMessage::new(raw.into_bytes()),
        )
        .await
        .unwrap();
    let req = SendRequest {
        operation: OperationId::from_uuid(uuid(0xe600 + n)),
        draft,
        draft_revision: 1,
        idempotency_key: format!("later{n}"),
        digest: [n as u8; 32],
        requested_by: member,
        undo_window_ms: None,
    };
    engine
        .schedule_send(&account(), &req, Timestamp(at), Timestamp(T0))
        .await
        .unwrap()
}

#[tokio::test]
async fn a_due_scheduled_send_whose_draft_vanished_unsynced_is_paused_and_told_once() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced(&pool, &env, &now, 0).await;
    let send = scheduled_send(&pool, &env, 1, T0 + 60_000).await;
    w.hint();
    w.cycle().await.unwrap();
    // Another client replaced the draft; the send falls due before the next delta reports it.
    env.fake.vanish(&account(), &send.draft_key);
    now.store(T0 + 60_000, Ordering::SeqCst);
    w.hint();
    let r = w.cycle().await.unwrap();
    assert_eq!(env.fake.sent_count(&account()), 0);
    assert_eq!(send_row(&db, send.operation).await.0, "provider_draft");
    assert_eq!(r.paused.len(), 1);
    let told: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT entity_id::text, safe_payload->>'result_code' FROM change_log WHERE kind = 'operation.updated'",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(
        told,
        [(send.operation.to_string(), Some("draft_changed".to_owned()))]
    );
}

#[tokio::test]
async fn sends_leave_while_the_folder_listing_fails() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    // The account was synced once; then the provider answers no LIST any more.
    let w = synced(&pool, &env, &now, 1).await;
    let leases = connection_manager::lease::LeaseManager::new(pool.clone(), "worker-a").unwrap();
    leases.release(w.lease()).await.unwrap();
    drop(w);
    immediate_send(&pool, &env, 1, T0).await;
    immediate_send(&pool, &env, 2, T0 + 60_000).await;
    env.list_down.store(true, Ordering::SeqCst);
    let a = process_with(
        &pool,
        "worker-a",
        &env,
        &now,
        CountingBodies::default(),
        Duration::from_secs(600),
    );
    // The first failure is checked again soon (P23.06); the long pause comes after the second one. Nothing is due yet.
    assert!(matches!(drive_once(&a).await, Ended::Failed(_)));
    assert_eq!(env.fake.sent_count(&account()), 0);
    now.store(T0 + 11_000, Ordering::SeqCst);
    env.calls.take();
    let lease = a.claim().await.unwrap().pop().expect("lease");
    let (stop, stopped) = watch::channel(false);
    let driven = tokio::spawn({
        let a = a.clone();
        async move { a.drive(lease, stopped).await }
    });
    eventually("the due send leaves", || async {
        env.fake.sent_count(&account()) == 1
    })
    .await;
    // The second one falls due while the task pauses before its retry.
    now.store(T0 + 71_000, Ordering::SeqCst);
    eventually("the later send leaves during the pause", || async {
        env.fake.sent_count(&account()) == 2
    })
    .await;
    assert_eq!(env.calls.take(), ["list", "submit", "submit"]);
    stop.send(true).unwrap();
    assert_eq!(
        driven.await.unwrap(),
        Ended::Failed(WorkerError::Provider(ProviderErrorKind::Transient)),
        "the listing error is reported"
    );
}

#[test]
fn user_work_is_looked_for_every_two_seconds_at_most() {
    assert!(AccountConfig::default().user_work_every <= Duration::from_secs(2));
}

#[tokio::test]
async fn an_idle_worker_sends_and_acts_without_a_notice_and_without_a_delta() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced_with(&pool, &env, &now, 1, quick()).await;
    immediate_send(&pool, &env, 1, T0).await;
    let m = message_id(&db, 1).await;
    env.calls.take();
    let mut report = CycleReport::default();
    let user = async {
        // Nothing is due yet: the waiting worker leaves the provider alone.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(env.calls.take().is_empty());
        now.store(T0 + 10_000, Ordering::SeqCst);
        eventually("the due send leaves", || async {
            env.fake.sent_count(&account()) == 1
        })
        .await;
        let op = uuid(0xa602);
        record_action(&pool, op, "set_read", &[m], Some(true), T0).await;
        let db = &db;
        eventually("the action is applied", || async move {
            op_state(db, op).await.0 == "applied"
        })
        .await;
        assert_eq!(env.calls.take(), ["submit", "apply"]);
        assert_eq!(
            env.calls.waits.load(Ordering::SeqCst),
            1,
            "the running wait was kept (an IMAP IDLE must not be dropped)"
        );
        // The same wait still hears a later notice.
        env.notice.notify_one();
    };
    let wait = w.wait(Duration::from_secs(60), std::future::pending(), &mut report);
    let (notice, ()) = tokio::join!(wait, user);
    assert_eq!(notice, Ok(true));
    assert_eq!((report.submitted.len(), report.actions.len()), (1, 1));
    // The notice asked for the delta, the user work did not.
    assert!(w.cycle().await.unwrap().delta.is_some());
}

/// P22.45: a send that ends while the account only waits is in Sent at once: the wait ends in order, the delta runs, and
/// while the provider has not filed the copy the next waits are short. Not a word from the provider is needed.
#[tokio::test]
async fn a_send_that_ends_during_the_wait_is_looked_for_in_sent_at_once() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    env.ends_waits.store(true, Ordering::SeqCst);
    let round = Duration::from_millis(30);
    let config = AccountConfig {
        sent_round: round,
        ..quick()
    };
    let long = Duration::from_secs(60);
    let mut w = synced_with(&pool, &env, &now, 1, config).await;
    let op = immediate_send(&pool, &env, 1, T0).await;
    now.store(T0 + 11_000, Ordering::SeqCst);
    env.calls.take();
    let mut report = CycleReport::default();
    let started = std::time::Instant::now();
    let wait = w.wait(long, std::future::pending(), &mut report).await;
    assert_eq!(wait, Ok(false));
    assert!(started.elapsed() < long / 2);
    assert_eq!(report.submitted.len(), 1);

    // The provider files the copy a little later than the accept.
    let r = w.cycle().await.unwrap();
    assert!(r.delta.is_some() && r.confirmed.is_empty());
    let mut report = CycleReport::default();
    let wait = w.wait(long, std::future::pending(), &mut report).await;
    assert_eq!(wait, Ok(false));
    sent_copy(&env, 41, 1);
    let r = w.cycle().await.unwrap();
    assert_eq!(r.confirmed.len(), 1);
    assert_eq!(send_row(&db, op).await.0, "sent_reconciled");
    assert_eq!(env.fake.sent_count(&account()), 1, "submitted once");

    // The copy is there: the wait is as long as ever.
    env.notice.notify_one();
    let mut report = CycleReport::default();
    let wait = w.wait(long, std::future::pending(), &mut report).await;
    assert_eq!(wait, Ok(true));
    assert_eq!(*env.calls.lengths.lock().unwrap(), [long, round, long]);
}

/// P22.45: a copy that never comes costs a few short waits, not a server asked every few seconds; and none at all while the
/// provider throttles the account.
#[tokio::test]
async fn a_copy_that_never_comes_is_looked_for_a_few_times_only() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let (round, long) = (Duration::from_millis(5), Duration::from_millis(40));
    let config = AccountConfig {
        sent_round: round,
        ..quick()
    };
    let mut w = synced_with(&pool, &env, &now, 0, config).await;
    let mut waits = async |n: u64, throttled: Option<Duration>| {
        immediate_send(&pool, &env, n, now.load(Ordering::SeqCst)).await;
        now.fetch_add(11_000, Ordering::SeqCst);
        *env.calls.throttled.lock().unwrap() = throttled.map(|d| std::time::Instant::now() + d);
        w.cycle().await.unwrap();
        env.calls.lengths.lock().unwrap().clear();
        for _ in 0..worker::account::SENT_ROUNDS + 2 {
            let mut report = CycleReport::default();
            w.wait(long, std::future::pending(), &mut report)
                .await
                .unwrap();
            w.cycle().await.unwrap();
        }
        std::mem::take(&mut *env.calls.lengths.lock().unwrap())
    };
    let mut expected = vec![round; worker::account::SENT_ROUNDS as usize];
    expected.extend([long; 2]);
    assert_eq!(waits(1, None).await, expected);
    let throttled = waits(2, Some(Duration::from_secs(3_600))).await;
    assert_eq!(throttled, vec![long; expected.len()]);
}

/// P22.45: "sent" is recorded and in the feed when the provider accepts, not when the adapter has filed the copy, removed
/// the draft and said goodbye. A worker that dies in between leaves an accepted send, and nothing sends it again.
#[tokio::test]
async fn an_accepted_send_is_told_before_the_work_after_it() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let mut w = synced(&pool, &env, &now, 0).await;
    let op = immediate_send(&pool, &env, 1, T0).await;
    now.store(T0 + 11_000, Ordering::SeqCst);
    *env.after_accept.lock().unwrap() = Some(Box::new(|| Box::pin(std::future::pending())));
    let told = async {
        eventually("the send is accepted", || async {
            send_row(&db, op).await.0 == "accepted"
        })
        .await;
        let (state, seq): (String, i64) = sqlx::query_as(
            "SELECT safe_payload->>'send_state', seq FROM change_log
              WHERE kind = 'operation.updated' AND entity_id = $1::uuid",
        )
        .bind(op.to_string())
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(state, "accepted");
        assert!(seq > 0);
    };
    tokio::select! {
        r = w.cycle() => panic!("the adapter is not done: {r:?}"),
        () = told => {}
    }
    // The process is gone; the next one takes the account.
    drop(w);
    now.fetch_add(700_000, Ordering::SeqCst);
    let lease = claim(&pool, "worker-b", now.load(Ordering::SeqCst)).await;
    let bodies = CountingBodies::default();
    let mut b = account_worker(&pool, "worker-b", lease, &env, bodies, clock(&now));
    assert_eq!(b.start().await, Ok(0), "nothing uncertain to recover");
    b.hint();
    b.cycle().await.unwrap();
    assert_eq!(send_row(&db, op).await.0, "accepted");
    assert_eq!(env.fake.sent_count(&account()), 1);
    assert_eq!(events(&db, "operation.updated").await, 1, "told once");
}

#[tokio::test]
async fn a_shutdown_during_the_wait_lets_a_running_submission_finish() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let w = synced_with(&pool, &env, &now, 0, quick()).await;
    let op = immediate_send(&pool, &env, 1, T0).await;
    now.store(T0 + 11_000, Ordering::SeqCst);
    // The shutdown arrives while the provider still thinks about the submission.
    let (stop, stopped) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let (s, heard) = (stop.clone(), stopped.clone());
    *env.on_submit.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move {
            s.notify_one();
            heard.notified().await;
        })
    }));
    let stop = async {
        stop.notified().await;
        stopped.notify_one();
    };
    let mut report = CycleReport::default();
    let waited = w.wait(Duration::from_secs(60), stop, &mut report).await;
    assert_eq!(waited, Ok(false));
    assert_eq!(env.fake.sent_count(&account()), 1);
    assert_eq!(send_row(&db, op).await.0, "accepted");
}

#[tokio::test]
async fn an_outage_of_the_provider_uses_up_no_attempt() {
    // Listing, header read and action all fail: the user's work waits as it is until the provider answers again,
    // however long that takes. Before P20.06 it was not tried at all while the sync failed.
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    drop(synced(&pool, &env, &now, 1).await);
    let send = immediate_send(&pool, &env, 1, T0).await;
    let m = message_id(&db, 1).await;
    let act = uuid(0xa603);
    let job = record_action(&pool, act, "set_read", &[m], Some(true), T0).await;
    env.list_down.store(true, Ordering::SeqCst);
    // More rounds than a send or an action has attempts.
    for round in 1..=10 {
        let at = T0 + round * 700_000;
        now.store(at, Ordering::SeqCst);
        for op in [Op::Apply, Op::Fetch] {
            env.fake.script(
                &account(),
                op,
                ScriptedFailure::new(ProviderErrorKind::Transient),
            );
        }
        let lease = claim(&pool, "worker-a", at).await;
        let mut w = account_worker(
            &pool,
            "worker-a",
            lease,
            &env,
            CountingBodies::default(),
            clock(&now),
        );
        assert_eq!(
            w.start().await.unwrap_err(),
            WorkerError::Provider(ProviderErrorKind::Transient)
        );
        assert_eq!(env.fake.pending_failures(&account()), 0, "both were tried");
    }
    assert_eq!(send_row(&db, send).await, ("pending_undo".to_owned(), 0));
    assert_eq!(op_state(&db, act).await.0, "pending");
    assert_eq!(job_row(&db, job).await.0, "ready");

    env.list_down.store(false, Ordering::SeqCst);
    let at = T0 + 8_000_000;
    now.store(at, Ordering::SeqCst);
    let lease = claim(&pool, "worker-a", at).await;
    let mut w = account_worker(
        &pool,
        "worker-a",
        lease,
        &env,
        CountingBodies::default(),
        clock(&now),
    );
    w.start().await.unwrap();
    w.cycle().await.unwrap();
    assert_eq!(send_row(&db, send).await, ("accepted".to_owned(), 1));
    assert_eq!(op_state(&db, act).await.0, "applied");
}

/// Lets the next snapshot call wait until the returned notifier releases it.
fn hold_next_snapshot(env: &Env) -> Arc<Notify> {
    let release = Arc::new(Notify::new());
    let held = release.clone();
    *env.on_bootstrap.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move { held.notified().await })
    }));
    release
}

#[tokio::test]
async fn user_work_leaves_during_one_long_listing() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced_with(&pool, &env, &now, 5, quick()).await;
    immediate_send(&pool, &env, 1, T0).await;
    let m = message_id(&db, 1).await;
    let op = uuid(0xa604);
    env.fake.invalidate_cursors(&account());
    let release = hold_next_snapshot(&env);
    w.hint();
    env.calls.take();
    let user = async {
        eventually("the listing runs", || async {
            env.on_bootstrap.lock().unwrap().is_none()
        })
        .await;
        record_action(&pool, op, "trash", &[m], None, T0).await;
        now.store(T0 + 11_000, Ordering::SeqCst);
        eventually("the send leaves", || async {
            env.fake.sent_count(&account()) == 1
        })
        .await;
        let db = &db;
        eventually("the action is applied", || async move {
            op_state(db, op).await.0 == "applied"
        })
        .await;
        let calls = env.calls.take();
        assert_eq!(calls[..3], ["list", "changes", "bootstrap"]);
        assert_eq!(calls.len(), 5, "one submission, one action: {calls:?}");
        release.notify_one();
    };
    let (report, ()) = tokio::join!(w.cycle(), user);
    let report = report.unwrap();
    assert!(report.delta.expect("delta ran").caught_up);
    assert_eq!((report.submitted.len(), report.actions.len()), (1, 1));
    // The message trashed meanwhile is in the trash only, and still there once.
    assert_eq!(locations(&db, 1).await, [env.folder("trash").to_string()]);
}

#[tokio::test]
async fn a_lease_lost_during_one_long_listing_stops_both_sides() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced_with(&pool, &env, &now, 5, quick()).await;
    for n in 1..=2 {
        immediate_send(&pool, &env, n, T0).await;
    }
    env.fake.invalidate_cursors(&account());
    // The listing never answers. Another worker takes the account while the first of two due sends is submitted: that
    // submission ends normally, the second never starts and the listing is given up.
    let _held = hold_next_snapshot(&env);
    let (pool_b, now_b) = (pool.clone(), now.clone());
    *env.on_submit.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move {
            now_b.store(T0 + 601_000, Ordering::SeqCst);
            claim(&pool_b, "worker-b", T0 + 601_000).await;
        })
    }));
    w.hint();
    env.calls.take();
    let due = async {
        eventually("the listing runs", || async {
            env.on_bootstrap.lock().unwrap().is_none()
        })
        .await;
        now.store(T0 + 11_000, Ordering::SeqCst);
    };
    let (report, ()) = tokio::join!(w.cycle(), due);
    assert_eq!(report.unwrap_err(), WorkerError::LeaseLost);
    assert_eq!(env.calls.take(), ["list", "changes", "bootstrap", "submit"]);
    assert_eq!(env.fake.sent_count(&account()), 1);
}

// ---------------------------------------------------------------- P20.13: connection state

async fn state(db: &PgPool) -> String {
    sqlx::query_scalar("SELECT connection_state FROM mailbox_accounts WHERE id = $1::uuid")
        .bind(ACCT_A)
        .fetch_one(db)
        .await
        .unwrap()
}

async fn set_state(db: &PgPool, to: &str) {
    sqlx::query("UPDATE mailbox_accounts SET connection_state = $2 WHERE id = $1::uuid")
        .bind(ACCT_A)
        .bind(to)
        .execute(db)
        .await
        .unwrap();
}

/// The announced states: the `account.updated` changes, whose payload is the code and nothing else.
async fn announced(db: &PgPool) -> Vec<String> {
    let rows: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT entity_id::text, safe_payload::text, entity_revision FROM change_log
          WHERE kind = 'account.updated' ORDER BY seq",
    )
    .fetch_all(db)
    .await
    .unwrap();
    let mut last = 1;
    rows.into_iter()
        .map(|(entity, payload, revision)| {
            assert_eq!(entity, ACCT_A);
            assert!(revision > last, "the client applies only a newer revision");
            last = revision;
            payload
                .strip_prefix("{\"connection_state\": \"")
                .and_then(|p| p.strip_suffix("\"}"))
                .unwrap_or_else(|| panic!("only the code: {payload}"))
                .to_owned()
        })
        .collect()
}

/// An organization with a webhook endpoint, so that webhook events are written.
async fn webhook_endpoint(db: &PgPool) {
    db.execute(AssertSqlSafe(format!(
        "INSERT INTO webhook_endpoints (id, organization_id, membership_id, url_enc, secret_ref, filters, enabled)
         VALUES ('01900000-0000-7000-8000-0000000000e1', '{ORG_A}', '{MEMBER_A}',
                 decode('01' || repeat('ab', 48), 'hex'), 'derived:v1', '{{}}', true)"
    )))
    .await
    .expect("endpoint");
}

async fn webhooks(db: &PgPool) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT data::text FROM webhook_events WHERE event_type = 'account.sync_state_changed' ORDER BY sequence",
    )
    .fetch_all(db)
    .await
    .unwrap()
}

/// Claims the account for `process` and drives it to its end (nobody shuts it down).
async fn drive_once(process: &Process<CountingBodies>) -> Ended {
    let lease = process.claim().await.unwrap().pop().expect("claimable");
    let (_stop, stopped) = watch::channel(false);
    tokio::time::timeout(Duration::from_secs(20), process.drive(lease, stopped))
        .await
        .expect("the task ends")
}

/// A process whose failed account is tried again at once.
fn impatient(pool: &PgPool, env: &Env, now: &Arc<AtomicI64>) -> Arc<Process<CountingBodies>> {
    process_with(
        pool,
        "worker-a",
        env,
        now,
        CountingBodies::default(),
        Duration::from_millis(1),
    )
}

async fn give_back(pool: &PgPool, w: AccountWorker<TestAdapter, CountingBodies>) {
    let leases = connection_manager::lease::LeaseManager::new(pool.clone(), "worker-a").unwrap();
    leases.release(w.lease()).await.unwrap();
}

#[tokio::test]
async fn a_successful_sync_says_connected_once_and_user_work_alone_says_nothing() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    webhook_endpoint(&db).await;
    set_state(&db, "pending").await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    // Waits for a notice until the end of the poll interval: no further delta by itself.
    let config = WorkerConfig {
        poll: Duration::from_secs(3_600),
        heartbeat: Duration::from_millis(5),
        account: quick(),
        ..WorkerConfig::default()
    };
    let connector = TestConnector {
        env: env.clone(),
        revoked: AtomicBool::new(false),
    };
    let a = Arc::new(
        Worker::new(
            pool.clone(),
            "worker-a",
            connector,
            CountingBodies::default(),
            roots(),
            config,
            clock(&now),
        )
        .unwrap(),
    );
    let lease = a.claim().await.unwrap().pop().expect("lease");
    let (stop, stopped) = watch::channel(false);
    let driven = tokio::spawn({
        let a = a.clone();
        async move { a.drive(lease, stopped).await }
    });
    eventually("the first sync says connected", || async {
        state(&db).await == "connected"
    })
    .await;
    assert_eq!(announced(&db).await, ["connected"]);
    assert_eq!(webhooks(&db).await, ["{\"state\": \"connected\"}"]);
    // P21.06: after that first sync the worker also learned how large a message the server takes.
    eventually("the announced message limit is stored", || async {
        sqlx::query_scalar::<_, Option<i64>>(
            "SELECT (capabilities->>'message_bytes')::int8 FROM mailbox_accounts WHERE id = $1::uuid",
        )
        .bind(ACCT_A)
        .fetch_one(&db)
        .await
        .unwrap()
            == Some(35_000_000)
    })
    .await;

    // Only user work: a send that falls due during the wait proves nothing about the sync.
    set_state(&db, "pending").await;
    immediate_send(&pool, &env, 1, T0 - 11_000).await;
    eventually("the due send leaves", || async {
        env.fake.sent_count(&account()) == 1
    })
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(state(&db).await, "pending");
    set_state(&db, "connected").await;

    // Further syncs of a connected account change nothing.
    for _ in 0..3 {
        let waits = env.calls.waits.load(Ordering::SeqCst);
        env.notice.notify_one();
        eventually("another cycle ran", || async {
            env.calls.waits.load(Ordering::SeqCst) > waits
        })
        .await;
    }
    assert_eq!(announced(&db).await, ["connected"]);
    stop.send(true).unwrap();
    assert_eq!(driven.await.unwrap(), Ended::Shutdown);
}

#[tokio::test]
async fn a_refused_password_costs_one_login_and_no_attempt_of_the_waiting_work() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    webhook_endpoint(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let w = synced(&pool, &env, &now, 2).await;
    let m = message_id(&db, 1).await;
    let job = record_action(&pool, uuid(0xa610), "set_read", &[m], Some(true), T0).await;
    let newer = record_action(&pool, uuid(0xa611), "set_flagged", &[m], Some(true), T0).await;
    let due = [
        immediate_send(&pool, &env, 1, T0).await,
        immediate_send(&pool, &env, 2, T0).await,
    ];
    let later = scheduled_send(&pool, &env, 3, T0 + 3_600_000).await;
    now.store(T0 + 11_000, Ordering::SeqCst);

    env.password.refuse(true);
    give_back(&pool, w).await;
    let a = impatient(&pool, &env, &now);
    assert_eq!(drive_once(&a).await, Ended::SignInRefused);
    assert_eq!(env.password.logins(), 1);
    assert_eq!(state(&db).await, "auth_required");
    assert_eq!(announced(&db).await, ["auth_required"]);
    assert_eq!(webhooks(&db).await, ["{\"state\": \"auth_required\"}"]);
    assert_eq!(lease_row(&db).await.0, None, "the lease is released");
    assert!(a.claim().await.unwrap().is_empty(), "nobody tries again");

    // The waiting work is as it was, the scheduled send too; the new password lets it go on.
    for op in due {
        assert_eq!(send_row(&db, op).await, ("pending_undo".to_owned(), 0));
    }
    assert_eq!(
        send_row(&db, later.operation).await,
        ("scheduled".to_owned(), 0)
    );
    for job in [job, newer] {
        assert_eq!(job_attempts(&db, job).await, ("ready".to_owned(), 0));
    }
    env.password.refuse(false);
    set_state(&db, "pending").await;
    let lease = claim(&pool, "worker-a", T0 + 11_000).await;
    let mut w = account_worker(
        &pool,
        "worker-a",
        lease,
        &env,
        CountingBodies::default(),
        clock(&now),
    );
    w.start().await.unwrap();
    let report = w.cycle().await.unwrap();
    assert_eq!(
        report.actions,
        [ActionResult::Applied, ActionResult::Applied]
    );
    assert_eq!(env.fake.sent_count(&account()), 2);
}

async fn job_attempts(db: &PgPool, id: Uuid) -> (String, i32) {
    sqlx::query_as("SELECT status, attempts FROM jobs WHERE id = $1::uuid")
        .bind(id.to_string())
        .fetch_one(db)
        .await
        .unwrap()
}

/// Whatever meets the refusal first (an action, the Sent check, the submission, the wait for a notice) reports it.
#[tokio::test]
async fn user_work_and_the_wait_report_a_refused_password_at_once() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().with_sent();
    let refused = WorkerError::Provider(ProviderErrorKind::Unauthorized);
    let mut w = synced(&pool, &env, &now, 2).await;
    let m = message_id(&db, 1).await;
    let act = uuid(0xa620);
    let job = record_action(&pool, act, "set_read", &[m], Some(true), T0).await;
    let send = immediate_send(&pool, &env, 1, T0).await;
    now.store(T0 + 11_000, Ordering::SeqCst);

    env.password.refuse(true);
    assert_eq!(w.cycle().await.unwrap_err(), refused, "the action");
    assert_eq!(env.password.logins(), 1);
    assert_eq!(job_attempts(&db, job).await, ("ready".to_owned(), 0));
    assert_eq!(op_state(&db, act).await.0, "pending");
    env.password.refuse(false);
    assert_eq!(w.run_actions().await.unwrap(), [ActionResult::Applied]);

    env.password.refuse(true);
    assert_eq!(w.run_sends().await.unwrap_err(), refused, "the Sent check");
    assert_eq!(env.password.logins(), 1);
    assert_eq!(send_row(&db, send).await, ("pending_undo".to_owned(), 0));

    // The password is withdrawn between the check and the submission.
    env.password.refuse(false);
    let password = env.password.clone();
    *env.on_submit.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move { password.refuse(true) })
    }));
    assert_eq!(w.run_sends().await.unwrap_err(), refused, "the submission");
    assert_eq!(env.password.logins(), 1);
    assert_eq!(send_row(&db, send).await, ("retry_wait".to_owned(), 0));
    assert_eq!(env.fake.sent_count(&account()), 0);

    env.password.refuse(true);
    let waited = w
        .wait(
            Duration::from_secs(3_600),
            std::future::pending(),
            &mut CycleReport::default(),
        )
        .await;
    assert_eq!(waited.unwrap_err(), refused, "the wait for a notice");
    assert_eq!(env.password.logins(), 1);

    // Nothing was charged, so the send leaves at once with the new password.
    env.password.refuse(false);
    assert_eq!(w.run_sends().await.unwrap().len(), 1);
    assert_eq!(send_row(&db, send).await, ("accepted".to_owned(), 1));
}

/// A refusal that user work meets during the pause after another failure ends the account too.
#[tokio::test]
async fn a_password_refused_during_the_pause_stops_the_account() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let w = synced(&pool, &env, &now, 1).await;
    give_back(&pool, w).await;
    immediate_send(&pool, &env, 1, T0).await;
    env.list_down.store(true, Ordering::SeqCst);
    let a = process_with(
        &pool,
        "worker-a",
        &env,
        &now,
        CountingBodies::default(),
        Duration::from_secs(3_600),
    );
    let lease = a.claim().await.unwrap().pop().expect("lease");
    let (_stop, stopped) = watch::channel(false);
    let driven = tokio::spawn({
        let a = a.clone();
        async move { a.drive(lease, stopped).await }
    });
    eventually("the listing failed", || async {
        env.calls.log.lock().unwrap().contains(&"list")
    })
    .await;
    env.password.refuse(true);
    now.store(T0 + 11_000, Ordering::SeqCst);
    let ended = tokio::time::timeout(Duration::from_secs(20), driven).await;
    assert_eq!(ended.expect("ends").unwrap(), Ended::SignInRefused);
    assert_eq!(env.password.logins(), 1);
    assert_eq!(state(&db).await, "auth_required");
}

#[tokio::test]
async fn a_refusal_by_the_submission_server_alone_leaves_the_account_as_it_is() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let mut w = synced(&pool, &env, &now, 1).await;
    let send = immediate_send(&pool, &env, 1, T0).await;
    env.fake.script(
        &account(),
        Op::Submit,
        ScriptedFailure::new(ProviderErrorKind::Unauthorized).from_submission(),
    );
    now.store(T0 + 11_000, Ordering::SeqCst);
    w.hint();
    w.cycle().await.expect("the sync goes on");
    assert_eq!(send_row(&db, send).await, ("retry_wait".to_owned(), 1));
    assert_eq!(state(&db).await, "connected");
    assert!(announced(&db).await.is_empty());
}

#[tokio::test]
async fn two_provider_failures_in_a_row_say_degraded_and_a_success_says_connected() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    give_back(&pool, synced(&pool, &env, &now, 1).await).await;
    let a = impatient(&pool, &env, &now);
    let failed = |kind| Ended::Failed(WorkerError::Provider(kind));
    let throttled = ProviderError::new(ProviderErrorKind::RateLimited);

    env.list_down.store(true, Ordering::SeqCst);
    assert_eq!(drive_once(&a).await, failed(ProviderErrorKind::Transient));
    assert_eq!(state(&db).await, "connected", "one failure says nothing");
    // Throttled while connecting (JMAP opens its session there).
    *env.connect_fails.lock().unwrap() = Some(ConnectError::Unavailable(throttled));
    assert_eq!(drive_once(&a).await, failed(ProviderErrorKind::RateLimited));
    assert_eq!(state(&db).await, "degraded");
    *env.connect_fails.lock().unwrap() = None;
    assert_eq!(drive_once(&a).await, failed(ProviderErrorKind::Transient));
    assert_eq!(
        announced(&db).await,
        ["degraded"],
        "said once, still retried"
    );

    // The provider answers again; the count starts from zero afterwards.
    env.list_down.store(false, Ordering::SeqCst);
    let lease = a.claim().await.unwrap().pop().expect("still claimed");
    let (stop, stopped) = watch::channel(false);
    let driven = tokio::spawn({
        let a = a.clone();
        async move { a.drive(lease, stopped).await }
    });
    eventually("the sync says connected", || async {
        state(&db).await == "connected"
    })
    .await;
    stop.send(true).unwrap();
    assert_eq!(driven.await.unwrap(), Ended::Shutdown);
    env.list_down.store(true, Ordering::SeqCst);
    drive_once(&a).await;
    assert_eq!(announced(&db).await, ["degraded", "connected"]);
}

/// Until the second failure the app still says "Up to date" (P23.06). A server that refuses the connection is found out
/// after the waits below; the live step 7 allows 10 s (`NOTICED_WITHIN` in `apps/client/e2e/live.spec.ts`).
#[test]
fn a_stopped_provider_is_found_out_within_seconds() {
    let c = WorkerConfig::default();
    for after_loss in [
        provider_imap::adapter::AFTER_LOSS,
        provider_jmap::adapter::AFTER_LOSS,
    ] {
        let waits = after_loss + c.first_retry_after + c.claim_every;
        assert!(waits <= Duration::from_secs(7), "{waits:?}");
    }
}

#[tokio::test]
async fn a_first_failure_is_checked_again_soon_and_the_next_ones_wait_their_time() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    give_back(&pool, synced(&pool, &env, &now, 1).await).await;
    env.list_down.store(true, Ordering::SeqCst);
    // The pause after a failure is longer than this test waits for anything.
    let retry_after = Duration::from_secs(3_600);
    let a = process_with(
        &pool,
        "worker-a",
        &env,
        &now,
        CountingBodies::default(),
        retry_after,
    );
    let (stop, stopped) = watch::channel(false);
    let run = tokio::spawn(async move { a.run(stopped).await });
    eventually("the outage is said", || async {
        state(&db).await == "degraded"
    })
    .await;
    let lists = || {
        let log = env.calls.log.lock().unwrap();
        log.iter().filter(|c| **c == "list").count()
    };
    let asked = lists();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(lists(), asked, "no hammering after that");
    stop.send(true).unwrap();
    run.await.unwrap().unwrap();
}

#[tokio::test]
async fn a_vault_failure_says_nothing_and_a_refusal_while_connecting_stops_the_account() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    give_back(&pool, synced(&pool, &env, &now, 1).await).await;
    let a = impatient(&pool, &env, &now);
    let vault = ProviderError::new(ProviderErrorKind::Transient)
        .from_source(provider_core::ErrorSource::Vault);
    *env.connect_fails.lock().unwrap() = Some(ConnectError::Unavailable(vault));
    for _ in 0..5 {
        assert_eq!(drive_once(&a).await, Ended::Failed(WorkerError::Vault));
    }
    assert_eq!(state(&db).await, "connected");
    assert!(announced(&db).await.is_empty());

    // JMAP signs in while connecting.
    let refused = ProviderError::new(ProviderErrorKind::Unauthorized);
    *env.connect_fails.lock().unwrap() = Some(ConnectError::Unavailable(refused));
    assert_eq!(drive_once(&a).await, Ended::SignInRefused);
    assert_eq!(announced(&db).await, ["auth_required"]);
    assert!(a.claim().await.unwrap().is_empty());
}

/// An OAuth grant withdrawn in mid-life is found by the next sign-in, not by the connector: the scheduled sends are
/// cancelled all the same.
#[tokio::test]
async fn a_grant_withdrawn_in_mid_life_cancels_the_scheduled_sends() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    give_back(&pool, synced(&pool, &env, &now, 1).await).await;
    let send = scheduled_send(&pool, &env, 1, T0 + 3_600_000).await;
    env.password.withdrawn.store(true, Ordering::SeqCst);
    env.password.refuse(true);
    let a = impatient(&pool, &env, &now);
    assert_eq!(drive_once(&a).await, Ended::Revoked);
    assert_eq!(send_row(&db, send.operation).await.0, "cancelled");
    assert_eq!(announced(&db).await, ["auth_required"]);
}

#[tokio::test]
async fn a_worker_that_lost_the_lease_writes_no_state() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let (db_h, password) = (db.clone(), env.password.clone());
    *env.on_bootstrap.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move {
            db_h.execute("UPDATE connection_leases SET lease_epoch = lease_epoch + 1")
                .await
                .unwrap();
            password.refuse(true);
        })
    }));
    let a = impatient(&pool, &env, &now);
    assert_eq!(drive_once(&a).await, Ended::LeaseLost);
    assert_eq!(state(&db).await, "connected");
    assert!(announced(&db).await.is_empty());
}

/// Three envelope reads at a time through the API process's provider port; how many succeeded.
async fn envelopes(port: &worker::routing::ConnectedAccounts<CountingConnector>) -> usize {
    let refs = [ProviderRef::new(account(), key(1))];
    let (a, b, c) = tokio::join!(
        port.fetch_headers(&refs),
        port.fetch_headers(&refs),
        port.fetch_headers(&refs),
    );
    [a, b, c]
        .into_iter()
        .filter(|r| match r {
            Ok(_) => true,
            Err(e) => {
                assert_eq!(e.kind(), ProviderErrorKind::Unauthorized);
                false
            }
        })
        .count()
}

/// P20.13a: the API process does not present a refused password either.
#[tokio::test(flavor = "multi_thread")]
async fn the_api_provider_port_never_repeats_a_refused_sign_in() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    synced(&pool, &env, &now, 1).await;
    let connects = Arc::new(AtomicU64::new(0));
    let connector = || CountingConnector {
        env: env.clone(),
        connects: connects.clone(),
        revoked: AtomicBool::new(false),
    };
    let count = || connects.swap(0, Ordering::SeqCst);
    let port = worker::routing::ConnectedAccounts::new(connector(), pool.clone());

    set_state(&db, "auth_required").await;
    assert_eq!(envelopes(&port).await, 0);
    assert_eq!(count(), 0, "no network call at all");

    // The worker has not noticed yet: this process meets the refusal first.
    set_state(&db, "connected").await;
    env.password.refuse(true);
    assert_eq!(envelopes(&port).await + envelopes(&port).await, 0);
    assert_eq!((count(), env.password.logins()), (1, 1));

    // Renewed: the state moved, so the new password is tried at once.
    env.password.refuse(false);
    set_state(&db, "auth_required").await;
    set_state(&db, "pending").await;
    assert_eq!(envelopes(&port).await, 3);
    assert_eq!(count(), 1);

    // An account that was open during the renewal is opened again with the new credential.
    set_state(&db, "auth_required").await;
    set_state(&db, "pending").await;
    assert_eq!(envelopes(&port).await, 3);
    assert_eq!(count(), 1);

    // Withdrawn while the account is open.
    env.password.refuse(true);
    assert_eq!(envelopes(&port).await, 0);
    assert_eq!(envelopes(&port).await, 0);
    assert_eq!(count(), 0);

    // Without a change of state the pause ends by itself.
    let port = worker::routing::ConnectedAccounts::new(connector(), pool)
        .with_refusal_pause(Duration::ZERO);
    let refs = [ProviderRef::new(account(), key(1))];
    assert!(port.fetch_headers(&refs).await.is_err());
    env.password.refuse(false);
    assert!(port.fetch_headers(&refs).await.is_ok());
}

/// P20.31: a session the provider closed while it was idle does not fail the user's next call. Expected: a call that may
/// be repeated is repeated once, on a new session, and only when a reused one was lost; a draft save and a move (P20 review
/// r1) are not repeated, the session is checked before them, so there is one copy; a submission is never repeated.
#[tokio::test(flavor = "multi_thread")]
async fn the_api_provider_port_survives_a_session_closed_while_idle() {
    use provider_core::fake::{Op, ScriptedFailure};
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    synced(&pool, &env, &now, 1).await;
    let connects = Arc::new(AtomicU64::new(0));
    let port = worker::routing::ConnectedAccounts::new(
        CountingConnector {
            env: env.clone(),
            connects: connects.clone(),
            revoked: AtomicBool::new(false),
        },
        pool,
    );
    let count = || connects.swap(0, Ordering::SeqCst);
    let a = account();
    let refs = [ProviderRef::new(a, key(1))];
    let lose = |op: Op, times: usize| {
        for _ in 0..times {
            let lost = ScriptedFailure::connection_lost("imap_connection_closed");
            env.fake.script(&a, op, lost);
        }
    };
    let draft = DraftMessage::new(b"Subject: d\r\n\r\nx\r\n".to_vec());

    // The first session is lost at once: it was not idle, so the call fails.
    lose(Op::FetchHeaders, 1);
    let e = port.fetch_headers(&refs).await.unwrap_err();
    assert_eq!(e.code(), "imap_connection_closed");
    assert_eq!(count(), 1);

    // A reused one: the same call is answered, by one new session.
    port.fetch_headers(&refs).await.expect("opened");
    assert_eq!(count(), 1);
    lose(Op::FetchHeaders, 1);
    assert!(port.fetch_headers(&refs).await.expect("repeated")[0].is_some());
    assert_eq!(count(), 1);
    lose(Op::Fetch, 1);
    port.fetch_message(&refs[0], FetchFields::Full)
        .await
        .expect("repeated");
    lose(Op::Apply, 1);
    let op = OperationId::from_uuid(uuid(0x31));
    let read = ProviderCommand::new(
        op,
        refs[0].clone(),
        provider_core::ProviderAction::SetSeen(true),
    );
    port.apply(&read).await.expect("repeated");
    assert_eq!(count(), 2);

    // Lost again on the new session: once is enough.
    lose(Op::FetchHeaders, 3);
    assert!(
        port.fetch_headers(&refs)
            .await
            .unwrap_err()
            .connection_lost()
    );
    assert_eq!((count(), env.fake.pending_failures(&a)), (1, 1));
    assert!(port.fetch_headers(&refs).await.is_err());
    assert_eq!((count(), env.fake.pending_failures(&a)), (1, 0));

    // A failure the provider answered with is not repeated.
    port.fetch_headers(&refs).await.expect("opened");
    count();
    let busy = ScriptedFailure::new(ProviderErrorKind::Transient);
    env.fake.script(&a, Op::FetchHeaders, busy);
    assert!(port.fetch_headers(&refs).await.is_err());
    assert_eq!(count(), 0);

    // A draft save: the check meets the lost session, the save runs once on the new one.
    port.fetch_headers(&refs).await.expect("opened");
    count();
    let drafts = env.fake.draft_count(&a);
    env.lost.next(1);
    port.save_draft(&a, &draft, None).await.expect("saved");
    assert_eq!((count(), env.fake.draft_count(&a)), (1, drafts + 1));
    // Lost during the save: the copy may be there, so only the client repeats it, with its own key.
    let saves = env.fake.calls(&a, Op::SaveDraft);
    lose(Op::SaveDraft, 1);
    assert!(port.save_draft(&a, &draft, None).await.is_err());
    assert_eq!(env.fake.calls(&a, Op::SaveDraft), saves + 1);
    // A session that was just opened needs no check.
    env.calls.take();
    port.save_draft(&a, &draft, None).await.expect("saved");
    assert!(!env.calls.take().contains(&"check"));

    // A move, a delete and an archive (P20 review r1): without MOVE the provider copies first, so one that is lost
    // between the copy and the removal would leave a second copy when repeated.
    use provider_core::ProviderAction;
    let archive = ProviderAction::Archive;
    let to = ProviderAction::Move {
        to: env.folder("trash"),
    };
    for action in [ProviderAction::Trash, to, archive] {
        let command = ProviderCommand::new(op, refs[0].clone(), action);
        port.fetch_headers(&refs).await.expect("opened");
        let applied = env.fake.calls(&a, Op::Apply);
        lose(Op::Apply, 1);
        let e = port.apply(&command).await.expect_err("not repeated");
        assert!(e.connection_lost(), "{action:?}");
        assert_eq!(env.fake.calls(&a, Op::Apply), applied + 1, "{action:?}");
    }
    // Lost while idle: the check meets it and the delete runs once on the new session.
    let draft_key = port.save_draft(&a, &draft, None).await.expect("saved");
    count();
    let applied = env.fake.calls(&a, Op::Apply);
    env.lost.next(1);
    let copy = ProviderRef::new(a, draft_key);
    port.apply(&ProviderCommand::new(op, copy, ProviderAction::Trash))
        .await
        .expect("deleted");
    assert_eq!((count(), env.fake.calls(&a, Op::Apply)), (1, applied + 1));

    // The folder list a changed map asks for first meets the lost session.
    count();
    db.execute("UPDATE folders SET deleted_at = now() WHERE provider_id = 'trash'")
        .await
        .expect("folder gone");
    env.lost.next(1);
    port.fetch_headers(&refs).await.expect("listed again");
    assert_eq!(count(), 1);

    // A submission is never repeated.
    let submissions = env.fake.calls(&a, Op::Submit);
    lose(Op::Submit, 1);
    let gone = ProviderDraftRef::new(a, key(1));
    assert!(port.submit(&gone, op).await.unwrap_err().connection_lost());
    assert_eq!(env.fake.calls(&a, Op::Submit), submissions + 1);
}

/// P23.17: an open account in use stays open: its time counts from the last call that was answered, so the user's next
/// call does not pay for a new sign-in every few minutes. Unused, it is opened again.
#[tokio::test(flavor = "multi_thread")]
async fn an_account_in_use_stays_open() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    synced(&pool, &env, &now, 1).await;
    let connects = Arc::new(AtomicU64::new(0));
    let port = worker::routing::ConnectedAccounts::new(
        CountingConnector {
            env: env.clone(),
            connects: connects.clone(),
            revoked: AtomicBool::new(false),
        },
        pool,
    )
    .with_open_ttl(Duration::from_millis(1_500));
    let refs = [ProviderRef::new(account(), key(1))];
    for _ in 0..4 {
        port.fetch_headers(&refs).await.expect("answered");
        tokio::time::sleep(Duration::from_millis(600)).await;
    }
    assert_eq!(connects.load(Ordering::SeqCst), 1, "2.4 s in use");
    tokio::time::sleep(Duration::from_millis(1_600)).await;
    port.fetch_headers(&refs).await.expect("answered");
    assert_eq!(connects.load(Ordering::SeqCst), 2, "unused for 1.6 s");
}

/// P23.17: the provider does not answer one command, without an error (seen on Gmail: about 50 s). Expected: a header read
/// is asked once more on a new connection and answered by it; so is an account that is being opened; the same account
/// gets a second connection at most once a minute, then the read waits; a read that is only slow is still used.
#[tokio::test(flavor = "multi_thread")]
async fn a_stalled_connection_does_not_hold_back_new_mail() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    synced(&pool, &env, &now, 1).await;
    let connects = Arc::new(AtomicU64::new(0));
    let port = || {
        connects.store(0, Ordering::SeqCst);
        worker::routing::ConnectedAccounts::new(
            CountingConnector {
                env: env.clone(),
                connects: connects.clone(),
                revoked: AtomicBool::new(false),
            },
            pool.clone(),
        )
        .with_patience(Duration::from_millis(300))
    };
    let stall = |hook: &Arc<Mutex<Option<SubmitHook>>>, millis: u64| {
        *hook.lock().unwrap() = Some(Box::new(move || {
            Box::pin(tokio::time::sleep(Duration::from_millis(millis)))
        }));
    };
    let refs = [ProviderRef::new(account(), key(1))];
    let soon = Duration::from_secs(5);
    let forever = 60_000;

    // The read itself stalls, on an open connection.
    let a = port();
    a.fetch_headers(&refs).await.expect("opened");
    stall(&env.on_headers, forever);
    let r = tokio::time::timeout(soon, a.fetch_headers(&refs)).await;
    assert!(r.expect("in time").expect("answered")[0].is_some());
    assert_eq!(connects.load(Ordering::SeqCst), 2);
    // Again within the minute: no third connection, the read waits for its answer.
    stall(&env.on_headers, 900);
    a.fetch_headers(&refs).await.expect("answered late");
    assert_eq!(connects.load(Ordering::SeqCst), 2);

    // Two reads behind the same stalled connection (two devices ask for the same new mail): both go on with the one new
    // connection.
    let two = port();
    two.fetch_headers(&refs).await.expect("opened");
    let stalls = Arc::new(AtomicU64::new(2));
    fn stall_again(hook: Arc<Mutex<Option<SubmitHook>>>, left: Arc<AtomicU64>) {
        let next = hook.clone();
        *hook.lock().unwrap() = Some(Box::new(move || {
            if left.fetch_sub(1, Ordering::SeqCst) > 1 {
                stall_again(next, left);
            }
            Box::pin(tokio::time::sleep(Duration::from_secs(60)))
        }));
    }
    stall_again(env.on_headers.clone(), stalls.clone());
    let late = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        two.fetch_headers(&refs).await
    };
    let both = async { tokio::join!(two.fetch_headers(&refs), late) };
    let (x, y) = tokio::time::timeout(soon, both).await.expect("in time");
    assert!(x.expect("the first")[0].is_some() && y.expect("the second")[0].is_some());
    assert_eq!(stalls.load(Ordering::SeqCst), 0);
    assert_eq!(connects.load(Ordering::SeqCst), 2);

    // Slow only: it answers while the new connection is still being opened, and is kept.
    let slow = port();
    slow.fetch_headers(&refs).await.expect("opened");
    stall(&env.on_headers, 500);
    stall(&env.on_list, forever);
    slow.fetch_headers(&refs).await.expect("answered late");
    slow.fetch_headers(&refs).await.expect("answered");
    assert_eq!(connects.load(Ordering::SeqCst), 2, "no third sign-in");

    // Opening takes most of the patience: the read that follows has its own.
    let fresh = port();
    stall(&env.on_list, 200);
    stall(&env.on_headers, 200);
    fresh.fetch_headers(&refs).await.expect("answered");
    assert_eq!(connects.load(Ordering::SeqCst), 1);

    // Opening the account stalls.
    let b = port();
    stall(&env.on_list, forever);
    let r = tokio::time::timeout(soon, b.fetch_headers(&refs)).await;
    assert!(r.expect("in time").expect("answered")[0].is_some());
    assert_eq!(connects.load(Ordering::SeqCst), 2);

    // Slow, but the new connection fails: the first answer counts.
    let c = port();
    c.fetch_headers(&refs).await.expect("opened");
    stall(&env.on_headers, 1_200);
    env.list_down.store(true, Ordering::SeqCst);
    let r = tokio::time::timeout(soon, c.fetch_headers(&refs)).await;
    assert!(r.expect("in time").expect("the slow answer")[0].is_some());
    env.list_down.store(false, Ordering::SeqCst);
    c.fetch_headers(&refs)
        .await
        .expect("the slow connection stays");
    assert_eq!(connects.load(Ordering::SeqCst), 2);
}

/// P22.45: a read given up in the middle of a command is finished, so its connection serves the next call; one that is not
/// on the connection ends at once; one that takes too long is cut.
#[tokio::test(flavor = "multi_thread")]
async fn a_read_given_up_halfway_is_finished_and_costs_no_connection() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    synced(&pool, &env, &now, 1).await;
    let connects = Arc::new(AtomicU64::new(0));
    let port = Arc::new(worker::routing::ConnectedAccounts::new(
        CountingConnector {
            env: env.clone(),
            connects: connects.clone(),
            revoked: AtomicBool::new(false),
        },
        pool,
    ));
    let message = ProviderRef::new(account(), key(1));
    let read = |port: &Arc<worker::routing::ConnectedAccounts<CountingConnector>>| {
        let (port, message) = (port.clone(), message.clone());
        async move { port.fetch_message(&message, FetchFields::Full).await }
    };
    read(&port).await.expect("an open connection");

    /// Says when it is dropped, and whether the read had come to its end.
    struct Fate(tokio::sync::mpsc::UnboundedSender<bool>, bool);
    impl Drop for Fate {
        fn drop(&mut self) {
            let _ = self.0.send(self.1);
        }
    }
    let (fates, mut fate) = tokio::sync::mpsc::unbounded_channel();
    let give_up = async |commanding: bool, answer: Arc<Notify>| {
        env.commanding.store(commanding, Ordering::SeqCst);
        let begun = Arc::new(Notify::new());
        let (b, fates) = (begun.clone(), fates.clone());
        *env.on_fetch.lock().unwrap() = Some(Box::new(move || {
            Box::pin(async move {
                let mut fate = Fate(fates, false);
                b.notify_one();
                answer.notified().await;
                fate.1 = true;
            })
        }));
        let call = tokio::spawn(read(&port));
        begun.notified().await;
        call.abort();
        assert!(call.await.unwrap_err().is_cancelled());
    };
    let soon = Duration::from_secs(2);

    let answer = Arc::new(Notify::new());
    give_up(true, answer.clone()).await;
    assert!(
        tokio::time::timeout(Duration::from_millis(100), fate.recv())
            .await
            .is_err(),
        "it goes on without its caller"
    );
    answer.notify_one();
    let ended = tokio::time::timeout(soon, fate.recv()).await;
    assert_eq!(ended.expect("ended"), Some(true));

    // Waiting for its turn: nothing to save, nothing left running.
    give_up(false, Arc::default()).await;
    let ended = tokio::time::timeout(soon, fate.recv()).await;
    assert_eq!(ended.expect("ended"), Some(false));

    // A server that does not answer.
    let started = std::time::Instant::now();
    give_up(true, Arc::default()).await;
    let ended = tokio::time::timeout(worker::routing::FINISH_WITHIN * 3, fate.recv()).await;
    assert_eq!(ended.expect("cut"), Some(false));
    assert!(started.elapsed() >= worker::routing::FINISH_WITHIN);

    read(&port).await.expect("the next call");
    assert_eq!(connects.load(Ordering::SeqCst), 1, "one sign-in for all");
}

// ---------------------------------------------------------------- P20.10: a moved message keeps its row

/// The message row `id`: its key text, whether it is live, and its places (folder, UID).
async fn row_of(db: &PgPool, id: Uuid) -> (String, bool, Vec<(String, Option<i64>)>) {
    let r =
        sqlx::query("SELECT provider_key, deleted_at IS NULL FROM messages WHERE id = $1::uuid")
            .bind(id.to_string())
            .fetch_one(db)
            .await
            .unwrap();
    let places = sqlx::query_as(
        "SELECT folder_id::text, provider_uid FROM message_locations WHERE message_id = $1::uuid ORDER BY 1",
    )
    .bind(id.to_string())
    .fetch_all(db)
    .await
    .unwrap();
    (r.get(0), r.get(1), places)
}

/// What [`row_of`] shows of a live row at `key`.
fn at(key: &ProviderKey) -> (String, bool, Vec<(String, Option<i64>)>) {
    let ProviderKey::Imap(k) = key else {
        panic!("an IMAP key")
    };
    (
        provider_sync::key::key_text(key),
        true,
        vec![(k.folder.to_string(), Some(i64::from(k.uid.get())))],
    )
}

/// The live row of UID `n` of the inbox.
async fn inbox_row(db: &PgPool, env: &Env, n: u32) -> Uuid {
    let id: String = sqlx::query_scalar(
        "SELECT id::text FROM messages WHERE provider_key = $1 AND deleted_at IS NULL",
    )
    .bind(provider_sync::key::key_text(&env.uid("inbox", n)))
    .fetch_one(db)
    .await
    .unwrap();
    id.parse().unwrap()
}

/// `message.created`, `message.updated`, `message.deleted` changes.
async fn message_events(db: &PgPool) -> [i64; 3] {
    [
        events(db, "message.created").await,
        events(db, "message.updated").await,
        events(db, "message.deleted").await,
    ]
}

async fn hook_count(db: &PgPool, event_type: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM webhook_events WHERE event_type = $1")
        .bind(event_type)
        .fetch_one(db)
        .await
        .unwrap()
}

/// Trash, then the move back, with or without a sync in between.
async fn there_and_back(server: &TestServer, sync_between: bool) {
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    webhook_endpoint(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().imap();
    let mut w = synced(&pool, &env, &now, 2).await;
    let id = inbox_row(&db, &env, 1).await;
    let received = hook_count(&db, "message.received").await;
    assert_eq!(message_events(&db).await, [2, 0, 0]);

    record_action(&pool, uuid(0xaa01), "trash", &[id], None, T0).await;
    assert_eq!(w.run_actions().await.unwrap(), [ActionResult::Applied]);
    let trashed = env.uid("trash", 3);
    assert_eq!(row_of(&db, id).await, at(&trashed));
    assert_eq!(message_events(&db).await, [2, 1, 0]);
    assert_eq!(hook_count(&db, "message.updated").await, 1);
    let (payload, revision, stored): (String, i64, i64) = sqlx::query_as(
        "SELECT c.safe_payload::text, c.entity_revision, m.revision FROM change_log c
           JOIN messages m ON m.id = c.entity_id WHERE c.kind = 'message.updated'",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(
        payload.contains(&env.folder("trash").to_string()),
        "{payload}"
    );
    assert!(
        !payload.contains(&env.folder("inbox").to_string()),
        "{payload}"
    );
    assert_eq!(revision, stored, "the change names the row's revision");

    if sync_between {
        w.hint();
        w.cycle().await.unwrap();
        assert_eq!(row_of(&db, id).await, at(&trashed));
        assert_eq!(message_events(&db).await, [2, 1, 0], "nothing new to say");
    }

    let back = ("move", None, Some(env.folder("inbox")));
    record(&pool, uuid(0xaa02), back, &[id], T0, 8).await;
    assert_eq!(w.run_actions().await.unwrap(), [ActionResult::Applied]);
    assert_eq!(
        *env.imap.named.lock().unwrap(),
        [env.uid("inbox", 1), trashed],
        "the undo names the message in Trash"
    );
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(row_of(&db, id).await, at(&env.uid("inbox", 4)));
    assert_eq!(message_events(&db).await, [2, 2, 0]);
    assert_eq!(hook_count(&db, "message.received").await, received);
}

#[tokio::test]
async fn a_trashed_message_keeps_its_row_and_comes_back_after_a_sync() {
    let server = TestServer::shared().await.expect("test database");
    there_and_back(&server, true).await;
}

#[tokio::test]
async fn a_trashed_message_comes_back_before_the_next_sync() {
    let server = TestServer::shared().await.expect("test database");
    there_and_back(&server, false).await;
}

#[tokio::test]
async fn a_move_without_a_usable_new_key_is_applied_and_leaves_the_row() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().imap();
    let mut w = synced(&pool, &env, &now, 3).await;
    // The key of another live row (Gmail's All Mail copy), no mapping, and a folder the account does not have.
    let unmapped = ProviderKey::Imap(ImapKey {
        account: acct(),
        folder: FolderId::from_uuid(uuid(0xffff)),
        uidvalidity: 1.try_into().unwrap(),
        uid: 9.try_into().unwrap(),
        gm_msgid: None,
    });
    let answers = [Some(env.uid("inbox", 3)), None, Some(unmapped)];
    for (n, answer) in (1..).zip(answers) {
        let id = inbox_row(&db, &env, n).await;
        let before = row_of(&db, id).await;
        *env.imap.answer.lock().unwrap() = Some(answer);
        let op = uuid(0xaa10 + u64::from(n));
        record_action(&pool, op, "trash", &[id], None, T0).await;
        assert_eq!(w.run_actions().await.unwrap(), [ActionResult::Applied]);
        assert_eq!(op_state(&db, op).await, ("applied".to_owned(), None));
        assert_eq!(row_of(&db, id).await, before, "answer {n}");
    }
    assert_eq!(message_events(&db).await, [3, 0, 0]);
    // The next sync says where the messages are, as rows of their own.
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(message_events(&db).await, [6, 0, 3]);
}

/// The first message moved, then the account refused: the retry must not look for it under its old key.
#[tokio::test]
async fn a_batch_cut_short_keeps_the_new_keys_of_what_did_move() {
    let server = TestServer::shared().await.expect("test database");
    for sign_in in [false, true] {
        let db = server.migrated_db().await.expect("db");
        setup(&db).await;
        let pool = app_pool(&db).await;
        let now = Arc::new(AtomicI64::new(T0));
        let env = Env::new().imap();
        let w = synced(&pool, &env, &now, 2).await;
        let (one, two) = (inbox_row(&db, &env, 1).await, inbox_row(&db, &env, 2).await);
        let (fake, password) = (env.fake.clone(), env.password.clone());
        *env.imap.on_applied.lock().unwrap() = Some(Box::new(move || {
            Box::pin(async move {
                if sign_in {
                    password.refuse(true);
                } else {
                    let limited = ScriptedFailure::new(ProviderErrorKind::RateLimited)
                        .retry_after(Duration::from_secs(30));
                    fake.script(&account(), Op::Apply, limited);
                }
            })
        }));
        let op = uuid(0xaa20);
        record_action(&pool, op, "trash", &[one, two], None, T0).await;
        let first = w.run_actions().await;
        if sign_in {
            let refused = WorkerError::Provider(ProviderErrorKind::Unauthorized);
            assert_eq!(first.unwrap_err(), refused);
        } else {
            assert!(matches!(
                first.unwrap()[..],
                [ActionResult::Deferred { .. }]
            ));
        }
        assert_eq!(op_state(&db, op).await.0, "pending");
        assert_eq!(row_of(&db, one).await, at(&env.uid("trash", 3)));
        assert_eq!(row_of(&db, two).await, at(&env.uid("inbox", 2)));

        env.password.refuse(false);
        env.imap.named.lock().unwrap().clear();
        now.store(T0 + 300_000, Ordering::SeqCst);
        assert_eq!(w.run_actions().await.unwrap(), [ActionResult::Applied]);
        assert_eq!(
            *env.imap.named.lock().unwrap(),
            [env.uid("trash", 3), env.uid("inbox", 2)]
        );
        assert_eq!(row_of(&db, one).await, at(&env.uid("trash", 3)));
        assert_eq!(row_of(&db, two).await, at(&env.uid("trash", 4)));
        assert_eq!(message_events(&db).await, [2, 2, 0]);
    }
}

/// Where a snapshot of two pages is when the user trashes a message.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Moment {
    /// Page 1 (UIDs 6 to 3) is read and committed right after; the action runs before page 2.
    BetweenPages,
    /// `bootstrap(None)` listed the folders and has not answered: no page of this generation is stored.
    Listing,
    /// Page 1 holds the message under its old key and is not committed yet.
    PageOnItsWay,
}

#[tokio::test]
async fn a_message_moved_during_a_snapshot_survives_its_sweep_as_one_row() {
    let server = TestServer::shared().await.expect("test database");
    for (moment, uid) in [
        (Moment::BetweenPages, 1),
        (Moment::BetweenPages, 6),
        (Moment::Listing, 1),
        (Moment::Listing, 6),
        (Moment::PageOnItsWay, 6),
    ] {
        let db = server.migrated_db().await.expect("db");
        setup(&db).await;
        let pool = app_pool(&db).await;
        let now = Arc::new(AtomicI64::new(T0));
        let env = Env::new().imap();
        let config = if moment == Moment::BetweenPages {
            config()
        } else {
            quick()
        };
        let mut w = synced_with(&pool, &env, &now, 6, config).await;
        let id = inbox_row(&db, &env, uid).await;
        let op = uuid(0xaa30);
        env.fake.invalidate_cursors(&account());
        let (pool_, db_) = (pool.clone(), db.clone());
        let hook: SubmitHook = Box::new(move || {
            Box::pin(async move {
                record_action(&pool_, op, "trash", &[id], None, T0).await;
                if moment != Moment::BetweenPages {
                    let db = &db_;
                    eventually("the action is applied", || async move {
                        op_state(db, op).await.0 == "applied"
                    })
                    .await;
                }
            })
        });
        let slot = if moment == Moment::Listing {
            &env.imap.on_listed
        } else {
            &env.imap.on_page
        };
        *slot.lock().unwrap() = Some(hook);
        w.hint();
        let report = w.cycle().await.unwrap();
        assert!(
            report.delta.expect("a delta").restarted,
            "{moment:?}: a new snapshot"
        );
        assert_eq!(report.actions, [ActionResult::Applied], "{moment:?}");
        assert_eq!(
            row_of(&db, id).await,
            at(&env.uid("trash", 7)),
            "{moment:?} {uid}"
        );
        assert_eq!(message_events(&db).await, [6, 1, 0], "{moment:?} {uid}");
    }
}

/// The delta sees both ends of the move before the action is written down.
#[tokio::test]
async fn a_delta_that_overtakes_the_action_does_not_replace_the_row() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().imap();
    let mut w = synced_with(&pool, &env, &now, 2, quick()).await;
    w.hint();
    w.cycle().await.unwrap();
    let id = inbox_row(&db, &env, 1).await;
    record_action(&pool, uuid(0xaa40), "trash", &[id], None, T0 + 1_000).await;
    let moved = Arc::new(Notify::new());
    let seen = moved.clone();
    *env.imap.on_changes.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move { seen.notified().await })
    }));
    *env.imap.on_applied.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move {
            moved.notify_one();
            // Long enough for the page to be read and, if nothing holds it, committed.
            tokio::time::sleep(Duration::from_millis(300)).await;
        })
    }));
    w.hint();
    let due = async {
        eventually("the delta reads", || async {
            env.imap.on_changes.lock().unwrap().is_none()
        })
        .await;
        now.store(T0 + 2_000, Ordering::SeqCst);
    };
    let (report, ()) = tokio::join!(w.cycle(), due);
    assert_eq!(report.unwrap().actions, [ActionResult::Applied]);
    assert_eq!(row_of(&db, id).await, at(&env.uid("trash", 3)));
    assert_eq!(message_events(&db).await, [2, 1, 0]);
}

#[tokio::test]
async fn a_worker_that_lost_the_lease_during_the_move_rewrites_nothing() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new().imap();
    let w = synced(&pool, &env, &now, 1).await;
    let id = inbox_row(&db, &env, 1).await;
    let op = uuid(0xaa50);
    record_action(&pool, op, "trash", &[id], None, T0).await;
    let (pool_b, now_b) = (pool.clone(), now.clone());
    *env.imap.on_applied.lock().unwrap() = Some(Box::new(move || {
        Box::pin(async move {
            now_b.store(T0 + 601_000, Ordering::SeqCst);
            claim(&pool_b, "worker-b", T0 + 601_000).await;
        })
    }));
    assert_eq!(w.run_actions().await.unwrap_err(), WorkerError::LeaseLost);
    assert_eq!(row_of(&db, id).await, at(&env.uid("inbox", 1)));
    assert_eq!(message_events(&db).await, [1, 0, 0]);
    assert_eq!(op_state(&db, op).await.0, "pending");
}

// ---------------------------------------------------------------- P20.11: one Gmail message is one row

struct GmailLogin;

impl provider_imap::LoginSource for GmailLogin {
    async fn login(&self) -> Result<provider_imap::Login, ProviderError> {
        Ok(provider_imap::Login::Password(
            provider_imap::Credentials::password("alice@example.test", "correct horse"),
        ))
    }
}

const GM: u64 = 1_278_455_344_230_334_865;

/// A worker on the real adapter and a scripted Gmail account with the message [`GM`] in INBOX and a label, and message 2
/// in INBOX. `once`: see [`imap_support::Script::once`].
struct GmailEnv {
    db: PgPool,
    pool: PgPool,
    gmail: Arc<Mutex<imap_support::gmail::GmailBox>>,
    once: Arc<Mutex<Vec<(String, String, String)>>>,
    now: Arc<AtomicI64>,
    w: AccountWorker<
        worker::adapters::AnyAdapter<imap_support::Loopback, GmailLogin>,
        CountingBodies,
    >,
    _srv: imap_support::Server,
}

async fn gmail_env(server: &TestServer) -> GmailEnv {
    use imap_support::gmail::{CAPS, GmailBox, INBOX, LABEL};
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    webhook_endpoint(&db).await;
    let pool = app_pool(&db).await;
    let gmail = Arc::new(Mutex::new(GmailBox::default()));
    gmail.lock().unwrap().add(GM, "fatura", &[INBOX, LABEL]);
    gmail.lock().unwrap().add(2, "ba\u{15f}ka", &[INBOX]);
    let mut script = imap_support::Script::new(imap_support::ServerTls::Implicit, CAPS);
    script.gmail = Some(gmail.clone());
    let once = script.once.clone();
    let now = Arc::new(AtomicI64::new(T0));
    let cert = imap_support::test_cert(&["imap.gmail.test"]);
    let srv = imap_support::start(script, &cert).await;
    let mut config = provider_imap::AdapterConfig::new(
        provider_imap::ImapServer {
            host: "imap.gmail.test".into(),
            port: srv.port,
            security: provider_imap::Security::ImplicitTls,
        },
        None,
    );
    config.trust = cert.trust();
    config.short_round = Duration::from_millis(20);
    let guard = Arc::new(imap_support::loopback_guard());
    let imap = provider_imap::ImapAdapter::new(account(), guard, config, GmailLogin);
    let adapter = worker::adapters::AnyAdapter {
        inner: worker::adapters::Protocol::Imap(Box::new(imap)),
        preset: None,
    };
    let r = roots();
    let mut w = AccountWorker::new(
        pool.clone(),
        "worker-a",
        claim(&pool, "worker-a", T0).await,
        adapter,
        CountingBodies::default(),
        r.keyring(org()).unwrap(),
        r.keyring(org()).unwrap(),
        self::config(),
        clock(&now),
    )
    .expect("worker");
    w.start().await.unwrap();
    w.hint();
    w.cycle().await.unwrap();
    GmailEnv {
        db,
        pool,
        gmail,
        once,
        now,
        w,
        _srv: srv,
    }
}

/// P22.33: the undo of a move to a label names that label; it is gone at the provider and in the row with the operation.
#[tokio::test]
async fn the_undo_of_a_gmail_move_takes_the_label_away() {
    use imap_support::gmail::{ALL, IMPORTANT, INBOX, LABEL};
    let server = TestServer::start().await.expect("test database");
    let GmailEnv {
        db,
        pool,
        gmail,
        mut w,
        _srv,
        ..
    } = gmail_env(&server).await;
    let id: String = sqlx::query_scalar(
        "SELECT id::text FROM messages WHERE deleted_at IS NULL AND provider_key LIKE '%:' || $1::text",
    )
    .bind(GM.to_string())
    .fetch_one(&db)
    .await
    .unwrap();
    let id: Uuid = id.parse().unwrap();
    let mut folders = std::collections::HashMap::new();
    for name in [INBOX, ALL, LABEL, IMPORTANT] {
        let f: String = sqlx::query_scalar("SELECT id::text FROM folders WHERE provider_id = $1")
            .bind(name)
            .fetch_one(&db)
            .await
            .unwrap();
        folders.insert(name, f);
    }
    let target = |name: &str| Some(FolderId::from_uuid(folders[name].parse().unwrap()));
    let places = |names: &[&str]| {
        let mut v: Vec<String> = names.iter().map(|n| folders[n].clone()).collect();
        v.sort();
        v
    };
    let stored = async || -> Vec<String> {
        let (_, _, at) = row_of(&db, id).await;
        at.into_iter().map(|(f, _)| f).collect()
    };
    let there = ("move", None, target(IMPORTANT));
    record(&pool, uuid(0xab21), there, &[id], T0, 8).await;
    assert_eq!(w.run_actions().await.unwrap(), [ActionResult::Applied]);
    assert_eq!(stored().await, places(&[ALL, LABEL, IMPORTANT]));

    let back = uuid(0xab22);
    record(&pool, back, ("move", None, target(INBOX)), &[id], T0, 8).await;
    sqlx::query("UPDATE operation_dedupe SET from_folder_id = $2::uuid WHERE id = $1::uuid")
        .bind(back.to_string())
        .bind(&folders[IMPORTANT])
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(w.run_actions().await.unwrap(), [ActionResult::Applied]);
    let at: Vec<&str> = gmail
        .lock()
        .unwrap()
        .mail(GM)
        .copies
        .keys()
        .copied()
        .collect();
    assert_eq!(at, [LABEL, INBOX, ALL]);
    assert_eq!(stored().await, places(&[INBOX, ALL, LABEL]));
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(stored().await, places(&[INBOX, ALL, LABEL]));
}

/// Archive (`trash`: delete) and undo of one Gmail message through the worker and the real adapter.
async fn gmail_there_and_back(server: &TestServer, trash: bool, sync_between: bool) {
    use imap_support::gmail::{ALL, FOLDERS, INBOX, LABEL, TRASH};
    let GmailEnv {
        db,
        pool,
        gmail,
        mut w,
        _srv,
        ..
    } = gmail_env(server).await;

    // One row per message, whatever its labels.
    assert_eq!(message_events(&db).await, [2, 0, 0]);
    let id: String = sqlx::query_scalar(
        "SELECT id::text FROM messages WHERE deleted_at IS NULL AND provider_key LIKE '%:' || $1::text",
    )
    .bind(GM.to_string())
    .fetch_one(&db)
    .await
    .unwrap();
    let id: Uuid = id.parse().unwrap();
    let folder_ids: Vec<(String, String)> =
        sqlx::query_as("SELECT provider_id, id::text FROM folders")
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(folder_ids.len(), FOLDERS.len());
    let folder = |name: &str| {
        let found = folder_ids.iter().find(|(n, _)| n == name);
        found.expect("folder").1.clone()
    };
    let places = |names: &[&str]| {
        let mut v: Vec<String> = names.iter().map(|n| folder(n)).collect();
        v.sort();
        v
    };
    let stored = async || -> (bool, Vec<String>) {
        let (_, live, at) = row_of(&db, id).await;
        (live, at.into_iter().map(|(f, _)| f).collect())
    };
    assert_eq!(stored().await, (true, places(&[INBOX, ALL, LABEL])));
    let received = hook_count(&db, "message.received").await;

    let there = if trash { "trash" } else { "archive" };
    record_action(&pool, uuid(0xab01), there, &[id], None, T0).await;
    assert_eq!(w.run_actions().await.unwrap(), [ActionResult::Applied]);
    let on_server = |f: &str| gmail.lock().unwrap().mail(GM).copies.contains_key(f);
    assert!(!on_server(INBOX));
    assert_eq!(on_server(TRASH), trash);
    // Trash takes the other copies along, archive only the INBOX one, and the row says so with the operation.
    let now = if trash { vec![TRASH] } else { vec![ALL, LABEL] };
    assert_eq!(stored().await, (true, places(&now)));
    if sync_between {
        w.hint();
        w.cycle().await.unwrap();
        assert_eq!(stored().await, (true, places(&now)));
    }

    let inbox = FolderId::from_uuid(folder(INBOX).parse().unwrap());
    let back = ("move", None, Some(inbox));
    record(&pool, uuid(0xab02), back, &[id], T0, 8).await;
    assert_eq!(w.run_actions().await.unwrap(), [ActionResult::Applied]);
    assert!(on_server(INBOX) && !on_server(TRASH));
    // After Trash the key names the All Mail copy; INBOX is known from the action, the label from the next sync.
    let now = if trash {
        vec![INBOX, ALL]
    } else {
        vec![INBOX, ALL, LABEL]
    };
    assert_eq!(stored().await, (true, places(&now)));
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(stored().await, (true, places(&[INBOX, ALL, LABEL])));
    let [created, _, deleted] = message_events(&db).await;
    assert_eq!((created, deleted), (2, 0));
    assert_eq!(hook_count(&db, "message.received").await, received);
}

#[tokio::test]
async fn an_archived_gmail_message_keeps_its_row_and_comes_back() {
    let server = TestServer::shared().await.expect("test database");
    for sync_between in [true, false] {
        gmail_there_and_back(&server, false, sync_between).await;
    }
}

#[tokio::test]
async fn a_deleted_gmail_message_keeps_its_row_and_comes_back() {
    let server = TestServer::shared().await.expect("test database");
    for sync_between in [true, false] {
        gmail_there_and_back(&server, true, sync_between).await;
    }
}

// ---------------------------------------------------------------- P20.12: a temporary error empties and drops nothing

#[tokio::test]
async fn an_archive_is_tried_again_when_the_folder_refuses_once() {
    use imap_support::gmail::INBOX;
    let server = TestServer::shared().await.expect("test database");
    let GmailEnv {
        db,
        pool,
        gmail,
        once,
        now,
        w,
        _srv,
    } = gmail_env(&server).await;
    let id: String = sqlx::query_scalar(
        "SELECT id::text FROM messages WHERE deleted_at IS NULL AND provider_key LIKE '%:' || $1::text",
    )
    .bind(GM.to_string())
    .fetch_one(&db)
    .await
    .unwrap();
    let op = uuid(0xac01);
    record_action(&pool, op, "archive", &[id.parse().unwrap()], None, T0).await;
    once.lock().unwrap().push((
        "SELECT \"INBOX\"".into(),
        String::new(),
        "NO [SERVERBUG] try later".into(),
    ));
    let first = w.run_actions().await.unwrap();
    assert!(
        matches!(
            first[..],
            [ActionResult::Deferred {
                code: "transient",
                ..
            }]
        ),
        "{first:?}"
    );
    assert_eq!(op_state(&db, op).await, ("pending".to_owned(), None));
    now.store(T0 + 300_000, Ordering::SeqCst);
    assert_eq!(w.run_actions().await.unwrap(), [ActionResult::Applied]);
    assert_eq!(op_state(&db, op).await.0, "applied");
    assert!(!gmail.lock().unwrap().mail(GM).copies.contains_key(INBOX));
}

/// The account's folders as [`TestAdapter`] lists them, without those named in `missing`.
fn list_without(missing: &[&str]) -> Vec<RemoteFolder> {
    [
        remote("inbox", "Inbox", FolderRole::Inbox),
        remote("trash", "Trash", FolderRole::Trash),
        remote("drafts", "Drafts", FolderRole::Drafts),
        user_folder("projects", "Projekte \u{130}\u{15f}"),
    ]
    .into_iter()
    .filter(|f| !missing.contains(&f.provider_id.as_str()))
    .collect()
}

/// A worker whose account has the folder `projects` with message 9 in it, and message 1 in INBOX.
async fn with_projects(
    db: &PgPool,
    pool: &PgPool,
    env: &Env,
) -> AccountWorker<TestAdapter, CountingBodies> {
    let now = Arc::new(AtomicI64::new(T0));
    let mut w = synced(pool, env, &now, 1).await;
    let mut m = env.msg(9);
    m.locations = vec![env.folder("projects")];
    env.fake
        .deliver(&account(), m, b"Subject: s9\r\n\r\nx\r\n".to_vec());
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(folder_count(db).await, 4);
    assert_eq!(live_keys(db).await.len(), 2);
    w
}

#[tokio::test]
async fn an_empty_folder_list_deletes_nothing_and_fails_the_cycle() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let mut env = Env::new();
    env.extra = vec![user_folder("projects", "Projekte \u{130}\u{15f}")];
    let mut w = with_projects(&db, &pool, &env).await;
    env.lists.lock().unwrap().extend([Vec::new(), Vec::new()]);
    w.hint();
    assert_eq!(
        w.cycle().await.unwrap_err(),
        WorkerError::Provider(ProviderErrorKind::Transient)
    );
    assert_eq!(folder_count(&db).await, 4);
    assert_eq!(live_keys(&db).await.len(), 2);
    assert_eq!(events(&db, "folder.deleted").await, 0);
    // The next run goes on from there.
    w.hint();
    assert!(!w.cycle().await.unwrap().delta.expect("delta").restarted);
    assert_eq!(live_keys(&db).await.len(), 2);
}

#[tokio::test]
async fn only_a_folder_missing_from_two_lists_in_a_row_is_deleted() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let mut env = Env::new();
    env.extra = vec![user_folder("projects", "Projekte \u{130}\u{15f}")];
    let mut w = with_projects(&db, &pool, &env).await;
    let projects = env.folder("projects");
    let short = || list_without(&["projects"]);

    // Missing once: asked again in the same run and kept. Two short lists that miss different folders delete none.
    for lists in [
        vec![short()],
        vec![Vec::new()],
        vec![short(), list_without(&["trash"])],
    ] {
        let asked = lists.len().max(2);
        env.lists.lock().unwrap().extend(lists);
        env.calls.take();
        w.hint();
        w.cycle().await.unwrap();
        let calls = env.calls.take();
        assert_eq!(calls.iter().filter(|c| **c == "list").count(), asked);
        assert_eq!(folder_count(&db).await, 4);
        assert_eq!(env.folder("projects"), projects);
        assert_eq!(locations(&db, 9).await, vec![projects.to_string()]);
    }
    assert_eq!(events(&db, "folder.deleted").await, 0);

    // Missing twice: deleted within the run.
    env.lists.lock().unwrap().extend([short(), short()]);
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(folder_count(&db).await, 3);
    assert_eq!(events(&db, "folder.deleted").await, 1);
}

/// P24.02: a JMAP list that lacks the parent knows no path of the child. When the other list of the run has it, nothing
/// changed.
#[tokio::test]
async fn a_parent_missing_from_one_of_two_lists_leaves_the_path_of_its_child() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let mut env = Env::new();
    env.extra = vec![user_folder("projects", "Projekte \u{130}\u{15f}")];
    let mut w = with_projects(&db, &pool, &env).await;
    let list = |missing: &[&str], path: Option<&[&str]>| {
        let mut l = list_without(missing);
        for f in l
            .iter_mut()
            .filter(|f| f.provider_id.as_str() == "projects")
        {
            f.path = path.map(|p| p.iter().map(|x| (*x).to_owned()).collect());
        }
        l
    };
    let path = async || -> Option<Vec<String>> {
        sqlx::query_scalar("SELECT path FROM folders WHERE provider_id = 'projects'")
            .fetch_one(&db)
            .await
            .expect("path")
    };
    let known = ["Trash", "Projekte"];
    env.lists.lock().unwrap().push_back(list(&[], Some(&known)));
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(path().await.as_deref(), Some(&known.map(str::to_owned)[..]));
    let updated = events(&db, "folder.updated").await;
    env.lists
        .lock()
        .unwrap()
        .extend([list(&["drafts"], Some(&known)), list(&["trash"], None)]);
    w.hint();
    w.cycle().await.unwrap();
    assert!(env.lists.lock().unwrap().is_empty());
    assert_eq!(events(&db, "folder.updated").await, updated);
}

/// P24.10: the child is renamed between the two lists of one run and the second list lacks its parent. The new name is
/// stored without a path, never with the old one; the next list fills the path.
#[tokio::test]
async fn a_folder_renamed_between_two_lists_does_not_keep_its_old_path() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let mut env = Env::new();
    env.extra = vec![user_folder("projects", "Fatura")];
    let mut w = with_projects(&db, &pool, &env).await;
    let list = |missing: &[&str], name: &str, path: Option<[&str; 2]>| {
        let mut l = list_without(missing);
        for f in l
            .iter_mut()
            .filter(|f| f.provider_id.as_str() == "projects")
        {
            f.name = name.to_owned();
            f.path = path.map(|p| p.map(str::to_owned).to_vec());
        }
        l
    };
    let stored = async || -> (String, Option<Vec<String>>) {
        sqlx::query_as("SELECT name, path FROM folders WHERE provider_id = 'projects'")
            .fetch_one(&db)
            .await
            .expect("folder")
    };
    let both =
        |name: &str, path: [&str; 2]| (name.to_owned(), Some(path.map(str::to_owned).to_vec()));
    let old = ["\u{130}\u{15f}", "Fatura"];
    let new = ["\u{130}\u{15f}", "Vergi"];
    env.lists
        .lock()
        .unwrap()
        .push_back(list(&[], "Fatura", Some(old)));
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(stored().await, both("Fatura", old));
    env.lists.lock().unwrap().extend([
        list(&["drafts"], "Fatura", Some(old)),
        list(&["trash"], "Vergi", None),
    ]);
    w.hint();
    w.cycle().await.unwrap();
    assert!(env.lists.lock().unwrap().is_empty());
    assert_eq!(stored().await, ("Vergi".to_owned(), None));
    env.lists
        .lock()
        .unwrap()
        .push_back(list(&[], "Vergi", Some(new)));
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(stored().await, both("Vergi", new));
}

/// The three folders `(id, name, parent)` of a JMAP tree besides the account's own ones, without `missing`; the paths are
/// those the JMAP adapter gives for exactly this list.
fn tree(missing: &[&str], boxes: [(&str, &str, Option<&str>); 3]) -> Vec<RemoteFolder> {
    let mut l = list_without(&[missing, &["projects"]].concat());
    let listed: Vec<_> = boxes
        .into_iter()
        .filter(|(id, ..)| !missing.contains(id))
        .collect();
    for (id, name, parent) in &listed {
        let mut path = vec![(*name).to_owned()];
        let mut next = *parent;
        let mut whole = true;
        while let Some(up) = next {
            let Some((_, n, p)) = listed.iter().find(|(i, ..)| *i == up) else {
                whole = false;
                break;
            };
            path.insert(0, (*n).to_owned());
            next = *p;
        }
        l.push(RemoteFolder {
            path: whole.then_some(path),
            parent: parent.map(str::to_owned),
            ..user_folder(id, name)
        });
    }
    l
}

/// P24.12: a folder whose place the second list of a run does not tell takes the path of the first list only when nothing
/// on the way to the root was renamed or moved between the two. Otherwise it has no path until the next list: with the
/// old one it would stand in the shared row of another account's folder.
#[tokio::test]
async fn a_change_above_a_folder_between_two_lists_does_not_leave_it_its_old_path() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let mut env = Env::new();
    env.extra = vec![user_folder("projects", "Fatura")];
    let mut w = with_projects(&db, &pool, &env).await;
    let root = ("work", "\u{130}\u{15f}", None);
    let mid = ("office", "Ofis", Some("work"));
    let leaf = ("projects", "Fatura", Some("office"));
    let old = ["\u{130}\u{15f}", "Ofis", "Fatura"];
    let renamed = ("office", "B\u{fc}ro", Some("work"));
    let stored = async |id: &str| -> (String, Option<Vec<String>>) {
        sqlx::query_as(
            "SELECT name, path FROM folders WHERE provider_id = $1 AND deleted_at IS NULL",
        )
        .bind(id)
        .fetch_one(&db)
        .await
        .expect("folder")
    };
    let path = |p: &[&str]| Some(p.iter().map(|x| (*x).to_owned()).collect::<Vec<_>>());

    // (what happened, the second list, whether the folder keeps its path)
    let cases = [
        (
            "nothing, the root is missing",
            tree(&["work"], [root, mid, leaf]),
            true,
        ),
        (
            "nothing, both above are missing",
            tree(&["work", "office"], [root, mid, leaf]),
            true,
        ),
        (
            "nothing, the folder is missing",
            tree(&["projects"], [root, mid, leaf]),
            true,
        ),
        (
            "parent renamed, the root is missing",
            tree(&["work"], [root, renamed, leaf]),
            false,
        ),
        (
            "parent renamed, the folder is missing",
            tree(&["projects"], [root, renamed, leaf]),
            false,
        ),
        (
            "root renamed, the parent is missing",
            tree(
                &["office"],
                [("work", "\u{130}\u{15f}ler", None), mid, leaf],
            ),
            false,
        ),
        (
            "parent moved under a folder that is not listed",
            tree(&[], [root, ("office", "Ofis", Some("gone")), leaf]),
            false,
        ),
        (
            "the folder moved under one that is not listed",
            tree(&[], [root, mid, ("projects", "Fatura", Some("gone"))]),
            false,
        ),
    ];
    for (what, second, keeps) in cases {
        env.lists
            .lock()
            .unwrap()
            .push_back(tree(&[], [root, mid, leaf]));
        w.hint();
        w.cycle().await.unwrap();
        assert_eq!(stored("projects").await.1, path(&old), "{what}: before");
        env.lists
            .lock()
            .unwrap()
            .extend([tree(&["drafts"], [root, mid, leaf]), second]);
        w.hint();
        w.cycle().await.unwrap();
        assert!(env.lists.lock().unwrap().is_empty(), "{what}: two lists");
        let want = if keeps { path(&old) } else { None };
        assert_eq!(
            stored("projects").await,
            ("Fatura".to_owned(), want),
            "{what}"
        );
    }

    // The next whole list fills the path.
    env.lists
        .lock()
        .unwrap()
        .push_back(tree(&[], [root, renamed, leaf]));
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(
        stored("projects").await.1,
        path(&["\u{130}\u{15f}", "B\u{fc}ro", "Fatura"])
    );
    assert_eq!(events(&db, "folder.deleted").await, 0);
}

#[tokio::test]
async fn a_renamed_folder_is_replaced_within_one_run() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let mut env = Env::new();
    env.extra = vec![user_folder("projects", "Projekte \u{130}\u{15f}")];
    let mut w = with_projects(&db, &pool, &env).await;
    let mut renamed = list_without(&["projects"]);
    renamed.push(user_folder("archive-2026", "Ar\u{15f}iv 2026"));
    env.lists.lock().unwrap().extend([renamed.clone(), renamed]);
    w.hint();
    w.cycle().await.unwrap();
    assert_eq!(folder_count(&db).await, 4);
    let map = env.map.lock().unwrap().clone().unwrap();
    assert!(map.get("projects").is_none() && map.get("archive-2026").is_some());
}

/// The API process hands its adapter the stored map, so a short list there costs a special-use folder its role: it asks
/// again too, and it never deletes a folder.
#[tokio::test(flavor = "multi_thread")]
async fn the_api_provider_port_asks_again_after_a_short_list_and_deletes_nothing() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let mut env = Env::new();
    env.extra = vec![user_folder("projects", "Projekte \u{130}\u{15f}")];
    drop(with_projects(&db, &pool, &env).await);
    let port = worker::routing::ConnectedAccounts::new(
        CountingConnector {
            env: env.clone(),
            connects: Arc::default(),
            revoked: AtomicBool::new(false),
        },
        pool.clone(),
    );
    env.calls.take();
    let short = || list_without(&["projects"]);
    env.lists.lock().unwrap().extend([short(), short()]);
    port.capabilities(&account()).await.expect("opened");
    assert_eq!(env.calls.take(), ["list", "list"]);
    assert_eq!(folder_count(&db).await, 4);
    env.lists.lock().unwrap().extend([Vec::new(), Vec::new()]);
    let port = worker::routing::ConnectedAccounts::new(
        CountingConnector {
            env: env.clone(),
            connects: Arc::default(),
            revoked: AtomicBool::new(false),
        },
        pool,
    );
    let e = port.capabilities(&account()).await.unwrap_err();
    assert_eq!(e.kind(), ProviderErrorKind::Transient);
    assert_eq!(folder_count(&db).await, 4);
}

// ---------------------------------------------------------------- P21.17: somebody has the app open

/// The access of a member with a grant on the account, whose feed is empty.
struct Granted;

impl events::live::FeedAccess for Granted {
    async fn head(
        &self,
        _: MailboxAccountId,
    ) -> Result<storage::changes::FeedHead, events::live::AccessError> {
        Ok(storage::changes::FeedHead {
            last_seq: 0,
            floor_seq: 0,
        })
    }
}

/// Marks the account as watched for `lifetime`, as an API process does.
async fn mark_watched(pool: &PgPool, lifetime: Duration) {
    let mut tx = tenancy::scoped(pool, org(), None).await.unwrap();
    storage::changes::watch(&mut tx, org(), acct(), lifetime)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

/// The API side is the real one (live sessions, the announcer, the database), the provider side records what it is told.
#[tokio::test]
async fn the_wait_is_short_from_the_first_subscriber_to_the_last() {
    use events::cursor::{CursorKey, CursorKeyring};
    use events::live::{LiveHub, LiveSession, ServerFrame, announce_watched};
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let now = Arc::new(AtomicI64::new(T0));
    let env = Env::new();
    let w = synced_with(&pool, &env, &now, 1, quick()).await;

    let keys = Arc::new(CursorKeyring::new(CursorKey::new(1, [7; 32])));
    // Two API processes: the marks of one never end those of the other.
    let hubs = [LiveHub::new(), LiveHub::new()];
    let lifetime = Duration::from_millis(600);
    let announcers = hubs.clone().map(|hub| {
        let pool = pool.clone();
        tokio::spawn(async move {
            announce_watched(&pool, hub, Duration::from_millis(60), lifetime).await
        })
    });
    let open = |hub: &Arc<LiveHub>| LiveSession::new(org(), keys.clone(), hub.clone(), Granted);
    let frame = |kind: &str| {
        let cursor = keys.issue(org(), acct(), 0);
        match kind {
            "subscribe" => {
                format!(r#"{{"type":"subscribe","account_id":"{ACCT_A}","cursor":"{cursor}"}}"#)
            }
            _ => format!(r#"{{"type":"unsubscribe","account_id":"{ACCT_A}"}}"#),
        }
    };
    let subscribed = ServerFrame::Subscribed {
        account_id: ACCT_A.into(),
    };
    let said = || env.calls.closely.lock().unwrap().clone();

    let story = async {
        let mut first = open(&hubs[0]);
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            said().is_empty(),
            "nobody is there, a session alone is nobody"
        );
        assert_eq!(first.handle(&frame("subscribe")).await, subscribed);
        eventually("the running wait hears of it", || async {
            said() == [true]
        })
        .await;
        let mut second = open(&hubs[1]);
        assert_eq!(second.handle(&frame("subscribe")).await, subscribed);
        // One of two leaves, much longer than the lifetime ago: still short.
        drop(first);
        tokio::time::sleep(lifetime * 3).await;
        assert_eq!(said(), [true]);
        // The last one leaves the account but keeps its connection.
        second.handle(&frame("unsubscribe")).await;
        eventually("long waits again", || async { said() == [true, false] }).await;
        // A process that dies with a subscriber says nothing more: the lifetime ends the short waits.
        assert_eq!(second.handle(&frame("subscribe")).await, subscribed);
        eventually("short again", || async { said() == [true, false, true] }).await;
        for a in &announcers {
            a.abort();
        }
        eventually("the mark ran out", || async { said().len() == 4 }).await;
        assert_eq!(
            env.calls.waits.load(Ordering::SeqCst),
            1,
            "one running wait heard all of it"
        );
    };
    let mut report = CycleReport::default();
    tokio::select! {
        r = w.wait(Duration::from_secs(60), std::future::pending(), &mut report) => panic!("{r:?}"),
        () = story => {}
    }
}

/// An account with the app open whose task ended while the provider throttled it for `calm`, and its next task, which
/// runs with an adapter that knows of no throttling.
struct Restarted {
    env: Env,
    until: std::time::Instant,
    stop: watch::Sender<bool>,
    task: tokio::task::JoinHandle<Ended>,
}

impl Restarted {
    async fn after_throttling(pool: &PgPool, calm: Duration) -> Self {
        let now = Arc::new(AtomicI64::new(T0));
        let env = Env::new();
        mark_watched(pool, Duration::from_secs(600)).await;
        let process = process(pool, "worker-a", &env, &now, CountingBodies::default());
        let until = std::time::Instant::now() + calm;
        *env.calls.throttled.lock().unwrap() = Some(until);
        env.list_down.store(true, Ordering::SeqCst);
        assert!(matches!(drive_once(&process).await, Ended::Failed(_)));

        *env.calls.throttled.lock().unwrap() = None;
        env.list_down.store(false, Ordering::SeqCst);
        let lease = process.claim().await.unwrap().pop().expect("claimed again");
        let (stop, stopped) = watch::channel(false);
        let task = tokio::spawn(async move { process.drive(lease, stopped).await });
        Self {
            env,
            until,
            stop,
            task,
        }
    }

    async fn end(self) {
        self.stop.send(true).unwrap();
        assert_eq!(self.task.await.unwrap(), Ended::Shutdown);
    }
}

/// The throttling answer came to a connection that is gone: the next task of the account remembers it. The calm is far
/// longer than the test, so it cannot run out on a busy machine.
#[tokio::test]
async fn a_throttled_account_stays_on_the_long_wait_after_a_restart_of_its_task() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let next = Restarted::after_throttling(&pool, Duration::from_secs(3_600)).await;
    let calls = &next.env.calls;
    eventually("it waits, and looks for watchers meanwhile", || async {
        calls.waits.load(Ordering::SeqCst) > 1 && calls.closely_said.load(Ordering::SeqCst) > 2
    })
    .await;
    assert!(
        calls.closely.lock().unwrap().is_empty(),
        "nobody counts before the calm ends"
    );
    next.end().await;
}

/// The other half: the calm ends. A machine so busy that it is over before the next task starts changes nothing here.
#[tokio::test]
async fn a_throttled_account_is_asked_often_again_once_the_calm_is_over() {
    let server = TestServer::shared().await.expect("test database");
    let db = server.migrated_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let next = Restarted::after_throttling(&pool, Duration::from_millis(500)).await;
    let closely = &next.env.calls.closely;
    eventually("the provider is asked often again", || async {
        *closely.lock().unwrap() == [true]
    })
    .await;
    assert!(
        std::time::Instant::now() >= next.until,
        "not before the calm ended"
    );
    next.end().await;
}

/// The production adapter end to end: Gmail pushes nothing, the question after a short IDLE finds the mail, and it is one
/// row in all of its folders.
#[tokio::test]
async fn mail_that_gmail_does_not_push_is_stored_while_the_app_is_open() {
    use imap_support::gmail::{INBOX, LABEL};
    let server = TestServer::shared().await.expect("test database");
    let mut e = gmail_env(&server).await;
    let mut report = CycleReport::default();
    let mut wait = async |e: &GmailEnv, max| {
        e.w.wait(max, std::future::pending(), &mut report)
            .await
            .expect("wait")
    };
    assert!(wait(&e, Duration::from_secs(20)).await, "opened");
    e.w.cycle().await.unwrap();
    e.gmail.lock().unwrap().add(3, "yeni", &[INBOX, LABEL]);
    let news = ("NOOP".into(), "* 3 EXISTS\r\n".into(), "OK Success".into());
    e.once.lock().unwrap().push(news);
    // Nobody has the app open, so nobody asks.
    let quiet = e.w.adapter().wait_for_change(Duration::from_millis(200));
    assert_eq!(quiet.await, Ok(false));
    mark_watched(&e.pool, Duration::from_secs(60)).await;
    assert!(wait(&e, Duration::from_secs(20)).await);
    let delta = e.w.cycle().await.unwrap().delta.expect("a delta");
    let a = delta.applied;
    assert_eq!((delta.pages, a.created, a.removed), (2, 1, 0));
    let live: i64 = sqlx::query_scalar("SELECT count(*) FROM messages WHERE deleted_at IS NULL")
        .fetch_one(&e.db)
        .await
        .unwrap();
    assert_eq!(live, 3);
}
