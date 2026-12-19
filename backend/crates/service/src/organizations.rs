// SPDX-License-Identifier: AGPL-3.0-only
//! Organizations, teams, mailbox grants and policies over the REST surface (P14.25; blueprint §13.2, ADR-0010,
//! D-23; I-07, I-09, I-11).
//!
//! * **Organizations** (`GET`/`POST /v1/organizations`): the caller's organizations (as `GET /v1/me` lists them) and
//!   the creation of a `company` organization whose only member is the caller, as its active owner. The new row is
//!   written in a transaction scoped to the new organization, so row-level security admits exactly that row; it
//!   inherits the data region of the request organization. Idempotent by state: while the caller owns a company
//!   organization of exactly that name, it is answered (the caller's user row is locked, so two concurrent requests
//!   cannot both create one).
//! * **Teams** (`GET`/`POST /v1/teams`, `PUT`/`DELETE /v1/teams/{id}/members/{membership}`): any active member reads
//!   them; owners and admins (`teams.manage`) create teams (unique live name, the same name answers the team) and
//!   put members in or take them out. A team is a grantee: its members reach the accounts it holds grants on.
//! * **Mailbox grants** (`GET`/`POST /v1/mailbox-grants`, `DELETE /v1/mailbox-grants/{id}`): owners and admins
//!   (`mailbox_grants.manage`) manage every grant; any other member manages the grants of the accounts they hold a
//!   live `manage` grant on. Every other account is `404` exactly like a foreign or unknown one (existence is never
//!   revealed). Granting never touches the provider (I-07).
//! * **Policies** (`GET`/`PUT /v1/policies`): one live policy per target (organization, team, membership) and kind;
//!   owners and admins write them, members read those that apply to them. Documents are JSON objects checked
//!   against their kind (`ai_models` and `byok` by the AI gateway's own reader, `notification_previews` as
//!   `{"allowed": bool}`, the rest size- and depth-limited); nothing in a document is ever evaluated as code.
//!
//! Every change is audited (`organization.create`, `team.create`, `team.member_put`, `team.member_remove`,
//! `mailbox_grant.create`, `mailbox_grant.revoke`, `policy.put` with the new revision as policy version). All of it
//! is first-party only: an agent token is refused (`403`, none of these scopes is grantable).

use domain::id::{MailboxAccountId, OrganizationId, Uuid};
use sha2::{Digest, Sha256};
use storage::audit::{self, AuditEvent, AuditOutcome};
use tenancy::authz::{OrgKind, OrgRole, Permission};

use crate::agents::current_agent;
use crate::{
    Caller, MODIFY_SCOPES, MembershipSummary, READ_SCOPES, Service, ServiceError, has_grant,
    new_id, now_ms,
};

/// Longest organization or team name (characters; the schema's CHECK).
pub const MAX_NAME_CHARS: usize = 200;
/// Most teams one list answers.
pub const MAX_LISTED_TEAMS: i64 = 500;
/// Most grants or policies one list answers.
pub const MAX_LISTED_ROWS: i64 = 1000;
/// Largest policy document (bytes of JSON text).
pub const MAX_POLICY_BYTES: usize = 16 * 1024;
/// Deepest nesting of a policy document (the top-level object is level 1).
pub const MAX_POLICY_DEPTH: usize = 4;
/// The policy kinds (`policies.kind`).
pub const POLICY_KINDS: &[&str] = &[
    "ai_models",
    "byok",
    "agent_access",
    "auto_send",
    "external_sharing",
    "retention",
    "notification_previews",
];

fn audit_err(_: audit::AuditError) -> ServiceError {
    ServiceError::Internal("audit")
}

fn first_party_only() -> Result<(), ServiceError> {
    if current_agent().is_some() {
        Err(ServiceError::ScopeRequired)
    } else {
        Ok(())
    }
}

fn clean_name(name: &str, what: &'static str) -> Result<String, ServiceError> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > MAX_NAME_CHARS
        || name.chars().any(char::is_control)
    {
        return Err(ServiceError::BadRequest(what));
    }
    Ok(name.to_owned())
}

fn parse_uuid(s: &str) -> Result<Uuid, ServiceError> {
    s.parse()
        .map_err(|_| ServiceError::Internal("unreadable_id"))
}

async fn record(
    tx: &mut sqlx::PgConnection,
    organization: OrganizationId,
    caller: &Caller,
    action: &str,
    target: (&str, Uuid),
    policy_version: Option<i64>,
    request_id: Option<&str>,
) -> Result<(), ServiceError> {
    let mut event = AuditEvent::new(
        organization,
        crate::agents::audit_actor(caller.user),
        action,
        AuditOutcome::Succeeded,
        now_ms(),
    );
    event.target = Some(target);
    event.policy_version = policy_version.and_then(|v| u64::try_from(v).ok());
    event.request_id = request_id;
    audit::record(tx, &event).await.map_err(audit_err)?;
    Ok(())
}

// ------------------------------------------------------------------------------------------------- teams

/// One team member.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TeamMemberView {
    /// The membership.
    pub membership: Uuid,
    /// `lead` or `member`.
    pub role: String,
}

/// One team with its members.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TeamView {
    /// The team.
    pub id: Uuid,
    /// Its name.
    pub name: String,
    /// Its members, oldest first.
    pub members: Vec<TeamMemberView>,
    /// Creation time (Unix ms).
    pub created_at_ms: i64,
    /// Optimistic revision.
    pub revision: i64,
}

type TeamRow = (String, String, i64, i64);

macro_rules! team_columns {
    () => {
        "id::text, name, (extract(epoch FROM created_at) * 1000)::int8, revision"
    };
}

async fn team_members(
    tx: &mut sqlx::PgConnection,
    teams: &[String],
) -> Result<Vec<(String, TeamMemberView)>, ServiceError> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT tm.team_id::text, tm.membership_id::text, tm.role
           FROM team_members tm JOIN memberships m ON m.id = tm.membership_id
          WHERE tm.team_id = ANY($1::uuid[]) AND m.status <> 'removed' AND m.deleted_at IS NULL
          ORDER BY tm.team_id, tm.created_at, tm.membership_id",
    )
    .bind(teams)
    .fetch_all(&mut *tx)
    .await?;
    rows.into_iter()
        .map(|(t, m, role)| {
            Ok((
                t,
                TeamMemberView {
                    membership: parse_uuid(&m)?,
                    role,
                },
            ))
        })
        .collect()
}

async fn team_views(
    tx: &mut sqlx::PgConnection,
    rows: Vec<TeamRow>,
) -> Result<Vec<TeamView>, ServiceError> {
    let ids: Vec<String> = rows.iter().map(|r| r.0.clone()).collect();
    let mut members = team_members(tx, &ids).await?;
    rows.into_iter()
        .map(|(id, name, created_at_ms, revision)| {
            let mine = members
                .iter()
                .filter(|(t, _)| *t == id)
                .map(|(_, m)| m.clone())
                .collect();
            members.retain(|(t, _)| *t != id);
            Ok(TeamView {
                id: parse_uuid(&id)?,
                name,
                members: mine,
                created_at_ms,
                revision,
            })
        })
        .collect()
}

/// Locks a live team of the request organization (`404` otherwise).
async fn lock_team(tx: &mut sqlx::PgConnection, team: Uuid) -> Result<TeamRow, ServiceError> {
    let row: Option<TeamRow> = sqlx::query_as(concat!(
        "SELECT ",
        team_columns!(),
        " FROM teams WHERE id = $1::uuid AND deleted_at IS NULL FOR UPDATE"
    ))
    .bind(team.to_string())
    .fetch_optional(&mut *tx)
    .await?;
    row.ok_or(ServiceError::NotFound)
}

async fn reload_team(tx: &mut sqlx::PgConnection, team: Uuid) -> Result<TeamView, ServiceError> {
    let row: TeamRow = sqlx::query_as(concat!(
        "SELECT ",
        team_columns!(),
        " FROM teams WHERE id = $1::uuid"
    ))
    .bind(team.to_string())
    .fetch_one(&mut *tx)
    .await?;
    let mut views = team_views(tx, vec![row]).await?;
    views.pop().ok_or(ServiceError::Internal("team"))
}

/// Whether `membership` is an active or invited, undeleted membership of the request organization.
async fn live_membership(
    tx: &mut sqlx::PgConnection,
    membership: Uuid,
) -> Result<bool, ServiceError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM memberships
                         WHERE id = $1::uuid AND status IN ('active', 'invited') AND deleted_at IS NULL)",
    )
    .bind(membership.to_string())
    .fetch_one(&mut *tx)
    .await?)
}

async fn live_team(tx: &mut sqlx::PgConnection, team: Uuid) -> Result<bool, ServiceError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM teams WHERE id = $1::uuid AND deleted_at IS NULL)",
    )
    .bind(team.to_string())
    .fetch_one(&mut *tx)
    .await?)
}

// ------------------------------------------------------------------------------------------------- grants

/// A grant to create.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewMailboxGrant {
    /// The account.
    pub account: MailboxAccountId,
    /// `member` or `team`.
    pub grantee_type: String,
    /// The membership or team.
    pub grantee: Uuid,
    /// `read`, `draft`, `send_as`, `send_on_behalf` or `manage`.
    pub scope: String,
    /// Optional expiry (Unix ms), in the future.
    pub expires_at_ms: Option<i64>,
}

impl NewMailboxGrant {
    /// SHA-256 over the request, length-prefixed fields (no ambiguity between fields): what an `Idempotency-Key`
    /// is bound to.
    fn digest(&self) -> Vec<u8> {
        let mut h = Sha256::new();
        let mut field = |b: &[u8]| {
            h.update((b.len() as u64).to_be_bytes());
            h.update(b);
        };
        field(self.account.to_string().as_bytes());
        field(self.grantee_type.as_bytes());
        field(self.grantee.to_string().as_bytes());
        field(self.scope.as_bytes());
        match self.expires_at_ms {
            Some(e) => field(&e.to_be_bytes()),
            None => field(&[]),
        }
        h.finalize().to_vec()
    }
}

/// One mailbox grant as listed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MailboxGrantView {
    /// The grant.
    pub id: Uuid,
    /// The account.
    pub account: Uuid,
    /// `member` or `team`.
    pub grantee_type: String,
    /// The membership or team.
    pub grantee: Uuid,
    /// The grant scope.
    pub scope: String,
    /// Who granted it.
    pub granted_by: Uuid,
    /// Expiry (Unix ms).
    pub expires_at_ms: Option<i64>,
    /// Revocation (Unix ms).
    pub revoked_at_ms: Option<i64>,
    /// Creation (Unix ms).
    pub created_at_ms: i64,
    /// Optimistic revision.
    pub revision: i64,
}

type GrantRow = (
    String,
    String,
    String,
    String,
    String,
    String,
    Option<i64>,
    Option<i64>,
    i64,
    i64,
);

macro_rules! grant_columns {
    () => {
        "g.id::text, g.mailbox_account_id::text, g.grantee_type,
    coalesce(g.grantee_membership_id, g.grantee_team_id)::text, g.scope, g.granted_by_membership_id::text,
    (extract(epoch FROM g.expires_at) * 1000)::int8, (extract(epoch FROM g.revoked_at) * 1000)::int8,
    (extract(epoch FROM g.created_at) * 1000)::int8, g.revision"
    };
}

/// The live `manage` grants of `$N` (a membership), directly or through a team — the accounts it manages.
macro_rules! managed_accounts {
    ($m:literal) => {
        concat!(
            "SELECT mg.mailbox_account_id FROM mailbox_grants mg
              WHERE mg.revoked_at IS NULL AND (mg.expires_at IS NULL OR mg.expires_at > now())
                AND mg.scope = 'manage'
                AND ((mg.grantee_type = 'member' AND mg.grantee_membership_id = ",
            $m,
            "::uuid)
                  OR (mg.grantee_type = 'team' AND EXISTS (
                          SELECT 1 FROM team_members tm
                           WHERE tm.team_id = mg.grantee_team_id AND tm.membership_id = ",
            $m,
            "::uuid)))"
        )
    };
}

fn grant_view(r: GrantRow) -> Result<MailboxGrantView, ServiceError> {
    Ok(MailboxGrantView {
        id: parse_uuid(&r.0)?,
        account: parse_uuid(&r.1)?,
        grantee_type: r.2,
        grantee: parse_uuid(&r.3)?,
        scope: r.4,
        granted_by: parse_uuid(&r.5)?,
        expires_at_ms: r.6,
        revoked_at_ms: r.7,
        created_at_ms: r.8,
        revision: r.9,
    })
}

/// Binds the recorded `Idempotency-Key` row `request` to the grant it answered.
async fn answer_grant_request(
    tx: &mut sqlx::PgConnection,
    request: &str,
    grant: Uuid,
) -> Result<(), ServiceError> {
    sqlx::query(
        "UPDATE mailbox_grant_requests SET mailbox_grant_id = $2::uuid WHERE id = $1::uuid",
    )
    .bind(request)
    .bind(grant.to_string())
    .execute(&mut *tx)
    .await?;
    Ok(())
}

// ------------------------------------------------------------------------------------------------- policies

/// A policy to set (`PUT /v1/policies`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyChange {
    /// `organization`, `team` or `user`.
    pub scope: String,
    /// The team, for `team`.
    pub team: Option<Uuid>,
    /// The membership, for `user`.
    pub membership: Option<Uuid>,
    /// One of [`POLICY_KINDS`].
    pub kind: String,
    /// JSON text of the document (an object).
    pub document: String,
    /// Whether it is in force.
    pub enabled: bool,
    /// The stored revision the change is based on.
    pub expected_revision: Option<i64>,
}

/// One live policy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyView {
    /// The policy.
    pub id: Uuid,
    /// `organization`, `team` or `user`.
    pub scope: String,
    /// The team, for `team`.
    pub team: Option<Uuid>,
    /// The membership, for `user`.
    pub membership: Option<Uuid>,
    /// The kind.
    pub kind: String,
    /// JSON text of the document.
    pub document: String,
    /// Whether it is in force.
    pub enabled: bool,
    /// Last change (Unix ms).
    pub updated_at_ms: i64,
    /// The policy version.
    pub revision: i64,
}

type PolicyRow = (
    String,
    String,
    Option<String>,
    Option<String>,
    String,
    String,
    bool,
    i64,
    i64,
);

macro_rules! policy_columns {
    () => {
        "p.id::text, p.scope, p.team_id::text, p.membership_id::text, p.kind, p.document::text,
    p.enabled, (extract(epoch FROM p.updated_at) * 1000)::int8, p.revision"
    };
}

fn policy_view(r: PolicyRow) -> Result<PolicyView, ServiceError> {
    Ok(PolicyView {
        id: parse_uuid(&r.0)?,
        scope: r.1,
        team: r.2.as_deref().map(parse_uuid).transpose()?,
        membership: r.3.as_deref().map(parse_uuid).transpose()?,
        kind: r.4,
        document: r.5,
        enabled: r.6,
        updated_at_ms: r.7,
        revision: r.8,
    })
}

fn depth(v: &serde_json::Value) -> usize {
    match v {
        serde_json::Value::Object(m) => 1 + m.values().map(depth).max().unwrap_or(0),
        serde_json::Value::Array(a) => 1 + a.iter().map(depth).max().unwrap_or(0),
        _ => 0,
    }
}

/// Checks a policy document against its kind (`422 invalid_policy` with a code otherwise). Nothing in it is ever
/// evaluated as code, regex or SQL.
pub fn validate_policy_document(kind: &str, text: &str) -> Result<(), ServiceError> {
    if text.len() > MAX_POLICY_BYTES {
        return Err(ServiceError::InvalidPolicy("document_too_large"));
    }
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|_| ServiceError::InvalidPolicy("document_not_json"))?;
    if !value.is_object() {
        return Err(ServiceError::InvalidPolicy("document_not_object"));
    }
    if depth(&value) > MAX_POLICY_DEPTH {
        return Err(ServiceError::InvalidPolicy("document_too_deep"));
    }
    let matches = match kind {
        ai_gateway::policy::AI_MODELS_KIND | ai_gateway::policy::BYOK_KIND => {
            // The gateway's own reader decides: a document it cannot read would switch AI off (fail closed).
            let policy = ai_gateway::AiPolicy::from_records([ai_gateway::PolicyRecord {
                id: "candidate",
                kind,
                revision: 1,
                document: text,
            }]);
            policy.organization_denial() != Some(ai_gateway::PolicyDenial::PolicyInvalid)
        }
        "notification_previews" => value.as_object().is_some_and(|m| {
            m.len() == 1 && m.get("allowed").is_some_and(serde_json::Value::is_boolean)
        }),
        _ => true,
    };
    if matches {
        Ok(())
    } else {
        Err(ServiceError::InvalidPolicy("document_does_not_match_kind"))
    }
}

/// The target of a policy change, shape-checked (`400` when a target is in the wrong place for the scope).
fn policy_target(change: &PolicyChange) -> Result<(), ServiceError> {
    let ok = match change.scope.as_str() {
        "organization" => change.team.is_none() && change.membership.is_none(),
        "team" => change.team.is_some() && change.membership.is_none(),
        "user" => change.membership.is_some() && change.team.is_none(),
        _ => return Err(ServiceError::BadRequest("unknown policy scope")),
    };
    if !ok {
        return Err(ServiceError::BadRequest(
            "team_id goes with scope team, membership_id with scope user, neither with organization",
        ));
    }
    if !POLICY_KINDS.contains(&change.kind.as_str()) {
        return Err(ServiceError::BadRequest("unknown policy kind"));
    }
    if change.expected_revision.is_some_and(|r| r < 1) {
        return Err(ServiceError::BadRequest(
            "expected_revision must be at least 1",
        ));
    }
    Ok(())
}

impl Service {
    // --------------------------------------------------------------------------------------------- organizations

    /// `GET /v1/organizations`: the caller's organizations (personal first), as `GET /v1/me` lists them.
    pub async fn list_organizations(
        &self,
        caller: &Caller,
    ) -> Result<Vec<MembershipSummary>, ServiceError> {
        first_party_only()?;
        Ok(self.me(caller).await?.organizations)
    }

    /// `POST /v1/organizations`: a company organization owned by the caller (idempotent by owner and name).
    pub async fn create_organization(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        name: &str,
    ) -> Result<MembershipSummary, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        let name = clean_name(name, "name must be 1-200 characters")?;
        let mut auth = self.begin(caller, Permission::OrganizationRead).await?;
        self.charge(&auth, None)?;
        let region: String =
            sqlx::query_scalar("SELECT data_region FROM organizations WHERE id = $1::uuid")
                .bind(auth.context.organization.to_string())
                .fetch_one(&mut *auth.tx)
                .await?;
        drop(auth);

        let organization = OrganizationId::from_uuid(new_id()?);
        let mut tx = tenancy::scoped(&self.pool, organization, Some(caller.user)).await?;
        // Serializes this user's creations, so the same-name check below sees a concurrent one once committed.
        let locked: Option<String> = sqlx::query_scalar(
            "SELECT id::text FROM users WHERE id = $1::uuid AND status = 'active' AND deleted_at IS NULL FOR UPDATE",
        )
        .bind(caller.user.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        if locked.is_none() {
            return Err(ServiceError::NotFound);
        }
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT organization_id::text FROM towhom_user_organizations()
              WHERE kind = 'company' AND role = 'owner' AND name = $1
              ORDER BY organization_id LIMIT 1",
        )
        .bind(&name)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(o) = existing {
            tx.rollback().await?;
            return Ok(MembershipSummary {
                organization: o
                    .parse()
                    .map_err(|_| ServiceError::Internal("unreadable_id"))?,
                kind: OrgKind::Company,
                name,
                role: OrgRole::Owner,
            });
        }
        sqlx::query(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ($1::uuid, 'company', $2, $3)",
        )
        .bind(organization.to_string())
        .bind(&name)
        .bind(&region)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO memberships (id, organization_id, user_id, role, status)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'owner', 'active')",
        )
        .bind(new_id()?.to_string())
        .bind(organization.to_string())
        .bind(caller.user.to_string())
        .execute(&mut *tx)
        .await?;
        record(
            &mut tx,
            organization,
            caller,
            "organization.create",
            ("organization", organization.uuid()),
            None,
            request_id,
        )
        .await?;
        tx.commit().await?;
        Ok(MembershipSummary {
            organization,
            kind: OrgKind::Company,
            name,
            role: OrgRole::Owner,
        })
    }

    // --------------------------------------------------------------------------------------------- teams

    /// `GET /v1/teams`: the organization's live teams with their members, by name.
    pub async fn list_teams(&self, caller: &Caller) -> Result<Vec<TeamView>, ServiceError> {
        first_party_only()?;
        let mut auth = self.begin(caller, Permission::MembersRead).await?;
        self.charge(&auth, None)?;
        let rows: Vec<TeamRow> = sqlx::query_as(concat!(
            "SELECT ",
            team_columns!(),
            " FROM teams WHERE deleted_at IS NULL ORDER BY name, id LIMIT $1"
        ))
        .bind(MAX_LISTED_TEAMS)
        .fetch_all(&mut *auth.tx)
        .await?;
        team_views(&mut auth.tx, rows).await
    }

    /// `POST /v1/teams`: creates a team, or answers the live team of that name.
    pub async fn create_team(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        name: &str,
    ) -> Result<TeamView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        let name = clean_name(name, "name must be 1-200 characters")?;
        let mut auth = self.begin(caller, Permission::TeamsManage).await?;
        self.charge(&auth, None)?;
        let organization = auth.context.organization;
        let id = new_id()?;
        let created: Option<String> = sqlx::query_scalar(
            "INSERT INTO teams (id, organization_id, name) VALUES ($1::uuid, $2::uuid, $3)
             ON CONFLICT (organization_id, name) WHERE deleted_at IS NULL DO NOTHING
             RETURNING id::text",
        )
        .bind(id.to_string())
        .bind(organization.to_string())
        .bind(&name)
        .fetch_optional(&mut *auth.tx)
        .await?;
        let team = match created {
            Some(_) => {
                record(
                    &mut auth.tx,
                    organization,
                    caller,
                    "team.create",
                    ("team", id),
                    None,
                    request_id,
                )
                .await?;
                id
            }
            None => {
                let t: String = sqlx::query_scalar(
                    "SELECT id::text FROM teams WHERE name = $1 AND deleted_at IS NULL",
                )
                .bind(&name)
                .fetch_one(&mut *auth.tx)
                .await?;
                parse_uuid(&t)?
            }
        };
        let view = reload_team(&mut auth.tx, team).await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `PUT /v1/teams/{team}/members/{membership}`: the membership is in the team with `role` (desired state).
    pub async fn put_team_member(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        team: Uuid,
        membership: Uuid,
        role: &str,
    ) -> Result<TeamView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        if tenancy::authz::TeamRole::parse(role).is_none() {
            return Err(ServiceError::BadRequest("role must be lead or member"));
        }
        let mut auth = self.begin(caller, Permission::TeamsManage).await?;
        self.charge(&auth, None)?;
        lock_team(&mut auth.tx, team).await?;
        if !live_membership(&mut auth.tx, membership).await? {
            return Err(ServiceError::NotFound);
        }
        let current: Option<String> = sqlx::query_scalar(
            "SELECT role FROM team_members WHERE team_id = $1::uuid AND membership_id = $2::uuid FOR UPDATE",
        )
        .bind(team.to_string())
        .bind(membership.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        match current.as_deref() {
            Some(r) if r == role => {}
            Some(_) => {
                sqlx::query(
                    "UPDATE team_members SET role = $3 WHERE team_id = $1::uuid AND membership_id = $2::uuid",
                )
                .bind(team.to_string())
                .bind(membership.to_string())
                .bind(role)
                .execute(&mut *auth.tx)
                .await?;
            }
            None => {
                sqlx::query(
                    "INSERT INTO team_members (id, organization_id, team_id, membership_id, role)
                     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5)",
                )
                .bind(new_id()?.to_string())
                .bind(auth.context.organization.to_string())
                .bind(team.to_string())
                .bind(membership.to_string())
                .bind(role)
                .execute(&mut *auth.tx)
                .await?;
            }
        }
        if current.as_deref() != Some(role) {
            let organization = auth.context.organization;
            record(
                &mut auth.tx,
                organization,
                caller,
                "team.member_put",
                ("team", team),
                None,
                request_id,
            )
            .await?;
        }
        let view = reload_team(&mut auth.tx, team).await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `DELETE /v1/teams/{team}/members/{membership}`: takes the membership out of the team.
    pub async fn remove_team_member(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        team: Uuid,
        membership: Uuid,
    ) -> Result<TeamView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        let mut auth = self.begin(caller, Permission::TeamsManage).await?;
        self.charge(&auth, None)?;
        lock_team(&mut auth.tx, team).await?;
        let removed: Option<String> = sqlx::query_scalar(
            "DELETE FROM team_members WHERE team_id = $1::uuid AND membership_id = $2::uuid RETURNING id::text",
        )
        .bind(team.to_string())
        .bind(membership.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        if removed.is_none() {
            return Err(ServiceError::NotFound);
        }
        let organization = auth.context.organization;
        record(
            &mut auth.tx,
            organization,
            caller,
            "team.member_remove",
            ("team", team),
            None,
            request_id,
        )
        .await?;
        let view = reload_team(&mut auth.tx, team).await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    // --------------------------------------------------------------------------------------------- grants

    /// Whether the caller may manage the grants of `account`: an owner or admin for any account of the
    /// organization, anyone else with a live `manage` grant on it. Anything else is `404`.
    async fn require_grant_manager(
        auth: &mut tenancy::authz::Authorized,
        account: MailboxAccountId,
    ) -> Result<(), ServiceError> {
        let allowed = if auth.context.role.allows(Permission::MailboxGrantsManage) {
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM mailbox_accounts WHERE id = $1::uuid)")
                .bind(account.to_string())
                .fetch_one(&mut *auth.tx)
                .await?
        } else {
            let membership = auth.context.membership;
            has_grant(&mut auth.tx, account, membership, MODIFY_SCOPES).await?
        };
        if allowed {
            Ok(())
        } else {
            Err(ServiceError::NotFound)
        }
    }

    /// `GET /v1/mailbox-grants`: the live grants the caller manages, optionally of one account.
    pub async fn list_mailbox_grants(
        &self,
        caller: &Caller,
        account: Option<&str>,
    ) -> Result<Vec<MailboxGrantView>, ServiceError> {
        first_party_only()?;
        let account: Option<MailboxAccountId> = account
            .map(|a| a.parse().map_err(|_| ServiceError::NotFound))
            .transpose()?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        if let Some(a) = account {
            Self::require_grant_manager(&mut auth, a).await?;
        }
        self.charge(&auth, account)?;
        let everyone = auth.context.role.allows(Permission::MailboxGrantsManage);
        let rows: Vec<GrantRow> = sqlx::query_as(concat!(
            "SELECT ",
            grant_columns!(),
            " FROM mailbox_grants g
              WHERE g.revoked_at IS NULL
                AND ($1::uuid IS NULL OR g.mailbox_account_id = $1::uuid)
                AND ($2 OR g.mailbox_account_id IN (",
            managed_accounts!("$3"),
            "))
              ORDER BY g.mailbox_account_id, g.created_at, g.id
              LIMIT $4"
        ))
        .bind(account.map(|a| a.to_string()))
        .bind(everyone)
        .bind(auth.context.membership.to_string())
        .bind(MAX_LISTED_ROWS)
        .fetch_all(&mut *auth.tx)
        .await?;
        rows.into_iter().map(grant_view).collect()
    }

    /// `POST /v1/mailbox-grants`: grants a member or team access to an account (idempotent by state and by key).
    ///
    /// The `Idempotency-Key` is recorded per membership (P14.30, `mailbox_grant_requests`, hashes only) with the
    /// grant it answered — the one inserted or the live grant matched. A retry with the same key and request replays
    /// that grant in its current state, so a delayed retry after a revocation answers the revoked grant and never
    /// restores the access; the same key with another request is `409`.
    pub async fn create_mailbox_grant(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        new: &NewMailboxGrant,
    ) -> Result<MailboxGrantView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        if !READ_SCOPES.contains(&new.scope.as_str()) {
            return Err(ServiceError::BadRequest("unknown grant scope"));
        }
        if !matches!(new.grantee_type.as_str(), "member" | "team") {
            return Err(ServiceError::BadRequest(
                "grantee_type must be member or team",
            ));
        }
        if new.expires_at_ms.is_some_and(|e| e <= now_ms()) {
            return Err(ServiceError::BadRequest(
                "expires_at must lie in the future",
            ));
        }
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        Self::require_grant_manager(&mut auth, new.account).await?;
        self.charge(&auth, Some(new.account))?;
        // Record the key first: a concurrent request with the same key waits here for this one's outcome; an
        // error below rolls the record back with everything else.
        let organization = auth.context.organization;
        let membership = auth.context.membership;
        let key_hash = Sha256::digest(key.as_bytes()).to_vec();
        let digest = new.digest();
        let request: Option<String> = sqlx::query_scalar(
            "INSERT INTO mailbox_grant_requests (id, organization_id, membership_id, key_hash, request_digest)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5)
             ON CONFLICT ON CONSTRAINT mailbox_grant_requests_key_key DO NOTHING
             RETURNING id::text",
        )
        .bind(new_id()?.to_string())
        .bind(organization.to_string())
        .bind(membership.to_string())
        .bind(&key_hash)
        .bind(&digest)
        .fetch_optional(&mut *auth.tx)
        .await?;
        let Some(request) = request else {
            let (earlier, answered): (Vec<u8>, Option<String>) = sqlx::query_as(
                "SELECT request_digest, mailbox_grant_id::text FROM mailbox_grant_requests
                  WHERE organization_id = $1::uuid AND membership_id = $2::uuid AND key_hash = $3",
            )
            .bind(organization.to_string())
            .bind(membership.to_string())
            .bind(&key_hash)
            .fetch_one(&mut *auth.tx)
            .await?;
            if earlier != digest {
                return Err(ServiceError::Conflict);
            }
            let row: GrantRow = sqlx::query_as(concat!(
                "SELECT ",
                grant_columns!(),
                " FROM mailbox_grants g WHERE g.id = $1::uuid"
            ))
            .bind(answered.ok_or(ServiceError::Internal("unanswered_grant_request"))?)
            .fetch_one(&mut *auth.tx)
            .await?;
            let view = grant_view(row)?;
            auth.tx.commit().await?;
            return Ok(view);
        };
        let grantee_live = if new.grantee_type == "member" {
            live_membership(&mut auth.tx, new.grantee).await?
        } else {
            live_team(&mut auth.tx, new.grantee).await?
        };
        if !grantee_live {
            return Err(ServiceError::NotFound);
        }
        let existing: Option<GrantRow> = sqlx::query_as(concat!(
            "SELECT ",
            grant_columns!(),
            " FROM mailbox_grants g
              WHERE g.mailbox_account_id = $1::uuid AND g.grantee_type = $2
                AND coalesce(g.grantee_membership_id, g.grantee_team_id) = $3::uuid AND g.scope = $4
                AND g.revoked_at IS NULL
              FOR UPDATE"
        ))
        .bind(new.account.to_string())
        .bind(&new.grantee_type)
        .bind(new.grantee.to_string())
        .bind(&new.scope)
        .fetch_optional(&mut *auth.tx)
        .await?;
        if let Some(row) = existing {
            let view = grant_view(row)?;
            if view.expires_at_ms != new.expires_at_ms {
                return Err(ServiceError::Conflict);
            }
            answer_grant_request(&mut auth.tx, &request, view.id).await?;
            auth.tx.commit().await?;
            return Ok(view);
        }
        let (member, team) = if new.grantee_type == "member" {
            (Some(new.grantee.to_string()), None)
        } else {
            (None, Some(new.grantee.to_string()))
        };
        let row: Result<GrantRow, sqlx::Error> = sqlx::query_as(concat!("INSERT INTO mailbox_grants AS g (id, organization_id, mailbox_account_id, grantee_type,
                                              grantee_membership_id, grantee_team_id, scope,
                                              granted_by_membership_id, expires_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6::uuid, $7, $8::uuid,
                     timestamptz 'epoch' + $9::int8 * interval '1 millisecond')
             RETURNING ", grant_columns!()))
        .bind(new_id()?.to_string())
        .bind(auth.context.organization.to_string())
        .bind(new.account.to_string())
        .bind(&new.grantee_type)
        .bind(member)
        .bind(team)
        .bind(&new.scope)
        .bind(auth.context.membership.to_string())
        .bind(new.expires_at_ms)
        .fetch_one(&mut *auth.tx)
        .await;
        let row = match row {
            Ok(r) => r,
            Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
                return Err(ServiceError::Conflict);
            }
            Err(e) => return Err(e.into()),
        };
        let view = grant_view(row)?;
        answer_grant_request(&mut auth.tx, &request, view.id).await?;
        record(
            &mut auth.tx,
            organization,
            caller,
            "mailbox_grant.create",
            ("mailbox_grant", view.id),
            None,
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `DELETE /v1/mailbox-grants/{grant}`: revokes a live grant of an account the caller manages.
    pub async fn revoke_mailbox_grant(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        grant: Uuid,
    ) -> Result<MailboxGrantView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        let account: Option<String> = sqlx::query_scalar(
            "SELECT mailbox_account_id::text FROM mailbox_grants
              WHERE id = $1::uuid AND revoked_at IS NULL FOR UPDATE",
        )
        .bind(grant.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        let account: MailboxAccountId = account
            .ok_or(ServiceError::NotFound)?
            .parse()
            .map_err(|_| ServiceError::Internal("unreadable_id"))?;
        Self::require_grant_manager(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let row: GrantRow = sqlx::query_as(concat!(
            "UPDATE mailbox_grants AS g SET revoked_at = now() WHERE g.id = $1::uuid RETURNING ",
            grant_columns!()
        ))
        .bind(grant.to_string())
        .fetch_one(&mut *auth.tx)
        .await?;
        let view = grant_view(row)?;
        let organization = auth.context.organization;
        record(
            &mut auth.tx,
            organization,
            caller,
            "mailbox_grant.revoke",
            ("mailbox_grant", view.id),
            None,
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    // --------------------------------------------------------------------------------------------- policies

    /// `GET /v1/policies`: every live policy for owners and admins, the ones that apply to the caller otherwise.
    pub async fn list_policies(&self, caller: &Caller) -> Result<Vec<PolicyView>, ServiceError> {
        first_party_only()?;
        let mut auth = self.begin(caller, Permission::PoliciesRead).await?;
        self.charge(&auth, None)?;
        let everyone = auth.context.role.allows(Permission::PoliciesManage);
        let rows: Vec<PolicyRow> = sqlx::query_as(concat!(
            "SELECT ",
            policy_columns!(),
            " FROM policies p
              WHERE p.deleted_at IS NULL
                AND ($1 OR p.scope = 'organization'
                     OR (p.scope = 'user' AND p.membership_id = $2::uuid)
                     OR (p.scope = 'team' AND EXISTS (
                             SELECT 1 FROM team_members tm
                              WHERE tm.team_id = p.team_id AND tm.membership_id = $2::uuid)))
              ORDER BY p.kind, p.scope, p.id
              LIMIT $3"
        ))
        .bind(everyone)
        .bind(auth.context.membership.to_string())
        .bind(MAX_LISTED_ROWS)
        .fetch_all(&mut *auth.tx)
        .await?;
        rows.into_iter().map(policy_view).collect()
    }

    /// `PUT /v1/policies`: sets the one live policy of the change's target and kind.
    pub async fn put_policy(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        change: &PolicyChange,
    ) -> Result<PolicyView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        policy_target(change)?;
        validate_policy_document(&change.kind, &change.document)?;
        let mut auth = self.begin(caller, Permission::PoliciesManage).await?;
        self.charge(&auth, None)?;
        let organization = auth.context.organization;
        let target_live = match (change.team, change.membership) {
            (Some(t), _) => live_team(&mut auth.tx, t).await?,
            (_, Some(m)) => live_membership(&mut auth.tx, m).await?,
            _ => true,
        };
        if !target_live {
            return Err(ServiceError::NotFound);
        }
        // One writer of the organization's policies at a time, so a target never gets two live rows of a kind.
        sqlx::query("SELECT id FROM organizations WHERE id = $1::uuid FOR UPDATE")
            .bind(organization.to_string())
            .execute(&mut *auth.tx)
            .await?;
        let team = change.team.map(|t| t.to_string());
        let membership = change.membership.map(|m| m.to_string());
        let live: Vec<(String, i64, bool, bool)> = sqlx::query_as(
            "SELECT id::text, revision, document = $5::jsonb, enabled FROM policies
              WHERE scope = $1 AND team_id IS NOT DISTINCT FROM $2::uuid
                AND membership_id IS NOT DISTINCT FROM $3::uuid AND kind = $4 AND deleted_at IS NULL
              ORDER BY created_at, id",
        )
        .bind(&change.scope)
        .bind(&team)
        .bind(&membership)
        .bind(&change.kind)
        .bind(&change.document)
        .fetch_all(&mut *auth.tx)
        .await?;
        let stale = ServiceError::PolicyState("stale_revision");
        let id = match live.first() {
            None if change.expected_revision.is_some() => return Err(stale),
            None => {
                let id = new_id()?;
                sqlx::query(
                    "INSERT INTO policies (id, organization_id, scope, team_id, membership_id, kind, document, enabled)
                     VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, $6, $7::jsonb, $8)",
                )
                .bind(id.to_string())
                .bind(organization.to_string())
                .bind(&change.scope)
                .bind(&team)
                .bind(&membership)
                .bind(&change.kind)
                .bind(&change.document)
                .bind(change.enabled)
                .execute(&mut *auth.tx)
                .await?;
                Some(id)
            }
            Some((id, revision, same_document, enabled)) => {
                if change.expected_revision.is_some_and(|r| r != *revision) {
                    return Err(stale);
                }
                // Older duplicates of the same target and kind (written before this endpoint) end here.
                let older: Vec<&String> = live.iter().skip(1).map(|r| &r.0).collect();
                if !older.is_empty() {
                    sqlx::query(
                        "UPDATE policies SET deleted_at = now() WHERE id = ANY($1::uuid[])",
                    )
                    .bind(older)
                    .execute(&mut *auth.tx)
                    .await?;
                }
                let id = parse_uuid(id)?;
                if *same_document && *enabled == change.enabled && live.len() == 1 {
                    let view = self.policy_by_id(&mut auth.tx, id).await?;
                    return Ok(view);
                }
                sqlx::query(
                    "UPDATE policies SET document = $2::jsonb, enabled = $3 WHERE id = $1::uuid",
                )
                .bind(id.to_string())
                .bind(&change.document)
                .bind(change.enabled)
                .execute(&mut *auth.tx)
                .await?;
                Some(id)
            }
        };
        let id = id.ok_or(ServiceError::Internal("policy"))?;
        let view = self.policy_by_id(&mut auth.tx, id).await?;
        record(
            &mut auth.tx,
            organization,
            caller,
            "policy.put",
            ("policy", id),
            Some(view.revision),
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    async fn policy_by_id(
        &self,
        tx: &mut sqlx::PgConnection,
        id: Uuid,
    ) -> Result<PolicyView, ServiceError> {
        let row: PolicyRow = sqlx::query_as(concat!(
            "SELECT ",
            policy_columns!(),
            " FROM policies p WHERE p.id = $1::uuid"
        ))
        .bind(id.to_string())
        .fetch_one(&mut *tx)
        .await?;
        policy_view(row)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_documents_are_checked_against_their_kind() {
        for (kind, doc) in [
            ("ai_models", r#"{"ai_enabled": false}"#),
            ("ai_models", r#"{"allowed_sources": ["managed"]}"#),
            ("byok", r#"{"allowed": false}"#),
            ("notification_previews", r#"{"allowed": true}"#),
            ("retention", r#"{"days": 30, "nested": {"a": [1, 2]}}"#),
        ] {
            assert_eq!(validate_policy_document(kind, doc), Ok(()), "{kind} {doc}");
        }
        for (kind, doc, code) in [
            (
                "ai_models",
                r#"{"ai_enabled": "no"}"#,
                "document_does_not_match_kind",
            ),
            (
                "ai_models",
                r#"{"unknown": 1}"#,
                "document_does_not_match_kind",
            ),
            ("byok", r#"{}"#, "document_does_not_match_kind"),
            (
                "notification_previews",
                r#"{"allowed": "yes"}"#,
                "document_does_not_match_kind",
            ),
            (
                "notification_previews",
                r#"{"allowed": true, "x": 1}"#,
                "document_does_not_match_kind",
            ),
            ("retention", "[]", "document_not_object"),
            ("retention", "not json", "document_not_json"),
            (
                "retention",
                r#"{"a": {"b": {"c": {"d": {}}}}}"#,
                "document_too_deep",
            ),
        ] {
            assert_eq!(
                validate_policy_document(kind, doc),
                Err(ServiceError::InvalidPolicy(code)),
                "{kind} {doc}"
            );
        }
        let big = format!(r#"{{"a": "{}"}}"#, "x".repeat(MAX_POLICY_BYTES));
        assert_eq!(
            validate_policy_document("retention", &big),
            Err(ServiceError::InvalidPolicy("document_too_large"))
        );
    }

    #[test]
    fn policy_targets_match_their_scope() {
        let id: Uuid = "01900000-0000-7000-8000-0000000000aa".parse().unwrap();
        let change = |scope: &str, team: Option<Uuid>, membership: Option<Uuid>| PolicyChange {
            scope: scope.to_owned(),
            team,
            membership,
            kind: "retention".to_owned(),
            document: "{}".to_owned(),
            enabled: true,
            expected_revision: None,
        };
        assert!(policy_target(&change("organization", None, None)).is_ok());
        assert!(policy_target(&change("team", Some(id), None)).is_ok());
        assert!(policy_target(&change("user", None, Some(id))).is_ok());
        for bad in [
            change("organization", Some(id), None),
            change("team", None, None),
            change("team", Some(id), Some(id)),
            change("user", Some(id), None),
            change("everyone", None, None),
        ] {
            assert!(
                matches!(policy_target(&bad), Err(ServiceError::BadRequest(_))),
                "{bad:?}"
            );
        }
    }
}
