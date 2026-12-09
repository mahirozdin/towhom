// SPDX-License-Identifier: AGPL-3.0-only
//! P9.03 acceptance: the task registry (docs/architecture/decision-engine.md "Fixed task set (taxonomy v1)").
//! The fixed task set is exactly the eleven taxonomy v1 tasks of the decision-engine rule, in that order; custom
//! box labels are user text, so they are cleaned and bounded before they reach the model, and never printed.

use decision_engine::{
    CustomLabel, CustomLabelError, MAX_CUSTOM_LABEL_CHARS, MAX_CUSTOM_LABELS_PER_PASS,
    TAXONOMY_VERSION, TaskKind, TaskRegistry,
};

#[test]
fn taxonomy_v1_is_the_fixed_eleven_task_set_in_rule_order() {
    let registry = TaskRegistry::taxonomy_v1();
    assert_eq!(TAXONOMY_VERSION, 1);
    assert_eq!(registry.version(), 1);
    let names: Vec<&str> = registry.tasks().iter().map(|t| t.name).collect();
    assert_eq!(
        names,
        [
            "category",
            "sender_type",
            "importance",
            "action_required",
            "reply_expected",
            "urgency",
            "deadline_present",
            "marketing",
            "transactional",
            "security_event",
            "phishing_suspected",
        ]
    );
}

fn labels(registry: &TaskRegistry, task: &str) -> Vec<&'static str> {
    registry
        .task(task)
        .expect("task exists")
        .labels
        .iter()
        .map(|l| l.name)
        .collect()
}

#[test]
fn label_sets_follow_the_smart_boxes_taxonomy() {
    let r = TaskRegistry::taxonomy_v1();
    assert_eq!(r.task("category").unwrap().kind, TaskKind::MultiLabel);
    assert_eq!(
        labels(&r, "category"),
        [
            "personal",
            "business",
            "finance",
            "security",
            "incident",
            "receipt",
            "promotion",
            "newsletter",
            "social",
            "support",
            "legal"
        ]
    );
    assert_eq!(r.task("sender_type").unwrap().kind, TaskKind::SingleLabel);
    assert_eq!(
        labels(&r, "sender_type"),
        ["human", "automated", "mixed", "unknown"]
    );
    assert_eq!(
        labels(&r, "importance"),
        ["important", "not_important", "needs_review"]
    );
    assert_eq!(labels(&r, "urgency"), ["low", "normal", "high"]);
    for task in [
        "action_required",
        "reply_expected",
        "deadline_present",
        "marketing",
        "transactional",
        "security_event",
        "phishing_suspected",
    ] {
        assert_eq!(r.task(task).unwrap().kind, TaskKind::Binary, "{task}");
        assert_eq!(labels(&r, task), ["yes"], "{task}");
    }
    assert!(r.task("spam_score").is_none());
    for t in r.tasks() {
        assert!(!t.prompt.is_empty(), "{}", t.name);
        for l in t.labels {
            assert!(!l.description.is_empty(), "{}.{}", t.name, l.name);
        }
        let mut seen: Vec<&str> = t.labels.iter().map(|l| l.name).collect();
        seen.sort_unstable();
        seen.dedup();
        assert_eq!(seen.len(), t.labels.len(), "duplicate label in {}", t.name);
    }
    assert_eq!(r.label_count(), 11 + 4 + 3 + 3 + 7);
}

#[test]
fn custom_labels_are_cleaned_and_bounded() {
    let l = CustomLabel::new(
        "box_01",
        3,
        "  a customer\u{200B} asks\n\tfor [BODY] payment\u{202E}  ",
    )
    .expect("valid");
    assert_eq!(l.text(), "a customer asks for (BODY) payment");
    assert_eq!(l.box_id(), "box_01");
    assert_eq!(l.box_version(), 3);

    assert_eq!(
        CustomLabel::new("box_01", 1, " \u{200B}\n "),
        Err(CustomLabelError::Empty)
    );
    assert_eq!(
        CustomLabel::new("", 1, "invoices"),
        Err(CustomLabelError::MissingBoxId)
    );
    let long = "x".repeat(MAX_CUSTOM_LABEL_CHARS + 1);
    assert_eq!(
        CustomLabel::new("box_01", 1, &long),
        Err(CustomLabelError::TooLong)
    );
    let exact = "ü".repeat(MAX_CUSTOM_LABEL_CHARS);
    assert!(CustomLabel::new("box_01", 1, &exact).is_ok());
    const { assert!(MAX_CUSTOM_LABELS_PER_PASS >= 1) };
}

#[test]
fn custom_label_debug_never_prints_the_text() {
    let l = CustomLabel::new("box_01", 1, "salary negotiation with Ayşe").unwrap();
    let shown = format!("{l:?}");
    assert!(!shown.contains("salary"), "{shown}");
    assert!(shown.contains("box_01"));
}
