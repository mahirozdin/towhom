// SPDX-License-Identifier: AGPL-3.0-only
//! P14.09 acceptance — cross-tenant negatives for **every** MCP tool (E17, I-09, I-11), against PostgreSQL and a
//! fake mail provider.
//!
//! Expected behaviour comes from blueprint §9.3 / §13.3, docs/api/mcp.md, `.claude/rules/tenancy.md` ("a new MCP
//! tool without a cross-tenant negative test is not done") — not from the implementation:
//!
//! * an MCP agent of another tenant, and an agent of A's own owner whose grant lists only another account of A, get
//!   `not_found` from every tool that names one of A's accounts, messages, drafts or boxes — the same answer as for
//!   an unknown ID (the existence of an ungranted resource is never revealed);
//! * listing tools never show A's resources to another tenant's agent, and a box preview of the member's own box
//!   never shows messages of an account the agent grant does not list;
//! * a tool contract added to `contracts/mcp/` without a case here fails (coverage);
//! * P14.12: `mail.accounts.list` never lists A's accounts to another tenant's agent, and `mail.webhooks.create`
//!   limited to A's account is `not_found` like an unknown account (no endpoint is registered).
//! * P14.20: `mail.messages.list`/`.get`, `mail.threads.get`, `mail.attachments.get` and `mail.messages.reply` naming
//!   A's account, message or thread are `not_found` like unknown IDs (a refused reply leaves no draft), and
//!   `mail.events.list` never replays A's events to another tenant's agent.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use agent_api::mcp::{self, McpConfig};
use agent_api::tools::SOURCES;
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use service::harness::*;

const ORIGIN: &str = "https://api.towhom.test";
/// A third account of A; the owner holds `manage`. The owner's agent lists only this one.
const ACCT_A3: &str = "01900000-0000-7000-8000-00000001a003";
const D_A: &str = "01900000-0000-7000-8000-0000000fb001";
const UNKNOWN: &str = "01900000-0000-7000-8000-0000000fbfff";
/// The seeded thread of A's messages.
const THREAD_A: &str = "01900000-0000-7000-8000-00000007a001";

async fn post(
    app: &Router,
    path: &str,
    bearer: &str,
    org: Option<&str>,
    body: Value,
) -> (u16, Value) {
    let mut b = Request::builder()
        .method("POST")
        .uri(path)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("idempotency-key", format!("k-{}", body.to_string().len()))
        .header("authorization", format!("Bearer {bearer}"));
    if let Some(o) = org {
        b = b.header("x-organization-id", o);
    }
    let res =
        tower::ServiceExt::oneshot(app.clone(), b.body(Body::from(body.to_string())).unwrap())
            .await
            .expect("infallible");
    let status = res.status().as_u16();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// `tools/call` → (`isError`, error code or the structured data).
async fn tool(app: &Router, bearer: &str, name: &str, arguments: Value) -> (bool, Value) {
    let msg = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                      "params": { "name": name, "arguments": arguments } });
    let (status, body) = post(app, mcp::MCP_PATH, bearer, None, msg).await;
    assert_eq!(status, 200, "{name}: {body}");
    let result = &body["result"];
    assert!(result.is_object(), "{name}: {body}");
    let err = result["isError"] == true;
    let sc = &result["structuredContent"];
    (
        err,
        if err {
            sc["error"]["code"].clone()
        } else {
            sc["data"].clone()
        },
    )
}

/// The IDs a tool call names.
struct Ids<'a> {
    account: &'a str,
    message: &'a str,
    draft: &'a str,
    smart_box: &'a str,
    thread: &'a str,
}

fn content() -> Value {
    json!({ "to": ["alıcı@example.test"], "cc": [], "subject": "Konu ğüşiöç", "body_text": "Merhaba" })
}

/// Arguments of `name` naming `ids`; `None` for a tool that names no resource. Panics on a tool without a case.
fn arguments(name: &str, ids: &Ids<'_>, n: usize) -> Option<Value> {
    let key = format!("e17-{name}-{n}");
    Some(match name {
        "mail.accounts.list" | "mail.boxes.list" | "mail.events.list" => return None,
        // P14.20.
        "mail.messages.list" => json!({ "account_id": ids.account }),
        "mail.messages.get" => {
            json!({ "account_id": ids.account, "message_id": ids.message, "representation": "metadata" })
        }
        "mail.threads.get" => json!({ "thread_id": ids.thread }),
        "mail.attachments.get" => json!({ "account_id": ids.account, "message_id": ids.message }),
        "mail.messages.reply" => json!({
            "idempotency_key": key, "draft_id": format!("01900000-0000-7000-8000-0000000fd{n:03x}"),
            "account_id": ids.account, "message_id": ids.message, "content": content()
        }),
        "mail.boxes.query" => json!({ "box_id": ids.smart_box }),
        "mail.context.get" => {
            json!({ "account_id": ids.account, "message_id": ids.message, "representation": "metadata" })
        }
        "mail.drafts.create" => json!({
            "idempotency_key": key, "draft_id": format!("01900000-0000-7000-8000-0000000fc{n:03x}"),
            "account_id": ids.account, "content": content()
        }),
        "mail.drafts.update" => json!({
            "idempotency_key": key, "draft_id": ids.draft, "base_revision": 1, "content": content()
        }),
        "mail.followup.set" => json!({
            "idempotency_key": key, "account_id": ids.account, "message_id": ids.message,
            "due_at": "2030-01-07T09:00:00Z"
        }),
        "mail.messages.archive" => {
            json!({ "idempotency_key": key, "account_id": ids.account, "message_ids": [ids.message] })
        }
        "mail.messages.send" => json!({
            "idempotency_key": key, "draft_id": ids.draft, "draft_revision": 1, "content": content()
        }),
        "mail.messages.set_flags" => json!({
            "idempotency_key": key, "account_id": ids.account, "message_ids": [ids.message],
            "flag": "read", "value": true
        }),
        "mail.search" => json!({ "account_ids": [ids.account], "text": "rapor" }),
        "mail.snooze.set" => json!({
            "idempotency_key": key, "account_id": ids.account, "message_id": ids.message,
            "until": "2030-01-07T09:00:00Z"
        }),
        // P14.12: an endpoint limited to an account the agent cannot read is refused before the challenge.
        "mail.webhooks.create" => json!({
            "idempotency_key": key, "url": "http://127.0.0.1:9/e17-hook",
            "event_types": ["message.received"], "account_ids": [ids.account]
        }),
        other => panic!("MCP tool {other} has no cross-tenant case here: add one (E17)"),
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn every_mcp_tool_is_cross_tenant_safe() {
    let f = ApiFixture::start().await.expect("fixture");
    f.store_email(ORG_A, ACCT_A, "ortak@örnek.test").await;
    f.exec(&format!(
        "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                                       identity_key_version, email_enc, connection_state)
         VALUES ('{ACCT_A3}', '{ORG_A}', 'shared', 'fastmail', 'jmap', decode(repeat('a3', 32), 'hex'), 1,
                 decode('01' || repeat('ab', 48), 'hex'), 'connected');
         INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                                     scope, granted_by_membership_id)
         VALUES ('01900000-0000-7000-8000-00000006a0a3', '{ORG_A}', '{ACCT_A3}', 'member',
                 '01900000-0000-7000-8000-00000003a001', 'manage', '01900000-0000-7000-8000-00000003a001');
         INSERT INTO webhook_events (id, organization_id, mailbox_account_id, event_type, schema_version, data,
                                     occurred_at)
         VALUES ('01900000-0000-7000-8000-0000000fbe01', '{ORG_A}', '{ACCT_A}', 'message.received', 1,
                 '{{\"message_id\": \"{msg}\", \"revision\": 1}}', '2026-12-17T10:00:00Z');",
        msg = MSG_A[0],
    ))
    .await;
    let mail = FakeMail::new();
    let service = f
        .service
        .clone()
        .with_drafts(mail.drafts(f.app_pool().clone()))
        .with_search(mail.search(service::search::SearchLimits::default()))
        .with_streams(mail.streams(Default::default()))
        .with_webhooks(loopback_webhooks());
    let config = McpConfig {
        public_origin: ORIGIN.to_owned(),
        authorization_servers: vec![],
        allowed_origins: vec![],
    };
    let app =
        server_api::http::router(service.clone(), server_api::http::InstanceConfig::default())
            .merge(mcp::router(service.clone(), config));

    // A's resources: a draft of ACCT_A and a box of A's owner.
    let owner = token(U_OWNER_A);
    let (s, b) = post(
        &app,
        "/v1/drafts",
        &owner,
        Some(ORG_A),
        json!({ "draft_id": D_A, "account_id": ACCT_A, "content": content() }),
    )
    .await;
    assert_eq!(s, 201, "{b}");
    let (s, b) = post(
        &app,
        "/v1/smart-boxes",
        &owner,
        Some(ORG_A),
        json!({ "definition": r#"{"name":"keep","version":1,"semantic":[{"label":"a customer asks for payment","min_score":0.8}],"action":"view_only"}"# }),
    )
    .await;
    assert_eq!(s, 200, "{b}");
    let smart_box = b["id"].as_str().expect("box").to_owned();

    // Every scope a tool names, `events:read`, which registering a webhook also needs (P14.05), and
    // `mail:metadata`, which `mail.context.get`'s metadata representation also needs (P14.14).
    let scopes: Vec<String> = agent_api::tools::contracts()
        .iter()
        .map(|c| c.scope.clone())
        .chain(["events:read".to_owned(), "mail:metadata".to_owned()])
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut agents = Vec::new();
    for (label, user, org, account) in [
        ("B's agent", U_OWNER_B, ORG_B, ACCT_B),
        ("A's agent unlisted", U_OWNER_A, ORG_A, ACCT_A3),
    ] {
        let (s, b) = post(
            &app,
            "/v1/agent-grants",
            &token(user),
            Some(org),
            json!({ "principal_id": label, "audience": "mcp", "scopes": scopes, "account_ids": [account] }),
        )
        .await;
        assert_eq!(s, 200, "{b}");
        agents.push((label, b["token"].as_str().expect("token").to_owned()));
    }

    let foreign = Ids {
        account: ACCT_A,
        message: MSG_A[0],
        draft: D_A,
        smart_box: &smart_box,
        thread: THREAD_A,
    };
    let unknown = Ids {
        account: ACCT_UNKNOWN,
        message: UNKNOWN,
        draft: UNKNOWN,
        smart_box: UNKNOWN,
        thread: UNKNOWN,
    };
    let a_ids = [
        ORG_A,
        ACCT_A,
        MSG_A[0],
        MSG_A[1],
        MSG_A[2],
        D_A,
        smart_box.as_str(),
        THREAD_A,
    ];
    let mut failures = Vec::new();
    let mut n = 0;
    for (name, _) in SOURCES {
        for (label, agent) in &agents {
            n += 1;
            let Some(args) = arguments(name, &foreign, n) else {
                // A listing: another tenant's agent sees none of A's resources.
                let (err, data) = tool(&app, agent, name, json!({})).await;
                let text = data.to_string();
                // P14.20: an event of A's account is never replayed to an agent whose grant does not list it (the
                // owner's own agent may see the owner's member events, such as its box).
                let unlisted_events = *name == "mail.events.list"
                    && (err || [ACCT_A, MSG_A[0]].iter().any(|id| text.contains(id)));
                if unlisted_events
                    || (label.starts_with("B's")
                        && (err || a_ids.iter().any(|id| text.contains(id))))
                {
                    failures.push(format!("{name} as {label}: {data}"));
                }
                continue;
            };
            // The member's own box is the member's view state: its preview runs, over the listed account only.
            if *name == "mail.boxes.query" && label.contains("unlisted") {
                let (err, data) = tool(&app, agent, name, args).await;
                let text = data.to_string();
                if err || MSG_A.iter().any(|m| text.contains(m)) || text.contains(ACCT_A) {
                    failures.push(format!("{name} as {label} shows unlisted mail: {data}"));
                }
                continue;
            }
            let got = tool(&app, agent, name, args).await;
            n += 1;
            let control = tool(
                &app,
                agent,
                name,
                arguments(name, &unknown, n).expect("args"),
            )
            .await;
            if got != (true, json!("not_found")) || got != control {
                failures.push(format!(
                    "{name} as {label}: A's IDs → {got:?}, unknown IDs → {control:?}"
                ));
            }
        }
    }
    assert_eq!(failures, Vec::<String>::new());
    // Nothing was written into A by the refused calls: only the owner's draft exists there.
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM provider_drafts WHERE organization_id = '{ORG_A}'"
        ))
        .await,
        1
    );
    assert_eq!(
        f.count("SELECT count(*) FROM webhook_endpoints").await,
        0,
        "a refused webhook registration left an endpoint"
    );
}

#[test]
#[should_panic(expected = "has no cross-tenant case")]
fn a_tool_without_a_case_is_red() {
    let ids = Ids {
        account: ACCT_A,
        message: MSG_A[0],
        draft: D_A,
        smart_box: UNKNOWN,
        thread: UNKNOWN,
    };
    let _ = arguments("mail.messages.forward", &ids, 0);
}
