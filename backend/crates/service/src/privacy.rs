// SPDX-License-Identifier: AGPL-3.0-only
//! Account export and account deletion (P12.11; ADR-0015, blueprint §9.2; docs/api/rest.md, "Privacy (P12.11)").
//! `POST /v1/privacy/export` and `DELETE /v1/me` reach them only through these methods (I-11); both are
//! first-party only (`privacy:manage`, which no agent grant can hold).
//!
//! **Export** ([`Service::export_account`]): what ToWhom stores about the caller — profile and memberships
//! ([`Service::me`]), the request organization's mailbox accounts the caller holds a grant on
//! ([`Service::list_accounts`]), the caller's consent records there, their live sessions and their BYOK key metadata
//! (never a key; empty without BYOK), and their own folders there with filters, placements and history
//! ([`FoldersExport`], P25.03). Mail stays at the provider and the backend never stores bodies (I-06), so none
//! is exported. Read-only, audited `privacy.export`.
//!
//! **Deletion** ([`Service::request_account_deletion`]): high-risk, so it needs a recent authentication (step-up;
//! a stale one is audited `denied` and answers `step_up_required`). It records one irreversible request — a
//! `deletion_jobs` row (target `user`) in the request organization — audited `privacy.deletion.request`, and revokes
//! every session of the caller at once (every device is signed out). The erase runs within the ADR-0015 retention
//! rule ([`DELETION_DEADLINE_DAYS`], legal exceptions: billing ledger, audit window); the runner that executes the
//! request is P17.03. A repeat while the request is open answers the same request and revokes nothing more.

use std::collections::BTreeMap;

use domain::id::{MailboxAccountId, MembershipId, OrganizationId, UserId, Uuid};
use storage::audit::{self, AuditEvent, AuditOutcome};
use tenancy::authz::Permission;

use crate::accounts::DEFAULT_STEP_UP_MAX_AGE_S;
use crate::byok::{ByokFailure, ByokKeyInfo};
use crate::sessions::SessionView;
use crate::sync::AccountSummary;
use crate::user_folders::FoldersExport;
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
    /// The caller's own folders in the request organization.
    pub folders: FoldersExport,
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
        let folders = self.export_folders(&mut auth).await?;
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
            folders,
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
        // KR44: the owner of an organization that still has other members (active or invited) is refused; there
        // is no ownership transfer in the MVP, so the request would erase or orphan their data. A personal
        // organization never has another member, so it needs no branch of its own (I-09).
        let held: Vec<(String, i64)> =
            sqlx::query_as("SELECT role, others FROM towhom_erase_memberships()")
                .fetch_all(&mut *auth.tx)
                .await?;
        if held
            .iter()
            .any(|(role, others)| role == "owner" && *others > 0)
        {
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
            return Err(ServiceError::OwnerOfTeam);
        }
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
        // P17.03: pending deletion. Every token of the user is refused from now on (also one of a session that
        // appears later) and a new sign-in is refused until the erase completes. After the revoke, so a failed
        // revoke leaves the caller able to retry (P12.23).
        mark_deleting(self, organization, caller.user).await?;
        Ok(DeletionRequest {
            deletion,
            state,
            requested_at_ms,
            complete_by_ms: requested_at_ms + DELETION_DEADLINE_DAYS * 86_400_000,
            sessions_revoked,
        })
    }
}

/// Marks the user `deleting` (idempotent): `towhom_auth_resolve_access` and sign-in admit only `active` users.
async fn mark_deleting(
    service: &Service,
    organization: OrganizationId,
    user: UserId,
) -> Result<(), ServiceError> {
    let mut tx = tenancy::scoped(&service.pool, organization, Some(user)).await?;
    sqlx::query(
        "UPDATE users SET status = 'deleting' WHERE id = $1::uuid AND status = 'active' AND deleted_at IS NULL",
    )
    .bind(user.to_string())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Takes a user out of pending deletion again (`deleting` → `active`) when the erase is refused at run time
/// (KR44): otherwise the account would stay locked forever, neither erased nor able to sign in and fix the cause.
/// Runs inside the transaction that marks the requests `failed` (P17.19): a request is never `failed` (and so
/// never claimed again) while the account is still locked; on an error both roll back and the requests are
/// claimed again.
async fn unmark_deleting(tx: &mut sqlx::PgConnection, user: UserId) -> Result<(), ServiceError> {
    sqlx::query(
        "UPDATE users SET status = 'active' WHERE id = $1::uuid AND status = 'deleting' AND deleted_at IS NULL",
    )
    .bind(user.to_string())
    .execute(tx)
    .await?;
    Ok(())
}

/// Signs the user out on every device (every live session and its tokens).
async fn revoke_everywhere(service: &Service, user: UserId) -> Result<u64, ServiceError> {
    auth::session::revoke_all(&service.pool, user, None, now_s())
        .await
        .map_err(session_err)
}

// ---------------------------------------------------------------- the erase runner (P17.03)

/// Most requests one [`Service::run_account_deletions`] call claims.
pub const MAX_DELETION_BATCH: i32 = 1000;

/// What one runner pass did (counts only, never an ID).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DeletionRun {
    /// Requests claimed.
    pub claimed: u64,
    /// Requests completed (every open request of an erased user).
    pub completed: u64,
    /// Requests marked `failed` (KR44 at run time: the user owns a team that has members again).
    pub failed: u64,
    /// Users whose erase stopped on an error; their requests stay `running` and are claimed again later.
    pub retried: u64,
    /// Organizations erased whole (no other member; a personal one always).
    pub organizations_erased: u64,
    /// Memberships removed from organizations that stay.
    pub memberships_removed: u64,
    /// Mailbox accounts disconnected with their cascade.
    pub accounts_disconnected: u64,
}

/// One membership of the user being erased (`towhom_erase_memberships`).
struct Held {
    organization: OrganizationId,
    membership: MembershipId,
    role: String,
    others: i64,
}

/// Per-member rows (`organization_id`, `user_id`) deleted when a member leaves an organization that stays.
const MEMBER_ROWS: &[&str] = &[
    "DELETE FROM priorities WHERE user_id = $1::uuid",
    "DELETE FROM user_overrides WHERE user_id = $1::uuid",
    "DELETE FROM sender_context WHERE user_id = $1::uuid",
    "DELETE FROM scheduled_actions WHERE user_id = $1::uuid",
    "DELETE FROM snoozes WHERE user_id = $1::uuid",
    "DELETE FROM followups WHERE user_id = $1::uuid",
    "DELETE FROM push_events WHERE user_id = $1::uuid",
    "DELETE FROM override_requests WHERE user_id = $1::uuid",
    "DELETE FROM working_hours WHERE user_id = $1::uuid",
    "DELETE FROM folder_placements WHERE user_id = $1::uuid",
    "DELETE FROM folder_operations WHERE user_id = $1::uuid",
    "DELETE FROM folder_requests WHERE user_id = $1::uuid",
    "DELETE FROM user_folders WHERE user_id = $1::uuid",
    "UPDATE devices SET revoked_at = now() WHERE user_id = $1::uuid AND revoked_at IS NULL",
];

/// Membership-owned rows tombstoned with the membership (`membership_id`).
const MEMBERSHIP_ROWS: &[&str] = &[
    "UPDATE smart_boxes SET deleted_at = now() WHERE membership_id = $1::uuid AND deleted_at IS NULL",
    "UPDATE automation_policies SET deleted_at = now() WHERE membership_id = $1::uuid AND deleted_at IS NULL",
    "UPDATE policies SET deleted_at = now() WHERE membership_id = $1::uuid AND deleted_at IS NULL",
    "DELETE FROM mailbox_grant_requests WHERE membership_id = $1::uuid",
    "UPDATE memberships SET status = 'removed', deleted_at = now() WHERE id = $1::uuid AND deleted_at IS NULL",
];

/// Every remaining row of an organization erased whole, after its mailbox accounts went with their cascade (RLS
/// limits each statement to the organization). Billing (`subscriptions`, `entitlements`, `credit_ledger`), the
/// audit trail and the deletion requests stay: ADR-0015 legal exceptions. `webhook_events` are content-free and
/// age out with the 30-day outbox retention (`towhom_webhook_prune`).
const ORGANIZATION_ROWS: &[&str] = &[
    "DELETE FROM webhook_endpoints",
    "UPDATE agent_grants SET revoked_at = now() WHERE revoked_at IS NULL",
    "UPDATE devices SET revoked_at = now() WHERE revoked_at IS NULL",
    "UPDATE mailbox_grants SET revoked_at = now() WHERE revoked_at IS NULL",
    "DELETE FROM mailbox_grant_requests",
    "DELETE FROM automation_runs",
    "DELETE FROM priorities",
    "DELETE FROM user_overrides",
    "DELETE FROM sender_context",
    "DELETE FROM scheduled_actions",
    "DELETE FROM snoozes",
    "DELETE FROM followups",
    "DELETE FROM push_events",
    "DELETE FROM override_requests",
    "DELETE FROM working_hours",
    "DELETE FROM folder_placements",
    "DELETE FROM folder_operations",
    "DELETE FROM folder_requests",
    "DELETE FROM user_folders",
    "DELETE FROM jobs",
    "DELETE FROM job_dead_letters",
    "DELETE FROM team_members",
    "UPDATE teams SET deleted_at = now() WHERE deleted_at IS NULL",
    "UPDATE smart_boxes SET deleted_at = now() WHERE deleted_at IS NULL",
    "UPDATE automation_policies SET deleted_at = now() WHERE deleted_at IS NULL",
    "UPDATE sender_aliases SET deleted_at = now() WHERE deleted_at IS NULL",
    "UPDATE policies SET deleted_at = now() WHERE deleted_at IS NULL",
    "UPDATE idp_configs SET deleted_at = now() WHERE deleted_at IS NULL",
    "UPDATE memberships SET status = 'removed', deleted_at = now() WHERE deleted_at IS NULL",
    "UPDATE organizations SET status = 'deleting', deleted_at = now() WHERE deleted_at IS NULL",
];

fn parse<T: std::str::FromStr>(s: &str) -> Result<T, ServiceError> {
    s.parse()
        .map_err(|_| ServiceError::Internal("unreadable_id"))
}

impl Service {
    /// The erase runner (P17.03; ADR-0015, owner decision KR44): claims up to `limit` (1–[`MAX_DELETION_BATCH`])
    /// open user deletion requests (`towhom_deletion_claim`) and erases each user once:
    ///
    /// 1. the user is `deleting` and every session is revoked (again: a request accepted before this rule, or a
    ///    session that slipped in);
    /// 2. per membership (`towhom_erase_memberships`): an organization with no other active, invited or
    ///    suspended member (a personal one always: one code path, I-09) is erased whole — every mailbox account disconnected (vault secret first,
    ///    then the account cascade), every other tenant row deleted, tombstoned or revoked, the organization
    ///    tombstoned; billing and the audit trail stay. In an organization that stays only the membership goes:
    ///    its grants, team places, agent grants and webhook endpoints (as a removal, P14.21), its per-member rows
    ///    and devices, then the membership is tombstoned. The user's BYOK keys are deleted through the vault.
    ///    An owner of a team organization that has other members again is not erased: the requests become
    ///    `failed` (audited) for operations and the user is active again (signs in, removes the members, asks
    ///    again), so nobody's data is lost and nobody is locked out (KR44);
    /// 3. `towhom_erase_finish`: the consent records are deleted, the user becomes a tombstone without its OIDC
    ///    identity (the same identity later signs up as a new account) and every open request completes;
    ///    audited `privacy.deletion.complete` in each request's organization.
    ///
    /// Idempotent: an error leaves the requests `running`; they are claimed again after 15 minutes and the erase
    /// continues where it stopped. Restores re-apply the tombstones and revocations (`storage::backup`).
    pub async fn run_account_deletions(&self, limit: i32) -> Result<DeletionRun, ServiceError> {
        if !(1..=MAX_DELETION_BATCH).contains(&limit) {
            return Err(ServiceError::BadRequest("deletion batch out of range"));
        }
        let claimed: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT deletion_id::text, organization_id::text, user_id::text FROM towhom_deletion_claim($1)",
        )
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        let mut run = DeletionRun {
            claimed: claimed.len() as u64,
            ..DeletionRun::default()
        };
        let mut by_user: BTreeMap<String, Vec<(Uuid, OrganizationId)>> = BTreeMap::new();
        for (job, org, user) in &claimed {
            by_user
                .entry(user.clone())
                .or_default()
                .push((parse(job)?, parse(org)?));
        }
        for (user, jobs) in by_user {
            let user: UserId = parse(&user)?;
            match self.erase_user(user, &jobs, &mut run).await {
                Ok(true) => {}
                Ok(false) => run.failed += jobs.len() as u64,
                Err(_) => run.retried += 1,
            }
        }
        Ok(run)
    }

    /// Erases one user; `Ok(false)` when KR44 stops it (the requests are then `failed`).
    async fn erase_user(
        &self,
        user: UserId,
        jobs: &[(Uuid, OrganizationId)],
        run: &mut DeletionRun,
    ) -> Result<bool, ServiceError> {
        let anchor = jobs
            .first()
            .map(|(_, org)| *org)
            .ok_or(ServiceError::Internal("no_job"))?;
        revoke_everywhere(self, user).await?;
        mark_deleting(self, anchor, user).await?;

        let mut tx = tenancy::scoped(&self.pool, anchor, Some(user)).await?;
        let rows: Vec<(String, String, String, i64)> = sqlx::query_as(
            "SELECT organization_id::text, membership_id::text, role, others FROM towhom_erase_memberships()",
        )
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        let held = rows
            .into_iter()
            .map(|(org, m, role, others)| {
                Ok(Held {
                    organization: parse(&org)?,
                    membership: parse(&m)?,
                    role,
                    others,
                })
            })
            .collect::<Result<Vec<_>, ServiceError>>()?;

        if held.iter().any(|h| h.role == "owner" && h.others > 0) {
            for (job, org) in jobs {
                let mut tx = tenancy::scoped(&self.pool, *org, Some(user)).await?;
                sqlx::query(
                    "UPDATE deletion_jobs SET state = 'failed' WHERE id = $1::uuid AND state = 'running'",
                )
                .bind(job.to_string())
                .execute(&mut *tx)
                .await?;
                self.record_erase(&mut tx, *org, user, AuditOutcome::Failed)
                    .await?;
                // In the same transaction (P17.19): `failed` and `active` again commit together.
                unmark_deleting(&mut tx, user).await?;
                tx.commit().await?;
            }
            return Ok(false);
        }

        for h in &held {
            self.delete_byok_keys(h.organization, user).await?;
            if h.others == 0 {
                self.erase_organization(h.organization, user, run).await?;
                run.organizations_erased += 1;
            } else {
                let mut tx = tenancy::scoped(&self.pool, h.organization, Some(user)).await?;
                Self::revoke_holdings(&mut tx, h.membership.uuid()).await?;
                for &sql in MEMBER_ROWS {
                    sqlx::query(sql)
                        .bind(user.to_string())
                        .execute(&mut *tx)
                        .await?;
                }
                for &sql in MEMBERSHIP_ROWS {
                    sqlx::query(sql)
                        .bind(h.membership.to_string())
                        .execute(&mut *tx)
                        .await?;
                }
                tx.commit().await?;
                run.memberships_removed += 1;
            }
        }

        let mut tx = tenancy::scoped(&self.pool, anchor, Some(user)).await?;
        sqlx::query("SELECT towhom_erase_finish($1::uuid)")
            .bind(user.to_string())
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        let mut audited: Vec<OrganizationId> = Vec::new();
        for (_, org) in jobs {
            if audited.contains(org) {
                continue;
            }
            audited.push(*org);
            let mut tx = tenancy::scoped(&self.pool, *org, Some(user)).await?;
            self.record_erase(&mut tx, *org, user, AuditOutcome::Succeeded)
                .await?;
            tx.commit().await?;
        }
        run.completed += jobs.len() as u64;
        Ok(true)
    }

    /// The user's BYOK keys in `organization`, deleted through the vault (none can exist without BYOK configured:
    /// keys are only stored through it).
    async fn delete_byok_keys(
        &self,
        organization: OrganizationId,
        user: UserId,
    ) -> Result<(), ServiceError> {
        let Some(config) = self.byok.as_deref() else {
            return Ok(());
        };
        let keys = config
            .store
            .list(organization, user)
            .await
            .map_err(|_| ServiceError::Internal("vault"))?;
        for key in keys {
            config
                .store
                .delete(organization, user, &key.provider)
                .await
                .map_err(|_| ServiceError::Internal("vault"))?;
        }
        Ok(())
    }

    /// Erases a whole organization (see [`Service::run_account_deletions`]).
    async fn erase_organization(
        &self,
        organization: OrganizationId,
        user: UserId,
        run: &mut DeletionRun,
    ) -> Result<(), ServiceError> {
        let mut tx = tenancy::scoped(&self.pool, organization, Some(user)).await?;
        let accounts: Vec<String> =
            sqlx::query_scalar("SELECT id::text FROM mailbox_accounts ORDER BY id")
                .fetch_all(&mut *tx)
                .await?;
        tx.commit().await?;
        for a in accounts {
            let account: MailboxAccountId = parse(&a)?;
            // The vault secret first (the account row cascades to it too); without a configured vault no
            // credential can have been stored.
            if let Some(config) = self.accounts.as_deref() {
                config
                    .vault
                    .delete(organization, account)
                    .await
                    .map_err(|_| ServiceError::Internal("vault"))?;
            }
            if self
                .remove_account(
                    organization,
                    user,
                    account,
                    ("privacy.deletion.disconnect", AuditOutcome::Succeeded),
                    None,
                )
                .await?
                .is_some()
            {
                run.accounts_disconnected += 1;
            }
        }
        let mut tx = tenancy::scoped(&self.pool, organization, Some(user)).await?;
        for &sql in ORGANIZATION_ROWS {
            sqlx::query(sql).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    async fn record_erase(
        &self,
        tx: &mut sqlx::PgConnection,
        organization: OrganizationId,
        user: UserId,
        outcome: AuditOutcome,
    ) -> Result<(), ServiceError> {
        let mut event = AuditEvent::new(
            organization,
            storage::audit::AuditActor::System,
            "privacy.deletion.complete",
            outcome,
            now_ms(),
        );
        event.target = Some(("user", user.uuid()));
        audit::record(tx, &event)
            .await
            .map(|_| ())
            .map_err(audit_err)
    }
}
