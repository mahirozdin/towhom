// SPDX-License-Identifier: AGPL-3.0-only
//! `service`: the application service layer shared by the first-party UI, REST and MCP (P5.13; ADR-0011, I-11).
//!
//! The façades (`server-api` for REST, `agent-api` for REST/MCP) hold no data or mail access of their own
//! (`arch:check` ARCH-FACADE); every operation they expose is one method of [`Service`]. Each method runs the same
//! steps in the same order, so no surface can skip one:
//!
//! 1. **organization** — the request's organization ([`Caller::organization`], else the caller's personal
//!    organization; one code path, D-23);
//! 2. **authorization** — [`tenancy::authz::authorize`]: an active membership whose role allows the permission,
//!    in a transaction scoped to the organization (row-level security, I-09);
//! 3. **account grant** — mailbox work needs a live grant on the account for the member (directly or through a
//!    team): any scope to read, `manage` to change state. No grant answers `404` exactly like an unknown or
//!    foreign account; a read-only grantee asking to change state gets `403 scope_required`;
//! 4. **quota** — [`billing::quota::Quota::check`] for the organization, the user and (for mailbox work) the
//!    account, only after 2–3 passed, so nobody can spend another tenant's budget; refusal is `429 rate_limited`
//!    with `Retry-After`;
//! 5. the work itself, in that transaction.
//!
//! Modules: [`sync`] (snapshot and change feed), [`actions`] (idempotent actions and operations), [`accounts`]
//! (connect and disconnect, P8.04), [`mailbox_oauth`] (mailbox OAuth authorize and provider callback over
//! `auth::mailbox_oauth`, P8.13), [`streams`] (body and attachment streams through short-lived grants over
//! `provider_sync::stream`, P8.15), [`drafts`] (draft create/edit, send, scheduled send and cancel over
//! `provider_sync::send`, P8.16), [`search`] (provider search completing the client's local search, P8.21),
//! [`backfill`] (history backfill plan, progress, pause/resume/cancel, P8.23), [`overrides`] (VIP, never
//! important, Screener and corrections applied at once to the caller's priorities, P10.01), [`smart_boxes`] (custom
//! smart boxes: draft, preview with coverage and clarification, confirm, versioned score cache, P10.04),
//! [`signin`] (product sign-in: authorize, identity-provider callback and token endpoint over `auth`, P6.11), [`push`]
//! (push subscriptions, preview consent and opaque wake-up delivery, P10.08), [`models`] (the AI gateway's model
//! registry, P13.02), [`entitlements`] (the organization's plan from the config-driven matrix, P15.01), [`sessions`]
//! (the caller's own sessions listed and revoked over `auth::session`, P12.07), [`agents`] (agent grants, audience-bound
//! agent tokens, scopes and per-agent limits applied to every call an agent makes, P14.02), [`approvals`] (the approval
//! queue: agent send requests bound to the exact draft payload, first-party exact preview and decision, single-use
//! redemption by the agent's send, P14.03), [`webhooks`] (webhook endpoints with validation challenge, derived and
//! rotatable signing secrets, the event outbox, scope-re-checked signed delivery with retries, dead letter, log and
//! replay, P14.05; transport through the SSRF guard in [`webhook_http`]), [`automations`] (draft-only automation
//! policies: strict definition with the §12.3 guardrails, revision, expiry, pause, kill switch and a dry run of the
//! deterministic validator, P14.10), [`privacy`] (account export and the step-up account deletion request, P12.11),
//! [`organizations`] (company organizations, teams, mailbox grants and policies, P14.25).
//! Responses carry IDs, codes, flags, times and counts — never a body, subject or address (I-06, I-15) — except the
//! transient content a granted reader asks for (stream bodies, search hits' sender and subject). Errors are
//! [`ServiceError`]: codes of the contract's `ErrorCode`, never an internal message.

pub mod abuse;
pub mod accounts;
pub mod actions;
pub mod agents;
pub mod ai_requests;
pub mod ai_search;
pub mod aliases;
pub mod approvals;
pub mod automations;
pub mod backfill;
pub mod byok;
pub mod context;
pub mod credits;
pub mod discovery;
pub mod draft_parts;
pub mod drafts;
pub mod entitlements;
pub mod envelopes;
pub mod folder_operations;
#[cfg(feature = "harness")]
pub mod harness;
pub mod mail_read;
pub mod mailbox_oauth;
pub mod mcp_oauth;
pub mod memberships;
pub mod models;
pub mod observability;
pub mod organizations;
pub mod overrides;
pub mod privacy;
pub mod push;
pub mod reminders;
pub mod remote;
pub mod remote_http;
pub mod search;
pub mod sessions;
pub mod signin;
pub mod smart_boxes;
pub mod streams;
pub mod sync;
pub mod user_folders;
pub mod webhook_http;
pub mod webhooks;
pub mod webpush;

use std::sync::Arc;

use billing::quota::{Quota, Subject};
use domain::error::ApiErrorCode;
use domain::id::{MailboxAccountId, MembershipId, OrganizationId, UserId, Uuid};
use events::cursor::CursorKeyring;
use events::live::{LiveHub, LiveSession, PgFeedAccess};
use sqlx::postgres::PgPool;
use tenancy::authz::{Authorized, AuthzError, ExplicitCheck, Permission};

pub use billing::quota::{Limit, QuotaConfig};

/// A refused or failed service call. Every variant is one contract `ErrorCode`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ServiceError {
    /// A malformed parameter or body (400); the detail is a static, content-free description.
    BadRequest(&'static str),
    /// No valid product token (401).
    Unauthorized,
    /// An active member without the permission, or an account grant without the needed scope (403).
    ScopeRequired,
    /// Not visible to the caller: unknown, foreign or ungranted (404). Existence is never revealed.
    NotFound,
    /// Idempotency key reused with a different payload (409).
    Conflict,
    /// The change-feed cursor is not valid for this account any more: take a snapshot (410).
    CursorExpired,
    /// A quota is exhausted (429).
    RateLimited {
        /// Seconds until it resets (`Retry-After`).
        retry_after_s: u64,
    },
    /// The call could not run (500); the detail is a machine code, never a database message.
    Internal(&'static str),
    /// A high-risk operation needs a recent authentication (401 `step_up_required`).
    StepUpRequired,
    /// The user ended the session whose refresh token was presented (401 `session_revoked`, token endpoint only).
    SessionRevoked,
    /// The mailbox address is already connected for this protocol in the organization (409).
    AlreadyConnected,
    /// The account signs in with OAuth: its credential is renewed by an authorization (409 `conflict`, P20.13).
    SignsInWithOAuth,
    /// The account's credential was not refused; only a refused one can be replaced (409 `conflict`, P20.13).
    CredentialNotRefused,
    /// A backend dependency this call needs is not configured or not reachable (503).
    Unavailable,
    /// The message or attachment is over the stream size limit (413).
    TooLarge,
    /// A stale draft revision, or an idempotency key reused with another send payload (409 `conflict`).
    DraftConflict,
    /// The draft has a live or possibly delivered send; cancel it first (409 `conflict`).
    DraftBusy,
    /// The send is already submitting or finished: too late to cancel (409 `conflict`).
    TooLate,
    /// A scheduled send of a draft that is not at the provider yet (409 `waiting_for_sync`).
    WaitingForSync,
    /// The message does not qualify for a verified one-click unsubscribe, or it is suspected spam (409 `conflict`).
    NotOffered,
    /// The account has no running or paused backfill to change (409 `conflict`).
    NoLiveBackfill,
    /// An invalid custom box definition (422 `invalid_policy`); the detail is the box error code.
    InvalidBox(&'static str),
    /// An invalid automation policy definition (422 `invalid_policy`, P14.10); the detail is the policy error code.
    InvalidPolicy(&'static str),
    /// A user folder that cannot be saved: its name, its filter or a limit (422 `invalid_policy`, P25.03); the detail is
    /// the folder error code.
    InvalidFolder(&'static str),
    /// The folder changed since the revision in `If-Match`, or the ID of a new folder was used before (409 `conflict`,
    /// P25.03); the detail is the folder error code.
    FolderConflict(&'static str),
    /// An operation on folders found nothing to work on (404 `not_found`, P25.04): its folder or all of its messages are
    /// gone. The detail is the code; it is the same for a foreign, a deleted and an unknown one.
    NothingThere(&'static str),
    /// The automation policy's state refuses the change: stale revision, revoked or expired (409 `conflict`).
    PolicyState(&'static str),
    /// AI is off, not configured, or no model can serve the request (403 `ai_unavailable`); the detail is static.
    AiUnavailable(&'static str),
    /// The user has not consented to AI processing (403 `consent_required`).
    ConsentRequired,
    /// The credit balance does not cover the reservation; nothing was sent (402 `insufficient_credits`).
    InsufficientCredits,
    /// Continuing needs the user's permission to switch provider or model (409 `needs_permission`).
    NeedsPermission,
    /// The free-tier abuse controls refuse the account: unverified or under a risk hold (403 `scope_required`,
    /// P15.08); the detail is a static message.
    AccountRestricted(&'static str),
    /// The caller owns a team organization that still has other (active or invited) members: account deletion is
    /// refused until they are removed (409 `owner_of_team`, owner decision KR44; P17.03).
    OwnerOfTeam,
}

impl ServiceError {
    /// The contract error code.
    pub fn code(&self) -> ApiErrorCode {
        match self {
            Self::BadRequest(_) => ApiErrorCode::BadRequest,
            Self::Unauthorized => ApiErrorCode::Unauthorized,
            Self::ScopeRequired => ApiErrorCode::ScopeRequired,
            Self::NotFound | Self::NothingThere(_) => ApiErrorCode::NotFound,
            Self::Conflict => ApiErrorCode::Conflict,
            Self::CursorExpired => ApiErrorCode::CursorExpired,
            Self::RateLimited { .. } => ApiErrorCode::RateLimited,
            Self::Internal(_) => ApiErrorCode::Internal,
            Self::StepUpRequired => ApiErrorCode::StepUpRequired,
            Self::SessionRevoked => ApiErrorCode::SessionRevoked,
            Self::AlreadyConnected | Self::SignsInWithOAuth | Self::CredentialNotRefused => {
                ApiErrorCode::Conflict
            }
            Self::Unavailable => ApiErrorCode::ProviderUnavailable,
            Self::TooLarge => ApiErrorCode::TooLarge,
            Self::DraftConflict | Self::DraftBusy | Self::TooLate => ApiErrorCode::Conflict,
            Self::WaitingForSync => ApiErrorCode::WaitingForSync,
            Self::NotOffered | Self::NoLiveBackfill => ApiErrorCode::Conflict,
            Self::InvalidBox(_) | Self::InvalidPolicy(_) | Self::InvalidFolder(_) => {
                ApiErrorCode::InvalidPolicy
            }
            Self::PolicyState(_) | Self::FolderConflict(_) => ApiErrorCode::Conflict,
            Self::AiUnavailable(_) => ApiErrorCode::AiUnavailable,
            Self::ConsentRequired => ApiErrorCode::ConsentRequired,
            Self::InsufficientCredits => ApiErrorCode::InsufficientCredits,
            Self::NeedsPermission => ApiErrorCode::NeedsPermission,
            Self::AccountRestricted(_) => ApiErrorCode::ScopeRequired,
            Self::OwnerOfTeam => ApiErrorCode::OwnerOfTeam,
        }
    }

    /// Whether retrying the same request may succeed.
    pub fn retryable(&self) -> bool {
        matches!(
            self,
            Self::RateLimited { .. } | Self::Internal(_) | Self::Unavailable
        )
    }

    /// A short, content-free, human-readable message for the error body.
    pub fn message(&self) -> &'static str {
        match self {
            Self::BadRequest(detail) => detail,
            Self::Unauthorized => "A valid bearer token is required",
            Self::ScopeRequired => "The caller lacks the permission for this operation",
            Self::NotFound => "Not found",
            Self::Conflict => "Idempotency key reused with a different payload",
            Self::CursorExpired => "Cursor expired; take a fresh snapshot",
            Self::RateLimited { .. } => "Try again later",
            Self::Internal(_) => "Internal error",
            Self::StepUpRequired => "Recent authentication required; re-authenticate and retry",
            Self::SessionRevoked => "This session was signed out",
            Self::AlreadyConnected => "This mailbox is already connected",
            Self::SignsInWithOAuth => {
                "This account signs in with OAuth; use POST /v1/accounts/{account_id}/oauth/authorize"
            }
            Self::CredentialNotRefused => {
                "The account does not need a new sign-in; only a refused credential can be replaced"
            }
            Self::Unavailable => "Service unavailable; try again later",
            Self::TooLarge => "The message or attachment is too large to stream",
            Self::DraftConflict => {
                "The draft changed since this revision, or the key was reused with another payload"
            }
            Self::DraftBusy => "The draft has a send in progress; cancel it first",
            Self::TooLate => "The send is already submitting or finished",
            Self::WaitingForSync => "The draft is not at the provider yet; save it first",
            Self::NotOffered => "The message does not offer a verified one-click unsubscribe",
            Self::NoLiveBackfill => "The account has no running or paused backfill",
            Self::InvalidBox(code)
            | Self::InvalidPolicy(code)
            | Self::PolicyState(code)
            | Self::InvalidFolder(code)
            | Self::FolderConflict(code)
            | Self::NothingThere(code) => code,
            Self::AiUnavailable(detail) => detail,
            Self::ConsentRequired => "AI processing needs the user's consent",
            Self::InsufficientCredits => "Not enough AI credits for this request",
            Self::NeedsPermission => {
                "Continuing needs permission to send the context to another provider or model"
            }
            Self::AccountRestricted(detail) => detail,
            Self::OwnerOfTeam => {
                "You own a team organization with other members; remove them before deleting your account"
            }
        }
    }
}

impl std::fmt::Display for ServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Internal(code) => write!(f, "internal: {code}"),
            other => f.write_str(other.code().as_str()),
        }
    }
}

impl std::error::Error for ServiceError {}

impl From<sqlx::Error> for ServiceError {
    fn from(e: sqlx::Error) -> Self {
        // P17.15: a lock timeout (55P03) or deadlock (40P01) is counted in `towhom.db.lock_waits`.
        let lock = e
            .as_database_error()
            .and_then(|d| d.code())
            .is_some_and(|c| c == "55P03" || c == "40P01");
        Self::Internal(if lock {
            observability::DB_LOCK
        } else {
            "database"
        })
    }
}

impl From<AuthzError> for ServiceError {
    fn from(e: AuthzError) -> Self {
        match e {
            AuthzError::NotFound => Self::NotFound,
            AuthzError::ScopeRequired(_) => Self::ScopeRequired,
            AuthzError::Internal(_) => Self::Internal("authorization"),
        }
    }
}

/// The authenticated caller of one request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Caller {
    /// The user behind the product token.
    pub user: UserId,
    /// The organization the request names (`X-Organization-Id`); `None` = the user's personal organization.
    pub organization: Option<OrganizationId>,
    /// The session's last identity-provider authentication (Unix seconds), for step-up checks; `None` = unknown,
    /// so every high-risk operation answers `step_up_required`.
    pub authenticated_at_s: Option<i64>,
}

/// Configuration of the service layer.
#[derive(Clone, Copy, Debug, Default)]
pub struct ServiceConfig {
    /// Request quotas (default: none; plan limits are an open item).
    pub quota: QuotaConfig,
}

/// The shared service layer of one API process.
#[derive(Clone)]
pub struct Service {
    pool: PgPool,
    keyring: Arc<CursorKeyring>,
    quota: Arc<Quota>,
    hub: Arc<LiveHub>,
    accounts: Option<Arc<accounts::AccountsConfig>>,
    sign_in: Option<Arc<signin::SignInState>>,
    mailbox_oauth: Option<Arc<mailbox_oauth::MailboxOAuthState>>,
    mcp_oauth: Option<Arc<mcp_oauth::McpOAuthState>>,
    streams: Option<Arc<streams::StreamsConfig>>,
    drafts: Option<Arc<drafts::DraftsConfig>>,
    remote: Option<Arc<remote::RemoteConfig>>,
    discovery: Option<Arc<discovery::DiscoveryConfig>>,
    search: Option<Arc<search::SearchConfig>>,
    smart_boxes: Option<Arc<smart_boxes::SmartBoxConfig>>,
    push: Option<Arc<push::PushConfig>>,
    models: Option<Arc<ai_gateway::ModelRegistry>>,
    byok: Option<Arc<byok::ByokConfig>>,
    ai: Option<Arc<ai_requests::AiConfig>>,
    webhooks: Option<Arc<webhooks::WebhookConfig>>,
    entitlements: Arc<billing::entitlements::EntitlementMatrix>,
    abuse: Arc<billing::abuse::AbuseGuard>,
    observability: Arc<observability::Observability>,
    folder_history_days: u32,
}

impl std::fmt::Debug for Service {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Service").finish_non_exhaustive()
    }
}

/// One organization the caller is an active member of.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MembershipSummary {
    /// The organization.
    pub organization: OrganizationId,
    /// `personal` or `company`.
    pub kind: tenancy::authz::OrgKind,
    /// Display name.
    pub name: String,
    /// The caller's role there.
    pub role: tenancy::authz::OrgRole,
}

/// `GET /v1/me`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Me {
    /// The caller.
    pub user: UserId,
    /// UI locale.
    pub locale: String,
    /// The organization the request acted in.
    pub organization: OrganizationId,
    /// Every active membership of the caller, personal organization first.
    pub organizations: Vec<MembershipSummary>,
}

/// The live session type of the API process.
pub type Live = LiveSession<PgFeedAccess<ExplicitCheck>>;

impl Service {
    /// A service over `pool` (an application-role pool: no superuser, no `BYPASSRLS`), signing change-feed
    /// cursors with `keyring`.
    pub fn new(pool: PgPool, keyring: CursorKeyring, config: ServiceConfig) -> Self {
        Service {
            pool,
            keyring: Arc::new(keyring),
            quota: Arc::new(Quota::new(config.quota)),
            hub: LiveHub::new(),
            accounts: None,
            sign_in: None,
            mailbox_oauth: None,
            mcp_oauth: None,
            streams: None,
            drafts: None,
            remote: None,
            discovery: None,
            search: None,
            smart_boxes: None,
            push: None,
            models: None,
            byok: None,
            ai: None,
            webhooks: None,
            entitlements: Arc::new(billing::entitlements::EntitlementMatrix::proposed()),
            abuse: Arc::new(billing::abuse::AbuseGuard::off()),
            observability: Arc::new(
                observability::Observability::unconfigured()
                    .unwrap_or_else(|e| panic!("observability: {e}")),
            ),
            folder_history_days: user_folders::HISTORY_DAYS,
        }
    }

    /// Resolves a bearer access token to its user (401 when absent, unknown, expired, rotated or revoked).
    pub async fn authenticate(&self, access_token: &str) -> Result<UserId, ServiceError> {
        match auth::session::authenticate(&self.pool, access_token, now_s()).await {
            Ok(ctx) => Ok(ctx.user),
            Err(auth::session::SessionError::Unauthenticated) => Err(ServiceError::Unauthorized),
            Err(_) => Err(ServiceError::Internal("authentication")),
        }
    }

    /// Resolves a bearer access token to its user and the session's last identity-provider authentication (for
    /// step-up checks); 401 like [`Self::authenticate`].
    pub async fn authenticate_session(
        &self,
        access_token: &str,
    ) -> Result<(UserId, i64), ServiceError> {
        match auth::session::authenticate(&self.pool, access_token, now_s()).await {
            Ok(ctx) => Ok((ctx.user, ctx.authenticated_at)),
            Err(auth::session::SessionError::Unauthenticated) => Err(ServiceError::Unauthorized),
            Err(_) => Err(ServiceError::Internal("authentication")),
        }
    }

    /// The request's organization: the named one, else the caller's personal organization.
    async fn organization(&self, caller: &Caller) -> Result<OrganizationId, ServiceError> {
        if let Some(o) = caller.organization {
            return Ok(o);
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT set_config($1, $2, true)")
            .bind(tenancy::USER_SETTING)
            .bind(caller.user.to_string())
            .execute(&mut *tx)
            .await?;
        let personal: Option<String> = sqlx::query_scalar(
            "SELECT organization_id::text FROM towhom_user_organizations() WHERE kind = 'personal' LIMIT 1",
        )
        .fetch_optional(&mut *tx)
        .await?;
        tx.rollback().await?;
        personal
            .and_then(|o| o.parse().ok())
            .ok_or(ServiceError::NotFound)
    }

    /// Steps 1 and 2 of every call: the organization and the explicit authorization for `permission` (RLS-scoped
    /// transaction). Authorization runs before the quota, so a non-member can never spend an organization's budget.
    async fn begin(
        &self,
        caller: &Caller,
        permission: Permission,
    ) -> Result<Authorized, ServiceError> {
        let organization = self.organization(caller).await?;
        let agent = agents::current_agent();
        if let Some(a) = &agent
            && (a.organization != organization || a.user != caller.user)
        {
            return Err(ServiceError::NotFound);
        }
        let mut auth =
            tenancy::authz::authorize(&self.pool, organization, caller.user, permission).await?;
        if let Some(a) = agent {
            // P14.02: every grant lookup in this transaction sees only the agent grant's accounts.
            let ids: Vec<String> = a.accounts.iter().map(ToString::to_string).collect();
            sqlx::query("SELECT set_config($1, $2, true)")
                .bind(agents::AGENT_ACCOUNTS_SETTING)
                .bind(format!("agent:{}", ids.join(",")))
                .execute(&mut *auth.tx)
                .await?;
        }
        Ok(auth)
    }

    /// Step 4, after the authorization (and the account grant, when there is one): counts the request against the
    /// organization, the user and `account`.
    fn charge(
        &self,
        auth: &Authorized,
        account: Option<MailboxAccountId>,
    ) -> Result<(), ServiceError> {
        let mut subjects = vec![
            Subject::Organization(auth.context.organization),
            Subject::User(auth.context.user),
        ];
        subjects.extend(account.map(Subject::Mailbox));
        if let Some(a) = agents::current_agent() {
            // P14.02: an account the agent grant does not list is invisible, like a foreign one.
            if account.is_some_and(|acc| !a.accounts.contains(&acc)) {
                return Err(ServiceError::NotFound);
            }
            subjects.push(Subject::Agent(a.grant));
        }
        self.quota.check(&subjects, now_ms() as u64).map_err(|e| {
            // P17.15: quota refusals per hashed tenant (`towhom.quota.exhausted`).
            self.observability
                .record_quota_exhausted(auth.context.organization);
            ServiceError::RateLimited {
                retry_after_s: e.retry_after_s,
            }
        })
    }

    /// `GET /v1/me`: the caller's profile and organizations.
    pub async fn me(&self, caller: &Caller) -> Result<Me, ServiceError> {
        let mut auth = self.begin(caller, Permission::OrganizationRead).await?;
        self.charge(&auth, None)?;
        let locale: String = sqlx::query_scalar("SELECT locale FROM users WHERE id = $1::uuid")
            .bind(caller.user.to_string())
            .fetch_one(&mut *auth.tx)
            .await?;
        let rows: Vec<(String, String, String, String)> = sqlx::query_as(
            "SELECT organization_id::text, kind, name, role FROM towhom_user_organizations()",
        )
        .fetch_all(&mut *auth.tx)
        .await?;
        let unreadable = || ServiceError::Internal("unreadable_membership");
        let organizations = rows
            .into_iter()
            .map(|(o, kind, name, role)| {
                Ok(MembershipSummary {
                    organization: o.parse().map_err(|_| unreadable())?,
                    kind: tenancy::authz::OrgKind::parse(&kind).ok_or_else(unreadable)?,
                    name,
                    role: tenancy::authz::OrgRole::parse(&role).ok_or_else(unreadable)?,
                })
            })
            .collect::<Result<Vec<_>, ServiceError>>()?;
        Ok(Me {
            user: caller.user,
            locale,
            organization: auth.context.organization,
            organizations,
        })
    }

    /// Opens a `WS /v1/live` session for the caller: the organization, quota and membership are checked at the
    /// upgrade; each subscription then checks its account grant and every invalidation re-checks it
    /// (`events::live`).
    pub async fn live_session(&self, caller: &Caller) -> Result<Live, ServiceError> {
        let auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let organization = auth.context.organization;
        drop(auth);
        let access = PgFeedAccess::new(self.pool.clone(), ExplicitCheck, organization, caller.user);
        Ok(LiveSession::new(
            organization,
            self.keyring.clone(),
            self.hub.clone(),
            access,
        ))
    }

    /// Forwards committed change-feed appends to this process's live sessions until the connection fails
    /// (`events::live::listen`). The composition root runs it once and restarts it on error.
    pub async fn run_live_listener(&self) -> Result<(), ServiceError> {
        self.run_live_listener_on(&self.pool).await
    }

    /// [`Service::run_live_listener`] on a dedicated `pool`: the `LISTEN` session holds one connection for its whole
    /// life, so the composition root gives it its own pool and request handlers never wait for that connection.
    pub async fn run_live_listener_on(&self, pool: &PgPool) -> Result<(), ServiceError> {
        events::live::listen(pool, self.hub.clone())
            .await
            .map_err(|_| ServiceError::Internal("live_listener"))
    }

    /// Tells the sync worker, through the database, which accounts somebody has open in this process
    /// (`events::live::announce_watched`, P21.17). The composition root runs it beside the listener; it never ends.
    pub async fn run_live_watch(&self) -> std::convert::Infallible {
        events::live::announce_watched(
            &self.pool,
            self.hub.clone(),
            events::live::WATCH_REFRESH,
            events::live::WATCH_LIFETIME,
        )
        .await
    }

    /// The live hub (for the composition root and tests).
    pub fn live_hub(&self) -> Arc<LiveHub> {
        self.hub.clone()
    }

    pub(crate) fn keyring(&self) -> &CursorKeyring {
        &self.keyring
    }
}

/// Grant scopes that allow reading an account (every scope).
pub(crate) const READ_SCOPES: &[&str] = &["read", "draft", "send_as", "send_on_behalf", "manage"];
/// Grant scopes that allow changing an account's state.
pub(crate) const MODIFY_SCOPES: &[&str] = &["manage"];

/// Step 3: whether `membership` holds a live grant on `account` with one of `scopes` (directly or through a team).
pub(crate) async fn has_grant(
    conn: &mut sqlx::PgConnection,
    account: MailboxAccountId,
    membership: MembershipId,
    scopes: &[&str],
) -> Result<bool, ServiceError> {
    let scopes: Vec<String> = scopes.iter().map(|s| (*s).to_owned()).collect();
    Ok(sqlx::query_scalar(concat!(
        "SELECT EXISTS (
             SELECT 1 FROM mailbox_grants g
              WHERE g.mailbox_account_id = $1::uuid AND g.revoked_at IS NULL
                AND (g.expires_at IS NULL OR g.expires_at > now())
                AND g.scope = ANY($3)
                AND ((g.grantee_type = 'member' AND g.grantee_membership_id = $2::uuid)
                  OR (g.grantee_type = 'team' AND EXISTS (
                          SELECT 1 FROM team_members tm
                           WHERE tm.team_id = g.grantee_team_id AND tm.membership_id = $2::uuid)))",
        agents::agent_account_filter!(),
        ")"
    ))
    .bind(account.to_string())
    .bind(membership.to_string())
    .bind(scopes)
    .fetch_one(&mut *conn)
    .await?)
}

/// Step 3 for reads: any live grant, else 404.
pub(crate) async fn require_read(
    auth: &mut Authorized,
    account: MailboxAccountId,
) -> Result<(), ServiceError> {
    let membership = auth.context.membership;
    if has_grant(&mut auth.tx, account, membership, READ_SCOPES).await? {
        Ok(())
    } else {
        Err(ServiceError::NotFound)
    }
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn now_s() -> i64 {
    now_ms() / 1000
}

/// A fresh UUIDv7 from the OS random source.
pub(crate) fn new_id() -> Result<Uuid, ServiceError> {
    let mut rand = [0u8; 16];
    getrandom::fill(&mut rand).map_err(|_| ServiceError::Internal("randomness"))?;
    Ok(Uuid::v7(now_ms() as u64, u128::from_be_bytes(rand)))
}
