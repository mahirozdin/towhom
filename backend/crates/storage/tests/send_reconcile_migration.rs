// SPDX-License-Identifier: AGPL-3.0-only
//! P8 unpark (review r3 finding P8-R3-2): migration `20261209000015_send_reconcile` stays exactly what databases
//! migrated at the P8 review r2 commit (5d14b88) already applied, and `20261209000016` takes them to the shape the
//! worker needs (the pre-submission Sent check: `sent_checked_at`, `sent_checked_folders`).
//!
//! Expected behaviour comes from the owner decision and `.claude/rules/tenancy.md` (fresh + upgrade tests, reversible):
//!
//! * migration 15 is byte for byte the 5d14b88 file (up and down), so SQLx accepts a database that applied it;
//! * such a database, holding a send with the r2 record (Message-ID hash + `submitted_at`), upgrades: no row is lost,
//!   and the r2 hash is dropped (it was recorded without the provider-side Sent check, so it is no evidence);
//! * the schema after the whole chain equals the schema the rewritten migration 15 (fixture `send_reconcile_r3`)
//!   produced;
//! * undoing 16 restores the 5d14b88 schema and keeps the send rows.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::path::Path;

use sqlx::migrate::{Migration, MigrationType, Migrator};
use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor, SqlSafeStr};
use storage::harness::{self, Seeds, TestServer};

/// `backend/migrations/20261209000015_send_reconcile.*.sql` at commit 5d14b88 (`git show 5d14b88:<path>`).
const R2_UP: &str = include_str!("fixtures/send_reconcile_r2.up.sql");
const R2_DOWN: &str = include_str!("fixtures/send_reconcile_r2.down.sql");
/// The rewritten migration 15 of the root-cause fix b5d2fe5: the schema the current worker needs.
const R3_UP: &str = include_str!("fixtures/send_reconcile_r3.up.sql");

const V15: i64 = 20_261_209_000_015;
const V16: i64 = 20_261_209_000_016;
/// The version before `20261224020000_sent_draft_removal`.
const V_BEFORE_DRAFT_REMOVAL: i64 = 20_261_224_010_000;
const SEND: &str = "01900000-0000-7000-8000-0000000f1201";

/// The real migrations before 15, then `up` / `down` as migration 15.
fn chain_with_15(up: &'static str, down: &'static str) -> Migrator {
    let mut ms: Vec<Migration> = storage::MIGRATOR
        .iter()
        .filter(|m| m.version < V15)
        .cloned()
        .collect();
    ms.push(Migration::new(
        V15,
        "send reconcile".into(),
        MigrationType::ReversibleUp,
        up.into_sql_str(),
        false,
    ));
    if !down.is_empty() {
        ms.push(Migration::new(
            V15,
            "send reconcile".into(),
            MigrationType::ReversibleDown,
            down.into_sql_str(),
            false,
        ));
    }
    Migrator::with_migrations(ms)
}

/// Runs `migrator` one version at a time with the real seed rows (as the upgrade proof does).
async fn run_seeded(migrator: &Migrator, db: &PgPool) {
    let seeds =
        Seeds::from_dir(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/seeds")).expect("seeds");
    let ups: Vec<i64> = migrator
        .iter()
        .filter(|m| m.migration_type.is_up_migration())
        .map(|m| m.version)
        .collect();
    for v in ups {
        migrator.run_to(v, db).await.expect("migrate");
        if let Some(sql) = seeds.0.get(&v) {
            db.execute(AssertSqlSafe(sql.clone())).await.expect("seed");
        }
    }
}

/// `(send rows, whether the seeded send holds a Message-ID hash)`.
async fn send_row(db: &PgPool) -> (i64, bool) {
    let rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM operation_dedupe WHERE action = 'send'")
            .fetch_one(db)
            .await
            .expect("count");
    let hashed: bool = sqlx::query_scalar(
        "SELECT message_id_hash IS NOT NULL FROM operation_dedupe WHERE id = $1::uuid",
    )
    .bind(SEND)
    .fetch_one(db)
    .await
    .expect("send row");
    (rows, hashed)
}

fn sql_of(version: i64, up: bool) -> String {
    storage::MIGRATOR
        .iter()
        .find(|m| m.version == version && m.migration_type.is_up_migration() == up)
        .map(|m| m.sql.as_str().to_owned())
        .unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn send_reconcile_migrations_upgrade_from_the_r2_schema_to_the_r3_shape() {
    let server = TestServer::start()
        .await
        .unwrap_or_else(|e| panic!("database tests need PostgreSQL: {e}"));

    // Migration 15 is the file databases at 5d14b88 applied, byte for byte.
    assert!(
        sql_of(V15, true) == R2_UP && sql_of(V15, false) == R2_DOWN,
        "migration 20261209000015 must stay as applied at 5d14b88"
    );

    let fresh = server.fresh_db().await.expect("db");
    storage::migrate(&fresh).await.expect("fresh");
    let current = harness::snapshot(&fresh).await.expect("snapshot");

    // A database migrated at 5d14b88, holding a send with the r2 record, upgrades without losing it.
    let old = server.fresh_db().await.expect("db");
    let r2 = chain_with_15(R2_UP, R2_DOWN);
    run_seeded(&r2, &old).await;
    old.execute(AssertSqlSafe(format!(
        "UPDATE operation_dedupe SET message_id_hash = decode(repeat('ab', 32), 'hex'),
                message_id_key_version = 1, submitted_at = now()
          WHERE id = '{SEND}'"
    )))
    .await
    .expect("r2 record");
    let r2_schema = harness::snapshot(&old).await.expect("snapshot");
    let (sends, _) = send_row(&old).await;
    storage::migrate(&old)
        .await
        .unwrap_or_else(|e| panic!("a database migrated at 5d14b88 must upgrade: {e}"));
    assert_eq!(
        send_row(&old).await,
        (sends, false),
        "no send is lost; an r2 hash (no provider-side Sent check) is no evidence"
    );
    let upgraded = harness::snapshot(&old).await.expect("snapshot");
    assert_eq!(
        upgraded.diff(&current),
        Vec::<String>::new(),
        "upgrade = fresh"
    );

    // The whole chain reaches exactly the schema of the rewritten migration 15 (which stands for 15 + 16), with the
    // later migrations (after 16) applied on top of both.
    let target = server.fresh_db().await.expect("db");
    let mut r3: Vec<Migration> = chain_with_15(R3_UP, "").iter().cloned().collect();
    r3.extend(
        storage::MIGRATOR
            .iter()
            .filter(|m| m.version > V16)
            .cloned(),
    );
    Migrator::with_migrations(r3)
        .run(&target)
        .await
        .expect("r3 chain");
    let r3_schema = harness::snapshot(&target).await.expect("snapshot");
    assert_eq!(
        r3_schema.diff(&current),
        Vec::<String>::new(),
        "chain = r3 shape"
    );

    // Undoing the follow-up restores the 5d14b88 schema; a send with a recorded check keeps its row and hash.
    old.execute(AssertSqlSafe(format!(
        "UPDATE operation_dedupe SET message_id_hash = decode(repeat('cd', 32), 'hex'), message_id_key_version = 1,
                sent_checked_at = now(), sent_checked_folders = ARRAY['01900000-0000-7000-8000-0000000a0004']::uuid[]
          WHERE id = '{SEND}'"
    )))
    .await
    .expect("r3 record");
    storage::MIGRATOR.undo(&old, V15).await.expect("undo 16");
    let restored = harness::snapshot(&old).await.expect("snapshot");
    assert_eq!(
        restored.diff(&r2_schema),
        Vec::<String>::new(),
        "down = r2 shape"
    );
    assert_eq!(send_row(&old).await, (sends, true));
    storage::migrate(&old).await.expect("up again");
}

/// Verifier finding V-SCHEMA-1: the supported migration role owns the tables and has `CREATEROLE`, but is neither
/// superuser nor `BYPASSRLS` (`docs/architecture/data-model.md`, role separation). `operation_dedupe` has forced
/// row-level security, so without a tenant set a data step of migration 16 must still see every row: the up must
/// clear an r2 hash in every tenant (else the new shape check rejects the row and the upgrade stops), and the down
/// must carry every check time back to `submitted_at`. Forced RLS is on again afterwards.
#[tokio::test(flavor = "multi_thread")]
async fn send_sent_check_migration_sees_every_tenant_as_a_non_superuser_migration_role() {
    let server = TestServer::start()
        .await
        .unwrap_or_else(|e| panic!("database tests need PostgreSQL: {e}"));
    // The cluster roles exist once some database has been migrated (operations may also create them first).
    let roles_db = server.fresh_db().await.expect("db");
    storage::migrate(&roles_db).await.expect("roles");

    // A database owned by a NOSUPERUSER NOBYPASSRLS CREATEROLE login role that can act as the towhom roles.
    let admin = server.fresh_db().await.expect("db");
    let opts = admin.connect_options();
    let database = opts.get_database().expect("database name").to_owned();
    let migrator_role = format!("{database}_migrator");
    admin
        .execute(AssertSqlSafe(format!(
            "CREATE ROLE \"{migrator_role}\" LOGIN NOSUPERUSER NOBYPASSRLS CREATEROLE PASSWORD 'migrator-pw'"
        )))
        .await
        .expect("migration role");
    let roles: Vec<String> = sqlx::query_scalar(
        "SELECT rolname::text FROM pg_roles
          WHERE rolname LIKE 'towhom\\_%' AND NOT rolcanlogin AND NOT rolsuper ORDER BY 1",
    )
    .fetch_all(&admin)
    .await
    .expect("roles");
    assert!(roles.iter().any(|r| r == storage::APP_ROLE), "{roles:?}");
    for r in &roles {
        admin
            .execute(AssertSqlSafe(format!(
                "GRANT {r} TO \"{migrator_role}\" WITH ADMIN TRUE, INHERIT TRUE, SET TRUE"
            )))
            .await
            .expect("grant role");
        admin
            .execute(AssertSqlSafe(format!(
                "GRANT CREATE, USAGE ON SCHEMA public TO {r}"
            )))
            .await
            .expect("grant schema");
    }
    admin
        .execute(AssertSqlSafe(format!(
            "ALTER DATABASE \"{database}\" OWNER TO \"{migrator_role}\""
        )))
        .await
        .expect("owner");
    let mig = sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .connect_with(
            (*opts)
                .clone()
                .username(&migrator_role)
                .password("migrator-pw"),
        )
        .await
        .expect("migration role pool");
    let (sup, bypass): (bool, bool) =
        sqlx::query_as("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")
            .fetch_one(&mig)
            .await
            .expect("role flags");
    assert!(
        !sup && !bypass,
        "the test must run as a role RLS applies to"
    );

    // The 5d14b88 chain, applied by that role, with one send carrying the r2 record (as the r2 worker wrote it).
    chain_with_15(R2_UP, R2_DOWN)
        .run(&mig)
        .await
        .expect("5d14b88 chain as the migration role");
    let mut tx = admin.begin().await.expect("tx");
    tx.execute("SET LOCAL session_replication_role = replica")
        .await
        .expect("replica");
    tx.execute(AssertSqlSafe(format!(
        "INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, action,
                requested_by_membership_id, draft_id, provider_ref, send_state, message_id_hash,
                message_id_key_version, submitted_at)
         VALUES ('{SEND}', gen_random_uuid(), gen_random_uuid(), 'k1', decode(repeat('00', 32), 'hex'), 'send',
                 gen_random_uuid(), gen_random_uuid(), 'ref', 'accepted', decode(repeat('ab', 32), 'hex'), 1, now())"
    )))
    .await
    .expect("r2 send");
    tx.commit().await.expect("commit");
    let forced = || async {
        sqlx::query_scalar::<_, bool>(
            "SELECT relforcerowsecurity FROM pg_class WHERE oid = 'operation_dedupe'::regclass",
        )
        .fetch_one(&admin)
        .await
        .expect("force flag")
    };

    storage::migrate(&mig)
        .await
        .unwrap_or_else(|e| panic!("the migration role must upgrade a 5d14b88 database: {e}"));
    assert_eq!(
        send_row(&admin).await,
        (1, false),
        "the r2 hash is cleared in every tenant"
    );
    assert!(forced().await, "forced RLS is back on after the up");

    // P20.04: sends reconciled before 20261224020000 are marked settled in every tenant, others are not.
    let settled = || async {
        sqlx::query_as::<_, (bool, i32)>(
            "SELECT draft_removed_at IS NOT NULL, draft_remove_attempts FROM operation_dedupe WHERE id = $1::uuid",
        )
        .bind(SEND)
        .fetch_one(&admin)
        .await
        .expect("send row")
    };
    assert_eq!(settled().await, (false, 0), "an accepted send");
    for (state, expected) in [("sent_reconciled", true), ("unknown_outcome", false)] {
        storage::MIGRATOR
            .undo(&mig, V_BEFORE_DRAFT_REMOVAL)
            .await
            .expect("undo as the migration role");
        admin
            .execute(AssertSqlSafe(format!(
                "UPDATE operation_dedupe SET send_state = '{state}' WHERE id = '{SEND}'"
            )))
            .await
            .expect("state");
        storage::migrate(&mig).await.expect("up again");
        assert_eq!(settled().await, (expected, 0), "{state}");
        assert!(forced().await, "forced RLS is back on");
    }

    // P20.20: an older send starts without a try; the counter belongs to sends only.
    let attempts: i32 =
        sqlx::query_scalar("SELECT sent_copy_attempts FROM operation_dedupe WHERE id = $1::uuid")
            .bind(SEND)
            .fetch_one(&admin)
            .await
            .expect("attempts");
    assert_eq!(attempts, 0);
    let refused = admin
        .execute(
            "INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest,
                    sent_copy_attempts)
             VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'k2',
                     decode(repeat('00', 32), 'hex'), 1)",
        )
        .await
        .expect_err("not a send");
    assert_eq!(
        refused.as_database_error().and_then(|e| e.constraint()),
        Some("operation_dedupe_sent_copy_shape_check")
    );

    // Undo as the same role: the check time of every tenant's send becomes its submitted_at.
    admin
        .execute(AssertSqlSafe(format!(
            "UPDATE operation_dedupe SET message_id_hash = decode(repeat('cd', 32), 'hex'), message_id_key_version = 1,
                    sent_checked_at = '2026-12-09T08:00:11Z',
                    sent_checked_folders = ARRAY['01900000-0000-7000-8000-0000000a0004']::uuid[]
              WHERE id = '{SEND}'"
        )))
        .await
        .expect("r3 record");
    storage::MIGRATOR
        .undo(&mig, V15)
        .await
        .expect("undo 16 as the migration role");
    let submitted: Option<String> = sqlx::query_scalar(
        "SELECT to_char(submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS')
           FROM operation_dedupe WHERE id = $1::uuid",
    )
    .bind(SEND)
    .fetch_one(&admin)
    .await
    .expect("submitted_at");
    assert_eq!(
        submitted.as_deref(),
        Some("2026-12-09T08:00:11"),
        "the down keeps the check time"
    );
    assert_eq!(send_row(&admin).await, (1, true));
    assert!(forced().await, "forced RLS is back on after the down");
    storage::migrate(&mig).await.expect("up again");
}
