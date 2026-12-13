// SPDX-License-Identifier: AGPL-3.0-only
//! P15.02 acceptance over HTTP: the database credit ledger behind `POST /v1/ai/requests` and `GET /v1/credits`,
//! against PostgreSQL, a fake mail provider and the deterministic mock model provider.
//!
//! Expected behaviour comes from ADR-0012, docs/architecture/ai-gateway.md ("Request lifecycle and credits"),
//! docs/api/rest.md and contracts/openapi.yaml — not from the implementation:
//!
//! * a managed request reserves in the append-only `credit_ledger`, is charged its actual usage (at most the hold)
//!   and the rest is released; `GET /v1/credits` then shows the balance minus the charge and nothing held;
//! * the same Idempotency-Key is never billed twice; a short balance is 402 `insufficient_credits` and writes
//!   nothing;
//! * a BYOK request never debits: no ledger row, the balance unchanged (D-21, E13);
//! * every member of the organization reads its balance; another organization sees only its own (zero), never
//!   another tenant's.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::sync::Arc;
use std::time::Duration;

use ai_gateway::mock::MockProvider;
use ai_gateway::{ModelCapabilities, ModelId, ModelRegistry, ModelSource};
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::ai_requests::{AiConfig, FixedAccess};
use service::credits::PgCreditLedger;
use service::harness::*;
use service::streams::StreamLimits;

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn code(&self) -> String {
        let v: serde_json::Value = serde_json::from_slice(&self.body).unwrap_or_default();
        v["error"]["code"].as_str().unwrap_or_default().to_owned()
    }
}

async fn call(app: &Router, req: wire::Request, user: &str) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    b = b.header("authorization", format!("Bearer {}", token(user)));
    let body = match req.body {
        Some(json) => {
            b = b.header("content-type", "application/json");
            Body::from(json)
        }
        None => Body::empty(),
    };
    let res = tower::ServiceExt::oneshot(app.clone(), b.body(body).expect("request"))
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

async fn credits(app: &Router, user: &str, org: &str) -> (u16, Option<wire::CreditBalance>) {
    let r = call(app, wire::get_credits_request(None, Some(org)), user).await;
    let decoded = (r.status == 200).then(|| {
        wire::get_credits_decode(&wire::Response {
            status: r.status,
            headers: &[],
            body: &r.body,
        })
        .expect("balance")
    });
    (r.status, decoded)
}

fn balance(available: i64, reserved: i64) -> Option<wire::CreditBalance> {
    Some(wire::CreditBalance {
        available,
        reserved,
    })
}

fn summary(messages: &[&str], max_output_tokens: i64) -> wire::AiRequest {
    wire::AiRequest {
        task: wire::AiTask::Summary,
        account_id: ACCT_A.to_owned(),
        message_ids: Some(messages.iter().map(|m| (*m).to_owned()).collect()),
        draft_text: None,
        instruction: None,
        target_language: None,
        model_id: None,
        allow_provider_switch: None,
        max_output_tokens: Some(max_output_tokens),
        output_schema: None,
    }
}

async fn ask(app: &Router, key: &str, body: &wire::AiRequest) -> Reply {
    call(
        app,
        wire::create_ai_request_request(key, None, Some(ORG_A), body),
        U_OWNER_A,
    )
    .await
}

fn caps() -> ModelCapabilities {
    ModelCapabilities {
        complete: true,
        structured_output: true,
        rank: false,
        stream: false,
        max_context_tokens: 32000,
        max_output_tokens: 2000,
        languages: vec![],
    }
}

/// `m/managed` (managed, 10 credits per started 1k input and output tokens) and `k/byok` (BYOK).
fn models() -> Arc<ModelRegistry> {
    let doc = r#"{"models": [
      {"id": "m/managed", "provider": "m", "display_name": "Managed", "source": "managed",
       "capabilities": {"complete": true, "structured_output": true, "rank": false, "stream": false,
                        "max_context_tokens": 32000, "max_output_tokens": 2000},
       "pricing": {"pricing_version": "p1", "input_credits_per_1k_tokens": 10, "output_credits_per_1k_tokens": 10}},
      {"id": "k/byok", "provider": "k", "display_name": "Your key", "source": "byok",
       "capabilities": {"complete": true, "structured_output": true, "rank": false, "stream": false,
                        "max_context_tokens": 32000, "max_output_tokens": 2000}}
    ]}"#;
    let r = ModelRegistry::from_json(doc).expect("registry");
    let id = |s: &str| ModelId::parse(s).expect("id");
    r.register_provider(Arc::new(
        MockProvider::new("m").with_model(id("m/managed"), caps()),
    ));
    r.register_provider(Arc::new(
        MockProvider::new("k").with_model(id("k/byok"), caps()),
    ));
    Arc::new(r)
}

fn app(f: &ApiFixture, mail: &FakeMail, sources: Vec<ModelSource>) -> Router {
    router(
        f.service
            .clone()
            .with_streams(mail.streams(StreamLimits::default()))
            .with_models(models())
            .with_ai(AiConfig {
                ledger: Arc::new(PgCreditLedger::new(f.app_pool().clone())),
                access: Arc::new(FixedAccess(sources)),
                timeout: Duration::from_secs(10),
            }),
        InstanceConfig::default(),
    )
}

async fn rows(f: &ApiFixture, org: &str) -> i64 {
    f.count(&format!(
        "SELECT count(*) FROM credit_ledger WHERE organization_id = '{org}'"
    ))
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn managed_requests_debit_the_ledger_and_byok_never_does() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail_box = FakeMail::new();
    mail_box.deliver(
        ORG_A,
        ACCT_A,
        "M0",
        b"Subject: Renewal\r\n\r\nPlease confirm the renewal before Friday.\r\n".to_vec(),
    );
    f.exec(&format!(
        "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status)
         VALUES ('01900000-0000-7000-8000-0000000c1501', '{ORG_A}', '{U_OWNER_A}', 'ai_processing',
                 'ai-processing/1', 'granted')"
    ))
    .await;
    let managed = app(&f, &mail_box, vec![ModelSource::Managed]);

    // No credits yet: zero, nothing invented; a managed request is 402 and writes nothing.
    assert_eq!(
        credits(&managed, U_OWNER_A, ORG_A).await,
        (200, balance(0, 0))
    );
    let r = ask(&managed, "c-0", &summary(&[MSG_A[0]], 400)).await;
    assert_eq!((r.status, r.code().as_str()), (402, "insufficient_credits"));
    assert_eq!(rows(&f, ORG_A).await, 0);

    // A plan grant (amounts are [TBD]; the test grants by hand, as a verified billing event will).
    f.exec(&format!(
        "INSERT INTO credit_ledger (id, organization_id, event_id, idempotency_ref, amount_units, type)
         VALUES ('01900000-0000-7000-8000-0000000c1502', '{ORG_A}', '01900000-0000-7000-8000-0000000c1503',
                 'grant:plan-test', 1000, 'grant')"
    ))
    .await;
    assert_eq!(
        credits(&managed, U_OWNER_A, ORG_A).await,
        (200, balance(1000, 0))
    );

    // Managed: reserve the ceiling (1 started k input × 10 + 1 started k output × 10 = 20), charge the usage.
    let r = ask(&managed, "c-1", &summary(&[MSG_A[0]], 400)).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let out = wire::create_ai_request_decode(&wire::Response {
        status: r.status,
        headers: &[],
        body: &r.body,
    })
    .expect("result");
    let c = out.credits.expect("managed credits");
    assert_eq!(c.reserved, 20);
    assert!(c.charged > 0 && c.charged <= c.reserved, "{c:?}");
    let charged = c.charged;
    assert_eq!(
        credits(&managed, U_OWNER_A, ORG_A).await,
        (200, balance(1000 - charged, 0))
    );
    // grant + reserve + capture + release, each with its own reference.
    assert_eq!(rows(&f, ORG_A).await, 4);
    assert_eq!(
        f.count(&format!(
            "SELECT count(DISTINCT idempotency_ref) FROM credit_ledger WHERE organization_id = '{ORG_A}'"
        ))
        .await,
        4
    );

    // The same key again: 409, no second call, no second charge.
    let r = ask(&managed, "c-1", &summary(&[MSG_A[0]], 400)).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
    assert_eq!(rows(&f, ORG_A).await, 4);

    // A second managed request: its own reserve, capture and release (the hard cap itself: billing tests).
    let r = ask(&managed, "c-2", &summary(&[MSG_A[0]], 2000)).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let after_two = credits(&managed, U_OWNER_A, ORG_A).await;

    // BYOK: served, never debits — no ledger row, balance unchanged.
    let byok = app(&f, &mail_box, vec![ModelSource::Byok]);
    let r = ask(&byok, "c-3", &summary(&[MSG_A[0]], 400)).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let out = wire::create_ai_request_decode(&wire::Response {
        status: r.status,
        headers: &[],
        body: &r.body,
    })
    .expect("result");
    assert_eq!(out.source, wire::ModelSource::Byok);
    assert!(out.credits.is_none());
    assert_eq!(rows(&f, ORG_A).await, 7);
    assert_eq!(credits(&byok, U_OWNER_A, ORG_A).await, after_two);

    // Every member reads the organization's balance; another organization sees only its own.
    assert_eq!(credits(&managed, U_READER_A, ORG_A).await, after_two);
    assert_eq!(
        credits(&managed, U_OWNER_B, ORG_B).await,
        (200, balance(0, 0))
    );
    assert_eq!(credits(&managed, U_OWNER_B, ORG_A).await.0, 404);
    assert_eq!(credits(&managed, U_OUTSIDER, ORG_A).await.0, 404);
}
