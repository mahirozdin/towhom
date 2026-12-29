// SPDX-License-Identifier: AGPL-3.0-only
//! P8.16 acceptance: draft and send endpoints over the shared service layer, against PostgreSQL and a fake mail
//! provider behind the seeded accounts.
//!
//! Expected behaviour comes from blueprint §8.5 / docs/architecture/sync.md (drafts, send state chain, scheduled
//! send), `.claude/rules/sync-send.md` and contracts/openapi.yaml, not from the implementation:
//!
//! * a draft is saved at the provider as a plain-text message from the account's own address; the backend keeps
//!   no subject, body or recipient (canary scan of the whole database); an edit replaces the provider copy and
//!   moves the revision; a stale base revision is 409 and touches nothing; an existing draft ID is 409;
//! * Send records one operation in `pending_undo` (accepted, not provider-confirmed); the same key and payload
//!   replays it, another payload is 409; a draft with a live send is read-only (edit and a second Send are 409)
//!   until the send is cancelled; cancel is final and repeatable; too late (submitting) is 409;
//! * `send_at` schedules (`scheduled`, the time echoed); a scheduled send of a draft the backend does not hold is
//!   409 `waiting_for_sync`, an immediate one 404;
//! * one undo delay (P20.06, docs/development/live-mvp/p20-trust.md): `undo_window_seconds` 0 = due now, absent = the
//!   server's 10 s, outside 0–30 or with `send_at` = 400; it is not part of the compared payload;
//! * a read-only grantee is 403 everywhere, a draft-only grantee may draft but not send (403); another tenant, an
//!   ungranted member or a foreign draft/operation answers exactly like an unknown one (cross-tenant negatives);
//! * header injection through an address or the subject cannot add a header; bad input is 400; a provider failure
//!   is 503 and records nothing; without the draft configuration every call is 503;
//! * attachments (P12.19): an uploaded file becomes an attachment part of the provider copy (next revision, the
//!   text untouched), an edit keeps exactly the parts it names (none named: all of them), a forward keeps the
//!   original's parts the user chose; stale revisions, unknown parts, empty and oversized files are refused before
//!   the provider changes; no file name or byte reaches the database (I-06);
//! * rich text (P12.20, ADR-0004): `body_html` makes the provider copy `multipart/alternative` of the plain-text
//!   alternative and the HTML, its `inline_parts` images with their Content-ID inside `multipart/related`; an
//!   upload keeps that body whole; inline parts without HTML, of another type or not base64 are 400 before the
//!   provider changes; neither HTML nor image bytes reach the database (I-06).
//! * delete (P21.05): the provider copy moves to Trash and the draft is unknown from then on; a copy already gone at
//!   the provider is 404 and leaves no reference; a draft held by a send is 409 and nothing moves; a foreign or
//!   ungranted caller is 404, a read-only one and every agent 403; a provider failure is 503 and changes nothing;
//! * body cap (P12.27): a draft at every content and inline-image limit at once fits the draft routes' body cap on
//!   create and update; a body past the cap is still refused before the provider changes.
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
    fn code(&self) -> String {
        serde_json::from_slice::<serde_json::Value>(&self.body)
            .ok()
            .and_then(|v| v["error"]["code"].as_str().map(str::to_owned))
            .unwrap_or_default()
    }

    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).expect("json")
    }

    fn show(&self) -> String {
        format!("{} {}", self.status, String::from_utf8_lossy(&self.body))
    }
}

async fn call(app: &Router, req: wire::Request, user: &str) -> Reply {
    call_with(app, req, &token(user)).await
}

async fn call_with(app: &Router, req: wire::Request, bearer: &str) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    b = b.header("authorization", format!("Bearer {bearer}"));
    let body = match (req.body, req.bytes) {
        (Some(json), _) => {
            b = b.header("content-type", "application/json");
            Body::from(json)
        }
        (None, Some(bytes)) => {
            b = b.header("content-type", "application/octet-stream");
            Body::from(bytes)
        }
        (None, None) => Body::empty(),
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

const D1: &str = "01900000-0000-7000-8000-0000000de001";
const D2: &str = "01900000-0000-7000-8000-0000000de002";
const D3: &str = "01900000-0000-7000-8000-0000000de003";
const D_UNKNOWN: &str = "01900000-0000-7000-8000-0000000de0ff";
const SUBJECT: &str = "Canary-Konu-7f3a toplantı ğüşiöç";
const BODY: &str = "Canary-Govde-91c2 merhaba,\nyarın görüşelim.";
const RECIPIENT: &str = "canary-rcpt-55e1@example.test";

fn content(to: &[&str], subject: &str, body: &str) -> wire::DraftContent {
    wire::DraftContent {
        to: to.iter().map(|a| (*a).to_owned()).collect(),
        cc: Vec::new(),
        bcc: None,
        subject: subject.to_owned(),
        body_text: body.to_owned(),
        body_html: None,
        inline_parts: None,
        from: None,
    }
}

fn create(draft: &str, account: &str, c: wire::DraftContent) -> wire::CreateDraftRequest {
    wire::CreateDraftRequest {
        attachments: None,
        original_message_id: None,
        draft_id: draft.to_owned(),
        account_id: account.to_owned(),
        content: c,
    }
}

fn send_body(revision: i64, at: Option<&str>) -> wire::SendDraftRequest {
    wire::SendDraftRequest {
        draft_revision: revision,
        send_at: at.map(str::to_owned),
        undo_window_seconds: None,
        approval_id: None,
    }
}

struct Env {
    f: ApiFixture,
    mail: FakeMail,
    app: Router,
}

async fn env() -> Env {
    let f = ApiFixture::start().await.expect("fixture");
    f.store_email(ORG_A, ACCT_A, "gönderen@örnek.test").await;
    f.store_email(ORG_B, ACCT_B, "b-owner@example.test").await;
    let mail = FakeMail::new();
    let service = f
        .service
        .clone()
        .with_drafts(mail.drafts(f.app_pool().clone()));
    let app = router(service, InstanceConfig::default());
    Env { f, mail, app }
}

impl Env {
    async fn provider_key(&self, draft: &str) -> String {
        self.f.draft_key(draft).await
    }

    async fn raw(&self, draft: &str) -> String {
        let key = self.provider_key(draft).await;
        String::from_utf8(
            self.mail
                .raw(ORG_A, ACCT_A, &key)
                .await
                .expect("provider copy"),
        )
        .expect("utf-8")
    }
}

fn header<'a>(raw: &'a str, name: &str) -> Vec<&'a str> {
    let head = raw.split_once("\r\n\r\n").expect("head").0;
    head.split("\r\n")
        .filter_map(|l| {
            let (n, v) = l.split_once(": ")?;
            n.eq_ignore_ascii_case(name).then_some(v)
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn drafts_send_and_cancel_follow_the_send_chain() {
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);

    // Create: 201 at revision 1, saved at the provider from the account's own address.
    let r = call(
        app,
        wire::create_draft_request(
            "k-c1",
            None,
            org,
            &create(D1, ACCT_A, content(&[RECIPIENT], SUBJECT, BODY)),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let d = r.json();
    assert_eq!(
        (d["draft_id"].as_str(), d["account_id"].as_str()),
        (Some(D1), Some(ACCT_A))
    );
    assert_eq!(
        (d["revision"].as_i64(), d["held"].as_bool()),
        (Some(1), Some(false))
    );
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 1);
    let raw = e.raw(D1).await;
    assert_eq!(header(&raw, "From"), vec!["gönderen@örnek.test"]);
    assert_eq!(header(&raw, "To"), vec![RECIPIENT]);
    assert!(
        header(&raw, "Subject")[0].starts_with("=?UTF-8?B?"),
        "non-ASCII subject is encoded"
    );
    assert_eq!(header(&raw, "Message-ID").len(), 1);
    assert!(header(&raw, "Message-ID")[0].ends_with("@örnek.test>"));

    // The same draft ID again: 409, nothing new at the provider.
    let r = call(
        app,
        wire::create_draft_request(
            "k-c1",
            None,
            org,
            &create(D1, ACCT_A, content(&[], "x", "y")),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 1);

    // Edit from a stale revision: 409 before the provider; from the current one: revision 2, one copy left.
    let edit = |base: i64, body: &str| wire::UpdateDraftRequest {
        attachments: None,
        original_message_id: None,
        base_revision: base,
        content: content(&[RECIPIENT], SUBJECT, body),
    };
    let r = call(
        app,
        wire::update_draft_request(D1, "k-u1", None, org, &edit(2, "stale")),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );
    let r = call(
        app,
        wire::update_draft_request(D1, "k-u2", None, org, &edit(1, "ikinci sürüm")),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(r.json()["revision"].as_i64(), Some(2));
    assert_eq!(
        e.mail.draft_count(ORG_A, ACCT_A),
        1,
        "the old copy is removed"
    );
    let r = call(app, wire::get_draft_request(D1, None, None, org), U_OWNER_A).await;
    assert_eq!(
        (r.json()["revision"].as_i64(), r.json()["held"].as_bool()),
        (Some(2), Some(false))
    );

    // Send of a stale revision: 409. Of the current one: 202 pending_undo, accepted, not confirmed.
    let r = call(
        app,
        wire::send_draft_request(D1, "send-0", None, org, &send_body(1, None)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );
    let r = call(
        app,
        wire::send_draft_request(D1, "send-1", None, org, &send_body(2, None)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.show());
    let op = r.json();
    let op_id = op["operation_id"].as_str().expect("id").to_owned();
    assert_eq!(op["status"], "accepted");
    assert_eq!(op["provider_confirmed"], false);
    assert_eq!(op["send_state"], "pending_undo");
    assert!(op.get("send_at").is_none() || op["send_at"].is_null());

    // Replay: the same operation; another payload under the key: 409.
    let r = call(
        app,
        wire::send_draft_request(D1, "send-1", None, org, &send_body(2, None)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.json()["operation_id"].as_str()),
        (202, Some(op_id.as_str()))
    );
    let r = call(
        app,
        wire::send_draft_request(
            D1,
            "send-1",
            None,
            org,
            &send_body(2, Some("2030-01-01T00:00:00Z")),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );

    // The held draft is read-only: GET shows it, an edit and a second Send are 409.
    let r = call(app, wire::get_draft_request(D1, None, None, org), U_OWNER_A).await;
    assert_eq!(r.json()["held"], true);
    let r = call(
        app,
        wire::update_draft_request(D1, "k-u3", None, org, &edit(2, "late edit")),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );
    let r = call(
        app,
        wire::send_draft_request(D1, "send-2", None, org, &send_body(2, None)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );
    assert_eq!(
        e.f.count("SELECT count(*) FROM operation_dedupe WHERE action = 'send'")
            .await,
        1,
        "one send recorded"
    );

    // The operation shows its send state.
    let r = call(
        app,
        wire::get_operation_request(&op_id, None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.json()["send_state"].as_str()),
        (200, Some("pending_undo"))
    );

    // Cancel: failed + cancelled, repeatable; the draft is editable again.
    let r = call(
        app,
        wire::cancel_operation_request(&op_id, "c-1", None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(
        (r.json()["status"].as_str(), r.json()["send_state"].as_str()),
        (Some("failed"), Some("cancelled"))
    );
    let r = call(
        app,
        wire::cancel_operation_request(&op_id, "c-2", None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.json()["send_state"].as_str()),
        (200, Some("cancelled"))
    );
    let r = call(app, wire::get_draft_request(D1, None, None, org), U_OWNER_A).await;
    assert_eq!(r.json()["held"], false);
    let r = call(
        app,
        wire::update_draft_request(D1, "k-u4", None, org, &edit(2, "after cancel")),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.json()["revision"].as_i64()),
        (200, Some(3)),
        "{}",
        r.show()
    );

    // Scheduled send: `scheduled`, the time echoed in UTC (an offset is accepted).
    let r = call(
        app,
        wire::send_draft_request(
            D1,
            "sched-1",
            None,
            org,
            &send_body(3, Some("2030-06-01T12:00:00+03:00")),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.show());
    let sched = r.json();
    assert_eq!(sched["send_state"], "scheduled");
    assert_eq!(sched["send_at"], "2030-06-01T09:00:00.000Z");
    let sched_id = sched["operation_id"].as_str().expect("id").to_owned();
    let r = call(
        app,
        wire::get_operation_request(&sched_id, None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.json()["send_at"], "2030-06-01T09:00:00.000Z");

    // Too late: a send that started submitting cannot be cancelled.
    e.f.exec(&format!(
        "UPDATE operation_dedupe SET send_state = 'submitting' WHERE id = '{sched_id}'"
    ))
    .await;
    let r = call(
        app,
        wire::cancel_operation_request(&sched_id, "c-3", None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );

    // A draft the backend does not hold: scheduled → waiting_for_sync, immediate → not_found; nothing recorded.
    let r = call(
        app,
        wire::send_draft_request(
            D_UNKNOWN,
            "w-1",
            None,
            org,
            &send_body(1, Some("2030-01-01T00:00:00Z")),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "waiting_for_sync"),
        "{}",
        r.show()
    );
    let r = call(
        app,
        wire::send_draft_request(D_UNKNOWN, "w-2", None, org, &send_body(1, None)),
        U_OWNER_A,
    )
    .await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    // An action's operation cannot be cancelled as a send.
    let r = call(
        app,
        wire::create_action_request(
            "act-1",
            None,
            org,
            &wire::MailActionRequest {
                account_id: ACCT_A.to_owned(),
                action: wire::MailActionKind::Archive,
                message_ids: vec![MSG_A[0].to_owned()],
                value: None,
                target_folder_id: None,
                also_folder_ids: None,
                from_folder_id: None,
            },
        ),
        U_OWNER_A,
    )
    .await;
    let action_op = r.json()["operation_id"].as_str().expect("op").to_owned();
    let r = call(
        app,
        wire::cancel_operation_request(&action_op, "c-4", None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    let r = call(
        app,
        wire::get_operation_request(&action_op, None, org),
        U_OWNER_A,
    )
    .await;
    assert!(
        r.json()
            .get("send_state")
            .is_none_or(serde_json::Value::is_null)
    );

    // No content anywhere in the database (I-06): subject, body text and recipient are only at the provider.
    let hits =
        e.f.canary_hits(&[
            "Canary-Konu-7f3a",
            "Canary-Govde-91c2",
            "canary-rcpt-55e1",
            "ikinci sürüm",
        ])
        .await;
    assert!(hits.is_empty(), "content stored: {hits:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn scopes_and_cross_tenant_negatives() {
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let r = call(
        app,
        wire::create_draft_request(
            "k",
            None,
            org,
            &create(D1, ACCT_A, content(&["b@example.test"], "s", "b")),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let r = call(
        app,
        wire::send_draft_request(
            D1,
            "s-1",
            None,
            org,
            &send_body(1, Some("2030-01-01T00:00:00Z")),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.show());
    let op = r.json()["operation_id"].as_str().expect("op").to_owned();

    // A read-only grantee: 403 on every draft and send call.
    let reader = [
        call(
            app,
            wire::create_draft_request("k", None, org, &create(D2, ACCT_A, content(&[], "s", "b"))),
            U_READER_A,
        )
        .await,
        call(
            app,
            wire::get_draft_request(D1, None, None, org),
            U_READER_A,
        )
        .await,
        call(
            app,
            wire::update_draft_request(
                D1,
                "k",
                None,
                org,
                &wire::UpdateDraftRequest {
                    attachments: None,
                    original_message_id: None,
                    base_revision: 1,
                    content: content(&[], "s", "b"),
                },
            ),
            U_READER_A,
        )
        .await,
        call(
            app,
            wire::send_draft_request(D1, "s-r", None, org, &send_body(1, None)),
            U_READER_A,
        )
        .await,
        call(
            app,
            wire::cancel_operation_request(&op, "c-r", None, org),
            U_READER_A,
        )
        .await,
    ];
    for r in &reader {
        assert_eq!(
            (r.status, r.code().as_str()),
            (403, "scope_required"),
            "{}",
            r.show()
        );
    }

    // A draft-only grantee drafts but cannot send or cancel.
    e.f.exec(&format!(
        "INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                                     scope, granted_by_membership_id)
         VALUES ('01900000-0000-7000-8000-00000006a0d1', '{ORG_A}', '{ACCT_A}', 'member',
                 '01900000-0000-7000-8000-00000003a004', 'draft', '01900000-0000-7000-8000-00000003a001')"
    ))
    .await;
    let r = call(
        app,
        wire::create_draft_request("k", None, org, &create(D2, ACCT_A, content(&[], "s", "b"))),
        U_NOGRANT_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let r = call(
        app,
        wire::send_draft_request(D2, "s-d", None, org, &send_body(1, None)),
        U_NOGRANT_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (403, "scope_required"),
        "{}",
        r.show()
    );
    let r = call(
        app,
        wire::cancel_operation_request(&op, "c-d", None, org),
        U_NOGRANT_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (403, "scope_required"),
        "{}",
        r.show()
    );

    // Another tenant: A's draft and operation answer like unknown ones, in either organization.
    for o in [Some(ORG_B), Some(ORG_A)] {
        let get = call(app, wire::get_draft_request(D1, None, None, o), U_OWNER_B).await;
        assert_eq!(
            (get.status, get.code().as_str()),
            (404, "not_found"),
            "{}",
            get.show()
        );
        let edit = call(
            app,
            wire::update_draft_request(
                D1,
                "k",
                None,
                o,
                &wire::UpdateDraftRequest {
                    attachments: None,
                    original_message_id: None,
                    base_revision: 1,
                    content: content(&[], "s", "b"),
                },
            ),
            U_OWNER_B,
        )
        .await;
        assert_eq!((edit.status, edit.code().as_str()), (404, "not_found"));
        let now = call(
            app,
            wire::send_draft_request(D1, "x", None, o, &send_body(1, None)),
            U_OWNER_B,
        )
        .await;
        assert_eq!((now.status, now.code().as_str()), (404, "not_found"));
        let later = call(
            app,
            wire::send_draft_request(
                D1,
                "x2",
                None,
                o,
                &send_body(1, Some("2030-01-01T00:00:00Z")),
            ),
            U_OWNER_B,
        )
        .await;
        let unknown = call(
            app,
            wire::send_draft_request(
                D_UNKNOWN,
                "x3",
                None,
                o,
                &send_body(1, Some("2030-01-01T00:00:00Z")),
            ),
            U_OWNER_B,
        )
        .await;
        assert_eq!(
            (later.status, later.code()),
            (unknown.status, unknown.code()),
            "a foreign draft looks unknown"
        );
        let cancel = call(
            app,
            wire::cancel_operation_request(&op, "x", None, o),
            U_OWNER_B,
        )
        .await;
        assert_eq!((cancel.status, cancel.code().as_str()), (404, "not_found"));
        let read = call(app, wire::get_operation_request(&op, None, o), U_OWNER_B).await;
        assert_eq!((read.status, read.code().as_str()), (404, "not_found"));
        // A draft into A's account from B: 404.
        let c = call(
            app,
            wire::create_draft_request("k", None, o, &create(D3, ACCT_A, content(&[], "s", "b"))),
            U_OWNER_B,
        )
        .await;
        assert_eq!((c.status, c.code().as_str()), (404, "not_found"));
    }
    // B's own draft with A's draft ID taken elsewhere is B's business; A cannot see B's drafts either.
    let r = call(
        app,
        wire::create_draft_request(
            "k",
            Some("req_b"),
            Some(ORG_B),
            &create(D3, ACCT_B, content(&[], "s", "b")),
        ),
        U_OWNER_B,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let r = call(app, wire::get_draft_request(D3, None, None, org), U_OWNER_A).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    // The personal owner and an outsider see nothing of A.
    for user in [U_PERSONAL, U_OUTSIDER] {
        let r = call(app, wire::get_draft_request(D1, None, None, None), user).await;
        assert_eq!(r.status, 404, "{user}");
    }
    // A was untouched: still one scheduled send, cancellable by its owner.
    let r = call(
        app,
        wire::cancel_operation_request(&op, "c-own", None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.json()["send_state"].as_str()),
        (200, Some("cancelled")),
        "{}",
        r.show()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn input_checks_provider_failure_and_configuration() {
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let bad =
        |c: wire::DraftContent| wire::create_draft_request("k", None, org, &create(D1, ACCT_A, c));

    // Header injection through an address and malformed recipients: 400, nothing at the provider.
    for to in [
        vec!["a@example.test\r\nBcc: evil@example.test"],
        vec!["Name <a@example.test>"],
        vec!["not-an-address"],
        vec!["a@example.test", "A@EXAMPLE.TEST"],
    ] {
        let r = call(app, bad(content(&to, "s", "b")), U_OWNER_A).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{to:?}: {}",
            r.show()
        );
    }
    let many: Vec<String> = (0..101).map(|i| format!("u{i}@example.test")).collect();
    let refs: Vec<&str> = many.iter().map(String::as_str).collect();
    let r = call(app, bad(content(&refs, "s", "b")), U_OWNER_A).await;
    assert_eq!(r.status, 400, "101 recipients");
    let r = call(
        app,
        bad(content(&[], "s", &"x".repeat(1024 * 1024))),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 400, "over 1 MiB");
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 0);

    // A subject with a line break cannot start a header.
    let r = call(
        app,
        bad(content(
            &["b@example.test"],
            "hi\r\nBcc: evil@example.test",
            "b",
        )),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let raw = e.raw(D1).await;
    assert!(header(&raw, "Bcc").is_empty(), "{raw}");
    assert_eq!(header(&raw, "Subject"), vec!["hi  Bcc: evil@example.test"]);

    // A body just under the limit fits the request size limit (a whole MiB with JSON overhead).
    let big = "ş".repeat(512 * 1024 - 8);
    let r = call(
        app,
        wire::create_draft_request(
            "k",
            None,
            org,
            &create(D2, ACCT_A, content(&["b@example.test"], "s", &big)),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());

    // Bad send_at, revision and missing key: 400.
    for at in ["tomorrow", "2030-02-30T00:00:00Z", "2030-01-01T00:00:00"] {
        let r = call(
            app,
            wire::send_draft_request(D1, "s", None, org, &send_body(1, Some(at))),
            U_OWNER_A,
        )
        .await;
        assert_eq!((r.status, r.code().as_str()), (400, "bad_request"), "{at}");
    }
    let r = call(
        app,
        wire::send_draft_request(D1, "s", None, org, &send_body(0, None)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 400);
    let mut req = wire::send_draft_request(D1, "s", None, org, &send_body(1, None));
    req.headers
        .retain(|(k, _)| !k.eq_ignore_ascii_case("idempotency-key"));
    let r = call(app, req, U_OWNER_A).await;
    assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));
    let r = call(
        app,
        wire::get_draft_request("not-a-uuid", None, None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 404);

    // A provider failure while saving: 503 (retryable), nothing recorded.
    e.mail.fail_next_save(ORG_A, ACCT_A);
    let r = call(
        app,
        wire::create_draft_request("k", None, org, &create(D3, ACCT_A, content(&[], "s", "b"))),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (503, "provider_unavailable"),
        "{}",
        r.show()
    );
    assert_eq!(r.json()["error"]["retryable"], true);
    let r = call(app, wire::get_draft_request(D3, None, None, org), U_OWNER_A).await;
    assert_eq!(r.status, 404);

    // P21.06: a refusal for the size alone is final and has its own code; nothing recorded.
    e.mail.refuse_next_save_for_its_size(ORG_A, ACCT_A);
    let r = call(
        app,
        wire::create_draft_request("k", None, org, &create(D3, ACCT_A, content(&[], "s", "b"))),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (413, "too_large"),
        "{}",
        r.show()
    );
    assert_eq!(r.json()["error"]["retryable"], false);
    let r = call(app, wire::get_draft_request(D3, None, None, org), U_OWNER_A).await;
    assert_eq!(r.status, 404);

    // Without the draft configuration every call is 503.
    let bare = router(e.f.service.clone(), InstanceConfig::default());
    let r = call(
        &bare,
        wire::get_draft_request(D1, None, None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
    let r = call(
        &bare,
        wire::send_draft_request(D1, "s", None, org, &send_body(1, None)),
        U_OWNER_A,
    )
    .await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
}

/// P12.01: blind recipients reach the provider draft's `Bcc` field (the envelope reads them at submission and the
/// SMTP path removes the field on the wire); they are checked like To and Cc and count toward the 100-recipient limit.
#[tokio::test(flavor = "multi_thread")]
async fn blind_recipients_reach_the_provider_draft_and_are_checked() {
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let with_bcc = |to: &[&str], bcc: &[&str]| wire::DraftContent {
        bcc: Some(bcc.iter().map(|a| (*a).to_owned()).collect()),
        ..content(to, "s", "b")
    };
    for (to, bcc) in [
        (vec!["a@example.test"], vec!["a@EXAMPLE.test"]),
        (vec!["a@example.test"], vec!["x@example.test\r\nX-Evil: 1"]),
        (vec!["a@example.test"], vec!["Name <x@example.test>"]),
    ] {
        let r = call(
            app,
            wire::create_draft_request("k", None, org, &create(D1, ACCT_A, with_bcc(&to, &bcc))),
            U_OWNER_A,
        )
        .await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{bcc:?}"
        );
    }
    let many: Vec<String> = (0..100).map(|i| format!("u{i}@example.test")).collect();
    let refs: Vec<&str> = many.iter().map(String::as_str).collect();
    let r = call(
        app,
        wire::create_draft_request(
            "k",
            None,
            org,
            &create(D1, ACCT_A, with_bcc(&refs, &["gizli@example.test"])),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 400, "100 + 1 bcc");
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 0);

    let r = call(
        app,
        wire::create_draft_request(
            "k",
            None,
            org,
            &create(
                D1,
                ACCT_A,
                with_bcc(&["a@example.test"], &["gizli@örnek.test", "b@example.test"]),
            ),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let raw = e.raw(D1).await;
    assert_eq!(header(&raw, "To"), vec!["a@example.test"]);
    assert_eq!(header(&raw, "Bcc"), vec!["gizli@örnek.test,"]);
    assert!(
        raw.contains("Bcc: gizli@örnek.test,\r\n b@example.test\r\n"),
        "{raw}"
    );
    assert!(header(&raw, "Cc").is_empty());

    // P14 review r1 (P14-R0-1): the draft ID is the natural key — the same ID again from a first-party client, with
    // a new key and other blind recipients (To, subject and text unchanged), is `409` (contracts/openapi.yaml
    // createDraft), and the saved copy keeps its own Bcc. The same holds for the very same request.
    for (key, bcc) in [
        ("k-other", vec!["baska@example.test"]),
        ("k", vec!["gizli@örnek.test", "b@example.test"]),
    ] {
        let r = call(
            app,
            wire::create_draft_request(
                key,
                None,
                org,
                &create(D1, ACCT_A, with_bcc(&["a@example.test"], &bcc)),
            ),
            U_OWNER_A,
        )
        .await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (409, "conflict"),
            "{key}: {}",
            r.show()
        );
    }
    assert_eq!(e.raw(D1).await, raw);
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 1);

    // Omitted bcc (older clients) = none.
    let r = call(
        app,
        wire::create_draft_request(
            "k",
            None,
            org,
            &create(D2, ACCT_A, content(&["a@example.test"], "s", "b")),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    assert!(header(&e.raw(D2).await, "Bcc").is_empty());
}

/// P12.18: a Reply / Reply all / Forward names its original by canonical message ID; the backend reads the original's
/// `Message-ID` / `References` from the provider when composing (never stored, I-06) and writes `In-Reply-To` and
/// `References` (RFC 5322 §3.6.4: the parent's references, else its single `In-Reply-To`, then its own id). The
/// original must be a live message of an account the caller can read; anything else answers like an unknown message.
#[tokio::test(flavor = "multi_thread")]
async fn a_reply_carries_the_threading_headers_of_its_original() {
    let e = env().await;
    e.f.store_email(ORG_A, ACCT_A2, "ikinci@örnek.test").await;
    let app = &e.app;
    let org = Some(ORG_A);
    // MSG_A[0]: a message deep in a conversation; MSG_A[1]: a first reply that names only its parent in In-Reply-To;
    // MSG_A[2]: never delivered (the provider no longer has it).
    e.mail.deliver(
        ORG_A,
        ACCT_A,
        "M0",
        b"Message-ID: <Orig-77.Canary@mail.example.test>\r\n\
In-Reply-To: <mid-2@example.test>\r\n\
References: <root-1@example.test>\r\n <mid-2@example.test>\r\n\
From: Ay\xc5\x9fe <ayse@example.test>\r\nSubject: =?UTF-8?Q?Toplant=C4=B1?=\r\n\r\nCanary-Orig-body\r\n"
            .to_vec(),
    );
    e.mail.deliver(
        ORG_A,
        ACCT_A,
        "M1",
        b"Message-ID: <first-reply@example.test>\r\nIn-Reply-To: <parent@example.test>\r\nSubject: Re: x\r\n\r\nb\r\n"
            .to_vec(),
    );
    let reply = |draft: &str, account: &str, original: Option<&str>| wire::CreateDraftRequest {
        attachments: None,
        original_message_id: original.map(str::to_owned),
        ..create(
            draft,
            account,
            content(&["ayse@example.test"], "Re: Toplantı", "Tamam."),
        )
    };

    // A reply to a message deep in a conversation: In-Reply-To = its id; References = its chain + its id.
    let r = call(
        app,
        wire::create_draft_request("k-r1", None, org, &reply(D1, ACCT_A, Some(MSG_A[0]))),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let raw = e.raw(D1).await;
    assert_eq!(
        header(&raw, "In-Reply-To"),
        vec!["<Orig-77.Canary@mail.example.test>"]
    );
    assert!(
        raw.contains(
            "References: <root-1@example.test>\r\n <mid-2@example.test>\r\n <Orig-77.Canary@mail.example.test>\r\n"
        ),
        "{raw}"
    );
    assert_ne!(
        header(&raw, "Message-ID"),
        vec!["<Orig-77.Canary@mail.example.test>"],
        "the draft has its own Message-ID"
    );

    // An edit names the original again and keeps the headers; an edit without it composes a new conversation.
    let edit = |key: &str, base: i64, original: Option<&str>| {
        wire::update_draft_request(
            D1,
            key,
            None,
            org,
            &wire::UpdateDraftRequest {
                attachments: None,
                original_message_id: original.map(str::to_owned),
                base_revision: base,
                content: content(&["ayse@example.test"], "Re: Toplantı", "Tamam, yarın."),
            },
        )
    };
    let r = call(app, edit("k-r2", 1, Some(MSG_A[0])), U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.show());
    let raw = e.raw(D1).await;
    assert_eq!(
        header(&raw, "In-Reply-To"),
        vec!["<Orig-77.Canary@mail.example.test>"]
    );
    let r = call(app, edit("k-r3", 2, None), U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.show());
    let raw = e.raw(D1).await;
    assert!(header(&raw, "In-Reply-To").is_empty(), "{raw}");
    assert!(header(&raw, "References").is_empty(), "{raw}");

    // A first reply (no References): References = the parent's single In-Reply-To + its id.
    let r = call(
        app,
        wire::create_draft_request("k-r4", None, org, &reply(D2, ACCT_A, Some(MSG_A[1]))),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let raw = e.raw(D2).await;
    assert_eq!(
        header(&raw, "In-Reply-To"),
        vec!["<first-reply@example.test>"]
    );
    assert!(
        raw.contains("References: <parent@example.test>\r\n <first-reply@example.test>\r\n"),
        "{raw}"
    );

    // Answering from another granted account of the organization: the original is read from its own account.
    let r = call(
        app,
        wire::create_draft_request("k-r5", None, org, &reply(D3, ACCT_A2, Some(MSG_A[0]))),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let key = e.provider_key(D3).await;
    let raw =
        String::from_utf8(e.mail.raw(ORG_A, ACCT_A2, &key).await.expect("copy")).expect("utf-8");
    assert_eq!(header(&raw, "From"), vec!["ikinci@örnek.test"]);
    assert_eq!(
        header(&raw, "In-Reply-To"),
        vec!["<Orig-77.Canary@mail.example.test>"]
    );

    // The provider no longer has the original: the draft is saved without threading headers.
    let d4 = "01900000-0000-7000-8000-0000000de004";
    let r = call(
        app,
        wire::create_draft_request("k-r6", None, org, &reply(d4, ACCT_A, Some(MSG_A[2]))),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let raw = e.raw(d4).await;
    assert!(header(&raw, "In-Reply-To").is_empty(), "{raw}");
    assert!(header(&raw, "References").is_empty(), "{raw}");

    // A provider hiccup reading the original: 503 and no draft.
    let before = e.mail.draft_count(ORG_A, ACCT_A);
    e.mail.fail_next_fetch(ORG_A, ACCT_A);
    let d5 = "01900000-0000-7000-8000-0000000de005";
    let r = call(
        app,
        wire::create_draft_request("k-r7", None, org, &reply(d5, ACCT_A, Some(MSG_A[0]))),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (503, "provider_unavailable"),
        "{}",
        r.show()
    );
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), before);

    // Another tenant's message, a deleted one and an unknown one answer alike (404); a malformed ID is 400.
    for original in [MSG_B, MSG_A_DELETED, "01900000-0000-7000-8000-00000004a0ee"] {
        let r = call(
            app,
            wire::create_draft_request("k-r8", None, org, &reply(d5, ACCT_A, Some(original))),
            U_OWNER_A,
        )
        .await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{original}: {}",
            r.show()
        );
    }
    // ORG_B's owner cannot reach ORG_A's message from its own account either.
    let r = call(
        app,
        wire::create_draft_request(
            "k-r9",
            None,
            Some(ORG_B),
            &reply(d5, ACCT_B, Some(MSG_A[0])),
        ),
        U_OWNER_B,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (404, "not_found"),
        "{}",
        r.show()
    );
    let r = call(
        app,
        wire::create_draft_request("k-r10", None, org, &reply(d5, ACCT_A, Some("not-an-id"))),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (400, "bad_request"),
        "{}",
        r.show()
    );
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), before);

    // The original's ids are not stored anywhere (I-06).
    let hits =
        e.f.canary_hits(&["Orig-77.Canary", "first-reply@example", "root-1@example"])
            .await;
    assert!(hits.is_empty(), "threading ids stored: {hits:?}");
}

/// The attachment parts of a provider copy: (part ID, file name, type, decoded bytes).
fn parts_of(raw: &str) -> Vec<(String, String, String, Vec<u8>)> {
    draft_attachments(raw.as_bytes())
}

fn text_of(raw: &str) -> String {
    draft_text(raw.as_bytes())
}

fn upload(
    draft: &str,
    key: &str,
    base: i64,
    name: &str,
    ty: Option<&str>,
    bytes: &[u8],
) -> wire::Request {
    let encoded: String = name
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b".-_~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    wire::add_draft_attachment_request(draft, base, key, &encoded, None, Some(ORG_A), ty, bytes)
}

fn keep(refs: &[(&str, &str)]) -> Option<Vec<wire::DraftAttachmentRef>> {
    Some(
        refs.iter()
            .map(|(source, part)| wire::DraftAttachmentRef {
                source: if *source == "draft" {
                    wire::DraftAttachmentRefSource::Draft
                } else {
                    wire::DraftAttachmentRefSource::Original
                },
                part_id: (*part).to_owned(),
            })
            .collect(),
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn attachments_reach_the_provider_draft_transiently() {
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let pdf: Vec<u8> = b"%PDF-1.7 Canary-Ek-3b9d\x00\xff\xfe binary"
        .iter()
        .copied()
        .chain((0..=255u8).cycle().take(5000))
        .collect();
    let png: Vec<u8> = b"\x89PNG\r\n\x1a\nCanary-Resim-77aa".to_vec();
    const PDF_NAME: &str = "Rapor şubat Canary-Ad-41f0.pdf";

    let r = call(
        app,
        wire::create_draft_request(
            "a-1",
            None,
            org,
            &create(D1, ACCT_A, content(&[RECIPIENT], SUBJECT, BODY)),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    assert_eq!(r.json()["attachments"], serde_json::json!([]));

    // An uploaded file is the copy's attachment part 2 (next revision); the text stays as it was.
    let r = call(
        app,
        upload(D1, "a-2", 1, PDF_NAME, Some("Application/PDF"), &pdf),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    let j = r.json();
    assert_eq!(j["revision"], 2);
    assert_eq!(
        j["attachments"],
        serde_json::json!([{"part_id": "2", "filename": PDF_NAME, "content_type": "application/pdf", "size": pdf.len()}])
    );
    let raw = e.raw(D1).await;
    assert_eq!(
        parts_of(&raw),
        vec![(
            "2".to_owned(),
            PDF_NAME.to_owned(),
            "application/pdf".to_owned(),
            pdf.clone()
        )]
    );
    assert_eq!(text_of(&raw), BODY);
    assert_eq!(header(&raw, "To"), vec![RECIPIENT]);

    // The same upload from the old revision is stale: 409, the copy is unchanged.
    let r = call(app, upload(D1, "a-3", 1, "x.png", None, &png), U_OWNER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );
    assert_eq!(e.raw(D1).await, raw);

    // A second file (no declared type, a path in its name) follows the first.
    let r = call(
        app,
        upload(D1, "a-4", 2, "../gizli/\u{202e}resim.png", None, &png),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(r.json()["attachments"][1]["filename"], "resim.png");
    assert_eq!(
        r.json()["attachments"][1]["content_type"],
        "application/octet-stream"
    );
    assert_eq!(parts_of(&e.raw(D1).await).len(), 2);

    // An edit that names no parts keeps all of them; the text changes.
    let edit = |key: &str, base: i64, body: &str, refs: Option<Vec<wire::DraftAttachmentRef>>| {
        wire::update_draft_request(
            D1,
            key,
            None,
            org,
            &wire::UpdateDraftRequest {
                attachments: refs,
                original_message_id: None,
                base_revision: base,
                content: content(&[RECIPIENT], SUBJECT, body),
            },
        )
    };
    let r = call(app, edit("a-5", 3, "ikinci metin", None), U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(r.json()["revision"], 4);
    let raw = e.raw(D1).await;
    let parts = parts_of(&raw);
    assert_eq!(parts.len(), 2);
    assert_eq!(parts[0].3, pdf);
    assert_eq!(parts[1].3, png);
    assert_eq!(text_of(&raw), "ikinci metin");

    // An edit keeps exactly the parts it names, in that order (the PDF removed).
    let r = call(
        app,
        edit("a-6", 4, "üçüncü", keep(&[("draft", "3")])),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(r.json()["attachments"][0]["part_id"], "2");
    assert_eq!(r.json()["attachments"][0]["filename"], "resim.png");
    let parts = parts_of(&e.raw(D1).await);
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0].3, png);

    // Unknown parts, original parts without an original, and stale edits are refused; the copy does not move.
    let before = e.raw(D1).await;
    for (key, base, refs, want) in [
        ("a-7", 5, keep(&[("draft", "9")]), (400, "bad_request")),
        ("a-8", 5, keep(&[("original", "2")]), (400, "bad_request")),
        ("a-9", 5, keep(&[("draft", "2.")]), (400, "bad_request")),
        ("a-10", 4, keep(&[("draft", "2")]), (409, "conflict")),
    ] {
        let r = call(app, edit(key, base, "x", refs), U_OWNER_A).await;
        assert_eq!((r.status, r.code().as_str()), want, "{key}: {}", r.show());
    }
    assert_eq!(e.raw(D1).await, before);

    // An empty file is 400, a file over the limit 413, before anything is saved.
    let r = call(app, upload(D1, "a-11", 5, "bos.txt", None, &[]), U_OWNER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (400, "bad_request"),
        "{}",
        r.show()
    );
    let big = vec![7u8; service::draft_parts::MAX_FILE_BYTES + 1];
    let r = call(
        app,
        upload(D1, "a-12", 5, "buyuk.bin", None, &big),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (413, "too_large"),
        "{}",
        r.show()
    );
    drop(big);
    let r = wire::add_draft_attachment_request(D1, 5, "a-13", "%ZZ", None, org, None, b"x");
    let r = call(app, r, U_OWNER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (400, "bad_request"),
        "{}",
        r.show()
    );
    assert_eq!(e.raw(D1).await, before);

    // An edit with an empty list removes every part: the copy is plain text again.
    let r = call(app, edit("a-14", 5, "son", keep(&[])), U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.show());
    let raw = e.raw(D1).await;
    assert!(parts_of(&raw).is_empty());
    assert_eq!(
        header(&raw, "Content-Type"),
        vec!["text/plain; charset=utf-8"]
    );

    // A read-only grantee may not upload (403); another tenant's owner and an unknown draft see 404.
    let r = call(app, upload(D1, "a-15", 6, "x.png", None, &png), U_READER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (403, "scope_required"),
        "{}",
        r.show()
    );
    let r = call(
        app,
        wire::add_draft_attachment_request(D1, 6, "a-16", "x.png", None, Some(ORG_B), None, &png),
        U_OWNER_B,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (404, "not_found"),
        "{}",
        r.show()
    );
    let r = call(
        app,
        upload(D_UNKNOWN, "a-17", 1, "x.png", None, &png),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (404, "not_found"),
        "{}",
        r.show()
    );

    // A forward keeps the original's parts the user chose (here its PDF, not its image).
    e.mail.deliver(
        ORG_A,
        ACCT_A,
        "M0",
        b"Message-ID: <fwd-orig@example.test>\r\nSubject: Ekler\r\nMIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"b1\"\r\n\r\n--b1\r\nContent-Type: text/plain\r\n\r\nmetin\r\n\
--b1\r\nContent-Type: application/pdf; name=\"fatura.pdf\"\r\nContent-Disposition: attachment; filename=\"fatura.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\r\nQ2FuYXJ5LUZhdHVyYS05OWUx\r\n\
--b1\r\nContent-Type: image/png; name=\"logo.png\"\r\nContent-Disposition: attachment; filename=\"logo.png\"\r\n\
Content-Transfer-Encoding: base64\r\n\r\naW1n\r\n--b1--\r\n"
            .to_vec(),
    );
    let forward = wire::CreateDraftRequest {
        attachments: keep(&[("original", "2")]),
        original_message_id: Some(MSG_A[0].to_owned()),
        ..create(D2, ACCT_A, content(&[], "Fwd: Ekler", "bakar mısın"))
    };
    let r = call(
        app,
        wire::create_draft_request("a-18", None, org, &forward),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let raw = e.raw(D2).await;
    assert_eq!(
        parts_of(&raw),
        vec![(
            "2".to_owned(),
            "fatura.pdf".to_owned(),
            "application/pdf".to_owned(),
            b"Canary-Fatura-99e1".to_vec()
        )]
    );
    assert_eq!(header(&raw, "In-Reply-To"), vec!["<fwd-orig@example.test>"]);
    // A new draft has no parts of its own to keep; an original part that does not exist is 400.
    for (key, refs) in [
        ("a-19", keep(&[("draft", "2")])),
        ("a-20", keep(&[("original", "7")])),
    ] {
        let r = call(
            app,
            wire::create_draft_request(
                key,
                None,
                org,
                &wire::CreateDraftRequest {
                    attachments: refs,
                    original_message_id: Some(MSG_A[0].to_owned()),
                    ..create(D3, ACCT_A, content(&[], "s", "b"))
                },
            ),
            U_OWNER_A,
        )
        .await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{key}: {}",
            r.show()
        );
    }

    // No file name or byte reached the database (I-06).
    let hits =
        e.f.canary_hits(&[
            "Canary-Ek-3b9d",
            "Canary-Resim-77aa",
            "Canary-Ad-41f0",
            "Canary-Fatura-99e1",
            "fatura.pdf",
        ])
        .await;
    assert!(hits.is_empty(), "attachment content stored: {hits:?}");
}

/// P12.34: an upload whose answer was lost is retried with the same Idempotency-Key. The retry of the request that
/// saved the draft's current revision is answered with that copy's parts and writes nothing; any other request — a
/// new key, the same key with another file, or a retry after another editor's save — stays `409 conflict`, so a
/// copy someone else wrote is never taken for this upload's own.
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_upload_answer_is_replayed_by_its_key() {
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let file = b"Canary-Ek-p1234 dosya".to_vec();
    let r = call(
        app,
        wire::create_draft_request(
            "u-1",
            None,
            org,
            &create(D2, ACCT_A, content(&[RECIPIENT], SUBJECT, BODY)),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());

    // The upload commits revision 2; its answer is lost.
    let r = call(
        app,
        upload(D2, "u-2", 1, "ek.txt", Some("text/plain"), &file),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    let first = r.json();
    assert_eq!(first["revision"], 2);
    let committed = e.raw(D2).await;

    // The retry of the same request is answered with revision 2 and the same parts; nothing is written again.
    let r = call(
        app,
        upload(D2, "u-2", 1, "ek.txt", Some("text/plain"), &file),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(r.json(), first);
    assert_eq!(e.raw(D2).await, committed);
    assert_eq!(parts_of(&committed).len(), 1);

    // Another request from the same base is not this upload: a new key, or the same key with another file.
    for (key, bytes) in [("u-3", file.clone()), ("u-2", b"Canary-baska".to_vec())] {
        let r = call(
            app,
            upload(D2, key, 1, "ek.txt", Some("text/plain"), &bytes),
            U_OWNER_A,
        )
        .await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (409, "conflict"),
            "{key}: {}",
            r.show()
        );
    }
    assert_eq!(e.raw(D2).await, committed);

    // Another editor saves revision 3: the retry of the upload is a conflict from now on.
    let r = call(
        app,
        wire::update_draft_request(
            D2,
            "u-4",
            None,
            org,
            &wire::UpdateDraftRequest {
                attachments: None,
                original_message_id: None,
                base_revision: 2,
                content: content(&[RECIPIENT], SUBJECT, "baska cihaz"),
            },
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    let edited = e.raw(D2).await;
    let r = call(
        app,
        upload(D2, "u-2", 1, "ek.txt", Some("text/plain"), &file),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );

    // An upload that never ran, retried after another editor's single save from its base, is a conflict too: that
    // save is one revision past the base like a committed upload would be, and it is never taken for one.
    let r = call(
        app,
        upload(D2, "u-5", 3, "ek.txt", Some("text/plain"), &file),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(r.json()["revision"], 4);
    let r = call(
        app,
        upload(D2, "u-6", 3, "ek.txt", Some("text/plain"), &file),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );
    assert_ne!(e.raw(D2).await, edited);
    assert_eq!(parts_of(&e.raw(D2).await).len(), 2);

    // Only a digest is kept, never the key or the file (I-06).
    let marked =
        e.f.count(&format!(
            "SELECT count(*) FROM draft_upload_marks WHERE id = '{D2}'
               AND octet_length(upload_digest) = 32 AND upload_revision = 4"
        ))
        .await;
    assert_eq!(marked, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rich_draft_reaches_the_provider_as_multipart_alternative() {
    use base64::Engine as _;
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    const HTML: &str = "<p dir=\"auto\">Canary-Html-5d1e <strong>kalın</strong></p><p dir=\"auto\"><img src=\"cid:pasted-1@towhom.invalid\"></p>";
    let image = b"\x89PNG\r\n\x1a\nCanary-Satir-9e0c".to_vec();
    let inline = |cid: &str, ty: &str, data: &str| wire::DraftInlinePart {
        content_id: cid.to_owned(),
        content_type: ty.to_owned(),
        data: data.to_owned(),
    };
    let png = base64::engine::general_purpose::STANDARD.encode(&image);
    let rich = |html: Option<&str>, parts: Option<Vec<wire::DraftInlinePart>>| wire::DraftContent {
        body_html: html.map(str::to_owned),
        inline_parts: parts,
        ..content(&[RECIPIENT], SUBJECT, BODY)
    };

    let r = call(
        app,
        wire::create_draft_request(
            "h-1",
            None,
            org,
            &create(
                D1,
                ACCT_A,
                rich(
                    Some(HTML),
                    Some(vec![inline("pasted-1@towhom.invalid", "image/png", &png)]),
                ),
            ),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    assert_eq!(
        r.json()["attachments"],
        serde_json::json!([]),
        "an inline image is not an attachment"
    );
    let raw = e.raw(D1).await;
    assert!(
        header(&raw, "Content-Type")[0].starts_with("multipart/alternative;"),
        "{raw}"
    );
    let bodies = draft_bodies(raw.as_bytes());
    assert_eq!(bodies.len(), 2);
    assert_eq!(bodies[0].0, "plain");
    assert_eq!(bodies[0].1.replace("\r\n", "\n"), BODY);
    assert_eq!(bodies[1].0, "html");
    assert!(
        bodies[1]
            .1
            .contains("Canary-Html-5d1e <strong>kalın</strong>")
    );
    assert_eq!(
        draft_inline_images(raw.as_bytes()),
        vec![("pasted-1@towhom.invalid".to_owned(), true, image.clone())]
    );

    // An uploaded file joins as an attachment; the rich body stays whole.
    let r = call(
        app,
        wire::add_draft_attachment_request(
            D1,
            1,
            "h-2",
            "ek.txt",
            None,
            org,
            Some("text/plain"),
            b"ek",
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(r.json()["attachments"][0]["filename"], "ek.txt");
    let raw = e.raw(D1).await;
    let bodies = draft_bodies(raw.as_bytes());
    assert_eq!(bodies.len(), 2, "{raw}");
    assert!(bodies[1].1.contains("Canary-Html-5d1e"));
    assert_eq!(draft_inline_images(raw.as_bytes()).len(), 1);

    // Inline parts are checked before the provider changes.
    let before = e.raw(D1).await;
    for (key, c) in [
        (
            "h-3",
            rich(None, Some(vec![inline("a@x", "image/png", &png)])),
        ),
        (
            "h-4",
            rich(Some(HTML), Some(vec![inline("a@x", "image/svg+xml", &png)])),
        ),
        (
            "h-5",
            rich(Some(HTML), Some(vec![inline("a@x", "image/png", "%%%")])),
        ),
        (
            "h-6",
            rich(
                Some(HTML),
                Some(vec![inline("a>\r\nBcc: e@x.test", "image/png", &png)]),
            ),
        ),
        (
            "h-7",
            rich(
                Some(HTML),
                Some(vec![
                    inline("a@x", "image/png", &png),
                    inline("a@x", "image/png", &png),
                ]),
            ),
        ),
    ] {
        let r = call(
            app,
            wire::update_draft_request(
                D1,
                key,
                None,
                org,
                &wire::UpdateDraftRequest {
                    attachments: None,
                    original_message_id: None,
                    base_revision: 2,
                    content: c,
                },
            ),
            U_OWNER_A,
        )
        .await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{key}: {}",
            r.show()
        );
    }
    assert_eq!(e.raw(D1).await, before);

    // Back to plain text: the copy is text/plain plus its attachment.
    let r = call(
        app,
        wire::update_draft_request(
            D1,
            "h-8",
            None,
            org,
            &wire::UpdateDraftRequest {
                attachments: None,
                original_message_id: None,
                base_revision: 2,
                content: content(&[RECIPIENT], SUBJECT, BODY),
            },
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    let raw = e.raw(D1).await;
    let bodies = draft_bodies(raw.as_bytes());
    assert_eq!(bodies.len(), 1);
    assert_eq!(bodies[0].0, "plain");

    // Neither the HTML nor the image reaches the database (I-06).
    let hits =
        e.f.canary_hits(&["Canary-Html-5d1e", "Canary-Satir-9e0c", "pasted-1@towhom"])
            .await;
    assert!(hits.is_empty(), "rich content stored: {hits:?}");
}

/// P12.27: a draft at every content limit at once (the most inline images at their largest, subject plus body plus
/// HTML at the 1 MiB content limit, written in characters JSON escapes to two bytes) fits the draft routes' body cap,
/// on create and on update, so a pending send of such a draft is not refused by the transport; one byte past the
/// cap is still refused before the provider changes.
#[tokio::test(flavor = "multi_thread")]
async fn a_draft_at_every_inline_limit_fits_the_draft_body_cap() {
    use base64::Engine as _;
    use service::drafts::{MAX_CONTENT_BYTES, MAX_INLINE_BYTES, MAX_INLINE_PARTS};
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let cids: Vec<String> = (0..MAX_INLINE_PARTS)
        .map(|i| format!("pasted-{i:02}@towhom.invalid"))
        .collect();
    let html: String = cids
        .iter()
        .map(|c| format!("<p dir=\"auto\"><img src=\"cid:{c}\"></p>"))
        .collect();
    let subject = "Sınır taslağı \"tırnak\"";
    // Quotes escape to `\"`: the body doubles in JSON.
    let body = "\"".repeat(MAX_CONTENT_BYTES - subject.len() - html.len());
    let parts = |seed: u8| -> Vec<wire::DraftInlinePart> {
        cids.iter()
            .enumerate()
            .map(|(i, c)| {
                let mut image = vec![seed.wrapping_add(i as u8); MAX_INLINE_BYTES];
                image[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
                wire::DraftInlinePart {
                    content_id: c.clone(),
                    content_type: "image/png".to_owned(),
                    data: base64::engine::general_purpose::STANDARD.encode(&image),
                }
            })
            .collect()
    };
    let full = |seed: u8| wire::DraftContent {
        body_html: Some(html.clone()),
        inline_parts: Some(parts(seed)),
        ..content(&[RECIPIENT], subject, &body)
    };

    let req = wire::create_draft_request("cap-1", None, org, &create(D1, ACCT_A, full(1)));
    let json_len = req.body.as_ref().expect("json").len();
    assert!(
        json_len > 4 * 1024 * 1024,
        "the case must exceed the former 4 MiB cap: {json_len}"
    );
    assert!(json_len <= server_api::http::MAX_DRAFT_BODY, "{json_len}");
    let r = call(app, req, U_OWNER_A).await;
    assert_eq!(r.status, 201, "{}", r.show());
    let images = draft_inline_images(e.raw(D1).await.as_bytes());
    assert_eq!(images.len(), MAX_INLINE_PARTS);
    assert!(
        images
            .iter()
            .all(|(_, inline, b)| *inline && b.len() == MAX_INLINE_BYTES)
    );

    // The same size on update (the outbox replays edits as PATCH).
    let update = |c: wire::DraftContent| wire::UpdateDraftRequest {
        attachments: None,
        original_message_id: None,
        base_revision: 1,
        content: c,
    };
    let r = call(
        app,
        wire::update_draft_request(D1, "cap-2", None, org, &update(full(2))),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    let images = draft_inline_images(e.raw(D1).await.as_bytes());
    assert_eq!(images.len(), MAX_INLINE_PARTS);
    assert_eq!(images[0].2[8], 2, "the update replaced the images");

    // Past the cap (valid JSON padded with whitespace) the transport still refuses, and nothing changes.
    let before = e.raw(D1).await;
    let mut req = wire::update_draft_request(D1, "cap-3", None, org, &update(full(3)));
    let json = req.body.as_mut().expect("json");
    let pad = server_api::http::MAX_DRAFT_BODY + 1 - json.len();
    json.push_str(&" ".repeat(pad));
    let r = call(app, req, U_OWNER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (400, "bad_request"),
        "{}",
        r.show()
    );
    assert_eq!(e.raw(D1).await, before);
}

/// P12.28: in-limit content that JSON escapes at its worst (six bytes per byte: a control character such as U+0001
/// is written `\u0001`) next to the most inline images at their largest still fits the draft routes' body cap, so
/// the service's own limits decide (not a `400` for malformed JSON from the transport).
#[tokio::test(flavor = "multi_thread")]
async fn content_at_the_worst_json_escaping_fits_the_draft_body_cap() {
    use base64::Engine as _;
    use service::drafts::{MAX_CONTENT_BYTES, MAX_INLINE_BYTES, MAX_INLINE_PARTS};
    let e = env().await;
    let app = &e.app;
    let cids: Vec<String> = (0..MAX_INLINE_PARTS)
        .map(|i| format!("ctl-{i:02}@towhom.invalid"))
        .collect();
    let html: String = cids
        .iter()
        .map(|c| format!("<p><img src=\"cid:{c}\"></p>"))
        .collect();
    let subject = "Kontrol karakterleri \u{1}";
    let body = "\u{1}".repeat(MAX_CONTENT_BYTES - subject.len() - html.len());
    let parts: Vec<wire::DraftInlinePart> = cids
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let mut image = vec![i as u8; MAX_INLINE_BYTES];
            image[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
            wire::DraftInlinePart {
                content_id: c.clone(),
                content_type: "image/png".to_owned(),
                data: base64::engine::general_purpose::STANDARD.encode(&image),
            }
        })
        .collect();
    let c = wire::DraftContent {
        body_html: Some(html.clone()),
        inline_parts: Some(parts),
        ..content(&[RECIPIENT], subject, &body)
    };
    let req = wire::create_draft_request("ctl-1", None, Some(ORG_A), &create(D1, ACCT_A, c));
    let json_len = req.body.as_ref().expect("json").len();
    assert!(
        json_len > 6 * 800 * 1024,
        "the content must be escaped to six bytes per byte: {json_len}"
    );
    assert!(json_len <= server_api::http::MAX_DRAFT_BODY, "{json_len}");
    let r = call(app, req, U_OWNER_A).await;
    assert_eq!(r.status, 201, "{}", r.show());
    let images = draft_inline_images(e.raw(D1).await.as_bytes());
    assert_eq!(images.len(), MAX_INLINE_PARTS);
}

/// P12.33: an encoder that escapes `/` as `\/` (valid JSON) doubles base64 data that is all `/`. The most inline
/// images at their largest, each almost all `/` in base64, next to content at the six-bytes-per-byte worst case,
/// still fit the draft routes' body cap, so the service decides (not a `400` for malformed JSON from the transport).
#[tokio::test(flavor = "multi_thread")]
async fn inline_data_with_escaped_slashes_fits_the_draft_body_cap() {
    use base64::Engine as _;
    use service::drafts::{MAX_CONTENT_BYTES, MAX_INLINE_BYTES, MAX_INLINE_PARTS};
    let e = env().await;
    let app = &e.app;
    let cids: Vec<String> = (0..MAX_INLINE_PARTS)
        .map(|i| format!("slash/{i:02}@towhom.invalid"))
        .collect();
    let html: String = cids
        .iter()
        .map(|c| format!("<p><img src=\"cid:{c}\"></p>"))
        .collect();
    let subject = "Eğik çizgi \u{1}";
    let body = "\u{1}".repeat(MAX_CONTENT_BYTES - subject.len() - html.len());
    let parts: Vec<wire::DraftInlinePart> = cids
        .iter()
        .map(|c| {
            // 0xFF bytes are `/` in base64; only the PNG signature is not.
            let mut image = vec![0xFF; MAX_INLINE_BYTES];
            image[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
            wire::DraftInlinePart {
                content_id: c.clone(),
                content_type: "image/png".to_owned(),
                data: base64::engine::general_purpose::STANDARD.encode(&image),
            }
        })
        .collect();
    let c = wire::DraftContent {
        body_html: Some(html.clone()),
        inline_parts: Some(parts),
        ..content(&[RECIPIENT], subject, &body)
    };
    let mut req = wire::create_draft_request("slash-1", None, Some(ORG_A), &create(D1, ACCT_A, c));
    let json = req.body.as_mut().expect("json");
    let slashes = json.matches('/').count();
    *json = json.replace('/', "\\/");
    serde_json::from_str::<serde_json::Value>(json).expect("still valid JSON");
    let json_len = json.len();
    assert!(
        slashes > MAX_INLINE_PARTS * (MAX_INLINE_BYTES / 3 * 4 - 16),
        "the inline data must be almost all `/`: {slashes}"
    );
    assert!(
        json_len > 23 * 1024 * 1024 + 256 * 1024,
        "the case must exceed the former 23.2 MiB cap: {json_len}"
    );
    assert!(json_len <= server_api::http::MAX_DRAFT_BODY, "{json_len}");
    let r = call(app, req, U_OWNER_A).await;
    assert_eq!(r.status, 201, "{}", r.show());
    let images = draft_inline_images(e.raw(D1).await.as_bytes());
    assert_eq!(images.len(), MAX_INLINE_PARTS);
    assert!(
        images
            .iter()
            .all(|(_, inline, b)| *inline && b.len() == MAX_INLINE_BYTES && b[100] == 0xFF)
    );
}

/// P20.06: the client's undo delay is the only one: it sends `undo_window_seconds: 0` when its own hold is over.
#[tokio::test(flavor = "multi_thread")]
async fn the_undo_window_comes_from_the_request() {
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let drafts = [D1, D2, D3];
    for d in drafts {
        let c = create(d, ACCT_A, content(&[RECIPIENT], SUBJECT, BODY));
        let r = call(
            app,
            wire::create_draft_request(&format!("c-{d}"), None, org, &c),
            U_OWNER_A,
        )
        .await;
        assert_eq!(r.status, 201, "{}", r.show());
    }
    let body = |window: Option<i64>, at: Option<&str>| wire::SendDraftRequest {
        undo_window_seconds: window,
        ..send_body(1, at)
    };
    let send = async |draft: &str, key: &str, body: wire::SendDraftRequest| {
        call(
            app,
            wire::send_draft_request(draft, key, None, org, &body),
            U_OWNER_A,
        )
        .await
    };
    // Refused before anything is recorded.
    for (window, at) in [
        (Some(-1), None),
        (Some(31), None),
        (Some(0), Some("2030-01-01T00:00:00Z")),
        (Some(10), Some("2030-01-01T00:00:00Z")),
    ] {
        let r = send(D1, "bad", body(window, at)).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{window:?} {at:?}: {}",
            r.show()
        );
    }
    // How long after the request the send is due, in whole seconds.
    let mut first = String::new();
    for (draft, window, seconds) in [(D1, Some(0), 0), (D2, None, 10), (D3, Some(30), 30)] {
        let r = send(draft, &format!("s-{draft}"), body(window, None)).await;
        assert_eq!(r.status, 202, "{}", r.show());
        assert_eq!(r.json()["send_state"], "pending_undo");
        let op = r.json()["operation_id"].as_str().expect("id").to_owned();
        let due = e
            .f
            .count(&format!(
                "SELECT round(extract(epoch FROM due_at - created_at))::bigint FROM operation_dedupe WHERE id = '{op}'"
            ))
            .await;
        assert_eq!(due, seconds, "{window:?}");
        if draft == D1 {
            first = op;
        }
    }
    // The window is not part of the payload: a replay without it (or with another) is the first operation.
    for window in [None, Some(5)] {
        let r = send(D1, &format!("s-{D1}"), body(window, None)).await;
        assert_eq!(
            (r.status, r.json()["operation_id"].as_str()),
            (202, Some(first.as_str())),
            "{}",
            r.show()
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_deleted_draft_goes_to_trash_and_only_its_owner_can_delete_it() {
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let save = async |draft: &str| {
        let r = call(
            app,
            wire::create_draft_request(
                &format!("c-{draft}"),
                None,
                org,
                &create(draft, ACCT_A, content(&[RECIPIENT], SUBJECT, BODY)),
            ),
            U_OWNER_A,
        )
        .await;
        assert_eq!(r.status, 201, "{}", r.show());
    };
    let delete = async |draft: &str, user: &str, org: Option<&str>| {
        let r = call(
            app,
            wire::delete_draft_request(draft, "k-del", None, org),
            user,
        )
        .await;
        (r.status, r.code())
    };
    let is = |status: u16, code: &str| (status, code.to_owned());
    let places = || {
        (
            e.mail.draft_count(ORG_A, ACCT_A),
            e.mail.trash_count(ORG_A, ACCT_A),
        )
    };
    for d in [D1, D2, D3] {
        save(d).await;
    }

    // Nobody but a member with a draft grant: another tenant and an ungranted member see nothing, a reader may not.
    for o in [Some(ORG_B), Some(ORG_A)] {
        assert_eq!(delete(D1, U_OWNER_B, o).await, is(404, "not_found"));
    }
    assert_eq!(delete(D1, U_NOGRANT_A, org).await, is(404, "not_found"));
    assert_eq!(delete(D1, U_READER_A, org).await, is(403, "scope_required"));
    // An agent never deletes (I-08), also with the scope that lets it write drafts.
    let grant = call(
        app,
        wire::create_agent_grant_request(
            "g-del",
            None,
            org,
            &wire::AgentGrantCreate {
                principal_id: "Asistan".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: vec!["mail:draft".to_owned(), "mail:delete".to_owned()],
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        U_OWNER_A,
    )
    .await;
    let agent = grant.json()["token"].as_str().expect("token").to_owned();
    let read = call_with(app, wire::get_draft_request(D1, None, None, None), &agent).await;
    assert_eq!(read.status, 200, "the agent reads it: {}", read.show());
    let r = call_with(
        app,
        wire::delete_draft_request(D1, "k-a", None, None),
        &agent,
    )
    .await;
    assert_eq!((r.status, r.code()), is(403, "scope_required"));
    assert_eq!(places(), (3, 0), "nothing moved");

    // The owner: the copy is in Trash and the draft is unknown.
    let r = call(
        app,
        wire::delete_draft_request(D1, "k-1", None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.json()["draft_id"].as_str()),
        (200, Some(D1)),
        "{}",
        r.show()
    );
    assert_eq!(places(), (2, 1));
    assert_eq!(delete(D1, U_OWNER_A, org).await, is(404, "not_found"));
    let r = call(app, wire::get_draft_request(D1, None, None, org), U_OWNER_A).await;
    assert_eq!((r.status, r.code()), is(404, "not_found"));
    assert_eq!(places(), (2, 1), "a repeat moves nothing");

    // Held by a send: refused, nothing moves. Once cancelled it can go, with the ended send.
    let r = call(
        app,
        wire::send_draft_request(D2, "s-1", None, org, &send_body(1, None)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.show());
    let op = r.json()["operation_id"].as_str().expect("op").to_owned();
    assert_eq!(delete(D2, U_OWNER_A, org).await, is(409, "conflict"));
    assert_eq!(places(), (2, 1));
    let r = call(
        app,
        wire::cancel_operation_request(&op, "c-1", None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(delete(D2, U_OWNER_A, org).await, is(200, ""));
    assert_eq!(places(), (1, 2));

    // The provider cannot be reached: 503, the draft stays and can be deleted later.
    e.mail.fail_next_apply(ORG_A, ACCT_A);
    assert_eq!(
        delete(D3, U_OWNER_A, org).await,
        is(503, "provider_unavailable")
    );
    let r = call(app, wire::get_draft_request(D3, None, None, org), U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.show());

    // Gone at the provider meanwhile (deleted in another mail program): 404, and no reference is left.
    e.mail
        .move_to_trash(ORG_A, ACCT_A, &e.provider_key(D3).await)
        .await;
    assert_eq!(delete(D3, U_OWNER_A, org).await, is(404, "not_found"));
    assert_eq!(e.f.count("SELECT count(*) FROM provider_drafts").await, 0);
    assert_eq!(places(), (0, 3));
}

/// P21.13: a mailbox without a Trash folder refuses the move every time. The answer says so, or the client asks forever.
#[tokio::test(flavor = "multi_thread")]
async fn a_draft_delete_the_provider_refuses_for_good_is_not_retryable() {
    use domain::error::ProviderErrorKind as Kind;
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let r = call(
        app,
        wire::create_draft_request(
            "c-1",
            None,
            org,
            &create(D1, ACCT_A, content(&[RECIPIENT], SUBJECT, BODY)),
        ),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    for (kind, status, code, retryable) in [
        (Kind::Unsupported, 400, "bad_request", false),
        (Kind::PermissionDenied, 400, "bad_request", false),
        (Kind::Permanent, 400, "bad_request", false),
        // These pass, or the user can end them: the deletion waits.
        (Kind::Transient, 503, "provider_unavailable", true),
        (Kind::RateLimited, 503, "provider_unavailable", true),
        (Kind::Conflict, 503, "provider_unavailable", true),
        (Kind::CursorInvalid, 503, "provider_unavailable", true),
        (Kind::Unauthorized, 503, "provider_unavailable", true),
    ] {
        e.mail.refuse_next_apply(ORG_A, ACCT_A, kind);
        let r = call(
            app,
            wire::delete_draft_request(D1, "k-del", None, org),
            U_OWNER_A,
        )
        .await;
        assert_eq!(
            (
                r.status,
                r.code().as_str(),
                r.json()["error"]["retryable"].as_bool()
            ),
            (status, code, Some(retryable)),
            "{kind:?}: {}",
            r.show()
        );
        // Nothing changed: the copy and the draft stay.
        assert_eq!(
            (
                e.mail.draft_count(ORG_A, ACCT_A),
                e.mail.trash_count(ORG_A, ACCT_A)
            ),
            (1, 0),
            "{kind:?}"
        );
        let r = call(app, wire::get_draft_request(D1, None, None, org), U_OWNER_A).await;
        assert_eq!(r.status, 200, "{kind:?}: {}", r.show());
    }
    // Once the provider takes it, the same request succeeds.
    let r = call(
        app,
        wire::delete_draft_request(D1, "k-del", None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
}

fn save(
    base: i64,
    body: &str,
    keep: Option<Vec<wire::DraftAttachmentRef>>,
) -> wire::UpdateDraftRequest {
    wire::UpdateDraftRequest {
        attachments: keep,
        original_message_id: None,
        base_revision: base,
        content: content(&[RECIPIENT], SUBJECT, body),
    }
}

/// P21.15: `getDraft` with the key of an update whose answer was lost says whether that update made the current
/// revision (`attachments` present, the parts of that copy) and never takes another request's, member's or later save
/// for it.
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_update_answer_is_settled_by_its_key() {
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let file = b"Canary-Ek-p2115".to_vec();
    let made = create(D1, ACCT_A, content(&[RECIPIENT], SUBJECT, BODY));
    let r = call(
        app,
        wire::create_draft_request("s-1", None, org, &made),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());
    let up = upload(D1, "s-2", 1, "ek.txt", Some("text/plain"), &file);
    assert_eq!(call(app, up, U_OWNER_A).await.status, 200);
    let whose = async |key: &str, user: &str| {
        let r = call(app, wire::get_draft_request(D1, Some(key), None, org), user).await;
        assert_eq!(r.status, 200, "{key}: {}", r.show());
        (
            r.json()["revision"].as_i64(),
            r.json().get("attachments").cloned(),
        )
    };

    // Before the update runs its key is nobody's, and an upload's key is not an update's.
    assert_eq!(whose("s-3", U_OWNER_A).await, (Some(2), None));
    assert_eq!(whose("s-2", U_OWNER_A).await, (Some(2), None));

    // The update commits revision 3; its answer is lost. Its key names it, with the parts of the new copy.
    let edit = save(2, "ikinci", keep(&[("draft", "2")]));
    let r = call(
        app,
        wire::update_draft_request(D1, "s-3", None, org, &edit),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    let committed = e.raw(D1).await;
    let parts = Some(r.json()["attachments"].clone());
    assert_eq!(whose("s-3", U_OWNER_A).await, (Some(3), parts));
    assert_eq!(e.raw(D1).await, committed, "reading writes nothing");
    assert_eq!(whose("s-4", U_OWNER_A).await, (Some(3), None));
    assert_eq!(
        whose("s-3", U_TEAM_A).await,
        (Some(3), None),
        "another member's key"
    );
    let r = call(app, wire::get_draft_request(D1, None, None, org), U_OWNER_A).await;
    assert!(r.json().get("attachments").is_none(), "{}", r.show());

    // The request itself, sent again, stays a conflict: nothing is written twice.
    let r = call(
        app,
        wire::update_draft_request(D1, "s-3", None, org, &edit),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );

    // A request refused as stale is never the current revision's.
    assert_eq!(whose("s-3", U_OWNER_A).await.0, Some(3));
    let stale = save(2, "geç kalan", None);
    let r = call(
        app,
        wire::update_draft_request(D1, "s-5", None, org, &stale),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 409, "{}", r.show());
    assert_eq!(whose("s-5", U_OWNER_A).await, (Some(3), None));

    // Another save makes revision 4: the lost update is not the current copy any more.
    let other = save(3, "başka cihaz", Some(Vec::new()));
    let r = call(
        app,
        wire::update_draft_request(D1, "s-6", None, org, &other),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(whose("s-3", U_OWNER_A).await, (Some(4), None));
    assert_eq!(
        whose("s-6", U_OWNER_A).await,
        (Some(4), Some(serde_json::json!([])))
    );

    // A key no request can have is refused.
    let long = "k".repeat(256);
    let r = call(
        app,
        wire::get_draft_request(D1, Some(&long), None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (400, "bad_request"),
        "{}",
        r.show()
    );

    // A draft a send holds says so, and names no parts.
    let r = call(
        app,
        wire::send_draft_request(D1, "s-7", None, org, &send_body(4, None)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.show());
    let r = call(
        app,
        wire::get_draft_request(D1, Some("s-6"), None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.json()["held"], true, "{}", r.show());
    assert!(r.json().get("attachments").is_none(), "{}", r.show());
}

/// P21.15: a caller whose connection drops during the save does not stop it between the provider and the store, which
/// would leave the new copy in Drafts beside the one the backend knows.
#[tokio::test(flavor = "multi_thread")]
async fn a_dropped_connection_does_not_leave_a_save_half_done() {
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let made = create(D1, ACCT_A, content(&[RECIPIENT], SUBJECT, BODY));
    let r = call(
        app,
        wire::create_draft_request("d-1", None, org, &made),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());

    // The store waits after the provider took the new copy; the caller goes away meanwhile.
    let lock = format!("SELECT 1 FROM provider_drafts WHERE id = '{D1}' FOR UPDATE");
    let held = e.f.exec_held(&lock).await;
    let edit = save(1, "kopan bağlantı", Some(Vec::new()));
    let request = call(
        app,
        wire::update_draft_request(D1, "d-2", None, org, &edit),
        U_OWNER_A,
    );
    let gone = tokio::time::timeout(std::time::Duration::from_secs(2), request).await;
    assert!(gone.is_err(), "the save waited for the store");
    held.rollback().await.expect("unlock");

    let mut own = serde_json::Value::Null;
    for _ in 0..100 {
        let r = call(
            app,
            wire::get_draft_request(D1, Some("d-2"), None, org),
            U_OWNER_A,
        )
        .await;
        own = r.json();
        if own["revision"] == 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(own["revision"], 2, "{own}");
    assert_eq!(own["attachments"], serde_json::json!([]), "{own}");
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 1);
    assert!(text_of(&e.raw(D1).await).contains("kopan bağlantı"));
}

/// P23.20: the first save of a draft whose caller is gone (the app was closed, the network changed) is finished too. The
/// client asks again with the same draft ID meanwhile: it waits, is told that the draft exists, and there is one copy.
#[tokio::test(flavor = "multi_thread")]
async fn a_first_save_whose_caller_is_gone_leaves_one_copy() {
    let e = env().await;
    let org = Some(ORG_A);
    // Reads go on, a new row waits: the provider has the copy, the store does not know it yet.
    let held =
        e.f.exec_held("LOCK TABLE provider_drafts IN EXCLUSIVE MODE")
            .await;
    let made = create(D1, ACCT_A, content(&[RECIPIENT], SUBJECT, BODY));
    let first = wire::create_draft_request("c-1", None, org, &made);
    let wait = std::time::Duration::from_secs(2);
    let gone = tokio::time::timeout(wait, call(&e.app, first, U_OWNER_A)).await;
    assert!(gone.is_err(), "the save waited for the store");
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 1);

    let again = wire::create_draft_request("c-2", None, org, &made);
    let app = e.app.clone();
    let second = tokio::spawn(async move { call(&app, again, U_OWNER_A).await });
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    assert!(!second.is_finished(), "it waits for the running save");
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 1, "no second copy");
    held.rollback().await.expect("unlock");
    let r = tokio::time::timeout(std::time::Duration::from_secs(20), second)
        .await
        .expect("answered once the save is done")
        .expect("join");
    let code = r.code();
    assert_eq!((r.status, code.as_str()), (409, "conflict"), "{}", r.show());
    let r = call(
        &e.app,
        wire::get_draft_request(D1, None, None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.json()["revision"], 1, "{}", r.show());
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 1);
}

/// P21.16: what a second request finds while a save of the draft is still running: the provider has the new copy, the
/// store does not know it yet, and the caller of the save is gone. Returns the answer to `request`, sent meanwhile.
async fn during_a_running_save(e: &Env, key: &str, base: i64, request: wire::Request) -> Reply {
    let lock = format!("SELECT 1 FROM provider_drafts WHERE id = '{D1}' FOR UPDATE");
    let held = e.f.exec_held(&lock).await;
    let edit = save(base, "süren kayıt", Some(Vec::new()));
    let running = wire::update_draft_request(D1, key, None, Some(ORG_A), &edit);
    let wait = std::time::Duration::from_secs(2);
    let gone = tokio::time::timeout(wait, call(&e.app, running, U_OWNER_A)).await;
    assert!(gone.is_err(), "the save waited for the store");
    let app = e.app.clone();
    let second = tokio::spawn(async move { call(&app, request, U_OWNER_A).await });
    // Long enough for it to reach the provider if nothing held it back.
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    assert!(!second.is_finished(), "it waits for the running save");
    held.rollback().await.expect("unlock");
    tokio::time::timeout(std::time::Duration::from_secs(20), second)
        .await
        .expect("answered once the save is done")
        .expect("join")
}

/// P21.16: the writers of one draft take turns, so a request sent while a save of it still runs leaves no second copy in
/// Drafts and loses none: a retry and a send are refused as stale, a delete takes the copy the save made.
#[tokio::test(flavor = "multi_thread")]
async fn a_request_during_a_running_save_leaves_no_second_copy() {
    let e = env().await;
    let app = &e.app;
    let org = Some(ORG_A);
    let made = create(D1, ACCT_A, content(&[RECIPIENT], SUBJECT, BODY));
    let r = call(
        app,
        wire::create_draft_request("r-1", None, org, &made),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.show());

    // The retry of the update, under a key of its own as the client sends it.
    let retry = save(1, "yeniden denenen", Some(Vec::new()));
    let retry = wire::update_draft_request(D1, "r-3", None, org, &retry);
    let r = during_a_running_save(&e, "r-2", 1, retry).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 1, "after a retry");
    assert!(text_of(&e.raw(D1).await).contains("süren kayıt"));
    // The lost save is known by its key, so the client goes on from it.
    let r = call(
        app,
        wire::get_draft_request(D1, Some("r-2"), None, org),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.json()["revision"], 2, "{}", r.show());
    assert_eq!(r.json()["attachments"], serde_json::json!([]));

    // A file added from the revision the save replaces.
    let file = upload(D1, "r-5", 2, "ek.txt", Some("text/plain"), b"ek");
    let r = during_a_running_save(&e, "r-4", 2, file).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 1, "after an upload");

    // A send of that revision: refused, not recorded for a copy that is gone.
    let send = wire::send_draft_request(D1, "r-7", None, org, &send_body(3, None));
    let r = during_a_running_save(&e, "r-6", 3, send).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 1, "after a send");
    let r = call(app, wire::get_draft_request(D1, None, None, org), U_OWNER_A).await;
    assert_eq!(r.json()["revision"], 4, "{}", r.show());
    assert_eq!(r.json()["held"], false, "{}", r.show());

    // A delete takes the copy the save made to Trash.
    let delete = wire::delete_draft_request(D1, "r-9", None, org);
    let r = during_a_running_save(&e, "r-8", 4, delete).await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), 0, "after a delete");
    assert_eq!(e.mail.trash_count(ORG_A, ACCT_A), 1);
}
