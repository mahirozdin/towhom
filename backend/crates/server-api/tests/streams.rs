// SPDX-License-Identifier: AGPL-3.0-only
//! P8.15 acceptance: body and attachment stream endpoints over the shared service layer, against PostgreSQL and a
//! fake mail provider behind the seeded accounts.
//!
//! Expected behaviour comes from blueprint §8.6 / docs/architecture/sync.md#attachments ("attachments stream
//! provider → backend → client through short-lived, scope-bound URLs; sanitized filenames; declared vs sniffed MIME
//! check; size limits; no auto-open of executables") and contracts/openapi.yaml, not from the implementation:
//!
//! * a member with a live grant on the account gets a grant for a live message's body or one attachment part; its
//!   `url` opens exactly that stream for exactly that caller; the body is sanitized (no script, remote images inert),
//!   the attachment byte-identical with a download-only disposition, `nosniff`, `no-store` and a sandbox CSP;
//! * a grant used by another user (even a granted one), on another message, account, target or part, after its
//!   expiry, altered, or missing is 404 `not_found`, like an unknown message; another tenant cannot get a grant for
//!   A's message nor use its own grant on A's paths (cross-tenant negatives);
//! * an executable or a type that disagrees with its bytes is served as `application/octet-stream`;
//! * a message whose stored size is over the limit is 413 `too_large` before anything is fetched; an attachment over
//!   the attachment limit is 413 too; a provider failure is 503 `provider_unavailable` (retryable); an unknown part
//!   is 404; a malformed target is 400.
//! * P14.20 `GET …/messages/{id}/attachments` lists every attachment part by descriptor (section number, sanitized
//!   name, declared type, decoded size, inline) and nothing else; another tenant, an ungranted member, an unknown
//!   message are 404.
//!
//! * P21.12 the body carries the top-level header fields in order, unfolded, at most 200 of at most 8 KiB and 64 KiB in
//!   all, longer input cut and marked; `target=raw` opens the message byte for byte as a download, by its own grant and
//!   under the same size limit; nothing of either is stored (I-06).
//!
//! * P21 review r1: the source holds the body and every attachment, so an agent opens it only with `mail:raw`,
//!   `mail:body` and `mail:attachments`; else 403 `scope_required` for the grant and for the stream (I-11).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Request};
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;
use service::streams::StreamLimits;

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

    fn decode<T>(&self, f: fn(&wire::Response<'_>) -> Result<T, wire::ClientError>) -> T {
        let headers: Vec<(String, String)> = self
            .headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_owned()))
            .collect();
        f(&wire::Response {
            status: self.status,
            headers: &headers,
            body: &self.body,
        })
        .unwrap_or_else(|e| panic!("decode: {e}"))
    }
}

async fn get(app: &Router, path: &str, org: Option<&str>, user: Option<&str>) -> Reply {
    let mut b = Request::builder().method("GET").uri(path);
    if let Some(o) = org {
        b = b.header(wire::headers::ORGANIZATION_ID, o);
    }
    if let Some(u) = user {
        b = b.header("authorization", format!("Bearer {}", token(u)));
    }
    let res = tower::ServiceExt::oneshot(app.clone(), b.body(Body::empty()).expect("request"))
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

const PDF: &[u8] = b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n";
/// A Windows executable (MZ header) declared as a PDF.
const EXE: &[u8] =
    b"MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00\xff\xffThis program cannot be run in DOS mode";

fn b64(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// HTML body with a script and a remote image, an inline image, a PDF (part 3) and an executable disguised as a
/// PDF (part 4), Turkish text.
fn message() -> Vec<u8> {
    let png: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
    format!(
        "From: a@example.test\r\nTo: b@example.test\r\nSubject: =?UTF-8?Q?=C3=87izelge?=\r\nMIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"b\"\r\n\r\n\
--b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n\
<p>Merhaba Ay\u{15f}e</p><script>alert(1)</script><img src=\"https://tracker.example/p.gif\"><img src=\"cid:logo@x\">\r\n\
--b\r\nContent-Type: image/png\r\nContent-Disposition: inline\r\nContent-ID: <logo@x>\r\n\
Content-Transfer-Encoding: base64\r\n\r\n{}\r\n\
--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"../\u{c7}izelge.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\r\n{}\r\n\
--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"fatura.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\r\n{}\r\n\
--b--\r\n",
        b64(png),
        b64(PDF),
        b64(EXE),
    )
    .into_bytes()
}

async fn grant(
    app: &Router,
    user: &str,
    org: &str,
    account: &str,
    message: &str,
    part: Option<&str>,
) -> Reply {
    let target = if part.is_some() { "attachment" } else { "body" };
    send(
        app,
        wire::get_stream_grant_request(account, message, target, part, None, Some(org)),
        user,
    )
    .await
}

async fn grant_url(
    app: &Router,
    user: &str,
    org: &str,
    account: &str,
    message: &str,
    part: Option<&str>,
) -> wire::StreamGrant {
    let r = grant(app, user, org, account, message, part).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    r.decode(wire::get_stream_grant_decode)
}

fn app_with(f: &ApiFixture, mail: &FakeMail, limits: impl FnOnce(&mut StreamLimits)) -> Router {
    let mut l = StreamLimits::default();
    limits(&mut l);
    router(
        f.service.clone().with_streams(mail.streams(l)),
        InstanceConfig::default(),
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn grants_open_exactly_their_stream_for_their_caller() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", message());
    mail.deliver(ORG_A, ACCT_A, "M1", message());
    mail.deliver(ORG_B, ACCT_B, "B1", message());
    let app = app_with(&f, &mail, |_| {});

    // Body: sanitized HTML; the inline image listed by descriptor; no-store.
    let g = grant_url(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], None).await;
    assert!(g.url.starts_with(&format!(
        "/v1/accounts/{ACCT_A}/messages/{}/body?grant=",
        MSG_A[0]
    )));
    assert!(
        g.expires_at.ends_with('Z') && g.expires_at.len() == 24,
        "{}",
        g.expires_at
    );
    let r = get(&app, &g.url, Some(ORG_A), Some(U_OWNER_A)).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    assert_eq!(r.header("cache-control"), "no-store");
    let body = r.decode(wire::get_message_body_decode);
    assert_eq!(body.kind, wire::BodyKind::Html);
    assert!(body.content.contains("Merhaba Ayşe"), "{}", body.content);
    assert!(!body.content.contains("<script") && !body.content.contains("alert(1)"));
    assert!(!body.content.contains("https://tracker.example"));
    assert!(body.remote_images >= 1);
    assert_eq!(body.inline.len(), 1);
    assert_eq!(body.inline[0].content_id, "logo@x");
    assert_eq!(body.inline[0].content_type, "image/png");

    // Attachment 3: byte-identical PDF, sanitized name, download-only headers.
    let g = grant_url(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], Some("3")).await;
    let r = get(&app, &g.url, Some(ORG_A), Some(U_OWNER_A)).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    assert_eq!(r.decode(wire::get_attachment_decode), PDF);
    assert_eq!(r.header("content-type"), "application/pdf");
    assert_eq!(r.header("content-length"), PDF.len().to_string());
    let disposition = r.header("content-disposition");
    assert!(
        disposition.starts_with("attachment; filename=\""),
        "{disposition}"
    );
    assert!(!disposition.contains(".."), "{disposition}");
    assert!(
        disposition.contains("filename*=UTF-8''%C3%87izelge.pdf"),
        "{disposition}"
    );
    assert_eq!(r.header("x-content-type-options"), "nosniff");
    assert_eq!(r.header("cache-control"), "no-store");
    assert_eq!(
        r.header("content-security-policy"),
        "default-src 'none'; sandbox"
    );
    assert_eq!(r.header("referrer-policy"), "no-referrer");

    // Attachment 4: an executable declared as a PDF is never served under its declared type.
    let g4 = grant_url(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], Some("4")).await;
    let r = get(&app, &g4.url, Some(ORG_A), Some(U_OWNER_A)).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.header("content-type"), "application/octet-stream");
    assert_eq!(r.body, EXE);

    // A read-only grantee and a team grantee get their own grants too.
    for user in [U_READER_A, U_TEAM_A] {
        let own = grant_url(&app, user, ORG_A, ACCT_A, MSG_A[0], Some("3")).await;
        let r = get(&app, &own.url, Some(ORG_A), Some(user)).await;
        assert_eq!(r.status, 200, "{user}");
        // ... but nobody can use another caller's grant, granted or not.
        let r = get(&app, &g.url, Some(ORG_A), Some(user)).await;
        assert_eq!((r.status, r.code().as_str()), (404, "not_found"), "{user}");
    }

    // The same grant on another message, part, target or account path; altered; missing: all 404.
    let token = g.grant.clone();
    let mut altered = token.clone().into_bytes();
    let last = altered.len() - 2;
    altered[last] = if altered[last] == b'A' { b'B' } else { b'A' };
    let altered = String::from_utf8(altered).expect("ascii");
    let base_a = format!("/v1/accounts/{ACCT_A}/messages");
    for path in [
        format!("{base_a}/{}/attachments/3?grant={token}", MSG_A[1]),
        format!("{base_a}/{}/attachments/4?grant={token}", MSG_A[0]),
        format!("{base_a}/{}/attachments/3.1?grant={token}", MSG_A[0]),
        format!("{base_a}/{}/body?grant={token}", MSG_A[0]),
        format!(
            "/v1/accounts/{ACCT_A2}/messages/{}/attachments/3?grant={token}",
            MSG_A[0]
        ),
        format!("{base_a}/{}/attachments/3?grant={altered}", MSG_A[0]),
        format!("{base_a}/{}/attachments/3?grant=", MSG_A[0]),
        format!("{base_a}/{}/attachments/3", MSG_A[0]),
        format!("{base_a}/{}/attachments/..%2F3?grant={token}", MSG_A[0]),
    ] {
        let r = get(&app, &path, Some(ORG_A), Some(U_OWNER_A)).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{path}: {}",
            String::from_utf8_lossy(&r.body)
        );
    }
    // Without a bearer token the grant alone opens nothing.
    let r = get(&app, &g.url, Some(ORG_A), None).await;
    assert_eq!((r.status, r.code().as_str()), (401, "unauthorized"));

    // Cross-tenant: B cannot get a grant for A's message, and B's own grant opens nothing on A's paths, nor
    // for A's users on B's paths.
    let r = grant(&app, U_OWNER_B, ORG_B, ACCT_A, MSG_A[0], None).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    let r = grant(&app, U_OWNER_B, ORG_A, ACCT_A, MSG_A[0], None).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    // A's message under B's account path, and B's message under A's account path.
    let r = grant(&app, U_OWNER_B, ORG_B, ACCT_B, MSG_A[0], None).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    let r = grant(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_B, None).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    let gb = grant_url(&app, U_OWNER_B, ORG_B, ACCT_B, MSG_B, Some("3")).await;
    let r = get(&app, &gb.url, Some(ORG_B), Some(U_OWNER_B)).await;
    assert_eq!(r.status, 200);
    for (user, org) in [(U_OWNER_A, ORG_A), (U_OWNER_A, ORG_B), (U_READER_A, ORG_B)] {
        let r = get(&app, &gb.url, Some(org), Some(user)).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{user} in {org}"
        );
    }
    // An ungranted member, a deleted message and an unknown message get no grant.
    let r = grant(&app, U_NOGRANT_A, ORG_A, ACCT_A, MSG_A[0], None).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    let r = grant(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A_DELETED, None).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));

    // Malformed targets are 400 before anything else.
    for q in [
        "target=attachment&part_id=..%2F2",
        "target=attachment",
        "target=body&part_id=2",
        "target=mime",
        "target=raw&part_id=2",
        "",
    ] {
        let path = format!("{base_a}/{}/stream-grant?{q}", MSG_A[0]);
        let r = get(&app, &path, Some(ORG_A), Some(U_OWNER_A)).await;
        assert_eq!((r.status, r.code().as_str()), (400, "bad_request"), "{q}");
    }

    // An unknown part of a real message is 404.
    let g9 = grant_url(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], Some("9")).await;
    let r = get(&app, &g9.url, Some(ORG_A), Some(U_OWNER_A)).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
}

#[tokio::test(flavor = "multi_thread")]
async fn limits_expiry_and_provider_failures() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", message());

    // MSG_A[1] is stored with size 2000: over a 1500-byte limit it is refused before any fetch (the provider does not
    // even hold it, so a fetch would have answered 404).
    let small = app_with(&f, &mail, |l| l.max_message_bytes = 1500);
    let g = grant_url(&small, U_OWNER_A, ORG_A, ACCT_A, MSG_A[1], None).await;
    let r = get(&small, &g.url, Some(ORG_A), Some(U_OWNER_A)).await;
    assert_eq!((r.status, r.code().as_str()), (413, "too_large"));
    let err = wire::get_message_body_decode(&wire::Response {
        status: r.status,
        headers: &[],
        body: &r.body,
    })
    .expect_err("413");
    assert!(
        matches!(err, wire::ClientError::Api { status: 413, .. }),
        "{err}"
    );

    // An attachment over the attachment limit is 413; the body of the same message still opens.
    let tiny = app_with(&f, &mail, |l| l.max_attachment_bytes = 8);
    let g = grant_url(&tiny, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], Some("3")).await;
    let r = get(&tiny, &g.url, Some(ORG_A), Some(U_OWNER_A)).await;
    assert_eq!((r.status, r.code().as_str()), (413, "too_large"));
    let g = grant_url(&tiny, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], None).await;
    assert_eq!(
        get(&tiny, &g.url, Some(ORG_A), Some(U_OWNER_A))
            .await
            .status,
        200
    );

    // A provider failure is a retryable 503.
    let app = app_with(&f, &mail, |_| {});
    let g = grant_url(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], None).await;
    mail.fail_next_fetch(ORG_A, ACCT_A);
    let r = get(&app, &g.url, Some(ORG_A), Some(U_OWNER_A)).await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
    let retryable =
        serde_json::from_slice::<serde_json::Value>(&r.body).expect("json")["error"]["retryable"]
            .as_bool();
    assert_eq!(retryable, Some(true));
    // The grant is still good for its lifetime: the retry succeeds.
    assert_eq!(
        get(&app, &g.url, Some(ORG_A), Some(U_OWNER_A)).await.status,
        200
    );

    // A revoked account grant closes an issued stream grant too.
    let reader = grant_url(&app, U_READER_A, ORG_A, ACCT_A, MSG_A[0], None).await;
    f.exec("UPDATE mailbox_grants SET revoked_at = now() WHERE id = '01900000-0000-7000-8000-00000006a003'")
        .await;
    let r = get(&app, &reader.url, Some(ORG_A), Some(U_READER_A)).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));

    // Without a stream configuration the endpoints are 503.
    let bare = router(f.service.clone(), InstanceConfig::default());
    let r = grant(&bare, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], None).await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
}

#[tokio::test(flavor = "multi_thread")]
async fn grants_expire() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", message());
    let app = router(
        f.service
            .clone()
            .with_streams(mail.streams_with_ttl_ms(Default::default(), 50)),
        InstanceConfig::default(),
    );
    let g = grant_url(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], None).await;
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    let r = get(&app, &g.url, Some(ORG_A), Some(U_OWNER_A)).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
}

/// P14.20: `listAttachments`.
#[tokio::test(flavor = "multi_thread")]
async fn attachment_descriptors_are_listed_for_granted_callers_only() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", message());
    let app = app_with(&f, &mail, |_| {});
    let r = send(
        &app,
        wire::list_attachments_request(ACCT_A, MSG_A[0], None, Some(ORG_A)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let list = r.decode(wire::list_attachments_decode);
    let got: Vec<(&str, Option<&str>, &str, i64, bool)> = list
        .attachments
        .iter()
        .map(|a| {
            (
                a.part_id.as_str(),
                a.filename.as_deref(),
                a.content_type.as_str(),
                a.size,
                a.inline,
            )
        })
        .collect();
    let png_len = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR".len() as i64;
    assert_eq!(
        got,
        [
            ("2", None, "image/png", png_len, true),
            (
                "3",
                Some("Çizelge.pdf"),
                "application/pdf",
                PDF.len() as i64,
                false
            ),
            (
                "4",
                Some("fatura.pdf"),
                "application/pdf",
                EXE.len() as i64,
                false
            ),
        ]
    );
    // The descriptors only: no content, nothing stored.
    let body = String::from_utf8_lossy(&r.body);
    assert!(
        !body.contains("PDF-1.4") && !body.contains("Merhaba"),
        "{body}"
    );

    // Denied: another tenant, an ungranted member, an unknown message, A's message under B's organization.
    for (user, org, account, message) in [
        (U_OWNER_B, ORG_B, ACCT_A, MSG_A[0]),
        (U_OWNER_B, ORG_A, ACCT_A, MSG_A[0]),
        (U_NOGRANT_A, ORG_A, ACCT_A, MSG_A[0]),
        (
            U_OWNER_A,
            ORG_A,
            ACCT_A,
            "01900000-0000-7000-8000-00000004afff",
        ),
        (U_OWNER_A, ORG_A, ACCT_A, MSG_B),
    ] {
        let r = send(
            &app,
            wire::list_attachments_request(account, message, None, Some(org)),
            user,
        )
        .await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{user} {message}"
        );
    }
}

async fn raw_grant(app: &Router, user: &str, org: &str, account: &str, message: &str) -> Reply {
    send(
        app,
        wire::get_stream_grant_request(account, message, "raw", None, None, Some(org)),
        user,
    )
    .await
}

fn header_list(body: &wire::MessageBodyContent) -> Vec<(&str, &str)> {
    let fields = body.headers.as_deref().unwrap_or_default();
    fields
        .iter()
        .map(|h| (h.name.as_str(), h.value.as_str()))
        .collect()
}

async fn body_of(app: &Router, message: &str) -> wire::MessageBodyContent {
    let g = grant_url(app, U_OWNER_A, ORG_A, ACCT_A, message, None).await;
    let r = get(app, &g.url, Some(ORG_A), Some(U_OWNER_A)).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    r.decode(wire::get_message_body_decode)
}

/// P21.12: the header fields of the body answer.
#[tokio::test(flavor = "multi_thread")]
async fn the_body_carries_its_header_fields_in_order_and_bounded() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    let html = b"Received: from a (canaryhop)\r\n\tby b;\r\n  Fri, 25 Dec 2026\r\nAuthentication-Results: mx.example; dkim=pass\r\n\
        From: a@example.test\r\nX-Odd: <img src=x onerror=alert(1)>\r\nno colon here\r\nX-Empty:\r\nReceived: second\r\n\
        Content-Type: text/html\r\n\r\n<p>x</p>\r\nX-Not: a header\r\n";
    mail.deliver(ORG_A, ACCT_A, "M0", html.to_vec());
    // 300 fields; the first is over the limit of one field
    let mut many = format!("X-Long: {}\r\n", "\u{11f}".repeat(5000)).into_bytes();
    for i in 0..299 {
        many.extend_from_slice(format!("X-{i}: v\r\n").as_bytes());
    }
    many.extend_from_slice(b"\r\nplain");
    mail.deliver(ORG_A, ACCT_A, "M1", many);
    let mut heavy = Vec::new();
    for i in 0..20 {
        heavy.extend_from_slice(format!("X-{i}: {}\r\n", "a".repeat(8000)).as_bytes());
    }
    heavy.extend_from_slice(b"\r\nplain");
    mail.deliver(ORG_A, ACCT_A, "M2", heavy);
    let app = app_with(&f, &mail, |_| {});

    let body = body_of(&app, MSG_A[0]).await;
    assert_eq!(
        header_list(&body),
        [
            ("Received", "from a (canaryhop)\tby b;  Fri, 25 Dec 2026"),
            ("Authentication-Results", "mx.example; dkim=pass"),
            ("From", "a@example.test"),
            ("X-Odd", "<img src=x onerror=alert(1)>"),
            ("X-Empty", ""),
            ("Received", "second"),
            ("Content-Type", "text/html"),
        ]
    );
    assert_eq!(body.headers_truncated, Some(false));

    let body = body_of(&app, MSG_A[1]).await;
    let list = header_list(&body);
    assert_eq!(list.len(), 200);
    assert_eq!(list[0].1, "\u{11f}".repeat(4096)); // 8 KiB, never half a character
    assert_eq!(list[1], ("X-0", "v"));
    assert_eq!(body.headers_truncated, Some(true));

    let body = body_of(&app, MSG_A[2]).await;
    let list = header_list(&body);
    let total: usize = list.iter().map(|(n, v)| n.len() + v.len()).sum();
    assert!(total <= 64 * 1024 && total > 60 * 1024, "{total}");
    assert_eq!(list[7].1.len(), 8000);
    assert_eq!(body.headers_truncated, Some(true));

    let hits = f.canary_hits(&["canaryhop", "onerror=alert"]).await;
    assert!(hits.is_empty(), "{hits:?}");
}

/// P21.12: the message source.
#[tokio::test(flavor = "multi_thread")]
async fn the_source_needs_its_own_grant_and_honours_the_limit() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", message());
    let app = app_with(&f, &mail, |_| {});
    let r = raw_grant(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0]).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let g = r.decode(wire::get_stream_grant_decode);
    let base = format!("/v1/accounts/{ACCT_A}/messages/{}", MSG_A[0]);
    assert!(
        g.url.starts_with(&format!("{base}/source?grant=")),
        "{}",
        g.url
    );
    let r = get(&app, &g.url, Some(ORG_A), Some(U_OWNER_A)).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.decode(wire::get_message_source_decode), message());
    for (name, value) in [
        ("content-type", "application/octet-stream"),
        (
            "content-disposition",
            "attachment; filename=\"message.eml\"; filename*=UTF-8''message.eml",
        ),
        ("x-content-type-options", "nosniff"),
        ("cache-control", "no-store"),
        ("content-security-policy", "default-src 'none'; sandbox"),
        ("referrer-policy", "no-referrer"),
    ] {
        assert_eq!(r.header(name), value, "{name}");
    }

    // A body or attachment grant does not open it, nor does its grant open the body; nor another caller or tenant.
    let body = grant_url(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], None).await;
    let part = grant_url(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0], Some("3")).await;
    for (path, user, org) in [
        (
            format!("{base}/source?grant={}", body.grant),
            U_OWNER_A,
            ORG_A,
        ),
        (
            format!("{base}/source?grant={}", part.grant),
            U_OWNER_A,
            ORG_A,
        ),
        (format!("{base}/source"), U_OWNER_A, ORG_A),
        (format!("{base}/body?grant={}", g.grant), U_OWNER_A, ORG_A),
        (g.url.clone(), U_READER_A, ORG_A),
        (g.url.clone(), U_OWNER_B, ORG_B),
        (g.url.clone(), U_OWNER_B, ORG_A),
    ] {
        let r = get(&app, &path, Some(org), Some(user)).await;
        assert_eq!((r.status, r.code().as_str()), (404, "not_found"), "{path}");
    }
    for (user, org, account, message) in [
        (U_OWNER_B, ORG_B, ACCT_A, MSG_A[0]),
        (U_NOGRANT_A, ORG_A, ACCT_A, MSG_A[0]),
        (U_OWNER_A, ORG_A, ACCT_A, MSG_B),
    ] {
        let r = raw_grant(&app, user, org, account, message).await;
        assert_eq!((r.status, r.code().as_str()), (404, "not_found"), "{user}");
    }

    // The stored size (2000) is over the limit: refused before the provider is asked.
    let small = app_with(&f, &mail, |l| l.max_message_bytes = 1500);
    let g = raw_grant(&small, U_OWNER_A, ORG_A, ACCT_A, MSG_A[1])
        .await
        .decode(wire::get_stream_grant_decode);
    let r = get(&small, &g.url, Some(ORG_A), Some(U_OWNER_A)).await;
    assert_eq!((r.status, r.code().as_str()), (413, "too_large"));
    let hits = f.canary_hits(&["boundary=", "Merhaba Ay"]).await;
    assert!(hits.is_empty(), "{hits:?}");
}

/// Issues a REST agent grant of U_OWNER_A on ACCT_A with `scopes`; returns its token.
async fn agent(app: &Router, key: &str, scopes: &[&str]) -> String {
    let r = send(
        app,
        wire::create_agent_grant_request(
            key,
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: format!("Source agent {key}"),
                audience: wire::AgentAudience::Rest,
                scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        U_OWNER_A,
    )
    .await;
    r.decode(wire::create_agent_grant_decode).token
}

/// P21 review r1 (I-11): one scope never stands in for another, so the source needs the scope of all it holds.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_opens_the_source_only_with_every_scope_it_holds() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", message());
    let app = app_with(&f, &mail, |_| {});
    let grant = |target: &'static str| {
        wire::get_stream_grant_request(ACCT_A, MSG_A[0], target, None, None, Some(ORG_A))
    };
    // The member's own grant: an agent acts for that member, so it matches the agent's stream request too.
    let own = raw_grant(&app, U_OWNER_A, ORG_A, ACCT_A, MSG_A[0])
        .await
        .decode(wire::get_stream_grant_decode);
    let source =
        || wire::get_message_source_request(ACCT_A, MSG_A[0], &own.grant, None, Some(ORG_A));

    for (key, scopes) in [
        ("g-body", &["mail:body"][..]),
        ("g-raw", &["mail:raw"]),
        ("g-body-raw", &["mail:body", "mail:raw"]),
        ("g-body-att", &["mail:body", "mail:attachments"]),
        ("g-raw-att", &["mail:raw", "mail:attachments"]),
    ] {
        let token = agent(&app, key, scopes).await;
        for req in [grant("raw"), source()] {
            let r = send_bearer(&app, req, &token).await;
            assert_eq!(
                (r.status, r.code().as_str()),
                (403, "scope_required"),
                "{scopes:?}"
            );
        }
        // Its body grant is as before.
        let body = send_bearer(&app, grant("body"), &token).await.status;
        let want = if scopes.contains(&"mail:body") {
            200
        } else {
            403
        };
        assert_eq!(body, want, "{scopes:?}");
    }

    let all = agent(
        &app,
        "g-all",
        &["mail:body", "mail:raw", "mail:attachments"],
    )
    .await;
    let g = send_bearer(&app, grant("raw"), &all)
        .await
        .decode(wire::get_stream_grant_decode);
    let req = wire::get_message_source_request(ACCT_A, MSG_A[0], &g.grant, None, Some(ORG_A));
    let r = send_bearer(&app, req, &all).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.decode(wire::get_message_source_decode), message());
}
