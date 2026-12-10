// SPDX-License-Identifier: AGPL-3.0-only
//! Leased jobs and the transactional outbox (P5.10; blueprint §8.3, ADR-0007, I-06, I-09).
//!
//! * **Enqueue** ([`enqueue`]) is an `INSERT` on the caller's connection, inside the caller's tenant transaction
//!   (`tenancy::scoped`): the job commits or rolls back together with the metadata change that caused it
//!   (transactional outbox), and row-level security keeps it in the caller's organization. A job carries IDs, a
//!   type code, a lane and an optional field-encrypted cursor hint — never a body (I-06).
//! * **Coalescing**: a job with a coalescing key ([`coalesce_key`], IDs and codes only) merges into the one
//!   pending (`ready` / `retry`) job with that key: the higher lane and the earlier due time win (a `retry` job
//!   keeps its backoff), the newer cursor hint replaces the older. A running job never absorbs a hint — a new
//!   pending job is created — and a pending job is not claimed while another job with its key runs.
//! * **Leasing** ([`JobQueue`]) crosses tenants through the `towhom_jobs_*` SECURITY DEFINER functions of the
//!   migration `20261209000005_jobs` (role `towhom_job_scheduler`). [`JobQueue::claim`] first returns expired
//!   leases to `retry` (or `dead` when the attempts are used up), then leases due jobs by lane, fair share across
//!   organizations inside a lane, and due time. Every claim counts an attempt and issues a fresh fencing token;
//!   [`JobQueue::complete`], [`JobQueue::fail`] and [`JobQueue::heartbeat`] must present it, so a worker that
//!   crashed (or stalled) before its ack and lost the lease can never ack the job a second worker now holds.
//! * **Retry** ([`Backoff`]): equal-jitter exponential backoff, never earlier than the provider's `Retry-After`.
//!   Permanent failures and exhausted attempts write an ID-only dead letter (`job_dead_letters`) whose error is a
//!   machine code (`[a-z0-9_.-]{1,64}`, enforced here and by a SQL check), never a message.
//!
//! Times are Unix milliseconds passed in by the caller ([`now_ms`] in production), so tests are deterministic.

use std::fmt;

use domain::id::{MailboxAccountId, OrganizationId, Uuid};
use domain::log::{Event, Field, Level, is_code};
use sqlx::Row;
use sqlx::postgres::{PgConnection, PgPool};

/// Default attempts before a job dies (`jobs.max_attempts` default).
pub const DEFAULT_MAX_ATTEMPTS: u32 = 8;

/// Priority lane (`jobs.priority`): interactive work is never starved by catch-up or backfill.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Lane {
    /// History backfill, custom-box rescoring.
    Backfill,
    /// Catch-up after reconnect, catch-up classification.
    CatchUp,
    /// Incoming mail and user-facing work.
    Interactive,
}

impl Lane {
    /// Every lane, most urgent first.
    pub const ALL: [Lane; 3] = [Lane::Interactive, Lane::CatchUp, Lane::Backfill];

    /// The `jobs.priority` value (higher runs first).
    pub fn priority(self) -> i16 {
        match self {
            Lane::Backfill => 0,
            Lane::CatchUp => 1,
            Lane::Interactive => 2,
        }
    }

    /// The lane of a `jobs.priority` value.
    pub fn from_priority(p: i16) -> Option<Lane> {
        match p {
            0 => Some(Lane::Backfill),
            1 => Some(Lane::CatchUp),
            2 => Some(Lane::Interactive),
            _ => None,
        }
    }
}

/// A job error. Carries codes only — never a database message, payload or credential.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum JobError {
    /// A type, error or owner code outside `[a-z0-9_.-]{1,64}`, or bad bounds (limit, lease, attempts).
    Invalid,
    /// No privilege (not a member of the application role) or a row-level-security refusal.
    PermissionDenied,
    /// The referenced mailbox account is not one of the caller's organization.
    UnknownAccount,
    /// The operating system's random source failed.
    Randomness,
    /// Any other database failure, with its SQLSTATE when there is one.
    Database(Option<String>),
}

impl JobError {
    /// Stable machine code for logs.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid => "job_invalid",
            Self::PermissionDenied => "permission_denied",
            Self::UnknownAccount => "unknown_account",
            Self::Randomness => "randomness",
            Self::Database(_) => "database",
        }
    }
}

impl fmt::Display for JobError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database(Some(state)) => write!(f, "database error {state}"),
            other => f.write_str(other.code()),
        }
    }
}

impl std::error::Error for JobError {}

impl From<sqlx::Error> for JobError {
    fn from(e: sqlx::Error) -> Self {
        match &e {
            sqlx::Error::Database(db) => match db.code().as_deref() {
                Some("42501") => Self::PermissionDenied,
                Some("23503") => Self::UnknownAccount,
                Some("22023") | Some("23514") => Self::Invalid,
                code => Self::Database(code.map(str::to_owned)),
            },
            _ => Self::Database(None),
        }
    }
}

/// Current time in Unix milliseconds.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn new_id() -> Result<Uuid, JobError> {
    let mut rand = [0u8; 16];
    getrandom::fill(&mut rand).map_err(|_| JobError::Randomness)?;
    Ok(Uuid::v7(now_ms().max(0) as u64, u128::from_be_bytes(rand)))
}

fn parse_uuid(s: &str) -> Result<Uuid, JobError> {
    s.parse().map_err(|_| JobError::Database(None))
}

/// The coalescing key of `job_type` for `account` (and `ref_id`): IDs and codes only.
pub fn coalesce_key(
    job_type: &str,
    account: Option<MailboxAccountId>,
    ref_id: Option<Uuid>,
) -> String {
    let mut key = job_type.to_owned();
    for part in [account.map(|a| a.uuid()), ref_id] {
        key.push(':');
        if let Some(id) = part {
            key.push_str(&id.to_string());
        }
    }
    key
}

/// A job to enqueue.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewJob {
    /// Organization (must equal the transaction's tenant; RLS refuses anything else).
    pub organization: OrganizationId,
    /// Mailbox account the job works on, if any.
    pub account: Option<MailboxAccountId>,
    /// Job type code (`sync.delta`, `classify`, …).
    pub job_type: &'static str,
    /// Referenced entity (message, operation, …).
    pub ref_id: Option<Uuid>,
    /// Priority lane.
    pub lane: Lane,
    /// Not before this time (Unix ms); `None` = now.
    pub not_before_ms: Option<i64>,
    /// Merge into the pending job with the same [`coalesce_key`].
    pub coalesce: bool,
    /// Field-encrypted provider cursor hint (`storage::field` envelope), if any.
    pub cursor_hint_enc: Option<Vec<u8>>,
    /// Attempts before the job dies.
    pub max_attempts: u32,
}

impl NewJob {
    /// A job of `job_type` in `lane`, due now, not coalescing, default attempts.
    pub fn new(organization: OrganizationId, job_type: &'static str, lane: Lane) -> Self {
        NewJob {
            organization,
            account: None,
            job_type,
            ref_id: None,
            lane,
            not_before_ms: None,
            coalesce: false,
            cursor_hint_enc: None,
            max_attempts: DEFAULT_MAX_ATTEMPTS,
        }
    }
}

/// Result of [`enqueue`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Enqueued {
    /// The job row (the existing pending job when coalesced).
    pub id: Uuid,
    /// Whether the job merged into an existing pending job.
    pub coalesced: bool,
}

/// Enqueues `job` on `conn`, which must be inside the caller's tenant transaction (transactional outbox).
pub async fn enqueue(
    conn: &mut PgConnection,
    job: &NewJob,
    now_ms: i64,
) -> Result<Enqueued, JobError> {
    if !is_code(job.job_type) || !(1..=100).contains(&job.max_attempts) {
        return Err(JobError::Invalid);
    }
    let id = new_id()?;
    let key = job
        .coalesce
        .then(|| coalesce_key(job.job_type, job.account, job.ref_id));
    let due = job.not_before_ms.unwrap_or(now_ms);
    let row = sqlx::query(
        "INSERT INTO jobs (id, organization_id, mailbox_account_id, type, ref_id, priority, next_run_at,
                           coalesce_key, cursor_hint_enc, max_attempts)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6, to_timestamp($7::float8 / 1000), $8, $9, $10)
         ON CONFLICT (organization_id, coalesce_key) WHERE status IN ('ready', 'retry') AND coalesce_key IS NOT NULL
         DO UPDATE SET
             priority = greatest(jobs.priority, EXCLUDED.priority),
             next_run_at = CASE WHEN jobs.status = 'retry' THEN jobs.next_run_at
                                ELSE least(jobs.next_run_at, EXCLUDED.next_run_at) END,
             cursor_hint_enc = coalesce(EXCLUDED.cursor_hint_enc, jobs.cursor_hint_enc)
         RETURNING id::text, (xmax <> 0) AS coalesced",
    )
    .bind(id.to_string())
    .bind(job.organization.to_string())
    .bind(job.account.map(|a| a.to_string()))
    .bind(job.job_type)
    .bind(job.ref_id.map(|r| r.to_string()))
    .bind(job.lane.priority())
    .bind(due)
    .bind(key)
    .bind(job.cursor_hint_enc.as_deref())
    .bind(job.max_attempts as i32)
    .fetch_one(&mut *conn)
    .await?;
    let id = parse_uuid(row.get::<&str, _>(0))?;
    Ok(Enqueued {
        id,
        coalesced: row.get(1),
    })
}

/// Cancels every pending or running job of `account` (disconnect, downgrade, credential revocation) on `conn`,
/// inside the caller's tenant transaction. A worker still holding one of them can no longer ack it.
pub async fn cancel_account(
    conn: &mut PgConnection,
    account: MailboxAccountId,
    now_ms: i64,
) -> Result<u64, JobError> {
    let done = sqlx::query(
        "UPDATE jobs SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, lease_token = NULL,
                         finished_at = to_timestamp($2::float8 / 1000)
          WHERE mailbox_account_id = $1::uuid AND status IN ('ready', 'retry', 'running')",
    )
    .bind(account.to_string())
    .bind(now_ms)
    .execute(&mut *conn)
    .await?;
    Ok(done.rows_affected())
}

/// Jittered exponential backoff that respects the provider's `Retry-After`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Backoff {
    /// Delay ceiling of the first retry (ms).
    pub base_ms: u64,
    /// Delay ceiling of any retry (ms).
    pub cap_ms: u64,
    /// Longest provider `Retry-After` honoured (ms); a longer one is clamped.
    pub max_retry_after_ms: u64,
}

impl Default for Backoff {
    fn default() -> Self {
        Backoff {
            base_ms: 1_000,
            cap_ms: 15 * 60 * 1_000,
            max_retry_after_ms: 24 * 60 * 60 * 1_000,
        }
    }
}

impl Backoff {
    /// Delay before retrying after failed attempt `attempt` (1-based), with `jitter` in `[0, 1)`: equal jitter
    /// over `min(cap, base · 2^(attempt-1))` — half fixed, half random — and never below `retry_after_ms`.
    pub fn delay_ms(&self, attempt: u32, retry_after_ms: Option<u64>, jitter: f64) -> u64 {
        let exp = attempt.max(1) - 1;
        let ceiling = if exp >= 63 {
            self.cap_ms
        } else {
            self.base_ms.saturating_mul(1u64 << exp).min(self.cap_ms)
        };
        let jitter = if jitter.is_finite() {
            jitter.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let half = ceiling / 2;
        let random = ((ceiling - half) as f64 * jitter) as u64;
        let delay = (half + random).min(ceiling.saturating_sub(1)).max(half);
        let floor = retry_after_ms.map_or(0, |r| r.min(self.max_retry_after_ms));
        delay.max(floor)
    }

    /// [`delay_ms`](Self::delay_ms) with OS randomness, as an absolute time from `now_ms`.
    pub fn retry_at_ms(
        &self,
        now_ms: i64,
        attempt: u32,
        retry_after_ms: Option<u64>,
    ) -> Result<i64, JobError> {
        let mut b = [0u8; 8];
        getrandom::fill(&mut b).map_err(|_| JobError::Randomness)?;
        let jitter = (u64::from_be_bytes(b) >> 11) as f64 / (1u64 << 53) as f64;
        let delay = self.delay_ms(attempt, retry_after_ms, jitter);
        Ok(now_ms.saturating_add(i64::try_from(delay).unwrap_or(i64::MAX)))
    }
}

/// How a held job failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    /// Try again later; `retry_after_ms` is the provider's `Retry-After`, if it sent one.
    Retryable {
        /// Machine error code.
        code: &'static str,
        /// Provider `Retry-After` (ms).
        retry_after_ms: Option<u64>,
    },
    /// Never retry (dead letter at once).
    Permanent {
        /// Machine error code.
        code: &'static str,
    },
}

impl Failure {
    fn code(&self) -> &'static str {
        match self {
            Failure::Retryable { code, .. } | Failure::Permanent { code } => code,
        }
    }
}

/// Outcome of [`JobQueue::fail`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailOutcome {
    /// Due again at this time (Unix ms).
    Retry {
        /// Next due time (Unix ms).
        at_ms: i64,
    },
    /// Dead: a dead letter was written.
    Dead,
    /// The lease was lost (expired and taken over, or cancelled): nothing changed.
    Stale,
}

/// A job leased to this worker.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LeasedJob {
    /// Job row.
    pub id: Uuid,
    /// Organization.
    pub organization: OrganizationId,
    /// Mailbox account, if any.
    pub account: Option<MailboxAccountId>,
    /// Job type code.
    pub job_type: String,
    /// Referenced entity.
    pub ref_id: Option<Uuid>,
    /// Field-encrypted cursor hint.
    pub cursor_hint_enc: Option<Vec<u8>>,
    /// Lane.
    pub lane: Lane,
    /// Attempt number of this lease (1-based).
    pub attempt: u32,
    /// Attempts before the job dies.
    pub max_attempts: u32,
    /// Fencing token of this lease.
    pub lease_token: Uuid,
}

/// The worker side of the queue: claims, heartbeats, acks and fails leased jobs across tenants.
pub struct JobQueue {
    pool: PgPool,
    owner: String,
    backoff: Backoff,
}

impl fmt::Debug for JobQueue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JobQueue")
            .field("owner", &self.owner)
            .finish_non_exhaustive()
    }
}

fn log(event: Event) {
    domain::log::emit(&event);
}

impl JobQueue {
    /// A queue on `pool` (a login role that is a member of the application role) for worker `owner`
    /// (`[a-z0-9_.-]{1,64}`, e.g. host and process).
    pub fn new(pool: PgPool, owner: &str, backoff: Backoff) -> Result<Self, JobError> {
        if !is_code(owner) {
            return Err(JobError::Invalid);
        }
        Ok(JobQueue {
            pool,
            owner: owner.to_owned(),
            backoff,
        })
    }

    /// Returns expired leases to `retry` / `dead`, then leases up to `limit` due jobs of `lanes` for `lease_ms`.
    pub async fn claim(
        &self,
        lanes: &[Lane],
        limit: u32,
        lease_ms: u64,
        now_ms: i64,
    ) -> Result<Vec<LeasedJob>, JobError> {
        let lease_s = lease_ms.div_ceil(1_000);
        if lanes.is_empty() || !(1..=1_000).contains(&limit) || !(1..=86_400).contains(&lease_s) {
            return Err(JobError::Invalid);
        }
        let mut tx = self.pool.begin().await?;
        let reaped = sqlx::query(
            "SELECT job_id::text, organization_id::text, status FROM towhom_jobs_reap(to_timestamp($1::float8 / 1000))",
        )
        .bind(now_ms)
        .fetch_all(&mut *tx)
        .await?;
        let lanes: Vec<i16> = lanes.iter().map(|l| l.priority()).collect();
        let rows = sqlx::query(
            "SELECT job_id::text, organization_id::text, mailbox_account_id::text, type, ref_id::text,
                    cursor_hint_enc, priority, attempts, max_attempts, lease_token::text
               FROM towhom_jobs_claim($1, $2, $3, $4, to_timestamp($5::float8 / 1000))",
        )
        .bind(&self.owner)
        .bind(&lanes)
        .bind(limit as i32)
        .bind(lease_s as i32)
        .bind(now_ms)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        for r in &reaped {
            let job = parse_uuid(r.get::<&str, _>(0))?;
            let org = parse_uuid(r.get::<&str, _>(1))?;
            let dead = r.get::<&str, _>(2) == "dead";
            log(Event::new(
                if dead { Level::Warn } else { Level::Info },
                "job.lease_expired",
            )
            .with(Field::JobId, job)
            .with(Field::OrganizationId, org)
            .with(Field::Outcome, if dead { "dead" } else { "retry" })
            .with(Field::ErrorCode, "lease_expired"));
        }
        let mut jobs = Vec::with_capacity(rows.len());
        for r in rows {
            let opt = |i: usize| -> Result<Option<Uuid>, JobError> {
                r.get::<Option<&str>, _>(i).map(parse_uuid).transpose()
            };
            jobs.push(LeasedJob {
                id: parse_uuid(r.get::<&str, _>(0))?,
                organization: OrganizationId::from_uuid(parse_uuid(r.get::<&str, _>(1))?),
                account: opt(2)?.map(MailboxAccountId::from_uuid),
                job_type: r.get(3),
                ref_id: opt(4)?,
                cursor_hint_enc: r.get(5),
                lane: Lane::from_priority(r.get(6)).ok_or(JobError::Database(None))?,
                attempt: r.get::<i32, _>(7).max(0) as u32,
                max_attempts: r.get::<i32, _>(8).max(0) as u32,
                lease_token: parse_uuid(r.get::<&str, _>(9))?,
            });
        }
        if !jobs.is_empty() {
            log(Event::new(Level::Debug, "job.claimed").with(Field::Count, jobs.len() as u64));
        }
        Ok(jobs)
    }

    /// Extends the lease of `job` to `lease_ms` from now. `false` = the lease is lost; stop working on it.
    pub async fn heartbeat(
        &self,
        job: &LeasedJob,
        lease_ms: u64,
        now_ms: i64,
    ) -> Result<bool, JobError> {
        let lease_s = lease_ms.div_ceil(1_000);
        if !(1..=86_400).contains(&lease_s) {
            return Err(JobError::Invalid);
        }
        Ok(sqlx::query_scalar(
            "SELECT towhom_jobs_heartbeat($1::uuid, $2::uuid, $3, to_timestamp($4::float8 / 1000))",
        )
        .bind(job.id.to_string())
        .bind(job.lease_token.to_string())
        .bind(lease_s as i32)
        .bind(now_ms)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Acks `job` as done. `false` = the lease was lost (another worker holds it or it was cancelled).
    pub async fn complete(&self, job: &LeasedJob, now_ms: i64) -> Result<bool, JobError> {
        let ok: bool = sqlx::query_scalar(
            "SELECT towhom_jobs_complete($1::uuid, $2::uuid, to_timestamp($3::float8 / 1000))",
        )
        .bind(job.id.to_string())
        .bind(job.lease_token.to_string())
        .bind(now_ms)
        .fetch_one(&self.pool)
        .await?;
        log(Event::new(Level::Info, "job.completed")
            .with(Field::JobId, job.id)
            .with(Field::OrganizationId, job.organization.uuid())
            .with(Field::Outcome, if ok { "done" } else { "stale" }));
        Ok(ok)
    }

    /// Records a failure of `job`: retry with backoff (and `Retry-After`) while attempts remain, else dead letter.
    pub async fn fail(
        &self,
        job: &LeasedJob,
        failure: Failure,
        now_ms: i64,
    ) -> Result<FailOutcome, JobError> {
        let code = failure.code();
        if !is_code(code) {
            return Err(JobError::Invalid);
        }
        let retry_at = match failure {
            Failure::Retryable { retry_after_ms, .. } if job.attempt < job.max_attempts => Some(
                self.backoff
                    .retry_at_ms(now_ms, job.attempt, retry_after_ms)?,
            ),
            _ => None,
        };
        let outcome: String = sqlx::query_scalar(
            "SELECT towhom_jobs_fail($1::uuid, $2::uuid, $3, to_timestamp($4::float8 / 1000),
                                     to_timestamp($5::float8 / 1000))",
        )
        .bind(job.id.to_string())
        .bind(job.lease_token.to_string())
        .bind(code)
        .bind(retry_at)
        .bind(now_ms)
        .fetch_one(&self.pool)
        .await?;
        let result = match (outcome.as_str(), retry_at) {
            ("retry", Some(at)) => FailOutcome::Retry {
                at_ms: at.max(now_ms),
            },
            ("dead", _) => FailOutcome::Dead,
            ("stale", _) => FailOutcome::Stale,
            _ => return Err(JobError::Database(None)),
        };
        let (level, label) = match result {
            FailOutcome::Retry { .. } => (Level::Info, "retry"),
            FailOutcome::Dead => (Level::Warn, "dead"),
            FailOutcome::Stale => (Level::Info, "stale"),
        };
        log(Event::new(level, "job.failed")
            .with(Field::JobId, job.id)
            .with(Field::OrganizationId, job.organization.uuid())
            .with(Field::Count, u64::from(job.attempt))
            .with(Field::Outcome, label)
            .with(Field::ErrorCode, code));
        Ok(result)
    }
}
