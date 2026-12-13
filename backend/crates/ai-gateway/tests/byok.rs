// SPDX-License-Identifier: AGPL-3.0-only
//! P13.04 acceptance (E13, gateway side): BYOK request checks, BYOK policy, routing only with a stored key, and
//! no credit use.
//!
//! Expected behaviour from blueprint §11.1 / docs/architecture/ai-gateway.md ("BYOK is free on every plan … keys are
//! stored in the backend vault with explicit consent … never logged or echoed … arbitrary custom model URLs are
//! subject to SSRF policy"), ADR-0012 ("BYOK requests never consume credits") and ADR-0010 (policy: BYOK allowed or
//! not, allowed providers):
//!
//! * a key is accepted only with explicit consent bound to a consent-text version; a key that could break out of
//!   an HTTP header (space, CR/LF, control or non-ASCII characters) or is empty/oversized is refused;
//! * a custom endpoint must be `https`, without credentials or fragment (the SSRF guard checks the target);
//! * errors are codes only — the key or URL never appears in them;
//! * policy: AI off, `byok: {"allowed": false}`, `allowed_sources` without `byok`, or a provider not on the list
//!   refuse storing a key;
//! * a BYOK model is routed only to a caller holding a key for its provider; it carries no price (a priced BYOK
//!   model is refused by the registry), so it never costs credits.

use std::collections::BTreeSet;
use std::sync::Arc;

use ai_gateway::byok::{validate_api_key, validate_base_url, validate_provider};
use ai_gateway::mock::MockProvider;
use ai_gateway::{
    AiPolicy, ByokConsent, ByokError, ManualRejection, ModelId, ModelRegistry, ModelSource,
    Operation, PolicyDenial, PolicyRecord, RegistryError, RouteError, RouteRequest, Selection,
    TaskType, Unfit, route, route_with_byok_keys,
};

const DOC: &str = r#"{"models": [
  {"id": "alpha/managed", "provider": "alpha", "display_name": "Managed", "source": "managed", "latency": "slow",
   "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": false,
                    "max_context_tokens": 4000, "max_output_tokens": 500},
   "pricing": {"pricing_version": "p1", "input_credits_per_1k_tokens": 3, "output_credits_per_1k_tokens": 3}},
  {"id": "gamma/own", "provider": "gamma", "display_name": "Your gamma key", "source": "byok", "latency": "fast",
   "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": false,
                    "max_context_tokens": 4000, "max_output_tokens": 500}},
  {"id": "delta/own", "provider": "delta", "display_name": "Your delta key", "source": "byok", "latency": "fast",
   "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": false,
                    "max_context_tokens": 4000, "max_output_tokens": 500}}
]}"#;

fn registry() -> ModelRegistry {
    let r = ModelRegistry::from_json(DOC).expect("valid document");
    for p in ["alpha", "gamma", "delta"] {
        r.register_provider(Arc::new(MockProvider::new(p)));
    }
    r
}

fn req(selection: Selection, sources: Vec<ModelSource>) -> RouteRequest {
    RouteRequest {
        task: TaskType::Compose,
        operation: Operation::Complete,
        languages: vec![],
        context_tokens: 1000,
        max_output_tokens: 200,
        sources,
        selection,
    }
}

fn keys(p: &[&str]) -> BTreeSet<String> {
    p.iter().map(|s| (*s).to_owned()).collect()
}

fn policy(docs: &[(&str, &str)]) -> AiPolicy {
    AiPolicy::from_records(
        docs.iter()
            .enumerate()
            .map(|(i, (kind, document))| PolicyRecord {
                id: ["p0", "p1", "p2", "p3"][i],
                kind,
                revision: 1,
                document,
            }),
    )
}

#[test]
fn key_shape_is_checked_without_echo() {
    for good in [
        "sk-abcdefgh",
        "sk-proj_ABC.def-123/xyz+=",
        &"k".repeat(4096),
    ] {
        assert_eq!(validate_api_key(good.as_bytes()), Ok(()), "{good:.20}");
    }
    for bad in [
        "",
        "short",
        "sk-has space",
        "sk-abc\r\nX-Injected: 1",
        "sk-abc\tdef",
        "sk-tümkey-123",
        "sk-abc\u{0}def12",
        &"k".repeat(4097),
    ] {
        let e = validate_api_key(bad.as_bytes()).expect_err(bad);
        assert_eq!(e, ByokError::InvalidKey);
        let shown = format!("{e} {e:?} {}", e.code());
        assert!(
            !shown.contains("sk-"),
            "the error never echoes the key: {shown}"
        );
    }
}

#[test]
fn provider_ids_follow_the_registry_shape() {
    for good in ["openai", "anthropic", "mistral.ai", "my_llm-2", "0x"] {
        assert_eq!(validate_provider(good), Ok(()), "{good}");
    }
    for bad in [
        "",
        "OpenAI",
        "-lead",
        "open ai",
        "çok",
        &"p".repeat(65),
        "a/b",
    ] {
        assert_eq!(
            validate_provider(bad),
            Err(ByokError::InvalidProvider),
            "{bad}"
        );
    }
}

#[test]
fn consent_is_explicit_and_versioned() {
    let c = |accepted, v: &str| ByokConsent {
        accepted,
        version: v.to_owned(),
    };
    assert_eq!(c(true, "byok-2026-12.1").validate(), Ok(()));
    assert_eq!(
        c(false, "byok-2026-12.1").validate(),
        Err(ByokError::ConsentRequired)
    );
    assert_eq!(c(false, "").validate(), Err(ByokError::ConsentRequired));
    for bad in ["", "two words", "v1;drop", &"v".repeat(65), "sürüm-1"] {
        assert_eq!(
            c(true, bad).validate(),
            Err(ByokError::InvalidConsentVersion),
            "{bad}"
        );
    }
}

#[test]
fn custom_urls_are_https_without_credentials() {
    for good in [
        "https://models.example.com",
        "https://models.example.com/v1",
        "https://gw.example.org:8443/openai/deployments/x?api-version=2025-01-01",
    ] {
        assert_eq!(validate_base_url(good), Ok(()), "{good}");
    }
    for bad in [
        "http://models.example.com/v1",
        "ftp://models.example.com",
        "https://",
        "https:///path",
        "https://user:pass@models.example.com/v1",
        "https://token@models.example.com",
        "https://models.example.com/v1#frag",
        "https://models.example.com/v 1",
        "https://models.example.com\\@evil.example",
        "HTTPS://models.example.com",
        "models.example.com",
        &format!("https://example.com/{}", "a".repeat(2048)),
    ] {
        let e = validate_base_url(bad).expect_err(bad);
        assert_eq!(e, ByokError::InvalidUrl);
        assert!(!format!("{e} {e:?}").contains("example"), "no URL echo");
    }
}

#[test]
fn policy_decides_whether_a_key_may_be_stored() {
    assert_eq!(
        AiPolicy::unrestricted().check_byok_provider("gamma"),
        Ok(())
    );
    let cases: [(&[(&str, &str)], PolicyDenial); 5] = [
        (
            &[("ai_models", r#"{"ai_enabled": false}"#)],
            PolicyDenial::AiDisabled,
        ),
        (
            &[("byok", r#"{"allowed": "yes"}"#)],
            PolicyDenial::PolicyInvalid,
        ),
        (
            &[("byok", r#"{"allowed": false}"#)],
            PolicyDenial::SourceNotAllowed,
        ),
        (
            &[("ai_models", r#"{"allowed_sources": ["managed"]}"#)],
            PolicyDenial::SourceNotAllowed,
        ),
        (
            &[("ai_models", r#"{"allowed_providers": ["alpha", "delta"]}"#)],
            PolicyDenial::ProviderNotAllowed,
        ),
    ];
    for (docs, denial) in cases {
        assert_eq!(
            policy(docs).check_byok_provider("gamma"),
            Err(denial),
            "{docs:?}"
        );
    }
    assert_eq!(
        policy(&[
            ("byok", r#"{"allowed": true}"#),
            ("ai_models", r#"{"allowed_providers": ["gamma"]}"#)
        ])
        .check_byok_provider("gamma"),
        Ok(())
    );
}

#[test]
fn byok_models_route_only_with_a_stored_key() {
    let r = registry();
    let p = AiPolicy::unrestricted();
    let both = vec![ModelSource::Managed, ModelSource::Byok];

    // No stored key: the fast BYOK models are skipped, the managed one serves.
    let routed = route_with_byok_keys(&r, &p, &req(Selection::Auto, both.clone()), &keys(&[]))
        .expect("route");
    assert_eq!(routed.model().entry.id.as_str(), "alpha/managed");
    assert_eq!(routed.order().len(), 1);

    // A key for gamma: gamma serves (fast tier, 0 credits); delta (no key) is never in the fallback order.
    let routed = route_with_byok_keys(
        &r,
        &p,
        &req(Selection::Auto, both.clone()),
        &keys(&["gamma"]),
    )
    .expect("route");
    assert_eq!(routed.model().entry.id.as_str(), "gamma/own");
    assert_eq!(routed.model().entry.source, ModelSource::Byok);
    assert_eq!(
        routed.model().entry.pricing,
        None,
        "BYOK carries no credit price"
    );
    let order: Vec<String> = routed.order().iter().map(|m| m.to_string()).collect();
    assert_eq!(order, ["gamma/own", "alpha/managed"]);

    // Manual choice of a BYOK model without its key: refused, nothing chosen instead.
    let manual = req(
        Selection::Manual(ModelId::parse("delta/own").expect("id")),
        both.clone(),
    );
    assert_eq!(
        route_with_byok_keys(&r, &p, &manual, &keys(&["gamma"])).err(),
        Some(RouteError::Manual(ManualRejection::Unfit(Unfit::Source)))
    );
    assert_eq!(
        route_with_byok_keys(&r, &p, &manual, &keys(&["delta"]))
            .expect("with key")
            .model()
            .entry
            .id
            .as_str(),
        "delta/own"
    );

    // Only BYOK allowed and no key: nothing is eligible (no silent switch to a paid model either).
    assert_eq!(
        route_with_byok_keys(
            &r,
            &p,
            &req(Selection::Auto, vec![ModelSource::Byok]),
            &keys(&[])
        )
        .err(),
        Some(RouteError::NoEligibleModel)
    );
    // The key-less `route` keeps the P13.03 behaviour.
    assert_eq!(
        route(&r, &p, &req(Selection::Auto, vec![ModelSource::Byok]))
            .expect("route")
            .model()
            .entry
            .source,
        ModelSource::Byok
    );
}

#[test]
fn a_priced_byok_model_is_refused() {
    let doc = r#"{"models": [
      {"id": "gamma/own", "provider": "gamma", "display_name": "Own", "source": "byok",
       "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": false,
                        "max_context_tokens": 4000, "max_output_tokens": 500},
       "pricing": {"pricing_version": "p1", "input_credits_per_1k_tokens": 1, "output_credits_per_1k_tokens": 1}}
    ]}"#;
    assert!(matches!(
        ModelRegistry::from_json(doc),
        Err(RegistryError::UnexpectedPricing(_))
    ));
}
