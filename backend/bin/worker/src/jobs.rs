// SPDX-License-Identifier: AGPL-3.0-only
//! Jobs of one leased account (P8.14; ADR-0007, I-06, I-09).
//!
//! * **Jobs follow the account lease:** [`claim_account_jobs`] leases due jobs of one account only inside a tenant
//!   transaction that first passes the account's lease fence (`towhom_conn_lease_fence`), so a job that drives a
//!   mailbox runs only on the worker that holds that mailbox (two workers never drive one mailbox). Expired job
//!   leases are returned first (`towhom_jobs_reap`). Ack and failure are `storage::jobs::JobQueue::complete` /
//!   `fail` (by lease token).
//! * **Backfill state in the job record:** a `sync.backfill` job carries its [`BackfillPlan`] and
//!   [`BackfillState`] field-encrypted in `jobs.cursor_hint_enc` (positions and counters only: a receive time and a
//!   provider key text, never content, I-06). [`yield_job`] stores the new state and hands the job back to the
//!   queue (progress resets the attempt count; a failure still counts).

use domain::id::{MailboxAccountId, OrganizationId, Uuid};
use provider_sync::backfill::{BackfillPlan, BackfillState};
use provider_sync::backfill_job;
use sqlx::Row;
use sqlx::postgres::{PgConnection, PgPool};
use storage::field::FieldKeyring;
use storage::jobs::{Enqueued, Lane, LeasedJob};

use crate::WorkerError;
use connection_manager::lease::AccountLease;

/// Job type of a staged history backfill.
pub use provider_sync::backfill_job::BACKFILL_JOB;

fn parse_uuid(s: &str) -> Result<Uuid, WorkerError> {
    s.parse().map_err(|_| WorkerError::Database)
}

/// A tenant transaction of `organization`.
pub(crate) async fn tenant_tx(
    pool: &PgPool,
    organization: OrganizationId,
) -> Result<sqlx::Transaction<'static, sqlx::Postgres>, WorkerError> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(organization.to_string())
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

/// The lease fence inside `conn`'s tenant transaction: `Err(LeaseLost)` when `owner` no longer holds `lease`.
pub(crate) async fn fence(
    conn: &mut PgConnection,
    owner: &str,
    lease: &AccountLease,
    now_ms: i64,
) -> Result<(), WorkerError> {
    connection_manager::lease::fence(conn, owner, lease, now_ms)
        .await
        .map_err(|e| match e {
            connection_manager::lease::LeaseError::Lost => WorkerError::LeaseLost,
            _ => WorkerError::Database,
        })
}

/// Leases up to `limit` due jobs of `types` in `lanes` of the lease's account to `owner` for `lease_ms`, behind the
/// account lease fence. Jobs whose coalescing key is already running elsewhere wait.
///
/// Jobs of one type run in the order they were created (per account FIFO): a job waits while an older job of the
/// same type and account is running or waiting to retry, so a newer `mail.action` never overtakes an older one
/// deferred by `Retry-After` (read then unread must end unread). The claimed jobs are returned oldest first.
#[allow(clippy::too_many_arguments)]
pub async fn claim_account_jobs(
    pool: &PgPool,
    owner: &str,
    lease: &AccountLease,
    types: &[&str],
    lanes: &[Lane],
    limit: u32,
    lease_ms: u64,
    now_ms: i64,
) -> Result<Vec<LeasedJob>, WorkerError> {
    let lease_s = lease_ms.div_ceil(1_000);
    if types.is_empty()
        || lanes.is_empty()
        || !(1..=1_000).contains(&limit)
        || !(1..=86_400).contains(&lease_s)
    {
        return Err(WorkerError::Invalid);
    }
    sqlx::query("SELECT count(*) FROM towhom_jobs_reap(to_timestamp($1::float8 / 1000))")
        .bind(now_ms)
        .fetch_one(pool)
        .await?;
    let mut tx = tenant_tx(pool, lease.organization).await?;
    fence(&mut tx, owner, lease, now_ms).await?;
    let types: Vec<String> = types.iter().map(|t| (*t).to_owned()).collect();
    let lanes: Vec<i16> = lanes.iter().map(|l| l.priority()).collect();
    let rows = sqlx::query(
        "UPDATE jobs j SET status = 'running', attempts = j.attempts + 1, lease_owner = $1, lease_token = uuidv7(),
                lease_expires_at = to_timestamp($6::float8 / 1000) + make_interval(secs => $5)
          WHERE j.id IN (
                SELECT c.id FROM jobs c
                 WHERE c.mailbox_account_id = $2::uuid AND c.status IN ('ready', 'retry')
                   AND c.next_run_at <= to_timestamp($6::float8 / 1000)
                   AND c.type = ANY ($3) AND c.priority = ANY ($4)
                   AND NOT (c.coalesce_key IS NOT NULL AND EXISTS (
                           SELECT 1 FROM jobs r
                            WHERE r.organization_id = c.organization_id AND r.coalesce_key = c.coalesce_key
                              AND r.status = 'running'))
                   AND NOT EXISTS (
                           SELECT 1 FROM jobs o
                            WHERE o.mailbox_account_id = c.mailbox_account_id AND o.type = c.type
                              AND (o.created_at, o.id) < (c.created_at, c.id)
                              AND (o.status = 'running'
                                   OR (o.status IN ('ready', 'retry')
                                       AND o.next_run_at > to_timestamp($6::float8 / 1000))))
                 ORDER BY c.priority DESC, c.created_at, c.id
                 LIMIT $7
                 FOR UPDATE SKIP LOCKED)
        RETURNING j.id::text, j.type, j.ref_id::text, j.cursor_hint_enc, j.priority, j.attempts, j.max_attempts,
                  j.lease_token::text, (extract(epoch FROM j.created_at) * 1000000)::bigint",
    )
    .bind(owner)
    .bind(lease.account.to_string())
    .bind(&types)
    .bind(&lanes)
    .bind(lease_s as f64)
    .bind(now_ms)
    .bind(i64::from(limit))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        out.push((
            r.get::<i64, _>(8),
            LeasedJob {
                id: parse_uuid(r.get::<&str, _>(0))?,
                organization: lease.organization,
                account: Some(lease.account),
                job_type: r.get(1),
                ref_id: r.get::<Option<&str>, _>(2).map(parse_uuid).transpose()?,
                cursor_hint_enc: r.get(3),
                lane: Lane::from_priority(r.get(4)).ok_or(WorkerError::Database)?,
                attempt: r.get::<i32, _>(5).max(0) as u32,
                max_attempts: r.get::<i32, _>(6).max(0) as u32,
                lease_token: parse_uuid(r.get::<&str, _>(7))?,
            },
        ));
    }
    // `RETURNING` has no order: oldest first for the caller (creation time, then id), as the claim chose them.
    out.sort_by(|(a, x), (b, y)| a.cmp(b).then_with(|| x.id.cmp(&y.id)));
    Ok(out.into_iter().map(|(_, j)| j).collect())
}

/// Whether the account has user work due at `now_ms` (P20.06): a `job_type` job [`claim_account_jobs`] would claim, or
/// a send whose time has come. One read-only query over the partial indexes of due jobs and due sends; no fence, because
/// the work itself passes it.
pub(crate) async fn user_work_due(
    pool: &PgPool,
    lease: &AccountLease,
    job_type: &str,
    now_ms: i64,
) -> Result<bool, WorkerError> {
    let mut tx = tenant_tx(pool, lease.organization).await?;
    let due = sqlx::query_scalar(
        "SELECT EXISTS (
                SELECT 1 FROM operation_dedupe
                 WHERE mailbox_account_id = $1::uuid AND action = 'send'
                   AND send_state IN ('scheduled', 'pending_undo', 'retry_wait')
                   AND due_at <= to_timestamp($4::float8 / 1000))
             OR EXISTS (
                SELECT 1 FROM jobs c
                 WHERE c.priority = $3 AND c.status IN ('ready', 'retry')
                   AND c.next_run_at <= to_timestamp($4::float8 / 1000)
                   AND c.mailbox_account_id = $1::uuid AND c.type = $2
                   AND NOT EXISTS (
                           SELECT 1 FROM jobs o
                            WHERE o.mailbox_account_id = c.mailbox_account_id AND o.type = c.type
                              AND (o.created_at, o.id) < (c.created_at, c.id)
                              AND (o.status = 'running'
                                   OR (o.status IN ('ready', 'retry')
                                       AND o.next_run_at > to_timestamp($4::float8 / 1000)))))",
    )
    .bind(lease.account.to_string())
    .bind(job_type)
    .bind(Lane::Interactive.priority())
    .bind(now_ms)
    .fetch_one(&mut *tx)
    .await?;
    tx.rollback().await?;
    Ok(due)
}

/// Whether somebody has the app open on the account (P21.17, `storage::changes::watch`). A hint only: no fence.
pub(crate) async fn watched(pool: &PgPool, lease: &AccountLease) -> Result<bool, WorkerError> {
    let mut tx = tenant_tx(pool, lease.organization).await?;
    let watched = storage::changes::watched(&mut tx, lease.account)
        .await
        .map_err(|_| WorkerError::Database)?;
    tx.rollback().await?;
    Ok(watched)
}

/// Hands a claimed job back unrun (an older job of its account was deferred first): it is due again as it was and
/// the claim does not count as an attempt. `Ok(false)`: the job lease was lost.
pub async fn return_job(pool: &PgPool, job: &LeasedJob) -> Result<bool, WorkerError> {
    let mut tx = tenant_tx(pool, job.organization).await?;
    let done = sqlx::query(
        "UPDATE jobs SET status = CASE WHEN attempts > 1 THEN 'retry' ELSE 'ready' END,
                         attempts = greatest(attempts - 1, 0),
                         lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL
          WHERE id = $1::uuid AND lease_token = $2::uuid AND status = 'running'",
    )
    .bind(job.id.to_string())
    .bind(job.lease_token.to_string())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(done.rows_affected() == 1)
}

/// Hands a held job back to the queue with new state (`cursor_hint_enc`), due at `due_ms`; progress resets the
/// attempt count. `Ok(false)`: the job lease was lost (cancelled, or taken over after expiry).
pub async fn yield_job(
    pool: &PgPool,
    job: &LeasedJob,
    state_enc: Option<&[u8]>,
    due_ms: i64,
) -> Result<bool, WorkerError> {
    let mut tx = tenant_tx(pool, job.organization).await?;
    let done = sqlx::query(
        "UPDATE jobs SET status = 'ready', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
                         attempts = 0, cursor_hint_enc = $3, next_run_at = to_timestamp($4::float8 / 1000)
          WHERE id = $1::uuid AND lease_token = $2::uuid AND status = 'running'",
    )
    .bind(job.id.to_string())
    .bind(job.lease_token.to_string())
    .bind(state_enc)
    .bind(due_ms)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(done.rows_affected() == 1)
}

/// Completes a held job and stores its final state (`cursor_hint_enc`) in the same transaction, so a finished
/// backfill keeps the counters of its last cycle (P8.31). `Ok(false)`: the job lease was lost; nothing changes.
pub async fn complete_job(
    pool: &PgPool,
    job: &LeasedJob,
    state_enc: &[u8],
    now_ms: i64,
) -> Result<bool, WorkerError> {
    let mut tx = tenant_tx(pool, job.organization).await?;
    let held = sqlx::query(
        "UPDATE jobs SET cursor_hint_enc = $3
          WHERE id = $1::uuid AND lease_token = $2::uuid AND status = 'running'",
    )
    .bind(job.id.to_string())
    .bind(job.lease_token.to_string())
    .bind(state_enc)
    .execute(&mut *tx)
    .await?;
    if held.rows_affected() != 1 {
        tx.rollback().await?;
        return Ok(false);
    }
    let done: bool = sqlx::query_scalar(
        "SELECT towhom_jobs_complete($1::uuid, $2::uuid, to_timestamp($3::float8 / 1000))",
    )
    .bind(job.id.to_string())
    .bind(job.lease_token.to_string())
    .bind(now_ms)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(done)
}

/// The plain encoding of a backfill job's plan and state (positions and counters only; the one codec is
/// `provider_sync::backfill_job`, shared with the service's backfill endpoints, P8.23).
pub fn encode_backfill(plan: &BackfillPlan, state: &BackfillState) -> String {
    backfill_job::encode(plan, state)
}

/// Parses [`encode_backfill`]'s output (`None` for anything else).
pub fn decode_backfill(text: &str) -> Option<(BackfillPlan, BackfillState)> {
    backfill_job::decode(text)
}

/// Field-encrypts a backfill plan and state for `account`'s job record.
pub fn seal_backfill(
    keys: &FieldKeyring,
    account: MailboxAccountId,
    plan: &BackfillPlan,
    state: &BackfillState,
) -> Result<Vec<u8>, WorkerError> {
    backfill_job::seal(keys, account, plan, state).map_err(|_| WorkerError::Keys)
}

/// Decrypts a backfill job record of `account`.
pub fn open_backfill(
    keys: &FieldKeyring,
    account: MailboxAccountId,
    sealed: &[u8],
) -> Result<(BackfillPlan, BackfillState), WorkerError> {
    backfill_job::open(keys, account, sealed).map_err(|_| WorkerError::Keys)
}

/// Enqueues (or replaces the pending) backfill of `account` with `plan`, from the start, on `conn` inside the
/// caller's tenant transaction (the user's offline-scope choice arrives through `PUT /v1/accounts/{id}/backfill`,
/// P8.23, which uses `provider_sync::backfill_job::replace_plan`).
pub async fn enqueue_backfill(
    conn: &mut PgConnection,
    keys: &FieldKeyring,
    account: MailboxAccountId,
    plan: &BackfillPlan,
    now_ms: i64,
) -> Result<Enqueued, WorkerError> {
    backfill_job::enqueue(conn, keys, account, plan, now_ms)
        .await
        .map_err(|e| match e {
            backfill_job::BackfillJobError::Database => WorkerError::Database,
            _ => WorkerError::Keys,
        })
}
