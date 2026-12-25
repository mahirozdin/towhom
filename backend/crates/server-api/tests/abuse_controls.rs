// SPDX-License-Identifier: AGPL-3.0-only
//! P15.08 acceptance: the free-tier abuse controls (`billing::abuse::AbuseGuard`) in front of mailbox connect and
//! send, over HTTP against PostgreSQL.
//!
//! Expected behaviour comes from blueprint §14.1 ("Free-tier abuse / spam: verified account, connection quotas,
//! risk checks, per-user send limits, burst controls"), ADR-0012 (self-hosted: no usage limits; amounts [TBD]),
//! docs/product/commercial-model.md#free-tier-abuse-controls and the TODO P15.08 text (`429`/`403` mapping) — not
//! from the implementation. The numbers are test values, not proposals:
//!
//! * the controls bind only a plan the operator's configuration names (here the default `free` plan of an
//!   organization without a billing record); a paid organization is never held back;
//! * an unverified account cannot connect a mailbox or send: `403`; nothing is created or sent;
//! * an account under a risk hold cannot connect or send: `403`;
//! * the connection-attempt and send windows answer `429 rate_limited` with `Retry-After`; refused attempts
//!   consume nothing; one user's budget never spends another's;
//! * the verification and risk-hold signals are backend records the application role can read for the caller
//!   only and never write, so a user cannot verify itself or lift its own hold;
//! * without an abuse configuration (the default of every instance) nothing is limited;
//! * a replayed send (same Idempotency-Key, same payload) is not a new attempt (P15.09): it returns the original
//!   operation, consumes no send budget and is never refused by the window.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::Limit;
use service::abuse::{AbuseConfig, AbuseGuard, Deployment};
use service::harness::*;

const D1: &str = "01900000-0000-7000-8000-0000000ab001";
const D2: &str = "01900000-0000-7000-8000-0000000ab002";
const D3: &str = "01900000-0000-7000-8000-0000000ab003";
const ENT_B: &str = "01900000-0000-7000-8000-0000000ab0b1";
const APP_SECRET: &str = "app-secret-abuse-0001";

struct Reply {
    status: u16,
    retry_after: Option<u64>,
    body: Vec<u8>,
}

impl Reply {
    fn code(&self) -> String {
        serde_json::from_slice::<serde_json::Value>(&self.body)
            .ok()
            .and_then(|v| v["error"]["code"].as_str().map(str::to_owned))
            .unwrap_or_default()
    }

    fn show(&self) -> String {
        format!("{} {}", self.status, String::from_utf8_lossy(&self.body))
    }
}

async fn call(app: &Router, req: wire::Request, user: &str) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    b = b.header("authorization", format!("Bearer {}", token(user)));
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
    let retry_after = res
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok());
    let body = res
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Reply {
        status,
        retry_after,
        body,
    }
}

fn connect_body(email: &str) -> wire::ConnectAccountRequest {
    wire::ConnectAccountRequest {
        provider_preset: "icloud".to_owned(),
        protocol: wire::MailProtocol::Imap,
        kind: None,
        email: email.to_owned(),
        auth_method: wire::CredentialMethod::AppPassword,
        secret: Some(APP_SECRET.to_owned()),
        servers: None,
    }
}

fn connect(key: &str, org: &str, email: &str) -> wire::Request {
    wire::connect_account_request(key, None, Some(org), &connect_body(email))
}

fn draft(id: &str, account: &str) -> wire::CreateDraftRequest {
    wire::CreateDraftRequest {
        attachments: None,
        original_message_id: None,
        draft_id: id.to_owned(),
        account_id: account.to_owned(),
        content: wire::DraftContent {
            to: vec!["alıcı@example.test".to_owned()],
            cc: Vec::new(),
            bcc: None,
            subject: "Konu".to_owned(),
            body_text: "Merhaba".to_owned(),
            body_html: None,
            inline_parts: None,
            from: None,
        },
    }
}

fn send_now() -> wire::SendDraftRequest {
    wire::SendDraftRequest {
        draft_revision: 1,
        send_at: None,
        undo_window_seconds: None,
        approval_id: None,
    }
}

/// Free plan only: verified accounts, 2 connection attempts per minute, 1 send per hour.
fn config() -> AbuseConfig {
    AbuseConfig {
        plans: vec!["free".to_owned()],
        require_verified_account: true,
        connection_attempts: Some(Limit {
            requests: 2,
            window_ms: 60_000,
        }),
        sends: Some(Limit {
            requests: 1,
            window_ms: 3_600_000,
        }),
        send_burst: None,
    }
}

async fn accounts(f: &ApiFixture, org: &str) -> i64 {
    f.count(&format!(
        "SELECT count(*) FROM mailbox_accounts WHERE organization_id = '{org}'"
    ))
    .await
}

async fn sends(f: &ApiFixture) -> i64 {
    f.count("SELECT count(*) FROM operation_dedupe WHERE send_state = 'pending_undo'")
        .await
}

#[tokio::test(flavor = "multi_thread")]
async fn abuse_controls_guard_connect_and_send_on_the_free_tier() {
    let f = ApiFixture::start().await.expect("fixture");
    f.store_email(ORG_A, ACCT_A, "gönderen@örnek.test").await;
    let mail = FakeMail::new();
    let guard = AbuseGuard::new(Deployment::OfficialCloud, config()).expect("config");
    let service = f
        .service
        .clone()
        .with_drafts(mail.drafts(f.app_pool().clone()))
        .with_abuse_guard(guard);
    let app = router(service, InstanceConfig::default());

    // Unverified (no standing record) on the free plan: 403, nothing connected.
    let before = accounts(&f, ORG_A).await;
    let r = call(&app, connect("c-0", ORG_A, "a0@icloud.com"), U_OWNER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (403, "scope_required"),
        "{}",
        r.show()
    );
    assert_eq!(
        r.retry_after, None,
        "waiting does not help an unverified account"
    );
    assert!(!String::from_utf8_lossy(&r.body).contains(APP_SECRET));
    assert_eq!(accounts(&f, ORG_A).await, before);
    // ...and cannot send either (the draft itself is not an abuse-controlled action).
    let r = call(
        &app,
        wire::create_draft_request("k-d1", None, Some(ORG_A), &draft(D1, ACCT_A)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let r = call(
        &app,
        wire::send_draft_request(D1, "s-0", None, Some(ORG_A), &send_now()),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (403, "scope_required"),
        "{}",
        r.show()
    );
    assert_eq!(sends(&f).await, 0);

    // The user cannot verify itself: the application role never writes the standing record.
    let insert = format!(
        "INSERT INTO account_standing (user_id, verified_at) VALUES ('{U_OWNER_A}', now())"
    );
    assert!(
        f.app_exec_as(U_OWNER_A, &insert).await.is_err(),
        "app role inserted a standing record"
    );
    f.exec(&format!(
        "INSERT INTO account_standing (user_id, risk_hold_at) VALUES ('{U_READER_A}', now())"
    ))
    .await;
    let lift =
        format!("UPDATE account_standing SET risk_hold_at = NULL WHERE user_id = '{U_READER_A}'");
    assert!(
        f.app_exec_as(U_READER_A, &lift).await.is_err(),
        "app role lifted a risk hold"
    );
    // The caller sees its own record only.
    let peek = format!("SELECT 1 FROM account_standing WHERE user_id = '{U_READER_A}'");
    assert_eq!(f.app_rows_as(U_READER_A, &peek).await, Ok(1));
    assert_eq!(f.app_rows_as(U_OWNER_A, &peek).await, Ok(0));

    // Verified by the backend: two connection attempts pass, the third is 429 with Retry-After within the window.
    f.exec(&format!(
        "INSERT INTO account_standing (user_id, verified_at) VALUES ('{U_OWNER_A}', now())"
    ))
    .await;
    for (key, email) in [("c-1", "a1@icloud.com"), ("c-2", "a2@icloud.com")] {
        let r = call(&app, connect(key, ORG_A, email), U_OWNER_A).await;
        assert_eq!(r.status, 201, "{}", r.show());
    }
    let r = call(&app, connect("c-3", ORG_A, "a3@icloud.com"), U_OWNER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (429, "rate_limited"),
        "{}",
        r.show()
    );
    let retry = r.retry_after.expect("Retry-After");
    assert!((1..=60).contains(&retry), "retry after {retry}");
    assert_eq!(accounts(&f, ORG_A).await, before + 2);

    // Sends: the first passes, the second is 429 with Retry-After within the hour; nothing more was sent.
    let r = call(
        &app,
        wire::send_draft_request(D1, "s-1", None, Some(ORG_A), &send_now()),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.show());
    let r = call(
        &app,
        wire::create_draft_request("k-d2", None, Some(ORG_A), &draft(D2, ACCT_A)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let r = call(
        &app,
        wire::send_draft_request(D2, "s-2", None, Some(ORG_A), &send_now()),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (429, "rate_limited"),
        "{}",
        r.show()
    );
    let retry = r.retry_after.expect("Retry-After");
    assert!((3_000..=3_600).contains(&retry), "retry after {retry}");
    assert_eq!(sends(&f).await, 1);

    // Another verified user of the same organization has its own budget.
    f.exec(&format!(
        "INSERT INTO account_standing (user_id, verified_at) VALUES ('{U_TEAM_A}', now())"
    ))
    .await;
    let r = call(&app, connect("t-1", ORG_A, "t1@icloud.com"), U_TEAM_A).await;
    assert_eq!(r.status, 201, "{}", r.show());

    // A risk hold refuses even a verified account with budget left: 403, no Retry-After.
    f.exec(&format!(
        "UPDATE account_standing SET risk_hold_at = now() WHERE user_id = '{U_TEAM_A}'"
    ))
    .await;
    let r = call(&app, connect("t-2", ORG_A, "t2@icloud.com"), U_TEAM_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (403, "scope_required"),
        "{}",
        r.show()
    );
    assert_eq!(r.retry_after, None);

    // A paid organization is never held back: unverified owner of B on `pro` connects and sends.
    f.exec(&format!(
        "INSERT INTO entitlements (id, organization_id, plan, status, config_version)
         VALUES ('{ENT_B}', '{ORG_B}', 'pro', 'active', 1)"
    ))
    .await;
    f.store_email(ORG_B, ACCT_B, "b-owner@example.test").await;
    for (key, email) in [
        ("b-1", "b1@icloud.com"),
        ("b-2", "b2@icloud.com"),
        ("b-3", "b3@icloud.com"),
    ] {
        let r = call(&app, connect(key, ORG_B, email), U_OWNER_B).await;
        assert_eq!(r.status, 201, "{}", r.show());
    }
    let r = call(
        &app,
        wire::create_draft_request("k-d3", None, Some(ORG_B), &draft(D3, ACCT_B)),
        U_OWNER_B,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let r = call(
        &app,
        wire::send_draft_request(D3, "b-s1", None, Some(ORG_B), &send_now()),
        U_OWNER_B,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.show());
}

fn operation_id(r: &Reply) -> String {
    serde_json::from_slice::<wire::Operation>(&r.body)
        .expect("operation")
        .operation_id
}

/// P15.09: a send replayed with the same Idempotency-Key returns the original operation and spends nothing, even
/// once the window is full.
#[tokio::test(flavor = "multi_thread")]
async fn a_replayed_send_is_not_a_new_attempt() {
    let f = ApiFixture::start().await.expect("fixture");
    f.store_email(ORG_A, ACCT_A, "gönderen@örnek.test").await;
    let mail = FakeMail::new();
    let mut limits = config();
    limits.sends = Some(Limit {
        requests: 2,
        window_ms: 3_600_000,
    });
    let guard = AbuseGuard::new(Deployment::OfficialCloud, limits).expect("config");
    let service = f
        .service
        .clone()
        .with_drafts(mail.drafts(f.app_pool().clone()))
        .with_abuse_guard(guard);
    let app = router(service, InstanceConfig::default());
    f.exec(&format!(
        "INSERT INTO account_standing (user_id, verified_at) VALUES ('{U_OWNER_A}', now())"
    ))
    .await;
    for (key, id) in [("k-d1", D1), ("k-d2", D2), ("k-d3", D3)] {
        let r = call(
            &app,
            wire::create_draft_request(key, None, Some(ORG_A), &draft(id, ACCT_A)),
            U_OWNER_A,
        )
        .await;
        assert_eq!(r.status, 201, "{}", r.show());
    }

    let first = call(
        &app,
        wire::send_draft_request(D1, "s-1", None, Some(ORG_A), &send_now()),
        U_OWNER_A,
    )
    .await;
    assert_eq!(first.status, 202, "{}", first.show());
    let original = operation_id(&first);
    // Two replays of the same request: the same operation, no budget spent.
    for _ in 0..2 {
        let r = call(
            &app,
            wire::send_draft_request(D1, "s-1", None, Some(ORG_A), &send_now()),
            U_OWNER_A,
        )
        .await;
        assert_eq!(r.status, 202, "{}", r.show());
        assert_eq!(operation_id(&r), original);
    }
    assert_eq!(sends(&f).await, 1);
    // The second real send still fits the window of two...
    let r = call(
        &app,
        wire::send_draft_request(D2, "s-2", None, Some(ORG_A), &send_now()),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.show());
    // ...the third new one does not...
    let r = call(
        &app,
        wire::send_draft_request(D3, "s-3", None, Some(ORG_A), &send_now()),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (429, "rate_limited"),
        "{}",
        r.show()
    );
    // ...while a replay of the first still answers with its original operation.
    let r = call(
        &app,
        wire::send_draft_request(D1, "s-1", None, Some(ORG_A), &send_now()),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.show());
    assert_eq!(operation_id(&r), original);
    assert_eq!(sends(&f).await, 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_an_abuse_configuration_nothing_is_limited() {
    let f = ApiFixture::start().await.expect("fixture");
    // The default service (no guard configured): an unverified free-plan user connects freely.
    let app = router(f.service.clone(), InstanceConfig::default());
    for i in 0..4 {
        let r = call(
            &app,
            connect(&format!("n-{i}"), ORG_A, &format!("n{i}@icloud.com")),
            U_OWNER_A,
        )
        .await;
        assert_eq!(r.status, 201, "{}", r.show());
    }
    // An off guard on a self-hosted instance behaves the same, even under a risk hold.
    f.exec(&format!(
        "INSERT INTO account_standing (user_id, risk_hold_at) VALUES ('{U_OWNER_A}', now())"
    ))
    .await;
    let guard = AbuseGuard::new(Deployment::SelfHosted, AbuseConfig::off()).expect("off");
    let app = router(
        f.service.clone().with_abuse_guard(guard),
        InstanceConfig::default(),
    );
    let r = call(&app, connect("n-9", ORG_A, "n9@icloud.com"), U_OWNER_A).await;
    assert_eq!(r.status, 201, "{}", r.show());
}
