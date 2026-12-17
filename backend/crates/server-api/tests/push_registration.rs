// SPDX-License-Identifier: AGPL-3.0-only
//! P10.13 acceptance (push registration API, E07 client side) over HTTP against PostgreSQL:
//! `PUT`/`DELETE /v1/devices/{device_id}/push` and `GET`/`PUT /v1/me/notification-previews`.
//!
//! Expected behaviour comes from ADR-0013, blueprint §6.6, the P10.08 delivery rules (docs/architecture/sync.md) and
//! contracts/openapi.yaml — not from the implementation:
//!
//! * a member registers the Web Push subscription of their own device: `200` with the channel, stored only
//!   encrypted (no endpoint or key in the row, nothing echoed back); a repeat replaces it (still one device row);
//! * the channel must be the platform's (web → web_push, ios → apns, android → fcm; a desktop platform has none),
//!   fields of another channel and a malformed subscription are `400`, and nothing is stored;
//! * unregistering removes it; a repeat, another user's device and an unknown device are `404`;
//! * another tenant cannot register into, or remove from, the organization (`404`), and a member of B never
//!   touches A's device row;
//! * the preview choice defaults to not granted, records the caller's own choice only (another member stays off),
//!   and reports an organization policy that keeps every push opaque;
//! * changing push state is first-party: an agent token is `403 scope_required` even with every grantable scope,
//!   while `profile:read` may read the preview choice; without a token everything is `401`.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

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

async fn call(app: &Router, req: wire::Request, bearer: Option<&str>) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    if let Some(t) = bearer {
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
    let body = res
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Reply { status, body }
}

const ENDPOINT: &str = "https://push.example.test/send/browser-endpoint-ü-1";

fn web(endpoint: &str, n: u8) -> wire::PushSubscription {
    let mut key = vec![4u8];
    key.extend([n; 64]);
    wire::PushSubscription {
        channel: wire::PushChannel::WebPush,
        endpoint: Some(endpoint.to_owned()),
        p256dh: Some(URL_SAFE_NO_PAD.encode(&key)),
        auth: Some(URL_SAFE_NO_PAD.encode([n; 16])),
        token: None,
    }
}

fn registration(platform: &str, subscription: wire::PushSubscription) -> wire::PushRegistration {
    wire::PushRegistration {
        platform: platform.to_owned(),
        subscription,
    }
}

fn register(device: &str, key: &str, org: &str, body: &wire::PushRegistration) -> wire::Request {
    wire::register_push_request(device, key, None, Some(org), body)
}

fn is(r: &Reply, expected: (u16, &str)) {
    assert_eq!(
        r.code(),
        (expected.0, expected.1.to_owned()),
        "{}",
        String::from_utf8_lossy(&r.body)
    );
}

/// `(organization, channel, sealed subscription as hex)` of `user`'s device rows named `device`.
async fn device_rows(
    f: &ApiFixture,
    user: &str,
    device: &str,
) -> Vec<(String, Option<String>, String)> {
    f.texts(&format!(
        "SELECT organization_id::text || '|' || coalesce(push_channel, '') || '|' ||
                coalesce(encode(push_token_enc, 'hex'), '')
           FROM devices WHERE user_id = '{user}' AND device_id = '{device}'"
    ))
    .await
    .into_iter()
    .map(|row| {
        let mut p = row.splitn(3, '|');
        let org = p.next().unwrap_or_default().to_owned();
        let channel = p.next().filter(|c| !c.is_empty()).map(str::to_owned);
        (org, channel, p.next().unwrap_or_default().to_owned())
    })
    .collect()
}

/// Rows of `user` whose stored subscription contains `needle` in plaintext.
async fn plaintext_hits(f: &ApiFixture, user: &str, needle: &str) -> i64 {
    f.count(&format!(
        "SELECT count(*) FROM devices WHERE user_id = '{user}'
            AND position(convert_to('{needle}', 'UTF8') in push_token_enc) > 0"
    ))
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn devices_register_and_remove_their_push_subscription() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);

    // Register: 200 with the channel; the answer carries no endpoint or key.
    let r = call(
        &app,
        register(
            "browser-1",
            "k1",
            ORG_A,
            &registration("web", web(ENDPOINT, 1)),
        ),
        Some(&owner),
    )
    .await;
    let reg = r.ok(wire::register_push_decode);
    assert_eq!(reg.device_id, "browser-1");
    assert_eq!(reg.channel, wire::PushChannel::WebPush);
    let text = String::from_utf8_lossy(&r.body);
    assert!(
        !text.contains("push.example.test") && !text.contains("p256dh"),
        "{text}"
    );

    // Stored only encrypted.
    let rows = device_rows(&f, U_OWNER_A, "browser-1").await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0, ORG_A);
    assert_eq!(rows[0].1.as_deref(), Some("web_push"));
    assert!(!rows[0].2.is_empty());
    assert_eq!(
        plaintext_hits(&f, U_OWNER_A, "push.example.test").await,
        0,
        "plaintext endpoint stored"
    );

    // A repeat (new endpoint) replaces it: still one row.
    call(
        &app,
        register(
            "browser-1",
            "k2",
            ORG_A,
            &registration("web", web("https://push.example.test/send/rotated", 2)),
        ),
        Some(&owner),
    )
    .await
    .ok(wire::register_push_decode);
    let again = device_rows(&f, U_OWNER_A, "browser-1").await;
    assert_eq!(again.len(), 1);
    assert_ne!(again[0].2, rows[0].2, "the subscription was replaced");

    // Wrong channel for the platform, a desktop platform, fields of another channel, malformed values: 400.
    let apns = wire::PushSubscription {
        channel: wire::PushChannel::Apns,
        endpoint: None,
        p256dh: None,
        auth: None,
        token: Some("ab".repeat(32)),
    };
    let mut mixed = web(ENDPOINT, 3);
    mixed.token = Some("ab".repeat(32));
    let mut no_keys = web(ENDPOINT, 3);
    no_keys.auth = None;
    let mut short_auth = web(ENDPOINT, 3);
    short_auth.auth = Some(URL_SAFE_NO_PAD.encode([3u8; 8]));
    let bad = [
        registration("ios", web(ENDPOINT, 3)),
        registration("web", apns.clone()),
        registration("macos", web(ENDPOINT, 3)),
        registration("", web(ENDPOINT, 3)),
        registration("web", mixed),
        registration("web", no_keys),
        registration("web", short_auth),
        registration("web", web("http://push.example.test/send/x", 3)),
        registration("web", web("https://user@push.example.test/x", 3)),
        registration("web", web("", 3)),
    ];
    for (i, body) in bad.iter().enumerate() {
        let r = call(
            &app,
            register("bad-device", &format!("b{i}"), ORG_A, body),
            Some(&owner),
        )
        .await;
        is(&r, (400, "bad_request"));
    }
    // An overlong device ID is refused too.
    let long = "d".repeat(129);
    let r = call(
        &app,
        register(
            &long,
            "blong",
            ORG_A,
            &registration("web", web(ENDPOINT, 3)),
        ),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 400, "{}", String::from_utf8_lossy(&r.body));
    assert!(device_rows(&f, U_OWNER_A, "bad-device").await.is_empty());
    // The right channel for a phone platform is accepted.
    call(
        &app,
        register("phone-1", "k3", ORG_A, &registration("ios", apns)),
        Some(&owner),
    )
    .await
    .ok(wire::register_push_decode);

    // Another tenant: naming A is 404; in B the owner of B cannot remove A's device.
    let other = token(U_OWNER_B);
    let r = call(
        &app,
        register(
            "browser-1",
            "x1",
            ORG_A,
            &registration("web", web(ENDPOINT, 9)),
        ),
        Some(&other),
    )
    .await;
    is(&r, (404, "not_found"));
    for org in [ORG_A, ORG_B] {
        let r = call(
            &app,
            wire::unregister_push_request("browser-1", "x2", None, Some(org)),
            Some(&other),
        )
        .await;
        is(&r, (404, "not_found"));
    }
    assert_eq!(
        device_rows(&f, U_OWNER_A, "browser-1").await[0]
            .1
            .as_deref(),
        Some("web_push"),
        "A's subscription is untouched"
    );
    // Another member of A cannot remove the owner's device either.
    let r = call(
        &app,
        wire::unregister_push_request("browser-1", "x3", None, Some(ORG_A)),
        Some(&token(U_READER_A)),
    )
    .await;
    is(&r, (404, "not_found"));

    // Unregister: 200, then the row holds no subscription; a repeat and an unknown device are 404.
    let gone = call(
        &app,
        wire::unregister_push_request("browser-1", "u1", None, Some(ORG_A)),
        Some(&owner),
    )
    .await
    .ok(wire::unregister_push_decode);
    assert_eq!(gone.device_id, "browser-1");
    let after = device_rows(&f, U_OWNER_A, "browser-1").await;
    assert!(
        after[0].1.is_none() && after[0].2.is_empty(),
        "subscription removed"
    );
    for device in ["browser-1", "never-registered"] {
        let r = call(
            &app,
            wire::unregister_push_request(device, "u2", None, Some(ORG_A)),
            Some(&owner),
        )
        .await;
        is(&r, (404, "not_found"));
    }

    // Without a token: 401; without an Idempotency-Key on a mutation: 400.
    let r = call(
        &app,
        register(
            "browser-1",
            "n1",
            ORG_A,
            &registration("web", web(ENDPOINT, 1)),
        ),
        None,
    )
    .await;
    is(&r, (401, "unauthorized"));
    let mut no_key = register(
        "browser-1",
        "n2",
        ORG_A,
        &registration("web", web(ENDPOINT, 1)),
    );
    no_key
        .headers
        .retain(|(k, _)| !k.eq_ignore_ascii_case("idempotency-key"));
    let r = call(&app, no_key, Some(&owner)).await;
    assert_eq!(r.status, 400, "{}", String::from_utf8_lossy(&r.body));
}

#[tokio::test(flavor = "multi_thread")]
async fn preview_consent_is_the_callers_own_and_follows_policy() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let reader = token(U_READER_A);
    let get = |t: String| {
        let app = app.clone();
        async move {
            call(
                &app,
                wire::get_notification_previews_request(None, Some(ORG_A)),
                Some(&t),
            )
            .await
            .ok(wire::get_notification_previews_decode)
        }
    };
    let set = |t: String, granted: bool, key: &'static str| {
        let app = app.clone();
        async move {
            call(
                &app,
                wire::set_notification_previews_request(
                    key,
                    None,
                    Some(ORG_A),
                    &wire::NotificationPreviewsChange { granted },
                ),
                Some(&t),
            )
            .await
            .ok(wire::set_notification_previews_decode)
        }
    };

    // Default: not granted, allowed by policy.
    let d = get(owner.clone()).await;
    assert!(!d.granted && d.allowed_by_policy);
    assert!(!d.version.is_empty());

    // The owner opts in: recorded for the owner only.
    assert!(set(owner.clone(), true, "p1").await.granted);
    assert!(get(owner.clone()).await.granted);
    assert!(
        !get(reader.clone()).await.granted,
        "another member stays off"
    );
    // Withdraw: the newest choice wins.
    assert!(!set(owner.clone(), false, "p2").await.granted);
    assert!(!get(owner.clone()).await.granted);
    assert!(set(owner.clone(), true, "p3").await.granted);

    // An organization policy refusing previews is reported (pushes stay opaque whatever the member chose).
    f.exec(&format!(
        "INSERT INTO policies (id, organization_id, scope, kind, document, enabled)
         VALUES ('01900000-0000-7000-8000-0000000f0013', '{ORG_A}', 'organization', 'notification_previews',
                 '{{\"allowed\": false}}', true)"
    ))
    .await;
    let p = get(owner.clone()).await;
    assert!(p.granted && !p.allowed_by_policy);

    // Another tenant naming A: 404. Without a token: 401. A malformed body: 400.
    let r = call(
        &app,
        wire::get_notification_previews_request(None, Some(ORG_A)),
        Some(&token(U_OWNER_B)),
    )
    .await;
    is(&r, (404, "not_found"));
    let r = call(
        &app,
        wire::get_notification_previews_request(None, Some(ORG_A)),
        None,
    )
    .await;
    is(&r, (401, "unauthorized"));
    let mut malformed = wire::set_notification_previews_request(
        "p4",
        None,
        Some(ORG_A),
        &wire::NotificationPreviewsChange { granted: true },
    );
    malformed.body = Some("{\"granted\": \"yes\"}".to_owned());
    is(
        &call(&app, malformed, Some(&owner)).await,
        (400, "bad_request"),
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn agents_cannot_change_push_state() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    // An agent grant with every grantable scope the contract lists for reading the profile.
    let issued = call(
        &app,
        wire::create_agent_grant_request(
            "g1",
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: "agent".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: vec!["profile:read".to_owned(), "sync:read".to_owned()],
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        Some(&owner),
    )
    .await
    .ok(wire::create_agent_grant_decode);
    let agent = issued.token;

    let r = call(
        &app,
        register(
            "agent-box",
            "a1",
            ORG_A,
            &registration("web", web(ENDPOINT, 1)),
        ),
        Some(&agent),
    )
    .await;
    is(&r, (403, "scope_required"));
    let r = call(
        &app,
        wire::unregister_push_request("agent-box", "a2", None, Some(ORG_A)),
        Some(&agent),
    )
    .await;
    is(&r, (403, "scope_required"));
    let r = call(
        &app,
        wire::set_notification_previews_request(
            "a3",
            None,
            Some(ORG_A),
            &wire::NotificationPreviewsChange { granted: true },
        ),
        Some(&agent),
    )
    .await;
    is(&r, (403, "scope_required"));
    assert!(device_rows(&f, U_OWNER_A, "agent-box").await.is_empty());
    // profile:read reads the member's choice (still the default).
    let read = call(
        &app,
        wire::get_notification_previews_request(None, Some(ORG_A)),
        Some(&agent),
    )
    .await
    .ok(wire::get_notification_previews_decode);
    assert!(!read.granted);
}
