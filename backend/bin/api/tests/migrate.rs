// SPDX-License-Identifier: AGPL-3.0-only
//! P16.01 acceptance: `towhom-migrate`, the one-shot step of the production compose before the API and worker start
//! (blueprint §15.2 "one-shot migrations before start", "no default passwords"; docs/self-hosting/deployment.md).
//!
//! Expected behaviour:
//! * on an empty database it applies every embedded migration and creates the app and vault logins named in their
//!   own URL files: `LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS`, member of exactly `towhom_app` resp. `towhom_vault`;
//!   each login connects with its URL's password and can `SET ROLE` to its product role, never to the other;
//! * a second run changes nothing and succeeds; editing a URL's password and rerunning rotates it;
//! * configuration errors exit 2 (owner missing, both URL forms, a URL without password, the owner or one role for
//!   both logins, a built-in name, a NOLOGIN product role as a login); an unreachable database exits 1; no message
//!   ever contains a password.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::path::{Path, PathBuf};
use std::process::Command;

use api::migrate::{MigrateConfig, login_from_url};
use sqlx::postgres::PgPoolOptions;
use sqlx::{AssertSqlSafe, Executor, PgPool};
use storage::harness::TestServer;

const OWNER_PW: &str = "Owner-pw-1f0c";
const APP_PW: &str = "app:p@ss/w%rd-7";
const APP_PW_2: &str = "rotated-app-pw-9b2e";
const VAULT_PW: &str = "vault-pw-3c4d";

fn temp_dir(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("towhom-p1601-mig-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).expect("temp dir");
    p
}

fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn url(role: &str, password: &str, host: &str, port: u16, db: &str) -> String {
    format!("postgres://{role}:{}@{host}:{port}/{db}", enc(password))
}

fn write(dir: &Path, name: &str, body: &str) -> String {
    let p = dir.join(name);
    std::fs::write(&p, format!("{body}\n")).expect("write");
    p.display().to_string()
}

fn migrate(envs: &[(&str, &str)]) -> (Option<i32>, String) {
    let mut c = Command::new(env!("CARGO_BIN_EXE_towhom-migrate"));
    for k in [
        "DATABASE_URL",
        "DATABASE_URL_FILE",
        "TOWHOM_APP_DATABASE_URL_FILE",
        "TOWHOM_VAULT_DATABASE_URL_FILE",
    ] {
        c.env_remove(k);
    }
    c.envs(envs.iter().copied());
    let out = c.output().expect("run towhom-migrate");
    (
        out.status.code(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

fn assert_no_secret(stderr: &str) {
    for pw in [OWNER_PW, APP_PW, APP_PW_2, VAULT_PW, &enc(APP_PW)] {
        assert!(!stderr.contains(pw), "secret in output: {stderr}");
    }
}

async fn connect(url: &str) -> Result<PgPool, sqlx::Error> {
    PgPoolOptions::new().max_connections(1).connect(url).await
}

#[tokio::test(flavor = "multi_thread")]
async fn migrate_applies_the_schema_and_provisions_the_logins_idempotently() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("fresh db");
    let opts = db.connect_options();
    let (host, port) = (opts.get_host().to_owned(), opts.get_port());
    let database = opts.get_database().expect("database").to_owned();
    let owner = format!("{database}_owner");
    let app = format!("{database}_app_login");
    let vault = format!("{database}_vault_login");
    db.execute(AssertSqlSafe(format!(
        "CREATE ROLE \"{owner}\" LOGIN SUPERUSER PASSWORD '{OWNER_PW}'"
    )))
    .await
    .expect("owner role");

    let dir = temp_dir("run");
    let owner_file = write(
        &dir,
        "owner",
        &url(&owner, OWNER_PW, &host, port, &database),
    );
    let app_url = url(&app, APP_PW, &host, port, &database);
    let app_file = write(&dir, "app", &app_url);
    let vault_url = url(&vault, VAULT_PW, &host, port, &database);
    let vault_file = write(&dir, "vault", &vault_url);
    let envs = [
        ("DATABASE_URL_FILE", owner_file.as_str()),
        ("TOWHOM_APP_DATABASE_URL_FILE", app_file.as_str()),
        ("TOWHOM_VAULT_DATABASE_URL_FILE", vault_file.as_str()),
    ];

    for round in 0..2 {
        let (code, stderr) = migrate(&envs);
        assert_eq!(code, Some(0), "round {round}: {stderr}");
        assert_no_secret(&stderr);
    }
    let applied: i64 = sqlx::query_scalar("SELECT count(*) FROM _sqlx_migrations WHERE success")
        .fetch_one(&db)
        .await
        .expect("migrations table");
    assert_eq!(
        applied as usize,
        storage::MIGRATOR
            .iter()
            .filter(|m| m.migration_type.is_up_migration())
            .count()
    );

    for (login, member, other) in [
        (&app, "towhom_app", "towhom_vault"),
        (&vault, "towhom_vault", "towhom_app"),
    ] {
        let (can_login, superuser, bypass, inherit, createrole): (bool, bool, bool, bool, bool) = sqlx::query_as(
            "SELECT rolcanlogin, rolsuper, rolbypassrls, rolinherit, rolcreaterole FROM pg_roles WHERE rolname = $1",
        )
        .bind(login)
        .fetch_one(&db)
        .await
        .expect("login role");
        assert_eq!(
            (can_login, superuser, bypass, inherit, createrole),
            (true, false, false, false, false),
            "{login}"
        );
        let members: Vec<String> = sqlx::query_scalar(
            "SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid \
             JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1",
        )
        .bind(login)
        .fetch_all(&db)
        .await
        .expect("memberships");
        assert_eq!(members, vec![member.to_owned()], "{login}");
        let _ = other;
    }

    // Each login connects with its URL's password and acts only as its own product role.
    let app_pool = connect(&app_url).await.expect("app login connects");
    app_pool
        .execute("SET ROLE towhom_app")
        .await
        .expect("app → towhom_app");
    assert!(
        app_pool.execute("SET ROLE towhom_vault").await.is_err(),
        "app must not reach the vault role"
    );
    app_pool.close().await;
    let vault_pool = connect(&vault_url).await.expect("vault login connects");
    vault_pool
        .execute("SET ROLE towhom_vault")
        .await
        .expect("vault → towhom_vault");
    assert!(
        vault_pool.execute("SET ROLE towhom_app").await.is_err(),
        "vault must not reach the app role"
    );
    vault_pool.close().await;

    // Rotation: a new password in the URL file, rerun → the new one works, the old one is refused.
    let rotated = url(&app, APP_PW_2, &host, port, &database);
    write(&dir, "app", &rotated);
    let (code, stderr) = migrate(&envs);
    assert_eq!(code, Some(0), "{stderr}");
    assert!(
        connect(&app_url).await.is_err(),
        "the old password must stop working"
    );
    connect(&rotated)
        .await
        .expect("rotated password")
        .close()
        .await;

    // A NOLOGIN product role is never turned into a login.
    let product = write(
        &dir,
        "product",
        &url("towhom_vault", APP_PW, &host, port, &database),
    );
    let (code, stderr) = migrate(&[
        ("DATABASE_URL_FILE", owner_file.as_str()),
        ("TOWHOM_APP_DATABASE_URL_FILE", product.as_str()),
    ]);
    assert_eq!(code, Some(2), "{stderr}");
    assert_no_secret(&stderr);
    let still_nologin: bool =
        sqlx::query_scalar("SELECT NOT rolcanlogin FROM pg_roles WHERE rolname = 'towhom_vault'")
            .fetch_one(&db)
            .await
            .expect("vault role");
    assert!(still_nologin);

    // An unreachable database exits 1 without echoing the URL or password.
    let dead = write(
        &dir,
        "dead",
        &url(&owner, OWNER_PW, "127.0.0.1", 1, &database),
    );
    let (code, stderr) = migrate(&[("DATABASE_URL_FILE", dead.as_str())]);
    assert_eq!(code, Some(1), "{stderr}");
    assert_no_secret(&stderr);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn configuration_errors_exit_2_without_secrets() {
    let dir = temp_dir("cfg");
    let owner = write(
        &dir,
        "owner",
        &url("towhom_owner", OWNER_PW, "db", 5432, "towhom"),
    );
    let app = write(
        &dir,
        "app",
        &url("towhom_app_login", APP_PW, "db", 5432, "towhom"),
    );
    let no_pw = write(&dir, "nopw", "postgres://towhom_app_login@db:5432/towhom");
    let as_owner = write(
        &dir,
        "asowner",
        &url("towhom_owner", APP_PW, "db", 5432, "towhom"),
    );
    let builtin = write(
        &dir,
        "builtin",
        &url("postgres", APP_PW, "db", 5432, "towhom"),
    );
    let upper = write(&dir, "upper", &url("Towhom", APP_PW, "db", 5432, "towhom"));
    let missing = dir.join("missing").display().to_string();
    let cases: Vec<(Vec<(&str, &str)>, &str)> = vec![
        (vec![], "DATABASE_URL or DATABASE_URL_FILE"),
        (
            vec![
                ("DATABASE_URL", "postgres://a:b@h/d"),
                ("DATABASE_URL_FILE", &owner),
            ],
            "not both",
        ),
        (vec![("DATABASE_URL_FILE", &missing)], "DATABASE_URL_FILE"),
        (vec![("DATABASE_URL", "mysql://x")], "postgres://"),
        (
            vec![
                ("DATABASE_URL_FILE", &owner),
                ("TOWHOM_APP_DATABASE_URL_FILE", &no_pw),
            ],
            "no password",
        ),
        (
            vec![
                ("DATABASE_URL_FILE", &owner),
                ("TOWHOM_APP_DATABASE_URL_FILE", &as_owner),
            ],
            "owner",
        ),
        (
            vec![
                ("DATABASE_URL_FILE", &owner),
                ("TOWHOM_APP_DATABASE_URL_FILE", &builtin),
            ],
            "built-in",
        ),
        (
            vec![
                ("DATABASE_URL_FILE", &owner),
                ("TOWHOM_VAULT_DATABASE_URL_FILE", &upper),
            ],
            "lower-case",
        ),
        (
            vec![
                ("DATABASE_URL_FILE", &owner),
                ("TOWHOM_APP_DATABASE_URL_FILE", &app),
                ("TOWHOM_VAULT_DATABASE_URL_FILE", &app),
            ],
            "different roles",
        ),
    ];
    for (envs, says) in cases {
        let (code, stderr) = migrate(&envs);
        assert_eq!(code, Some(2), "{envs:?}: {stderr}");
        assert!(stderr.contains(says), "{envs:?}: {stderr}");
        assert_no_secret(&stderr);
    }
    let (code, _) = {
        let out = Command::new(env!("CARGO_BIN_EXE_towhom-migrate"))
            .arg("--force")
            .output()
            .expect("run");
        (out.status.code(), ())
    };
    assert_eq!(code, Some(2));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn url_parsing_and_redaction() {
    let login = login_from_url(
        "postgresql://towhom_app_login:a%3Ab%40c%2Fd@db:5432/towhom?sslmode=disable",
        "X",
    )
    .expect("valid");
    assert_eq!(
        (login.role.as_str(), login.password.as_str()),
        ("towhom_app_login", "a:b@c/d")
    );
    // The last '@' separates the host, so an unencoded '@' in the password still parses.
    let login = login_from_url("postgres://u_1:p@ss@db/towhom", "X").expect("valid");
    assert_eq!(login.password, "p@ss");
    for bad in [
        "postgres://db/towhom",
        "postgres://pg_monitor:x@db/d",
        "postgres://u-x:y@db/d",
        "postgres://u:%zz@db/d",
    ] {
        assert!(login_from_url(bad, "X").is_err(), "{bad}");
    }
    let config = MigrateConfig::from_env(|k| {
        (k == "DATABASE_URL").then(|| format!("postgres://owner_x:{OWNER_PW}@db/towhom"))
    })
    .expect("config");
    assert!(config.app_login.is_none() && config.vault_login.is_none());
    assert!(!format!("{config:?}").contains(OWNER_PW));
    let login = login_from_url(&format!("postgres://u:{VAULT_PW}@db/d"), "X").expect("valid");
    assert!(!format!("{login:?}").contains(VAULT_PW));
}
