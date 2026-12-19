// SPDX-License-Identifier: AGPL-3.0-only
//! Classification and custom-box rescoring of one leased account (P10.12; blueprint §10, §4.4; ADR-0007, ADR-0008,
//! ADR-0019; I-05, I-06, I-07, I-09; `.claude/rules/decision-engine.md`).
//!
//! The worker is the decision engine's client. Both passes follow the pipeline order of
//! docs/architecture/decision-engine.md: transient body fetch from the provider (RAM only, never persisted, I-06) →
//! deterministic preprocessing → serialized state → [`ModelPool`] (fixed task set + custom labels) → calibration →
//! versioned commit (user overrides applied last by the commit). Nothing here calls an LLM or writes to the
//! provider (I-05, I-07): the only provider call is the read-only `fetch_message`.
//!
//! * **Classification** ([`run_classification`]): a bounded pass over the account's live messages without a current
//!   classification (no row, an older revision, another model or task set, or `pending`) or without a decision row
//!   of some member holding a grant (access gained after classification), never-classified first and newest first. Mail received within [`DecisionConfig::new_mail_window_ms`] goes to the model's new-mail lane,
//!   older mail to catch-up. Every model outcome commits — calibrated, or the visible `pending` (E06) — for each
//!   member holding a live grant on the account, behind the account lease fence. After a committed new-mail
//!   classification the worker calls `Service::dispatch_push` (P10.08): an opaque wake-up to the members it is
//!   important for (E07). History is never pushed.
//!   The pass never outruns the account lease (P10.18): before every provider fetch and every commit the lease is
//!   renewed (or, without a renewal, checked) and the fence reads the clock afresh, so a worker whose lease expired
//!   mid-pass stops instead of committing behind a stale `now`. The pass is bounded by time too
//!   ([`DecisionConfig::classify_budget`]): once it is spent no further message is fetched and a model answer is
//!   waited for only as long as the budget has left; what is not answered then is left uncommitted (`deferred`)
//!   for the next cycle and its model requests are cancelled, so nothing deferred stays queued in the pool
//!   (P10.20); a model timeout (`pending`, also one exactly at the deadline) cancels its request too (P10.21),
//!   so sends and actions of the cycle are not held up. The first message always gets its full
//!   [`DecisionConfig::wait`], so every pass makes progress.
//! * **Box rescoring** ([`run_box_rescore`]): claims the account's low-priority `box.rescore` jobs and runs
//!   `Service::rescore_smart_box` with the production [`PoolBoxScorer`] (background lane). A pass that leaves
//!   messages unscored hands the job back to the queue at once (bounded passes, re-queued at low priority until
//!   coverage is complete); a pass without any progress (model unavailable or overloaded, nothing answered, or
//!   every result discarded as stale) is a retryable failure that waits [`DecisionConfig::retry_ms`]; complete
//!   coverage completes the job. A worker whose model pool is not the model the service counts ends its jobs at
//!   once as `model_mismatch` (P10.19): their results could only ever be stale.
//!
//! The model runtime is the deployment's [`ModelPool`] (backend from the selected artifact); a worker without a
//! [`DecisionClient`] runs neither pass, so mail stays unclassified and boxes stay at partial coverage — visible,
//! never guessed.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use decision_engine::{
    ActiveModel, AuthFacts, BoxTask, CalibrationInput, Calibrator, Classification, ClassifyRequest,
    CommitOutcome, CommitTarget, Lane as ModelLane, ModelPool, PreprocessConfig, PreprocessInput,
    ServingError, TAXONOMY_VERSION, TaskRegistry, Ticket, UserContext, commit_classification,
    preprocess, user_corrections,
};
use domain::id::{MessageId, UserId};
use domain::provider::ProviderKey;
use provider_core::{AccountRef, FetchFields, ProviderAdapter, ProviderRef};
use provider_sync::key::parse_key;
use service::smart_boxes::{BoxScorer, RESCORE_JOB, ScoreFuture};
use service::{Service, ServiceError};
use sqlx::Row;
use sqlx::postgres::PgPool;
use storage::field::{FieldContext, FieldKeyring};
use storage::jobs::{Failure, JobQueue, Lane, LeasedJob};

use crate::WorkerError;
use crate::jobs::{fence, tenant_tx, yield_job};
use connection_manager::lease::{AccountLease, LeaseManager};

/// How a classification pass keeps the account lease (P10.18): the clock every fence reads `now` from and, when
/// configured, the renewal (manager, lease length) applied before each provider fetch and each commit.
#[derive(Clone, Copy)]
pub struct PassLease<'a> {
    /// The worker's clock (ms since the epoch).
    pub clock: &'a (dyn Fn() -> i64 + Send + Sync),
    /// Renewal of the lease; `None` only checks it against the fence.
    pub renewal: Option<(&'a LeaseManager, u64)>,
}

impl std::fmt::Debug for PassLease<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PassLease")
            .field("renewal", &self.renewal.map(|(_, ms)| ms))
            .finish_non_exhaustive()
    }
}

impl PassLease<'_> {
    fn now(&self) -> i64 {
        (self.clock)()
    }

    /// Renews (or checks) `lease` at the current time; `Err(LeaseLost)` once it expired or was taken over.
    /// Returns the time the lease was kept at.
    async fn keep(
        &self,
        pool: &PgPool,
        owner: &str,
        lease: &AccountLease,
    ) -> Result<i64, WorkerError> {
        let now = self.now();
        if let Some((leases, lease_ms)) = self.renewal {
            // Only the expiry changes; the fence uses owner and epoch, so the held copy stays valid.
            let mut held = lease.clone();
            leases.renew(&mut held, lease_ms, now).await?;
            return Ok(now);
        }
        let mut tx = tenant_tx(pool, lease.organization).await?;
        fence(&mut tx, owner, lease, now).await?;
        tx.rollback().await?;
        Ok(now)
    }
}

/// Bounds of the worker's decision passes. Engineering defaults; reference-server values come with M12.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DecisionConfig {
    /// Longest wait for one message's model answer before it counts as not answered (`pending`).
    pub wait: Duration,
    /// Messages one classification pass takes at most.
    pub classify_limit: u32,
    /// Time one classification pass may spend before it stops fetching and waiting (P10.18); the rest of its
    /// messages are left for the next cycle.
    pub classify_budget: Duration,
    /// `box.rescore` jobs one cycle runs at most.
    pub rescore_jobs: u32,
    /// Messages one rescoring pass of one box scores at most.
    pub rescore_limit: usize,
    /// Mail received at most this long ago is new mail (new-mail lane, push); older is catch-up.
    pub new_mail_window_ms: i64,
    /// Wait before a rescoring job that made no progress runs again.
    pub retry_ms: u64,
    /// Lease of a claimed `box.rescore` job.
    pub job_lease_ms: u64,
    /// Preprocessing bounds.
    pub preprocess: PreprocessConfig,
}

impl Default for DecisionConfig {
    fn default() -> Self {
        Self {
            wait: Duration::from_secs(10),
            classify_limit: 50,
            // A third of the default 90 s account lease (`ProcessConfig::lease_ms`).
            classify_budget: Duration::from_secs(30),
            rescore_jobs: 4,
            rescore_limit: 50,
            new_mail_window_ms: 24 * 3_600_000,
            retry_ms: 60_000,
            job_lease_ms: 300_000,
            preprocess: PreprocessConfig::default(),
        }
    }
}

/// The decision engine as the worker uses it: the model pool, the calibration record of its model and the pass
/// bounds.
#[derive(Debug)]
pub struct DecisionClient {
    pool: Arc<ModelPool>,
    calibrator: Calibrator,
    config: DecisionConfig,
}

impl DecisionClient {
    /// A client of `pool` calibrated by `calibrator` (a record for another model is not applied: `needs_review`).
    pub fn new(pool: Arc<ModelPool>, calibrator: Calibrator, config: DecisionConfig) -> Self {
        Self {
            pool,
            calibrator,
            config,
        }
    }

    /// The model the pool serves.
    pub fn model_version(&self) -> &str {
        self.pool.model_version()
    }

    /// The pass bounds.
    pub fn config(&self) -> &DecisionConfig {
        &self.config
    }

    fn active(&self) -> ActiveModel {
        ActiveModel {
            model_version: self.model_version().to_owned(),
            taxonomy_version: TAXONOMY_VERSION,
        }
    }
}

/// The service and decision client an account worker classifies and rescores with.
#[derive(Clone, Debug)]
pub struct Decisions {
    /// The shared service layer (box rescoring, push dispatch).
    pub service: Arc<Service>,
    /// The decision engine client.
    pub client: Arc<DecisionClient>,
}

/// What one classification pass did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ClassifyPass {
    /// Messages committed as classified (for at least one member).
    pub classified: u64,
    /// Messages committed as visible `pending` (model did not answer, message unreadable).
    pub pending: u64,
    /// Messages whose result was discarded as stale for every member.
    pub stale: u64,
    /// New-mail messages handed to push dispatch.
    pub pushed: u64,
    /// Messages left uncommitted because the pass spent its time budget (taken again on the next pass).
    pub deferred: u64,
}

/// What one cycle's box rescoring did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RescorePass {
    /// Jobs run.
    pub jobs: u64,
    /// Cache rows written.
    pub scored: u64,
    /// Jobs completed (coverage complete).
    pub completed: u64,
    /// Jobs handed back for another pass.
    pub requeued: u64,
}

/// One message's transient decision state, or `None` when it could not be fetched or parsed (stays `pending`).
/// The raw message lives only inside this call (I-06).
async fn state_of<A: ProviderAdapter + Sync>(
    adapter: &A,
    account: AccountRef,
    key: ProviderKey,
    addresses: &[String],
    config: &PreprocessConfig,
) -> Option<(String, bool)> {
    let payload = adapter
        .fetch_message(&ProviderRef::new(account, key), FetchFields::Full)
        .await
        .ok()?;
    let addrs: Vec<&str> = addresses.iter().map(String::as_str).collect();
    let state = preprocess(
        &PreprocessInput {
            raw: payload.raw(),
            account_addresses: &addrs,
            // The provider adapters expose no trusted Authentication-Results context yet: unknown, never taken
            // from the message itself.
            trusted_auth: AuthFacts::unknown(),
            user_context: UserContext::default(),
        },
        config,
    )
    .ok()?;
    Some((state.serialize(), state.truncation.truncated))
}

/// Waits for a model answer without blocking the async runtime.
async fn answer(ticket: Ticket, budget: Duration) -> Result<Classification, ServingError> {
    tokio::task::spawn_blocking(move || ticket.wait_for(budget))
        .await
        .unwrap_or(Err(ServingError::ShuttingDown))
}

/// [`answer`] that hands the ticket back, so a caller that gives the answer up can still [`Ticket::cancel`] it.
async fn answer_keeping(
    ticket: Ticket,
    budget: Duration,
) -> (Result<Classification, ServingError>, Option<Ticket>) {
    tokio::task::spawn_blocking(move || {
        let reply = ticket.wait_for(budget);
        (reply, Some(ticket))
    })
    .await
    .unwrap_or((Err(ServingError::ShuttingDown), None))
}

/// The account's own address (identity), for the header facts (`to_me`, …).
async fn account_addresses(
    pool: &PgPool,
    keys: &FieldKeyring,
    lease: &AccountLease,
) -> Result<Vec<String>, WorkerError> {
    let mut tx = tenant_tx(pool, lease.organization).await?;
    let enc: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT email_enc FROM mailbox_accounts WHERE id = $1::uuid")
            .bind(lease.account.to_string())
            .fetch_optional(&mut *tx)
            .await?
            .flatten();
    tx.commit().await?;
    Ok(enc
        .and_then(|enc| {
            keys.decrypt(
                &FieldContext::new("mailbox_accounts.email_enc", lease.account.uuid()),
                &enc,
            )
            .ok()
        })
        .and_then(|b| String::from_utf8(b.to_vec()).ok())
        .map(|s| s.to_lowercase())
        .into_iter()
        .collect())
}

/// The production [`BoxScorer`]: each message fetched transiently, preprocessed, scored in the model's background
/// lane with the box's labels and calibrated (`custom` map of the record).
pub struct PoolBoxScorer<'w, A> {
    pool: &'w PgPool,
    adapter: &'w A,
    lease: &'w AccountLease,
    addresses: Vec<String>,
    client: &'w DecisionClient,
}

impl<'w, A: ProviderAdapter + Sync> PoolBoxScorer<'w, A> {
    /// A scorer for the account of `lease`, reading through `adapter`.
    pub async fn new(
        pool: &'w PgPool,
        adapter: &'w A,
        lease: &'w AccountLease,
        keys: &FieldKeyring,
        client: &'w DecisionClient,
    ) -> Result<Self, WorkerError> {
        Ok(Self {
            pool,
            adapter,
            lease,
            addresses: account_addresses(pool, keys, lease).await?,
            client,
        })
    }

    async fn provider_keys(
        &self,
        messages: &[(MessageId, u64)],
    ) -> Result<HashMap<String, ProviderKey>, WorkerError> {
        let ids: Vec<String> = messages.iter().map(|(m, _)| m.to_string()).collect();
        let mut tx = tenant_tx(self.pool, self.lease.organization).await?;
        let rows = sqlx::query(
            "SELECT id::text, provider_key FROM messages
              WHERE id = ANY ($1::uuid[]) AND mailbox_account_id = $2::uuid AND deleted_at IS NULL",
        )
        .bind(&ids)
        .bind(self.lease.account.to_string())
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(rows
            .iter()
            .filter_map(|r| {
                parse_key(self.lease.account, r.get::<&str, _>(1))
                    .map(|k| (r.get::<String, _>(0), k))
            })
            .collect())
    }

    async fn score_all(
        &self,
        task: &BoxTask,
        messages: &[(MessageId, u64)],
    ) -> Vec<Option<Vec<f32>>> {
        let Ok(keys) = self.provider_keys(messages).await else {
            return vec![None; messages.len()];
        };
        let account = AccountRef::new(self.lease.organization, self.lease.account);
        let labels = task.labels().to_vec();
        let mut tickets = Vec::with_capacity(messages.len());
        for (message, revision) in messages {
            let Some(key) = keys.get(&message.to_string()).cloned() else {
                tickets.push(None);
                continue;
            };
            let state = state_of(
                self.adapter,
                account,
                key,
                &self.addresses,
                &self.client.config.preprocess,
            )
            .await;
            tickets.push(state.and_then(|(state, truncated)| {
                self.client
                    .pool
                    .submit(ClassifyRequest {
                        state,
                        message_revision: *revision,
                        custom_labels: labels.clone(),
                        lane: ModelLane::Background,
                    })
                    .ok()
                    .map(|t| (t, truncated))
            }));
        }
        let mut out = Vec::with_capacity(tickets.len());
        for t in tickets {
            let Some((ticket, truncated)) = t else {
                out.push(None);
                continue;
            };
            out.push(match answer(ticket, self.client.config.wait).await {
                Ok(raw) if raw.custom.len() == labels.len() => Some(
                    self.client
                        .calibrator
                        .calibrate(
                            &raw,
                            CalibrationInput {
                                truncated,
                                ..CalibrationInput::default()
                            },
                        )
                        .custom,
                ),
                _ => None,
            });
        }
        out
    }
}

impl<A: ProviderAdapter + Sync> BoxScorer for PoolBoxScorer<'_, A> {
    fn model_version(&self) -> &str {
        self.client.model_version()
    }

    fn score<'a>(
        &'a mut self,
        task: &'a BoxTask,
        messages: &'a [(MessageId, u64)],
    ) -> ScoreFuture<'a> {
        Box::pin(self.score_all(task, messages))
    }
}

/// Runs up to [`DecisionConfig::rescore_jobs`] due `box.rescore` jobs of the leased account (see the module docs).
#[allow(clippy::too_many_arguments)]
pub async fn run_box_rescore<A: ProviderAdapter + Sync>(
    pool: &PgPool,
    owner: &str,
    lease: &AccountLease,
    adapter: &A,
    keys: &FieldKeyring,
    queue: &JobQueue,
    decisions: &Decisions,
    now_ms: i64,
) -> Result<RescorePass, WorkerError> {
    let client = decisions.client.as_ref();
    let config = client.config;
    let jobs = crate::jobs::claim_account_jobs(
        pool,
        owner,
        lease,
        &[RESCORE_JOB],
        &[Lane::Backfill],
        config.rescore_jobs.max(1),
        config.job_lease_ms,
        now_ms,
    )
    .await?;
    let mut pass = RescorePass::default();
    if jobs.is_empty() {
        return Ok(pass);
    }
    // A pool serving another model than the one the service counts would score only stale results: every commit
    // discarded, no pass ever progressing. Such a job ends at once (dead letter `model_mismatch`), before any
    // provider fetch or model run; a missing model stays the retryable `model_unavailable` (P10.19).
    let mismatch = decisions
        .service
        .smart_box_model()
        .is_some_and(|active| active != client.model_version());
    if mismatch {
        for job in jobs {
            pass.jobs += 1;
            fail(
                queue,
                &job,
                Failure::Permanent {
                    code: "model_mismatch",
                },
                now_ms,
            )
            .await?;
        }
        return Ok(pass);
    }
    let mut scorer = PoolBoxScorer::new(pool, adapter, lease, keys, client).await?;
    for job in jobs {
        pass.jobs += 1;
        let Some(box_id) = job.ref_id else {
            fail(queue, &job, Failure::Permanent { code: "no_box" }, now_ms).await?;
            continue;
        };
        let outcome = decisions
            .service
            .rescore_smart_box(
                lease.organization,
                box_id,
                lease.account,
                &mut scorer,
                config.rescore_limit.max(1),
            )
            .await;
        let retry = |code| Failure::Retryable {
            code,
            retry_after_ms: Some(config.retry_ms),
        };
        match outcome {
            Err(ServiceError::Unavailable) => {
                fail(queue, &job, retry("model_unavailable"), now_ms).await?;
            }
            Err(_) => fail(queue, &job, retry("box_rescore"), now_ms).await?,
            Ok(out) => {
                pass.scored += out.scored;
                if out.remaining == 0 {
                    queue
                        .complete(&job, now_ms)
                        .await
                        .map_err(|_| WorkerError::Database)?;
                    pass.completed += 1;
                } else if out.scored > 0 {
                    // Progress: straight back to the queue in its low-priority lane for the next bounded pass. Only
                    // a committed score is progress: results discarded as stale never are (P10.19).
                    yield_job(pool, &job, job.cursor_hint_enc.as_deref(), now_ms).await?;
                    pass.requeued += 1;
                } else {
                    // Nothing committed (not answered, or only stale): wait, and let the attempt budget end a job
                    // that never progresses (its coverage stays visibly partial; the next edit enqueues it again).
                    fail(queue, &job, retry("box_rescore_pending"), now_ms).await?;
                }
            }
        }
    }
    Ok(pass)
}

async fn fail(
    queue: &JobQueue,
    job: &LeasedJob,
    failure: Failure,
    now_ms: i64,
) -> Result<(), WorkerError> {
    queue
        .fail(job, failure, now_ms)
        .await
        .map(|_| ())
        .map_err(|_| WorkerError::Database)
}

/// One message chosen for classification.
struct Candidate {
    message: MessageId,
    key: Option<ProviderKey>,
    revision: u64,
    new_mail: bool,
    received_ms: i64,
}

/// The members (as `user_id`) holding a live grant on the account `$1`, directly or through a team.
macro_rules! grantees {
    () => {
        "SELECT DISTINCT ms.user_id FROM memberships ms
          JOIN mailbox_grants g ON g.mailbox_account_id = $1::uuid
           AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())
           AND ((g.grantee_type = 'member' AND g.grantee_membership_id = ms.id)
             OR (g.grantee_type = 'team' AND EXISTS (
                     SELECT 1 FROM team_members tm
                      WHERE tm.team_id = g.grantee_team_id AND tm.membership_id = ms.id)))
         WHERE ms.status = 'active'"
    };
}

/// The members (as users) holding a live grant on the account, directly or through a team.
const GRANTEE_USERS: &str = concat!("SELECT user_id::text FROM (", grantees!(), ") g ORDER BY 1");

/// Messages without a current classification, or with one that a member holding a grant has no settled decision
/// of (access gained after the message was classified, or only a `pending` row left from a model outage while
/// another member's result was kept): that member gets theirs on this pass.
const CANDIDATES: &str = concat!(
    "WITH grantees AS (",
    grantees!(),
    ")
    SELECT m.id::text, m.provider_key, m.revision, (extract(epoch FROM m.received_at) * 1000)::bigint
      FROM messages m
      LEFT JOIN classifications c ON c.message_id = m.id
     WHERE m.mailbox_account_id = $1::uuid AND m.deleted_at IS NULL
       AND (c.id IS NULL OR c.message_revision < m.revision OR c.model_version <> $2
            OR c.taxonomy_version <> $3 OR c.status <> 'classified'
            OR EXISTS (SELECT 1 FROM grantees gu
                        WHERE NOT EXISTS (SELECT 1 FROM priorities p
                                           WHERE p.message_id = m.id AND p.user_id = gu.user_id
                                             AND p.decision <> 'pending')))
     ORDER BY (c.id IS NULL) DESC, m.received_at DESC, m.id
     LIMIT $4"
);

/// Classifies up to [`DecisionConfig::classify_limit`] messages of the leased account within
/// [`DecisionConfig::classify_budget`], keeping the lease through `keeper` (see the module docs).
#[allow(clippy::too_many_arguments)]
pub async fn run_classification<A: ProviderAdapter + Sync>(
    pool: &PgPool,
    owner: &str,
    lease: &AccountLease,
    adapter: &A,
    keys: &FieldKeyring,
    decisions: &Decisions,
    keeper: PassLease<'_>,
) -> Result<ClassifyPass, WorkerError> {
    run_classification_for(
        pool, owner, lease, adapter, keys, decisions, keeper, "other",
    )
    .await
}

/// [`run_classification`] of an account of `preset` (a preset key, the `preset` label of `towhom.sync.lag`).
///
/// P17.15: records into the observability of `decisions.service` — `towhom.decision.latency` (submit → answer of
/// each answered ticket), `towhom.decision.abstains` (committed but not classified: the model abstained or did not
/// answer) and `towhom.sync.lag` (provider arrival → classified commit of new mail).
#[allow(clippy::too_many_arguments)]
pub async fn run_classification_for<A: ProviderAdapter + Sync>(
    pool: &PgPool,
    owner: &str,
    lease: &AccountLease,
    adapter: &A,
    keys: &FieldKeyring,
    decisions: &Decisions,
    keeper: PassLease<'_>,
    preset: &str,
) -> Result<ClassifyPass, WorkerError> {
    use domain::metrics::{Label, LabelValue, Metric};
    let recorder = decisions.service.observability().recorder().clone();
    let classify = [(Label::Operation, LabelValue::code("classify"))];
    let client = decisions.client.as_ref();
    let config = client.config;
    let active = client.active();
    let mut pass = ClassifyPass::default();
    let now_ms = keeper.keep(pool, owner, lease).await?;
    let budget_ms = i64::try_from(config.classify_budget.as_millis()).unwrap_or(i64::MAX);
    let deadline = now_ms.saturating_add(budget_ms);
    let remaining =
        || Duration::from_millis(u64::try_from(deadline.saturating_sub(keeper.now())).unwrap_or(0));
    let mut tx = tenant_tx(pool, lease.organization).await?;
    fence(&mut tx, owner, lease, now_ms).await?;
    let rows = sqlx::query(CANDIDATES)
        .bind(lease.account.to_string())
        .bind(&active.model_version)
        .bind(i32::try_from(active.taxonomy_version).unwrap_or(i32::MAX))
        .bind(i64::from(config.classify_limit.max(1)))
        .fetch_all(&mut *tx)
        .await?;
    let users: Vec<String> = sqlx::query_scalar(GRANTEE_USERS)
        .bind(lease.account.to_string())
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    let users: Vec<UserId> = users.iter().filter_map(|u| u.parse().ok()).collect();
    let mut candidates = Vec::with_capacity(rows.len());
    for r in &rows {
        let Ok(message) = r.get::<&str, _>(0).parse::<MessageId>() else {
            return Err(WorkerError::Database);
        };
        candidates.push(Candidate {
            message,
            key: parse_key(lease.account, r.get::<&str, _>(1)),
            revision: u64::try_from(r.get::<i64, _>(2)).map_err(|_| WorkerError::Database)?,
            new_mail: r.get::<i64, _>(3) >= now_ms - config.new_mail_window_ms,
            received_ms: r.get::<i64, _>(3),
        });
    }
    if candidates.is_empty() || users.is_empty() {
        return Ok(pass);
    }
    let addresses = account_addresses(pool, keys, lease).await?;
    let account = AccountRef::new(lease.organization, lease.account);
    // New mail is submitted first and in the new-mail lane; the pool serves it before catch-up and background.
    candidates.sort_by_key(|c| !c.new_mail);
    let mut submitted = Vec::with_capacity(candidates.len());
    for (i, c) in candidates.iter().enumerate() {
        // The budget bounds the fetching; the first message is always taken so every pass makes progress.
        if i > 0 && remaining().is_zero() {
            break;
        }
        // The fetch is a provider call: only while the lease is held (renewed).
        keeper.keep(pool, owner, lease).await?;
        let state = match c.key.clone() {
            Some(key) => state_of(adapter, account, key, &addresses, &config.preprocess).await,
            None => None,
        };
        let ticket = match state {
            None => Err(ServingError::Backend("message not readable".into())),
            Some((state, truncated)) => client
                .pool
                .submit(ClassifyRequest {
                    state,
                    message_revision: c.revision,
                    custom_labels: Vec::new(),
                    lane: if c.new_mail {
                        ModelLane::NewMail
                    } else {
                        ModelLane::CatchUp
                    },
                })
                .map(|t| (t, truncated)),
        };
        submitted.push(ticket.map(|(t, truncated)| (t, truncated, std::time::Instant::now())));
    }
    pass.deferred = (candidates.len() - submitted.len()) as u64;
    let registry = TaskRegistry::taxonomy_v1();
    let total = submitted.len();
    let mut submitted = submitted.into_iter();
    for (i, c) in candidates.iter().enumerate() {
        let Some(ticket) = submitted.next() else {
            break;
        };
        let (outcome, truncated) = match ticket {
            Ok((t, truncated, submitted_at)) => {
                // The first answer gets the full wait; later ones only what the budget has left.
                let wait = if i == 0 {
                    config.wait
                } else {
                    config.wait.min(remaining())
                };
                let (outcome, ticket) = answer_keeping(t, wait).await;
                if matches!(outcome, Err(ServingError::Delayed)) {
                    if wait < config.wait {
                        // Budget spent, not a model timeout: this and the rest stay uncommitted for the next pass.
                        // Their tickets are cancelled (P10.20): what is still queued leaves the model pool instead
                        // of running for nobody and being submitted again next cycle.
                        pass.deferred += (total - i) as u64;
                        let rest = submitted.by_ref().flatten().map(|(t, _, _)| t);
                        for t in ticket.into_iter().chain(rest) {
                            t.cancel();
                        }
                        break;
                    }
                    // A model timeout (also one exactly at the pass deadline) commits the visible `pending`, and
                    // its request is cancelled too (P10.21): the next pass submits the message again, so a late
                    // answer would be for nobody.
                    if let Some(t) = ticket {
                        t.cancel();
                    }
                }
                if outcome.is_ok() {
                    let ms = u64::try_from(submitted_at.elapsed().as_millis()).unwrap_or(u64::MAX);
                    recorder.observe(Metric::DecisionLatency, &classify, ms);
                }
                (outcome, truncated)
            }
            Err(e) => (Err(e), false),
        };
        let now = keeper.keep(pool, owner, lease).await?;
        let mut tx = tenant_tx(pool, lease.organization).await?;
        fence(&mut tx, owner, lease, now).await?;
        let mut committed = false;
        let mut classified = false;
        for user in &users {
            let corrections = user_corrections(&mut tx, *user).await?;
            let result = client.calibrator.settle(
                &outcome,
                &active.model_version,
                c.revision,
                CalibrationInput {
                    truncated,
                    corrections,
                },
            );
            debug_assert_eq!(result.taxonomy_version, registry.version());
            let target = CommitTarget {
                organization: lease.organization,
                mailbox_account: lease.account,
                message: c.message,
                user: *user,
            };
            if commit_classification(&mut tx, &target, &result, &active).await?
                == CommitOutcome::Committed
            {
                committed = true;
                classified |= result.status == decision_engine::ClassificationStatus::Classified;
            }
        }
        tx.commit().await?;
        match (committed, classified) {
            (false, _) => pass.stale += 1,
            (true, true) => pass.classified += 1,
            (true, false) => {
                pass.pending += 1;
                recorder.add(Metric::DecisionAbstains, &classify, 1);
            }
        }
        if committed && classified && c.new_mail {
            let lag = u64::try_from(now.saturating_sub(c.received_ms)).unwrap_or(0);
            recorder.observe(
                Metric::SyncLag,
                &[(Label::Preset, LabelValue::code(preset))],
                lag,
            );
        }
        if committed && classified && c.new_mail {
            // Push is a hint: a process without push gateways (`Unavailable`) or a failed dispatch never fails the
            // classification that is already committed.
            if decisions
                .service
                .dispatch_push(lease.organization, lease.account, c.message)
                .await
                .is_ok()
            {
                pass.pushed += 1;
            }
        }
    }
    Ok(pass)
}
