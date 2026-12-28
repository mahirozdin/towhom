// SPDX-License-Identifier: AGPL-3.0-only
//! `mail.action` jobs: desired-state actions applied at the provider (P8.14; blueprint §3.4, §8.3, ADR-0007,
//! I-07, I-08; `.claude/rules/sync-send.md`).
//!
//! `POST /v1/actions` records the human's desired state in `operation_dedupe` and enqueues one `mail.action` job
//! (P5.13). The worker that holds the account lease loads the operation, resolves its messages to their stored
//! provider keys, and applies them with [`provider_sync::batch::run_batch`] (per-mailbox chunks, per-account
//! order, partial success):
//!
//! * every item applied or already in state → operation `applied` (`GET /v1/operations` answers `reconciled`);
//! * a refused mailbox sign-in is no result of the action: it is reported up and ends the account's task, and the job
//!   goes back unrun and uncharged (P20.13);
//! * another account-level failure (`rate_limited`, `transient`) defers the rest → the job retries with
//!   the provider's `Retry-After`; the operation stays `pending`. Replaying is safe: actions are desired state. When
//!   the job has no attempt left it is dead-lettered and the operation becomes `failed` with that code. The dead
//!   letter and the operation are separate writes, so every claim also settles ([`settle_dead`]) the `pending`
//!   operations of the account whose job is dead (a worker that died or lost the lease between the two, a final
//!   attempt whose job lease expired and the reaper dead-lettered): `failed` with the dead letter's code;
//! * otherwise an item failure (a message gone locally or at the provider, a refused action) → operation `failed`
//!   with the first failing item's error code. Items that did apply stay applied (no rollback, no toggle).
//!
//! A message that a move put elsewhere keeps its row (P20.10, ADR-0031): the provider's new key and folder go into the row
//! ([`PgSyncStore::rekey_moved`]) in the transaction that writes the operation's state, also when only a part of the
//! batch was done (the retry would otherwise look for a message that is gone). Without a new key, or when it belongs to
//! another live row, the row stays as it is and the next delta decides; the operation is `applied` either way. A Gmail
//! message keeps its key when it is archived or gets a label (P20.11): then only the row's folders are rewritten.
//!
//! The final state is written behind the account lease fence. Only human actions reach this path (classification,
//! boxes, Screener and snooze never enqueue it, I-07).

use std::collections::HashSet;

use domain::error::ProviderErrorKind;
use domain::id::{FolderId, OperationId, Uuid};
use provider_core::{
    AccountRef, ProviderAction, ProviderAdapter, ProviderCommand, ProviderKey, ProviderRef,
};
use provider_sync::batch::{ItemOutcome, run_batch};
use provider_sync::key::parse_key;
use provider_sync::pg::PgSyncStore;
use sqlx::Row;
use sqlx::postgres::{PgConnection, PgPool};

use crate::WorkerError;
use crate::jobs::{fence, tenant_tx};
use connection_manager::lease::AccountLease;

/// What became of one `mail.action` job.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionResult {
    /// Every item is in the desired state; the operation is `applied`.
    Applied,
    /// At least one item failed for good; the operation is `failed` with this code.
    Failed(&'static str),
    /// The account refused for now; retry the job (the operation stays `pending`).
    Deferred {
        /// The account-level error code.
        code: &'static str,
        /// The provider's `Retry-After` (ms).
        retry_after_ms: Option<u64>,
    },
    /// The operation is gone or no longer pending (disconnect, an earlier run finished it): nothing to do.
    Settled,
}

/// How [`run_action`] runs one operation.
#[derive(Clone, Copy, Debug)]
pub struct ActionRun {
    /// Provider batch chunk size.
    pub max_per_chunk: usize,
    /// The time (Unix ms).
    pub now_ms: i64,
    /// The generation the sync engine is writing right now, when the action runs between or during its steps (P20.06).
    /// The stored checkpoint does not know it before the first page of a snapshot is committed. `None`: no engine is
    /// running and the stored checkpoint holds.
    pub generation: Option<u64>,
}

/// Where [`run_action`] writes down what it moved.
#[derive(Debug)]
pub struct MovedRows<'a> {
    /// The store of the account's message rows.
    pub store: &'a PgSyncStore,
    /// Gets the keys the moves replaced. Such a key never names a message again, so a page that was read before the move
    /// and still reports it must not be stored with it.
    pub gone: &'a mut HashSet<ProviderKey>,
}

fn action_for(code: &str, value: Option<bool>, target: Option<FolderId>) -> Option<ProviderAction> {
    Some(match code {
        "set_read" => ProviderAction::SetSeen(value?),
        "set_flagged" => ProviderAction::SetFlagged(value?),
        "archive" => ProviderAction::Archive,
        "move" => ProviderAction::Move { to: target? },
        "trash" => ProviderAction::Trash,
        _ => return None,
    })
}

fn parse_uuid(s: &str) -> Result<Uuid, WorkerError> {
    s.parse().map_err(|_| WorkerError::Database)
}

/// Runs the `mail.action` operation `operation` of the lease's account through `adapter`. `Err` with
/// [`WorkerError::sign_in_refused`]: the operation stays `pending` and waits for a new credential.
pub async fn run_action<A: ProviderAdapter + Sync>(
    pool: &PgPool,
    owner: &str,
    lease: &AccountLease,
    adapter: &A,
    rows: MovedRows<'_>,
    operation: Uuid,
    run: ActionRun,
) -> Result<ActionResult, WorkerError> {
    let ActionRun {
        max_per_chunk,
        now_ms,
        generation,
    } = run;
    let account = AccountRef::new(lease.organization, lease.account);
    let mut tx = tenant_tx(pool, lease.organization).await?;
    let Some(row) = sqlx::query(
        "SELECT action, ARRAY(SELECT x::text FROM unnest(message_ids) AS x), desired_value, target_folder_id::text,
                state,
                ARRAY(SELECT f.id::text FROM folders f
                       WHERE f.id = ANY (also_folder_ids) AND f.mailbox_account_id = $2::uuid
                         AND f.deleted_at IS NULL ORDER BY f.id),
                (SELECT f.id::text FROM folders f
                  WHERE f.id = from_folder_id AND f.mailbox_account_id = $2::uuid AND f.deleted_at IS NULL)
           FROM operation_dedupe WHERE id = $1::uuid AND mailbox_account_id = $2::uuid",
    )
    .bind(operation.to_string())
    .bind(lease.account.to_string())
    .fetch_optional(&mut *tx)
    .await?
    else {
        return Ok(ActionResult::Settled);
    };
    if row.get::<&str, _>(4) != "pending" {
        return Ok(ActionResult::Settled);
    }
    let ids: Vec<String> = row.get(1);
    let target = row
        .get::<Option<&str>, _>(3)
        .map(|s| parse_uuid(s).map(FolderId::from_uuid))
        .transpose()?;
    // P20.26: the further folders of a move, those that are still there.
    let also = row
        .get::<Vec<String>, _>(5)
        .iter()
        .map(|s| parse_uuid(s).map(FolderId::from_uuid))
        .collect::<Result<Vec<_>, _>>()?;
    // P22.33: the label an undone move had added, while it is still there.
    let from = row
        .get::<Option<&str>, _>(6)
        .map(|s| parse_uuid(s).map(FolderId::from_uuid))
        .transpose()?;
    let action = action_for(row.get::<&str, _>(0), row.get(2), target);
    let keys = sqlx::query(
        "SELECT id::text, provider_key FROM messages
          WHERE id = ANY ($1::uuid[]) AND mailbox_account_id = $2::uuid AND deleted_at IS NULL",
    )
    .bind(&ids)
    .bind(lease.account.to_string())
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let Some(action) = action else {
        return finish(pool, owner, lease, operation, Some("unsupported"), now_ms).await;
    };
    let op = OperationId::from_uuid(operation);
    let mut commands = Vec::new();
    let mut missing = false;
    for id in &ids {
        let key = keys
            .iter()
            .find(|r| r.get::<&str, _>(0) == id)
            .and_then(|r| parse_key(lease.account, r.get::<&str, _>(1)));
        match key {
            Some(k) => commands.push(
                ProviderCommand::new(op, ProviderRef::new(account, k), action)
                    .also_in(also.clone())
                    .out_of(from),
            ),
            None => missing = true,
        }
    }
    let to = match action {
        ProviderAction::Move { to } => Some(to),
        _ => None,
    };
    let report = run_batch(adapter, &commands, max_per_chunk).await;
    let relocates = matches!(
        action,
        ProviderAction::Move { .. } | ProviderAction::Archive
    );
    let moved: Vec<(ProviderKey, ProviderKey)> = commands
        .iter()
        .zip(&report.outcomes)
        .filter_map(|(c, o)| {
            let old = c.target.key();
            match o {
                ItemOutcome::Applied { new_key: Some(new) } => Some((old.clone(), new.clone())),
                // A Gmail message that changed its labels under the same key (P20.11).
                ItemOutcome::Applied { new_key: None } if relocates => {
                    Some((old.clone(), old.clone()))
                }
                _ => None,
            }
        })
        .collect();
    let replaced = moved.iter().filter(|(old, new)| old != new);
    rows.gone.extend(replaced.map(|(old, _)| old.clone()));
    if let Some(e) = report.outcomes.iter().find_map(|o| match o {
        ItemOutcome::Deferred(e) => Some(*e),
        _ => None,
    }) {
        if !moved.is_empty() {
            let mut tx = tenant_tx(pool, lease.organization).await?;
            fence(&mut tx, owner, lease, now_ms).await?;
            rows.store
                .rekey_moved(&mut tx, &moved, to, from, generation)
                .await?;
            tx.commit().await?;
        }
        if e.sign_in_refused() {
            return Err(e.into());
        }
        return Ok(ActionResult::Deferred {
            code: e.kind().as_str(),
            retry_after_ms: e
                .retry_after()
                .map(|d| d.as_millis().min(u128::from(u64::MAX)) as u64),
        });
    }
    let failed = report
        .outcomes
        .iter()
        .find_map(|o| match o {
            ItemOutcome::Failed(kind) => Some(kind.as_str()),
            _ => None,
        })
        .or(missing.then_some(ProviderErrorKind::NotFound.as_str()));
    let mut tx = tenant_tx(pool, lease.organization).await?;
    fence(&mut tx, owner, lease, now_ms).await?;
    rows.store
        .rekey_moved(&mut tx, &moved, to, from, generation)
        .await?;
    let result = settle(&mut tx, lease, operation, failed).await?;
    tx.commit().await?;
    Ok(result)
}

/// The operation's job ran out of attempts on an account-level refusal (`code`): the operation fails with that code
/// (behind the fence), so the client stops showing it as accepted.
pub(crate) async fn exhausted(
    pool: &PgPool,
    owner: &str,
    lease: &AccountLease,
    operation: Uuid,
    code: &'static str,
    now_ms: i64,
) -> Result<ActionResult, WorkerError> {
    finish(pool, owner, lease, operation, Some(code), now_ms).await
}

/// The account's `pending` action operations whose `mail.action` job was dead-lettered become `failed` with the dead
/// letter's error code (behind the fence). Returns how many were settled.
pub(crate) async fn settle_dead(
    pool: &PgPool,
    owner: &str,
    lease: &AccountLease,
    job_type: &str,
    now_ms: i64,
) -> Result<u64, WorkerError> {
    let mut tx = tenant_tx(pool, lease.organization).await?;
    fence(&mut tx, owner, lease, now_ms).await?;
    let done = sqlx::query(
        "UPDATE operation_dedupe o SET state = 'failed', result_code = d.error_code
           FROM (SELECT DISTINCT ON (ref_id) ref_id, error_code FROM job_dead_letters
                  WHERE mailbox_account_id = $1::uuid AND type = $2 AND ref_id IS NOT NULL
                  ORDER BY ref_id, dead_at DESC) d
          WHERE o.id = d.ref_id AND o.mailbox_account_id = $1::uuid AND o.state = 'pending'
            AND o.action IS NOT NULL AND o.action <> 'send'",
    )
    .bind(lease.account.to_string())
    .bind(job_type)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(done.rows_affected())
}

/// Writes the operation's final state behind the fence.
async fn finish(
    pool: &PgPool,
    owner: &str,
    lease: &AccountLease,
    operation: Uuid,
    failed: Option<&'static str>,
    now_ms: i64,
) -> Result<ActionResult, WorkerError> {
    let mut tx = tenant_tx(pool, lease.organization).await?;
    fence(&mut tx, owner, lease, now_ms).await?;
    let result = settle(&mut tx, lease, operation, failed).await?;
    tx.commit().await?;
    Ok(result)
}

/// [`finish`] inside the caller's fenced transaction.
async fn settle(
    conn: &mut PgConnection,
    lease: &AccountLease,
    operation: Uuid,
    failed: Option<&'static str>,
) -> Result<ActionResult, WorkerError> {
    let done = sqlx::query(
        "UPDATE operation_dedupe SET state = $3, result_code = $4
          WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND state = 'pending'",
    )
    .bind(operation.to_string())
    .bind(lease.account.to_string())
    .bind(if failed.is_some() {
        "failed"
    } else {
        "applied"
    })
    .bind(failed)
    .execute(&mut *conn)
    .await?;
    Ok(match (done.rows_affected(), failed) {
        (0, _) => ActionResult::Settled,
        (_, Some(code)) => ActionResult::Failed(code),
        (_, None) => ActionResult::Applied,
    })
}
