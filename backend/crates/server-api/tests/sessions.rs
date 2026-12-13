// SPDX-License-Identifier: AGPL-3.0-only
//! P12.07 acceptance (device security) over HTTP: `GET /v1/sessions` and `DELETE /v1/sessions/{session_id}`,
//! against PostgreSQL.
//!
//! Expected behaviour comes from the threat model ("device theft / shared browser": session revoke and device list),
//! the credentials rule ("session and device revocation") and contracts/openapi.yaml — not from the implementation:
//!
//! * the caller sees their own live sessions only (not revoked, not expired, not another user's), newest first,
//!   with device ID and platform and the requesting one marked `current`; no token is ever returned;
//! * revoking another device's session ends it at once (its token is 401); a repeat is 404;
//! * another user's session, an unknown ID and a malformed ID are 404 and change nothing;
//! * `current` signs the requesting device out (its token is 401 afterwards);
//! * the request organization is authorized like every call: a non-member naming it is 404;
//! * without a token both are 401.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

/// The fixture session of U_OWNER_A (first seeded user).
const OWNER_A_SESSION: &str = "01900000-0000-7000-8000-000000090000";
/// The fixture session of U_OWNER_B (fifth seeded user).
const OWNER_B_SESSION: &str = "01900000-0000-7000-8000-000000090004";
const LAPTOP: &str = "01900000-0000-7000-8000-0000000c1a01";
const EXPIRED: &str = "01900000-0000-7000-8000-0000000c1a02";
const REVOKED: &str = "01900000-0000-7000-8000-0000000c1a03";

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
    let res = tower::ServiceExt::oneshot(app.clone(), b.body(Body::empty()).expect("request"))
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

fn laptop_token() -> String {
    format!("{}fixture_laptop", auth::session::ACCESS_PREFIX)
}

#[tokio::test(flavor = "multi_thread")]
async fn sessions_are_listed_and_revoked_over_http() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let other = token(U_OWNER_B);
    // A second, older device of the owner with its own token, plus an expired and a revoked session (never listed).
    f.exec(&format!(
        "INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at, created_at)
         VALUES ('{LAPTOP}', '{U_OWNER_A}', 'laptop-1', 'macos', now() - interval '2 hours',
                 now() + interval '1 day', now() - interval '2 hours');
         INSERT INTO auth_tokens (id, session_id, user_id, access_hash, access_expires_at, refresh_hash,
                                  refresh_expires_at)
         VALUES ('01900000-0000-7000-8000-0000000c1b01', '{LAPTOP}', '{U_OWNER_A}',
                 sha256(convert_to('{laptop}', 'UTF8')), now() + interval '1 day',
                 sha256(convert_to('twr_fixture_laptop', 'UTF8')), now() + interval '1 day');
         INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at, created_at)
         VALUES ('{EXPIRED}', '{U_OWNER_A}', 'old-phone', 'android', now() - interval '3 days',
                 now() - interval '1 day', now() - interval '3 days');
         INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at, created_at,
                                    revoked_at, revoke_reason)
         VALUES ('{REVOKED}', '{U_OWNER_A}', 'tablet', 'ios', now() - interval '1 hour',
                 now() + interval '1 day', now() - interval '1 hour', now(), 'session');",
        laptop = laptop_token(),
    ))
    .await;

    // The owner's live sessions, newest first, this one marked current.
    let list = call(
        &app,
        wire::list_sessions_request(None, Some(ORG_A)),
        Some(&owner),
    )
    .await
    .ok(wire::list_sessions_decode);
    let rows: Vec<_> = list
        .sessions
        .iter()
        .map(|s| {
            (
                s.session_id.as_str(),
                s.device_id.as_str(),
                s.platform.as_str(),
                s.current,
            )
        })
        .collect();
    assert_eq!(
        rows,
        vec![
            (OWNER_A_SESSION, "device-owner_a", "web", true),
            (LAPTOP, "laptop-1", "macos", false),
        ]
    );
    assert!(list.sessions.iter().all(|s| s.last_used_at.is_none()));
    assert!(list.sessions[1].authenticated_at.ends_with('Z'));
    // No token in the answer.
    let raw = call(
        &app,
        wire::list_sessions_request(None, Some(ORG_A)),
        Some(&owner),
    )
    .await;
    let text = String::from_utf8_lossy(&raw.body).into_owned();
    assert!(!text.contains("fixture_"), "{text}");

    // Another user sees only their own session and cannot revoke the owner's.
    let theirs = call(
        &app,
        wire::list_sessions_request(None, Some(ORG_B)),
        Some(&other),
    )
    .await
    .ok(wire::list_sessions_decode);
    let ids: Vec<_> = theirs
        .sessions
        .iter()
        .map(|s| s.session_id.as_str())
        .collect();
    assert_eq!(ids, vec![OWNER_B_SESSION]);
    let foreign = call(
        &app,
        wire::revoke_session_request(LAPTOP, "k-foreign", None, Some(ORG_B)),
        Some(&other),
    )
    .await;
    assert_eq!(foreign.code(), (404, "not_found".to_owned()));
    // Naming an organization the caller is not a member of is not_found too (the one authorization, I-11).
    let outside = call(
        &app,
        wire::list_sessions_request(None, Some(ORG_A)),
        Some(&other),
    )
    .await;
    assert_eq!(outside.code(), (404, "not_found".to_owned()));
    for bad in [
        "01900000-0000-7000-8000-0000000c1aff",
        "not-a-session",
        REVOKED,
    ] {
        let r = call(
            &app,
            wire::revoke_session_request(bad, "k-bad", None, Some(ORG_A)),
            Some(&owner),
        )
        .await;
        assert_eq!(r.code(), (404, "not_found".to_owned()), "{bad}");
    }
    // The laptop still works.
    let still = call(
        &app,
        wire::list_sessions_request(None, Some(ORG_A)),
        Some(&laptop_token()),
    )
    .await;
    assert_eq!(still.status, 200);

    // Revoking the laptop ends it at once; a repeat is not_found.
    let revoked = call(
        &app,
        wire::revoke_session_request(LAPTOP, "k-laptop", None, Some(ORG_A)),
        Some(&owner),
    )
    .await
    .ok(wire::revoke_session_decode);
    assert_eq!(
        (revoked.session_id.as_str(), revoked.current),
        (LAPTOP, false)
    );
    let dead = call(
        &app,
        wire::list_sessions_request(None, Some(ORG_A)),
        Some(&laptop_token()),
    )
    .await;
    assert_eq!(dead.code(), (401, "unauthorized".to_owned()));
    let again = call(
        &app,
        wire::revoke_session_request(LAPTOP, "k-laptop-2", None, Some(ORG_A)),
        Some(&owner),
    )
    .await;
    assert_eq!(again.code(), (404, "not_found".to_owned()));
    let left = call(
        &app,
        wire::list_sessions_request(None, Some(ORG_A)),
        Some(&owner),
    )
    .await
    .ok(wire::list_sessions_decode);
    assert_eq!(left.sessions.len(), 1);

    // The other user's session was never touched.
    assert_eq!(
        call(
            &app,
            wire::list_sessions_request(None, Some(ORG_B)),
            Some(&other)
        )
        .await
        .status,
        200
    );

    // `current` signs this device out.
    let out = call(
        &app,
        wire::revoke_session_request("current", "k-out", None, Some(ORG_A)),
        Some(&owner),
    )
    .await
    .ok(wire::revoke_session_decode);
    assert_eq!(
        (out.session_id.as_str(), out.current),
        (OWNER_A_SESSION, true)
    );
    let gone = call(
        &app,
        wire::list_sessions_request(None, Some(ORG_A)),
        Some(&owner),
    )
    .await;
    assert_eq!(gone.code(), (401, "unauthorized".to_owned()));

    // Without a token.
    let anon = call(&app, wire::list_sessions_request(None, None), None).await;
    assert_eq!(anon.code(), (401, "unauthorized".to_owned()));
    let anon = call(
        &app,
        wire::revoke_session_request(LAPTOP, "k-anon", None, None),
        None,
    )
    .await;
    assert_eq!(anon.code(), (401, "unauthorized".to_owned()));
}
