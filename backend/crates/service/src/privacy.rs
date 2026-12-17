// SPDX-License-Identifier: AGPL-3.0-only
//! Account export and account deletion (P12.11; ADR-0015, blueprint §9.2; docs/api/rest.md, "Privacy (P12.11)").
//! `POST /v1/privacy/export` and `DELETE /v1/me` reach them only through these methods (I-11); both are
//! first-party only (`privacy:manage`, which no agent grant can hold).
//!
//! **Export** ([`Service::export_account`]): what ToWhom stores about the caller — profile and memberships
//! ([`Service::me`]), the request organization's mailbox accounts the caller holds a grant on
//! ([`Service::list_accounts`]), the caller's consent records there, their live sessions and their BYOK key metadata
//! (never a key; empty without BYOK). Mail stays at the provider and the backend never stores bodies (I-06), so none
//! is exported. Read-only, audited `privacy.export`.
//!
//! **Deletion** ([`Service::request_account_deletion`]): high-risk, so it needs a recent authentication (step-up;
//! a stale one is audited `denied` and answers `step_up_required`). It records one irreversible request — a
//! `deletion_jobs` row (target `user`) in the request organization — audited `privacy.deletion.request`, and revokes
//! every session of the caller at once (every device is signed out). The erase runs within the ADR-0015 retention
//! rule ([`DELETION_DEADLINE_DAYS`], legal exceptions: billing ledger, audit window); the runner that executes the
//! request is P17.03. A repeat while the request is open answers the same request and revokes nothing more.

use domain::id::{UserId, Uuid};
use storage::audit::{self, AuditEvent, AuditOutcome};
use tenancy::authz::Permission;

use crate::accounts::DEFAULT_STEP_UP_MAX_AGE_S;
use crate::byok::{ByokFailure, ByokKeyInfo};
use crate::sessions::SessionView;
use crate::sync::AccountSummary;
use crate::{Caller, Me, Service, ServiceError, now_ms, now_s};

/// The export document's format token.
pub const EXPORT_FORMAT: &str = "towhom.account-export.v1";

/// Days within which a requested deletion completes (ADR-0015 [PROPOSED] "deletion completed within 30 days").
pub const DELETION_DEADLINE_DAYS: i64 = 30;

/// One recorded consent choice of the caller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConsentRecord {
    /// Purpose, e.g. `ai_processing`, `notification_previews`.
    pub purpose: String,
    /// Version of the consent text.
    pub policy_version: String,
    /// `granted` or `withdrawn`.
    pub status: String,
    /// When (Unix ms).
    pub recorded_at_ms: i64,
}

/// `POST /v1/privacy/export`.
#[derive(Clone, Debug)]
pub struct AccountExport {
    /// When the document was produced (Unix ms).
    pub generated_at_ms: i64,
    /// Profile and memberships.
    pub profile: Me,
    /// Granted mailbox accounts of the request organization.
    pub accounts: Vec<AccountSummary>,
    /// The caller's consent history in the request organization, oldest first.
    pub consents: Vec<ConsentRecord>,
    /// The caller's live sessions (none marked current: the export is not about one device).
    pub sessions: Vec<SessionView>,
    /// BYOK key metadata (never a key).
    pub byok_keys: Vec<ByokKeyInfo>,
}

/// `DELETE /v1/me`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeletionRequest {
    /// The `deletion_jobs` row.
    pub deletion: Uuid,
    /// Its state (`requested` for a new one).
    pub state: DeletionState,
    /// When it was requested (Unix ms).
    pub requested_at_ms: i64,
    /// Latest completion time (Unix ms).
    pub complete_by_ms: i64,
    /// Sessions this call revoked (0 on a replay).
    pub sessions_revoked: u64,
}

/// `deletion_jobs.state`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeletionState {
    /// Recorded, not started.
    Requested,
    /// The erase runs.
    Running,
    /// Done.
    Completed,
    /// The runner failed (retried by operations).
    Failed,
    /// Cancelled by operations.
    Cancelled,
}

impl DeletionState {
    fn parse(s: &str) -> Result<Self, ServiceError> {
        Ok(match s {
            "requested" => Self::Requested,
            "running" => Self::Running,
            "completed" => Self::Completed,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            _ => return Err(ServiceError::Internal("unmapped_enum")),
        })
    }

    /// The stored and wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Requested => "requested",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

impl From<ByokFailure> for ServiceError {
    /// The contract code of a BYOK failure: content-free (no key, URL or provider text).
    fn from(f: ByokFailure) -> Self {
        use ai_gateway::ByokError;
        match f {
            ByokFailure::Service(e) => e,
            ByokFailure::Invalid(ByokError::ConsentRequired) => ServiceError::ConsentRequired,
            ByokFailure::Invalid(e) => ServiceError::BadRequest(e.code()),
            ByokFailure::Policy(_) => {
                ServiceError::AiUnavailable("This organization does not allow this key")
            }
            ByokFailure::Url(_) => ServiceError::BadRequest("byok_url_refused"),
        }
    }
}

fn audit_err(_: audit::AuditError) -> ServiceError {
    ServiceError::Internal("audit")
}

fn session_err(_: auth::session::SessionError) -> ServiceError {
    ServiceError::Internal("session")
}

impl Service {
    /// `POST /v1/privacy/export`: the caller's stored data (module docs). Read-only.
    pub async fn export_account(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
    ) -> Result<AccountExport, ServiceError> {
        crate::actions::validate_key(key)?;
        let profile = self.me(caller).await?;
        let accounts = self.list_accounts(caller).await?;
        let mut auth = self.begin(caller, Permission::OrganizationRead).await?;
        self.charge(&auth, None)?;
        let organization = auth.context.organization;
        let rows: Vec<(String, String, String, f64)> = sqlx::query_as(
            "SELECT purpose, policy_version, status, extract(epoch FROM recorded_at)::float8 * 1000
               FROM consent_records
              WHERE organization_id = $1::uuid AND user_id = $2::uuid
              ORDER BY recorded_at, id",
        )
        .bind(organization.to_string())
        .bind(caller.user.to_string())
        .fetch_all(&mut *auth.tx)
        .await?;
        let consents = rows
            .into_iter()
            .map(|(purpose, policy_version, status, at)| ConsentRecord {
                purpose,
                policy_version,
                status,
                recorded_at_ms: at as i64,
            })
            .collect();
        let mut event = AuditEvent::new(
            organization,
            crate::agents::audit_actor(caller.user),
            "privacy.export",
            AuditOutcome::Succeeded,
            now_ms(),
        );
        event.request_id = request_id;
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(audit_err)?;
        auth.tx.commit().await?;

        let sessions = auth::session::list_sessions(&self.pool, caller.user, now_s())
            .await
            .map_err(session_err)?
            .into_iter()
            .map(|s| SessionView {
                session: s.session,
                device_id: s.device_id,
                platform: s.platform,
                authenticated_at_s: s.authenticated_at,
                last_used_at_s: s.last_used_at,
                expires_at_s: s.expires_at,
                current: false,
            })
            .collect();
        let byok_keys = match self.byok.as_deref() {
            Some(config) => config
                .store
                .list(organization, caller.user)
                .await
                .map_err(|_| ServiceError::Internal("vault"))?,
            None => Vec::new(),
        };
        Ok(AccountExport {
            generated_at_ms: now_ms(),
            profile,
            accounts,
            consents,
            sessions,
            byok_keys,
        })
    }

    /// `DELETE /v1/me`: step-up, then one deletion request for the caller and every session revoked (module docs).
    pub async fn request_account_deletion(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
    ) -> Result<DeletionRequest, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut auth = self.begin(caller, Permission::OrganizationRead).await?;
        let organization = auth.context.organization;
        let window = self
            .accounts
            .as_deref()
            .map_or(DEFAULT_STEP_UP_MAX_AGE_S, |c| c.step_up_max_age_s);
        let fresh = caller
            .authenticated_at_s
            .is_some_and(|at| now_s() - at <= window);
        let user_target = ("user", caller.user.uuid());
        if !fresh {
            let mut event = AuditEvent::new(
                organization,
                crate::agents::audit_actor(caller.user),
                "privacy.deletion.request",
                AuditOutcome::Denied,
                now_ms(),
            );
            event.target = Some(user_target);
            event.request_id = request_id;
            audit::record(&mut auth.tx, &event)
                .await
                .map_err(audit_err)?;
            auth.tx.commit().await?;
            return Err(ServiceError::StepUpRequired);
        }
        self.charge(&auth, None)?;
        // One open request per user and organization, also under concurrent repeats.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("towhom-deletion:{organization}:{}", caller.user))
            .execute(&mut *auth.tx)
            .await?;
        let open: Option<(String, String, f64)> = sqlx::query_as(
            "SELECT id::text, state, extract(epoch FROM requested_at)::float8 * 1000
               FROM deletion_jobs
              WHERE organization_id = $1::uuid AND target_kind = 'user' AND target_id = $2::uuid
                AND state IN ('requested', 'running')
              ORDER BY requested_at LIMIT 1",
        )
        .bind(organization.to_string())
        .bind(caller.user.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        let (deletion, state, requested_at_ms) = match open {
            Some((id, state, at)) => (
                id.parse::<Uuid>()
                    .map_err(|_| ServiceError::Internal("unreadable_id"))?,
                DeletionState::parse(&state)?,
                at as i64,
            ),
            None => {
                let id = crate::new_id()?;
                let at: f64 = sqlx::query_scalar(
                    "INSERT INTO deletion_jobs (id, organization_id, requested_by, target_kind, target_id)
                     VALUES ($1::uuid, $2::uuid, $3::uuid, 'user', $3::uuid)
                     RETURNING extract(epoch FROM requested_at)::float8 * 1000",
                )
                .bind(id.to_string())
                .bind(organization.to_string())
                .bind(caller.user.to_string())
                .fetch_one(&mut *auth.tx)
                .await?;
                let mut event = AuditEvent::new(
                    organization,
                    crate::agents::audit_actor(caller.user),
                    "privacy.deletion.request",
                    AuditOutcome::Succeeded,
                    now_ms(),
                );
                event.target = Some(user_target);
                event.request_id = request_id;
                audit::record(&mut auth.tx, &event)
                    .await
                    .map_err(audit_err)?;
                (id, DeletionState::Requested, at as i64)
            }
        };
        auth.tx.commit().await?;
        // Revoke on every call while the request is open, not only on the first: the request row commits
        // before the revoke, so a failed revoke (500) is retried here, and a session signed in since is signed
        // out again (P12.23).
        let sessions_revoked = revoke_everywhere(self, caller.user).await?;
        Ok(DeletionRequest {
            deletion,
            state,
            requested_at_ms,
            complete_by_ms: requested_at_ms + DELETION_DEADLINE_DAYS * 86_400_000,
            sessions_revoked,
        })
    }
}

/// Signs the user out on every device (every live session and its tokens).
async fn revoke_everywhere(service: &Service, user: UserId) -> Result<u64, ServiceError> {
    auth::session::revoke_all(&service.pool, user, None, now_s())
        .await
        .map_err(session_err)
}
