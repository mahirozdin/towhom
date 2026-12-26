// SPDX-License-Identifier: AGPL-3.0-only
//! Database tests for P5.02 (docs/quality/testing.md#database-tests): the real migrations pass the fresh +
//! upgrade + down harness, the row conventions behave (server-owned `revision`, optimistic concurrency, final
//! tombstones), and every harness check is shown red once on a deliberately broken migration set. P5.03 adds
//! the I-09 tenant lint (forced RLS with a policy, tenant-inclusive foreign keys) to the lint's red cases.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.
//! Without either the test fails; it never passes silently. One test function, so one server per run.

use std::path::Path;

use sqlx::migrate::{Migration, MigrationType, Migrator};
use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor, Row, SqlSafeStr};
use storage::harness::{self, Seeds, TestServer};

fn migrator(steps: &[(i64, &'static str, &'static str)]) -> Migrator {
    let mut ms = Vec::new();
    for (v, up, down) in steps {
        ms.push(Migration::new(
            *v,
            "t".into(),
            MigrationType::ReversibleUp,
            up.into_sql_str(),
            false,
        ));
        if !down.is_empty() {
            ms.push(Migration::new(
                *v,
                "t".into(),
                MigrationType::ReversibleDown,
                down.into_sql_str(),
                false,
            ));
        }
    }
    Migrator::with_migrations(ms)
}

fn real_seeds() -> Seeds {
    Seeds::from_dir(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/seeds")).expect("seeds")
}

/// The real seeds (the synthetic sets sit on top of the real migrations) plus `items`.
fn seeds(items: &[(i64, &str)]) -> Seeds {
    let mut all = real_seeds();
    all.0.extend(items.iter().map(|(v, s)| (*v, s.to_string())));
    all
}

fn assert_red(failures: &[String], needle: &str, case: &str) {
    assert!(
        failures.iter().any(|f| f.contains(needle)),
        "{case}: expected a failure containing {needle:?}, got {failures:#?}"
    );
}

const GOOD_TABLE: &str = "CREATE TABLE notes (id uuid PRIMARY KEY, organization_id uuid NOT NULL,
    revision bigint NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);
    SELECT towhom_attach_row_conventions('notes');
    ALTER TABLE notes ENABLE ROW LEVEL SECURITY; ALTER TABLE notes FORCE ROW LEVEL SECURITY;
    CREATE POLICY tenant_isolation ON notes USING (organization_id = towhom_current_organization_id());";
const GOOD_SEED: &str = "INSERT INTO notes (id, organization_id) VALUES
    ('01900000-0000-7000-8000-000000000001', '01900000-0000-7000-8000-0000000000aa'),
    ('01900000-0000-7000-8000-000000000002', '01900000-0000-7000-8000-0000000000aa');";

/// The real migrations plus a synthetic table on top, so the stepwise upgrade carries data.
fn real_plus(steps: &[(i64, &'static str, &'static str)]) -> Migrator {
    plus(i64::MAX, steps)
}

/// The base of the red cases: the real migrations up to the row conventions, the tenants, the application and vault
/// roles and the mailbox tables. What a defective migration is caught by does not depend on how many sound ones lie
/// below it, and a proof over all of them takes ~20 s of CPU per case, growing with every migration.
const BASE: i64 = 20261209000002;

fn base_plus(steps: &[(i64, &'static str, &'static str)]) -> Migrator {
    plus(BASE, steps)
}

fn base_seeds(items: &[(i64, &str)]) -> Seeds {
    let mut some = seeds(items);
    some.0
        .retain(|v, _| *v <= BASE || items.iter().any(|(i, _)| i == v));
    some
}

fn plus(last: i64, steps: &[(i64, &'static str, &'static str)]) -> Migrator {
    let mut ms: Vec<Migration> = storage::MIGRATOR
        .iter()
        .filter(|m| m.version <= last)
        .cloned()
        .collect();
    for m in migrator(steps).iter() {
        ms.push(m.clone());
    }
    Migrator::with_migrations(ms)
}

const LATER: i64 = 99_990_000_000_001;
const LATEST: i64 = 99_990_000_000_002;

async fn real_migrations(server: &TestServer) {
    let seeds = real_seeds();
    let failures = harness::check_migrations(server, &storage::MIGRATOR, &seeds)
        .await
        .expect("harness");
    assert!(
        failures.is_empty(),
        "backend/migrations fail the harness:\n{}",
        failures.join("\n")
    );
    assert!(
        storage::MIGRATOR.iter().count() >= 2,
        "at least the row-conventions up + down pair"
    );

    // storage::migrate is idempotent on a current database.
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("first run");
    storage::migrate(&db).await.expect("second run is a no-op");
}

async fn row_conventions(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    db.execute(GOOD_TABLE).await.expect("table");
    db.execute(GOOD_SEED).await.expect("seed");
    let id = "01900000-0000-7000-8000-000000000001";
    let rev = |db: &PgPool| {
        let db = db.clone();
        async move {
            let r = sqlx::query("SELECT revision, updated_at = created_at AS untouched FROM notes WHERE id = $1::uuid")
                .bind(id)
                .fetch_one(&db)
                .await
                .expect("row");
            (r.get::<i64, _>(0), r.get::<bool, _>(1))
        }
    };
    assert_eq!(rev(db).await, (1, true));

    // Optimistic update with the expected revision: one row, revision + 1, updated_at refreshed.
    let upd =
        "UPDATE notes SET organization_id = organization_id WHERE id = $1::uuid AND revision = $2";
    let n = sqlx::query(upd)
        .bind(id)
        .bind(1_i64)
        .execute(db)
        .await
        .expect("update")
        .rows_affected();
    assert_eq!(n, 1);
    assert_eq!(rev(db).await, (2, false));
    // A stale writer (still expects revision 1) changes nothing.
    let n = sqlx::query(upd)
        .bind(id)
        .bind(1_i64)
        .execute(db)
        .await
        .expect("stale")
        .rows_affected();
    assert_eq!(n, 0);
    assert_eq!(rev(db).await.0, 2);

    // revision is server-owned: setting it directly is rejected (also downwards).
    for set in ["revision = 7", "revision = 1"] {
        let err = db
            .execute(AssertSqlSafe(format!(
                "UPDATE notes SET {set} WHERE id = '{id}'"
            )))
            .await
            .expect_err("revision write must fail");
        assert!(err.to_string().contains("server-owned"), "{err}");
    }

    // Soft delete is an ordinary update; the tombstone is final.
    db.execute(AssertSqlSafe(format!(
        "UPDATE notes SET deleted_at = now() WHERE id = '{id}'"
    )))
    .await
    .expect("soft delete");
    assert_eq!(rev(db).await.0, 3);
    for set in ["deleted_at = NULL", "deleted_at = now() + interval '1 day'"] {
        let err = db
            .execute(AssertSqlSafe(format!(
                "UPDATE notes SET {set} WHERE id = '{id}'"
            )))
            .await
            .expect_err("a tombstone cannot be revived");
        assert!(err.to_string().contains("tombstone"), "{err}");
    }
    // The other row is unaffected and the schema satisfies the lint.
    let other: i64 = sqlx::query_scalar("SELECT revision FROM notes WHERE id <> $1::uuid")
        .bind(id)
        .fetch_one(db)
        .await
        .expect("other");
    assert_eq!(other, 1);
    assert_eq!(
        harness::convention_violations(db).await.expect("lint"),
        Vec::<String>::new()
    );

    // A table without updated_at / deleted_at still gets its revision bumped.
    db.execute(
        "CREATE TABLE plain (id uuid PRIMARY KEY, revision bigint NOT NULL DEFAULT 1, n int NOT NULL DEFAULT 0);
         SELECT towhom_attach_row_conventions('plain');
         INSERT INTO plain (id) VALUES ('01900000-0000-7000-8000-0000000000bb');
         UPDATE plain SET n = n + 1;",
    )
    .await
    .expect("plain");
    let r: i64 = sqlx::query_scalar("SELECT revision FROM plain")
        .fetch_one(db)
        .await
        .expect("plain rev");
    assert_eq!(r, 2);
}

async fn lint_red(server: &TestServer) {
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    db.execute(
        "CREATE TABLE bad (id text PRIMARY KEY, organization_id uuid, revision integer NOT NULL DEFAULT 1,
            seen timestamp, created_at date, deleted_at timestamptz);
         CREATE TABLE untriggered (id uuid PRIMARY KEY, revision bigint NOT NULL DEFAULT 1);
         CREATE TABLE stale (id uuid PRIMARY KEY, revision bigint NOT NULL DEFAULT 1);
         SELECT towhom_attach_row_conventions('stale');
         ALTER TABLE stale ADD COLUMN deleted_at timestamptz;
         CREATE TABLE gone (id uuid PRIMARY KEY, deleted_at timestamptz);
         CREATE TABLE parent (id uuid PRIMARY KEY, organization_id uuid NOT NULL, UNIQUE (organization_id, id));
         ALTER TABLE parent ENABLE ROW LEVEL SECURITY;
         CREATE POLICY p ON parent USING (true);
         CREATE TABLE child (id uuid PRIMARY KEY, organization_id uuid NOT NULL,
            parent_id uuid NOT NULL CONSTRAINT child_parent_fkey REFERENCES parent (id),
            other_id uuid, CONSTRAINT child_ok_fkey FOREIGN KEY (organization_id, other_id)
                REFERENCES parent (organization_id, id));
         ALTER TABLE child ENABLE ROW LEVEL SECURITY; ALTER TABLE child FORCE ROW LEVEL SECURITY;",
    )
    .await
    .expect("bad tables");
    let v = harness::convention_violations(&db).await.expect("lint");
    let case = "convention lint";
    assert_red(&v, "bad.id is text", case);
    assert_red(&v, "bad.organization_id is uuid (not_null=false)", case);
    assert_red(&v, "bad.revision is integer", case);
    assert_red(&v, "bad.seen is timestamp without time zone", case);
    assert_red(&v, "bad.created_at is date", case);
    assert_red(
        &v,
        "bad has revision but no towhom_row_conventions trigger",
        case,
    );
    assert_red(
        &v,
        "untriggered has revision but no towhom_row_conventions trigger",
        case,
    );
    assert_red(&v, "stale: towhom_row_conventions flags are stale", case);
    assert_red(&v, "gone has deleted_at but no revision", case);
    // I-09 tenant lint (P5.03): RLS missing, not forced, or without a policy; an FK that drops the tenant.
    assert_red(
        &v,
        "bad has organization_id but no forced row-level security with a policy (enabled=false forced=false policies=0)",
        case,
    );
    assert_red(
        &v,
        "parent has organization_id but no forced row-level security with a policy (enabled=true forced=false policies=1)",
        case,
    );
    assert_red(
        &v,
        "child has organization_id but no forced row-level security with a policy (enabled=true forced=true policies=0)",
        case,
    );
    assert_red(
        &v,
        "child.child_parent_fkey references tenant table parent without organization_id",
        case,
    );
    assert!(
        !v.iter().any(|l| l.contains("child_ok_fkey")),
        "a composite FK with the tenant passes: {v:#?}"
    );
    assert_eq!(v.len(), 13, "{v:#?}");
}

async fn harness_red(server: &TestServer) {
    // Control: a correct two-step set on top of the real migrations passes.
    let steps = [
        (LATER, GOOD_TABLE, "DROP TABLE notes;"),
        (
            LATEST,
            "ALTER TABLE notes ADD COLUMN title_hash bytea;",
            "ALTER TABLE notes DROP COLUMN title_hash;",
        ),
    ];
    let f = harness::check_migrations(server, &real_plus(&steps), &seeds(&[(LATER, GOOD_SEED)]))
        .await
        .expect("good");
    assert!(f.is_empty(), "control set must pass: {f:#?}");

    // The same control on the base of the red cases: whatever a red case reports is its own defect.
    let good = base_plus(&steps);
    let f = harness::check_migrations(server, &good, &base_seeds(&[(LATER, GOOD_SEED)]))
        .await
        .expect("good on the base");
    assert!(f.is_empty(), "control set must pass on the base: {f:#?}");

    // Down migration that leaves an object behind.
    let leaky = base_plus(&[
        (LATER, GOOD_TABLE, "DROP TABLE notes;"),
        (
            LATEST,
            "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1';",
            "SELECT 1;",
        ),
    ]);
    let f = harness::check_migrations(server, &leaky, &base_seeds(&[(LATER, GOOD_SEED)]))
        .await
        .expect("leaky");
    assert_red(
        &f,
        &format!("down: undoing migration {LATEST} does not restore the previous schema"),
        "leaky down",
    );
    assert_red(&f, "+ function f()", "leaky down");

    // No down migration at all.
    let oneway = base_plus(&[(LATER, GOOD_TABLE, "")]);
    let f = harness::check_migrations(server, &oneway, &base_seeds(&[(LATER, GOOD_SEED)]))
        .await
        .expect("oneway");
    assert_red(
        &f,
        &format!("migration {LATER} has no down migration"),
        "irreversible",
    );

    // An upgrade that loses data.
    let lossy = base_plus(&[
        (LATER, GOOD_TABLE, "DROP TABLE notes;"),
        (LATEST, "DELETE FROM notes;", "SELECT 1;"),
    ]);
    let f = harness::check_migrations(server, &lossy, &base_seeds(&[(LATER, GOOD_SEED)]))
        .await
        .expect("lossy");
    assert_red(
        &f,
        &format!("upgrade: migration {LATEST} lost rows in notes (2 → 0)"),
        "data loss",
    );

    // A table no seed covers.
    let unseeded = base_plus(&[(LATER, GOOD_TABLE, "DROP TABLE notes;")]);
    let f = harness::check_migrations(server, &unseeded, &base_seeds(&[]))
        .await
        .expect("unseeded");
    assert_red(
        &f,
        &format!("upgrade: table notes has no seed rows at version {LATER}"),
        "unseeded",
    );

    // A migration that breaks the conventions.
    let naive = base_plus(&[(
        LATER,
        "CREATE TABLE events (id uuid PRIMARY KEY, happened timestamp NOT NULL);",
        "DROP TABLE events;",
    )]);
    let f = harness::check_migrations(
        server,
        &naive,
        &base_seeds(&[(
            LATER,
            "INSERT INTO events VALUES ('01900000-0000-7000-8000-000000000003', now());",
        )]),
    )
    .await
    .expect("naive");
    assert_red(
        &f,
        "fresh: convention: events.happened is timestamp without time zone",
        "conventions",
    );

    // A migration that does not run.
    let broken = base_plus(&[(
        LATER,
        "CREATE TABLE x (id uuid PRIMARY KEY",
        "DROP TABLE x;",
    )]);
    let f = harness::check_migrations(server, &broken, &base_seeds(&[]))
        .await
        .expect("broken");
    assert_red(
        &f,
        "fresh: migrations fail on an empty database",
        "broken sql",
    );

    // A seed for a version that does not exist.
    let f = harness::check_migrations(
        server,
        &good,
        &base_seeds(&[(LATER, GOOD_SEED), (7, "SELECT 1;")]),
    )
    .await
    .expect("orphan seed");
    assert_red(
        &f,
        "upgrade: seed for version 7 matches no migration",
        "orphan seed",
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn migrations_fresh_upgrade_down_and_row_conventions() {
    let server = TestServer::start()
        .await
        .unwrap_or_else(|e| panic!("database tests need PostgreSQL: {e}"));
    real_migrations(&server).await;
    let db = server.fresh_db().await.expect("db");
    row_conventions(&db).await;
    lint_red(&server).await;
    harness_red(&server).await;
}
