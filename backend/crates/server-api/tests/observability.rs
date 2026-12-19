// SPDX-License-Identifier: AGPL-3.0-only
//! P17.15 acceptance over HTTP: observability wired into the API process, against PostgreSQL, a fake mail provider
//! and the deterministic mock model provider.
//!
//! Expected behaviour comes from blueprint §18.3 and §1.6, docs/operations/observability.md, docs/api/rest.md and
//! contracts/openapi.yaml — not from the implementation:
//!
//! * `GET /v1/operator/metrics` and the AI kill-switch endpoints answer the operator token only: 404 where none is
//!   configured, 401 for no token, a wrong one, or a member's token; the scrape is OpenMetrics text ending `# EOF`.
//! * A managed AI reservation is checked against the cost kill switch first: an operator kill of the organization
//!   or the deployment refuses it (403 `ai_unavailable`) with nothing reserved; BYOK still runs; only an operator
//!   reset clears it. An hourly cap trips the switch by itself (reason `cap`) and it stays tripped.
//! * Product telemetry: default off; where the deployment collects none the endpoint is 404; without the member's
//!   opt-in, or with any key outside the event's allowlist (a `subject`, a `sender`), the whole event is refused
//!   (400) and counted by reason; an opted-in event is counted, nothing else kept; an agent never records consent.
//! * A seeded run's scrape passes `domain::metrics::scan_export` with canaries planted everywhere (organization,
//!   user, account and message IDs, bearer tokens, the operator token, the tenant-hash key, a subject, a sender and
//!   a telemetry key): no ID, token, key or content reaches the exposition. The tenant label of a quota refusal is
//!   HMAC-SHA256 of the organization ID under the environment's key (first 8 bytes) and differs under another key.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::sync::Arc;
use std::time::Duration;

use ai_gateway::mock::MockProvider;
use ai_gateway::{ModelCapabilities, ModelId, ModelRegistry, ModelSource};
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use domain::cost_guard::CostLimits;
use domain::metrics::{Label, LabelValue, Metric, scan_export};
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::ai_requests::{AiConfig, FixedAccess};
use service::credits::PgCreditLedger;
use service::harness::*;
use service::observability::{Observability, ObservabilityConfig};
use service::streams::StreamLimits;
use service::{Limit, QuotaConfig, ServiceConfig};
use zeroize::Zeroizing;

const OPERATOR: &str = "op-token-0123456789abcdef0123456789abcdef";
const TENANT_KEY: &[u8] = b"tenant-hash-key-dev-0123456789abcdef";
const SUBJECT: &str = "Quarterly-Renewal-Canary-Subject";
const SENDER: &str = "canary.sender@example.test";

struct Reply {
    status: u16,
    content_type: String,
    body: Vec<u8>,
}

impl Reply {
    fn code(&self) -> String {
        let v: serde_json::Value = serde_json::from_slice(&self.body).unwrap_or_default();
        v["error"]["code"].as_str().unwrap_or_default().to_owned()
    }

    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or_default()
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// Sends `req` with `Authorization: Bearer <auth>` when `auth` is set.
async fn send(app: &Router, req: wire::Request, auth: Option<&str>) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    if let Some(t) = auth {
        b = b.header("authorization", format!("Bearer {t}"));
    }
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
    let content_type = res
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let body = res
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Reply {
        status,
        content_type,
        body,
    }
}

async fn member(app: &Router, req: wire::Request, user: &str) -> Reply {
    send(app, req, Some(&token(user))).await
}

/// A raw JSON telemetry event (every key reaches the allowlist).
fn telemetry(key: &str, body: serde_json::Value) -> wire::Request {
    let mut req = wire::record_telemetry_event_request(
        key,
        None,
        Some(ORG_A),
        &wire::TelemetryEvent {
            event: String::new(),
            surface: None,
            app_version: None,
            days_since_install: None,
            duration_ms: None,
            count: None,
            plan: None,
        },
    );
    req.body = Some(body.to_string());
    req
}

fn opt_in(key: &str, opted_in: bool) -> wire::Request {
    wire::set_telemetry_consent_request(
        key,
        None,
        Some(ORG_A),
        &wire::TelemetryConsentChange { opted_in },
    )
}

fn change(action: wire::AiKillSwitchChangeAction, org: Option<&str>) -> wire::Request {
    wire::change_ai_kill_switch_request(
        "k",
        None,
        &wire::AiKillSwitchChange {
            action,
            scope: if org.is_some() {
                wire::AiKillSwitchChangeScope::Organization
            } else {
                wire::AiKillSwitchChangeScope::Deployment
            },
            organization_id: org.map(str::to_owned),
        },
    )
}

fn observability(limits: Option<CostLimits>, telemetry: bool) -> Arc<Observability> {
    Arc::new(
        Observability::new(ObservabilityConfig {
            tenant_hash_key: Some(Zeroizing::new(TENANT_KEY.to_vec())),
            operator_token: Some(Zeroizing::new(OPERATOR.to_owned())),
            cost_limits: limits,
            telemetry,
        })
        .expect("observability"),
    )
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

fn ai_app(
    f: &ApiFixture,
    mail: &FakeMail,
    sources: Vec<ModelSource>,
    obs: &Arc<Observability>,
) -> Router {
    router(
        f.service
            .clone()
            .with_observability(obs.clone())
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

fn summary() -> wire::AiRequest {
    wire::AiRequest {
        task: wire::AiTask::Summary,
        account_id: ACCT_A.to_owned(),
        message_ids: Some(vec![MSG_A[0].to_owned()]),
        draft_text: None,
        instruction: None,
        target_language: None,
        model_id: None,
        allow_provider_switch: None,
        max_output_tokens: Some(400),
        output_schema: None,
    }
}

async fn ask(app: &Router, key: &str) -> Reply {
    member(
        app,
        wire::create_ai_request_request(key, None, Some(ORG_A), &summary()),
        U_OWNER_A,
    )
    .await
}

/// Seeds AI consent of the owner of A, a credit grant and one delivered message whose subject is [`SUBJECT`].
async fn ai_fixture(f: &ApiFixture) -> FakeMail {
    let mail = FakeMail::new();
    mail.deliver(
        ORG_A,
        ACCT_A,
        "M0",
        format!("From: {SENDER}\r\nSubject: {SUBJECT}\r\n\r\nPlease confirm the renewal.\r\n")
            .into_bytes(),
    );
    f.exec(&format!(
        "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status)
         VALUES ('01900000-0000-7000-8000-0000000c1701', '{ORG_A}', '{U_OWNER_A}', 'ai_processing',
                 'ai-processing/1', 'granted')"
    ))
    .await;
    f.exec(&format!(
        "INSERT INTO credit_ledger (id, organization_id, event_id, idempotency_ref, amount_units, type)
         VALUES ('01900000-0000-7000-8000-0000000c1702', '{ORG_A}', '01900000-0000-7000-8000-0000000c1703',
                 'grant:plan-test', 100000, 'grant')"
    ))
    .await;
    mail
}

async fn ledger_rows(f: &ApiFixture) -> i64 {
    f.count(&format!(
        "SELECT count(*) FROM credit_ledger WHERE organization_id = '{ORG_A}'"
    ))
    .await
}

fn tripped(r: &Reply) -> Vec<(String, Option<String>, String)> {
    r.json()["tripped"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|t| {
            (
                t["scope"].as_str().unwrap_or_default().to_owned(),
                t["organization_id"].as_str().map(str::to_owned),
                t["reason"].as_str().unwrap_or_default().to_owned(),
            )
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn operator_endpoints_answer_the_operator_token_only() {
    let f = ApiFixture::start().await.expect("fixture");

    // No operator token configured: the endpoints do not exist for anybody.
    let unconfigured = router(f.service.clone(), InstanceConfig::default());
    for auth in [None, Some(OPERATOR.to_owned()), Some(token(U_OWNER_A))] {
        let r = send(
            &unconfigured,
            wire::get_operator_metrics_request(None),
            auth.as_deref(),
        )
        .await;
        assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    }

    let obs = observability(None, false);
    let app = router(
        f.service.clone().with_observability(obs.clone()),
        InstanceConfig::default(),
    );
    // No token, a wrong one, a member's product token: 401, never the exposition.
    for auth in [
        None,
        Some("op-token-0123456789abcdef0123456789abcdeX".to_owned()),
        Some(token(U_OWNER_A)),
    ] {
        for req in [
            wire::get_operator_metrics_request(None),
            wire::list_ai_kill_switches_request(None),
            change(wire::AiKillSwitchChangeAction::Kill, None),
        ] {
            let r = send(&app, req, auth.as_deref()).await;
            assert_eq!(
                (r.status, r.code().as_str()),
                (401, "unauthorized"),
                "{auth:?}"
            );
        }
    }
    assert!(obs.tripped().is_empty(), "a refused change changed nothing");

    let r = send(
        &app,
        wire::get_operator_metrics_request(None),
        Some(OPERATOR),
    )
    .await;
    assert_eq!(r.status, 200);
    assert!(
        r.content_type.starts_with("application/openmetrics-text"),
        "{}",
        r.content_type
    );
    assert!(r.text().ends_with("# EOF\n"), "{}", r.text());

    // Kill and reset: one organization, then the deployment; a mismatched scope is 400 and changes nothing.
    let r = send(
        &app,
        wire::list_ai_kill_switches_request(None),
        Some(OPERATOR),
    )
    .await;
    assert_eq!((r.status, tripped(&r)), (200, vec![]));
    let r = send(
        &app,
        change(wire::AiKillSwitchChangeAction::Kill, Some(ORG_A)),
        Some(OPERATOR),
    )
    .await;
    assert_eq!(
        (r.status, tripped(&r)),
        (
            200,
            vec![(
                "organization".to_owned(),
                Some(ORG_A.to_owned()),
                "operator".to_owned()
            )]
        )
    );
    let mut bad = change(wire::AiKillSwitchChangeAction::Kill, None);
    bad.body = Some(r#"{"action":"kill","scope":"deployment","organization_id":"01900000-0000-7000-8000-00000000a0a0"}"#.to_owned());
    let r = send(&app, bad, Some(OPERATOR)).await;
    assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));
    let mut bad = change(wire::AiKillSwitchChangeAction::Kill, None);
    bad.body = Some(r#"{"action":"kill","scope":"organization"}"#.to_owned());
    assert_eq!(send(&app, bad, Some(OPERATOR)).await.status, 400);
    let r = send(
        &app,
        change(wire::AiKillSwitchChangeAction::Kill, None),
        Some(OPERATOR),
    )
    .await;
    assert_eq!(tripped(&r).len(), 2);
    assert_eq!(tripped(&r)[0].0, "deployment", "deployment first");
    let r = send(
        &app,
        change(wire::AiKillSwitchChangeAction::Reset, Some(ORG_A)),
        Some(OPERATOR),
    )
    .await;
    assert_eq!(
        tripped(&r),
        vec![("deployment".to_owned(), None, "operator".to_owned())]
    );
    let r = send(
        &app,
        change(wire::AiKillSwitchChangeAction::Reset, None),
        Some(OPERATOR),
    )
    .await;
    assert_eq!((r.status, tripped(&r)), (200, vec![]));

    // The kill-switch gauge is in the scrape.
    let text = send(
        &app,
        wire::get_operator_metrics_request(None),
        Some(OPERATOR),
    )
    .await
    .text();
    assert!(
        text.contains("towhom_ai_kill_switch{scope=\"deployment\"} 0\n"),
        "{text}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn kill_switches_stop_managed_reservations_and_never_byok() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = ai_fixture(&f).await;
    let obs = observability(None, false);
    let managed = ai_app(&f, &mail, vec![ModelSource::Managed], &obs);
    let byok = ai_app(&f, &mail, vec![ModelSource::Byok], &obs);
    let grant_only = ledger_rows(&f).await;
    assert_eq!(grant_only, 1);

    // The organization's switch: refused before any reservation, nothing written to the ledger.
    send(
        &managed,
        change(wire::AiKillSwitchChangeAction::Kill, Some(ORG_A)),
        Some(OPERATOR),
    )
    .await;
    let r = ask(&managed, "k-1").await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (403, "ai_unavailable"),
        "{}",
        r.text()
    );
    assert_eq!(ledger_rows(&f).await, grant_only);
    // BYOK is the user's own spend: never halted.
    let r = ask(&byok, "k-2").await;
    assert_eq!(r.status, 200, "{}", r.text());

    // The deployment's switch wins over a reset organization.
    send(
        &managed,
        change(wire::AiKillSwitchChangeAction::Reset, Some(ORG_A)),
        Some(OPERATOR),
    )
    .await;
    send(
        &managed,
        change(wire::AiKillSwitchChangeAction::Kill, None),
        Some(OPERATOR),
    )
    .await;
    let r = ask(&managed, "k-3").await;
    assert_eq!((r.status, r.code().as_str()), (403, "ai_unavailable"));
    assert_eq!(ledger_rows(&f).await, grant_only);
    send(
        &managed,
        change(wire::AiKillSwitchChangeAction::Reset, None),
        Some(OPERATOR),
    )
    .await;

    // Reset: managed runs again; the capture is counted in `towhom.ai.credits`.
    let r = ask(&managed, "k-4").await;
    assert_eq!(r.status, 200, "{}", r.text());
    assert!(ledger_rows(&f).await > grant_only);
    let charged = r.json()["credits"]["charged"].as_u64().expect("charged");
    assert!(charged > 0);
    assert_eq!(
        obs.recorder().value(
            Metric::AiCredits,
            &[(Label::Operation, LabelValue::code("ai.capture"))]
        ),
        Some(charged)
    );

    // An hourly organization cap below one request's charge: that request still completes (the reservation was
    // checked before), the switch trips by itself (`cap`) and the next one is refused until an operator resets.
    let capped = observability(
        Some(CostLimits {
            deployment_per_hour: 1_000_000,
            organization_per_hour: charged - 1,
            spike_factor: 1_000,
            spike_floor: 1_000_000,
            baseline_hours: 0,
        }),
        false,
    );
    let app = ai_app(&f, &mail, vec![ModelSource::Managed], &capped);
    assert_eq!(ask(&app, "k-5").await.status, 200);
    let r = send(
        &app,
        wire::list_ai_kill_switches_request(None),
        Some(OPERATOR),
    )
    .await;
    assert_eq!(
        tripped(&r),
        vec![(
            "organization".to_owned(),
            Some(ORG_A.to_owned()),
            "cap".to_owned()
        )]
    );
    let before = ledger_rows(&f).await;
    let r = ask(&app, "k-6").await;
    assert_eq!((r.status, r.code().as_str()), (403, "ai_unavailable"));
    assert_eq!(ledger_rows(&f).await, before, "nothing reserved");
    let text = send(
        &app,
        wire::get_operator_metrics_request(None),
        Some(OPERATOR),
    )
    .await
    .text();
    assert!(
        text.contains("towhom_ai_kill_switch{scope=\"organization\"} 1\n"),
        "{text}"
    );
    assert!(
        text.contains(
            "towhom_ai_requests_total{operation=\"ai.request\",outcome=\"ai_unavailable\"} 1\n"
        ),
        "{text}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn telemetry_is_opt_in_allowlisted_and_off_where_not_collected() {
    let f = ApiFixture::start().await.expect("fixture");
    let event = serde_json::json!({"event": "session.started", "surface": "web", "app_version": "1.4.2",
                                   "days_since_install": 7});

    // Default off, and a deployment without telemetry has no ingestion at all.
    let off = router(
        f.service
            .clone()
            .with_observability(observability(None, false)),
        InstanceConfig::default(),
    );
    let r = member(
        &off,
        wire::get_telemetry_consent_request(None, Some(ORG_A)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["opted_in"], false);
    let r = member(&off, telemetry("t-0", event.clone()), U_OWNER_A).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));

    let obs = observability(None, true);
    let app = router(
        f.service.clone().with_observability(obs.clone()),
        InstanceConfig::default(),
    );
    let rejected = |reason: &str| {
        obs.recorder().value(
            Metric::TelemetryRejected,
            &[(Label::Outcome, LabelValue::code(reason))],
        )
    };
    // Not asked: refused whole, counted.
    let r = member(&app, telemetry("t-1", event.clone()), U_OWNER_A).await;
    assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));
    assert_eq!(rejected("not_opted_in"), Some(1));

    // Opted in: counted by event code only.
    let r = member(&app, opt_in("t-2", true), U_OWNER_A).await;
    assert_eq!(
        (r.status, r.json()["opted_in"].clone()),
        (200, serde_json::json!(true))
    );
    let r = member(
        &app,
        wire::get_telemetry_consent_request(None, Some(ORG_A)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.json()["opted_in"], true);
    assert_eq!(r.json()["version"], "product-telemetry/1");
    let r = member(&app, telemetry("t-3", event.clone()), U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.text());
    assert_eq!(r.json()["event"], "session.started");
    let crash =
        serde_json::json!({"event": "session.crashed", "surface": "linux", "app_version": "1.4.2"});
    assert_eq!(
        member(&app, telemetry("t-4", crash), U_OWNER_A)
            .await
            .status,
        200
    );
    assert_eq!(
        obs.recorder().value(
            Metric::TelemetryEvents,
            &[(Label::Operation, LabelValue::code("session.started"))]
        ),
        Some(1)
    );
    assert_eq!(
        obs.recorder().value(
            Metric::ClientCrashes,
            &[(Label::Surface, LabelValue::code("linux"))]
        ),
        Some(1)
    );

    // Content or an unknown key refuses the whole event; nothing is stripped and kept.
    let leaky = serde_json::json!({"event": "session.started", "surface": "web", "app_version": "1.4.2",
                                   "days_since_install": 7, "subject": SUBJECT});
    let r = member(&app, telemetry("t-5", leaky), U_OWNER_A).await;
    assert_eq!(r.status, 400);
    assert_eq!(rejected("unknown_field"), Some(1));
    for (bad, reason) in [
        (
            serde_json::json!({"event": "mail.read", "surface": "web"}),
            "unknown_event",
        ),
        (
            serde_json::json!({"event": "inbox.scan", "surface": "web"}),
            "missing_field",
        ),
        (
            serde_json::json!({"event": "inbox.scan", "surface": "web", "duration_ms": 10, "plan": "pro"}),
            "field_not_allowed",
        ),
        (
            serde_json::json!({"event": "inbox.scan", "surface": "tv", "duration_ms": 10}),
            "bad_value",
        ),
        (
            serde_json::json!({"event": "inbox.scan", "surface": "web", "duration_ms": -1}),
            "bad_value",
        ),
    ] {
        let r = member(&app, telemetry("t-6", bad.clone()), U_OWNER_A).await;
        assert_eq!(r.status, 400, "{bad}");
        assert!(rejected(reason).is_some(), "{reason}");
    }
    assert_eq!(
        obs.recorder().value(
            Metric::TelemetryEvents,
            &[(Label::Operation, LabelValue::code("session.started"))]
        ),
        Some(1),
        "no refused event was counted"
    );

    // Declining stops collection at once.
    assert_eq!(
        member(&app, opt_in("t-7", false), U_OWNER_A).await.status,
        200
    );
    let r = member(&app, telemetry("t-8", event.clone()), U_OWNER_A).await;
    assert_eq!(r.status, 400);
    assert_eq!(rejected("not_opted_in"), Some(2));

    // P17 review r1: a delayed retry of the earlier opt-in (same Idempotency-Key) replays it and never reverses the
    // newer withdrawal; the same key with the other choice is a conflict; a retried withdrawal changes nothing.
    let r = member(&app, opt_in("t-2", true), U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.text());
    let r = member(
        &app,
        wire::get_telemetry_consent_request(None, Some(ORG_A)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        r.json()["opted_in"],
        false,
        "the last choice was to withdraw"
    );
    let r = member(&app, telemetry("t-9", event.clone()), U_OWNER_A).await;
    assert_eq!(r.status, 400, "no event after a replayed opt-in");
    assert_eq!(rejected("not_opted_in"), Some(3));
    let r = member(&app, opt_in("t-7", true), U_OWNER_A).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
    let r = member(&app, opt_in("t-7", false), U_OWNER_A).await;
    assert_eq!(
        (r.status, r.json()["opted_in"].clone()),
        (200, serde_json::json!(false))
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM consent_records WHERE organization_id = '{ORG_A}' AND user_id = '{U_OWNER_A}'
               AND purpose = 'product_telemetry'"
        ))
        .await,
        2,
        "one record per choice, none per retry"
    );

    // Consent is per member: another member of A is still not asked.
    let r = member(
        &app,
        wire::get_telemetry_consent_request(None, Some(ORG_A)),
        U_READER_A,
    )
    .await;
    assert_eq!(r.json()["opted_in"], false);
    // Both choices were audited, content-free.
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM audit_events WHERE organization_id = '{ORG_A}'
               AND action IN ('telemetry.consent.grant', 'telemetry.consent.withdraw')"
        ))
        .await,
        2
    );
    assert_eq!(obs.recorder().refused(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_seeded_run_scrapes_clean_with_keyed_tenant_hashes() {
    // One request per minute per organization, so the run reaches quota exhaustion.
    let f = ApiFixture::start_with(ServiceConfig {
        quota: QuotaConfig {
            organization: Some(Limit {
                requests: 6,
                window_ms: 60_000,
            }),
            ..QuotaConfig::default()
        },
    })
    .await
    .expect("fixture");
    f.store_subject(ORG_A, MSG_A[1], SUBJECT).await;
    let mail = ai_fixture(&f).await;
    let obs = observability(None, true);
    let app = ai_app(&f, &mail, vec![ModelSource::Managed], &obs);

    // A seeded run touching every API producer: AI request (capture), telemetry (accepted and refused), refused
    // tokens and scopes, quota exhaustion; then a kill switch.
    assert_eq!(ask(&app, "s-1").await.status, 200);
    assert_eq!(
        member(&app, opt_in("s-2", true), U_OWNER_A).await.status,
        200
    );
    let ok = serde_json::json!({"event": "inbox.scan", "surface": "web", "duration_ms": 1200});
    assert_eq!(
        member(&app, telemetry("s-3", ok), U_OWNER_A).await.status,
        200
    );
    let leaky = serde_json::json!({"event": "inbox.scan", "surface": "web", "duration_ms": 1200,
                                   "sender": SENDER});
    assert_eq!(
        member(&app, telemetry("s-4", leaky), U_OWNER_A)
            .await
            .status,
        400
    );
    let r = send(
        &app,
        wire::get_me_request(None, Some(ORG_A)),
        Some("not-a-token"),
    )
    .await;
    assert_eq!(r.status, 401);
    let r = member(
        &app,
        wire::create_team_request(
            "s-5",
            None,
            Some(ORG_A),
            &wire::TeamCreate {
                name: "Billing".to_owned(),
            },
        ),
        U_READER_A,
    )
    .await;
    assert_eq!((r.status, r.code().as_str()), (403, "scope_required"));
    let mut limited = false;
    for _ in 0..10 {
        let r = member(&app, wire::get_me_request(None, Some(ORG_A)), U_OWNER_A).await;
        if r.status == 429 {
            limited = true;
            break;
        }
    }
    assert!(limited, "the organization quota was reached");
    send(
        &app,
        change(wire::AiKillSwitchChangeAction::Kill, Some(ORG_A)),
        Some(OPERATOR),
    )
    .await;

    let r = send(
        &app,
        wire::get_operator_metrics_request(None),
        Some(OPERATOR),
    )
    .await;
    assert_eq!(r.status, 200);
    let text = r.text();

    // Every producer of the run is in the exposition.
    for family in [
        "towhom_ai_requests_total{operation=\"ai.request\",outcome=\"ok\"} 1",
        "towhom_ai_credits_total{operation=\"ai.capture\"}",
        "towhom_telemetry_events_total{operation=\"inbox.scan\"} 1",
        "towhom_telemetry_rejected_total{outcome=\"unknown_field\"} 1",
        "towhom_security_anomalies_total{operation=\"auth.unauthorized\"}",
        "towhom_security_anomalies_total{operation=\"auth.scope_denied\"}",
        "towhom_quota_exhausted_total{operation=\"api.request\",tenant=\"",
        "towhom_ai_kill_switch{scope=\"organization\"} 1",
    ] {
        assert!(text.contains(family), "{family} missing:\n{text}");
    }

    // The tenant label is HMAC-SHA256(organization ID) under the environment's key, first 8 bytes — computed here
    // independently — and another environment's key gives an unrelated label.
    let hmac = |key: &[u8]| {
        let tag = ring::hmac::sign(
            &ring::hmac::Key::new(ring::hmac::HMAC_SHA256, key),
            ORG_A.as_bytes(),
        );
        tag.as_ref()[..8]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    };
    let label = hmac(TENANT_KEY);
    assert!(
        text.contains(&format!("tenant=\"{label}\"")),
        "{label}:\n{text}"
    );
    let staging = hmac(b"tenant-hash-key-stg-0123456789abcdef");
    assert_ne!(label, staging);
    assert!(!text.contains(&staging));

    // The leak scan over the whole exposition: no ID, token, key or content, raw or encoded.
    let tokens: Vec<String> = USERS.iter().map(|(_, u)| token(u)).collect();
    let tenant_key = String::from_utf8(TENANT_KEY.to_vec()).expect("ascii");
    let mut canaries: Vec<&str> = vec![
        ORG_A,
        ORG_B,
        ORG_P,
        U_OWNER_A,
        U_READER_A,
        U_OWNER_B,
        ACCT_A,
        ACCT_B,
        MSG_A[0],
        MSG_A[1],
        MSG_B,
        OPERATOR,
        &tenant_key,
        SUBJECT,
        SENDER,
        "not-a-token",
    ];
    canaries.extend(tokens.iter().map(String::as_str));
    assert_eq!(scan_export(&text, &canaries), vec![]);
    // Red: a planted organization ID is found.
    let planted = text.replace(
        "# EOF\n",
        &format!("towhom_errors_total{{operation=\"{ORG_A}\",outcome=\"x\"}} 1\n# EOF\n"),
    );
    assert!(!scan_export(&planted, &canaries).is_empty());
    assert_eq!(obs.recorder().refused(), 0, "no recording was refused");
}
