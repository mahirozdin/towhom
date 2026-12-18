// SPDX-License-Identifier: AGPL-3.0-only
//! P12.11 acceptance over HTTP: the BYOK key REST façade, the account export and the account deletion request,
//! against PostgreSQL.
//!
//! Expected behaviour comes from the task (docs/todo/open-detail.md#p1211: "key added with consent, never shown
//! again; export download; deletion confirmed, with the retention rule of ADR-0015", "scope + cross-tenant negative
//! tests, step-up for deletion"), docs/architecture/ai-gateway.md (BYOK: explicit consent, never logged or echoed,
//! SSRF policy for custom URLs), ADR-0015 (deletion completed within 30 days) and the credentials rule — not from
//! the implementation:
//!
//! * BYOK without a configured vault is the typed 503; with one, a member stores their own key only with explicit
//!   consent; the answer and the list carry metadata only and the key text appears in no answer, no audit row and
//!   nowhere in plaintext in the database; a malformed key, a plaintext `http` URL or a private target is 400 and
//!   no consent is 403 `consent_required`, and nothing is stored; keys are per member and per organization;
//!   revoking takes effect at once and a repeat is 404;
//! * the export carries the caller's profile, the request organization's accounts the caller holds a grant on, the
//!   caller's own consent records there (never another member's or tenant's), their live sessions and their BYOK
//!   metadata (never the key); it is audited;
//! * deletion with a stale authentication is `401 step_up_required`, audited `denied`, and changes nothing; a fresh
//!   one is `202` with a recorded request whose `complete_by` is 30 days after `requested_at`, and every session of
//!   the caller is revoked at once (their token is 401 afterwards); a retry after a failed revoke answers the same
//!   request and revokes every session (P12.23); once accepted the account is pending deletion, so a session that
//!   appears afterwards is refused too (P17.03); the owner of a team organization with other members is refused
//!   with `409 owner_of_team` (owner decision KR44, P17.03), so the deleting member here is a member of A;
//! * another tenant naming A is 404 on every one of these and changes nothing.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

const KEY: &str = "canary-BYOK-p1211-5d8e2a";
const CONSENT: &str = "byok-consent-2026-12";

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

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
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

fn put_body(key: &str, url: Option<&str>, accepted: bool) -> wire::ByokKeyPut {
    wire::ByokKeyPut {
        key: key.to_owned(),
        base_url: url.map(str::to_owned),
        consent: wire::ByokConsentInput {
            accepted,
            version: CONSENT.to_owned(),
        },
    }
}

/// Signs `user` in again on a new device (live session, fresh authentication) and returns its access token.
async fn sign_in_again(f: &ApiFixture, user: &str, label: &str) -> String {
    let access = format!("{}fixture_again_{label}", auth::session::ACCESS_PREFIX);
    f.exec(&format!(
        "INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at)
         VALUES (uuidv7(), '{user}', 'again-{label}', 'web', now(), now() + interval '1 day');
         INSERT INTO auth_tokens (id, session_id, user_id, access_hash, access_expires_at, refresh_hash,
                                  refresh_expires_at)
         SELECT uuidv7(), s.id, s.user_id, sha256(convert_to('{access}', 'UTF8')), now() + interval '1 day',
                sha256(convert_to('twr_again_{label}', 'UTF8')), now() + interval '1 day'
           FROM auth_sessions s WHERE s.device_id = 'again-{label}';"
    ))
    .await;
    access
}

#[tokio::test(flavor = "multi_thread")]
async fn byok_keys_export_and_deletion_over_http() {
    let f = ApiFixture::start().await.expect("fixture");
    let owner = token(U_OWNER_A);
    let reader = token(U_READER_A);
    let other = token(U_OWNER_B);

    // Without BYOK configured: the typed 503 after authorization, a non-member still 404.
    let plain = router(f.service.clone(), InstanceConfig::default());
    assert_eq!(
        call(
            &plain,
            wire::list_byok_keys_request(None, Some(ORG_A)),
            &owner
        )
        .await
        .code(),
        (503, "provider_unavailable".to_owned())
    );
    assert_eq!(
        call(
            &plain,
            wire::list_byok_keys_request(None, Some(ORG_A)),
            &other
        )
        .await
        .code(),
        (404, "not_found".to_owned())
    );

    let app = router(
        f.with_byok().await.expect("byok service"),
        InstanceConfig::default(),
    );

    // ---------------------------------------------------------------- BYOK refusals: nothing stored
    let refusals: Vec<(wire::ByokKeyPut, &str, (u16, &str))> = vec![
        (put_body(KEY, None, false), "own", (403, "consent_required")),
        (
            put_body("sk-has space-123", None, true),
            "own",
            (400, "bad_request"),
        ),
        (put_body("short", None, true), "own", (400, "bad_request")),
        (
            put_body(KEY, None, true),
            "Own Provider",
            (400, "bad_request"),
        ),
        (
            put_body(KEY, Some("http://models.example.com/v1"), true),
            "own",
            (400, "bad_request"),
        ),
        (
            put_body(KEY, Some("https://internal.example.net/v1"), true),
            "own",
            (400, "bad_request"),
        ),
    ];
    for (i, (body, provider, want)) in refusals.iter().enumerate() {
        let r = call(
            &app,
            wire::put_byok_key_request(provider, &format!("bad-{i}"), None, Some(ORG_A), body),
            &owner,
        )
        .await;
        assert_eq!(r.code(), (want.0, want.1.to_owned()), "refusal {i}");
        assert!(!r.text().contains(KEY), "refusal {i} echoed the key");
    }
    assert_eq!(f.count("SELECT count(*) FROM byok_secrets").await, 0);

    // Another tenant naming A: 404, nothing stored.
    let r = call(
        &app,
        wire::put_byok_key_request(
            "own",
            "b-put",
            None,
            Some(ORG_A),
            &put_body(KEY, None, true),
        ),
        &other,
    )
    .await;
    assert_eq!(r.code(), (404, "not_found".to_owned()));
    assert_eq!(f.count("SELECT count(*) FROM byok_secrets").await, 0);

    // ---------------------------------------------------------------- BYOK stored with consent, never shown again
    let r = call(
        &app,
        wire::put_byok_key_request(
            "own",
            "put-1",
            None,
            Some(ORG_A),
            &put_body(KEY, Some("https://models.example.com/v1"), true),
        ),
        &owner,
    )
    .await;
    assert!(!r.text().contains(KEY), "the store answer echoed the key");
    let stored = r.ok(wire::put_byok_key_decode);
    assert_eq!(stored.provider, "own");
    assert_eq!(
        stored.base_url.as_deref(),
        Some("https://models.example.com/v1")
    );
    assert_eq!(stored.consent_version, CONSENT);
    assert!(stored.consented_at.ends_with('Z'));

    let r = call(
        &app,
        wire::list_byok_keys_request(None, Some(ORG_A)),
        &owner,
    )
    .await;
    assert!(!r.text().contains(KEY), "the list echoed the key");
    let listed = r.ok(wire::list_byok_keys_decode);
    assert_eq!(listed.keys, vec![stored.clone()]);

    // The key text is nowhere in plaintext: not in the vault row, not in the audit trail.
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM byok_secrets WHERE strpos(row_to_json(byok_secrets)::text, '{KEY}') > 0"
        ))
        .await,
        0
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM audit_events WHERE strpos(row_to_json(audit_events)::text, '{KEY}') > 0"
        ))
        .await,
        0
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM audit_events WHERE action = 'ai.byok_key.store' AND outcome = 'succeeded'"
        )
        .await,
        1
    );

    // Per member and per organization: another member of A and the owner of B see none.
    let none = call(
        &app,
        wire::list_byok_keys_request(None, Some(ORG_A)),
        &reader,
    )
    .await
    .ok(wire::list_byok_keys_decode);
    assert!(none.keys.is_empty());
    let none = call(
        &app,
        wire::list_byok_keys_request(None, Some(ORG_B)),
        &other,
    )
    .await
    .ok(wire::list_byok_keys_decode);
    assert!(none.keys.is_empty());
    // Another tenant cannot revoke the owner's key.
    assert_eq!(
        call(
            &app,
            wire::revoke_byok_key_request("own", "b-rev", None, Some(ORG_A)),
            &other
        )
        .await
        .code(),
        (404, "not_found".to_owned())
    );
    assert_eq!(f.count("SELECT count(*) FROM byok_secrets").await, 1);

    // ---------------------------------------------------------------- export
    f.exec(&format!(
        "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status, recorded_at)
         VALUES (uuidv7(), '{ORG_A}', '{U_OWNER_A}', 'ai_processing', 'ai-2026-12', 'granted', '2026-12-10T08:00:00Z'),
                (uuidv7(), '{ORG_A}', '{U_OWNER_A}', 'ai_processing', 'ai-2026-12', 'withdrawn', '2026-12-11T08:00:00Z'),
                (uuidv7(), '{ORG_A}', '{U_READER_A}', 'ai_processing', 'ai-2026-12', 'granted', '2026-12-10T09:00:00Z'),
                (uuidv7(), '{ORG_B}', '{U_OWNER_B}', 'notification_previews', 'np-1', 'granted', '2026-12-10T10:00:00Z');"
    ))
    .await;
    let r = call(
        &app,
        wire::export_account_data_request("export-1", None, Some(ORG_A)),
        &owner,
    )
    .await;
    assert!(!r.text().contains(KEY), "the export carried the key");
    let export = r.ok(wire::export_account_data_decode);
    assert_eq!(export.format, "towhom.account-export.v1");
    assert_eq!(export.profile.user_id, U_OWNER_A);
    assert_eq!(export.profile.organization_id, ORG_A);
    assert_eq!(
        export
            .accounts
            .iter()
            .map(|a| a.account_id.as_str())
            .collect::<Vec<_>>(),
        vec![ACCT_A, ACCT_A2]
    );
    assert_eq!(
        export
            .consents
            .iter()
            .map(|c| (c.purpose.as_str(), c.status, c.recorded_at.as_str()))
            .collect::<Vec<_>>(),
        vec![
            (
                "ai_processing",
                wire::ConsentStatus::Granted,
                "2026-12-10T08:00:00.000Z"
            ),
            (
                "ai_processing",
                wire::ConsentStatus::Withdrawn,
                "2026-12-11T08:00:00.000Z"
            ),
        ]
    );
    assert_eq!(
        export
            .sessions
            .iter()
            .map(|s| s.device_id.as_str())
            .collect::<Vec<_>>(),
        vec!["device-owner_a"]
    );
    assert_eq!(export.byok_keys, vec![stored.clone()]);
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'privacy.export'")
            .await,
        1
    );
    // A read-only member exports only their own: one account, no consent of the owner.
    let mine = call(
        &app,
        wire::export_account_data_request("export-r", None, Some(ORG_A)),
        &reader,
    )
    .await
    .ok(wire::export_account_data_decode);
    assert_eq!(mine.profile.user_id, U_READER_A);
    assert_eq!(
        mine.accounts
            .iter()
            .map(|a| a.account_id.as_str())
            .collect::<Vec<_>>(),
        vec![ACCT_A]
    );
    assert_eq!(mine.consents.len(), 1);
    assert!(mine.byok_keys.is_empty());
    // Another tenant naming A: 404.
    assert_eq!(
        call(
            &app,
            wire::export_account_data_request("export-b", None, Some(ORG_A)),
            &other
        )
        .await
        .code(),
        (404, "not_found".to_owned())
    );

    // ---------------------------------------------------------------- revoke
    let r = call(
        &app,
        wire::revoke_byok_key_request("own", "rev-1", None, Some(ORG_A)),
        &owner,
    )
    .await
    .ok(wire::revoke_byok_key_decode);
    assert_eq!(r.provider, "own");
    assert_eq!(f.count("SELECT count(*) FROM byok_secrets").await, 0);
    assert!(
        call(
            &app,
            wire::list_byok_keys_request(None, Some(ORG_A)),
            &owner
        )
        .await
        .ok(wire::list_byok_keys_decode)
        .keys
        .is_empty()
    );
    assert_eq!(
        call(
            &app,
            wire::revoke_byok_key_request("own", "rev-2", None, Some(ORG_A)),
            &owner
        )
        .await
        .code(),
        (404, "not_found".to_owned())
    );

    // ---------------------------------------------------------------- deletion
    let jobs = || f.count("SELECT count(*) FROM deletion_jobs");
    // Another tenant naming A: 404, nothing recorded, nobody signed out.
    assert_eq!(
        call(
            &app,
            wire::request_account_deletion_request("del-b", None, Some(ORG_A)),
            &other
        )
        .await
        .code(),
        (404, "not_found".to_owned())
    );
    assert_eq!(jobs().await, 0);

    // KR44 (P17.03): the owner of a team organization with other members is refused; nothing recorded, nobody
    // signed out. The rest of the flow is a member's request.
    f.set_authenticated_ago(U_OWNER_A, 0).await;
    assert_eq!(
        call(
            &app,
            wire::request_account_deletion_request("del-owner", None, Some(ORG_A)),
            &owner
        )
        .await
        .code(),
        (409, "owner_of_team".to_owned())
    );
    assert_eq!(jobs().await, 0);
    assert_eq!(
        call(&app, wire::get_me_request(None, Some(ORG_A)), &owner)
            .await
            .status,
        200
    );

    // Stale authentication: typed step-up, audited denied, nothing recorded, the session stays valid.
    f.set_authenticated_ago(U_READER_A, 3600).await;
    assert_eq!(
        call(
            &app,
            wire::request_account_deletion_request("del-stale", None, Some(ORG_A)),
            &reader
        )
        .await
        .code(),
        (401, "step_up_required".to_owned())
    );
    assert_eq!(jobs().await, 0);
    assert_eq!(
        f.count(
            "SELECT count(*) FROM audit_events WHERE action = 'privacy.deletion.request' AND outcome = 'denied'"
        )
        .await,
        2,
        "the refused owner and the stale member"
    );
    assert_eq!(
        call(&app, wire::get_me_request(None, Some(ORG_A)), &reader)
            .await
            .status,
        200
    );

    // Fresh: accepted, recorded, every session of the member revoked at once.
    f.set_authenticated_ago(U_READER_A, 0).await;
    let laptop = sign_in_again(&f, U_READER_A, "laptop").await;
    let r = call(
        &app,
        wire::request_account_deletion_request("del-1", None, Some(ORG_A)),
        &reader,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.text());
    let d = r.ok(wire::request_account_deletion_decode);
    assert_eq!(d.state, wire::DeletionState::Requested);
    assert_eq!(d.sessions_revoked, 2);
    let ms = |s: &str| chrono_free_ms(s).unwrap_or_else(|| panic!("not RFC 3339: {s}"));
    assert_eq!(
        ms(&d.complete_by) - ms(&d.requested_at),
        30 * 86_400_000,
        "the ADR-0015 30-day deadline"
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM deletion_jobs WHERE id = '{}' AND organization_id = '{ORG_A}'
                AND target_kind = 'user' AND target_id = '{U_READER_A}' AND requested_by = '{U_READER_A}'
                AND state = 'requested'",
            d.deletion_id
        ))
        .await,
        1
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM audit_events WHERE action = 'privacy.deletion.request' AND outcome = 'succeeded'"
        )
        .await,
        1
    );
    for t in [&reader, &laptop] {
        assert_eq!(
            call(&app, wire::get_me_request(None, Some(ORG_A)), t)
                .await
                .code(),
            (401, "unauthorized".to_owned())
        );
    }
    // Nobody else is signed out.
    for (t, org) in [(&owner, ORG_A), (&other, ORG_B)] {
        assert_eq!(
            call(&app, wire::get_me_request(None, Some(org)), t)
                .await
                .status,
            200
        );
    }

    // P17.03: while the request is pending the account is `deleting`, so even a session that appears afterwards
    // (the sign-in itself is refused, privacy_lifecycle.rs) is refused and no second request can be made.
    let again = sign_in_again(&f, U_READER_A, "phone").await;
    assert_eq!(
        call(
            &app,
            wire::request_account_deletion_request("del-2", None, Some(ORG_A)),
            &again,
        )
        .await
        .code(),
        (401, "unauthorized".to_owned())
    );
    assert_eq!(jobs().await, 1);

    // The personal organization is the default: its owner's request lands there.
    let r = call(
        &app,
        wire::request_account_deletion_request("del-p", None, None),
        &token(U_PERSONAL),
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.text());
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM deletion_jobs WHERE organization_id = '{ORG_P}' AND target_id = '{U_PERSONAL}'"
        ))
        .await,
        1
    );
}

/// P12.23: the request row commits before the sessions are revoked. When that revoke fails the call is a 500;
/// the retry finds the open request and must still sign every device out (the user asked to delete the account,
/// so no session of theirs may outlive an accepted request).
#[tokio::test(flavor = "multi_thread")]
async fn deletion_retry_after_failed_revoke_signs_every_device_out() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    // The member deletes (KR44 refuses the owner of a team with other members); the owner is the bystander.
    let owner = token(U_READER_A);
    let reader = token(U_OWNER_A);
    let jobs = || f.count("SELECT count(*) FROM deletion_jobs");
    f.set_authenticated_ago(U_READER_A, 0).await;
    let laptop = sign_in_again(&f, U_READER_A, "laptop").await;

    // The revoke fails once (the session store refuses the sign-out update).
    f.exec(
        "CREATE FUNCTION p1223_refuse_revoke() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN RAISE EXCEPTION 'p1223 revoke refused'; END $$;
         CREATE TRIGGER p1223_refuse_revoke BEFORE UPDATE OF revoked_at ON auth_sessions
           FOR EACH ROW EXECUTE FUNCTION p1223_refuse_revoke();",
    )
    .await;
    let r = call(
        &app,
        wire::request_account_deletion_request("del-fail", None, Some(ORG_A)),
        &owner,
    )
    .await;
    assert_eq!(r.code().0, 500, "{}", r.text());
    assert_eq!(jobs().await, 1, "the request itself was recorded");
    for t in [&owner, &laptop] {
        assert_eq!(
            call(&app, wire::get_me_request(None, Some(ORG_A)), t)
                .await
                .status,
            200,
            "the failed revoke signed nobody out"
        );
    }
    f.exec(
        "DROP TRIGGER p1223_refuse_revoke ON auth_sessions; DROP FUNCTION p1223_refuse_revoke();",
    )
    .await;

    // The retry answers the same open request and signs every device out.
    let r = call(
        &app,
        wire::request_account_deletion_request("del-retry", None, Some(ORG_A)),
        &laptop,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.text());
    let d = r.ok(wire::request_account_deletion_decode);
    assert_eq!(d.state, wire::DeletionState::Requested);
    assert_eq!(d.sessions_revoked, 2);
    assert_eq!(jobs().await, 1);
    for t in [&owner, &laptop] {
        assert_eq!(
            call(&app, wire::get_me_request(None, Some(ORG_A)), t)
                .await
                .code(),
            (401, "unauthorized".to_owned())
        );
    }
    // Nobody else is signed out.
    assert_eq!(
        call(&app, wire::get_me_request(None, Some(ORG_A)), &reader)
            .await
            .status,
        200
    );
}

/// Unix ms of an RFC 3339 UTC timestamp `YYYY-MM-DDTHH:MM:SS(.mmm)Z` (days from the civil calendar).
fn chrono_free_ms(s: &str) -> Option<i64> {
    let s = s.strip_suffix('Z')?;
    let (date, time) = s.split_once('T')?;
    let mut d = date.split('-').map(|p| p.parse::<i64>().ok());
    let (y, m, day) = (d.next()??, d.next()??, d.next()??);
    let (hms, milli) = match time.split_once('.') {
        Some((a, b)) => (a, b.parse::<i64>().ok()?),
        None => (time, 0),
    };
    let mut t = hms.split(':').map(|p| p.parse::<i64>().ok());
    let (hh, mm, ss) = (t.next()??, t.next()??, t.next()??);
    let (y, m) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 86_400 + hh * 3600 + mm * 60 + ss) * 1000) + milli)
}
