// SPDX-License-Identifier: AGPL-3.0-only
//! Task registry (P9.03; docs/architecture/decision-engine.md "Fixed task set (taxonomy v1)"): the questions the
//! decision model answers for every message, versioned as `taxonomy_version`, plus the user's custom box labels.
//! Label names and descriptions are the neutral question set the G-06 bake-off used (`g06-questions-1`, written
//! from docs/product/smart-boxes.md before any model ran). The registry only names questions: it decides nothing.

use std::collections::BTreeMap;
use std::fmt;

use crate::preprocess::{clean_text, neutralize_markers};

/// Version of the fixed task set; carried by every classification commit.
pub const TAXONOMY_VERSION: u32 = 1;

/// Custom box labels scored together in one bounded pass (engineering default, not an entitlement).
pub const MAX_CUSTOM_LABELS_PER_PASS: usize = 16;

/// Longest custom label text in characters, after cleaning.
pub const MAX_CUSTOM_LABEL_CHARS: usize = 300;

/// How a task's label scores are read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskKind {
    /// Independent score per label (several can apply).
    MultiLabel,
    /// One label is chosen; scores are per label.
    SingleLabel,
    /// One score: label `yes`.
    Binary,
}

/// One answer option of a task.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Label {
    /// Stable label name (output key).
    pub name: &'static str,
    /// Natural-language description given to the model.
    pub description: &'static str,
}

/// One task of the fixed set.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TaskSpec {
    /// Stable task name (output key).
    pub name: &'static str,
    /// How the scores are read.
    pub kind: TaskKind,
    /// Question given to the model.
    pub prompt: &'static str,
    /// Answer options, in output order.
    pub labels: &'static [Label],
}

const fn l(name: &'static str, description: &'static str) -> Label {
    Label { name, description }
}

const YES: &[Label] = &[l("yes", "the answer is yes")];

const fn binary(name: &'static str, prompt: &'static str) -> TaskSpec {
    TaskSpec {
        name,
        kind: TaskKind::Binary,
        prompt,
        labels: YES,
    }
}

const TAXONOMY_V1: &[TaskSpec] = &[
    TaskSpec {
        name: "category",
        kind: TaskKind::MultiLabel,
        prompt: "Which categories describe this email? Several can apply.",
        labels: &[
            l("personal", "private mail between friends or family"),
            l(
                "business",
                "work mail between colleagues, clients or partners",
            ),
            l(
                "finance",
                "invoices, payments, bank statements, taxes or money",
            ),
            l(
                "security",
                "account security: sign-ins, passwords, verification codes, security alerts",
            ),
            l(
                "incident",
                "an outage, incident or system failure that needs attention",
            ),
            l(
                "receipt",
                "an order confirmation, receipt, shipping or delivery notice",
            ),
            l(
                "promotion",
                "advertising, a sale, a discount or a marketing offer",
            ),
            l(
                "newsletter",
                "a newsletter, digest or regular content subscription",
            ),
            l("social", "notifications from a social network or community"),
            l("support", "a customer support ticket or help request"),
            l("legal", "contracts, legal notices, terms or compliance"),
        ],
    },
    TaskSpec {
        name: "sender_type",
        kind: TaskKind::SingleLabel,
        prompt: "Who sent this email?",
        labels: &[
            l("human", "written personally by a person"),
            l(
                "automated",
                "sent automatically by a system or a bulk mailing",
            ),
            l(
                "mixed",
                "an automated message that carries a person's own text",
            ),
            l("unknown", "the sender cannot be told"),
        ],
    },
    TaskSpec {
        name: "importance",
        kind: TaskKind::SingleLabel,
        prompt: "Should this email be shown as important?",
        labels: &[
            l(
                "important",
                "the recipient should see this soon: it needs an action, a reply or carries critical news",
            ),
            l(
                "not_important",
                "routine or promotional mail that can wait or be skipped",
            ),
            l(
                "needs_review",
                "unclear whether it matters; the recipient should decide",
            ),
        ],
    },
    binary(
        "action_required",
        "Does the recipient need to do something?",
    ),
    binary("reply_expected", "Does the sender expect a reply?"),
    TaskSpec {
        name: "urgency",
        kind: TaskKind::SingleLabel,
        prompt: "How urgent is this email?",
        labels: &[
            l("low", "no time pressure"),
            l("normal", "should be handled in the usual course of days"),
            l("high", "time-critical: today or very soon"),
        ],
    },
    binary(
        "deadline_present",
        "Does the message mention a deadline or due date?",
    ),
    binary("marketing", "Is this marketing or promotional mail?"),
    binary(
        "transactional",
        "Is this a transactional message about an order, account or payment?",
    ),
    binary("security_event", "Is this about an account security event?"),
    binary(
        "phishing_suspected",
        "Is this likely a phishing or scam attempt?",
    ),
];

/// The versioned fixed task set.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TaskRegistry {
    version: u32,
    tasks: &'static [TaskSpec],
}

impl TaskRegistry {
    /// Taxonomy v1 (the only version so far).
    pub fn taxonomy_v1() -> Self {
        Self {
            version: TAXONOMY_VERSION,
            tasks: TAXONOMY_V1,
        }
    }

    /// `taxonomy_version`.
    pub fn version(&self) -> u32 {
        self.version
    }

    /// Tasks in output order.
    pub fn tasks(&self) -> &'static [TaskSpec] {
        self.tasks
    }

    /// One task by name.
    pub fn task(&self, name: &str) -> Option<&'static TaskSpec> {
        self.tasks.iter().find(|t| t.name == name)
    }

    /// Scores one message's fixed pass carries in total.
    pub fn label_count(&self) -> usize {
        self.tasks.iter().map(|t| t.labels.len()).sum()
    }

    /// Checks that `scores` holds exactly this set's tasks and labels, every score finite and in [0, 1].
    pub fn check(&self, scores: &TaskScores) -> Result<(), String> {
        if scores.0.len() != self.tasks.len() {
            return Err(format!(
                "expected {} tasks, got {}",
                self.tasks.len(),
                scores.0.len()
            ));
        }
        for t in self.tasks {
            let Some(labels) = scores.0.get(t.name) else {
                return Err(format!("task {} missing", t.name));
            };
            if labels.len() != t.labels.len() {
                return Err(format!("task {}: label set differs", t.name));
            }
            for l in t.labels {
                match labels.get(l.name) {
                    None => return Err(format!("task {}: label {} missing", t.name, l.name)),
                    Some(s) if !s.is_finite() || !(0.0..=1.0).contains(s) => {
                        return Err(format!(
                            "task {}: label {} score out of [0, 1]",
                            t.name, l.name
                        ));
                    }
                    Some(_) => {}
                }
            }
        }
        Ok(())
    }
}

/// Raw, uncalibrated model scores of one message's fixed pass: task → label → score in [0, 1]. A score is not a
/// probability until calibration (P9.04).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TaskScores(BTreeMap<String, BTreeMap<String, f32>>);

impl TaskScores {
    /// Wraps a task → label → score map.
    pub fn new(scores: BTreeMap<String, BTreeMap<String, f32>>) -> Self {
        Self(scores)
    }

    /// One score.
    pub fn get(&self, task: &str, label: &str) -> Option<f32> {
        self.0.get(task)?.get(label).copied()
    }

    /// The map.
    pub fn into_inner(self) -> BTreeMap<String, BTreeMap<String, f32>> {
        self.0
    }
}

/// Why a custom label was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CustomLabelError {
    /// No `box_id`.
    MissingBoxId,
    /// No text left after cleaning.
    Empty,
    /// Longer than [`MAX_CUSTOM_LABEL_CHARS`] after cleaning.
    TooLong,
}

impl fmt::Display for CustomLabelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::MissingBoxId => "custom label without box id",
            Self::Empty => "custom label is empty",
            Self::TooLong => "custom label is too long",
        })
    }
}

impl std::error::Error for CustomLabelError {}

/// One natural-language label of a custom smart box, scored as an extra task. The text is user data: cleaned
/// (invisible characters dropped, whitespace collapsed to one line, section markers neutralized) and never printed.
#[derive(Clone, PartialEq, Eq)]
pub struct CustomLabel {
    box_id: String,
    box_version: u32,
    text: String,
}

impl CustomLabel {
    /// Cleans and bounds one label.
    pub fn new(
        box_id: impl Into<String>,
        box_version: u32,
        text: &str,
    ) -> Result<Self, CustomLabelError> {
        let box_id = box_id.into();
        if box_id.trim().is_empty() {
            return Err(CustomLabelError::MissingBoxId);
        }
        let one_line = clean_text(text)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let text = neutralize_markers(&one_line);
        if text.is_empty() {
            return Err(CustomLabelError::Empty);
        }
        if text.chars().count() > MAX_CUSTOM_LABEL_CHARS {
            return Err(CustomLabelError::TooLong);
        }
        Ok(Self {
            box_id,
            box_version,
            text,
        })
    }

    /// Owning box.
    pub fn box_id(&self) -> &str {
        &self.box_id
    }

    /// Box definition version (part of the semantic score cache key).
    pub fn box_version(&self) -> u32 {
        self.box_version
    }

    /// Cleaned label text, for the model only.
    pub fn text(&self) -> &str {
        &self.text
    }
}

impl fmt::Debug for CustomLabel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CustomLabel")
            .field("box_id", &self.box_id)
            .field("box_version", &self.box_version)
            .field(
                "text",
                &format_args!("<{} chars>", self.text.chars().count()),
            )
            .finish()
    }
}
