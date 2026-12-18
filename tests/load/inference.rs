// SPDX-License-Identifier: AGPL-3.0-only
//! P17.01 inference load suite (blueprint §16.1 "Decision model end-to-end after body available ≤ 250 ms p95,
//! normal load including queue and DB"; §16.2 `r` and peak workers; ADR-0007 priority lanes; docs/benchmarks/
//! load-and-chaos.md). Built as the `load_inference` integration test of `backend/crates/decision-engine`
//! (`[[test]]` there).
//!
//! No decision model is selected yet (G-06 waits for M15), so the model's own `r` cannot be measured here (task
//! P9.10, ⏸M12/M15). What this suite measures is the serving runtime around any model: the share of the 250 ms
//! budget the pool itself (queue, batching, lanes, dispatch) takes, and how new mail fares when background work
//! floods the queue. The backends are test doubles with constant scores and a **synthetic** pass cost; their numbers
//! are pool behaviour, never a model benchmark.
//!
//! Expected behaviour:
//!
//! * **Runtime overhead:** with a zero-cost backend the pool's own cost per message is at most 1 % of the 250 ms
//!   decision budget (2.5 ms per message per worker), so the model, not the runtime, sets `r`.
//! * **New mail under a background flood:** while a background producer keeps the queue full, new mail arriving
//!   at a steady rate is never refused, every new message is answered within the 250 ms budget at p95 (pool share:
//!   queue wait + its batch), and every background request ends with exactly one answer (classified or
//!   `Overloaded` → visibly `pending`), none lost.
//!
//! Knobs: `TOWHOM_LOAD_SECONDS` (default 3) for the flood, `TOWHOM_LOAD_MESSAGES` (default 20 000) for the overhead
//! run. Each test prints one `LOAD_RECORD {json}` line.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use decision_engine::{
    BackendError, ClassifyRequest, CustomLabel, DecisionBackend, Lane, ModelPool, PoolConfig,
    ServingError, TaskRegistry, TaskScores, measure_capacity,
};

const MODEL: &str = "load-double@000000000000";
/// §16.1 "Decision model end-to-end after body available" proposed p95 target.
const DECISION_BUDGET: Duration = Duration::from_millis(250);

fn knob(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

/// Constant scores after a synthetic pass cost of `base + per_state × batch` (zero = no cost).
struct Synthetic {
    base: Duration,
    per_state: Duration,
}

impl DecisionBackend for Synthetic {
    fn model_version(&self) -> &str {
        MODEL
    }

    fn fixed_pass(
        &mut self,
        registry: &TaskRegistry,
        states: &[&str],
    ) -> Result<Vec<TaskScores>, BackendError> {
        let cost = self.base + self.per_state * states.len() as u32;
        if !cost.is_zero() {
            thread::sleep(cost);
        }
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

fn request(lane: Lane, revision: u64) -> ClassifyRequest {
    ClassifyRequest {
        state: format!(
            "[HEADERS] list_unsubscribe: no\n[SUBJECT] Load {revision}\n[BODY] Load test message."
        ),
        message_revision: revision,
        custom_labels: vec![],
        lane,
    }
}

fn percentile(sorted: &[Duration], p: f64) -> Duration {
    if sorted.is_empty() {
        return Duration::ZERO;
    }
    let rank = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    sorted[rank.clamp(1, sorted.len()) - 1]
}

fn ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 1000.0 * 1000.0).round() / 1000.0
}

fn setup_json() -> serde_json::Value {
    serde_json::json!({
        "cpus": thread::available_parallelism().map(|n| n.get()).unwrap_or(0),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
        "backend": "test double, constant scores",
    })
}

#[test]
fn the_serving_runtime_takes_a_negligible_share_of_the_decision_budget() {
    let messages = knob("TOWHOM_LOAD_MESSAGES", 20_000) as usize;
    let config = PoolConfig {
        workers: 2,
        max_batch: 8,
        max_wait: Duration::from_millis(1),
        queue_capacity: 1024,
    };
    let states: Vec<String> = (0..messages)
        .map(|i| request(Lane::NewMail, i as u64).state)
        .collect();
    let sample = measure_capacity(
        config,
        |_| {
            Ok(Box::new(Synthetic {
                base: Duration::ZERO,
                per_state: Duration::ZERO,
            }) as Box<dyn DecisionBackend>)
        },
        &states,
    )
    .expect("measure");
    let per_message_per_worker =
        sample.wall.mul_f64(config.workers as f64) / sample.messages as u32;
    let record = serde_json::json!({
        "suite": "load_inference.runtime_overhead", "setup": setup_json(),
        "workers": config.workers, "max_batch": config.max_batch, "messages": sample.messages,
        "wall_ms": ms(sample.wall), "throughput_per_s": (sample.messages as f64 / sample.wall.as_secs_f64()).round(),
        "overhead_per_message_per_worker_ms": ms(per_message_per_worker),
        "cold_start_ms": ms(sample.cold_start), "peak_rss_bytes": sample.peak_rss_bytes,
    });
    println!("LOAD_RECORD {record}");
    assert_eq!(
        sample.messages as usize, messages,
        "every message classified"
    );
    assert!(
        per_message_per_worker <= DECISION_BUDGET / 100,
        "the runtime itself costs {per_message_per_worker:?} per message per worker (> 1 % of {DECISION_BUDGET:?})"
    );
}

#[test]
fn new_mail_meets_the_decision_budget_while_background_work_floods_the_queue() {
    let seconds = knob("TOWHOM_LOAD_SECONDS", 3);
    // Synthetic pass cost: 8 ms + 1 ms per message of the batch (16 ms for a full batch of 8).
    let pool = Arc::new(
        ModelPool::start(
            PoolConfig {
                workers: 2,
                max_batch: 8,
                max_wait: Duration::from_millis(5),
                queue_capacity: 256,
            },
            |_| {
                Ok(Box::new(Synthetic {
                    base: Duration::from_millis(8),
                    per_state: Duration::from_millis(1),
                }) as Box<dyn DecisionBackend>)
            },
        )
        .expect("pool"),
    );

    let stop = Arc::new(AtomicBool::new(false));
    let (bg_submitted, bg_refused) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
    // Background producer: keeps the queue full; its tickets are collected and every one must settle.
    let producer = {
        let (pool, stop, submitted, refused) = (
            pool.clone(),
            stop.clone(),
            bg_submitted.clone(),
            bg_refused.clone(),
        );
        thread::spawn(move || {
            let mut tickets = Vec::new();
            let mut n = 0u64;
            while !stop.load(Ordering::SeqCst) {
                match pool.submit(request(Lane::Background, n)) {
                    Ok(t) => {
                        submitted.fetch_add(1, Ordering::SeqCst);
                        tickets.push(t);
                    }
                    Err(ServingError::Overloaded) => {
                        refused.fetch_add(1, Ordering::SeqCst);
                        thread::sleep(Duration::from_micros(200));
                    }
                    Err(e) => panic!("background submit: {e}"),
                }
                n += 1;
            }
            tickets
        })
    };
    // Let the flood fill the queue before new mail arrives.
    let fill = Instant::now();
    while pool.queued() < 200 {
        assert!(
            fill.elapsed() < Duration::from_secs(5),
            "the flood never filled the queue"
        );
        thread::sleep(Duration::from_millis(1));
    }

    // New mail at 20 messages/s, each one timed from submission to answer.
    let mut latencies = Vec::new();
    let mut refused_new = Vec::new();
    let mut max_backlog = 0usize;
    let until = Instant::now() + Duration::from_secs(seconds);
    let mut rev = 1_000_000u64;
    while Instant::now() < until {
        let t = Instant::now();
        match pool.submit(request(Lane::NewMail, rev)) {
            Ok(ticket) => {
                let reply = ticket.wait();
                let took = t.elapsed();
                match reply {
                    Ok(c) => {
                        assert_eq!(c.message_revision, rev);
                        latencies.push(took);
                    }
                    Err(e) => refused_new.push(format!("{rev}: {e}")),
                }
            }
            Err(e) => refused_new.push(format!("{rev}: {e}")),
        }
        let b = pool.backlog();
        max_backlog = max_backlog.max(b.background + b.catch_up + b.new_mail);
        rev += 1;
        thread::sleep(Duration::from_millis(50).saturating_sub(t.elapsed()));
    }
    stop.store(true, Ordering::SeqCst);
    let tickets = producer.join().expect("producer");
    let (mut classified, mut overloaded, mut other) = (0u64, 0u64, Vec::new());
    for t in tickets {
        match t.wait() {
            Ok(_) => classified += 1,
            Err(ServingError::Overloaded) => overloaded += 1,
            Err(e) => other.push(e.to_string()),
        }
    }
    let backlog = pool.backlog();
    latencies.sort();
    let p95 = percentile(&latencies, 95.0);
    let record = serde_json::json!({
        "suite": "load_inference.flood", "setup": setup_json(),
        "synthetic_pass_cost": "8 ms + 1 ms per message", "workers": 2, "max_batch": 8, "queue_capacity": 256,
        "seconds": seconds, "new_mail": latencies.len(), "new_mail_refused": refused_new.len(),
        "new_mail_p50_ms": ms(percentile(&latencies, 50.0)), "new_mail_p95_ms": ms(p95),
        "new_mail_max_ms": ms(latencies.last().copied().unwrap_or_default()),
        "background_submitted": bg_submitted.load(Ordering::SeqCst),
        "background_refused_at_submit": bg_refused.load(Ordering::SeqCst),
        "background_classified": classified, "background_shed": overloaded,
        "max_queue_depth": max_backlog, "pool_shed_total": backlog.shed, "pool_refused_total": backlog.refused,
    });
    println!("LOAD_RECORD {record}");

    assert!(
        refused_new.is_empty(),
        "new mail refused under a background flood: {refused_new:?}"
    );
    assert!(
        latencies.len() as u64 >= seconds * 10,
        "too few new messages measured: {}",
        latencies.len()
    );
    assert!(
        p95 <= DECISION_BUDGET,
        "new mail p95 {p95:?} > {DECISION_BUDGET:?} under the flood"
    );
    assert!(
        other.is_empty(),
        "background requests ended in an unexpected error: {other:?}"
    );
    assert_eq!(
        classified + overloaded,
        bg_submitted.load(Ordering::SeqCst),
        "every queued background request settles exactly once"
    );
    assert!(classified > 0, "background work starved completely");
    assert!(
        max_backlog >= 200,
        "the queue was never flooded (max depth {max_backlog})"
    );
}
