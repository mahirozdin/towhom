// SPDX-License-Identifier: AGPL-3.0-only
//! The worker process loop (P8.14; ADR-0007; `.claude/rules/credentials.md`: two workers never drive one mailbox).
//!
//! [`Worker::run`] claims free or expired account leases on every tick and runs one task per claimed account
//! ([`Worker::drive`]): connect → [`AccountWorker::start`] → cycles, each followed by a lease renewal and a wait for
//! a provider notice or the poll interval, during which the user's due actions and sends still run (P20.06). Inside a cycle the account worker renews the lease before every phase,
//! action job, backfill step and submission ([`AccountWorker::keep_lease`]), so a cycle longer than the lease never
//! keeps calling the provider after another worker took the account. A lost lease ends the task without another write (every write is
//! fenced); a revoked credential cancels the account's scheduled sends; a shutdown releases the lease so another
//! worker can take the account at once.
//!
//! **Heartbeat (P20.07a).** Beside the task a heartbeat renews the lease every third of its length, start included, so
//! one long provider call (the first listing of a large mailbox) does not lose the account. A lease it finds lost is
//! only flagged; no running call is cancelled, because a cut submission would have an unknown outcome. **Watchdog:**
//! without any sign of progress for [`WorkerConfig::stalled_after_ms`] it stops renewing, so a hung task loses the
//! account; once the lease is gone and no submission is running, the task is ended ([`Ended::Stalled`]) and this
//! process may claim the account again. Accounts it still drives are left out of its claims, so their epoch stays.
//!
//! **Connection state (P20.13, ADR-0033).** The task's result says whether the account is connected, not the connector: the
//! sign-in runs with the first command. A cycle whose sync succeeded writes `connected`, [`DEGRADED_AFTER`] provider
//! failures in a row write `degraded` (still retried), and one refused mailbox sign-in writes `auth_required`, which ends
//! the task and every further claim until the credential is renewed. Only a change of state is written, behind the lease
//! fence. A vault, key or database failure says nothing about the provider and writes nothing.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use connection_manager::lease::{AccountLease, LeaseError, LeaseManager};
use domain::id::MailboxAccountId;
use provider_core::{AccountRef, ProviderAdapter, ProviderErrorKind};
use provider_sync::BodySink;
use provider_sync::pg::{PgSendStore, SyncLease};
use sqlx::postgres::PgPool;
use tokio::sync::watch;

use crate::WorkerError;
use crate::account::{AccountConfig, AccountWorker, Clock, CycleReport, revoke};
use crate::connector::{Connector, MailboxAdapter};
use crate::jobs::{fence, tenant_tx};
use crate::keys::FieldRoots;
use crate::vitals::Vitals;

/// Failed attempts in a row after which the account is `degraded` [PROPOSED]. The first one may be only a connection that the
/// provider closed; the second one, soon after it, failed on a new connection (P23.06).
pub const DEGRADED_AFTER: u32 = 2;
/// Longest wait for what the account's server says about the size of a message (P21.06).
const LIMIT_TIMEOUT: Duration = Duration::from_secs(10);

/// Process settings.
#[derive(Clone, Copy, Debug)]
pub struct WorkerConfig {
    /// Account lease length (ms); renewed every cycle.
    pub lease_ms: u64,
    /// Accounts claimed per tick at most.
    pub claim_limit: u32,
    /// Pause between claim ticks.
    pub claim_every: Duration,
    /// Poll interval when the provider sends no notice.
    pub poll: Duration,
    /// Pause before a failed account is tried again (the lease is released after it).
    pub retry_after: Duration,
    /// The same after the first provider failure in a row (P23.06): it is soon known whether the provider is away. [TARGET]
    pub first_retry_after: Duration,
    /// How often the heartbeat of a driven account looks (P20.07a); it renews once a third of the lease has passed.
    pub heartbeat: Duration,
    /// No sign of progress for this long [TARGET]: the heartbeat stops renewing, so a hung task loses the account (ms).
    pub stalled_after_ms: i64,
    /// Per-account settings.
    pub account: AccountConfig,
}

impl Default for WorkerConfig {
    fn default() -> Self {
        Self {
            lease_ms: 90_000,
            claim_limit: 50,
            claim_every: Duration::from_secs(5),
            poll: Duration::from_secs(60),
            retry_after: Duration::from_secs(30),
            first_retry_after: Duration::from_secs(5),
            heartbeat: Duration::from_secs(5),
            stalled_after_ms: 300_000,
            account: AccountConfig::default(),
        }
    }
}

/// How an account task ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ended {
    /// Shut down; the lease was released.
    Shutdown,
    /// The lease was lost (another worker took the account).
    LeaseLost,
    /// The account made no progress for [`WorkerConfig::stalled_after_ms`] and its lease expired: the hung task was
    /// ended, and any worker (this one included) can claim the account again.
    Stalled,
    /// The credential is revoked; scheduled sends were cancelled, the account became `auth_required` and the lease was
    /// released.
    Revoked,
    /// The provider refused the mailbox sign-in (P20.13): the account became `auth_required` and the lease was released.
    /// Its actions and sends wait for a new credential.
    SignInRefused,
    /// The account failed (provider or database); the lease was released for a later retry.
    Failed(WorkerError),
}

/// One worker process.
pub struct Worker<C, B> {
    pool: PgPool,
    leases: Arc<LeaseManager>,
    connector: Arc<C>,
    bodies: Arc<B>,
    roots: Arc<FieldRoots>,
    config: WorkerConfig,
    clock: Clock,
    running: Arc<Mutex<BTreeSet<MailboxAccountId>>>,
    /// Provider failures in a row, per account; a success or a refused sign-in clears them.
    failures: Arc<Mutex<BTreeMap<MailboxAccountId, u32>>>,
    /// Until when a throttled account is left on the long wait (P21.17), kept across its tasks.
    calm: Arc<Mutex<BTreeMap<MailboxAccountId, Instant>>>,
    decisions: Option<crate::decide::Decisions>,
    push: service::reminders::PushGateways,
    metrics: crate::metrics::WorkerMetrics,
}

impl<C, B> std::fmt::Debug for Worker<C, B> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Worker")
            .field("leases", &self.leases)
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

/// An account this process drives; dropping it takes the account out of the running set.
struct Running<'r>(&'r Mutex<BTreeSet<MailboxAccountId>>, MailboxAccountId);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.1);
    }
}

/// A body sink shared by the account tasks.
struct Shared<B>(Arc<B>);

impl<B: BodySink> BodySink for Shared<B> {
    fn wants_bodies(&self) -> bool {
        self.0.wants_bodies()
    }

    fn accept(&self, message: &provider_core::ProviderRef, payload: provider_core::MessagePayload) {
        self.0.accept(message, payload);
    }
}

impl<C: Connector, B: BodySink + Send + Sync + 'static> Worker<C, B> {
    /// A worker `owner` (`[a-z0-9_.-]{1,64}`) on `pool` (a login role acting as the application role).
    pub fn new(
        pool: PgPool,
        owner: &str,
        connector: C,
        bodies: B,
        roots: FieldRoots,
        config: WorkerConfig,
        clock: Clock,
    ) -> Result<Self, WorkerError> {
        Ok(Self {
            leases: Arc::new(LeaseManager::new(pool.clone(), owner)?),
            pool,
            connector: Arc::new(connector),
            bodies: Arc::new(bodies),
            roots: Arc::new(roots),
            config,
            clock,
            running: Arc::new(Mutex::new(BTreeSet::new())),
            failures: Arc::default(),
            calm: Arc::default(),
            decisions: None,
            push: service::reminders::PushGateways::default(),
            metrics: crate::metrics::WorkerMetrics::unconfigured()?,
        })
    }

    /// P17.15: records into `observability` (the process's; the scrape listener serves it).
    pub fn with_observability(
        mut self,
        observability: Arc<service::observability::Observability>,
    ) -> Self {
        self.metrics = crate::metrics::WorkerMetrics::new(observability);
        self
    }

    /// The process's metrics.
    pub fn metrics(&self) -> &crate::metrics::WorkerMetrics {
        &self.metrics
    }

    /// P10.12: every account worker classifies and rescores with `decisions` (the deployment's model pool).
    pub fn with_decisions(mut self, decisions: crate::decide::Decisions) -> Self {
        self.decisions = Some(decisions);
        self
    }

    /// P10.13: every account worker pushes due reminders through `gateways` (the process's production gateways).
    pub fn with_push(mut self, gateways: service::reminders::PushGateways) -> Self {
        self.push = gateways;
        self
    }

    /// Claims leases until `shutdown` turns `true`, then waits for every account task (each releases its lease).
    pub async fn run(&self, mut shutdown: watch::Receiver<bool>) -> Result<(), WorkerError> {
        let mut tasks = tokio::task::JoinSet::new();
        loop {
            if *shutdown.borrow() {
                break;
            }
            // P17.15: queue depth and age of the job queue (aggregate, no tenant).
            self.metrics.record_queues(&self.pool).await;
            match self.claim().await {
                Ok(leases) => {
                    for lease in leases {
                        let this = self.handle();
                        let stop = shutdown.clone();
                        tasks.spawn(async move { this.drive(lease, stop).await });
                    }
                }
                Err(_) => {
                    // The database is unavailable: try again next tick.
                }
            }
            while tasks.try_join_next().is_some() {}
            tokio::select! {
                _ = tokio::time::sleep(self.config.claim_every) => {}
                _ = shutdown.changed() => {}
            }
        }
        while tasks.join_next().await.is_some() {}
        Ok(())
    }

    fn handle(&self) -> Self {
        Self {
            pool: self.pool.clone(),
            leases: self.leases.clone(),
            connector: self.connector.clone(),
            bodies: self.bodies.clone(),
            roots: self.roots.clone(),
            config: self.config,
            clock: self.clock.clone(),
            running: self.running.clone(),
            failures: self.failures.clone(),
            calm: self.calm.clone(),
            decisions: self.decisions.clone(),
            push: self.push.clone(),
            metrics: self.metrics.clone(),
        }
    }

    /// Claims accounts not already driven by this process.
    pub async fn claim(&self) -> Result<Vec<AccountLease>, WorkerError> {
        let driven: Vec<MailboxAccountId> = {
            let running = self.running.lock().unwrap_or_else(|e| e.into_inner());
            running.iter().copied().collect()
        };
        let leases = self
            .leases
            .claim_except(
                self.config.claim_limit,
                self.config.lease_ms,
                (self.clock)(),
                &driven,
            )
            .await?;
        let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        Ok(leases
            .into_iter()
            .filter(|l| running.insert(l.account))
            .collect())
    }

    /// Drives one claimed account until shutdown, lease loss, failure or a hang the watchdog ends.
    pub async fn drive(&self, lease: AccountLease, shutdown: watch::Receiver<bool>) -> Ended {
        // Dropped last, also on a panic: the account can be claimed again only once its task is gone.
        let _running = Running(&self.running, lease.account);
        let vitals = Arc::new(Vitals::default());
        // One future: when either side ends, the other is dropped with it, so no renewal outlives the task.
        let ended = tokio::select! {
            ended = self.drive_inner(lease.clone(), shutdown, vitals.clone()) => ended,
            () = self.heartbeat(&lease, &vitals) => Ended::Stalled,
        };
        self.metrics.record_ended(&ended);
        ended
    }

    /// Renews `lease` while its task shows signs of progress (see the module docs). Returns only when the task hangs,
    /// its lease is gone and no submission is running.
    async fn heartbeat(&self, lease: &AccountLease, vitals: &Vitals) {
        let third = self.config.lease_ms / 3;
        let every = i64::try_from(third).unwrap_or(i64::MAX);
        let mut held = lease.clone();
        let mut renewed_at = (self.clock)();
        let (mut seen, mut seen_at) = (vitals.count(), renewed_at);
        loop {
            tokio::time::sleep(self.config.heartbeat).await;
            let now = (self.clock)();
            let count = vitals.count();
            if count != seen {
                (seen, seen_at) = (count, now);
            }
            if now.saturating_sub(seen_at) >= self.config.stalled_after_ms {
                let gone = vitals.lost() || self.lease_gone(lease, now).await;
                // The task may have moved on while the lease was looked up: then it ends by itself.
                if gone && !vitals.submitting() && vitals.count() == seen {
                    return;
                }
                continue;
            }
            if vitals.lost() || now.saturating_sub(renewed_at) < every {
                continue;
            }
            // Bounded: a renewal that waits for a row lock must not stop the watchdog.
            let renewal = self.leases.renew(&mut held, self.config.lease_ms, now);
            match tokio::time::timeout(Duration::from_millis(third), renewal).await {
                Ok(Ok(())) => renewed_at = now,
                Ok(Err(LeaseError::Lost)) => vitals.lose(),
                // The database is unavailable: the next look tries again.
                Ok(Err(_)) | Err(_) => {}
            }
        }
    }

    /// Whether the database says that `lease` expired or was taken over (`false` when it cannot be asked).
    async fn lease_gone(&self, lease: &AccountLease, now: i64) -> bool {
        let check = async {
            let mut tx = tenant_tx(&self.pool, lease.organization).await?;
            fence(&mut tx, self.leases.owner(), lease, now).await?;
            tx.rollback().await?;
            Ok::<(), WorkerError>(())
        };
        let limit = Duration::from_millis(self.config.lease_ms / 3);
        matches!(
            tokio::time::timeout(limit, check).await,
            Ok(Err(WorkerError::LeaseLost))
        )
    }

    async fn release(&self, lease: &AccountLease) {
        let _ = self.leases.release(lease).await;
    }

    async fn drive_inner(
        &self,
        lease: AccountLease,
        mut shutdown: watch::Receiver<bool>,
        vitals: Arc<Vitals>,
    ) -> Ended {
        let account = AccountRef::new(lease.organization, lease.account);
        let owner = self.leases.owner().to_owned();
        let connected = self.connector.connect(&account).await;
        if let Err(e) = &connected {
            self.metrics.record_connect_failed(e);
        }
        let adapter = match connected {
            Ok(a) => a,
            Err(e) => {
                let e = WorkerError::from(provider_core::ProviderError::from(e));
                if e.sign_in_refused() {
                    return self.stop_signing_in(&lease, e, &mut shutdown).await;
                }
                self.count_failure(&lease, e).await;
                self.release(&lease).await;
                return Ended::Failed(e);
            }
        };
        vitals.tick();
        vitals.watch_provider(adapter.progress());
        let preset = adapter.preset_key();
        let _connected = self.metrics.connected(preset);
        let keys = (
            self.roots.keyring(lease.organization),
            self.roots.keyring(lease.organization),
        );
        let (Ok(keys), Ok(store_keys)) = keys else {
            self.release(&lease).await;
            return Ended::Failed(WorkerError::Keys);
        };
        let mut worker = match AccountWorker::new(
            self.pool.clone(),
            &owner,
            lease,
            adapter,
            Shared(self.bodies.clone()),
            keys,
            store_keys,
            self.config.account,
            self.clock.clone(),
        ) {
            Ok(w) => {
                let w = w
                    .with_lease_renewal(self.leases.clone(), self.config.lease_ms)
                    .with_vitals(vitals.clone())
                    .with_calm_until(self.calm(account.account()))
                    .with_push(self.push.clone());
                match &self.decisions {
                    Some(d) => w.with_decisions(d.clone()),
                    None => w,
                }
            }
            Err(e) => return Ended::Failed(e),
        };
        let outcome = async {
            worker.start().await?;
            vitals.tick();
            worker.hint();
            let mut limit_asked = false;
            loop {
                let report = worker.cycle().await?;
                self.metrics.record_cycle(preset, &report);
                if report.delta.is_some() {
                    self.failures().remove(&account.account());
                    self.set_state(worker.lease(), &["pending", "degraded"], "connected")
                        .await?;
                    if !limit_asked {
                        limit_asked = true;
                        self.learn_message_limit(worker.lease(), worker.adapter())
                            .await;
                    }
                }
                let mut lease = worker.lease().clone();
                self.leases
                    .renew(&mut lease, self.config.lease_ms, (self.clock)())
                    .await?;
                worker.set_lease(lease);
                vitals.tick();
                let wait = self
                    .config
                    .poll
                    .min(Duration::from_millis(self.config.lease_ms / 3));
                let mut stopped = false;
                let stop = async {
                    let _ = shutdown.changed().await;
                    stopped = true;
                };
                // A shutdown ends the wait, never a submission that runs beside it.
                let mut report = CycleReport::default();
                worker.wait(wait, stop, &mut report).await?;
                self.metrics.record_cycle(preset, &report);
                if stopped || *shutdown.borrow() {
                    return Ok::<Ended, WorkerError>(Ended::Shutdown);
                }
            }
        }
        .await;
        if let Some(until) = worker.adapter().throttled_until() {
            let mut calm = self.calm.lock().unwrap_or_else(|e| e.into_inner());
            calm.insert(account.account(), until);
        }
        match outcome {
            Ok(e) => {
                self.release(worker.lease()).await;
                e
            }
            Err(WorkerError::LeaseLost) => Ended::LeaseLost,
            Err(e) if e.sign_in_refused() => {
                self.stop_signing_in(worker.lease(), e, &mut shutdown).await
            }
            Err(e) => {
                let pause = self.count_failure(worker.lease(), e).await;
                // Back off while still holding the lease (it expires on its own if this process dies), then give
                // it back; the next claim retries. The user's due actions and sends still leave during the pause
                // (P20.06).
                let stop = async {
                    let _ = shutdown.changed().await;
                };
                match worker.pause(pause, stop).await {
                    Err(end) if end.sign_in_refused() => {
                        return self
                            .stop_signing_in(worker.lease(), end, &mut shutdown)
                            .await;
                    }
                    _ => {}
                }
                self.release(worker.lease()).await;
                Ended::Failed(e)
            }
        }
    }

    fn failures(&self) -> std::sync::MutexGuard<'_, BTreeMap<MailboxAccountId, u32>> {
        self.failures.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Until when the provider's last throttling answer to an earlier task still holds.
    fn calm(&self, account: MailboxAccountId) -> Option<Instant> {
        let mut calm = self.calm.lock().unwrap_or_else(|e| e.into_inner());
        calm.retain(|_, until| *until > Instant::now());
        calm.get(&account).copied()
    }

    /// Writes and announces the account's connection state behind the lease fence, if it is one of `from`.
    async fn set_state(
        &self,
        lease: &AccountLease,
        from: &[&str],
        to: &'static str,
    ) -> Result<(), WorkerError> {
        let mut tx = tenant_tx(&self.pool, lease.organization).await?;
        fence(&mut tx, self.leases.owner(), lease, (self.clock)()).await?;
        service::accounts::set_connection_state(
            &mut tx,
            lease.organization,
            lease.account,
            from,
            to,
        )
        .await
        .map_err(|_| WorkerError::Database)?;
        tx.commit().await?;
        Ok(())
    }

    /// P21.06: records the largest message the account's server says it takes, once per lease and after the first delta run:
    /// the composer then knows it before Send. Best effort: without an answer in time the stored value stays.
    async fn learn_message_limit(&self, lease: &AccountLease, adapter: &C::Adapter) {
        let account = AccountRef::new(lease.organization, lease.account);
        let asked = tokio::time::timeout(LIMIT_TIMEOUT, adapter.message_limit(&account)).await;
        let Ok(Ok(limit)) = asked else {
            return;
        };
        let written = async {
            let mut tx = tenant_tx(&self.pool, lease.organization).await?;
            fence(&mut tx, self.leases.owner(), lease, (self.clock)()).await?;
            service::accounts::set_announced_message_limit(
                &mut tx,
                lease.organization,
                lease.account,
                limit.and_then(|n| i64::try_from(n).ok()),
            )
            .await
            .map_err(|_| WorkerError::Database)?;
            tx.commit().await?;
            Ok::<(), WorkerError>(())
        };
        let _ = written.await;
    }

    /// Counts a failed attempt; the [`DEGRADED_AFTER`]th provider failure in a row makes the account `degraded`.
    /// Returns the pause before the next attempt: short after the first one, unless the provider asked for patience.
    async fn count_failure(&self, lease: &AccountLease, e: WorkerError) -> Duration {
        let WorkerError::Provider(kind) = e else {
            return self.config.retry_after;
        };
        let count = {
            let mut failures = self.failures();
            let n = failures.entry(lease.account).or_default();
            *n = n.saturating_add(1);
            *n
        };
        if count >= DEGRADED_AFTER {
            // Best effort: the next failure writes it.
            let _ = self
                .set_state(lease, &["pending", "connected"], "degraded")
                .await;
        }
        if count == 1 && kind != ProviderErrorKind::RateLimited {
            self.config.first_retry_after.min(self.config.retry_after)
        } else {
            self.config.retry_after
        }
    }

    /// The mailbox sign-in was refused, or its credential is gone (`e`): the account becomes `auth_required` and its lease
    /// is released, so nobody signs in again before the credential is renewed. A credential that is gone also cancels the
    /// scheduled sends; after a refusal they wait. While the database does not take the state the lease is kept: giving
    /// it back would present the refused password again.
    async fn stop_signing_in(
        &self,
        lease: &AccountLease,
        e: WorkerError,
        shutdown: &mut watch::Receiver<bool>,
    ) -> Ended {
        self.failures().remove(&lease.account);
        loop {
            let written = async {
                if e == WorkerError::Revoked {
                    self.cancel_scheduled(lease).await?;
                }
                self.set_state(
                    lease,
                    &["pending", "connected", "degraded"],
                    "auth_required",
                )
                .await
            }
            .await;
            match written {
                Ok(()) => {
                    self.release(lease).await;
                    return match e {
                        WorkerError::Revoked => Ended::Revoked,
                        _ => Ended::SignInRefused,
                    };
                }
                Err(WorkerError::LeaseLost) => return Ended::LeaseLost,
                Err(_) => {}
            }
            if !*shutdown.borrow() {
                tokio::select! {
                    _ = shutdown.changed() => {}
                    () = tokio::time::sleep(self.config.retry_after) => {}
                }
            }
            if *shutdown.borrow() {
                self.release(lease).await;
                return Ended::Failed(e);
            }
        }
    }

    async fn cancel_scheduled(&self, lease: &AccountLease) -> Result<(), WorkerError> {
        let clock = self.clock.clone();
        let sends = PgSendStore::new(self.pool.clone()).fenced(
            SyncLease {
                organization: lease.organization,
                account: lease.account,
                owner: self.leases.owner().to_owned(),
                epoch: lease.epoch,
            },
            move || clock(),
        );
        revoke(
            &self.pool,
            self.leases.owner(),
            lease,
            &sends,
            self.config.account.send,
            (self.clock)(),
        )
        .await?;
        Ok(())
    }
}
