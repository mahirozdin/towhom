// SPDX-License-Identifier: AGPL-3.0-only
//! Agent grants, audience-bound agent tokens, scopes and per-agent limits (P14.02; blueprint §13.2, §9.3;
//! ADR-0011, I-08, I-09, I-11).
//!
//! **Grants** (`GET/POST /v1/agent-grants`, `DELETE /v1/agent-grants/{grant_id}`): a member issues an agent access
//! to some of the mailboxes they can read, with an explicit scope list ([`tenancy::scopes`]: nothing by default,
//! high-risk scopes only by name, first-party scopes never), one audience (`rest` or `mcp`) and an optional expiry.
//! The answer carries the bearer token once; only its SHA-256 is stored. Every role may issue (`MailboxRead`); a
//! member lists and revokes only their own grants (another member's or tenant's grant is `404`). Revoking sets
//! `revoked_at`, which every agent request checks, so it is effective at the next request. Issue and revoke are
//! audited (`agent_grant.issue` / `agent_grant.revoke`, never the token).
//!
//! **Agent requests** run the same service methods as the first-party client (I-11), with three extra limits:
//!
//! 1. the façade authenticates the token for its own surface ([`Service::authenticate_agent`]: wrong audience,
//!    revoked, expired, unknown, or a member or user no longer active → `401`) and checks the operation's contract
//!    scope ([`Service::admit_agent`] → `403 scope_required`), then runs the call inside [`run_as_agent`];
//! 2. [`Service::begin`](crate::Service) refuses another organization or user than the grant's (`404`) and marks the
//!    tenant transaction with the grant's accounts, so every grant lookup ([`crate::has_grant`] and the listings)
//!    sees only accounts that are both granted to the member **and** listed in the agent grant — an unlisted
//!    account is `404` exactly like a foreign one, and listings never show it;
//! 3. the quota charges the agent grant as its own subject ([`billing::quota::Subject::Agent`]) besides the
//!    organization, user and mailbox: an agent over its limit gets `429` with `Retry-After` while the user's own
//!    client is unaffected.
//!
//! An agent is never more than its member: the member's role and mailbox grants still apply. Step-up operations are
//! refused (an agent has no recent authentication). Only `user` grants (bound to the issuing membership) are issued
//! and accepted here; organization-wide grants are not served.

use std::future::Future;
use std::sync::Arc;

use auth::secret::{Secret, token_hash};
use domain::id::{MailboxAccountId, MembershipId, OrganizationId, UserId, Uuid};
use storage::audit::{self, AuditActor, AuditEvent, AuditOutcome};
use tenancy::authz::Permission;
use tenancy::scopes::{self, Audience, MAX_GRANT_SCOPES};

use crate::{Caller, READ_SCOPES, Service, ServiceError, has_grant, new_id, now_ms};

/// Type prefix of agent bearer tokens (session tokens use `twa_`).
pub const AGENT_PREFIX: &str = "twg_";
/// Most accounts one grant may list.
pub const MAX_GRANT_ACCOUNTS: usize = 50;
/// Most grants one list answer carries (newest first).
pub const MAX_LISTED_GRANTS: i64 = 200;

/// Transaction-local setting that restricts grant lookups to an agent grant's accounts (`agent:` + IDs).
pub(crate) const AGENT_ACCOUNTS_SETTING: &str = "towhom.agent_accounts";

/// SQL condition on a `mailbox_grants g` row: no restriction for a first-party caller; for an agent only the
/// accounts its grant lists (set by `begin`). Shared by every grant lookup.
macro_rules! agent_account_filter {
    () => {
        " AND (coalesce(current_setting('towhom.agent_accounts', true), '') NOT LIKE 'agent:%'
               OR g.mailbox_account_id::text = ANY (
                      string_to_array(substr(current_setting('towhom.agent_accounts', true), 7), ',')))"
    };
}
pub(crate) use agent_account_filter;

/// An authenticated agent: its grant and the member it acts for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentPrincipal {
    /// The agent grant (the audit and quota principal).
    pub grant: Uuid,
    /// The grant's organization.
    pub organization: OrganizationId,
    /// The member the grant belongs to.
    pub membership: MembershipId,
    /// That member's user.
    pub user: UserId,
    /// The scopes the grant lists.
    pub scopes: Vec<String>,
    /// The accounts the grant lists.
    pub accounts: Vec<MailboxAccountId>,
    /// The surface the token is valid on.
    pub audience: Audience,
}

tokio::task_local! {
    static AGENT: Arc<AgentPrincipal>;
}

/// Runs `fut` (one agent request) with `principal` as the acting agent: every service call inside it applies the
/// agent limits. A call outside this scope is first-party.
pub async fn run_as_agent<F: Future>(principal: Arc<AgentPrincipal>, fut: F) -> F::Output {
    AGENT.scope(principal, fut).await
}

/// The agent of the current request, if it is one.
pub fn current_agent() -> Option<Arc<AgentPrincipal>> {
    AGENT.try_with(Arc::clone).ok()
}

/// The audit actor of the current call (P14.11): the agent grant when an agent makes it, else `user` — the member
/// the call runs for. Every audit record a service method writes names its actor through this one helper, so an
/// agent's call is never recorded as its member's.
pub fn audit_actor(user: UserId) -> AuditActor {
    current_agent().map_or(AuditActor::User(user), |a| AuditActor::Agent(a.grant))
}

/// The data-scope check of the current call (P14.14): a first-party call passes; an agent must hold every scope of
/// `required` ([`scopes::check_agent_scopes`]), else `403 scope_required`. Used where one contract `x-scope` is not
/// enough — the context representation and AI over mail — so REST and MCP share it through the service method.
pub(crate) fn require_agent_scopes(required: &[&str]) -> Result<(), ServiceError> {
    match current_agent() {
        Some(a) => {
            scopes::check_agent_scopes(&a.scopes, required).map_err(|_| ServiceError::ScopeRequired)
        }
        None => Ok(()),
    }
}

/// Whether a bearer token is an agent token (by its type prefix).
pub fn is_agent_token(token: &str) -> bool {
    token.starts_with(AGENT_PREFIX)
}

/// A grant to issue.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewAgentGrant {
    /// The agent's name, shown to the member (1–255 characters, no control characters).
    pub principal_id: String,
    /// The surface its token is valid on.
    pub audience: Audience,
    /// The scopes, listed explicitly (1–64, each once, each grantable).
    pub scopes: Vec<String>,
    /// The accounts (1–50, each once, each readable by the member).
    pub accounts: Vec<MailboxAccountId>,
    /// Optional expiry (Unix ms, in the future).
    pub expires_at_ms: Option<i64>,
}

/// One grant as listed to its member (never the token).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentGrantView {
    /// The grant.
    pub id: Uuid,
    /// The agent's name.
    pub principal_id: String,
    /// The surface its token is valid on.
    pub audience: Audience,
    /// Its scopes.
    pub scopes: Vec<String>,
    /// Its accounts.
    pub accounts: Vec<MailboxAccountId>,
    /// Expiry (Unix ms).
    pub expires_at_ms: Option<i64>,
    /// When it was revoked (Unix ms).
    pub revoked_at_ms: Option<i64>,
    /// When it was issued (Unix ms).
    pub created_at_ms: i64,
    /// Row revision.
    pub revision: i64,
}

/// An issued grant and its token (shown once).
#[derive(Debug)]
pub struct IssuedAgentGrant {
    /// The grant.
    pub grant: AgentGrantView,
    /// The bearer token; only its hash is stored.
    pub token: Secret,
}

type GrantRow = (
    String,
    String,
    String,
    Vec<String>,
    Vec<String>,
    Option<f64>,
    Option<f64>,
    f64,
    i64,
);

macro_rules! grant_columns {
    () => {
        "id::text, principal_id, audience, scopes, allowed_accounts::text[],
         extract(epoch FROM expires_at)::float8 * 1000, extract(epoch FROM revoked_at)::float8 * 1000,
         extract(epoch FROM created_at)::float8 * 1000, revision"
    };
}

fn view(row: GrantRow) -> Result<AgentGrantView, ServiceError> {
    let bad = || ServiceError::Internal("unreadable_agent_grant");
    let (id, principal_id, audience, scopes, accounts, expires, revoked, created, revision) = row;
    Ok(AgentGrantView {
        id: id.parse().map_err(|_| bad())?,
        principal_id,
        audience: Audience::parse(&audience).ok_or_else(bad)?,
        scopes,
        accounts: accounts
            .iter()
            .map(|a| a.parse().map_err(|_| bad()))
            .collect::<Result<_, _>>()?,
        expires_at_ms: expires.map(|v| v as i64),
        revoked_at_ms: revoked.map(|v| v as i64),
        created_at_ms: created as i64,
        revision,
    })
}

fn audit_err(_: audit::AuditError) -> ServiceError {
    ServiceError::Internal("audit")
}

fn validate(new: &NewAgentGrant, now_ms: i64) -> Result<(), ServiceError> {
    let name = new.principal_id.chars().count();
    if name == 0 || name > 255 || new.principal_id.chars().any(char::is_control) {
        return Err(ServiceError::BadRequest(
            "principal_id must be 1-255 characters",
        ));
    }
    if new.scopes.is_empty() || new.scopes.len() > MAX_GRANT_SCOPES {
        return Err(ServiceError::BadRequest("scopes must list 1-64 scopes"));
    }
    for (i, s) in new.scopes.iter().enumerate() {
        if !scopes::is_grantable(s) {
            return Err(ServiceError::BadRequest(
                "scopes holds a scope an agent cannot be granted",
            ));
        }
        if new.scopes[..i].contains(s) {
            return Err(ServiceError::BadRequest("scopes lists a scope twice"));
        }
    }
    if new.accounts.is_empty() || new.accounts.len() > MAX_GRANT_ACCOUNTS {
        return Err(ServiceError::BadRequest(
            "account_ids must list 1-50 accounts",
        ));
    }
    for (i, a) in new.accounts.iter().enumerate() {
        if new.accounts[..i].contains(a) {
            return Err(ServiceError::BadRequest(
                "account_ids lists an account twice",
            ));
        }
    }
    if new.expires_at_ms.is_some_and(|e| e <= now_ms) {
        return Err(ServiceError::BadRequest("expires_at must be in the future"));
    }
    Ok(())
}

/// An agent token's grant row: grant, membership, user, scopes, accounts, audience.
type TokenRow = (String, String, String, Vec<String>, Vec<String>, String);

/// Splits `twg_<organization>.<secret>`; anything else is not an agent token.
fn parse_token(token: &str) -> Option<OrganizationId> {
    let rest = token.strip_prefix(AGENT_PREFIX)?;
    let (org, secret) = rest.split_once('.')?;
    if secret.len() != 43 {
        return None;
    }
    org.parse().ok()
}

impl Service {
    /// Resolves an agent bearer token presented to `audience`: a live (`revoked_at` unset, unexpired) user grant of
    /// an active member and user, issued for that audience. Anything else is `401`.
    pub async fn authenticate_agent(
        &self,
        token: &str,
        audience: Audience,
    ) -> Result<AgentPrincipal, ServiceError> {
        let organization = parse_token(token).ok_or(ServiceError::Unauthorized)?;
        let mut tx = tenancy::scoped(&self.pool, organization, None).await?;
        let row: Option<TokenRow> = sqlx::query_as(
            "SELECT g.id::text, m.id::text, m.user_id::text, g.scopes, g.allowed_accounts::text[], g.audience
               FROM agent_grants g
               JOIN memberships m ON m.organization_id = g.organization_id AND m.id = g.membership_id
               JOIN users u ON u.id = m.user_id
              WHERE g.token_hash = $1 AND g.grant_scope = 'user'
                AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())
                AND m.status = 'active' AND m.deleted_at IS NULL
                AND u.status = 'active' AND u.deleted_at IS NULL",
        )
        .bind(token_hash(token).to_vec())
        .fetch_optional(&mut *tx)
        .await?;
        tx.rollback().await?;
        let Some((grant, membership, user, scopes, accounts, stored)) = row else {
            return Err(ServiceError::Unauthorized);
        };
        if Audience::parse(&stored) != Some(audience) {
            return Err(ServiceError::Unauthorized);
        }
        let bad = || ServiceError::Internal("unreadable_agent_grant");
        Ok(AgentPrincipal {
            grant: grant.parse().map_err(|_| bad())?,
            organization,
            membership: membership.parse().map_err(|_| bad())?,
            user: user.parse().map_err(|_| bad())?,
            scopes,
            accounts: accounts
                .iter()
                .map(|a| a.parse().map_err(|_| bad()))
                .collect::<Result<_, _>>()?,
            audience,
        })
    }

    /// Whether `principal` may run the contract operation `operation` whose scope is `scope`
    /// ([`scopes::check_agent_operation`]): `403 scope_required` when the grant lacks it, it is first-party only, or
    /// it is high-risk and the operation is not one that verifies a per-action approval itself (P14.03).
    pub fn admit_agent(
        &self,
        principal: &AgentPrincipal,
        operation: &str,
        scope: &str,
    ) -> Result<(), ServiceError> {
        scopes::check_agent_operation(&principal.scopes, operation, scope)
            .map_err(|_| ServiceError::ScopeRequired)
    }

    /// `POST /v1/agent-grants` with `Idempotency-Key: key`: issues a grant of the caller's own membership and its
    /// token. Every account must be readable by the caller (else `404`); a repeated key issues nothing (`409`).
    pub async fn create_agent_grant(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        new: &NewAgentGrant,
    ) -> Result<IssuedAgentGrant, ServiceError> {
        crate::actions::validate_key(key)?;
        if current_agent().is_some() {
            return Err(ServiceError::ScopeRequired);
        }
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        validate(new, now_ms())?;
        let membership = auth.context.membership;
        // P14 review r1: hold the caller's membership row (shared) and recheck it is active, so a removal running
        // concurrently either waits for this grant and revokes it, or commits first and this issuance sees the
        // removed row (and the revoked account grants) and refuses; a grant never outlives the removal.
        let active: Option<i32> = sqlx::query_scalar(
            "SELECT 1 FROM memberships
              WHERE id = $1::uuid AND status = 'active' AND deleted_at IS NULL
                FOR SHARE",
        )
        .bind(membership.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        if active.is_none() {
            return Err(ServiceError::NotFound);
        }
        for account in &new.accounts {
            if !has_grant(&mut auth.tx, *account, membership, READ_SCOPES).await? {
                return Err(ServiceError::NotFound);
            }
        }
        let repeated: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM agent_grants WHERE membership_id = $1::uuid AND idempotency_key = $2)",
        )
        .bind(membership.to_string())
        .bind(key)
        .fetch_one(&mut *auth.tx)
        .await?;
        if repeated {
            return Err(ServiceError::Conflict);
        }
        let organization = auth.context.organization;
        let secret = Secret::generate("").map_err(|_| ServiceError::Internal("randomness"))?;
        let token =
            Secret::from_presented(format!("{AGENT_PREFIX}{organization}.{}", secret.expose()));
        let id = new_id()?;
        let accounts: Vec<String> = new.accounts.iter().map(ToString::to_string).collect();
        let row: Result<GrantRow, sqlx::Error> = sqlx::query_as(concat!(
            "INSERT INTO agent_grants (id, organization_id, grant_scope, membership_id, principal_id, scopes,
                                       allowed_accounts, expires_at, audience, token_hash, idempotency_key)
             VALUES ($1::uuid, $2::uuid, 'user', $3::uuid, $4, $5, $6::uuid[],
                     to_timestamp($7::float8 / 1000), $8, $9, $10)
             RETURNING ",
            grant_columns!()
        ))
        .bind(id.to_string())
        .bind(organization.to_string())
        .bind(membership.to_string())
        .bind(&new.principal_id)
        .bind(&new.scopes)
        .bind(&accounts)
        .bind(new.expires_at_ms.map(|e| e as f64))
        .bind(new.audience.as_str())
        .bind(token.hash().to_vec())
        .bind(key)
        .fetch_one(&mut *auth.tx)
        .await;
        let grant = match row {
            Ok(r) => view(r)?,
            Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
                return Err(ServiceError::Conflict);
            }
            Err(e) => return Err(e.into()),
        };
        let mut event = AuditEvent::new(
            organization,
            audit_actor(caller.user),
            "agent_grant.issue",
            AuditOutcome::Succeeded,
            now_ms(),
        );
        event.target = Some(("agent_grant", grant.id));
        event.request_id = request_id;
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(audit_err)?;
        auth.tx.commit().await?;
        Ok(IssuedAgentGrant { grant, token })
    }

    /// `GET /v1/agent-grants`: the caller's own grants in the request organization, newest first (revoked ones
    /// included, marked), never a token.
    pub async fn list_agent_grants(
        &self,
        caller: &Caller,
    ) -> Result<Vec<AgentGrantView>, ServiceError> {
        if current_agent().is_some() {
            return Err(ServiceError::ScopeRequired);
        }
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let rows: Vec<GrantRow> = sqlx::query_as(concat!(
            "SELECT ",
            grant_columns!(),
            " FROM agent_grants WHERE membership_id = $1::uuid ORDER BY created_at DESC, id DESC LIMIT $2"
        ))
        .bind(auth.context.membership.to_string())
        .bind(MAX_LISTED_GRANTS)
        .fetch_all(&mut *auth.tx)
        .await?;
        rows.into_iter().map(view).collect()
    }

    /// `DELETE /v1/agent-grants/{grant_id}`: revokes one of the caller's own live grants at once (its token is
    /// refused from the next request). Another member's or tenant's, an unknown or an already revoked grant is
    /// `404`.
    pub async fn revoke_agent_grant(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        grant: Uuid,
    ) -> Result<AgentGrantView, ServiceError> {
        crate::actions::validate_key(key)?;
        if current_agent().is_some() {
            return Err(ServiceError::ScopeRequired);
        }
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let row: Option<GrantRow> = sqlx::query_as(concat!(
            "UPDATE agent_grants SET revoked_at = now()
              WHERE id = $1::uuid AND membership_id = $2::uuid AND revoked_at IS NULL
              RETURNING ",
            grant_columns!()
        ))
        .bind(grant.to_string())
        .bind(auth.context.membership.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        let view = view(row.ok_or(ServiceError::NotFound)?)?;
        let mut event = AuditEvent::new(
            auth.context.organization,
            audit_actor(caller.user),
            "agent_grant.revoke",
            AuditOutcome::Succeeded,
            now_ms(),
        );
        event.target = Some(("agent_grant", view.id));
        event.request_id = request_id;
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(audit_err)?;
        // P14.05: `grant.revoked` to the member's own endpoints (metadata only).
        crate::webhooks::emit_event(
            &mut auth.tx,
            auth.context.organization,
            None,
            Some(auth.context.membership),
            "grant.revoked",
            serde_json::json!({"grant_id": view.id.to_string()}),
        )
        .await?;
        auth.tx.commit().await?;
        Ok(view)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type Edit = Box<dyn Fn(&mut NewAgentGrant)>;

    fn grant() -> NewAgentGrant {
        NewAgentGrant {
            principal_id: "Ajan İş Akışı".to_owned(),
            audience: Audience::Rest,
            scopes: vec!["mail:metadata".to_owned()],
            accounts: vec!["01900000-0000-7000-8000-00000001a001".parse().expect("id")],
            expires_at_ms: None,
        }
    }

    #[test]
    fn validation_refuses_bad_grants() {
        assert_eq!(validate(&grant(), 1000), Ok(()));
        let cases: Vec<Edit> = vec![
            Box::new(|g| g.principal_id.clear()),
            Box::new(|g| g.principal_id = "x".repeat(256)),
            Box::new(|g| g.principal_id = "a\nb".to_owned()),
            Box::new(|g| g.scopes.clear()),
            Box::new(|g| g.scopes = vec!["grants:manage".to_owned()]),
            Box::new(|g| g.scopes = vec!["mail:draft".to_owned(), "mail:draft".to_owned()]),
            Box::new(|g| g.scopes = (0..65).map(|_| "mail:draft".to_owned()).collect()),
            Box::new(|g| g.accounts.clear()),
            Box::new(|g| {
                let a = g.accounts[0];
                g.accounts.push(a);
            }),
            Box::new(|g| g.expires_at_ms = Some(1000)),
        ];
        for (i, change) in cases.iter().enumerate() {
            let mut g = grant();
            change(&mut g);
            assert!(
                matches!(validate(&g, 1000), Err(ServiceError::BadRequest(_))),
                "case {i}"
            );
        }
        // Exactly 255 characters (multi-byte Turkish letters count as one) is fine.
        let mut g = grant();
        g.principal_id = "ş".repeat(255);
        assert_eq!(validate(&g, 1000), Ok(()));
    }

    #[test]
    fn token_shape() {
        let org = "01900000-0000-7000-8000-00000000a0a0";
        let ok = format!("twg_{org}.{}", "a".repeat(43));
        assert_eq!(parse_token(&ok), org.parse().ok());
        for bad in [
            format!("twa_{org}.{}", "a".repeat(43)),
            format!("twg_{org}{}", "a".repeat(43)),
            format!("twg_{org}.{}", "a".repeat(42)),
            format!("twg_not-an-org.{}", "a".repeat(43)),
            String::new(),
        ] {
            assert_eq!(parse_token(&bad), None, "{bad}");
        }
    }
}
