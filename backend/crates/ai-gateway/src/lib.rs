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
//! P13.03 (blueprint §11.1):
//!
//! * [`policy`] — organization AI policy from the `ai_models` / `byok` policy rows: AI off, allowed providers,
//!   models and sources; unreadable documents fail closed. With AI off every mail function still works: nothing in
//!   the mail paths depends on this crate's models.
//! * [`router`] — the auto router (task, language, context size, output schema, latency, cost, policy,
//!   availability), manual selection without quiet substitutes, and fallback that never switches the provider
//!   without explicit permission.
//!
//! P13.04: [`byok`] — BYOK request checks (provider, key shape, explicit consent, custom URL shape); keys live
//! only in the vault (`storage::vault::byok`), BYOK models never cost credits, and the router serves a BYOK model
//! only to a caller holding a key for its provider ([`router::route_with_byok_keys`]).
//!
//! P13.05 (blueprint §11.4):
//!
//! * [`lifecycle`] — the request lifecycle: route → reserve (managed only) → invoke with deadline and cancel →
//!   schema → settle/release → output with sources; the credit-ledger port and an in-memory reference ledger.
//! * [`schema`] — the typed output-schema subset and the conformance check of structured candidates.
//!
//! P13.07: [`search`] — AI search over lexical candidates (local index + provider search) with a transient rerank on
//! the answering model, `searched_scope` facts and the `coverage` indicator; no embedding or vector index.
//!
//! P13.08 (blueprint §11.5): [`guard`] — prompt-injection defense: the one prompt renderer for adapters (trusted
//! instructions apart from boundary-wrapped untrusted content) and the deterministic output policy the lifecycle
//! runs on every candidate (no active content, no invented URL, no recipient from the model). The red-team suite
//! `tests/injection-suite/` runs it against a fully compromised model.
//!
//! P13.09: [`eval`] — the AI evaluation suite (blueprint §17.1): deterministic graders for citations, omitted
//! legal/payment text, unsupported claims, schema validity, translation, context leakage and budget cancellation,
//! run through the lifecycle on a scripted mock by default; real providers only on opt-in.
//!
//! Managed
//! vendor adapters (P13.10) build on these. Classification never uses this crate (I-05, `arch:check`
//! ARCH-DECISION).

pub mod byok;
pub mod context;
pub mod eval;
pub mod guard;
pub mod lifecycle;
pub mod mock;
pub mod model;
pub mod policy;
pub mod provider;
pub mod registry;
pub mod router;
pub mod schema;
pub mod search;

pub use byok::{ByokConsent, ByokError, ByokProviders};
pub use model::{
    LatencyTier, ModelCapabilities, ModelEntry, ModelId, ModelPricing, ModelSource, Operation,
};
pub use policy::{AiPolicy, PolicyDenial, PolicyRecord, PolicyRef};
pub use provider::{
    BoxFuture, Completion, FinishReason, ModelProvider, OutputSchema, Prompt, ProviderError,
    RankCandidate, RankRequest, RankScore, Ranking, StreamSink, StructuredOutput, UntrustedPart,
    Usage, UsageEstimate, estimate_tokens,
};
pub use registry::{
    ListedModel, ModelListing, ModelRegistry, RegistryError, ResolveError, ResolvedModel,
};
pub use router::{
    Fallback, ManualRejection, NoFallback, Objective, Route, RouteError, RouteMode, RouteRequest,
    Selection, SwitchPermission, TaskType, Unfit, route, route_with_byok_keys,
};
