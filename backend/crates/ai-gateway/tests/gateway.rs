// SPDX-License-Identifier: AGPL-3.0-only
//! P13.02 acceptance: the model-agnostic gateway interface, the dynamic model registry and the deterministic mock
//! provider.
//!
//! Expected behaviour comes from blueprint §11.1 / docs/architecture/ai-gateway.md ("Model-agnostic interface:
//! `complete`, `structured_output`, `rank` (transient), `stream`, `estimate_usage`, `capabilities`. Model IDs and
//! prices come from a dynamic registry; nothing is hardcoded"), §11.4 (credits are fixed-precision integer units
//! with versioned pricing; BYOK never consumes credits) and I-06 (no prompt or body in logs) — not from the
//! implementation:
//!
//! * the registry starts empty and is filled from a configuration document; it can be replaced, extended and
//!   shrunk at runtime, every change bumps its revision, and an invalid change leaves the previous models intact;
//! * a document is refused when an ID is malformed or repeated, a managed model has no price, a BYOK model has one,
//!   a model offers no operation, its output limit exceeds its context, or it carries an unknown field;
//! * a model is available only when enabled and its provider is registered; resolving names the reason otherwise;
//! * the mock provider is deterministic (same model + prompt ⇒ same output, different prompt ⇒ different output),
//!   honours each model's capabilities and limits, streams exactly the text `complete` returns and stops when the
//!   consumer stops, ranks lexically and transiently, fills a requested object schema, and can be told to fail;
//! * `Debug` of prompts and outputs never shows their text.

use std::ops::ControlFlow;
use std::sync::Arc;

use ai_gateway::mock::MockProvider;
use ai_gateway::{
    FinishReason, ModelCapabilities, ModelEntry, ModelId, ModelPricing, ModelProvider,
    ModelRegistry, ModelSource, Operation, OutputSchema, Prompt, ProviderError, RankCandidate,
    RankRequest, RegistryError, ResolveError, UntrustedPart, estimate_tokens,
};
use serde_json::json;

fn id(s: &str) -> ModelId {
    ModelId::parse(s).expect("model id")
}

fn caps(all: bool) -> ModelCapabilities {
    ModelCapabilities {
        complete: true,
        structured_output: all,
        rank: all,
        stream: all,
        max_context_tokens: 1000,
        max_output_tokens: 50,
        languages: vec![],
    }
}

const DOC: &str = r#"{
  "models": [
    {
      "id": "mock/writer-1",
      "provider": "mock",
      "display_name": "Mock writer",
      "source": "managed",
      "capabilities": {"complete": true, "structured_output": true, "rank": true, "stream": true,
                       "max_context_tokens": 1000, "max_output_tokens": 50, "languages": ["en", "tr"]},
      "pricing": {"pricing_version": "2026-12-01", "input_credits_per_1k_tokens": 3,
                  "output_credits_per_1k_tokens": 15}
    },
    {
      "id": "byok/any-chat",
      "provider": "byok-openai-compatible",
      "display_name": "Your own key",
      "source": "byok",
      "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": true,
                       "max_context_tokens": 8000, "max_output_tokens": 1000}
    },
    {
      "id": "mock/disabled",
      "provider": "mock",
      "display_name": "Switched off",
      "source": "managed",
      "enabled": false,
      "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": false,
                       "max_context_tokens": 100, "max_output_tokens": 10},
      "pricing": {"pricing_version": "2026-12-01", "input_credits_per_1k_tokens": 1,
                  "output_credits_per_1k_tokens": 1}
    }
  ]
}"#;

fn prompt(instructions: &str, parts: &[(&str, &str)]) -> Prompt {
    Prompt {
        instructions: instructions.to_owned(),
        content: parts
            .iter()
            .map(|(source, text)| UntrustedPart {
                source: (*source).to_owned(),
                text: (*text).to_owned(),
            })
            .collect(),
        max_output_tokens: 50,
    }
}

fn mock() -> MockProvider {
    MockProvider::new("mock")
        .with_model(id("mock/writer-1"), caps(true))
        .with_model(id("mock/plain"), caps(false))
}

// ---- registry ---------------------------------------------------------------------------------------------------

#[test]
fn the_registry_starts_empty_nothing_is_hardcoded() {
    let r = ModelRegistry::new();
    let listing = r.listing();
    assert_eq!(listing.revision, 0);
    assert!(listing.models.is_empty());
    assert!(r.get(&id("mock/writer-1")).is_none());
}

#[test]
fn models_ids_and_prices_come_from_the_document() {
    let r = ModelRegistry::from_json(DOC).expect("valid document");
    let listing = r.listing();
    assert_eq!(listing.revision, 1);
    let ids: Vec<&str> = listing.models.iter().map(|m| m.entry.id.as_str()).collect();
    assert_eq!(
        ids,
        ["byok/any-chat", "mock/disabled", "mock/writer-1"],
        "sorted by ID"
    );

    let writer = r.get(&id("mock/writer-1")).expect("writer");
    assert_eq!(writer.source, ModelSource::Managed);
    assert_eq!(writer.display_name, "Mock writer");
    assert_eq!(writer.capabilities.languages, ["en", "tr"]);
    let pricing = writer.pricing.expect("managed models carry a price");
    assert_eq!(pricing.pricing_version, "2026-12-01");
    assert_eq!(pricing.input_credits_per_1k_tokens, 3);
    assert_eq!(pricing.output_credits_per_1k_tokens, 15);
    assert!(writer.enabled, "enabled by default");

    let byok = r.get(&id("byok/any-chat")).expect("byok");
    assert_eq!(byok.source, ModelSource::Byok);
    assert!(byok.pricing.is_none(), "BYOK never consumes credits");
    assert!(
        byok.capabilities.languages.is_empty(),
        "no list = any language"
    );
    assert!(!r.get(&id("mock/disabled")).expect("disabled").enabled);
}

#[test]
fn credits_are_integer_units_rounded_up_per_started_thousand() {
    let r = ModelRegistry::from_json(DOC).expect("valid document");
    let p = r.get(&id("mock/writer-1")).unwrap().pricing.unwrap();
    // 3 credits per 1k input, 15 per 1k output.
    assert_eq!(p.credits(0, 0), 0);
    assert_eq!(p.credits(1, 0), 3, "a started thousand is charged");
    assert_eq!(p.credits(1000, 0), 3);
    assert_eq!(p.credits(1001, 0), 6);
    assert_eq!(p.credits(2000, 1), 6 + 15);
    assert_eq!(p.credits(u64::MAX, 0), u64::MAX.div_ceil(1000) * 3);
    let dear = ModelPricing {
        pricing_version: "v".into(),
        input_credits_per_1k_tokens: u64::MAX,
        output_credits_per_1k_tokens: u64::MAX,
    };
    assert_eq!(dear.credits(2000, 1), u64::MAX, "saturates, never wraps");
}

fn refused(doc: &str) -> RegistryError {
    match ModelRegistry::from_json(doc) {
        Ok(_) => panic!("accepted an invalid document: {doc}"),
        Err(e) => e,
    }
}

fn one(model: serde_json::Value) -> String {
    json!({ "models": [model] }).to_string()
}

fn managed(model_id: &str) -> serde_json::Value {
    json!({
        "id": model_id, "provider": "mock", "display_name": "M", "source": "managed",
        "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": false,
                         "max_context_tokens": 100, "max_output_tokens": 10},
        "pricing": {"pricing_version": "v1", "input_credits_per_1k_tokens": 1, "output_credits_per_1k_tokens": 1}
    })
}

#[test]
fn invalid_documents_are_refused() {
    assert!(matches!(
        refused("not json"),
        RegistryError::InvalidDocument
    ));
    assert!(matches!(refused("{}"), RegistryError::InvalidDocument));

    for bad in [
        "",
        "Upper/Case",
        "with space",
        "-leading",
        "ünicode",
        &"x".repeat(129),
    ] {
        assert!(
            matches!(refused(&one(managed(bad))), RegistryError::InvalidModelId),
            "{bad:?}"
        );
    }
    assert!(ModelId::parse(&"x".repeat(128)).is_ok());

    let dup = json!({ "models": [managed("m/a"), managed("m/a")] }).to_string();
    assert_eq!(refused(&dup), RegistryError::DuplicateModel(id("m/a")));

    let mut no_price = managed("m/a");
    no_price.as_object_mut().unwrap().remove("pricing");
    assert_eq!(
        refused(&one(no_price)),
        RegistryError::MissingPricing(id("m/a"))
    );

    let mut byok_price = managed("m/a");
    byok_price["source"] = json!("byok");
    assert_eq!(
        refused(&one(byok_price)),
        RegistryError::UnexpectedPricing(id("m/a"))
    );

    let mut nothing = managed("m/a");
    nothing["capabilities"]["complete"] = json!(false);
    assert_eq!(
        refused(&one(nothing)),
        RegistryError::NoCapability(id("m/a"))
    );

    let mut too_long = managed("m/a");
    too_long["capabilities"]["max_output_tokens"] = json!(101);
    assert_eq!(
        refused(&one(too_long)),
        RegistryError::InvalidLimits(id("m/a"))
    );
    let mut zero = managed("m/a");
    zero["capabilities"]["max_output_tokens"] = json!(0);
    assert_eq!(refused(&one(zero)), RegistryError::InvalidLimits(id("m/a")));

    let mut blank = managed("m/a");
    blank["provider"] = json!("  ");
    assert_eq!(
        refused(&one(blank)),
        RegistryError::EmptyField(id("m/a"), "provider")
    );
    let mut blank = managed("m/a");
    blank["display_name"] = json!("");
    assert_eq!(
        refused(&one(blank)),
        RegistryError::EmptyField(id("m/a"), "display_name")
    );
    let mut blank = managed("m/a");
    blank["pricing"]["pricing_version"] = json!("");
    assert_eq!(
        refused(&one(blank)),
        RegistryError::EmptyField(id("m/a"), "pricing_version")
    );

    let mut extra = managed("m/a");
    extra["api_key"] = json!("placeholder-never-a-key");
    assert!(matches!(
        refused(&one(extra)),
        RegistryError::InvalidDocument
    ));
}

#[test]
fn the_registry_changes_at_runtime_and_an_invalid_change_keeps_the_old_models() {
    let r = ModelRegistry::from_json(DOC).expect("valid");
    assert_eq!(r.listing().revision, 1);

    // Reload with another document: replaced as a whole.
    let rev = r
        .reload_json(&one(managed("m/only")))
        .expect("valid reload");
    assert_eq!(rev, 2);
    let ids: Vec<String> = r
        .listing()
        .models
        .iter()
        .map(|m| m.entry.id.as_str().to_owned())
        .collect();
    assert_eq!(ids, ["m/only"]);

    // An invalid reload changes nothing.
    let dup = json!({ "models": [managed("m/x"), managed("m/x")] }).to_string();
    assert!(r.reload_json(&dup).is_err());
    assert_eq!(r.listing().revision, 2);
    assert!(r.get(&id("m/only")).is_some());

    // Upsert adds or replaces one model.
    let entry: ModelEntry = serde_json::from_value(managed("m/new")).expect("entry");
    assert_eq!(r.upsert(entry.clone()).expect("upsert"), 3);
    let mut renamed = entry.clone();
    renamed.display_name = "Renamed".into();
    assert_eq!(r.upsert(renamed).expect("upsert"), 4);
    assert_eq!(r.get(&id("m/new")).unwrap().display_name, "Renamed");
    assert_eq!(r.listing().models.len(), 2);

    let mut invalid = entry;
    invalid.capabilities.complete = false;
    assert_eq!(
        r.upsert(invalid),
        Err(RegistryError::NoCapability(id("m/new")))
    );
    assert_eq!(r.listing().revision, 4);

    // Remove.
    assert_eq!(r.remove(&id("m/only")).expect("remove"), 5);
    assert!(r.get(&id("m/only")).is_none());
    assert_eq!(
        r.remove(&id("m/only")),
        Err(RegistryError::UnknownModel(id("m/only")))
    );
    assert_eq!(r.listing().revision, 5);
}

#[test]
fn availability_needs_an_enabled_model_and_its_provider() {
    let r = ModelRegistry::from_json(DOC).expect("valid");
    let available = |r: &ModelRegistry| -> Vec<(String, bool)> {
        r.listing()
            .models
            .iter()
            .map(|m| (m.entry.id.as_str().to_owned(), m.available))
            .collect()
    };
    assert!(
        available(&r).iter().all(|(_, a)| !a),
        "no provider registered yet"
    );
    assert!(matches!(
        r.resolve(&id("mock/writer-1")),
        Err(ResolveError::ProviderMissing)
    ));

    let before = r.listing().revision;
    r.register_provider(Arc::new(mock()));
    assert!(
        r.listing().revision > before,
        "availability changed: new revision"
    );
    assert_eq!(
        available(&r),
        [
            ("byok/any-chat".to_owned(), false),
            ("mock/disabled".to_owned(), false),
            ("mock/writer-1".to_owned(), true),
        ]
    );
    let resolved = r.resolve(&id("mock/writer-1")).expect("resolves");
    assert_eq!(resolved.entry.id, id("mock/writer-1"));
    assert_eq!(resolved.provider.id(), "mock");
    assert!(matches!(
        r.resolve(&id("mock/disabled")),
        Err(ResolveError::Disabled)
    ));
    assert!(matches!(
        r.resolve(&id("mock/none")),
        Err(ResolveError::UnknownModel)
    ));
    assert!(matches!(
        r.resolve(&id("byok/any-chat")),
        Err(ResolveError::ProviderMissing)
    ));
}

// ---- mock provider ----------------------------------------------------------------------------------------------

#[tokio::test]
async fn the_mock_is_deterministic() {
    let m = mock();
    let writer = id("mock/writer-1");
    let p = prompt("Summarize.", &[("msg_01", "Please confirm the renewal.")]);
    let a = m.complete(&writer, &p).await.expect("complete");
    let b = mock().complete(&writer, &p).await.expect("complete");
    assert_eq!(a.text, b.text, "same model + prompt ⇒ same text");
    assert_eq!(a.usage, b.usage);
    assert_eq!(a.finish, FinishReason::Complete);
    assert!(a.usage.estimated);

    let other_text = prompt("Summarize.", &[("msg_01", "Please confirm the renewal!")]);
    let other_instr = prompt("Translate.", &[("msg_01", "Please confirm the renewal.")]);
    let other_source = prompt("Summarize.", &[("msg_02", "Please confirm the renewal.")]);
    for q in [other_text, other_instr, other_source] {
        assert_ne!(m.complete(&writer, &q).await.unwrap().text, a.text);
    }
    assert_ne!(
        m.complete(&id("mock/plain"), &p).await.unwrap().text,
        a.text,
        "the model is part of the input"
    );
}

#[tokio::test]
async fn usage_is_an_estimate_from_characters() {
    let m = mock();
    let writer = id("mock/writer-1");
    // 4 characters per token, rounded up, counted in characters (not bytes): "İş" is 2 characters.
    assert_eq!(estimate_tokens(0), 0);
    assert_eq!(estimate_tokens(1), 1);
    assert_eq!(estimate_tokens(4), 1);
    assert_eq!(estimate_tokens(5), 2);
    let p = prompt("abcd", &[("m", "İşte"), ("n", "日本語")]);
    assert_eq!(p.chars(), 4 + 4 + 3);
    let est = m.estimate_usage(&writer, &p).expect("estimate");
    assert_eq!(est.input_tokens, 3);
    assert_eq!(est.max_output_tokens, 50);
    assert!(est.estimated);

    let mut small = p.clone();
    small.max_output_tokens = 7;
    assert_eq!(
        m.estimate_usage(&writer, &small).unwrap().max_output_tokens,
        7
    );
    let mut big = p.clone();
    big.max_output_tokens = 5000;
    assert_eq!(
        m.estimate_usage(&writer, &big).unwrap().max_output_tokens,
        50,
        "capped at the model's output limit"
    );

    let huge = prompt(&"x".repeat(4001), &[]);
    assert_eq!(
        m.estimate_usage(&writer, &huge),
        Err(ProviderError::ContextTooLarge)
    );
    assert_eq!(
        m.complete(&writer, &huge).await.map(|c| c.text),
        Err(ProviderError::ContextTooLarge)
    );
}

#[tokio::test]
async fn output_is_capped_at_the_requested_tokens() {
    let m = mock();
    let mut p = prompt("Summarize.", &[("msg_01", "text")]);
    p.max_output_tokens = 2;
    let c = m.complete(&id("mock/writer-1"), &p).await.unwrap();
    assert_eq!(c.finish, FinishReason::Length);
    assert!(c.text.chars().count() <= 8);
    assert!(c.usage.output_tokens <= 2);
}

#[tokio::test]
async fn capabilities_and_unknown_models_are_enforced() {
    let m = mock();
    assert_eq!(m.id(), "mock");
    assert_eq!(m.capabilities(&id("mock/writer-1")), Some(caps(true)));
    assert_eq!(m.capabilities(&id("mock/none")), None);

    let plain = id("mock/plain");
    let p = prompt("x", &[]);
    let schema = OutputSchema {
        name: "s".into(),
        schema: json!({"type": "object", "properties": {}}),
    };
    let rank = RankRequest {
        query: "q".into(),
        candidates: vec![],
    };
    assert_eq!(
        m.structured_output(&plain, &p, &schema).await.err(),
        Some(ProviderError::UnsupportedOperation(
            Operation::StructuredOutput
        ))
    );
    assert_eq!(
        m.rank(&plain, &rank).await.err(),
        Some(ProviderError::UnsupportedOperation(Operation::Rank))
    );
    let mut sink = |_: &str| ControlFlow::Continue(());
    assert_eq!(
        m.stream(&plain, &p, &mut sink).await.err(),
        Some(ProviderError::UnsupportedOperation(Operation::Stream))
    );

    let none = id("mock/none");
    assert_eq!(
        m.complete(&none, &p).await.err(),
        Some(ProviderError::UnsupportedModel)
    );
    assert_eq!(
        m.estimate_usage(&none, &p).err(),
        Some(ProviderError::UnsupportedModel)
    );
}

#[tokio::test]
async fn stream_yields_the_completion_and_stops_when_the_consumer_stops() {
    let m = mock();
    let writer = id("mock/writer-1");
    let p = prompt("Draft a reply.", &[("msg_01", "Can we meet on Friday?")]);
    let full = m.complete(&writer, &p).await.unwrap();

    let mut chunks = Vec::new();
    let mut sink = |c: &str| {
        chunks.push(c.to_owned());
        ControlFlow::Continue(())
    };
    let streamed = m.stream(&writer, &p, &mut sink).await.unwrap();
    assert!(chunks.len() > 1, "more than one chunk");
    assert_eq!(chunks.concat(), full.text);
    assert_eq!(streamed.text, full.text);
    assert_eq!(streamed.finish, FinishReason::Complete);
    assert_eq!(streamed.usage, full.usage);

    let mut seen = Vec::new();
    let mut stop_after_one = |c: &str| {
        seen.push(c.to_owned());
        ControlFlow::Break(())
    };
    let stopped = m.stream(&writer, &p, &mut stop_after_one).await.unwrap();
    assert_eq!(seen.len(), 1, "nothing is pushed after the consumer stops");
    assert_eq!(stopped.finish, FinishReason::Stopped);
    assert_eq!(stopped.text, seen[0]);
    assert!(stopped.usage.output_tokens < full.usage.output_tokens);
}

#[tokio::test]
async fn structured_output_fills_the_requested_object() {
    let m = mock();
    let writer = id("mock/writer-1");
    let p = prompt("Extract.", &[("msg_01", "Pay 120 EUR by Friday.")]);
    let schema = OutputSchema {
        name: "deadline".into(),
        schema: json!({
            "type": "object",
            "required": ["action", "amount", "confident", "items", "due"],
            "properties": {
                "action": {"type": "string"},
                "amount": {"type": "integer"},
                "ratio": {"type": "number"},
                "confident": {"type": "boolean"},
                "items": {"type": "array", "items": {"type": "string"}},
                "due": {"type": "object", "properties": {"day": {"type": "string"}}}
            }
        }),
    };
    let a = m.structured_output(&writer, &p, &schema).await.unwrap();
    let b = m.structured_output(&writer, &p, &schema).await.unwrap();
    assert_eq!(a.value, b.value, "deterministic");
    let v = a.value.as_object().expect("an object");
    assert!(v["action"].is_string());
    assert!(v["amount"].is_i64() || v["amount"].is_u64());
    assert!(v["ratio"].is_number());
    assert!(v["confident"].is_boolean());
    assert!(v["items"].is_array());
    assert!(v["due"]["day"].is_string());
    assert_eq!(v.len(), 6);

    let not_object = OutputSchema {
        name: "x".into(),
        schema: json!({"type": "string"}),
    };
    assert_eq!(
        m.structured_output(&writer, &p, &not_object).await.err(),
        Some(ProviderError::InvalidRequest)
    );
}

#[tokio::test]
async fn rank_is_lexical_deterministic_and_keeps_ties_in_order() {
    let m = mock();
    let writer = id("mock/writer-1");
    let req = RankRequest {
        query: "Invoice PAYMENT due".into(),
        candidates: vec![
            RankCandidate {
                id: "a".into(),
                text: "Lunch on Friday?".into(),
            },
            RankCandidate {
                id: "b".into(),
                text: "Your invoice is attached".into(),
            },
            RankCandidate {
                id: "c".into(),
                text: "Invoice: payment due tomorrow".into(),
            },
            RankCandidate {
                id: "d".into(),
                text: "Payment received".into(),
            },
        ],
    };
    let r = m.rank(&writer, &req).await.unwrap();
    let order: Vec<&str> = r.scores.iter().map(|s| s.id.as_str()).collect();
    assert_eq!(order, ["c", "b", "d", "a"]);
    assert_eq!(r.scores[0].score, 1.0);
    assert_eq!(r.scores[3].score, 0.0);
    assert_eq!(r.scores[1].score, r.scores[2].score);
    assert_eq!(m.rank(&writer, &req).await.unwrap(), r);
}

#[tokio::test]
async fn a_scripted_failure_happens_once() {
    let m = mock();
    let writer = id("mock/writer-1");
    let p = prompt("x", &[]);
    m.fail_next(&writer, ProviderError::Unavailable);
    m.fail_next(&writer, ProviderError::RateLimited { retry_after_s: 3 });
    assert_eq!(
        m.complete(&writer, &p).await.err(),
        Some(ProviderError::Unavailable)
    );
    assert_eq!(
        m.complete(&writer, &p).await.err(),
        Some(ProviderError::RateLimited { retry_after_s: 3 })
    );
    assert!(m.complete(&writer, &p).await.is_ok());
    // Another model is not affected.
    m.fail_next(&writer, ProviderError::Timeout);
    assert!(m.complete(&id("mock/plain"), &p).await.is_ok());
    assert_eq!(
        m.complete(&writer, &p).await.err(),
        Some(ProviderError::Timeout)
    );
}

#[tokio::test]
async fn debug_never_shows_prompt_or_output_text() {
    const CANARY: &str = "CANARY-7f3a-secret-body";
    let p = prompt(CANARY, &[("msg_01", CANARY)]);
    let shown = format!("{p:?}");
    assert!(!shown.contains(CANARY), "{shown}");
    assert!(shown.contains("msg_01"), "sources are IDs, they may show");

    let m = mock();
    let c = m.complete(&id("mock/writer-1"), &p).await.unwrap();
    let shown = format!("{c:?}");
    assert!(!shown.contains(&c.text), "{shown}");

    let schema = OutputSchema {
        name: "s".into(),
        schema: json!({"type": "object", "properties": {"a": {"type": "string"}}}),
    };
    let s = m
        .structured_output(&id("mock/writer-1"), &p, &schema)
        .await
        .unwrap();
    let shown = format!("{s:?}");
    assert!(!shown.contains(s.value["a"].as_str().unwrap()), "{shown}");

    let req = RankRequest {
        query: CANARY.into(),
        candidates: vec![RankCandidate {
            id: "a".into(),
            text: CANARY.into(),
        }],
    };
    assert!(!format!("{req:?}").contains(CANARY));
}
