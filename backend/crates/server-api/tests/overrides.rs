// SPDX-License-Identifier: AGPL-3.0-only
//! P10.01 acceptance: the classification override endpoint (`POST /v1/classifications/{message_id}/override`) over
//! the shared service layer, against PostgreSQL.
//!
//! Expected behaviour comes from blueprint §4.3 / §10.5, docs/product/smart-boxes.md ("User overrides are final …
//! the newest explicit override wins … corrections apply immediately and only to that user"), ADR-0019 (I-07) and
//! contracts/openapi.yaml — not from the implementation:
//!
//! * VIP on one message makes every message of that sender Important for the caller at once, with `vip_sender` and
//!   `provenance: user_override`; another member keeps the model's decision;
//! * a read-only grantee may set their own overrides (view state, not a mailbox change);
//! * clearing restores the model's decision; a category correction is answered back;
//! * malformed requests (correction without importance, value on a sender kind, sender kind for a message without
//!   a sender, no Idempotency-Key) are 400; an ungranted member, another tenant, a deleted or foreign message 404;
//! * nothing reaches the provider (I-07): no action job, no change-feed entry, flags and folders unchanged.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

const ENVELOPE: &str = "decode('01' || repeat('00', 60), 'hex')";

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn code(&self) -> String {
        serde_json::from_slice::<serde_json::Value>(&self.body).unwrap_or_default()["error"]["code"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    }

    fn priority(&self) -> wire::MessagePriority {
        assert_eq!(self.status, 200, "{}", String::from_utf8_lossy(&self.body));
        serde_json::from_slice(&self.body).expect("priority")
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

fn body(kind: wire::OverrideKind) -> wire::OverrideRequest {
    wire::OverrideRequest {
        kind,
        clear: None,
        importance: None,
        categories: None,
        tasks: None,
    }
}

async fn post(
    app: &Router,
    user: &str,
    org: &str,
    message: &str,
    b: &wire::OverrideRequest,
) -> Reply {
    // A fresh Idempotency-Key per request: each post is a new user choice, not a retry.
    static KEYS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let key = format!(
        "k-{}",
        KEYS.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    keyed(app, user, org, message, &key, b).await
}

async fn keyed(
    app: &Router,
    user: &str,
    org: &str,
    message: &str,
    key: &str,
    b: &wire::OverrideRequest,
) -> Reply {
    call(
        app,
        wire::change_classification_override_request(message, key, None, Some(org), b),
        user,
    )
    .await
}

async fn decision(f: &ApiFixture, user: &str, message: &str) -> (String, String) {
    for dec in ["important", "not_important", "needs_review", "pending"] {
        for prov in ["model", "user_override"] {
            let n = f
                .count(&format!(
                    "SELECT count(*) FROM priorities WHERE user_id = '{user}' AND message_id = '{message}'
                        AND decision = '{dec}' AND provenance = '{prov}'"
                ))
                .await;
            if n == 1 {
                return d(dec, prov);
            }
        }
    }
    panic!("no priority row for {user} {message}");
}

fn d(decision: &str, provenance: &str) -> (String, String) {
    (decision.to_owned(), provenance.to_owned())
}

/// Provider-visible state and provider-bound work: flags, folder locations, action jobs, change-feed entries.
async fn provider_side(f: &ApiFixture) -> (i64, i64, i64, i64) {
    (
        f.count("SELECT coalesce(sum(flags), 0)::bigint FROM messages")
            .await,
        f.count("SELECT count(*) FROM message_locations").await,
        f.count("SELECT count(*) FROM jobs").await,
        // P10.10: an override announces the moved priority rows to the user's devices (`priority.updated`); that is
        // the backend → client feed, not provider state. Every other change kind still counts.
        f.count("SELECT count(*) FROM change_log WHERE kind <> 'priority.updated'")
            .await,
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn overrides_over_http() {
    let f = ApiFixture::start().await.expect("fixture");
    // MSG_A[0] and MSG_A[1] come from one sender; MSG_A[2] has none. The model decided "needs review" for the
    // owner on both and for the reader on MSG_A[1].
    let mut sql = String::from(
        "INSERT INTO participants (id, organization_id, mailbox_account_id, message_id, role, position, address_enc,
                                   keyed_lookup_hash, lookup_key_version) VALUES ",
    );
    sql += &[MSG_A[0], MSG_A[1]]
        .iter()
        .map(|m| {
            format!(
                "(uuidv7(), '{ORG_A}', '{ACCT_A}', '{m}', 'from', 0, {ENVELOPE}, decode(repeat('5a', 32), 'hex'), 1)"
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    sql += ";\nINSERT INTO priorities (id, organization_id, user_id, mailbox_account_id, message_id, decision,
                                       reason_codes, model_decision, model_reason_codes, message_revision) VALUES ";
    sql += &[
        (U_OWNER_A, MSG_A[0]),
        (U_OWNER_A, MSG_A[1]),
        (U_READER_A, MSG_A[1]),
    ]
    .iter()
    .map(|(u, m)| {
        format!(
            "(uuidv7(), '{ORG_A}', '{u}', '{ACCT_A}', '{m}', 'needs_review', '{{deadline}}', 'needs_review',
              '{{deadline}}', 1)"
        )
    })
    .collect::<Vec<_>>()
    .join(", ");
    f.exec(&sql).await;
    let before = provider_side(&f).await;
    let app = router(f.service.clone(), InstanceConfig::default());

    // VIP: the named message and the sender's other message are Important for the owner at once.
    let p = post(
        &app,
        U_OWNER_A,
        ORG_A,
        MSG_A[0],
        &body(wire::OverrideKind::Vip),
    )
    .await
    .priority();
    assert_eq!(p.message_id, MSG_A[0]);
    assert_eq!(p.decision, wire::ImportanceDecision::Important);
    assert_eq!(p.reasons, vec!["vip_sender", "deadline"]);
    assert_eq!(p.provenance, wire::Provenance::UserOverride);
    assert_eq!(
        decision(&f, U_OWNER_A, MSG_A[1]).await,
        d("important", "user_override")
    );
    // The reader's view is theirs: untouched by the owner's choice.
    assert_eq!(
        decision(&f, U_READER_A, MSG_A[1]).await,
        d("needs_review", "model")
    );

    // A read-only grantee sets their own choice; the owner's stays.
    let p = post(
        &app,
        U_READER_A,
        ORG_A,
        MSG_A[1],
        &body(wire::OverrideKind::NeverImportant),
    )
    .await
    .priority();
    assert_eq!(
        (p.decision, p.reasons.len()),
        (wire::ImportanceDecision::NotImportant, 0)
    );
    assert_eq!(
        decision(&f, U_OWNER_A, MSG_A[1]).await,
        d("important", "user_override")
    );

    // Clearing the VIP restores the model's decision for both of the owner's messages.
    let p = post(
        &app,
        U_OWNER_A,
        ORG_A,
        MSG_A[1],
        &wire::OverrideRequest {
            clear: Some(true),
            ..body(wire::OverrideKind::Vip)
        },
    )
    .await
    .priority();
    assert_eq!(
        (p.decision, p.provenance, p.reasons),
        (
            wire::ImportanceDecision::NeedsReview,
            wire::Provenance::Model,
            vec!["deadline".to_owned()]
        )
    );
    assert_eq!(
        decision(&f, U_OWNER_A, MSG_A[0]).await,
        d("needs_review", "model")
    );

    // A message the model has not decided yet: a correction shows at once; a category correction is answered back.
    let p = post(
        &app,
        U_OWNER_A,
        ORG_A,
        MSG_A[2],
        &wire::OverrideRequest {
            importance: Some(wire::OverrideRequestImportance::Important),
            ..body(wire::OverrideKind::MessageCorrection)
        },
    )
    .await
    .priority();
    assert_eq!(
        (p.decision, p.provenance, p.score),
        (
            wire::ImportanceDecision::Important,
            wire::Provenance::UserOverride,
            None
        )
    );
    let p = post(
        &app,
        U_OWNER_A,
        ORG_A,
        MSG_A[2],
        &wire::OverrideRequest {
            categories: Some(vec![wire::OverrideRequestCategoriesItem::Finance]),
            ..body(wire::OverrideKind::CategoryCorrection)
        },
    )
    .await
    .priority();
    assert_eq!(p.categories, Some(vec!["finance".to_owned()]));
    assert_eq!(p.decision, wire::ImportanceDecision::Important);

    // Bad requests.
    for (msg, b) in [
        (MSG_A[2], body(wire::OverrideKind::MessageCorrection)),
        (
            MSG_A[0],
            wire::OverrideRequest {
                importance: Some(wire::OverrideRequestImportance::Important),
                ..body(wire::OverrideKind::Vip)
            },
        ),
        (MSG_A[2], body(wire::OverrideKind::ScreenerAllow)),
    ] {
        let r = post(&app, U_OWNER_A, ORG_A, msg, &b).await;
        assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));
    }
    let mut no_key = wire::change_classification_override_request(
        MSG_A[0],
        "k",
        None,
        Some(ORG_A),
        &body(wire::OverrideKind::Vip),
    );
    no_key
        .headers
        .retain(|(k, _)| *k != wire::headers::IDEMPOTENCY_KEY);
    let r = call(&app, no_key, U_OWNER_A).await;
    assert_eq!(r.status, 400);

    // Not visible: an ungranted member, another tenant, a deleted message, another tenant's message.
    for (user, org, msg) in [
        (U_NOGRANT_A, ORG_A, MSG_A[0]),
        (U_OWNER_B, ORG_B, MSG_A[0]),
        (U_OWNER_B, ORG_A, MSG_A[0]),
        (U_OWNER_A, ORG_A, MSG_A_DELETED),
        (U_OWNER_A, ORG_A, MSG_B),
    ] {
        let r = post(&app, user, org, msg, &body(wire::OverrideKind::Vip)).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{user} {org} {msg}"
        );
    }
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM user_overrides WHERE organization_id <> '{ORG_A}'"
        ))
        .await,
        0
    );

    // I-07: nothing went to the provider.
    assert_eq!(provider_side(&f).await, before);
}

/// Review P10-R0-8: the `Idempotency-Key` makes a retry a replay. A Screener Allow whose answer was lost and that is
/// retried after a newer Deny must not undo the Deny; the same key with another payload is a conflict (409); the
/// key belongs to the caller (another member may use the same string).
#[tokio::test(flavor = "multi_thread")]
async fn a_retried_override_does_not_undo_a_newer_choice() {
    let f = ApiFixture::start().await.expect("fixture");
    f.exec(&format!(
        "INSERT INTO participants (id, organization_id, mailbox_account_id, message_id, role, position, address_enc,
                                   keyed_lookup_hash, lookup_key_version)
         VALUES (uuidv7(), '{ORG_A}', '{ACCT_A}', '{m}', 'from', 0, {ENVELOPE}, decode(repeat('5a', 32), 'hex'), 1);
         INSERT INTO priorities (id, organization_id, user_id, mailbox_account_id, message_id, decision, reason_codes,
                                 model_decision, model_reason_codes, message_revision)
         VALUES (uuidv7(), '{ORG_A}', '{U_OWNER_A}', '{ACCT_A}', '{m}', 'needs_review', '{{deadline}}',
                 'needs_review', '{{deadline}}', 1)",
        m = MSG_A[0]
    ))
    .await;
    let app = router(f.service.clone(), InstanceConfig::default());
    let allow = body(wire::OverrideKind::ScreenerAllow);
    let deny = body(wire::OverrideKind::ScreenerDeny);
    let screener = |r: Reply| r.priority().screener;

    // Allow commits (its answer is lost), then Deny from another device.
    let first = screener(keyed(&app, U_OWNER_A, ORG_A, MSG_A[0], "allow-1", &allow).await);
    assert_eq!(first, Some(wire::MessagePriorityScreener::Allow));
    let denied = screener(keyed(&app, U_OWNER_A, ORG_A, MSG_A[0], "deny-1", &deny).await);
    assert_eq!(denied, Some(wire::MessagePriorityScreener::Deny));
    // The retried Allow answers without applying again: the newer Deny stays.
    let r = keyed(&app, U_OWNER_A, ORG_A, MSG_A[0], "allow-1", &allow).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM user_overrides WHERE user_id = '{U_OWNER_A}' AND kind = 'screener_deny'"
        ))
        .await,
        1,
        "the retry undid the newer Deny"
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM user_overrides WHERE user_id = '{U_OWNER_A}' AND kind = 'screener_allow'"
        ))
        .await,
        0
    );
    // The same key with another payload is a conflict and changes nothing.
    let r = keyed(&app, U_OWNER_A, ORG_A, MSG_A[0], "allow-1", &deny).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
    let r = keyed(
        &app,
        U_OWNER_A,
        ORG_A,
        MSG_A[1],
        "allow-1",
        &body(wire::OverrideKind::Vip),
    )
    .await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
    // Keys are the caller's own: the reader may use the same string for their own choice.
    f.exec(&format!(
        "INSERT INTO priorities (id, organization_id, user_id, mailbox_account_id, message_id, decision, reason_codes,
                                 model_decision, model_reason_codes, message_revision)
         VALUES (uuidv7(), '{ORG_A}', '{U_READER_A}', '{ACCT_A}', '{m}', 'needs_review', '{{deadline}}',
                 'needs_review', '{{deadline}}', 1)",
        m = MSG_A[0]
    ))
    .await;
    let r = keyed(&app, U_READER_A, ORG_A, MSG_A[0], "allow-1", &deny).await;
    assert_eq!(
        r.priority().screener,
        Some(wire::MessagePriorityScreener::Deny)
    );
}

/// P10.07 (UX-08, ADR-0024): "does not need action / no reply expected" in one action. Expected from the owner's
/// decision (KR38): the message leaves only that view (its reason code goes) and stays Important; the choice is the
/// caller's own, synced view state; malformed task corrections are 400; nothing reaches the provider.
#[tokio::test(flavor = "multi_thread")]
async fn task_correction_over_http() {
    let f = ApiFixture::start().await.expect("fixture");
    let rows = [(U_OWNER_A, MSG_A[0]), (U_READER_A, MSG_A[0])]
        .iter()
        .map(|(u, m)| {
            format!(
                "(uuidv7(), '{ORG_A}', '{u}', '{ACCT_A}', '{m}', 'important', '{{action_required,reply_expected,deadline}}',
                  'important', '{{action_required,reply_expected,deadline}}', 1)"
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    f.exec(&format!(
        "INSERT INTO priorities (id, organization_id, user_id, mailbox_account_id, message_id, decision,
                                 reason_codes, model_decision, model_reason_codes, message_revision) VALUES {rows};"
    ))
    .await;
    let before = provider_side(&f).await;
    let app = router(f.service.clone(), InstanceConfig::default());
    let tasks = |t: &[wire::OverrideRequestTasksItem]| wire::OverrideRequest {
        tasks: Some(t.to_vec()),
        ..body(wire::OverrideKind::TaskCorrection)
    };

    // "Does not need action": out of Action Required, still Important, Awaiting Reply kept.
    let p = post(
        &app,
        U_OWNER_A,
        ORG_A,
        MSG_A[0],
        &tasks(&[wire::OverrideRequestTasksItem::ActionRequired]),
    )
    .await
    .priority();
    assert_eq!(p.decision, wire::ImportanceDecision::Important);
    assert_eq!(p.reasons, vec!["reply_expected", "deadline"]);
    assert_eq!(p.provenance, wire::Provenance::Model);
    // "No reply expected" afterwards adds to it: Action Required does not come back.
    let p = post(
        &app,
        U_OWNER_A,
        ORG_A,
        MSG_A[0],
        &tasks(&[wire::OverrideRequestTasksItem::ReplyExpected]),
    )
    .await
    .priority();
    assert_eq!(
        (p.decision, p.reasons.clone()),
        (
            wire::ImportanceDecision::Important,
            vec!["deadline".to_owned()]
        )
    );
    assert_eq!(
        decision(&f, U_OWNER_A, MSG_A[0]).await,
        d("important", "model")
    );
    // The other member's view is untouched.
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM priorities WHERE user_id = '{U_READER_A}' AND message_id = '{}'
                AND reason_codes = '{{action_required,reply_expected,deadline}}'",
            MSG_A[0]
        ))
        .await,
        1
    );
    // Clearing restores both views.
    let p = post(
        &app,
        U_OWNER_A,
        ORG_A,
        MSG_A[0],
        &wire::OverrideRequest {
            clear: Some(true),
            ..body(wire::OverrideKind::TaskCorrection)
        },
    )
    .await
    .priority();
    assert_eq!(
        p.reasons,
        vec!["action_required", "reply_expected", "deadline"]
    );

    // Bad requests: no tasks, an empty or repeated list, tasks on another kind, a clear with a value.
    for b in [
        body(wire::OverrideKind::TaskCorrection),
        tasks(&[]),
        tasks(&[
            wire::OverrideRequestTasksItem::ActionRequired,
            wire::OverrideRequestTasksItem::ActionRequired,
        ]),
        wire::OverrideRequest {
            tasks: Some(vec![wire::OverrideRequestTasksItem::ActionRequired]),
            importance: Some(wire::OverrideRequestImportance::Important),
            ..body(wire::OverrideKind::MessageCorrection)
        },
        wire::OverrideRequest {
            clear: Some(true),
            ..tasks(&[wire::OverrideRequestTasksItem::ReplyExpected])
        },
    ] {
        let r = post(&app, U_OWNER_A, ORG_A, MSG_A[0], &b).await;
        assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));
    }
    let raw = call(
        &app,
        wire::Request {
            body: Some(r#"{"kind":"task_correction","tasks":["urgent"]}"#.to_owned()),
            ..wire::change_classification_override_request(
                MSG_A[0],
                "k-raw",
                None,
                Some(ORG_A),
                &tasks(&[wire::OverrideRequestTasksItem::ActionRequired]),
            )
        },
        U_OWNER_A,
    )
    .await;
    assert_eq!(raw.status, 400, "a task outside the list is refused");

    // I-07: no provider-visible change, no provider-bound work.
    assert_eq!(provider_side(&f).await, before);
}
