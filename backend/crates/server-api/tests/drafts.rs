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
//! * a read-only grantee is 403 everywhere, a draft-only grantee may draft but not send (403); another tenant, an
//!   ungranted member or a foreign draft/operation answers exactly like an unknown one (cross-tenant negatives);
//! * header injection through an address or the subject cannot add a header; bad input is 400; a provider failure
//!   is 503 and records nothing; without the draft configuration every call is 503.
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
    }
}

fn create(draft: &str, account: &str, c: wire::DraftContent) -> wire::CreateDraftRequest {
    wire::CreateDraftRequest {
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
    let r = call(app, wire::get_draft_request(D1, None, org), U_OWNER_A).await;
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
    let r = call(app, wire::get_draft_request(D1, None, org), U_OWNER_A).await;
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
    let r = call(app, wire::get_draft_request(D1, None, org), U_OWNER_A).await;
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
        call(app, wire::get_draft_request(D1, None, org), U_READER_A).await,
        call(
            app,
            wire::update_draft_request(
                D1,
                "k",
                None,
                org,
                &wire::UpdateDraftRequest {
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
        let get = call(app, wire::get_draft_request(D1, None, o), U_OWNER_B).await;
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
    let r = call(app, wire::get_draft_request(D3, None, org), U_OWNER_A).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    // The personal owner and an outsider see nothing of A.
    for user in [U_PERSONAL, U_OUTSIDER] {
        let r = call(app, wire::get_draft_request(D1, None, None), user).await;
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
        wire::get_draft_request("not-a-uuid", None, org),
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
    let r = call(app, wire::get_draft_request(D3, None, org), U_OWNER_A).await;
    assert_eq!(r.status, 404);

    // Without the draft configuration every call is 503.
    let bare = router(e.f.service.clone(), InstanceConfig::default());
    let r = call(&bare, wire::get_draft_request(D1, None, org), U_OWNER_A).await;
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
