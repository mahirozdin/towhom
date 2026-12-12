// SPDX-License-Identifier: AGPL-3.0-only
//! P13.02 acceptance: `GET /v1/models` over HTTP, served from the AI gateway's dynamic model registry through the
//! shared service layer, against PostgreSQL.
//!
//! Expected behaviour comes from blueprint §11.1 / docs/architecture/ai-gateway.md ("Model IDs and prices come from
//! a dynamic registry; nothing is hardcoded … With AI off, every mail function still works"), docs/api/rest.md
//! (`GET /v1/models` — registry, `ai:read`) and contracts/openapi.yaml — not from the implementation:
//!
//! * an instance without AI configured answers an empty list at revision 0;
//! * the listing shows every model sorted by ID with capabilities, limits and languages; managed models carry their
//!   integer credit price, BYOK models none; a model is available only when enabled and its provider registered;
//! * a runtime registry change shows on the next request with a higher revision;
//! * a token is required (401); a non-member, another tenant naming A and an unknown organization get 404.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::sync::Arc;

use ai_gateway::mock::MockProvider;
use ai_gateway::{ModelCapabilities, ModelId, ModelRegistry};
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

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

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or_default()
    }

    fn list(&self) -> wire::ModelList {
        assert_eq!(self.status, 200, "{}", String::from_utf8_lossy(&self.body));
        serde_json::from_slice(&self.body).expect("model list")
    }

    fn code(&self) -> (u16, String) {
        (
            self.status,
            self.json()["error"]["code"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        )
    }
}

async fn call(app: &Router, org: Option<&str>, user: Option<&str>) -> Reply {
    let req = wire::list_models_request(None, org);
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    if let Some(u) = user {
        b = b.header("authorization", format!("Bearer {}", token(u)));
    }
    let res = tower::ServiceExt::oneshot(app.clone(), b.body(Body::empty()).expect("request"))
        .await
        .expect("infallible");
    let status = res.status().as_u16();
    let body = res
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Reply { status, body }
}

fn writer_caps() -> ModelCapabilities {
    ModelCapabilities {
        complete: true,
        structured_output: true,
        rank: true,
        stream: true,
        max_context_tokens: 1000,
        max_output_tokens: 50,
        languages: vec!["en".into(), "tr".into()],
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_model_registry_over_http() {
    let fx = ApiFixture::start().await.expect("fixture");

    // AI not configured: an empty registry, every member may still ask.
    let off = router(fx.service.clone(), InstanceConfig::default());
    let r = call(&off, Some(ORG_A), Some(U_OWNER_A)).await.list();
    assert_eq!(r.revision, 0);
    assert!(r.models.is_empty());

    // Configured from a document, with the mock provider registered.
    let registry = Arc::new(ModelRegistry::from_json(DOC).expect("valid document"));
    registry.register_provider(Arc::new(
        MockProvider::new("mock")
            .with_model(ModelId::parse("mock/writer-1").unwrap(), writer_caps()),
    ));
    let app = router(
        fx.service.clone().with_models(registry.clone()),
        InstanceConfig::default(),
    );

    let reply = call(&app, Some(ORG_A), Some(U_READER_A)).await;
    let raw = reply.json();
    let list = reply.list();
    assert_eq!(list.revision, 2, "document load + provider registration");
    let ids: Vec<&str> = list.models.iter().map(|m| m.model_id.as_str()).collect();
    assert_eq!(ids, ["byok/any-chat", "mock/disabled", "mock/writer-1"]);

    let byok = &list.models[0];
    assert_eq!(byok.source, wire::ModelSource::Byok);
    assert_eq!(byok.provider, "byok-openai-compatible");
    assert!(byok.pricing.is_none(), "BYOK never consumes credits");
    assert!(
        raw["models"][0].get("pricing").is_none(),
        "no pricing key at all for BYOK: {raw}"
    );
    assert!(!byok.available, "its provider is not configured here");
    assert!(byok.capabilities.languages.is_empty());
    assert_eq!(byok.capabilities.max_context_tokens, 8000);

    let disabled = &list.models[1];
    assert!(!disabled.available, "switched off by the operator");

    let writer = &list.models[2];
    assert_eq!(writer.display_name, "Mock writer");
    assert_eq!(writer.source, wire::ModelSource::Managed);
    assert!(writer.available);
    assert_eq!(
        writer.capabilities,
        wire::ModelCapabilities {
            complete: true,
            structured_output: true,
            rank: true,
            stream: true,
            max_context_tokens: 1000,
            max_output_tokens: 50,
            languages: vec!["en".into(), "tr".into()],
        }
    );
    assert_eq!(
        writer.pricing,
        Some(wire::ModelPricing {
            pricing_version: "2026-12-01".into(),
            input_credits_per_1k_tokens: 3,
            output_credits_per_1k_tokens: 15,
        })
    );

    // The personal organization (one code path) and another tenant in its own organization see the same registry.
    assert_eq!(call(&app, None, Some(U_PERSONAL)).await.list(), list);
    assert_eq!(call(&app, Some(ORG_B), Some(U_OWNER_B)).await.list(), list);

    // A runtime change shows on the next request.
    registry
        .remove(&ModelId::parse("mock/disabled").unwrap())
        .expect("remove");
    let after = call(&app, Some(ORG_A), Some(U_OWNER_A)).await.list();
    assert_eq!(after.revision, 3);
    assert_eq!(after.models.len(), 2);

    // No token: 401. Not a member / another tenant naming A / unknown organization: 404.
    assert_eq!(
        call(&app, Some(ORG_A), None).await.code(),
        (401, "unauthorized".into())
    );
    for (user, org) in [
        (U_OUTSIDER, Some(ORG_A)),
        (U_OWNER_B, Some(ORG_A)),
        (U_OWNER_A, Some(ORG_UNKNOWN)),
    ] {
        assert_eq!(
            call(&app, org, Some(user)).await.code(),
            (404, "not_found".into()),
            "{user} in {org:?}"
        );
    }
}
