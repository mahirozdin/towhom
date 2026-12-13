// SPDX-License-Identifier: AGPL-3.0-only
//! Model regression gate (P9.07; blueprint §10.6, §17; `.claude/rules/decision-engine.md`).
//!
//! Every model or preprocessing change is measured on the locked hold-out, per language, and compared with the
//! record of the model it replaces. This module holds the three parts that do not need a model runtime:
//!
//! - **Metrics** ([`cohort_metrics`], [`per_language`]): the §10.6 importance metrics of the G-06 evaluator
//!   (`spikes/G-06/g06/evaluate.py`) over one cohort — critical and important-actionable recall, Important
//!   false-negative rate, routine promotion exclusion precision/recall, promotion contamination, abstain coverage,
//!   selective accuracy, override burden, category micro/macro-F1 and ECE/Brier of P(important). Every proportion
//!   carries its sample size and a 95 % Wilson interval; latency per stage carries its sample size too.
//! - **Record** ([`EvalRecord`], schema [`EVAL_RECORD_SCHEMA`]): one evaluation of one `model_version` on one
//!   locked dataset, with the preprocessing fingerprint it ran under, per-language quality and latency.
//! - **Gate** ([`gate`]): a record is current only while the active model, the taxonomy, the preprocessing
//!   fingerprint and the hold-out pin all still match it, English and Turkish are present, and no gated metric is
//!   worse than the previous model's record on the same hold-out (safety metrics: not by a single message).
//!
//! The preprocessing fingerprint ([`preprocessing_fingerprint`]) is the SHA-256 of the serialized states of a
//! fixed probe set; any change to preprocessing or the state format changes it, which makes every record stale.
//! The gate reports; it never tunes anything on the hold-out. Nothing here holds message text (I-06): records
//! hold aggregate numbers only.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::calibration::{Decision, brier, expected_calibration_error};

/// The only evaluation-record schema the gate accepts.
pub const EVAL_RECORD_SCHEMA: &str = "towhom.model-eval/1";
/// Languages every record must cover with a non-empty cohort (the product ships English + Turkish, I-14).
pub const REQUIRED_LANGUAGES: &[&str] = &["en", "tr"];
/// Latency stages every required language must carry in a record.
pub const REQUIRED_STAGES: &[&str] = &["preprocess", "fixed_set"];
/// 95 % normal quantile used by the Wilson interval.
pub const Z95: f64 = 1.959_963_984_540_054;
/// ECE bins (equal width), as in the G-06 evaluator.
pub const ECE_BINS: usize = 10;

/// Gold importance of one hold-out message (`needs_review` = annotators marked it uncertain).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GoldImportance {
    /// Should be shown as Important.
    Important,
    /// Routine.
    NotImportant,
    /// Genuinely uncertain: `needs_review` is the right answer.
    NeedsReview,
}

/// Gold labels of one message (from the labeled hold-out, never from user mail, I-15).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GoldLabels {
    /// Category labels (multi-label).
    pub categories: BTreeSet<String>,
    /// Importance.
    pub importance: GoldImportance,
    /// `action_required`.
    pub action_required: bool,
    /// `marketing`.
    pub marketing: bool,
    /// Critical actionable/security mail (always gold Important).
    pub critical: bool,
}

/// What the pipeline decided for one message (after calibration).
#[derive(Clone, Debug, PartialEq)]
pub struct PredictedLabels {
    /// Category labels at or above their threshold.
    pub categories: BTreeSet<String>,
    /// Importance decision. `Pending` is not allowed in an evaluation (every message must be classified).
    pub decision: Decision,
    /// `marketing` decided on.
    pub marketing: bool,
    /// Calibrated P(important); `None` when uncalibrated (left out of ECE/Brier).
    pub important_probability: Option<f32>,
}

/// One evaluated hold-out message.
#[derive(Clone, Debug, PartialEq)]
pub struct EvalExample {
    /// Language cohort (BCP 47 primary tag, e.g. `en`, `tr`).
    pub language: String,
    /// Gold.
    pub gold: GoldLabels,
    /// Prediction.
    pub predicted: PredictedLabels,
}

/// Why metrics or a record could not be built or read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EvalError {
    /// An example has a `pending` decision: the evaluation did not classify every message.
    PendingDecision,
    /// A probability outside [0, 1].
    ProbabilityOutOfRange,
    /// The record JSON is malformed or has unknown fields.
    Malformed(String),
    /// Wrong schema.
    Schema(String),
    /// A required language cohort is missing or empty.
    MissingLanguage(String),
    /// A required latency stage is missing or empty for a language.
    MissingLatency {
        /// Language.
        language: String,
        /// Stage.
        stage: String,
    },
    /// A field that must be set is empty or invalid.
    Invalid(String),
}

impl fmt::Display for EvalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PendingDecision => {
                f.write_str("an example is pending: an evaluation must classify every message")
            }
            Self::ProbabilityOutOfRange => f.write_str("a probability is outside [0, 1]"),
            Self::Malformed(e) => write!(f, "malformed evaluation record: {e}"),
            Self::Schema(s) => write!(
                f,
                "evaluation record schema {s:?} is not {EVAL_RECORD_SCHEMA}"
            ),
            Self::MissingLanguage(l) => write!(f, "language cohort {l} is missing or empty"),
            Self::MissingLatency { language, stage } => {
                write!(
                    f,
                    "latency stage {stage} is missing or empty for {language}"
                )
            }
            Self::Invalid(why) => write!(f, "invalid evaluation record: {why}"),
        }
    }
}

impl std::error::Error for EvalError {}

/// 95 % Wilson score interval of `successes / n`; `None` when `n == 0`.
pub fn wilson(successes: u64, n: u64) -> Option<[f64; 2]> {
    if n == 0 {
        return None;
    }
    let (s, n) = (successes as f64, n as f64);
    let p = s / n;
    let z2 = Z95 * Z95;
    let denom = 1.0 + z2 / n;
    let centre = (p + z2 / (2.0 * n)) / denom;
    let margin = Z95 * (p * (1.0 - p) / n + z2 / (4.0 * n * n)).sqrt() / denom;
    Some([(centre - margin).max(0.0), (centre + margin).min(1.0)])
}

/// A proportion with its sample size and 95 % Wilson interval (`value` and `ci95` are `None` when `n == 0`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Proportion {
    /// successes / n.
    pub value: Option<f64>,
    /// Sample size.
    pub n: u64,
    /// 95 % Wilson interval.
    pub ci95: Option<[f64; 2]>,
}

impl Proportion {
    /// `successes / n` with its interval.
    pub fn of(successes: u64, n: u64) -> Self {
        Self {
            value: (n > 0).then(|| successes as f64 / n as f64),
            n,
            ci95: wilson(successes, n),
        }
    }
}

/// §10.6 metrics of one cohort.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CohortMetrics {
    /// Messages in the cohort.
    pub n: u64,
    /// Category micro-F1 over all labels.
    pub category_micro_f1: f64,
    /// Category macro-F1 over labels with a gold or predicted positive (`None`: no such label).
    pub category_macro_f1: Option<f64>,
    /// Gold critical → decided Important.
    pub critical_recall: Proportion,
    /// Gold Important with action required → decided Important.
    pub important_actionable_recall: Proportion,
    /// Gold Important → decided `not_important` (hidden as routine). Lower is better.
    pub important_fn_rate: Proportion,
    /// Of mail decided marketing + `not_important`, the share that is gold routine promotion.
    pub promotion_exclusion_precision: Proportion,
    /// Of gold routine promotion (marketing + not important), the share decided marketing + `not_important`.
    pub promotion_exclusion_recall: Proportion,
    /// Of mail decided Important, the share that is gold marketing. Lower is better.
    pub promotion_contamination: Proportion,
    /// Share not abstained (`needs_review` = abstain).
    pub abstain_coverage: Proportion,
    /// Importance accuracy on the covered (not abstained) mail.
    pub selective_importance_accuracy: Proportion,
    /// Corrections a user would make per 100 messages (`needs_review` on gold-uncertain mail costs nothing).
    pub override_burden_per_100: Option<f64>,
    /// ECE of P(important) on gold-decided mail with a calibrated probability. Lower is better.
    pub importance_ece: Option<f64>,
    /// Brier of P(important) on the same mail. Lower is better.
    pub importance_brier: Option<f64>,
    /// Sample size of ECE/Brier.
    pub calibration_n: u64,
}

fn decision_matches(d: Decision, g: GoldImportance) -> bool {
    matches!(
        (d, g),
        (Decision::Important, GoldImportance::Important)
            | (Decision::NotImportant, GoldImportance::NotImportant)
            | (Decision::NeedsReview, GoldImportance::NeedsReview)
    )
}

fn f1(tp: u64, fp: u64, fn_: u64) -> f64 {
    let p = if tp + fp > 0 {
        tp as f64 / (tp + fp) as f64
    } else {
        0.0
    };
    let r = if tp + fn_ > 0 {
        tp as f64 / (tp + fn_) as f64
    } else {
        0.0
    };
    if p + r > 0.0 {
        2.0 * p * r / (p + r)
    } else {
        0.0
    }
}

fn count(examples: &[&EvalExample], pred: impl Fn(&EvalExample) -> bool) -> u64 {
    examples.iter().filter(|e| pred(e)).count() as u64
}

/// §10.6 metrics of one cohort. Fails on a `pending` decision or a probability outside [0, 1].
pub fn cohort_metrics(examples: &[&EvalExample]) -> Result<CohortMetrics, EvalError> {
    for e in examples {
        if e.predicted.decision == Decision::Pending {
            return Err(EvalError::PendingDecision);
        }
        if let Some(p) = e.predicted.important_probability
            && !(0.0..=1.0).contains(&p)
        {
            return Err(EvalError::ProbabilityOutOfRange);
        }
    }
    let n = examples.len() as u64;
    let important = |e: &EvalExample| e.predicted.decision == Decision::Important;
    let not_important = |e: &EvalExample| e.predicted.decision == Decision::NotImportant;

    // Category multi-label F1.
    let labels: BTreeSet<&str> = examples
        .iter()
        .flat_map(|e| {
            e.gold
                .categories
                .iter()
                .chain(e.predicted.categories.iter())
        })
        .map(String::as_str)
        .collect();
    let (mut tp_all, mut fp_all, mut fn_all) = (0, 0, 0);
    let mut per_label = Vec::new();
    for label in &labels {
        let tp = count(examples, |e| {
            e.gold.categories.contains(*label) && e.predicted.categories.contains(*label)
        });
        let fp = count(examples, |e| {
            !e.gold.categories.contains(*label) && e.predicted.categories.contains(*label)
        });
        let fn_ = count(examples, |e| {
            e.gold.categories.contains(*label) && !e.predicted.categories.contains(*label)
        });
        tp_all += tp;
        fp_all += fp;
        fn_all += fn_;
        per_label.push(f1(tp, fp, fn_));
    }
    let category_macro_f1 =
        (!per_label.is_empty()).then(|| per_label.iter().sum::<f64>() / per_label.len() as f64);

    let gold_important: Vec<&EvalExample> = examples
        .iter()
        .copied()
        .filter(|e| e.gold.importance == GoldImportance::Important)
        .collect();
    let actionable: Vec<&EvalExample> = gold_important
        .iter()
        .copied()
        .filter(|e| e.gold.action_required)
        .collect();
    let critical: Vec<&EvalExample> = examples
        .iter()
        .copied()
        .filter(|e| e.gold.critical)
        .collect();
    let routine =
        |e: &EvalExample| e.gold.marketing && e.gold.importance == GoldImportance::NotImportant;
    let excluded = |e: &EvalExample| e.predicted.marketing && not_important(e);
    let shown: Vec<&EvalExample> = examples.iter().copied().filter(|e| important(e)).collect();
    let covered: Vec<&EvalExample> = examples
        .iter()
        .copied()
        .filter(|e| e.predicted.decision != Decision::NeedsReview)
        .collect();
    let burden = count(examples, |e| {
        !decision_matches(e.predicted.decision, e.gold.importance)
            && !(e.predicted.decision == Decision::NeedsReview
                && e.gold.importance == GoldImportance::NeedsReview)
    });
    let calibration: Vec<(f32, bool)> = examples
        .iter()
        .filter(|e| e.gold.importance != GoldImportance::NeedsReview)
        .filter_map(|e| {
            e.predicted
                .important_probability
                .map(|p| (p, e.gold.importance == GoldImportance::Important))
        })
        .collect();

    Ok(CohortMetrics {
        n,
        category_micro_f1: f1(tp_all, fp_all, fn_all),
        category_macro_f1,
        critical_recall: Proportion::of(count(&critical, important), critical.len() as u64),
        important_actionable_recall: Proportion::of(
            count(&actionable, important),
            actionable.len() as u64,
        ),
        important_fn_rate: Proportion::of(
            count(&gold_important, not_important),
            gold_important.len() as u64,
        ),
        promotion_exclusion_precision: Proportion::of(
            count(examples, |e| routine(e) && excluded(e)),
            count(examples, excluded),
        ),
        promotion_exclusion_recall: Proportion::of(
            count(examples, |e| routine(e) && excluded(e)),
            count(examples, routine),
        ),
        promotion_contamination: Proportion::of(
            count(&shown, |e| e.gold.marketing),
            shown.len() as u64,
        ),
        abstain_coverage: Proportion::of(covered.len() as u64, n),
        selective_importance_accuracy: Proportion::of(
            count(&covered, |e| {
                decision_matches(e.predicted.decision, e.gold.importance)
            }),
            covered.len() as u64,
        ),
        override_burden_per_100: (n > 0).then(|| 100.0 * burden as f64 / n as f64),
        importance_ece: (!calibration.is_empty())
            .then(|| expected_calibration_error(&calibration, ECE_BINS)),
        importance_brier: (!calibration.is_empty()).then(|| brier(&calibration)),
        calibration_n: calibration.len() as u64,
    })
}

/// Metrics per language cohort.
pub fn per_language(
    examples: &[EvalExample],
) -> Result<BTreeMap<String, CohortMetrics>, EvalError> {
    let languages: BTreeSet<&str> = examples.iter().map(|e| e.language.as_str()).collect();
    languages
        .into_iter()
        .map(|lang| {
            let cohort: Vec<&EvalExample> =
                examples.iter().filter(|e| e.language == lang).collect();
            Ok((lang.to_owned(), cohort_metrics(&cohort)?))
        })
        .collect()
}

/// Latency of one stage: nearest-rank percentiles with the sample size.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LatencySummary {
    /// Samples.
    pub n: u64,
    /// Median, milliseconds.
    pub p50_ms: f64,
    /// 95th percentile, milliseconds.
    pub p95_ms: f64,
    /// Maximum, milliseconds.
    pub max_ms: f64,
}

impl LatencySummary {
    /// Summary of `samples_ms` (nearest rank: the `ceil(q·n)`-th smallest); `None` when empty or non-finite.
    pub fn of(samples_ms: &[f64]) -> Option<Self> {
        if samples_ms.is_empty() || samples_ms.iter().any(|v| !v.is_finite() || *v < 0.0) {
            return None;
        }
        let mut v = samples_ms.to_vec();
        v.sort_by(f64::total_cmp);
        let rank = |q: f64| {
            let r = (q * v.len() as f64).ceil() as usize;
            v[r.clamp(1, v.len()) - 1]
        };
        Some(Self {
            n: v.len() as u64,
            p50_ms: rank(0.50),
            p95_ms: rank(0.95),
            max_ms: v[v.len() - 1],
        })
    }
}

/// The locked dataset an evaluation ran on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DatasetRef {
    /// Dataset id (generator or release version).
    pub id: String,
    /// Split; the gate only accepts `holdout`.
    pub split: String,
    /// SHA-256 of the canonical split (its lock pin).
    pub sha256: String,
    /// Messages in the split.
    pub messages: u64,
}

/// One evaluation of one model on the locked hold-out (`models/eval/records/<model_version>.json`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EvalRecord {
    /// Must equal [`EVAL_RECORD_SCHEMA`].
    pub schema: String,
    /// Model evaluated.
    pub model_version: String,
    /// Model this one replaces (its record is the regression baseline); `None` for the first selected model.
    pub previous_model_version: Option<String>,
    /// Task set version.
    pub taxonomy_version: u32,
    /// [`preprocessing_fingerprint`] the evaluation ran under.
    pub preprocessing_fingerprint: String,
    /// Locked dataset.
    pub dataset: DatasetRef,
    /// Date of the run (`YYYY-MM-DD`).
    pub date: String,
    /// Where it ran (machine, runtime, threads): latency is only comparable on the same setup.
    pub environment: String,
    /// language → metrics.
    pub cohorts: BTreeMap<String, CohortMetrics>,
    /// language → stage → latency.
    pub latency: BTreeMap<String, BTreeMap<String, LatencySummary>>,
}

impl EvalRecord {
    /// Parse and [`validate`](Self::validate).
    pub fn from_json(json: &str) -> Result<Self, EvalError> {
        let r: EvalRecord =
            serde_json::from_str(json).map_err(|e| EvalError::Malformed(e.to_string()))?;
        r.validate()?;
        Ok(r)
    }

    /// Pretty JSON (the committed form).
    pub fn to_json(&self) -> String {
        serde_json::to_string_pretty(self).expect("record serializes")
    }

    /// Schema, hold-out split, non-empty English and Turkish cohorts with their sample sizes, and latency per
    /// required language and stage.
    pub fn validate(&self) -> Result<(), EvalError> {
        if self.schema != EVAL_RECORD_SCHEMA {
            return Err(EvalError::Schema(self.schema.clone()));
        }
        if self.model_version.trim().is_empty() {
            return Err(EvalError::Invalid("model_version is empty".into()));
        }
        if let Some(prev) = &self.previous_model_version {
            if prev.trim().is_empty() {
                return Err(EvalError::Invalid(
                    "previous_model_version is empty: omit it (null) for the first selected model"
                        .into(),
                ));
            }
            if *prev == self.model_version {
                return Err(EvalError::Invalid(
                    "previous_model_version names the model itself".into(),
                ));
            }
        }
        if self.dataset.split != "holdout" {
            return Err(EvalError::Invalid(format!(
                "dataset split {:?} is not the locked hold-out",
                self.dataset.split
            )));
        }
        if !is_sha256(&self.dataset.sha256) || !is_sha256(&self.preprocessing_fingerprint) {
            return Err(EvalError::Invalid(
                "dataset sha256 and preprocessing fingerprint must be lower-case SHA-256 hex"
                    .into(),
            ));
        }
        let total: u64 = self.cohorts.values().map(|c| c.n).sum();
        if total != self.dataset.messages {
            return Err(EvalError::Invalid(format!(
                "cohorts cover {total} messages, the hold-out has {}",
                self.dataset.messages
            )));
        }
        for lang in REQUIRED_LANGUAGES {
            if self.cohorts.get(*lang).is_none_or(|c| c.n == 0) {
                return Err(EvalError::MissingLanguage((*lang).to_owned()));
            }
            for stage in REQUIRED_STAGES {
                let ok = self
                    .latency
                    .get(*lang)
                    .and_then(|s| s.get(*stage))
                    .is_some_and(|l| l.n > 0);
                if !ok {
                    return Err(EvalError::MissingLatency {
                        language: (*lang).to_owned(),
                        stage: (*stage).to_owned(),
                    });
                }
            }
        }
        Ok(())
    }
}

fn is_sha256(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// SHA-256 over the serialized states of the probe set, in the given order: `name \n state \n \x1e` per probe.
/// Any change to preprocessing or to the state format changes it.
pub fn preprocessing_fingerprint<'a>(
    probes: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> String {
    let mut h = Sha256::new();
    for (name, state) in probes {
        h.update(name.as_bytes());
        h.update(b"\n");
        h.update(state.as_bytes());
        h.update(b"\n\x1e");
    }
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// Which way a metric improves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Better {
    /// Higher is better.
    Higher,
    /// Lower is better.
    Lower,
}

/// Gated metrics: name, direction, largest allowed worsening against the baseline on the same hold-out.
/// Safety metrics (critical recall, important actionable recall, Important false negatives) allow none: on a
/// fixed hold-out a single additional missed message is a real regression, not sampling noise. The others
/// allow 0.01 absolute (engineering default, not a product value). Latency is recorded, not gated: it is
/// only comparable on the same machine.
pub const GATED_METRICS: &[(&str, Better, f64)] = &[
    ("critical_recall", Better::Higher, 0.0),
    ("important_actionable_recall", Better::Higher, 0.0),
    ("important_fn_rate", Better::Lower, 0.0),
    ("promotion_exclusion_precision", Better::Higher, 0.01),
    ("promotion_exclusion_recall", Better::Higher, 0.01),
    ("promotion_contamination", Better::Lower, 0.01),
    ("category_macro_f1", Better::Higher, 0.01),
    ("category_micro_f1", Better::Higher, 0.01),
    ("importance_ece", Better::Lower, 0.01),
];

/// Value of a gated metric by name.
pub fn metric(c: &CohortMetrics, name: &str) -> Option<f64> {
    match name {
        "critical_recall" => c.critical_recall.value,
        "important_actionable_recall" => c.important_actionable_recall.value,
        "important_fn_rate" => c.important_fn_rate.value,
        "promotion_exclusion_precision" => c.promotion_exclusion_precision.value,
        "promotion_exclusion_recall" => c.promotion_exclusion_recall.value,
        "promotion_contamination" => c.promotion_contamination.value,
        "category_macro_f1" => c.category_macro_f1,
        "category_micro_f1" => Some(c.category_micro_f1),
        "importance_ece" => c.importance_ece,
        _ => None,
    }
}

/// What the gate checks a record against: the state of the repository now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GateContext {
    /// `model_version` of the active (selected) model.
    pub active_model_version: String,
    /// Current taxonomy version.
    pub taxonomy_version: u32,
    /// Current preprocessing fingerprint.
    pub preprocessing_fingerprint: String,
    /// SHA-256 pin of the locked hold-out.
    pub holdout_sha256: String,
}

/// Why a record does not pass the gate. Every finding blocks the change.
#[derive(Clone, Debug, PartialEq)]
pub enum GateFinding {
    /// The record is for another model: the active model has not been evaluated.
    ModelChanged {
        /// Record's model.
        record: String,
        /// Active model.
        active: String,
    },
    /// Taxonomy changed since the evaluation.
    TaxonomyChanged,
    /// Preprocessing changed since the evaluation: re-run the hold-out.
    PreprocessingChanged,
    /// The record ran on another dataset than the locked hold-out.
    HoldoutChanged,
    /// The record names a previous model but its record was not given.
    BaselineMissing {
        /// The record's `previous_model_version`.
        expected: String,
    },
    /// The given baseline is not the record of the model this one replaces (or the record replaces none).
    BaselineMismatch {
        /// The record's `previous_model_version`.
        expected: Option<String>,
        /// The given baseline's model.
        actual: String,
    },
    /// The baseline record is invalid (schema, languages, latency): not a usable baseline.
    BaselineInvalid(EvalError),
    /// The baseline ran on another hold-out: not comparable.
    BaselineNotComparable,
    /// The record is invalid (schema, languages, latency).
    Invalid(EvalError),
    /// A language cohort's sample size differs from the baseline's on the same hold-out.
    SampleChanged {
        /// Language.
        language: String,
        /// Baseline n.
        baseline: u64,
        /// Candidate n.
        candidate: u64,
    },
    /// A metric the baseline has is missing from the candidate.
    MissingMetric {
        /// Language.
        language: String,
        /// Metric.
        metric: &'static str,
    },
    /// A gated metric got worse than allowed.
    Regressed {
        /// Language.
        language: String,
        /// Metric.
        metric: &'static str,
        /// Baseline value.
        baseline: f64,
        /// Candidate value.
        candidate: f64,
    },
}

/// Check `candidate` against the repository state and the record of the model it replaces. `baseline` must be
/// exactly the valid record of `candidate.previous_model_version` (and `None` when that is `None`, for the first
/// selected model); a missing, other-model or invalid baseline is a finding, never a silent pass. An empty list
/// passes; anything else blocks the model or preprocessing change.
pub fn gate(
    candidate: &EvalRecord,
    baseline: Option<&EvalRecord>,
    ctx: &GateContext,
) -> Vec<GateFinding> {
    let mut out = Vec::new();
    if let Err(e) = candidate.validate() {
        out.push(GateFinding::Invalid(e));
    }
    if candidate.model_version != ctx.active_model_version {
        out.push(GateFinding::ModelChanged {
            record: candidate.model_version.clone(),
            active: ctx.active_model_version.clone(),
        });
    }
    if candidate.taxonomy_version != ctx.taxonomy_version {
        out.push(GateFinding::TaxonomyChanged);
    }
    if candidate.preprocessing_fingerprint != ctx.preprocessing_fingerprint {
        out.push(GateFinding::PreprocessingChanged);
    }
    if candidate.dataset.sha256 != ctx.holdout_sha256 {
        out.push(GateFinding::HoldoutChanged);
    }
    let base = match (candidate.previous_model_version.as_deref(), baseline) {
        (None, None) => return out,
        (Some(expected), None) => {
            out.push(GateFinding::BaselineMissing {
                expected: expected.to_owned(),
            });
            return out;
        }
        (expected, Some(base)) if expected != Some(base.model_version.as_str()) => {
            out.push(GateFinding::BaselineMismatch {
                expected: expected.map(str::to_owned),
                actual: base.model_version.clone(),
            });
            return out;
        }
        (_, Some(base)) => base,
    };
    if let Err(e) = base.validate() {
        out.push(GateFinding::BaselineInvalid(e));
        return out;
    }
    if base.dataset.sha256 != candidate.dataset.sha256 {
        out.push(GateFinding::BaselineNotComparable);
        return out;
    }
    for (lang, b) in &base.cohorts {
        let Some(c) = candidate.cohorts.get(lang) else {
            out.push(GateFinding::Invalid(EvalError::MissingLanguage(
                lang.clone(),
            )));
            continue;
        };
        if c.n != b.n {
            out.push(GateFinding::SampleChanged {
                language: lang.clone(),
                baseline: b.n,
                candidate: c.n,
            });
            continue;
        }
        for (name, better, allowed) in GATED_METRICS {
            let Some(bv) = metric(b, name) else { continue };
            let Some(cv) = metric(c, name) else {
                out.push(GateFinding::MissingMetric {
                    language: lang.clone(),
                    metric: name,
                });
                continue;
            };
            let worse_by = match better {
                Better::Higher => bv - cv,
                Better::Lower => cv - bv,
            };
            if worse_by > allowed + 1e-9 {
                out.push(GateFinding::Regressed {
                    language: lang.clone(),
                    metric: name,
                    baseline: bv,
                    candidate: cv,
                });
            }
        }
    }
    out
}
