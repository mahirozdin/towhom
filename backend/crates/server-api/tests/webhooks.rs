// SPDX-License-Identifier: AGPL-3.0-only
//! P14.05 acceptance (webhooks) over HTTP against PostgreSQL, delivering to a real local receiver through the
//! production SSRF-guarded transport.
//!
//! Expected behaviour comes from blueprint §13.4, ADR-0011, docs/api/webhooks.md, .claude/rules/ai-agents.md and
//! contracts/openapi.yaml — not from the implementation:
//!
//! * **challenge** — an endpoint is stored only after it echoes the validation challenge; one that answers
//!   without the challenge, or redirects (no redirect is followed), is `400` and nothing is stored;
//! * **SSRF guard** — loopback, private, link-local/metadata targets and `localhost` are refused (`400`) on the
//!   official cloud; on a self-hosted instance only the network the operator listed is reachable (metadata never);
//!   plain `http` is refused unless the operator allows it;
//! * **HMAC-SHA256** — every delivery carries `ToWhom-Signature: t=…,v1=…` over timestamp + raw body with the
//!   per-endpoint secret (answered once, never stored or echoed anywhere else), plus the stable event ID;
//! * **rotation** — after a rotation both secrets sign during the overlap; afterwards only the new one;
//! * **retries, dead letter, log, replay** — a failing endpoint is retried with backoff, dead after 8 attempts,
//!   visible in the delivery log (status, attempts, HTTP status, error code, never a payload); replay sends the same
//!   event ID again; replaying a pending delivery is `409`; an expired lease is claimed again (at-least-once);
//! * **scope re-check** — before each delivery: a revoked agent grant, a lost mailbox grant or an endpoint limited
//!   to another account skips the delivery (`skipped`, nothing posted);
//! * **scopes and tenancy** — agents need `webhooks:manage` (+ `events:read`) and see only their own endpoints;
//!   another member's or tenant's endpoint is `404` for every operation; events never cross tenants;
//! * **§13.4 schema** — the envelope matches `contracts/event-schemas/webhook-event.v1.schema.json` (type list,
//!   required fields, `schema_version`), metadata only;
//! * create, rotate, replay and delete are audited; without delivery configured registering is `503`.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, Request, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use events::webhooks::{WebhookSecret, verify};
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

// ---------------------------------------------------------------- the API side

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn ok<T>(&self, decode: fn(&wire::Response<'_>) -> Result<T, wire::ClientError>) -> T {
        assert!(
            (200..300).contains(&self.status),
            "{} {}",
            self.status,
            String::from_utf8_lossy(&self.body)
        );
        decode(&wire::Response {
            status: self.status,
            headers: &[],
            body: &self.body,
        })
        .expect("decode")
    }

    fn code(&self) -> (u16, String) {
        let v: serde_json::Value = serde_json::from_slice(&self.body).unwrap_or_default();
        (
            self.status,
            v["error"]["code"].as_str().unwrap_or_default().to_owned(),
        )
    }
}

async fn call(app: &Router, req: wire::Request, bearer: &str) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    b = b.header("authorization", format!("Bearer {bearer}"));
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

fn is(r: &Reply, status: u16, code: &str) {
    assert_eq!(
        r.code(),
        (status, code.to_owned()),
        "{}",
        String::from_utf8_lossy(&r.body)
    );
}

fn hook(url: &str, types: &[&str], accounts: Option<&[&str]>) -> wire::WebhookCreate {
    wire::WebhookCreate {
        url: url.to_owned(),
        event_types: types.iter().map(|t| (*t).to_owned()).collect(),
        account_ids: accounts.map(|a| a.iter().map(|x| (*x).to_owned()).collect()),
    }
}

async fn create(
    app: &Router,
    who: &str,
    org: &str,
    key: &str,
    body: &wire::WebhookCreate,
) -> Reply {
    call(
        app,
        wire::create_webhook_request(key, None, Some(org), body),
        who,
    )
    .await
}

async fn log(app: &Router, who: &str, org: &str, webhook: &str) -> Vec<wire::WebhookDelivery> {
    call(
        app,
        wire::list_webhook_deliveries_request(webhook, None, Some(org)),
        who,
    )
    .await
    .ok(wire::list_webhook_deliveries_decode)
    .deliveries
}

// ---------------------------------------------------------------- the receiver

#[derive(Clone, Debug)]
struct Received {
    path: String,
    signature: String,
    event_id: String,
    delivery_id: String,
    body: Vec<u8>,
}

#[derive(Default)]
struct Receiver {
    got: Mutex<Vec<Received>>,
    script: Mutex<VecDeque<u16>>,
    challenges: Mutex<usize>,
}

impl Receiver {
    fn take(&self) -> Vec<Received> {
        std::mem::take(&mut *self.got.lock().expect("lock"))
    }

    fn answer_next(&self, statuses: &[u16]) {
        self.script.lock().expect("lock").extend(statuses);
    }
}

async fn receive(rx: Arc<Receiver>, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let path = uri.path().to_owned();
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
    if v["type"] == "webhook.challenge" {
        *rx.challenges.lock().expect("lock") += 1;
        let c = v["challenge"].as_str().unwrap_or_default().to_owned();
        return match path.as_str() {
            "/nochallenge" => (StatusCode::OK, "ok").into_response(),
            "/redirect" => (StatusCode::FOUND, [("location", "/hook")], "").into_response(),
            "/plain" => (StatusCode::OK, c).into_response(),
            _ => (
                StatusCode::OK,
                [("content-type", "application/json")],
                serde_json::json!({ "challenge": c }).to_string(),
            )
                .into_response(),
        };
    }
    let h = |n: &str| {
        headers
            .get(n)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    };
    rx.got.lock().expect("lock").push(Received {
        path,
        signature: h("towhom-signature"),
        event_id: h("towhom-event-id"),
        delivery_id: h("towhom-delivery-id"),
        body: body.to_vec(),
    });
    let status = rx.script.lock().expect("lock").pop_front().unwrap_or(200);
    StatusCode::from_u16(status)
        .unwrap_or(StatusCode::OK)
        .into_response()
}

async fn start_receiver() -> (Arc<Receiver>, String) {
    let rx = Arc::new(Receiver::default());
    let state = rx.clone();
    let app = Router::new().fallback(move |uri: Uri, headers: HeaderMap, body: Bytes| {
        receive(state.clone(), uri, headers, body)
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("addr"));
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (rx, base)
}

fn now_s() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64
}

fn signed_by(r: &Received, secret: &str) -> bool {
    let s = WebhookSecret::parse(secret).expect("secret");
    verify(&r.signature, &s, &r.body, now_s(), 300).is_ok()
}

fn schema() -> serde_json::Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../contracts/event-schemas/webhook-event.v1.schema.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).expect("schema file")).expect("schema json")
}

/// The envelope satisfies the contract: required fields, the type enum, `schema_version` and the type's `data`
/// shape (required keys present, no key outside its properties: metadata only).
fn conforms(body: &[u8]) -> serde_json::Value {
    let v: serde_json::Value = serde_json::from_slice(body).expect("json body");
    let s = schema();
    for k in s["required"].as_array().expect("required") {
        assert!(
            v.get(k.as_str().expect("key")).is_some(),
            "missing {k}: {v}"
        );
    }
    for k in v.as_object().expect("object").keys() {
        assert!(s["properties"].get(k).is_some(), "extra envelope key {k}");
    }
    let t = v["type"].as_str().expect("type");
    assert!(
        s["properties"]["type"]["enum"]
            .as_array()
            .expect("enum")
            .iter()
            .any(|x| x == t),
        "{t}"
    );
    assert_eq!(v["schema_version"], 1);
    let data = &s["$defs"][t];
    assert!(data.is_object(), "no data schema for {t}");
    for k in data["required"].as_array().expect("data required") {
        assert!(
            v["data"].get(k.as_str().expect("key")).is_some(),
            "{t} missing {k}"
        );
    }
    for k in v["data"].as_object().expect("data object").keys() {
        assert!(
            data["properties"].get(k).is_some(),
            "{t}: extra data key {k}"
        );
    }
    v
}

/// Queues one account event and its delivery to `endpoint` as the outbox does (setup through the owner pool).
async fn queue(f: &ApiFixture, org: &str, account: &str, endpoint: &str, n: u32) -> String {
    let event = format!("01900000-0000-7000-8000-0000000e{n:04x}");
    f.exec(&format!(
        "INSERT INTO webhook_events (id, organization_id, mailbox_account_id, event_type, schema_version, data,
                                     occurred_at)
         VALUES ('{event}', '{org}', '{account}', 'approval.decided', 1,
                 '{{\"approval_id\": \"{event}\", \"action\": \"send\", \"decision\": \"approved\"}}', now());
         INSERT INTO webhook_deliveries (id, organization_id, endpoint_id, event_id, next_run_at)
         VALUES (uuidv7(), '{org}', '{endpoint}', '{event}', now());"
    ))
    .await;
    event
}

async fn grant(app: &Router, key: &str, scopes: &[&str]) -> wire::AgentGrantIssued {
    call(
        app,
        wire::create_agent_grant_request(
            key,
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: "Webhook agent — Ajan".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        &token(U_OWNER_A),
    )
    .await
    .ok(wire::create_agent_grant_decode)
}

async fn revoke(app: &Router, key: &str, grant: &str) {
    call(
        app,
        wire::revoke_agent_grant_request(grant, key, None, Some(ORG_A)),
        &token(U_OWNER_A),
    )
    .await
    .ok(wire::revoke_agent_grant_decode);
}

const ALL: &[&str] = &["grant.revoked", "approval.requested", "approval.decided"];

#[tokio::test(flavor = "multi_thread")]
async fn webhooks_challenge_sign_retry_replay_rotate_and_recheck_scopes() {
    let f = ApiFixture::start().await.expect("fixture");
    let service = f.service.clone().with_webhooks(loopback_webhooks());
    let app = router(service.clone(), InstanceConfig::default());
    let (rx, base) = start_receiver().await;
    let owner = token(U_OWNER_A);
    let reader = token(U_READER_A);
    let owner_b = token(U_OWNER_B);

    // ------------------------------------------------ not configured → 503
    let bare = router(f.service.clone(), InstanceConfig::default());
    is(
        &create(
            &bare,
            &owner,
            ORG_A,
            "c-0",
            &hook(&format!("{base}/hook"), ALL, None),
        )
        .await,
        503,
        "provider_unavailable",
    );

    // ------------------------------------------------ challenge
    let url = format!("{base}/hook/t/canary-path-token-77");
    let created = create(&app, &owner, ORG_A, "c-1", &hook(&url, ALL, None))
        .await
        .ok(wire::create_webhook_decode);
    let w = created.webhook.webhook_id.clone();
    let secret1 = created.secret.clone();
    assert!(secret1.starts_with("whsec_"), "{secret1}");
    assert_eq!(created.webhook.url, url);
    assert_eq!(created.webhook.event_types, ALL);
    assert!(created.webhook.enabled && created.webhook.verified_at.is_some());
    assert_eq!(*rx.challenges.lock().expect("lock"), 1);
    // A plain-text echo passes too.
    let plain = create(
        &app,
        &owner,
        ORG_A,
        "c-plain",
        &hook(&format!("{base}/plain"), &["box.updated"], None),
    )
    .await
    .ok(wire::create_webhook_decode);
    // No echo, or a redirect to an echoing path (never followed): 400, nothing stored.
    let before = f.count("SELECT count(*) FROM webhook_endpoints").await;
    for (i, path) in ["/nochallenge", "/redirect"].iter().enumerate() {
        is(
            &create(
                &app,
                &owner,
                ORG_A,
                &format!("c-bad-{i}"),
                &hook(&format!("{base}{path}"), ALL, None),
            )
            .await,
            400,
            "bad_request",
        );
    }
    assert_eq!(
        f.count("SELECT count(*) FROM webhook_endpoints").await,
        before
    );
    // The URL is stored only encrypted and the secret not at all.
    assert_eq!(
        f.canary_hits(&["canary-path-token-77", &secret1[6..]])
            .await,
        Vec::<String>::new()
    );
    // A repeated Idempotency-Key registers nothing.
    is(
        &create(&app, &owner, ORG_A, "c-1", &hook(&url, ALL, None)).await,
        409,
        "conflict",
    );

    // ------------------------------------------------ validation and account limits
    for body in [
        hook(&url, &["message.*"], None),
        hook(&url, &[], None),
        hook(&url, &["grant.revoked", "grant.revoked"], None),
        hook("ftp://example.com/x", ALL, None),
    ] {
        is(
            &create(&app, &owner, ORG_A, "c-v", &body).await,
            400,
            "bad_request",
        );
    }
    // Foreign, unknown and (for the reader) ungranted accounts are hidden.
    for (who, acct) in [(&owner, ACCT_B), (&owner, ACCT_UNKNOWN), (&reader, ACCT_A2)] {
        is(
            &create(&app, who, ORG_A, "c-a", &hook(&url, ALL, Some(&[acct]))).await,
            404,
            "not_found",
        );
    }

    // ------------------------------------------------ SSRF guard
    let official = router(
        f.service.clone().with_webhooks(official_webhooks()),
        InstanceConfig::default(),
    );
    let port = base.rsplit(':').next().expect("port");
    for target in [
        format!("https://127.0.0.1:{port}/hook"),
        "https://10.0.0.1/hook".to_owned(),
        "https://192.168.1.10/hook".to_owned(),
        "https://169.254.169.254/latest/meta-data".to_owned(),
        "https://[::1]/hook".to_owned(),
        "https://localhost/hook".to_owned(),
        format!("http://127.0.0.1:{port}/hook"),
    ] {
        is(
            &create(&official, &owner, ORG_A, "c-s", &hook(&target, ALL, None)).await,
            400,
            "bad_request",
        );
    }
    // Self-hosted with only 127.0.0.0/8 listed: metadata and other private ranges stay refused.
    for target in [
        "http://169.254.169.254/latest/meta-data",
        "http://10.0.0.1/hook",
    ] {
        is(
            &create(&app, &owner, ORG_A, "c-s2", &hook(target, ALL, None)).await,
            400,
            "bad_request",
        );
    }
    assert_eq!(
        *rx.challenges.lock().expect("lock"),
        4,
        "refused targets were never contacted"
    );

    // ------------------------------------------------ signed delivery (grant.revoked)
    let g1 = grant(&app, "g-1", &["sync:read"]).await;
    revoke(&app, "r-1", &g1.grant.grant_id).await;
    let report = service.deliver_due_webhooks(50).await.expect("deliver");
    assert_eq!(
        (report.delivered, report.failed, report.dead),
        (1, 0, 0),
        "{report:?}"
    );
    let got = rx.take();
    assert_eq!(got.len(), 1);
    let first = &got[0];
    assert_eq!(first.path, "/hook/t/canary-path-token-77");
    assert!(signed_by(first, &secret1));
    assert!(
        !signed_by(first, &plain.secret),
        "another endpoint's secret"
    );
    let env = conforms(&first.body);
    assert_eq!(env["type"], "grant.revoked");
    assert_eq!(env["data"]["grant_id"], g1.grant.grant_id);
    assert_eq!(env["id"], first.event_id.as_str());
    assert!(env.get("account_id").is_none());
    let entries = log(&app, &owner, ORG_A, &w).await;
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].status, wire::WebhookDeliveryStatus::Delivered);
    assert_eq!(
        (entries[0].attempt, entries[0].last_status_code),
        (1, Some(200))
    );
    assert_eq!(entries[0].delivery_id, first.delivery_id);
    assert_eq!(entries[0].event_type, "grant.revoked");
    // Not subscribed to grant.revoked: the plain endpoint got nothing.
    assert!(
        log(&app, &owner, ORG_A, &plain.webhook.webhook_id)
            .await
            .is_empty()
    );

    // ------------------------------------------------ retries, dead letter, replay
    let g2 = grant(&app, "g-2", &["sync:read"]).await;
    revoke(&app, "r-2", &g2.grant.grant_id).await;
    rx.answer_next(&[500; 8]);
    let report = service.deliver_due_webhooks(50).await.expect("deliver");
    assert_eq!(report.failed, 1, "{report:?}");
    let failing = log(&app, &owner, ORG_A, &w).await.remove(0);
    assert_eq!(failing.status, wire::WebhookDeliveryStatus::Failed);
    assert_eq!(failing.error_code.as_deref(), Some("http_status"));
    assert_eq!(failing.last_status_code, Some(500));
    assert!(failing.next_attempt_at.is_some());
    // Not due yet: nothing goes.
    assert_eq!(
        service.deliver_due_webhooks(50).await.expect("deliver"),
        Default::default()
    );
    for _ in 2..=8 {
        f.exec("UPDATE webhook_deliveries SET next_run_at = now() WHERE status = 'failed'")
            .await;
        service.deliver_due_webhooks(50).await.expect("deliver");
    }
    let dead = log(&app, &owner, ORG_A, &w).await.remove(0);
    assert_eq!(dead.status, wire::WebhookDeliveryStatus::Dead);
    assert_eq!(dead.attempt, 8);
    assert!(dead.next_attempt_at.is_none());
    let tries = rx.take();
    assert_eq!(tries.len(), 8);
    assert!(
        tries.iter().all(|t| t.event_id == tries[0].event_id),
        "stable event ID"
    );
    // Replay: queued at once with fresh attempts; the same event goes again.
    let replayed = call(
        &app,
        wire::replay_webhook_delivery_request(&w, &dead.delivery_id, "rp-1", None, Some(ORG_A)),
        &owner,
    )
    .await
    .ok(wire::replay_webhook_delivery_decode);
    assert_eq!(
        (replayed.status, replayed.attempt),
        (wire::WebhookDeliveryStatus::Pending, 0)
    );
    // A pending delivery cannot be replayed; an unknown one is hidden.
    is(
        &call(
            &app,
            wire::replay_webhook_delivery_request(&w, &dead.delivery_id, "rp-2", None, Some(ORG_A)),
            &owner,
        )
        .await,
        409,
        "conflict",
    );
    is(
        &call(
            &app,
            wire::replay_webhook_delivery_request(&w, ACCT_UNKNOWN, "rp-3", None, Some(ORG_A)),
            &owner,
        )
        .await,
        404,
        "not_found",
    );
    assert_eq!(
        service
            .deliver_due_webhooks(50)
            .await
            .expect("deliver")
            .delivered,
        1
    );
    let again = rx.take();
    assert_eq!(again.len(), 1);
    assert_eq!(again[0].event_id, tries[0].event_id);
    assert!(signed_by(&again[0], &secret1));

    // ------------------------------------------------ an expired lease is claimed again (at-least-once)
    let g3 = grant(&app, "g-3", &["sync:read"]).await;
    revoke(&app, "r-3", &g3.grant.grant_id).await;
    f.exec(
        "UPDATE webhook_deliveries SET status = 'delivering', attempt = 1, next_run_at = now() - interval '1 second'
          WHERE status = 'pending'",
    )
    .await;
    assert_eq!(
        service
            .deliver_due_webhooks(50)
            .await
            .expect("deliver")
            .delivered,
        1
    );
    assert_eq!(rx.take().len(), 1);
    assert_eq!(log(&app, &owner, ORG_A, &w).await[0].attempt, 2);

    // ------------------------------------------------ rotation with overlap
    let rotated = call(
        &app,
        wire::rotate_webhook_secret_request(&w, "rot-1", None, Some(ORG_A)),
        &owner,
    )
    .await
    .ok(wire::rotate_webhook_secret_decode);
    let secret2 = rotated.secret.clone();
    assert_ne!(secret2, secret1);
    assert!(rotated.webhook.secret_rotated_at.is_some());
    assert!(rotated.webhook.previous_secret_expires_at.is_some());
    let g4 = grant(&app, "g-4", &["sync:read"]).await;
    revoke(&app, "r-4", &g4.grant.grant_id).await;
    service.deliver_due_webhooks(50).await.expect("deliver");
    let during = rx.take().remove(0);
    assert_eq!(during.signature.matches("v1=").count(), 2);
    assert!(signed_by(&during, &secret2) && signed_by(&during, &secret1));
    // Overlap over: only the new secret signs.
    f.exec("UPDATE webhook_endpoints SET previous_secret_expires_at = now() - interval '1 second' WHERE previous_secret_ref IS NOT NULL").await;
    let g5 = grant(&app, "g-5", &["sync:read"]).await;
    revoke(&app, "r-5", &g5.grant.grant_id).await;
    service.deliver_due_webhooks(50).await.expect("deliver");
    let after = rx.take().remove(0);
    assert_eq!(after.signature.matches("v1=").count(), 1);
    assert!(signed_by(&after, &secret2) && !signed_by(&after, &secret1));
    assert_eq!(f.canary_hits(&[&secret2[6..]]).await, Vec::<String>::new());

    // ------------------------------------------------ agents: scopes, own endpoints, re-check on revoke
    let no_manage = grant(&app, "g-6", &["events:read"]).await;
    is(
        &create(&app, &no_manage.token, ORG_A, "a-0", &hook(&url, ALL, None)).await,
        403,
        "scope_required",
    );
    let no_events = grant(&app, "g-7", &["webhooks:manage"]).await;
    is(
        &create(&app, &no_events.token, ORG_A, "a-1", &hook(&url, ALL, None)).await,
        403,
        "scope_required",
    );
    let agent = grant(&app, "g-8", &["webhooks:manage", "events:read"]).await;
    let aw = create(
        &app,
        &agent.token,
        ORG_A,
        "a-2",
        &hook(&format!("{base}/agent"), &["approval.decided"], None),
    )
    .await
    .ok(wire::create_webhook_decode);
    assert_eq!(
        aw.webhook.agent_grant_id.as_deref(),
        Some(agent.grant.grant_id.as_str())
    );
    // P14.11: the agent's endpoint is audited as created by the agent grant, not by its member.
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM audit_events WHERE action = 'webhook.create'
                AND target_ref = 'webhook_endpoint:{}' AND actor_type = 'agent' AND actor_id = '{}'",
            aw.webhook.webhook_id, agent.grant.grant_id
        ))
        .await,
        1
    );
    // The agent's endpoint may not name an account its grant does not list.
    is(
        &create(
            &app,
            &agent.token,
            ORG_A,
            "a-3",
            &hook(&format!("{base}/agent"), ALL, Some(&[ACCT_A2])),
        )
        .await,
        404,
        "not_found",
    );
    let agent_list = call(
        &app,
        wire::list_webhooks_request(None, Some(ORG_A)),
        &agent.token,
    )
    .await
    .ok(wire::list_webhooks_decode);
    assert_eq!(
        agent_list
            .webhooks
            .iter()
            .map(|x| x.webhook_id.as_str())
            .collect::<Vec<_>>(),
        [aw.webhook.webhook_id.as_str()]
    );
    let owner_list = call(&app, wire::list_webhooks_request(None, Some(ORG_A)), &owner)
        .await
        .ok(wire::list_webhooks_decode);
    assert_eq!(owner_list.webhooks.len(), 3);
    // The agent cannot touch the member's own endpoint.
    is(
        &call(
            &app,
            wire::delete_webhook_request(&w, "a-d", None, Some(ORG_A)),
            &agent.token,
        )
        .await,
        404,
        "not_found",
    );
    // An account event for ACCT_A goes to the agent's endpoint …
    queue(&f, ORG_A, ACCT_A, &aw.webhook.webhook_id, 1).await;
    // … one for ACCT_A2 (not listed in the grant) is skipped.
    queue(&f, ORG_A, ACCT_A2, &aw.webhook.webhook_id, 2).await;
    let report = service.deliver_due_webhooks(50).await.expect("deliver");
    assert_eq!((report.delivered, report.skipped), (1, 1), "{report:?}");
    let to_agent = rx.take();
    assert_eq!(to_agent.len(), 1);
    let env = conforms(&to_agent[0].body);
    assert_eq!(env["account_id"], ACCT_A);
    assert!(signed_by(&to_agent[0], &aw.secret));
    // P14.11: replay, rotate and delete made by the agent are audited as the agent grant, not its member.
    let agent_audited = |action: &str, webhook: &str| {
        format!(
            "SELECT count(*) FROM audit_events WHERE action = '{action}'
                AND target_ref = 'webhook_endpoint:{webhook}' AND actor_type = 'agent' AND actor_id = '{}'",
            agent.grant.grant_id
        )
    };
    call(
        &app,
        wire::replay_webhook_delivery_request(
            &aw.webhook.webhook_id,
            &to_agent[0].delivery_id,
            "a-rp",
            None,
            Some(ORG_A),
        ),
        &agent.token,
    )
    .await
    .ok(wire::replay_webhook_delivery_decode);
    assert_eq!(
        f.count(&agent_audited("webhook.replay", &aw.webhook.webhook_id))
            .await,
        1
    );
    let report = service.deliver_due_webhooks(50).await.expect("deliver");
    assert_eq!(report.delivered, 1, "{report:?}");
    rx.take();
    let agent_rotated = call(
        &app,
        wire::rotate_webhook_secret_request(&aw.webhook.webhook_id, "a-rot", None, Some(ORG_A)),
        &agent.token,
    )
    .await
    .ok(wire::rotate_webhook_secret_decode);
    assert_eq!(
        f.count(&agent_audited(
            "webhook.rotate_secret",
            &aw.webhook.webhook_id
        ))
        .await,
        1
    );
    let gone = create(
        &app,
        &agent.token,
        ORG_A,
        "a-4",
        &hook(&format!("{base}/agent"), &["approval.decided"], None),
    )
    .await
    .ok(wire::create_webhook_decode);
    call(
        &app,
        wire::delete_webhook_request(&gone.webhook.webhook_id, "a-del", None, Some(ORG_A)),
        &agent.token,
    )
    .await
    .ok(wire::delete_webhook_decode);
    assert_eq!(
        f.count(&agent_audited("webhook.delete", &gone.webhook.webhook_id))
            .await,
        1
    );
    // Revoking the grant: the next event is skipped, nothing is posted.
    revoke(&app, "r-8", &agent.grant.grant_id).await;
    queue(&f, ORG_A, ACCT_A, &aw.webhook.webhook_id, 3).await;
    let report = service.deliver_due_webhooks(50).await.expect("deliver");
    assert_eq!(report.skipped, 1, "{report:?}");
    assert!(rx.take().iter().all(|r| r.path != "/agent"));
    let skipped = log(&app, &owner, ORG_A, &aw.webhook.webhook_id).await;
    assert_eq!(skipped[0].status, wire::WebhookDeliveryStatus::Skipped);
    assert_eq!(skipped[0].error_code.as_deref(), Some("scope_revoked"));

    // ------------------------------------------------ member losing the mailbox grant; endpoint account limits
    let rw = create(
        &app,
        &reader,
        ORG_A,
        "rd-1",
        &hook(
            &format!("{base}/reader"),
            &["approval.decided"],
            Some(&[ACCT_A]),
        ),
    )
    .await
    .ok(wire::create_webhook_decode);
    queue(&f, ORG_A, ACCT_A, &rw.webhook.webhook_id, 4).await;
    queue(&f, ORG_A, ACCT_A2, &rw.webhook.webhook_id, 5).await;
    let report = service.deliver_due_webhooks(50).await.expect("deliver");
    assert_eq!((report.delivered, report.skipped), (1, 1), "{report:?}");
    rx.take();
    f.exec("UPDATE mailbox_grants SET revoked_at = now() WHERE id = '01900000-0000-7000-8000-00000006a003'").await;
    queue(&f, ORG_A, ACCT_A, &rw.webhook.webhook_id, 6).await;
    assert_eq!(
        service
            .deliver_due_webhooks(50)
            .await
            .expect("deliver")
            .skipped,
        1
    );
    assert!(rx.take().is_empty());

    // ------------------------------------------------ tenancy
    let bw = create(
        &app,
        &owner_b,
        ORG_B,
        "b-1",
        &hook(&format!("{base}/b"), ALL, None),
    )
    .await
    .ok(wire::create_webhook_decode);
    let b_list = call(
        &app,
        wire::list_webhooks_request(None, Some(ORG_B)),
        &owner_b,
    )
    .await
    .ok(wire::list_webhooks_decode);
    assert_eq!(b_list.webhooks.len(), 1);
    // The reader is an admin of B: in B they see none of A's endpoints, in A none of B's.
    let reader_b = call(
        &app,
        wire::list_webhooks_request(None, Some(ORG_B)),
        &reader,
    )
    .await
    .ok(wire::list_webhooks_decode);
    assert!(reader_b.webhooks.is_empty());
    for (who, org, id) in [
        (&owner_b, ORG_B, &w),
        (&owner_b, ORG_A, &w),
        (&reader, ORG_A, &bw.webhook.webhook_id),
        (&reader, ORG_A, &w),
    ] {
        is(
            &call(
                &app,
                wire::delete_webhook_request(id, "x-d", None, Some(org)),
                who,
            )
            .await,
            404,
            "not_found",
        );
        is(
            &call(
                &app,
                wire::rotate_webhook_secret_request(id, "x-r", None, Some(org)),
                who,
            )
            .await,
            404,
            "not_found",
        );
        is(
            &call(
                &app,
                wire::list_webhook_deliveries_request(id, None, Some(org)),
                who,
            )
            .await,
            404,
            "not_found",
        );
    }
    // A's events never reach B's endpoint.
    let g9 = grant(&app, "g-9", &["sync:read"]).await;
    revoke(&app, "r-9", &g9.grant.grant_id).await;
    service.deliver_due_webhooks(50).await.expect("deliver");
    assert!(rx.take().iter().all(|r| r.path != "/b"));
    assert!(
        log(&app, &owner_b, ORG_B, &bw.webhook.webhook_id)
            .await
            .is_empty()
    );

    // ------------------------------------------------ delete and audit
    call(
        &app,
        wire::delete_webhook_request(&w, "d-1", None, Some(ORG_A)),
        &owner,
    )
    .await
    .ok(wire::delete_webhook_decode);
    is(
        &call(
            &app,
            wire::delete_webhook_request(&w, "d-2", None, Some(ORG_A)),
            &owner,
        )
        .await,
        404,
        "not_found",
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM webhook_deliveries WHERE endpoint_id = '{w}'"
        ))
        .await,
        0
    );
    for (action, n) in [
        ("webhook.create", 6),
        ("webhook.rotate_secret", 2),
        ("webhook.replay", 2),
        ("webhook.delete", 2),
    ] {
        assert_eq!(
            f.count(&format!(
                "SELECT count(*) FROM audit_events WHERE action = '{action}'"
            ))
            .await,
            n,
            "{action}"
        );
    }
    // Nothing about the endpoint secrets or URLs anywhere in the database.
    assert_eq!(
        f.canary_hits(&[
            "canary-path-token-77",
            &secret1[6..],
            &secret2[6..],
            &aw.secret[6..],
            &agent_rotated.secret[6..],
            &gone.secret[6..]
        ])
        .await,
        Vec::<String>::new()
    );
}

// ---------------------------------------------------------------- P14.13: box.updated end to end

/// P14.13: a smart box's create, confirm and delete each reach its owner's `box.updated` endpoint (signed, schema
/// shape, increasing revision, the box ID only) through the outbox and the guarded transport; another member's
/// endpoint subscribed to the same type in the same organization gets nothing (a box is its owner's view state).
#[tokio::test(flavor = "multi_thread")]
async fn box_changes_reach_only_the_owners_box_updated_endpoint() {
    let f = ApiFixture::start().await.expect("fixture");
    let service = f.service.clone().with_webhooks(loopback_webhooks());
    let app = router(service.clone(), InstanceConfig::default());
    let (rx, base) = start_receiver().await;
    let owner = token(U_OWNER_A);
    let reader = token(U_READER_A);
    let mine = create(
        &app,
        &owner,
        ORG_A,
        "b-1",
        &hook(&format!("{base}/owner"), &["box.updated"], None),
    )
    .await
    .ok(wire::create_webhook_decode);
    create(
        &app,
        &reader,
        ORG_A,
        "b-2",
        &hook(&format!("{base}/reader"), &["box.updated"], None),
    )
    .await
    .ok(wire::create_webhook_decode);

    let def = serde_json::json!({
        "name": "Invoices — Faturalar",
        "version": 1,
        "semantic": [{"label": "a customer asks for payment or sends an invoice", "min_score": 0.8}],
        "action": "view_only"
    })
    .to_string();
    let made = call(
        &app,
        wire::create_smart_box_request(
            "box-1",
            None,
            Some(ORG_A),
            &wire::SmartBoxCreate { definition: def },
        ),
        &owner,
    )
    .await
    .ok(wire::create_smart_box_decode);
    let confirmed = call(
        &app,
        wire::update_smart_box_request(
            &made.id,
            "box-2",
            None,
            Some(ORG_A),
            &wire::SmartBoxUpdate {
                definition: None,
                confirm: Some(true),
            },
        ),
        &owner,
    )
    .await;
    assert!(
        (200..300).contains(&confirmed.status),
        "{}",
        confirmed.status
    );
    let deleted = call(
        &app,
        wire::delete_smart_box_request(&made.id, "box-3", None, Some(ORG_A)),
        &owner,
    )
    .await;
    assert!((200..300).contains(&deleted.status), "{}", deleted.status);

    let report = service.deliver_due_webhooks(50).await.expect("deliver");
    assert_eq!((report.delivered, report.skipped), (3, 0), "{report:?}");
    let got = rx.take();
    assert_eq!(got.len(), 3);
    let mut last = 0;
    for r in &got {
        assert_eq!(r.path, "/owner");
        assert!(signed_by(r, &mine.secret));
        let v = conforms(&r.body);
        assert_eq!(v["type"], "box.updated");
        assert!(v.get("account_id").is_none(), "{v}");
        assert_eq!(v["data"]["box_id"], made.id.as_str());
        let revision = v["data"]["revision"].as_i64().expect("revision");
        assert!(revision > last, "{v}");
        last = revision;
        // The definition never travels (I-06).
        assert!(!String::from_utf8_lossy(&r.body).contains("Faturalar"));
    }
    // Nothing queued for the reader's endpoint.
    assert_eq!(
        f.count(
            "SELECT count(*) FROM webhook_deliveries d JOIN webhook_events e ON e.id = d.event_id
              WHERE e.event_type = 'box.updated'"
        )
        .await,
        3
    );
}

// ---------------------------------------------------------------- P14.17: one row's failure stays on that row

/// P14.17: a delivery whose endpoint row cannot be read (corrupt `url_enc`) does not abort the claimed batch. It is
/// recorded on its own row (`dead`, `unreadable_webhook`: retrying a corrupt row cannot help), every other claimed
/// delivery still goes out, nothing is left `delivering` with its attempt spent, and the next run claims nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_corrupt_endpoint_row_fails_alone_and_the_batch_goes_on() {
    let f = ApiFixture::start().await.expect("fixture");
    let service = f.service.clone().with_webhooks(loopback_webhooks());
    let app = router(service.clone(), InstanceConfig::default());
    let (rx, base) = start_receiver().await;
    let owner = token(U_OWNER_A);
    // The broken endpoint is registered first, so its deliveries are queued (and claimed) ahead of the good ones.
    let broken = create(
        &app,
        &owner,
        ORG_A,
        "k-1",
        &hook(&format!("{base}/broken"), &["box.updated"], None),
    )
    .await
    .ok(wire::create_webhook_decode);
    let good = create(
        &app,
        &owner,
        ORG_A,
        "k-2",
        &hook(&format!("{base}/good"), &["box.updated"], None),
    )
    .await
    .ok(wire::create_webhook_decode);
    f.exec(&format!(
        // Still well-formed field ciphertext (the column check holds), but the last tag byte is flipped.
        "UPDATE webhook_endpoints
            SET url_enc = set_byte(url_enc, length(url_enc) - 1, get_byte(url_enc, length(url_enc) - 1) # 255)
          WHERE id = '{}'",
        broken.webhook.webhook_id
    ))
    .await;

    let def = serde_json::json!({
        "name": "Receipts — Makbuzlar",
        "version": 1,
        "semantic": [{"label": "a shop sends a receipt for a purchase", "min_score": 0.8}],
        "action": "view_only"
    })
    .to_string();
    let made = call(
        &app,
        wire::create_smart_box_request(
            "kb-1",
            None,
            Some(ORG_A),
            &wire::SmartBoxCreate { definition: def },
        ),
        &owner,
    )
    .await
    .ok(wire::create_smart_box_decode);
    let deleted = call(
        &app,
        wire::delete_smart_box_request(&made.id, "kb-2", None, Some(ORG_A)),
        &owner,
    )
    .await;
    assert!((200..300).contains(&deleted.status), "{}", deleted.status);
    assert_eq!(
        f.count("SELECT count(*) FROM webhook_deliveries WHERE status = 'pending'")
            .await,
        4
    );

    let report = service.deliver_due_webhooks(50).await.expect("deliver");
    assert_eq!(
        (report.delivered, report.failed, report.dead, report.skipped),
        (2, 0, 2, 0),
        "{report:?}"
    );
    let got = rx.take();
    assert_eq!(got.len(), 2);
    assert!(
        got.iter()
            .all(|r| r.path == "/good" && signed_by(r, &good.secret))
    );
    for entry in log(&app, &owner, ORG_A, &broken.webhook.webhook_id).await {
        assert_eq!(entry.status, wire::WebhookDeliveryStatus::Dead);
        assert_eq!(entry.error_code.as_deref(), Some("unreadable_webhook"));
        assert_eq!(entry.attempt, 1);
        assert!(entry.next_attempt_at.is_none());
    }
    for entry in log(&app, &owner, ORG_A, &good.webhook.webhook_id).await {
        assert_eq!(entry.status, wire::WebhookDeliveryStatus::Delivered);
    }
    assert_eq!(
        f.count("SELECT count(*) FROM webhook_deliveries WHERE status = 'delivering'")
            .await,
        0
    );
    // Dead is final: the next run claims nothing and posts nothing.
    assert_eq!(
        service.deliver_due_webhooks(50).await.expect("deliver"),
        Default::default()
    );
    assert!(rx.take().is_empty());
}

// ---------------------------------------------------------------- P14.29: retained events replay without a reader

/// Makes one smart-box change (`box.updated` for its owner) and answers the box ID.
async fn box_change(app: &Router, who: &str, key: &str) -> String {
    let def = serde_json::json!({
        "name": "Receipts — Makbuzlar",
        "version": 1,
        "semantic": [{"label": "a store sends a purchase receipt", "min_score": 0.8}],
        "action": "view_only"
    })
    .to_string();
    call(
        app,
        wire::create_smart_box_request(
            key,
            None,
            Some(ORG_A),
            &wire::SmartBoxCreate { definition: def },
        ),
        who,
    )
    .await
    .ok(wire::create_smart_box_decode)
    .id
}

async fn replay(app: &Router, who: &str, cursor: Option<&str>) -> wire::EventPage {
    call(
        app,
        wire::list_events_request(cursor, None, None, Some(ORG_A)),
        who,
    )
    .await
    .ok(wire::list_events_decode)
}

/// P14.29 (KARAR review KARAR-R1-1, contract `listEvents`): the owner decision KR43 limits which events are
/// *recorded* (only while the organization has an enabled webhook endpoint or a live `events:read` grant), never
/// which recorded events are *replayed*. Once the only reader is gone (the endpoint deleted, no grant), a signed-in
/// member still replays every retained event they may receive — from the start and from an earlier cursor — with
/// the same IDs and order; only changes made while nobody reads are not recorded, so they never appear.
#[tokio::test(flavor = "multi_thread")]
async fn retained_events_replay_after_the_last_reader_is_gone() {
    let f = ApiFixture::start().await.expect("fixture");
    let service = f.service.clone().with_webhooks(loopback_webhooks());
    let app = router(service.clone(), InstanceConfig::default());
    let (_rx, base) = start_receiver().await;
    let owner = token(U_OWNER_A);
    // No agent grant at all in A: the endpoint is the only reader.
    assert_eq!(f.count("SELECT count(*) FROM agent_grants").await, 0);
    let hook_ = create(
        &app,
        &owner,
        ORG_A,
        "r-1",
        &hook(&format!("{base}/owner"), &["box.updated"], None),
    )
    .await
    .ok(wire::create_webhook_decode);
    let first = box_change(&app, &owner, "r-box-1").await;
    let second = box_change(&app, &owner, "r-box-2").await;
    let before = replay(&app, &owner, None).await;
    let retained: Vec<(String, i64)> = before
        .events
        .iter()
        .map(|e| (e.id.clone(), e.sequence))
        .collect();
    assert_eq!(retained.len(), 2, "two box.updated events recorded");
    let boxes: Vec<serde_json::Value> = before
        .events
        .iter()
        .map(|e| {
            serde_json::from_str::<serde_json::Value>(&e.data).expect("data")["box_id"].clone()
        })
        .collect();
    assert_eq!(
        boxes,
        vec![serde_json::json!(first), serde_json::json!(second)]
    );
    // An earlier cursor: the one after the first event.
    let after_first = call(
        &app,
        wire::list_events_request(None, Some(1), None, Some(ORG_A)),
        &owner,
    )
    .await
    .ok(wire::list_events_decode)
    .next_cursor;

    // The last reader goes away: the endpoint is deleted and no events:read grant exists.
    call(
        &app,
        wire::delete_webhook_request(&hook_.webhook.webhook_id, "r-del", None, Some(ORG_A)),
        &owner,
    )
    .await
    .ok(wire::delete_webhook_decode);
    // A change made while nobody reads is not recorded (KR43).
    box_change(&app, &owner, "r-box-3").await;
    assert_eq!(f.count("SELECT count(*) FROM webhook_events").await, 2);

    // The retained events still replay, from the start and from the earlier cursor, same IDs and order.
    let from_start = replay(&app, &owner, None).await;
    assert_eq!(
        from_start
            .events
            .iter()
            .map(|e| (e.id.clone(), e.sequence))
            .collect::<Vec<_>>(),
        retained
    );
    assert!(!from_start.has_more);
    let from_cursor = replay(&app, &owner, Some(&after_first)).await;
    assert_eq!(
        from_cursor
            .events
            .iter()
            .map(|e| e.id.clone())
            .collect::<Vec<_>>(),
        vec![retained[1].0.clone()]
    );
    // The end of the replay repeats the cursor with nothing new.
    let end = replay(&app, &owner, Some(&from_start.next_cursor)).await;
    assert!(end.events.is_empty());
    assert_eq!(end.next_cursor, from_start.next_cursor);
    // Still only what the caller may receive: another member gets none of the owner's box events.
    assert!(
        replay(&app, &token(U_READER_A), None)
            .await
            .events
            .is_empty()
    );
}
