// SPDX-License-Identifier: AGPL-3.0-only
//! `ai-gateway`: AI routing, BYOK secrets, policy, budgeting and structured output.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md).
//!
//! P13.01 adds the canonical context builder ([`context`]): the one place first-party AI, REST (`POST /v1/context`)
//! and MCP get a token-budgeted representation of a message from (blueprint §11.3,
//! docs/architecture/ai-gateway.md#token-optimized-representations).
//!
//! P13.02 (blueprint §11.1, docs/architecture/ai-gateway.md):
//!
//! * [`provider`] — the model-agnostic interface every model provider implements: `complete`,
//!   `structured_output`, `rank` (transient), `stream`, `estimate_usage`, `capabilities`. Prompts keep trusted
//!   instructions apart from untrusted content (§11.5); prompts and outputs never show their text in `Debug`
//!   (I-06). Errors carry no content.
//! * [`model`] — model IDs, capabilities and integer credit pricing.
//! * [`registry`] — the dynamic model registry: models, capabilities and prices come from a configuration document
//!   and change at runtime with a revision; nothing is hardcoded. It also holds the registered providers and
//!   answers which models are available (`GET /v1/models`) and which provider serves a model.
//! * [`mock`] — a deterministic mock provider for tests and evaluation (P13.09).
//!
//! The auto router and organization AI policy (P13.03), BYOK (P13.04), the request lifecycle (P13.05) and managed
//! vendor adapters (P13.10) build on these. Classification never uses this crate (I-05, `arch:check`
//! ARCH-DECISION).

pub mod context;
pub mod mock;
pub mod model;
pub mod provider;
pub mod registry;

pub use model::{ModelCapabilities, ModelEntry, ModelId, ModelPricing, ModelSource, Operation};
pub use provider::{
    BoxFuture, Completion, FinishReason, ModelProvider, OutputSchema, Prompt, ProviderError,
    RankCandidate, RankRequest, RankScore, Ranking, StreamSink, StructuredOutput, UntrustedPart,
    Usage, UsageEstimate, estimate_tokens,
};
pub use registry::{
    ListedModel, ModelListing, ModelRegistry, RegistryError, ResolveError, ResolvedModel,
};
