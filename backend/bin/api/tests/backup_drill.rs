// SPDX-License-Identifier: AGPL-3.0-only
//! P16.02 acceptance — the `towhom-backup` binary and the drill script `infra/deployment/backup_drill.sh`.
//!
//! * `keygen` writes a 0600 key; a key file readable by others is refused (exit 2); `create` never overwrites;
//! * the drill restores a backup taken before a credential was revoked and a user deleted into a scratch database,
//!   re-applies the live replay set and verifies: PASS, and the revoked credential is not in the scratch database;
//! * a drill into a non-empty scratch database fails at the restore step (exit 1); missing configuration is exit 2.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use sqlx::{AssertSqlSafe, Executor};
use storage::harness::{Seeds, TestServer};

const BIN: &str = env!("CARGO_BIN_EXE_towhom-backup");
const SECRET_1: &str = "01900000-0000-7000-8000-0000000a0003";
const USER_B: &str = "01900000-0000-7000-8000-00000000a002";

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn scratch_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("towhom-backup-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn text(o: &Output) -> String {
    format!(
        "status {:?}\nstdout: {}\nstderr: {}",
        o.status.code(),
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    )
}

fn drill(source: &str, scratch: &str, key: &Path, backup: &Path) -> Output {
    Command::new("bash")
        .arg(repo().join("infra/deployment/backup_drill.sh"))
        .env("SOURCE_DATABASE_URL", source)
        .env("SCRATCH_DATABASE_URL", scratch)
        .env("TOWHOM_BACKUP_KEY_FILE", key)
        .env("BACKUP_FILE", backup)
        .env("TOWHOM_BACKUP_BIN", BIN)
        .output()
        .expect("drill runs")
}

#[tokio::test]
async fn drill_restores_replays_and_verifies() {
    let server = TestServer::start().await.expect("test database");
    let seeds = Seeds::from_dir(&repo().join("backend/crates/storage/tests/seeds")).expect("seeds");
    let source = server
        .seeded_db(&storage::MIGRATOR, &seeds)
        .await
        .expect("seeded");
    let source_url = server.database_url(&source);
    let dir = scratch_dir();

    // Key: 0600; a group/other-readable copy is refused.
    let key = dir.join("backup.key");
    let o = Command::new(BIN)
        .args(["keygen", "--out"])
        .arg(&key)
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", text(&o));
    assert_eq!(
        std::fs::metadata(&key).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let loose = dir.join("loose.key");
    std::fs::copy(&key, &loose).unwrap();
    std::fs::set_permissions(&loose, std::fs::Permissions::from_mode(0o644)).unwrap();
    let o = Command::new(BIN)
        .args(["inspect", "--in", "/nonexistent", "--key-file"])
        .arg(&loose)
        .output()
        .unwrap();
    assert_eq!(o.status.code(), Some(2), "{}", text(&o));

    // Backup, then changes the drill must replay.
    let backup = dir.join("nightly.twb");
    let create = || {
        Command::new(BIN)
            .args(["create", "--out"])
            .arg(&backup)
            .env("DATABASE_URL", &source_url)
            .env("TOWHOM_BACKUP_KEY_FILE", &key)
            .output()
            .unwrap()
    };
    let o = create();
    assert!(o.status.success(), "{}", text(&o));
    assert_eq!(
        std::fs::metadata(&backup).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let o = create();
    assert_eq!(o.status.code(), Some(1), "never overwrites: {}", text(&o));
    source
        .execute(AssertSqlSafe(format!(
            "DELETE FROM provider_secrets WHERE id = '{SECRET_1}';
             UPDATE users SET deleted_at = now() WHERE id = '{USER_B}';"
        )))
        .await
        .unwrap();

    let scratch = server.fresh_db().await.expect("scratch");
    let scratch_url = server.database_url(&scratch);
    let o = drill(&source_url, &scratch_url, &key, &backup);
    assert!(o.status.success(), "{}", text(&o));
    assert!(
        String::from_utf8_lossy(&o.stdout).contains("PASS backup drill"),
        "{}",
        text(&o)
    );
    let secrets: i64 = sqlx::query_scalar("SELECT count(*) FROM provider_secrets")
        .fetch_one(&scratch)
        .await
        .unwrap();
    assert_eq!(secrets, 0, "the revoked credential did not come back");
    let deleted: bool = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT deleted_at IS NOT NULL FROM users WHERE id = '{USER_B}'"
    )))
    .fetch_one(&scratch)
    .await
    .unwrap();
    assert!(deleted);
    for out in [&o.stdout, &o.stderr] {
        let s = String::from_utf8_lossy(out);
        assert!(
            !s.contains(SECRET_1) && !s.contains(USER_B),
            "output carries counts only: {s}"
        );
    }

    // A non-empty scratch database fails at the restore step; missing configuration is exit 2.
    let o = drill(&source_url, &scratch_url, &key, &backup);
    assert_eq!(o.status.code(), Some(1), "{}", text(&o));
    assert!(
        String::from_utf8_lossy(&o.stderr).contains("step: restore"),
        "{}",
        text(&o)
    );
    let o = drill(&source_url, "", &key, &backup);
    assert_eq!(o.status.code(), Some(2), "{}", text(&o));

    std::fs::remove_dir_all(&dir).ok();
}
