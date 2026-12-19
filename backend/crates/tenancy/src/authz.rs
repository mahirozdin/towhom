// SPDX-License-Identifier: AGPL-3.0-only
//! Explicit authorization (I-09, ADR-0010): the organization role → permission map, the membership check every
//! request and tool call passes through, personal-organization provisioning and the route coverage rule.
//!
//! Two lines, both always: [`authorize`] checks the caller's active membership and role **explicitly**, and the
//! transaction it hands back is [`crate::scoped`] to that organization, so PostgreSQL row-level security filters
//! every query too. A personal organization goes through exactly the same code (one code path, D-23).
//!
//! Denials never reveal existence: a foreign, unknown or deleted organization, a non-member, an invited or
//! removed member all get the same [`AuthzError::NotFound`] (404). Only an active member whose role lacks the
//! permission gets [`AuthzError::ScopeRequired`] (403).

use std::future::Future;

use domain::error::{ApiError, ApiErrorCode};
use domain::id::{MembershipId, OrganizationId, UserId};
use sqlx::Transaction;
use sqlx::postgres::{PgPool, Postgres};

/// Organization-level role (ADR-0010).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum OrgRole {
    /// Owns the organization; the only member of a personal organization.
    Owner,
    /// Manages the organization except its deletion.
    Admin,
    /// Ordinary member.
    Member,
}

/// All organization roles.
pub const ORG_ROLES: [OrgRole; 3] = [OrgRole::Owner, OrgRole::Admin, OrgRole::Member];

/// Team-level role (ADR-0010). Team-scoped permissions arrive with mailbox grants (P5.05).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TeamRole {
    /// Leads the team.
    Lead,
    /// Team member.
    Member,
}

/// Organization kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum OrgKind {
    /// Auto-created for one user; exactly one member, its owner.
    Personal,
    /// A team or company organization.
    Company,
}

/// An organization-level permission. The role → permission map ([`OrgRole::allows`]) is the single source; it
/// is extended by adding a variant here and a row to the map.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Permission {
    /// Read the organization itself.
    OrganizationRead,
    /// Rename, change settings, data region or key reference.
    OrganizationManage,
    /// Delete the organization or transfer ownership.
    OrganizationDelete,
    /// List members.
    MembersRead,
    /// Invite, change roles of and remove members.
    MembersManage,
    /// Create, rename and delete teams and their membership.
    TeamsManage,
    /// Read the policies that apply.
    PoliciesRead,
    /// Create and change organization, team and user policies.
    PoliciesManage,
    /// Configure SSO/SCIM and the organization-owned mail OAuth client.
    IdentityManage,
    /// Grant and revoke shared/delegated mailbox access.
    MailboxGrantsManage,
    /// Register and revoke one's own devices.
    OwnDevicesManage,
    /// Read one's own audit events.
    AuditReadOwn,
    /// Read the organization-wide audit trail.
    AuditReadOrganization,
    /// Read mailbox metadata (snapshot, changes, operations, live channel). Every role holds it; which accounts
    /// a member reaches is decided per account by a live mailbox grant (P5.13).
    MailboxRead,
    /// Change mailbox state through actions. Every role holds it; the account additionally needs a live
    /// `manage` grant for the member (P5.13).
    MailboxModify,
}

/// All permissions, for exhaustive tests and the harness.
pub const PERMISSIONS: [Permission; 15] = [
    Permission::OrganizationRead,
    Permission::OrganizationManage,
    Permission::OrganizationDelete,
    Permission::MembersRead,
    Permission::MembersManage,
    Permission::TeamsManage,
    Permission::PoliciesRead,
    Permission::PoliciesManage,
    Permission::IdentityManage,
    Permission::MailboxGrantsManage,
    Permission::OwnDevicesManage,
    Permission::AuditReadOwn,
    Permission::AuditReadOrganization,
    Permission::MailboxRead,
    Permission::MailboxModify,
];

impl Permission {
    /// Stable name (logs, audit `action` prefix, error detail).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OrganizationRead => "organization.read",
            Self::OrganizationManage => "organization.manage",
            Self::OrganizationDelete => "organization.delete",
            Self::MembersRead => "members.read",
            Self::MembersManage => "members.manage",
            Self::TeamsManage => "teams.manage",
            Self::PoliciesRead => "policies.read",
            Self::PoliciesManage => "policies.manage",
            Self::IdentityManage => "identity.manage",
            Self::MailboxGrantsManage => "mailbox_grants.manage",
            Self::OwnDevicesManage => "devices.own",
            Self::AuditReadOwn => "audit.read_own",
            Self::AuditReadOrganization => "audit.read_organization",
            Self::MailboxRead => "mailbox.read",
            Self::MailboxModify => "mailbox.modify",
        }
    }
}

impl OrgRole {
    /// The stored name (`memberships.role`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Admin => "admin",
            Self::Member => "member",
        }
    }

    /// Parses a stored name.
    pub fn parse(name: &str) -> Option<Self> {
        ORG_ROLES.into_iter().find(|r| r.as_str() == name)
    }

    /// The role → permission map. Owner: everything. Admin: everything but deleting the organization. Member:
    /// read the organization, its members and policies, manage own devices, read own audit events, read and
    /// modify mailboxes (each account still needs a live grant).
    pub fn allows(self, permission: Permission) -> bool {
        use Permission as P;
        match self {
            Self::Owner => true,
            Self::Admin => !matches!(permission, P::OrganizationDelete),
            Self::Member => matches!(
                permission,
                P::OrganizationRead
                    | P::MembersRead
                    | P::PoliciesRead
                    | P::OwnDevicesManage
                    | P::AuditReadOwn
                    | P::MailboxRead
                    | P::MailboxModify
            ),
        }
    }
}

impl TeamRole {
    /// The stored name (`team_members.role`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Lead => "lead",
            Self::Member => "member",
        }
    }

    /// Parses a stored name.
    pub fn parse(name: &str) -> Option<Self> {
        [Self::Lead, Self::Member]
            .into_iter()
            .find(|r| r.as_str() == name)
    }
}

impl OrgKind {
    /// The stored name (`organizations.kind`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Personal => "personal",
            Self::Company => "company",
        }
    }

    /// Parses a stored name.
    pub fn parse(name: &str) -> Option<Self> {
        [Self::Personal, Self::Company]
            .into_iter()
            .find(|k| k.as_str() == name)
    }
}

/// Who is acting, in which organization, with which role. Only [`authorize`] builds one from the database.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AuthContext {
    /// The organization of the request.
    pub organization: OrganizationId,
    /// Its kind.
    pub organization_kind: OrgKind,
    /// The acting user.
    pub user: UserId,
    /// The user's membership in the organization.
    pub membership: MembershipId,
    /// The membership's role.
    pub role: OrgRole,
}

/// A passed authorization: the context and a transaction scoped to its organization and user (RLS active).
pub struct Authorized {
    /// Who may do what.
    pub context: AuthContext,
    /// Tenant-scoped transaction for the request's work; dropping it rolls back.
    pub tx: Transaction<'static, Postgres>,
}

impl std::fmt::Debug for Authorized {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Authorized")
            .field("context", &self.context)
            .finish_non_exhaustive()
    }
}

/// A refused authorization.
#[derive(Debug)]
pub enum AuthzError {
    /// Not visible to this caller (foreign, unknown or deleted organization; not an active member). 404.
    NotFound,
    /// An active member whose role lacks the permission. 403.
    ScopeRequired(Permission),
    /// The check could not run (database error, unreadable stored role). 500; fails closed.
    Internal(String),
}

impl AuthzError {
    /// The API mapping (codes from `contracts/openapi.yaml` `ErrorCode`).
    pub fn api_error(&self) -> ApiError {
        let (code, retryable) = match self {
            Self::NotFound => (ApiErrorCode::NotFound, false),
            Self::ScopeRequired(_) => (ApiErrorCode::ScopeRequired, false),
            Self::Internal(_) => (ApiErrorCode::Internal, true),
        };
        ApiError { code, retryable }
    }
}

impl std::fmt::Display for AuthzError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound => f.write_str("not found"),
            Self::ScopeRequired(p) => write!(f, "permission {} required", p.as_str()),
            Self::Internal(e) => write!(f, "authorization failed: {e}"),
        }
    }
}

impl std::error::Error for AuthzError {}

impl From<sqlx::Error> for AuthzError {
    fn from(e: sqlx::Error) -> Self {
        Self::Internal(e.to_string())
    }
}

/// The authorization step a request or tool call runs. [`ExplicitCheck`] is the only production
/// implementation; the trait exists so the cross-tenant harness can prove it catches a broken one.
pub trait Authorizer: Sync {
    /// Authorizes `user` for `permission` in `organization`.
    fn authorize(
        &self,
        pool: &PgPool,
        organization: OrganizationId,
        user: UserId,
        permission: Permission,
    ) -> impl Future<Output = Result<Authorized, AuthzError>> + Send;
}

/// The production authorizer: [`authorize`].
#[derive(Clone, Copy, Debug, Default)]
pub struct ExplicitCheck;

impl Authorizer for ExplicitCheck {
    fn authorize(
        &self,
        pool: &PgPool,
        organization: OrganizationId,
        user: UserId,
        permission: Permission,
    ) -> impl Future<Output = Result<Authorized, AuthzError>> + Send {
        authorize(pool, organization, user, permission)
    }
}

/// The explicit check: `user` must hold an active, undeleted membership in the undeleted `organization`, as an
/// active user, with a role that allows `permission`. Runs inside the tenant-scoped transaction it returns, so
/// RLS applies to the lookup itself and to everything after it.
pub async fn authorize(
    pool: &PgPool,
    organization: OrganizationId,
    user: UserId,
    permission: Permission,
) -> Result<Authorized, AuthzError> {
    let mut tx = crate::scoped(pool, organization, Some(user)).await?;
    let row: Option<(String, String, String)> = sqlx::query_as(
        "SELECT m.id::text, m.role, o.kind
           FROM memberships m
           JOIN organizations o ON o.id = m.organization_id
           JOIN users u ON u.id = m.user_id
          WHERE m.organization_id = $1::uuid AND m.user_id = $2::uuid
            AND m.status = 'active' AND m.deleted_at IS NULL
            AND o.deleted_at IS NULL
            AND u.status = 'active' AND u.deleted_at IS NULL",
    )
    .bind(organization.to_string())
    .bind(user.to_string())
    .fetch_optional(&mut *tx)
    .await?;
    let Some((membership, role, kind)) = row else {
        return Err(AuthzError::NotFound);
    };
    let unreadable = |what: &str| AuthzError::Internal(format!("unreadable stored {what}"));
    let role = OrgRole::parse(&role).ok_or_else(|| unreadable("role"))?;
    let organization_kind = OrgKind::parse(&kind).ok_or_else(|| unreadable("organization kind"))?;
    let membership: MembershipId = membership
        .parse()
        .map_err(|_| unreadable("membership id"))?;
    if !role.allows(permission) {
        return Err(AuthzError::ScopeRequired(permission));
    }
    Ok(Authorized {
        context: AuthContext {
            organization,
            organization_kind,
            user,
            membership,
            role,
        },
        tx,
    })
}

/// An invitee's own membership (P14.01, KR40, ADR-0026) and a transaction scoped to its organization (RLS active).
pub struct Invitee {
    /// The organization that invited the user.
    pub organization: OrganizationId,
    /// Its kind.
    pub organization_kind: OrgKind,
    /// The organization's display name.
    pub organization_name: String,
    /// The invited user (the caller).
    pub user: UserId,
    /// The membership.
    pub membership: MembershipId,
    /// The offered role.
    pub role: OrgRole,
    /// `true` when the membership is still `invited`; `false` when it is already `active` (a repeat accept).
    pub pending: bool,
    /// Tenant-scoped transaction holding the membership row locked; dropping it rolls back.
    pub tx: Transaction<'static, Postgres>,
}

impl std::fmt::Debug for Invitee {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Invitee")
            .field("organization", &self.organization)
            .field("membership", &self.membership)
            .finish_non_exhaustive()
    }
}

/// The invitee check (P14.01, KR40): `user` may act on `membership` only when it is the user's own membership and
/// either still `invited` or already `active`, in an undeleted, active organization, as an active user. The
/// organization comes from the user's own rows (`towhom_user_invitations()` / `towhom_user_organizations()`, both
/// limited to `towhom.user_id`), never from the request; the membership is then re-read and locked inside the
/// transaction scoped to that organization, so RLS applies. Anything else — another user's, a removed, suspended or
/// unknown membership — is [`AuthzError::NotFound`].
pub async fn authorize_invitee(
    pool: &PgPool,
    user: UserId,
    membership: MembershipId,
) -> Result<Invitee, AuthzError> {
    let mut lookup = pool.begin().await?;
    sqlx::query("SELECT set_config($1, $2, true)")
        .bind(crate::USER_SETTING)
        .bind(user.to_string())
        .execute(&mut *lookup)
        .await?;
    let invited: Option<String> = sqlx::query_scalar(
        "SELECT organization_id::text FROM towhom_user_invitations() WHERE membership_id = $1::uuid",
    )
    .bind(membership.to_string())
    .fetch_optional(&mut *lookup)
    .await?;
    lookup.rollback().await?;
    let Some(organization) = invited else {
        // A repeat accept: the membership is already active, so it is one of the user's organizations. Every
        // active membership is found by `authorize` in that organization; only the user's own can match.
        return authorize_active_invitee(pool, user, membership).await;
    };
    let organization: OrganizationId = organization
        .parse()
        .map_err(|_| AuthzError::Internal("unreadable organization id".into()))?;
    lock_own_membership(pool, organization, user, membership).await
}

async fn authorize_active_invitee(
    pool: &PgPool,
    user: UserId,
    membership: MembershipId,
) -> Result<Invitee, AuthzError> {
    let mut lookup = pool.begin().await?;
    sqlx::query("SELECT set_config($1, $2, true)")
        .bind(crate::USER_SETTING)
        .bind(user.to_string())
        .execute(&mut *lookup)
        .await?;
    let organizations: Vec<String> =
        sqlx::query_scalar("SELECT organization_id::text FROM towhom_user_organizations()")
            .fetch_all(&mut *lookup)
            .await?;
    lookup.rollback().await?;
    for organization in organizations {
        let Ok(organization) = organization.parse::<OrganizationId>() else {
            continue;
        };
        match lock_own_membership(pool, organization, user, membership).await {
            Err(AuthzError::NotFound) => continue,
            other => return other,
        }
    }
    Err(AuthzError::NotFound)
}

async fn lock_own_membership(
    pool: &PgPool,
    organization: OrganizationId,
    user: UserId,
    membership: MembershipId,
) -> Result<Invitee, AuthzError> {
    let mut tx = crate::scoped(pool, organization, Some(user)).await?;
    let row: Option<(String, String, String, String)> = sqlx::query_as(
        "SELECT m.role, m.status, o.kind, o.name
           FROM memberships m
           JOIN organizations o ON o.id = m.organization_id
           JOIN users u ON u.id = m.user_id
          WHERE m.id = $1::uuid AND m.organization_id = $2::uuid AND m.user_id = $3::uuid
            AND m.status IN ('invited', 'active') AND m.deleted_at IS NULL
            AND o.deleted_at IS NULL AND o.status = 'active'
            AND u.status = 'active' AND u.deleted_at IS NULL
          FOR UPDATE OF m",
    )
    .bind(membership.to_string())
    .bind(organization.to_string())
    .bind(user.to_string())
    .fetch_optional(&mut *tx)
    .await?;
    let Some((role, status, kind, name)) = row else {
        return Err(AuthzError::NotFound);
    };
    let unreadable = |what: &str| AuthzError::Internal(format!("unreadable stored {what}"));
    Ok(Invitee {
        organization,
        organization_kind: OrgKind::parse(&kind).ok_or_else(|| unreadable("organization kind"))?,
        organization_name: name,
        user,
        membership,
        role: OrgRole::parse(&role).ok_or_else(|| unreadable("role"))?,
        pending: status == "invited",
        tx,
    })
}

/// A new user and the personal organization created for them (IDs from the caller's UUIDv7 generator).
#[derive(Clone, Debug)]
pub struct NewPersonalAccount<'a> {
    /// The new user's ID.
    pub user: UserId,
    /// The personal organization's ID.
    pub organization: OrganizationId,
    /// The owner membership's ID.
    pub membership: MembershipId,
    /// OIDC issuer of the identity (never an email address).
    pub identity_issuer: &'a str,
    /// OIDC subject of the identity.
    pub identity_subject: &'a str,
    /// UI locale.
    pub locale: &'a str,
    /// Display name of the personal organization.
    pub organization_name: &'a str,
    /// Data region of the organization (ADR-0015).
    pub data_region: &'a str,
}

/// Creates a user together with their personal organization and owner membership in one transaction, through
/// the same tenant scope and RLS as every other write. Returns the owner's context.
pub async fn create_personal_organization(
    pool: &PgPool,
    new: &NewPersonalAccount<'_>,
) -> Result<AuthContext, sqlx::Error> {
    let mut tx = crate::scoped(pool, new.organization, Some(new.user)).await?;
    let context = create_personal_organization_in(&mut tx, new).await?;
    tx.commit().await?;
    Ok(context)
}

/// [`create_personal_organization`] inside the caller's transaction, which must be scoped to `new.organization`
/// and `new.user` ([`crate::scoped`]): the caller commits, so another step (the instance bootstrap claim of P16.10)
/// can succeed or fail together with the new account.
pub async fn create_personal_organization_in(
    tx: &mut sqlx::Transaction<'static, sqlx::Postgres>,
    new: &NewPersonalAccount<'_>,
) -> Result<AuthContext, sqlx::Error> {
    sqlx::query(
        "INSERT INTO users (id, identity_issuer, identity_subject, locale) VALUES ($1::uuid, $2, $3, $4)",
    )
    .bind(new.user.to_string())
    .bind(new.identity_issuer)
    .bind(new.identity_subject)
    .bind(new.locale)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO organizations (id, kind, name, data_region) VALUES ($1::uuid, 'personal', $2, $3)",
    )
    .bind(new.organization.to_string())
    .bind(new.organization_name)
    .bind(new.data_region)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO memberships (id, organization_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'owner', 'active')",
    )
    .bind(new.membership.to_string())
    .bind(new.organization.to_string())
    .bind(new.user.to_string())
    .execute(&mut **tx)
    .await?;
    Ok(AuthContext {
        organization: new.organization,
        organization_kind: OrgKind::Personal,
        user: new.user,
        membership: new.membership,
        role: OrgRole::Owner,
    })
}

/// The authorization a route or MCP tool declares. There is no "unchecked" variant: an operation either is
/// public (no token, no tenant data) or names the permission its explicit check requires.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    /// No token; the operation reveals no tenant data (contract `security: []`, `x-scope: public`).
    Public,
    /// An active member of the request's organization whose role allows the permission.
    Member(Permission),
    /// The deployment operator's token only (P17.15: metrics scrape, cost kill switches). No member or agent
    /// token reaches it, and it acts in no organization's name; it answers aggregate, tenant-free state only.
    Operator,
}

/// One operation of a surface's contract (REST operation or MCP tool).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContractOperation<'a> {
    /// `operationId` or tool name.
    pub id: &'a str,
    /// `true` when the contract marks it public (no token).
    pub public: bool,
}

/// One declared route or tool: its contract ID and authorization.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Declared {
    /// `operationId` or tool name.
    pub id: &'static str,
    /// The authorization it runs.
    pub access: Access,
}

/// The "unchecked route fails" rule: every contract operation has exactly one declared authorization, every
/// declaration names a contract operation, and public in the declaration ⇔ public in the contract. Empty = ok.
pub fn coverage(contract: &[ContractOperation<'_>], declared: &[Declared]) -> Vec<String> {
    let mut out = Vec::new();
    for op in contract {
        let found: Vec<&Declared> = declared.iter().filter(|d| d.id == op.id).collect();
        match found.as_slice() {
            [] => out.push(format!(
                "unchecked operation {}: no declared authorization",
                op.id
            )),
            [d] => match (op.public, d.access) {
                (true, Access::Member(_)) => out.push(format!(
                    "{}: public in the contract but declared member-only",
                    op.id
                )),
                (true, Access::Operator) => out.push(format!(
                    "{}: public in the contract but declared operator-only",
                    op.id
                )),
                (false, Access::Public) => out.push(format!(
                    "{}: needs a token in the contract but declared public",
                    op.id
                )),
                _ => {}
            },
            _ => out.push(format!("{}: declared more than once", op.id)),
        }
    }
    for d in declared {
        if !contract.iter().any(|op| op.id == d.id) {
            out.push(format!("{}: declared but not in the contract", d.id));
        }
    }
    out
}
