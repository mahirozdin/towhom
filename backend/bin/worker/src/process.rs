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

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use connection_manager::lease::{AccountLease, LeaseError, LeaseManager};
use domain::id::MailboxAccountId;
use provider_core::AccountRef;
use provider_sync::BodySink;
use provider_sync::pg::{PgSendStore, SyncLease};
use sqlx::postgres::PgPool;
use tokio::sync::watch;

use crate::WorkerError;
use crate::account::{AccountConfig, AccountWorker, Clock, CycleReport, revoke};
use crate::connector::{ConnectError, Connector, MailboxAdapter};
use crate::jobs::{fence, tenant_tx};
use crate::keys::FieldRoots;
use crate::vitals::Vitals;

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
    /// Pause before a failed account is tried again (the lease is released meanwhile).
    pub retry_after: Duration,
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
    /// The credential is revoked; scheduled sends were cancelled and the lease released.
    Revoked,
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
            Err(ConnectError::Revoked) => {
                let clock = self.clock.clone();
                let sends = PgSendStore::new(self.pool.clone()).fenced(
                    SyncLease {
                        organization: lease.organization,
                        account: lease.account,
                        owner: owner.clone(),
                        epoch: lease.epoch,
                    },
                    move || clock(),
                );
                let r = revoke(
                    &self.pool,
                    &owner,
                    &lease,
                    &sends,
                    self.config.account.send,
                    (self.clock)(),
                )
                .await;
                self.release(&lease).await;
                return match r {
                    Ok(_) => Ended::Revoked,
                    Err(WorkerError::LeaseLost) => Ended::LeaseLost,
                    Err(e) => Ended::Failed(e),
                };
            }
            Err(ConnectError::Unavailable(e)) => {
                self.release(&lease).await;
                return Ended::Failed(WorkerError::Provider(e.kind()));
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
            loop {
                let report = worker.cycle().await?;
                self.metrics.record_cycle(preset, &report);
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
        match outcome {
            Ok(e) => {
                self.release(worker.lease()).await;
                e
            }
            Err(WorkerError::LeaseLost) => Ended::LeaseLost,
            Err(e) => {
                // Back off while still holding the lease (it expires on its own if this process dies), then give
                // it back; the next claim retries. A rejected credential is re-checked by the next connect. The
                // user's due actions and sends still leave during the pause (P20.06).
                let stop = async {
                    let _ = shutdown.changed().await;
                };
                worker.pause(self.config.retry_after, stop, e).await;
                self.release(worker.lease()).await;
                Ended::Failed(e)
            }
        }
    }
}
