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

mod artifact;
mod preprocess;
mod sender_context;
mod serving;
mod state;
mod tasks;

pub use artifact::{
    ArtifactError, ArtifactLicense, ArtifactSource, ArtifactStatus, FileRole, MANIFEST_FILE,
    MANIFEST_SCHEMA, ModelArtifact, ModelManifest, PERMISSIVE_LICENSES, PinnedFile,
    TokenizerRecord,
};
pub use preprocess::{
    PreprocessConfig, PreprocessError, PreprocessInput, TRUNCATION_MARKER, preprocess,
};
pub use sender_context::{
    DecayedCounters, LastContact, Level, REPLY_HALF_LIFE_DAYS, RepliesTotal, SenderContext,
    SenderContextFacts,
};
pub use serving::{
    BackendError, Classification, ClassifyRequest, DecisionBackend, ModelPool, PoolConfig,
    ServingError, Ticket,
};
pub use state::{
    AccountRole, AuthFacts, AuthResult, DecisionState, HeaderFacts, Precedence, Truncation,
    UserContext,
};
pub use tasks::{
    CustomLabel, CustomLabelError, Label, MAX_CUSTOM_LABEL_CHARS, MAX_CUSTOM_LABELS_PER_PASS,
    TAXONOMY_VERSION, TaskKind, TaskRegistry, TaskScores, TaskSpec,
};
