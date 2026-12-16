// SPDX-License-Identifier: AGPL-3.0-only
//! P9.04 acceptance, calibration half (docs/architecture/decision-engine.md "Calibration and commit";
//! docs/product/smart-boxes.md "Importance policy"). Expected values come from the policy, worked by hand:
//!
//! * calibrated thresholds map a score to `important`, `not_important` or `needs_review`; a model that has not
//!   run is `pending` and visible; a score is not a probability until a record for that exact model calibrates it,
//!   so uncalibrated output is always `needs_review`, never a guessed threshold;
//! * uncertainty only grows: truncated text and the model's own `needs_review` answer push toward review, never
//!   toward `not_important`;
//! * the per-user shift moves only the Important cut-off, grows with consistent corrections, starts at zero and
//!   never exceeds the record's bound;
//! * Platt fitting recovers known parameters; ECE and Brier match hand-computed values;
//! * a malformed or mismatched record is refused.
//!
//! Band values below (0.7 / 0.3 / 0.1 / 0.1 / 0.8) are test fixtures, not measured thresholds.

use std::collections::BTreeMap;

use decision_engine::{
    CALIBRATION_SCHEMA, CalibratedResult, Calibration, CalibrationError, CalibrationInput,
    Calibrator, Classification, ClassificationStatus, Decision, Platt, ServingError, TaskRegistry,
    TaskScores, UserCorrections, brier, expected_calibration_error,
};
use serde_json::{Value, json};

const MODEL: &str = "decision-test-v1";

fn registry() -> TaskRegistry {
    TaskRegistry::taxonomy_v1()
}

/// A record with identity maps for every label (so calibrated = raw) and the fixture band.
fn record_json() -> Value {
    let mut maps = serde_json::Map::new();
    for t in registry().tasks() {
        for l in t.labels {
            maps.insert(
                format!("{}.{}", t.name, l.name),
                json!({"a": 1.0, "b": 0.0}),
            );
        }
    }
    maps.insert("custom".into(), json!({"a": 1.0, "b": 0.0}));
    json!({
        "schema": CALIBRATION_SCHEMA,
        "model_version": MODEL,
        "taxonomy_version": 1,
        "dataset": "synthetic-calibration-fixture@1",
        "sample_size": 1000,
        "maps": maps,
        "importance": {
            "important_at": 0.7,
            "not_important_below": 0.3,
            "max_user_shift": 0.1,
            "truncation_margin": 0.1,
            "reason_at": 0.8
        }
    })
}

fn record(v: &Value) -> Result<Calibration, CalibrationError> {
    Calibration::from_json(&v.to_string(), &registry())
}

fn calibrator() -> Calibrator {
    Calibrator::new(registry(), record(&record_json()).expect("record")).expect("calibrator")
}

/// Raw output: every label 0.05, then the given `task.label` scores.
fn raw(set: &[(&str, f32)]) -> Classification {
    let mut m: BTreeMap<String, BTreeMap<String, f32>> = BTreeMap::new();
    for t in registry().tasks() {
        let labels = t.labels.iter().map(|l| (l.name.to_owned(), 0.05)).collect();
        m.insert(t.name.to_owned(), labels);
    }
    for (k, s) in set {
        let (t, l) = k.split_once('.').expect("task.label");
        *m.get_mut(t).expect("task").get_mut(l).expect("label") = *s;
    }
    Classification {
        model_version: MODEL.into(),
        taxonomy_version: 1,
        message_revision: 7,
        fixed: TaskScores::new(m),
        custom: vec![0.4],
    }
}

fn importance(important: f32, not_important: f32, needs_review: f32) -> Classification {
    raw(&[
        ("importance.important", important),
        ("importance.not_important", not_important),
        ("importance.needs_review", needs_review),
    ])
}

fn decide(c: &Calibrator, r: &Classification, input: CalibrationInput) -> CalibratedResult {
    c.calibrate(r, input)
}

#[test]
fn calibrated_cutoffs_map_scores_to_the_three_decisions() {
    let c = calibrator();
    let none = CalibrationInput::default();

    let hi = decide(&c, &importance(0.85, 0.10, 0.05), none);
    assert_eq!(hi.decision, Decision::Important);
    assert_eq!(hi.status, ClassificationStatus::Classified);
    assert!(hi.calibrated);
    assert!((hi.confidence.expect("confidence") - 0.85).abs() < 1e-4);
    assert!((hi.importance_score.expect("score") - 0.85).abs() < 1e-4);
    assert_eq!(
        (
            hi.model_version.as_str(),
            hi.taxonomy_version,
            hi.message_revision
        ),
        (MODEL, 1, 7)
    );

    // Exactly at the cut-off is important; just under is review.
    assert_eq!(
        decide(&c, &importance(0.70, 0.2, 0.1), none).decision,
        Decision::Important
    );
    assert_eq!(
        decide(&c, &importance(0.69, 0.2, 0.1), none).decision,
        Decision::NeedsReview
    );
    assert_eq!(
        decide(&c, &importance(0.50, 0.3, 0.2), none).decision,
        Decision::NeedsReview
    );

    let lo = decide(&c, &importance(0.10, 0.85, 0.05), none);
    assert_eq!(lo.decision, Decision::NotImportant);
    assert!((lo.confidence.expect("confidence") - 0.85).abs() < 1e-4);
    // At the floor is not below it.
    assert_eq!(
        decide(&c, &importance(0.30, 0.6, 0.1), none).decision,
        Decision::NeedsReview
    );
}

#[test]
fn the_models_own_needs_review_answer_is_never_turned_into_not_important() {
    let c = calibrator();
    let r = decide(
        &c,
        &importance(0.10, 0.20, 0.70),
        CalibrationInput::default(),
    );
    assert_eq!(r.decision, Decision::NeedsReview);
}

#[test]
fn truncated_text_widens_review_and_never_adds_certainty() {
    let c = calibrator();
    let truncated = CalibrationInput {
        truncated: true,
        ..Default::default()
    };
    // 0.25 is below the 0.3 floor, but truncation lowers the floor to 0.2.
    assert_eq!(
        decide(
            &c,
            &importance(0.25, 0.7, 0.05),
            CalibrationInput::default()
        )
        .decision,
        Decision::NotImportant
    );
    assert_eq!(
        decide(&c, &importance(0.25, 0.7, 0.05), truncated).decision,
        Decision::NeedsReview
    );
    assert_eq!(
        decide(&c, &importance(0.15, 0.8, 0.05), truncated).decision,
        Decision::NotImportant
    );
    // Important stays important: truncation never removes attention.
    assert_eq!(
        decide(&c, &importance(0.9, 0.05, 0.05), truncated).decision,
        Decision::Important
    );
}

#[test]
fn per_user_shift_is_zero_at_cold_start_grows_with_corrections_and_stays_bounded() {
    let none = UserCorrections::default();
    assert_eq!(none.shift(0.1), 0.0);
    // max · (10 − 0) / (10 + 0 + 10) = 0.05.
    let ten_down = UserCorrections {
        marked_important: 0,
        marked_not_important: 10,
    };
    assert!((ten_down.shift(0.1) - 0.05).abs() < 1e-6);
    // −0.1 · 30 / 40 = −0.075.
    let thirty_up = UserCorrections {
        marked_important: 30,
        marked_not_important: 0,
    };
    assert!((thirty_up.shift(0.1) + 0.075).abs() < 1e-6);
    // Balanced corrections cancel; a flood never passes the bound.
    let balanced = UserCorrections {
        marked_important: 40,
        marked_not_important: 40,
    };
    assert_eq!(balanced.shift(0.1), 0.0);
    let flood = UserCorrections {
        marked_important: 0,
        marked_not_important: u32::MAX,
    };
    assert!(flood.shift(0.1) <= 0.1 && flood.shift(0.1) > 0.099);

    let c = calibrator();
    assert_eq!(c.important_cutoff(none), Some(0.7));
    assert!((c.important_cutoff(ten_down).expect("cut") - 0.75).abs() < 1e-6);
    assert!((c.important_cutoff(thirty_up).expect("cut") - 0.625).abs() < 1e-6);

    let at = |imp: f32, corr: UserCorrections| {
        decide(
            &c,
            &importance(imp, 1.0 - imp - 0.05, 0.05),
            CalibrationInput {
                truncated: false,
                corrections: corr,
            },
        )
        .decision
    };
    assert_eq!(at(0.72, none), Decision::Important);
    assert_eq!(at(0.72, ten_down), Decision::NeedsReview);
    assert_eq!(at(0.65, none), Decision::NeedsReview);
    assert_eq!(at(0.65, thirty_up), Decision::Important);
    // The shift moves only the Important cut-off: the not-important floor never rises, so a flood of
    // "not important" corrections sends mid scores to review, never out of sight.
    assert_eq!(at(0.35, flood), Decision::NeedsReview);
    assert_eq!(at(0.31, flood), Decision::NeedsReview);
}

#[test]
fn the_important_cutoff_never_drops_below_the_not_important_floor() {
    let mut v = record_json();
    v["importance"]["important_at"] = json!(0.35);
    v["importance"]["max_user_shift"] = json!(0.25);
    let c = Calibrator::new(registry(), record(&v).expect("record")).expect("calibrator");
    let flood_up = UserCorrections {
        marked_important: u32::MAX,
        marked_not_important: 0,
    };
    assert!((c.important_cutoff(flood_up).expect("cut") - 0.3).abs() < 1e-6);
}

#[test]
fn uncalibrated_or_mismatched_records_never_decide_beyond_review() {
    let raw_scores = importance(0.99, 0.005, 0.005);
    let cold = Calibrator::uncalibrated(registry());
    let r = cold.calibrate(&raw_scores, CalibrationInput::default());
    assert_eq!(r.decision, Decision::NeedsReview);
    assert!(!r.calibrated);
    assert_eq!(r.confidence, None);
    assert_eq!(r.importance_score, None);
    assert!(r.reason_codes.is_empty());
    assert_eq!(r.task_outputs_json()["calibrated"], json!(false));
    let low = cold.calibrate(&importance(0.001, 0.99, 0.009), CalibrationInput::default());
    assert_eq!(
        low.decision,
        Decision::NeedsReview,
        "no threshold is guessed either way"
    );

    // A record measured for another model is not applied.
    let mut other = raw_scores.clone();
    other.model_version = "decision-test-v2".into();
    let r = calibrator().calibrate(&other, CalibrationInput::default());
    assert_eq!(r.decision, Decision::NeedsReview);
    assert!(!r.calibrated);
    assert_eq!(r.model_version, "decision-test-v2");
}

#[test]
fn platt_maps_are_applied_per_label_and_to_custom_labels() {
    // p = s^a / (s^a + (1 − s)^a) when b = 0: 0.6 with a = 2 → 0.36 / 0.52 = 0.6923.
    assert!((Platt { a: 2.0, b: 0.0 }.apply(0.6) - 0.692_307_7).abs() < 1e-5);
    // b shifts the logit: s = 0.5, a = 1, b = ln 3 → 0.75.
    assert!(
        (Platt {
            a: 1.0,
            b: 3f64.ln()
        }
        .apply(0.5)
            - 0.75)
            .abs()
            < 1e-5
    );
    assert!((Platt::IDENTITY.apply(0.42) - 0.42).abs() < 1e-5);

    let mut v = record_json();
    v["maps"]["importance.important"] = json!({"a": 2.0, "b": 0.0});
    v["maps"]["custom"] = json!({"a": 1.0, "b": 3f64.ln()});
    let c = Calibrator::new(registry(), record(&v).expect("record")).expect("calibrator");
    let mut r = importance(0.6, 0.3, 0.1);
    r.custom = vec![0.5];
    let out = c.calibrate(&r, CalibrationInput::default());
    // Raw 0.6 is below 0.7; calibrated 0.6923 is still below — review.
    assert!((out.importance_score.expect("score") - 0.692_307_7).abs() < 1e-5);
    assert_eq!(out.decision, Decision::NeedsReview);
    assert!((out.custom[0] - 0.75).abs() < 1e-5);
    let mut r = importance(0.62, 0.3, 0.08);
    r.custom = vec![];
    // 0.62² / (0.62² + 0.38²) = 0.3844 / 0.5288 = 0.7269 ≥ 0.7.
    assert_eq!(
        c.calibrate(&r, CalibrationInput::default()).decision,
        Decision::Important
    );
}

#[test]
fn reason_codes_come_only_from_confident_task_outputs_and_not_for_routine_mail() {
    let c = calibrator();
    let r = raw(&[
        ("importance.important", 0.9),
        ("importance.not_important", 0.05),
        ("security_event.yes", 0.95),
        ("action_required.yes", 0.85),
        ("deadline_present.yes", 0.79),
        ("urgency.high", 0.5),
        ("sender_type.automated", 0.9),
    ]);
    let out = c.calibrate(&r, CalibrationInput::default());
    assert_eq!(out.decision, Decision::Important);
    assert_eq!(out.reason_codes, ["security_alert", "action_required"]);
    assert_eq!(out.sender_type, Some("automated"));

    let routine = raw(&[
        ("importance.important", 0.05),
        ("importance.not_important", 0.9),
        ("action_required.yes", 0.95),
    ]);
    let out = c.calibrate(&routine, CalibrationInput::default());
    assert_eq!(out.decision, Decision::NotImportant);
    assert!(out.reason_codes.is_empty());
}

#[test]
fn a_model_that_did_not_run_is_pending_and_visible() {
    for why in [
        ServingError::Overloaded,
        ServingError::Unavailable("no worker".into()),
        ServingError::Backend("crash".into()),
    ] {
        let p = CalibratedResult::pending(MODEL, &registry(), 9, &why);
        assert_eq!(p.decision, Decision::Pending);
        assert_eq!(p.decision.as_str(), "pending");
        assert_eq!(p.status, ClassificationStatus::Pending);
        assert_eq!(
            (
                p.model_version.as_str(),
                p.taxonomy_version,
                p.message_revision
            ),
            (MODEL, 1, 9)
        );
        assert!(p.tasks.is_empty() && p.reason_codes.is_empty() && p.importance_score.is_none());
    }
}

#[test]
fn task_outputs_hold_labels_and_rounded_probabilities_only() {
    let out = calibrator().calibrate(
        &importance(0.123_456, 0.8, 0.07),
        CalibrationInput::default(),
    );
    let j = out.task_outputs_json();
    assert_eq!(j["calibrated"], json!(true));
    assert_eq!(j["tasks"]["importance"]["important"], json!(0.1235));
    let tasks = j["tasks"].as_object().expect("tasks");
    assert_eq!(tasks.len(), 11);
    for (_, labels) in tasks {
        for (_, p) in labels.as_object().expect("labels") {
            assert!(p.is_number(), "only numbers, never text");
        }
    }
}

#[test]
fn platt_fit_recovers_known_parameters() {
    // Exact-proportion data from a = 2, b = −0.5: maximum likelihood returns those parameters (up to rounding).
    let truth = Platt { a: 2.0, b: -0.5 };
    let mut samples = Vec::new();
    for i in 1..20 {
        let s = i as f32 * 0.05;
        let n = 2000;
        let pos = (f64::from(truth.apply(s)) * f64::from(n)).round() as u32;
        samples.extend((0..pos).map(|_| (s, true)));
        samples.extend((pos..n).map(|_| (s, false)));
    }
    let fit = Platt::fit(&samples).expect("fit");
    assert!((fit.a - 2.0).abs() < 0.02, "a = {}", fit.a);
    assert!((fit.b + 0.5).abs() < 0.02, "b = {}", fit.b);

    assert_eq!(
        Platt::fit(&[(0.2, true), (0.9, true)]),
        Err(CalibrationError::FitNeedsBothClasses)
    );
    assert_eq!(Platt::fit(&[]), Err(CalibrationError::FitNeedsBothClasses));
    // Scores that run against the truth would invert the order: refused.
    let inverted: Vec<(f32, bool)> = (1..20)
        .flat_map(|i| {
            let s = i as f32 * 0.05;
            let pos = ((1.0 - s) * 100.0).round() as u32;
            (0..100).map(move |k| (s, k < pos))
        })
        .collect();
    let got = Platt::fit(&inverted);
    assert!(
        matches!(got, Err(CalibrationError::NonMonotonic(_))),
        "{got:?}"
    );
}

#[test]
fn ece_and_brier_match_hand_computed_values() {
    let s = [(0.9, true), (0.9, false), (0.1, false), (0.1, false)];
    // Bin 0.9: |0.9 − 0.5| · ½ = 0.2; bin 0.1: |0.1 − 0| · ½ = 0.05.
    assert!(
        (expected_calibration_error(&s, 10) - 0.25).abs() < 1e-6,
        "f32 inputs"
    );
    // (0.01 + 0.81 + 0.01 + 0.01) / 4.
    assert!((brier(&s) - 0.21).abs() < 1e-6);
    assert!((expected_calibration_error(&[(1.0, true), (0.0, false)], 10)).abs() < 1e-9);
    assert_eq!(expected_calibration_error(&[], 10), 0.0);
    assert_eq!(brier(&[]), 0.0);
}

#[test]
fn malformed_or_mismatched_records_are_refused() {
    let bad = |edit: &dyn Fn(&mut Value)| {
        let mut v = record_json();
        edit(&mut v);
        record(&v).expect_err("refused")
    };
    assert!(matches!(
        bad(&|v| v["schema"] = json!("x")),
        CalibrationError::Schema(_)
    ));
    assert_eq!(
        bad(&|v| v["model_version"] = json!(" ")),
        CalibrationError::MissingField("model_version")
    );
    assert_eq!(
        bad(&|v| v["dataset"] = json!("")),
        CalibrationError::MissingField("dataset")
    );
    assert_eq!(
        bad(&|v| v["sample_size"] = json!(0)),
        CalibrationError::MissingField("sample_size")
    );
    assert_eq!(
        bad(&|v| v["taxonomy_version"] = json!(2)),
        CalibrationError::TaxonomyMismatch {
            expected: 1,
            found: 2
        }
    );
    assert_eq!(
        bad(&|v| {
            v["maps"]
                .as_object_mut()
                .expect("maps")
                .remove("importance.important");
        }),
        CalibrationError::MissingMap("importance.important".into())
    );
    assert_eq!(
        bad(&|v| {
            v["maps"].as_object_mut().expect("maps").remove("custom");
        }),
        CalibrationError::MissingMap("custom".into())
    );
    assert_eq!(
        bad(&|v| v["maps"]["importance.urgent"] = json!({"a": 1.0, "b": 0.0})),
        CalibrationError::UnknownMap("importance.urgent".into())
    );
    assert_eq!(
        bad(&|v| v["maps"]["marketing.yes"] = json!({"a": -1.0, "b": 0.0})),
        CalibrationError::NonMonotonic("marketing.yes".into())
    );
    assert_eq!(
        bad(&|v| v["maps"]["marketing.yes"] = json!({"a": 0.0, "b": 0.0})),
        CalibrationError::NonMonotonic("marketing.yes".into())
    );
    assert!(matches!(
        bad(&|v| v["importance"]["important_at"] = json!(0.2)),
        CalibrationError::Band(_)
    ));
    assert!(matches!(
        bad(&|v| v["importance"]["important_at"] = json!(1.0)),
        CalibrationError::Band(_)
    ));
    assert!(matches!(
        bad(&|v| v["importance"]["not_important_below"] = json!(0.0)),
        CalibrationError::Band(_)
    ));
    assert!(matches!(
        bad(&|v| v["importance"]["max_user_shift"] = json!(0.3)),
        CalibrationError::Band(_)
    ));
    assert!(matches!(
        bad(&|v| v["importance"]["truncation_margin"] = json!(-0.1)),
        CalibrationError::Band(_)
    ));
    assert!(matches!(
        bad(&|v| v["extra"] = json!(1)),
        CalibrationError::Parse(_)
    ));
    assert!(matches!(
        Calibration::from_json("not json", &registry()),
        Err(CalibrationError::Parse(_))
    ));
    // `Calibrator::new` validates too.
    let mut c = record(&record_json()).expect("record");
    c.importance.reason_at = 1.5;
    assert!(Calibrator::new(registry(), c).is_err());
}

/// P10.11 (Smart box groups): categories come only from a measured category cut-off in the record. Fixture cut-off
/// 0.6 (identity maps, so calibrated = raw): at or above → in the category, in taxonomy order; below → not; no cut-off
/// in the record, no record, or a pending message → categories not decided (`None`), never a guessed threshold.
#[test]
fn categories_need_the_records_category_cut_off() {
    let mut v = record_json();
    v["category_at"] = json!(0.6);
    let with_cut = Calibrator::new(registry(), record(&v).expect("record")).expect("calibrator");
    let r = raw(&[
        ("category.finance", 0.93),
        ("category.business", 0.60),
        ("category.promotion", 0.59),
        ("category.legal", 0.61),
    ]);
    let out = decide(&with_cut, &r, CalibrationInput::default());
    assert_eq!(out.categories, Some(vec!["business", "finance", "legal"]));
    assert_eq!(
        out.task_outputs_json()["categories"],
        json!(["business", "finance", "legal"])
    );
    // A message in no category: decided, empty.
    let none = decide(&with_cut, &raw(&[]), CalibrationInput::default());
    assert_eq!(none.categories, Some(vec![]));

    // The plain fixture record has no category cut-off: nothing decided, nothing stored.
    let plain = decide(&calibrator(), &r, CalibrationInput::default());
    assert_eq!(plain.categories, None);
    assert!(plain.task_outputs_json().get("categories").is_none());
    let unc = Calibrator::uncalibrated(registry()).calibrate(&r, CalibrationInput::default());
    assert_eq!(unc.categories, None);
    let pending = with_cut.settle(
        &Err(ServingError::Unavailable("down".into())),
        MODEL,
        7,
        CalibrationInput::default(),
    );
    assert_eq!(pending.categories, None);

    // The cut-off must be a probability strictly inside (0, 1).
    for bad in [0.0, 1.0, -0.2, 1.5] {
        let mut b = record_json();
        b["category_at"] = json!(bad);
        assert_eq!(
            record(&b).unwrap_err(),
            CalibrationError::Band("category_at out of (0, 1)")
        );
    }
}
