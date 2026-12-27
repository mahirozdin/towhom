// SPDX-License-Identifier: AGPL-3.0-only
//! P16.22 acceptance: `POST /v1/accounts/{account_id}/envelopes`, the production source of the message list's
//! sender, subject, snippet and attachment metadata (ADR-0028), against PostgreSQL and a fake mail provider behind
//! the seeded accounts.
//!
//! Expected behaviour comes from ADR-0028, docs/api/rest.md and contracts/openapi.yaml — not from the
//! implementation:
//!
//! * a member with a live grant (owner, read-only or team grantee) gets, for each named live message, the decoded
//!   subject, `Date`, From / To / Cc / Reply-To (RFC 2047 names decoded, Turkish characters intact), a snippet of
//!   the author's own text (no quoted history, no signature, whitespace collapsed, ≤ 200 characters) and the
//!   attachment descriptors;
//! * a message whose stored size is over 4 MiB is read as a header block only: headers, but no snippet and no
//!   attachments (not known);
//! * unknown, deleted and foreign message IDs are `missing`, never an error that reveals them; an ungranted user,
//!   another tenant or an unknown account is 404;
//! * no IDs, more than 50 or a duplicate, a malformed ID and a missing Idempotency-Key are 400; a provider failure
//!   is a retryable 503;
//! * an agent needs `mail:body`;
//! * nothing of the mail is stored (canary scan);
//! * `parts` (P20.08, ADR-0032): `headers` answers addresses, subject and date of all messages from one bulk provider
//!   call, without snippet and attachments; `preview` answers the full envelope, like a request without the field; any
//!   other value is 400. Every rule above holds for both steps.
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
use service::streams::StreamLimits;

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or(serde_json::Value::Null)
    }

    fn code(&self) -> String {
        self.json()["error"]["code"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    }

    fn list(&self) -> wire::EnvelopeList {
        assert_eq!(self.status, 200, "{}", String::from_utf8_lossy(&self.body));
        wire::get_message_envelopes_decode(&wire::Response {
            status: self.status,
            headers: &[],
            body: &self.body,
        })
        .expect("envelopes")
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

fn ids(ids: &[&str]) -> wire::EnvelopeRequest {
    wire::EnvelopeRequest {
        message_ids: ids.iter().map(|s| (*s).to_owned()).collect(),
        parts: None,
    }
}

/// The request for one step of the envelopes (P20.08).
fn step(messages: &[&str], parts: wire::EnvelopeParts) -> wire::EnvelopeRequest {
    wire::EnvelopeRequest {
        parts: Some(parts),
        ..ids(messages)
    }
}

async fn envelopes(
    app: &Router,
    user: &str,
    org: &str,
    account: &str,
    req: &wire::EnvelopeRequest,
) -> Reply {
    call(
        app,
        wire::get_message_envelopes_request(account, "k-env", None, Some(org), req),
        &token(user),
    )
    .await
}

const BODY_CANARY: &str = "Canary-Zarf-5d1e";
const QUOTE_CANARY: &str = "Canary-Alinti-e7a0";
const SIGNATURE_CANARY: &str = "Canary-Imza-0b93";
const FILE_CANARY: &str = "Canary-Dosya-44c2";

/// A reply with a Turkish encoded-word sender, Cc, Reply-To, quoted history, a signature and one attachment.
fn reply() -> Vec<u8> {
    format!(
        "From: =?UTF-8?Q?Ay=C5=9Fe_Y=C4=B1lmaz?= <ayse@example.test>\r\n\
To: Bora <bora@example.test>\r\nCc: cem@example.test\r\nReply-To: finans@example.test\r\n\
Subject: =?UTF-8?Q?Re:_Yenileme_=C3=B6zeti?=\r\nDate: Thu, 10 Dec 2026 10:00:00 +0300\r\n\
Message-ID: <r1@example.test>\r\nMIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"b1\"\r\n\r\n\
--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n\
L\u{fc}tfen   yenilemeyi\r\n  cuma g\u{fc}n\u{fc}nden \u{f6}nce onaylay\u{131}n. {BODY_CANARY}\r\n\r\n\
-- \r\nAy\u{15f}e Y\u{131}lmaz {SIGNATURE_CANARY}\r\n\r\n\
On Thu, Dec 10, 2026 at 9:00 AM Bora <bora@example.test> wrote:\r\n\
> Yenileme teklifi ekte. {QUOTE_CANARY}\r\n\
--b1\r\nContent-Type: application/pdf; name=\"teklif-{FILE_CANARY}.pdf\"\r\n\
Content-Disposition: attachment; filename=\"teklif-{FILE_CANARY}.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n--b1--\r\n"
    )
    .into_bytes()
}

/// A plain message whose text runs well past the snippet length.
fn long() -> Vec<u8> {
    let text = "Kısa olmayan bir metin. ".repeat(40);
    format!(
        "From: Deniz <deniz@example.test>\r\nTo: bora@example.test\r\nSubject: Uzun\r\n\
MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{text}\r\n"
    )
    .into_bytes()
}

fn app_with(f: &ApiFixture, mail: &FakeMail) -> Router {
    router(
        f.service
            .clone()
            .with_streams(mail.streams(StreamLimits::default())),
        InstanceConfig::default(),
    )
}

fn names(p: &[wire::ContextParticipant]) -> Vec<(String, String)> {
    p.iter()
        .map(|p| (p.name.clone(), p.address.clone()))
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn grantees_get_headers_snippet_and_attachments() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    mail.deliver(ORG_A, ACCT_A, "M1", long());
    let app = app_with(&f, &mail);

    let list = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &ids(&[MSG_A[0], MSG_A[1]]))
        .await
        .list();
    assert!(list.missing.is_empty(), "{:?}", list.missing);
    assert_eq!(list.envelopes.len(), 2);
    let e = list
        .envelopes
        .iter()
        .find(|e| e.message_id == MSG_A[0])
        .expect("M0");
    assert_eq!(e.subject.as_deref(), Some("Re: Yenileme özeti"));
    assert_eq!(e.sent_at.as_deref(), Some("2026-12-10T07:00:00.000Z"));
    assert_eq!(
        names(&e.from),
        vec![("Ayşe Yılmaz".to_owned(), "ayse@example.test".to_owned())]
    );
    assert_eq!(
        names(&e.to),
        vec![("Bora".to_owned(), "bora@example.test".to_owned())]
    );
    assert_eq!(
        names(&e.cc),
        vec![(String::new(), "cem@example.test".to_owned())]
    );
    assert_eq!(
        names(&e.reply_to),
        vec![(String::new(), "finans@example.test".to_owned())]
    );
    assert!(e.bcc.is_empty() && e.sender.is_empty());
    // The author's own text, whitespace collapsed; no quote, no signature.
    assert_eq!(
        e.snippet.as_deref(),
        Some(format!("Lütfen yenilemeyi cuma gününden önce onaylayın. {BODY_CANARY}").as_str())
    );
    let parts = e.attachments.as_ref().expect("attachments known");
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0].part_id, "2");
    assert_eq!(parts[0].content_type, "application/pdf");
    assert_eq!(
        parts[0].filename.as_deref(),
        Some(format!("teklif-{FILE_CANARY}.pdf").as_str())
    );
    assert!(!parts[0].inline && parts[0].size > 0);

    // A long text is cut to at most 200 characters.
    let l = list
        .envelopes
        .iter()
        .find(|e| e.message_id == MSG_A[1])
        .expect("M1");
    let snippet = l.snippet.as_deref().expect("snippet");
    assert!(snippet.starts_with("Kısa olmayan bir metin."), "{snippet}");
    assert!(
        snippet.chars().count() <= 200,
        "{}",
        snippet.chars().count()
    );
    assert!(
        snippet.chars().count() >= 150,
        "{}",
        snippet.chars().count()
    );
    assert_eq!(l.attachments.as_deref(), Some(&[][..]));

    // Read-only and team grantees read the same.
    for user in [U_READER_A, U_TEAM_A] {
        let r = envelopes(&app, user, ORG_A, ACCT_A, &ids(&[MSG_A[0]])).await;
        assert_eq!(r.list().envelopes.len(), 1, "{user}");
    }

    // Nothing of the mail was stored anywhere.
    assert_eq!(
        f.canary_hits(&[BODY_CANARY, QUOTE_CANARY, SIGNATURE_CANARY, FILE_CANARY])
            .await,
        Vec::<String>::new()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_large_message_is_read_as_its_header_block() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M2", reply());
    // MSG_A[2] is seeded with size 3000; the stored size says it is over the envelope's full-fetch bound.
    f.exec(&format!(
        "UPDATE messages SET size = {} WHERE id = '{}'",
        5 * 1024 * 1024,
        MSG_A[2]
    ))
    .await;
    let app = app_with(&f, &mail);

    let list = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &ids(&[MSG_A[2]]))
        .await
        .list();
    let e = &list.envelopes[0];
    assert_eq!(e.subject.as_deref(), Some("Re: Yenileme özeti"));
    assert_eq!(e.from[0].address, "ayse@example.test");
    assert_eq!(e.snippet, None);
    assert_eq!(e.attachments, None);
    let bytes = body_of(&list);
    let body = String::from_utf8_lossy(&bytes);
    assert!(!body.contains(BODY_CANARY) && !body.contains(FILE_CANARY));
}

fn body_of(list: &wire::EnvelopeList) -> Vec<u8> {
    serde_json::to_vec(list).expect("json")
}

#[tokio::test(flavor = "multi_thread")]
async fn invisible_messages_are_missing_and_foreign_accounts_not_found() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    mail.deliver(ORG_B, ACCT_B, "B1", reply());
    let app = app_with(&f, &mail);

    // B's message, a deleted one and an unknown ID under A's account are missing, like a message the provider
    // no longer has (MSG_A[1] was never delivered).
    let unknown = "01900000-0000-7000-8000-0000000eeeee";
    let list = envelopes(
        &app,
        U_OWNER_A,
        ORG_A,
        ACCT_A,
        &ids(&[MSG_A[0], MSG_B, MSG_A_DELETED, unknown, MSG_A[1]]),
    )
    .await
    .list();
    assert_eq!(list.envelopes.len(), 1);
    assert_eq!(list.envelopes[0].message_id, MSG_A[0]);
    let mut missing = list.missing.clone();
    missing.sort();
    let mut want = vec![
        MSG_B.to_owned(),
        MSG_A_DELETED.to_owned(),
        unknown.to_owned(),
        MSG_A[1].to_owned(),
    ];
    want.sort();
    assert_eq!(missing, want);

    for (user, org, account) in [
        (U_NOGRANT_A, ORG_A, ACCT_A),
        (U_OWNER_B, ORG_B, ACCT_A),
        (U_OWNER_B, ORG_A, ACCT_A),
        (U_OWNER_A, ORG_A, ACCT_B),
        (U_OWNER_A, ORG_A, ACCT_UNKNOWN),
    ] {
        let r = envelopes(&app, user, org, account, &ids(&[MSG_A[0]])).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{user} {org} {account}"
        );
        assert!(!String::from_utf8_lossy(&r.body).contains(BODY_CANARY));
    }
    // B reads its own.
    let r = envelopes(&app, U_OWNER_B, ORG_B, ACCT_B, &ids(&[MSG_B])).await;
    assert_eq!(r.list().envelopes.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn malformed_requests_and_provider_failures() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    let app = app_with(&f, &mail);

    let many: Vec<String> = (0..51)
        .map(|i| format!("01900000-0000-7000-8000-0000000f{i:04x}"))
        .collect();
    let many: Vec<&str> = many.iter().map(String::as_str).collect();
    for req in [
        ids(&[]),
        ids(&many),
        ids(&[MSG_A[0], MSG_A[0]]),
        ids(&["not-an-id"]),
    ] {
        let r = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &req).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{:?}",
            req.message_ids.len()
        );
    }
    let mut req =
        wire::get_message_envelopes_request(ACCT_A, "k", None, Some(ORG_A), &ids(&[MSG_A[0]]));
    req.headers
        .retain(|(k, _)| *k != wire::headers::IDEMPOTENCY_KEY);
    let r = call(&app, req, &token(U_OWNER_A)).await;
    assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));

    // A provider failure is a retryable 503; the retry succeeds.
    mail.fail_next_fetch(ORG_A, ACCT_A);
    let r = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &ids(&[MSG_A[0]])).await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
    assert_eq!(r.json()["error"]["retryable"].as_bool(), Some(true));
    let r = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &ids(&[MSG_A[0]])).await;
    assert_eq!(r.list().envelopes.len(), 1);

    // Without configured streams nothing can be fetched.
    let bare = router(f.service.clone(), InstanceConfig::default());
    let r = envelopes(&bare, U_OWNER_A, ORG_A, ACCT_A, &ids(&[MSG_A[0]])).await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
}

/// P21.18: the `503` of a provider failure leaves one log line with the kind of the failure, and nothing of the mail.
#[tokio::test]
async fn a_provider_failure_behind_a_503_is_logged_once_with_its_kind() {
    use domain::error::ProviderErrorKind::{RateLimited, Transient};
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    let app = app_with(&f, &mail);
    for (parts, kind) in [
        (wire::EnvelopeParts::Headers, RateLimited),
        (wire::EnvelopeParts::Preview, RateLimited),
        (wire::EnvelopeParts::Preview, Transient),
    ] {
        if parts == wire::EnvelopeParts::Headers {
            mail.refuse_next_headers(ORG_A, ACCT_A, kind);
        } else {
            mail.refuse_next_fetch(ORG_A, ACCT_A, kind);
        }
        log::start_capture();
        let r = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &step(&[MSG_A[0]], parts)).await;
        let lines = log::finish_capture();
        assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
        assert_eq!(
            lines,
            [format!(
                r#"{{"level":"warn","event":"provider.unavailable","error_code":"{kind}"}}"#
            )]
        );
    }
    // P20.31: the adapter's own code says why.
    mail.lose_next_fetch(ORG_A, ACCT_A, "imap_connection_closed");
    log::start_capture();
    let one = step(&[MSG_A[0]], wire::EnvelopeParts::Preview);
    let r = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &one).await;
    assert_eq!(
        log::finish_capture(),
        [
            r#"{"level":"warn","event":"provider.unavailable","error_code":"imap_connection_closed"}"#
        ]
    );
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
    // An answer without a failure logs nothing.
    log::start_capture();
    let r = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &ids(&[MSG_A[0]])).await;
    assert_eq!(log::finish_capture(), Vec::<String>::new());
    assert_eq!(r.list().envelopes.len(), 1);
}

/// Issues a REST agent grant of U_OWNER_A on ACCT_A with `scopes`; returns its token.
async fn agent(app: &Router, key: &str, scopes: &[&str]) -> String {
    let r = call(
        app,
        wire::create_agent_grant_request(
            key,
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: format!("Envelope agent — Zarf {key}"),
                audience: wire::AgentAudience::Rest,
                scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        &token(U_OWNER_A),
    )
    .await;
    assert!(
        (200..300).contains(&r.status),
        "{}",
        String::from_utf8_lossy(&r.body)
    );
    wire::create_agent_grant_decode(&wire::Response {
        status: r.status,
        headers: &[],
        body: &r.body,
    })
    .expect("grant")
    .token
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_needs_the_body_scope() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    let app = app_with(&f, &mail);
    let req = || {
        wire::get_message_envelopes_request(ACCT_A, "k-agent", None, Some(ORG_A), &ids(&[MSG_A[0]]))
    };

    let meta = agent(&app, "g-meta", &["mail:metadata", "mail:attachments"]).await;
    let r = call(&app, req(), &meta).await;
    assert_eq!((r.status, r.code().as_str()), (403, "scope_required"));
    assert!(!String::from_utf8_lossy(&r.body).contains(BODY_CANARY));

    let body = agent(&app, "g-body", &["mail:body"]).await;
    let r = call(&app, req(), &body).await;
    assert_eq!(r.list().envelopes.len(), 1);
}

#[tokio::test]
async fn the_headers_of_fifty_messages_come_from_one_bulk_read() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    // 49 more messages; one of them is over the full-fetch bound, which the header step does not care about.
    let more: Vec<String> = (1..50)
        .map(|i| format!("01900000-0000-7000-8000-0000000e{i:04x}"))
        .collect();
    for (i, id) in more.iter().enumerate() {
        f.exec(&format!(
            "INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at,
                                   flags, size)
             SELECT '{id}', organization_id, mailbox_account_id, 'jmap:H{i}', thread_id, received_at, flags, {size}
               FROM messages WHERE id = '{}'",
            MSG_A[0],
            size = if i == 0 { 5 * 1024 * 1024 } else { 100 },
        ))
        .await;
        mail.deliver(ORG_A, ACCT_A, &format!("H{i}"), long());
    }
    let app = app_with(&f, &mail);
    let mut wanted = vec![MSG_A[0]];
    wanted.extend(more.iter().map(String::as_str));
    let before = mail.reads(ORG_A, ACCT_A);

    log::start_capture();
    let r = envelopes(
        &app,
        U_OWNER_A,
        ORG_A,
        ACCT_A,
        &step(&wanted, wire::EnvelopeParts::Headers),
    )
    .await;
    let lines = log::finish_capture();
    let list = r.list();
    let after = mail.reads(ORG_A, ACCT_A);
    assert_eq!((after.0 - before.0, after.1 - before.1), (0, 1));
    assert!(list.missing.is_empty(), "{:?}", list.missing);
    // In request order.
    let got: Vec<&str> = list
        .envelopes
        .iter()
        .map(|e| e.message_id.as_str())
        .collect();
    assert_eq!(got, wanted);
    let e = &list.envelopes[0];
    assert_eq!(e.subject.as_deref(), Some("Re: Yenileme özeti"));
    assert_eq!(e.sent_at.as_deref(), Some("2026-12-10T07:00:00.000Z"));
    assert_eq!(
        names(&e.from),
        vec![("Ayşe Yılmaz".to_owned(), "ayse@example.test".to_owned())]
    );
    assert_eq!(names(&e.reply_to).len(), 1);
    // Not known yet, never "none".
    assert!(
        list.envelopes
            .iter()
            .all(|e| e.snippet.is_none() && e.attachments.is_none())
    );
    assert!(!String::from_utf8_lossy(&r.body).contains(BODY_CANARY));

    // Nothing of the mail reached the database or a log line (I-06).
    let canaries = [BODY_CANARY, "Yenileme özeti", "ayse@example.test"];
    assert_eq!(f.canary_hits(&canaries).await, Vec::<String>::new());
    assert!(
        !lines
            .iter()
            .any(|l| canaries.iter().any(|c| log::contains_canary(l, c))),
        "{lines:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_preview_step_is_the_full_envelope_and_another_value_is_refused() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    mail.deliver(ORG_A, ACCT_A, "M1", long());
    let app = app_with(&f, &mail);
    let both = [MSG_A[1], MSG_A[0]];
    let full = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &ids(&both)).await;
    let preview = envelopes(
        &app,
        U_OWNER_A,
        ORG_A,
        ACCT_A,
        &step(&both, wire::EnvelopeParts::Preview),
    )
    .await;
    assert_eq!(preview.list(), full.list());
    assert!(preview.list().envelopes[1].snippet.is_some());

    for bad in ["\"body\"", "\"\"", "7"] {
        let mut req =
            wire::get_message_envelopes_request(ACCT_A, "k", None, Some(ORG_A), &ids(&both));
        req.body = Some(format!(
            r#"{{"message_ids":["{}"],"parts":{bad}}}"#,
            MSG_A[0]
        ));
        let r = call(&app, req, &token(U_OWNER_A)).await;
        assert_eq!((r.status, r.code().as_str()), (400, "bad_request"), "{bad}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_header_step_keeps_missing_grants_scopes_and_failures() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    // Not a message at all: no header block.
    mail.deliver(ORG_A, ACCT_A, "M1", Vec::new());
    mail.deliver(ORG_B, ACCT_B, "B1", reply());
    let app = app_with(&f, &mail);
    let headers = |m: &[&str]| step(m, wire::EnvelopeParts::Headers);

    // Another tenant's message, a deleted one, an unparseable one and one gone at the provider are missing.
    let asked = [MSG_B, MSG_A[0], MSG_A_DELETED, MSG_A[1], MSG_A[2]];
    let list = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &headers(&asked))
        .await
        .list();
    assert_eq!(list.envelopes.len(), 1);
    assert_eq!(list.envelopes[0].message_id, MSG_A[0]);
    let mut missing = list.missing.clone();
    missing.sort();
    let mut want = vec![MSG_B, MSG_A_DELETED, MSG_A[1], MSG_A[2]];
    want.sort_unstable();
    assert_eq!(missing, want);
    // Nothing live asked for: nothing is read.
    let before = mail.reads(ORG_A, ACCT_A);
    let list = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &headers(&[MSG_B]))
        .await
        .list();
    assert_eq!(list.missing, [MSG_B]);
    assert_eq!(mail.reads(ORG_A, ACCT_A), before);

    for (user, org) in [(U_NOGRANT_A, ORG_A), (U_OWNER_B, ORG_B)] {
        let r = envelopes(&app, user, org, ACCT_A, &headers(&[MSG_A[0]])).await;
        assert_eq!((r.status, r.code().as_str()), (404, "not_found"), "{user}");
    }

    mail.fail_next_headers(ORG_A, ACCT_A);
    let r = envelopes(&app, U_OWNER_A, ORG_A, ACCT_A, &headers(&[MSG_A[0]])).await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
    assert_eq!(r.json()["error"]["retryable"].as_bool(), Some(true));

    // The step changes nothing about the agent scope.
    let meta = agent(&app, "g-meta-h", &["mail:metadata"]).await;
    let req = wire::get_message_envelopes_request(
        ACCT_A,
        "k-agent",
        None,
        Some(ORG_A),
        &headers(&[MSG_A[0]]),
    );
    let r = call(&app, req, &meta).await;
    assert_eq!((r.status, r.code().as_str()), (403, "scope_required"));
}
