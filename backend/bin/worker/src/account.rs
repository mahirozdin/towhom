// SPDX-License-Identifier: AGPL-3.0-only
//! One leased account (P8.14; blueprint §8.1–§8.5; `.claude/rules/sync-send.md`).
//!
//! [`AccountWorker`] runs the provider-sync pieces for the account of one held lease. Every write goes through the
//! lease fence (the stores' and [`crate::jobs`]'s), so after a takeover this worker can no longer change anything.
//! Provider calls are fenced too ([`AccountWorker::keep_lease`]): before each phase of a cycle, each action job, each
//! backfill step and each submission the lease is renewed (or, without a renewal setting, checked), so a worker whose
//! lease expired or was taken over stops before its next provider call instead of at the end of the cycle.
//!
//! **User work first (P20.06; ADR-0032).** The user's actions and due sends run before the delta, after every committed
//! page, beside every longer piece of background work ([`AccountWorker::alongside`]: a listing, the classification, the
//! backfill, the wait for a provider notice) and while the sync itself fails. Neither side is ever dropped for the
//! other: a cut submission would have an unknown outcome, and a cut IDLE would leave its connection unusable.

use std::collections::HashSet;
use std::pin::pin;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use domain::command::SendState;
use domain::id::{FolderId, OperationId};
use domain::mail::Timestamp;
use provider_core::{
    AccountRef, FetchFields, ProviderAdapter, ProviderError, ProviderErrorKind, ProviderKey,
    ProviderRef, RemoteChange, RemoteMessage,
};
use provider_sync::backfill::{Backfill, BackfillStatus};
use provider_sync::pg::{PgSendStore, PgSyncStore, SyncLease};
use provider_sync::pipeline::{HintGate, ReconcilePolicy, RunReport};
use provider_sync::send::{
    DRAFT_CHANGED, ScheduleCancel, SendConfig, SendEngine, SendRecord, SendStore,
    retryable_before_submission, send_state_code,
};
use provider_sync::{
    Applied, BodySink, Checkpoint, InitialSync, StoreError, SyncConfig, SyncStore,
};
use sqlx::postgres::PgPool;
use storage::changes::{self, NewChange, SafePayload};
use storage::field::FieldKeyring;
use storage::jobs::{Backoff, FailOutcome, Failure, JobQueue, Lane, LeasedJob};

use crate::WorkerError;
use crate::actions::{ActionResult, ActionRun, MovedRows, run_action};
use crate::connector::{MailboxAdapter, list_confirmed};
use crate::decide::{ClassifyPass, Decisions, RescorePass};
use crate::jobs::{
    BACKFILL_JOB, complete_job, fence, open_backfill, seal_backfill, tenant_tx, yield_job,
};
use crate::vitals::Vitals;
use connection_manager::lease::{AccountLease, LeaseManager};

/// Job type of a recorded action (`service::actions::ACTION_JOB`).
pub const ACTION_JOB: &str = "mail.action";
/// Change kind that tells the user's clients an operation changed (a paused or cancelled scheduled send).
pub const OPERATION_UPDATED: &str = "operation.updated";

/// How often the removal of a sent draft is tried (P20.04b); then the draft stays where it is.
pub const DRAFT_REMOVE_ATTEMPTS: i32 = 5;

/// How often the worker tries to file a missing Sent copy (P20.20); then the send stays `accepted` with its draft. [TARGET]
pub const SENT_COPY_ATTEMPTS: i32 = 5;
/// The first try comes this long after the submission's Sent check (seconds), so the sync has had time to find a copy
/// that is there; each further try waits twice as long. [TARGET]
const SENT_COPY_AFTER_SECS: i32 = 180;

/// How many short waits follow a send whose copy the sync has not found in Sent (P22.45). [TARGET]
pub const SENT_ROUNDS: u32 = 4;

/// Time source (Unix ms).
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Per-account settings.
#[derive(Clone, Copy, Debug)]
pub struct AccountConfig {
    /// Page budget of one delta run.
    pub max_pages: u32,
    /// Periodic reconciliation.
    pub reconcile: ReconcilePolicy,
    /// Snapshot body prefetch.
    pub sync: SyncConfig,
    /// Send engine settings.
    pub send: SendConfig,
    /// Sends submitted per cycle at most.
    pub send_limit: u32,
    /// `mail.action` jobs per cycle at most.
    pub action_limit: u32,
    /// Provider batch chunk size.
    pub max_per_chunk: usize,
    /// Backfill steps per cycle.
    pub backfill_steps: u32,
    /// Lease of a claimed job (ms).
    pub job_lease_ms: u64,
    /// Delay before a backfill that failed a step or is paused is looked at again (ms).
    pub backfill_retry_ms: i64,
    /// How often due user work is looked for while background work or the wait for a notice is running (P20.06).
    pub user_work_every: Duration,
    /// How often the wait for a notice looks whether somebody has the app open (P21.17).
    pub watched_every: Duration,
    /// Length of the next [`SENT_ROUNDS`] waits after a send whose Sent copy is not there yet (P22.45).
    pub sent_round: Duration,
}

impl Default for AccountConfig {
    fn default() -> Self {
        Self {
            max_pages: provider_sync::pipeline::DEFAULT_MAX_PAGES,
            reconcile: ReconcilePolicy::every(6 * 3_600_000),
            sync: SyncConfig::default(),
            send: SendConfig::default(),
            send_limit: 50,
            action_limit: 20,
            max_per_chunk: 100,
            backfill_steps: 4,
            job_lease_ms: 120_000,
            backfill_retry_ms: 60_000,
            // [TARGET] a due send or a new action wakes an idle worker within 2 seconds (ADR-0032).
            user_work_every: Duration::from_secs(2),
            // [TARGET] with the 5 s rounds of the IMAP wait: mail is found within seconds of opening the app.
            watched_every: Duration::from_secs(5),
            // [TARGET] a provider that files the copy itself does so within seconds of the accept.
            sent_round: Duration::from_secs(3),
        }
    }
}

/// What one cycle did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CycleReport {
    /// The delta run, when one ran.
    pub delta: Option<RunReport>,
    /// A reconciliation snapshot was started.
    pub reconciled: bool,
    /// Scheduled sends paused because their draft vanished (seen by the delta or right before the submission).
    pub paused: Vec<SendRecord>,
    /// `mail.action` outcomes.
    pub actions: Vec<ActionResult>,
    /// Backfill bodies fetched.
    pub backfilled: u64,
    /// Sends submitted (whatever their outcome).
    pub submitted: Vec<SendRecord>,
    /// Accepted sends whose copy was found in Sent (`sent_reconciled`).
    pub confirmed: Vec<SendRecord>,
    /// P20.20: accepted sends whose Sent copy is settled (filed, already there, or nothing to file).
    pub copies_settled: u32,
    /// P20.04b: reconciled sends whose provider draft is settled (removed, already gone, or nothing to remove).
    pub drafts_settled: u32,
    /// P12.04: the account's snoozes and follow-ups that fell due or were closed by their reply.
    pub reminders: service::reminders::ReminderPass,
    /// P10.12: the classification pass (new mail first), when the worker has a decision client.
    pub classified: crate::decide::ClassifyPass,
    /// P10.12: the account's `box.rescore` jobs, when the worker has a decision client.
    pub rescored: crate::decide::RescorePass,
}

/// The message keys that this worker's own moves replaced (P20.10), until a page read after them is stored. Holding the
/// lock keeps a page commit and an action apart: a delta that saw both ends of a move would otherwise replace the row
/// before the action wrote its new key.
type MovedAway = tokio::sync::Mutex<HashSet<ProviderKey>>;

/// The sync store, recording the provider keys that vanished in committed change pages (the draft keys a
/// scheduled send may be waiting on) and leaving out what a page still reports under a key in [`MovedAway`].
struct Recording<'s> {
    inner: &'s PgSyncStore,
    moved_away: &'s MovedAway,
    vanished: Mutex<Vec<ProviderKey>>,
    vitals: &'s Vitals,
}

impl SyncStore for Recording<'_> {
    async fn checkpoint(&self, account: &AccountRef) -> Result<Option<Checkpoint>, StoreError> {
        self.inner.checkpoint(account).await
    }

    async fn commit_snapshot_page(
        &self,
        account: &AccountRef,
        expected: Option<&Checkpoint>,
        messages: &[RemoteMessage],
        unreadable: &[FolderId],
        next: &Checkpoint,
        sweep: bool,
    ) -> Result<Applied, StoreError> {
        let gone = self.moved_away.lock().await;
        let messages: Vec<RemoteMessage> = messages
            .iter()
            .filter(|m| !gone.contains(&m.key))
            .cloned()
            .collect();
        let applied = self
            .inner
            .commit_snapshot_page(account, expected, &messages, unreadable, next, sweep)
            .await?;
        drop(gone);
        self.vitals.tick();
        Ok(applied)
    }

    async fn commit_changes(
        &self,
        account: &AccountRef,
        expected: Option<&Checkpoint>,
        changes: &[RemoteChange],
        unreadable: &[FolderId],
        next: &Checkpoint,
    ) -> Result<Applied, StoreError> {
        let mut gone = self.moved_away.lock().await;
        let changes: Vec<RemoteChange> = changes
            .iter()
            .filter(|c| !matches!(c, RemoteChange::Upsert(m) if gone.contains(&m.key)))
            .cloned()
            .collect();
        let applied = self
            .inner
            .commit_changes(account, expected, &changes, unreadable, next)
            .await?;
        if next.caught_up() {
            // Every later page is read after those moves.
            gone.clear();
        }
        drop(gone);
        self.vitals.tick();
        let mut v = self.vanished.lock().unwrap_or_else(|e| e.into_inner());
        v.extend(changes.iter().filter_map(|c| match c {
            RemoteChange::Vanished(k) => Some(k.clone()),
            RemoteChange::Upsert(_) => None,
        }));
        Ok(applied)
    }
}

/// The worker side of one held account lease.
pub struct AccountWorker<A, B> {
    pool: PgPool,
    owner: String,
    lease: AccountLease,
    adapter: A,
    bodies: B,
    store: PgSyncStore,
    sends: PgSendStore,
    queue: JobQueue,
    keys: FieldKeyring,
    config: AccountConfig,
    gate: HintGate,
    last_reconciled: Option<i64>,
    reconnected: bool,
    clock: Clock,
    renewal: Option<(Arc<LeaseManager>, u64)>,
    vitals: Arc<Vitals>,
    decisions: Option<Decisions>,
    push: service::reminders::PushGateways,
    /// The adapter has a folder map (user work needs it).
    mapped: AtomicBool,
    /// The last sync attempt failed at the provider. A transient failure of user work then costs no attempt.
    sync_down: AtomicBool,
    /// No user work before this time (Unix ms) after such a failure.
    held_until: AtomicI64,
    moved_away: MovedAway,
    /// Short waits left for the Sent copy of a send that ended ([`SENT_ROUNDS`]).
    sent_rounds: AtomicU32,
    /// A send ended and no delta was read since (P22.45).
    send_ended: AtomicBool,
    /// The provider throttled an earlier task of the account: no short waits before this time (P21.17).
    calm_until: Option<Instant>,
}

impl<A, B> std::fmt::Debug for AccountWorker<A, B> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AccountWorker")
            .field("owner", &self.owner)
            .field("lease", &self.lease)
            .finish_non_exhaustive()
    }
}

impl<A: MailboxAdapter, B: BodySink + Sync> AccountWorker<A, B> {
    /// The worker of `lease` held by `owner`, over `adapter`; `keys` are the organization's field keys.
    /// `reconnected`: the connection was (re-)established, so a reconciliation is due.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        pool: PgPool,
        owner: &str,
        lease: AccountLease,
        adapter: A,
        bodies: B,
        keys: FieldKeyring,
        store_keys: FieldKeyring,
        config: AccountConfig,
        clock: Clock,
    ) -> Result<Self, WorkerError> {
        let c = clock.clone();
        let store = PgSyncStore::new(
            pool.clone(),
            store_keys,
            SyncLease {
                organization: lease.organization,
                account: lease.account,
                owner: owner.to_owned(),
                epoch: lease.epoch,
            },
        )
        .with_clock(move || c());
        let queue = JobQueue::new(pool.clone(), owner, Backoff::default())
            .map_err(|_| WorkerError::Invalid)?;
        let c = clock.clone();
        let sends = PgSendStore::new(pool.clone()).fenced(
            SyncLease {
                organization: lease.organization,
                account: lease.account,
                owner: owner.to_owned(),
                epoch: lease.epoch,
            },
            move || c(),
        );
        Ok(Self {
            sends,
            pool,
            owner: owner.to_owned(),
            lease,
            adapter,
            bodies,
            store,
            queue,
            keys,
            config,
            gate: HintGate::new(),
            last_reconciled: None,
            reconnected: true,
            clock,
            renewal: None,
            vitals: Arc::default(),
            decisions: None,
            push: service::reminders::PushGateways::default(),
            mapped: AtomicBool::new(false),
            sync_down: AtomicBool::new(false),
            held_until: AtomicI64::new(i64::MIN),
            moved_away: MovedAway::default(),
            sent_rounds: AtomicU32::new(0),
            send_ended: AtomicBool::new(false),
            calm_until: None,
        })
    }

    /// Renews the lease (for `lease_ms` through `leases`) at every [`Self::keep_lease`] point; without it the lease is
    /// only checked there.
    pub fn with_lease_renewal(mut self, leases: Arc<LeaseManager>, lease_ms: u64) -> Self {
        self.renewal = Some((leases, lease_ms));
        self
    }

    /// P20.07a: shares `vitals` with the heartbeat of this account task.
    pub fn with_vitals(mut self, vitals: Arc<Vitals>) -> Self {
        self.vitals = vitals;
        self
    }

    /// P21.17: an earlier task of the account was throttled; the wait stays long until then.
    pub fn with_calm_until(mut self, until: Option<Instant>) -> Self {
        self.calm_until = until;
        self
    }

    /// P10.12: classifies the account's mail and runs its `box.rescore` jobs every cycle with `decisions`.
    pub fn with_decisions(mut self, decisions: Decisions) -> Self {
        self.decisions = Some(decisions);
        self
    }

    /// P10.13: the push gateways of this process (`service::webpush::production_gateways`); due reminders are
    /// pushed through them. Without them (the default) due reminders wait unclaimed.
    pub fn with_push(mut self, gateways: service::reminders::PushGateways) -> Self {
        self.push = gateways;
        self
    }

    /// The lease is still held at `now`: renewed when a renewal is configured, else checked against the fence.
    /// `Err(LeaseLost)` once it expired or another worker took the account, also when the heartbeat found that out
    /// ([`Vitals::lost`]); nothing may call the provider then.
    pub async fn keep_lease(&self) -> Result<(), WorkerError> {
        if self.vitals.lost() {
            return Err(WorkerError::LeaseLost);
        }
        let now = self.now();
        if let Some((leases, lease_ms)) = &self.renewal {
            // Only the expiry changes; the fence uses owner and epoch, so the held copy stays valid.
            let mut lease = self.lease.clone();
            leases.renew(&mut lease, *lease_ms, now).await?;
            return Ok(());
        }
        let mut tx = tenant_tx(&self.pool, self.lease.organization).await?;
        fence(&mut tx, &self.owner, &self.lease, now).await?;
        tx.rollback().await?;
        Ok(())
    }

    /// The account.
    pub fn account(&self) -> AccountRef {
        AccountRef::new(self.lease.organization, self.lease.account)
    }

    /// The held lease.
    pub fn lease(&self) -> &AccountLease {
        &self.lease
    }

    /// The lease after a renewal.
    pub fn set_lease(&mut self, lease: AccountLease) {
        self.lease = lease;
    }

    /// The adapter.
    pub fn adapter(&self) -> &A {
        &self.adapter
    }

    fn now(&self) -> i64 {
        (self.clock)()
    }

    fn engine(&self) -> SendEngine<'_, A, PgSendStore> {
        SendEngine::new(&self.adapter, &self.sends, self.config.send)
    }

    /// Taking the account: sends a previous holder left mid-submission become `unknown_outcome` (never
    /// resubmitted), then the folder map is built. Returns how many sends were recovered.
    ///
    /// When the provider does not list its mailboxes (any failure but a refused login), the user's work still runs once
    /// on the stored folder map (P20.06); the listing error is returned either way.
    pub async fn start(&mut self) -> Result<usize, WorkerError> {
        let account = self.account();
        let recovered = self.engine().recover(&account).await?;
        if let Err(e) = self.sync_folders().await {
            if e.outage() {
                self.sync_down.store(true, Ordering::SeqCst);
                // Of any other failure of that work the listing error is the one to report.
                if let Err(end) = self.user_work_on_stored_folders().await
                    && ends_account(end)
                {
                    return Err(end);
                }
            }
            return Err(e);
        }
        Ok(recovered)
    }

    async fn user_work_on_stored_folders(&self) -> Result<(), WorkerError> {
        let account = self.account();
        let map = self.store.folder_map(&account).await?;
        if map.is_empty() {
            // Never listed: nothing the user could have acted on.
            return Ok(());
        }
        let roles = self.store.folder_roles(&account).await?;
        self.adapter.use_stored_folders(&map, &roles);
        self.mapped.store(true, Ordering::SeqCst);
        self.run_user_work(None, &mut CycleReport::default()).await
    }

    /// Mailbox enumeration → folder map → adapter. Only a folder missing from two lists in a row is deleted (P20.12,
    /// [`list_confirmed`]).
    pub async fn sync_folders(&self) -> Result<(), WorkerError> {
        let account = self.account();
        let known = self.store.folder_map(&account).await?;
        let remote = list_confirmed(&self.adapter, &account, &known).await?;
        let (map, _) = self.store.sync_folders(&account, &remote).await?;
        self.adapter.use_folder_map(&map);
        self.mapped.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// A provider notice or poll tick asks for a delta run. `true`: run now (see [`Self::cycle`]); `false`: a run is
    /// going on and one follow-up is queued.
    pub fn hint(&self) -> bool {
        self.gate.hint()
    }

    /// The user's work that is due now (P20.06): the `mail.action` jobs, then the due sends. `generation`: see
    /// [`ActionRun::generation`].
    async fn run_user_work(
        &self,
        generation: Option<u64>,
        report: &mut CycleReport,
    ) -> Result<(), WorkerError> {
        self.keep_lease().await?;
        report
            .actions
            .extend(self.run_actions_in(generation).await?);
        for send in self.run_sends().await? {
            if matches!(send.state, SendState::Accepted | SendState::UnknownOutcome) {
                // P22.45: its copy is in Sent now or soon. A delta runs next, also when the account was only waiting.
                self.sent_rounds.store(SENT_ROUNDS, Ordering::SeqCst);
                self.send_ended.store(true, Ordering::SeqCst);
                self.adapter.end_wait();
            }
            if send.state == SendState::ProviderDraft {
                report.paused.push(send);
            } else {
                report.submitted.push(send);
            }
        }
        Ok(())
    }

    /// [`Self::run_user_work`] if the database says that some is due.
    async fn run_due_user_work(
        &self,
        generation: Option<u64>,
        report: &mut CycleReport,
    ) -> Result<(), WorkerError> {
        if self.vitals.lost() {
            return Err(WorkerError::LeaseLost);
        }
        let now = self.now();
        if self.held(now) {
            return Ok(());
        }
        // A database that does not answer this look is asked again at the next one.
        let due = crate::jobs::user_work_due(&self.pool, &self.lease, ACTION_JOB, now)
            .await
            .unwrap_or(false);
        if !due {
            return Ok(());
        }
        match self.run_user_work(generation, report).await {
            // The sync is failing already and its error is the one to report; this work is tried again.
            Err(e) if !ends_account(e) && self.sync_down.load(Ordering::SeqCst) => {
                self.hold(now);
                Ok(())
            }
            r => r,
        }
    }

    fn held(&self, now: i64) -> bool {
        now < self.held_until.load(Ordering::SeqCst)
    }

    /// Leaves the user's work alone for the first retry delay of a send: the provider is unreachable.
    fn hold(&self, now: i64) {
        self.held_until.store(
            now.saturating_add(self.config.send.retry_base_ms),
            Ordering::SeqCst,
        );
    }

    /// While the whole provider is unreachable (the sync fails too), a transient failure of user work is no failure of
    /// that work: it waits as it is instead of using up its attempts during an outage.
    fn outage(&self, transient: bool) -> bool {
        transient && self.sync_down.load(Ordering::SeqCst)
    }

    /// Runs `background` to its end and, every [`AccountConfig::user_work_every`], the user's due work beside it on the
    /// same adapter (its connection serves one command group at a time). Both stay polled; `background` is dropped only
    /// when the account cannot go on (`Err`: the lease is lost, the sign-in was refused or the database failed), user work
    /// never.
    async fn alongside<T>(
        &self,
        generation: Option<u64>,
        report: &mut CycleReport,
        background: impl Future<Output = T>,
    ) -> Result<T, WorkerError> {
        let mut background = pin!(background);
        loop {
            tokio::select! {
                biased;
                done = &mut background => return Ok(done),
                () = tokio::time::sleep(self.config.user_work_every) => {}
            }
            let mut done = None;
            {
                let mut work = pin!(self.run_due_user_work(generation, report));
                loop {
                    tokio::select! {
                        biased;
                        worked = &mut work => {
                            worked?;
                            break;
                        }
                        d = &mut background, if done.is_none() => done = Some(d),
                    }
                }
            }
            if let Some(done) = done {
                return Ok(done);
            }
        }
    }

    /// Pauses the scheduled sends whose provider draft the committed pages reported as vanished, and tells the user.
    async fn pause_vanished(
        &self,
        recording: &Recording<'_>,
        report: &mut CycleReport,
    ) -> Result<(), WorkerError> {
        let vanished =
            std::mem::take(&mut *recording.vanished.lock().unwrap_or_else(|e| e.into_inner()));
        if vanished.is_empty() {
            return Ok(());
        }
        let paused = self
            .engine()
            .pause_changed_drafts(&self.account(), &vanished)
            .await?;
        for p in &paused {
            self.notify(p, Some(DRAFT_CHANGED)).await?;
        }
        report.paused.extend(paused);
        Ok(())
    }

    /// One delta run (with a reconciliation snapshot when due) after a fresh mailbox enumeration, with the user's work
    /// beside every step and after every committed page.
    async fn delta(&mut self, report: &mut CycleReport) -> Result<(), WorkerError> {
        let account = self.account();
        let now = self.now();
        // P8.29: enumerate the mailboxes before every delta run (and so before every periodic snapshot), so a
        // mailbox created in another client after the account was taken is mapped: IMAP enumerates it and JMAP
        // keeps its locations instead of dropping them as unmapped. An unchanged map leaves the adapter as it is.
        self.keep_lease().await?;
        self.sync_folders().await?;
        let recording = Recording {
            inner: &self.store,
            moved_away: &self.moved_away,
            vanished: Mutex::new(Vec::new()),
            vitals: &self.vitals,
        };
        let mut engine = InitialSync::resume(
            &self.adapter,
            &recording,
            &self.bodies,
            account,
            self.config.sync,
        )
        .await?;
        if self
            .config
            .reconcile
            .due(self.last_reconciled, now, self.reconnected)
        {
            // A snapshot already under way (a new account) counts as the reconciliation.
            report.reconciled |= engine.reconcile();
            self.last_reconciled = Some(now);
            self.reconnected = false;
        }
        let mut run = RunReport::default();
        let mut send_ended = false;
        while run.pages < self.config.max_pages.max(1) && !run.caught_up {
            // The last page is read after this, unless the run stops early.
            send_ended |= self.send_ended.swap(false, Ordering::SeqCst);
            let generation = engine.checkpoint().generation;
            let step = self
                .alongside(Some(generation), report, engine.step())
                .await?;
            self.pause_vanished(&recording, report).await?;
            run.record(&step?, engine.checkpoint());
            self.run_user_work(Some(engine.checkpoint().generation), report)
                .await?;
        }
        drop(engine);
        if send_ended && !run.caught_up {
            self.send_ended.store(true, Ordering::SeqCst);
        }
        if run.restarted {
            // A refused cursor (UIDVALIDITY change, `cannotCalculateChanges`): enumerate the mailboxes again.
            self.sync_folders().await?;
        }
        let total = report.delta.get_or_insert_with(RunReport::default);
        total.pages += run.pages;
        total.restarted |= run.restarted;
        total.caught_up = run.caught_up;
        total.applied.created += run.applied.created;
        total.applied.updated += run.applied.updated;
        total.applied.removed += run.applied.removed;
        total.applied.unchanged += run.applied.unchanged;
        Ok(())
    }

    /// One cycle: the user's work (`mail.action` jobs, then due sends), the delta run while hints are pending (each
    /// hint during a run is one follow-up), the classification pass, the Sent reconciliation with
    /// the missing Sent copies and the sent drafts, a few backfill steps, the
    /// reminder due pass and the `box.rescore` jobs. User work that falls due meanwhile runs beside them. A failing delta
    /// ends the cycle with its error; the user's work has run by then.
    pub async fn cycle(&mut self) -> Result<CycleReport, WorkerError> {
        let mut report = CycleReport::default();
        self.run_user_work(None, &mut report).await?;
        if self.send_ended.load(Ordering::SeqCst) && !self.gate.running() {
            self.gate.hint();
        }
        if self.gate.running() {
            loop {
                let r = self.delta(&mut report).await;
                if let Err(e) = r {
                    // Release the gate so the next hint runs again.
                    while self.gate.finished() {}
                    if e.outage() {
                        self.sync_down.store(true, Ordering::SeqCst);
                    }
                    return Err(e);
                }
                self.sync_down.store(false, Ordering::SeqCst);
                // A run cut at its page budget goes on in the next cycle, after the work of this one.
                let caught_up = report.delta.as_ref().is_some_and(|d| d.caught_up);
                if caught_up && self.send_ended.load(Ordering::SeqCst) {
                    self.gate.hint();
                }
                if !self.gate.finished() {
                    break;
                }
            }
        }
        self.keep_lease().await?;
        // New mail is classified first (then pushed); custom-box rescoring is the lowest-priority work of a cycle.
        report.classified = self
            .alongside(None, &mut report, self.run_classification())
            .await??;
        report.confirmed = self.reconcile_sent().await?;
        if self.sent_rounds.load(Ordering::SeqCst) > 0 && !self.awaits_sent_copy().await? {
            self.sent_rounds.store(0, Ordering::SeqCst);
        }
        report.copies_settled = self.file_sent_copies().await?;
        report.drafts_settled = self.remove_sent_drafts().await?;
        report.backfilled = self
            .alongside(None, &mut report, self.run_backfill())
            .await??;
        report.reminders = self.run_reminders().await?;
        report.rescored = self
            .alongside(None, &mut report, self.run_box_rescore())
            .await??;
        Ok(report)
    }

    /// P10.12: one bounded classification pass of the account (`crate::decide::run_classification`); nothing
    /// without a decision client.
    pub async fn run_classification(&self) -> Result<ClassifyPass, WorkerError> {
        let Some(decisions) = &self.decisions else {
            return Ok(ClassifyPass::default());
        };
        self.keep_lease().await?;
        // P10.18: the pass renews the lease itself before every fetch and commit and stops at its time budget.
        crate::decide::run_classification_for(
            &self.pool,
            &self.owner,
            &self.lease,
            &self.adapter,
            &self.keys,
            decisions,
            crate::decide::PassLease {
                clock: &*self.clock,
                renewal: self.renewal.as_ref().map(|(l, ms)| (&**l, *ms)),
            },
            self.adapter.preset_key(),
        )
        .await
    }

    /// P10.12: the account's due `box.rescore` jobs (`crate::decide::run_box_rescore`); nothing without a
    /// decision client.
    pub async fn run_box_rescore(&self) -> Result<RescorePass, WorkerError> {
        let Some(decisions) = &self.decisions else {
            return Ok(RescorePass::default());
        };
        self.keep_lease().await?;
        crate::decide::run_box_rescore(
            &self.pool,
            &self.owner,
            &self.lease,
            &self.adapter,
            &self.keys,
            &self.queue,
            decisions,
            self.now(),
        )
        .await
    }

    /// P12.04: the reminder due pass of this account (`service::reminders::fire_due`) with this process's push
    /// gateways ([`Self::with_push`], P10.13). Without a gateway due reminders wait unclaimed for a process that can
    /// push (`notified_at` stays empty); falling due and closing answered follow-ups happen here either way. Virtual
    /// state only: no provider call (I-07).
    pub async fn run_reminders(&self) -> Result<service::reminders::ReminderPass, WorkerError> {
        self.keep_lease().await?;
        service::reminders::fire_due(
            &self.pool,
            &self.keys,
            &self.push,
            self.lease.account,
            self.now(),
        )
        .await
        .map_err(|_| WorkerError::Database)
    }

    /// Runs the account's due `mail.action` jobs.
    pub async fn run_actions(&self) -> Result<Vec<ActionResult>, WorkerError> {
        self.run_actions_in(None).await
    }

    async fn run_actions_in(
        &self,
        generation: Option<u64>,
    ) -> Result<Vec<ActionResult>, WorkerError> {
        let now = self.now();
        let jobs = crate::jobs::claim_account_jobs(
            &self.pool,
            &self.owner,
            &self.lease,
            &[ACTION_JOB],
            &[Lane::Interactive],
            self.config.action_limit,
            self.config.job_lease_ms,
            now,
        )
        .await?;
        // The claim reaped expired leases: operations whose job is now dead (or died earlier, before its operation
        // was written) are settled from the dead letter.
        crate::actions::settle_dead(&self.pool, &self.owner, &self.lease, ACTION_JOB, self.now())
            .await?;
        let mut out = Vec::with_capacity(jobs.len());
        let mut deferred = false;
        let mut refused = None;
        for job in jobs {
            if deferred || refused.is_some() {
                // An older action of this account waits for its retry: newer ones go back unrun, in order.
                crate::jobs::return_job(&self.pool, &job).await?;
                continue;
            }
            let mut gone = self.moved_away.lock().await;
            self.keep_lease().await?;
            let Some(op) = job.ref_id else {
                self.fail(
                    &job,
                    Failure::Permanent {
                        code: "no_operation",
                    },
                )
                .await?;
                continue;
            };
            let result = run_action(
                &self.pool,
                &self.owner,
                &self.lease,
                &self.adapter,
                MovedRows {
                    store: &self.store,
                    gone: &mut gone,
                },
                op,
                ActionRun {
                    max_per_chunk: self.config.max_per_chunk,
                    now_ms: self.now(),
                    generation,
                },
            )
            .await;
            drop(gone);
            let result = match result {
                // P20.13: no failure of this action. It waits, uncharged, for a new credential.
                Err(e) if e.sign_in_refused() => {
                    crate::jobs::return_job(&self.pool, &job).await?;
                    refused = Some(e);
                    continue;
                }
                r => r?,
            };
            let result = match result {
                ActionResult::Deferred { code, .. }
                    if self.outage(code == ProviderErrorKind::Transient.as_str()) =>
                {
                    crate::jobs::return_job(&self.pool, &job).await?;
                    self.hold(self.now());
                    deferred = true;
                    result
                }
                ActionResult::Deferred {
                    code,
                    retry_after_ms,
                } => {
                    let failed = self
                        .fail(
                            &job,
                            Failure::Retryable {
                                code,
                                retry_after_ms,
                            },
                        )
                        .await?;
                    deferred = failed != FailOutcome::Dead;
                    if failed == FailOutcome::Dead {
                        // No retry remains: the operation must not stay `pending` (accepted) forever.
                        crate::actions::exhausted(
                            &self.pool,
                            &self.owner,
                            &self.lease,
                            op,
                            code,
                            self.now(),
                        )
                        .await?
                    } else {
                        result
                    }
                }
                _ => {
                    self.queue
                        .complete(&job, self.now())
                        .await
                        .map_err(|_| WorkerError::Database)?;
                    result
                }
            };
            self.vitals.tick();
            out.push(result);
        }
        refused.map_or(Ok(out), Err)
    }

    async fn fail(&self, job: &LeasedJob, failure: Failure) -> Result<FailOutcome, WorkerError> {
        self.queue
            .fail(job, failure, self.now())
            .await
            .map_err(|_| WorkerError::Database)
    }

    /// Steps the account's backfill job, if one is due; its state goes back into the job record. Returns the
    /// bodies fetched.
    pub async fn run_backfill(&self) -> Result<u64, WorkerError> {
        let now = self.now();
        let Some(job) = crate::jobs::claim_account_jobs(
            &self.pool,
            &self.owner,
            &self.lease,
            &[BACKFILL_JOB],
            &[Lane::Backfill],
            1,
            self.config.job_lease_ms,
            now,
        )
        .await?
        .pop() else {
            return Ok(0);
        };
        let opened = job
            .cursor_hint_enc
            .as_deref()
            .map(|s| open_backfill(&self.keys, self.lease.account, s));
        let Some(Ok((plan, state))) = opened else {
            self.fail(
                &job,
                Failure::Permanent {
                    code: "backfill_state",
                },
            )
            .await?;
            return Ok(0);
        };
        let account = self.account();
        let mut backfill = Backfill::new(
            &self.adapter,
            &self.store,
            &self.bodies,
            account,
            plan,
            state,
        );
        let before = backfill.state().fetched;
        let mut failed = false;
        let mut refused = None;
        for _ in 0..self.config.backfill_steps {
            if backfill.state().status != BackfillStatus::Running {
                break;
            }
            self.keep_lease().await?;
            if let Err(e) = backfill.step().await {
                if let provider_sync::SyncError::Store(StoreError::Fenced) = e {
                    return Err(WorkerError::LeaseLost);
                }
                failed = true;
                refused = Some(WorkerError::from(e)).filter(|e| e.sign_in_refused());
                break;
            }
            self.vitals.tick();
        }
        let state = backfill.state().clone();
        let fetched = state.fetched - before;
        match state.status {
            BackfillStatus::Done | BackfillStatus::Cancelled => {
                // The final counters go into the record with the completion: the view reads them from there.
                let sealed = seal_backfill(&self.keys, self.lease.account, &plan, &state)?;
                complete_job(&self.pool, &job, &sealed, self.now()).await?;
            }
            BackfillStatus::Running | BackfillStatus::Paused => {
                let sealed = seal_backfill(&self.keys, self.lease.account, &plan, &state)?;
                let due = if failed || state.status == BackfillStatus::Paused {
                    now + self.config.backfill_retry_ms
                } else {
                    now
                };
                yield_job(&self.pool, &job, Some(&sealed), due).await?;
            }
        }
        refused.map_or(Ok(fetched), Err)
    }

    /// Submits the account's due sends (undo window over, scheduled time reached, retry due), oldest first; the
    /// lease is kept before each submission. A scheduled send whose draft turned out to be gone is paused
    /// (`provider_draft`) and the user is told. A refused mailbox sign-in ends the pass (`Err`); the sends wait uncharged.
    pub async fn run_sends(&self) -> Result<Vec<SendRecord>, WorkerError> {
        let account = self.account();
        let now = Timestamp(self.now());
        let due = self
            .sends
            .due(&account, now, self.config.send_limit)
            .await
            .map_err(|_| WorkerError::Database)?;
        let mut out = Vec::with_capacity(due.len());
        for op in due {
            self.keep_lease().await?;
            let record = match self.check_sent(op).await? {
                SentCheck::Retry(e) if e.sign_in_refused() => return Err(e.into()),
                SentCheck::Retry(e) if self.outage(e.kind() == ProviderErrorKind::Transient) => {
                    self.hold(now.0);
                    break;
                }
                // The check may heal: no submission without its evidence; retry it on the transient-retry path.
                SentCheck::Retry(e) => self.engine().postpone(&account, op, now, e).await?,
                SentCheck::Clear { .. } | SentCheck::NoEvidence => {
                    // The watchdog never ends a running submission (P20.07a).
                    let _running = self.vitals.submission();
                    self.engine().submit_one(&account, op, now).await?
                }
            };
            if record.state == SendState::ProviderDraft {
                self.notify(&record, Some(DRAFT_CHANGED)).await?;
            }
            out.push(record);
        }
        Ok(out)
    }

    /// Right before each submission: the pre-submission Sent check that makes a later Sent copy evidence of this
    /// submission (and of nothing else). The draft's headers come from a transient fetch of the provider draft; the
    /// adapter names the `Message-ID` this submission will carry ([`ProviderAdapter::outgoing_message_id`], the same on
    /// every retry; P20.04); the provider itself is then asked whether any live Sent folder already holds that
    /// Message-ID ([`ProviderAdapter::find_by_message_id`], never the synced state, which may not know an older
    /// message yet). Only when every Sent folder answered "none" does the send record, behind the fence, the keyed
    /// hash (never the id, I-06), the database time taken before the check and the folders it covered; in every
    /// other case the record is cleared. A definitive answer (Sent already held the Message-ID, no Sent folder, no
    /// usable `Message-ID`, a fetch or lookup failure that will not heal) lets the submission take its normal course,
    /// and the send cannot be reconciled from Sent: it stays `accepted` / `unknown_outcome`. A fetch or lookup failure
    /// that may heal ([`retryable_before_submission`]) is [`SentCheck::Retry`]: the caller postpones the submission,
    /// so a submitted send always carries its check.
    async fn check_sent(&self, op: OperationId) -> Result<SentCheck, WorkerError> {
        let mut tx = tenant_tx(&self.pool, self.lease.organization).await?;
        let draft: Option<String> = sqlx::query_scalar(
            "SELECT provider_ref FROM operation_dedupe
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND action = 'send'
                AND send_state IN ('scheduled', 'pending_undo', 'retry_wait')",
        )
        .bind(op.to_string())
        .bind(self.lease.account.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        let folders: Vec<String> = sqlx::query_scalar(
            "SELECT id::text FROM folders
              WHERE mailbox_account_id = $1::uuid AND role = 'sent' AND deleted_at IS NULL ORDER BY id LIMIT 17",
        )
        .bind(self.lease.account.to_string())
        .fetch_all(&mut *tx)
        .await?;
        // Taken before the provider is asked: a Sent location stored after it reflects the provider after the check.
        let checked_at: f64 =
            sqlx::query_scalar("SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8")
                .fetch_one(&mut *tx)
                .await?;
        tx.rollback().await?;
        let Some(draft) = draft else {
            return Ok(SentCheck::NoEvidence);
        };
        let check = match provider_sync::key::parse_key(self.lease.account, &draft) {
            Some(key) => self.sent_lacks_message_id(op, key, &folders).await?,
            None => SentCheck::NoEvidence,
        };
        let mut tx = tenant_tx(&self.pool, self.lease.organization).await?;
        fence(&mut tx, &self.owner, &self.lease, self.now()).await?;
        let (hash, version, at, checked, draft_hash) = match &check {
            SentCheck::Clear {
                outgoing,
                draft,
                key_version,
            } => (
                Some(outgoing.clone()),
                Some(*key_version),
                Some(checked_at),
                Some(folders),
                Some(draft.clone()),
            ),
            SentCheck::NoEvidence | SentCheck::Retry(_) => (None, None, None, None, None),
        };
        sqlx::query(
            "UPDATE operation_dedupe
                SET message_id_hash = $3, message_id_key_version = $4,
                    sent_checked_at = to_timestamp($5::float8 / 1000), sent_checked_folders = $6::text[]::uuid[],
                    draft_message_id_hash = $7
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND action = 'send'
                AND send_state IN ('scheduled', 'pending_undo', 'retry_wait')",
        )
        .bind(op.to_string())
        .bind(self.lease.account.to_string())
        .bind(hash)
        .bind(version)
        .bind(at)
        .bind(checked)
        .bind(draft_hash)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(check)
    }

    /// [`SentCheck::Clear`] with the keyed hashes of the `Message-ID` the submission of `op` will carry and of the
    /// provider draft `key`'s own one, when the provider confirms that none of `folders` (the live Sent folders, at
    /// least one) holds a message with the former;
    /// [`SentCheck::Retry`] when the header fetch or a lookup failed in a way that may heal; else
    /// [`SentCheck::NoEvidence`].
    async fn sent_lacks_message_id(
        &self,
        op: OperationId,
        key: ProviderKey,
        folders: &[String],
    ) -> Result<SentCheck, WorkerError> {
        if folders.is_empty() || folders.len() > 16 {
            return Ok(SentCheck::NoEvidence);
        }
        let account = self.account();
        let fetched = self
            .adapter
            .fetch_message(&ProviderRef::new(account, key), FetchFields::Headers)
            .await;
        self.keep_lease().await?;
        let payload = match fetched {
            Ok(p) => p,
            Err(e) => return Ok(SentCheck::failed(e)),
        };
        let Some((draft_id, draft)) = self.store.own_message_id(payload.raw()) else {
            return Ok(SentCheck::NoEvidence);
        };
        let id = match self
            .adapter
            .outgoing_message_id(&account, op, payload.raw(), &draft_id)
            .await
        {
            Ok(id) => id,
            Err(e) => return Ok(SentCheck::failed(e)),
        };
        let Some(outgoing) = self.store.message_id_hash(&id) else {
            return Ok(SentCheck::NoEvidence);
        };
        for folder in folders {
            let folder = FolderId::from_uuid(folder.parse().map_err(|_| WorkerError::Database)?);
            let found = self.adapter.find_by_message_id(&account, folder, &id).await;
            self.keep_lease().await?;
            match found {
                Ok(keys) if keys.is_empty() => {}
                Ok(_) => return Ok(SentCheck::NoEvidence),
                Err(e) => return Ok(SentCheck::failed(e)),
            }
        }
        Ok(SentCheck::Clear {
            outgoing: outgoing.digest.to_vec(),
            draft: draft.digest.to_vec(),
            key_version: outgoing.key_version as i32,
        })
    }

    /// Accepted sends — and `unknown_outcome` ones (the ambiguous submission was delivered after all) — whose copy the
    /// sync has stored in a Sent mailbox become `sent_reconciled`, and the user's clients get an `operation.updated`.
    /// The evidence is the send's pre-submission Sent check ([`Self::check_sent`]): the provider confirmed that no
    /// Sent folder held the submission's `Message-ID` right before it. A live message holding that keyed hash
    /// (threading keys, never the id itself, I-06) in one of the checked Sent folders, whose location there the sync
    /// stored after the check, therefore got there after the check: the moved draft itself on JMAP, the Sent copy on
    /// IMAP. Local discovery time alone is never the evidence (an older copy the sync finds late), a match outside the
    /// checked Sent folders proves nothing, and a send without a recorded check cannot be matched and stays as it is.
    pub async fn reconcile_sent(&self) -> Result<Vec<SendRecord>, WorkerError> {
        let account = self.account();
        let mut tx = tenant_tx(&self.pool, self.lease.organization).await?;
        let found: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT o.id::text FROM operation_dedupe o
               JOIN message_thread_keys sk ON sk.mailbox_account_id = o.mailbox_account_id AND sk.kind = 'id'
                                          AND sk.key_hash = o.message_id_hash
                                          AND sk.key_version = o.message_id_key_version
               JOIN messages sm ON sm.id = sk.message_id AND sm.deleted_at IS NULL
               JOIN message_locations l ON l.message_id = sm.id AND l.folder_id = ANY(o.sent_checked_folders)
                                       AND l.created_at >= o.sent_checked_at
               JOIN folders f ON f.id = l.folder_id AND f.role = 'sent' AND f.deleted_at IS NULL
              WHERE o.mailbox_account_id = $1::uuid AND o.action = 'send'
                AND o.send_state IN ('accepted', 'unknown_outcome') AND o.sent_checked_at IS NOT NULL
              LIMIT $2",
        )
        .bind(self.lease.account.to_string())
        .bind(i64::from(self.config.send_limit))
        .fetch_all(&mut *tx)
        .await?;
        tx.rollback().await?;
        let mut out = Vec::with_capacity(found.len());
        for id in found {
            let op = OperationId::from_uuid(id.parse().map_err(|_| WorkerError::Database)?);
            self.keep_lease().await?;
            match self.engine().reconcile_sent(&account, op).await {
                Ok(r) if r.state == SendState::SentReconciled => {
                    self.notify(&r, None).await?;
                    out.push(r);
                }
                // Changed meanwhile (cancelled, recovered): that state stands.
                Ok(_) | Err(provider_sync::send::SendError::Conflict) => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(out)
    }

    /// Whether a send of the last minutes has no copy in Sent yet, although its Sent check says how to know it (P22.45).
    async fn awaits_sent_copy(&self) -> Result<bool, WorkerError> {
        let mut tx = tenant_tx(&self.pool, self.lease.organization).await?;
        let awaits = sqlx::query_scalar(
            "SELECT EXISTS (
                SELECT 1 FROM operation_dedupe
                 WHERE mailbox_account_id = $1::uuid AND action = 'send'
                   AND send_state IN ('accepted', 'unknown_outcome') AND message_id_hash IS NOT NULL
                   AND sent_checked_at > clock_timestamp() - make_interval(mins => 5))",
        )
        .bind(self.lease.account.to_string())
        .fetch_one(&mut *tx)
        .await?;
        tx.rollback().await?;
        Ok(awaits)
    }

    /// Takes one of the short waits for a Sent copy; none while the provider throttles the account.
    fn sent_round(&self) -> bool {
        let calm = |t: Option<Instant>| t.is_none_or(|t| t <= Instant::now());
        calm(self.calm_until)
            && calm(self.adapter.throttled_until())
            && self
                .sent_rounds
                .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                .is_ok()
    }

    /// P20.20: files the Sent copy of `accepted` sends that the submission could not file (a connection lost after the
    /// accept, a refused `APPEND`), through [`ProviderAdapter::file_sent_copy`]; the next delta finds it and
    /// [`Self::reconcile_sent`] confirms the send. Never for an `unknown_outcome` send (that mail may not have left), and
    /// only for a send with a recorded Sent check whose draft still has the recorded `Message-ID` and gives the recorded
    /// outgoing one. Each try is counted before the provider is asked, at most [`SENT_COPY_ATTEMPTS`] in all; a send
    /// with nothing (more) to file — filed, already there, kept by the provider, draft gone or not the same — goes
    /// straight to that limit. A provider failure ends the pass. Returns how many sends are settled.
    pub async fn file_sent_copies(&self) -> Result<u32, WorkerError> {
        let mut tx = tenant_tx(&self.pool, self.lease.organization).await?;
        let open: Vec<OpenCopy> = sqlx::query_as(
            "SELECT id::text, provider_ref, message_id_hash, draft_message_id_hash FROM operation_dedupe
              WHERE mailbox_account_id = $1::uuid AND action = 'send' AND send_state = 'accepted'
                AND message_id_hash IS NOT NULL AND draft_message_id_hash IS NOT NULL
                AND sent_copy_attempts < $2
                AND sent_checked_at <= clock_timestamp() - make_interval(secs => $3 * power(2, sent_copy_attempts))
              ORDER BY id LIMIT $4",
        )
        .bind(self.lease.account.to_string())
        .bind(SENT_COPY_ATTEMPTS)
        .bind(f64::from(SENT_COPY_AFTER_SECS))
        .bind(i64::from(self.config.send_limit))
        .fetch_all(&mut *tx)
        .await?;
        tx.rollback().await?;
        let mut settled = 0;
        for (id, draft, mail_hash, draft_hash) in open {
            self.keep_lease().await?;
            let op = OperationId::from_uuid(id.parse().map_err(|_| WorkerError::Database)?);
            let key = draft.and_then(|d| provider_sync::key::parse_key(self.lease.account, &d));
            if let Some(key) = key {
                self.count_sent_copy(&id, false).await?;
                match self
                    .file_sent_copy(op, key, &mail_hash, &draft_hash)
                    .await?
                {
                    Ok(()) => {}
                    Err(e) if e.kind() == ProviderErrorKind::NotFound => {}
                    Err(e) if e.sign_in_refused() => return Err(e.into()),
                    Err(_) => break,
                }
            }
            self.count_sent_copy(&id, true).await?;
            settled += 1;
        }
        Ok(settled)
    }

    /// Files the Sent copy of the accepted send `op` if its draft `key` still is the message that was submitted: its own
    /// `Message-ID` and the one its mail carried have the recorded keyed hashes. The inner `Ok`: nothing is left to file.
    async fn file_sent_copy(
        &self,
        op: OperationId,
        key: ProviderKey,
        mail_hash: &[u8],
        draft_hash: &[u8],
    ) -> Result<Result<(), ProviderError>, WorkerError> {
        let account = self.account();
        let draft = ProviderRef::new(account, key);
        let fetched = self
            .adapter
            .fetch_message(&draft, FetchFields::Headers)
            .await;
        self.keep_lease().await?;
        let payload = match fetched {
            Ok(p) => p,
            Err(e) => return Ok(Err(e)),
        };
        let own = self.store.own_message_id(payload.raw());
        let Some((own, _)) = own.filter(|(id, _)| self.store.is_message_id(id, draft_hash)) else {
            return Ok(Ok(()));
        };
        let mail = self
            .adapter
            .outgoing_message_id(&account, op, payload.raw(), &own)
            .await;
        match mail {
            Ok(id) if self.store.is_message_id(&id, mail_hash) => {
                Ok(self.adapter.file_sent_copy(&draft, op).await)
            }
            Ok(_) => Ok(Ok(())),
            Err(e) => Ok(Err(e)),
        }
    }

    /// Records, behind the lease fence, a try to file the Sent copy of the accepted send `op`, or (`done`) that there is
    /// nothing left to file.
    async fn count_sent_copy(&self, op: &str, done: bool) -> Result<(), WorkerError> {
        let mut tx = tenant_tx(&self.pool, self.lease.organization).await?;
        fence(&mut tx, &self.owner, &self.lease, self.now()).await?;
        sqlx::query(
            "UPDATE operation_dedupe
                SET sent_copy_attempts = CASE WHEN $3 THEN $4 ELSE sent_copy_attempts + 1 END
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND action = 'send' AND send_state = 'accepted'",
        )
        .bind(op)
        .bind(self.lease.account.to_string())
        .bind(done)
        .bind(SENT_COPY_ATTEMPTS)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// P20.04b (ADR-0031): removes the provider draft of the account's `sent_reconciled` sends — the Sent copy is
    /// confirmed, so the draft is no longer the sender's only copy (the provider may file it after the submission
    /// looked for it). Before the call the draft is read again: only a message whose own `Message-ID` still is the one
    /// recorded before the submission is removed. Best effort and durable: each try is counted before the provider is
    /// asked, at most [`DRAFT_REMOVE_ATTEMPTS`] in all, and `draft_removed_at` ends it, so a restart never goes through
    /// old sends again. The send state and the `provider_drafts` row stay as they are. A provider failure ends the pass
    /// (the next cycle goes on). Returns how many sends are settled.
    pub async fn remove_sent_drafts(&self) -> Result<u32, WorkerError> {
        let mut tx = tenant_tx(&self.pool, self.lease.organization).await?;
        let open: Vec<(String, Option<String>, Option<Vec<u8>>)> = sqlx::query_as(
            "SELECT id::text, provider_ref, draft_message_id_hash FROM operation_dedupe
              WHERE mailbox_account_id = $1::uuid AND action = 'send' AND send_state = 'sent_reconciled'
                AND draft_removed_at IS NULL AND draft_remove_attempts < $2
              ORDER BY id LIMIT $3",
        )
        .bind(self.lease.account.to_string())
        .bind(DRAFT_REMOVE_ATTEMPTS)
        .bind(i64::from(self.config.send_limit))
        .fetch_all(&mut *tx)
        .await?;
        tx.rollback().await?;
        let mut settled = 0;
        for (op, draft, hash) in open {
            self.keep_lease().await?;
            let key = draft.and_then(|d| provider_sync::key::parse_key(self.lease.account, &d));
            // A send recorded by an older version went out under its draft's own id: its draft is left alone.
            if let (Some(key), Some(hash)) = (key, hash) {
                self.mark_draft(&op, false).await?;
                match self.remove_sent_draft(key, &hash).await? {
                    Ok(()) => {}
                    Err(e) if e.sign_in_refused() => return Err(e.into()),
                    Err(_) => break,
                }
            }
            self.mark_draft(&op, true).await?;
            settled += 1;
        }
        Ok(settled)
    }

    /// Removes the provider draft `key` if its own `Message-ID` still has the keyed hash `hash`. The inner `Ok`: the
    /// draft is gone, or the key names something else that is not ours to remove.
    async fn remove_sent_draft(
        &self,
        key: ProviderKey,
        hash: &[u8],
    ) -> Result<Result<(), ProviderError>, WorkerError> {
        let draft = ProviderRef::new(self.account(), key);
        let fetched = self
            .adapter
            .fetch_message(&draft, FetchFields::Headers)
            .await;
        self.keep_lease().await?;
        let payload = match fetched {
            Ok(p) => p,
            Err(e) if e.kind() == ProviderErrorKind::NotFound => return Ok(Ok(())),
            Err(e) => return Ok(Err(e)),
        };
        match self.store.own_message_id(payload.raw()) {
            Some((id, _)) if self.store.is_message_id(&id, hash) => {
                Ok(self.adapter.remove_draft(&draft, &id).await)
            }
            _ => Ok(Ok(())),
        }
    }

    /// Records, behind the lease fence, a try to remove the draft of the reconciled send `op`, or (`done`) its end.
    async fn mark_draft(&self, op: &str, done: bool) -> Result<(), WorkerError> {
        let mut tx = tenant_tx(&self.pool, self.lease.organization).await?;
        fence(&mut tx, &self.owner, &self.lease, self.now()).await?;
        sqlx::query(
            "UPDATE operation_dedupe
                SET draft_remove_attempts = draft_remove_attempts + CASE WHEN $3 THEN 0 ELSE 1 END,
                    draft_removed_at = CASE WHEN $3 THEN now() END
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND action = 'send'
                AND send_state = 'sent_reconciled' AND draft_removed_at IS NULL",
        )
        .bind(op)
        .bind(self.lease.account.to_string())
        .bind(done)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// The credential was revoked: the account's scheduled sends are cancelled and the user is told.
    pub async fn revoked(&self) -> Result<Vec<SendRecord>, WorkerError> {
        revoke(
            &self.pool,
            &self.owner,
            &self.lease,
            &self.sends,
            self.config.send,
            self.now(),
        )
        .await
    }

    async fn notify(
        &self,
        send: &SendRecord,
        code: Option<&'static str>,
    ) -> Result<(), WorkerError> {
        notify(&self.pool, &self.owner, &self.lease, send, code, self.now()).await
    }

    /// Waits for a provider notice, the poll interval (`max`) or `stop`, then hints a run; `Ok(true)`: a notice came.
    /// The user's due work runs meanwhile (P20.06) and is finished before this returns. It neither ends the wait nor asks
    /// for a delta, except a send that ended (P22.45): its copy in Sent is new mail, so the wait is over
    /// ([`MailboxAdapter::end_wait`]), and the next [`SENT_ROUNDS`] waits are short until that copy was found. While somebody has the app open the adapter is told so ([`Self::follow_watchers`], P21.17). `Err` with
    /// a refused sign-in also when the notice connection met it (P20.13).
    pub async fn wait(
        &self,
        max: Duration,
        stop: impl Future<Output = ()>,
        report: &mut CycleReport,
    ) -> Result<bool, WorkerError> {
        if self.send_ended.load(Ordering::SeqCst) {
            // After the last delta: the next cycle runs one.
            return Ok(false);
        }
        let max = if self.sent_round() {
            max.min(self.config.sent_round)
        } else {
            max
        };
        let notice = async {
            tokio::select! {
                biased;
                () = stop => Ok(false),
                notice = self.adapter.wait_for_change(max) => notice,
                never = self.follow_watchers() => match never {},
            }
        };
        let notice = self.alongside(None, report, notice).await?;
        self.gate.hint();
        Ok(notice?)
    }

    /// Tells the adapter, while the wait runs, whether somebody has the app open on the account (P21.17). While the
    /// provider throttles, or when the database does not answer, nobody counts.
    async fn follow_watchers(&self) -> std::convert::Infallible {
        loop {
            let calm = self.calm_until.is_none_or(|t| t <= Instant::now());
            let on = calm
                && crate::jobs::watched(&self.pool, &self.lease)
                    .await
                    .unwrap_or(false);
            self.adapter.watch_closely(on);
            tokio::time::sleep(self.config.watched_every).await;
        }
    }

    /// The pause after the account failed, `max` long or until `stop`: the user's due work goes on (P20.06), unless no
    /// folder is known. Ends early (`Err`) only when the lease is lost or that work met a refused sign-in.
    pub async fn pause(
        &self,
        max: Duration,
        stop: impl Future<Output = ()>,
    ) -> Result<(), WorkerError> {
        let rest = async {
            tokio::select! {
                () = stop => {}
                () = tokio::time::sleep(max) => {}
            }
        };
        if !self.mapped.load(Ordering::SeqCst) {
            rest.await;
            return Ok(());
        }
        // Whatever failed: user work that fails now waits for its next look and does not end the pause.
        self.sync_down.store(true, Ordering::SeqCst);
        self.alongside(None, &mut CycleReport::default(), rest)
            .await
    }
}

/// An accepted send without a Sent copy: id, provider draft, keyed hash of the mail's id and of the draft's own one.
type OpenCopy = (String, Option<String>, Vec<u8>, Vec<u8>);

/// The account's task ends with this error, whatever else is going on.
fn ends_account(e: WorkerError) -> bool {
    e == WorkerError::LeaseLost || e.sign_in_refused()
}

/// What the pre-submission Sent check of one send concluded ([`AccountWorker::check_sent`]).
enum SentCheck {
    /// The provider confirmed that no Sent folder holds the `Message-ID` the submission will carry.
    Clear {
        /// Keyed hash of that id.
        outgoing: Vec<u8>,
        /// Keyed hash of the draft's own id (the same one when the provider submits the draft object itself).
        draft: Vec<u8>,
        /// Key version of both.
        key_version: i32,
    },
    /// A definitive answer that gives no evidence (Sent already holds the id, no Sent folder, no usable id, a failure
    /// that will not heal): the submission takes its normal course and cannot be reconciled from Sent.
    NoEvidence,
    /// The header fetch or a lookup failed in a way that may heal: postpone the submission and check again.
    Retry(ProviderError),
}

impl SentCheck {
    fn failed(e: ProviderError) -> Self {
        if retryable_before_submission(&e) {
            Self::Retry(e)
        } else {
            Self::NoEvidence
        }
    }
}

/// Cancels the scheduled sends of a revoked account and notifies the user (no provider connection needed).
pub(crate) async fn revoke(
    pool: &PgPool,
    owner: &str,
    lease: &AccountLease,
    sends: &PgSendStore,
    config: SendConfig,
    now_ms: i64,
) -> Result<Vec<SendRecord>, WorkerError> {
    let account = AccountRef::new(lease.organization, lease.account);
    let offline = crate::offline::Offline;
    let cancelled = SendEngine::new(&offline, sends, config)
        .cancel_scheduled(&account, ScheduleCancel::CredentialsRevoked)
        .await?;
    for c in &cancelled {
        notify(
            pool,
            owner,
            lease,
            c,
            Some(ScheduleCancel::CredentialsRevoked.as_str()),
            now_ms,
        )
        .await?;
    }
    Ok(cancelled)
}

/// Appends an `operation.updated` change (operation id, its revision, send state and any result code; never content)
/// to the account's feed behind the lease fence, so the user's clients show the paused or cancelled send.
async fn notify(
    pool: &PgPool,
    owner: &str,
    lease: &AccountLease,
    send: &SendRecord,
    code: Option<&'static str>,
    now_ms: i64,
) -> Result<(), WorkerError> {
    let mut tx = tenant_tx(pool, lease.organization).await?;
    fence(&mut tx, owner, lease, now_ms).await?;
    let row: Option<(i64, String)> = sqlx::query_as(
        "SELECT revision, uuidv7()::text FROM operation_dedupe WHERE id = $1::uuid AND mailbox_account_id = $2::uuid",
    )
    .bind(send.operation.to_string())
    .bind(lease.account.to_string())
    .fetch_optional(&mut *tx)
    .await?;
    let Some((revision, event)) = row else {
        return Ok(());
    };
    let state: SendState = send.state;
    let mut payload = SafePayload::new().with("send_state", send_state_code(state));
    if let Some(code) = code {
        payload = payload.with("result_code", code);
    }
    changes::append(
        &mut tx,
        &NewChange {
            organization: lease.organization,
            account: lease.account,
            event_id: event.parse().map_err(|_| WorkerError::Database)?,
            kind: OPERATION_UPDATED,
            entity_id: send.operation.uuid(),
            entity_revision: revision.max(1),
            payload,
        },
    )
    .await
    .map_err(|_| WorkerError::Database)?;
    tx.commit().await?;
    Ok(())
}

impl<A: ProviderAdapter, B> AccountWorker<A, B> {
    /// The PostgreSQL sync store of this lease (tests, status).
    pub fn store(&self) -> &PgSyncStore {
        &self.store
    }
}
