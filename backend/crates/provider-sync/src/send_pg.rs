// SPDX-License-Identifier: AGPL-3.0-only
//! The PostgreSQL [`SendStore`] (P8.09; blueprint §8.5, ADR-0007, I-06, I-09): `provider_drafts` holds the draft
//! reference (provider key, revision; never content), `operation_dedupe` rows of action `send` hold each send
//! request with its §8.5 `send_state`.
//!
//! Every call is one tenant transaction (`towhom.organization_id` = the account's organization, RLS) scoped to
//! the account. Concurrency: an edit and a send request of one draft both lock the draft row first
//! (`FOR UPDATE`), so they serialize and each sees the other's commit; every state change is one conditional
//! `UPDATE … WHERE send_state = ANY(from)` (the atomic claim — two workers or a cancel and a submission never
//! both win); `operation_dedupe_one_live_send_idx` keeps at most one live or possibly delivered send per draft
//! even if a caller skips the engine. A transition to `accepted`, `permanent` or `unknown_outcome` writes its
//! webhook event (`message.sent` / `message.submission_failed`, P14.13) and its
//! `operation.updated` for the clients (P22.45) in the same transaction. A scheduled send (P8.10) carries `scheduled_for`, the time the user chose.

use std::fmt;
use std::future::Future;
use std::sync::Arc;

use domain::command::SendState;
use domain::id::{DraftId, MembershipId, OperationId};
use domain::mail::Timestamp;
use provider_core::{AccountRef, ProviderKey};
use sqlx::postgres::{PgPool, PgRow};
use sqlx::{Postgres, Row, Transaction};
use storage::changes::{self, NewChange, SafePayload};
use storage::webhook_outbox::{self, WebhookData};

use crate::key::{key_text, parse_key};
use crate::pg::SyncLease;
use crate::send::{
    DraftRecord, SendChange, SendRecord, SendRequest, SendStore, SendStoreError, legal,
    parse_send_state, send_state_code,
};

/// Columns of a send row, in [`row_to_send`] order.
const SEND_COLUMNS: &str = "id::text, draft_id::text, provider_ref, dedupe_key, payload_digest, \
     requested_by_membership_id::text, send_state, (extract(epoch FROM due_at) * 1000)::int8, attempts, result_code, \
     (extract(epoch FROM scheduled_for) * 1000)::int8";

/// The live (or possibly delivered) states, as stored.
const HOLDING: &str = "send_state NOT IN ('cancelled', 'permanent', 'provider_draft')";

fn db(e: sqlx::Error) -> SendStoreError {
    match e.as_database_error().and_then(|d| d.code()).as_deref() {
        // Foreign key: the account or membership is not in this tenant.
        Some("23503") => SendStoreError::NotFound,
        Some("23505") => SendStoreError::Conflict,
        _ => SendStoreError::Unavailable,
    }
}

fn parse<T: std::str::FromStr>(s: &str) -> Result<T, SendStoreError> {
    s.parse().map_err(|_| SendStoreError::Unavailable)
}

/// `operation_dedupe.state` for a send state: applied once accepted, failed when it ended without delivery or
/// with an unknown outcome, pending otherwise.
fn op_state(state: SendState) -> &'static str {
    match state {
        SendState::Accepted | SendState::SentReconciled => "applied",
        SendState::Permanent | SendState::Cancelled | SendState::UnknownOutcome => "failed",
        _ => "pending",
    }
}

fn row_to_send(account: &AccountRef, row: &PgRow) -> Result<SendRecord, SendStoreError> {
    let u = |e: sqlx::Error| db(e);
    let digest: Vec<u8> = row.try_get(4).map_err(u)?;
    let state: String = row.try_get(6).map_err(u)?;
    let attempts: i32 = row.try_get(8).map_err(u)?;
    let key: String = row.try_get(2).map_err(u)?;
    Ok(SendRecord {
        operation: parse(&row.try_get::<String, _>(0).map_err(u)?)?,
        account: *account,
        draft: parse(&row.try_get::<String, _>(1).map_err(u)?)?,
        draft_key: parse_key(account.account(), &key).ok_or(SendStoreError::Unavailable)?,
        idempotency_key: row.try_get(3).map_err(u)?,
        digest: digest.try_into().map_err(|_| SendStoreError::Unavailable)?,
        requested_by: parse(&row.try_get::<String, _>(5).map_err(u)?)?,
        state: parse_send_state(&state).ok_or(SendStoreError::Unavailable)?,
        due_at: Timestamp(row.try_get(7).map_err(u)?),
        attempts: u32::try_from(attempts).map_err(|_| SendStoreError::Unavailable)?,
        result_code: row.try_get(9).map_err(u)?,
        scheduled_for: row.try_get::<Option<i64>, _>(10).map_err(u)?.map(Timestamp),
    })
}

/// The webhook event of a send that just moved from `before` to `record.state` (P14.13, in the transition's
/// transaction): `message.sent` when the provider accepted the submission (provider submission confirmed, not
/// recipient delivery) or when a send with an unknown outcome is found in Sent; `message.submission_failed` when
/// it ended without a submission (`permanent`) or with an unknown outcome (`error_code` = its result code, else
/// the state). Other changes (retry, pause, cancel, reconciliation of an accepted send) send nothing. Metadata
/// only (I-06).
async fn announce_outcome(
    tx: &mut Transaction<'static, Postgres>,
    before: Option<SendState>,
    record: &SendRecord,
) -> Result<(), SendStoreError> {
    if before == Some(record.state) {
        return Ok(());
    }
    let reconciled_unknown =
        record.state == SendState::SentReconciled && before == Some(SendState::UnknownOutcome);
    let (event_type, data) = match record.state {
        _ if reconciled_unknown => (
            "message.sent",
            WebhookData::new()
                .id("operation_id", record.operation.uuid())
                .id("draft_id", record.draft.uuid()),
        ),
        SendState::Accepted => (
            "message.sent",
            WebhookData::new()
                .id("operation_id", record.operation.uuid())
                .id("draft_id", record.draft.uuid()),
        ),
        SendState::Permanent | SendState::UnknownOutcome => (
            "message.submission_failed",
            WebhookData::new()
                .id("operation_id", record.operation.uuid())
                .id("draft_id", record.draft.uuid())
                .code(
                    "error_code",
                    record
                        .result_code
                        .as_deref()
                        .filter(|c| domain::log::is_code(c))
                        .unwrap_or(send_state_code(record.state)),
                ),
        ),
        _ => return Ok(()),
    };
    webhook_outbox::emit_data(
        tx,
        record.account.organization(),
        Some(record.account.account()),
        None,
        event_type,
        &data,
    )
    .await
    .map_err(|_| SendStoreError::Unavailable)?;
    Ok(())
}

/// P22.45: a send that just ended — accepted, `permanent` or with an unknown outcome — is an `operation.updated` in the
/// account's feed, in the transition's transaction, so the user's clients hear of it at once. The other changes are
/// announced by the worker, if at all. Never content (I-06).
async fn tell_clients(
    tx: &mut Transaction<'static, Postgres>,
    before: Option<SendState>,
    record: &SendRecord,
    code: Option<&'static str>,
) -> Result<(), SendStoreError> {
    let ended = matches!(
        record.state,
        SendState::Accepted | SendState::Permanent | SendState::UnknownOutcome
    );
    if !ended || before == Some(record.state) {
        return Ok(());
    }
    let (revision, event): (i64, String) =
        sqlx::query_as("SELECT revision, uuidv7()::text FROM operation_dedupe WHERE id = $1::uuid")
            .bind(record.operation.to_string())
            .fetch_one(&mut **tx)
            .await
            .map_err(db)?;
    let mut payload = SafePayload::new().with("send_state", send_state_code(record.state));
    if let Some(code) = code {
        payload = payload.with("result_code", code);
    }
    changes::append(
        tx,
        &NewChange {
            organization: record.account.organization(),
            account: record.account.account(),
            event_id: parse(&event)?,
            kind: "operation.updated",
            entity_id: record.operation.uuid(),
            entity_revision: revision.max(1),
            payload,
        },
    )
    .await
    .map_err(|_| SendStoreError::Unavailable)?;
    Ok(())
}

/// Time source (Unix ms) of the lease fence.
type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// The PostgreSQL send store, on a pool acting as the application role.
#[derive(Clone)]
pub struct PgSendStore {
    pool: PgPool,
    fence: Option<(SyncLease, Clock)>,
}

impl fmt::Debug for PgSendStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgSendStore")
            .field("fence", &self.fence.as_ref().map(|(l, _)| l))
            .finish_non_exhaustive()
    }
}

impl PgSendStore {
    /// A store on `pool`.
    pub fn new(pool: PgPool) -> Self {
        Self { pool, fence: None }
    }

    /// A store whose state changes ([`SendStore::transition`]: the submission claim, outcomes, pause, cancel,
    /// recovery) commit only behind the account lease `lease` at `clock`'s time, in the same transaction — refused
    /// with [`SendStoreError::Fenced`] once the lease expired or another worker took the account. The worker's
    /// store: a holder that lost the lease while waiting on the provider can no longer claim a send and submit it.
    pub fn fenced(
        mut self,
        lease: SyncLease,
        clock: impl Fn() -> i64 + Send + Sync + 'static,
    ) -> Self {
        self.fence = Some((lease, Arc::new(clock)));
        self
    }

    /// Checks the lease fence (when this store has one) inside `tx`.
    async fn check_fence(
        &self,
        tx: &mut Transaction<'static, Postgres>,
        account: &AccountRef,
    ) -> Result<(), SendStoreError> {
        let Some((lease, clock)) = &self.fence else {
            return Ok(());
        };
        if lease.organization != account.organization() || lease.account != account.account() {
            return Err(SendStoreError::Fenced);
        }
        let ok: bool = sqlx::query_scalar(
            "SELECT towhom_conn_lease_fence($1::uuid, $2, $3, to_timestamp($4::float8 / 1000))",
        )
        .bind(lease.account.to_string())
        .bind(&lease.owner)
        .bind(lease.epoch)
        // An i64 like the sync store's identical statement (a cached statement keeps its parameter types).
        .bind(clock())
        .fetch_one(&mut **tx)
        .await
        .map_err(db)?;
        if ok {
            Ok(())
        } else {
            Err(SendStoreError::Fenced)
        }
    }

    async fn scoped(
        &self,
        account: &AccountRef,
    ) -> Result<Transaction<'static, Postgres>, SendStoreError> {
        let mut tx = self.pool.begin().await.map_err(db)?;
        sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
            .bind(account.organization().to_string())
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        Ok(tx)
    }

    async fn load_draft(
        tx: &mut Transaction<'static, Postgres>,
        account: &AccountRef,
        id: DraftId,
        lock: bool,
    ) -> Result<Option<DraftRecord>, SendStoreError> {
        let sql = format!(
            "SELECT created_by_membership_id::text, provider_key, revision FROM provider_drafts
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid{}",
            if lock { " FOR UPDATE" } else { "" }
        );
        let Some(row) = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id.to_string())
            .bind(account.account().to_string())
            .fetch_optional(&mut **tx)
            .await
            .map_err(db)?
        else {
            return Ok(None);
        };
        let key: String = row.try_get(1).map_err(db)?;
        Ok(Some(DraftRecord {
            id,
            account: *account,
            created_by: parse::<MembershipId>(&row.try_get::<String, _>(0).map_err(db)?)?,
            key: parse_key(account.account(), &key).ok_or(SendStoreError::Unavailable)?,
            revision: row.try_get(2).map_err(db)?,
        }))
    }

    async fn held_in(
        tx: &mut Transaction<'static, Postgres>,
        id: DraftId,
    ) -> Result<bool, SendStoreError> {
        sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT EXISTS (SELECT 1 FROM operation_dedupe WHERE action = 'send' AND draft_id = $1::uuid AND {HOLDING})"
        )))
        .bind(id.to_string())
        .fetch_one(&mut **tx)
        .await
        .map_err(db)
    }

    async fn send_by_key(
        tx: &mut Transaction<'static, Postgres>,
        account: &AccountRef,
        key: &str,
    ) -> Result<Option<(SendRecord, bool)>, SendStoreError> {
        let row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT {SEND_COLUMNS}, action IS NOT DISTINCT FROM 'send' FROM operation_dedupe
              WHERE mailbox_account_id = $1::uuid AND dedupe_key = $2"
        )))
        .bind(account.account().to_string())
        .bind(key)
        .fetch_optional(&mut **tx)
        .await
        .map_err(db)?;
        match row {
            None => Ok(None),
            Some(r) if r.try_get::<bool, _>(11).map_err(db)? => {
                Ok(Some((row_to_send(account, &r)?, true)))
            }
            // The key belongs to another kind of operation.
            Some(_) => Err(SendStoreError::Conflict),
        }
    }

    async fn do_insert_send(
        &self,
        account: &AccountRef,
        request: &SendRequest,
        due_at: Timestamp,
        scheduled: bool,
    ) -> Result<(SendRecord, bool), SendStoreError> {
        let mut tx = self.scoped(account).await?;
        if let Some((existing, _)) =
            Self::send_by_key(&mut tx, account, &request.idempotency_key).await?
        {
            return if existing.digest == request.digest {
                Ok((existing, false))
            } else {
                Err(SendStoreError::Conflict)
            };
        }
        let draft = Self::load_draft(&mut tx, account, request.draft, true)
            .await?
            .ok_or(SendStoreError::NotFound)?;
        // A concurrent request with the same key may have committed while this one waited on the draft lock
        // (P8.17): the next statement sees it (READ COMMITTED), so replay or conflict before the busy check.
        if let Some((existing, _)) =
            Self::send_by_key(&mut tx, account, &request.idempotency_key).await?
        {
            return if existing.digest == request.digest {
                Ok((existing, false))
            } else {
                Err(SendStoreError::Conflict)
            };
        }
        if draft.revision != request.draft_revision {
            return Err(SendStoreError::Conflict);
        }
        if Self::held_in(&mut tx, request.draft).await? {
            return Err(SendStoreError::Busy);
        }
        let inserted = sqlx::query(
            "INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, state,
                 action, requested_by_membership_id, draft_id, provider_ref, send_state, due_at, scheduled_for)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'pending', 'send', $6::uuid, $7::uuid, $8,
                     CASE WHEN $10 THEN 'scheduled' ELSE 'pending_undo' END, to_timestamp($9::float8 / 1000),
                     CASE WHEN $10 THEN to_timestamp($9::float8 / 1000) END)
             ON CONFLICT ON CONSTRAINT operation_dedupe_key DO NOTHING",
        )
        .bind(request.operation.to_string())
        .bind(account.organization().to_string())
        .bind(account.account().to_string())
        .bind(&request.idempotency_key)
        .bind(request.digest.as_slice())
        .bind(request.requested_by.to_string())
        .bind(request.draft.to_string())
        .bind(key_text(&draft.key))
        .bind(due_at.0 as f64)
        .bind(scheduled)
        .execute(&mut *tx)
        .await
        .map_err(db)?
        .rows_affected();
        if inserted == 0 {
            // The same key committed meanwhile: replay or conflict by its digest.
            let (existing, _) = Self::send_by_key(&mut tx, account, &request.idempotency_key)
                .await?
                .ok_or(SendStoreError::Unavailable)?;
            return if existing.digest == request.digest {
                Ok((existing, false))
            } else {
                Err(SendStoreError::Conflict)
            };
        }
        let record = self.read_send(&mut tx, account, request.operation).await?;
        tx.commit().await.map_err(db)?;
        Ok((record.ok_or(SendStoreError::Unavailable)?, true))
    }

    async fn read_send(
        &self,
        tx: &mut Transaction<'static, Postgres>,
        account: &AccountRef,
        operation: OperationId,
    ) -> Result<Option<SendRecord>, SendStoreError> {
        let row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT {SEND_COLUMNS} FROM operation_dedupe
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND action = 'send'"
        )))
        .bind(operation.to_string())
        .bind(account.account().to_string())
        .fetch_optional(&mut **tx)
        .await
        .map_err(db)?;
        row.map(|r| row_to_send(account, &r)).transpose()
    }

    async fn do_transition(
        &self,
        account: &AccountRef,
        operation: OperationId,
        change: &SendChange,
    ) -> Result<Option<SendRecord>, SendStoreError> {
        let from: Vec<&str> = change
            .from
            .iter()
            .copied()
            .filter(|f| legal(*f, change))
            .map(send_state_code)
            .collect();
        let mut tx = self.scoped(account).await?;
        self.check_fence(&mut tx, account).await?;
        // The state before the change (locked): `sent_reconciled` is announced only after an unknown outcome.
        let before: Option<String> = sqlx::query_scalar(
            "SELECT send_state FROM operation_dedupe
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND action = 'send' FOR UPDATE",
        )
        .bind(operation.to_string())
        .bind(account.account().to_string())
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        let before = before.as_deref().and_then(parse_send_state);
        let row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE operation_dedupe
                SET send_state = $3, state = $4,
                    due_at = COALESCE(to_timestamp($5::float8 / 1000), due_at),
                    attempts = attempts + $6, result_code = COALESCE($7, result_code)
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND action = 'send'
                AND send_state = ANY($8)
                AND ($9::float8 IS NULL OR due_at <= to_timestamp($9::float8 / 1000))
          RETURNING {SEND_COLUMNS}"
        )))
        .bind(operation.to_string())
        .bind(account.account().to_string())
        .bind(send_state_code(change.to))
        .bind(op_state(change.to))
        .bind(change.due_at.map(|t| t.0 as f64))
        .bind(change.attempts())
        .bind(change.result_code)
        .bind(&from)
        .bind(change.due_by.map(|t| t.0 as f64))
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        let out = match row {
            Some(r) => {
                let record = row_to_send(account, &r)?;
                announce_outcome(&mut tx, before, &record).await?;
                tell_clients(&mut tx, before, &record, change.result_code).await?;
                Some(record)
            }
            None => {
                if self.read_send(&mut tx, account, operation).await?.is_none() {
                    return Err(SendStoreError::NotFound);
                }
                None
            }
        };
        tx.commit().await.map_err(db)?;
        Ok(out)
    }

    async fn do_replace_draft_key(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected: i64,
        key: &ProviderKey,
        mark: Option<&[u8; 32]>,
    ) -> Result<DraftRecord, SendStoreError> {
        if key.account() != account.account() {
            return Err(SendStoreError::NotFound);
        }
        let mut tx = self.scoped(account).await?;
        let current = Self::load_draft(&mut tx, account, id, true)
            .await?
            .ok_or(SendStoreError::NotFound)?;
        if current.revision != expected {
            return Err(SendStoreError::Conflict);
        }
        if Self::held_in(&mut tx, id).await? {
            return Err(SendStoreError::Busy);
        }
        let revision: i64 = sqlx::query_scalar(
            "UPDATE provider_drafts SET provider_key = $2 WHERE id = $1::uuid RETURNING revision",
        )
        .bind(id.to_string())
        .bind(key_text(key))
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if let Some(mark) = mark {
            sqlx::query(
                "INSERT INTO draft_upload_marks (id, organization_id, upload_digest, upload_revision)
                 VALUES ($1::uuid, $2::uuid, $3, $4)
                 ON CONFLICT (id) DO UPDATE SET upload_digest = EXCLUDED.upload_digest,
                                                upload_revision = EXCLUDED.upload_revision",
            )
            .bind(id.to_string())
            .bind(account.organization().to_string())
            .bind(mark.as_slice())
            .bind(revision)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        tx.commit().await.map_err(db)?;
        Ok(DraftRecord {
            key: key.clone(),
            revision,
            ..current
        })
    }

    /// The ended sends and the approval requests of the draft go with it (`ON DELETE CASCADE`).
    async fn do_delete_draft(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected: i64,
    ) -> Result<(), SendStoreError> {
        let mut tx = self.scoped(account).await?;
        let current = Self::load_draft(&mut tx, account, id, true)
            .await?
            .ok_or(SendStoreError::NotFound)?;
        if current.revision != expected {
            return Err(SendStoreError::Conflict);
        }
        if Self::held_in(&mut tx, id).await? {
            return Err(SendStoreError::Busy);
        }
        sqlx::query("DELETE FROM provider_drafts WHERE id = $1::uuid")
            .bind(id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)
    }

    async fn do_insert_draft(&self, record: &DraftRecord) -> Result<DraftRecord, SendStoreError> {
        if record.key.account() != record.account.account() {
            return Err(SendStoreError::NotFound);
        }
        let mut tx = self.scoped(&record.account).await?;
        let n = sqlx::query(
            "INSERT INTO provider_drafts (id, organization_id, mailbox_account_id, created_by_membership_id, provider_key)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5) ON CONFLICT (id) DO NOTHING",
        )
        .bind(record.id.to_string())
        .bind(record.account.organization().to_string())
        .bind(record.account.account().to_string())
        .bind(record.created_by.to_string())
        .bind(key_text(&record.key))
        .execute(&mut *tx)
        .await
        .map_err(db)?
        .rows_affected();
        if n == 0 {
            return Err(SendStoreError::Conflict);
        }
        tx.commit().await.map_err(db)?;
        Ok(DraftRecord {
            revision: 1,
            ..record.clone()
        })
    }

    async fn do_draft(
        &self,
        account: &AccountRef,
        id: DraftId,
    ) -> Result<Option<DraftRecord>, SendStoreError> {
        let mut tx = self.scoped(account).await?;
        let d = Self::load_draft(&mut tx, account, id, false).await?;
        tx.commit().await.map_err(db)?;
        Ok(d)
    }

    async fn do_draft_held(
        &self,
        account: &AccountRef,
        id: DraftId,
    ) -> Result<bool, SendStoreError> {
        let mut tx = self.scoped(account).await?;
        let held = Self::held_in(&mut tx, id).await?;
        tx.commit().await.map_err(db)?;
        Ok(held)
    }

    async fn do_send(
        &self,
        account: &AccountRef,
        operation: OperationId,
    ) -> Result<Option<SendRecord>, SendStoreError> {
        let mut tx = self.scoped(account).await?;
        let s = self.read_send(&mut tx, account, operation).await?;
        tx.commit().await.map_err(db)?;
        Ok(s)
    }

    async fn ids<'q>(
        &self,
        account: &AccountRef,
        query: sqlx::query::QueryScalar<'q, Postgres, String, sqlx::postgres::PgArguments>,
    ) -> Result<Vec<OperationId>, SendStoreError> {
        let mut tx = self.scoped(account).await?;
        let rows = query.fetch_all(&mut *tx).await.map_err(db)?;
        tx.commit().await.map_err(db)?;
        rows.iter().map(|s| parse(s)).collect()
    }
}

impl SendStore for PgSendStore {
    fn draft(
        &self,
        account: &AccountRef,
        id: DraftId,
    ) -> impl Future<Output = Result<Option<DraftRecord>, SendStoreError>> + Send {
        self.do_draft(account, id)
    }

    fn insert_draft(
        &self,
        record: &DraftRecord,
    ) -> impl Future<Output = Result<DraftRecord, SendStoreError>> + Send {
        self.do_insert_draft(record)
    }

    fn draft_held(
        &self,
        account: &AccountRef,
        id: DraftId,
    ) -> impl Future<Output = Result<bool, SendStoreError>> + Send {
        self.do_draft_held(account, id)
    }

    fn replace_draft_key(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected: i64,
        key: &ProviderKey,
        mark: Option<&[u8; 32]>,
    ) -> impl Future<Output = Result<DraftRecord, SendStoreError>> + Send {
        self.do_replace_draft_key(account, id, expected, key, mark)
    }

    fn delete_draft(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected: i64,
    ) -> impl Future<Output = Result<(), SendStoreError>> + Send {
        self.do_delete_draft(account, id, expected)
    }

    fn insert_send(
        &self,
        account: &AccountRef,
        request: &SendRequest,
        due_at: Timestamp,
        scheduled: bool,
    ) -> impl Future<Output = Result<(SendRecord, bool), SendStoreError>> + Send {
        self.do_insert_send(account, request, due_at, scheduled)
    }

    fn send(
        &self,
        account: &AccountRef,
        operation: OperationId,
    ) -> impl Future<Output = Result<Option<SendRecord>, SendStoreError>> + Send {
        self.do_send(account, operation)
    }

    fn transition(
        &self,
        account: &AccountRef,
        operation: OperationId,
        change: &SendChange,
    ) -> impl Future<Output = Result<Option<SendRecord>, SendStoreError>> + Send {
        self.do_transition(account, operation, change)
    }

    fn due(
        &self,
        account: &AccountRef,
        now: Timestamp,
        limit: u32,
    ) -> impl Future<Output = Result<Vec<OperationId>, SendStoreError>> + Send {
        let query = sqlx::query_scalar(
            "SELECT id::text FROM operation_dedupe
              WHERE mailbox_account_id = $1::uuid AND action = 'send'
                AND send_state IN ('scheduled', 'pending_undo', 'retry_wait') AND due_at <= to_timestamp($2::float8 / 1000)
              ORDER BY due_at, id LIMIT $3",
        )
        .bind(account.account().to_string())
        .bind(now.0 as f64)
        .bind(i64::from(limit));
        self.ids(account, query)
    }

    fn in_state(
        &self,
        account: &AccountRef,
        state: SendState,
    ) -> impl Future<Output = Result<Vec<OperationId>, SendStoreError>> + Send {
        let query = sqlx::query_scalar(
            "SELECT id::text FROM operation_dedupe
              WHERE mailbox_account_id = $1::uuid AND action = 'send' AND send_state = $2 ORDER BY id",
        )
        .bind(account.account().to_string())
        .bind(send_state_code(state));
        self.ids(account, query)
    }
}
