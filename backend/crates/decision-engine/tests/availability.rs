// SPDX-License-Identifier: AGPL-3.0-only
//! P9.05 acceptance (E06, docs/architecture/decision-engine.md "Availability and overload"; ADR-0007 priority
//! lanes): the model being down or overloaded never hides mail.
//!
//! * Model down (load fails, or every worker dies) → each message settles as a visible `pending` result.
//! * Overload → new mail is served first and sheds queued lower-lane work instead of being refused; a caller that
//!   cannot wait sees `Delayed` → `pending` until the late answer arrives; the backlog reports depth, oldest wait
//!   and shed/refused counts.
//! * Flood → every submitted message ends with exactly one committable result (classified or `pending`), none is
//!   lost, and no new message is left unclassified while lower-lane work held the queue.
//!
//! The backend is a test double with constant scores: it tests the pool and the settle rule, not a model.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use decision_engine::{
    BackendError, CalibratedResult, CalibrationInput, Calibrator, ClassificationStatus,
    ClassifyRequest, CustomLabel, Decision, DecisionBackend, Lane, ModelPool, PoolConfig,
    ServingError, TaskRegistry, TaskScores, Ticket,
};

const MODEL: &str = "test-model@000000000000";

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
}

#[derive(Clone, Default)]
struct Probe {
    gate: Arc<Gate>,
    /// Fixed passes entered (including warm-up), before the gate.
    entered: Arc<AtomicUsize>,
    /// States served, in order, after the gate.
    served: Arc<Mutex<Vec<String>>>,
    /// Every fixed pass panics (a dead runtime).
    dead: Arc<Mutex<bool>>,
}

impl Probe {
    fn served(&self) -> Vec<String> {
        self.served.lock().unwrap().clone()
    }
    /// Waits until `n` fixed passes have entered the backend (workers holding a job behind the gate).
    fn await_entered(&self, n: usize) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while self.entered.load(Ordering::SeqCst) < n {
            assert!(Instant::now() < deadline, "workers did not take the job");
            thread::yield_now();
        }
    }
}

struct ConstBackend(Probe);

impl DecisionBackend for ConstBackend {
    fn model_version(&self) -> &str {
        MODEL
    }

    fn fixed_pass(
        &mut self,
        registry: &TaskRegistry,
        states: &[&str],
    ) -> Result<Vec<TaskScores>, BackendError> {
        self.0.entered.fetch_add(1, Ordering::SeqCst);
        self.0.gate.wait();
        assert!(!*self.0.dead.lock().unwrap(), "simulated dead runtime");
        self.0
            .served
            .lock()
            .unwrap()
            .extend(states.iter().map(|s| (*s).to_string()));
        let map: BTreeMap<String, BTreeMap<String, f32>> = registry
            .tasks()
            .iter()
            .map(|t| {
                let labels = t.labels.iter().map(|l| (l.name.to_string(), 0.5)).collect();
                (t.name.to_string(), labels)
            })
            .collect();
        Ok(states
            .iter()
            .map(|_| TaskScores::new(map.clone()))
            .collect())
    }

    fn custom_pass(
        &mut self,
        labels: &[CustomLabel],
        _state: &str,
    ) -> Result<Vec<f32>, BackendError> {
        Ok(vec![0.5; labels.len()])
    }
}

fn start(workers: usize, capacity: usize, probe: &Probe) -> ModelPool {
    let p = probe.clone();
    ModelPool::start(
        PoolConfig {
            workers,
            max_batch: 1,
            max_wait: Duration::from_millis(1),
            queue_capacity: capacity,
        },
        move |_| {
            if *p.dead.lock().unwrap() {
                return Err(BackendError::new("runtime cannot load"));
            }
            Ok(Box::new(ConstBackend(p.clone())) as Box<dyn DecisionBackend>)
        },
    )
    .expect("pool starts")
}

fn request(state: &str, revision: u64, lane: Lane) -> ClassifyRequest {
    ClassifyRequest {
        state: state.to_string(),
        message_revision: revision,
        custom_labels: vec![],
        lane,
    }
}

fn calibrator() -> Calibrator {
    Calibrator::uncalibrated(TaskRegistry::taxonomy_v1())
}

/// What a sync job does with one message: submit, wait within its budget, settle (never skip).
fn settle_submit(
    pool: &ModelPool,
    req: ClassifyRequest,
) -> Result<Ticket, (u64, Result<decision_engine::Classification, ServingError>)> {
    let revision = req.message_revision;
    pool.submit(req).map_err(|e| (revision, Err(e)))
}

fn assert_pending(r: &CalibratedResult, revision: u64) {
    assert_eq!(r.status, ClassificationStatus::Pending);
    assert_eq!(r.decision, Decision::Pending);
    assert_eq!(r.decision.as_str(), "pending");
    assert_eq!(r.message_revision, revision);
    assert_eq!(r.model_version, MODEL);
    assert_eq!(r.taxonomy_version, 1);
}

#[test]
fn a_model_that_cannot_load_leaves_every_message_pending_and_visible() {
    let err = ModelPool::start(PoolConfig::default(), |_| {
        Err(BackendError::new("weights checksum mismatch"))
    })
    .expect_err("no pool without a loaded model");
    assert!(matches!(err, ServingError::Unavailable(_)));
    let c = calibrator();
    for revision in 1..=5 {
        let r = c.settle(
            &Err(err.clone()),
            MODEL,
            revision,
            CalibrationInput::default(),
        );
        assert_pending(&r, revision);
        assert!(r.tasks.is_empty() && r.importance_score.is_none());
    }
}

#[test]
fn when_every_worker_dies_queued_and_new_messages_settle_as_pending() {
    let probe = Probe::default();
    let pool = start(1, 16, &probe);
    let warm = probe.entered.load(Ordering::SeqCst);
    probe.gate.set(true);
    let first = pool.submit(request("m0", 1, Lane::NewMail)).unwrap();
    probe.await_entered(warm + 1);
    let queued: Vec<_> = (2..6)
        .map(|r| {
            pool.submit(request(&format!("m{r}"), r, Lane::CatchUp))
                .unwrap()
        })
        .collect();
    *probe.dead.lock().unwrap() = true;
    probe.gate.set(false);

    let c = calibrator();
    let r = c.settle(&first.wait(), MODEL, 1, CalibrationInput::default());
    assert_pending(&r, 1);
    for (t, revision) in queued.into_iter().zip(2..) {
        let out = t.wait_for(Duration::from_secs(10));
        assert!(matches!(out, Err(ServingError::Unavailable(_))), "{out:?}");
        assert_pending(
            &c.settle(&out, MODEL, revision, CalibrationInput::default()),
            revision,
        );
    }
    assert_eq!(pool.ready_workers(), 0);
    let late = pool.submit(request("m9", 9, Lane::NewMail)).map(|_| ());
    assert!(matches!(late, Err(ServingError::Unavailable(_))));
    assert_pending(
        &c.settle(
            &Err(late.unwrap_err()),
            MODEL,
            9,
            CalibrationInput::default(),
        ),
        9,
    );
}

#[test]
fn new_mail_is_served_before_catch_up_and_background() {
    let probe = Probe::default();
    let pool = start(1, 64, &probe);
    let warm = probe.entered.load(Ordering::SeqCst);
    probe.gate.set(true);
    let blocker = pool
        .submit(request("blocker", 1, Lane::Background))
        .unwrap();
    probe.await_entered(warm + 1);
    let order = [
        ("b1", Lane::Background),
        ("c1", Lane::CatchUp),
        ("b2", Lane::Background),
        ("n1", Lane::NewMail),
        ("c2", Lane::CatchUp),
        ("n2", Lane::NewMail),
    ];
    let tickets: Vec<_> = order
        .iter()
        .map(|(s, lane)| pool.submit(request(s, 1, *lane)).unwrap())
        .collect();
    let b = pool.backlog();
    assert_eq!((b.new_mail, b.catch_up, b.background), (2, 2, 2));
    assert_eq!((b.shed, b.refused), (0, 0));
    probe.gate.set(false);
    blocker.wait().expect("classified");
    for t in tickets {
        t.wait().expect("classified");
    }
    let served: Vec<String> = probe
        .served()
        .into_iter()
        .skip_while(|s| s != "blocker")
        .collect();
    assert_eq!(served, ["blocker", "n1", "n2", "c1", "c2", "b1", "b2"]);
}

#[test]
fn overload_sheds_lower_lanes_for_new_mail_and_refuses_only_when_nothing_lower_waits() {
    let probe = Probe::default();
    let pool = start(1, 4, &probe);
    let warm = probe.entered.load(Ordering::SeqCst);
    probe.gate.set(true);
    let blocker = pool.submit(request("blocker", 1, Lane::NewMail)).unwrap();
    probe.await_entered(warm + 1);

    let background: Vec<_> = (0..3)
        .map(|i| {
            pool.submit(request(&format!("b{i}"), 1, Lane::Background))
                .unwrap()
        })
        .collect();
    let catch_up = pool.submit(request("c0", 1, Lane::CatchUp)).unwrap();
    // Full. Background cannot shed anything: refused, visibly.
    assert_eq!(
        pool.submit(request("b9", 1, Lane::Background)).map(|_| ()),
        Err(ServingError::Overloaded)
    );
    // New mail sheds the newest background request each time, then catch-up.
    let n: Vec<_> = (0..4)
        .map(|i| {
            pool.submit(request(&format!("n{i}"), 1, Lane::NewMail))
                .expect("new mail admitted")
        })
        .collect();
    for t in background.iter().rev() {
        assert_eq!(
            t.wait_for(Duration::from_secs(5)),
            Err(ServingError::Overloaded)
        );
    }
    assert_eq!(
        catch_up.wait_for(Duration::from_secs(5)),
        Err(ServingError::Overloaded)
    );
    // Queue full of new mail: nothing lower to shed, so the fifth is refused (and settles pending).
    let refused = pool.submit(request("n4", 7, Lane::NewMail)).map(|_| ());
    assert_eq!(refused, Err(ServingError::Overloaded));
    assert_pending(
        &calibrator().settle(
            &Err(ServingError::Overloaded),
            MODEL,
            7,
            CalibrationInput::default(),
        ),
        7,
    );

    let b = pool.backlog();
    assert_eq!((b.new_mail, b.catch_up, b.background), (4, 0, 0));
    assert_eq!((b.shed, b.refused), (4, 2));
    assert!(b.oldest_wait.is_some());

    probe.gate.set(false);
    blocker.wait().expect("classified");
    for t in n {
        t.wait().expect("new mail classified");
    }
    let served: Vec<String> = probe
        .served()
        .into_iter()
        .skip_while(|s| s != "blocker")
        .collect();
    assert_eq!(served, ["blocker", "n0", "n1", "n2", "n3"]);
}

#[test]
fn a_caller_that_cannot_wait_shows_pending_then_the_late_answer() {
    let probe = Probe::default();
    let pool = start(1, 8, &probe);
    let warm = probe.entered.load(Ordering::SeqCst);
    probe.gate.set(true);
    let blocker = pool.submit(request("blocker", 1, Lane::NewMail)).unwrap();
    probe.await_entered(warm + 1);
    let ticket = pool.submit(request("late", 3, Lane::NewMail)).unwrap();

    let c = calibrator();
    let first = ticket.wait_for(Duration::from_millis(30));
    assert_eq!(first, Err(ServingError::Delayed));
    assert_pending(&c.settle(&first, MODEL, 3, CalibrationInput::default()), 3);
    let b = pool.backlog();
    assert_eq!(b.new_mail, 1);
    assert!(b.oldest_wait.expect("waiting") >= Duration::from_millis(30));

    probe.gate.set(false);
    blocker.wait().unwrap();
    let late = ticket.wait_for(Duration::from_secs(10));
    let r = c.settle(&late, MODEL, 3, CalibrationInput::default());
    assert_eq!(r.status, ClassificationStatus::Classified);
    // Uncalibrated (no record ships yet): the classified result goes to review, never out of sight.
    assert_eq!(r.decision, Decision::NeedsReview);
    assert_eq!(r.message_revision, 3);
    assert_eq!(pool.backlog().oldest_wait, None);
}

#[test]
fn a_flood_while_the_model_is_stalled_hides_nothing_and_classifies_all_new_mail() {
    const CAPACITY: usize = 64;
    const TOTAL: u64 = 400;
    let probe = Probe::default();
    let pool = start(2, CAPACITY, &probe);
    let warm = probe.entered.load(Ordering::SeqCst);
    probe.gate.set(true);
    let blockers: Vec<_> = (0..2)
        .map(|i| {
            pool.submit(request(&format!("blocker{i}"), 1, Lane::Background))
                .unwrap()
        })
        .collect();
    probe.await_entered(warm + 2);

    let lane_of = |id: u64| match id % 10 {
        0 => Lane::NewMail,
        1..=3 => Lane::CatchUp,
        _ => Lane::Background,
    };
    let mut waiting = Vec::new();
    let mut outcomes: BTreeMap<u64, Result<decision_engine::Classification, ServingError>> =
        BTreeMap::new();
    for id in 0..TOTAL {
        match settle_submit(&pool, request(&format!("m{id}"), id, lane_of(id))) {
            Ok(t) => waiting.push((id, t)),
            Err((rev, out)) => {
                assert_eq!(rev, id);
                outcomes.insert(id, out);
            }
        }
    }
    let b = pool.backlog();
    assert_eq!(b.new_mail + b.catch_up + b.background, CAPACITY);
    assert_eq!(
        b.new_mail,
        (TOTAL / 10) as usize,
        "every new message is queued"
    );
    probe.gate.set(false);
    for t in blockers {
        t.wait().unwrap();
    }
    for (id, t) in waiting {
        assert!(
            outcomes
                .insert(id, t.wait_for(Duration::from_secs(30)))
                .is_none()
        );
    }

    let c = calibrator();
    let settled: Vec<(u64, Lane, CalibratedResult)> = outcomes
        .iter()
        .map(|(id, out)| {
            (
                *id,
                lane_of(*id),
                c.settle(out, MODEL, *id, CalibrationInput::default()),
            )
        })
        .collect();
    // Exactly one result per message, none lost.
    let ids: BTreeSet<u64> = settled.iter().map(|(id, ..)| *id).collect();
    assert_eq!(ids, (0..TOTAL).collect());
    for (id, lane, r) in &settled {
        assert_eq!(r.message_revision, *id);
        match r.status {
            ClassificationStatus::Classified => assert_eq!(r.decision, Decision::NeedsReview),
            ClassificationStatus::Pending => {
                assert_eq!(r.decision, Decision::Pending);
                assert_ne!(*lane, Lane::NewMail, "new mail m{id} left pending");
                assert_eq!(outcomes[id], Err(ServingError::Overloaded));
            }
        }
    }
    let classified = settled
        .iter()
        .filter(|(.., r)| r.status == ClassificationStatus::Classified)
        .count();
    assert_eq!(classified, CAPACITY);
    let pending = TOTAL as usize - classified;
    let b = pool.backlog();
    assert_eq!(
        (b.shed + b.refused) as usize,
        pending,
        "every pending is counted"
    );
}

#[test]
fn a_concurrent_flood_gives_every_message_exactly_one_visible_outcome() {
    const PER_THREAD: u64 = 500;
    let probe = Probe::default();
    let pool = Arc::new(start(2, 32, &probe));
    let handles: Vec<_> = (0..4u64)
        .map(|t| {
            let pool = Arc::clone(&pool);
            thread::spawn(move || {
                let c = calibrator();
                let lanes = [Lane::NewMail, Lane::CatchUp, Lane::Background];
                let mut tickets = Vec::new();
                let mut results = Vec::new();
                for i in 0..PER_THREAD {
                    let id = t * PER_THREAD + i;
                    let req = request(&format!("m{id}"), id, lanes[(id % 3) as usize]);
                    match pool.submit(req) {
                        Ok(ticket) => tickets.push((id, ticket)),
                        Err(e) => {
                            results.push(c.settle(&Err(e), MODEL, id, CalibrationInput::default()))
                        }
                    }
                }
                for (id, ticket) in tickets {
                    let out = ticket.wait_for(Duration::from_secs(30));
                    results.push(c.settle(&out, MODEL, id, CalibrationInput::default()));
                }
                results
            })
        })
        .collect();
    let all: Vec<CalibratedResult> = handles
        .into_iter()
        .flat_map(|h| h.join().unwrap())
        .collect();
    let ids: BTreeSet<u64> = all.iter().map(|r| r.message_revision).collect();
    assert_eq!(all.len() as u64, 4 * PER_THREAD);
    assert_eq!(ids, (0..4 * PER_THREAD).collect());
    for r in &all {
        assert!(matches!(
            (r.status, r.decision),
            (ClassificationStatus::Classified, Decision::NeedsReview)
                | (ClassificationStatus::Pending, Decision::Pending)
        ));
    }
    let pending = all
        .iter()
        .filter(|r| r.status == ClassificationStatus::Pending)
        .count();
    let b = pool.backlog();
    assert_eq!((b.shed + b.refused) as usize, pending);
    assert_eq!(pool.queued(), 0);
}
