// SPDX-License-Identifier: AGPL-3.0-only
//! `POST /v1/ai/search` (P13.07; blueprint §8.8 "AI search", docs/architecture/ai-gateway.md#ai-search,
//! docs/architecture/sync.md#ai-search).
//!
//! AI search answers the user's question about one mailbox from lexical candidates, reranked transiently at request
//! time. There is no persistent server-side embedding or vector index and nothing of the question, the candidates'
//! text, the scores or the answer is stored, logged or cached (I-06); the client runs no model (I-02).
//!
//! 1. **Checks** — the request on its own (400), then like `POST /v1/ai/requests`: organization, explicit
//!    authorization `MailboxRead`, a live grant on the one account (one account per search: never a cross-account
//!    context), every local candidate a live message of that account (else `not_found`), the user's AI consent, the
//!    quota and the organization AI policy — all before any mail is fetched or searched.
//! 2. **Lexical candidates** — the client's local full-text hits (`local_message_ids`, best first, with its own
//!    statement whether its index answered the search for the whole mailbox) plus, when the client sends its search
//!    `query` and its index did not answer the whole mailbox, the provider's server search ([`Service::search`],
//!    UX-05 rule: only what the device cannot answer goes to the provider). Merged by
//!    [`ai_gateway::search::merge_candidates`], at most [`MAX_CANDIDATES`].
//! 3. **Context** — each candidate's canonical `relevant_text` ([`Service::message_context`], transient fetch); a
//!    candidate that cannot be read is left out and reported.
//! 4. **Rerank + answer** — [`ai_gateway::search::run`]: one route, a transient rerank on the answering model when it
//!    offers `rank`, the answer from the best candidates with their IDs as sources, credits like any managed call.
//! 5. **Scope and coverage** — `searched_scope` (what was searched) and `coverage` (complete or the gaps). With no
//!    candidate at all no model is called and the answer is absent.
//!
//! One audit record per authorized search (`ai.search`: actor, account, outcome, policy revision) — never the
//! question, content or output.

use std::sync::Arc;

use ai_gateway::lifecycle::{AiRequest, task_instructions};
use ai_gateway::search::{self as gateway, Coverage, ScopeFacts, SearchCandidate, SearchRun};
use ai_gateway::{ModelId, ModelRegistry, Prompt, Selection, SwitchPermission, TaskType};
use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use storage::audit::{self, AuditEvent, AuditOutcome};
use tenancy::authz::Permission;

pub use ai_gateway::search::{CoverageGap, MAX_CANDIDATES, Origin};

use crate::ai_requests::{
    AiOutcome, DEFAULT_MAX_OUTPUT_TOKENS, MAX_INSTRUCTION_CHARS, ai_consent_granted,
    is_language_tag, lifecycle_error,
};
use crate::context::{ContextRequest, Representation};
use crate::models::organization_ai_policy;
use crate::search::{MAX_TERM_CHARS, SearchHit, SearchRequest};
use crate::{Caller, Service, ServiceError, now_ms, require_read};

/// Audit action of one AI search.
pub const AUDIT_ACTION: &str = "ai.search";
/// Estimated tokens of each candidate's context.
pub const CANDIDATE_TOKENS: u32 = 1500;

/// One AI search as the API received it. The question and query are user content: `Debug` hides them.
#[derive(Clone)]
pub struct AiSearchRequest {
    /// The one account searched.
    pub account: MailboxAccountId,
    /// The user's question (trusted instruction; also the rank query).
    pub question: String,
    /// The client's lexical search text, for the provider's server search.
    pub query: Option<String>,
    /// The client's local full-text hits of that account, best first (at most [`MAX_CANDIDATES`]).
    pub local: Vec<MessageId>,
    /// The client's statement that its local index answered the search for the whole mailbox.
    pub local_complete: bool,
    /// Output language (BCP 47).
    pub target_language: Option<String>,
    /// Manual model, or the auto router.
    pub model: Option<String>,
    /// The user's permission to switch provider or model after a failure.
    pub allow_provider_switch: bool,
    /// Output limit (tokens).
    pub max_output_tokens: Option<u32>,
}

impl std::fmt::Debug for AiSearchRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AiSearchRequest")
            .field("account", &self.account)
            .field("local", &self.local)
            .field("local_complete", &self.local_complete)
            .field("query", &self.query.is_some())
            .field("model", &self.model)
            .finish_non_exhaustive()
    }
}

/// One candidate of the answer, best first. Transient.
#[derive(Clone, PartialEq)]
pub struct AiSearchItem {
    /// The message.
    pub message: MessageId,
    /// Which lexical search found it.
    pub origin: Origin,
    /// Transient relevance (`None` when not reranked).
    pub score: Option<f32>,
    /// What the provider search showed of it (provider-found messages only; never stored).
    pub hit: Option<SearchHit>,
}

impl std::fmt::Debug for AiSearchItem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AiSearchItem")
            .field("message", &self.message)
            .field("origin", &self.origin)
            .field("score", &self.score)
            .finish_non_exhaustive()
    }
}

/// What one AI search covered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SearchedScope {
    /// The one account.
    pub account: MailboxAccountId,
    /// Local candidates the client sent.
    pub local_candidates: usize,
    /// The client's local index answered the whole mailbox (its statement).
    pub local_complete: bool,
    /// The provider's server search ran.
    pub provider_searched: bool,
    /// It covered everything asked for.
    pub provider_complete: bool,
    /// Candidates considered (after merge and cap, readable).
    pub candidates: usize,
    /// Candidates the answer was built from.
    pub answered_from: usize,
    /// The candidates were reranked by the answering model.
    pub reranked: bool,
}

/// A served AI search.
#[derive(Clone, Debug)]
pub struct AiSearchOutcome {
    /// The answer (absent when no candidate was found).
    pub answer: Option<AiOutcome>,
    /// Candidates best first.
    pub results: Vec<AiSearchItem>,
    /// What was searched.
    pub scope: SearchedScope,
    /// Completeness indicator.
    pub coverage: Coverage,
}

fn validate(r: &AiSearchRequest) -> Result<Option<ModelId>, ServiceError> {
    let bad = ServiceError::BadRequest;
    let question = r.question.trim();
    if question.is_empty() {
        return Err(bad("question is required"));
    }
    if r.question.chars().count() > MAX_INSTRUCTION_CHARS {
        return Err(bad("question is too long"));
    }
    if r.local.len() > MAX_CANDIDATES {
        return Err(bad("at most 20 local_message_ids"));
    }
    let mut seen = std::collections::BTreeSet::new();
    if !r.local.iter().all(|m| seen.insert(*m)) {
        return Err(bad("local_message_ids repeat"));
    }
    if let Some(q) = r.query.as_deref()
        && (q.chars().count() > MAX_TERM_CHARS || q.chars().any(char::is_control))
    {
        return Err(bad("query must be at most 256 printable characters"));
    }
    if r.target_language
        .as_deref()
        .is_some_and(|t| !is_language_tag(t))
    {
        return Err(bad("target_language must be a BCP 47 tag"));
    }
    if r.max_output_tokens
        .is_some_and(|n| n == 0 || n > ai_gateway::lifecycle::MAX_OUTPUT_TOKENS)
    {
        return Err(bad("max_output_tokens is out of range"));
    }
    r.model
        .as_deref()
        .map(|m| ModelId::parse(m).map_err(|_| bad("model_id is not a model ID")))
        .transpose()
}

impl Service {
    /// `POST /v1/ai/search` (module docs). `key` is the request's Idempotency-Key.
    pub async fn ai_search(
        &self,
        caller: &Caller,
        key: &str,
        request: &AiSearchRequest,
    ) -> Result<AiSearchOutcome, ServiceError> {
        let model = validate(request)?;
        // P14.14: a search reads its candidates' text, so an agent needs a body scope besides `ai:invoke`.
        crate::agents::require_agent_scopes(&[tenancy::scopes::BODY_SCOPE])?;
        let account = request.account;

        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        require_read(&mut auth, account).await?;
        if !request.local.is_empty() {
            let ids: Vec<String> = request.local.iter().map(ToString::to_string).collect();
            let live: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM messages
                  WHERE id = ANY($1::uuid[]) AND mailbox_account_id = $2::uuid AND deleted_at IS NULL",
            )
            .bind(&ids)
            .bind(account.to_string())
            .fetch_one(&mut *auth.tx)
            .await?;
            if usize::try_from(live).ok() != Some(ids.len()) {
                return Err(ServiceError::NotFound);
            }
        }
        let organization = auth.context.organization;
        let user = auth.context.user;
        let consented = ai_consent_granted(&mut auth.tx, organization, user).await?;
        self.charge(&auth, Some(account))?;
        let policy = organization_ai_policy(&mut auth.tx, organization).await?;
        drop(auth);
        let revision = crate::ai_requests::policy_version(policy.refs());

        let result = if consented {
            self.run_search(caller, key, request, model, policy, organization, user)
                .await
        } else {
            Err(ServiceError::ConsentRequired)
        };
        let outcome = match &result {
            Ok(_) => AuditOutcome::Succeeded,
            Err(
                ServiceError::AiUnavailable(_)
                | ServiceError::ConsentRequired
                | ServiceError::InsufficientCredits
                | ServiceError::NeedsPermission,
            ) => AuditOutcome::Denied,
            Err(_) => AuditOutcome::Failed,
        };
        self.observability.record_ai_result("ai.search", &result);
        let mut tx = tenancy::scoped(&self.pool, organization, Some(caller.user)).await?;
        let mut event = AuditEvent::new(
            organization,
            crate::agents::audit_actor(caller.user),
            AUDIT_ACTION,
            outcome,
            now_ms(),
        );
        event.target = Some(("mailbox_account", account.uuid()));
        event.policy_version = revision;
        audit::record(&mut tx, &event)
            .await
            .map_err(|_| ServiceError::Internal("audit"))?;
        tx.commit().await?;
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_search(
        &self,
        caller: &Caller,
        key: &str,
        request: &AiSearchRequest,
        model: Option<ModelId>,
        policy: ai_gateway::AiPolicy,
        organization: OrganizationId,
        user: UserId,
    ) -> Result<AiSearchOutcome, ServiceError> {
        // AI off or not configured: refused before any mail is searched or fetched.
        if policy.organization_denial().is_some() {
            return Err(ServiceError::AiUnavailable(
                "AI is off for this organization",
            ));
        }
        let Some(config) = self.ai.clone() else {
            return Err(ServiceError::AiUnavailable("AI is not configured"));
        };
        let account = request.account;
        let sources = config.access.sources(organization, user).await?;
        // With BYOK configured, a BYOK model needs the caller's stored key for its provider (as in `route_ai`).
        let byok_keys = self.byok_providers(organization, user).await?;

        // Step 2: the provider's server search completes what the device's index could not answer.
        let query = request
            .query
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty());
        let mut provider_hits: Vec<SearchHit> = Vec::new();
        let mut provider_searched = false;
        let mut provider_complete = false;
        if let Some(q) = query
            && !request.local_complete
        {
            match self
                .search(
                    caller,
                    &SearchRequest {
                        accounts: vec![account],
                        text: Some(q.to_owned()),
                        limit: Some(MAX_CANDIDATES as u32),
                        ..SearchRequest::default()
                    },
                )
                .await
            {
                Ok(r) => {
                    provider_searched = true;
                    provider_complete = r.complete;
                    provider_hits = r.hits;
                }
                // No server search configured or the provider failed: reported as a gap, not an error.
                Err(ServiceError::Unavailable) => {}
                Err(e) => return Err(e),
            }
        }
        let local: Vec<String> = request.local.iter().map(ToString::to_string).collect();
        let provider: Vec<String> = provider_hits
            .iter()
            .map(|h| h.message.to_string())
            .collect();
        let merged = gateway::merge_candidates(&local, &provider, MAX_CANDIDATES);

        // Step 3: each candidate's context; one that cannot be read is left out and reported.
        let mut candidates = Vec::new();
        let mut languages = Vec::new();
        let mut unreadable = 0usize;
        for c in &merged.candidates {
            let message: MessageId =
                c.id.parse()
                    .map_err(|_| ServiceError::Internal("message_id"))?;
            match self
                .context_of(
                    caller,
                    account,
                    message,
                    &ContextRequest {
                        representation: Representation::RelevantText,
                        max_tokens: Some(CANDIDATE_TOKENS),
                        max_raw_bytes: None,
                    },
                )
                .await
            {
                Ok(ctx) => {
                    if let Some(l) = ctx.language
                        && !languages.contains(&l)
                    {
                        languages.push(l);
                    }
                    candidates.push(SearchCandidate {
                        candidate: c.clone(),
                        text: ctx.content,
                    });
                }
                Err(
                    ServiceError::NotFound | ServiceError::Unavailable | ServiceError::TooLarge,
                ) => {
                    unreadable += 1;
                }
                Err(e) => return Err(e),
            }
        }
        let coverage = gateway::coverage(&ScopeFacts {
            local_complete: request.local_complete,
            provider_searched,
            provider_complete,
            cut: merged.cut,
            unreadable,
        });
        let mut scope = SearchedScope {
            account,
            local_candidates: request.local.len(),
            local_complete: request.local_complete,
            provider_searched,
            provider_complete,
            candidates: candidates.len(),
            answered_from: 0,
            reranked: false,
        };
        let item = |id: &str, origin: Origin, score: Option<f32>| {
            let message: MessageId = id
                .parse()
                .map_err(|_| ServiceError::Internal("message_id"))?;
            Ok::<_, ServiceError>(AiSearchItem {
                message,
                origin,
                score,
                hit: provider_hits.iter().find(|h| h.message == message).cloned(),
            })
        };
        if candidates.is_empty() {
            return Ok(AiSearchOutcome {
                answer: None,
                results: Vec::new(),
                scope,
                coverage,
            });
        }

        // Step 4: rerank and answer.
        if let Some(t) = &request.target_language
            && !languages.contains(t)
        {
            languages.push(t.clone());
        }
        let run = SearchRun {
            request: AiRequest {
                organization: organization.to_string(),
                key: key.to_owned(),
                task: TaskType::Search,
                selection: model.map_or(Selection::Auto, Selection::Manual),
                languages,
                sources,
                byok_keys,
                prompt: Prompt {
                    instructions: task_instructions(
                        TaskType::Search,
                        Some(request.question.trim()),
                        request.target_language.as_deref(),
                    ),
                    content: Vec::new(),
                    max_output_tokens: request
                        .max_output_tokens
                        .unwrap_or(DEFAULT_MAX_OUTPUT_TOKENS),
                },
                schema: None,
                permission: if request.allow_provider_switch {
                    SwitchPermission::Granted
                } else {
                    SwitchPermission::NotGranted
                },
                timeout: config.timeout,
            },
            question: request.question.trim().to_owned(),
            candidates,
        };
        let registry = self
            .models
            .clone()
            .unwrap_or_else(|| Arc::new(ModelRegistry::new()));
        // The run outlives a dropped request: dropping `alive` cancels it, and it still settles.
        let (alive, gone) = tokio::sync::oneshot::channel::<()>();
        // P17.15: every managed reservation passes the cost kill switch first; captures are counted.
        let ledger = crate::observability::GuardedLedger::new(
            config.ledger.clone(),
            self.observability.clone(),
        );
        let task = tokio::spawn(async move {
            let cancel = async move {
                let _ = gone.await;
            };
            gateway::run(&registry, &policy, &ledger, &run, cancel).await
        });
        let joined = task.await;
        drop(alive);
        let out = joined
            .map_err(|_| ServiceError::Internal("ai_task"))?
            .map_err(lifecycle_error)?;
        scope.answered_from = out.answer.sources.len();
        scope.reranked = out.reranked;
        let results = out
            .ranked
            .iter()
            .map(|r| item(&r.id, r.origin, r.score))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(AiSearchOutcome {
            answer: Some(out.answer),
            results,
            scope,
            coverage,
        })
    }
}
