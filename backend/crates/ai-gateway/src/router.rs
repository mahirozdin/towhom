// SPDX-License-Identifier: AGPL-3.0-only
//! The model router (blueprint §11.1: "Auto router considers task type, language, context size, output schema,
//! latency, cost, policy and availability. If a manually selected model fails, context is never sent to a different
//! provider without explicit permission").
//!
//! [`route`] picks the model for one AI call from the registry under the organization's [`AiPolicy`]:
//!
//! * **Eligible** — the policy allows AI and the model; the model is available (enabled, provider registered); its
//!   source is one the caller may use ([`RouteRequest::sources`]: managed with an AI plan, BYOK with a stored key —
//!   the caller decides); it offers the [`Operation`] (structured output for an output schema); the context plus the
//!   output fits its context window; and it serves every requested language (a model declaring no languages counts
//!   as "not declared", a declared list must contain each language's primary subtag).
//! * **Ranked** (auto) — models declaring the languages first, then by the task's objective
//!   ([`TaskType::objective`]): latency first (tier, then cost) for interactive writing and asking, cost first
//!   (credits, then tier) for reading tasks; then by model ID, so the choice is deterministic. Cost is the credit
//!   price of this context and output on managed models, 0 on BYOK (which never consumes credits).
//! * **Manual** — exactly the named model or a typed refusal ([`RouteError::Manual`]); never a quiet substitute.
//!
//! **No silent provider switch** ([`Route::fallback`]): after a retryable failure, an auto route may move on to the
//! next ranked model of a provider that already received this context; any other provider needs the caller's
//! explicit [`SwitchPermission::Granted`] (asked from the user), else the answer is
//! [`NoFallback::NeedsPermission`]. A manual route never moves to another model — not even of the same provider —
//! without that permission. Refusals and malformed requests are not retried anywhere.

use std::cmp::Ordering;
use std::collections::BTreeSet;

use crate::model::{LatencyTier, ModelEntry, ModelId, ModelSource, Operation};
use crate::policy::{AiPolicy, PolicyDenial, PolicyRef};
use crate::provider::ProviderError;
use crate::registry::{ModelRegistry, ResolveError, ResolvedModel};

/// The AI feature a call serves (blueprint §11.2 MVP features).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TaskType {
    /// Summary of a message or thread.
    Summary,
    /// Reply draft for a thread.
    ReplyDraft,
    /// Compose or rewrite a draft.
    Compose,
    /// Translate a message or draft.
    Translate,
    /// AI search / ask.
    Search,
}

/// What the auto router optimizes first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Objective {
    /// Latency tier first, then cost.
    LatencyFirst,
    /// Cost first, then latency tier.
    CostFirst,
}

impl TaskType {
    /// The task's objective: the user waits on writing and asking (latency first); reading tasks carry the longest
    /// inputs (cost first).
    pub fn objective(self) -> Objective {
        match self {
            TaskType::ReplyDraft | TaskType::Compose | TaskType::Search => Objective::LatencyFirst,
            TaskType::Summary | TaskType::Translate => Objective::CostFirst,
        }
    }
}

/// Automatic or manual model selection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Selection {
    /// The router chooses.
    Auto,
    /// The user chose this model.
    Manual(ModelId),
}

/// What one AI call needs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RouteRequest {
    /// The feature.
    pub task: TaskType,
    /// The gateway operation ([`Operation::StructuredOutput`] when an output schema is requested).
    pub operation: Operation,
    /// Languages of the content and the requested output (BCP 47); empty = no requirement.
    pub languages: Vec<String>,
    /// Estimated tokens of the context (P13.01 token estimate).
    pub context_tokens: u64,
    /// Most output tokens the call asks for.
    pub max_output_tokens: u64,
    /// Sources the caller may use (managed: AI plan; BYOK: stored key). Empty = none.
    pub sources: Vec<ModelSource>,
    /// Auto or manual.
    pub selection: Selection,
}

/// Why a model does not fit a request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unfit {
    /// The source is not one the caller may use.
    Source,
    /// The model does not offer the operation.
    Operation,
    /// Context plus output exceed the context window.
    ContextTooLarge,
    /// A requested language is not among the model's declared languages.
    Language,
}

/// Why a manually selected model cannot serve the call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ManualRejection {
    /// Unknown, switched off or its provider is not configured.
    Unavailable(ResolveError),
    /// The organization policy refuses it.
    Policy(PolicyDenial),
    /// It does not fit the request.
    Unfit(Unfit),
}

/// Why no route exists. Content-free.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RouteError {
    /// AI is off for the organization (or its policy is unreadable): every mail function still works.
    Policy(PolicyDenial),
    /// No model fits the request under the policy.
    NoEligibleModel,
    /// The manual choice cannot serve; nothing else is chosen instead.
    Manual(ManualRejection),
}

/// The user's answer to "send this context to another provider/model?" for one fallback.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SwitchPermission {
    /// Not asked or refused.
    NotGranted,
    /// Explicitly granted for this call.
    Granted,
}

/// A fallback step that was taken.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fallback {
    /// The model now serving.
    pub model: ModelId,
    /// The context goes to a provider that did not have it before (shown to the user; never silent).
    pub provider_switched: bool,
}

/// Why no fallback was taken.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NoFallback {
    /// The failure is not one another model would fix (refusal, malformed request).
    NotRetryable,
    /// The next model needs the user's explicit permission first.
    NeedsPermission {
        /// The model that would serve.
        model: ModelId,
        /// Its provider.
        provider: String,
    },
    /// No other eligible model is left.
    Exhausted,
}

/// Whether the route was chosen automatically or by the user.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RouteMode {
    /// Auto router.
    Auto,
    /// Manual selection.
    Manual,
}

/// The chosen model of one call and its fallback order. Holds no prompt or content.
#[derive(Debug, Clone)]
pub struct Route {
    mode: RouteMode,
    current: ResolvedModel,
    order: Vec<ModelEntry>,
    tried: BTreeSet<ModelId>,
    providers_used: BTreeSet<String>,
    policy_refs: Vec<PolicyRef>,
    registry_revision: u64,
}

fn primary(tag: &str) -> String {
    tag.split(['-', '_'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
}

/// `Some(true)` = every language declared, `Some(false)` = no declaration, `None` = a language is not served.
fn language_fit(entry: &ModelEntry, languages: &[String]) -> Option<bool> {
    let declared = &entry.capabilities.languages;
    if languages.is_empty() {
        // No requirement: every model ranks the same here.
        return Some(true);
    }
    if declared.is_empty() {
        return Some(false);
    }
    let have: BTreeSet<String> = declared.iter().map(|l| primary(l)).collect();
    languages
        .iter()
        .all(|l| have.contains(&primary(l)))
        .then_some(true)
}

fn fit(
    entry: &ModelEntry,
    r: &RouteRequest,
    byok_keys: Option<&BTreeSet<String>>,
) -> Result<bool, Unfit> {
    if !r.sources.contains(&entry.source) {
        return Err(Unfit::Source);
    }
    // P13.04: with the caller's stored keys known, a BYOK model needs a key for its provider.
    if entry.source == ModelSource::Byok && byok_keys.is_some_and(|k| !k.contains(&entry.provider))
    {
        return Err(Unfit::Source);
    }
    let c = &entry.capabilities;
    if !c.supports(r.operation) {
        return Err(Unfit::Operation);
    }
    let output = r.max_output_tokens.min(u64::from(c.max_output_tokens));
    if r.context_tokens.saturating_add(output) > u64::from(c.max_context_tokens) {
        return Err(Unfit::ContextTooLarge);
    }
    language_fit(entry, &r.languages).ok_or(Unfit::Language)
}

fn cost(entry: &ModelEntry, r: &RouteRequest) -> u64 {
    match (&entry.source, &entry.pricing) {
        (ModelSource::Managed, Some(p)) => p.credits(
            r.context_tokens,
            r.max_output_tokens
                .min(u64::from(entry.capabilities.max_output_tokens)),
        ),
        _ => 0,
    }
}

fn rank(
    a: &(ModelEntry, bool, u64),
    b: &(ModelEntry, bool, u64),
    objective: Objective,
) -> Ordering {
    let lat = |e: &ModelEntry| -> LatencyTier { e.latency };
    // Declared language support first.
    b.1.cmp(&a.1)
        .then_with(|| match objective {
            Objective::LatencyFirst => lat(&a.0).cmp(&lat(&b.0)).then(a.2.cmp(&b.2)),
            Objective::CostFirst => a.2.cmp(&b.2).then(lat(&a.0).cmp(&lat(&b.0))),
        })
        .then_with(|| a.0.id.cmp(&b.0.id))
}

/// Chooses the model for `request` (module docs).
pub fn route(
    registry: &ModelRegistry,
    policy: &AiPolicy,
    request: &RouteRequest,
) -> Result<Route, RouteError> {
    route_inner(registry, policy, request, None)
}

/// [`route`] for a caller whose stored BYOK keys are known (P13.04): a BYOK model is eligible only when
/// `byok_keys` holds its provider; otherwise it does not fit ([`Unfit::Source`]), for auto and manual alike.
pub fn route_with_byok_keys(
    registry: &ModelRegistry,
    policy: &AiPolicy,
    request: &RouteRequest,
    byok_keys: &BTreeSet<String>,
) -> Result<Route, RouteError> {
    route_inner(registry, policy, request, Some(byok_keys))
}

/// [`route`] or, with `byok_keys`, [`route_with_byok_keys`] (the lifecycle passes its request's keys through).
pub(crate) fn route_inner(
    registry: &ModelRegistry,
    policy: &AiPolicy,
    request: &RouteRequest,
    byok_keys: Option<&BTreeSet<String>>,
) -> Result<Route, RouteError> {
    if let Some(d) = policy.organization_denial() {
        return Err(RouteError::Policy(d));
    }
    let listing = registry.listing();
    let mut ranked: Vec<(ModelEntry, bool, u64)> = listing
        .models
        .into_iter()
        .filter(|m| m.available && policy.check(&m.entry).is_ok())
        .filter_map(|m| {
            let declared = fit(&m.entry, request, byok_keys).ok()?;
            let c = cost(&m.entry, request);
            Some((m.entry, declared, c))
        })
        .collect();
    let objective = request.task.objective();
    ranked.sort_by(|a, b| rank(a, b, objective));
    let mut order: Vec<ModelEntry> = ranked.into_iter().map(|(e, _, _)| e).collect();

    let (mode, current) = match &request.selection {
        Selection::Manual(id) => {
            let resolved = registry
                .resolve(id)
                .map_err(|e| RouteError::Manual(ManualRejection::Unavailable(e)))?;
            policy
                .check(&resolved.entry)
                .map_err(|d| RouteError::Manual(ManualRejection::Policy(d)))?;
            fit(&resolved.entry, request, byok_keys)
                .map_err(|u| RouteError::Manual(ManualRejection::Unfit(u)))?;
            order.retain(|e| e.id != *id);
            order.insert(0, resolved.entry.clone());
            (RouteMode::Manual, resolved)
        }
        Selection::Auto => {
            // The first ranked model that still resolves (the registry may change between the two reads).
            let mut found = None;
            let mut gone = BTreeSet::new();
            for e in &order {
                match registry.resolve(&e.id) {
                    Ok(r) => {
                        found = Some(r);
                        break;
                    }
                    Err(_) => {
                        gone.insert(e.id.clone());
                    }
                }
            }
            order.retain(|e| !gone.contains(&e.id));
            (RouteMode::Auto, found.ok_or(RouteError::NoEligibleModel)?)
        }
    };
    let mut tried = BTreeSet::new();
    tried.insert(current.entry.id.clone());
    let mut providers_used = BTreeSet::new();
    providers_used.insert(current.entry.provider.clone());
    Ok(Route {
        mode,
        current,
        order,
        tried,
        providers_used,
        policy_refs: policy.refs().to_vec(),
        registry_revision: listing.revision,
    })
}

/// Whether another model could succeed where this failure happened.
pub fn retryable(error: ProviderError) -> bool {
    !matches!(
        error,
        ProviderError::Refused | ProviderError::InvalidRequest
    )
}

impl Route {
    /// The model serving the call now.
    pub fn model(&self) -> &ResolvedModel {
        &self.current
    }

    /// Auto or manual.
    pub fn mode(&self) -> RouteMode {
        self.mode
    }

    /// The eligible models in fallback order (the serving one first at the start).
    pub fn order(&self) -> Vec<ModelId> {
        self.order.iter().map(|e| e.id.clone()).collect()
    }

    /// The policies the routing evaluated (audit: policy version).
    pub fn policy_refs(&self) -> &[PolicyRef] {
        &self.policy_refs
    }

    /// The registry revision the routing read.
    pub fn registry_revision(&self) -> u64 {
        self.registry_revision
    }

    /// After the serving model failed with `error`: the next model, or why none (module docs).
    pub fn fallback(
        &mut self,
        registry: &ModelRegistry,
        error: ProviderError,
        permission: SwitchPermission,
    ) -> Result<Fallback, NoFallback> {
        if !retryable(error) {
            return Err(NoFallback::NotRetryable);
        }
        let candidates: Vec<ModelEntry> = self
            .order
            .iter()
            .filter(|e| !self.tried.contains(&e.id))
            .cloned()
            .collect();
        for next in candidates {
            let Ok(resolved) = registry.resolve(&next.id) else {
                self.tried.insert(next.id.clone());
                continue;
            };
            let new_provider = !self.providers_used.contains(&resolved.entry.provider);
            let needs_permission = self.mode == RouteMode::Manual || new_provider;
            if needs_permission && permission != SwitchPermission::Granted {
                return Err(NoFallback::NeedsPermission {
                    model: resolved.entry.id.clone(),
                    provider: resolved.entry.provider.clone(),
                });
            }
            self.tried.insert(resolved.entry.id.clone());
            self.providers_used.insert(resolved.entry.provider.clone());
            self.current = resolved;
            return Ok(Fallback {
                model: next.id,
                provider_switched: new_provider,
            });
        }
        Err(NoFallback::Exhausted)
    }
}
