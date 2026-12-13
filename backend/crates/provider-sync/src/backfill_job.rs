// SPDX-License-Identifier: AGPL-3.0-only
//! The staged backfill as a job record (P8.14, P8.23; blueprint §8.2, ADR-0007, I-06, I-09).
//!
//! A `sync.backfill` job (backfill lane) carries its [`BackfillPlan`] and [`BackfillState`] field-encrypted in
//! `jobs.cursor_hint_enc` (positions and counters only: a receive time and a provider key text, never content, I-06).
//! The worker steps it ([`crate::backfill::Backfill`]); this module is the one codec of that record and the
//! operations on it, each on the caller's tenant transaction (row-level security, I-09):
//!
//! * [`enqueue`] — a fresh backfill of a plan, from the start;
//! * [`replace_plan`] — the user's offline-scope choice: the same plan as the live backfill keeps it (a repeat changes
//!   nothing), another plan cancels the live one and starts over;
//! * [`control`] — pause, resume or cancel the live backfill (desired state, never a toggle). A paused job is not
//!   due (`next_run_at = infinity`) until it is resumed. A change to a job a worker holds takes the job lease back,
//!   so that worker's next write of the job (its yield or ack) is refused: the backfill continues from the state it
//!   last stored, and the steps in flight are fetched again (bodies are transient, so a repeat changes nothing);
//! * [`view`] — the current backfill with its progress (the item count of the active stage over the synced rows).
//!
//! Plan changes and controls of one account are serialized by a transaction-scoped advisory lock.

use domain::id::{MailboxAccountId, Uuid};
use domain::mail::Timestamp;
use sqlx::Row;
use sqlx::postgres::PgConnection;
use storage::field::{FieldContext, FieldKeyring};
use storage::jobs::{self, Enqueued, Lane, NewJob};

use crate::backfill::{
    BackfillPlan, BackfillProgress, BackfillState, BackfillStatus, Position, StageFilter,
};

/// Job type of a staged history backfill.
pub const BACKFILL_JOB: &str = "sync.backfill";
/// Encryption context column of the backfill state.
const STATE_COLUMN: &str = "jobs.cursor_hint_enc";

/// A failed backfill record operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackfillJobError {
    /// The field keys refused the record (wrong tenant or account, tampered, unknown key version).
    Keys,
    /// The record does not decode.
    Unreadable,
    /// The database refused or failed.
    Database,
}

impl From<sqlx::Error> for BackfillJobError {
    fn from(_: sqlx::Error) -> Self {
        Self::Database
    }
}

fn context(account: MailboxAccountId) -> FieldContext<'static> {
    FieldContext::new(STATE_COLUMN, account.uuid())
}

fn status_code(s: BackfillStatus) -> &'static str {
    match s {
        BackfillStatus::Running => "running",
        BackfillStatus::Paused => "paused",
        BackfillStatus::Cancelled => "cancelled",
        BackfillStatus::Done => "done",
    }
}

fn opt_ms(t: Option<Timestamp>) -> String {
    t.map_or_else(|| "-".to_owned(), |t| t.0.to_string())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<String> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    let bytes: Option<Vec<u8>> = (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect();
    String::from_utf8(bytes?).ok()
}

/// The plain encoding of a backfill job's plan and state (positions and counters only).
pub fn encode(plan: &BackfillPlan, state: &BackfillState) -> String {
    let (after_ms, after_key) = match &state.after {
        Some(p) => (p.received_at.0.to_string(), hex(p.key.as_bytes())),
        None => ("-".to_owned(), "-".to_owned()),
    };
    format!(
        "bf1|{}|{}|{}|{}|{}|{after_ms}|{after_key}|{}|{}|{}|{}",
        plan.recent_since.0,
        opt_ms(plan.history_since),
        u8::from(plan.full_archive),
        plan.batch,
        state.stage,
        state.stage_done,
        state.fetched,
        state.skipped,
        status_code(state.status),
    )
}

/// Parses [`encode`]'s output (`None` for anything else).
pub fn decode(text: &str) -> Option<(BackfillPlan, BackfillState)> {
    let p: Vec<&str> = text.split('|').collect();
    if p.len() != 12 || p[0] != "bf1" {
        return None;
    }
    let ms = |s: &str| -> Option<Option<Timestamp>> {
        if s == "-" {
            Some(None)
        } else {
            s.parse().ok().map(|v| Some(Timestamp(v)))
        }
    };
    let plan = BackfillPlan {
        recent_since: Timestamp(p[1].parse().ok()?),
        history_since: ms(p[2])?,
        full_archive: match p[3] {
            "0" => false,
            "1" => true,
            _ => return None,
        },
        batch: p[4].parse().ok()?,
    };
    let after = match (p[6], p[7]) {
        ("-", "-") => None,
        (t, k) => Some(Position {
            received_at: Timestamp(t.parse().ok()?),
            key: unhex(k)?,
        }),
    };
    let state = BackfillState {
        stage: p[5].parse().ok()?,
        after,
        stage_done: p[8].parse().ok()?,
        fetched: p[9].parse().ok()?,
        skipped: p[10].parse().ok()?,
        status: match p[11] {
            "running" => BackfillStatus::Running,
            "paused" => BackfillStatus::Paused,
            "cancelled" => BackfillStatus::Cancelled,
            "done" => BackfillStatus::Done,
            _ => return None,
        },
    };
    Some((plan, state))
}

/// Field-encrypts a backfill plan and state for `account`'s job record.
pub fn seal(
    keys: &FieldKeyring,
    account: MailboxAccountId,
    plan: &BackfillPlan,
    state: &BackfillState,
) -> Result<Vec<u8>, BackfillJobError> {
    keys.encrypt(&context(account), encode(plan, state).as_bytes())
        .map_err(|_| BackfillJobError::Keys)
}

/// Decrypts a backfill job record of `account`.
pub fn open(
    keys: &FieldKeyring,
    account: MailboxAccountId,
    sealed: &[u8],
) -> Result<(BackfillPlan, BackfillState), BackfillJobError> {
    let plain = keys
        .decrypt(&context(account), sealed)
        .map_err(|_| BackfillJobError::Keys)?;
    std::str::from_utf8(&plain)
        .ok()
        .and_then(decode)
        .ok_or(BackfillJobError::Unreadable)
}

/// Enqueues (or replaces the pending) backfill of `account` with `plan`, from the start, on `conn` inside the
/// caller's tenant transaction.
pub async fn enqueue(
    conn: &mut PgConnection,
    keys: &FieldKeyring,
    account: MailboxAccountId,
    plan: &BackfillPlan,
    now_ms: i64,
) -> Result<Enqueued, BackfillJobError> {
    let mut job = NewJob::new(keys.organization(), BACKFILL_JOB, Lane::Backfill);
    job.account = Some(account);
    job.coalesce = true;
    job.cursor_hint_enc = Some(seal(keys, account, plan, &BackfillState::start())?);
    jobs::enqueue(conn, &job, now_ms)
        .await
        .map_err(|_| BackfillJobError::Database)
}

/// The number of synced live messages of `account` in `filter` (the item count of a stage), on `conn` inside the
/// caller's tenant transaction.
pub async fn stage_count(
    conn: &mut PgConnection,
    account: MailboxAccountId,
    filter: &StageFilter,
) -> Result<u64, sqlx::Error> {
    let n: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM messages
          WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL
            AND ($2::bigint IS NULL OR received_at >= to_timestamp(0) + $2 * interval '1 millisecond')
            AND ($3::bigint IS NULL OR received_at < to_timestamp(0) + $3 * interval '1 millisecond')
            AND ($4::boolean IS NULL OR ((flags & 2) <> 0) = $4)",
    )
    .bind(account.to_string())
    .bind(filter.since.map(|t| t.0))
    .bind(filter.before.map(|t| t.0))
    .bind(filter.flagged)
    .fetch_one(&mut *conn)
    .await?;
    Ok(u64::try_from(n).unwrap_or(0))
}

/// Where the job of a backfill is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JobPhase {
    /// Waiting, due or held by a worker (`ready`, `retry`, `running`).
    Live,
    /// Acknowledged by the worker (`done`).
    Done,
    /// Cancelled (by the user, a newer plan, disconnect or revocation).
    Cancelled,
    /// Dead-lettered (`dead`).
    Dead,
}

/// The run state shown to the user.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ViewStatus {
    /// Being fetched.
    Running,
    /// Paused by the user.
    Paused,
    /// Cancelled.
    Cancelled,
    /// Every stage finished.
    Done,
    /// Gave up (the job was dead-lettered).
    Failed,
}

/// The account's current backfill.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackfillView {
    /// The plan it runs.
    pub plan: BackfillPlan,
    /// The run state.
    pub status: ViewStatus,
    /// Stage progress.
    pub progress: BackfillProgress,
    /// Bodies fetched so far.
    pub fetched: u64,
    /// Items skipped (gone at the provider).
    pub skipped: u64,
}

struct Record {
    id: Uuid,
    phase: JobPhase,
    plan: BackfillPlan,
    state: BackfillState,
}

async fn lock_account(
    conn: &mut PgConnection,
    account: MailboxAccountId,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("towhom.backfill:{account}"))
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// The account's current backfill job: the live one, else the newest.
async fn current(
    conn: &mut PgConnection,
    keys: &FieldKeyring,
    account: MailboxAccountId,
) -> Result<Option<Record>, BackfillJobError> {
    let row = sqlx::query(
        "SELECT id::text, status, cursor_hint_enc FROM jobs
          WHERE mailbox_account_id = $1::uuid AND type = $2
          ORDER BY (status IN ('ready', 'retry', 'running')) DESC, created_at DESC, id DESC
          LIMIT 1",
    )
    .bind(account.to_string())
    .bind(BACKFILL_JOB)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let id: Uuid = row
        .get::<&str, _>(0)
        .parse()
        .map_err(|_| BackfillJobError::Database)?;
    let status: &str = row.get(1);
    let phase = match status {
        "ready" | "retry" | "running" => JobPhase::Live,
        "done" => JobPhase::Done,
        "cancelled" => JobPhase::Cancelled,
        "dead" => JobPhase::Dead,
        _ => return Err(BackfillJobError::Database),
    };
    let sealed: Option<Vec<u8>> = row.get(2);
    let (plan, state) = open(keys, account, &sealed.ok_or(BackfillJobError::Unreadable)?)?;
    Ok(Some(Record {
        id,
        phase,
        plan,
        state,
    }))
}

fn view_of(record: &Record, stage_total: u64) -> BackfillView {
    let mut state = record.state.clone();
    let status = match (record.phase, state.status) {
        (JobPhase::Dead, _) => ViewStatus::Failed,
        (JobPhase::Cancelled, _) | (_, BackfillStatus::Cancelled) => ViewStatus::Cancelled,
        (_, BackfillStatus::Done) => ViewStatus::Done,
        (JobPhase::Done, _) => ViewStatus::Done,
        (JobPhase::Live, BackfillStatus::Paused) => ViewStatus::Paused,
        (JobPhase::Live, BackfillStatus::Running) => ViewStatus::Running,
    };
    // A finished job shows no active stage, whatever its last stored state said.
    state.status = match status {
        ViewStatus::Running => BackfillStatus::Running,
        ViewStatus::Paused => BackfillStatus::Paused,
        ViewStatus::Done => BackfillStatus::Done,
        ViewStatus::Cancelled | ViewStatus::Failed => BackfillStatus::Cancelled,
    };
    BackfillView {
        plan: record.plan,
        status,
        progress: state.progress(&record.plan, stage_total),
        fetched: state.fetched,
        skipped: state.skipped,
    }
}

async fn view_from(
    conn: &mut PgConnection,
    account: MailboxAccountId,
    record: &Record,
) -> Result<BackfillView, BackfillJobError> {
    let active = view_of(record, 0);
    let total = match active.progress.stage {
        Some(stage) => stage_count(conn, account, &record.plan.filter(stage)).await?,
        None => 0,
    };
    Ok(view_of(record, total))
}

/// The account's current backfill (the live one, else the newest), with its progress; `None` without any.
pub async fn view(
    conn: &mut PgConnection,
    keys: &FieldKeyring,
    account: MailboxAccountId,
) -> Result<Option<BackfillView>, BackfillJobError> {
    match current(conn, keys, account).await? {
        Some(record) => Ok(Some(view_from(conn, account, &record).await?)),
        None => Ok(None),
    }
}

fn same_choice(a: &BackfillPlan, b: &BackfillPlan) -> bool {
    a.recent_since == b.recent_since
        && a.history_since == b.history_since
        && a.full_archive == b.full_archive
}

/// Sets `account`'s backfill to `plan`: a live backfill of the same choice (recent window, history start, full
/// archive) is kept as it is, paused or not; otherwise the live one is cancelled and `plan` starts from the
/// beginning. Returns the resulting backfill.
pub async fn replace_plan(
    conn: &mut PgConnection,
    keys: &FieldKeyring,
    account: MailboxAccountId,
    plan: &BackfillPlan,
    now_ms: i64,
) -> Result<BackfillView, BackfillJobError> {
    lock_account(conn, account).await?;
    if let Some(record) = current(conn, keys, account).await?
        && record.phase == JobPhase::Live
        && same_choice(&record.plan, plan)
        && matches!(
            record.state.status,
            BackfillStatus::Running | BackfillStatus::Paused
        )
    {
        return view_from(conn, account, &record).await;
    }
    sqlx::query(
        "UPDATE jobs SET status = 'cancelled', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL
          WHERE mailbox_account_id = $1::uuid AND type = $2 AND status IN ('ready', 'retry', 'running')",
    )
    .bind(account.to_string())
    .bind(BACKFILL_JOB)
    .execute(&mut *conn)
    .await?;
    enqueue(conn, keys, account, plan, now_ms).await?;
    let record = current(conn, keys, account)
        .await?
        .ok_or(BackfillJobError::Database)?;
    view_from(conn, account, &record).await
}

/// A desired run state of the live backfill.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Control {
    /// Run (resume when paused).
    Running,
    /// Pause.
    Paused,
    /// Cancel for good.
    Cancelled,
}

/// What [`control`] did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ControlOutcome {
    /// The backfill is in the desired state (changed now or already).
    Applied(BackfillView),
    /// The account has no backfill.
    NoBackfill,
    /// The backfill is finished (done, cancelled or failed) and cannot take this state; its view.
    Finished(BackfillView),
}

/// Moves `account`'s live backfill to `desired`. Cancelling a cancelled backfill answers it as applied.
pub async fn control(
    conn: &mut PgConnection,
    keys: &FieldKeyring,
    account: MailboxAccountId,
    desired: Control,
    now_ms: i64,
) -> Result<ControlOutcome, BackfillJobError> {
    lock_account(conn, account).await?;
    let Some(mut record) = current(conn, keys, account).await? else {
        return Ok(ControlOutcome::NoBackfill);
    };
    let live = record.phase == JobPhase::Live
        && matches!(
            record.state.status,
            BackfillStatus::Running | BackfillStatus::Paused
        );
    if !live {
        let view = view_from(conn, account, &record).await?;
        return Ok(
            if desired == Control::Cancelled && view.status == ViewStatus::Cancelled {
                ControlOutcome::Applied(view)
            } else {
                ControlOutcome::Finished(view)
            },
        );
    }
    let target = match desired {
        Control::Running => BackfillStatus::Running,
        Control::Paused => BackfillStatus::Paused,
        Control::Cancelled => BackfillStatus::Cancelled,
    };
    if record.state.status != target {
        record.state.status = target;
        let sealed = seal(keys, account, &record.plan, &record.state)?;
        // Paused: not due until resumed. Running: due now. Cancelled: out of the queue. A worker holding the job
        // loses its job lease, so its next write of this job is refused.
        sqlx::query(
            "UPDATE jobs SET cursor_hint_enc = $2,
                             status = CASE WHEN $3 = 'cancelled' THEN 'cancelled' ELSE 'ready' END,
                             attempts = 0,
                             next_run_at = CASE WHEN $3 = 'paused' THEN 'infinity'::timestamptz
                                                ELSE to_timestamp($4::float8 / 1000) END,
                             lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL
              WHERE id = $1::uuid",
        )
        .bind(record.id.to_string())
        .bind(&sealed)
        .bind(status_code(target))
        .bind(now_ms)
        .execute(&mut *conn)
        .await?;
        if target == BackfillStatus::Cancelled {
            record.phase = JobPhase::Cancelled;
        }
    }
    Ok(ControlOutcome::Applied(
        view_from(conn, account, &record).await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codec_round_trips_positions_and_counters() {
        let plan = BackfillPlan {
            recent_since: Timestamp(1_700_000_000_000),
            history_since: Some(Timestamp(1_600_000_000_000)),
            full_archive: true,
            batch: 25,
        };
        let state = BackfillState {
            stage: 2,
            after: Some(Position {
                received_at: Timestamp(1_650_000_000_000),
                key: "imap:INBOX|7|42|ü".to_owned(),
            }),
            stage_done: 9,
            fetched: 30,
            skipped: 1,
            status: BackfillStatus::Paused,
        };
        let text = encode(&plan, &state);
        assert!(!text.contains("INBOX"), "the key text is hex-encoded");
        assert_eq!(decode(&text), Some((plan, state)));
        assert_eq!(decode("bf2|1"), None);
        assert_eq!(decode(&text.replace("paused", "dozing")), None);
    }
}
