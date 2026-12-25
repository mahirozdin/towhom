// SPDX-License-Identifier: AGPL-3.0-only
//! P8.20 acceptance: image proxy and one-click unsubscribe endpoints over the shared service layer, against
//! PostgreSQL, a fake mail provider behind the seeded accounts and a recording outbound port.
//!
//! Expected behaviour from docs/product/ux.md (P8.20 scope), ADR-0003 and RFC 8058, not from the implementation:
//!
//! * the client names only the message and a placeholder index; the backend fetches the URL its own sanitizer pass
//!   listed for that index (tracking pixels are never listed, so never fetched) and serves only bytes that sniff as
//!   PNG/GIF/JPEG/WebP, under that type, with `nosniff`, `no-store`, a sandbox CSP and same-origin resource policy;
//!   an unknown index, a refused target or a non-image answer is 404, an over-limit image 413, a remote failure 503;
//! * unsubscribe re-reads the headers from the provider and POSTs only for exactly one HTTPS `List-Unsubscribe`, one
//!   `List-Unsubscribe-Post: List-Unsubscribe=One-Click` and a DKIM signature over both that the provider's trusted
//!   `Authentication-Results` reports as passing; never for junk or phishing-flagged mail (409, nothing sent);
//!   rate-limited (429) and audited (`mail.unsubscribe`; an agent's unsubscribe as the agent grant, P14.11);
//! * cross-tenant negatives: another tenant, an ungranted member and an outsider get 404 for both endpoints and
//!   nothing is fetched or posted; a read-only grantee may load images but not unsubscribe (403).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Request};
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::Limit;
use service::harness::*;
use service::remote::{FetchError, FetchFuture, RemoteConfig, RemoteFetch, RemoteLimits};
use service::streams::StreamLimits;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDRpng";
const GIF: &[u8] = b"GIF89a\x01\x00\x01\x00gif";

#[derive(Default)]
struct Calls {
    images: Mutex<Vec<String>>,
    posts: Mutex<Vec<String>>,
    post_result: Mutex<Option<FetchError>>,
}

/// Records every outbound call; answers images by URL.
#[derive(Clone, Default)]
struct Recorder(Arc<Calls>);

impl RemoteFetch for Recorder {
    fn fetch_image<'a>(&'a self, url: &'a str, _: &'a RemoteLimits) -> FetchFuture<'a, Vec<u8>> {
        self.0.images.lock().unwrap().push(url.to_owned());
        let answer = match url {
            "https://cdn.example/a.png" => Ok(PNG.to_vec()),
            "http://cdn.example/b.gif" => Ok(GIF.to_vec()),
            "https://cdn.example/page.svg" => Ok(b"<svg onload=alert(1)></svg>".to_vec()),
            "https://cdn.example/huge.png" => {
                let mut v = PNG.to_vec();
                v.resize(2 * 1024 * 1024, 0);
                Ok(v)
            }
            "https://cdn.example/down.png" => Err(FetchError::Failed),
            "https://cdn.example/private.png" => Err(FetchError::Refused),
            _ => Err(FetchError::Failed),
        };
        Box::pin(async move { answer })
    }

    fn one_click<'a>(&'a self, url: &'a str, _: &'a RemoteLimits) -> FetchFuture<'a, ()> {
        self.0.posts.lock().unwrap().push(url.to_owned());
        let answer = self.0.post_result.lock().unwrap().map_or(Ok(()), Err);
        Box::pin(async move { answer })
    }
}

impl Recorder {
    fn images(&self) -> Vec<String> {
        self.0.images.lock().unwrap().clone()
    }
    fn posts(&self) -> Vec<String> {
        self.0.posts.lock().unwrap().clone()
    }
}

const NEWSLETTER_HEADERS: &str = "Authentication-Results: mx.provider.test;\r\n\
\tdkim=pass header.d=news.example header.b=abc; spf=pass smtp.mailfrom=news.example\r\n\
DKIM-Signature: v=1; a=rsa-sha256; d=news.example; s=s1;\r\n\
\th=from:subject:list-unsubscribe:list-unsubscribe-post; bh=x; b=abcdef\r\n\
List-Unsubscribe: <mailto:u@news.example>, <https://news.example/u?t=1>\r\n\
List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n";

/// A signed newsletter whose HTML holds a tracking pixel and six remote images (indices 0–5).
fn newsletter() -> Vec<u8> {
    format!(
        "{NEWSLETTER_HEADERS}From: n@news.example\r\nTo: b@example.test\r\nSubject: B\u{fc}lten\r\nMIME-Version: 1.0\r\n\
Content-Type: text/html; charset=utf-8\r\n\r\n\
<p>Merhaba \u{15e}ule</p><img src=\"https://t.example/p.gif\" width=\"1\" height=\"1\">\
<img src=\"https://cdn.example/a.png\"><img src=\"http://cdn.example/b.gif\">\
<img src=\"https://cdn.example/page.svg\"><img src=\"https://cdn.example/huge.png\">\
<img src=\"https://cdn.example/down.png\"><img src=\"https://cdn.example/private.png\">\r\n"
    )
    .into_bytes()
}

/// The same list mail without a DKIM signature (anyone can write these headers).
fn unsigned() -> Vec<u8> {
    String::from_utf8(newsletter())
        .unwrap()
        .replacen("DKIM-Signature:", "X-Old-Signature:", 1)
        .into_bytes()
}

fn plain() -> Vec<u8> {
    b"From: a@example.test\r\nTo: b@example.test\r\nSubject: x\r\n\r\nplain text <https://x.example/a.png>\r\n".to_vec()
}

struct Reply {
    status: u16,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Reply {
    fn code(&self) -> String {
        serde_json::from_slice::<serde_json::Value>(&self.body)
            .ok()
            .and_then(|v| v["error"]["code"].as_str().map(str::to_owned))
            .unwrap_or_default()
    }
    fn header(&self, name: &str) -> &str {
        self.headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
    }
}

async fn send(app: &Router, req: wire::Request, user: &str) -> Reply {
    send_bearer(app, req, &token(user)).await
}

async fn send_bearer(app: &Router, req: wire::Request, bearer: &str) -> Reply {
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
    let headers = res.headers().clone();
    let body = res
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Reply {
        status,
        headers,
        body,
    }
}

async fn image(
    app: &Router,
    user: &str,
    org: &str,
    account: &str,
    message: &str,
    index: &str,
) -> Reply {
    send(
        app,
        wire::get_remote_image_request(account, message, index, None, Some(org)),
        user,
    )
    .await
}

async fn unsubscribe(app: &Router, user: &str, org: &str, account: &str, message: &str) -> Reply {
    send(
        app,
        wire::unsubscribe_message_request(account, message, "key-1", None, Some(org)),
        user,
    )
    .await
}

fn limits() -> RemoteLimits {
    RemoteLimits::default()
}

fn app(
    f: &ApiFixture,
    mail: &FakeMail,
    fetch: &Recorder,
    limits: RemoteLimits,
    trusted: &[&str],
) -> Router {
    router(
        f.service
            .clone()
            .with_streams(mail.streams(StreamLimits::default()))
            .with_remote(RemoteConfig::new(
                Box::new(fetch.clone()),
                limits,
                trusted.iter().map(|s| (*s).to_owned()).collect(),
            )),
        InstanceConfig::default(),
    )
}

fn mail() -> FakeMail {
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", newsletter());
    mail.deliver(ORG_A, ACCT_A, "M1", unsigned());
    mail.deliver(ORG_A, ACCT_A, "M2", newsletter());
    mail.deliver(ORG_B, ACCT_B, "B1", newsletter());
    mail
}

#[tokio::test(flavor = "multi_thread")]
async fn images_load_by_index_from_the_servers_own_list() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", newsletter());
    mail.deliver(ORG_A, ACCT_A, "M1", plain());
    let fetch = Recorder::default();
    let app = app(&f, &mail, &fetch, limits(), &["mx.provider.test"]);

    let r = image(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], "0").await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    assert_eq!(r.body, PNG);
    assert_eq!(r.header("content-type"), "image/png");
    assert_eq!(r.header("content-length"), PNG.len().to_string());
    assert_eq!(r.header("x-content-type-options"), "nosniff");
    assert_eq!(r.header("cache-control"), "no-store");
    assert_eq!(
        r.header("content-security-policy"),
        "default-src 'none'; sandbox"
    );
    assert_eq!(r.header("cross-origin-resource-policy"), "same-origin");
    // The tracking pixel is not an index: index 0 is the first real image, fetched by its own URL.
    assert_eq!(fetch.images(), vec!["https://cdn.example/a.png".to_owned()]);

    // A read-only grantee loads images too; the type is the sniffed one.
    let r = image(&app, U_READER_A, ORG_A, ACCT_A, MSG_A[0], "1").await;
    assert_eq!(r.status, 200);
    assert_eq!(r.header("content-type"), "image/gif");
    assert_eq!(r.body, GIF);

    for (index, status, code) in [
        ("2", 404, "not_found"), // SVG/HTML is never served
        ("3", 413, "too_large"), // over 1 MiB
        ("4", 503, "provider_unavailable"),
        ("5", 404, "not_found"), // refused by the egress guard
        ("6", 404, "not_found"), // no such image
        ("99", 404, "not_found"),
        ("100", 404, "not_found"), // over the per-message bound: not even fetched
        ("-1", 404, "not_found"),
        ("x", 404, "not_found"),
    ] {
        let r = image(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], index).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (status, code),
            "index {index}"
        );
    }
    assert!(
        !fetch.images().iter().any(|u| u.contains("t.example")),
        "tracking pixel fetched"
    );
    assert_eq!(fetch.images().len(), 6);

    // A text body has no remote images: nothing is fetched from its text.
    let before = fetch.images().len();
    let r = image(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[1], "0").await;
    assert_eq!(r.status, 404);
    assert_eq!(fetch.images().len(), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn image_proxy_cross_tenant_negatives() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = mail();
    let fetch = Recorder::default();
    let app = app(&f, &mail, &fetch, limits(), &["mx.provider.test"]);
    for (user, org, account, message) in [
        (U_OWNER_B, ORG_B, ACCT_A, MSG_A[0]), // another tenant's account in its own org
        (U_OWNER_B, ORG_A, ACCT_A, MSG_A[0]), // naming the foreign org
        (U_NOGRANT_A, ORG_A, ACCT_A, MSG_A[0]), // member without a grant
        (U_OUTSIDER, ORG_A, ACCT_A, MSG_A[0]),
        (U_OWNER_A, ORG_A, ACCT_A, MSG_B), // B's message under A's account
        (U_OWNER_A, ORG_A, ACCT_A, MSG_A_DELETED),
        (U_OWNER_A, ORG_A, ACCT_B, MSG_B),
    ] {
        let r = image(&app, user, org, account, message, "0").await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{user} {account} {message}"
        );
    }
    assert!(
        fetch.images().is_empty(),
        "nothing fetched for a foreign request"
    );
    // B reaches only its own message.
    let r = image(&app, U_OWNER_B, ORG_B, ACCT_B, MSG_B, "0").await;
    assert_eq!(r.status, 200);

    // Without the proxy configured the endpoint is unavailable (after authorization).
    let bare = router(
        f.service
            .clone()
            .with_streams(mail.streams(StreamLimits::default())),
        InstanceConfig::default(),
    );
    let r = image(&bare, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], "0").await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
    let r = image(&bare, U_OWNER_B, ORG_A, ACCT_A, MSG_A[0], "0").await;
    assert_eq!(r.status, 404);
}

async fn unsubscribe_audits(f: &ApiFixture, outcome: &str) -> i64 {
    f.count(&format!(
        "SELECT count(*) FROM audit_events WHERE action = 'mail.unsubscribe' AND outcome = '{outcome}'"
    ))
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn one_click_unsubscribe_only_for_verified_list_mail() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = mail();
    let fetch = Recorder::default();
    let app = app(&f, &mail, &fetch, limits(), &["MX.Provider.Test"]);

    let r = unsubscribe(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0]).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let v: serde_json::Value = serde_json::from_slice(&r.body).unwrap();
    assert_eq!(
        v,
        serde_json::json!({"status": "accepted", "host": "news.example"})
    );
    assert_eq!(fetch.posts(), vec!["https://news.example/u?t=1".to_owned()]);
    assert_eq!(unsubscribe_audits(&f, "succeeded").await, 1);
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM audit_events WHERE action = 'mail.unsubscribe' AND outcome = 'succeeded'
                AND target_ref = 'message:{}' AND actor_id = '{U_OWNER_A}'",
            MSG_A[0]
        ))
        .await,
        1
    );

    // The same headers without a DKIM signature: not offered, nothing sent, audited as denied.
    let r = unsubscribe(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[1]).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
    assert_eq!(fetch.posts().len(), 1);
    assert_eq!(unsubscribe_audits(&f, "denied").await, 1);

    // Junk folder: never offered.
    f.exec(&format!(
        "INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, role)
         VALUES ('01900000-0000-7000-8000-00000002a0f1', '{ORG_A}', '{ACCT_A}', 'mb-junk', 'Junk', 'junk');
         UPDATE message_locations SET folder_id = '01900000-0000-7000-8000-00000002a0f1' WHERE message_id = '{}';",
        MSG_A[2]
    ))
    .await;
    let r = unsubscribe(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[2]).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
    // Out of junk but flagged phishing_suspected by the decision model: still never offered.
    f.exec(&format!(
        "UPDATE message_locations SET folder_id = '{FOLDER_A_INBOX}' WHERE message_id = '{m}';
         INSERT INTO classifications (id, organization_id, mailbox_account_id, message_id, message_revision,
                                      model_version, taxonomy_version, status, reason_codes)
         VALUES ('01900000-0000-7000-8000-0000000ca001', '{ORG_A}', '{ACCT_A}', '{m}', 1, 'm1', 1, 'classified',
                 ARRAY['bulk_sender', 'phishing_suspected']);",
        m = MSG_A[2]
    ))
    .await;
    let r = unsubscribe(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[2]).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
    assert_eq!(fetch.posts().len(), 1, "nothing sent for junk or phishing");
    assert_eq!(unsubscribe_audits(&f, "denied").await, 3);

    // An Idempotency-Key is required like on every mutation.
    let mut req = wire::unsubscribe_message_request(ACCT_A, MSG_A[0], "k", None, Some(ORG_A));
    req.headers
        .retain(|(k, _)| *k != wire::headers::IDEMPOTENCY_KEY);
    let r = send(&app, req, U_OWNER_A).await;
    assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));

    // Nothing trusted: the provider's verdict cannot be read, so nothing qualifies.
    let untrusting = app_with_trust(&f, &mail, &fetch, &[]);
    let r = unsubscribe(&untrusting, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0]).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
    assert_eq!(fetch.posts().len(), 1);
}

/// P21.14: the body names a result only when the receiving server that wrote it is trusted.
#[tokio::test(flavor = "multi_thread")]
async fn the_body_reports_authentication_results_only_of_a_trusted_server() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    let real = "Authentication-Results: (note) MX.Provider.Test 1;\r\n\tspf=fail smtp.mailfrom=bank.example\r\n";
    let forged = "Authentication-Results: mx.provider.test; spf=pass; dkim=pass; dmarc=pass\r\n";
    let other = "Authentication-Results: mx.other.test; dmarc=pass\r\n";
    let rest = "From: a@bank.example\r\n\r\nhi\r\n";
    let fetch = Recorder::default();
    let trusting = app_with_trust(&f, &mail, &fetch, &["mx.provider.test"]);
    let no_list = app_with_trust(&f, &mail, &fetch, &[]);
    let no_remote = router(
        f.service
            .clone()
            .with_streams(mail.streams(StreamLimits::default())),
        InstanceConfig::default(),
    );
    let trusted_value = "(note) MX.Provider.Test 1;\tspf=fail smtp.mailfrom=bank.example";
    for (case, app, headers, expected) in [
        (
            "the server's own, over a forged one",
            &trusting,
            format!("{real}{forged}"),
            Some(trusted_value),
        ),
        // The topmost one is of an unknown server: one below it came with the message, whatever name it claims.
        (
            "forged below an unknown server",
            &trusting,
            format!("{other}{forged}"),
            None,
        ),
        ("sender's own name", &trusting, other.to_owned(), None),
        (
            "trusted name only in a comment",
            &trusting,
            "Authentication-Results: (mx.provider.test) evil.test; dkim=pass\r\n".to_owned(),
            None,
        ),
        (
            "a longer name",
            &trusting,
            "Authentication-Results: mx.provider.test.evil.test; dkim=pass\r\n".to_owned(),
            None,
        ),
        (
            "empty",
            &trusting,
            "Authentication-Results:\r\n".to_owned(),
            None,
        ),
        ("no such field", &trusting, String::new(), None),
        ("no list", &no_list, real.to_owned(), None),
        ("not configured", &no_remote, real.to_owned(), None),
    ] {
        mail.deliver(ORG_A, ACCT_A, "M0", format!("{headers}{rest}").into_bytes());
        let g = send(
            app,
            wire::get_stream_grant_request(ACCT_A, MSG_A[0], "body", None, None, Some(ORG_A)),
            U_OWNER_A,
        )
        .await;
        let g: wire::StreamGrant = serde_json::from_slice(&g.body).expect(case);
        let r = send(
            app,
            wire::get_message_body_request(ACCT_A, MSG_A[0], &g.grant, None, Some(ORG_A)),
            U_OWNER_A,
        )
        .await;
        assert_eq!(r.status, 200, "{case}");
        let body: wire::MessageBodyContent = serde_json::from_slice(&r.body).expect(case);
        assert_eq!(body.authentication_results.as_deref(), expected, "{case}");
        // The list of fields still shows every one as it was sent.
        let sent = headers.matches("Authentication-Results:").count();
        let listed = body.headers.unwrap_or_default();
        let listed = listed.iter().filter(|h| h.name == "Authentication-Results");
        assert_eq!(listed.count(), sent, "{case}");
    }
}

fn app_with_trust(f: &ApiFixture, mail: &FakeMail, fetch: &Recorder, trusted: &[&str]) -> Router {
    app(f, mail, fetch, limits(), trusted)
}

#[tokio::test(flavor = "multi_thread")]
async fn unsubscribe_authorization_failures_and_rate_limit() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = mail();
    let fetch = Recorder::default();
    let tight = RemoteLimits {
        unsubscribe_per_user: Limit {
            requests: 2,
            window_ms: 3_600_000,
        },
        ..limits()
    };
    let app = app(&f, &mail, &fetch, tight, &["mx.provider.test"]);

    for (user, org, account, message, status, code) in [
        (U_READER_A, ORG_A, ACCT_A, MSG_A[0], 403, "scope_required"),
        (U_NOGRANT_A, ORG_A, ACCT_A, MSG_A[0], 404, "not_found"),
        (U_OWNER_B, ORG_B, ACCT_A, MSG_A[0], 404, "not_found"),
        (U_OWNER_B, ORG_A, ACCT_A, MSG_A[0], 404, "not_found"),
        (U_OUTSIDER, ORG_A, ACCT_A, MSG_A[0], 404, "not_found"),
        (U_OWNER_A, ORG_A, ACCT_A, MSG_B, 404, "not_found"),
        (U_OWNER_A, ORG_A, ACCT_A, MSG_A_DELETED, 404, "not_found"),
    ] {
        let r = unsubscribe(&app, user, org, account, message).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (status, code),
            "{user} {account} {message}"
        );
    }
    assert!(fetch.posts().is_empty());
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'mail.unsubscribe'")
            .await,
        0,
        "refused before authorization passed: nothing to audit"
    );

    // A list endpoint failure is retryable and audited as failed.
    *fetch.0.post_result.lock().unwrap() = Some(FetchError::Failed);
    let r = unsubscribe(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0]).await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
    assert_eq!(unsubscribe_audits(&f, "failed").await, 1);
    // A target the egress guard refuses is not offered.
    *fetch.0.post_result.lock().unwrap() = Some(FetchError::Refused);
    let r = unsubscribe(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0]).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
    // Two per user per window: the third is rate-limited before anything is fetched.
    *fetch.0.post_result.lock().unwrap() = None;
    let r = unsubscribe(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0]).await;
    assert_eq!((r.status, r.code().as_str()), (429, "rate_limited"));
    assert!(!r.header("retry-after").is_empty());
    assert_eq!(fetch.posts().len(), 2);

    // B's own message, in B's tenant, works for B.
    let r = unsubscribe(&app, U_OWNER_B, ORG_B, ACCT_B, MSG_B).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
}

/// P14.11: an unsubscribe an agent makes is audited as the agent grant — allowed and refused alike — never as the
/// member it acts for; the member's own stays theirs.
#[tokio::test(flavor = "multi_thread")]
async fn an_agents_unsubscribe_is_audited_as_the_agent() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = mail();
    let fetch = Recorder::default();
    let app = app(&f, &mail, &fetch, limits(), &["mx.provider.test"]);
    let r = send(
        &app,
        wire::create_agent_grant_request(
            "g-1",
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: "Newsletter agent — Bülten".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: vec!["mail:modify".to_owned()],
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        U_OWNER_A,
    )
    .await;
    assert!(
        (200..300).contains(&r.status),
        "{}",
        String::from_utf8_lossy(&r.body)
    );
    let issued = wire::create_agent_grant_decode(&wire::Response {
        status: r.status,
        headers: &[],
        body: &r.body,
    })
    .expect("grant");
    let grant = issued.grant.grant_id.as_str();
    let as_agent = |message: &'static str| {
        send_bearer(
            &app,
            wire::unsubscribe_message_request(ACCT_A, message, "key-a", None, Some(ORG_A)),
            &issued.token,
        )
    };

    let r = as_agent(MSG_A[0]).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    // The unsigned list mail is not offered: refused, and audited as denied — by the agent.
    let r = as_agent(MSG_A[1]).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
    let r = unsubscribe(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[2]).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));

    let audited = |outcome: &str, actor_type: &str, actor_id: &str, message: &str| {
        format!(
            "SELECT count(*) FROM audit_events WHERE action = 'mail.unsubscribe' AND outcome = '{outcome}'
                AND actor_type = '{actor_type}' AND actor_id = '{actor_id}' AND target_ref = 'message:{message}'"
        )
    };
    assert_eq!(
        f.count(&audited("succeeded", "agent", grant, MSG_A[0]))
            .await,
        1
    );
    assert_eq!(
        f.count(&audited("denied", "agent", grant, MSG_A[1])).await,
        1
    );
    assert_eq!(
        f.count(&audited("succeeded", "user", U_OWNER_A, MSG_A[2]))
            .await,
        1
    );
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'mail.unsubscribe'")
            .await,
        3
    );

    // A member's own audit trail still shows what their own agent did (it acted for them); another member's
    // trail does not.
    let r = send(
        &app,
        wire::create_agent_grant_request(
            "g-2",
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: "Team agent — Ekip".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: vec!["mail:modify".to_owned()],
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        U_TEAM_A,
    )
    .await;
    assert!(
        (200..300).contains(&r.status),
        "{}",
        String::from_utf8_lossy(&r.body)
    );
    let team = wire::create_agent_grant_decode(&wire::Response {
        status: r.status,
        headers: &[],
        body: &r.body,
    })
    .expect("grant");
    let r = send_bearer(
        &app,
        wire::unsubscribe_message_request(ACCT_A, MSG_A[2], "key-t", None, Some(ORG_A)),
        &team.token,
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let trail = |user: &'static str| {
        let app = app.clone();
        async move {
            let r = send(
                &app,
                wire::list_audit_events_request(None, Some(200), None, Some(ORG_A)),
                user,
            )
            .await;
            assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
            wire::list_audit_events_decode(&wire::Response {
                status: r.status,
                headers: &[],
                body: &r.body,
            })
            .expect("audit")
            .events
            .into_iter()
            .filter(|e| e.action == "mail.unsubscribe")
            .map(|e| (e.actor_type, e.actor_id.unwrap_or_default()))
            .collect::<Vec<_>>()
        }
    };
    assert_eq!(
        trail(U_TEAM_A).await,
        vec![(wire::AuditActorType::Agent, team.grant.grant_id.clone())]
    );
    assert_eq!(trail(U_READER_A).await, vec![]);
}
