// SPDX-License-Identifier: AGPL-3.0-only
//! P8.11 sync chaos suite (blueprint §17.1 "Sync chaos and property tests", §8.1–§8.5, ADR-0006, ADR-0007,
//! I-03, I-06, I-07, I-08, I-09; `.claude/rules/sync-send.md`; docs/quality/testing.md#sync-chaos-and-property-tests).
//!
//! Random operation sequences run against the real PostgreSQL stores (`PgSyncStore`, `PgSendStore`, the
//! `change_log` feed read through `storage::changes::changes_after`, the `towhom_conn_lease_*` functions) and the
//! fake provider. Expected behaviour comes from the blueprint and the sync rule, not from the implementation:
//!
//! * **Convergence:** whatever happened, once the provider is quiet the backend metadata equals the provider's
//!   state and every client projection built only from the change feed equals the backend (provider = backend =
//!   client), for messages, flags, sizes and folder locations.
//! * **Events are hints:** push hints are duplicated, delayed and lost (coalesced through `HintGate`, a lost one
//!   covered by the poll); the client's live wake-ups are lost too, old feed pages are delivered again and a client
//!   crashes between reading a page and its local commit — no message is missed or resurrected.
//! * **Crashes:** a sync run or a submission is cancelled at a random point (between commit and reply included); the
//!   next worker resumes from the stored checkpoint and recovers sends left `submitting`.
//! * **Stale cursor:** the provider refuses every earlier cursor and page token (UIDVALIDITY change,
//!   `cannotCalculateChanges`); a controlled snapshot follows and rows it no longer sees are tombstoned.
//! * **Expired lease:** a stalled worker's lease expires and another worker takes the account over with a higher
//!   epoch; the old worker (zombie) is fenced and never writes again.
//! * **Revoke:** credential revocation cancels the account's scheduled sends and no worker may claim the account
//!   until it reconnects; the reconnect reconciles.
//! * **Actions:** desired-state commands (`set_seen=true`, never a toggle) survive a lost reply after the side
//!   effect: the retry is a no-op. Two devices disagreeing end in the provider's last accepted state everywhere.
//! * **No silent loss, no automatic duplicate send:** the provider never receives a second submission of a send
//!   that may have been delivered; a delivered send is never reported cancelled, permanent or pending; a send
//!   reported accepted was delivered; a cancelled one was not.
//! * **A folder that refuses to open (P20.12)** is not empty: once or in every run, no row of it goes and its messages
//!   keep their ids, the other folders keep syncing, and no snapshot is taken for it.
//!
//! The seed count defaults to 6; `TOWHOM_CHAOS_SEEDS=<n>` runs more. A failing seed is printed with every assert.
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, AtomicU32, Ordering};
use std::time::Duration;

use domain::capability::Capabilities;
use domain::command::SendState;
use domain::error::ProviderErrorKind;
use domain::id::{
    DraftId, FolderId, MailboxAccountId, MembershipId, OperationId, OrganizationId, Uuid,
};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{JmapKey, OpaqueId, ProviderKey};
use provider_core::fake::{Effect, FakeAccount, FakeProvider, Op, ScriptedFailure};
use provider_core::{
    AccountRef, ChangePage, CommandOutcome, DraftMessage, FetchFields, MessagePayload,
    ProviderAction, ProviderAdapter, ProviderCommand, ProviderDraftRef, ProviderQuery, ProviderRef,
    RemoteMessage, Result as ProviderResult, SearchPage, SnapshotPage, SubmissionOutcome,
    ThreadHeaders,
};
use provider_sync::folders::{FolderRole, RemoteFolder};
use provider_sync::pg::{PgSendStore, PgSyncStore, SyncLease};
use provider_sync::pipeline::{HintGate, ReconcilePolicy, sync_until_caught_up};
use provider_sync::send::{ScheduleCancel, SendConfig, SendEngine, SendRequest, SendStore};
use provider_sync::{InitialSync, NoBodies, StoreError, SyncConfig, SyncError};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::APP_ROLE;
use storage::changes::{ChangePage as FeedPage, changes_after};
use storage::field::FieldKeyring;
use storage::harness::{self, TestServer};

#[path = "support/gmail_account.rs"]
mod gmail_account;
use gmail_account::{GmailAccount, GmailBox, INBOX, LABEL, TRASH};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const MEMBER_A: &str = "01900000-0000-7000-8000-0000000000a3";
/// 2026-12-09T08:00:00Z.
const T0: i64 = 1_796_803_200_000;
const ROOT: &[u8] = b"p8.11-chaos-field-root-secret-0123456789abcdef";
/// Lease length the scheduler grants (seconds).
const LEASE_S: i64 = 60;
const STEPS: usize = 140;
const CANARY: &str = "CANARY-CHAOS-91d2";

const SEND: SendConfig = SendConfig {
    undo_window_ms: 10_000,
    max_attempts: 3,
    retry_base_ms: 1_000,
    retry_max_ms: 8_000,
};

fn org() -> OrganizationId {
    ORG_A.parse().expect("org")
}
fn acct() -> MailboxAccountId {
    ACCT_A.parse().expect("account")
}
fn account() -> AccountRef {
    AccountRef::new(org(), acct())
}
fn member() -> MembershipId {
    MEMBER_A.parse().expect("member")
}
fn id(n: u64) -> Uuid {
    format!("01900000-0000-7000-8000-{n:012x}")
        .parse()
        .expect("uuid")
}
fn draft_id(n: u64) -> DraftId {
    DraftId::from_uuid(id(0xd000 + n))
}
fn op(n: u64) -> OperationId {
    OperationId::from_uuid(id(0xe000 + n))
}
fn action_op(n: u64) -> OperationId {
    OperationId::from_uuid(id(0xa0000 + n))
}
fn key(n: u32) -> ProviderKey {
    ProviderKey::Jmap(JmapKey {
        account: acct(),
        email_id: OpaqueId::new(format!("e{n}")).expect("id"),
    })
}
fn msg(n: u32, inbox: FolderId) -> RemoteMessage {
    RemoteMessage {
        key: key(n),
        thread: Some(OpaqueId::new(format!("t{}", n % 5)).expect("thread")),
        locations: vec![inbox],
        flags: MessageFlags::default(),
        received_at: Timestamp(T0 - 60_000 * i64::from(1_000 - n.min(999))),
        size: 1_000 + u64::from(n),
        headers: ThreadHeaders::default(),
    }
}
fn raw(n: u32) -> Vec<u8> {
    format!("Subject: chaos {n}\r\n\r\n{CANARY} body {n} İşçi ğü 日本\r\n").into_bytes()
}
fn draft(text: &str) -> DraftMessage {
    DraftMessage::new(
        format!("From: a@example.test\r\nSubject: {text}\r\n\r\n{CANARY} {text} çğış\r\n")
            .into_bytes(),
    )
}

/// splitmix64: deterministic operation choice per seed.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
}

// ---------------------------------------------------------------- database fixture

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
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

/// A pool in the production shape: a login role acting as the application role.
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

/// The scheduler hands `owner` every free or expired lease at `now`: `Some(epoch)` when it got this account.
async fn claim(pool: &PgPool, owner: &str, now: i64) -> Option<i64> {
    sqlx::query(
        "SELECT mailbox_account_id::text, lease_epoch
           FROM towhom_conn_lease_claim($1, 10, $3, to_timestamp($2::float8 / 1000))",
    )
    .bind(owner)
    .bind(now)
    .bind(i32::try_from(LEASE_S).expect("lease"))
    .fetch_all(pool)
    .await
    .expect("claim")
    .iter()
    .find(|r| r.get::<String, _>(0) == ACCT_A)
    .map(|r| r.get(1))
}

async fn renew(pool: &PgPool, w: &Worker, now: i64) -> bool {
    sqlx::query_scalar(
        "SELECT towhom_conn_lease_renew($1::uuid, $2, $3, $5, to_timestamp($4::float8 / 1000))",
    )
    .bind(ACCT_A)
    .bind(&w.owner)
    .bind(w.epoch)
    .bind(now)
    .bind(i32::try_from(LEASE_S).expect("lease"))
    .fetch_one(pool)
    .await
    .expect("renew")
}

async fn release(pool: &PgPool, w: &Worker) -> bool {
    sqlx::query_scalar("SELECT towhom_conn_lease_release($1::uuid, $2, $3)")
        .bind(ACCT_A)
        .bind(&w.owner)
        .bind(w.epoch)
        .fetch_one(pool)
        .await
        .expect("release")
}

async fn set_connection_state(db: &PgPool, state: &str) {
    sqlx::query("UPDATE mailbox_accounts SET connection_state = $2 WHERE id = $1::uuid")
        .bind(ACCT_A)
        .bind(state)
        .execute(db)
        .await
        .expect("connection state");
}

async fn event_total(db: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM change_log WHERE mailbox_account_id = $1::uuid")
        .bind(ACCT_A)
        .fetch_one(db)
        .await
        .expect("count")
}

type RowView = (i16, i64, Vec<String>);

fn bits(f: MessageFlags) -> i16 {
    i16::from(f.seen)
        | i16::from(f.flagged) << 1
        | i16::from(f.answered) << 2
        | i16::from(f.draft) << 3
}

/// Live backend rows by message id, and by provider key, read as the database owner.
async fn backend_rows(db: &PgPool) -> (BTreeMap<String, RowView>, BTreeMap<String, RowView>) {
    let rows = sqlx::query(
        "SELECT m.id::text, m.provider_key, m.flags, m.size,
                ARRAY(SELECT l.folder_id::text FROM message_locations l WHERE l.message_id = m.id ORDER BY 1)
           FROM messages m WHERE m.mailbox_account_id = $1::uuid AND m.deleted_at IS NULL",
    )
    .bind(ACCT_A)
    .fetch_all(db)
    .await
    .expect("rows");
    let mut by_id = BTreeMap::new();
    let mut by_key = BTreeMap::new();
    for r in rows {
        let view: RowView = (r.get(2), r.get(3), r.get(4));
        by_id.insert(r.get::<String, _>(0), view.clone());
        by_key.insert(r.get::<String, _>(1), view);
    }
    (by_id, by_key)
}

fn provider_rows(p: &FakeProvider) -> BTreeMap<String, RowView> {
    let mut out = BTreeMap::new();
    let mut page = None;
    loop {
        // A scripted `bootstrap` failure still queued fires once; read the page again.
        let snap = (0..50)
            .find_map(|_| now_or_never(p.bootstrap(&account(), page.clone())).ok())
            .expect("provider bootstrap");
        for m in snap.messages {
            let mut folders: Vec<String> = m.locations.iter().map(ToString::to_string).collect();
            folders.sort();
            folders.dedup();
            out.insert(
                provider_sync::key::key_text(&m.key),
                (bits(m.flags), m.size as i64, folders),
            );
        }
        match snap.next_page {
            Some(next) => page = Some(next),
            None => return out,
        }
    }
}

/// The fake's futures are ready at once.
fn now_or_never<F: Future>(f: F) -> F::Output {
    let mut f = std::pin::pin!(f);
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    match f.as_mut().poll(&mut cx) {
        std::task::Poll::Ready(v) => v,
        std::task::Poll::Pending => panic!("fake provider pended"),
    }
}

// ---------------------------------------------------------------- provider wrapper

/// Forwards to the fake and watches submissions: a submission of an operation the provider may already have
/// delivered is an automatic duplicate send.
struct Watched<'a> {
    inner: &'a FakeProvider,
    delivered: Mutex<BTreeSet<OperationId>>,
    duplicates: AtomicU32,
}

impl Watched<'_> {
    fn delivered(&self) -> BTreeSet<OperationId> {
        self.delivered.lock().expect("lock").clone()
    }
}

impl ProviderAdapter for Watched<'_> {
    fn capabilities(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = ProviderResult<Capabilities>> + Send {
        self.inner.capabilities(account)
    }
    fn bootstrap(
        &self,
        account: &AccountRef,
        page: Option<provider_core::OpaqueCursor>,
    ) -> impl Future<Output = ProviderResult<SnapshotPage>> + Send {
        self.inner.bootstrap(account, page)
    }
    fn changes(
        &self,
        account: &AccountRef,
        cursor: provider_core::OpaqueCursor,
    ) -> impl Future<Output = ProviderResult<ChangePage>> + Send {
        self.inner.changes(account, cursor)
    }
    fn fetch_message(
        &self,
        message: &ProviderRef,
        fields: FetchFields,
    ) -> impl Future<Output = ProviderResult<MessagePayload>> + Send {
        self.inner.fetch_message(message, fields)
    }
    fn search(
        &self,
        account: &AccountRef,
        query: ProviderQuery,
    ) -> impl Future<Output = ProviderResult<SearchPage>> + Send {
        self.inner.search(account, query)
    }
    fn apply(
        &self,
        command: &ProviderCommand,
    ) -> impl Future<Output = ProviderResult<CommandOutcome>> + Send {
        self.inner.apply(command)
    }
    fn save_draft(
        &self,
        account: &AccountRef,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> impl Future<Output = ProviderResult<ProviderKey>> + Send {
        self.inner.save_draft(account, draft, replaces)
    }
    fn submit(
        &self,
        draft: &ProviderDraftRef,
        key: OperationId,
    ) -> impl Future<Output = ProviderResult<SubmissionOutcome>> + Send {
        if self.delivered.lock().expect("lock").contains(&key) {
            self.duplicates.fetch_add(1, Ordering::SeqCst);
        }
        let before = self.inner.sent_count(draft.account());
        let result = now_or_never(self.inner.submit(draft, key));
        if self.inner.sent_count(draft.account()) > before {
            self.delivered.lock().expect("lock").insert(key);
        }
        std::future::ready(result)
    }
    fn find_by_message_id(
        &self,
        account: &AccountRef,
        folder: FolderId,
        message_id: &str,
    ) -> impl Future<Output = ProviderResult<Vec<ProviderKey>>> + Send {
        self.inner.find_by_message_id(account, folder, message_id)
    }
}

// ---------------------------------------------------------------- client projection

#[derive(Clone, Debug, PartialEq, Eq)]
struct ClientRow {
    revision: i64,
    view: RowView,
}

/// A client device's projection, built only from the change feed with the client rules of
/// docs/architecture/sync.md (client sync engine): skip a change at or below the applied `seq`; apply a message
/// change only when its revision is newer than the stored row; a delete wins at the same revision; a create
/// deleted later in the same page is skipped; the page and the cursor commit together.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Client {
    cursor: i64,
    rows: BTreeMap<String, ClientRow>,
    /// Pages read earlier, for redelivery.
    seen: Vec<FeedPage>,
}

impl Client {
    fn apply(&mut self, page: &FeedPage) {
        let deleted_later: BTreeSet<String> = page
            .changes
            .iter()
            .filter(|c| c.kind == "message.deleted")
            .map(|c| c.entity_id.to_string())
            .collect();
        for c in &page.changes {
            if c.seq <= self.cursor {
                continue;
            }
            let entity = c.entity_id.to_string();
            if c.kind == "message.deleted" {
                if self
                    .rows
                    .get(&entity)
                    .is_some_and(|r| r.revision <= c.entity_revision)
                {
                    self.rows.remove(&entity);
                }
                continue;
            }
            if !c.kind.starts_with("message.") {
                continue;
            }
            match self.rows.get(&entity) {
                Some(r) if r.revision >= c.entity_revision => continue,
                None if deleted_later.contains(&entity) => continue,
                _ => {}
            }
            let v: serde_json::Value = serde_json::from_str(&c.payload_json).expect("payload");
            let flag = |k: &str| v[k].as_bool().expect("flag");
            let flags = MessageFlags {
                seen: flag("seen"),
                flagged: flag("flagged"),
                answered: flag("answered"),
                draft: flag("draft"),
            };
            let mut folders: Vec<String> = v["folder_id"]
                .as_array()
                .expect("folders")
                .iter()
                .map(|f| f.as_str().expect("folder").to_owned())
                .collect();
            folders.sort();
            assert!(
                !c.payload_json.contains(CANARY),
                "no content in a change (I-06)"
            );
            self.rows.insert(
                entity,
                ClientRow {
                    revision: c.entity_revision,
                    view: (bits(flags), v["size"].as_i64().expect("size"), folders),
                },
            );
        }
        self.cursor = self.cursor.max(page.next_seq);
    }

    fn view(&self) -> BTreeMap<String, RowView> {
        self.rows
            .iter()
            .map(|(k, r)| (k.clone(), r.view.clone()))
            .collect()
    }
}

/// One feed page after `after`, read like `GET /v1/accounts/{id}/changes` (tenant transaction, RLS).
async fn pull(pool: &PgPool, after: i64, limit: u32) -> FeedPage {
    let mut tx = pool.begin().await.expect("begin");
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(ORG_A)
        .execute(&mut *tx)
        .await
        .expect("tenant");
    let page = changes_after(&mut tx, acct(), after, limit)
        .await
        .expect("changes");
    tx.commit().await.expect("commit");
    // Feed contract: strictly increasing positions after the requested one; `next_seq` is the last of them.
    let mut last = after;
    for c in &page.changes {
        assert!(c.seq > last, "feed positions increase");
        last = c.seq;
    }
    assert_eq!(page.next_seq, last, "next_seq is the last position");
    page
}

// ---------------------------------------------------------------- worker

#[derive(Clone, Debug, PartialEq, Eq)]
struct Worker {
    owner: String,
    epoch: i64,
}

struct World<'a> {
    seed: u64,
    db: PgPool,
    pool: PgPool,
    clock: Arc<AtomicI64>,
    w: &'a Watched<'a>,
    send_store: &'a PgSendStore,
    current: Option<Worker>,
    zombie: Option<Worker>,
    workers: u32,
    last_epoch: i64,
    revoked: bool,
    reconcile_next: bool,
    last_reconciled: Option<i64>,
    gate: HintGate,
}

impl<'a> World<'a> {
    fn now(&self) -> i64 {
        self.clock.load(Ordering::SeqCst)
    }
    fn advance(&self, ms: i64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }
    fn store(&self, w: &Worker) -> PgSyncStore {
        let clock = self.clock.clone();
        PgSyncStore::new(
            self.pool.clone(),
            FieldKeyring::derive(org(), &[(1, ROOT)], 1).expect("keyring"),
            SyncLease {
                organization: org(),
                account: acct(),
                owner: w.owner.clone(),
                epoch: w.epoch,
            },
        )
        .with_clock(move || clock.load(Ordering::SeqCst))
    }
    fn sends(&self) -> SendEngine<'_, Watched<'a>, PgSendStore> {
        SendEngine::new(self.w, self.send_store, SEND)
    }

    /// Makes sure a live worker drives the account (unless revoked): renew, or take over a free or expired lease.
    async fn ensure_worker(&mut self) -> bool {
        if self.revoked {
            return false;
        }
        if let Some(w) = self.current.clone() {
            if renew(&self.pool, &w, self.now()).await {
                return true;
            }
            // The lease expired while the worker stalled: it is a zombie now.
            self.zombie = Some(w);
            self.current = None;
        }
        self.workers += 1;
        let owner = format!("worker-{}", self.workers);
        let Some(epoch) = claim(&self.pool, &owner, self.now()).await else {
            return false; // still held by a crashed worker until it expires
        };
        assert!(
            epoch > self.last_epoch,
            "seed {}: every takeover raises the epoch",
            self.seed
        );
        self.last_epoch = epoch;
        let w = Worker { owner, epoch };
        self.current = Some(w);
        // A new holder first recovers sends its predecessor left mid-submission (never resubmitted).
        self.sends()
            .recover(&account())
            .await
            .expect("recover sends");
        true
    }

    /// One sync run of the current worker, maybe crashing at a random point. `Err(())` when the lease was lost.
    async fn sync_tick(&mut self, rng: &mut Rng, crash: bool) -> Result<bool, ()> {
        let Some(w) = self.current.clone() else {
            return Ok(false);
        };
        let reconcile = self.reconcile_next
            || ReconcilePolicy::every(300_000).due(self.last_reconciled, self.now(), false);
        let store = self.store(&w);
        let pages = 1 + u32::try_from(rng.below(8)).expect("pages");
        let run = async {
            let mut e = InitialSync::resume(
                self.w,
                &store,
                &NoBodies,
                account(),
                SyncConfig::default().prefetch_bodies(0),
            )
            .await?;
            if reconcile {
                e.reconcile();
            }
            sync_until_caught_up(&mut e, pages).await
        };
        let result = if crash {
            match tokio::time::timeout(Duration::from_micros(rng.below(6_000)), run).await {
                Ok(r) => r,
                Err(_) => return Ok(false), // the worker process died mid-run; the next run resumes
            }
        } else {
            run.await
        };
        match result {
            Ok(report) => {
                if reconcile {
                    self.reconcile_next = false;
                    self.last_reconciled = Some(self.now());
                }
                Ok(report.caught_up)
            }
            Err(SyncError::Store(StoreError::Fenced)) => {
                self.zombie = self.current.take();
                Err(())
            }
            // Provider failure, a moved checkpoint, a lost reply: retried by the next run from the stored checkpoint.
            Err(_) => Ok(false),
        }
    }

    /// The old holder wakes up and tries to write: it must be fenced and change nothing.
    async fn zombie_tick(&mut self) {
        let Some(z) = self.zombie.clone() else { return };
        if self.current.as_ref() == Some(&z) {
            return;
        }
        let before = event_total(&self.db).await;
        let store = self.store(&z);
        let r = async {
            let mut e = InitialSync::resume(
                self.w,
                &store,
                &NoBodies,
                account(),
                SyncConfig::default().prefetch_bodies(0),
            )
            .await?;
            e.reconcile();
            // A step that only restarts the snapshot (a refused page token) commits nothing; the next one tries to.
            for _ in 0..3 {
                let report = e.step().await?;
                assert!(
                    report.restarted,
                    "seed {}: a zombie worker committed a sync page",
                    self.seed
                );
            }
            Ok::<(), SyncError>(())
        }
        .await;
        assert!(
            r.is_err(),
            "seed {}: a zombie worker kept running",
            self.seed
        );
        if let Err(SyncError::Store(e)) = r {
            assert_eq!(
                e,
                StoreError::Fenced,
                "seed {}: zombie store refusal",
                self.seed
            );
        }
        assert_eq!(
            event_total(&self.db).await,
            before,
            "seed {}: a zombie wrote change events",
            self.seed
        );
    }

    /// The current worker submits due sends; a crash mid-submission kills the process: it never comes back, its
    /// lease stays until it expires and the next holder recovers what it left `submitting`.
    async fn submit_tick(&mut self, rng: &mut Rng, crash: bool) {
        if self.current.is_none() {
            return;
        }
        let now = Timestamp(self.now());
        let sends = self.sends();
        let a = account();
        let run = sends.submit_due(&a, now, 5);
        if crash {
            if tokio::time::timeout(Duration::from_micros(rng.below(4_000)), run)
                .await
                .is_err()
            {
                self.current = None;
            }
        } else {
            let _ = run.await;
        }
    }

    /// Push hints from the provider: lost, duplicated or delivered during a run; coalesced into runs.
    async fn hints(&mut self, rng: &mut Rng) {
        let n = rng.below(4); // 0 = lost
        if n == 0 || !self.gate.hint() {
            return;
        }
        let mut runs = 0;
        loop {
            runs += 1;
            // A lost lease ends the run; the gate is released either way.
            let _ = self.sync_tick(rng, false).await;
            // Duplicate hints arriving during the run coalesce into exactly one follow-up run.
            let during = if runs == 1 { n - 1 } else { 0 };
            for _ in 0..during {
                assert!(!self.gate.hint(), "seed {}: one run at a time", self.seed);
            }
            if !self.gate.finished() {
                break;
            }
        }
        assert!(
            runs <= 2,
            "seed {}: hints during a run coalesce into one follow-up",
            self.seed
        );
        assert!(!self.gate.running());
    }
}

// ---------------------------------------------------------------- the suite

#[tokio::test]
async fn sync_chaos_converges_without_loss_or_duplicate_send() {
    let seeds: u64 = std::env::var("TOWHOM_CHAOS_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(6);
    let server = TestServer::start().await.expect("test database");
    for seed in 1..=seeds {
        let db = server.fresh_db().await.expect("db");
        chaos_run(seed, db).await;
    }
}

async fn chaos_run(seed: u64, db: PgPool) {
    let mut rng = Rng(0xc4a0_5000 ^ seed.wrapping_mul(0x1000_0000_01b3));
    setup(&db).await;
    let pool = app_pool(&db).await;
    let clock = Arc::new(AtomicI64::new(T0));

    // The first worker enumerates the mailboxes; the fake provider uses the backend's folder ids.
    let epoch = claim(&pool, "worker-0", T0).await.expect("first lease");
    let first = Worker {
        owner: "worker-0".to_owned(),
        epoch,
    };
    let folder = |id: &str, role: FolderRole| RemoteFolder {
        provider_id: OpaqueId::new(id).expect("folder"),
        name: id.to_owned(),
        path: None,
        parent: None,
        role: Some(role),
        uidvalidity: None,
    };
    let keys = FieldKeyring::derive(org(), &[(1, ROOT)], 1).expect("keyring");
    let c2 = clock.clone();
    let (map, _) = PgSyncStore::new(
        pool.clone(),
        keys,
        SyncLease {
            organization: org(),
            account: acct(),
            owner: first.owner.clone(),
            epoch,
        },
    )
    .with_clock(move || c2.load(Ordering::SeqCst))
    .sync_folders(
        &account(),
        &[
            folder("INBOX", FolderRole::Inbox),
            folder("Trash", FolderRole::Trash),
            folder("Drafts", FolderRole::Drafts),
        ],
    )
    .await
    .expect("folders");
    let (inbox, trash, drafts) = (
        map.get("INBOX").expect("inbox"),
        map.get("Trash").expect("trash"),
        map.get("Drafts").expect("drafts"),
    );

    let p = FakeProvider::new(1 + rng.below(6) as usize);
    p.add_account(
        FakeAccount::new(
            org(),
            acct(),
            Capabilities {
                drafts: true,
                ..Capabilities::default()
            },
            inbox,
            trash,
        )
        .with_drafts(drafts),
    );
    let mut next_msg = 1u32;
    let mut live: Vec<u32> = Vec::new();
    for _ in 0..rng.below(25) {
        p.deliver(&account(), msg(next_msg, inbox), raw(next_msg));
        live.push(next_msg);
        next_msg += 1;
    }
    let watched = Watched {
        inner: &p,
        delivered: Mutex::new(BTreeSet::new()),
        duplicates: AtomicU32::new(0),
    };
    let send_store = PgSendStore::new(pool.clone());
    let mut world = World {
        seed,
        db: db.clone(),
        pool: pool.clone(),
        clock,
        w: &watched,
        send_store: &send_store,
        current: Some(first),
        zombie: None,
        workers: 0,
        last_epoch: epoch,
        revoked: false,
        reconcile_next: false,
        last_reconciled: None,
        gate: HintGate::new(),
    };
    let mut clients = [Client::default(), Client::default()];
    let mut next_action = 1u64;
    let mut next_draft = 1u64;
    let mut next_op = 1u64;
    let mut ops: Vec<u64> = Vec::new();
    let mut revoke_cancelled: BTreeSet<OperationId> = BTreeSet::new();

    for _step in 0..STEPS {
        world.advance(i64::try_from(rng.below(5_000)).expect("ms"));
        match rng.below(100) {
            // --- provider side: other clients and incoming mail.
            0..=13 => {
                p.deliver(&account(), msg(next_msg, inbox), raw(next_msg));
                live.push(next_msg);
                next_msg += 1;
                world.hints(&mut rng).await;
            }
            14..=17 if !live.is_empty() => {
                let i = rng.below(live.len() as u64) as usize;
                p.vanish(&account(), &key(live.swap_remove(i)));
                world.hints(&mut rng).await;
            }
            18..=19 => p.invalidate_cursors(&account()),
            20..=22 => {
                let op = if rng.chance(50) {
                    Op::Bootstrap
                } else {
                    Op::Changes
                };
                p.script(
                    &account(),
                    op,
                    ScriptedFailure::new(ProviderErrorKind::Transient),
                );
            }
            // --- user actions through the backend: desired state, lost reply after the side effect, two devices.
            23..=32 if !live.is_empty() => {
                let n = live[rng.below(live.len() as u64) as usize];
                let action = match rng.below(5) {
                    0 | 1 => ProviderAction::SetSeen(rng.chance(50)),
                    2 | 3 => ProviderAction::SetFlagged(rng.chance(50)),
                    _ => ProviderAction::Trash,
                };
                let cmd = ProviderCommand::new(
                    action_op(next_action),
                    ProviderRef::new(account(), key(n)),
                    action,
                );
                next_action += 1;
                if rng.chance(30) {
                    p.script(
                        &account(),
                        Op::Apply,
                        ScriptedFailure::new(ProviderErrorKind::Transient).effect(Effect::After),
                    );
                    assert!(
                        watched.apply(&cmd).await.is_err(),
                        "seed {seed}: reply lost"
                    );
                    // The outbox retries the same desired state: the side effect already happened, nothing changes.
                    let again = watched.apply(&cmd).await.expect("retry");
                    assert!(
                        !again.applied,
                        "seed {seed}: a desired-state retry is a no-op"
                    );
                } else {
                    watched.apply(&cmd).await.expect("apply");
                }
                // The other device disagrees right after (read/star: last accepted intent wins).
                if rng.chance(25)
                    && let ProviderAction::SetSeen(b) = action
                {
                    let other = ProviderCommand::new(
                        action_op(next_action),
                        ProviderRef::new(account(), key(n)),
                        ProviderAction::SetSeen(!b),
                    );
                    next_action += 1;
                    watched.apply(&other).await.expect("other device");
                }
                world.hints(&mut rng).await;
            }
            // --- drafts and sends.
            33..=36 if !world.revoked => {
                let d = next_draft;
                next_draft += 1;
                world
                    .sends()
                    .create_draft(&account(), draft_id(d), member(), &draft(&format!("d{d}")))
                    .await
                    .expect("draft");
            }
            37..=42 if !world.revoked && next_draft > 1 => {
                let d = 1 + rng.below(next_draft - 1);
                let Some(rec) = send_store
                    .draft(&account(), draft_id(d))
                    .await
                    .expect("draft")
                else {
                    continue;
                };
                // A new key, or a replay of an earlier one (same payload → the first record).
                let (k, digest) = if !ops.is_empty() && rng.chance(25) {
                    let o = ops[rng.below(ops.len() as u64) as usize];
                    (format!("k{o}"), u8::try_from(o % 251).expect("digest"))
                } else {
                    (
                        format!("k{next_op}"),
                        u8::try_from(next_op % 251).expect("digest"),
                    )
                };
                let req = SendRequest {
                    operation: op(next_op),
                    draft: draft_id(d),
                    draft_revision: rec.revision,
                    idempotency_key: k,
                    digest: [digest; 32],
                    requested_by: member(),
                    undo_window_ms: None,
                };
                let now = Timestamp(world.now());
                let r = if rng.chance(50) {
                    world.sends().request_send(&account(), &req, now).await
                } else {
                    let at = Timestamp(now.0 + i64::try_from(rng.below(60_000)).expect("ms"));
                    world.sends().schedule_send(&account(), &req, at, now).await
                };
                if let Ok(s) = r
                    && s.operation == op(next_op)
                {
                    ops.push(next_op);
                }
                next_op += 1;
            }
            43..=44 if !ops.is_empty() => {
                let o = ops[rng.below(ops.len() as u64) as usize];
                let _ = world.sends().cancel(&account(), op(o)).await;
            }
            45..=47 => {
                let f = match rng.below(4) {
                    0 | 1 => ScriptedFailure::new(ProviderErrorKind::AmbiguousSubmission)
                        .effect(Effect::After),
                    2 => ScriptedFailure::new(ProviderErrorKind::Transient),
                    _ => ScriptedFailure::new(ProviderErrorKind::Unauthorized),
                };
                p.script(&account(), Op::Submit, f);
            }
            48..=49 if next_draft > 1 => {
                // Another client edits a draft: IMAP/JMAP messages are immutable, the old copy is gone.
                let d = 1 + rng.below(next_draft - 1);
                if let Some(rec) = send_store
                    .draft(&account(), draft_id(d))
                    .await
                    .expect("draft")
                {
                    p.vanish(&account(), &rec.key);
                }
            }
            // --- workers: runs, crashes, stalls, zombies.
            50..=61 => {
                if world.ensure_worker().await {
                    let crash = rng.chance(20);
                    let _ = world.sync_tick(&mut rng, crash).await;
                }
            }
            62..=69 => {
                if world.ensure_worker().await {
                    let crash = rng.chance(20);
                    world.submit_tick(&mut rng, crash).await;
                }
            }
            70..=72 => {
                // The worker stalls past its lease (GC pause, network partition): the lease expires.
                world
                    .advance((LEASE_S + 1) * 1_000 + i64::try_from(rng.below(30_000)).expect("ms"));
            }
            73..=75 => world.zombie_tick().await,
            76 if !world.revoked => {
                // Credential revocation: scheduled sends are cancelled, the worker gives the lease back and no
                // worker may claim the account until it reconnects.
                set_connection_state(&db, "auth_required").await;
                let cancelled = world
                    .sends()
                    .cancel_scheduled(&account(), ScheduleCancel::CredentialsRevoked)
                    .await
                    .expect("cancel scheduled");
                revoke_cancelled.extend(cancelled.iter().map(|s| s.operation));
                if let Some(w) = world.current.take() {
                    assert!(release(&pool, &w).await, "seed {seed}: release");
                    world.zombie = Some(w);
                }
                world.revoked = true;
                world.workers += 1;
                assert_eq!(
                    claim(&pool, &format!("worker-{}", world.workers), world.now()).await,
                    None,
                    "seed {seed}: a revoked account is never claimed"
                );
                assert!(
                    send_store
                        .in_state(&account(), SendState::Scheduled)
                        .await
                        .expect("scheduled")
                        .is_empty(),
                    "seed {seed}: a scheduled send survived the revocation"
                );
            }
            77..=78 if world.revoked => {
                set_connection_state(&db, "connected").await;
                world.revoked = false;
                world.reconcile_next = true; // on reconnect
            }
            // --- clients: pull, crash before the local commit, redelivered old pages, lost wake-ups.
            79..=95 => {
                let c = &mut clients[rng.below(2) as usize];
                let page = pull(&pool, c.cursor, 1 + rng.below(20) as u32).await;
                match rng.below(10) {
                    0 | 1 => {} // crashed before the local transaction committed: nothing applied
                    2 if !c.seen.is_empty() => {
                        // An old page delivered again (reordered/duplicate): changes nothing.
                        let old = c.seen[rng.below(c.seen.len() as u64) as usize].clone();
                        let before = c.clone();
                        c.apply(&old);
                        assert_eq!(
                            c.view(),
                            before.view(),
                            "seed {seed}: a redelivered page changed the projection"
                        );
                        assert_eq!(c.cursor, before.cursor, "seed {seed}: cursor went back");
                    }
                    _ => {
                        c.apply(&page);
                        c.seen.push(page);
                        if c.seen.len() > 8 {
                            c.seen.remove(0);
                        }
                    }
                }
            }
            _ => {} // a lost hint or a lost live wake-up
        }
    }

    // ---- quiet provider: reconnect, let every due send run, sync and pull to the end.
    if world.revoked {
        set_connection_state(&db, "connected").await;
        world.revoked = false;
        world.reconcile_next = true;
    }
    let mut caught_up = 0;
    for _ in 0..400 {
        world.advance(30_000);
        if !world.ensure_worker().await {
            continue;
        }
        world.submit_tick(&mut rng, false).await;
        match world.sync_tick(&mut rng, false).await {
            Ok(true) => caught_up += 1,
            _ => caught_up = 0,
        }
        let due = send_store
            .due(&account(), Timestamp(world.now()), 10)
            .await
            .expect("due");
        // Three caught-up runs in a row: any queued `changes` failure has fired (a queued `bootstrap` or
        // `submit` one no longer matters; the provider read below retries through it).
        if caught_up >= 3 && due.is_empty() {
            break;
        }
    }
    assert!(caught_up >= 3, "seed {seed}: sync never caught up");
    world.zombie_tick().await;

    // provider = backend
    let want = provider_rows(&p);
    let (by_id, by_key) = backend_rows(&db).await;
    assert_eq!(
        by_key, want,
        "seed {seed}: backend metadata = provider state"
    );
    let keys: BTreeSet<String> = live
        .iter()
        .map(|n| provider_sync::key::key_text(&key(*n)))
        .collect();
    let synced: BTreeSet<String> = by_key
        .keys()
        .filter(|k| k.starts_with("jmap:"))
        .cloned()
        .collect();
    assert!(
        keys.iter().all(|k| synced.contains(k)),
        "seed {seed}: no missed message"
    );
    assert_eq!(
        synced.len(),
        keys.len(),
        "seed {seed}: no resurrected message"
    );

    // backend = every client
    for (i, c) in clients.iter_mut().enumerate() {
        loop {
            let page = pull(&pool, c.cursor, 50).await;
            let more = page.has_more;
            let empty = page.changes.is_empty();
            c.apply(&page);
            if !more && empty {
                break;
            }
        }
        assert_eq!(
            c.view(),
            by_id,
            "seed {seed}: client {i} projection = backend"
        );
    }

    // Feed: per message, revisions only move forward (a delete carries the last revision).
    let log = sqlx::query(
        "SELECT entity_id::text, kind, entity_revision FROM change_log
          WHERE mailbox_account_id = $1::uuid AND kind LIKE 'message.%' ORDER BY seq",
    )
    .bind(ACCT_A)
    .fetch_all(&db)
    .await
    .expect("log");
    let mut last: BTreeMap<String, i64> = BTreeMap::new();
    for r in log {
        let (entity, kind, rev): (String, String, i64) = (r.get(0), r.get(1), r.get(2));
        let prev = last.insert(entity, rev).unwrap_or(0);
        if kind == "message.deleted" {
            assert!(rev >= prev, "seed {seed}: delete revision went back");
        } else {
            assert!(
                rev > prev,
                "seed {seed}: message revision did not move forward"
            );
        }
    }

    // Sends: no automatic duplicate, no silent loss.
    assert_eq!(
        watched.duplicates.load(Ordering::SeqCst),
        0,
        "seed {seed}: a possibly delivered send was submitted again"
    );
    let delivered = watched.delivered();
    assert_eq!(
        p.sent_count(&account()),
        delivered.len() as u64,
        "seed {seed}: one provider submission per delivered send"
    );
    let mut states = BTreeMap::new();
    for o in &ops {
        let s = send_store
            .send(&account(), op(*o))
            .await
            .expect("send")
            .expect("recorded send");
        let was_delivered = delivered.contains(&s.operation);
        match s.state {
            SendState::Accepted | SendState::SentReconciled => assert!(
                was_delivered,
                "seed {seed}: {:?} reported accepted but never delivered",
                s.operation
            ),
            SendState::UnknownOutcome => {} // maybe delivered: reconciled against Sent, never resent
            other => assert!(
                !was_delivered,
                "seed {seed}: delivered send {:?} reported {other:?}",
                s.operation
            ),
        }
        if revoke_cancelled.contains(&s.operation) {
            assert_eq!(
                s.state,
                SendState::Cancelled,
                "seed {seed}: revoked stays cancelled"
            );
            assert_eq!(s.result_code.as_deref(), Some("credentials_revoked"));
        }
        assert!(
            !matches!(
                s.state,
                SendState::Submitting | SendState::PendingUndo | SendState::Scheduled
            ),
            "seed {seed}: send {:?} left {:?}",
            s.operation,
            s.state
        );
        *states.entry(format!("{:?}", s.state)).or_insert(0u32) += 1;
    }
    let no_content: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM change_log WHERE safe_payload::text LIKE '%' || $1 || '%'",
    )
    .bind(CANARY)
    .fetch_one(&db)
    .await
    .expect("canary");
    assert_eq!(no_content, 0, "seed {seed}: no body in the feed (I-06)");
    eprintln!(
        "chaos seed {seed}: {} messages live, {} workers, {} events, sends {states:?}, delivered {}",
        live.len(),
        world.workers + 1,
        event_total(&db).await,
        delivered.len()
    );
    pool.close().await;
}

// ---------------------------------------------------------------- P20.12: a folder that refuses to open

/// Live rows: provider key → (row id, folders).
async fn placed(db: &PgPool) -> BTreeMap<String, (String, Vec<String>)> {
    let (by_id, _) = backend_rows(db).await;
    let ids: Vec<(String, String)> =
        sqlx::query_as("SELECT provider_key, id::text FROM messages WHERE deleted_at IS NULL")
            .fetch_all(db)
            .await
            .expect("ids");
    ids.into_iter()
        .map(|(key, id)| {
            let folders = by_id[&id].2.clone();
            (key, (id, folders))
        })
        .collect()
}

async fn refusing_store(db: &PgPool) -> (PgSyncStore, GmailAccount) {
    setup(db).await;
    let pool = app_pool(db).await;
    let epoch = claim(&pool, "worker-1", T0).await.expect("lease");
    let store = PgSyncStore::new(
        pool,
        FieldKeyring::derive(org(), &[(1, ROOT)], 1).expect("keyring"),
        SyncLease {
            organization: org(),
            account: acct(),
            owner: "worker-1".to_owned(),
            epoch,
        },
    )
    .with_clock(|| T0 + 1_000);
    let mut g = GmailBox::default();
    g.add(1, "fatura", &[INBOX, LABEL]);
    g.add(2, "ba\u{15f}ka", &[INBOX]);
    g.add(3, "silinen", &[TRASH]);
    (store, GmailAccount::start(g, account()).await)
}

#[tokio::test]
async fn one_refused_open_in_a_snapshot_removes_no_row() {
    let server = TestServer::start().await.expect("test database");
    for refused in [TRASH, INBOX, LABEL] {
        let db = server.fresh_db().await.expect("db");
        let (store, mail) = refusing_store(&db).await;
        let (adapter, listed) = mail.adapter().await;
        let (map, _) = store.sync_folders(&account(), &listed).await.expect("map");
        adapter.use_folder_map(map.iter());
        let config = SyncConfig::default();
        let mut engine = InitialSync::resume(&adapter, &store, &NoBodies, account(), config)
            .await
            .expect("engine");
        sync_until_caught_up(&mut engine, 10).await.expect("sync");
        let before = placed(&db).await;
        assert_eq!(before.len(), 3);
        let events = event_total(&db).await;

        // First the adapter that listed the folder before, then one that starts anew.
        mail.refuse(refused, 1);
        engine.reconcile();
        sync_until_caught_up(&mut engine, 10).await.expect("known");
        let fresh = mail.mapped(&map).await;
        mail.refuse(refused, 1);
        let mut engine = InitialSync::resume(&fresh, &store, &NoBodies, account(), config)
            .await
            .expect("engine");
        engine.reconcile();
        sync_until_caught_up(&mut engine, 10).await.expect("fresh");
        assert_eq!(mail.refusals_left(), 0);
        assert_eq!(placed(&db).await, before, "{refused}");
        assert_eq!(event_total(&db).await, events, "{refused}");

        // Deleted at the provider after all: gone within one run.
        mail.server().mails.retain(|m| m.id != 3);
        engine.step().await.expect("delta");
        assert_eq!(placed(&db).await.len(), 2);
    }
}

#[tokio::test]
async fn a_folder_that_refuses_every_run_stops_neither_the_account_nor_starts_snapshots() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    let (store, mail) = refusing_store(&db).await;
    let (adapter, listed) = mail.adapter().await;
    let (map, _) = store.sync_folders(&account(), &listed).await.expect("map");
    adapter.use_folder_map(map.iter());
    let mut engine = InitialSync::resume(
        &adapter,
        &store,
        &NoBodies,
        account(),
        SyncConfig::default(),
    )
    .await
    .expect("engine");
    sync_until_caught_up(&mut engine, 10).await.expect("sync");
    let before = placed(&db).await;
    let generation = engine.checkpoint().generation;
    let label = map.get(LABEL).expect("label").to_string();

    mail.refuse(LABEL, 1_000);
    for run in 1..=10u64 {
        // Every third new message carries the label too.
        let to: &[&'static str] = if run % 3 == 0 {
            &[INBOX, LABEL]
        } else {
            &[INBOX]
        };
        mail.server().add(100 + run, "yeni", to);
        let r = sync_until_caught_up(&mut engine, 10).await.expect("run");
        assert!(!r.restarted && r.caught_up, "run {run}: {r:?}");
        assert_eq!(engine.checkpoint().generation, generation);
        let now = placed(&db).await;
        assert_eq!(now.len(), 3 + usize::try_from(run).expect("small"));
        assert!(before.iter().all(|(k, row)| now.get(k) == Some(row)));
    }
    assert_eq!(mail.refusals_left(), 1_000 - 10);

    // It opens again: what happened there meanwhile arrives with the next run.
    mail.end_refusals();
    mail.server().take(1, LABEL);
    sync_until_caught_up(&mut engine, 10).await.expect("run");
    let labelled: Vec<String> = placed(&db)
        .await
        .into_iter()
        .filter(|(_, (_, folders))| folders.contains(&label))
        .map(|(key, _)| key)
        .collect();
    assert_eq!(labelled.len(), 3, "{labelled:?}");
    assert!(labelled.iter().all(|k| k.contains(":10")), "{labelled:?}");
    assert_eq!(engine.checkpoint().generation, generation);
}
