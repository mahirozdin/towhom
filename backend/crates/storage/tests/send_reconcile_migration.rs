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

    // The whole chain reaches exactly the schema of the rewritten migration 15.
    let target = server.fresh_db().await.expect("db");
    chain_with_15(R3_UP, "")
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
