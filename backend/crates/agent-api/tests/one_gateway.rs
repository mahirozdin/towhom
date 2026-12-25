// SPDX-License-Identifier: AGPL-3.0-only
//! P14.08 acceptance: the one-gateway test (I-11, E16) — the first-party UI (REST with a session token), REST with an
//! agent token and MCP share one service layer, one authorization and one quota.
//!
//! Expected behaviour comes from AGENTS.md I-11, ADR-0011, acceptance matrix E16 ("available on all plans within
//! limits; cross-tenant denied; retries and replay work"), `.claude/rules/ai-agents.md` ("never give MCP/REST its own
//! authorization, quota or service path") and the `service` crate contract (organization → authorization → account
//! grant → quota → work) — not from the implementation:
//!
//! * **one service layer** — a draft written on one surface is the same draft on the others: one revision counter,
//!   a stale revision is `conflict` on every surface;
//! * **one authorization** — the same refusal on every surface: a foreign or unknown account is `not_found`; a member
//!   with a read-only mailbox grant cannot change state (`scope_required`), and neither can their agents on REST or
//!   MCP (an agent is never more than its member);
//! * **one quota** — the account budget is shared: once it is spent through any mix of surfaces, all three are
//!   `rate_limited` (with a retry time) on that account, while another account of the same member still works;
//! * **all plans within limits** — every plan of the plan matrix (and the self-hosted local plan) serves the agent
//!   surfaces; plans name an API tier and gate nothing else;
//! * **retries and replay** — an event caused through MCP reaches a webhook registered through REST through the same
//!   outbox: a failed delivery is retried with the same event ID, and a replay sends that event ID again;
//! * **a bypassing handler fails** — every MCP tool calls only service methods that the REST handler of its contract
//!   operation (or of an operation the tool admits by the same scope rule) calls; a tool with its own path, or with
//!   no service call at all, is reported (shown red below on planted sources).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::{BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};

use agent_api::mcp::{self, McpConfig};
use agent_api::tools::contracts;
use axum::Router;
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use server_api::generated as wire;
use server_api::http::InstanceConfig;
use service::entitlements::EntitlementMatrix;
use service::harness::*;
use service::search::SearchLimits;
use service::{Limit, QuotaConfig, Service, ServiceConfig};

const ORIGIN: &str = "https://api.towhom.test";
const FROM: &str = "gönderen@örnek.test";
const SUBJECT: &str = "Tek kapı ğüşiöç";
const BODY: &str = "Merhaba,\ntek kapı testi.";
const RECIPIENT: &str = "alici@example.test";

// ---------------------------------------------------------------- calls on the three surfaces

struct Reply {
    status: u16,
    body: Value,
}

async fn send(app: &Router, req: Request<Body>) -> Reply {
    let res = tower::ServiceExt::oneshot(app.clone(), req)
        .await
        .expect("infallible");
    let status = res.status().as_u16();
    let bytes = res.into_body().collect().await.expect("body").to_bytes();
    Reply {
        status,
        body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    }
}

/// One REST call (session token = the first-party UI; agent token = the REST agent surface).
async fn rest(app: &Router, req: wire::Request, bearer: &str) -> Reply {
    let mut b = Request::builder()
        .method(req.method)
        .uri(&req.path)
        .header("authorization", format!("Bearer {bearer}"));
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    let body = match req.body {
        Some(json) => {
            b = b.header("content-type", "application/json");
            Body::from(json)
        }
        None => Body::empty(),
    };
    send(app, b.body(body).expect("request")).await
}

/// One MCP `tools/call`.
async fn tool(app: &Router, bearer: &str, name: &str, arguments: Value) -> Reply {
    let msg = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": name, "arguments": arguments },
    });
    let req = Request::builder()
        .method("POST")
        .uri(mcp::MCP_PATH)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("authorization", format!("Bearer {bearer}"))
        .body(Body::from(msg.to_string()))
        .expect("request");
    send(app, req).await
}

/// The outcome of any surface's call as `(ok, code)`: a REST success or an MCP tool result is `(true, "")`, a refusal
/// carries the contract error code (REST `error.code`, MCP tool error `structuredContent.error.code`).
fn outcome(r: &Reply) -> (bool, String) {
    if let Some(result) = r.body.get("result") {
        assert_eq!(r.status, 200, "{}", r.body);
        if result["isError"] == false {
            return (true, String::new());
        }
        let code = result["structuredContent"]["error"]["code"]
            .as_str()
            .unwrap_or_default();
        return (false, code.to_owned());
    }
    if (200..300).contains(&r.status) {
        return (true, String::new());
    }
    let code = r.body["error"]["code"].as_str().unwrap_or_default();
    (false, code.to_owned())
}

fn refused(r: &Reply) -> String {
    let (ok, code) = outcome(r);
    assert!(!ok, "expected a refusal: {} {}", r.status, r.body);
    code
}

fn ok(r: &Reply) {
    let (ok, code) = outcome(r);
    assert!(ok, "expected success, got {code}: {} {}", r.status, r.body);
}

/// MCP tool data.
fn data(r: &Reply) -> Value {
    ok(r);
    r.body["result"]["structuredContent"]["data"].clone()
}

fn content(to: &[&str]) -> wire::DraftContent {
    wire::DraftContent {
        to: to.iter().map(|t| (*t).to_owned()).collect(),
        cc: vec![],
        bcc: None,
        subject: SUBJECT.to_owned(),
        body_text: BODY.to_owned(),
        body_html: None,
        inline_parts: None,
        from: None,
    }
}

fn content_json(to: &[&str]) -> Value {
    serde_json::to_value(content(to)).expect("content")
}

fn draft_id(n: u32) -> String {
    format!("01900000-0000-7000-8000-0000000c{n:04x}")
}

/// Issues an agent grant through REST (the first-party grant endpoint) and returns its token.
async fn grant(
    app: &Router,
    user: &str,
    key: &str,
    audience: wire::AgentAudience,
    scopes: &[&str],
) -> (String, String) {
    let r = rest(
        app,
        wire::create_agent_grant_request(
            key,
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: format!("Tek kapı ajanı {key}"),
                audience,
                scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        &token(user),
    )
    .await;
    assert!((200..300).contains(&r.status), "{} {}", r.status, r.body);
    (
        r.body["token"].as_str().expect("token").to_owned(),
        r.body["grant"]["grant_id"]
            .as_str()
            .expect("grant")
            .to_owned(),
    )
}

/// The REST router and the MCP router merged, as the composition root serves them.
fn app(service: &Service) -> Router {
    server_api::http::router(service.clone(), InstanceConfig::default()).merge(mcp::router(
        service.clone(),
        McpConfig {
            public_origin: ORIGIN.to_owned(),
            authorization_servers: vec![],
            allowed_origins: vec![],
        },
    ))
}

fn snapshot(account: &str, org: Option<&str>) -> wire::Request {
    wire::get_account_snapshot_request(account, None, None, None, org)
}

fn create_draft(key: &str, draft: &str, account: &str) -> wire::Request {
    wire::create_draft_request(
        key,
        None,
        Some(ORG_A),
        &wire::CreateDraftRequest {
            attachments: None,
            original_message_id: None,
            draft_id: draft.to_owned(),
            account_id: account.to_owned(),
            content: content(&[]),
        },
    )
}

fn update_draft(key: &str, draft: &str, base: i64) -> wire::Request {
    wire::update_draft_request(
        draft,
        key,
        None,
        Some(ORG_A),
        &wire::UpdateDraftRequest {
            attachments: None,
            original_message_id: None,
            base_revision: base,
            content: content(&[RECIPIENT]),
        },
    )
}

// ---------------------------------------------------------------- one service, one authorization, one quota

#[tokio::test(flavor = "multi_thread")]
async fn ui_rest_and_mcp_share_one_service_one_authorization_and_one_quota() {
    // The account budget: generous enough for the shared-state and authorization sections, spent in the last one.
    const ACCOUNT_BUDGET: u32 = 24;
    let f = ApiFixture::start_with(ServiceConfig {
        quota: QuotaConfig {
            mailbox: Some(Limit {
                requests: ACCOUNT_BUDGET,
                window_ms: 3_600_000,
            }),
            ..QuotaConfig::unlimited()
        },
    })
    .await
    .expect("fixture");
    f.store_email(ORG_A, ACCT_A, FROM).await;
    let mail = FakeMail::new();
    mail.deliver(
        ORG_A,
        ACCT_A,
        "M0",
        b"From: Ayse <ayse@example.test>\r\nTo: team@example.test\r\nSubject: Rapor\r\n\r\nrapor ekte\r\n"
            .to_vec(),
    );
    let service = f
        .service
        .clone()
        .with_drafts(mail.drafts(f.app_pool().clone()))
        .with_search(mail.search(SearchLimits::default()));
    let app = app(&service);
    let ui = token(U_OWNER_A);
    let (rest_agent, _) = grant(
        &app,
        U_OWNER_A,
        "g-rest",
        wire::AgentAudience::Rest,
        &["mail:draft", "sync:read"],
    )
    .await;
    let (mcp_agent, _) = grant(
        &app,
        U_OWNER_A,
        "g-mcp",
        wire::AgentAudience::Mcp,
        &["mail:draft", "mail:search"],
    )
    .await;

    // ------------------------------------------------ one service layer: one draft, one revision counter
    let d1 = draft_id(1);
    let created = data(
        &tool(
            &app,
            &mcp_agent,
            "mail.drafts.create",
            json!({ "idempotency_key": "mc-1", "draft_id": d1, "account_id": ACCT_A, "content": content_json(&[]) }),
        )
        .await,
    );
    assert_eq!(created["revision"], 1);
    // The REST agent edits the MCP draft from revision 1; the UI sees revision 2.
    let r = rest(&app, update_draft("ru-1", &d1, 1), &rest_agent).await;
    ok(&r);
    assert_eq!(r.body["revision"], 2, "{}", r.body);
    let r = rest(
        &app,
        wire::get_draft_request(&d1, None, None, Some(ORG_A)),
        &ui,
    )
    .await;
    ok(&r);
    assert_eq!(r.body["revision"], 2, "{}", r.body);
    // A stale revision is a conflict on every surface.
    assert_eq!(
        refused(&rest(&app, update_draft("uu-stale", &d1, 1), &ui).await),
        "conflict"
    );
    assert_eq!(
        refused(
            &tool(
                &app,
                &mcp_agent,
                "mail.drafts.update",
                json!({ "idempotency_key": "mu-stale", "draft_id": d1, "base_revision": 1, "content": content_json(&[]) }),
            )
            .await
        ),
        "conflict"
    );
    // The UI edits from 2, the MCP agent from 3: one counter.
    let r = rest(&app, update_draft("uu-2", &d1, 2), &ui).await;
    ok(&r);
    assert_eq!(r.body["revision"], 3, "{}", r.body);
    let edited = data(
        &tool(
            &app,
            &mcp_agent,
            "mail.drafts.update",
            json!({ "idempotency_key": "mu-3", "draft_id": d1, "base_revision": 3, "content": content_json(&[]) }),
        )
        .await,
    );
    assert_eq!(edited["revision"], 4);
    assert_eq!(
        mail.draft_count(ORG_A, ACCT_A),
        1,
        "one draft, not one per surface"
    );

    // ------------------------------------------------ one authorization: the same refusal everywhere
    // A foreign and an unknown account are not_found on all three surfaces.
    for account in [ACCT_B, ACCT_UNKNOWN] {
        let codes = [
            refused(&rest(&app, create_draft("uf", &draft_id(2), account), &ui).await),
            refused(&rest(&app, create_draft("rf", &draft_id(2), account), &rest_agent).await),
            refused(
                &tool(
                    &app,
                    &mcp_agent,
                    "mail.drafts.create",
                    json!({ "idempotency_key": "mf", "draft_id": draft_id(2), "account_id": account, "content": content_json(&[]) }),
                )
                .await,
            ),
        ];
        assert_eq!(codes, ["not_found"; 3], "{account}");
    }
    // A member with a read-only grant on ACCT_A cannot change state there, nor can their agents (the scope list
    // names mail:draft, but an agent is never more than its member).
    let (reader_rest, _) = grant(
        &app,
        U_READER_A,
        "g-reader-rest",
        wire::AgentAudience::Rest,
        &["mail:draft"],
    )
    .await;
    let (reader_mcp, _) = grant(
        &app,
        U_READER_A,
        "g-reader-mcp",
        wire::AgentAudience::Mcp,
        &["mail:draft"],
    )
    .await;
    let codes = [
        refused(&rest(&app, create_draft("ur", &draft_id(3), ACCT_A), &token(U_READER_A)).await),
        refused(&rest(&app, create_draft("rr", &draft_id(3), ACCT_A), &reader_rest).await),
        refused(
            &tool(
                &app,
                &reader_mcp,
                "mail.drafts.create",
                json!({ "idempotency_key": "mr", "draft_id": draft_id(3), "account_id": ACCT_A, "content": content_json(&[]) }),
            )
            .await,
        ),
    ];
    assert_eq!(codes, ["scope_required"; 3]);
    assert_eq!(mail.draft_count(ORG_A, ACCT_A), 1);

    // ------------------------------------------------ one quota: the account budget is shared by all surfaces
    // Rotate the surfaces on ACCT_A until one is refused; then every surface is refused on that account.
    let search = json!({ "account_ids": [ACCT_A], "text": "rapor" });
    let mut successes = 0u32;
    let mut first_refusal = None;
    for i in 0..(3 * ACCOUNT_BUDGET) {
        let r = match i % 3 {
            0 => rest(&app, snapshot(ACCT_A, Some(ORG_A)), &ui).await,
            1 => rest(&app, snapshot(ACCT_A, None), &rest_agent).await,
            _ => tool(&app, &mcp_agent, "mail.search", search.clone()).await,
        };
        match outcome(&r) {
            (true, _) => successes += 1,
            (false, code) => {
                assert_eq!(code, "rate_limited", "{}", r.body);
                first_refusal = Some(i);
                break;
            }
        }
    }
    let first = first_refusal.expect("the shared account budget runs out");
    assert!(
        successes < ACCOUNT_BUDGET,
        "per-surface budgets would allow {successes} calls"
    );
    // Whichever surface hit the limit, the other two are refused too, with a retry time.
    let ui_r = rest(&app, snapshot(ACCT_A, Some(ORG_A)), &ui).await;
    assert_eq!(refused(&ui_r), "rate_limited");
    assert_eq!(ui_r.status, 429);
    let rest_r = rest(&app, snapshot(ACCT_A, None), &rest_agent).await;
    assert_eq!(refused(&rest_r), "rate_limited");
    assert_eq!(rest_r.status, 429);
    let mcp_r = tool(&app, &mcp_agent, "mail.search", search.clone()).await;
    assert_eq!(refused(&mcp_r), "rate_limited", "after refusal #{first}");
    assert!(
        mcp_r.body["result"]["structuredContent"]["error"]["retry_after_s"]
            .as_u64()
            .is_some_and(|s| s >= 1),
        "{}",
        mcp_r.body
    );
    // The budget is the account's: the member's other account is unaffected.
    ok(&rest(&app, snapshot(ACCT_A2, Some(ORG_A)), &ui).await);
}

// ---------------------------------------------------------------- all plans, retries and replay

#[derive(Default)]
struct Receiver {
    events: Mutex<Vec<String>>,
    script: Mutex<VecDeque<u16>>,
}

async fn receive(rx: Arc<Receiver>, headers: HeaderMap, body: Bytes) -> Response {
    let v: Value = serde_json::from_slice(&body).unwrap_or_default();
    if v["type"] == "webhook.challenge" {
        return (
            StatusCode::OK,
            [("content-type", "application/json")],
            json!({ "challenge": v["challenge"] }).to_string(),
        )
            .into_response();
    }
    let event = headers
        .get("towhom-event-id")
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    assert_eq!(v["id"], event.as_str(), "envelope id = event header");
    rx.events.lock().expect("lock").push(event);
    let status = rx.script.lock().expect("lock").pop_front().unwrap_or(200);
    StatusCode::from_u16(status)
        .unwrap_or(StatusCode::OK)
        .into_response()
}

async fn start_receiver() -> (Arc<Receiver>, String) {
    let rx = Arc::new(Receiver::default());
    let state = rx.clone();
    let app = Router::new()
        .fallback(move |headers: HeaderMap, body: Bytes| receive(state.clone(), headers, body));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("addr"));
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (rx, base)
}

#[tokio::test(flavor = "multi_thread")]
async fn agents_work_on_every_plan_and_webhook_retries_and_replay_cross_surfaces() {
    let f = ApiFixture::start().await.expect("fixture");
    f.store_email(ORG_A, ACCT_A, FROM).await;
    let mail = FakeMail::new();
    let service = f
        .service
        .clone()
        .with_drafts(mail.drafts(f.app_pool().clone()))
        .with_webhooks(loopback_webhooks());
    let app = app(&service);
    let ui = token(U_OWNER_A);
    let (rest_agent, _) = grant(
        &app,
        U_OWNER_A,
        "g-rest",
        wire::AgentAudience::Rest,
        &["sync:read", "webhooks:manage", "events:read"],
    )
    .await;
    let (mcp_agent, _) = grant(
        &app,
        U_OWNER_A,
        "g-mcp",
        wire::AgentAudience::Mcp,
        &["mail:draft", "mail:send"],
    )
    .await;

    // ------------------------------------------------ every plan serves the agent surfaces (within limits)
    let matrix = EntitlementMatrix::proposed();
    let plans: Vec<String> = matrix.plan_ids().map(str::to_owned).collect();
    assert!(plans.len() >= 2, "{plans:?}");
    for (n, plan) in plans.iter().enumerate() {
        let tier = &matrix.plan(plan).expect("plan").api_tier;
        assert!(
            !tier.trim().is_empty(),
            "{plan}: REST/MCP/webhooks on every plan"
        );
        f.exec(&format!(
            "DELETE FROM entitlements WHERE organization_id = '{ORG_A}';
             INSERT INTO entitlements (id, organization_id, plan, status, config_version)
             VALUES ('01900000-0000-7000-8000-0000000d{n:04x}', '{ORG_A}', '{plan}', 'active', 1)"
        ))
        .await;
        let r = rest(&app, wire::get_entitlements_request(None, Some(ORG_A)), &ui).await;
        ok(&r);
        assert_eq!(r.body["plan"], plan.as_str(), "the record took effect");
        ok(&rest(&app, snapshot(ACCT_A, None), &rest_agent).await);
        data(
            &tool(
                &app,
                &mcp_agent,
                "mail.drafts.create",
                json!({ "idempotency_key": format!("plan-{n}"), "draft_id": draft_id(0x100 + n as u32), "account_id": ACCT_A, "content": content_json(&[]) }),
            )
            .await,
        );
    }
    // The self-hosted local plan too.
    let local = app_with(&service, EntitlementMatrix::self_hosted());
    ok(&rest(&local, snapshot(ACCT_A, None), &rest_agent).await);
    data(
        &tool(
            &local,
            &mcp_agent,
            "mail.drafts.create",
            json!({ "idempotency_key": "plan-local", "draft_id": draft_id(0x1ff), "account_id": ACCT_A, "content": content_json(&[]) }),
        )
        .await,
    );

    // ------------------------------------------------ an MCP event reaches a REST-registered webhook: retry, replay
    let (rx, base) = start_receiver().await;
    let r = rest(
        &app,
        wire::create_webhook_request(
            "wh-1",
            None,
            None,
            &wire::WebhookCreate {
                url: format!("{base}/hook"),
                event_types: vec!["approval.requested".to_owned()],
                account_ids: None,
            },
        ),
        &rest_agent,
    )
    .await;
    assert!((200..300).contains(&r.status), "{} {}", r.status, r.body);
    let webhook = r.body["webhook"]["webhook_id"]
        .as_str()
        .expect("webhook")
        .to_owned();
    // The MCP agent asks to send a draft: an approval request, which emits `approval.requested`.
    let d = draft_id(0x200);
    data(
        &tool(
            &app,
            &mcp_agent,
            "mail.drafts.create",
            json!({ "idempotency_key": "wd-1", "draft_id": d, "account_id": ACCT_A, "content": content_json(&[]) }),
        )
        .await,
    );
    let asked = data(
        &tool(
            &app,
            &mcp_agent,
            "mail.messages.send",
            json!({ "idempotency_key": "ask-1", "draft_id": d, "draft_revision": 1, "content": content_json(&[RECIPIENT]) }),
        )
        .await,
    );
    assert_eq!(asked["status"], "pending");
    // The first attempt fails; the retry (once due) delivers the same event.
    rx.script.lock().expect("lock").push_back(500);
    let report = service.deliver_due_webhooks(50).await.expect("deliver");
    assert_eq!((report.delivered, report.failed), (0, 1), "{report:?}");
    f.exec("UPDATE webhook_deliveries SET next_run_at = now() WHERE status = 'failed'")
        .await;
    let report = service.deliver_due_webhooks(50).await.expect("deliver");
    assert_eq!((report.delivered, report.failed), (1, 0), "{report:?}");
    let log = |who: String| {
        let app = app.clone();
        let webhook = webhook.clone();
        async move {
            rest(
                &app,
                wire::list_webhook_deliveries_request(&webhook, None, None),
                &who,
            )
            .await
        }
    };
    let entries = log(rest_agent.clone()).await;
    ok(&entries);
    let delivery = &entries.body["deliveries"][0];
    assert_eq!(
        delivery["event_type"], "approval.requested",
        "{}",
        entries.body
    );
    assert_eq!(delivery["status"], "delivered");
    assert_eq!(delivery["attempt"], 2);
    let delivery_id = delivery["delivery_id"].as_str().expect("id").to_owned();
    // Replay through REST: the same event ID goes again.
    let r = rest(
        &app,
        wire::replay_webhook_delivery_request(&webhook, &delivery_id, "rp-1", None, None),
        &rest_agent,
    )
    .await;
    ok(&r);
    assert_eq!(r.body["status"], "pending", "{}", r.body);
    let report = service.deliver_due_webhooks(50).await.expect("deliver");
    assert_eq!(report.delivered, 1, "{report:?}");
    let events = rx.events.lock().expect("lock").clone();
    assert_eq!(events.len(), 3, "{events:?}");
    assert!(
        events.iter().all(|e| !e.is_empty() && *e == events[0]),
        "stable event ID across retry and replay: {events:?}"
    );
}

fn app_with(service: &Service, matrix: EntitlementMatrix) -> Router {
    app(&service.clone().with_entitlements(matrix))
}

// ---------------------------------------------------------------- a bypassing handler fails

const MCP_SRC: &str = include_str!("../src/mcp.rs");
const HTTP_SRC: &str = include_str!("../../server-api/src/http.rs");

/// `listSmartBoxes` → `list_smart_boxes`.
fn snake(operation: &str) -> String {
    let mut s = String::new();
    for c in operation.chars() {
        if c.is_ascii_uppercase() {
            s.push('_');
            s.push(c.to_ascii_lowercase());
        } else {
            s.push(c);
        }
    }
    s
}

/// Every `service.<method>(` call in `src` (whitespace and line breaks allowed around the dot), excluding the
/// authorization check `admit_agent` (a gate, not a service path).
fn service_calls(src: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let bytes = src.as_bytes();
    let mut from = 0;
    while let Some(pos) = src[from..].find("service") {
        let start = from + pos;
        from = start + "service".len();
        let before = start.checked_sub(1).map(|i| bytes[i]);
        if before.is_some_and(|b| b.is_ascii_alphanumeric() || b == b'_') {
            continue;
        }
        let rest = src[from..].trim_start();
        let Some(rest) = rest.strip_prefix('.') else {
            continue;
        };
        let rest = rest.trim_start();
        let name: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
            .collect();
        if !name.is_empty()
            && rest[name.len()..].trim_start().starts_with('(')
            && name != "admit_agent"
        {
            out.insert(name);
        }
    }
    out
}

/// The body of `async fn <name>(` in `src` (up to the next item at column 0).
fn function<'a>(src: &'a str, name: &str) -> Option<&'a str> {
    let start = src.find(&format!("\nasync fn {name}("))? + 1;
    let tail = &src[start..];
    let end = tail[1..]
        .find("\nasync fn ")
        .into_iter()
        .chain(tail[1..].find("\nfn "))
        .chain(tail[1..].find("\npub "))
        .min()
        .map_or(tail.len(), |e| e + 1);
    Some(&tail[..end])
}

/// The match arms of the MCP dispatcher `run`: tool name → arm text.
fn arms(src: &str) -> Vec<(String, String)> {
    let Some(body) = function(src, "run") else {
        return Vec::new();
    };
    let mut out: Vec<(String, String)> = Vec::new();
    for line in body.lines() {
        let indent = line.len() - line.trim_start().len();
        let t = line.trim_start();
        let head = (indent == 8)
            .then(|| t.strip_prefix('"'))
            .flatten()
            .and_then(|t| t.split_once("\" =>"));
        if let Some((name, _)) = head {
            out.push((name.to_owned(), String::new()));
        } else if indent == 8 && t.starts_with("_ =>") {
            break;
        } else if let Some((_, arm)) = out.last_mut() {
            arm.push_str(line);
            arm.push('\n');
        }
    }
    out
}

/// Every MCP tool whose implementation leaves the shared path: no arm, no service call, or a service method the REST
/// handler of its operation (or of an operation the arm admits by `admit_agent(principal, "<op>", …)`) never calls.
fn bypasses(mcp_src: &str, http_src: &str) -> Vec<String> {
    let arms = arms(mcp_src);
    let mut out = Vec::new();
    for c in contracts() {
        let Some((_, arm)) = arms.iter().find(|(n, _)| *n == c.name) else {
            out.push(format!("{}: no dispatcher arm", c.name));
            continue;
        };
        let mut operations = vec![c.operation.clone()];
        for piece in arm.split("admit_agent(").skip(1) {
            if let Some(op) = piece.split('"').nth(1) {
                operations.push(op.to_owned());
            }
        }
        let mut rest_calls = BTreeSet::new();
        for op in &operations {
            match function(http_src, &snake(op)) {
                Some(handler) => rest_calls.extend(service_calls(handler)),
                None => out.push(format!("{}: no REST handler for {op}", c.name)),
            }
        }
        let calls = service_calls(arm);
        if calls.is_empty() {
            out.push(format!("{}: calls no service method", c.name));
        }
        for m in calls.difference(&rest_calls) {
            out.push(format!(
                "{}: service.{m} is not the path of REST {}",
                c.name,
                operations.join("/")
            ));
        }
    }
    out
}

#[test]
fn every_mcp_tool_runs_the_service_method_of_its_rest_operation() {
    assert_eq!(arms(MCP_SRC).len(), contracts().len(), "one arm per tool");
    assert_eq!(bypasses(MCP_SRC, HTTP_SRC), Vec::<String>::new());
}

#[test]
fn a_bypassing_tool_is_red() {
    // A tool that calls a service method its REST operation does not use (its own path).
    let own_path = MCP_SRC.replacen(
        "service.search(caller, &request)",
        "service.search_unchecked(caller, &request)",
        1,
    );
    assert_ne!(own_path, MCP_SRC, "planted");
    assert_eq!(
        bypasses(&own_path, HTTP_SRC),
        vec!["mail.search: service.search_unchecked is not the path of REST searchMail".to_owned()]
    );
    // A tool that reaches data without any service call.
    let no_service = MCP_SRC.replacen(
        "let r = service.search(caller, &request).await?;",
        "let r = direct_query(caller, &request).await?;",
        1,
    );
    assert_ne!(no_service, MCP_SRC, "planted");
    assert_eq!(
        bypasses(&no_service, HTTP_SRC),
        vec!["mail.search: calls no service method".to_owned()]
    );
    // A REST handler that stops calling the service method breaks the pairing too.
    let rest_bypass = HTTP_SRC.replacen(
        "state.service.search(&c, &req).await",
        "direct_query(&c, &req).await",
        1,
    );
    assert_ne!(rest_bypass, HTTP_SRC, "planted");
    assert_eq!(
        bypasses(MCP_SRC, &rest_bypass),
        vec!["mail.search: service.search is not the path of REST searchMail".to_owned()]
    );
}
