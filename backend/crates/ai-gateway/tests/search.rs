// SPDX-License-Identifier: AGPL-3.0-only
//! P13.07 acceptance: AI search in the gateway.
//!
//! Expected behaviour comes from blueprint §8.8 / docs/architecture/sync.md ("AI search"),
//! docs/architecture/ai-gateway.md ("AI features": answer with source references and a completeness indicator;
//! `searched_scope` + `coverage`, never "all mail" on a partly covered archive) and .claude/rules/ai-agents.md — not
//! from the implementation:
//!
//! * candidates are the lexical ones (local index + provider search), each once, capped; a cut is a coverage gap;
//! * the rerank is transient, at request time, on the answering model only (the context never reaches a second
//!   provider); without `rank`, or when the rank call fails, the lexical order stands;
//! * the provider's ranking is untrusted (unknown/repeated IDs dropped, scores clamped);
//! * the answer is built from the best candidates and names them as sources; a managed rank call is reserved and
//!   settled like any call, under its own key, so a retry is never billed twice;
//! * coverage is complete only when the lexical search covered the whole mailbox and nothing was cut or unreadable.

use ai_gateway::lifecycle::{AiOutput, AiRequest, LifecycleError, MemoryLedger, task_instructions};
use ai_gateway::mock::MockProvider;
use ai_gateway::search::{
    Candidate, CoverageGap, MAX_CANDIDATES, Origin, ScopeFacts, SearchCandidate, SearchRun,
    apply_ranking, coverage, merge_candidates, run,
};
use ai_gateway::{
    AiPolicy, ModelCapabilities, ModelId, ModelRegistry, ModelSource, OutputSchema, Prompt,
    ProviderError, RankScore, Selection, SwitchPermission, TaskType,
};
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

const ORG: &str = "org-a";

fn ids(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| (*s).to_owned()).collect()
}

fn id(s: &str) -> ModelId {
    ModelId::parse(s).expect("model id")
}

#[test]
fn candidates_are_merged_once_both_found_first_and_capped() {
    let m = merge_candidates(
        &ids(&["l1", "b1", "l2", "l1", "l3"]),
        &ids(&["p1", "b1", "p2"]),
        MAX_CANDIDATES,
    );
    let got: Vec<(&str, Origin)> = m
        .candidates
        .iter()
        .map(|c| (c.id.as_str(), c.origin))
        .collect();
    assert_eq!(
        got,
        vec![
            ("b1", Origin::Both),
            ("l1", Origin::Local),
            ("p1", Origin::Provider),
            ("l2", Origin::Local),
            ("p2", Origin::Provider),
            ("l3", Origin::Local),
        ]
    );
    assert!(!m.cut);

    let local: Vec<String> = (0..15).map(|i| format!("l{i}")).collect();
    let provider: Vec<String> = (0..15).map(|i| format!("p{i}")).collect();
    let m = merge_candidates(&local, &provider, MAX_CANDIDATES);
    assert_eq!(m.candidates.len(), MAX_CANDIDATES);
    assert!(m.cut);
    // Neither source crowds out the other.
    assert_eq!(
        m.candidates
            .iter()
            .filter(|c| c.origin == Origin::Provider)
            .count(),
        10
    );
    assert!(!merge_candidates(&[], &[], MAX_CANDIDATES).cut);
}

#[test]
fn coverage_is_complete_only_for_a_fully_searched_mailbox() {
    let facts =
        |local_complete, provider_searched, provider_complete, cut, unreadable| ScopeFacts {
            local_complete,
            provider_searched,
            provider_complete,
            cut,
            unreadable,
        };
    // The local index answered the whole mailbox: complete without the provider.
    let c = coverage(&facts(true, false, false, false, 0));
    assert!(c.complete && c.gaps.is_empty());
    // The provider searched the whole mailbox: complete although the device cache is partial.
    assert!(coverage(&facts(false, true, true, false, 0)).complete);
    // Partial local index, provider not searched / partial.
    assert_eq!(
        coverage(&facts(false, false, false, false, 0)).gaps,
        vec![CoverageGap::LocalPartial, CoverageGap::ProviderNotSearched]
    );
    assert_eq!(
        coverage(&facts(false, true, false, false, 0)).gaps,
        vec![CoverageGap::LocalPartial, CoverageGap::ProviderPartial]
    );
    // A cut or an unreadable candidate is never complete.
    let c = coverage(&facts(true, true, true, true, 2));
    assert!(!c.complete);
    assert_eq!(
        c.gaps,
        vec![
            CoverageGap::CandidatesCut,
            CoverageGap::UnreadableCandidates
        ]
    );
    assert_eq!(
        CoverageGap::ProviderNotSearched.as_str(),
        "provider_not_searched"
    );
}

#[test]
fn a_ranking_is_untrusted() {
    let cands: Vec<Candidate> = [
        ("a", Origin::Local),
        ("b", Origin::Provider),
        ("c", Origin::Both),
    ]
    .iter()
    .map(|(i, o)| Candidate {
        id: (*i).to_owned(),
        origin: *o,
    })
    .collect();
    let score = |i: &str, s: f32| RankScore {
        id: i.to_owned(),
        score: s,
    };
    let r = apply_ranking(
        &cands,
        Some(&[
            score("evil", 1.0),
            score("b", 0.4),
            score("c", 7.0),
            score("b", 0.99),
            score("x", f32::NAN),
        ]),
    );
    let got: Vec<(&str, Option<f32>)> = r.iter().map(|r| (r.id.as_str(), r.score)).collect();
    // Unknown IDs dropped, the first score of a repeat counts, clamped to 1, best first; omitted "a" keeps a place.
    assert_eq!(got, vec![("c", Some(1.0)), ("b", Some(0.4)), ("a", None)]);
    assert_eq!(r[0].origin, Origin::Both);
    // No ranking: lexical order.
    let lexical: Vec<String> = apply_ranking(&cands, None)
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(lexical, ids(&["a", "b", "c"]));
}

fn caps(rank: bool) -> ModelCapabilities {
    ModelCapabilities {
        complete: true,
        structured_output: false,
        rank,
        stream: false,
        max_context_tokens: 16000,
        max_output_tokens: 1000,
        languages: vec![],
    }
}

/// `r/ranker` (managed, ranks) on provider `r`, `n/plain` (managed, cannot rank) on provider `n`.
fn world(rank_on_r: bool) -> (ModelRegistry, Arc<MockProvider>) {
    let model = |mid: &str, provider: &str, rank: bool, latency: &str| {
        json!({"id": mid, "provider": provider, "display_name": mid, "source": "managed", "latency": latency,
            "capabilities": {"complete": true, "structured_output": false, "rank": rank, "stream": false,
                             "max_context_tokens": 16000, "max_output_tokens": 1000},
            "pricing": {"pricing_version": "p1", "input_credits_per_1k_tokens": 10,
                        "output_credits_per_1k_tokens": 20}})
    };
    let doc = json!({"models": [model("r/ranker", "r", rank_on_r, "fast"), model("n/plain", "n", false, "slow")]});
    let r = ModelRegistry::from_json(&doc.to_string()).expect("registry");
    let ranker = Arc::new(MockProvider::new("r").with_model(id("r/ranker"), caps(rank_on_r)));
    r.register_provider(ranker.clone());
    r.register_provider(Arc::new(
        MockProvider::new("n").with_model(id("n/plain"), caps(false)),
    ));
    (r, ranker)
}

const QUESTION: &str = "when is the renewal contract due";

/// Seven candidates in lexical order; only the last one is about the renewal contract.
fn candidates() -> Vec<SearchCandidate> {
    let mut v: Vec<SearchCandidate> = (0..6)
        .map(|i| SearchCandidate {
            candidate: Candidate {
                id: format!("m{i}"),
                origin: if i % 2 == 0 {
                    Origin::Local
                } else {
                    Origin::Provider
                },
            },
            text: format!("Lunch menu number {i}: pizza and soup."),
        })
        .collect();
    v.push(SearchCandidate {
        candidate: Candidate {
            id: "m-renewal".to_owned(),
            origin: Origin::Provider,
        },
        text: "The renewal contract is due on Friday; when signed, return it.".to_owned(),
    });
    v
}

fn search(key: &str, selection: Selection) -> SearchRun {
    SearchRun {
        request: AiRequest {
            organization: ORG.to_owned(),
            key: key.to_owned(),
            task: TaskType::Search,
            selection,
            languages: vec![],
            sources: vec![ModelSource::Managed],
            byok_keys: None,
            prompt: Prompt {
                instructions: task_instructions(TaskType::Search, Some(QUESTION), None),
                content: vec![],
                max_output_tokens: 200,
            },
            schema: None,
            permission: SwitchPermission::NotGranted,
            timeout: Duration::from_secs(5),
        },
        question: QUESTION.to_owned(),
        candidates: candidates(),
    }
}

#[tokio::test]
async fn the_answering_model_reranks_transiently_and_answers_from_the_best() {
    let (registry, _) = world(true);
    let ledger = MemoryLedger::new();
    ledger.grant(ORG, 10_000);
    let out = run(
        &registry,
        &AiPolicy::unrestricted(),
        &ledger,
        &search("k-1", Selection::Auto),
        std::future::pending(),
    )
    .await
    .expect("served");
    assert!(out.reranked);
    assert_eq!(out.ranked.len(), 7);
    assert_eq!(out.ranked[0].id, "m-renewal");
    assert!(out.ranked[0].score.expect("scored") > out.ranked[1].score.unwrap_or(0.0));
    assert_eq!(out.answer.model.as_str(), "r/ranker");
    assert!(!out.answer.provider_switched);
    // The answer is built from the best five, best first, and names them.
    assert_eq!(out.answer.sources.len(), 5);
    assert_eq!(out.answer.sources[0], "m-renewal");
    assert!(matches!(out.answer.output, AiOutput::Text(_)));
    // Rank and answer each reserved under their own key and settled; the outcome counts both.
    let keys: Vec<String> = ledger
        .entries()
        .iter()
        .filter(|e| e.kind == "reserve")
        .map(|e| e.key.clone())
        .collect();
    assert_eq!(keys, vec!["k-1#rank".to_owned(), "k-1".to_owned()]);
    let c = out.answer.credits.expect("managed");
    assert_eq!(c.charged, ledger.captured(ORG));
    assert!(c.charged > 0);
    assert_eq!(ledger.balance(ORG), 10_000 - i128::from(c.charged));

    // The same key again: refused before any call, never billed twice.
    let before = ledger.balance(ORG);
    let again = run(
        &registry,
        &AiPolicy::unrestricted(),
        &ledger,
        &search("k-1", Selection::Auto),
        std::future::pending(),
    )
    .await;
    assert!(matches!(again, Err(LifecycleError::Duplicate)), "{again:?}");
    assert_eq!(ledger.balance(ORG), before);
}

#[tokio::test]
async fn without_rank_on_the_answering_model_the_lexical_order_stands() {
    // `n/plain` cannot rank; chosen manually, no other model ever gets the context.
    let (registry, _) = world(true);
    let ledger = MemoryLedger::new();
    ledger.grant(ORG, 10_000);
    let out = run(
        &registry,
        &AiPolicy::unrestricted(),
        &ledger,
        &search("k-2", Selection::Manual(id("n/plain"))),
        std::future::pending(),
    )
    .await
    .expect("served");
    assert!(!out.reranked);
    let order: Vec<&str> = out.ranked.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(order, vec!["m0", "m1", "m2", "m3", "m4", "m5", "m-renewal"]);
    assert!(out.ranked.iter().all(|r| r.score.is_none()));
    assert_eq!(out.answer.model.as_str(), "n/plain");
    assert_eq!(out.answer.sources, ids(&["m0", "m1", "m2", "m3", "m4"]));
    assert!(ledger.entries().iter().all(|e| !e.key.ends_with("#rank")));
}

#[tokio::test]
async fn a_failed_rank_call_keeps_the_lexical_order_and_the_provider() {
    let (registry, ranker) = world(true);
    ranker.fail_next(&id("r/ranker"), ProviderError::Unavailable);
    let ledger = MemoryLedger::new();
    ledger.grant(ORG, 10_000);
    let out = run(
        &registry,
        &AiPolicy::unrestricted(),
        &ledger,
        &search("k-3", Selection::Auto),
        std::future::pending(),
    )
    .await
    .expect("served");
    assert!(!out.reranked);
    assert_eq!(out.ranked[0].id, "m0");
    assert_eq!(out.answer.model.as_str(), "r/ranker");
    assert!(!out.answer.provider_switched);
    // The failed rank call used nothing: its reservation is released in full.
    let rank_capture: u64 = ledger
        .entries()
        .iter()
        .filter(|e| e.key == "k-3#rank" && e.kind == "capture")
        .map(|e| e.units)
        .sum();
    assert_eq!(rank_capture, 0);
}

#[tokio::test]
async fn malformed_searches_reserve_nothing() {
    let (registry, _) = world(true);
    let ledger = MemoryLedger::new();
    ledger.grant(ORG, 10_000);
    let policy = AiPolicy::unrestricted();
    let mut none = search("k-4", Selection::Auto);
    none.candidates.clear();
    let mut many = search("k-5", Selection::Auto);
    many.candidates = (0..=MAX_CANDIDATES)
        .map(|i| SearchCandidate {
            candidate: Candidate {
                id: format!("c{i}"),
                origin: Origin::Local,
            },
            text: "t".to_owned(),
        })
        .collect();
    let mut schema = search("k-6", Selection::Auto);
    schema.request.schema = Some(OutputSchema {
        name: "s".to_owned(),
        schema: json!({"type": "object"}),
    });
    let mut wrong_task = search("k-7", Selection::Auto);
    wrong_task.request.task = TaskType::Summary;
    for s in [none, many, schema, wrong_task] {
        let r = run(&registry, &policy, &ledger, &s, std::future::pending()).await;
        assert!(matches!(r, Err(LifecycleError::InvalidRequest(_))), "{r:?}");
    }
    assert_eq!(ledger.entries().len(), 1);
}
