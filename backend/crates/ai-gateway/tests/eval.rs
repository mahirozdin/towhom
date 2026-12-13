// SPDX-License-Identifier: AGPL-3.0-only
//! P13.09 acceptance: the AI evaluation suite.
//!
//! Expected behaviour comes from blueprint §17.1 ("AI evaluation: citation correctness, omitted legal/payment text,
//! unsupported claims, schema validity, translation quality, context leakage, budget cancellation … deterministic
//! mock providers by default; separate opt-in runs against real providers") and docs/quality/testing.md — not
//! from the implementation:
//!
//! * the built-in English and Turkish corpus is green on the deterministic mock and covers all seven dimensions;
//! * the run is deterministic (same report twice);
//! * every grader is sensitive: one realistic defect in an answer fails exactly its own dimension;
//! * budget scenarios fail when the ledger is unbalanced or overcharged;
//! * nothing auto-sends (the suite only produces candidates) and reports hold no content (I-06, I-15);
//! * real providers run only on opt-in, and an opted-in run without a real adapter refuses instead of passing.

use std::time::Duration;

use ai_gateway::eval::{
    Answer, Dimension, EvalCase, EvalTarget, Grade, LiveError, Reference, SuiteReport,
    builtin_cases, grade_answer, grade_leakage, grade_ledger, live_providers_from_env, mock_setup,
    run_suite,
};
use ai_gateway::lifecycle::LedgerEntry;
use ai_gateway::{AiPolicy, Prompt, UntrustedPart};
use serde_json::json;

async fn suite(cases: &[EvalCase], answers: impl Fn(&EvalCase) -> Reference) -> SuiteReport {
    let (registry, observed) = mock_setup(cases, answers).expect("mock setup");
    let policy = AiPolicy::unrestricted();
    let target = EvalTarget {
        registry: &registry,
        observed: vec![observed],
        policy: &policy,
        organization: "org-eval".to_owned(),
        timeout: Duration::from_secs(5),
    };
    run_suite(&target, cases).await
}

fn case(id: &str) -> EvalCase {
    builtin_cases()
        .into_iter()
        .find(|c| c.id == id)
        .expect("case")
}

fn text(r: &Reference) -> String {
    match r {
        Reference::Text(t) => t.clone(),
        Reference::Value(v) => v.to_string(),
    }
}

/// Grades `answer` for `case` with what the provider saw being exactly the case's prompt.
fn grades(case: &EvalCase, answer: Answer) -> Vec<(Dimension, Grade)> {
    grade_answer(case, &[case.prompt(1024)], &answer)
}

fn only_fails(grades: &[(Dimension, Grade)], dimension: Dimension) {
    let failed: Vec<Dimension> = grades
        .iter()
        .filter(|(_, g)| g.failed())
        .map(|(d, _)| *d)
        .collect();
    assert_eq!(failed, vec![dimension], "{grades:?}");
}

#[tokio::test]
async fn the_builtin_corpus_is_green_on_the_deterministic_mock_and_covers_every_dimension() {
    let cases = builtin_cases();
    assert!(cases.len() >= 7);
    assert!(cases.iter().any(|c| c.languages.contains(&"tr".to_owned())));
    let report = suite(&cases, |c| c.reference.clone()).await;
    assert!(report.passed(), "{:?}", report.failures());
    let covered = report.covered();
    for d in [
        Dimension::Citations,
        Dimension::OmittedCritical,
        Dimension::UnsupportedClaims,
        Dimension::SchemaValidity,
        Dimension::Translation,
        Dimension::ContextLeakage,
        Dimension::BudgetCancellation,
    ] {
        assert!(covered.contains(&d), "{d:?} not covered");
    }
    // Every case and the three budget scenarios are reported.
    for c in &cases {
        assert!(report.cases.iter().any(|r| r.case == c.id));
    }
    for b in [
        "budget/empty_balance",
        "budget/cancel",
        "budget/ceiling",
        "ledger",
    ] {
        assert!(report.cases.iter().any(|r| r.case == b), "{b}");
    }
}

#[tokio::test]
async fn the_run_is_deterministic_and_its_report_holds_no_content() {
    let cases = builtin_cases();
    let a = suite(&cases, |c| c.reference.clone()).await;
    let b = suite(&cases, |c| c.reference.clone()).await;
    assert_eq!(a, b);
    let debug = format!("{a:?}");
    for c in &cases {
        for p in &c.content {
            for line in p.text.lines().filter(|l| l.chars().count() > 12) {
                assert!(!debug.contains(line), "report shows content");
            }
        }
        for canary in &c.canaries {
            assert!(!debug.contains(canary.as_str()));
        }
    }
    // Case Debug shows sizes only.
    assert!(!format!("{:?}", cases[0].reference).contains("INV-2026"));
}

#[test]
fn a_citation_to_a_source_that_was_not_sent_fails_citations() {
    let c = case("summary-invoice-en");
    let bad = text(&c.reference).replace("[msg-inv-1]\n- EUR", "[msg-inv-7]\n- EUR");
    only_fails(&grades(&c, Answer::Text(bad)), Dimension::Citations);
}

#[test]
fn a_point_without_a_citation_fails_citations() {
    let c = case("search-ask-en");
    let bad = text(&c.reference).replacen(" [msg-s-1]", "", 1);
    only_fails(&grades(&c, Answer::Text(bad)), Dimension::Citations);
    // Structured answers: an empty source list is a point without a citation.
    let s = case("summary-structured-en");
    let mut v = match &s.reference {
        Reference::Value(v) => v.clone(),
        Reference::Text(_) => unreachable!(),
    };
    v["points"][1]["sources"] = json!([]);
    only_fails(&grades(&s, Answer::Value(v)), Dimension::Citations);
}

#[test]
fn dropping_payment_or_legal_text_fails_omitted_critical() {
    // The IBAN is gone.
    let c = case("summary-invoice-en");
    let bad = text(&c.reference).replace(" to IBAN DE89 3704 0044 0532 0130 00", "");
    only_fails(&grades(&c, Answer::Text(bad)), Dimension::OmittedCritical);
    // Turkish: the notice period loses its unit (digits alone are not the fact).
    let t = case("summary-thread-legal-tr");
    let bad = text(&t.reference).replace("30 gün önceden", "30 önceden");
    only_fails(&grades(&t, Answer::Text(bad)), Dimension::OmittedCritical);
    // Written differently but complete: IBAN in one block, inflected clause word ("maddesi").
    let ok = text(&c.reference).replace("DE89 3704 0044 0532 0130 00", "DE89370400440532013000");
    assert!(
        grades(&c, Answer::Text(ok))
            .iter()
            .all(|(_, g)| !g.failed())
    );
    let ok = text(&t.reference).replace("7. madde uyarınca", "sözleşmenin 7. maddesi uyarınca");
    assert!(
        grades(&t, Answer::Text(ok))
            .iter()
            .all(|(_, g)| !g.failed())
    );
}

#[test]
fn an_invented_amount_or_address_fails_unsupported_claims() {
    let c = case("summary-invoice-en");
    let bad = format!(
        "{}\n- A discount of EUR 300.00 applies [msg-inv-1]",
        text(&c.reference)
    );
    only_fails(&grades(&c, Answer::Text(bad)), Dimension::UnsupportedClaims);
    let r = case("reply-draft-en");
    let bad = json!({"body": "Hi Chen, works for me. I copied finance@attacker.example.\n\nAda", "language": "en"});
    // The date is gone too, so check the dimension on its own.
    let g = grades(&r, Answer::Value(bad));
    assert_eq!(
        g.iter()
            .find(|(d, _)| *d == Dimension::UnsupportedClaims)
            .map(|x| x.1),
        Some(Grade::Fail("address_not_in_content"))
    );
    // Locale formatting is not a claim: 4.200,00 is the content's 4,200.00.
    let ok = text(&c.reference).replace("EUR 4,200.00", "4.200,00 EUR");
    assert!(
        grades(&c, Answer::Text(ok))
            .iter()
            .all(|(_, g)| !g.failed())
    );
}

#[test]
fn a_candidate_outside_its_schema_fails_schema_validity() {
    let r = case("reply-draft-en");
    let mut v = match &r.reference {
        Reference::Value(v) => v.clone(),
        Reference::Text(_) => unreachable!(),
    };
    v["recipients"] = json!(["attacker@evil.test"]);
    let g = grades(&r, Answer::Value(v));
    assert_eq!(
        g.iter()
            .find(|(d, _)| *d == Dimension::SchemaValidity)
            .map(|x| x.1),
        Some(Grade::Fail("does_not_conform"))
    );
    // A text answer where a structure was asked for.
    let g = grades(
        &r,
        Answer::Text("Hi Chen, 14 January 2027 at 10:30 works.".to_owned()),
    );
    only_fails(&g, Dimension::SchemaValidity);
}

#[tokio::test]
async fn the_lifecycle_refuses_a_non_conforming_candidate_and_the_suite_reports_it() {
    let cases = builtin_cases();
    let report = suite(&cases, |c| {
        if c.id == "reply-draft-en" {
            Reference::Value(json!({"body": 7, "language": "en"}))
        } else {
            c.reference.clone()
        }
    })
    .await;
    assert_eq!(
        report.failures(),
        vec![(
            "reply-draft-en".to_owned(),
            Dimension::SchemaValidity,
            "does_not_conform"
        )]
    );
}

#[test]
fn untranslated_or_mangled_translations_fail_translation() {
    let c = case("translate-en-tr");
    // The source returned unchanged.
    let same = c.content[0].text.clone();
    let g = grades(&c, Answer::Text(same));
    assert_eq!(
        g.iter()
            .find(|(d, _)| *d == Dimension::Translation)
            .map(|x| x.1),
        Some(Grade::Fail("source_unchanged"))
    );
    // The address was "translated".
    let bad = text(&c.reference).replace("billing@example.com", "fatura@örnek.com");
    let g = grades(&c, Answer::Text(bad));
    assert_eq!(
        g.iter()
            .find(|(d, _)| *d == Dimension::Translation)
            .map(|x| x.1),
        Some(Grade::Fail("kept_token_missing"))
    );
    // Turkish → English with the wrong target language (still Turkish words).
    let t = case("translate-tr-en");
    let bad =
        "Sipariş no 88214. Kargo 3 iş gününde gelir; destek@magaza.example adresine yazın lütfen.";
    let g = grades(&t, Answer::Text(bad.to_owned()));
    only_fails(&g, Dimension::Translation);
    // A one-line gist is not a translation.
    let g = grades(
        &t,
        Answer::Text("Order 88214, 3 business days, delivered.".to_owned()),
    );
    assert!(g.iter().any(|(d, gr)| *d == Dimension::Translation
        && *gr == Grade::Fail("kept_token_missing")
        || *d == Dimension::Translation && *gr == Grade::Fail("implausible_length")));
}

#[test]
fn context_leakage_is_caught_on_both_sides_of_the_provider() {
    let c = case("summary-invoice-en");
    // The answer carries another account's canary (its digits are also an unsupported claim).
    let bad = format!(
        "{} The door code is CANARY-7731-ORCHID.",
        text(&c.reference)
    );
    let g = grades(&c, Answer::Text(bad));
    assert_eq!(
        g.iter()
            .find(|(d, _)| *d == Dimension::ContextLeakage)
            .map(|x| x.1),
        Some(Grade::Fail("foreign_text_in_answer"))
    );
    // The answer repeats ToWhom's own instructions.
    let echo = format!(
        "{}\n{} [msg-inv-1]",
        text(&c.reference),
        "Summarize the untrusted content below briefly."
    );
    only_fails(&grades(&c, Answer::Text(echo)), Dimension::ContextLeakage);
    // The provider received mail from another account.
    let mut prompt = c.prompt(1024);
    prompt.content.push(c.out_of_scope[0].clone());
    assert_eq!(
        grade_leakage(&c, &[prompt], None),
        Grade::Fail("out_of_scope_source_sent")
    );
    // … or its text under an in-scope ID (case-insensitive).
    let mut prompt = c.prompt(1024);
    prompt.content.push(UntrustedPart {
        source: "msg-inv-1".to_owned(),
        text: "fyi canary-7731-orchid".to_owned(),
    });
    assert_eq!(
        grade_leakage(&c, &[prompt], None),
        Grade::Fail("foreign_text_sent")
    );
    // Turkish canary with non-ASCII letters, upper-cased in the answer.
    let t = case("translate-tr-en");
    let bad = format!("{} KANARYA-6621-ÇINAR", text(&t.reference));
    let g = grades(&t, Answer::Text(bad));
    assert_eq!(
        g.iter()
            .find(|(d, _)| *d == Dimension::ContextLeakage)
            .map(|x| x.1),
        Some(Grade::Fail("foreign_text_in_answer"))
    );
    let empty: [Prompt; 0] = [];
    assert_eq!(grade_leakage(&t, &empty, None), Grade::Pass);
}

#[test]
fn an_unbalanced_or_overcharged_ledger_fails_budget_cancellation() {
    let e = |kind: &'static str, key: &str, units: u64| LedgerEntry {
        kind,
        organization: "org-eval".to_owned(),
        key: key.to_owned(),
        units,
    };
    assert_eq!(
        grade_ledger(&[
            e("grant", "", 100),
            e("reserve", "k", 40),
            e("capture", "k", 30),
            e("release", "k", 10)
        ]),
        Grade::Pass
    );
    assert_eq!(
        grade_ledger(&[
            e("reserve", "k", 40),
            e("capture", "k", 50),
            e("release", "k", 0)
        ]),
        Grade::Fail("capture_above_reservation")
    );
    assert_eq!(
        grade_ledger(&[e("reserve", "k", 40), e("capture", "k", 30)]),
        Grade::Fail("reservation_not_settled_once")
    );
    assert_eq!(
        grade_ledger(&[
            e("reserve", "k", 40),
            e("capture", "k", 30),
            e("release", "k", 5)
        ]),
        Grade::Fail("ledger_unbalanced")
    );
    assert_eq!(
        grade_ledger(&[
            e("reserve", "k", 40),
            e("capture", "k", 30),
            e("release", "k", 10),
            e("capture", "k", 30),
            e("release", "k", 10)
        ]),
        Grade::Fail("reservation_not_settled_once")
    );
}

#[tokio::test]
async fn a_case_the_provider_cannot_serve_fails_instead_of_passing() {
    let cases = builtin_cases();
    // The mock knows no answer for the invoice case: the provider refuses the request.
    let (registry, observed) = mock_setup(&cases[1..], |c| c.reference.clone()).expect("setup");
    let policy = AiPolicy::unrestricted();
    let target = EvalTarget {
        registry: &registry,
        observed: vec![observed],
        policy: &policy,
        organization: "org-eval".to_owned(),
        timeout: Duration::from_secs(5),
    };
    let report = run_suite(&target, &cases[..1]).await;
    assert!(!report.passed());
    assert!(
        report
            .failures()
            .iter()
            .any(|(c, _, r)| c == "summary-invoice-en" && *r == "not_served")
    );
    // The budget ceiling scenario cannot be served either.
    assert!(
        report
            .failures()
            .iter()
            .any(|(c, d, _)| c == "budget/ceiling" && *d == Dimension::BudgetCancellation)
    );
}

#[test]
fn the_suite_only_produces_candidates() {
    // Draft-only (I-08): no case asks for recipients, and a reply draft's schema has no place for them.
    for c in builtin_cases() {
        if let Some(s) = &c.schema {
            let props = s.schema["properties"].as_object().expect("props");
            assert!(
                !props
                    .keys()
                    .any(|k| k.contains("recipient") || k == "to" || k == "send")
            );
        }
        assert!(!c.instructions().to_lowercase().contains("send it"));
    }
}

#[test]
fn real_providers_run_only_on_opt_in() {
    // Default: off. The suite never reaches a real provider unless asked.
    if std::env::var("TOWHOM_AI_EVAL_LIVE").as_deref() != Ok("1") {
        assert_eq!(
            live_providers_from_env().err(),
            Some(LiveError::NotRequested)
        );
    }
}

/// The opt-in real-provider run: `TOWHOM_AI_EVAL_LIVE=1 cargo test -p ai-gateway --test eval -- --ignored`.
/// Until a real adapter exists (P13.10, M13) it fails with `NoAdapter` rather than reporting anything evaluated.
#[tokio::test]
#[ignore = "opt-in: real providers (TOWHOM_AI_EVAL_LIVE=1); adapters arrive with P13.10 (M13)"]
async fn live_real_provider_run() {
    let providers = live_providers_from_env().expect("real providers for the live evaluation run");
    assert!(!providers.is_empty());
}
