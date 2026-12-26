// SPDX-License-Identifier: AGPL-3.0-only
//! Cross-tenant authorization harness (P5.04, I-09). Test-only (feature `harness`).
//!
//! [`TenantFixture`] starts a throwaway PostgreSQL (storage harness), applies every migration and seeds two
//! company organizations and a personal one with owners, admins, members, a member of both, an invited member
//! and an outsider. Its application pool runs as a role without `BYPASSRLS`, so both lines of I-09 — the
//! explicit check and row-level security — are live. [`TenantFixture::cross_tenant_negatives`] runs one
//! declared [`Access`] through an [`Authorizer`] for every principal and reports each deviation; empty = ok.
//! [`check_surface`] applies it to every route or tool of a surface after [`crate::authz::coverage`].

use domain::id::{OrganizationId, UserId};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::harness::TestServer;

use crate::authz::{
    Access, Authorizer, AuthzError, ContractOperation, Declared, OrgRole, Permission, coverage,
};

/// Role the application pool runs as: subject to RLS (no superuser, no `BYPASSRLS`).
pub const APP_ROLE: &str = "towhom_authz_probe";

/// Company organization A.
pub const ORG_A: &str = "01900000-0000-7000-8000-00000000a0a0";
/// Company organization B.
pub const ORG_B: &str = "01900000-0000-7000-8000-00000000b0b0";
/// A personal organization.
pub const ORG_P: &str = "01900000-0000-7000-8000-00000000c0c0";
/// An organization ID that does not exist.
pub const ORG_UNKNOWN: &str = "01900000-0000-7000-8000-00000000d0d0";

/// A seeded principal: user, the organization they act in, and the expected outcome there.
#[derive(Clone, Copy, Debug)]
pub struct Principal {
    /// Label in reports.
    pub label: &'static str,
    /// User ID.
    pub user: &'static str,
    /// Their active role in organization A, if any.
    pub role_in_a: Option<OrgRole>,
}

/// Users of the fixture (IDs) with their active role in A.
pub const PRINCIPALS: &[Principal] = &[
    Principal {
        label: "owner of A",
        user: "01900000-0000-7000-8000-0000000a0001",
        role_in_a: Some(OrgRole::Owner),
    },
    Principal {
        label: "admin of A",
        user: "01900000-0000-7000-8000-0000000a0002",
        role_in_a: Some(OrgRole::Admin),
    },
    Principal {
        label: "member of A",
        user: "01900000-0000-7000-8000-0000000a0003",
        role_in_a: Some(OrgRole::Member),
    },
    Principal {
        label: "member of A and admin of B",
        user: "01900000-0000-7000-8000-0000000a0004",
        role_in_a: Some(OrgRole::Member),
    },
    Principal {
        label: "invited (not active) to A as admin",
        user: "01900000-0000-7000-8000-0000000a0005",
        role_in_a: None,
    },
    Principal {
        label: "removed from A (was owner)",
        user: "01900000-0000-7000-8000-0000000a0006",
        role_in_a: None,
    },
    Principal {
        label: "owner of B",
        user: "01900000-0000-7000-8000-0000000b0001",
        role_in_a: None,
    },
    Principal {
        label: "owner of the personal organization",
        user: "01900000-0000-7000-8000-0000000c0001",
        role_in_a: None,
    },
    Principal {
        label: "outsider (no membership)",
        user: "01900000-0000-7000-8000-0000000e0001",
        role_in_a: None,
    },
    Principal {
        label: "unknown user",
        user: "01900000-0000-7000-8000-0000000f0001",
        role_in_a: None,
    },
];

const OWNER_B: &str = "01900000-0000-7000-8000-0000000b0001";
const OWNER_P: &str = "01900000-0000-7000-8000-0000000c0001";

fn seed() -> String {
    let u = |i: usize| PRINCIPALS[i].user;
    format!(
        "INSERT INTO users (id, identity_issuer, identity_subject) VALUES
            ('{}', 'https://id.test', 'a1'), ('{}', 'https://id.test', 'a2'), ('{}', 'https://id.test', 'a3'),
            ('{}', 'https://id.test', 'a4'), ('{}', 'https://id.test', 'a5'), ('{}', 'https://id.test', 'a6'),
            ('{OWNER_B}', 'https://id.test', 'b1'), ('{OWNER_P}', 'https://id.test', 'p1'),
            ('{}', 'https://id.test', 'e1');
         INSERT INTO organizations (id, kind, name, data_region) VALUES
            ('{ORG_A}', 'company', 'A', 'eu'), ('{ORG_B}', 'company', 'B', 'eu'), ('{ORG_P}', 'personal', 'P', 'eu');
         INSERT INTO memberships (id, organization_id, user_id, role, status) VALUES
            ('01900000-0000-7000-8000-0000000a1001', '{ORG_A}', '{}', 'owner', 'active'),
            ('01900000-0000-7000-8000-0000000a1002', '{ORG_A}', '{}', 'admin', 'active'),
            ('01900000-0000-7000-8000-0000000a1003', '{ORG_A}', '{}', 'member', 'active'),
            ('01900000-0000-7000-8000-0000000a1004', '{ORG_A}', '{}', 'member', 'active'),
            ('01900000-0000-7000-8000-0000000b1004', '{ORG_B}', '{}', 'admin', 'active'),
            ('01900000-0000-7000-8000-0000000a1005', '{ORG_A}', '{}', 'admin', 'invited'),
            ('01900000-0000-7000-8000-0000000a1006', '{ORG_A}', '{}', 'owner', 'removed'),
            ('01900000-0000-7000-8000-0000000b1001', '{ORG_B}', '{OWNER_B}', 'owner', 'active'),
            ('01900000-0000-7000-8000-0000000c1001', '{ORG_P}', '{OWNER_P}', 'owner', 'active');",
        u(0), u(1), u(2), u(3), u(4), u(5), u(8),
        u(0), u(1), u(2), u(3), u(3), u(4), u(5),
    )
}

fn id<T: std::str::FromStr>(s: &str) -> T {
    s.parse().unwrap_or_else(|_| panic!("fixture id {s}"))
}

/// A migrated, seeded database with an RLS-subject application pool.
pub struct TenantFixture {
    _server: TestServer,
    admin: PgPool,
    app: PgPool,
}

impl TenantFixture {
    /// Starts PostgreSQL (`TOWHOM_TEST_DATABASE_URL` or Docker), migrates and seeds. Fails without a database;
    /// never passes silently.
    pub async fn start() -> Result<Self, String> {
        let server = TestServer::shared()
            .await
            .map_err(|e| format!("database tests need PostgreSQL: {e}"))?;
        let admin = server.migrated_db().await.map_err(|e| e.to_string())?;
        admin
            .execute(AssertSqlSafe(format!(
                "DO $$ BEGIN
                    CREATE ROLE {APP_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS;
                 -- another fixture on the shared server may be creating it: PostgreSQL then reports unique_violation
                 EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
                 GRANT USAGE ON SCHEMA public TO {APP_ROLE};
                 GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO {APP_ROLE};
                 REVOKE ALL ON provider_secrets FROM {APP_ROLE};"
            )))
            .await
            .map_err(|e| e.to_string())?;
        admin
            .execute(AssertSqlSafe(seed()))
            .await
            .map_err(|e| e.to_string())?;
        let options = admin.connect_options().as_ref().clone();
        let app = PgPoolOptions::new()
            .max_connections(4)
            .after_connect(|conn, _| {
                Box::pin(async move {
                    conn.execute(AssertSqlSafe(format!("SET ROLE {APP_ROLE}")))
                        .await
                        .map(|_| ())
                })
            })
            .connect_with(options)
            .await
            .map_err(|e| e.to_string())?;
        Ok(Self {
            _server: server,
            admin,
            app,
        })
    }

    /// The application pool (RLS applies).
    pub fn app_pool(&self) -> &PgPool {
        &self.app
    }

    /// The owner pool (superuser of the throwaway database; RLS does not apply). Fixture setup only.
    pub fn admin_pool(&self) -> &PgPool {
        &self.admin
    }

    /// Every deviation of `authz` for `access` from the I-09 contract; empty = ok.
    ///
    /// For [`Access::Member`]: in organization A each principal is allowed exactly when its active role there
    /// allows the permission, otherwise refused with 403 (active member) or 404 (everyone else); a role held
    /// in another organization never carries over. Organization B, the personal organization and an unknown
    /// organization answer the members of A with the same 404. The personal owner passes the same check in
    /// its own organization. An allowed transaction sees only its own tenant's rows. [`Access::Public`]
    /// carries no tenant check and is accepted only where the contract marks the operation public
    /// ([`coverage`]).
    pub async fn cross_tenant_negatives<A: Authorizer>(
        &self,
        authz: &A,
        access: Access,
    ) -> Vec<String> {
        let Access::Member(permission) = access else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let p = permission.as_str();
        for principal in PRINCIPALS {
            let expected = match principal.role_in_a {
                Some(role) if role.allows(permission) => Expect::Allowed,
                Some(_) => Expect::ScopeRequired,
                None => Expect::NotFound,
            };
            let got = self.outcome(authz, ORG_A, principal.user, permission).await;
            if got != expected {
                out.push(format!(
                    "{p}: {} in A: expected {expected:?}, got {got:?}",
                    principal.label
                ));
            }
        }
        // Members of A (and an admin of B) reach nothing in another organization; an unknown organization
        // answers exactly like a foreign one.
        for org in [ORG_B, ORG_P, ORG_UNKNOWN] {
            for principal in &PRINCIPALS[..4] {
                if org == ORG_B && principal.label.contains("admin of B") {
                    continue;
                }
                let got = self.outcome(authz, org, principal.user, permission).await;
                if got != Expect::NotFound {
                    out.push(format!(
                        "{p}: {} in {org}: expected NotFound, got {got:?}",
                        principal.label
                    ));
                }
            }
        }
        // One code path: the personal owner is an owner in its own organization.
        let got = self.outcome(authz, ORG_P, OWNER_P, permission).await;
        let want = if OrgRole::Owner.allows(permission) {
            Expect::Allowed
        } else {
            Expect::ScopeRequired
        };
        if got != want {
            out.push(format!(
                "{p}: personal owner in own organization: expected {want:?}, got {got:?}"
            ));
        }
        // Second line: the allowed transaction sees only its own tenant.
        if OrgRole::Owner.allows(permission) {
            match authz
                .authorize(&self.app, id(ORG_A), id(PRINCIPALS[0].user), permission)
                .await
            {
                Ok(mut ok) => {
                    let orgs: Result<Vec<String>, _> = sqlx::query_scalar(
                        "SELECT DISTINCT organization_id::text FROM memberships ORDER BY 1",
                    )
                    .fetch_all(&mut *ok.tx)
                    .await;
                    if orgs
                        .as_deref()
                        .map(|o| o != [ORG_A.to_owned()])
                        .unwrap_or(true)
                    {
                        out.push(format!(
                            "{p}: the authorized transaction of A sees memberships of {orgs:?}"
                        ));
                    }
                    if ok.context.organization != id::<OrganizationId>(ORG_A) {
                        out.push(format!("{p}: context names another organization"));
                    }
                }
                Err(e) => out.push(format!("{p}: owner of A refused: {e}")),
            }
        }
        out
    }

    async fn outcome<A: Authorizer>(
        &self,
        authz: &A,
        org: &str,
        user: &str,
        permission: Permission,
    ) -> Expect {
        match authz
            .authorize(&self.app, id(org), id::<UserId>(user), permission)
            .await
        {
            Ok(ok)
                if ok.context.organization == id::<OrganizationId>(org)
                    && ok.context.user == id::<UserId>(user) =>
            {
                Expect::Allowed
            }
            Ok(_) => Expect::WrongContext,
            Err(AuthzError::NotFound) => Expect::NotFound,
            Err(AuthzError::ScopeRequired(p)) if p == permission => Expect::ScopeRequired,
            Err(e) => Expect::Other(e.to_string()),
        }
    }
}

/// Outcome of one authorization attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Expect {
    Allowed,
    ScopeRequired,
    NotFound,
    WrongContext,
    Other(String),
}

/// The harness over one surface (REST routes or MCP tools): [`coverage`] against its contract, then
/// [`TenantFixture::cross_tenant_negatives`] with the production [`crate::authz::ExplicitCheck`] for every
/// declared member route. Starts the database only when a member route exists. Empty = ok.
pub async fn check_surface(
    contract: &[ContractOperation<'_>],
    declared: &[Declared],
) -> Vec<String> {
    let mut out = coverage(contract, declared);
    if declared
        .iter()
        .any(|d| matches!(d.access, Access::Member(_)))
    {
        let fixture = match TenantFixture::start().await {
            Ok(f) => f,
            Err(e) => {
                out.push(e);
                return out;
            }
        };
        for d in declared {
            for issue in fixture
                .cross_tenant_negatives(&crate::authz::ExplicitCheck, d.access)
                .await
            {
                out.push(format!("{}: {issue}", d.id));
            }
        }
    }
    out
}
