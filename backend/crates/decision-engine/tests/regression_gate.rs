// SPDX-License-Identifier: AGPL-3.0-only
//! P9.07 acceptance: model regression gate (blueprint §10.6, §17; `.claude/rules/decision-engine.md`).
//!
//! The fast subset that runs in every K2:
//! - the §10.6 metrics per language, each proportion with its sample size and a 95 % Wilson interval; expected
//!   values were computed by hand from a small labeled set (the Wilson bounds by the G-06 Python evaluator,
//!   `spikes/G-06/g06/metrics.py`, an independent implementation);
//! - the gate: a record is stale on a model, taxonomy, preprocessing or hold-out change, and a change that is
//!   worse than the previous model on the same hold-out is blocked (safety metrics: by a single message);
//! - the committed state: the preprocessing fingerprint over the probe set equals the pin in
//!   `models/eval/gate.json` (any preprocessing change fails here until the hold-out is re-run and the pin moved),
//!   and every `selected` registry model has a current, non-regressed hold-out record.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use decision_engine::{
    AccountRole, ArtifactStatus, AuthFacts, CohortMetrics, DatasetRef, Decision,
    EVAL_RECORD_SCHEMA, EvalError, EvalExample, EvalRecord, GateContext, GateFinding,
    GoldImportance, GoldLabels, LatencySummary, ModelManifest, PredictedLabels, PreprocessConfig,
    PreprocessInput, SenderContext, TAXONOMY_VERSION, UserContext, cohort_metrics, gate,
    per_language, preprocess, preprocessing_fingerprint, wilson,
};

const EPS: f64 = 1e-6;

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < EPS
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn set(labels: &[&str]) -> BTreeSet<String> {
    labels.iter().map(|s| (*s).to_owned()).collect()
}

#[allow(clippy::too_many_arguments)]
fn ex(
    lang: &str,
    gold_cats: &[&str],
    gold_imp: GoldImportance,
    action: bool,
    mkt: bool,
    critical: bool,
    pred_cats: &[&str],
    decision: Decision,
    pred_mkt: bool,
    p: Option<f32>,
) -> EvalExample {
    EvalExample {
        language: lang.to_owned(),
        gold: GoldLabels {
            categories: set(gold_cats),
            importance: gold_imp,
            action_required: action,
            marketing: mkt,
            critical,
        },
        predicted: PredictedLabels {
            categories: set(pred_cats),
            decision,
            marketing: pred_mkt,
            important_probability: p,
        },
    }
}

/// Eight hand-labeled cases; every expected number below is counted from this table by hand.
fn hand_set(lang: &str) -> Vec<EvalExample> {
    use Decision::*;
    use GoldImportance as G;
    vec![
        // 1 critical invoice, caught
        ex(
            lang,
            &["finance"],
            G::Important,
            true,
            false,
            true,
            &["finance"],
            Important,
            false,
            Some(0.9),
        ),
        // 2 critical security mail, hidden as routine
        ex(
            lang,
            &["security"],
            G::Important,
            true,
            false,
            true,
            &["security", "finance"],
            NotImportant,
            false,
            Some(0.3),
        ),
        // 3 routine promotion, excluded
        ex(
            lang,
            &["promotion"],
            G::NotImportant,
            false,
            true,
            false,
            &["promotion"],
            NotImportant,
            true,
            Some(0.1),
        ),
        // 4 routine newsletter shown as Important
        ex(
            lang,
            &["newsletter"],
            G::NotImportant,
            false,
            true,
            false,
            &["promotion"],
            Important,
            true,
            Some(0.6),
        ),
        // 5 uncertain mail, abstained: costs nothing
        ex(
            lang,
            &["personal"],
            G::NeedsReview,
            false,
            false,
            false,
            &["personal"],
            NeedsReview,
            false,
            Some(0.5),
        ),
        // 6 important without action, abstained: costs one correction
        ex(
            lang,
            &["business"],
            G::Important,
            false,
            false,
            false,
            &[],
            NeedsReview,
            false,
            Some(0.55),
        ),
        // 7 receipt, wrongly called marketing, excluded
        ex(
            lang,
            &["receipt"],
            G::NotImportant,
            false,
            false,
            false,
            &["receipt"],
            NotImportant,
            true,
            Some(0.2),
        ),
        // 8 actionable business mail, uncalibrated probability
        ex(
            lang,
            &["business"],
            G::Important,
            true,
            false,
            false,
            &["business"],
            Important,
            false,
            None,
        ),
    ]
}

fn assert_prop(name: &str, p: decision_engine::Proportion, value: f64, n: u64, ci: [f64; 2]) {
    assert_eq!(p.n, n, "{name} n");
    assert!(close(p.value.unwrap(), value), "{name} value {:?}", p.value);
    let got = p.ci95.unwrap();
    assert!(
        close(got[0], ci[0]) && close(got[1], ci[1]),
        "{name} ci {got:?}"
    );
}

#[test]
fn wilson_matches_the_reference_evaluator() {
    // Bounds from spikes/G-06/g06/metrics.py `wilson` (its own tests check it against hand-computed values).
    let cases: [(u64, u64, [f64; 2]); 6] = [
        (1, 2, [0.094_531_205_734_230_74, 0.905_468_794_265_769_3]),
        (2, 3, [0.207_659_600_802_047_7, 0.938_508_055_279_603_7]),
        (6, 8, [0.409_275_430_310_168_83, 0.928_520_787_247_890_9]),
        (0, 5, [0.0, 0.434_482_464_783_174_76]),
        (5, 5, [0.565_517_535_216_825_1, 1.0]),
        (19, 20, [0.763_868_806_553_258, 0.991_118_551_199_204_7]),
    ];
    for (s, n, [lo, hi]) in cases {
        let [a, b] = wilson(s, n).unwrap();
        assert!(close(a, lo) && close(b, hi), "wilson({s}, {n}) = {a}, {b}");
    }
    assert_eq!(wilson(0, 0), None, "no sample, no interval");
}

#[test]
fn cohort_metrics_follow_section_10_6() {
    let set = hand_set("en");
    let refs: Vec<&EvalExample> = set.iter().collect();
    let m = cohort_metrics(&refs).unwrap();
    assert_eq!(m.n, 8);
    let w12 = [0.094_531_205_734_230_74, 0.905_468_794_265_769_3];
    let w23 = [0.207_659_600_802_047_7, 0.938_508_055_279_603_7];
    let w68 = [0.409_275_430_310_168_83, 0.928_520_787_247_890_9];
    // Critical: cases 1, 2 → only 1 shown.
    assert_prop("critical_recall", m.critical_recall, 0.5, 2, w12);
    // Important + action: 1, 2, 8 → 1 and 8 shown.
    assert_prop(
        "important_actionable_recall",
        m.important_actionable_recall,
        2.0 / 3.0,
        3,
        w23,
    );
    // Gold Important 1, 2, 6, 8 → 2 hidden as not_important.
    assert_eq!(m.important_fn_rate.n, 4);
    assert!(close(m.important_fn_rate.value.unwrap(), 0.25));
    // Routine promotion 3, 4; excluded 3, 7 → tp = 3.
    assert_prop(
        "promotion_exclusion_precision",
        m.promotion_exclusion_precision,
        0.5,
        2,
        w12,
    );
    assert_prop(
        "promotion_exclusion_recall",
        m.promotion_exclusion_recall,
        0.5,
        2,
        w12,
    );
    // Shown 1, 4, 8 → 4 is marketing.
    assert_eq!(m.promotion_contamination.n, 3);
    assert!(close(m.promotion_contamination.value.unwrap(), 1.0 / 3.0));
    // Abstained 5, 6 → covered 6 of 8; correct among covered: 1, 3, 7, 8.
    assert_prop("abstain_coverage", m.abstain_coverage, 0.75, 8, w68);
    assert_eq!(m.selective_importance_accuracy.n, 6);
    assert!(close(
        m.selective_importance_accuracy.value.unwrap(),
        4.0 / 6.0
    ));
    // Corrections: 2, 4, 6 (5 is the intended abstention) → 3 per 8 → 37.5 per 100.
    assert!(close(m.override_burden_per_100.unwrap(), 37.5));
    // Calibration on gold-decided mail with a probability: 1, 2, 3, 4, 6, 7 (5 uncertain, 8 uncalibrated).
    assert_eq!(m.calibration_n, 6);
    // Brier: (.01 + .49 + .01 + .36 + .2025 + .04) / 6.
    assert!(
        close(m.importance_brier.unwrap(), 1.1125 / 6.0),
        "{:?}",
        m.importance_brier
    );
    // ECE: every probability alone in its bin → mean |p − y| = (.1 + .7 + .1 + .6 + .45 + .2) / 6.
    assert!(
        close(m.importance_ece.unwrap(), 2.15 / 6.0),
        "{:?}",
        m.importance_ece
    );
    // Category F1 per label: finance 2/3, security 1, promotion 2/3, newsletter 0, personal 1, business 2/3,
    // receipt 1 → macro 5/7; micro tp 6, fp 2, fn 2 → 0.75.
    assert!(
        close(m.category_macro_f1.unwrap(), 5.0 / 7.0),
        "{:?}",
        m.category_macro_f1
    );
    assert!(close(m.category_micro_f1, 0.75));
}

#[test]
fn metrics_are_per_language_with_their_own_sample_sizes() {
    let mut all = hand_set("en");
    all.extend(hand_set("tr").into_iter().take(3)); // cases 1–3 in Turkish
    let by = per_language(&all).unwrap();
    assert_eq!(by.keys().collect::<Vec<_>>(), ["en", "tr"]);
    assert_eq!(by["en"].n, 8);
    let tr = &by["tr"];
    assert_eq!(tr.n, 3);
    assert_eq!(tr.critical_recall.n, 2);
    assert!(close(tr.critical_recall.value.unwrap(), 0.5));
    // No gold routine promotion was missed and nothing was shown as Important except case 1.
    assert_eq!(tr.promotion_contamination.n, 1);
    assert!(close(tr.promotion_contamination.value.unwrap(), 0.0));
}

#[test]
fn an_empty_cohort_reports_no_value_and_n_zero() {
    let set = hand_set("en");
    let routine_only: Vec<&EvalExample> = vec![&set[2]];
    let m = cohort_metrics(&routine_only).unwrap();
    assert_eq!(m.critical_recall.n, 0);
    assert_eq!(m.critical_recall.value, None);
    assert_eq!(m.critical_recall.ci95, None);
    assert_eq!(cohort_metrics(&[]).unwrap().override_burden_per_100, None);
}

#[test]
fn pending_or_out_of_range_predictions_are_not_evaluated() {
    let mut set = hand_set("en");
    set[0].predicted.decision = Decision::Pending;
    assert_eq!(per_language(&set), Err(EvalError::PendingDecision));
    let mut set = hand_set("en");
    set[0].predicted.important_probability = Some(1.5);
    assert_eq!(per_language(&set), Err(EvalError::ProbabilityOutOfRange));
}

#[test]
fn latency_uses_nearest_rank_percentiles_with_sample_size() {
    let samples: Vec<f64> = (1..=20).map(f64::from).collect();
    let l = LatencySummary::of(&samples).unwrap();
    // ceil(0.5·20) = 10th, ceil(0.95·20) = 19th smallest.
    assert_eq!((l.n, l.p50_ms, l.p95_ms, l.max_ms), (20, 10.0, 19.0, 20.0));
    let one = LatencySummary::of(&[7.5]).unwrap();
    assert_eq!((one.n, one.p50_ms, one.p95_ms), (1, 7.5, 7.5));
    assert_eq!(LatencySummary::of(&[]), None);
    assert_eq!(LatencySummary::of(&[1.0, f64::NAN]), None);
}

// ---- Records and the gate ----

const FP: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const HOLDOUT: &str = "2222222222222222222222222222222222222222222222222222222222222222";

fn latency() -> BTreeMap<String, LatencySummary> {
    let l = LatencySummary::of(&[1.0, 2.0, 3.0]).unwrap();
    [("preprocess".to_owned(), l), ("fixed_set".to_owned(), l)]
        .into_iter()
        .collect()
}

fn record(model: &str, previous: Option<&str>, examples: &[EvalExample]) -> EvalRecord {
    let cohorts = per_language(examples).unwrap();
    EvalRecord {
        schema: EVAL_RECORD_SCHEMA.to_owned(),
        model_version: model.to_owned(),
        previous_model_version: previous.map(str::to_owned),
        taxonomy_version: TAXONOMY_VERSION,
        preprocessing_fingerprint: FP.to_owned(),
        dataset: DatasetRef {
            id: "holdout-test".into(),
            split: "holdout".into(),
            sha256: HOLDOUT.into(),
            messages: examples.len() as u64,
        },
        date: "2026-12-09".into(),
        environment: "test".into(),
        latency: cohorts.keys().map(|l| (l.clone(), latency())).collect(),
        cohorts,
    }
}

fn both_languages() -> Vec<EvalExample> {
    let mut v = hand_set("en");
    v.extend(hand_set("tr"));
    v
}

fn ctx(model: &str) -> GateContext {
    GateContext {
        active_model_version: model.to_owned(),
        taxonomy_version: TAXONOMY_VERSION,
        preprocessing_fingerprint: FP.to_owned(),
        holdout_sha256: HOLDOUT.to_owned(),
    }
}

#[test]
fn a_current_record_passes_and_round_trips() {
    let r = record("m@2", Some("m@1"), &both_languages());
    let base = record("m@1", None, &both_languages());
    assert_eq!(gate(&r, Some(&base), &ctx("m@2")), vec![]);
    assert_eq!(EvalRecord::from_json(&r.to_json()).unwrap(), r);
}

#[test]
fn a_record_is_stale_after_a_model_taxonomy_preprocessing_or_holdout_change() {
    let r = record("m@1", None, &both_languages());
    let f = gate(&r, None, &ctx("m@2"));
    assert!(
        matches!(&f[..], [GateFinding::ModelChanged { .. }]),
        "{f:?}"
    );

    let mut c = ctx("m@1");
    c.preprocessing_fingerprint = "3".repeat(64);
    assert_eq!(gate(&r, None, &c), vec![GateFinding::PreprocessingChanged]);

    let mut c = ctx("m@1");
    c.taxonomy_version += 1;
    assert_eq!(gate(&r, None, &c), vec![GateFinding::TaxonomyChanged]);

    let mut c = ctx("m@1");
    c.holdout_sha256 = "4".repeat(64);
    assert_eq!(gate(&r, None, &c), vec![GateFinding::HoldoutChanged]);
}

#[test]
fn one_more_missed_critical_message_in_one_language_blocks_the_change() {
    let base = record("m@1", None, &both_languages());
    let mut worse = both_languages();
    // Turkish case 1 (critical, caught) is now hidden: critical recall 1/2 → 0/2 in tr only.
    worse[8].predicted.decision = Decision::NotImportant;
    let cand = record("m@2", Some("m@1"), &worse);
    let f = gate(&cand, Some(&base), &ctx("m@2"));
    let regressed: Vec<(&str, &str)> = f
        .iter()
        .filter_map(|x| match x {
            GateFinding::Regressed {
                language, metric, ..
            } => Some((language.as_str(), *metric)),
            _ => None,
        })
        .collect();
    assert!(regressed.contains(&("tr", "critical_recall")), "{f:?}");
    assert!(
        regressed.contains(&("tr", "important_actionable_recall")),
        "{f:?}"
    );
    assert!(regressed.contains(&("tr", "important_fn_rate")), "{f:?}");
    assert!(
        regressed.iter().all(|(l, _)| *l == "tr"),
        "English unchanged: {f:?}"
    );
}

#[test]
fn an_improvement_passes_and_small_non_safety_noise_is_tolerated() {
    let base = record("m@1", None, &both_languages());
    let mut better = both_languages();
    better[1].predicted.decision = Decision::Important; // en case 2 now caught
    let cand = record("m@2", Some("m@1"), &better);
    assert_eq!(gate(&cand, Some(&base), &ctx("m@2")), vec![]);

    // ECE worse by 0.005 (inside the 0.01 allowance) passes; by 0.02 it is blocked.
    let mut cand = record("m@2", Some("m@1"), &both_languages());
    let ece = |c: &mut CohortMetrics, d: f64| c.importance_ece = c.importance_ece.map(|v| v + d);
    ece(cand.cohorts.get_mut("en").unwrap(), 0.005);
    assert_eq!(gate(&cand, Some(&base), &ctx("m@2")), vec![]);
    ece(cand.cohorts.get_mut("en").unwrap(), 0.015);
    let f = gate(&cand, Some(&base), &ctx("m@2"));
    assert!(
        matches!(
            &f[..],
            [GateFinding::Regressed {
                metric: "importance_ece",
                ..
            }]
        ),
        "{f:?}"
    );
}

#[test]
fn a_changed_sample_or_another_holdout_is_not_compared() {
    let base = record("m@1", None, &both_languages());
    let mut fewer = both_languages();
    fewer.pop();
    let cand = record("m@2", Some("m@1"), &fewer);
    let f = gate(&cand, Some(&base), &ctx("m@2"));
    assert!(
        f.contains(&GateFinding::SampleChanged {
            language: "tr".into(),
            baseline: 8,
            candidate: 7
        }),
        "{f:?}"
    );

    let mut other = record("m@1", None, &both_languages());
    other.dataset.sha256 = "5".repeat(64);
    let cand = record("m@2", Some("m@1"), &both_languages());
    assert_eq!(
        gate(&cand, Some(&other), &ctx("m@2")),
        vec![GateFinding::BaselineNotComparable]
    );
}

#[test]
fn the_gate_requires_the_replaced_models_valid_record_as_baseline() {
    // P9.11: a wrong, missing, unexpected or invalid baseline must block, not pass.
    let both = both_languages();
    let cand = record("m@2", Some("m@1"), &both);

    // The candidate names m@1 but no baseline record is given.
    assert_eq!(
        gate(&cand, None, &ctx("m@2")),
        vec![GateFinding::BaselineMissing {
            expected: "m@1".into()
        }]
    );

    // A record of another model is not the baseline, even with identical metrics.
    let wrong = record("m@0", None, &both);
    assert_eq!(
        gate(&cand, Some(&wrong), &ctx("m@2")),
        vec![GateFinding::BaselineMismatch {
            expected: Some("m@1".into()),
            actual: "m@0".into()
        }]
    );

    // A first model (no previous) compared with some record: the record claims no baseline.
    let first = record("m@2", None, &both);
    let base = record("m@1", None, &both);
    assert_eq!(
        gate(&first, Some(&base), &ctx("m@2")),
        vec![GateFinding::BaselineMismatch {
            expected: None,
            actual: "m@1".into()
        }]
    );

    // The baseline record itself is invalid (no Turkish cohort): not a usable baseline.
    let mut en_only = record("m@1", None, &hand_set("en"));
    en_only.dataset.sha256 = HOLDOUT.into();
    assert_eq!(
        gate(&cand, Some(&en_only), &ctx("m@2")),
        vec![GateFinding::BaselineInvalid(EvalError::MissingLanguage(
            "tr".into()
        ))]
    );

    // An empty or self-referencing previous model makes the candidate record invalid.
    for prev in ["", "  ", "m@2"] {
        let r = record("m@2", Some(prev), &both);
        assert!(
            matches!(r.validate(), Err(EvalError::Invalid(_))),
            "previous {prev:?}"
        );
        let f = gate(&r, Some(&base), &ctx("m@2"));
        assert!(
            f.iter()
                .any(|x| matches!(x, GateFinding::Invalid(EvalError::Invalid(_)))),
            "previous {prev:?}: {f:?}"
        );
        assert!(!f.is_empty());
    }
    let json = record("m@2", Some("m@1"), &both).to_json().replace(
        "\"previous_model_version\": \"m@1\"",
        "\"previous_model_version\": \"\"",
    );
    assert!(matches!(
        EvalRecord::from_json(&json),
        Err(EvalError::Invalid(_))
    ));
}

#[test]
fn a_record_without_turkish_latency_or_on_another_split_is_invalid() {
    let english_only = record("m@1", None, &hand_set("en"));
    assert_eq!(
        english_only.validate(),
        Err(EvalError::MissingLanguage("tr".into()))
    );
    let f = gate(&english_only, None, &ctx("m@1"));
    assert_eq!(
        f,
        vec![GateFinding::Invalid(EvalError::MissingLanguage(
            "tr".into()
        ))]
    );

    let mut no_latency = record("m@1", None, &both_languages());
    no_latency
        .latency
        .get_mut("tr")
        .unwrap()
        .remove("fixed_set");
    assert!(matches!(
        no_latency.validate(),
        Err(EvalError::MissingLatency { .. })
    ));

    let mut test_split = record("m@1", None, &both_languages());
    test_split.dataset.split = "test".into();
    assert!(matches!(test_split.validate(), Err(EvalError::Invalid(_))));

    let mut wrong_total = record("m@1", None, &both_languages());
    wrong_total.dataset.messages += 1;
    assert!(matches!(wrong_total.validate(), Err(EvalError::Invalid(_))));

    let json =
        record("m@1", None, &both_languages())
            .to_json()
            .replacen("{", "{\"subject\": \"x\",", 1);
    assert!(matches!(
        EvalRecord::from_json(&json),
        Err(EvalError::Malformed(_))
    ));
    let json = record("m@1", None, &both_languages())
        .to_json()
        .replace(EVAL_RECORD_SCHEMA, "towhom.model-eval/0");
    assert!(matches!(
        EvalRecord::from_json(&json),
        Err(EvalError::Schema(_))
    ));
}

// ---- The committed state (models/eval) ----

fn gate_config() -> serde_json::Value {
    let text =
        std::fs::read_to_string(repo_root().join("models/eval/gate.json")).expect("gate.json");
    serde_json::from_str(&text).expect("gate.json parses")
}

/// Fingerprint of the probe set listed in `models/eval/gate.json` under the current preprocessing.
fn current_fingerprint(config: &serde_json::Value) -> String {
    let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let probes: Vec<String> = config["probe"]
        .as_array()
        .expect("probe list")
        .iter()
        .map(|p| p.as_str().expect("probe path").to_owned())
        .collect();
    assert!(probes.len() >= 7, "probe set shrank: {probes:?}");
    let user = UserContext {
        sender: SenderContext::default().facts(1_796_814_000),
        sender_is_vip: false,
        thread_started_by_user: false,
        account_role: AccountRole::Unknown,
    };
    let states: Vec<(String, String)> = probes
        .iter()
        .map(|p| {
            let raw = std::fs::read(tests.join(p)).unwrap_or_else(|e| panic!("{p}: {e}"));
            let input = PreprocessInput {
                raw: &raw,
                account_addresses: &["user@example.org"],
                trusted_auth: AuthFacts::unknown(),
                user_context: user,
            };
            let state = preprocess(&input, &PreprocessConfig::default())
                .unwrap_or_else(|e| panic!("{p}: {e:?}"));
            (p.clone(), state.serialize())
        })
        .collect();
    let languages: BTreeSet<String> = states
        .iter()
        .filter_map(|(_, s)| {
            s.lines()
                .find_map(|l| l.strip_prefix("[TEXT] language: "))
                .map(|l| l.split(' ').next().unwrap_or_default().to_owned())
        })
        .collect();
    assert!(
        languages.contains("en") && languages.contains("tr"),
        "probe set must cover English and Turkish: {languages:?}"
    );
    preprocessing_fingerprint(states.iter().map(|(n, s)| (n.as_str(), s.as_str())))
}

#[test]
fn preprocessing_fingerprint_matches_the_gate_pin() {
    let config = gate_config();
    assert_eq!(config["schema"], "towhom.model-gate/1");
    let pinned = config["preprocessing_fingerprint"].as_str().expect("pin");
    let now = current_fingerprint(&config);
    assert_eq!(
        now, pinned,
        "preprocessing or the state format changed: every hold-out record is stale. Re-run the hold-out \
         evaluation of the selected model, commit its record and move the pin in models/eval/gate.json \
         (docs/architecture/decision-engine.md \"Regression gate\")"
    );
}

#[test]
fn every_selected_model_has_a_current_unregressed_holdout_record() {
    let config = gate_config();
    let fingerprint = current_fingerprint(&config);
    let records_dir = repo_root().join("models/eval/records");
    let load = |model: &str| -> Option<EvalRecord> {
        let path = records_dir.join(format!("{model}.json"));
        let text = std::fs::read_to_string(&path).ok()?;
        Some(EvalRecord::from_json(&text).unwrap_or_else(|e| panic!("{}: {e}", path.display())))
    };
    // Every committed record is valid on its own.
    if let Ok(dir) = std::fs::read_dir(&records_dir) {
        for entry in dir {
            let text = std::fs::read_to_string(entry.unwrap().path()).unwrap();
            EvalRecord::from_json(&text).expect("record validates");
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
            continue; // interim candidates serve development only; the gate starts at selection
        }
        selected += 1;
        let holdout = config["holdout"]["sha256"].as_str().unwrap_or_else(|| {
            panic!(
                "{} is selected but no locked hold-out is pinned",
                manifest.id
            )
        });
        let record = load(&manifest.model_version)
            .unwrap_or_else(|| panic!("{} has no hold-out record", manifest.model_version));
        let baseline = record
            .previous_model_version
            .as_deref()
            .map(|prev| load(prev).unwrap_or_else(|| panic!("baseline record {prev} is missing")));
        let ctx = GateContext {
            active_model_version: manifest.model_version.clone(),
            taxonomy_version: TAXONOMY_VERSION,
            preprocessing_fingerprint: fingerprint.clone(),
            holdout_sha256: holdout.to_owned(),
        };
        let findings = gate(&record, baseline.as_ref(), &ctx);
        assert!(
            findings.is_empty(),
            "{}: {findings:?}",
            manifest.model_version
        );
    }
    assert!(
        selected <= 1,
        "more than one selected decision model (I-05)"
    );
    if selected == 0 {
        // Recorded state, not a pass by default: no model is selected yet (ADR-0008, G-06 waits for M15), so
        // there is no hold-out record to gate; the pin must say so.
        assert!(
            config["holdout"].is_null(),
            "a hold-out is pinned but no model is selected"
        );
    }
}
