// SPDX-License-Identifier: AGPL-3.0-only
//! P14.23 acceptance: unauthenticated `GET /oauth/authorize` cannot fill the in-process pending store and lock every
//! MCP consent out.
//!
//! Expected behaviour comes from the P14 phase review (P14-R1-3: anyone could fill the 10,000-entry store and `503`
//! every consent; "per-IP rate limiting or per-source caps") and `.claude/rules/ai-agents.md` — not from the
//! implementation:
//!
//! * one source (an IPv4 address, or an IPv6 `/64`, the smallest block one subscriber usually holds) keeps at most
//!   `MAX_PENDING_PER_SOURCE` pending authorizations; the next one is `429` with `Retry-After` (an OAuth
//!   `temporarily_unavailable` body, no redirect), and nothing is stored for it;
//! * other sources are not affected (the attacker does not lock anybody else out);
//! * a minted client ID does not reset the count (clients are free to register, so the source is not the client);
//! * `X-Forwarded-For` counts only when the TCP peer is a configured reverse proxy (`TOWHOM_TRUSTED_PROXIES`, here
//!   the compose network and loopback); a public peer, or a LAN peer reaching the listener directly, cannot pick its
//!   own source with the header (P14 review r1);
//! * deciding a pending authorization frees its slot.
//!
//! Needs PostgreSQL (the consent decision): `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container.

use std::net::SocketAddr;

use agent_api::mcp::{self, McpConfig};
use agent_api::oauth;
use auth::pkce;
use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::Request;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use service::harness::*;
use service::mcp_oauth::{IpBlock, MAX_PENDING_PER_SOURCE, McpOAuthConfig, PENDING_TTL_S};

const ORIGIN: &str = "https://api.towhom.test";
const CONSENT: &str = "https://app.towhom.test/mcp/consent";
const REDIRECT: &str = "http://127.0.0.1:47123/callback";
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

struct Res {
    status: u16,
    location: Option<String>,
    retry_after: Option<u64>,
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
    let retry_after = header("retry-after").map(|v| v.parse().expect("Retry-After seconds"));
    let status = res.status().as_u16();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    Res {
        status,
        location,
        retry_after,
        body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    }
}

fn authorize_uri(client_id: &str) -> String {
    let mut s = url::form_urlencoded::Serializer::new(String::new());
    s.append_pair("response_type", "code")
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", REDIRECT)
        .append_pair("code_challenge", &pkce::challenge_s256(VERIFIER))
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", "s")
        .append_pair("scope", "accounts:read");
    format!("{}?{}", oauth::AUTHORIZE_PATH, s.finish())
}

/// `GET /oauth/authorize` from TCP peer `peer`, optionally through `X-Forwarded-For` values.
async fn authorize(app: &Router, client_id: &str, peer: &str, xff: &[&str]) -> Res {
    let mut b = Request::builder()
        .method("GET")
        .uri(authorize_uri(client_id));
    for v in xff {
        b = b.header("x-forwarded-for", *v);
    }
    let mut req = b.body(Body::empty()).unwrap();
    let peer: SocketAddr = peer.parse().expect("peer");
    req.extensions_mut().insert(ConnectInfo(peer));
    send(app, req).await
}

async fn register(app: &Router, name: &str) -> String {
    let req = Request::builder()
        .method("POST")
        .uri(oauth::REGISTER_PATH)
        .header("content-type", "application/json")
        .body(Body::from(
            json!({ "client_name": name, "redirect_uris": [REDIRECT] }).to_string(),
        ))
        .unwrap();
    let r = send(app, req).await;
    assert_eq!(r.status, 201, "{}", r.body);
    r.body["client_id"].as_str().expect("client_id").to_owned()
}

fn assert_consent(r: &Res, what: &str) {
    assert_eq!(r.status, 302, "{what}: {}", r.body);
    assert!(
        r.location.as_deref().unwrap_or("").starts_with(CONSENT),
        "{what}: {:?}",
        r.location
    );
}

fn assert_capped(r: &Res, what: &str) {
    assert_eq!(r.status, 429, "{what}: {}", r.body);
    assert_eq!(r.location, None, "{what}: a capped request never redirects");
    assert_eq!(r.body["error"], "temporarily_unavailable", "{what}");
    let after = r.retry_after.expect("Retry-After");
    assert!(
        (1..=PENDING_TTL_S as u64 + 1).contains(&after),
        "{what}: Retry-After {after}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn one_source_cannot_fill_the_pending_authorization_store() {
    assert!(
        (2..=1000).contains(&MAX_PENDING_PER_SOURCE),
        "a per-source cap far below the 10,000-entry store"
    );
    let f = ApiFixture::start().await.expect("fixture");
    let service = f.service.clone().with_mcp_oauth(McpOAuthConfig {
        issuer: ORIGIN.to_owned(),
        consent_url: CONSENT.to_owned(),
        resources: vec![format!("{ORIGIN}/mcp")],
        trusted_proxies: vec![
            IpBlock::parse("172.18.0.0/16").unwrap(),
            IpBlock::LOOPBACK[0],
            IpBlock::LOOPBACK[1],
        ],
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
    let client = register(&app, "Saldırgan İstemci").await;

    // One public IPv4 address fills its own share, then is refused.
    const ATTACKER: &str = "203.0.113.7:51000";
    let mut first_request = None;
    for i in 0..MAX_PENDING_PER_SOURCE {
        let r = authorize(&app, &client, ATTACKER, &[]).await;
        assert_consent(&r, &format!("attacker request {i}"));
        if first_request.is_none() {
            first_request = r
                .location
                .as_deref()
                .and_then(|l| l.split_once("request="))
                .map(|(_, id)| id.to_owned());
        }
    }
    assert_capped(
        &authorize(&app, &client, ATTACKER, &[]).await,
        "attacker over the cap",
    );
    // Another source port is the same source.
    assert_capped(
        &authorize(&app, &client, "203.0.113.7:51999", &[]).await,
        "another port",
    );
    // An IPv4-mapped IPv6 peer is the same address.
    assert_capped(
        &authorize(&app, &client, "[::ffff:203.0.113.7]:443", &[]).await,
        "IPv4-mapped peer",
    );
    // A freshly minted client does not reset the count.
    let other_client = register(&app, "Yeni Ad").await;
    assert_capped(
        &authorize(&app, &other_client, ATTACKER, &[]).await,
        "fresh client ID",
    );
    // A public peer cannot choose its source with X-Forwarded-For.
    assert_capped(
        &authorize(&app, &client, ATTACKER, &["198.51.100.77"]).await,
        "spoofed X-Forwarded-For from a public peer",
    );

    // Everybody else still reaches the consent screen.
    assert_consent(
        &authorize(&app, &client, "198.51.100.9:40000", &[]).await,
        "another IPv4 source",
    );

    // Behind the configured compose proxy, the forwarded client address is the source.
    const PROXY: &str = "172.18.0.5:38000";
    assert_capped(
        &authorize(&app, &client, PROXY, &["203.0.113.7"]).await,
        "attacker through the proxy",
    );
    assert_consent(
        &authorize(&app, &client, PROXY, &["192.0.2.50"]).await,
        "legitimate member through the proxy",
    );
    // The proxy appends the peer it saw: the right-most entry counts, not a value the client sent before it.
    assert_capped(
        &authorize(&app, &client, PROXY, &["192.0.2.51, 203.0.113.7"]).await,
        "client-sent prefix in X-Forwarded-For",
    );
    assert_capped(
        &authorize(&app, &client, "[::1]:9000", &["192.0.2.52", "203.0.113.7"]).await,
        "repeated X-Forwarded-For header through a loopback proxy",
    );

    // A LAN client reaching the listener directly is not a configured proxy: it cannot rotate its source with
    // X-Forwarded-For to get past its own share (P14 review r1, P14-R0-2).
    const LAN: &str = "192.168.1.20:41000";
    for i in 0..MAX_PENDING_PER_SOURCE {
        let spoofed = format!("198.18.0.{}", i + 1);
        assert_consent(
            &authorize(&app, &client, LAN, &[spoofed.as_str()]).await,
            &format!("LAN request {i}"),
        );
    }
    assert_capped(
        &authorize(&app, &client, LAN, &["198.18.1.1"]).await,
        "direct LAN peer rotating X-Forwarded-For",
    );

    // IPv6: one /64 is one source; the next /64 is another.
    for i in 0..MAX_PENDING_PER_SOURCE {
        let r = authorize(
            &app,
            &client,
            &format!("[2001:db8:1:2::{:x}]:443", i + 1),
            &[],
        )
        .await;
        assert_consent(&r, &format!("IPv6 request {i}"));
    }
    assert_capped(
        &authorize(&app, &client, "[2001:db8:1:2:ffff:ffff:ffff:ffff]:443", &[]).await,
        "same /64",
    );
    assert_consent(
        &authorize(&app, &client, "[2001:db8:1:3::1]:443", &[]).await,
        "next /64",
    );

    // Deciding one of the attacker's pending authorizations frees its slot.
    let request = first_request.expect("first request ID");
    let req = Request::builder()
        .method("POST")
        .uri(format!("/v1/mcp-authorizations/{request}/decide"))
        .header("content-type", "application/json")
        .header("idempotency-key", "abuse-deny-1")
        .header("authorization", format!("Bearer {}", token(U_OWNER_A)))
        .header("x-organization-id", ORG_A)
        .body(Body::from(json!({ "decision": "deny" }).to_string()))
        .unwrap();
    let r = send(&app, req).await;
    assert_eq!(r.status, 200, "{}", r.body);
    assert_consent(
        &authorize(&app, &client, ATTACKER, &[]).await,
        "attacker after one slot was freed",
    );
    assert_capped(
        &authorize(&app, &client, ATTACKER, &[]).await,
        "attacker at the cap again",
    );
}
