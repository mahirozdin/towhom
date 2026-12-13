// SPDX-License-Identifier: AGPL-3.0-only
//! Versioned classification commit (P9.04; docs/architecture/sync.md "Cursor and commit rules"): a calibrated
//! result is written only while the message is still at the revision it was computed from and the model that
//! computed it is still the active model; anything else is discarded as stale, never written.
//!
//! The commit runs inside the caller's tenant transaction (`tenancy::scoped`, RLS, I-09). It share-locks the
//! live message row, so its revision cannot move between the check and the write, then upserts `classifications`
//! (one row per message, shared by every member) and this user's `priorities` row. Labels, probabilities and reason
//! codes only (I-06).
//!
//! The shared row and the per-user row move separately (P9.12): another member's classified result at the same
//! revision and model is kept (never overwritten by this user's calibration), yet this user's own decision, including
//! a visible `pending`, is still written. A `pending` never replaces a classified row, shared or this user's own, of
//! the same revision.
//!
//! P10.01: the user's overrides are applied last ([`crate::apply_overrides`]): `priorities` keeps the model's decision
//! and reason codes beside the shown ones and the `provenance`, so an override survives every later commit.
//!
//! P10.10: a committed priority row appends a content-free `priority.updated` change to the account's feed in the
//! same transaction ([`crate::announce_priority`]).

use std::fmt;

use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use sqlx::postgres::PgConnection;

use crate::announce::announce_priority;
use crate::calibration::{CalibratedResult, ClassificationStatus, Decision};
use crate::overrides::{apply_overrides, overrides_for_message};

/// Where a result is committed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CommitTarget {
    /// Tenant (must equal the transaction's scope).
    pub organization: OrganizationId,
    /// Account holding the message.
    pub mailbox_account: MailboxAccountId,
    /// The message.
    pub message: MessageId,
    /// User whose priority row is written.
    pub user: UserId,
}

/// The model the classification path is serving right now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveModel {
    /// Active `model_version`.
    pub model_version: String,
    /// Active `taxonomy_version`.
    pub taxonomy_version: u32,
}

/// Why a result was discarded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Stale {
    /// The message is gone (deleted, tombstoned or not visible to this tenant).
    MessageGone,
    /// The message changed after the state was built.
    MessageRevision {
        /// Revision the result was computed from.
        computed: u64,
        /// Revision now.
        current: u64,
    },
    /// Another model is active now.
    ModelVersion {
        /// Model of the result.
        computed: String,
        /// Active model.
        active: String,
    },
    /// Another task set is active now.
    Taxonomy {
        /// Task set of the result.
        computed: u32,
        /// Active task set.
        active: u32,
    },
    /// A newer revision is already committed, or a `pending` would replace this user's classified result.
    Superseded,
}

impl fmt::Display for Stale {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MessageGone => f.write_str("message gone"),
            Self::MessageRevision { computed, current } => {
                write!(f, "message revision {computed} is now {current}")
            }
            Self::ModelVersion { computed, active } => {
                write!(f, "model {computed} is no longer active ({active})")
            }
            Self::Taxonomy { computed, active } => {
                write!(f, "taxonomy {computed} is no longer active ({active})")
            }
            Self::Superseded => f.write_str("a newer classification is committed"),
        }
    }
}

/// What a commit did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommitOutcome {
    /// Classification and priority rows written.
    Committed,
    /// Nothing written.
    Discarded(Stale),
}

/// The pure part of the commit rule: the result matches the message's current revision and the active model.
pub fn check_current(
    result: &CalibratedResult,
    current_revision: Option<u64>,
    active: &ActiveModel,
) -> Result<(), Stale> {
    if result.model_version != active.model_version {
        return Err(Stale::ModelVersion {
            computed: result.model_version.clone(),
            active: active.model_version.clone(),
        });
    }
    if result.taxonomy_version != active.taxonomy_version {
        return Err(Stale::Taxonomy {
            computed: result.taxonomy_version,
            active: active.taxonomy_version,
        });
    }
    match current_revision {
        None => Err(Stale::MessageGone),
        Some(current) if current != result.message_revision => Err(Stale::MessageRevision {
            computed: result.message_revision,
            current,
        }),
        Some(_) => Ok(()),
    }
}

/// Commits `result` for `target` inside the caller's scoped transaction, or discards it as stale.
pub async fn commit_classification(
    conn: &mut PgConnection,
    target: &CommitTarget,
    result: &CalibratedResult,
    active: &ActiveModel,
) -> Result<CommitOutcome, sqlx::Error> {
    // Model and task set first: a stale model never even locks the message.
    if let Err(stale) = check_current(result, Some(result.message_revision), active) {
        return Ok(CommitOutcome::Discarded(stale));
    }
    let org = target.organization.to_string();
    let account = target.mailbox_account.to_string();
    let message = target.message.to_string();
    let current: Option<i64> = sqlx::query_scalar(
        "SELECT revision FROM messages
          WHERE organization_id = $1::uuid AND mailbox_account_id = $2::uuid AND id = $3::uuid
            AND deleted_at IS NULL
          FOR SHARE",
    )
    .bind(&org)
    .bind(&account)
    .bind(&message)
    .fetch_optional(&mut *conn)
    .await?;
    let current = current.and_then(|r| u64::try_from(r).ok());
    if let Err(stale) = check_current(result, current, active) {
        return Ok(CommitOutcome::Discarded(stale));
    }
    let Ok(revision) = i64::try_from(result.message_revision) else {
        return Ok(CommitOutcome::Discarded(Stale::MessageGone));
    };
    let reasons: Vec<String> = result
        .reason_codes
        .iter()
        .map(|r| (*r).to_owned())
        .collect();
    // The shared row: a newer revision replaces it; at the same revision only a classified result replaces a
    // `pending` row or another model's row. Another member's classified row of this revision and model stays.
    let written: Option<String> = sqlx::query_scalar(
        "INSERT INTO classifications (id, organization_id, mailbox_account_id, message_id, message_revision,
                                      model_version, taxonomy_version, status, task_outputs, sender_type,
                                      confidence, reason_codes)
         VALUES (uuidv7(), $1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)
         ON CONFLICT (message_id) DO UPDATE SET
             message_revision = EXCLUDED.message_revision,
             model_version = EXCLUDED.model_version,
             taxonomy_version = EXCLUDED.taxonomy_version,
             status = EXCLUDED.status,
             task_outputs = EXCLUDED.task_outputs,
             sender_type = EXCLUDED.sender_type,
             confidence = EXCLUDED.confidence,
             reason_codes = EXCLUDED.reason_codes
         WHERE classifications.message_revision < EXCLUDED.message_revision
            OR (classifications.message_revision = EXCLUDED.message_revision
                AND EXCLUDED.status = 'classified'
                AND (classifications.status <> 'classified'
                     OR classifications.model_version <> EXCLUDED.model_version
                     OR classifications.taxonomy_version <> EXCLUDED.taxonomy_version))
         RETURNING id::text",
    )
    .bind(&org)
    .bind(&account)
    .bind(&message)
    .bind(revision)
    .bind(&result.model_version)
    .bind(i32::try_from(result.taxonomy_version).unwrap_or(i32::MAX))
    .bind(result.status.as_str())
    .bind(result.task_outputs_json().to_string())
    .bind(result.sender_type)
    .bind(result.confidence)
    .bind(&reasons)
    .fetch_optional(&mut *conn)
    .await?;
    if written.is_none() {
        // Kept, not replaced: only a newer committed revision makes this result stale for the user too.
        let shared: Option<i64> = sqlx::query_scalar(
            "SELECT message_revision FROM classifications WHERE message_id = $1::uuid",
        )
        .bind(&message)
        .fetch_optional(&mut *conn)
        .await?;
        if shared.is_some_and(|r| r > revision) {
            return Ok(CommitOutcome::Discarded(Stale::Superseded));
        }
    }
    let score = match result.status {
        ClassificationStatus::Classified => result.importance_score,
        ClassificationStatus::Pending => None,
    };
    // Step H (P10.01): the user's overrides are applied last. The model's own decision and codes are kept beside
    // what the user sees, so a later override change or model upgrade re-applies without re-running the model.
    // Waits for an override change of this user that is in flight, so its choice is read here (or re-applied by it).
    crate::overrides::lock_user_overrides(&mut *conn, target.user, false).await?;
    let overrides = overrides_for_message(&mut *conn, target.user, target.message).await?;
    let applied = apply_overrides(result.decision, &reasons, &overrides);
    let model_reasons: Vec<String> = if result.decision == Decision::NotImportant {
        Vec::new()
    } else {
        reasons.clone()
    };
    // This user's row: a newer revision replaces it; a `pending` never replaces this user's own classified
    // decision of the same revision. NULL revision: decided before revisions were recorded, or a `pending` row an
    // override created before the first classification (older).
    let decided: Option<String> = sqlx::query_scalar(
        "INSERT INTO priorities (id, organization_id, user_id, mailbox_account_id, message_id, score, decision,
                                 reason_codes, message_revision, model_decision, model_reason_codes, provenance)
         VALUES (uuidv7(), $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (user_id, message_id) DO UPDATE SET
             score = EXCLUDED.score,
             decision = EXCLUDED.decision,
             reason_codes = EXCLUDED.reason_codes,
             message_revision = EXCLUDED.message_revision,
             model_decision = EXCLUDED.model_decision,
             model_reason_codes = EXCLUDED.model_reason_codes,
             provenance = EXCLUDED.provenance
         WHERE priorities.message_revision IS NULL
            OR priorities.message_revision < EXCLUDED.message_revision
            OR (priorities.message_revision = EXCLUDED.message_revision
                AND NOT (COALESCE(priorities.model_decision, priorities.decision) <> 'pending'
                         AND EXCLUDED.model_decision = 'pending'))
         RETURNING id::text",
    )
    .bind(&org)
    .bind(target.user.to_string())
    .bind(&account)
    .bind(&message)
    .bind(score)
    .bind(applied.decision.as_str())
    .bind(&applied.reason_codes)
    .bind(revision)
    .bind(result.decision.as_str())
    .bind(&model_reasons)
    .bind(applied.provenance.as_str())
    .fetch_optional(&mut *conn)
    .await?;
    if decided.is_none() {
        return Ok(CommitOutcome::Discarded(Stale::Superseded));
    }
    // P10.10: the client learns of the moved row through the account's change feed (same transaction).
    announce_priority(
        conn,
        target.organization,
        target.mailbox_account,
        target.message,
        target.user,
        revision,
    )
    .await?;
    Ok(CommitOutcome::Committed)
}
