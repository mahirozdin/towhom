// SPDX-License-Identifier: AGPL-3.0-only
//! P16.10 acceptance, operator leg: `towhom-migrate` installs the one-time admin bootstrap credential of a fresh
//! instance (blueprint §15.2 "one-time admin bootstrap credential", "no default passwords"; owner decision KR42).
//!
//! Expected behaviour:
//! * on a fresh database the code is printed once, as the only stdout line `TOWHOM_BOOTSTRAP_CODE=<code>`; stderr
//!   explains it but never contains it; the database holds only its SHA-256;
//! * a rerun prints no code and keeps the stored hash; `--new-bootstrap-code` prints a new one (the old dies) while
//!   the instance is unclaimed; any other argument exits 2;
//! * an instance that already has users prints no code (adopted, sign-in stays open).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::process::Command;

use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor};
use storage::harness::TestServer;

const OWNER_PW: &str = "Owner-pw-b007";

struct Run {
    code: Option<i32>,
    stdout: String,
    stderr: String,
}

fn migrate(owner_url: &str, args: &[&str]) -> Run {
    let mut c = Command::new(env!("CARGO_BIN_EXE_towhom-migrate"));
    for k in [
        "DATABASE_URL",
        "DATABASE_URL_FILE",
        "TOWHOM_APP_DATABASE_URL_FILE",
        "TOWHOM_VAULT_DATABASE_URL_FILE",
    ] {
        c.env_remove(k);
    }
    c.env("DATABASE_URL", owner_url).args(args);
    let out = c.output().expect("run towhom-migrate");
    Run {
        code: out.status.code(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    }
}

/// The printed code, checking the stdout format: exactly one `TOWHOM_BOOTSTRAP_CODE=` line and nothing else.
fn printed_code(run: &Run) -> String {
    assert_eq!(run.code, Some(0), "{}", run.stderr);
    let lines: Vec<&str> = run.stdout.lines().collect();
    assert_eq!(lines.len(), 1, "one stdout line: {:?}", run.stdout);
    let code = lines[0]
        .strip_prefix("TOWHOM_BOOTSTRAP_CODE=")
        .expect("TOWHOM_BOOTSTRAP_CODE=<code>")
        .to_owned();
    assert!(
        code.starts_with("twb_") && code.len() == 47,
        "a 256-bit code: {code}"
    );
    assert!(!run.stderr.contains(&code), "the code is never on stderr");
    code
}

async fn stored_hash(db: &PgPool) -> Option<Vec<u8>> {
    sqlx::query_scalar("SELECT code_hash FROM instance_bootstrap")
        .fetch_one(db)
        .await
        .expect("bootstrap row")
}

async fn owner_url(db: &PgPool) -> String {
    let opts = db.connect_options();
    let database = opts.get_database().expect("database").to_owned();
    let owner = format!("{database}_owner");
    db.execute(AssertSqlSafe(format!(
        "CREATE ROLE \"{owner}\" LOGIN SUPERUSER PASSWORD '{OWNER_PW}'"
    )))
    .await
    .expect("owner role");
    format!(
        "postgres://{owner}:{OWNER_PW}@{}:{}/{database}",
        opts.get_host(),
        opts.get_port()
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn migrate_prints_the_bootstrap_code_once() {
    let server = TestServer::start().await.expect("test database");

    // A fresh instance: the code is printed once and only its SHA-256 is stored.
    let db = server.fresh_db().await.expect("fresh db");
    let url = owner_url(&db).await;
    let first = migrate(&url, &[]);
    let code = printed_code(&first);
    assert!(
        first.stderr.contains("admin bootstrap code"),
        "{}",
        first.stderr
    );
    let hash = stored_hash(&db).await.expect("an unclaimed hash");
    assert_eq!(hash, auth::secret::token_hash(&code).to_vec());

    // A rerun shows nothing and keeps the code.
    let again = migrate(&url, &[]);
    assert_eq!(again.code, Some(0), "{}", again.stderr);
    assert!(
        again.stdout.is_empty(),
        "no code on a rerun: {}",
        again.stdout
    );
    assert!(
        again.stderr.contains("--new-bootstrap-code"),
        "{}",
        again.stderr
    );
    assert_eq!(stored_hash(&db).await, Some(hash.clone()));

    // Lost code: a new one replaces it while the instance is unclaimed.
    let reissued = printed_code(&migrate(&url, &["--new-bootstrap-code"]));
    assert_ne!(reissued, code);
    assert_eq!(
        stored_hash(&db).await,
        Some(auth::secret::token_hash(&reissued).to_vec())
    );

    // Any other argument is a configuration error.
    let bad = migrate(&url, &["--bootstrap"]);
    assert_eq!(bad.code, Some(2), "{}", bad.stderr);
    assert!(bad.stdout.is_empty());

    // An instance that already has users: adopted, no code.
    let db = server.fresh_db().await.expect("fresh db");
    storage::migrate(&db).await.expect("migrate");
    db.execute(
        "INSERT INTO users (id, identity_issuer, identity_subject)
         VALUES ('01900000-0000-7000-8000-00000000b071', 'https://id.example.test', 'veteran')",
    )
    .await
    .expect("existing user");
    let url = owner_url(&db).await;
    let adopted = migrate(&url, &[]);
    assert_eq!(adopted.code, Some(0), "{}", adopted.stderr);
    assert!(
        adopted.stdout.is_empty(),
        "no code for an instance with users"
    );
    assert_eq!(stored_hash(&db).await, None);
    let claimed: bool = sqlx::query_scalar(
        "SELECT claimed_at IS NOT NULL AND admin_user_id IS NULL FROM instance_bootstrap",
    )
    .fetch_one(&db)
    .await
    .expect("row");
    assert!(claimed, "adopted as claimed without an admin");
}
