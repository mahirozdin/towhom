// SPDX-License-Identifier: AGPL-3.0-only
//! P9.09 acceptance (docs/architecture/decision-engine.md "Rollout"; blueprint §10.6, capacity §16.2):
//!
//! * Versioned models: a validated `towhom.rollout/1` plan names the active model, the previous one (kept for
//!   rollback) and at most one candidate in `shadow` or `canary`; every route says which model's result commits.
//! * Shadow: the candidate scores the same transient state in the background lane and its result never commits;
//!   only aggregate counts are kept (agreement per language with n and Wilson interval, lost Important).
//! * Canary: a stable, per-account share of traffic; growing the share never moves an account back.
//! * Instant rollback: one plan swap, no model load; an in-flight candidate result is discarded as stale.
//! * No forced reprocessing: a deploy enqueues nothing; a message is re-scored only when touched, never in the
//!   new-mail lane (current inbox in catch-up, history in background), and its old result stays visible.
//! * Throughput, RSS and cost per 1M: a validated `towhom.capacity/1` record; cost is derived from a caller-given
//!   hourly price with its source (prices are never invented), and every selected model needs a record.
//!
//! The backends are test doubles with fixed scores: these tests prove routing, discard and bookkeeping, not a model.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use decision_engine::{
    ArtifactStatus, BackendError, CAPACITY_SCHEMA, CalibratedResult, CalibrationInput, Calibrator,
    CapacityError, CapacityRecord, ClassificationStatus, ClassifyRequest, CostInput, CustomLabel,
    Decision, DecisionBackend, Lane, ModelManifest, ModelPool, Placement, PoolConfig,
    ROLLOUT_SCHEMA, Rollout, RolloutError, RolloutMetrics, RolloutPlan, RuntimeClass, SHADOW_LANE,
    Stage, Stale, TAXONOMY_VERSION, TaskRegistry, TaskScores, check_current, cost_per_million,
    measure_capacity, reprocess_lane,
};

const ACTIVE: &str = "gliner-a@111111111111";
const CANDIDATE: &str = "gliner-b@222222222222";
const OLDER: &str = "gliner-z@000000000000";

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn plan(candidate: Option<(&str, Stage)>) -> RolloutPlan {
    RolloutPlan {
        schema: ROLLOUT_SCHEMA.to_owned(),
        active: ACTIVE.to_owned(),
        previous: Some(OLDER.to_owned()),
        candidate: candidate.map(|(m, stage)| decision_engine::Candidate {
            model_version: m.to_owned(),
            stage,
        }),
    }
}

fn accounts(n: usize) -> Vec<String> {
    (0..n)
        .map(|i| format!("0190c0de-0000-7000-8000-{i:012x}"))
        .collect()
}

// ---------------------------------------------------------------- versioned plan

#[test]
fn plan_round_trips_and_rejects_ambiguous_versions() {
    let ok = plan(Some((CANDIDATE, Stage::Canary { per_mille: 50 })));
    ok.validate().expect("valid plan");
    let json = ok.to_json();
    assert_eq!(RolloutPlan::from_json(&json).expect("round trip"), ok);

    let bad = |p: RolloutPlan| p.validate().expect_err("must be rejected");
    // Wrong schema.
    let mut p = plan(None);
    p.schema = "towhom.rollout/0".into();
    bad(p);
    // Candidate equal to the active model.
    bad(plan(Some((ACTIVE, Stage::Shadow))));
    // Candidate equal to the previous model (a rollback, not a candidate).
    bad(plan(Some((OLDER, Stage::Shadow))));
    // Previous equal to the active model.
    let mut p = plan(None);
    p.previous = Some(ACTIVE.into());
    bad(p);
    // Canary share out of range: 0 serves nobody, 1000 is a promotion.
    bad(plan(Some((CANDIDATE, Stage::Canary { per_mille: 0 }))));
    bad(plan(Some((CANDIDATE, Stage::Canary { per_mille: 1000 }))));
    // Not a versioned model id.
    let mut p = plan(None);
    p.active = "latest".into();
    bad(p);
    let mut p = plan(None);
    p.active = "gliner-a@main".into();
    bad(p);
    // Unknown fields are refused, not ignored.
    let extra = json.replacen('{', "{\"force_reprocess\":true,", 1);
    assert!(RolloutPlan::from_json(&extra).is_err());
}

#[test]
fn every_planned_model_stays_loaded() {
    let p = plan(Some((CANDIDATE, Stage::Shadow)));
    let loaded: BTreeSet<&str> = p.models().into_iter().collect();
    assert_eq!(loaded, BTreeSet::from([ACTIVE, OLDER, CANDIDATE]));
}

// ---------------------------------------------------------------- shadow and canary routing

#[test]
fn without_candidate_every_account_commits_the_active_model() {
    let rollout = Rollout::new(plan(None)).unwrap();
    for a in accounts(200) {
        let r = rollout.route(&a);
        assert_eq!(r.serve, ACTIVE);
        assert_eq!(r.shadow, None);
    }
}

#[test]
fn shadow_scores_in_background_and_never_commits() {
    let rollout = Rollout::new(plan(Some((CANDIDATE, Stage::Shadow)))).unwrap();
    assert_eq!(SHADOW_LANE, Lane::Background);
    for a in accounts(200) {
        let r = rollout.route(&a);
        assert_eq!(r.serve, ACTIVE, "shadow never serves");
        assert_eq!(r.shadow.as_deref(), Some(CANDIDATE));
        // A shadow result reaching the commit is stale by construction.
        let shadow = result(CANDIDATE, Decision::Important, 7);
        assert!(matches!(
            check_current(&shadow, Some(7), &r.active_model(TAXONOMY_VERSION)),
            Err(Stale::ModelVersion { .. })
        ));
        let served = result(ACTIVE, Decision::Important, 7);
        assert_eq!(
            check_current(&served, Some(7), &r.active_model(TAXONOMY_VERSION)),
            Ok(())
        );
    }
}

#[test]
fn canary_is_a_stable_per_account_share_that_only_grows() {
    let ids = accounts(10_000);
    let canary_set = |per_mille: u16| -> BTreeSet<String> {
        let r = Rollout::new(plan(Some((CANDIDATE, Stage::Canary { per_mille })))).unwrap();
        ids.iter()
            .filter(|a| {
                let route = r.route(a);
                assert_eq!(route.shadow, None, "a canary is not also shadowed");
                // The same account always gets the same answer.
                assert_eq!(r.route(a).serve, route.serve);
                route.serve == CANDIDATE
            })
            .cloned()
            .collect()
    };
    let five = canary_set(50);
    let twenty = canary_set(200);
    // 5 % of 10,000 = 500 expected; ±100 is > 4 binomial standard deviations (σ ≈ 21.8).
    assert!((400..=600).contains(&five.len()), "5 %: {}", five.len());
    // 20 % → 2,000 expected (σ = 40).
    assert!(
        (1_800..=2_200).contains(&twenty.len()),
        "20 %: {}",
        twenty.len()
    );
    assert!(
        five.is_subset(&twenty),
        "growing the canary moved accounts back"
    );

    // Another candidate gets an independent sample (not always the same unlucky accounts).
    let other = Rollout::new(RolloutPlan {
        candidate: Some(decision_engine::Candidate {
            model_version: "gliner-c@333333333333".into(),
            stage: Stage::Canary { per_mille: 50 },
        }),
        ..plan(None)
    })
    .unwrap();
    let other_set: BTreeSet<String> = ids
        .iter()
        .filter(|a| other.route(a).serve != ACTIVE)
        .cloned()
        .collect();
    assert_ne!(other_set, five);
    let overlap = other_set.intersection(&five).count();
    // Independent 5 % samples overlap in ~25 accounts; a shared bucket would overlap in ~500.
    assert!(overlap < 100, "overlap {overlap}");
}

// ---------------------------------------------------------------- rollback and promotion

#[test]
fn rollback_of_a_canary_is_instant_and_discards_in_flight_candidate_results() {
    let rollout = Rollout::new(plan(Some((CANDIDATE, Stage::Canary { per_mille: 500 })))).unwrap();
    let ids = accounts(400);
    let canary: Vec<&String> = ids
        .iter()
        .filter(|a| rollout.route(a).serve == CANDIDATE)
        .collect();
    assert!(!canary.is_empty());
    let generation = rollout.generation();
    // Results computed by the candidate before the rollback, committed after it.
    let in_flight: Vec<CalibratedResult> = canary
        .iter()
        .map(|_| result(CANDIDATE, Decision::NotImportant, 3))
        .collect();

    let after = rollout.rollback().expect("rollback");
    assert_eq!(after.candidate, None);
    assert_eq!(after.active, ACTIVE);
    assert_eq!(rollout.generation(), generation + 1);
    for (a, r) in canary.iter().zip(&in_flight) {
        let route = rollout.route(a);
        assert_eq!(
            route.serve, ACTIVE,
            "rolled-back account still on candidate"
        );
        assert_eq!(
            check_current(r, Some(3), &route.active_model(TAXONOMY_VERSION)),
            Err(Stale::ModelVersion {
                computed: CANDIDATE.into(),
                active: ACTIVE.into()
            })
        );
    }
}

#[test]
fn promotion_keeps_the_old_model_for_one_instant_rollback() {
    let rollout = Rollout::new(plan(Some((CANDIDATE, Stage::Shadow)))).unwrap();
    // A shadow is never promoted directly: it has served nobody.
    assert_eq!(rollout.promote(), Err(RolloutError::NotCanary));
    rollout
        .set_candidate(CANDIDATE, Stage::Canary { per_mille: 100 })
        .unwrap();
    let promoted = rollout.promote().unwrap();
    assert_eq!(promoted.active, CANDIDATE);
    assert_eq!(promoted.previous.as_deref(), Some(ACTIVE));
    assert_eq!(promoted.candidate, None);
    assert!(
        promoted.models().contains(&ACTIVE),
        "rollback target unloaded"
    );
    for a in accounts(50) {
        assert_eq!(rollout.route(&a).serve, CANDIDATE);
    }
    let back = rollout.rollback().unwrap();
    assert_eq!(back.active, ACTIVE);
    assert_eq!(back.previous, None);
    for a in accounts(50) {
        assert_eq!(rollout.route(&a).serve, ACTIVE);
    }
    assert_eq!(rollout.rollback(), Err(RolloutError::NothingToRollBack));
    // A candidate that is invalid leaves the plan unchanged.
    let before = rollout.plan();
    assert!(rollout.set_candidate(ACTIVE, Stage::Shadow).is_err());
    assert_eq!(rollout.plan(), before);
}

#[test]
fn rollback_switches_live_pools_without_loading_a_model() {
    // Both pools are warm (the plan keeps every planned model loaded); the rollback is a plan swap only.
    let active = pool(ACTIVE, 0.9);
    let candidate = pool(CANDIDATE, 0.1);
    let pools: BTreeMap<&str, &ModelPool> = [(ACTIVE, &active), (CANDIDATE, &candidate)].into();
    let rollout = Rollout::new(plan(Some((CANDIDATE, Stage::Canary { per_mille: 999 })))).unwrap();
    let ids = accounts(30);
    let calibrator = Calibrator::uncalibrated(TaskRegistry::taxonomy_v1());
    let serve = |a: &str| {
        let route = rollout.route(a);
        let raw = pools[route.serve.as_str()]
            .classify(ClassifyRequest {
                state: "[TEXT]\nlanguage: en".into(),
                message_revision: 1,
                custom_labels: vec![],
                lane: Lane::NewMail,
            })
            .expect("served");
        let r = calibrator.calibrate(&raw, CalibrationInput::default());
        (route, r)
    };
    let served_by_candidate = ids
        .iter()
        .filter(|a| serve(a).1.model_version == CANDIDATE)
        .count();
    assert!(served_by_candidate > 0);
    rollout.rollback().unwrap();
    for a in &ids {
        let (route, r) = serve(a);
        assert_eq!(r.model_version, ACTIVE);
        assert_eq!(
            check_current(&r, Some(1), &route.active_model(TAXONOMY_VERSION)),
            Ok(())
        );
    }
}

// ---------------------------------------------------------------- no forced reprocessing

#[test]
fn a_deploy_reprocesses_nothing_by_force_and_never_in_the_new_mail_lane() {
    let rollout = Rollout::new(plan(None)).unwrap();
    let route = rollout.route("acc");
    // Result of the serving model: nothing to do.
    assert_eq!(
        reprocess_lane(ACTIVE, &route, Placement::CurrentInbox),
        None
    );
    assert_eq!(reprocess_lane(ACTIVE, &route, Placement::History), None);
    // Older result: current inbox first (catch-up), history at low priority (background).
    assert_eq!(
        reprocess_lane(OLDER, &route, Placement::CurrentInbox),
        Some(Lane::CatchUp)
    );
    assert_eq!(
        reprocess_lane(OLDER, &route, Placement::History),
        Some(Lane::Background)
    );
    // A pending message waits for any model and keeps its own lane: it is not a reprocess.
    for placement in [Placement::CurrentInbox, Placement::History] {
        for model in [OLDER, CANDIDATE, "x@999999999999"] {
            assert_ne!(
                reprocess_lane(model, &route, placement),
                Some(Lane::NewMail)
            );
        }
    }
}

// ---------------------------------------------------------------- aggregate metrics

#[test]
fn rollout_metrics_hold_aggregates_only() {
    let mut m = RolloutMetrics::default();
    // English: 3 compared (2 agree, 1 Important lost by the candidate), 1 pending skipped.
    m.record_shadow(
        "en",
        &result(ACTIVE, Decision::Important, 1),
        &result(CANDIDATE, Decision::Important, 1),
    );
    m.record_shadow(
        "en",
        &result(ACTIVE, Decision::NotImportant, 1),
        &result(CANDIDATE, Decision::NotImportant, 1),
    );
    m.record_shadow(
        "en",
        &result(ACTIVE, Decision::Important, 1),
        &result(CANDIDATE, Decision::NeedsReview, 1),
    );
    m.record_shadow(
        "en",
        &result(ACTIVE, Decision::Important, 1),
        &CalibratedResult::pending(
            CANDIDATE,
            &TaskRegistry::taxonomy_v1(),
            1,
            &decision_engine::ServingError::Overloaded,
        ),
    );
    // Turkish: 1 compared, candidate gains an Important.
    m.record_shadow(
        "tr",
        &result(ACTIVE, Decision::NeedsReview, 1),
        &result(CANDIDATE, Decision::Important, 1),
    );
    // A free-form language tag is bucketed, never stored as given.
    m.record_shadow(
        "Subject: invoice 4711 from boss@example.com",
        &result(ACTIVE, Decision::Important, 1),
        &result(CANDIDATE, Decision::Important, 1),
    );
    m.record_served(CANDIDATE, "en", Decision::Important);
    m.record_served(CANDIDATE, "en", Decision::Pending);
    m.record_served(ACTIVE, "tr", Decision::NotImportant);

    let en = &m.shadow["en"];
    assert_eq!(en.compared, 3);
    assert_eq!(en.skipped_pending, 1);
    assert_eq!(en.decision_agreement.n, 3);
    assert!((en.decision_agreement.value.unwrap() - 2.0 / 3.0).abs() < 1e-9);
    assert!(en.decision_agreement.ci95.is_some());
    assert_eq!(en.lost_important, 1);
    assert_eq!(en.gained_important, 0);
    let tr = &m.shadow["tr"];
    assert_eq!(
        (tr.compared, tr.lost_important, tr.gained_important),
        (1, 0, 1)
    );
    assert_eq!(m.shadow["other"].compared, 1);
    assert_eq!(m.shadow.len(), 3);
    assert_eq!(m.served[CANDIDATE]["en"].important, 1);
    assert_eq!(m.served[CANDIDATE]["en"].pending, 1);
    assert_eq!(m.served[ACTIVE]["tr"].not_important, 1);

    let json = serde_json::to_string(&m).unwrap();
    for leak in ["invoice", "4711", "boss@", "example.com", "Subject"] {
        assert!(!json.contains(leak), "aggregate leaked {leak:?}: {json}");
    }
}

#[test]
fn language_metrics_bucket_by_the_primary_subtag() {
    let mut m = RolloutMetrics::default();
    let pair = |m: &mut RolloutMetrics, tag: &str| {
        m.record_shadow(
            tag,
            &result(ACTIVE, Decision::Important, 1),
            &result(CANDIDATE, Decision::Important, 1),
        );
    };
    // Region, script and case variants of one language share its bucket (BCP 47 tags are case-insensitive).
    for tag in [
        "tr-TR",
        "tr",
        "TR",
        "en-US",
        "en_GB",
        "EN-us",
        "zh-Hant-TW",
        "fil-PH",
    ] {
        pair(&mut m, tag);
    }
    // Not a language tag: empty, too long a primary, digits, empty or overlong subtags, free text.
    for tag in [
        "",
        "-TR",
        "e",
        "engl-US",
        "12-US",
        "tr-",
        "en--US",
        "en-abcdefghi",
        "tr-TR boss@example.com",
        "ç-TR",
    ] {
        pair(&mut m, tag);
    }
    m.record_served(CANDIDATE, "tr-TR", Decision::Important);
    m.record_served(CANDIDATE, "tr", Decision::NotImportant);
    m.record_served(CANDIDATE, "en-US", Decision::Important);

    assert_eq!(m.shadow["tr"].compared, 3);
    assert_eq!(m.shadow["en"].compared, 3);
    assert_eq!(m.shadow["zh"].compared, 1);
    assert_eq!(m.shadow["fil"].compared, 1);
    assert_eq!(m.shadow["other"].compared, 10);
    assert_eq!(m.shadow.len(), 5);
    let tr = m.served[CANDIDATE]["tr"];
    assert_eq!((tr.important, tr.not_important), (1, 1));
    assert_eq!(m.served[CANDIDATE]["en"].important, 1);
    assert_eq!(m.served[CANDIDATE].len(), 2);

    let json = serde_json::to_string(&m).unwrap();
    for leak in ["TR", "US", "Hant", "PH", "boss@", "example.com"] {
        assert!(!json.contains(leak), "aggregate leaked {leak:?}: {json}");
    }
}

// ---------------------------------------------------------------- throughput, RSS, cost per 1M

#[test]
fn cost_per_million_is_derived_from_a_given_price_and_measured_throughput() {
    // 50 messages/s × 3,600 s = 180,000 messages per worker-hour; 0.50 per hour / 180,000 × 1,000,000 = 2.7778.
    let c = cost_per_million(0.50, 50.0).unwrap();
    assert!((c - 2.777_777_777_8).abs() < 1e-6, "{c}");
    // 0.40 messages/s (the slowest measured G-06 candidate rate) at 0.20 per hour: 1,440 msgs/h → 138.89.
    let c = cost_per_million(0.20, 0.40).unwrap();
    assert!((c - 138.888_888_9).abs() < 1e-4, "{c}");
    assert_eq!(cost_per_million(0.5, 0.0), None);
    assert_eq!(cost_per_million(-1.0, 10.0), None);
    assert_eq!(cost_per_million(f64::NAN, 10.0), None);
}

fn capacity(cost: Option<CostInput>) -> CapacityRecord {
    CapacityRecord::new(
        ACTIVE,
        RuntimeClass::CpuInt8,
        "dev machine, 4 threads per worker".into(),
        "2026-12-09".into(),
        1,
        1,
        8,
        1_000,
        20.0,
        1_250.0,
        512 * 1024 * 1024,
        cost,
    )
    .expect("record")
}

#[test]
fn capacity_record_validates_derived_values() {
    let priced = capacity(Some(CostInput {
        hourly_price: 0.50,
        currency: "EUR".into(),
        source: "owner-provided quote, M12".into(),
    }));
    assert!((priced.throughput_per_s - 50.0).abs() < 1e-12);
    assert!((priced.cost_per_million.unwrap() - 2.777_777_777_8).abs() < 1e-6);
    let json = priced.to_json();
    assert_eq!(CapacityRecord::from_json(&json).unwrap(), priced);
    assert_eq!(priced.schema, CAPACITY_SCHEMA);

    // No price yet → no cost, never a guessed one.
    let unpriced = capacity(None);
    assert_eq!(unpriced.cost_per_million, None);
    unpriced.validate().unwrap();

    let reject = |r: CapacityRecord, want: fn(&CapacityError) -> bool| {
        let e = r.validate().expect_err("must be rejected");
        assert!(want(&e), "{e:?}");
    };
    let mut r = priced.clone();
    r.cost_per_million = Some(1.0);
    reject(r, |e| matches!(e, CapacityError::Derived(_)));
    let mut r = unpriced.clone();
    r.cost_per_million = Some(1.0);
    reject(r, |e| matches!(e, CapacityError::Derived(_)));
    let mut r = priced.clone();
    r.throughput_per_s = 60.0;
    reject(r, |e| matches!(e, CapacityError::Derived(_)));
    let mut r = priced.clone();
    r.cost.as_mut().unwrap().source = "  ".into();
    reject(r, |e| matches!(e, CapacityError::Invalid(_)));
    let mut r = priced.clone();
    r.cost.as_mut().unwrap().currency = "euro".into();
    reject(r, |e| matches!(e, CapacityError::Invalid(_)));
    let mut r = priced.clone();
    r.messages = 0;
    reject(r, |e| matches!(e, CapacityError::Invalid(_)));
    let mut r = priced.clone();
    r.peak_rss_bytes = 0;
    reject(r, |e| matches!(e, CapacityError::Invalid(_)));
    let mut r = priced;
    r.model_version = "latest".into();
    reject(r, |e| matches!(e, CapacityError::Invalid(_)));
}

#[test]
fn capacity_harness_measures_cold_start_throughput_and_peak_rss() {
    let states: Vec<String> = (0..120).map(|i| format!("[TEXT]\nmsg {i}")).collect();
    let sample = measure_capacity(
        PoolConfig {
            workers: 2,
            max_batch: 4,
            max_wait: Duration::from_millis(1),
            queue_capacity: 16,
        },
        |_| Ok(Box::new(Fixed(ACTIVE, 0.5)) as Box<dyn DecisionBackend>),
        &states,
    )
    .expect("measured");
    assert_eq!(sample.model_version, ACTIVE);
    assert_eq!(sample.messages, 120, "every message is counted once");
    assert!(sample.wall.as_secs_f64() > 0.0);
    assert!(sample.cold_start.as_secs_f64() > 0.0);
    #[cfg(target_os = "linux")]
    assert!(
        sample.peak_rss_bytes.unwrap() > 1024 * 1024,
        "VmHWM read from /proc/self/status"
    );
    let record = sample
        .into_record(
            RuntimeClass::CpuFp32,
            "test double".into(),
            "2026-12-09".into(),
            2,
            1,
            4,
            None,
        )
        .expect("record");
    record.validate().unwrap();
    assert_eq!(record.cost_per_million, None);
}

#[test]
fn every_selected_model_has_a_capacity_record() {
    let dir = repo_root().join("models/capacity/records");
    let mut by_model: BTreeMap<String, Vec<CapacityRecord>> = BTreeMap::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries {
            let path = entry.unwrap().path();
            let text = std::fs::read_to_string(&path).unwrap();
            let r = CapacityRecord::from_json(&text)
                .unwrap_or_else(|e| panic!("{}: {e}", path.display()));
            by_model.entry(r.model_version.clone()).or_default().push(r);
        }
    }
    let mut selected = 0;
    for entry in std::fs::read_dir(repo_root().join("models/registry")).unwrap() {
        let entry = entry.unwrap().path();
        if !entry.is_dir() {
            continue;
        }
        let manifest = ModelManifest::from_entry(&entry).expect("registry entry");
        if manifest.status != ArtifactStatus::Selected {
            continue;
        }
        selected += 1;
        assert!(
            by_model.contains_key(&manifest.model_version),
            "{} is selected but has no throughput/RSS/cost record in models/capacity/records",
            manifest.model_version
        );
    }
    if selected == 0 {
        // Recorded state: no model is selected yet (ADR-0008, G-06 waits for M15), so no record exists.
        assert!(
            by_model.is_empty(),
            "capacity records for an unselected model"
        );
    }
}

// ---------------------------------------------------------------- helpers

fn result(model: &str, decision: Decision, revision: u64) -> CalibratedResult {
    let mut tasks = BTreeMap::new();
    tasks.insert(
        "importance".to_owned(),
        BTreeMap::from([("important".to_owned(), 0.5_f32)]),
    );
    CalibratedResult {
        model_version: model.to_owned(),
        taxonomy_version: TAXONOMY_VERSION,
        message_revision: revision,
        status: ClassificationStatus::Classified,
        calibrated: true,
        tasks,
        custom: vec![],
        sender_type: None,
        confidence: Some(0.5),
        importance_score: Some(0.5),
        decision,
        reason_codes: vec![],
        categories: None,
    }
}

struct Fixed(&'static str, f32);

impl DecisionBackend for Fixed {
    fn model_version(&self) -> &str {
        self.0
    }

    fn fixed_pass(
        &mut self,
        registry: &TaskRegistry,
        states: &[&str],
    ) -> Result<Vec<TaskScores>, BackendError> {
        let map: BTreeMap<String, BTreeMap<String, f32>> = registry
            .tasks()
            .iter()
            .map(|t| {
                let labels = t
                    .labels
                    .iter()
                    .map(|l| (l.name.to_string(), self.1))
                    .collect();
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
        Ok(vec![self.1; labels.len()])
    }
}

fn pool(model: &'static str, score: f32) -> ModelPool {
    ModelPool::start(
        PoolConfig {
            workers: 1,
            max_batch: 4,
            max_wait: Duration::from_millis(1),
            queue_capacity: 64,
        },
        move |_| Ok(Box::new(Fixed(model, score)) as Box<dyn DecisionBackend>),
    )
    .expect("pool starts")
}
