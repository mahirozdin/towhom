// SPDX-License-Identifier: AGPL-3.0-only
//! P17.13 bench: provider change → message classified (blueprint §16.1 "Provider change → classified ≤ 5 s,
//! IDLE/EventSource-capable provider; polling providers reported separately"; E19; docs/benchmarks/
//! load-and-chaos.md). Built as the `load_classified` integration test of `backend/bin/worker` (`[[test]]` there).
//!
//! The whole server-side path runs: a throwaway Stalwart (`stalwartlabs/stalwart:v1.2.4`, the reference server of
//! the provider contract suites) in Docker on loopback, the worker process loop ([`worker::process::Worker`]: lease
//! claim, folder map, snapshot, the provider's change notice, delta run, transient body fetch) with the production
//! IMAP and JMAP adapters behind the SSRF guard, and the decision runtime ([`ModelPool`], calibration, versioned
//! commit) on PostgreSQL. A second client appends a message to the account's INBOX; the clock runs from just
//! before that `APPEND` until the message's `classifications` row is committed as `classified`.
//!
//! Expected behaviour comes from the §16.1 target, not from the implementation:
//!
//! * **IMAP IDLE** and **JMAP push** (EventSource): every appended message is classified, each provider's p95 is
//!   within 5 s.
//! * **Polling** (the IMAP account without change notices, the worker's poll interval): every message is
//!   classified within the poll interval plus the 5 s budget; reported separately (`polling`), never judged against
//!   the push budget.
//!
//! The model is a test double with a constant answer: no decision model is selected yet (P9.10, ⏸M12/M15); the
//! model's own cost is measured by `load_inference` and the selected model's run. What this bench measures is
//! everything around it: notice, delta, fetch, queue, commit. Knobs: `TOWHOM_CHANGE_SAMPLES` (default 20) per push
//! provider, `TOWHOM_CHANGE_POLL_SAMPLES` (default 3). Prints one `LOAD_RECORD {json}` line with the recording-rule
//! setup. Needs Docker (Stalwart, and PostgreSQL unless `TOWHOM_TEST_DATABASE_URL` is set): without it the test
//! fails, never passes silently.

mod stalwart;

use std::collections::{BTreeMap, BTreeSet};
use std::net::IpAddr;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use decision_engine::{
    BackendError, CALIBRATION_SCHEMA, Calibration, Calibrator, CustomLabel, DecisionBackend,
    ImportanceBand, ModelPool, Platt, PoolConfig, TaskRegistry, TaskScores,
};
use domain::id::{MailboxAccountId, OperationId};
use provider_core::{
    AccountRef, Capabilities, ChangePage, CommandOutcome, DraftMessage, FetchFields,
    MessagePayload, OpaqueCursor, ProviderAdapter, ProviderCommand, ProviderDraftRef,
    ProviderError, ProviderKey, ProviderQuery, ProviderRef, SearchPage, SnapshotPage,
    SubmissionOutcome,
};
use provider_imap::{AdapterConfig, Credentials, ImapAdapter, ImapServer, MailboxName};
use provider_jmap::{JmapAuth, JmapClient, JmapServer};
use provider_sync::NoBodies;
use provider_sync::folders::{FolderMap, FolderRole, RemoteFolder};
use serde_json::{Value, json};
use service::harness::*;
use sqlx::postgres::PgPool;
use stalwart::{BenchLogin, HOST, IMAGE, Pinned, Stalwart, guard, random_hex};
use tokio::sync::watch;
use worker::adapters::{AnyAdapter, Protocol};
use worker::connector::{ConnectError, Connector, MailboxAdapter};
use worker::decide::{DecisionClient, DecisionConfig, Decisions};
use worker::keys::FieldRoots;
use worker::process::{Worker, WorkerConfig};

/// §16.1 "Provider change → classified" proposed p95 target.
const CHANGE_P95_BUDGET: Duration = Duration::from_secs(5);
const MODEL: &str = "change-bench-double-v1";
/// How often the bench looks for the committed classification (its time resolution).
const LOOK_EVERY: Duration = Duration::from_millis(5);

fn knob(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

/// Nearest-rank percentile of a sorted sample.
fn percentile(sorted: &[Duration], p: f64) -> Duration {
    if sorted.is_empty() {
        return Duration::ZERO;
    }
    let rank = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    sorted[rank.clamp(1, sorted.len()) - 1]
}

fn ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 1000.0 * 100.0).round() / 100.0
}

// ---------------------------------------------------------------- recorded setup

/// The repository root (this file is `tests/load/classified.rs`, built from `backend/bin/worker`).
const REPO: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../..");

/// The checkout as the release gate (`perf_budget.py release`) matches it: `<short sha>[ + local changes]`.
fn checkout() -> String {
    let sha = git(&["rev-parse", "--short", "HEAD"]).unwrap_or_else(|| "unknown".into());
    let dirty = match git(&["status", "--porcelain", "--untracked-files=no"]) {
        Some(s) if s.is_empty() => "",
        _ => " + local changes",
    };
    format!("{sha}{dirty}")
}

fn git(args: &[&str]) -> Option<String> {
    Command::new("git")
        .arg("-C")
        .arg(REPO)
        .args(args)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
}

/// Everything this test binary is built from (P17 review r1): it links the worker and every backend crate, so its
/// inputs are the checkout's files (tracked or not ignored) under `backend/` (sources, manifests, the lock file,
/// cargo config), `contracts/` (compiled-in schemas), `tests/load/` and the toolchain pin. Cargo's dep-info of an
/// integration test lists only the test's own file, so the whole tree is the conservative stand-in.
fn build_inputs() -> Vec<std::path::PathBuf> {
    let listed = git(&[
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        "backend",
        "contracts",
        "tests/load",
        "rust-toolchain.toml",
    ])
    .unwrap_or_default();
    let repo = std::path::Path::new(REPO);
    let files: Vec<std::path::PathBuf> = listed.lines().map(|l| repo.join(l)).collect();
    let roots = ["backend", "contracts", "tests/load"].map(|r| repo.join(r));
    with_directories(&roots, files)
}

/// `files` plus every directory that holds one, up to and including its root in `roots` (P17 review r2). Removing
/// a file updates its directory's modification time, so a checkout switched after the build that only deletes an
/// input (a migration the binary embeds) makes that directory newer than the binary: the file list read from the
/// new checkout no longer names the deleted file, but its directory is still listed.
fn with_directories(
    roots: &[std::path::PathBuf],
    files: Vec<std::path::PathBuf>,
) -> Vec<std::path::PathBuf> {
    let mut inputs: BTreeSet<std::path::PathBuf> = BTreeSet::new();
    for file in files {
        if let Some(root) = roots.iter().find(|r| file.starts_with(r)) {
            let mut dir = file.parent();
            while let Some(d) = dir.filter(|d| d.starts_with(root)) {
                inputs.insert(d.to_path_buf());
                dir = d.parent();
            }
        }
        inputs.insert(file);
    }
    inputs.into_iter().collect()
}

/// Whether `exe` may not be the build of the checkout: one of its inputs is newer than the binary or gone, or there
/// are no inputs or no binary to compare (provenance unproven). A checkout switched after the build rewrites the
/// files it changes, so they are newer than the binary.
fn older_than_its_inputs(exe: &std::path::Path, inputs: &[std::path::PathBuf]) -> bool {
    let modified = |p: &std::path::Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    let Some(built) = modified(exe) else {
        return true;
    };
    inputs.is_empty() || inputs.iter().any(|i| modified(i).is_none_or(|t| t > built))
}

/// Whether the running test binary is older than its inputs (`older_than_its_inputs` on `current_exe`).
fn stale_binary() -> bool {
    std::env::current_exe().map_or(true, |exe| older_than_its_inputs(&exe, &build_inputs()))
}

/// The record's build: the checkout read before the run if it is still the checkout at the end and the test binary
/// (the worker build cargo made) is not older than its inputs (`stale`); otherwise `unknown (…)`, which the release
/// gate never matches.
fn measured_build(start: &str, end: &str, stale: bool) -> String {
    let profile = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    };
    let build = if stale {
        "unknown (the bench binary is older than its sources or build configuration)".to_owned()
    } else if start != end {
        format!("unknown (the checkout changed during the run: {start} -> {end})")
    } else {
        start.to_owned()
    };
    format!("{build} (cargo test, {profile})")
}

fn cpu_model() -> String {
    std::fs::read_to_string("/proc/cpuinfo")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("model name"))
                .and_then(|l| l.split_once(':'))
                .map(|(_, v)| v.trim().to_owned())
        })
        .unwrap_or_else(|| "unknown".into())
}

/// The power setting the host exposes: the CPU frequency governor, else `not readable`.
fn power_mode() -> String {
    std::fs::read_to_string("/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor")
        .map(|g| format!("cpufreq governor {}", g.trim()))
        .unwrap_or_else(|_| "not readable".into())
}

fn setup_json(build: String, samples: u64, poll_samples: u64) -> Value {
    let cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(0);
    json!({
        "build": build,
        "cpu": format!("{} ({cpus} threads)", cpu_model()),
        "cpus": cpus,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
        "power": power_mode(),
        "corpus": format!("one synthetic text/plain message per sample, appended to an INBOX the worker snapshotted \
                           empty; {samples} per push provider, {poll_samples} polled"),
        "cache": "warm: worker connected, folder map and snapshot done, one unmeasured warm-up message per provider",
        "network": "loopback, same host (Stalwart in Docker, PostgreSQL)",
        "background": "none besides the bench (one leased account per run)",
        "server": IMAGE,
        "model": format!("{MODEL}: constant-answer test double, zero pass cost (no model selected, P9.10)"),
    })
}

// ---------------------------------------------------------------- the model (test double)

/// A constant-answer decision model with zero cost: the bench measures the path around the model.
struct ConstantModel;

impl DecisionBackend for ConstantModel {
    fn model_version(&self) -> &str {
        MODEL
    }

    fn fixed_pass(
        &mut self,
        registry: &TaskRegistry,
        states: &[&str],
    ) -> Result<Vec<TaskScores>, BackendError> {
        Ok(states
            .iter()
            .map(|_| {
                let mut map = BTreeMap::new();
                for t in registry.tasks() {
                    let labels = t
                        .labels
                        .iter()
                        .enumerate()
                        .map(|(i, l)| (l.name.to_string(), if i == 0 { 0.9 } else { 0.05 }))
                        .collect();
                    map.insert(t.name.to_string(), labels);
                }
                TaskScores::new(map)
            })
            .collect())
    }

    fn custom_pass(
        &mut self,
        labels: &[CustomLabel],
        _state: &str,
    ) -> Result<Vec<f32>, BackendError> {
        Ok(labels.iter().map(|_| 0.05).collect())
    }
}

fn calibrator() -> Calibrator {
    let registry = TaskRegistry::taxonomy_v1();
    let mut maps = BTreeMap::new();
    for t in registry.tasks() {
        for l in t.labels {
            maps.insert(format!("{}.{}", t.name, l.name), Platt::IDENTITY);
        }
    }
    maps.insert("custom".to_owned(), Platt::IDENTITY);
    Calibrator::new(
        registry,
        Calibration {
            schema: CALIBRATION_SCHEMA.to_owned(),
            model_version: MODEL.to_owned(),
            taxonomy_version: 1,
            dataset: "synthetic-calibration-fixture@1".to_owned(),
            sample_size: 1000,
            maps,
            importance: ImportanceBand {
                important_at: 0.7,
                not_important_below: 0.3,
                max_user_shift: 0.1,
                truncation_margin: 0.1,
                reason_at: 0.8,
            },
            category_at: None,
        },
    )
    .expect("calibration record")
}

// ---------------------------------------------------------------- Stalwart

// ---------------------------------------------------------------- the worker's adapter

/// How the run's account is watched.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    /// IMAP with IDLE notices.
    ImapIdle,
    /// JMAP with EventSource notices.
    JmapPush,
    /// IMAP without notices: the worker polls.
    ImapPoll,
}

impl Mode {
    fn name(self) -> &'static str {
        match self {
            Self::ImapIdle => "imap-idle",
            Self::JmapPush => "jmap-push",
            Self::ImapPoll => "imap-poll",
        }
    }
}

type Inner = AnyAdapter<Pinned, BenchLogin>;

/// The production adapter; with `poll` its change notices are off, as at a provider without IDLE/EventSource.
struct Watched {
    inner: Inner,
    poll: bool,
}

impl ProviderAdapter for Watched {
    async fn capabilities(&self, a: &AccountRef) -> provider_core::Result<Capabilities> {
        self.inner.capabilities(a).await
    }
    async fn bootstrap(
        &self,
        a: &AccountRef,
        p: Option<OpaqueCursor>,
    ) -> provider_core::Result<SnapshotPage> {
        self.inner.bootstrap(a, p).await
    }
    async fn changes(&self, a: &AccountRef, c: OpaqueCursor) -> provider_core::Result<ChangePage> {
        self.inner.changes(a, c).await
    }
    async fn fetch_message(
        &self,
        m: &ProviderRef,
        f: FetchFields,
    ) -> provider_core::Result<MessagePayload> {
        self.inner.fetch_message(m, f).await
    }
    async fn search(&self, a: &AccountRef, q: ProviderQuery) -> provider_core::Result<SearchPage> {
        self.inner.search(a, q).await
    }
    async fn apply(&self, c: &ProviderCommand) -> provider_core::Result<CommandOutcome> {
        self.inner.apply(c).await
    }
    async fn save_draft(
        &self,
        a: &AccountRef,
        d: &DraftMessage,
        r: Option<&ProviderKey>,
    ) -> provider_core::Result<ProviderKey> {
        self.inner.save_draft(a, d, r).await
    }
    async fn submit(
        &self,
        d: &ProviderDraftRef,
        k: OperationId,
    ) -> provider_core::Result<SubmissionOutcome> {
        self.inner.submit(d, k).await
    }
    async fn find_by_message_id(
        &self,
        a: &AccountRef,
        f: domain::id::FolderId,
        m: &str,
    ) -> provider_core::Result<Vec<ProviderKey>> {
        self.inner.find_by_message_id(a, f, m).await
    }
}

impl MailboxAdapter for Watched {
    async fn list_folders(&self, a: &AccountRef) -> Result<Vec<RemoteFolder>, ProviderError> {
        self.inner.list_folders(a).await
    }

    fn use_folder_map(&self, map: &FolderMap) {
        self.inner.use_folder_map(map);
    }

    fn use_stored_folders(&self, map: &FolderMap, roles: &BTreeMap<String, FolderRole>) {
        self.inner.use_stored_folders(map, roles);
    }

    async fn wait_for_change(&self, max: Duration) -> Result<bool, ProviderError> {
        if self.poll {
            tokio::time::sleep(max).await;
            return Ok(false);
        }
        self.inner.wait_for_change(max).await
    }
}

/// Opens the run's account at the Stalwart user `user` with the production IMAP or JMAP adapter.
struct BenchConnector {
    ip: IpAddr,
    imap: ImapServer,
    imap_trust: provider_imap::TlsTrust,
    jmap_trust: provider_jmap::TlsTrust,
    creds: Credentials,
    address: String,
    password: String,
    mode: Mode,
}

impl Connector for BenchConnector {
    type Adapter = Watched;

    async fn connect(&self, account: &AccountRef) -> Result<Watched, ConnectError> {
        let inner = match self.mode {
            Mode::ImapIdle | Mode::ImapPoll => {
                let mut config = AdapterConfig::new(self.imap.clone(), None);
                config.trust = self.imap_trust.clone();
                Protocol::Imap(Box::new(ImapAdapter::new(
                    *account,
                    Arc::new(guard(self.ip)),
                    config,
                    BenchLogin(self.creds.clone()),
                )))
            }
            Mode::JmapPush => {
                let client = JmapClient::connect(
                    guard(self.ip),
                    self.jmap_trust.clone(),
                    &JmapServer::WellKnown {
                        host: HOST.into(),
                        port: None,
                    },
                    &JmapAuth::basic(self.address.clone(), self.password.clone()),
                    provider_jmap::Limits::default(),
                )
                .await
                .map_err(|e| ConnectError::Unavailable(e.into()))?;
                Protocol::Jmap(Box::new(provider_jmap::JmapAdapter::new(*account, client)))
            }
        };
        Ok(Watched {
            inner: AnyAdapter {
                inner,
                preset: None,
            },
            poll: self.mode == Mode::ImapPoll,
        })
    }
}

// ---------------------------------------------------------------- one provider run

/// One provider's measurements.
struct Run {
    mode: Mode,
    samples: Vec<Duration>,
    /// The longest a notice-less account waits between cycles (polling only).
    poll: Option<Duration>,
}

impl Run {
    fn json(&self) -> Value {
        let mut v = self.samples.clone();
        v.sort();
        let mut out = json!({
            "endpoint": self.mode.name(), "samples": v.len(),
            "p50_ms": ms(percentile(&v, 50.0)), "p95_ms": ms(percentile(&v, 95.0)),
            "max_ms": ms(v.last().copied().unwrap_or_default()),
        });
        if let Some(p) = self.poll {
            out["poll_interval_ms"] = json!(ms(p));
        }
        out
    }
}

async fn classified(db: &PgPool, account: &str) -> (i64, i64) {
    sqlx::query_as(
        "SELECT count(*) FILTER (WHERE status = 'classified'), count(*) FILTER (WHERE status <> 'classified')
           FROM classifications WHERE mailbox_account_id = $1::uuid",
    )
    .bind(account)
    .fetch_one(db)
    .await
    .expect("classifications")
}

fn mail(user: &str, mode: Mode, n: u64) -> Vec<u8> {
    format!(
        "From: Bench Sender <sender@customer.example>\r\nTo: {}\r\nSubject: P17.13 {} {n}\r\n\
         Message-ID: <p1713-{}-{n}-{}@customer.example>\r\nDate: Sat, 19 Dec 2026 10:00:00 +0000\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\nHello, please pay the attached invoice by Friday. \
         Merhaba, ekte bu ayın faturası var.\r\n",
        Stalwart::address(user),
        mode.name(),
        mode.name(),
        random_hex(4)
    )
    .into_bytes()
}

/// Runs the worker on [`ACCT_A2`] of a fresh fixture against `user`, then appends `samples` messages (after one
/// unmeasured warm-up) and times each until its classification commits. `gap(i)`: the pause before sample `i`.
async fn run(
    stalwart: &Stalwart,
    user: &str,
    mode: Mode,
    samples: u64,
    gap: impl Fn(u64) -> Duration,
    within: Duration,
) -> Run {
    let f = ApiFixture::start_durable().await.expect("fixture");
    let config = WorkerConfig::default();
    let model = ModelPool::start(
        PoolConfig {
            workers: 1,
            ..PoolConfig::default()
        },
        |_| Ok(Box::new(ConstantModel) as Box<dyn DecisionBackend>),
    )
    .expect("model pool");
    let decisions = Decisions {
        service: Arc::new(f.service.clone()),
        client: Arc::new(DecisionClient::new(
            Arc::new(model),
            calibrator(),
            DecisionConfig::default(),
        )),
    };
    let connector = BenchConnector {
        ip: stalwart.ip,
        imap: stalwart.imaps(),
        imap_trust: stalwart.imap_trust(),
        jmap_trust: stalwart.jmap_trust(),
        creds: stalwart.creds(user),
        address: Stalwart::address(user),
        password: stalwart.password.clone(),
        mode,
    };
    let worker = Arc::new(
        Worker::new(
            f.app_pool().clone(),
            "change-bench",
            connector,
            NoBodies,
            FieldRoots::new(vec![(1, FIELD_ROOT.to_vec())], 1).expect("field roots"),
            config,
            Arc::new(storage::jobs::now_ms),
        )
        .expect("worker")
        .with_decisions(decisions),
    );
    // Only the bench account is driven; the fixture's other leases simply expire.
    let account: MailboxAccountId = ACCT_A2.parse().unwrap();
    let lease = worker
        .claim()
        .await
        .expect("claim")
        .into_iter()
        .find(|l| l.account == account)
        .expect("ACCT_A2 lease");
    let (stop, rx) = watch::channel(false);
    let w = worker.clone();
    let task = tokio::spawn(async move { w.drive(lease, rx).await });

    let mut other = stalwart.session(user).await;
    let inbox = MailboxName::new("INBOX");
    let db = f.admin_pool();
    let mut times = Vec::new();
    for i in 0..=samples {
        tokio::time::sleep(if i == 0 {
            Duration::from_millis(500)
        } else {
            gap(i)
        })
        .await;
        let (before, _) = classified(db, ACCT_A2).await;
        let t0 = Instant::now();
        other
            .append(&inbox, &[], &mail(user, mode, i))
            .await
            .expect("append");
        // The warm-up waits for the first connect, the folder map and the snapshot too.
        let limit = if i == 0 {
            within + Duration::from_secs(60)
        } else {
            within
        };
        loop {
            if classified(db, ACCT_A2).await.0 > before {
                break;
            }
            assert!(
                t0.elapsed() < limit,
                "{}: message {i} not classified within {limit:?} (worker ended: {})",
                mode.name(),
                task.is_finished()
            );
            tokio::time::sleep(LOOK_EVERY).await;
        }
        if i > 0 {
            times.push(t0.elapsed());
        }
    }
    let (done, other_status) = classified(db, ACCT_A2).await;
    assert_eq!(
        (done as u64, other_status),
        (samples + 1, 0),
        "{}: every message classified once, none pending",
        mode.name()
    );
    stop.send(true).ok();
    let _ = tokio::time::timeout(Duration::from_secs(10), task).await;
    Run {
        mode,
        samples: times,
        poll: (mode == Mode::ImapPoll).then(|| poll_wait(&config)),
    }
}

/// The longest wait between two cycles of an account without notices (`Worker::drive`).
fn poll_wait(config: &WorkerConfig) -> Duration {
    config.poll.min(Duration::from_millis(config.lease_ms / 3))
}

#[test]
fn the_nearest_rank_p95_of_twenty_samples_is_the_nineteenth() {
    let v: Vec<Duration> = (1..=20).map(Duration::from_millis).collect();
    assert_eq!(percentile(&v, 95.0), Duration::from_millis(19));
    assert_eq!(percentile(&v, 50.0), Duration::from_millis(10));
    assert_eq!(percentile(&[], 95.0), Duration::ZERO);
}

#[test]
fn a_record_names_the_measured_build_not_a_later_checkout() {
    assert_eq!(
        measured_build("abc1234", "abc1234", false),
        format!(
            "abc1234 (cargo test, {})",
            if cfg!(debug_assertions) {
                "debug"
            } else {
                "release"
            }
        )
    );
    assert!(measured_build("abc1234", "def5678", false).starts_with("unknown ("));
    assert!(measured_build("abc1234", "abc1234 + local changes", false).starts_with("unknown ("));
    // P17 review r1: a binary built before the checkout it runs in never names that checkout.
    assert!(measured_build("def5678", "def5678", true).starts_with("unknown ("));
}

/// P17 review r1: built at commit A, run after a switch to a clean commit B that changes the worker, the test binary
/// would read B at both ends; the switch rewrites the changed inputs, so they are newer than the binary.
#[test]
fn a_bench_binary_older_than_one_of_its_inputs_is_stale() {
    let dir = std::env::temp_dir().join(format!("towhom-load-classified-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (exe, src, lock) = (
        dir.join("load_classified"),
        dir.join("lib.rs"),
        dir.join("Cargo.lock"),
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
    at(&lock, 1_000);
    at(&exe, 2_000);
    let inputs = [src.clone(), lock.clone()];
    assert!(
        !older_than_its_inputs(&exe, &inputs),
        "built after every input"
    );
    at(&src, 3_000);
    assert!(
        older_than_its_inputs(&exe, &inputs),
        "a worker source changed after the build"
    );
    at(&src, 1_000);
    std::fs::remove_file(&lock).unwrap();
    assert!(older_than_its_inputs(&exe, &inputs), "an input is gone");
    assert!(
        older_than_its_inputs(&exe, &[]),
        "no inputs: provenance unproven"
    );
    assert!(
        older_than_its_inputs(&dir.join("missing"), &[src]),
        "no binary"
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

/// P17 review r2: built at commit A, run after a switch to a clean commit B whose only change deletes an input (a
/// no-op migration the binary embeds). B's file list no longer names the deleted file and every remaining file is
/// older than the binary, but the directory that held it changed after the build: the binary is stale.
#[test]
fn a_bench_binary_whose_input_was_deleted_after_the_build_is_stale() {
    let dir = std::env::temp_dir().join(format!(
        "towhom-load-classified-deleted-{}",
        std::process::id()
    ));
    let root = dir.join("backend");
    let migrations = root.join("migrations");
    std::fs::create_dir_all(&migrations).unwrap();
    let at = |p: &std::path::Path, secs: u64| {
        let t = std::time::UNIX_EPOCH + Duration::from_secs(secs);
        if p.is_dir() {
            std::fs::File::open(p).unwrap().set_modified(t).unwrap();
        } else {
            std::fs::write(p, b"x").unwrap();
            std::fs::File::options()
                .write(true)
                .open(p)
                .unwrap()
                .set_modified(t)
                .unwrap();
        }
    };
    let (kept, extra, exe) = (
        migrations.join("0001_schema.up.sql"),
        migrations.join("0002_no_op.up.sql"),
        dir.join("load_classified"),
    );
    at(&kept, 1_000);
    at(&extra, 1_000);
    at(&migrations, 1_000);
    at(&root, 1_000);
    at(&exe, 2_000);
    let roots = [root.clone()];
    assert!(
        !older_than_its_inputs(
            &exe,
            &with_directories(&roots, vec![kept.clone(), extra.clone()])
        ),
        "built after every input of commit A"
    );
    // The switch to B removes the migration now, long after the build.
    std::fs::remove_file(&extra).unwrap();
    let inputs_of_b = with_directories(&roots, vec![kept.clone()]);
    assert!(
        inputs_of_b.contains(&migrations) && inputs_of_b.contains(&root),
        "the directories of an input up to its root are inputs: {inputs_of_b:?}"
    );
    assert!(
        !inputs_of_b.contains(&dir),
        "nothing above the root is an input"
    );
    assert!(
        older_than_its_inputs(&exe, &inputs_of_b),
        "a deleted input makes the binary stale"
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

/// P17 review r1: the inputs of the real checkout cover the worker's sources, the crates it links, the workspace
/// manifest and lock, the toolchain pin and the bench itself.
#[test]
fn the_bench_inputs_name_the_worker_sources_manifests_toolchain_and_bench() {
    let inputs = build_inputs();
    let repo = std::path::Path::new(REPO);
    for required in [
        "backend/bin/worker/src/process.rs",
        "backend/bin/worker/Cargo.toml",
        "backend/crates/decision-engine/src/lib.rs",
        "backend/Cargo.toml",
        "backend/Cargo.lock",
        "rust-toolchain.toml",
        "tests/load/classified.rs",
    ] {
        assert!(
            inputs.contains(&repo.join(required)),
            "{required} missing from the {} inputs",
            inputs.len()
        );
    }
    assert!(
        !inputs
            .iter()
            .any(|p| p.starts_with(repo.join("backend/target"))),
        "build output is not an input"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn provider_change_is_classified_within_the_p95_budget() {
    let start = checkout();
    let stale = stale_binary();
    let samples = knob("TOWHOM_CHANGE_SAMPLES", 20);
    let poll_samples = knob("TOWHOM_CHANGE_POLL_SAMPLES", 3);
    let stalwart = Stalwart::start(&["alice", "bob", "carol"]).await;

    let push_within = Duration::from_secs(30);
    let idle = run(
        &stalwart,
        "alice",
        Mode::ImapIdle,
        samples,
        |_| Duration::from_millis(300),
        push_within,
    )
    .await;
    let jmap = run(
        &stalwart,
        "bob",
        Mode::JmapPush,
        samples,
        |_| Duration::from_millis(300),
        push_within,
    )
    .await;
    // Polled samples are spread over the poll phase: the n-th waits n/(count) of the interval after the last commit.
    let interval = poll_wait(&WorkerConfig::default());
    let polled = run(
        &stalwart,
        "carol",
        Mode::ImapPoll,
        poll_samples,
        |i| interval.mul_f64((i - 1) as f64 / poll_samples as f64),
        interval + CHANGE_P95_BUDGET,
    )
    .await;
    drop(stalwart);

    let record = json!({
        "suite": "load_classified.change", "metric": "change-to-classified",
        "setup": setup_json(measured_build(&start, &checkout(), stale), samples, poll_samples),
        "budget_p95_ms": ms(CHANGE_P95_BUDGET),
        "resolution_ms": ms(LOOK_EVERY),
        "endpoints": [idle.json(), jmap.json()],
        "polling": [polled.json()],
    });
    println!("LOAD_RECORD {record}");

    for r in [&idle, &jmap] {
        let mut v = r.samples.clone();
        v.sort();
        let p95 = percentile(&v, 95.0);
        assert!(
            v.len() as u64 == samples && p95 <= CHANGE_P95_BUDGET,
            "{}: {} samples, p95 {} ms over the {} ms budget",
            r.mode.name(),
            v.len(),
            ms(p95),
            ms(CHANGE_P95_BUDGET)
        );
    }
}
