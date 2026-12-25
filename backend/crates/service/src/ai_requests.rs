// SPDX-License-Identifier: AGPL-3.0-only
//! `POST /v1/ai/requests` (P13.05; blueprint §11.4, docs/architecture/ai-gateway.md#request-lifecycle-and-credits).
//!
//! Step 1 of the lifecycle runs here, in the shared service layer (I-11): organization, explicit authorization
//! `MailboxRead`, a live grant on the account (any scope reads), every named message live under that account (else
//! `not_found`; one account per request, never a cross-account context), the user's AI consent (purpose
//! [`AI_CONSENT_PURPOSE`], newest record wins, default not granted → `consent_required`), the quota, and the
//! organization AI policy (AI off → `ai_unavailable` before any mail is fetched). The sources the caller may use
//! come from [`AiAccess`] (managed: an AI plan entitlement, P15.01; BYOK: a stored key, P13.04); without them no model
//! is eligible. Step 2 builds the canonical `relevant_text` context of each message through
//! [`Service::message_context`] (transient fetch). Steps 3–6 are [`ai_gateway::lifecycle::run`]: route, reserve on
//! the [`CreditLedger`] (managed only), invoke with the deadline, schema check, injection output policy (P13.08,
//! [`ai_gateway::guard`]; a refused candidate answers like an unusable output), settle/release.
//!
//! The gateway run is spawned: when the client goes away the run is cancelled, yet still settles its reservation.
//! One audit record per request (`ai.request`: actor, account, outcome, highest policy revision) — never prompt,
//! content or output. Nothing of the request, the context or the output is stored, logged or cached (I-06).

use std::sync::Arc;
use std::time::Duration;

use ai_gateway::lifecycle::{self, AiRequest, LifecycleError};
use ai_gateway::{
    BoxFuture, ModelId, ModelRegistry, ModelSource, OutputSchema, Prompt, ProviderError,
    RouteError, Selection, SwitchPermission, TaskType, UntrustedPart,
};
use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use sqlx::PgConnection;
use storage::audit::{self, AuditEvent, AuditOutcome};
use tenancy::authz::Permission;

pub use ai_gateway::lifecycle::{
    AiOutcome, AiOutput, CreditLedger, Credits, LedgerError, MemoryLedger,
};
pub use ai_gateway::{FinishReason, RouteMode};

use crate::context::{ContextRequest, Representation};
use crate::models::organization_ai_policy;
use crate::{Caller, Service, ServiceError, new_id, now_ms, require_read};

/// Consent purpose (`consent_records.purpose`) for sending mail content to an AI model. Default: not granted.
pub const AI_CONSENT_PURPOSE: &str = "ai_processing";
/// Version of the AI consent text recorded with each choice.
pub const AI_CONSENT_VERSION: &str = "ai-processing/1";
/// Audit action of granting AI processing consent (P13.06).
pub const AUDIT_CONSENT_GRANT: &str = "ai.consent.grant";
/// Audit action of withdrawing AI processing consent (P13.06).
pub const AUDIT_CONSENT_WITHDRAW: &str = "ai.consent.withdraw";
/// Audit action of one AI request.
pub const AUDIT_ACTION: &str = "ai.request";
/// Most messages in one request.
pub const MAX_MESSAGES: usize = 20;
/// Longest user instruction, in characters.
pub const MAX_INSTRUCTION_CHARS: usize = 2000;
/// Longest draft text, in characters.
pub const MAX_DRAFT_CHARS: usize = 65536;
/// Output limit when the request names none.
pub const DEFAULT_MAX_OUTPUT_TOKENS: u32 = 1024;
/// Context budget of one request (estimated tokens), shared by its messages.
pub const CONTEXT_BUDGET_TOKENS: u32 = 32000;
/// Default deadline of one provider call.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);

/// Which model sources a caller may use: managed with an AI plan entitlement (P15.01), BYOK with a stored key
/// (P13.04). The answer is a server-side fact; a client claim never grants a source.
pub trait AiAccess: Send + Sync {
    /// The sources `user` may use in `organization`.
    fn sources<'a>(
        &'a self,
        organization: OrganizationId,
        user: UserId,
    ) -> BoxFuture<'a, Result<Vec<ModelSource>, ServiceError>>;
}

/// The same sources for every caller (an operator decision, e.g. a self-hosted instance with everything
/// unlocked; tests).
#[derive(Clone, Debug)]
pub struct FixedAccess(pub Vec<ModelSource>);

impl AiAccess for FixedAccess {
    fn sources<'a>(
        &'a self,
        _: OrganizationId,
        _: UserId,
    ) -> BoxFuture<'a, Result<Vec<ModelSource>, ServiceError>> {
        Box::pin(async move { Ok(self.0.clone()) })
    }
}

/// The AI request configuration of one API process.
#[derive(Clone)]
pub struct AiConfig {
    /// The credit ledger managed calls reserve from.
    pub ledger: Arc<dyn CreditLedger>,
    /// The sources each caller may use.
    pub access: Arc<dyn AiAccess>,
    /// Deadline of one provider call.
    pub timeout: Duration,
}

impl std::fmt::Debug for AiConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AiConfig")
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

/// One AI request as the API received it.
#[derive(Clone)]
pub struct AiTaskRequest {
    /// The feature.
    pub task: TaskType,
    /// The account the content belongs to.
    pub account: MailboxAccountId,
    /// Messages of that account, in prompt order.
    pub messages: Vec<MessageId>,
    /// The user's draft (untrusted content, source `draft`).
    pub draft_text: Option<String>,
    /// The user's own request (trusted instruction).
    pub instruction: Option<String>,
    /// Output language (BCP 47).
    pub target_language: Option<String>,
    /// Manual model, or the auto router.
    pub model: Option<String>,
    /// The user's permission to switch provider or model after a failure.
    pub allow_provider_switch: bool,
    /// Output limit (tokens).
    pub max_output_tokens: Option<u32>,
    /// Output schema as JSON text.
    pub output_schema: Option<String>,
}

impl std::fmt::Debug for AiTaskRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AiTaskRequest")
            .field("task", &self.task)
            .field("account", &self.account)
            .field("messages", &self.messages)
            .field("model", &self.model)
            .finish_non_exhaustive()
    }
}

/// A member's AI processing choice and the version of the consent text it refers to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AiConsent {
    /// The newest record grants (none = not granted).
    pub granted: bool,
    /// [`AI_CONSENT_VERSION`].
    pub version: &'static str,
}

/// The audit `policy_version` of an evaluated organization AI policy: the highest revision among the policies it
/// used, none without one. Taken from the evaluation itself, so a request the policy denies names it too.
pub(crate) fn policy_version(refs: &[ai_gateway::PolicyRef]) -> Option<u64> {
    refs.iter()
        .map(|p| p.revision)
        .max()
        .and_then(|r| u64::try_from(r).ok())
        .filter(|r| *r > 0)
}

/// Records `user`'s AI processing choice (append-only consent record; the newest one counts).
pub async fn record_ai_consent(
    conn: &mut PgConnection,
    organization: OrganizationId,
    user: UserId,
    granted: bool,
) -> Result<(), ServiceError> {
    let id = new_id()?;
    sqlx::query(
        "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6)",
    )
    .bind(id.to_string())
    .bind(organization.to_string())
    .bind(user.to_string())
    .bind(AI_CONSENT_PURPOSE)
    .bind(AI_CONSENT_VERSION)
    .bind(if granted { "granted" } else { "withdrawn" })
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Whether `user`'s newest AI consent record in the organization is `granted` (none = not granted).
pub async fn ai_consent_granted(
    conn: &mut PgConnection,
    organization: OrganizationId,
    user: UserId,
) -> Result<bool, ServiceError> {
    let status: Option<String> = sqlx::query_scalar(
        "SELECT status FROM consent_records
          WHERE organization_id = $1::uuid AND user_id = $2::uuid AND purpose = $3
          ORDER BY recorded_at DESC, id DESC LIMIT 1",
    )
    .bind(organization.to_string())
    .bind(user.to_string())
    .bind(AI_CONSENT_PURPOSE)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(status.as_deref() == Some("granted"))
}

pub(crate) fn is_language_tag(s: &str) -> bool {
    (2..=35).contains(&s.len())
        && s.split('-')
            .all(|p| (1..=8).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// Checks the request on its own (400 before anything is read).
fn validate(r: &AiTaskRequest) -> Result<(Option<ModelId>, Option<OutputSchema>), ServiceError> {
    let bad = ServiceError::BadRequest;
    if r.messages.len() > MAX_MESSAGES {
        return Err(bad("at most 20 message_ids"));
    }
    let mut seen = std::collections::BTreeSet::new();
    if !r.messages.iter().all(|m| seen.insert(*m)) {
        return Err(bad("message_ids repeat"));
    }
    let chars = |s: &Option<String>| s.as_deref().map_or(0, |t| t.chars().count());
    if chars(&r.instruction) > MAX_INSTRUCTION_CHARS {
        return Err(bad("instruction is too long"));
    }
    if chars(&r.draft_text) > MAX_DRAFT_CHARS {
        return Err(bad("draft_text is too long"));
    }
    if r.target_language
        .as_deref()
        .is_some_and(|t| !is_language_tag(t))
    {
        return Err(bad("target_language must be a BCP 47 tag"));
    }
    let has = |s: &Option<String>| s.as_deref().is_some_and(|t| !t.trim().is_empty());
    let content = !r.messages.is_empty() || has(&r.draft_text);
    let ok = match r.task {
        TaskType::Compose => has(&r.instruction) || has(&r.draft_text),
        TaskType::Search => return Err(bad("AI search is not served here")),
        _ => content,
    };
    if !ok {
        return Err(bad("the task needs content"));
    }
    if r.max_output_tokens
        .is_some_and(|n| n == 0 || n > lifecycle::MAX_OUTPUT_TOKENS)
    {
        return Err(bad("max_output_tokens is out of range"));
    }
    let model = r
        .model
        .as_deref()
        .map(|m| ModelId::parse(m).map_err(|_| bad("model_id is not a model ID")))
        .transpose()?;
    let schema = r
        .output_schema
        .as_deref()
        .map(|text| {
            let schema: serde_json::Value =
                serde_json::from_str(text).map_err(|_| bad("output_schema is not JSON"))?;
            ai_gateway::schema::check_schema(&schema)
                .map_err(|_| bad("output_schema is outside the supported subset"))?;
            Ok::<_, ServiceError>(OutputSchema {
                name: r.task_name().to_owned(),
                schema,
            })
        })
        .transpose()?;
    Ok((model, schema))
}

impl AiTaskRequest {
    fn task_name(&self) -> &'static str {
        match self.task {
            TaskType::Summary => "summary",
            TaskType::ReplyDraft => "reply_draft",
            TaskType::Compose => "compose",
            TaskType::Translate => "translate",
            TaskType::Search => "search",
        }
    }
}

pub(crate) fn lifecycle_error(e: LifecycleError) -> ServiceError {
    match e {
        LifecycleError::InvalidRequest(m) => ServiceError::BadRequest(m),
        LifecycleError::Route(RouteError::Policy(_)) => {
            ServiceError::AiUnavailable("AI is off for this organization")
        }
        LifecycleError::Route(RouteError::NoEligibleModel) => {
            ServiceError::AiUnavailable("No model can serve this request")
        }
        LifecycleError::Route(RouteError::Manual(_)) => {
            ServiceError::AiUnavailable("The chosen model cannot serve this request")
        }
        LifecycleError::Provider(ProviderError::Refused) => {
            ServiceError::AiUnavailable("The model refused the request")
        }
        LifecycleError::InsufficientCredits => ServiceError::InsufficientCredits,
        LifecycleError::Duplicate => ServiceError::Conflict,
        LifecycleError::Halted => ServiceError::AiUnavailable(crate::observability::HALTED_MESSAGE),
        LifecycleError::NeedsPermission { .. } => ServiceError::NeedsPermission,
        LifecycleError::LedgerUnavailable
        | LifecycleError::Provider(_)
        | LifecycleError::InvalidOutput
        | LifecycleError::OutputRefused(_)
        | LifecycleError::Timeout
        | LifecycleError::Cancelled => ServiceError::Unavailable,
    }
}

impl Service {
    /// The caller's own AI processing choice in the caller's organization (P13.06, `GET /v1/ai/consent`):
    /// authorization `MailboxRead` (every role), quota, then the newest record. Works with AI switched off.
    pub async fn ai_consent(&self, caller: &Caller) -> Result<AiConsent, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let granted =
            ai_consent_granted(&mut auth.tx, auth.context.organization, auth.context.user).await?;
        auth.tx.commit().await?;
        Ok(AiConsent {
            granted,
            version: AI_CONSENT_VERSION,
        })
    }

    /// Records the caller's own AI processing choice (P13.06, `PUT /v1/ai/consent`): authorization `MailboxRead`,
    /// quota, an append-only consent record bound to [`AI_CONSENT_VERSION`] and one audit record
    /// (`ai.consent.grant` / `ai.consent.withdraw`), in one transaction. Only the caller's own choice; withdrawing is
    /// always allowed, also with AI off.
    pub async fn set_ai_consent(
        &self,
        caller: &Caller,
        granted: bool,
    ) -> Result<AiConsent, ServiceError> {
        // P14.02: consent is the member's own act; an agent never records it, whatever its scopes.
        if crate::agents::current_agent().is_some() {
            return Err(ServiceError::ScopeRequired);
        }
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let organization = auth.context.organization;
        let user = auth.context.user;
        record_ai_consent(&mut auth.tx, organization, user, granted).await?;
        let event = AuditEvent::new(
            organization,
            crate::agents::audit_actor(user),
            if granted {
                AUDIT_CONSENT_GRANT
            } else {
                AUDIT_CONSENT_WITHDRAW
            },
            AuditOutcome::Succeeded,
            now_ms(),
        );
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(|_| ServiceError::Internal("audit"))?;
        auth.tx.commit().await?;
        Ok(AiConsent {
            granted,
            version: AI_CONSENT_VERSION,
        })
    }

    /// Serves AI requests with `config` (without it every request is `ai_unavailable`).
    pub fn with_ai(mut self, config: AiConfig) -> Self {
        self.ai = Some(Arc::new(config));
        self
    }

    /// Whether this instance offers AI (the `ai` flag, ADR-0030): AI requests are configured and at least one registered
    /// model has its provider here; a model for the member's own key also needs the key store. Configuration only: no
    /// provider is called.
    pub fn offers_ai(&self) -> bool {
        self.ai.is_some()
            && self.models.as_ref().is_some_and(|registry| {
                registry.listing().models.iter().any(|m| {
                    m.available && (m.entry.source != ModelSource::Byok || self.byok.is_some())
                })
            })
    }

    /// `POST /v1/ai/requests` (module docs). `key` is the request's Idempotency-Key.
    pub async fn ai_request(
        &self,
        caller: &Caller,
        key: &str,
        request: &AiTaskRequest,
    ) -> Result<AiOutcome, ServiceError> {
        let (model, schema) = validate(request)?;
        // P14.14: an agent's request that reads mail needs a body scope besides `ai:invoke`; its own draft text
        // reads none.
        if !request.messages.is_empty() {
            crate::agents::require_agent_scopes(&[tenancy::scopes::BODY_SCOPE])?;
        }
        let account = request.account;

        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        require_read(&mut auth, account).await?;
        if !request.messages.is_empty() {
            let ids: Vec<String> = request.messages.iter().map(ToString::to_string).collect();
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
        let revision = policy_version(policy.refs());

        let result = if consented {
            self.run_ai(
                caller,
                key,
                request,
                model,
                schema,
                organization,
                user,
                policy,
            )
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
        self.observability.record_ai_result("ai.request", &result);
        self.audit_ai(organization, caller, account, outcome, revision)
            .await?;
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_ai(
        &self,
        caller: &Caller,
        key: &str,
        request: &AiTaskRequest,
        model: Option<ModelId>,
        schema: Option<OutputSchema>,
        organization: OrganizationId,
        user: UserId,
        policy: ai_gateway::AiPolicy,
    ) -> Result<AiOutcome, ServiceError> {
        // AI off: refused before any mail is fetched.
        if policy.organization_denial().is_some() {
            return Err(ServiceError::AiUnavailable(
                "AI is off for this organization",
            ));
        }
        let Some(config) = self.ai.clone() else {
            return Err(ServiceError::AiUnavailable("AI is not configured"));
        };
        let sources = config.access.sources(organization, user).await?;
        // With BYOK configured, a BYOK model needs the caller's stored key for its provider (as in `route_ai`).
        let byok_keys = self.byok_providers(organization, user).await?;

        // Step 2: the canonical context of each message, within one shared budget.
        let per_message =
            CONTEXT_BUDGET_TOKENS / u32::try_from(request.messages.len().max(1)).unwrap_or(1);
        let mut content = Vec::new();
        let mut languages = Vec::new();
        for m in &request.messages {
            let c = self
                .context_of(
                    caller,
                    request.account,
                    *m,
                    &ContextRequest {
                        representation: Representation::RelevantText,
                        max_tokens: Some(per_message.max(1)),
                        max_raw_bytes: None,
                    },
                )
                .await?;
            if let Some(l) = c.language
                && !languages.contains(&l)
            {
                languages.push(l);
            }
            content.push(UntrustedPart {
                source: c.message_id,
                text: c.content,
            });
        }
        if let Some(d) = request
            .draft_text
            .as_deref()
            .filter(|d| !d.trim().is_empty())
        {
            content.push(UntrustedPart {
                source: "draft".to_owned(),
                text: d.to_owned(),
            });
        }
        if let Some(t) = &request.target_language
            && !languages.contains(t)
        {
            languages.push(t.clone());
        }

        let gateway_request = AiRequest {
            organization: organization.to_string(),
            key: key.to_owned(),
            task: request.task,
            selection: model.map_or(Selection::Auto, Selection::Manual),
            languages,
            sources,
            byok_keys,
            prompt: Prompt {
                instructions: lifecycle::task_instructions(
                    request.task,
                    request.instruction.as_deref(),
                    request.target_language.as_deref(),
                ),
                content,
                max_output_tokens: request
                    .max_output_tokens
                    .unwrap_or(DEFAULT_MAX_OUTPUT_TOKENS),
            },
            schema,
            permission: if request.allow_provider_switch {
                SwitchPermission::Granted
            } else {
                SwitchPermission::NotGranted
            },
            timeout: config.timeout,
        };
        let registry = self
            .models
            .clone()
            .unwrap_or_else(|| Arc::new(ModelRegistry::new()));
        // The run outlives a dropped request: dropping `_alive` cancels it, and it still settles.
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
            lifecycle::run(&registry, &policy, &ledger, &gateway_request, cancel, None).await
        });
        let joined = task.await;
        drop(alive);
        joined
            .map_err(|_| ServiceError::Internal("ai_task"))?
            .map_err(lifecycle_error)
    }

    async fn audit_ai(
        &self,
        organization: OrganizationId,
        caller: &Caller,
        account: MailboxAccountId,
        outcome: AuditOutcome,
        policy_version: Option<u64>,
    ) -> Result<(), ServiceError> {
        let mut tx = tenancy::scoped(&self.pool, organization, Some(caller.user)).await?;
        let mut event = AuditEvent::new(
            organization,
            crate::agents::audit_actor(caller.user),
            AUDIT_ACTION,
            outcome,
            now_ms(),
        );
        event.target = Some(("mailbox_account", account.uuid()));
        event.policy_version = policy_version;
        audit::record(&mut tx, &event)
            .await
            .map_err(|_| ServiceError::Internal("audit"))?;
        tx.commit().await?;
        Ok(())
    }
}
