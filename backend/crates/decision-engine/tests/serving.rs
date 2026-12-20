// SPDX-License-Identifier: AGPL-3.0-only
//! P9.03 acceptance: serving (docs/architecture/decision-engine.md "Serving"). A pool of warm workers, each
//! owning one loaded model backend, answers classification requests with one batched forward pass of the fixed
//! taxonomy v1 task set per batch, then the request's custom box labels in bounded passes. Every output is checked
//! against the task registry (a missing task or a score outside [0, 1] is an error, never a silent zero); load or
//! warm-up failure, overload and a crashed backend are explicit errors so P9.05 can keep the message `pending`.
//!
//! The backends here are test doubles with deterministic scores: they test the pool, not a model.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use decision_engine::{
    BackendError, ClassifyRequest, CustomLabel, DecisionBackend, Lane, MAX_CUSTOM_LABELS_PER_PASS,
    ModelPool, PoolConfig, ServingError, TAXONOMY_VERSION, TaskRegistry, TaskScores,
};

#[derive(Clone, Debug, PartialEq, Eq)]
enum Call {
    Fixed {
        worker: usize,
        states: usize,
        tasks: usize,
    },
    Custom {
        worker: usize,
        labels: usize,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Fault {
    None,
    MissingTask,
    NotFinite,
    OutOfRange,
    WrongCount,
    PanicOnce,
}

/// Blocks fixed passes while closed (armed after warm-up, so loading is not blocked).
#[derive(Default)]
struct Gate {
    closed: Mutex<bool>,
    cv: Condvar,
}

impl Gate {
    fn set(&self, closed: bool) {
        *self.closed.lock().unwrap() = closed;
        self.cv.notify_all();
    }
    fn wait(&self) {
        let mut c = self.closed.lock().unwrap();
        while *c {
            c = self.cv.wait(c).unwrap();
        }
    }
    /// Closes the gate until the returned guard drops. Declare the guard after the pool so it drops first: a
    /// failing assertion then opens the gate before `ModelPool::drop` joins a worker blocked on it (P10.23).
    #[must_use]
    fn close(self: &Arc<Self>) -> GateGuard {
        self.set(true);
        GateGuard(Arc::clone(self))
    }
}

/// Opens its gate when dropped, also while a panic unwinds the test.
struct GateGuard(Arc<Gate>);

impl Drop for GateGuard {
    fn drop(&mut self) {
        // A poisoned lock means a gate user panicked; the gate must still open.
        *self.0.closed.lock().unwrap_or_else(|e| e.into_inner()) = false;
        self.0.cv.notify_all();
    }
}

#[derive(Clone)]
struct Shared {
    calls: Arc<Mutex<Vec<Call>>>,
    gate: Arc<Gate>,
    fault: Arc<Mutex<Fault>>,
    loads: Arc<AtomicUsize>,
    cost: Duration,
}

impl Shared {
    fn new() -> Self {
        Self {
            calls: Arc::default(),
            gate: Arc::default(),
            fault: Arc::new(Mutex::new(Fault::None)),
            loads: Arc::default(),
            cost: Duration::ZERO,
        }
    }
    fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }
    fn fault(&self, f: Fault) {
        *self.fault.lock().unwrap() = f;
    }
}

struct HashBackend {
    worker: usize,
    version: String,
    shared: Shared,
}

/// Deterministic pseudo-score in [0, 1] (FNV-1a).
fn score(parts: &[&str]) -> f32 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for p in parts {
        for b in p.bytes().chain([0u8]) {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    }
    (h % 10_001) as f32 / 10_000.0
}

fn expected_fixed(registry: &TaskRegistry, state: &str) -> TaskScores {
    let mut map = BTreeMap::new();
    for t in registry.tasks() {
        let labels = t
            .labels
            .iter()
            .map(|l| (l.name.to_string(), score(&[state, t.name, l.name])))
            .collect();
        map.insert(t.name.to_string(), labels);
    }
    TaskScores::new(map)
}

fn expected_custom(label: &CustomLabel, state: &str) -> f32 {
    score(&[state, "custom", label.text()])
}

impl DecisionBackend for HashBackend {
    fn model_version(&self) -> &str {
        &self.version
    }

    fn fixed_pass(
        &mut self,
        registry: &TaskRegistry,
        states: &[&str],
    ) -> Result<Vec<TaskScores>, BackendError> {
        self.shared.gate.wait();
        thread::sleep(self.shared.cost);
        self.shared.calls.lock().unwrap().push(Call::Fixed {
            worker: self.worker,
            states: states.len(),
            tasks: registry.tasks().len(),
        });
        let fault = *self.shared.fault.lock().unwrap();
        if fault == Fault::PanicOnce {
            self.shared.fault(Fault::None);
            panic!("simulated runtime crash");
        }
        let mut out: Vec<TaskScores> = states.iter().map(|s| expected_fixed(registry, s)).collect();
        let mut maps: Vec<BTreeMap<String, BTreeMap<String, f32>>> =
            out.drain(..).map(TaskScores::into_inner).collect();
        match fault {
            Fault::MissingTask => {
                maps[0].remove("urgency");
            }
            Fault::NotFinite => {
                maps[0]
                    .get_mut("marketing")
                    .unwrap()
                    .insert("yes".into(), f32::NAN);
            }
            Fault::OutOfRange => {
                maps[0]
                    .get_mut("category")
                    .unwrap()
                    .insert("finance".into(), 1.5);
            }
            Fault::WrongCount => {
                maps.pop();
            }
            Fault::None | Fault::PanicOnce => {}
        }
        Ok(maps.into_iter().map(TaskScores::new).collect())
    }

    fn custom_pass(
        &mut self,
        labels: &[CustomLabel],
        state: &str,
    ) -> Result<Vec<f32>, BackendError> {
        self.shared.calls.lock().unwrap().push(Call::Custom {
            worker: self.worker,
            labels: labels.len(),
        });
        Ok(labels.iter().map(|l| expected_custom(l, state)).collect())
    }
}

fn start(config: PoolConfig, shared: &Shared) -> Result<ModelPool, ServingError> {
    let s = shared.clone();
    ModelPool::start(config, move |worker| {
        s.loads.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(HashBackend {
            worker,
            version: "test-model@000000000000".into(),
            shared: s.clone(),
        }) as Box<dyn DecisionBackend>)
    })
}

fn request(state: &str, revision: u64, labels: Vec<CustomLabel>) -> ClassifyRequest {
    ClassifyRequest {
        state: state.to_string(),
        message_revision: revision,
        custom_labels: labels,
        lane: Lane::NewMail,
    }
}

fn config(workers: usize) -> PoolConfig {
    PoolConfig {
        workers,
        max_batch: 8,
        max_wait: Duration::from_millis(2),
        queue_capacity: 256,
    }
}

#[test]
fn every_worker_is_loaded_and_warm_before_the_pool_is_ready() {
    let shared = Shared::new();
    let pool = start(config(3), &shared).expect("starts");
    assert_eq!(shared.loads.load(Ordering::SeqCst), 3);
    assert_eq!(pool.ready_workers(), 3);
    assert_eq!(pool.model_version(), "test-model@000000000000");
    let warm = shared.calls();
    for w in 0..3 {
        assert!(
            warm.iter()
                .any(|c| matches!(c, Call::Fixed { worker, .. } if *worker == w))
        );
        assert!(
            warm.iter()
                .any(|c| matches!(c, Call::Custom { worker, .. } if *worker == w))
        );
    }
    for i in 0..20 {
        pool.classify(request(&format!("[SUBJECT] m{i}"), 1, vec![]))
            .expect("classified");
    }
    assert_eq!(
        shared.loads.load(Ordering::SeqCst),
        3,
        "no load on the request path"
    );
}

#[test]
fn queued_messages_share_one_fixed_pass_with_the_whole_task_set() {
    let shared = Shared::new();
    let pool = start(
        PoolConfig {
            workers: 1,
            max_batch: 5,
            max_wait: Duration::from_millis(500),
            queue_capacity: 16,
        },
        &shared,
    )
    .unwrap();
    let warm_calls = shared.calls().len();
    let tickets: Vec<_> = (0..5)
        .map(|i| {
            pool.submit(request(&format!("[SUBJECT] m{i}"), i, vec![]))
                .unwrap()
        })
        .collect();
    let registry = TaskRegistry::taxonomy_v1();
    for (i, t) in tickets.into_iter().enumerate() {
        let c = t.wait().expect("classified");
        let state = format!("[SUBJECT] m{i}");
        assert_eq!(
            c.fixed,
            expected_fixed(&registry, &state),
            "routed to its own message"
        );
        assert_eq!(c.message_revision, i as u64);
        assert_eq!(c.taxonomy_version, TAXONOMY_VERSION);
        assert_eq!(c.model_version, "test-model@000000000000");
        assert!(c.custom.is_empty());
    }
    let calls = shared.calls()[warm_calls..].to_vec();
    assert_eq!(
        calls,
        [Call::Fixed {
            worker: 0,
            states: 5,
            tasks: 11
        }],
        "one batched forward pass for five messages"
    );
}

#[test]
fn custom_labels_run_in_bounded_passes_in_request_order() {
    let shared = Shared::new();
    let pool = start(config(1), &shared).unwrap();
    let warm_calls = shared.calls().len();
    let n = 2 * MAX_CUSTOM_LABELS_PER_PASS + 3;
    let labels: Vec<CustomLabel> = (0..n)
        .map(|i| CustomLabel::new(format!("box_{i}"), 1, &format!("label number {i}")).unwrap())
        .collect();
    let state = "[SUBJECT] invoice";
    let c = pool.classify(request(state, 9, labels.clone())).unwrap();
    let want: Vec<f32> = labels.iter().map(|l| expected_custom(l, state)).collect();
    assert_eq!(c.custom, want);
    let calls = shared.calls()[warm_calls..].to_vec();
    assert_eq!(
        calls,
        [
            Call::Fixed {
                worker: 0,
                states: 1,
                tasks: 11
            },
            Call::Custom {
                worker: 0,
                labels: MAX_CUSTOM_LABELS_PER_PASS
            },
            Call::Custom {
                worker: 0,
                labels: MAX_CUSTOM_LABELS_PER_PASS
            },
            Call::Custom {
                worker: 0,
                labels: 3
            },
        ]
    );
}

#[test]
fn a_full_queue_is_overload_not_a_silent_drop() {
    let shared = Shared::new();
    let pool = start(
        PoolConfig {
            workers: 1,
            max_batch: 1,
            max_wait: Duration::ZERO,
            queue_capacity: 2,
        },
        &shared,
    )
    .unwrap();
    let closed = shared.gate.close();
    let busy = pool.submit(request("[SUBJECT] a", 1, vec![])).unwrap();
    // Wait until the worker holds the first message, then fill the queue.
    let deadline = Instant::now() + Duration::from_secs(5);
    while pool.queued() != 0 {
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    let q1 = pool.submit(request("[SUBJECT] b", 1, vec![])).unwrap();
    let q2 = pool.submit(request("[SUBJECT] c", 1, vec![])).unwrap();
    assert_eq!(
        pool.submit(request("[SUBJECT] d", 1, vec![])).err(),
        Some(ServingError::Overloaded)
    );
    drop(closed);
    for t in [busy, q1, q2] {
        t.wait().expect("queued messages are still classified");
    }
}

/// P10.20 (review P10-R1-1): a caller that gives an answer up for good cancels its ticket. Expected from the task
/// text: a request still in the queue leaves it (no worker runs it for nobody, it frees its slot, the backlog
/// counts it as cancelled), while a request a worker already holds cannot be stopped and the other queued
/// requests are still answered.
#[test]
fn a_cancelled_ticket_leaves_the_queue_and_is_never_run() {
    let shared = Shared::new();
    let pool = start(
        PoolConfig {
            workers: 1,
            max_batch: 1,
            max_wait: Duration::ZERO,
            queue_capacity: 3,
        },
        &shared,
    )
    .unwrap();
    let warm = shared.calls().len();
    let closed = shared.gate.close();
    let busy = pool.submit(request("[SUBJECT] a", 1, vec![])).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while pool.queued() != 0 {
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    let kept = pool.submit(request("[SUBJECT] b", 2, vec![])).unwrap();
    let dropped = pool.submit(request("[SUBJECT] c", 3, vec![])).unwrap();
    let dropped_too = pool.submit(request("[SUBJECT] d", 4, vec![])).unwrap();
    assert_eq!(pool.queued(), 3);
    assert!(dropped.cancel(), "a queued request is removed");
    assert!(dropped_too.cancel());
    assert_eq!(pool.queued(), 1);
    assert_eq!(pool.backlog().cancelled, 2);
    assert_eq!(pool.backlog().new_mail, 1);
    // The freed slots take new requests again (capacity 3: kept + two more).
    let late = pool.submit(request("[SUBJECT] e", 5, vec![])).unwrap();
    let late_too = pool.submit(request("[SUBJECT] f", 6, vec![])).unwrap();
    drop(closed);
    assert_eq!(
        busy.wait().expect("held request answered").message_revision,
        1
    );
    assert_eq!(
        kept.wait()
            .expect("queued request answered")
            .message_revision,
        2
    );
    assert_eq!(late.wait().unwrap().message_revision, 5);
    assert_eq!(late_too.wait().unwrap().message_revision, 6);
    let runs = shared.calls()[warm..]
        .iter()
        .filter(|c| matches!(c, Call::Fixed { .. }))
        .count();
    assert_eq!(runs, 4, "the cancelled requests never reach the model");
    // A ticket whose request was already answered (or is held by a worker) cannot be cancelled.
    let answered = pool.submit(request("[SUBJECT] g", 7, vec![])).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while pool.queued() != 0 {
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    assert!(!answered.cancel());
    assert_eq!(pool.backlog().cancelled, 2);
}

/// P10.23 (review P10-R2-3): a test that fails while the gate is closed must fail, not hang. Expected from the
/// task text: the panic unwinds, the gate guard opens the gate before the pool drops, `ModelPool::drop` joins the
/// worker that was blocked on the gate, and the failing thread finishes well inside the deadline.
#[test]
fn a_failure_with_the_gate_closed_fails_instead_of_hanging() {
    let failing = thread::spawn(|| {
        let shared = Shared::new();
        let pool = start(config(1), &shared).unwrap();
        let _closed = shared.gate.close();
        let _held = pool.submit(request("[SUBJECT] a", 1, vec![])).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while pool.queued() != 0 {
            assert!(Instant::now() < deadline);
            thread::yield_now();
        }
        panic!("a failing assertion while a worker is blocked on the gate");
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    while !failing.is_finished() {
        assert!(
            Instant::now() < deadline,
            "the failing test hung in ModelPool::drop"
        );
        thread::sleep(Duration::from_millis(10));
    }
    assert!(
        failing.join().is_err(),
        "the failure is reported as a panic"
    );
}

#[test]
fn malformed_model_output_is_an_error_never_a_zero_score() {
    for fault in [
        Fault::MissingTask,
        Fault::NotFinite,
        Fault::OutOfRange,
        Fault::WrongCount,
    ] {
        let shared = Shared::new();
        let pool = start(config(1), &shared).unwrap();
        shared.fault(fault);
        let err = pool
            .classify(request("[SUBJECT] x", 1, vec![]))
            .expect_err("rejected");
        assert!(matches!(err, ServingError::InvalidOutput(_)), "{err:?}");
    }
}

#[test]
fn a_backend_that_fails_to_load_or_disagrees_on_version_never_becomes_ready() {
    let err = ModelPool::start(config(2), |_| Err(BackendError::new("weights missing")))
        .expect_err("start fails");
    assert!(matches!(err, ServingError::Unavailable(_)), "{err:?}");

    let shared = Shared::new();
    let s = shared.clone();
    let err = ModelPool::start(config(2), move |worker| {
        Ok(Box::new(HashBackend {
            worker,
            version: format!("test-model@{worker:012}"),
            shared: s.clone(),
        }) as Box<dyn DecisionBackend>)
    })
    .expect_err("two model versions in one pool");
    assert!(matches!(err, ServingError::Unavailable(_)), "{err:?}");
}

#[test]
fn a_crashed_backend_fails_its_batch_and_is_reloaded_warm() {
    let shared = Shared::new();
    let pool = start(config(1), &shared).unwrap();
    assert_eq!(shared.loads.load(Ordering::SeqCst), 1);
    shared.fault(Fault::PanicOnce);
    let err = pool
        .classify(request("[SUBJECT] x", 1, vec![]))
        .expect_err("crash");
    assert!(matches!(err, ServingError::Backend(_)), "{err:?}");
    // The failed batch is answered first, then the worker reloads.
    let deadline = Instant::now() + Duration::from_secs(5);
    while shared.loads.load(Ordering::SeqCst) != 2 {
        assert!(Instant::now() < deadline, "reloaded");
        thread::yield_now();
    }
    pool.classify(request("[SUBJECT] y", 1, vec![]))
        .expect("serves again");
    assert_eq!(pool.ready_workers(), 1);
}

#[test]
fn a_pool_whose_backends_cannot_reload_reports_unavailable() {
    let shared = Shared::new();
    let s = shared.clone();
    let pool = ModelPool::start(config(1), move |worker| {
        if s.loads.fetch_add(1, Ordering::SeqCst) > 0 {
            return Err(BackendError::new("weights gone"));
        }
        Ok(Box::new(HashBackend {
            worker,
            version: "test-model@000000000000".into(),
            shared: s.clone(),
        }) as Box<dyn DecisionBackend>)
    })
    .unwrap();
    shared.fault(Fault::PanicOnce);
    let _ = pool.classify(request("[SUBJECT] x", 1, vec![]));
    let deadline = Instant::now() + Duration::from_secs(5);
    while pool.ready_workers() != 0 {
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    let err = pool
        .classify(request("[SUBJECT] y", 1, vec![]))
        .expect_err("no worker");
    assert!(matches!(err, ServingError::Unavailable(_)), "{err:?}");
}

#[test]
fn request_debug_redacts_the_message_state() {
    let r = request("[SUBJECT] salary for Ayşe", 4, vec![]);
    let shown = format!("{r:?}");
    assert!(!shown.contains("salary"), "{shown}");
    assert!(shown.contains('4'));
}

/// Serving-layer latency (queue, batching, dispatch, output checks, reply) with a zero-cost backend. Model
/// compute is not in this number: the real model's pass cost is the P2.07 serving benchmark. K1 asserts a loose
/// debug-build bound; the recorded numbers come from the release run (g06-decision-model.md "Serving pool").
#[test]
fn serving_overhead_p95_bench() {
    let shared = Shared::new();
    let pool = Arc::new(start(config(4), &shared).unwrap());
    let label = CustomLabel::new("box_1", 1, "a customer asks for payment").unwrap();
    let mut handles = Vec::new();
    for client in 0..8 {
        let pool = Arc::clone(&pool);
        let label = label.clone();
        handles.push(thread::spawn(move || {
            let mut samples = Vec::new();
            for i in 0..150 {
                let req = request(
                    &format!("[SUBJECT] client {client} message {i}"),
                    i,
                    vec![label.clone()],
                );
                let t = Instant::now();
                pool.classify(req).expect("classified");
                if i >= 10 {
                    samples.push(t.elapsed().as_secs_f64() * 1000.0);
                }
            }
            samples
        }));
    }
    let mut samples: Vec<f64> = handles
        .into_iter()
        .flat_map(|h| h.join().unwrap())
        .collect();
    samples.sort_by(f64::total_cmp);
    let p95 = samples[(samples.len() * 95).div_ceil(100) - 1];
    eprintln!(
        "serving overhead n={} workers=4 clients=8 max_batch=8 max_wait=2ms p50={:.3} ms p95={p95:.3} ms",
        samples.len(),
        samples[samples.len() / 2]
    );
    assert!(p95 < 50.0, "p95 {p95:.3} ms");
}
