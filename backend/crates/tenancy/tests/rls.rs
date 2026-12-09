// SPDX-License-Identifier: AGPL-3.0-only
//! RLS cross-tenant negative tests for the tenancy schema (P5.03, I-09; docs/quality/testing.md#database-tests).
//!
//! Two company organizations (A, B) and a personal one share a database. Through `tenancy::scoped` as a role
//! that is subject to RLS (not a superuser, no BYPASSRLS), organization A must not read, change, delete or
//! create anything of B; with no scope nothing is visible. The leak check is shown red once by switching RLS off
//! on one table. Composite foreign keys must refuse a row that points into another tenant, and a personal
//! organization accepts exactly one member, its owner.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.
//! Without either the test fails; it never passes silently.

use domain::id::{OrganizationId, UserId};
use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor};
use storage::harness::{self, TestServer};

const PROBE_ROLE: &str = "towhom_rls_probe";

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ORG_P: &str = "01900000-0000-7000-8000-0000000000c0";
const USER_A: &str = "01900000-0000-7000-8000-0000000001a0";
const USER_B: &str = "01900000-0000-7000-8000-0000000001b0";
const USER_AB: &str = "01900000-0000-7000-8000-0000000001ab";
const USER_P: &str = "01900000-0000-7000-8000-0000000001c0";
const MEM_A: &str = "01900000-0000-7000-8000-0000000002a0";
const MEM_AB_IN_A: &str = "01900000-0000-7000-8000-0000000002a1";
const MEM_B: &str = "01900000-0000-7000-8000-0000000002b0";
const MEM_AB_IN_B: &str = "01900000-0000-7000-8000-0000000002b1";
const MEM_P: &str = "01900000-0000-7000-8000-0000000002c0";
const TEAM_A: &str = "01900000-0000-7000-8000-0000000003a0";
const TEAM_B: &str = "01900000-0000-7000-8000-0000000003b0";

/// Two tenants with a row in every tenancy table each, plus a personal organization. Inserted as the superuser
/// that owns the test database (RLS does not apply to it).
fn fixture() -> String {
    let mut sql = format!(
        "INSERT INTO users (id, identity_issuer, identity_subject) VALUES
            ('{USER_A}', 'https://id.test', 'a'), ('{USER_B}', 'https://id.test', 'b'),
            ('{USER_AB}', 'https://id.test', 'ab'), ('{USER_P}', 'https://id.test', 'p');
         INSERT INTO organizations (id, kind, name, data_region) VALUES
            ('{ORG_A}', 'company', 'A', 'eu'), ('{ORG_B}', 'company', 'B', 'eu'),
            ('{ORG_P}', 'personal', 'P', 'eu');
         INSERT INTO memberships (id, organization_id, user_id, role) VALUES
            ('{MEM_A}', '{ORG_A}', '{USER_A}', 'owner'), ('{MEM_AB_IN_A}', '{ORG_A}', '{USER_AB}', 'member'),
            ('{MEM_B}', '{ORG_B}', '{USER_B}', 'owner'), ('{MEM_AB_IN_B}', '{ORG_B}', '{USER_AB}', 'admin'),
            ('{MEM_P}', '{ORG_P}', '{USER_P}', 'owner');
         INSERT INTO teams (id, organization_id, name) VALUES ('{TEAM_A}', '{ORG_A}', 'Sales'),
            ('{TEAM_B}', '{ORG_B}', 'Sales');"
    );
    for (n, (org, team, mem, user)) in [
        (ORG_A, TEAM_A, MEM_A, USER_A),
        (ORG_B, TEAM_B, MEM_B, USER_B),
    ]
    .into_iter()
    .enumerate()
    {
        sql.push_str(&format!(
            "INSERT INTO team_members (id, organization_id, team_id, membership_id, role) VALUES
                ('01900000-0000-7000-8000-00000000040{n}', '{org}', '{team}', '{mem}', 'lead');
             INSERT INTO idp_configs (id, organization_id, type, config_enc) VALUES
                ('01900000-0000-7000-8000-00000000050{n}', '{org}', 'mail_oauth_client', '\\x01'::bytea),
                ('01900000-0000-7000-8000-00000000051{n}', '{org}', 'oidc', '\\x02'::bytea);
             INSERT INTO policies (id, organization_id, scope, team_id, membership_id, kind, document) VALUES
                ('01900000-0000-7000-8000-00000000060{n}', '{org}', 'organization', NULL, NULL, 'byok', '{{}}'),
                ('01900000-0000-7000-8000-00000000061{n}', '{org}', 'team', '{team}', NULL, 'auto_send', '{{}}'),
                ('01900000-0000-7000-8000-00000000062{n}', '{org}', 'user', NULL, '{mem}', 'retention', '{{}}');
             INSERT INTO devices (id, organization_id, user_id, device_id, platform) VALUES
                ('01900000-0000-7000-8000-00000000070{n}', '{org}', '{user}', 'install-1', 'ios');"
        ));
    }
    sql
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    assert_eq!(
        harness::convention_violations(db).await.expect("lint"),
        Vec::<String>::new(),
        "the tenancy schema passes the row-convention and tenant lint"
    );
    // The role is cluster-wide (a shared TOWHOM_TEST_DATABASE_URL server may already have it).
    db.execute(AssertSqlSafe(format!(
        "DO $$ BEGIN
            CREATE ROLE {PROBE_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS;
         EXCEPTION WHEN duplicate_object THEN NULL; END $$;
         GRANT USAGE ON SCHEMA public TO {PROBE_ROLE};
         GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO {PROBE_ROLE};"
    )))
    .await
    .expect("probe role");
    db.execute(AssertSqlSafe(fixture())).await.expect("fixture");
}

fn id<T: std::str::FromStr>(s: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    s.parse().expect("uuid")
}

/// Runs `sql` in a transaction scoped to `org` / `user` as the RLS-subject role; returns the result rows'
/// first column as text, or the error text. The transaction is rolled back.
async fn as_tenant(
    db: &PgPool,
    org: Option<&str>,
    user: Option<&str>,
    sql: &str,
) -> Result<Vec<String>, String> {
    let mut tx = match org {
        Some(o) => tenancy::scoped(db, id::<OrganizationId>(o), user.map(id::<UserId>))
            .await
            .expect("scope"),
        None => db.begin().await.expect("begin"),
    };
    tx.execute(AssertSqlSafe(format!("SET LOCAL ROLE {PROBE_ROLE}")))
        .await
        .expect("set role");
    let r = sqlx::query_scalar::<_, String>(AssertSqlSafe(sql.to_owned()))
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| e.to_string());
    tx.rollback().await.expect("rollback");
    r
}

/// Every way organization `org` (user `user`) can reach a row of `other` or see a user of `other` that is not
/// its own member (`foreign`); empty = isolated.
async fn leaks(db: &PgPool, org: &str, user: &str, other: &str, foreign: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    let mut tables: Vec<(&str, &str)> = tenancy::TENANT_TABLES
        .iter()
        .map(|t| (*t, "organization_id"))
        .collect();
    tables.push(("organizations", "id"));
    for (table, key) in tables {
        let q = |sql: String| {
            let db = db.clone();
            async move { as_tenant(&db, Some(org), Some(user), &sql).await }
        };
        match q(format!("SELECT {key}::text FROM {table}")).await {
            Ok(rows) if rows.iter().any(|r| r == other) => {
                out.push(format!("{table}: reads {other}"))
            }
            Ok(rows) if rows.is_empty() => out.push(format!("{table}: own rows invisible")),
            Ok(_) => {}
            Err(e) => out.push(format!("{table}: read failed: {e}")),
        }
        let upd = format!(
            "WITH u AS (UPDATE {table} SET {key} = {key} WHERE {key} = '{other}' RETURNING 1)
             SELECT count(*)::text FROM u"
        );
        if q(upd).await != Ok(vec!["0".into()]) {
            out.push(format!("{table}: updates {other}"));
        }
        let del = format!(
            "WITH d AS (DELETE FROM {table} WHERE {key} = '{other}' RETURNING 1) SELECT count(*)::text FROM d"
        );
        if q(del).await != Ok(vec!["0".into()]) {
            out.push(format!("{table}: deletes {other}"));
        }
        // Moving an own row into the other tenant must be refused by the WITH CHECK clause.
        let mv = format!(
            "WITH u AS (UPDATE {table} SET {key} = '{other}' WHERE {key} = '{org}' RETURNING 1)
             SELECT count(*)::text FROM u"
        );
        match q(mv).await {
            Err(e) if e.contains("row-level security") || e.contains("foreign key") => {}
            r => out.push(format!("{table}: moves a row into {other}: {r:?}")),
        }
    }
    // Creating a row owned by the other tenant.
    let inserts = [
        format!(
            "INSERT INTO teams (id, organization_id, name) VALUES ('01900000-0000-7000-8000-000000000999', '{other}', 'x') RETURNING id::text"
        ),
        format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{other}', 'company', 'x', 'eu') RETURNING id::text"
        ),
        format!(
            "INSERT INTO idp_configs (id, organization_id, type, config_enc) VALUES ('01900000-0000-7000-8000-000000000998', '{other}', 'oidc', '\\x00') RETURNING id::text"
        ),
        format!(
            "INSERT INTO policies (id, organization_id, scope, kind, document) VALUES ('01900000-0000-7000-8000-000000000997', '{other}', 'organization', 'byok', '{{}}') RETURNING id::text"
        ),
    ];
    for sql in inserts {
        match as_tenant(db, Some(org), Some(user), &sql).await {
            Err(e) if e.contains("row-level security") || e.contains("duplicate key") => {}
            r => out.push(format!("insert into {other}: {r:?} ({sql})")),
        }
    }
    // Users: only self and members of the current organization.
    let users = as_tenant(
        db,
        Some(org),
        Some(user),
        "SELECT id::text FROM users ORDER BY 1",
    )
    .await;
    match users {
        Ok(u)
            if u.contains(&user.to_owned())
                && u.contains(&USER_AB.to_owned())
                && !u.iter().any(|x| foreign.contains(&x.as_str())) => {}
        r => out.push(format!("users: {r:?}")),
    }
    out
}

async fn isolation(db: &PgPool) {
    assert_eq!(
        leaks(db, ORG_A, USER_A, ORG_B, &[USER_B, USER_P]).await,
        Vec::<String>::new(),
        "A → B"
    );
    assert_eq!(
        leaks(db, ORG_B, USER_B, ORG_A, &[USER_A, USER_P]).await,
        Vec::<String>::new(),
        "B → A"
    );
    // The member of both tenants sees, in A's scope, A's membership of theirs and not B's.
    let mine = as_tenant(
        db,
        Some(ORG_A),
        Some(USER_AB),
        &format!("SELECT id::text FROM memberships WHERE user_id = '{USER_AB}'"),
    )
    .await;
    assert_eq!(mine, Ok(vec![MEM_AB_IN_A.to_owned()]));

    // Fail closed: no scope (and an empty scope) sees nothing and writes nothing.
    let mut all: Vec<&str> = tenancy::TENANT_TABLES.to_vec();
    all.extend(["organizations", "users"]);
    for table in all {
        let sql = format!("SELECT count(*)::text FROM {table}");
        assert_eq!(
            as_tenant(db, None, None, &sql).await,
            Ok(vec!["0".into()]),
            "{table} without scope"
        );
        let mut tx = db.begin().await.expect("begin");
        tx.execute(AssertSqlSafe(format!(
            "SELECT set_config('{}', '', true); SET LOCAL ROLE {PROBE_ROLE}",
            tenancy::ORGANIZATION_SETTING
        )))
        .await
        .expect("empty scope");
        let n: String = sqlx::query_scalar(AssertSqlSafe(sql.clone()))
            .fetch_one(&mut *tx)
            .await
            .expect("count");
        assert_eq!(n, "0", "{table} with an empty scope");
        tx.rollback().await.expect("rollback");
    }
    let r = as_tenant(
        db,
        None,
        None,
        "INSERT INTO teams (id, organization_id, name) VALUES ('01900000-0000-7000-8000-000000000996', '01900000-0000-7000-8000-0000000000a0', 'x') RETURNING id::text",
    )
    .await;
    assert!(
        matches!(&r, Err(e) if e.contains("row-level security")),
        "{r:?}"
    );

    // The scope is transaction-local: it does not survive into the next transaction on the same pool.
    let tx = tenancy::scoped(db, id(ORG_A), None).await.expect("scope");
    tx.commit().await.expect("commit");
    let after: Option<String> =
        sqlx::query_scalar("SELECT nullif(current_setting('towhom.organization_id', true), '')")
            .fetch_one(db)
            .await
            .expect("setting");
    assert_eq!(after, None);
}

async fn leak_check_red(db: &PgPool) {
    // Red once: with RLS off on one table, the same check reports the leak.
    db.execute("ALTER TABLE teams NO FORCE ROW LEVEL SECURITY; ALTER TABLE teams DISABLE ROW LEVEL SECURITY")
        .await
        .expect("rls off");
    let found = leaks(db, ORG_A, USER_A, ORG_B, &[USER_B, USER_P]).await;
    assert!(
        found.iter().any(|l| l == &format!("teams: reads {ORG_B}"))
            && found
                .iter()
                .any(|l| l == &format!("teams: updates {ORG_B}")),
        "an unprotected table must be reported: {found:#?}"
    );
    let lint = harness::convention_violations(db).await.expect("lint");
    assert!(
        lint.iter()
            .any(|l| l.starts_with("teams has organization_id but no forced row-level security")),
        "{lint:#?}"
    );
    db.execute(
        "ALTER TABLE teams ENABLE ROW LEVEL SECURITY; ALTER TABLE teams FORCE ROW LEVEL SECURITY",
    )
    .await
    .expect("rls on");
    assert_eq!(
        leaks(db, ORG_A, USER_A, ORG_B, &[USER_B, USER_P]).await,
        Vec::<String>::new()
    );
}

async fn composite_foreign_keys(db: &PgPool) {
    // Even without RLS (as the superuser), the schema refuses a row that points into another tenant.
    let cases = [
        ("team of A, membership of B", format!(
            "INSERT INTO team_members (id, organization_id, team_id, membership_id, role)
             VALUES ('01900000-0000-7000-8000-000000000990', '{ORG_A}', '{TEAM_A}', '{MEM_B}', 'member')")),
        ("tenant B, team of A", format!(
            "INSERT INTO team_members (id, organization_id, team_id, membership_id, role)
             VALUES ('01900000-0000-7000-8000-000000000991', '{ORG_B}', '{TEAM_A}', '{MEM_B}', 'member')")),
        ("device of a non-member", format!(
            "INSERT INTO devices (id, organization_id, user_id, device_id, platform)
             VALUES ('01900000-0000-7000-8000-000000000992', '{ORG_A}', '{USER_B}', 'x', 'web')")),
        ("team policy on B's team", format!(
            "INSERT INTO policies (id, organization_id, scope, team_id, kind, document)
             VALUES ('01900000-0000-7000-8000-000000000993', '{ORG_A}', 'team', '{TEAM_B}', 'byok', '{{}}')")),
        ("user policy on B's membership", format!(
            "INSERT INTO policies (id, organization_id, scope, membership_id, kind, document)
             VALUES ('01900000-0000-7000-8000-000000000994', '{ORG_A}', 'user', '{MEM_B}', 'byok', '{{}}')")),
        ("membership moved to B under its team", format!(
            "UPDATE team_members SET organization_id = '{ORG_B}' WHERE team_id = '{TEAM_A}'")),
    ];
    for (case, sql) in cases {
        let err = db.execute(AssertSqlSafe(sql)).await.expect_err(case);
        assert!(err.to_string().contains("foreign key"), "{case}: {err}");
    }
    let checks = [
        ("unknown idp type", format!(
            "INSERT INTO idp_configs (id, organization_id, type, config_enc)
             VALUES ('01900000-0000-7000-8000-000000000980', '{ORG_A}', 'ldap', '\\x00')")),
        ("team policy without a team", format!(
            "INSERT INTO policies (id, organization_id, scope, kind, document)
             VALUES ('01900000-0000-7000-8000-000000000981', '{ORG_A}', 'team', 'byok', '{{}}')")),
        ("policy document not an object", format!(
            "INSERT INTO policies (id, organization_id, scope, kind, document)
             VALUES ('01900000-0000-7000-8000-000000000982', '{ORG_A}', 'organization', 'byok', '[]')")),
        ("unknown organization role", format!(
            "INSERT INTO memberships (id, organization_id, user_id, role)
             VALUES ('01900000-0000-7000-8000-000000000983', '{ORG_A}', '{USER_B}', 'root')")),
        ("second membership of a user in one organization", format!(
            "INSERT INTO memberships (id, organization_id, user_id, role)
             VALUES ('01900000-0000-7000-8000-000000000984', '{ORG_A}', '{USER_A}', 'member')")),
        ("duplicate identity", "INSERT INTO users (id, identity_issuer, identity_subject)
             VALUES ('01900000-0000-7000-8000-000000000985', 'https://id.test', 'a')".to_owned()),
    ];
    for (case, sql) in checks {
        db.execute(AssertSqlSafe(sql)).await.expect_err(case);
    }
}

async fn personal_organization(db: &PgPool) {
    let second = format!(
        "INSERT INTO memberships (id, organization_id, user_id, role)
         VALUES ('01900000-0000-7000-8000-000000000970', '{ORG_P}', '{USER_A}', 'owner')"
    );
    let err = db
        .execute(AssertSqlSafe(second))
        .await
        .expect_err("second member");
    assert!(err.to_string().contains("exactly one member"), "{err}");
    let demote = format!("UPDATE memberships SET role = 'member' WHERE id = '{MEM_P}'");
    let err = db
        .execute(AssertSqlSafe(demote))
        .await
        .expect_err("non-owner");
    assert!(err.to_string().contains("is its owner"), "{err}");
    // The same rule holds through the tenant path (one code path for personal and team).
    let r = as_tenant(
        db,
        Some(ORG_P),
        Some(USER_P),
        &format!("INSERT INTO memberships (id, organization_id, user_id, role)
                  VALUES ('01900000-0000-7000-8000-000000000971', '{ORG_P}', '{USER_A}', 'owner') RETURNING id::text"),
    )
    .await;
    assert!(
        matches!(&r, Err(e) if e.contains("exactly one member")),
        "{r:?}"
    );
    // A company organization takes any number of members.
    db.execute(AssertSqlSafe(format!(
        "INSERT INTO memberships (id, organization_id, user_id, role)
         VALUES ('01900000-0000-7000-8000-000000000972', '{ORG_A}', '{USER_P}', 'member')"
    )))
    .await
    .expect("company member");
}

#[tokio::test(flavor = "multi_thread")]
async fn tenancy_rls_cross_tenant_negatives() {
    let server = TestServer::start()
        .await
        .unwrap_or_else(|e| panic!("database tests need PostgreSQL: {e}"));
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    isolation(&db).await;
    leak_check_red(&db).await;
    composite_foreign_keys(&db).await;
    personal_organization(&db).await;
}
