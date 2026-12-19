// SPDX-License-Identifier: AGPL-3.0-only
//! P5.04 acceptance: explicit authorization + cross-tenant harness (I-09, ADR-0010; docs/architecture/
//! data-model.md#authorization).
//!
//! * The role → permission map is the documented table (expected values written out from the docs, not read
//!   from the code).
//! * The production check passes the cross-tenant negatives for every permission, through a pool whose role is
//!   subject to RLS; a personal organization goes through the same check.
//! * The harness is shown red once per defect class: an authorizer without the membership check, one that
//!   ignores the role map, one that skips the tenant scope (RLS line), and a contract operation without a
//!   declared authorization ("unchecked route fails").
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::error::ApiErrorCode;
use domain::id::{MembershipId, OrganizationId, UserId};
use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor};
use tenancy::authz::{
    self, Access, AuthContext, Authorized, Authorizer, AuthzError, ContractOperation, Declared,
    ExplicitCheck, NewPersonalAccount, OrgKind, OrgRole, PERMISSIONS, Permission,
};
use tenancy::harness::{TenantFixture, check_surface};

fn id<T: std::str::FromStr>(s: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    s.parse().expect("uuid")
}

#[test]
fn role_map_is_the_documented_table() {
    use Permission as P;
    // (permission, owner, admin, member) — docs/architecture/data-model.md "Role → permission map".
    let table = [
        (P::OrganizationRead, true, true, true),
        (P::OrganizationManage, true, true, false),
        (P::OrganizationDelete, true, false, false),
        (P::MembersRead, true, true, true),
        (P::MembersManage, true, true, false),
        (P::TeamsManage, true, true, false),
        (P::PoliciesRead, true, true, true),
        (P::PoliciesManage, true, true, false),
        (P::IdentityManage, true, true, false),
        (P::MailboxGrantsManage, true, true, false),
        (P::OwnDevicesManage, true, true, true),
        (P::AuditReadOwn, true, true, true),
        (P::AuditReadOrganization, true, true, false),
        // P5.13: mailbox access is decided per account by grants; every active member may try.
        (P::MailboxRead, true, true, true),
        (P::MailboxModify, true, true, true),
    ];
    assert_eq!(
        table.len(),
        PERMISSIONS.len(),
        "every permission is in the table"
    );
    for (p, owner, admin, member) in table {
        assert_eq!(OrgRole::Owner.allows(p), owner, "owner {}", p.as_str());
        assert_eq!(OrgRole::Admin.allows(p), admin, "admin {}", p.as_str());
        assert_eq!(OrgRole::Member.allows(p), member, "member {}", p.as_str());
    }
    for r in ["owner", "admin", "member"] {
        assert_eq!(OrgRole::parse(r).map(OrgRole::as_str), Some(r));
    }
    assert_eq!(OrgRole::parse("root"), None);
    assert_eq!(OrgRole::parse("Owner"), None);
    assert_eq!(OrgRole::parse(""), None);
}

#[test]
fn denials_map_to_404_and_403() {
    // An ungranted or foreign organization is 404, never 403 (docs/api/rest.md).
    assert_eq!(
        AuthzError::NotFound.api_error().code,
        ApiErrorCode::NotFound
    );
    assert_eq!(
        AuthzError::ScopeRequired(Permission::TeamsManage)
            .api_error()
            .code,
        ApiErrorCode::ScopeRequired
    );
    assert_eq!(
        AuthzError::Internal("x".into()).api_error().code,
        ApiErrorCode::Internal
    );
}

#[test]
fn unchecked_operation_fails_coverage() {
    let op = |id, public| ContractOperation { id, public };
    let contract = [op("getHealth", true), op("listTeams", false)];
    let ok = [
        Declared {
            id: "getHealth",
            access: Access::Public,
        },
        Declared {
            id: "listTeams",
            access: Access::Member(Permission::MembersRead),
        },
    ];
    assert_eq!(authz::coverage(&contract, &ok), Vec::<String>::new());
    // Red: a contract operation with no declared authorization.
    let issues = authz::coverage(&contract, &ok[..1]);
    assert_eq!(
        issues,
        vec!["unchecked operation listTeams: no declared authorization".to_owned()]
    );
    // Red: a token-protected operation declared public, a public one declared member-only.
    let swapped = [
        Declared {
            id: "getHealth",
            access: Access::Member(Permission::OrganizationRead),
        },
        Declared {
            id: "listTeams",
            access: Access::Public,
        },
    ];
    assert_eq!(authz::coverage(&contract, &swapped).len(), 2);
    // P17.15: an operator-only declaration covers a token-protected operation, never a public one.
    let operator = [
        Declared {
            id: "getHealth",
            access: Access::Operator,
        },
        Declared {
            id: "listTeams",
            access: Access::Operator,
        },
    ];
    assert_eq!(
        authz::coverage(&contract, &operator),
        vec!["getHealth: public in the contract but declared operator-only".to_owned()]
    );
    // Red: a declaration with no contract operation, and a duplicate.
    let extra = [
        ok[0],
        ok[1],
        ok[1],
        Declared {
            id: "ghost",
            access: Access::Public,
        },
    ];
    let issues = authz::coverage(&contract, &extra);
    assert!(
        issues
            .iter()
            .any(|i| i == "listTeams: declared more than once"),
        "{issues:?}"
    );
    assert!(
        issues
            .iter()
            .any(|i| i == "ghost: declared but not in the contract"),
        "{issues:?}"
    );
}

/// Broken on purpose: trusts the caller's claim of being an owner (no membership lookup).
struct NoMembershipCheck;
impl Authorizer for NoMembershipCheck {
    async fn authorize(
        &self,
        pool: &PgPool,
        organization: OrganizationId,
        user: UserId,
        _permission: Permission,
    ) -> Result<Authorized, AuthzError> {
        let tx = tenancy::scoped(pool, organization, Some(user)).await?;
        Ok(Authorized {
            context: AuthContext {
                organization,
                organization_kind: OrgKind::Company,
                user,
                membership: id("01900000-0000-7000-8000-000000000001"),
                role: OrgRole::Owner,
            },
            tx,
        })
    }
}

/// Broken on purpose: checks membership but not the role map.
struct RoleBlind;
impl Authorizer for RoleBlind {
    async fn authorize(
        &self,
        pool: &PgPool,
        organization: OrganizationId,
        user: UserId,
        _permission: Permission,
    ) -> Result<Authorized, AuthzError> {
        authz::authorize(pool, organization, user, Permission::OrganizationRead).await
    }
}

/// Broken on purpose: the explicit check passes, but the work runs in an unscoped transaction (RLS line lost).
struct Unscoped;
impl Authorizer for Unscoped {
    async fn authorize(
        &self,
        pool: &PgPool,
        organization: OrganizationId,
        user: UserId,
        permission: Permission,
    ) -> Result<Authorized, AuthzError> {
        let ok = authz::authorize(pool, organization, user, permission).await?;
        let context = ok.context;
        drop(ok);
        Ok(Authorized {
            context,
            tx: pool.begin().await?,
        })
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn cross_tenant_negatives_for_every_permission() {
    let fx = TenantFixture::start()
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    for p in PERMISSIONS {
        assert_eq!(
            fx.cross_tenant_negatives(&ExplicitCheck, Access::Member(p))
                .await,
            Vec::<String>::new(),
            "{}",
            p.as_str()
        );
    }

    // Red once per defect class.
    let leak = fx
        .cross_tenant_negatives(&NoMembershipCheck, Access::Member(Permission::MembersRead))
        .await;
    assert!(
        leak.iter()
            .any(|l| l.contains("owner of B in A: expected NotFound, got Allowed")),
        "{leak:#?}"
    );
    assert!(
        leak.iter()
            .any(|l| l.contains("in 01900000-0000-7000-8000-00000000b0b0")),
        "{leak:#?}"
    );
    let blind = fx
        .cross_tenant_negatives(&RoleBlind, Access::Member(Permission::OrganizationDelete))
        .await;
    assert!(
        blind
            .iter()
            .any(|l| l.contains("member of A in A: expected ScopeRequired, got Allowed")),
        "{blind:#?}"
    );
    assert!(
        blind
            .iter()
            .any(|l| l.contains("member of A and admin of B in A: expected ScopeRequired")),
        "a role in B must not carry into A: {blind:#?}"
    );
    let unscoped = fx
        .cross_tenant_negatives(&Unscoped, Access::Member(Permission::MembersRead))
        .await;
    assert!(
        unscoped
            .iter()
            .any(|l| l.contains("the authorized transaction of A sees memberships of")),
        "{unscoped:#?}"
    );

    // A public operation has no tenant check to run.
    assert!(
        fx.cross_tenant_negatives(&ExplicitCheck, Access::Public)
            .await
            .is_empty()
    );

    personal_organization(&fx).await;
}

async fn personal_organization(fx: &TenantFixture) {
    let app = fx.app_pool();
    let new = NewPersonalAccount {
        user: id("01900000-0000-7000-8000-000000000f10"),
        organization: id("01900000-0000-7000-8000-000000000f20"),
        membership: id("01900000-0000-7000-8000-000000000f30"),
        identity_issuer: "https://id.test",
        identity_subject: "şükrü-ğ",
        locale: "tr",
        organization_name: "Şükrü",
        data_region: "eu",
    };
    // Created through the RLS-subject pool, the same path every write takes.
    let ctx = authz::create_personal_organization(app, &new)
        .await
        .expect("personal org");
    assert_eq!(ctx.role, OrgRole::Owner);
    assert_eq!(ctx.organization_kind, OrgKind::Personal);
    let ok = authz::authorize(
        app,
        new.organization,
        new.user,
        Permission::OrganizationDelete,
    )
    .await
    .expect("owner of the personal organization");
    assert_eq!(ok.context, ctx);
    drop(ok);
    // The same identity cannot sign up twice.
    let again = NewPersonalAccount {
        user: id("01900000-0000-7000-8000-000000000f11"),
        organization: id("01900000-0000-7000-8000-000000000f21"),
        membership: id("01900000-0000-7000-8000-000000000f31"),
        ..new.clone()
    };
    assert!(
        authz::create_personal_organization(app, &again)
            .await
            .is_err()
    );
    // Another user sees nothing of it; a second member is refused by the schema.
    let r = authz::authorize(
        app,
        new.organization,
        id(tenancy::harness::PRINCIPALS[0].user),
        Permission::OrganizationRead,
    )
    .await;
    assert!(matches!(r, Err(AuthzError::NotFound)), "{r:?}");
    let err = fx
        .admin_pool()
        .execute(AssertSqlSafe(format!(
            "INSERT INTO memberships (id, organization_id, user_id, role)
             VALUES ('01900000-0000-7000-8000-000000000f32', '{}', '{}', 'owner')",
            new.organization,
            tenancy::harness::PRINCIPALS[0].user
        )))
        .await
        .expect_err("second member");
    assert!(err.to_string().contains("exactly one member"), "{err}");
    // A suspended user is refused like a stranger.
    fx.admin_pool()
        .execute(AssertSqlSafe(format!(
            "UPDATE users SET status = 'suspended' WHERE id = '{}'",
            new.user
        )))
        .await
        .expect("suspend");
    let r = authz::authorize(
        app,
        new.organization,
        new.user,
        Permission::OrganizationRead,
    )
    .await;
    assert!(matches!(r, Err(AuthzError::NotFound)), "{r:?}");
    let _: MembershipId = ctx.membership;
}

#[tokio::test(flavor = "multi_thread")]
async fn check_surface_runs_coverage_and_negatives() {
    let contract = [ContractOperation {
        id: "listMembers",
        public: false,
    }];
    let ok = [Declared {
        id: "listMembers",
        access: Access::Member(Permission::MembersRead),
    }];
    assert_eq!(check_surface(&contract, &ok).await, Vec::<String>::new());
    assert_eq!(
        check_surface(&contract, &[]).await,
        vec!["unchecked operation listMembers: no declared authorization".to_owned()]
    );
}
