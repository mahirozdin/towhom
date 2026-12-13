// SPDX-License-Identifier: AGPL-3.0-only
//! Throwaway database names (P5 review r2; docs/quality/testing.md#database-tests).
//!
//! Expected: two independent [`TestServer`] handles on the same PostgreSQL server in one test process — what
//! `TOWHOM_TEST_DATABASE_URL` gives every fixture of a test binary — each hand out databases whose names never
//! collide, so a second fixture's `CREATE DATABASE` cannot fail with "already exists". The databases are distinct:
//! a table created in one is not visible in the other.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use sqlx::Row;
use storage::harness::TestServer;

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
