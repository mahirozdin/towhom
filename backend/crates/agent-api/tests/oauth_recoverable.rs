// SPDX-License-Identifier: AGPL-3.0-only
//! P14.24 acceptance: a consent decision that fails with a recoverable error does not use the pending MCP
//! authorization up, so the member can correct the decision instead of restarting the client's OAuth flow.
//!
//! Expected behaviour comes from the P14 phase review (P14-R1-4: "a 404/400/transient error forces a full OAuth
//! restart; validate or restore before consuming") and `.claude/rules/ai-agents.md` — not from the implementation:
//!
//! * an approval the grant checks refuse — another tenant's account (`404`, I-09), an invalid grant such as a
//!   repeated account (`400`), a reused idempotency key (`409`) — issues nothing and leaves the request pending:
//!   the consent screen still reads it and a corrected approval returns a code;
//! * a successful decision still uses the request up (a second decision is `404`), and the code it returns is
//!   redeemable exactly as before.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use agent_api::mcp::{self, McpConfig};
use agent_api::oauth;
use auth::pkce;
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use service::harness::*;
use service::mcp_oauth::{IpBlock, McpOAuthConfig};

const ORIGIN: &str = "https://api.towhom.test";
const CONSENT: &str = "https://app.towhom.test/mcp/consent";
const REDIRECT: &str = "http://127.0.0.1:47123/callback";
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

struct Res {
    status: u16,
    location: Option<String>,
    body: Value,
}

async fn send(app: &Router, req: Request<Body>) -> Res {
    let res = tower::ServiceExt::oneshot(app.clone(), req)
        .await
        .expect("infallible");
    let location = res
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let status = res.status().as_u16();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    Res {
        status,
        location,
        body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    }
}

async fn get(app: &Router, uri: &str, bearer: &str) -> Res {
    let req = Request::builder()
        .method("GET")
        .uri(uri)
        .header("authorization", format!("Bearer {bearer}"))
        .header("x-organization-id", ORG_A)
        .body(Body::empty())
        .unwrap();
    send(app, req).await
}

async fn post_json(app: &Router, uri: &str, bearer: &str, key: &str, body: Value) -> Res {
    let req = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .header("idempotency-key", key)
        .header("authorization", format!("Bearer {bearer}"))
        .header("x-organization-id", ORG_A)
        .body(Body::from(body.to_string()))
        .unwrap();
    send(app, req).await
}

fn param(url: &str, name: &str) -> Option<String> {
    let q = url.split_once('?').map(|(_, q)| q).unwrap_or("");
    url::form_urlencoded::parse(q.as_bytes())
        .into_owned()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_recoverable_grant_failure_keeps_the_pending_authorization() {
    let f = ApiFixture::start().await.expect("fixture");
    let service = f.service.clone().with_mcp_oauth(McpOAuthConfig {
        issuer: ORIGIN.to_owned(),
        consent_url: CONSENT.to_owned(),
        resources: vec![format!("{ORIGIN}/mcp")],
        trusted_proxies: IpBlock::LOOPBACK.to_vec(),
    });
    let app =
        server_api::http::router(service.clone(), server_api::http::InstanceConfig::default())
            .merge(mcp::router(
                service.clone(),
                McpConfig {
                    public_origin: ORIGIN.to_owned(),
                    authorization_servers: vec![],
                    allowed_origins: vec![],
                },
            ));
    let owner = token(U_OWNER_A);

    // Register a client and start one authorization.
    let req = Request::builder()
        .method("POST")
        .uri(oauth::REGISTER_PATH)
        .header("content-type", "application/json")
        .body(Body::from(
            json!({ "client_name": "Masaüstü İstemci", "redirect_uris": [REDIRECT] }).to_string(),
        ))
        .unwrap();
    let r = send(&app, req).await;
    assert_eq!(r.status, 201, "{}", r.body);
    let client_id = r.body["client_id"].as_str().expect("client_id").to_owned();
    let mut s = url::form_urlencoded::Serializer::new(String::new());
    s.append_pair("response_type", "code")
        .append_pair("client_id", &client_id)
        .append_pair("redirect_uri", REDIRECT)
        .append_pair("code_challenge", &pkce::challenge_s256(VERIFIER))
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", "durum-xyz_1")
        .append_pair("scope", "accounts:read mail:search");
    let authorize = Request::builder()
        .method("GET")
        .uri(format!("{}?{}", oauth::AUTHORIZE_PATH, s.finish()))
        .body(Body::empty())
        .unwrap();
    let r = send(&app, authorize).await;
    assert_eq!(r.status, 302, "{}", r.body);
    let request = param(r.location.as_deref().expect("location"), "request").expect("request");
    let view_uri = format!("/v1/mcp-authorizations/{request}");
    let decide_uri = format!("{view_uri}/decide");
    assert_eq!(get(&app, &view_uri, &owner).await.status, 200);

    // A key already used by one of the member's grants (409 from the grant).
    let used = post_json(
        &app,
        "/v1/agent-grants",
        &owner,
        "used-key",
        json!({ "principal_id": "rest", "audience": "rest", "scopes": ["accounts:read"], "account_ids": [ACCT_A] }),
    )
    .await;
    assert_eq!(used.status, 200, "{}", used.body);

    let failures = [
        (
            "another tenant's account",
            "d-foreign",
            json!({ "decision": "approve", "scopes": ["accounts:read"], "account_ids": [ACCT_B] }),
            404,
        ),
        (
            "a repeated account",
            "d-twice",
            json!({ "decision": "approve", "scopes": ["accounts:read"], "account_ids": [ACCT_A, ACCT_A] }),
            400,
        ),
        (
            "a reused idempotency key",
            "used-key",
            json!({ "decision": "approve", "scopes": ["accounts:read"], "account_ids": [ACCT_A] }),
            409,
        ),
    ];
    for (what, key, body, status) in failures {
        let r = post_json(&app, &decide_uri, &owner, key, body).await;
        assert_eq!(r.status, status, "{what}: {}", r.body);
        let v = get(&app, &view_uri, &owner).await;
        assert_eq!(
            v.status, 200,
            "{what}: the request stays pending: {}",
            v.body
        );
        assert_eq!(v.body["client_name"], "Masaüstü İstemci", "{what}");
        assert_eq!(
            v.body["requested_scopes"],
            json!(["accounts:read", "mail:search"]),
            "{what}"
        );
    }
    // Nothing was issued by the failed decisions: only the REST grant exists.
    let grants = get(&app, "/v1/agent-grants", &owner).await;
    assert_eq!(grants.status, 200, "{}", grants.body);
    let mcp_grants = grants.body["grants"]
        .as_array()
        .expect("grants")
        .iter()
        .filter(|g| g["audience"] == "mcp")
        .count();
    assert_eq!(mcp_grants, 0, "{}", grants.body);

    // The corrected approval succeeds and uses the request up.
    let r = post_json(
        &app,
        &decide_uri,
        &owner,
        "d-ok",
        json!({ "decision": "approve", "scopes": ["accounts:read"], "account_ids": [ACCT_A] }),
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.body);
    let to = r.body["redirect_to"]
        .as_str()
        .expect("redirect_to")
        .to_owned();
    assert!(to.starts_with(REDIRECT), "{to}");
    assert_eq!(param(&to, "state").as_deref(), Some("durum-xyz_1"));
    let code = param(&to, "code").expect("code");
    assert_eq!(get(&app, &view_uri, &owner).await.status, 404);
    let again = post_json(
        &app,
        &decide_uri,
        &owner,
        "d-again",
        json!({ "decision": "deny" }),
    )
    .await;
    assert_eq!(again.status, 404, "{}", again.body);

    // The code is redeemable for the approved token.
    let form: String = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs([
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("code_verifier", VERIFIER),
            ("client_id", client_id.as_str()),
            ("redirect_uri", REDIRECT),
        ])
        .finish();
    let req = Request::builder()
        .method("POST")
        .uri(oauth::TOKEN_PATH)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(Body::from(form))
        .unwrap();
    let r = send(&app, req).await;
    assert_eq!(r.status, 200, "{}", r.body);
    assert_eq!(r.body["scope"], "accounts:read");
    assert!(r.body["access_token"].as_str().is_some(), "{}", r.body);
}
