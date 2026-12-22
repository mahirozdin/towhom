// SPDX-License-Identifier: AGPL-3.0-only
//! P17.04 acceptance — restore-with-purge drill (ADR-0015; blueprint §18.3, P7 exit gate).
//!
//! Backup → delete a user → restore → purge re-applied, through the operator tooling (`towhom-backup` and
//! `infra/deployment/backup_drill.sh`):
//!
//! * after the nightly backup, user B's deletion request completes (user and membership tombstoned, every session
//!   and device revoked, the BYOK key purged) and user A asks for deletion; the drill restores the backup into a
//!   scratch database with the live replay set: none of B's data is live again, B's job is completed, A's pending
//!   request is not lost and keeps its original request time;
//! * the drill measures RPO (replay capture − backup capture) and RTO (inspect + restore + replay + verify) and
//!   checks them against the proposed 1 h / 4 h targets: a missed target fails the drill (exit 1), a malformed
//!   target is a configuration error (exit 2);
//! * output carries counts and times only, never an ID.
//!
//! Registered in `backend/bin/api/Cargo.toml` (it drives that package's `towhom-backup` binary).

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::Duration;

use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor};
use storage::harness::{Seeds, TestServer};

const BIN: &str = env!("CARGO_BIN_EXE_towhom-backup");
const USER_A: &str = "01900000-0000-7000-8000-00000000a001";
const USER_B: &str = "01900000-0000-7000-8000-00000000a002";
const MEMBERSHIP_B: &str = "01900000-0000-7000-8000-00000000c003";
const PERSONAL_ORG: &str = "01900000-0000-7000-8000-00000000b001";
const DEVICE_B: &str = "01900000-0000-7000-8000-0000000f1001";
const BYOK_B: &str = "01900000-0000-7000-8000-0000000f1a01";
const SESSION_B: &str = "01900000-0000-7000-8000-0000001d0001";
/// The seeded deletion request for user B (requested, not yet run).
const JOB_B: &str = "01900000-0000-7000-8000-0000000b001c";
const JOB_A: &str = "01900000-0000-7000-8000-0000001d0002";
const RPO_TARGET_MS: u64 = 3_600_000;
const RTO_TARGET_MS: u64 = 14_400_000;

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn scratch_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("towhom-purge-drill-{}", std::process::id()));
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

fn drill(source: &str, scratch: &str, key: &Path, backup: &Path, env: &[(&str, &str)]) -> Output {
    let mut c = Command::new("bash");
    c.arg(repo().join("infra/deployment/backup_drill.sh"))
        .env("SOURCE_DATABASE_URL", source)
        .env("SCRATCH_DATABASE_URL", scratch)
        .env("TOWHOM_BACKUP_KEY_FILE", key)
        .env("BACKUP_FILE", backup)
        .env("TOWHOM_BACKUP_BIN", BIN)
        .env_remove("DRILL_RPO_TARGET_S")
        .env_remove("DRILL_RTO_TARGET_S");
    for (k, v) in env {
        c.env(k, v);
    }
    c.output().expect("drill runs")
}

/// `drill rpo_ms=… rto_ms=…` → `(rpo_ms, rto_ms)`.
fn measured(o: &Output) -> (u64, u64) {
    let out = String::from_utf8_lossy(&o.stdout);
    let line = out
        .lines()
        .find(|l| l.starts_with("drill rpo_ms="))
        .unwrap_or_else(|| panic!("no measurement line: {}", text(o)));
    let field = |name: &str| -> u64 {
        line.split(' ')
            .find_map(|f| f.strip_prefix(name))
            .and_then(|v| v.parse().ok())
            .unwrap_or_else(|| panic!("no {name} in {line}"))
    };
    (field("rpo_ms="), field("rto_ms="))
}

/// Whether the `bash` the drill runs on has a sub-second clock (`EPOCHREALTIME`, from Bash 5.0).
fn bash_has_ms_clock() -> bool {
    let o = Command::new("bash")
        .arg("-c")
        .arg("echo \"${EPOCHREALTIME:-}\"")
        .output()
        .expect("bash runs");
    assert!(o.status.success(), "{}", text(&o));
    !o.stdout.trim_ascii().is_empty()
}

/// An RTO the drill can really measure, within the target. The drill starts processes, so a sub-second clock always
/// sees at least 1 ms; the whole-second clock sees 0 when it starts and ends within the same second.
fn rto_plausible(rto_ms: u64, ms_clock: bool) -> bool {
    rto_ms <= RTO_TARGET_MS
        && if ms_clock {
            rto_ms >= 1
        } else {
            rto_ms.is_multiple_of(1000)
        }
}

/// Snapshot time text → ms since the epoch, through the drill script's own parser (sourced, not run).
fn ts_ms(ts: &str) -> String {
    let o = Command::new("bash")
        .arg("-c")
        .arg("source \"$1\" && ts_ms \"$2\"")
        .arg("drill-test")
        .arg(repo().join("infra/deployment/backup_drill.sh"))
        .arg(ts)
        .output()
        .expect("bash runs");
    assert!(o.status.success(), "{ts}: {}", text(&o));
    String::from_utf8_lossy(&o.stdout).trim().to_owned()
}

/// PostgreSQL drops trailing zeros of the fraction, never leading ones: `.05` is 50 ms, `.012345` is 12 ms. A
/// `date` that reads the fraction as a number (uutils) turned `.05` into 500 ms and made the RPO negative.
#[test]
fn snapshot_time_keeps_leading_zeros_of_the_fraction() {
    for (ts, ms) in [
        ("2026-12-19 10:00:00+00", "1797674400000"),
        ("2026-12-19 10:00:00.5+00", "1797674400500"),
        ("2026-12-19 10:00:00.05+00", "1797674400050"),
        ("2026-12-19 10:00:00.012345+00", "1797674400012"),
        ("2026-12-19 10:00:00.000999+00", "1797674400000"),
        ("2026-12-19 10:00:00.999999+00", "1797674400999"),
        ("2026-12-19 13:00:00.07+03", "1797674400070"),
    ] {
        assert_eq!(ts_ms(ts), ms, "{ts}");
    }
}

/// The RTO clock never runs backwards: a `date +%s%3N` that reads the seconds and the fraction at different
/// instants (uutils) stepped back by up to a second across a second boundary and made the RTO negative.
#[test]
fn drill_clock_never_runs_backwards() {
    let o = Command::new("bash")
        .arg("-c")
        .arg(
            "source \"$1\" || exit 9; prev=0
             for _ in $(seq 1 3000); do
               t=$(now_ms); [ \"$t\" -ge \"$prev\" ] || { echo \"back $prev -> $t\"; exit 1; }; prev=$t
             done",
        )
        .arg("drill-test")
        .arg(repo().join("infra/deployment/backup_drill.sh"))
        .output()
        .expect("bash runs");
    assert!(o.status.success(), "{}", text(&o));
}

/// Before Bash 5.0 there is no `EPOCHREALTIME` (unset here, as Bash 4.4 has it): the clock falls back to whole
/// seconds instead of aborting under `set -u`.
#[test]
fn drill_clock_works_without_epochrealtime() {
    let now = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("after 1970")
            .as_millis()
    };
    let before = now();
    let o = Command::new("bash")
        .arg("-c")
        .arg("unset EPOCHREALTIME; source \"$1\" && now_ms")
        .arg("drill-test")
        .arg(repo().join("infra/deployment/backup_drill.sh"))
        .output()
        .expect("bash runs");
    assert!(o.status.success(), "{}", text(&o));
    let ms: u128 = String::from_utf8_lossy(&o.stdout)
        .trim()
        .parse()
        .unwrap_or_else(|_| panic!("not a number: {}", text(&o)));
    assert!(
        (before - 1000..=now()).contains(&ms),
        "{ms} is not the current time ({before})"
    );
}

/// On a real Bash 4 the drill can finish within one clock second and report 0; with a sub-second clock 0 is a
/// broken measurement.
#[test]
fn zero_rto_is_plausible_only_on_the_whole_second_clock() {
    for (rto_ms, ms_clock, ok) in [
        (0, false, true),
        (0, true, false),
        (1, true, true),
        (1, false, false),
        (1000, false, true),
        (1500, false, false),
        (RTO_TARGET_MS, true, true),
        (RTO_TARGET_MS, false, true),
        (RTO_TARGET_MS + 1, true, false),
        (RTO_TARGET_MS + 1000, false, false),
    ] {
        assert_eq!(
            rto_plausible(rto_ms, ms_clock),
            ok,
            "{rto_ms} ms, sub-second clock: {ms_clock}"
        );
    }
}

/// The whole-second clock can miss almost a second (1,800 ms counts as 1 s from x.1 to x+1.9), so on it the drill
/// passes only when the target holds for the longest RTO the reading allows. The sub-second clock gets no margin.
#[test]
fn whole_second_clock_never_passes_an_exceeded_rto() {
    let dir = std::env::temp_dir().join(format!("towhom-rto-drill-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    // Stand-ins as shell functions: a backup binary that only prints its summary, and a clock that reads 100 s at
    // the start and 100 s + CLOCK_DELTA_S once `verify` has run.
    let fakes = dir.join("fakes.sh");
    std::fs::write(
        &fakes,
        r#"unset EPOCHREALTIME
if [ -n "${CLOCK_FIXED_US:-}" ]; then EPOCHREALTIME=$CLOCK_FIXED_US; fi
fake_backup() {
  if [ "$1" = verify ]; then : >"$CLOCK_LATE"; fi
  echo "fake $1, captured 2026-12-19 10:00:00+00: 1 tables"
}
date() {
  if [ "$*" != +%s ]; then command date "$@"
  elif [ -e "$CLOCK_LATE" ]; then echo $((100 + CLOCK_DELTA_S))
  else echo 100; fi
}
"#,
    )
    .expect("fakes");
    let late = dir.join("late");
    let run = |clock: (&str, &str), target: &str| {
        std::fs::remove_file(&late).ok();
        drill(
            "source",
            "scratch",
            &dir.join("key"),
            &dir.join("backup"),
            &[
                ("BASH_ENV", fakes.to_str().expect("utf-8 path")),
                ("TOWHOM_BACKUP_BIN", "fake_backup"),
                ("CLOCK_LATE", late.to_str().expect("utf-8 path")),
                clock,
                ("DRILL_RTO_TARGET_S", target),
            ],
        )
    };
    for (delta_s, target_s, code) in [
        ("0", "1", 0), // under 1 s
        ("1", "1", 1), // 0–2 s: may be 1,800 ms
        ("1", "2", 0), // under 2 s
        ("2", "2", 1),
        ("0", "0", 1),
        ("14399", "14400", 0),
        ("14400", "14400", 1),
    ] {
        let o = run(("CLOCK_DELTA_S", delta_s), target_s);
        let what = format!("{delta_s} s read, {target_s} s target: {}", text(&o));
        assert_eq!(o.status.code(), Some(code), "{what}");
        assert_eq!(
            measured(&o).1,
            delta_s.parse::<u64>().unwrap() * 1000,
            "{what}"
        );
        let stderr = String::from_utf8_lossy(&o.stderr);
        assert_eq!(
            stderr.contains("RTO ") && stderr.contains(&format!("over the {target_s}s target")),
            code == 1,
            "{what}"
        );
    }
    let o = run(("CLOCK_FIXED_US", "100.000000"), "0");
    assert!(
        o.status.success(),
        "no margin on the sub-second clock: {}",
        text(&o)
    );
    std::fs::remove_dir_all(&dir).ok();
}

async fn holds(db: &PgPool, sql: &str) -> bool {
    sqlx::query_scalar(AssertSqlSafe(format!("SELECT EXISTS ({sql})")))
        .fetch_one(db)
        .await
        .expect("query")
}

#[tokio::test]
async fn restore_with_purge_drill() {
    let server = TestServer::start().await.expect("test database");
    let seeds = Seeds::from_dir(&repo().join("backend/crates/storage/tests/seeds")).expect("seeds");
    let source = server
        .seeded_db(&storage::MIGRATOR, &seeds)
        .await
        .expect("seeded");
    let source_url = server.database_url(&source);
    // User B signed in on a device before the backup.
    source
        .execute(AssertSqlSafe(format!(
            "INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at)
             VALUES ('{SESSION_B}', '{USER_B}', 'seed-install-1', 'android', now(), now() + interval '30 days')"
        )))
        .await
        .expect("session of user B");

    let dir = scratch_dir();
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
    let backup = dir.join("nightly.twb");
    let o = Command::new(BIN)
        .args(["create", "--out"])
        .arg(&backup)
        .env("DATABASE_URL", &source_url)
        .env("TOWHOM_BACKUP_KEY_FILE", &key)
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", text(&o));
    tokio::time::sleep(Duration::from_millis(20)).await;

    // Delete user B after the backup: the erase of the seeded request, then the job completes. User A asks too.
    source
        .execute(AssertSqlSafe(format!(
            "BEGIN;
             UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'all_sessions'
              WHERE user_id = '{USER_B}' AND revoked_at IS NULL;
             UPDATE devices SET revoked_at = now() WHERE user_id = '{USER_B}' AND revoked_at IS NULL;
             DELETE FROM byok_secrets WHERE user_id = '{USER_B}';
             UPDATE memberships SET deleted_at = now() WHERE id = '{MEMBERSHIP_B}';
             UPDATE users SET deleted_at = now() WHERE id = '{USER_B}';
             UPDATE deletion_jobs SET state = 'completed', completed_at = now() WHERE id = '{JOB_B}';
             INSERT INTO deletion_jobs (id, organization_id, requested_by, target_kind, target_id)
             VALUES ('{JOB_A}', '{PERSONAL_ORG}', '{USER_A}', 'user', '{USER_A}');
             COMMIT;"
        )))
        .await
        .expect("delete user B");

    let scratch = server.fresh_db().await.expect("scratch");
    let o = drill(
        &source_url,
        &server.database_url(&scratch),
        &key,
        &backup,
        &[],
    );
    assert!(o.status.success(), "{}", text(&o));
    let stdout = String::from_utf8_lossy(&o.stdout);
    assert!(
        stdout.contains("PASS backup drill") && stdout.contains("RPO ") && stdout.contains("RTO "),
        "{}",
        text(&o)
    );
    let (rpo_ms, rto_ms) = measured(&o);
    assert!(
        (20..=RPO_TARGET_MS).contains(&rpo_ms),
        "RPO is the backup's age at the replay capture: {rpo_ms} ms"
    );
    let ms_clock = bash_has_ms_clock();
    assert!(
        rto_plausible(rto_ms, ms_clock),
        "RTO {rto_ms} ms, sub-second clock: {ms_clock}"
    );
    println!("restore-with-purge drill: RPO {rpo_ms} ms, RTO {rto_ms} ms");

    // Purge re-applied: nothing of user B is live again.
    for (what, sql) in [
        (
            "user B stays deleted",
            format!("SELECT 1 FROM users WHERE id = '{USER_B}' AND deleted_at IS NOT NULL"),
        ),
        (
            "B's membership stays deleted",
            format!(
                "SELECT 1 FROM memberships WHERE id = '{MEMBERSHIP_B}' AND deleted_at IS NOT NULL"
            ),
        ),
        (
            "B's session stays revoked",
            format!(
                "SELECT 1 FROM auth_sessions WHERE id = '{SESSION_B}' AND revoked_at IS NOT NULL
                    AND revoke_reason = 'all_sessions'"
            ),
        ),
        (
            "B's device stays revoked",
            format!("SELECT 1 FROM devices WHERE id = '{DEVICE_B}' AND revoked_at IS NOT NULL"),
        ),
        (
            "B's deletion request is completed",
            format!(
                "SELECT 1 FROM deletion_jobs WHERE id = '{JOB_B}' AND state = 'completed'
                    AND completed_at IS NOT NULL"
            ),
        ),
        (
            "A's pending request is not lost",
            format!(
                "SELECT 1 FROM deletion_jobs d WHERE d.id = '{JOB_A}' AND d.state = 'requested'
                    AND d.target_id = '{USER_A}'"
            ),
        ),
    ] {
        assert!(holds(&scratch, &sql).await, "{what}");
    }
    assert!(
        !holds(
            &scratch,
            &format!("SELECT 1 FROM byok_secrets WHERE id = '{BYOK_B}'")
        )
        .await,
        "B's purged BYOK key does not come back"
    );
    assert!(
        !holds(
            &scratch,
            &format!(
                "SELECT 1 FROM auth_sessions WHERE user_id = '{USER_B}' AND revoked_at IS NULL"
            )
        )
        .await,
        "no session of B is live"
    );
    let at = |db: PgPool| async move {
        sqlx::query_scalar::<_, String>(AssertSqlSafe(format!(
            "SELECT requested_at::text FROM deletion_jobs WHERE id = '{JOB_A}'"
        )))
        .fetch_one(&db)
        .await
        .expect("requested_at")
    };
    assert_eq!(
        at(scratch.clone()).await,
        at(source.clone()).await,
        "the deadline keeps counting from A's original request"
    );
    for out in [&o.stdout, &o.stderr] {
        let s = String::from_utf8_lossy(out);
        for id in [
            USER_A,
            USER_B,
            MEMBERSHIP_B,
            SESSION_B,
            BYOK_B,
            JOB_A,
            JOB_B,
        ] {
            assert!(!s.contains(id), "output carries counts and times only: {s}");
        }
    }

    // The whole drill also passes on a Bash without EPOCHREALTIME (before 5.0).
    let old_bash = dir.join("old-bash.sh");
    std::fs::write(&old_bash, "unset EPOCHREALTIME\n").unwrap();
    let o = drill(
        &source_url,
        &server.database_url(&server.fresh_db().await.expect("scratch old bash")),
        &key,
        &backup,
        &[("BASH_ENV", old_bash.to_str().expect("utf-8 path"))],
    );
    assert!(o.status.success(), "{}", text(&o));
    let (_, rto_ms) = measured(&o);
    assert!(
        rto_plausible(rto_ms, false),
        "whole-second RTO: {rto_ms} ms"
    );

    // A missed target fails the drill; a malformed one is a configuration error.
    let o = drill(
        &source_url,
        &server.database_url(&server.fresh_db().await.expect("scratch 2")),
        &key,
        &backup,
        &[("DRILL_RPO_TARGET_S", "0")],
    );
    assert_eq!(o.status.code(), Some(1), "{}", text(&o));
    assert!(
        String::from_utf8_lossy(&o.stderr).contains("RPO ")
            && String::from_utf8_lossy(&o.stderr).contains("over the 0s target"),
        "{}",
        text(&o)
    );
    assert!(
        !String::from_utf8_lossy(&o.stdout).contains("PASS backup drill"),
        "{}",
        text(&o)
    );
    let o = drill(
        &source_url,
        &server.database_url(&server.fresh_db().await.expect("scratch 3")),
        &key,
        &backup,
        &[("DRILL_RTO_TARGET_S", "4h")],
    );
    assert_eq!(o.status.code(), Some(2), "{}", text(&o));

    std::fs::remove_dir_all(&dir).ok();
}
