// SPDX-License-Identifier: AGPL-3.0-only
//! `decision-engine`: Decision-model state serialization, task registry, model client, calibration and versioning (I-05).
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). P9.01 adds the first pipeline
//! stage (docs/architecture/decision-engine.md "Pipeline"): deterministic preprocessing ([`preprocess`]) of one
//! transient message into a [`DecisionState`] — header facts (features, never trust decisions), SPF/DKIM/DMARC only
//! from the provider's trusted context, per-user facts from the decayed [`SenderContext`], and clean, head + tail
//! truncated text — serialized by [`DecisionState::serialize`]. It decides nothing: no rules, no model, no LLM.
//! Nothing here is persisted or logged (I-06); `Debug` output redacts content.
//!
//! P9.02 adds the checksum-pinned model artifact ([`ModelArtifact`]): a `models/registry/<id>` entry (manifest,
//! model card, license record, datasheet) whose every pinned file must match its size and SHA-256 at load.
//!
//! P9.03 adds the task registry ([`TaskRegistry`]: taxonomy v1 + cleaned, bounded [`CustomLabel`]s) and serving
//! ([`ModelPool`]): warm workers, each owning one in-process [`DecisionBackend`], one batched fixed-set pass per
//! batch, custom labels in bounded passes, registry-checked raw scores and explicit overload/unavailable errors.
//!
//! P9.04 adds calibration ([`Calibrator`]: per-label Platt maps and importance cut-offs from a validated
//! [`Calibration`] record, bounded per-user shift, `pending` for unclassified mail) and the versioned commit
//! ([`commit_classification`]: written only while message revision, model and task set still match).
//!
//! P9.05 adds availability and overload (E06): priority [`Lane`]s (new mail first, lower lanes shed under
//! overload), [`Ticket::wait_for`] with a visible [`ServingError::Delayed`], [`ModelPool::backlog`], and
//! [`Calibrator::settle`], which turns every serving outcome into a committable result — calibrated, or `pending`.
//!
//! P9.07 adds the model regression gate ([`gate`]): §10.6 metrics per language with sample sizes and Wilson
//! intervals ([`per_language`]), the hold-out [`EvalRecord`], and the [`preprocessing_fingerprint`] that makes a
//! record stale on any preprocessing change.
//!
//! P9.09 adds rollout and cost: the versioned [`RolloutPlan`] and live [`Rollout`] (shadow in the background lane,
//! stable per-account canary, promotion, instant rollback), [`reprocess_lane`] (no forced reprocessing, never in
//! the new-mail lane), aggregate-only [`RolloutMetrics`], and the [`CapacityRecord`] of throughput, peak RSS and
//! cost per 1M measured by [`measure_capacity`].
//!
//! P10.01 adds user overrides ([`apply_overrides`], pipeline step H): VIP, never-important, Screener and corrections
//! stored apart from model outputs, newest wins, applied last by the commit and at once by [`change_override`].
//!
//! P10.04 adds custom box scoring ([`BoxTask`], pipeline step F): a box's labels as custom model labels, the box
//! score (any label at its `min_score`), and the versioned semantic score cache ([`commit_box_score`],
//! [`cached_score`], [`rekey_box_scores`]) keyed by `box_id + box_version + model_version + message_revision`.
//!
//! P10.10 announces every moved priority row on the account's change feed ([`announce_priority`], kind
//! [`PRIORITY_CHANGED`]) so the client's sync delivers the user's classification and Screener choices.

mod announce;
mod artifact;
mod boxes;
mod calibration;
mod capacity;
mod commit;
mod overrides;
mod preprocess;
mod regression;
mod rollout;
mod sender_context;
mod serving;
mod state;
mod tasks;

pub use announce::{PRIORITY_CHANGED, PRIORITY_USER_KEY, announce_priority};
pub use artifact::{
    ArtifactError, ArtifactLicense, ArtifactSource, ArtifactStatus, FileRole, MANIFEST_FILE,
    MANIFEST_SCHEMA, ModelArtifact, ModelManifest, PERMISSIVE_LICENSES, PinnedFile,
    TokenizerRecord,
};
pub use boxes::{
    BoxCommit, BoxScore, BoxScoreError, BoxScoreTarget, BoxStale, BoxTask, ScoreKey, box_scores,
    cached_score, commit_box_score, custom_labels, rekey_box_scores,
};
pub use calibration::{
    CALIBRATION_SCHEMA, CUSTOM_KEY, CalibratedResult, Calibration, CalibrationError,
    CalibrationInput, Calibrator, ClassificationStatus, Decision, ImportanceBand,
    MAX_TRUNCATION_MARGIN, MAX_USER_SHIFT_LIMIT, Platt, USER_SHIFT_PRIOR, UserCorrections, brier,
    expected_calibration_error,
};
pub use capacity::{
    CAPACITY_SCHEMA, CapacityError, CapacityRecord, CapacitySample, CostInput, RuntimeClass,
    cost_per_million, measure_capacity, peak_rss_bytes,
};
pub use commit::{
    ActiveModel, CommitOutcome, CommitTarget, Stale, check_current, commit_classification,
};
pub use overrides::{
    Applied, CORRECTABLE_TASKS, MAX_PRIORITY_REASONS, OverrideChange, OverrideError,
    OverrideFamily, OverrideKind, OverrideTarget, OverrideValue, PriorityView, Provenance,
    ScreenerChoice, UserOverride, VIP_REASON, apply_overrides, category_labels, change_override,
    correctable_task, corrections_from, overrides_for_message, parse_decision, priority_view,
    user_corrections,
};
pub use preprocess::{
    PreprocessConfig, PreprocessError, PreprocessInput, TRUNCATION_MARKER, preprocess,
};
pub use regression::{
    Better, CohortMetrics, DatasetRef, ECE_BINS, EVAL_RECORD_SCHEMA, EvalError, EvalExample,
    EvalRecord, GATED_METRICS, GateContext, GateFinding, GoldImportance, GoldLabels,
    LatencySummary, PredictedLabels, Proportion, REQUIRED_LANGUAGES, REQUIRED_STAGES, Z95,
    cohort_metrics, gate, metric, per_language, preprocessing_fingerprint, wilson,
};
pub use rollout::{
    Candidate, DecisionCounts, Placement, ROLLOUT_SCHEMA, Rollout, RolloutError, RolloutMetrics,
    RolloutPlan, Route, SHADOW_LANE, ShadowCohort, Stage, reprocess_lane,
};
pub use sender_context::{
    DecayedCounters, LastContact, Level, REPLY_HALF_LIFE_DAYS, RepliesTotal, SenderContext,
    SenderContextFacts,
};
pub use serving::{
    BackendError, Backlog, Classification, ClassifyRequest, DecisionBackend, Lane, ModelPool,
    PoolConfig, ServingError, Ticket,
};
pub use state::{
    AccountRole, AuthFacts, AuthResult, DecisionState, HeaderFacts, Precedence, Truncation,
    UserContext,
};
pub use tasks::{
    CustomLabel, CustomLabelError, Label, MAX_CUSTOM_LABEL_CHARS, MAX_CUSTOM_LABELS_PER_PASS,
    TAXONOMY_VERSION, TaskKind, TaskRegistry, TaskScores, TaskSpec,
};
