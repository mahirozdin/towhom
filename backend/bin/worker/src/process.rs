// SPDX-License-Identifier: AGPL-3.0-only
//! The worker process loop (P8.14; ADR-0007; `.claude/rules/credentials.md`: two workers never drive one mailbox).
//!
//! [`Worker::run`] claims free or expired account leases on every tick and runs one task per claimed account
//! ([`Worker::drive`]): connect → [`AccountWorker::start`] → cycles, each followed by a lease renewal and a wait for
//! a provider notice or the poll interval. Inside a cycle the account worker renews the lease before every phase,
//! action job, backfill step and submission ([`AccountWorker::keep_lease`]), so a cycle longer than the lease never
//! keeps calling the provider after another worker took the account. A lost lease ends the task without another write (every write is
//! fenced); a revoked credential cancels the account's scheduled sends; a shutdown releases the lease so another
//! worker can take the account at once.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use connection_manager::lease::{AccountLease, LeaseManager};
use domain::id::MailboxAccountId;
use provider_core::AccountRef;
use provider_sync::BodySink;
use provider_sync::pg::{PgSendStore, SyncLease};
use sqlx::postgres::PgPool;
use tokio::sync::watch;

use crate::WorkerError;
use crate::account::{AccountConfig, AccountWorker, Clock, revoke};
use crate::connector::{ConnectError, Connector, MailboxAdapter};
use crate::keys::FieldRoots;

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

/// A body sink shared by the account tasks.
struct Shared<B>(Arc<B>);

impl<B: BodySink> BodySink for Shared<B> {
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
        let leases = self
            .leases
            .claim(
                self.config.claim_limit,
                self.config.lease_ms,
                (self.clock)(),
            )
            .await?;
        let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        Ok(leases
            .into_iter()
            .filter(|l| running.insert(l.account))
            .collect())
    }

    /// Drives one claimed account until shutdown, lease loss or failure.
    pub async fn drive(&self, lease: AccountLease, shutdown: watch::Receiver<bool>) -> Ended {
        let account = lease.account;
        let ended = self.drive_inner(lease, shutdown).await;
        self.metrics.record_ended(&ended);
        self.running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&account);
        ended
    }

    async fn release(&self, lease: &AccountLease) {
        let _ = self.leases.release(lease).await;
    }

    async fn drive_inner(&self, lease: AccountLease, mut shutdown: watch::Receiver<bool>) -> Ended {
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
            worker.hint();
            loop {
                let report = worker.cycle().await?;
                self.metrics.record_cycle(preset, &report);
                let mut lease = worker.lease().clone();
                self.leases
                    .renew(&mut lease, self.config.lease_ms, (self.clock)())
                    .await?;
                worker.set_lease(lease);
                let wait = self
                    .config
                    .poll
                    .min(Duration::from_millis(self.config.lease_ms / 3));
                tokio::select! {
                    _ = worker.wait(wait) => {}
                    _ = shutdown.changed() => return Ok::<Ended, WorkerError>(Ended::Shutdown),
                }
                if *shutdown.borrow() {
                    return Ok(Ended::Shutdown);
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
                // it back; the next claim retries. A rejected credential is re-checked by the next connect.
                tokio::select! {
                    _ = tokio::time::sleep(self.config.retry_after) => {}
                    _ = shutdown.changed() => {}
                }
                self.release(worker.lease()).await;
                Ended::Failed(e)
            }
        }
    }
}
