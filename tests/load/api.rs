// SPDX-License-Identifier: AGPL-3.0-only
//! P17.01 load suite of the API process (blueprint §16.1 "Backend metadata API ≤ 150 ms p95, same region, excludes
//! provider calls"; §16.2 long-lived connections; docs/benchmarks/load-and-chaos.md). Built as the `load_api`
//! integration test of `backend/bin/api` (`[[test]]` there), so it drives the real `towhom-api` binary.
//!
//! Expected behaviour comes from the blueprint budgets, not from the implementation:
//!
//! * **Metadata API under concurrency:** `TOWHOM_LOAD_CLIENTS` clients (default 8) call the metadata endpoints a
//!   client uses (`/v1/me`, folders, a 50-message page, the change feed, a snapshot page) for `TOWHOM_LOAD_SECONDS`
//!   (default 5) against a seeded corpus (`TOWHOM_LOAD_MESSAGES`, default 10 000 messages; 300 changes). Every
//!   answer is `200` (no 5xx, no `429` with quotas unset) and each endpoint's p95 is within the §16.1 budget. There
//!   is one window and it is judged as it is; on a busy machine the test waits before it (`until_quiet`, P24.14).
//! * **Long-lived connections:** `TOWHOM_LOAD_LIVE` (default 200) `WS /v1/live` subscribers stay open together; one
//!   committed change wakes every one of them (`changed`). The process RSS growth per held connection is measured
//!   and printed (the §16.2 `memory = connections × measured bytes` input), not asserted: there is no budget for it.
//!
//! Each test prints one `LOAD_RECORD {json}` line with the setup (CPU count, OS, build profile, corpus, clients,
//! duration) and the results; docs/benchmarks/load-and-chaos.md records them. Same host, loopback: no network cost.
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

#[path = "process.rs"]
mod process;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use process::*;
use service::harness::*;

/// §16.1 "Backend metadata API" proposed p95 target.
const METADATA_P95_BUDGET: Duration = Duration::from_millis(150);

/// The checkout as the release gate (`perf_budget.py release`) matches it against the release commit:
/// `<short sha>[ + local changes]`. Any uncommitted tracked change in the repository marks it.
fn checkout() -> String {
    let repo = concat!(env!("CARGO_MANIFEST_DIR"), "/../../..");
    let git = |args: &[&str]| {
        std::process::Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(args)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
    };
    let sha = git(&["rev-parse", "--short", "HEAD"]).unwrap_or_else(|| "unknown".into());
    let dirty = match git(&["status", "--porcelain", "--untracked-files=no"]) {
        Some(s) if s.is_empty() => "",
        _ => " + local changes",
    };
    format!("{sha}{dirty}")
}

/// Whether `exe` may not be the build of the checkout's sources: one of its sources (cargo's dep-info `<exe>.d`
/// next to it) is newer than the binary or gone, or the dep-info is missing or unreadable (provenance unproven). A
/// checkout switched after the build rewrites the sources it changes, so they are newer than the binary.
fn older_than_its_sources(exe: &std::path::Path) -> bool {
    let modified = |p: &std::path::Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    let Some(built) = modified(exe) else {
        return true;
    };
    let Ok(dep_info) = std::fs::read_to_string(exe.with_extension("d")) else {
        return true;
    };
    // The first rule is `<exe>: <source> <source> …`; a space inside a path is escaped as `\ `.
    let Some((_, deps)) = dep_info.lines().next().and_then(|l| l.split_once(": ")) else {
        return true;
    };
    let deps = deps.replace("\\ ", "\u{0}");
    let sources: Vec<String> = deps
        .split_whitespace()
        .map(|d| d.replace('\u{0}', " "))
        .collect();
    sources.is_empty()
        || sources
            .iter()
            .any(|d| modified(std::path::Path::new(d)).is_none_or(|t| t > built))
}

/// The build configuration of `towhom-api` that cargo's dep-info leaves out (P17.18): the workspace manifest (its
/// profiles), the lock file, the toolchain pin, every workspace member's manifest and any cargo config file present.
/// A change to one of them can change the binary without touching a source.
fn build_configuration() -> Vec<std::path::PathBuf> {
    let backend = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut config = vec![
        backend.join("Cargo.toml"),
        backend.join("Cargo.lock"),
        backend.join("../rust-toolchain.toml"),
    ];
    for members in ["bin", "crates"] {
        let Ok(dirs) = std::fs::read_dir(backend.join(members)) else {
            continue;
        };
        for dir in dirs.flatten() {
            let manifest = backend
                .join(members)
                .join(dir.file_name())
                .join("Cargo.toml");
            if manifest.is_file() {
                config.push(manifest);
            }
        }
    }
    for root in [backend.clone(), backend.join("..")] {
        for name in [".cargo/config.toml", ".cargo/config"] {
            if root.join(name).is_file() {
                config.push(root.join(name));
            }
        }
    }
    config
}

/// Whether `exe` may not be the build of the checkout: it is older than its sources (`older_than_its_sources`), or
/// one of the build configuration files (`config`) is newer than the binary or gone.
fn older_than_its_inputs(exe: &std::path::Path, config: &[std::path::PathBuf]) -> bool {
    let modified = |p: &std::path::Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    let Some(built) = modified(exe) else {
        return true;
    };
    older_than_its_sources(exe) || config.iter().any(|c| modified(c).is_none_or(|t| t > built))
}

/// The build label of a record: `<checkout> (cargo test, <profile>)` when the checkout at the start of the run
/// (`start`, read before the API process starts) is still the checkout when the record is written (`end`) and the
/// binary is not older than its sources (`stale`); otherwise `unknown (…)`, which the release gate never matches
/// (P17 review r2: a checkout switched while the API process ran must not label the record with the new commit).
fn measured_build(start: &str, end: &str, stale: bool) -> String {
    let profile = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    };
    let build = if stale {
        "unknown (towhom-api is older than its sources or build configuration)".to_owned()
    } else if start != end {
        format!("unknown (the checkout changed during the run: {start} -> {end})")
    } else {
        start.to_owned()
    };
    format!("{build} (cargo test, {profile})")
}

/// The build a run measures, captured before the API process starts.
struct Build {
    start: String,
    stale: bool,
}

impl Build {
    fn capture() -> Self {
        Self {
            start: checkout(),
            stale: older_than_its_inputs(
                std::path::Path::new(env!("CARGO_BIN_EXE_towhom-api")),
                &build_configuration(),
            ),
        }
    }

    fn label(&self) -> String {
        measured_build(&self.start, &checkout(), self.stale)
    }
}

fn setup_json(build: &Build) -> serde_json::Value {
    serde_json::json!({
        "build": build.label(),
        "cpus": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
        "network": "loopback, same host",
    })
}

/// The longest wait for a quiet machine before the window (P24.14).
const QUIET_WAIT: Duration = Duration::from_secs(600);

#[derive(Debug, PartialEq)]
struct Quiet {
    quiet: bool,
    /// The one-minute load average the window starts at; `None`: this system does not say.
    load: Option<f64>,
    waited: Duration,
}

/// Waits until `load` (the one-minute load average) is at or below `cpus`, at most [`QUIET_WAIT`], with a line per
/// minute. A time measured while more work waits than the machine has processors is also that work's time, so the
/// wait comes before the one window; nothing is measured again, and the budget decides whether it got quiet or not.
/// The same rule as `untilQuiet` in `apps/client/e2e/perf-gate.ts`. An unknown load does not wait.
fn until_quiet(
    cpus: usize,
    mut load: impl FnMut() -> Option<f64>,
    now: impl Fn() -> Duration,
    mut sleep: impl FnMut(Duration),
    mut say: impl FnMut(String),
) -> Quiet {
    let start = now();
    let mut said = 0;
    loop {
        let load = load();
        let waited = now() - start;
        let quiet = load.is_none_or(|l| l <= cpus as f64);
        if quiet || waited >= QUIET_WAIT {
            return Quiet {
                quiet,
                load,
                waited,
            };
        }
        let minutes = waited.as_secs() / 60;
        if minutes >= said {
            say(format!(
                "waiting for a quiet machine: load {:.1} on {cpus} processors, {minutes} of {} minutes",
                load.unwrap_or_default(),
                QUIET_WAIT.as_secs() / 60
            ));
            said = minutes + 1;
        }
        sleep(Duration::from_secs(5));
    }
}

fn wait_until_quiet() -> Quiet {
    let start = Instant::now();
    until_quiet(
        std::thread::available_parallelism().map_or(1, |n| n.get()),
        || {
            let text = std::fs::read_to_string("/proc/loadavg").ok()?;
            text.split_whitespace().next()?.parse().ok()
        },
        || start.elapsed(),
        std::thread::sleep,
        |line| eprintln!("{line}"),
    )
}

/// Runs [`until_quiet`] on 24 invented processors with `load(seconds since the start)`; the clock moves only in a
/// sleep of `nap` (default: the one asked for).
fn invented(load: impl Fn(u64) -> Option<f64>, nap: Option<Duration>) -> (Quiet, Vec<String>) {
    let clock = std::cell::Cell::new(Duration::from_secs(5_000));
    let mut lines = Vec::new();
    let quiet = until_quiet(
        24,
        || load(clock.get().as_secs() - 5_000),
        || clock.get(),
        |d| clock.set(clock.get() + nap.unwrap_or(d)),
        |l| lines.push(l),
    );
    (quiet, lines)
}

#[test]
fn a_quiet_or_unknown_machine_is_measured_at_once() {
    for load in [Some(0.0), Some(24.0), None] {
        let (q, lines) = invented(|_| load, None);
        assert_eq!((q.quiet, q.load, q.waited), (true, load, Duration::ZERO));
        assert!(lines.is_empty(), "{lines:?}");
    }
}

#[test]
fn a_busy_machine_is_waited_for_with_a_line_per_minute() {
    let (q, lines) = invented(|s| Some(if s < 130 { 24.01 } else { 23.5 }), None);
    assert_eq!((q.quiet, q.load), (true, Some(23.5)));
    assert!((130..140).contains(&q.waited.as_secs()), "{q:?}");
    assert_eq!(lines.len(), 3, "at 0, 1 and 2 minutes: {lines:?}");
}

#[test]
fn a_machine_that_never_gets_quiet_is_measured_after_ten_minutes() {
    let (q, lines) = invented(|_| Some(60.0), None);
    assert_eq!(
        (q.quiet, q.load, q.waited.as_secs()),
        (false, Some(60.0), 600)
    );
    assert_eq!(lines.len(), 10, "{lines:?}");
    // a sleep that lasts too long does not start the ten minutes again
    let (q, _) = invented(|_| Some(60.0), Some(Duration::from_secs(420)));
    assert_eq!(q.waited.as_secs(), 840);
}

/// P17 review r2: the record names the build the API process ran, not the checkout at the time it is written.
#[test]
fn a_record_names_the_measured_build_not_a_later_checkout() {
    let ok = measured_build("abc1234", "abc1234", false);
    assert!(ok.starts_with("abc1234 (cargo test, "), "{ok}");
    for (start, end, stale) in [
        ("abc1234", "def5678", false),
        ("abc1234", "abc1234 + local changes", false),
        ("abc1234", "abc1234", true),
    ] {
        let label = measured_build(start, end, stale);
        assert!(
            label.starts_with("unknown ("),
            "{start} -> {end}, stale {stale}: {label}"
        );
    }
}

/// P17 review r2: a binary built before the checkout changed its sources is not the checkout's build.
#[test]
fn a_binary_older_than_one_of_its_sources_is_stale() {
    let dir = std::env::temp_dir().join(format!("towhom-load-build-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("with space")).unwrap();
    let (exe, src, spaced) = (
        dir.join("towhom-api"),
        dir.join("main.rs"),
        dir.join("with space/lib.rs"),
    );
    let at = |p: &std::path::Path, secs: u64| {
        std::fs::write(p, b"x").unwrap();
        std::fs::File::options()
            .write(true)
            .open(p)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(secs))
            .unwrap();
    };
    at(&src, 1_000);
    at(&spaced, 1_000);
    at(&exe, 2_000);
    assert!(
        older_than_its_sources(&exe),
        "no dep-info: provenance unproven"
    );
    std::fs::write(
        exe.with_extension("d"),
        format!(
            "{}: {} {}\n\n{}:\n",
            exe.display(),
            src.display(),
            spaced.display().to_string().replace(' ', "\\ "),
            src.display()
        ),
    )
    .unwrap();
    assert!(!older_than_its_sources(&exe), "built after its sources");
    at(&spaced, 3_000);
    assert!(
        older_than_its_sources(&exe),
        "a source changed after the build"
    );
    at(&spaced, 1_000);
    std::fs::remove_file(&src).unwrap();
    assert!(older_than_its_sources(&exe), "a source is gone");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// P17.18 (P17 review r2): cargo's dep-info lists only sources, not the manifests, lock file and toolchain pin
/// that also decide the binary; a change to one of them (e.g. a profile-only edit of `backend/Cargo.toml`) after the
/// build means the binary is not the checkout's build.
#[test]
fn a_binary_older_than_its_build_configuration_is_stale() {
    let dir = std::env::temp_dir().join(format!("towhom-load-config-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (exe, src, manifest) = (
        dir.join("towhom-api"),
        dir.join("main.rs"),
        dir.join("Cargo.toml"),
    );
    let at = |p: &std::path::Path, secs: u64| {
        std::fs::write(p, b"x").unwrap();
        std::fs::File::options()
            .write(true)
            .open(p)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(secs))
            .unwrap();
    };
    at(&src, 1_000);
    at(&manifest, 1_000);
    at(&exe, 2_000);
    std::fs::write(
        exe.with_extension("d"),
        format!("{}: {}\n", exe.display(), src.display()),
    )
    .unwrap();
    let config = [manifest.clone()];
    assert!(
        !older_than_its_inputs(&exe, &config),
        "built after its sources and configuration"
    );
    at(&manifest, 3_000);
    assert!(
        older_than_its_inputs(&exe, &config),
        "the manifest changed after the build"
    );
    std::fs::remove_file(&manifest).unwrap();
    assert!(older_than_its_inputs(&exe, &config), "the manifest is gone");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// P17.18: the build configuration of the real checkout covers the workspace manifest (profiles), the lock file, the
/// toolchain pin and the API package's own manifest.
#[test]
fn the_build_configuration_names_the_workspace_manifest_lock_and_toolchain() {
    let config = build_configuration();
    let backend = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    for required in [
        backend.join("Cargo.toml"),
        backend.join("Cargo.lock"),
        backend.join("../rust-toolchain.toml"),
        backend.join("bin/api/Cargo.toml"),
        backend.join("crates/service/Cargo.toml"),
    ] {
        assert!(
            config.contains(&required),
            "{} missing from {config:?}",
            required.display()
        );
    }
    assert!(config.iter().all(|p| p.exists()), "{config:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn metadata_api_meets_the_p95_budget_under_concurrent_clients() {
    let build = Build::capture();
    let clients = knob("TOWHOM_LOAD_CLIENTS", 8) as usize;
    let seconds = knob("TOWHOM_LOAD_SECONDS", 5);
    let messages = knob("TOWHOM_LOAD_MESSAGES", 10_000);
    let changes = 300;

    let f = ApiFixture::start_durable().await.expect("fixture");
    seed_corpus(&f, messages, changes).await;
    // Before the API starts, so that its connections are warm when the window begins.
    let quiet = wait_until_quiet();
    let db_login = login(&f, "load_api", None).await;
    let files = ApiFiles::write("load", &db_login.url);
    let addr = format!("127.0.0.1:{}", free_port());
    let api = Api::start(&files, &addr, clients.max(4) as u32);

    let cursor = keyring().issue(ORG_A.parse().unwrap(), ACCT_A.parse().unwrap(), 0);
    let paths = metadata_paths(&cursor);
    // The corpus is what the endpoints serve: a full message page and a full change page.
    let page = get(&addr, &paths[2].1, U_OWNER_A).expect("messages page");
    assert_eq!(page.status, 200, "{}", page.raw);
    assert_eq!(
        page.body["messages"].as_array().map(Vec::len),
        Some(50),
        "{}",
        page.body
    );
    let feed = get(&addr, &paths[3].1, U_OWNER_A).expect("changes page");
    assert_eq!(feed.status, 200, "{}", feed.raw);
    assert!(
        feed.body["changes"].as_array().map(Vec::len).unwrap_or(0) as u64 >= changes,
        "{}",
        feed.body
    );
    // Warm-up: every endpoint once per pooled connection (connection setup is not the steady state).
    for _ in 0..clients.max(4) {
        for (_, p) in &paths {
            assert_eq!(get(&addr, p, U_OWNER_A).expect("warm-up").status, 200);
        }
    }

    let samples: Arc<Mutex<Vec<(usize, Duration, u16)>>> = Arc::default();
    let failures: Arc<Mutex<Vec<String>>> = Arc::default();
    let until = Instant::now() + Duration::from_secs(seconds);
    let t0 = Instant::now();
    std::thread::scope(|s| {
        for c in 0..clients {
            let (samples, failures, paths, addr) = (&samples, &failures, &paths, &addr);
            s.spawn(move || {
                let mut mine = Vec::new();
                let mut i = c;
                while Instant::now() < until {
                    let k = i % paths.len();
                    let start = Instant::now();
                    let reply = get(addr, &paths[k].1, U_OWNER_A);
                    let took = start.elapsed();
                    match reply {
                        Some(r) => {
                            if r.status != 200 {
                                failures
                                    .lock()
                                    .unwrap()
                                    .push(format!("{} → {}: {}", paths[k].0, r.status, r.body));
                            }
                            mine.push((k, took, r.status));
                        }
                        None => failures
                            .lock()
                            .unwrap()
                            .push(format!("{} → no answer", paths[k].0)),
                    }
                    i += 1;
                }
                samples.lock().unwrap().extend(mine);
            });
        }
    });
    let wall = t0.elapsed();
    let samples = samples.lock().unwrap().clone();
    let failures = failures.lock().unwrap().clone();
    drop(api);

    let mut endpoints = Vec::new();
    let mut over = Vec::new();
    for (k, (name, _)) in paths.iter().enumerate() {
        let mut v: Vec<Duration> = samples
            .iter()
            .filter(|(i, _, _)| *i == k)
            .map(|(_, d, _)| *d)
            .collect();
        v.sort();
        let (p50, p95, p99) = (
            percentile(&v, 50.0),
            percentile(&v, 95.0),
            percentile(&v, 99.0),
        );
        if v.is_empty() || p95 > METADATA_P95_BUDGET {
            over.push(format!("{name}: {} samples, p95 {} ms", v.len(), ms(p95)));
        }
        endpoints.push(serde_json::json!({
            "endpoint": name, "requests": v.len(),
            "p50_ms": ms(p50), "p95_ms": ms(p95), "p99_ms": ms(p99),
            "max_ms": ms(v.last().copied().unwrap_or_default()),
        }));
    }
    let record = serde_json::json!({
        "suite": "load_api.metadata", "metric": "metadata-api", "setup": setup_json(&build),
        "corpus": {"messages": messages, "changes": changes},
        "clients": clients, "seconds": ms(wall) / 1000.0,
        "requests": samples.len(),
        "throughput_per_s": (samples.len() as f64 / wall.as_secs_f64()).round(),
        "budget_p95_ms": ms(METADATA_P95_BUDGET),
        "load": {"one_minute": quiet.load, "waited_s": quiet.waited.as_secs(), "quiet": quiet.quiet},
        "endpoints": endpoints,
    });
    println!("LOAD_RECORD {record}");

    assert!(
        failures.is_empty(),
        "{} failed requests, first: {:?}",
        failures.len(),
        &failures[..failures.len().min(5)]
    );
    assert!(
        samples.len() >= clients * paths.len(),
        "too few requests to measure: {}",
        samples.len()
    );
    assert!(over.is_empty(), "§16.1 p95 budget exceeded: {over:?}");
}

/// Rows the plan of `node` (an `EXPLAIN (ANALYZE, FORMAT JSON)` node) read from `messages` and `message_locations`:
/// returned plus filtered-out rows of every scan on them, times its loops.
fn mail_rows_read(node: &serde_json::Value) -> f64 {
    let own = match node["Relation Name"].as_str() {
        Some("messages" | "message_locations") => {
            let n = |k: &str| node[k].as_f64().unwrap_or(0.0);
            (n("Actual Rows") + n("Rows Removed by Filter")) * n("Actual Loops").max(1.0)
        }
        _ => 0.0,
    };
    own + node["Plans"]
        .as_array()
        .map_or(0.0, |kids| kids.iter().map(mail_rows_read).sum())
}

/// P17.11 (§16.1 metadata p95 at 100 000 messages): one page of `GET /v1/messages` reads rows in proportion to the
/// page, not to the account or the folder, whether PostgreSQL plans the statement for its values (the first
/// executions) or once for any value (the cached generic plan a pooled connection settles on). The scale run
/// measured 172 ms p95 because the folder filter hashed every location of the folder on every request.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_page_reads_rows_in_proportion_to_the_page_not_the_folder() {
    let corpus = 20_000;
    let limit = 50;
    let f = ApiFixture::start_durable().await.expect("fixture");
    seed_corpus(&f, corpus, 0).await;
    // The keyset position of a later page: the middle of the corpus (seed: message n at +30 s × n).
    let (at, id) = (
        "2026-12-01T00:00:00Z'::timestamptz + interval '150000 seconds",
        format!("01910000-0000-7000-8000-{:012x}", corpus / 2),
    );
    let mut over = Vec::new();
    for (folder, after) in [(true, true), (true, false), (false, false), (false, true)] {
        let sql = service::mail_read::list_messages_sql(folder, after);
        let mut args = vec![format!("'{ACCT_A}'::uuid")];
        if folder {
            args.push(format!("'{FOLDER_A_INBOX}'::uuid"));
        }
        if after {
            args.push(format!("'{at}'"));
            args.push(format!("'{id}'::uuid"));
        }
        args.push((limit + 1).to_string());
        for mode in ["force_custom_plan", "force_generic_plan"] {
            let mut tx = f.app_pool().begin().await.expect("begin");
            sqlx::query("SELECT set_config('towhom.organization_id', $1, true), set_config('towhom.user_id', $2, true)")
                .bind(ORG_A)
                .bind(U_OWNER_A)
                .execute(&mut *tx)
                .await
                .expect("scope");
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                "SET LOCAL plan_cache_mode = {mode}; PREPARE p1711 AS {sql}"
            )))
            .execute(&mut *tx)
            .await
            .expect("prepare");
            let row = sqlx::query(sqlx::AssertSqlSafe(format!(
                "EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE p1711({})",
                args.join(", ")
            )))
            .fetch_one(&mut *tx)
            .await
            .expect("explain");
            // `json` is sent as its text; the crate's sqlx has no `json` feature, so read it unchecked as text.
            let plan: String = sqlx::Row::try_get_unchecked(&row, 0).expect("plan text");
            // PREPARE is session-scoped: free the name before the connection returns to the pool.
            sqlx::raw_sql("DEALLOCATE p1711")
                .execute(&mut *tx)
                .await
                .expect("deallocate");
            tx.rollback().await.expect("rollback");
            let plan: serde_json::Value = serde_json::from_str(&plan).expect("plan json");
            let read = mail_rows_read(&plan[0]["Plan"]);
            // A page touches its messages, their locations and the probe per candidate: a few rows per message.
            if read > (10 * (limit + 1)) as f64 {
                over.push(format!(
                    "folder {folder}, after {after}, {mode}: {read} rows read for a {limit}-message page"
                ));
            }
        }
    }
    assert!(over.is_empty(), "{corpus}-message corpus: {over:#?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn many_live_connections_stay_open_and_each_one_is_woken() {
    let build = Build::capture();
    let n = knob("TOWHOM_LOAD_LIVE", 200) as usize;
    let f = ApiFixture::start_durable().await.expect("fixture");
    let db_login = login(&f, "load_live", None).await;
    let files = ApiFiles::write("live", &db_login.url);
    let addr = format!("127.0.0.1:{}", free_port());
    let api = Api::start(&files, &addr, 4);
    let cursor = keyring().issue(ORG_A.parse().unwrap(), ACCT_A.parse().unwrap(), 0);

    // A first subscriber proves the LISTEN session is up before the baseline is taken.
    let mut probe = subscribe(&addr, &cursor).await;
    let mut ready = false;
    for _ in 0..10 {
        f.append_change(ORG_A, ACCT_A, MSG_A[0]).await;
        if let Some(frame) = next_frame(&mut probe, Duration::from_secs(2)).await {
            assert_eq!(frame["type"], "changed", "{frame}");
            ready = true;
            break;
        }
    }
    assert!(ready, "the live listener never woke the probe");
    let fresh = get(
        &addr,
        &format!("/v1/accounts/{ACCT_A}/changes?cursor={cursor}"),
        U_OWNER_A,
    )
    .expect("changes");
    let cursor = fresh.body["next_cursor"]
        .as_str()
        .expect("next_cursor")
        .to_owned();

    tokio::time::sleep(Duration::from_millis(300)).await;
    let rss_before = api.rss_bytes();
    let t_open = Instant::now();
    let mut subs = Vec::with_capacity(n);
    for _ in 0..n {
        subs.push(subscribe(&addr, &cursor).await);
    }
    let open_took = t_open.elapsed();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let rss_after = api.rss_bytes();

    let t_wake = Instant::now();
    f.append_change(ORG_A, ACCT_A, MSG_A[0]).await;
    let waits = futures_util::future::join_all(subs.iter_mut().map(|ws| async move {
        let frame = next_frame(ws, Duration::from_secs(10)).await;
        (frame, t_wake.elapsed())
    }))
    .await;
    let mut woken = Vec::new();
    let mut missed = 0usize;
    for (frame, at) in waits {
        match frame {
            Some(f) if f["type"] == "changed" => woken.push(at),
            _ => missed += 1,
        }
    }
    woken.sort();
    let per_conn = match (rss_before, rss_after) {
        (Some(b), Some(a)) => Some(a.saturating_sub(b) / n as u64),
        _ => None,
    };
    let record = serde_json::json!({
        "suite": "load_api.live", "setup": setup_json(&build),
        "connections": n, "open_ms": ms(open_took),
        "rss_before_bytes": rss_before, "rss_after_bytes": rss_after,
        "rss_bytes_per_connection": per_conn,
        "woken": woken.len(), "wake_p50_ms": ms(percentile(&woken, 50.0)),
        "wake_p95_ms": ms(percentile(&woken, 95.0)), "wake_max_ms": ms(woken.last().copied().unwrap_or_default()),
    });
    println!("LOAD_RECORD {record}");
    drop(api);
    assert_eq!(missed, 0, "{missed} of {n} live subscribers were not woken");
}

/// P17 review r1: a suite login is a cluster-wide role, so it must never carry a password from the source and must
/// not outlive the suite (a persistent `TOWHOM_TEST_DATABASE_URL` server would otherwise keep a usable member of
/// `towhom_app`). Every login gets a fresh random password, an expiry, and is dropped with its guard.
#[tokio::test(flavor = "multi_thread")]
async fn a_suite_login_has_a_fresh_password_and_is_dropped_with_its_guard() {
    let f = ApiFixture::start_durable().await.expect("fixture");
    let a = login(&f, "probe_a", None).await;
    let b = login(&f, "probe_b", None).await;
    assert_ne!(a.password, b.password, "two logins share a password");
    assert!(
        a.password.len() >= 32,
        "a short password: {}",
        a.password.len()
    );
    let source = include_str!("process.rs");
    assert!(
        !source.contains(&a.password),
        "the password is written in the source"
    );
    assert!(a.url.contains(&a.password) && a.url.contains(&a.role));
    let role = a.role.clone();
    let alive = format!(
        "SELECT count(*) FROM pg_roles WHERE rolname = '{role}' AND rolcanlogin \
         AND rolvaliduntil IS NOT NULL AND rolvaliduntil < now() + interval '1 day'"
    );
    assert_eq!(f.count(&alive).await, 1, "the login exists with an expiry");
    drop(a);
    let gone = format!("SELECT count(*) FROM pg_roles WHERE rolname = '{role}'");
    assert_eq!(f.count(&gone).await, 0, "the login outlived its guard");
    drop(b);
}
