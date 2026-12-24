// SPDX-License-Identifier: AGPL-3.0-only
//! P14.03 acceptance: the approval queue (UX-16) over HTTP against PostgreSQL and a fake mail provider.
//!
//! Expected behaviour comes from blueprint §12.2 / §13.2, ADR-0011, `.claude/rules/ai-agents.md`, docs/api/rest.md
//! and contracts/openapi.yaml — not from the implementation:
//!
//! * an agent never sends on the `mail:send` scope alone (403 without an approval); asking for an approval needs that
//!   scope (403 without it) and is agents-only (a human gets 403); the request saves the exact content as the next
//!   draft revision and binds the approval to the payload hash, account, recipients, action and expiry; a stale
//!   revision or a repeated Idempotency-Key is 409; bad input (no recipient, a blind recipient (P12.01), a rich
//!   body (P12.20), out-of-range expiry) is 400;
//! * the exact preview and the decision are first-party only (an agent is 403) and need a send grant on the
//!   account (a read grantee 403; an ungranted member, another tenant or an unknown approval 404); the preview shows
//!   exactly the content the agent submitted, and approving needs the payload hash of that preview (another hash 409);
//!   a decided approval cannot be decided again (409);
//! * any change invalidates it: an edit of the draft (new revision) or a changed provider copy makes preview and
//!   approval 409 and the send 409; an expired approval is shown as expired and cannot be decided or used;
//! * the agent's send needs the approved approval bound to the same draft and revision; it is used once (a replay of
//!   the same Idempotency-Key answers the same operation, another key 409); another agent cannot use it (404); a
//!   revoked agent is 401; a human cannot pass an approval (400);
//! * the queue: a member sees approvals of accounts they can send from, an agent its own requests, another tenant
//!   none; no subject, body or recipient is stored anywhere (canary scan, I-06); request and decision are audited.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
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

fn is(r: &Reply, expected: (u16, &str)) {
    assert_eq!(
        r.code(),
        (expected.0, expected.1.to_owned()),
        "{}",
        String::from_utf8_lossy(&r.body)
    );
}

const NOT_FOUND: (u16, &str) = (404, "not_found");
const FORBIDDEN: (u16, &str) = (403, "scope_required");
const CONFLICT: (u16, &str) = (409, "conflict");
const BAD: (u16, &str) = (400, "bad_request");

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

const D1: &str = "01900000-0000-7000-8000-0000000ea001";
const D2: &str = "01900000-0000-7000-8000-0000000ea002";
const D3: &str = "01900000-0000-7000-8000-0000000ea003";
const D4: &str = "01900000-0000-7000-8000-0000000ea004";
const D5: &str = "01900000-0000-7000-8000-0000000ea005";
const A_UNKNOWN: &str = "01900000-0000-7000-8000-0000000eafff";
const SUBJECT: &str = "Canary-Onay-Konu-3b7e teklif ğüşiöç";
const BODY: &str = "Canary-Onay-Govde-c41d Merhaba,\nteklifi onaylıyoruz.\n\nSaygılar";
const RECIPIENT: &str = "canary-onay-rcpt-8a2f@example.test";
const FROM: &str = "gönderen@örnek.test";

fn content(to: &[&str], subject: &str, body: &str) -> wire::DraftContent {
    wire::DraftContent {
        to: to.iter().map(|a| (*a).to_owned()).collect(),
        cc: vec!["cc-kişi@example.test".to_owned()],
        bcc: None,
        subject: subject.to_owned(),
        body_text: body.to_owned(),
        body_html: None,
        inline_parts: None,
        from: None,
    }
}

fn ask(
    draft: &str,
    revision: i64,
    c: wire::DraftContent,
    ttl: Option<i64>,
) -> wire::ApprovalCreate {
    wire::ApprovalCreate {
        draft_id: draft.to_owned(),
        draft_revision: revision,
        content: c,
        expires_in_s: ttl,
    }
}

fn send(revision: i64, approval: Option<&str>) -> wire::SendDraftRequest {
    wire::SendDraftRequest {
        draft_revision: revision,
        send_at: None,
        undo_window_seconds: None,
        approval_id: approval.map(str::to_owned),
    }
}

fn decide(verdict: wire::ApprovalVerdict, hash: &str) -> wire::ApprovalDecision {
    wire::ApprovalDecision {
        decision: verdict,
        payload_hash: hash.to_owned(),
    }
}

struct Env {
    f: ApiFixture,
    mail: FakeMail,
    app: Router,
    owner: String,
}

const ORG: Option<&str> = Some(ORG_A);

impl Env {
    async fn draft(&self, id: &str) {
        let r = call(
            &self.app,
            wire::create_draft_request(
                &format!("c-{id}"),
                None,
                ORG,
                &wire::CreateDraftRequest {
                    attachments: None,
                    original_message_id: None,
                    draft_id: id.to_owned(),
                    account_id: ACCT_A.to_owned(),
                    content: content(&[], "taslak", "ilk"),
                },
            ),
            &self.owner,
        )
        .await;
        assert_eq!(r.ok(wire::create_draft_decode).revision, 1);
    }

    async fn agent(&self, key: &str, scopes: &[&str]) -> (String, String) {
        let issued = call(
            &self.app,
            wire::create_agent_grant_request(
                key,
                None,
                ORG,
                &wire::AgentGrantCreate {
                    principal_id: format!("Asistan {key}"),
                    audience: wire::AgentAudience::Rest,
                    scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
                    account_ids: vec![ACCT_A.to_owned()],
                    expires_at: None,
                },
            ),
            &self.owner,
        )
        .await
        .ok(wire::create_agent_grant_decode);
        (issued.token, issued.grant.grant_id)
    }

    async fn request(&self, agent: &str, key: &str, body: &wire::ApprovalCreate) -> Reply {
        call(
            &self.app,
            wire::request_approval_request(key, None, None, body),
            agent,
        )
        .await
    }

    async fn preview(&self, user: &str, id: &str) -> Reply {
        call(&self.app, wire::get_approval_request(id, None, ORG), user).await
    }

    async fn decide(&self, user: &str, id: &str, key: &str, d: &wire::ApprovalDecision) -> Reply {
        call(
            &self.app,
            wire::decide_approval_request(id, key, None, ORG, d),
            user,
        )
        .await
    }

    async fn send(
        &self,
        agent: &str,
        draft: &str,
        key: &str,
        body: &wire::SendDraftRequest,
    ) -> Reply {
        call(
            &self.app,
            wire::send_draft_request(draft, key, None, None, body),
            agent,
        )
        .await
    }

    async fn list(&self, bearer: &str, org: Option<&str>) -> Vec<wire::Approval> {
        call(&self.app, wire::list_approvals_request(None, org), bearer)
            .await
            .ok(wire::list_approvals_decode)
            .approvals
    }

    /// A pending approval of `draft` (created first) requested by `agent`, approved by the owner when `approve`.
    async fn approval(&self, agent: &str, draft: &str, approve: bool) -> wire::Approval {
        self.draft(draft).await;
        let a = self
            .request(
                agent,
                &format!("ask-{draft}"),
                &ask(draft, 1, content(&[RECIPIENT], SUBJECT, BODY), None),
            )
            .await
            .ok(wire::request_approval_decode);
        if approve {
            let d = self
                .decide(
                    &self.owner,
                    &a.approval_id,
                    &format!("ok-{draft}"),
                    &decide(wire::ApprovalVerdict::Approve, &a.payload_hash),
                )
                .await
                .ok(wire::decide_approval_decode);
            assert_eq!(d.status, wire::ApprovalStatus::Approved);
            return d;
        }
        a
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn approval_queue_binds_previews_decides_and_redeems_once() {
    let f = ApiFixture::start().await.expect("fixture");
    f.store_email(ORG_A, ACCT_A, FROM).await;
    let mail = FakeMail::new();
    let service = f
        .service
        .clone()
        .with_drafts(mail.drafts(f.app_pool().clone()));
    let app = router(service, InstanceConfig::default());
    let e = Env {
        f,
        mail,
        app,
        owner: token(U_OWNER_A),
    };
    let owner = e.owner.clone();
    let (sender, sender_grant) = e
        .agent("g-send", &["mail:draft", "mail:send", "approvals:read"])
        .await;
    let (drafter, _) = e.agent("g-draft", &["mail:draft", "approvals:read"]).await;
    let (other, _) = e
        .agent("g-other", &["mail:draft", "mail:send", "approvals:read"])
        .await;
    e.draft(D1).await;
    let exact = content(&[RECIPIENT], SUBJECT, BODY);

    // The scope alone never sends; asking needs mail:send and is agents-only.
    is(&e.send(&sender, D1, "s-0", &send(1, None)).await, FORBIDDEN);
    is(
        &e.request(&drafter, "r-d", &ask(D1, 1, exact.clone(), None))
            .await,
        FORBIDDEN,
    );
    is(
        &call(
            &e.app,
            wire::request_approval_request("r-h", None, ORG, &ask(D1, 1, exact.clone(), None)),
            &owner,
        )
        .await,
        FORBIDDEN,
    );
    // Bad input touches nothing.
    let mut no_rcpt = content(&[], SUBJECT, BODY);
    no_rcpt.cc.clear();
    is(
        &e.request(&sender, "r-b2", &ask(D1, 1, no_rcpt, None)).await,
        BAD,
    );
    // P12.01: an agent cannot add a blind recipient.
    let mut blind = exact.clone();
    blind.bcc = Some(vec!["gizli@example.test".to_owned()]);
    is(
        &e.request(&sender, "r-bcc", &ask(D1, 1, blind, None)).await,
        BAD,
    );
    // P12.20: an approval binds a plain-text payload; a rich body (not hashed or previewed) is refused.
    let mut html = exact.clone();
    html.body_html = Some("<p>başka metin</p>".to_owned());
    is(
        &e.request(&sender, "r-html", &ask(D1, 1, html, None)).await,
        BAD,
    );
    is(
        &e.request(&sender, "r-b3", &ask(D1, 1, exact.clone(), Some(10)))
            .await,
        BAD,
    );
    is(
        &e.request(&sender, "r-b4", &ask(D1, 1, exact.clone(), Some(604_801)))
            .await,
        BAD,
    );
    is(
        &e.request(&sender, "r-b5", &ask(A_UNKNOWN, 1, exact.clone(), None))
            .await,
        NOT_FOUND,
    );

    // Request: the content becomes revision 2 and a pending approval bound to it.
    let a = e
        .request(&sender, "r-1", &ask(D1, 1, exact.clone(), Some(3600)))
        .await
        .ok(wire::request_approval_decode);
    assert_eq!(a.status, wire::ApprovalStatus::Pending);
    assert_eq!(a.action, wire::ApprovalAction::Send);
    assert_eq!(
        (
            a.account_id.as_str(),
            a.draft_id.as_deref(),
            a.draft_revision
        ),
        (ACCT_A, Some(D1), Some(2))
    );
    assert_eq!(a.requester_name, "Asistan g-send");
    assert_eq!(a.payload_hash.len(), 64);
    assert!(
        a.payload_hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    );
    assert!(a.decided_at.is_none() && a.operation_id.is_none());
    is(
        &e.request(&sender, "r-1", &ask(D1, 2, exact.clone(), None))
            .await,
        CONFLICT,
    );
    // P14.27: the same request under the same key (a lost answer) answers the same approval, writing nothing.
    let replayed = e
        .request(&sender, "r-1", &ask(D1, 1, exact.clone(), Some(3600)))
        .await
        .ok(wire::request_approval_decode);
    assert_eq!(
        (
            replayed.approval_id.as_str(),
            replayed.draft_revision,
            replayed.payload_hash.as_str()
        ),
        (a.approval_id.as_str(), Some(2), a.payload_hash.as_str())
    );
    is(
        &e.request(&sender, "r-stale", &ask(D1, 1, exact.clone(), None))
            .await,
        CONFLICT,
    );

    // Queue visibility: the owner and the requesting agent see it; a reader, the other agent and tenant B do not.
    let ids = |l: Vec<wire::Approval>| l.into_iter().map(|a| a.approval_id).collect::<Vec<_>>();
    assert_eq!(ids(e.list(&owner, ORG).await), vec![a.approval_id.clone()]);
    assert_eq!(
        ids(e.list(&sender, None).await),
        vec![a.approval_id.clone()]
    );
    assert!(e.list(&other, None).await.is_empty());
    assert!(e.list(&token(U_READER_A), ORG).await.is_empty());
    assert!(e.list(&token(U_OWNER_B), Some(ORG_B)).await.is_empty());

    // Preview and decision are first-party, with a send grant; others are refused or see nothing.
    let id = a.approval_id.as_str();
    let approve = decide(wire::ApprovalVerdict::Approve, &a.payload_hash);
    is(&e.preview(&sender, id).await, FORBIDDEN);
    is(&e.decide(&sender, id, "d-agent", &approve).await, FORBIDDEN);
    is(&e.preview(&token(U_READER_A), id).await, FORBIDDEN);
    is(
        &e.decide(&token(U_READER_A), id, "d-reader", &approve).await,
        FORBIDDEN,
    );
    is(&e.preview(&token(U_NOGRANT_A), id).await, NOT_FOUND);
    is(
        &call(
            &e.app,
            wire::get_approval_request(id, None, Some(ORG_B)),
            &token(U_OWNER_B),
        )
        .await,
        NOT_FOUND,
    );
    is(
        &call(
            &e.app,
            wire::get_approval_request(id, None, ORG),
            &token(U_OWNER_B),
        )
        .await,
        NOT_FOUND,
    );
    is(&e.preview(&owner, A_UNKNOWN).await, NOT_FOUND);

    // The exact preview is what the agent submitted, from the account's own address.
    let p = e.preview(&owner, id).await.ok(wire::get_approval_decode);
    assert_eq!(p.from, FROM);
    assert_eq!(p.content.to, exact.to);
    assert_eq!(p.content.cc, exact.cc);
    assert_eq!(p.content.subject, SUBJECT);
    assert_eq!(p.content.body_text.replace("\r\n", "\n"), BODY);
    assert_eq!(p.approval.payload_hash, a.payload_hash);

    // Nothing is usable before the decision; a decision names the hash the human saw.
    is(
        &e.send(&sender, D1, "s-early", &send(2, Some(id))).await,
        CONFLICT,
    );
    is(
        &e.decide(
            &owner,
            id,
            "d-bad",
            &decide(wire::ApprovalVerdict::Approve, &"0".repeat(64)),
        )
        .await,
        CONFLICT,
    );
    is(
        &e.decide(
            &owner,
            id,
            "d-short",
            &decide(wire::ApprovalVerdict::Approve, "abc"),
        )
        .await,
        BAD,
    );
    let decided = e
        .decide(&owner, id, "d-1", &approve)
        .await
        .ok(wire::decide_approval_decode);
    assert_eq!(decided.status, wire::ApprovalStatus::Approved);
    assert!(decided.decided_at.is_some());
    is(&e.decide(&owner, id, "d-2", &approve).await, CONFLICT);
    is(
        &e.decide(
            &owner,
            id,
            "d-3",
            &decide(wire::ApprovalVerdict::Deny, &a.payload_hash),
        )
        .await,
        CONFLICT,
    );

    // Redemption: bound revision only, not by another agent, by a human never; used once.
    is(
        &e.send(&sender, D1, "s-rev", &send(1, Some(id))).await,
        CONFLICT,
    );
    is(
        &e.send(&other, D1, "s-other", &send(2, Some(id))).await,
        NOT_FOUND,
    );
    is(
        &call(
            &e.app,
            wire::send_draft_request(D1, "s-human", None, ORG, &send(2, Some(id))),
            &owner,
        )
        .await,
        BAD,
    );
    let op = e
        .send(&sender, D1, "s-1", &send(2, Some(id)))
        .await
        .ok(wire::send_draft_decode);
    assert_eq!(op.status, wire::OperationStatus::Accepted);
    assert!(!op.provider_confirmed);
    let replay = e
        .send(&sender, D1, "s-1", &send(2, Some(id)))
        .await
        .ok(wire::send_draft_decode);
    assert_eq!(replay.operation_id, op.operation_id);
    is(
        &e.send(&sender, D1, "s-again", &send(2, Some(id))).await,
        CONFLICT,
    );
    let used = e.list(&owner, ORG).await;
    assert_eq!(used[0].status, wire::ApprovalStatus::Used);
    assert_eq!(
        used[0].operation_id.as_deref(),
        Some(op.operation_id.as_str())
    );

    // An edit by the human after the request invalidates it: preview, approval and send are 409; deny still works.
    let a2 = e.approval(&sender, D2, false).await;
    let r = call(
        &e.app,
        wire::update_draft_request(
            D2,
            "edit-d2",
            None,
            ORG,
            &wire::UpdateDraftRequest {
                attachments: None,
                original_message_id: None,
                base_revision: 2,
                content: content(&["başka@example.test"], SUBJECT, BODY),
            },
        ),
        &owner,
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    is(&e.preview(&owner, &a2.approval_id).await, CONFLICT);
    is(
        &e.decide(
            &owner,
            &a2.approval_id,
            "d-a2",
            &decide(wire::ApprovalVerdict::Approve, &a2.payload_hash),
        )
        .await,
        CONFLICT,
    );
    is(
        &e.send(&sender, D2, "s-a2", &send(3, Some(&a2.approval_id)))
            .await,
        CONFLICT,
    );
    let denied = e
        .decide(
            &owner,
            &a2.approval_id,
            "d-a2-deny",
            &decide(wire::ApprovalVerdict::Deny, &a2.payload_hash),
        )
        .await
        .ok(wire::decide_approval_decode);
    assert_eq!(denied.status, wire::ApprovalStatus::Denied);
    is(
        &e.send(&sender, D2, "s-a2b", &send(2, Some(&a2.approval_id)))
            .await,
        CONFLICT,
    );

    // A provider copy changed outside ToWhom (same revision, another recipient) no longer matches the hash: it cannot
    // be previewed or approved.
    let a3 = e.approval(&sender, D3, false).await;
    let d3_key = e.f.draft_key(D3).await;
    let tampered = format!(
        "From: {FROM}\r\nTo: saldirgan@evil.test\r\nCc: cc-kişi@example.test\r\nSubject: {SUBJECT}\r\n\
         MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{}\r\n",
        BODY.replace('\n', "\r\n")
    );
    e.mail
        .replace_raw(ORG_A, ACCT_A, &d3_key, tampered.into_bytes());
    is(&e.preview(&owner, &a3.approval_id).await, CONFLICT);
    is(
        &e.decide(
            &owner,
            &a3.approval_id,
            "d-a3",
            &decide(wire::ApprovalVerdict::Approve, &a3.payload_hash),
        )
        .await,
        CONFLICT,
    );

    // Expiry: an approved but expired approval is shown expired and cannot be used; a pending one cannot be decided.
    let a4 = e.approval(&sender, D4, true).await;
    e.f.exec(&format!(
        "UPDATE approvals SET expires_at = now() - interval '1 second' WHERE id = '{}'",
        a4.approval_id
    ))
    .await;
    is(
        &e.send(&sender, D4, "s-a4", &send(2, Some(&a4.approval_id)))
            .await,
        CONFLICT,
    );
    let shown = e.list(&owner, ORG).await;
    let a4_shown = shown
        .iter()
        .find(|x| x.approval_id == a4.approval_id)
        .expect("listed");
    assert_eq!(a4_shown.status, wire::ApprovalStatus::Expired);
    let a3_expired = a3.approval_id.clone();
    e.f.exec(&format!(
        "UPDATE approvals SET expires_at = now() - interval '1 second' WHERE id = '{a3_expired}'"
    ))
    .await;
    is(
        &e.decide(
            &owner,
            &a3_expired,
            "d-a3-deny",
            &decide(wire::ApprovalVerdict::Deny, &a3.payload_hash),
        )
        .await,
        CONFLICT,
    );

    // Revocation is re-checked right before the send: a revoked agent is 401 even with an approved approval.
    let a5 = e.approval(&sender, D5, true).await;
    let r = call(
        &e.app,
        wire::revoke_agent_grant_request(&sender_grant, "rv", None, ORG),
        &owner,
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let r = e
        .send(&sender, D5, "s-a5", &send(2, Some(&a5.approval_id)))
        .await;
    assert_eq!(r.status, 401, "{}", String::from_utf8_lossy(&r.body));

    // No subject, body or recipient stored anywhere (I-06); request and decisions audited with their actors.
    assert!(
        e.f.canary_hits(&[SUBJECT, "Canary-Onay-Govde-c41d", RECIPIENT])
            .await
            .is_empty()
    );
    assert_eq!(
        e.f.count("SELECT count(*) FROM audit_events WHERE action = 'approval.request' AND actor_type = 'agent'").await,
        5
    );
    assert_eq!(
        e.f.count("SELECT count(*) FROM audit_events WHERE action = 'approval.approve' AND actor_type = 'user'").await,
        3
    );
    assert_eq!(
        e.f.count("SELECT count(*) FROM audit_events WHERE action = 'approval.deny' AND actor_type = 'user'").await,
        1
    );
}

/// P14.16 (review P14-R0-3): the stored payload and recipient hashes are keyed per tenant (data-model.md: senders and
/// recipients appear only as keyed hashes) — HMAC under the organization's field hash key, with its key version stored
/// — so an unkeyed SHA-256 of a guessed payload or recipient list no longer matches a row. The change is migration
/// safe: an approval recorded before (no key version, unkeyed SHA-256) still previews, decides and sends, and a key
/// version the deployment does not hold is refused, never guessed.
#[tokio::test(flavor = "multi_thread")]
async fn approval_hashes_are_keyed_per_tenant_and_legacy_rows_still_verify() {
    use domain::id::{DraftId, MailboxAccountId};
    use service::approvals::{HashKey, hex, payload_hash, recipients_hash};
    use service::drafts::DraftContent;

    let f = ApiFixture::start().await.expect("fixture");
    f.store_email(ORG_A, ACCT_A, FROM).await;
    let mail = FakeMail::new();
    let service = f
        .service
        .clone()
        .with_drafts(mail.drafts(f.app_pool().clone()));
    let app = router(service, InstanceConfig::default());
    let e = Env {
        f,
        mail,
        app,
        owner: token(U_OWNER_A),
    };
    let owner = e.owner.clone();
    let (sender, _) = e
        .agent("g-key", &["mail:draft", "mail:send", "approvals:read"])
        .await;

    // A new approval stores key version 1 and the keyed hashes of the exact content the preview shows.
    let a = e.approval(&sender, D1, false).await;
    let id = a.approval_id.clone();
    assert_eq!(
        e.f.texts(&format!(
            "SELECT coalesce(hash_key_version::text, 'none') FROM approvals WHERE id = '{id}'"
        ))
        .await,
        vec!["1"]
    );
    let p = e.preview(&owner, &id).await.ok(wire::get_approval_decode);
    let exact = DraftContent {
        to: p.content.to.clone(),
        cc: p.content.cc.clone(),
        bcc: p.content.bcc.clone().unwrap_or_default(),
        subject: p.content.subject.clone(),
        body_text: p.content.body_text.clone(),
        rich: None,
        from: None,
    };
    let account: MailboxAccountId = ACCT_A.parse().expect("account");
    let draft: DraftId = D1.parse().expect("draft");
    let keys_a = field_keys(ORG_A);
    let keys_b = field_keys(ORG_B);
    let bound = |key: &HashKey<'_>| {
        hex(&payload_hash(key, "send", account, draft, 2, &exact).expect("held version"))
    };
    let keyed = bound(&HashKey::Keyed(&keys_a, 1));
    let unkeyed = bound(&HashKey::Unkeyed);
    assert_eq!(a.payload_hash, keyed);
    assert_eq!(p.approval.payload_hash, keyed);
    assert_ne!(a.payload_hash, unkeyed, "not a plain SHA-256");
    assert_ne!(
        a.payload_hash,
        bound(&HashKey::Keyed(&keys_b, 1)),
        "tenant-scoped"
    );
    let stored = |column: &str| {
        let sql = format!("SELECT encode({column}, 'hex') FROM approvals WHERE id = '{id}'");
        let f = &e.f;
        async move { f.texts(&sql).await.remove(0) }
    };
    assert_eq!(stored("exact_payload_hash").await, keyed);
    let rcpt_keyed = hex(&recipients_hash(&HashKey::Keyed(&keys_a, 1), &exact).expect("held"));
    let rcpt_unkeyed = hex(&recipients_hash(&HashKey::Unkeyed, &exact).expect("unkeyed"));
    assert_eq!(stored("recipients_hash").await, rcpt_keyed);
    assert_ne!(
        rcpt_keyed, rcpt_unkeyed,
        "recipients are not a plain SHA-256"
    );
    assert_ne!(
        rcpt_keyed,
        hex(&recipients_hash(&HashKey::Keyed(&keys_b, 1), &exact).expect("held")),
        "recipients tenant-scoped"
    );

    // A key version this deployment does not hold: preview and approval are refused (409), not guessed.
    let other = e.approval(&sender, D2, false).await;
    e.f.exec(&format!(
        "UPDATE approvals SET hash_key_version = 9 WHERE id = '{}'",
        other.approval_id
    ))
    .await;
    is(&e.preview(&owner, &other.approval_id).await, CONFLICT);
    is(
        &e.decide(
            &owner,
            &other.approval_id,
            "d-v9",
            &decide(wire::ApprovalVerdict::Approve, &other.payload_hash),
        )
        .await,
        CONFLICT,
    );

    // A row recorded before P14.16 (no key version, unkeyed SHA-256) still previews, is approved and sends once.
    e.f.exec(&format!(
        "UPDATE approvals SET hash_key_version = NULL, exact_payload_hash = decode('{unkeyed}', 'hex'),
                              recipients_hash = decode('{rcpt_unkeyed}', 'hex') WHERE id = '{id}'"
    ))
    .await;
    let legacy = e.preview(&owner, &id).await.ok(wire::get_approval_decode);
    assert_eq!(legacy.approval.payload_hash, unkeyed);
    is(
        &e.decide(
            &owner,
            &id,
            "d-keyed",
            &decide(wire::ApprovalVerdict::Approve, &keyed),
        )
        .await,
        CONFLICT,
    );
    let d = e
        .decide(
            &owner,
            &id,
            "d-legacy",
            &decide(wire::ApprovalVerdict::Approve, &unkeyed),
        )
        .await
        .ok(wire::decide_approval_decode);
    assert_eq!(d.status, wire::ApprovalStatus::Approved);
    let op = e
        .send(&sender, D1, "s-legacy", &send(2, Some(&id)))
        .await
        .ok(wire::send_draft_decode);
    assert_eq!(op.status, wire::OperationStatus::Accepted);
}
