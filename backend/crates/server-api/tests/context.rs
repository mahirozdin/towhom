// SPDX-License-Identifier: AGPL-3.0-only
//! P13.01 acceptance: `POST /v1/context` over the shared service layer, against PostgreSQL and a fake mail provider
//! behind the seeded accounts.
//!
//! Expected behaviour comes from blueprint §11.3 / docs/architecture/ai-gateway.md ("Token-optimized
//! representations"), docs/api/rest.md (`POST /v1/context`) and contracts/openapi.yaml — not from the implementation:
//!
//! * a member with a live grant on the account (owner, read-only or team grantee) gets the requested representation
//!   of a live message: `relevant_text` holds the author's text, reports quoted history and signature omissions with
//!   character counts, names each piece's part and span, lists the other representations and an estimated token
//!   count; `metadata` holds participants, subject and flags but no body text; `raw` is served only when asked;
//! * an ungranted user, another tenant, an unknown or deleted message, or the message under another account path is
//!   404 `not_found` (cross-tenant negatives; existence is never revealed);
//! * malformed representation, out-of-range budgets and a missing Idempotency-Key are 400; an over-limit message is
//!   413 before any fetch; a provider failure is a retryable 503;
//! * nothing of the mail is stored (canary scan);
//! * an agent needs `mail:context` plus the representation's own data scope (P14.14, ADR-0011): `metadata` →
//!   `mail:metadata`, `clean_text` / `relevant_text` → `mail:body`, `raw` → `mail:raw`; otherwise 403
//!   `scope_required` before any fetch, and no scope stands in for another.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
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

    fn context(&self) -> wire::MessageContext {
        assert_eq!(self.status, 200, "{}", String::from_utf8_lossy(&self.body));
        wire::get_message_context_decode(&wire::Response {
            status: self.status,
            headers: &[],
            body: &self.body,
        })
        .expect("context")
    }
}

async fn call(app: &Router, req: wire::Request, user: &str) -> Reply {
    call_bearer(app, req, &token(user)).await
}

async fn call_bearer(app: &Router, req: wire::Request, bearer: &str) -> Reply {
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

fn ask(account: &str, message: &str, r: wire::ContextRepresentation) -> wire::ContextRequest {
    wire::ContextRequest {
        account_id: account.to_owned(),
        message_id: message.to_owned(),
        representation: r,
        max_tokens: None,
        max_raw_bytes: None,
    }
}

async fn context(app: &Router, user: &str, org: &str, body: &wire::ContextRequest) -> Reply {
    call(
        app,
        wire::get_message_context_request("k-context", None, Some(org), body),
        user,
    )
    .await
}

const BODY_CANARY: &str = "Canary-Govde-7c21";
const QUOTE_CANARY: &str = "Canary-Alinti-93be";

fn reply() -> Vec<u8> {
    format!(
        "From: =?UTF-8?Q?Ay=C5=9Fe_Y=C4=B1lmaz?= <ayse@example.test>\r\nTo: bora@example.test\r\n\
Subject: Re: Renewal\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n\
Please confirm the renewal before Friday. {BODY_CANARY}\r\n\r\n\
-- \r\nAy\u{15f}e Y\u{131}lmaz\r\nFinance Lead\r\n\r\n\
On Thu, Dec 10, 2026 at 10:00 AM Bora <bora@example.test> wrote:\r\n\
> Here is the renewal offer for next year. {QUOTE_CANARY}\r\n\
> It includes the same seats and the support plan.\r\n"
    )
    .into_bytes()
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
async fn grantees_get_the_canonical_representations() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    let app = app_with(&f, &mail, |_| {});

    let rel = context(
        &app,
        U_OWNER_A,
        ORG_A,
        &ask(ACCT_A, MSG_A[0], wire::ContextRepresentation::RelevantText),
    )
    .await
    .context();
    assert_eq!(rel.message_id, MSG_A[0]);
    assert_eq!(
        rel.representation,
        wire::ContextRepresentation::RelevantText
    );
    assert_eq!(
        rel.content,
        format!("Please confirm the renewal before Friday. {BODY_CANARY}")
    );
    assert!(!rel.content.contains(QUOTE_CANARY));
    let kinds: Vec<_> = rel.omissions.iter().map(|o| o.r#type).collect();
    assert!(
        kinds.contains(&wire::ContextOmissionType::QuotedHistory),
        "{kinds:?}"
    );
    assert!(
        kinds.contains(&wire::ContextOmissionType::Signature),
        "{kinds:?}"
    );
    assert!(rel.omissions.iter().all(|o| o.chars > 0));
    assert_eq!(rel.sources.len(), 1);
    assert_eq!(rel.sources[0].message_id, MSG_A[0]);
    assert_eq!(rel.sources[0].span.len(), 2);
    assert_eq!(
        rel.sources[0].span[1] - rel.sources[0].span[0],
        i64::try_from(rel.content.len()).expect("len")
    );
    assert!(!rel.truncated);
    assert_eq!(
        rel.available_representations,
        vec![
            wire::ContextRepresentation::Metadata,
            wire::ContextRepresentation::CleanText,
            wire::ContextRepresentation::Raw
        ]
    );
    assert!(rel.token_estimate.estimated && rel.token_estimate.value > 0);
    assert!(rel.metadata.is_none());

    // clean_text keeps the quoted history; the reduction is visible in the estimates.
    let clean = context(
        &app,
        U_OWNER_A,
        ORG_A,
        &ask(ACCT_A, MSG_A[0], wire::ContextRepresentation::CleanText),
    )
    .await
    .context();
    assert!(clean.content.contains(QUOTE_CANARY));
    assert!(clean.token_estimate.value > rel.token_estimate.value);

    // metadata: participants, subject, flags; no body text.
    let meta = context(
        &app,
        U_OWNER_A,
        ORG_A,
        &ask(ACCT_A, MSG_A[0], wire::ContextRepresentation::Metadata),
    )
    .await
    .context();
    let m = meta.metadata.as_ref().expect("metadata");
    assert_eq!(m.message_id, MSG_A[0]);
    assert_eq!(m.account_id, ACCT_A);
    assert_eq!(m.subject.as_deref(), Some("Re: Renewal"));
    assert_eq!(m.from[0].address, "ayse@example.test");
    assert_eq!(m.from[0].name, "Ay\u{15f}e Y\u{131}lmaz");
    assert!(m.received_at.ends_with('Z'), "{}", m.received_at);
    assert!(!meta.content.contains(BODY_CANARY) && !meta.content.contains(QUOTE_CANARY));

    // raw only on request, byte-limited.
    let mut raw = ask(ACCT_A, MSG_A[0], wire::ContextRepresentation::Raw);
    raw.max_raw_bytes = Some(64);
    let r = context(&app, U_OWNER_A, ORG_A, &raw).await.context();
    assert!(r.content.len() <= 64 && r.truncated);
    assert!(r.content.starts_with("From: "));

    // A read-only grantee and a team grantee read it too.
    for user in [U_READER_A, U_TEAM_A] {
        let r = context(
            &app,
            user,
            ORG_A,
            &ask(ACCT_A, MSG_A[0], wire::ContextRepresentation::RelevantText),
        )
        .await;
        assert_eq!(r.status, 200, "{user}");
    }

    // Nothing of the mail was stored anywhere.
    assert_eq!(
        f.canary_hits(&[BODY_CANARY, QUOTE_CANARY]).await,
        Vec::<String>::new()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn invisible_messages_are_not_found_for_everyone_else() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    mail.deliver(ORG_B, ACCT_B, "B1", reply());
    let app = app_with(&f, &mail, |_| {});
    let rel = wire::ContextRepresentation::RelevantText;

    for (user, org, account, message) in [
        // Ungranted member of A.
        (U_NOGRANT_A, ORG_A, ACCT_A, MSG_A[0]),
        // Another tenant on A's message, through its own org and through A's.
        (U_OWNER_B, ORG_B, ACCT_A, MSG_A[0]),
        (U_OWNER_B, ORG_A, ACCT_A, MSG_A[0]),
        // A on B's message.
        (U_OWNER_A, ORG_A, ACCT_B, MSG_B),
        (U_OWNER_A, ORG_A, ACCT_A, MSG_B),
        // A's message under A's other account, a deleted message, an unknown account.
        (U_OWNER_A, ORG_A, ACCT_A2, MSG_A[0]),
        (U_OWNER_A, ORG_A, ACCT_A, MSG_A_DELETED),
        (U_OWNER_A, ORG_A, ACCT_UNKNOWN, MSG_A[0]),
    ] {
        let r = context(&app, user, org, &ask(account, message, rel)).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{user} {org} {account} {message}"
        );
        assert!(!String::from_utf8_lossy(&r.body).contains(BODY_CANARY));
    }
    // B reads its own message.
    let r = context(&app, U_OWNER_B, ORG_B, &ask(ACCT_B, MSG_B, rel)).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
}

#[tokio::test(flavor = "multi_thread")]
async fn malformed_requests_limits_and_provider_failures() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    let app = app_with(&f, &mail, |_| {});
    let rel = wire::ContextRepresentation::RelevantText;

    // Out-of-range budgets and a malformed body are 400.
    for (tokens, raw) in [
        (Some(0), None),
        (Some(128_001), None),
        (None, Some(0)),
        (None, Some(1_048_577)),
    ] {
        let mut q = ask(ACCT_A, MSG_A[0], rel);
        q.max_tokens = tokens;
        q.max_raw_bytes = raw;
        let r = context(&app, U_OWNER_A, ORG_A, &q).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{tokens:?} {raw:?}"
        );
    }
    let mut req =
        wire::get_message_context_request("k", None, Some(ORG_A), &ask(ACCT_A, MSG_A[0], rel));
    req.body = Some(
        serde_json::json!({"account_id": ACCT_A, "message_id": MSG_A[0], "representation": "structured"})
            .to_string(),
    );
    let r = call(&app, req, U_OWNER_A).await;
    assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));
    let mut req =
        wire::get_message_context_request("k", None, Some(ORG_A), &ask(ACCT_A, MSG_A[0], rel));
    req.headers
        .retain(|(k, _)| *k != wire::headers::IDEMPOTENCY_KEY);
    let r = call(&app, req, U_OWNER_A).await;
    assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));

    // A tight budget cuts at a sentence end and says so.
    let mut q = ask(ACCT_A, MSG_A[0], wire::ContextRepresentation::CleanText);
    q.max_tokens = Some(12);
    let c = context(&app, U_OWNER_A, ORG_A, &q).await.context();
    assert_eq!(c.content, "Please confirm the renewal before Friday.");
    assert!(c.truncated);
    assert!(
        c.omissions
            .iter()
            .any(|o| o.r#type == wire::ContextOmissionType::OverBudget)
    );

    // MSG_A[1] is stored with size 2000: over a 1500-byte limit it is refused before any fetch.
    let small = app_with(&f, &mail, |l| l.max_message_bytes = 1500);
    let r = context(&small, U_OWNER_A, ORG_A, &ask(ACCT_A, MSG_A[1], rel)).await;
    assert_eq!((r.status, r.code().as_str()), (413, "too_large"));

    // A provider failure is a retryable 503; the retry succeeds.
    mail.fail_next_fetch(ORG_A, ACCT_A);
    let r = context(&app, U_OWNER_A, ORG_A, &ask(ACCT_A, MSG_A[0], rel)).await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
    assert_eq!(r.json()["error"]["retryable"].as_bool(), Some(true));
    let r = context(&app, U_OWNER_A, ORG_A, &ask(ACCT_A, MSG_A[0], rel)).await;
    assert_eq!(r.status, 200);

    // Without configured streams the endpoint cannot fetch anything.
    let bare = router(f.service.clone(), InstanceConfig::default());
    let r = context(&bare, U_OWNER_A, ORG_A, &ask(ACCT_A, MSG_A[0], rel)).await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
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
                principal_id: format!("Context agent — Bağlam {key}"),
                audience: wire::AgentAudience::Rest,
                scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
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
    wire::create_agent_grant_decode(&wire::Response {
        status: r.status,
        headers: &[],
        body: &r.body,
    })
    .expect("grant")
    .token
}

/// P14.14: an agent reads a representation only with `mail:context` and that representation's own data scope.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_needs_context_and_the_representation_scope() {
    use wire::ContextRepresentation as R;
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", reply());
    let app = app_with(&f, &mail, |_| {});
    let as_agent = |token: String, r: R| {
        let app = app.clone();
        async move {
            call_bearer(
                &app,
                wire::get_message_context_request(
                    "k-agent",
                    None,
                    Some(ORG_A),
                    &ask(ACCT_A, MSG_A[0], r),
                ),
                &token,
            )
            .await
        }
    };

    // Each representation with exactly mail:context + its own data scope is served; every other representation
    // under that grant is refused before any fetch.
    let cases = [
        ("g-meta", "mail:metadata", vec![R::Metadata]),
        ("g-body", "mail:body", vec![R::CleanText, R::RelevantText]),
        ("g-raw", "mail:raw", vec![R::Raw]),
    ];
    let every = [R::Metadata, R::CleanText, R::RelevantText, R::Raw];
    for (key, data, served) in &cases {
        let token = agent(&app, key, &["mail:context", data]).await;
        for r in every {
            let reply = as_agent(token.clone(), r).await;
            if served.contains(&r) {
                assert_eq!(reply.context().representation, r, "{data} {r:?}");
            } else {
                assert_eq!(
                    (reply.status, reply.code().as_str()),
                    (403, "scope_required"),
                    "{data} {r:?}"
                );
                assert!(!String::from_utf8_lossy(&reply.body).contains(BODY_CANARY));
            }
        }
    }

    // The data scope without mail:context, or mail:context alone, reads nothing.
    let data_only = agent(&app, "g-data", &["mail:metadata", "mail:body", "mail:raw"]).await;
    let context_only = agent(&app, "g-ctx", &["mail:context"]).await;
    for r in every {
        for token in [&data_only, &context_only] {
            let reply = as_agent(token.clone(), r).await;
            assert_eq!(
                (reply.status, reply.code().as_str()),
                (403, "scope_required"),
                "{r:?}"
            );
        }
    }
    // A refused request fetched nothing: a provider failure armed now hits the next served request.
    mail.fail_next_fetch(ORG_A, ACCT_A);
    let reply = as_agent(context_only.clone(), R::Raw).await;
    assert_eq!(reply.status, 403);
    let full = agent(&app, "g-full", &["mail:context", "mail:body"]).await;
    let reply = as_agent(full, R::RelevantText).await;
    assert_eq!(
        (reply.status, reply.code().as_str()),
        (503, "provider_unavailable")
    );

    assert_eq!(
        f.canary_hits(&[BODY_CANARY, QUOTE_CANARY]).await,
        Vec::<String>::new()
    );
}
