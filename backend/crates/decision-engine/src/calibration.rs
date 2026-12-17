// SPDX-License-Identifier: AGPL-3.0-only
//! Calibration (P9.04; docs/architecture/decision-engine.md "Calibration and commit"): raw model scores become
//! calibrated probabilities and one importance decision per user — `important`, `not_important`, `needs_review`,
//! or `pending` when the model has not run. It decides nothing on its own: every decision reads the model's own
//! importance answer; per-user context only moves the Important cut-off inside the band the calibration record
//! allows (no boosts, no rules, I-05).
//!
//! Safety direction: everything here can only move mail toward `needs_review`, never out of sight —
//! uncalibrated scores, truncated text and a model that itself answers `needs_review` all end in review; a
//! user's corrections raise or lower the Important cut-off but never widen `not_important`.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::serving::{Classification, ServingError};
use crate::tasks::{TaskKind, TaskRegistry};

/// Schema tag of a calibration record.
pub const CALIBRATION_SCHEMA: &str = "towhom.calibration/1";

/// Largest per-user shift of the Important cut-off a record may allow (engineering bound).
pub const MAX_USER_SHIFT_LIMIT: f32 = 0.25;

/// Largest extra `needs_review` margin for truncated text a record may set.
pub const MAX_TRUNCATION_MARGIN: f32 = 0.5;

/// Corrections that count like this many "no opinion" corrections when a user has few (cold-start damping of the
/// per-user shift; engineering default).
pub const USER_SHIFT_PRIOR: f32 = 10.0;

/// Key of the calibration map shared by every custom box label.
pub const CUSTOM_KEY: &str = "custom";

/// Platt scaling of one score: `p = sigmoid(a * logit(s) + b)`. `a > 0` keeps the order of scores.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Platt {
    /// Slope on the score's logit.
    pub a: f64,
    /// Offset.
    pub b: f64,
}

/// Scores are clamped to `[EPS, 1 - EPS]` before the logit.
const EPS: f64 = 1e-6;

fn logit(s: f64) -> f64 {
    let s = s.clamp(EPS, 1.0 - EPS);
    (s / (1.0 - s)).ln()
}

fn sigmoid(x: f64) -> f64 {
    1.0 / (1.0 + (-x).exp())
}

/// Negative log-likelihood of `(logit, label)` pairs under `sigmoid(a·x + b)`, with the fit's ridge term.
fn nll(xs: &[(f64, f64)], a: f64, b: f64) -> f64 {
    let mut sum = 0.5e-6 * (a * a + b * b);
    for &(x, y) in xs {
        let z = a * x + b;
        // log(1 + e^z) − y·z, computed stably.
        let softplus = if z > 0.0 {
            z + (-z).exp().ln_1p()
        } else {
            z.exp().ln_1p()
        };
        sum += softplus - y * z;
    }
    sum
}

impl Platt {
    /// The identity map (`p = s`).
    pub const IDENTITY: Platt = Platt { a: 1.0, b: 0.0 };

    /// Calibrated probability of `score`.
    pub fn apply(&self, score: f32) -> f32 {
        sigmoid(self.a * logit(f64::from(score)) + self.b) as f32
    }

    /// Fits `a`, `b` by maximum likelihood (Newton's method) on held-out `(raw score, true label)` pairs.
    /// Needs both classes; a non-positive slope (scores anti-correlated with the truth) is refused.
    pub fn fit(samples: &[(f32, bool)]) -> Result<Platt, CalibrationError> {
        let pos = samples.iter().filter(|(_, y)| *y).count();
        if pos == 0 || pos == samples.len() {
            return Err(CalibrationError::FitNeedsBothClasses);
        }
        if samples.iter().any(|(s, _)| !s.is_finite()) {
            return Err(CalibrationError::NonFinite("fit sample".into()));
        }
        let xs: Vec<(f64, f64)> = samples
            .iter()
            .map(|(s, y)| (logit(f64::from(*s)), if *y { 1.0 } else { 0.0 }))
            .collect();
        let (mut a, mut b) = (1.0_f64, 0.0_f64);
        for _ in 0..100 {
            // Gradient and Hessian of the negative log-likelihood, plus a tiny ridge for separable data.
            let (mut ga, mut gb, mut haa, mut hab, mut hbb) = (1e-6 * a, 1e-6 * b, 1e-6, 0.0, 1e-6);
            for &(x, y) in &xs {
                let p = sigmoid(a * x + b);
                let w = (p * (1.0 - p)).max(1e-12);
                ga += (p - y) * x;
                gb += p - y;
                haa += w * x * x;
                hab += w * x;
                hbb += w;
            }
            let det = haa * hbb - hab * hab;
            if det.abs() < 1e-18 {
                break;
            }
            let da = (hbb * ga - hab * gb) / det;
            let db = (haa * gb - hab * ga) / det;
            // Backtracking: a full Newton step can overshoot; halve it until the loss does not grow.
            let before = nll(&xs, a, b);
            let mut t = 1.0;
            while t > 1e-8 && nll(&xs, a - t * da, b - t * db) > before {
                t *= 0.5;
            }
            a -= t * da;
            b -= t * db;
            if (t * da).abs() < 1e-10 && (t * db).abs() < 1e-10 {
                break;
            }
        }
        if !(a.is_finite() && b.is_finite()) {
            return Err(CalibrationError::NonFinite("fit result".into()));
        }
        if a <= 0.0 {
            return Err(CalibrationError::NonMonotonic("fit".into()));
        }
        Ok(Platt { a, b })
    }
}

/// Brier score (mean squared error of probabilities); lower is better.
pub fn brier(samples: &[(f32, bool)]) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f64 = samples
        .iter()
        .map(|(p, y)| {
            let d = f64::from(*p) - if *y { 1.0 } else { 0.0 };
            d * d
        })
        .sum();
    sum / samples.len() as f64
}

/// Expected calibration error over `bins` equal-width bins of `[0, 1]` (a probability of exactly 1 falls in the
/// last bin): `Σ (n_bin / n) · |mean(p) − mean(y)|`.
pub fn expected_calibration_error(samples: &[(f32, bool)], bins: usize) -> f64 {
    if samples.is_empty() || bins == 0 {
        return 0.0;
    }
    let mut acc = vec![(0usize, 0.0f64, 0.0f64); bins];
    for (p, y) in samples {
        let p = f64::from(*p).clamp(0.0, 1.0);
        let i = ((p * bins as f64) as usize).min(bins - 1);
        acc[i].0 += 1;
        acc[i].1 += p;
        acc[i].2 += if *y { 1.0 } else { 0.0 };
    }
    let n = samples.len() as f64;
    acc.iter()
        .filter(|(c, _, _)| *c > 0)
        .map(|(c, sp, sy)| (*c as f64 / n) * ((sp - sy) / *c as f64).abs())
        .sum()
}

/// The importance cut-offs a calibration run measured (on calibrated `important` probability).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct ImportanceBand {
    /// At or above: `important` (before the per-user shift).
    pub important_at: f32,
    /// Below (and the model's own top answer is `not_important`): `not_important`. In between: `needs_review`.
    pub not_important_below: f32,
    /// Largest per-user shift of `important_at`, either way.
    pub max_user_shift: f32,
    /// How far `not_important_below` drops when the text was truncated (more `needs_review`, never less).
    pub truncation_margin: f32,
    /// A binary/label probability at or above this produces its reason code.
    pub reason_at: f32,
}

/// One calibration record: per-label Platt maps and importance cut-offs for one `model_version` and
/// `taxonomy_version`, measured on a named held-out set (never the locked hold-out, never user mail, I-15).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Calibration {
    /// [`CALIBRATION_SCHEMA`].
    pub schema: String,
    /// Model the record was measured for.
    pub model_version: String,
    /// Task set it covers.
    pub taxonomy_version: u32,
    /// Held-out calibration set (datasheet name and revision).
    pub dataset: String,
    /// Messages in that set.
    pub sample_size: u64,
    /// `task.label` → map, for every fixed label, plus [`CUSTOM_KEY`] for custom box labels.
    pub maps: BTreeMap<String, Platt>,
    /// Importance cut-offs.
    pub importance: ImportanceBand,
    /// Category cut-off (P10.11): a `category.*` probability at or above it puts the message in that category (Smart
    /// box groups). Absent: the run measured none, so no message gets a category (never a guessed threshold).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category_at: Option<f32>,
}

/// Why a calibration record or fit was refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CalibrationError {
    /// Not parseable JSON of the record shape.
    Parse(String),
    /// Wrong `schema`.
    Schema(String),
    /// Empty `model_version` or `dataset`, or `sample_size` 0.
    MissingField(&'static str),
    /// `taxonomy_version` differs from the registry's.
    TaxonomyMismatch {
        /// Registry version.
        expected: u32,
        /// Record version.
        found: u32,
    },
    /// A fixed label (or `custom`) has no map.
    MissingMap(String),
    /// A map names no fixed label.
    UnknownMap(String),
    /// A slope `a <= 0`.
    NonMonotonic(String),
    /// A non-finite number.
    NonFinite(String),
    /// Cut-offs out of order or out of bounds.
    Band(&'static str),
    /// A fit needs positive and negative samples.
    FitNeedsBothClasses,
}

impl fmt::Display for CalibrationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Parse(e) => write!(f, "calibration record: {e}"),
            Self::Schema(s) => write!(f, "calibration schema {s:?} is not {CALIBRATION_SCHEMA}"),
            Self::MissingField(n) => write!(f, "calibration record: {n} missing"),
            Self::TaxonomyMismatch { expected, found } => {
                write!(f, "calibration taxonomy {found}, registry {expected}")
            }
            Self::MissingMap(k) => write!(f, "calibration map {k} missing"),
            Self::UnknownMap(k) => write!(f, "calibration map {k} names no label"),
            Self::NonMonotonic(k) => write!(f, "calibration map {k}: slope must be positive"),
            Self::NonFinite(k) => write!(f, "calibration {k}: not finite"),
            Self::Band(why) => write!(f, "importance band: {why}"),
            Self::FitNeedsBothClasses => f.write_str("calibration fit needs both classes"),
        }
    }
}

impl std::error::Error for CalibrationError {}

impl Calibration {
    /// Parses and validates a record against `registry`.
    pub fn from_json(json: &str, registry: &TaskRegistry) -> Result<Self, CalibrationError> {
        let c: Calibration =
            serde_json::from_str(json).map_err(|e| CalibrationError::Parse(e.to_string()))?;
        c.validate(registry)?;
        Ok(c)
    }

    /// Checks the record: schema, provenance fields, one monotonic map per fixed label and `custom`, ordered and
    /// bounded cut-offs.
    pub fn validate(&self, registry: &TaskRegistry) -> Result<(), CalibrationError> {
        if self.schema != CALIBRATION_SCHEMA {
            return Err(CalibrationError::Schema(self.schema.clone()));
        }
        if self.model_version.trim().is_empty() {
            return Err(CalibrationError::MissingField("model_version"));
        }
        if self.dataset.trim().is_empty() {
            return Err(CalibrationError::MissingField("dataset"));
        }
        if self.sample_size == 0 {
            return Err(CalibrationError::MissingField("sample_size"));
        }
        if self.taxonomy_version != registry.version() {
            return Err(CalibrationError::TaxonomyMismatch {
                expected: registry.version(),
                found: self.taxonomy_version,
            });
        }
        let mut wanted: Vec<String> = registry
            .tasks()
            .iter()
            .flat_map(|t| {
                t.labels
                    .iter()
                    .map(move |l| format!("{}.{}", t.name, l.name))
            })
            .collect();
        wanted.push(CUSTOM_KEY.to_owned());
        for k in &wanted {
            if !self.maps.contains_key(k) {
                return Err(CalibrationError::MissingMap(k.clone()));
            }
        }
        for (k, m) in &self.maps {
            if !wanted.contains(k) {
                return Err(CalibrationError::UnknownMap(k.clone()));
            }
            if !(m.a.is_finite() && m.b.is_finite()) {
                return Err(CalibrationError::NonFinite(k.clone()));
            }
            if m.a <= 0.0 {
                return Err(CalibrationError::NonMonotonic(k.clone()));
            }
        }
        let b = &self.importance;
        for v in [
            b.important_at,
            b.not_important_below,
            b.max_user_shift,
            b.truncation_margin,
            b.reason_at,
        ] {
            if !v.is_finite() {
                return Err(CalibrationError::NonFinite("importance band".into()));
            }
        }
        if !(0.0 < b.not_important_below
            && b.not_important_below < b.important_at
            && b.important_at < 1.0)
        {
            return Err(CalibrationError::Band(
                "need 0 < not_important_below < important_at < 1",
            ));
        }
        if !(0.0..=MAX_USER_SHIFT_LIMIT).contains(&b.max_user_shift) {
            return Err(CalibrationError::Band("max_user_shift out of [0, 0.25]"));
        }
        if !(0.0..=MAX_TRUNCATION_MARGIN).contains(&b.truncation_margin) {
            return Err(CalibrationError::Band("truncation_margin out of [0, 0.5]"));
        }
        if !(0.0 < b.reason_at && b.reason_at < 1.0) {
            return Err(CalibrationError::Band("reason_at out of (0, 1)"));
        }
        if let Some(at) = self.category_at {
            if !at.is_finite() {
                return Err(CalibrationError::NonFinite("category_at".into()));
            }
            if !(0.0 < at && at < 1.0) {
                return Err(CalibrationError::Band("category_at out of (0, 1)"));
            }
        }
        Ok(())
    }

    fn map(&self, task: &str, label: &str) -> Platt {
        self.maps
            .get(&format!("{task}.{label}"))
            .copied()
            .unwrap_or(Platt::IDENTITY)
    }
}

/// A user's importance corrections (`message_correction` overrides: the user moved a message into or out of
/// Important), the only input of the per-user shift. Opening a message is never a correction.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UserCorrections {
    /// Model said not important / review; the user said important.
    pub marked_important: u32,
    /// Model said important; the user said not important.
    pub marked_not_important: u32,
}

impl UserCorrections {
    /// Shift of the Important cut-off: `max · (not − important) / (not + important + prior)`, so it starts at 0,
    /// grows with consistent corrections and never reaches `max`. Positive raises the cut-off (fewer Important).
    pub fn shift(&self, max_user_shift: f32) -> f32 {
        let up = self.marked_not_important as f32;
        let down = self.marked_important as f32;
        let s = max_user_shift * (up - down) / (up + down + USER_SHIFT_PRIOR);
        s.clamp(-max_user_shift, max_user_shift)
    }
}

/// The per-user importance outcome.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Decision {
    /// Shown as Important.
    Important,
    /// Confidently routine.
    NotImportant,
    /// Uncertain: the user decides; never hidden.
    NeedsReview,
    /// The model has not run (unavailable, overloaded, failed): visible, waiting.
    Pending,
}

impl Decision {
    /// `priorities.decision` value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Important => "important",
            Self::NotImportant => "not_important",
            Self::NeedsReview => "needs_review",
            Self::Pending => "pending",
        }
    }
}

/// `classifications.status`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClassificationStatus {
    /// Model output committed.
    Classified,
    /// Model not run yet.
    Pending,
}

impl ClassificationStatus {
    /// Column value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Classified => "classified",
            Self::Pending => "pending",
        }
    }
}

/// One message's calibrated result for one user, ready for the versioned commit. Holds labels, probabilities and
/// reason codes only — never text, deadline text or amounts (I-06).
#[derive(Clone, Debug, PartialEq)]
pub struct CalibratedResult {
    /// Model that produced the scores (for `pending`: the active model the message waits for).
    pub model_version: String,
    /// Task set version.
    pub taxonomy_version: u32,
    /// Revision the scores were computed from.
    pub message_revision: u64,
    /// Classified or pending.
    pub status: ClassificationStatus,
    /// Whether the probabilities came from a calibration record (`false`: raw scores, not probabilities).
    pub calibrated: bool,
    /// task → label → probability (raw when not calibrated); empty when pending.
    pub tasks: BTreeMap<String, BTreeMap<String, f32>>,
    /// One probability per custom label, in request order.
    pub custom: Vec<f32>,
    /// Top `sender_type` label.
    pub sender_type: Option<&'static str>,
    /// Probability of the chosen importance label (`None` when uncalibrated or pending).
    pub confidence: Option<f32>,
    /// Calibrated `important` probability (`None` when uncalibrated or pending).
    pub importance_score: Option<f32>,
    /// The decision.
    pub decision: Decision,
    /// Short reason codes derived from task outputs (only at or above `reason_at`).
    pub reason_codes: Vec<&'static str>,
    /// Taxonomy categories whose calibrated probability reaches the record's `category_at`, in taxonomy order
    /// (P10.11). `None` when not decided: pending, uncalibrated, or a record without a category cut-off.
    pub categories: Option<Vec<&'static str>>,
}

impl CalibratedResult {
    /// The visible `pending` result of a message the model could not classify (any [`ServingError`]).
    pub fn pending(
        active_model_version: &str,
        registry: &TaskRegistry,
        message_revision: u64,
        _why: &ServingError,
    ) -> Self {
        Self {
            model_version: active_model_version.to_owned(),
            taxonomy_version: registry.version(),
            message_revision,
            status: ClassificationStatus::Pending,
            calibrated: false,
            tasks: BTreeMap::new(),
            custom: Vec::new(),
            sender_type: None,
            confidence: None,
            importance_score: None,
            decision: Decision::Pending,
            reason_codes: Vec::new(),
            categories: None,
        }
    }

    /// `classifications.task_outputs` JSON: `{"calibrated": bool, "tasks": {task: {label: p}}}`, plus
    /// `"categories": [label]` once the categories are decided (P10.11).
    pub fn task_outputs_json(&self) -> serde_json::Value {
        let tasks: serde_json::Map<String, serde_json::Value> = self
            .tasks
            .iter()
            .map(|(t, labels)| {
                let m: serde_json::Map<String, serde_json::Value> = labels
                    .iter()
                    .map(|(l, p)| {
                        let r = (f64::from(*p) * 10_000.0).round() / 10_000.0;
                        (l.clone(), serde_json::json!(r))
                    })
                    .collect();
                (t.clone(), serde_json::Value::Object(m))
            })
            .collect();
        let mut out = serde_json::json!({ "calibrated": self.calibrated, "tasks": tasks });
        if let Some(c) = &self.categories {
            out["categories"] = serde_json::json!(c);
        }
        out
    }
}

/// Reason codes from binary tasks (`yes`) and single labels, in this order.
const REASONS: &[(&str, &str, &str)] = &[
    ("security_event", "yes", "security_alert"),
    ("phishing_suspected", "yes", "phishing_suspected"),
    ("action_required", "yes", "action_required"),
    ("reply_expected", "yes", "reply_expected"),
    ("deadline_present", "yes", "deadline"),
    ("urgency", "high", "urgent"),
];

/// Per-message context calibration reads besides the scores.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CalibrationInput {
    /// The state's `truncated` fact ([`crate::Truncation::truncated`]).
    pub truncated: bool,
    /// The user's importance corrections.
    pub corrections: UserCorrections,
}

/// Turns raw [`Classification`]s into [`CalibratedResult`]s with one record (or none: uncalibrated).
#[derive(Clone, Debug)]
pub struct Calibrator {
    registry: TaskRegistry,
    record: Option<Calibration>,
}

impl Calibrator {
    /// With a validated record for the serving model.
    pub fn new(registry: TaskRegistry, record: Calibration) -> Result<Self, CalibrationError> {
        record.validate(&registry)?;
        Ok(Self {
            registry,
            record: Some(record),
        })
    }

    /// Without a record: scores stay raw and every classified message is `needs_review` (cold start, never a
    /// guessed threshold).
    pub fn uncalibrated(registry: TaskRegistry) -> Self {
        Self {
            registry,
            record: None,
        }
    }

    /// The record's model version, when calibrated.
    pub fn model_version(&self) -> Option<&str> {
        self.record.as_ref().map(|r| r.model_version.as_str())
    }

    /// The effective Important cut-off for a user.
    pub fn important_cutoff(&self, corrections: UserCorrections) -> Option<f32> {
        let b = &self.record.as_ref()?.importance;
        let cut = b.important_at + corrections.shift(b.max_user_shift);
        Some(cut.clamp(b.not_important_below, 1.0))
    }

    /// Settles one serving outcome into a committable result: the calibrated classification, or the visible
    /// `pending` result for any serving error (model down, overloaded, shed, delayed, failed, invalid output).
    /// There is no third outcome: a message is never dropped or hidden because the model did not answer (E06).
    pub fn settle(
        &self,
        outcome: &Result<Classification, ServingError>,
        active_model_version: &str,
        message_revision: u64,
        input: CalibrationInput,
    ) -> CalibratedResult {
        match outcome {
            Ok(raw) => self.calibrate(raw, input),
            Err(why) => CalibratedResult::pending(
                active_model_version,
                &self.registry,
                message_revision,
                why,
            ),
        }
    }

    /// Calibrates one raw result. A record measured for another model or task set is not applied: the result is
    /// treated as uncalibrated (`needs_review`), never mapped with the wrong curve.
    pub fn calibrate(&self, raw: &Classification, input: CalibrationInput) -> CalibratedResult {
        let record = self.record.as_ref().filter(|r| {
            r.model_version == raw.model_version && r.taxonomy_version == raw.taxonomy_version
        });
        let mut tasks = BTreeMap::new();
        let fixed = raw.fixed.clone().into_inner();
        for t in self.registry.tasks() {
            let mut labels = BTreeMap::new();
            for l in t.labels {
                let s = fixed
                    .get(t.name)
                    .and_then(|m| m.get(l.name))
                    .copied()
                    .unwrap_or(0.0);
                let p = match record {
                    Some(r) => r.map(t.name, l.name).apply(s),
                    None => s,
                };
                labels.insert(l.name.to_owned(), p);
            }
            tasks.insert(t.name.to_owned(), labels);
        }
        let custom = raw
            .custom
            .iter()
            .map(|s| match record {
                Some(r) => r
                    .maps
                    .get(CUSTOM_KEY)
                    .copied()
                    .unwrap_or(Platt::IDENTITY)
                    .apply(*s),
                None => *s,
            })
            .collect();
        let top = |task: &str| -> Option<&'static str> {
            let spec = self.registry.task(task)?;
            let probs = tasks.get(task)?;
            spec.labels
                .iter()
                .max_by(|a, b| {
                    let pa = probs.get(a.name).copied().unwrap_or(0.0);
                    let pb = probs.get(b.name).copied().unwrap_or(0.0);
                    pa.total_cmp(&pb)
                })
                .map(|l| l.name)
        };
        let sender_type = top("sender_type");
        let p = |task: &str, label: &str| -> f32 {
            tasks
                .get(task)
                .and_then(|m| m.get(label))
                .copied()
                .unwrap_or(0.0)
        };
        let (decision, confidence, importance_score, reason_codes) = match record {
            None => (Decision::NeedsReview, None, None, Vec::new()),
            Some(r) => {
                let band = &r.importance;
                let important = p("importance", "important");
                let cut = self
                    .important_cutoff(input.corrections)
                    .unwrap_or(band.important_at);
                let mut floor = band.not_important_below;
                if input.truncated {
                    floor = (floor - band.truncation_margin).max(0.0);
                }
                let decision = if important >= cut {
                    Decision::Important
                } else if important < floor && top("importance") == Some("not_important") {
                    Decision::NotImportant
                } else {
                    Decision::NeedsReview
                };
                let confidence = match decision {
                    Decision::Important => important,
                    Decision::NotImportant => p("importance", "not_important"),
                    _ => p("importance", "needs_review"),
                };
                let reasons = if decision == Decision::NotImportant {
                    Vec::new()
                } else {
                    REASONS
                        .iter()
                        .filter(|(t, l, _)| {
                            debug_assert!(self.registry.task(t).is_some_and(|s| {
                                s.kind == TaskKind::Binary || s.labels.iter().any(|x| x.name == *l)
                            }));
                            p(t, l) >= band.reason_at
                        })
                        .map(|(_, _, code)| *code)
                        .collect()
                };
                (decision, Some(confidence), Some(important), reasons)
            }
        };
        let categories = record.and_then(|r| r.category_at).map(|at| {
            self.registry
                .task("category")
                .map(|spec| {
                    spec.labels
                        .iter()
                        .filter(|l| p("category", l.name) >= at)
                        .map(|l| l.name)
                        .collect()
                })
                .unwrap_or_default()
        });
        CalibratedResult {
            model_version: raw.model_version.clone(),
            taxonomy_version: raw.taxonomy_version,
            message_revision: raw.message_revision,
            status: ClassificationStatus::Classified,
            calibrated: record.is_some(),
            tasks,
            custom,
            sender_type,
            confidence,
            importance_score,
            decision,
            reason_codes,
            categories,
        }
    }
}
