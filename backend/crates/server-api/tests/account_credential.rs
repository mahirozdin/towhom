// SPDX-License-Identifier: AGPL-3.0-only
//! P20.13b acceptance: `PUT /v1/accounts/{account_id}/credential` over HTTP against PostgreSQL (ADR-0033, I-09, I-10).
//!
//! Expected behaviour comes from ADR-0033 and contracts/openapi.yaml, not from the implementation:
//!
//! * only a member with a `manage` grant on the account: read-only `403`, no grant, another tenant or an unknown account
//!   `404`, an agent token `403` whatever its scopes; without a recent authentication `401 step_up_required`, audited;
//! * only an account in `auth_required`: another state is `409`;
//! * the answer says that the credential is stored (`pending`), a repeated key replays it;
//! * every outcome on a visible account is audited: `409` as failed, read-only `403` and step-up as denied, a replay, a
//!   `404` and an agent token not at all (P20.19);
//! * the secret is in no answer, log line, audit event, change or key record.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use domain::log;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

const SECRET: &str = "renewed-canary çğış 4711";

async fn call(app: &Router, req: wire::Request, bearer: &str) -> (u16, String) {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    b = b
        .header("authorization", format!("Bearer {bearer}"))
        .header("content-type", "application/json");
    let body = Body::from(req.body.unwrap_or_default());
    let res = tower::ServiceExt::oneshot(app.clone(), b.body(body).expect("request"))
        .await
        .expect("infallible");
    let status = res.status().as_u16();
    for (_, v) in res.headers() {
        assert!(!v.to_str().unwrap_or("").contains(SECRET));
    }
    let bytes = res.into_body().collect().await.expect("body").to_bytes();
    let text = String::from_utf8_lossy(&bytes).into_owned();
    assert!(!text.contains(SECRET) && !text.contains("4711"), "{text}");
    (status, text)
}

async fn renew(app: &Router, key: &str, account: &str, org: &str, bearer: &str) -> (u16, String) {
    let body = wire::RenewAccountCredentialRequest {
        auth_method: wire::CredentialMethod::AppPassword,
        secret: SECRET.to_owned(),
    };
    let req = wire::renew_account_credential_request(account, key, None, Some(org), &body);
    let (status, text) = call(app, req, bearer).await;
    let json: serde_json::Value = serde_json::from_str(&text).expect("json");
    let what = json["error"]["code"]
        .as_str()
        .or(json["connection_state"].as_str());
    (status, what.expect("code or state").to_owned())
}

#[tokio::test]
async fn a_refused_credential_is_renewed_by_its_manager_only() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let is = |status: u16, code: &str| (status, code.to_owned());
    f.exec(&format!(
        "UPDATE mailbox_accounts SET provider_preset = 'icloud', protocol = 'imap' WHERE id = '{ACCT_A}'"
    ))
    .await;
    log::start_capture();
    assert_eq!(
        renew(&app, "k-0", ACCT_A, ORG_A, &owner).await,
        is(409, "conflict"),
        "connected"
    );
    f.exec(&format!(
        "UPDATE mailbox_accounts SET connection_state = 'auth_required' WHERE id = '{ACCT_A}'"
    ))
    .await;

    for (user, org, account, want) in [
        (U_READER_A, ORG_A, ACCT_A, is(403, "scope_required")),
        (U_NOGRANT_A, ORG_A, ACCT_A, is(404, "not_found")),
        (U_OWNER_B, ORG_B, ACCT_A, is(404, "not_found")),
        (U_OWNER_B, ORG_A, ACCT_A, is(404, "not_found")),
        (U_OWNER_A, ORG_A, ACCT_B, is(404, "not_found")),
        (U_OWNER_A, ORG_A, ACCT_UNKNOWN, is(404, "not_found")),
    ] {
        assert_eq!(
            renew(&app, "k-1", account, org, &token(user)).await,
            want,
            "{user} {org} {account}"
        );
    }
    // An agent, whatever its grant allows.
    let grant = wire::AgentGrantCreate {
        principal_id: "agent".to_owned(),
        audience: wire::AgentAudience::Rest,
        scopes: vec!["accounts:read".to_owned(), "mail:modify".to_owned()],
        account_ids: vec![ACCT_A.to_owned()],
        expires_at: None,
    };
    let (status, issued) = call(
        &app,
        wire::create_agent_grant_request("g-1", None, Some(ORG_A), &grant),
        &owner,
    )
    .await;
    assert!((200..300).contains(&status), "{issued}");
    let issued: serde_json::Value = serde_json::from_str(&issued).expect("json");
    let agent = issued["token"].as_str().expect("token");
    assert_eq!(
        renew(&app, "k-1", ACCT_A, ORG_A, agent).await,
        is(403, "scope_required")
    );
    // No recent sign-in: refused and audited; the session stays valid.
    f.set_authenticated_ago(U_OWNER_A, 3600).await;
    assert_eq!(
        renew(&app, "k-1", ACCT_A, ORG_A, &owner).await,
        is(401, "step_up_required")
    );
    f.set_authenticated_ago(U_OWNER_A, 0).await;
    let secrets =
        format!("SELECT count(*) FROM provider_secrets WHERE mailbox_account_id = '{ACCT_A}'");
    assert_eq!(f.count(&secrets).await, 0, "nothing stored so far");

    for _ in 0..2 {
        assert_eq!(
            renew(&app, "k-1", ACCT_A, ORG_A, &owner).await,
            is(200, "pending")
        );
    }
    assert_eq!(f.count(&secrets).await, 1);
    let outcomes = f
        .texts(&format!(
            "SELECT outcome FROM audit_events WHERE action = 'mailbox.credential'
                AND target_ref = 'mailbox_account:{ACCT_A}' ORDER BY id"
        ))
        .await;
    // The first 409, the reader's 403, the missing step-up, the renewal; its replay adds nothing.
    assert_eq!(outcomes, ["failed", "denied", "denied", "succeeded"]);
    // A 404 or an agent token leaves no row anywhere: it would confirm to somebody that the account exists.
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'mailbox.credential'")
            .await,
        4
    );
    assert_eq!(
        f.texts(&format!(
            "SELECT actor_type || ' ' || actor_id::text FROM audit_events
              WHERE action = 'mailbox.credential' AND organization_id = '{ORG_A}' ORDER BY id"
        ))
        .await,
        [U_OWNER_A, U_READER_A, U_OWNER_A, U_OWNER_A].map(|u| format!("user {u}"))
    );

    let hits = f.canary_hits(&[SECRET, "renewed-canary", "4711"]).await;
    assert!(hits.is_empty(), "plaintext found: {hits:?}");
    let lines = log::finish_capture();
    assert_eq!(
        log::scan_all(&lines, &[SECRET, "renewed-canary"]),
        vec![],
        "{lines:#?}"
    );
}
