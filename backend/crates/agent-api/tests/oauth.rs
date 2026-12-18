// SPDX-License-Identifier: AGPL-3.0-only
//! P14.12 acceptance: the OAuth authorization-code flow MCP clients use to obtain an `mcp` agent token, against
//! PostgreSQL.
//!
//! Expected behaviour comes from blueprint §13.3, docs/api/mcp.md, `.claude/rules/ai-agents.md` /
//! `credentials.md`, ADR-0011 and the MCP 2025-06-18 authorization specification (OAuth 2.1, PKCE S256, RFC 7591
//! registration, RFC 8414 metadata, RFC 8707 resource, RFC 9207 `iss`) — not from the implementation:
//!
//! * discovery: the RFC 9728 resource metadata names this API as authorization server; its RFC 8414 metadata offers
//!   the code flow with S256 and public clients only;
//! * a client registers redirect URIs (https or loopback http only), and `GET /oauth/authorize` sends the browser to
//!   ToWhom's consent screen; an unregistered redirect URI never redirects (400), a later refusal (no PKCE, unknown
//!   scope, foreign resource) goes back to the client with an OAuth error, its `state` and `iss`;
//! * consent is first-party: the signed-in member sees the client's claimed name, redirect URI and the requested
//!   scopes; an agent token cannot read or decide it; a high-risk scope is approvable only when the client asked for
//!   it by name; approving with another tenant's account is `not_found` (I-09), the request stays pending;
//! * the code is redeemed once, only with the exact client, redirect URI and PKCE verifier; the token is an `mcp`
//!   agent grant limited to the approved scopes and accounts (refused on REST, `mail.accounts.list` shows only the
//!   approved account), audited as `agent_grant.issue`; denial redirects with `access_denied` and issues nothing.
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
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-ğ";
const STATE: &str = "durum-xyz_123";

struct Res {
    status: u16,
    location: Option<String>,
    cache_control: Option<String>,
    body: Value,
}

async fn send(app: &Router, req: Request<Body>) -> Res {
    let res = tower::ServiceExt::oneshot(app.clone(), req)
        .await
        .expect("infallible");
    let header = |n: &str| {
        res.headers()
            .get(n)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };
    let location = header("location");
    let cache_control = header("cache-control");
    let status = res.status().as_u16();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    Res {
        status,
        location,
        cache_control,
        body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    }
}

async fn get(app: &Router, uri: &str, bearer: Option<&str>, org: Option<&str>) -> Res {
    let mut b = Request::builder().method("GET").uri(uri);
    if let Some(t) = bearer {
        b = b.header("authorization", format!("Bearer {t}"));
    }
    if let Some(o) = org {
        b = b.header("x-organization-id", o);
    }
    send(app, b.body(Body::empty()).unwrap()).await
}

async fn post_json(
    app: &Router,
    uri: &str,
    bearer: Option<&str>,
    org: Option<&str>,
    key: &str,
    body: Value,
) -> Res {
    let mut b = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("idempotency-key", key);
    if let Some(t) = bearer {
        b = b.header("authorization", format!("Bearer {t}"));
    }
    if let Some(o) = org {
        b = b.header("x-organization-id", o);
    }
    send(app, b.body(Body::from(body.to_string())).unwrap()).await
}

async fn post_form(app: &Router, uri: &str, form: &[(&str, &str)]) -> Res {
    let body: String = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(form)
        .finish();
    let req = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(Body::from(body))
        .unwrap();
    send(app, req).await
}

fn as_refs(v: &[(String, String)]) -> Vec<(&str, &str)> {
    v.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect()
}

fn query(url: &str) -> Vec<(String, String)> {
    let q = url.split_once('?').map(|(_, q)| q).unwrap_or("");
    url::form_urlencoded::parse(q.as_bytes())
        .into_owned()
        .collect()
}

fn param(url: &str, name: &str) -> Option<String> {
    query(url)
        .into_iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v)
}

fn authorize_uri(
    client_id: &str,
    redirect: &str,
    scope: Option<&str>,
    extra: &[(&str, &str)],
) -> String {
    let challenge = pkce::challenge_s256(VERIFIER_OK);
    let mut s = url::form_urlencoded::Serializer::new(String::new());
    s.append_pair("response_type", "code")
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", STATE)
        .append_pair("resource", &format!("{ORIGIN}/mcp"));
    if let Some(sc) = scope {
        s.append_pair("scope", sc);
    }
    for (k, v) in extra {
        s.append_pair(k, v);
    }
    format!("{}?{}", oauth::AUTHORIZE_PATH, s.finish())
}

/// A well-formed verifier (RFC 7636: unreserved characters only); [`VERIFIER`] holds a non-ASCII letter on purpose.
const VERIFIER_OK: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

#[tokio::test(flavor = "multi_thread")]
async fn mcp_clients_get_a_scoped_token_only_through_member_consent() {
    let f = ApiFixture::start().await.expect("fixture");
    let service = f.service.clone().with_mcp_oauth(McpOAuthConfig {
        issuer: ORIGIN.to_owned(),
        consent_url: CONSENT.to_owned(),
        resources: vec![format!("{ORIGIN}/mcp"), format!("{ORIGIN}/mcp/read-only")],
        trusted_proxies: IpBlock::LOOPBACK.to_vec(),
    });
    let config = McpConfig {
        public_origin: ORIGIN.to_owned(),
        authorization_servers: vec![],
        allowed_origins: vec![],
    };
    let app =
        server_api::http::router(service.clone(), server_api::http::InstanceConfig::default())
            .merge(mcp::router(service.clone(), config));
    let owner = token(U_OWNER_A);

    // Discovery.
    let rm = get(
        &app,
        &format!("{}{}", mcp::METADATA_PREFIX, mcp::MCP_PATH),
        None,
        None,
    )
    .await;
    assert_eq!(
        rm.body["authorization_servers"],
        json!([ORIGIN]),
        "{}",
        rm.body
    );
    let am = get(&app, oauth::AS_METADATA_PATH, None, None).await;
    assert_eq!(am.status, 200);
    assert_eq!(am.body["issuer"], ORIGIN);
    assert_eq!(
        am.body["authorization_endpoint"],
        format!("{ORIGIN}/oauth/authorize")
    );
    assert_eq!(am.body["token_endpoint"], format!("{ORIGIN}/oauth/token"));
    assert_eq!(
        am.body["registration_endpoint"],
        format!("{ORIGIN}/oauth/register")
    );
    assert_eq!(am.body["code_challenge_methods_supported"], json!(["S256"]));
    assert_eq!(
        am.body["grant_types_supported"],
        json!(["authorization_code"])
    );
    assert_eq!(
        am.body["token_endpoint_auth_methods_supported"],
        json!(["none"])
    );
    let scopes = am.body["scopes_supported"].as_array().expect("scopes");
    assert!(
        scopes
            .iter()
            .all(|s| tenancy::scopes::is_grantable(s.as_str().unwrap()))
    );
    assert!(
        !scopes
            .iter()
            .any(|s| s == "grants:manage" || s == "approvals:decide")
    );

    // Registration: https or loopback only.
    for bad in [
        json!({ "client_name": "Kötü", "redirect_uris": ["http://evil.example.test/cb"] }),
        json!({ "client_name": "Kötü", "redirect_uris": ["javascript:alert(1)"] }),
        json!({ "client_name": "Kötü", "redirect_uris": ["https://ok.example.test/cb#frag"] }),
        json!({ "client_name": "Kötü", "redirect_uris": [] }),
        json!({ "client_name": "", "redirect_uris": [REDIRECT] }),
        json!({ "client_name": "Gizli", "redirect_uris": [REDIRECT], "token_endpoint_auth_method": "client_secret_basic" }),
    ] {
        let r = post_json(&app, oauth::REGISTER_PATH, None, None, "x", bad.clone()).await;
        assert_eq!(r.status, 400, "{bad} → {}", r.body);
        assert!(
            r.body["error"].as_str().unwrap().starts_with("invalid_"),
            "{}",
            r.body
        );
    }
    let reg = post_json(
        &app,
        oauth::REGISTER_PATH,
        None,
        None,
        "x",
        json!({ "client_name": "Masaüstü Asistanı ğüş", "redirect_uris": [REDIRECT, "https://cb.example.test/oauth"] }),
    )
    .await;
    assert_eq!(reg.status, 201, "{}", reg.body);
    let client_id = reg.body["client_id"]
        .as_str()
        .expect("client_id")
        .to_owned();
    assert_eq!(reg.body["token_endpoint_auth_method"], "none");

    // An unregistered redirect URI or unknown client never redirects.
    for uri in [
        authorize_uri(
            &client_id,
            "http://127.0.0.1:9999/other",
            Some("accounts:read"),
            &[],
        ),
        authorize_uri("twc_bm90LWEtY2xpZW50", REDIRECT, Some("accounts:read"), &[]),
        authorize_uri(
            &format!("{client_id}x"),
            REDIRECT,
            Some("accounts:read"),
            &[],
        ),
    ] {
        let r = get(&app, &uri, None, None).await;
        assert_eq!(r.status, 400, "{uri}");
        assert_eq!(r.location, None);
    }
    // Later refusals go back to the client with the error, its state and iss.
    for (uri, error) in [
        (
            authorize_uri(&client_id, REDIRECT, Some("grants:manage"), &[]),
            "invalid_scope",
        ),
        (
            authorize_uri(&client_id, REDIRECT, Some("mail:everything"), &[]),
            "invalid_scope",
        ),
    ] {
        let r = get(&app, &uri, None, None).await;
        assert_eq!(r.status, 302, "{uri}");
        let to = r.location.expect("location");
        assert!(to.starts_with(REDIRECT), "{to}");
        assert_eq!(param(&to, "error").as_deref(), Some(error), "{to}");
        assert_eq!(param(&to, "state").as_deref(), Some(STATE));
        assert_eq!(param(&to, "iss").as_deref(), Some(ORIGIN));
        assert_eq!(param(&to, "code"), None);
    }
    // A resource this API does not serve is invalid_target (RFC 8707).
    let r = get(
        &app,
        &authorize_uri(&client_id, REDIRECT, Some("accounts:read"), &[]).replace(
            &format!("resource={}", "https%3A%2F%2Fapi.towhom.test%2Fmcp"),
            "resource=https%3A%2F%2Fevil.example.test%2Fmcp",
        ),
        None,
        None,
    )
    .await;
    assert_eq!(
        param(&r.location.expect("location"), "error").as_deref(),
        Some("invalid_target")
    );
    // No PKCE.
    let no_pkce = format!(
        "{}?response_type=code&client_id={client_id}&redirect_uri={}&state={STATE}",
        oauth::AUTHORIZE_PATH,
        "http%3A%2F%2F127.0.0.1%3A47123%2Fcallback"
    );
    let r = get(&app, &no_pkce, None, None).await;
    assert_eq!(
        param(&r.location.expect("location"), "error").as_deref(),
        Some("invalid_request")
    );

    // The happy path: consent screen with the request.
    let start = |scope: &'static str| {
        let app = app.clone();
        let client_id = client_id.clone();
        async move {
            let r = get(
                &app,
                &authorize_uri(&client_id, REDIRECT, Some(scope), &[]),
                None,
                None,
            )
            .await;
            assert_eq!(r.status, 302);
            assert_eq!(r.cache_control.as_deref(), Some("no-store"));
            let to = r.location.expect("location");
            assert!(to.starts_with(&format!("{CONSENT}?request=")), "{to}");
            param(&to, "request").expect("request")
        }
    };
    let request = start("accounts:read mail:search mail:send").await;
    let view_uri = format!("/v1/mcp-authorizations/{request}");
    let v = get(&app, &view_uri, Some(&owner), Some(ORG_A)).await;
    assert_eq!(v.status, 200, "{}", v.body);
    assert_eq!(v.body["client_name"], "Masaüstü Asistanı ğüş");
    assert_eq!(v.body["redirect_uri"], REDIRECT);
    assert_eq!(
        v.body["requested_scopes"],
        json!(["accounts:read", "mail:search", "mail:send"])
    );
    assert_eq!(v.body["resource"], format!("{ORIGIN}/mcp"));
    // Unknown requests, and no session, are refused.
    assert_eq!(
        get(
            &app,
            "/v1/mcp-authorizations/yok",
            Some(&owner),
            Some(ORG_A)
        )
        .await
        .status,
        404
    );
    assert_eq!(get(&app, &view_uri, None, None).await.status, 401);

    // An agent token can neither read nor decide a consent (first-party only).
    let rest_agent = post_json(
        &app,
        "/v1/agent-grants",
        Some(&owner),
        Some(ORG_A),
        "g-rest",
        json!({ "principal_id": "rest", "audience": "rest", "scopes": ["accounts:read"], "account_ids": [ACCT_A] }),
    )
    .await;
    let rest_token = rest_agent.body["token"].as_str().expect("token").to_owned();
    assert_eq!(
        get(&app, &view_uri, Some(&rest_token), None).await.status,
        403
    );
    let decide_uri = format!("{view_uri}/decide");
    let r = post_json(
        &app,
        &decide_uri,
        Some(&rest_token),
        None,
        "d-agent",
        json!({ "decision": "deny" }),
    )
    .await;
    assert_eq!(r.status, 403, "{}", r.body);

    // Scopes outside the request, or a high-risk scope not asked for, are refused without using the request up.
    for scopes in [json!(["mail:body"]), json!(["grants:manage"])] {
        let r = post_json(
            &app,
            &decide_uri,
            Some(&owner),
            Some(ORG_A),
            "d-bad",
            json!({ "decision": "approve", "scopes": scopes, "account_ids": [ACCT_A] }),
        )
        .await;
        assert_eq!(r.status, 400, "{scopes} → {}", r.body);
    }
    // Another tenant's account is not_found (I-09); nothing is issued and the request stays pending (P14.24).
    let r = post_json(
        &app,
        &decide_uri,
        Some(&owner),
        Some(ORG_A),
        "d-foreign",
        json!({ "decision": "approve", "scopes": ["accounts:read"], "account_ids": [ACCT_B] }),
    )
    .await;
    assert_eq!(r.status, 404, "{}", r.body);
    assert_eq!(
        get(&app, &view_uri, Some(&owner), Some(ORG_A)).await.status,
        200
    );

    // Approve: a code for the client's redirect URI with its state and iss.
    let request = start("accounts:read mail:search mail:send").await;
    let decide_uri = format!("/v1/mcp-authorizations/{request}/decide");
    let r = post_json(
        &app,
        &decide_uri,
        Some(&owner),
        Some(ORG_A),
        "d-ok",
        json!({ "decision": "approve", "scopes": ["accounts:read", "mail:search"], "account_ids": [ACCT_A],
                "expires_at": "2099-01-01T00:00:00Z" }),
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.body);
    let to = r.body["redirect_to"]
        .as_str()
        .expect("redirect_to")
        .to_owned();
    assert!(to.starts_with(REDIRECT), "{to}");
    assert_eq!(param(&to, "state").as_deref(), Some(STATE));
    assert_eq!(param(&to, "iss").as_deref(), Some(ORIGIN));
    let code = param(&to, "code").expect("code");
    // The request is used up.
    let again = post_json(
        &app,
        &decide_uri,
        Some(&owner),
        Some(ORG_A),
        "d-ok2",
        json!({ "decision": "deny" }),
    )
    .await;
    assert_eq!(again.status, 404);

    // Token: wrong verifier, client or redirect URI uses the code up as invalid_grant.
    let token_form = |code: &str, verifier: &str, client: &str, redirect: &str| {
        vec![
            ("grant_type".to_owned(), "authorization_code".to_owned()),
            ("code".to_owned(), code.to_owned()),
            ("code_verifier".to_owned(), verifier.to_owned()),
            ("client_id".to_owned(), client.to_owned()),
            ("redirect_uri".to_owned(), redirect.to_owned()),
        ]
    };
    let r = post_form(&app, oauth::TOKEN_PATH, &[("grant_type", "password")]).await;
    assert_eq!(r.body["error"], "unsupported_grant_type");
    let r = post_form(
        &app,
        oauth::TOKEN_PATH,
        &[("grant_type", "authorization_code")],
    )
    .await;
    assert_eq!(r.body["error"], "invalid_request");
    let wrong = token_form(&code, VERIFIER, &client_id, REDIRECT);
    let r = post_form(&app, oauth::TOKEN_PATH, &as_refs(&wrong)).await;
    assert_eq!(
        (r.status, r.body["error"].clone()),
        (400, json!("invalid_grant"))
    );
    let right = token_form(&code, VERIFIER_OK, &client_id, REDIRECT);
    let r = post_form(&app, oauth::TOKEN_PATH, &as_refs(&right)).await;
    assert_eq!(
        r.body["error"], "invalid_grant",
        "a code is used up by the first attempt"
    );

    // A fresh code with the exact client, redirect URI and verifier.
    let issue = |key: &'static str| {
        let app = app.clone();
        let owner = owner.clone();
        async move {
            let request = start("accounts:read mail:search").await;
            let r = post_json(
                &app,
                &format!("/v1/mcp-authorizations/{request}/decide"),
                Some(&owner),
                Some(ORG_A),
                key,
                json!({ "decision": "approve", "scopes": ["accounts:read"], "account_ids": [ACCT_A] }),
            )
            .await;
            assert_eq!(r.status, 200, "{}", r.body);
            param(r.body["redirect_to"].as_str().unwrap(), "code").expect("code")
        }
    };
    let code = issue("d-1").await;
    // The client's other registered redirect URI is not the one the code was issued for.
    let r = post_form(
        &app,
        oauth::TOKEN_PATH,
        &as_refs(&token_form(
            &code,
            VERIFIER_OK,
            &client_id,
            "https://cb.example.test/oauth",
        )),
    )
    .await;
    assert_eq!(r.body["error"], "invalid_grant");
    let code = issue("d-2").await;
    let r = post_form(
        &app,
        oauth::TOKEN_PATH,
        &as_refs(&token_form(&code, VERIFIER_OK, &client_id, REDIRECT)),
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.body);
    assert_eq!(r.cache_control.as_deref(), Some("no-store"));
    assert_eq!(r.body["token_type"], "Bearer");
    assert_eq!(r.body["scope"], "accounts:read");
    let access = r.body["access_token"].as_str().expect("token").to_owned();
    assert!(access.starts_with("twg_"));
    let r = post_form(
        &app,
        oauth::TOKEN_PATH,
        &as_refs(&token_form(&code, VERIFIER_OK, &client_id, REDIRECT)),
    )
    .await;
    assert_eq!(r.body["error"], "invalid_grant", "a code is redeemed once");

    // The token is an mcp agent grant with the approved limits.
    assert_eq!(
        get(&app, "/v1/accounts", Some(&access), None).await.status,
        401
    );
    let msg = |id: i64, method: &str, params: Value| json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
    let r = post_json(
        &app,
        mcp::MCP_PATH,
        Some(&access),
        None,
        "-",
        msg(1, "tools/list", json!({})),
    )
    .await;
    let names: Vec<&str> = r.body["result"]["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["mail.accounts.list"], "{}", r.body);
    let r = post_json(
        &app,
        mcp::MCP_PATH,
        Some(&access),
        None,
        "-",
        msg(
            2,
            "tools/call",
            json!({ "name": "mail.accounts.list", "arguments": {} }),
        ),
    )
    .await;
    let accounts = &r.body["result"]["structuredContent"]["data"]["accounts"];
    assert_eq!(accounts.as_array().map(Vec::len), Some(1), "{}", r.body);
    assert_eq!(accounts[0]["account_id"], ACCT_A);
    let r = post_json(
        &app,
        mcp::READ_ONLY_PATH,
        Some(&access),
        None,
        "-",
        msg(
            3,
            "tools/call",
            json!({ "name": "mail.search", "arguments": { "account_ids": [ACCT_A] } }),
        ),
    )
    .await;
    assert_eq!(r.status, 403, "unapproved scope: {}", r.body);
    let grants = get(&app, "/v1/agent-grants", Some(&owner), Some(ORG_A)).await;
    let issued: Vec<&Value> = grants.body["grants"]
        .as_array()
        .expect("grants")
        .iter()
        .filter(|g| g["principal_id"] == "Masaüstü Asistanı ğüş" && g["audience"] == "mcp")
        .collect();
    assert_eq!(issued.len(), 3, "one grant per approval: {}", grants.body);
    assert!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'agent_grant.issue'")
            .await
            >= 3
    );

    // Deny: back to the client with access_denied; nothing issued.
    let request = start("accounts:read").await;
    let r = post_json(
        &app,
        &format!("/v1/mcp-authorizations/{request}/decide"),
        Some(&owner),
        Some(ORG_A),
        "d-deny",
        json!({ "decision": "deny" }),
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.body);
    let to = r.body["redirect_to"].as_str().unwrap();
    assert_eq!(param(to, "error").as_deref(), Some("access_denied"));
    assert_eq!(param(to, "code"), None);
    assert_eq!(
        get(&app, "/v1/agent-grants", Some(&owner), Some(ORG_A))
            .await
            .body["grants"]
            .as_array()
            .unwrap()
            .len(),
        grants.body["grants"].as_array().unwrap().len()
    );
    // No token or verifier in any audit record.
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM audit_events WHERE a::text LIKE '%{access}%' OR a::text LIKE '%{VERIFIER_OK}%'"
        ).replace("FROM audit_events WHERE", "FROM audit_events a WHERE"))
        .await,
        0
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_consent_url_no_oauth_endpoint_is_served() {
    let f = ApiFixture::start().await.expect("fixture");
    let config = McpConfig {
        public_origin: ORIGIN.to_owned(),
        authorization_servers: vec![],
        allowed_origins: vec![],
    };
    let app = server_api::http::router(
        f.service.clone(),
        server_api::http::InstanceConfig::default(),
    )
    .merge(mcp::router(f.service.clone(), config));
    for path in [
        oauth::AS_METADATA_PATH,
        "/oauth/authorize?response_type=code",
    ] {
        assert_eq!(get(&app, path, None, None).await.status, 404, "{path}");
    }
    assert_eq!(
        post_form(
            &app,
            oauth::TOKEN_PATH,
            &[("grant_type", "authorization_code")]
        )
        .await
        .status,
        404
    );
    let rm = get(
        &app,
        &format!("{}{}", mcp::METADATA_PREFIX, mcp::MCP_PATH),
        None,
        None,
    )
    .await;
    assert_eq!(rm.body.get("authorization_servers"), None);
    let r = get(
        &app,
        "/v1/mcp-authorizations/abc",
        Some(&token(U_OWNER_A)),
        Some(ORG_A),
    )
    .await;
    assert_eq!(r.status, 503, "{}", r.body);
}
