// SPDX-License-Identifier: AGPL-3.0-only
//! Throwaway database names (P5 review r2; docs/quality/testing.md#database-tests).
//!
//! Expected: two independent [`TestServer`] handles on the same PostgreSQL server in one test process — what
//! `TOWHOM_TEST_DATABASE_URL` gives every fixture of a test binary — each hand out databases whose names never
//! collide, so a second fixture's `CREATE DATABASE` cannot fail with "already exists". The databases are distinct:
//! a table created in one is not visible in the other.
//!
//! The throwaway container does not wait for the disk (`fsync` off) and differs in nothing else a client can observe;
//! the one the load suites measure keeps the image's settings.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use sqlx::Row;
use storage::harness::{TEST_DATABASE_URL_ENV, TestServer, snapshot};

#[tokio::test]
async fn two_handles_on_one_server_never_reuse_a_database_name() {
    let first = TestServer::start().await.expect("test database");
    let second = first.attach();
    let a = first.fresh_db().await.expect("first fixture's database");
    let b = second
        .fresh_db()
        .await
        .expect("second fixture's database on the same server");
    let name = |row: sqlx::postgres::PgRow| row.get::<String, _>(0);
    let db_a = name(
        sqlx::query("SELECT current_database()")
            .fetch_one(&a)
            .await
            .expect("a"),
    );
    let db_b = name(
        sqlx::query("SELECT current_database()")
            .fetch_one(&b)
            .await
            .expect("b"),
    );
    assert_ne!(db_a, db_b);
    sqlx::query("CREATE TABLE only_in_a (x int)")
        .execute(&a)
        .await
        .expect("create");
    let seen: i64 = sqlx::query("SELECT count(*) FROM pg_tables WHERE tablename = 'only_in_a'")
        .fetch_one(&b)
        .await
        .expect("count")
        .get(0);
    assert_eq!(
        seen, 0,
        "the second database must be a different, empty database"
    );
    // A third database from the first handle after the second: still unique.
    let c = first.fresh_db().await.expect("third database");
    let db_c = name(
        sqlx::query("SELECT current_database()")
            .fetch_one(&c)
            .await
            .expect("c"),
    );
    assert!(db_c != db_a && db_c != db_b, "{db_a} {db_b} {db_c}");
}

#[tokio::test]
async fn only_the_disk_sync_differs_between_the_throwaway_and_the_durable_server() {
    if std::env::var_os(TEST_DATABASE_URL_ENV).is_some() {
        return; // the caller's own server keeps the caller's settings
    }
    async fn settings(server: &TestServer) -> Vec<(String, String)> {
        let db = server.fresh_db().await.expect("database");
        // what the command line or the environment set, plus the commit level clients rely on
        sqlx::query(
            "SELECT name, setting FROM pg_settings
             WHERE source = 'command line' OR name IN ('fsync', 'full_page_writes', 'synchronous_commit')
             ORDER BY name",
        )
        .fetch_all(&db)
        .await
        .expect("settings")
        .iter()
        .map(|r| (r.get(0), r.get(1)))
        .collect()
    }
    let row = |name: &str, value: &str| (name.to_owned(), value.to_owned());
    let throwaway = TestServer::start().await.expect("test database");
    assert_eq!(
        settings(&throwaway).await,
        [
            row("fsync", "off"),
            row("full_page_writes", "off"),
            row("synchronous_commit", "on")
        ]
    );
    let durable = TestServer::start_durable().await.expect("test database");
    assert_eq!(
        settings(&durable).await,
        [
            row("fsync", "on"),
            row("full_page_writes", "on"),
            row("synchronous_commit", "on")
        ]
    );
}

#[tokio::test]
async fn a_database_of_the_shared_server_is_as_migrated_and_its_own() {
    let (first, second) = tokio::join!(TestServer::shared(), TestServer::shared());
    let (first, second) = (first.expect("first handle"), second.expect("second handle"));
    let a = first.migrated_db().await.expect("a");
    let b = second.migrated_db().await.expect("b");
    // the copy is what the migrations make of an empty database, bookkeeping included
    let migrated = first.fresh_db().await.expect("empty database");
    let empty = snapshot(&migrated).await.expect("empty");
    assert!(!empty.0.iter().any(|l| l.starts_with("relation ")));
    storage::migrate(&migrated).await.expect("migrate");
    let expected = snapshot(&migrated).await.expect("migrated");
    assert_ne!(expected, empty);
    assert_eq!(snapshot(&a).await.expect("a"), expected);
    let versions = |db: sqlx::PgPool| async move {
        sqlx::query("SELECT version, checksum FROM _sqlx_migrations WHERE success ORDER BY version")
            .fetch_all(&db)
            .await
            .expect("bookkeeping")
            .iter()
            .map(|r| (r.get::<i64, _>(0), r.get::<Vec<u8>, _>(1)))
            .collect::<Vec<_>>()
    };
    assert_eq!(versions(a.clone()).await, versions(migrated).await);
    // one server, two databases; the server outlives the handle that started it
    let server_of = |db: sqlx::PgPool| async move {
        sqlx::query("SELECT system_identifier::text FROM pg_control_system()")
            .fetch_one(&db)
            .await
            .expect("server")
            .get::<String, _>(0)
    };
    assert_eq!(server_of(a.clone()).await, server_of(b.clone()).await);
    sqlx::query("CREATE TABLE only_in_a (x int)")
        .execute(&a)
        .await
        .expect("create");
    drop(first);
    assert_eq!(snapshot(&b).await.expect("b"), expected);
    let c = second.migrated_db().await.expect("c");
    assert_eq!(snapshot(&c).await.expect("c"), expected);
}
