// SPDX-License-Identifier: AGPL-3.0-only
//! `decision-engine`: Decision-model state serialization, task registry, model client, calibration and versioning (I-05).
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). P9.01 adds the first pipeline
//! stage (docs/architecture/decision-engine.md "Pipeline"): deterministic preprocessing ([`preprocess`]) of one
//! transient message into a [`DecisionState`] — header facts (features, never trust decisions), SPF/DKIM/DMARC only
//! from the provider's trusted context, per-user facts from the decayed [`SenderContext`], and clean, head + tail
//! truncated text — serialized by [`DecisionState::serialize`]. It decides nothing: no rules, no model, no LLM.
//! Nothing here is persisted or logged (I-06); `Debug` output redacts content.

mod preprocess;
mod sender_context;
mod state;

pub use preprocess::{
    PreprocessConfig, PreprocessError, PreprocessInput, TRUNCATION_MARKER, preprocess,
};
pub use sender_context::{
    DecayedCounters, LastContact, Level, REPLY_HALF_LIFE_DAYS, RepliesTotal, SenderContext,
    SenderContextFacts,
};
pub use state::{
    AccountRole, AuthFacts, AuthResult, DecisionState, HeaderFacts, Precedence, Truncation,
    UserContext,
};
