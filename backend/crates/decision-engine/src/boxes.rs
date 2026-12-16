// SPDX-License-Identifier: AGPL-3.0-only
//! Custom box scoring (P10.04; docs/product/smart-boxes.md "Custom smart boxes", pipeline step F of
//! docs/architecture/decision-engine.md).
//!
//! * **Label as model task.** A saved box's natural-language labels become [`CustomLabel`]s of the decision model
//!   ([`BoxTask`]); [`custom_labels`] lays the user's boxes out as one request's custom labels and [`box_scores`]
//!   reads the calibrated answers back per box. There is no LLM and no rule here (I-05): a label is a question for
//!   the model, and `min_score` only cuts the model's calibrated score.
//! * **Score of a box.** A message matches a box when **any** of its labels reaches that label's `min_score` (the
//!   labels are alternative descriptions); the box's score is the highest label score. Scores are rounded to four
//!   places, and the match is decided on the rounded value at the stored (f32/`real`) precision, so a score equal to
//!   its `min_score` matches and a re-keyed row decides exactly as a fresh one.
//! * **Versioned score cache** (`semantic_box_matches`): a row is valid only for its key `box_id + box_version +
//!   model_version + message_revision` ([`ScoreKey`]); [`cached_score`] answers a hit only on the whole key.
//!   [`commit_box_score`] writes inside the caller's tenant transaction (RLS, I-09) only while the message is still
//!   at the scored revision, the scoring model is still the active one and the box is still live at the scored
//!   version (message and box rows share-locked); anything else is [`BoxStale`] and nothing is written.
//! * **Editing rescores only affected data.** When an edit keeps the labels and changes only thresholds, filters,
//!   sort or name, [`rekey_box_scores`] moves the cached rows to the new version and re-decides `matched` from the
//!   stored label scores, without a model run. A label change leaves the old rows stale; only those messages are
//!   rescored, in the background lane.
//!
//! Numbers only: label texts and message content are never stored or logged here (I-06).

use std::fmt;

use domain::id::{MailboxAccountId, MessageId, OrganizationId, Uuid};
use domain::smart_box::BoxDefinition;
use sqlx::postgres::PgConnection;

use crate::calibration::{CalibratedResult, ClassificationStatus};
use crate::commit::ActiveModel;
use crate::tasks::{CustomLabel, CustomLabelError};

/// One custom box as a model task: its labels (in definition order) and their `min_score`s.
#[derive(Clone, Debug, PartialEq)]
pub struct BoxTask {
    box_id: Uuid,
    version: u32,
    labels: Vec<CustomLabel>,
    min_scores: Vec<f64>,
}

impl BoxTask {
    /// The task of box `box_id` with `definition` (its version is the definition's).
    pub fn new(box_id: Uuid, definition: &BoxDefinition) -> Result<Self, CustomLabelError> {
        let mut labels = Vec::with_capacity(definition.semantic().len());
        let mut min_scores = Vec::with_capacity(definition.semantic().len());
        for l in definition.semantic() {
            labels.push(CustomLabel::new(
                box_id.to_string(),
                definition.version(),
                l.text(),
            )?);
            min_scores.push(l.min_score());
        }
        Ok(Self {
            box_id,
            version: definition.version(),
            labels,
            min_scores,
        })
    }

    /// The box.
    pub fn box_id(&self) -> Uuid {
        self.box_id
    }

    /// The definition version (cache key part).
    pub fn version(&self) -> u32 {
        self.version
    }

    /// The cleaned labels, for the model only.
    pub fn labels(&self) -> &[CustomLabel] {
        &self.labels
    }

    /// The labels' `min_score`s.
    pub fn min_scores(&self) -> &[f64] {
        &self.min_scores
    }

    /// Whether `other` asks the model the same questions (same cleaned label texts in the same order): then its
    /// cached label scores stay valid and only `matched` has to be re-decided.
    pub fn same_labels(&self, other: &BoxTask) -> bool {
        self.labels.len() == other.labels.len()
            && self
                .labels
                .iter()
                .zip(&other.labels)
                .all(|(a, b)| a.text() == b.text())
    }

    /// The box score of this task's calibrated label scores (definition order).
    pub fn score(&self, label_scores: &[f32]) -> Result<BoxScore, BoxScoreError> {
        if label_scores.len() != self.labels.len() {
            return Err(BoxScoreError::LabelCount {
                expected: self.labels.len(),
                got: label_scores.len(),
            });
        }
        let mut rounded = Vec::with_capacity(label_scores.len());
        for s in label_scores {
            if !s.is_finite() || !(0.0..=1.0).contains(s) {
                return Err(BoxScoreError::OutOfRange);
            }
            rounded.push(round4(*s));
        }
        let matched = rounded
            .iter()
            .zip(&self.min_scores)
            .any(|(s, min)| reaches(*s, *min));
        let score = rounded.iter().copied().fold(0.0f32, f32::max);
        Ok(BoxScore {
            label_scores: rounded,
            score,
            matched,
        })
    }
}

/// Whether a stored (f32) label score reaches `min_score`. The comparison runs on the stored precision: the
/// threshold is narrowed to f32 the same way the score was, so a score equal to its threshold (0.9 is 0.899999976...
/// as f32) matches instead of falling just short in f64. `rekey_box_scores` compares the same way (`real`).
fn reaches(score: f32, min_score: f64) -> bool {
    score >= min_score as f32
}

fn round4(s: f32) -> f32 {
    ((f64::from(s) * 10_000.0).round() / 10_000.0) as f32
}

/// Why label scores do not fit a box.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BoxScoreError {
    /// Not one score per label.
    LabelCount {
        /// Labels of the box.
        expected: usize,
        /// Scores given.
        got: usize,
    },
    /// A score outside [0, 1] or not finite.
    OutOfRange,
}

impl fmt::Display for BoxScoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::LabelCount { expected, got } => {
                write!(f, "expected {expected} label scores, got {got}")
            }
            Self::OutOfRange => f.write_str("label score out of [0, 1]"),
        }
    }
}

impl std::error::Error for BoxScoreError {}

/// A box's score for one message.
#[derive(Clone, Debug, PartialEq)]
pub struct BoxScore {
    /// Calibrated label scores, rounded to four places, in definition order.
    pub label_scores: Vec<f32>,
    /// The highest label score.
    pub score: f32,
    /// Whether any label reached its `min_score`.
    pub matched: bool,
}

/// Every box's labels, box after box in `tasks` order: the custom labels of one classification request (pipeline
/// step F). The pool scores them in bounded passes.
pub fn custom_labels(tasks: &[BoxTask]) -> Vec<CustomLabel> {
    tasks
        .iter()
        .flat_map(|t| t.labels.iter().cloned())
        .collect()
}

/// The box scores of a classified result whose custom labels were [`custom_labels`] of `tasks`; `None` for a
/// `pending` result (nothing to cache: the message is rescored later).
pub fn box_scores(
    tasks: &[BoxTask],
    result: &CalibratedResult,
) -> Result<Option<Vec<BoxScore>>, BoxScoreError> {
    if result.status == ClassificationStatus::Pending {
        return Ok(None);
    }
    let total: usize = tasks.iter().map(|t| t.labels.len()).sum();
    if result.custom.len() != total {
        return Err(BoxScoreError::LabelCount {
            expected: total,
            got: result.custom.len(),
        });
    }
    let mut out = Vec::with_capacity(tasks.len());
    let mut at = 0;
    for t in tasks {
        let n = t.labels.len();
        out.push(t.score(&result.custom[at..at + n])?);
        at += n;
    }
    Ok(Some(out))
}

/// The cache key of one score: `box_id + box_version + model_version + message_revision`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScoreKey {
    /// The box.
    pub box_id: Uuid,
    /// Its definition version.
    pub box_version: u32,
    /// The model that scored.
    pub model_version: String,
    /// The message revision the state was built from.
    pub message_revision: u64,
}

/// Where a box score is written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BoxScoreTarget {
    /// Tenant (must equal the transaction's scope).
    pub organization: OrganizationId,
    /// Account holding the message.
    pub mailbox_account: MailboxAccountId,
    /// The message.
    pub message: MessageId,
}

/// Why a box score was discarded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BoxStale {
    /// The message is gone (deleted, tombstoned or not visible to this tenant).
    MessageGone,
    /// The message changed after the state was built.
    MessageRevision {
        /// Revision scored.
        computed: u64,
        /// Revision now.
        current: u64,
    },
    /// Another model is active now.
    ModelVersion {
        /// Model of the score.
        computed: String,
        /// Active model.
        active: String,
    },
    /// The box is gone (deleted or not visible to this tenant).
    BoxGone,
    /// The box was edited after the labels were taken.
    BoxVersion {
        /// Version scored.
        computed: u32,
        /// Version now.
        current: u32,
    },
    /// A score of a newer key is already cached.
    Superseded,
}

impl fmt::Display for BoxStale {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MessageGone => f.write_str("message gone"),
            Self::MessageRevision { computed, current } => {
                write!(f, "message revision {computed} is now {current}")
            }
            Self::ModelVersion { computed, active } => {
                write!(f, "model {computed} is no longer active ({active})")
            }
            Self::BoxGone => f.write_str("box gone"),
            Self::BoxVersion { computed, current } => {
                write!(f, "box version {computed} is now {current}")
            }
            Self::Superseded => f.write_str("a newer box score is cached"),
        }
    }
}

/// What [`commit_box_score`] did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BoxCommit {
    /// The cache row was written.
    Committed,
    /// Nothing written.
    Discarded(BoxStale),
}

/// Writes `score` under `key` for `target` inside the caller's scoped transaction, or discards it as stale.
pub async fn commit_box_score(
    conn: &mut PgConnection,
    target: &BoxScoreTarget,
    key: &ScoreKey,
    score: &BoxScore,
    active: &ActiveModel,
) -> Result<BoxCommit, sqlx::Error> {
    if key.model_version != active.model_version {
        return Ok(BoxCommit::Discarded(BoxStale::ModelVersion {
            computed: key.model_version.clone(),
            active: active.model_version.clone(),
        }));
    }
    let org = target.organization.to_string();
    let account = target.mailbox_account.to_string();
    let message = target.message.to_string();
    let box_id = key.box_id.to_string();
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
    match current.and_then(|r| u64::try_from(r).ok()) {
        None => return Ok(BoxCommit::Discarded(BoxStale::MessageGone)),
        Some(c) if c != key.message_revision => {
            return Ok(BoxCommit::Discarded(BoxStale::MessageRevision {
                computed: key.message_revision,
                current: c,
            }));
        }
        Some(_) => {}
    }
    let version: Option<i32> = sqlx::query_scalar(
        "SELECT version FROM smart_boxes
          WHERE organization_id = $1::uuid AND id = $2::uuid AND deleted_at IS NULL
          FOR SHARE",
    )
    .bind(&org)
    .bind(&box_id)
    .fetch_optional(&mut *conn)
    .await?;
    match version.and_then(|v| u32::try_from(v).ok()) {
        None => return Ok(BoxCommit::Discarded(BoxStale::BoxGone)),
        Some(v) if v != key.box_version => {
            return Ok(BoxCommit::Discarded(BoxStale::BoxVersion {
                computed: key.box_version,
                current: v,
            }));
        }
        Some(_) => {}
    }
    let (Ok(revision), Ok(box_version)) = (
        i64::try_from(key.message_revision),
        i32::try_from(key.box_version),
    ) else {
        return Ok(BoxCommit::Discarded(BoxStale::MessageGone));
    };
    // One row per box and message: a newer key replaces it; an equal or older one never does.
    let written: Option<String> = sqlx::query_scalar(
        "INSERT INTO semantic_box_matches (id, organization_id, box_id, box_version, mailbox_account_id, message_id,
                                           message_revision, score, model_version, label_scores, matched)
         VALUES (uuidv7(), $1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, $6, $7, $8, $9, $10)
         ON CONFLICT (box_id, message_id) DO UPDATE SET
             box_version = EXCLUDED.box_version,
             message_revision = EXCLUDED.message_revision,
             model_version = EXCLUDED.model_version,
             score = EXCLUDED.score,
             label_scores = EXCLUDED.label_scores,
             matched = EXCLUDED.matched
         WHERE (semantic_box_matches.box_version, semantic_box_matches.message_revision)
                   < (EXCLUDED.box_version, EXCLUDED.message_revision)
            OR (semantic_box_matches.box_version = EXCLUDED.box_version
                AND semantic_box_matches.message_revision = EXCLUDED.message_revision
                AND semantic_box_matches.model_version <> EXCLUDED.model_version)
         RETURNING id::text",
    )
    .bind(&org)
    .bind(&box_id)
    .bind(box_version)
    .bind(&account)
    .bind(&message)
    .bind(revision)
    .bind(score.score)
    .bind(&key.model_version)
    .bind(&score.label_scores)
    .bind(score.matched)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match written {
        Some(_) => BoxCommit::Committed,
        None => BoxCommit::Discarded(BoxStale::Superseded),
    })
}

/// The cached score of `message` for `key`, or `None` when no row holds exactly that key (a miss: the message
/// needs scoring).
pub async fn cached_score(
    conn: &mut PgConnection,
    message: MessageId,
    key: &ScoreKey,
) -> Result<Option<BoxScore>, sqlx::Error> {
    let (Ok(revision), Ok(box_version)) = (
        i64::try_from(key.message_revision),
        i32::try_from(key.box_version),
    ) else {
        return Ok(None);
    };
    let row: Option<(Vec<f32>, f32, bool)> = sqlx::query_as(
        "SELECT label_scores, score, matched FROM semantic_box_matches
          WHERE box_id = $1::uuid AND message_id = $2::uuid AND box_version = $3
            AND model_version = $4 AND message_revision = $5",
    )
    .bind(key.box_id.to_string())
    .bind(message.to_string())
    .bind(box_version)
    .bind(&key.model_version)
    .bind(revision)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(|(label_scores, score, matched)| BoxScore {
        label_scores,
        score,
        matched,
    }))
}

/// After an edit that kept the labels ([`BoxTask::same_labels`]), moves every cached row of `box_id` at
/// `from_version` to `task`'s version and re-decides `matched` from the stored label scores and the new
/// `min_score`s — no model run. Returns how many rows moved. Rows of other versions stay stale.
pub async fn rekey_box_scores(
    conn: &mut PgConnection,
    from_version: u32,
    task: &BoxTask,
) -> Result<u64, sqlx::Error> {
    let (Ok(from), Ok(to)) = (i32::try_from(from_version), i32::try_from(task.version)) else {
        return Ok(0);
    };
    let n = i32::try_from(task.min_scores.len()).unwrap_or(i32::MAX);
    let done = sqlx::query(
        "UPDATE semantic_box_matches SET
             box_version = $3,
             matched = EXISTS (SELECT 1 FROM unnest(label_scores, $4::float8[]) AS t (s, m) WHERE s >= m::real)
          WHERE box_id = $1::uuid AND box_version = $2 AND cardinality(label_scores) = $5",
    )
    .bind(task.box_id.to_string())
    .bind(from)
    .bind(to)
    .bind(&task.min_scores)
    .bind(n)
    .execute(&mut *conn)
    .await?;
    Ok(done.rows_affected())
}
