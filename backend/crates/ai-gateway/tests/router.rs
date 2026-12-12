// SPDX-License-Identifier: AGPL-3.0-only
//! P13.03 acceptance: the auto router, manual selection without quiet substitutes, fallback without a silent
//! provider switch, and organization AI policy.
//!
//! Expected behaviour comes from blueprint §11.1 / docs/architecture/ai-gateway.md ("Auto router considers task
//! type, language, context size, output schema, latency, cost, policy and availability. If a manually selected model
//! fails, context is never sent to a different provider without explicit permission. Organization policy can
//! restrict providers/models or disable AI") and ADR-0010 (deterministic policy evaluation; allowed AI
//! providers/models, BYOK allowed or not; the policy version is auditable) — not from the implementation:
//!
//! * only available models the policy allows, of a source the caller may use, offering the operation, whose window
//!   holds context + output and that serve the requested languages are eligible;
//! * writing tasks pick the fastest tier, reading tasks the cheapest price; models declaring the language rank
//!   before undeclared ones; ties break by model ID (deterministic);
//! * a manual choice is used as is or refused with its reason — never replaced;
//! * after a failure an auto route stays with providers that already had the context; another provider, or any
//!   other model of a manual route, needs explicit permission; refusals are not retried;
//! * AI off, or an unreadable policy (fail closed), refuses every route and empties the model list; lists
//!   intersect; `byok: {"allowed": false}` removes BYOK models; the evaluation names the policy revisions.

use std::sync::Arc;

use ai_gateway::mock::MockProvider;
use ai_gateway::{
    AiPolicy, Fallback, ManualRejection, ModelId, ModelRegistry, ModelSource, NoFallback,
    Operation, PolicyDenial, PolicyRecord, PolicyRef, ProviderError, RouteError, RouteMode,
    RouteRequest, Selection, SwitchPermission, TaskType, Unfit, route,
};

fn id(s: &str) -> ModelId {
    ModelId::parse(s).expect("model id")
}

/// Five models over three providers:
///
/// | model             | provider | source  | latency  | price in/out per 1k | languages | ops                   | ctx  |
/// |-------------------|----------|---------|----------|---------------------|-----------|-----------------------|------|
/// | alpha/fast        | alpha    | managed | fast     | 10 / 10             | en, tr    | complete, stream      | 4000 |
/// | alpha/cheap       | alpha    | managed | slow     | 1 / 1               | (none)    | complete, structured  | 4000 |
/// | beta/mid          | beta     | managed | standard | 5 / 5               | en, tr    | complete, structured  | 8000 |
/// | beta/off          | beta     | managed | fast     | 0 / 0               | en        | complete (disabled)   | 8000 |
/// | gamma/byok        | gamma    | byok    | fast     | —                   | en        | complete, structured  | 2000 |
const DOC: &str = r#"{"models": [
  {"id": "alpha/fast", "provider": "alpha", "display_name": "Alpha fast", "source": "managed", "latency": "fast",
   "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": true,
                    "max_context_tokens": 4000, "max_output_tokens": 500, "languages": ["en", "tr"]},
   "pricing": {"pricing_version": "p1", "input_credits_per_1k_tokens": 10, "output_credits_per_1k_tokens": 10}},
  {"id": "alpha/cheap", "provider": "alpha", "display_name": "Alpha cheap", "source": "managed", "latency": "slow",
   "capabilities": {"complete": true, "structured_output": true, "rank": false, "stream": false,
                    "max_context_tokens": 4000, "max_output_tokens": 500},
   "pricing": {"pricing_version": "p1", "input_credits_per_1k_tokens": 1, "output_credits_per_1k_tokens": 1}},
  {"id": "beta/mid", "provider": "beta", "display_name": "Beta mid", "source": "managed",
   "capabilities": {"complete": true, "structured_output": true, "rank": false, "stream": false,
                    "max_context_tokens": 8000, "max_output_tokens": 1000, "languages": ["en-US", "tr-TR"]},
   "pricing": {"pricing_version": "p1", "input_credits_per_1k_tokens": 5, "output_credits_per_1k_tokens": 5}},
  {"id": "beta/off", "provider": "beta", "display_name": "Beta off", "source": "managed", "latency": "fast",
   "enabled": false,
   "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": false,
                    "max_context_tokens": 8000, "max_output_tokens": 1000, "languages": ["en"]},
   "pricing": {"pricing_version": "p1", "input_credits_per_1k_tokens": 0, "output_credits_per_1k_tokens": 0}},
  {"id": "gamma/byok", "provider": "gamma", "display_name": "Your key", "source": "byok", "latency": "fast",
   "capabilities": {"complete": true, "structured_output": true, "rank": false, "stream": false,
                    "max_context_tokens": 2000, "max_output_tokens": 200, "languages": ["en"]}}
]}"#;

/// The registry with providers `alpha`, `beta` and `gamma` registered (unless left out).
fn registry(without: &[&str]) -> ModelRegistry {
    let r = ModelRegistry::from_json(DOC).expect("valid document");
    for p in ["alpha", "beta", "gamma"] {
        if !without.contains(&p) {
            r.register_provider(Arc::new(MockProvider::new(p)));
        }
    }
    r
}

fn req(task: TaskType) -> RouteRequest {
    RouteRequest {
        task,
        operation: Operation::Complete,
        languages: vec![],
        context_tokens: 1000,
        max_output_tokens: 200,
        sources: vec![ModelSource::Managed],
        selection: Selection::Auto,
    }
}

fn chosen(r: &ModelRegistry, p: &AiPolicy, q: &RouteRequest) -> String {
    route(r, p, q)
        .expect("a route")
        .model()
        .entry
        .id
        .to_string()
}

fn policy(docs: &[(&str, &str)]) -> AiPolicy {
    AiPolicy::from_records(
        docs.iter()
            .enumerate()
            .map(|(i, (kind, doc))| PolicyRecord {
                id: ["p-0", "p-1", "p-2"][i],
                kind,
                revision: 7,
                document: doc,
            }),
    )
}

#[test]
fn the_auto_router_weighs_task_latency_cost_language_size_schema_and_availability() {
    let r = registry(&[]);
    let open = AiPolicy::unrestricted();

    // Writing: the fastest tier wins (beta/off is faster still but switched off).
    assert_eq!(chosen(&r, &open, &req(TaskType::Compose)), "alpha/fast");
    assert_eq!(chosen(&r, &open, &req(TaskType::ReplyDraft)), "alpha/fast");
    assert_eq!(chosen(&r, &open, &req(TaskType::Search)), "alpha/fast");
    // Reading: the cheapest price wins (alpha/cheap: 1 + 1 credits vs beta/mid 5 + 5, alpha/fast 10 + 10).
    assert_eq!(chosen(&r, &open, &req(TaskType::Summary)), "alpha/cheap");

    // The full fallback order of a reading task: cost, then latency, then ID.
    let summary = route(&r, &open, &req(TaskType::Summary)).expect("route");
    assert_eq!(summary.mode(), RouteMode::Auto);
    assert_eq!(
        summary.order(),
        [id("alpha/cheap"), id("beta/mid"), id("alpha/fast")]
    );
    assert_eq!(summary.registry_revision(), r.listing().revision);

    // Language: a model declaring Turkish ranks before one that declares nothing ("tr-TR" ↔ "tr" by primary
    // subtag); a model declaring only English is out.
    let mut tr = req(TaskType::Translate);
    tr.languages = vec!["tr".into(), "EN".into()];
    assert_eq!(chosen(&r, &open, &tr), "beta/mid");
    let mut de = req(TaskType::Compose);
    de.languages = vec!["de".into()];
    assert_eq!(
        chosen(&r, &open, &de),
        "alpha/cheap",
        "only the model declaring no language list is left"
    );

    // Output schema: only structured-output models (alpha/fast cannot).
    let mut schema = req(TaskType::Compose);
    schema.operation = Operation::StructuredOutput;
    assert_eq!(
        chosen(&r, &open, &schema),
        "beta/mid",
        "standard before slow"
    );

    // Context size: 3900 + 200 exceeds the 4000 windows; only beta/mid (8000) holds it.
    let mut big = req(TaskType::Compose);
    big.context_tokens = 3900;
    assert_eq!(chosen(&r, &open, &big), "beta/mid");
    big.context_tokens = 7900;
    assert_eq!(
        route(&r, &open, &big).err(),
        Some(RouteError::NoEligibleModel)
    );

    // Availability: provider alpha not configured here → beta.
    let no_alpha = registry(&["alpha"]);
    assert_eq!(
        chosen(&no_alpha, &open, &req(TaskType::Compose)),
        "beta/mid"
    );

    // Sources: BYOK only when the caller may use it; then it costs no credits and is fast.
    let mut byok = req(TaskType::Summary);
    byok.sources = vec![ModelSource::Managed, ModelSource::Byok];
    assert_eq!(chosen(&r, &open, &byok), "gamma/byok");
    byok.sources = vec![];
    assert_eq!(
        route(&r, &open, &byok).err(),
        Some(RouteError::NoEligibleModel)
    );

    // Deterministic: the same request always gives the same order.
    let a = route(&r, &open, &tr).expect("route").order();
    for _ in 0..5 {
        assert_eq!(route(&r, &open, &tr).expect("route").order(), a);
    }
}

#[test]
fn a_manual_choice_is_used_or_refused_never_replaced() {
    let r = registry(&["gamma"]);
    let open = AiPolicy::unrestricted();
    let manual = |m: &str| RouteRequest {
        selection: Selection::Manual(id(m)),
        ..req(TaskType::Compose)
    };

    // Not the auto pick (alpha/fast), but the user's.
    let route_ = route(&r, &open, &manual("beta/mid")).expect("route");
    assert_eq!(route_.mode(), RouteMode::Manual);
    assert_eq!(route_.model().entry.id, id("beta/mid"));
    assert_eq!(route_.order()[0], id("beta/mid"));

    let refused = |_: &str, q: RouteRequest, p: &AiPolicy| route(&r, p, &q).err();
    use ai_gateway::registry::ResolveError as R;
    assert_eq!(
        refused("nope/x", manual("nope/x"), &open),
        Some(RouteError::Manual(ManualRejection::Unavailable(
            R::UnknownModel
        )))
    );
    assert_eq!(
        refused("beta/off", manual("beta/off"), &open),
        Some(RouteError::Manual(ManualRejection::Unavailable(
            R::Disabled
        )))
    );
    let mut with_byok = manual("gamma/byok");
    with_byok.sources.push(ModelSource::Byok);
    assert_eq!(
        refused("gamma/byok", with_byok, &open),
        Some(RouteError::Manual(ManualRejection::Unavailable(
            R::ProviderMissing
        )))
    );
    assert_eq!(
        refused("gamma/byok", manual("gamma/byok"), &open),
        Some(RouteError::Manual(ManualRejection::Unavailable(
            R::ProviderMissing
        )))
    );
    let mut schema = manual("alpha/fast");
    schema.operation = Operation::StructuredOutput;
    assert_eq!(
        refused("alpha/fast", schema, &open),
        Some(RouteError::Manual(ManualRejection::Unfit(Unfit::Operation)))
    );
    let mut big = manual("alpha/fast");
    big.context_tokens = 3900;
    assert_eq!(
        refused("alpha/fast", big, &open),
        Some(RouteError::Manual(ManualRejection::Unfit(
            Unfit::ContextTooLarge
        )))
    );
    let only_beta = policy(&[("ai_models", r#"{"allowed_providers": ["beta"]}"#)]);
    assert_eq!(
        refused("alpha/fast", manual("alpha/fast"), &only_beta),
        Some(RouteError::Manual(ManualRejection::Policy(
            PolicyDenial::ProviderNotAllowed
        )))
    );
    let mut source = manual("alpha/fast");
    source.sources = vec![ModelSource::Byok];
    assert_eq!(
        refused("alpha/fast", source, &open),
        Some(RouteError::Manual(ManualRejection::Unfit(Unfit::Source)))
    );
}

#[test]
fn fallback_never_switches_the_provider_silently() {
    let r = registry(&[]);
    let open = AiPolicy::unrestricted();

    // Auto, reading task: alpha/cheap → (fails) → beta/mid is another provider: permission first.
    let mut auto = route(&r, &open, &req(TaskType::Summary)).expect("route");
    assert_eq!(
        auto.fallback(&r, ProviderError::Unavailable, SwitchPermission::NotGranted),
        Err(NoFallback::NeedsPermission {
            model: id("beta/mid"),
            provider: "beta".into()
        })
    );
    assert_eq!(
        auto.model().entry.id,
        id("alpha/cheap"),
        "nothing moved without permission"
    );
    assert_eq!(
        auto.fallback(&r, ProviderError::Timeout, SwitchPermission::Granted),
        Ok(Fallback {
            model: id("beta/mid"),
            provider_switched: true
        })
    );
    assert_eq!(auto.model().entry.id, id("beta/mid"));
    // Next is alpha/fast: alpha already had this context, so no new permission and no switch reported.
    assert_eq!(
        auto.fallback(
            &r,
            ProviderError::RateLimited { retry_after_s: 3 },
            SwitchPermission::NotGranted
        ),
        Ok(Fallback {
            model: id("alpha/fast"),
            provider_switched: false
        })
    );
    assert_eq!(
        auto.fallback(&r, ProviderError::Unavailable, SwitchPermission::Granted),
        Err(NoFallback::Exhausted)
    );

    // Auto, writing task: alpha/fast → alpha/cheap is the same provider (allowed without asking)?
    // Order: alpha/fast (fast), beta/mid (standard), alpha/cheap (slow) → next is beta: permission.
    let mut write = route(&r, &open, &req(TaskType::Compose)).expect("route");
    assert_eq!(
        write.order(),
        [id("alpha/fast"), id("beta/mid"), id("alpha/cheap")]
    );
    assert!(matches!(
        write.fallback(&r, ProviderError::Unavailable, SwitchPermission::NotGranted),
        Err(NoFallback::NeedsPermission { .. })
    ));
    // Under a policy allowing only alpha, the next is alpha/cheap: same provider, no permission needed.
    let only_alpha = policy(&[("ai_models", r#"{"allowed_providers": ["alpha"]}"#)]);
    let mut alpha = route(&r, &only_alpha, &req(TaskType::Compose)).expect("route");
    assert_eq!(
        alpha.fallback(&r, ProviderError::Unavailable, SwitchPermission::NotGranted),
        Ok(Fallback {
            model: id("alpha/cheap"),
            provider_switched: false
        })
    );

    // Manual: not even another model of the same provider without permission.
    let manual = RouteRequest {
        selection: Selection::Manual(id("alpha/fast")),
        ..req(TaskType::Compose)
    };
    let mut m = route(&r, &only_alpha, &manual).expect("route");
    assert_eq!(
        m.fallback(&r, ProviderError::Unavailable, SwitchPermission::NotGranted),
        Err(NoFallback::NeedsPermission {
            model: id("alpha/cheap"),
            provider: "alpha".into()
        })
    );
    assert_eq!(m.model().entry.id, id("alpha/fast"));
    assert_eq!(
        m.fallback(&r, ProviderError::Unavailable, SwitchPermission::Granted),
        Ok(Fallback {
            model: id("alpha/cheap"),
            provider_switched: false
        })
    );

    // Refusals and malformed requests are never retried elsewhere, permission or not.
    for e in [ProviderError::Refused, ProviderError::InvalidRequest] {
        let mut q = route(&r, &open, &req(TaskType::Summary)).expect("route");
        assert_eq!(
            q.fallback(&r, e, SwitchPermission::Granted),
            Err(NoFallback::NotRetryable)
        );
    }

    // A fallback model that went away meanwhile is skipped.
    let mut gone = route(&r, &open, &req(TaskType::Summary)).expect("route");
    r.remove(&id("beta/mid")).expect("remove");
    assert_eq!(
        gone.fallback(&r, ProviderError::Unavailable, SwitchPermission::NotGranted),
        Ok(Fallback {
            model: id("alpha/fast"),
            provider_switched: false
        })
    );
}

#[test]
fn organization_policy_restricts_or_disables_ai_and_fails_closed() {
    let r = registry(&[]);
    let all = r.listing();
    let ids = |p: &AiPolicy| -> Vec<String> {
        p.narrow_listing(all.clone())
            .models
            .iter()
            .map(|m| m.entry.id.to_string())
            .collect()
    };
    let every = [
        "alpha/cheap",
        "alpha/fast",
        "beta/mid",
        "beta/off",
        "gamma/byok",
    ];
    assert_eq!(ids(&AiPolicy::unrestricted()), every);
    assert!(AiPolicy::unrestricted().ai_enabled());

    // AI off: nothing listed, nothing routed — auto or manual.
    let off = policy(&[("ai_models", r#"{"ai_enabled": false}"#)]);
    assert!(!off.ai_enabled());
    assert!(ids(&off).is_empty());
    assert_eq!(
        off.narrow_listing(all.clone()).revision,
        all.revision,
        "the revision stays the registry's"
    );
    assert_eq!(
        route(&r, &off, &req(TaskType::Compose)).err(),
        Some(RouteError::Policy(PolicyDenial::AiDisabled))
    );
    let manual = RouteRequest {
        selection: Selection::Manual(id("alpha/fast")),
        ..req(TaskType::Compose)
    };
    assert_eq!(
        route(&r, &off, &manual).err(),
        Some(RouteError::Policy(PolicyDenial::AiDisabled))
    );

    // Fail closed: malformed JSON, a wrong type or an unknown field turns AI off.
    for bad in [
        r#"{"ai_enabled": "no"}"#,
        r#"{"allowed_modles": ["alpha/fast"]}"#,
        "not json",
        "[]",
    ] {
        let p = policy(&[("ai_models", bad)]);
        assert_eq!(
            route(&r, &p, &req(TaskType::Compose)).err(),
            Some(RouteError::Policy(PolicyDenial::PolicyInvalid)),
            "{bad}"
        );
        assert!(ids(&p).is_empty(), "{bad}");
    }
    let bad_byok = policy(&[("byok", r#"{"allowed": "yes"}"#)]);
    assert!(!bad_byok.ai_enabled());

    // Provider, model and source lists; several documents intersect.
    assert_eq!(
        ids(&policy(&[(
            "ai_models",
            r#"{"allowed_providers": ["beta"]}"#
        )])),
        ["beta/mid", "beta/off"]
    );
    assert_eq!(
        ids(&policy(&[(
            "ai_models",
            r#"{"allowed_models": ["alpha/fast", "gamma/byok"]}"#
        )])),
        ["alpha/fast", "gamma/byok"]
    );
    assert_eq!(
        ids(&policy(&[(
            "ai_models",
            r#"{"allowed_sources": ["byok"]}"#
        )])),
        ["gamma/byok"]
    );
    assert!(ids(&policy(&[("ai_models", r#"{"allowed_models": []}"#)])).is_empty());
    let both = policy(&[
        ("ai_models", r#"{"allowed_providers": ["alpha", "beta"]}"#),
        ("ai_models", r#"{"allowed_providers": ["beta", "gamma"]}"#),
    ]);
    assert_eq!(ids(&both), ["beta/mid", "beta/off"]);
    assert_eq!(
        chosen(&r, &both, &req(TaskType::Compose)),
        "beta/mid",
        "the router only picks what the policy allows"
    );
    let one_off = policy(&[
        ("ai_models", r#"{"ai_enabled": true}"#),
        ("ai_models", r#"{"ai_enabled": false}"#),
    ]);
    assert!(!one_off.ai_enabled());

    // BYOK off; BYOK explicitly on changes nothing.
    let no_byok = policy(&[("byok", r#"{"allowed": false}"#)]);
    assert_eq!(
        ids(&no_byok),
        ["alpha/cheap", "alpha/fast", "beta/mid", "beta/off"]
    );
    assert_eq!(ids(&policy(&[("byok", r#"{"allowed": true}"#)])), every);
    let mut byok_req = req(TaskType::Summary);
    byok_req.sources = vec![ModelSource::Managed, ModelSource::Byok];
    assert_eq!(chosen(&r, &no_byok, &byok_req), "alpha/cheap");

    // Other kinds are not AI policy; the evaluation records what it used.
    let p = policy(&[
        ("ai_models", r#"{"allowed_providers": ["alpha"]}"#),
        ("retention", r#"{"days": 30}"#),
        ("byok", r#"{"allowed": true}"#),
    ]);
    assert_eq!(
        p.refs(),
        [
            PolicyRef {
                id: "p-0".into(),
                kind: "ai_models".into(),
                revision: 7
            },
            PolicyRef {
                id: "p-2".into(),
                kind: "byok".into(),
                revision: 7
            },
        ]
    );
    assert_eq!(
        route(&r, &p, &req(TaskType::Compose))
            .expect("route")
            .policy_refs(),
        p.refs()
    );
}
