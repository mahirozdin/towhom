// SPDX-License-Identifier: AGPL-3.0-only
//! P10.04 acceptance: custom smart boxes over HTTP (`/v1/smart-boxes`) and their background scoring, over the
//! shared service layer, against PostgreSQL.
//!
//! Expected behaviour comes from blueprint §4.4, docs/product/smart-boxes.md ("Preview on existing mail and
//! explicit confirmation before a box is saved … unsupported or ambiguous descriptions lead to a clarification
//! step … semantic scores are cached by box_id + box_version + model_version + message_revision. Editing a box
//! rescores only affected data at low priority; partial coverage is shown … view_only"), ADR-0019 (I-07) and
//! contracts/openapi.yaml — not from the implementation:
//!
//! * create stores a draft and enqueues low-priority rescoring per granted account; a repeated key replays, a key
//!   reused with another definition is 409; an invalid definition, a foreign or unknown account, a version other
//!   than 1 or a label the model cannot take is 422 `invalid_policy`;
//! * preview shows partial coverage while scoring runs (no model, or some messages not answered yet), then the
//!   matches best first; once coverage is complete a description matching none or all of the mail asks for
//!   clarification;
//! * rescoring asks the model only for messages whose cache key is not current; a stale model's scores are
//!   discarded; a threshold-only edit keeps coverage (no model run), a label change drops it and rescoring
//!   starts again; a stale edit is 409; confirm activates a draft;
//! * query filters (unread, sender domain) narrow the in-scope mail;
//! * another member, another tenant and a member without grants never see a box (404); delete removes the box and
//!   its cached scores;
//! * nothing reaches the provider (I-07): no flag, folder, action job or change-feed entry.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::BTreeMap;

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use domain::id::{MailboxAccountId, MessageId, OrganizationId, Uuid};
use http_body_util::BodyExt;
use serde_json::json;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;
use service::smart_boxes::{BoxScorer, RescoreOutcome, ScoreFuture, ScoringTask, SmartBoxConfig};

const M1: &str = "box-model-v1";
const LABEL: &str = "a customer asks for payment or sends an invoice";

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or_default()
    }

    fn error(&self) -> (u16, String, String) {
        let v = self.json();
        (
            self.status,
            v["error"]["code"].as_str().unwrap_or_default().to_owned(),
            v["error"]["message"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        )
    }

    fn smart_box(&self) -> wire::SmartBox {
        assert_eq!(self.status, 200, "{}", String::from_utf8_lossy(&self.body));
        serde_json::from_slice(&self.body).expect("box")
    }

    fn preview(&self) -> wire::SmartBoxPreview {
        assert_eq!(self.status, 200, "{}", String::from_utf8_lossy(&self.body));
        serde_json::from_slice(&self.body).expect("preview")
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

fn definition(version: u32, label: &str, min: f64, filters: Option<serde_json::Value>) -> String {
    let mut d = json!({
        "name": "Customer invoices",
        "version": version,
        "semantic": [{"label": label, "min_score": min}],
        "action": "view_only"
    });
    if let Some(f) = filters {
        d["filters"] = f;
    }
    d.to_string()
}

async fn create(app: &Router, user: &str, key: &str, def: &str) -> Reply {
    call(
        app,
        wire::create_smart_box_request(
            key,
            None,
            Some(ORG_A),
            &wire::SmartBoxCreate {
                definition: def.to_owned(),
            },
        ),
        user,
    )
    .await
}

async fn patch(
    app: &Router,
    user: &str,
    id: &str,
    def: Option<String>,
    confirm: Option<bool>,
) -> Reply {
    call(
        app,
        wire::update_smart_box_request(
            id,
            "k-patch",
            None,
            Some(ORG_A),
            &wire::SmartBoxUpdate {
                definition: def,
                confirm,
            },
        ),
        user,
    )
    .await
}

async fn preview(app: &Router, user: &str, id: &str) -> Reply {
    call(
        app,
        wire::preview_smart_box_request(id, None, Some(ORG_A)),
        user,
    )
    .await
}

/// The decision model in the background lane, as a test double: a fixed answer per message, and a record of what
/// it was asked.
struct Scorer {
    model: String,
    answers: BTreeMap<String, Option<f32>>,
    asked: Vec<String>,
}

impl Scorer {
    fn new(model: &str, answers: &[(&str, Option<f32>)]) -> Self {
        Self {
            model: model.to_owned(),
            answers: answers.iter().map(|(m, a)| ((*m).to_owned(), *a)).collect(),
            asked: Vec::new(),
        }
    }
}

impl BoxScorer for Scorer {
    fn model_version(&self) -> &str {
        &self.model
    }

    fn score<'a>(
        &'a mut self,
        task: &'a ScoringTask,
        messages: &'a [(MessageId, u64)],
    ) -> ScoreFuture<'a> {
        let out = messages
            .iter()
            .map(|(m, _)| {
                self.asked.push(m.to_string());
                self.answers
                    .get(&m.to_string())
                    .copied()
                    .flatten()
                    .map(|s| vec![s; task.labels().len()])
            })
            .collect();
        Box::pin(async move { out })
    }
}

async fn rescore(service: &service::Service, id: &str, scorer: &mut Scorer) -> RescoreOutcome {
    let org: OrganizationId = ORG_A.parse().expect("org");
    let account: MailboxAccountId = ACCT_A.parse().expect("account");
    let id: Uuid = id.parse().expect("box");
    service
        .rescore_smart_box(org, id, account, scorer, 100)
        .await
        .expect("rescore")
}

fn ids(p: &wire::SmartBoxPreview) -> Vec<(String, f64)> {
    p.matches
        .iter()
        .map(|m| (m.message_id.clone(), (m.score * 100.0).round() / 100.0))
        .collect()
}

/// Provider-visible state and provider-bound work: flags, folder locations, action jobs, change-feed entries.
async fn provider_side(f: &ApiFixture) -> (i64, i64, i64, i64) {
    (
        f.count("SELECT coalesce(sum(flags), 0)::bigint FROM messages")
            .await,
        f.count("SELECT count(*) FROM message_locations").await,
        f.count("SELECT count(*) FROM jobs WHERE type <> 'box.rescore'")
            .await,
        f.count("SELECT count(*) FROM change_log").await,
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn smart_boxes_over_http() {
    let f = ApiFixture::start().await.expect("fixture");
    let before = provider_side(&f).await;
    // First without a configured decision model: boxes can be kept, nothing counts as scored.
    let bare = router(f.service.clone(), InstanceConfig::default());
    let service = f.service.clone().with_smart_boxes(SmartBoxConfig {
        active_model: M1.to_owned(),
    });
    let app = router(service.clone(), InstanceConfig::default());

    // Create: a draft, version 1, canonical definition, rescoring queued in the background lane per granted account.
    let def = definition(1, LABEL, 0.8, None);
    let b = create(&app, U_OWNER_A, "k-create", &def).await.smart_box();
    assert_eq!(
        (b.version, b.status, b.name.as_str()),
        (1, wire::SmartBoxStatus::Draft, "Customer invoices")
    );
    let stored: serde_json::Value = serde_json::from_str(&b.definition).expect("canonical");
    assert_eq!(stored["action"], "view_only");
    assert_eq!(stored["semantic"][0]["label"], LABEL);
    let jobs = |id: &str| {
        format!(
            "SELECT count(*) FROM jobs WHERE type = 'box.rescore' AND ref_id = '{id}' AND priority = 0"
        )
    };
    assert_eq!(f.count(&jobs(&b.id)).await, 2, "one per granted account");
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM jobs WHERE type = 'box.rescore' AND ref_id = '{}'
               AND mailbox_account_id IN ('{ACCT_A}', '{ACCT_A2}')",
            b.id
        ))
        .await,
        2
    );

    // Idempotency: the same key and definition replay the box; another definition under the key is 409.
    let again = create(&app, U_OWNER_A, "k-create", &def).await.smart_box();
    assert_eq!(again.id, b.id);
    let other = definition(1, "a flight booking", 0.8, None);
    assert_eq!(
        create(&app, U_OWNER_A, "k-create", &other).await.error().1,
        "conflict"
    );
    assert_eq!(f.count("SELECT count(*) FROM smart_boxes").await, 1);
    assert_eq!(f.count(&jobs(&b.id)).await, 2);

    // Invalid definitions are 422 invalid_policy with the box error code; nothing is stored.
    let foreign = Some(json!({"field": "account_id", "op": "in", "value": [ACCT_B]}));
    let unknown = Some(json!({"field": "account_id", "op": "in", "value": [ACCT_UNKNOWN]}));
    let cases = [
        (definition(1, LABEL, 0.8, foreign), "account_not_granted"),
        (definition(1, LABEL, 0.8, unknown), "account_not_granted"),
        (
            definition(1, LABEL, 0.8, Some(json!({"field": "subject", "op": "eq", "value": "x"}))),
            "unknown_field",
        ),
        (definition(2, LABEL, 0.8, None), "version_must_be_1"),
        (definition(1, "\u{200b}\u{200b}", 0.8, None), "label_unusable"),
        (
            r#"{"name":"x","version":1,"semantic":[{"label":"a","min_score":0.5}],"action":"view_only","action":"move"}"#
                .to_owned(),
            "duplicate_key",
        ),
    ];
    for (i, (d, code)) in cases.iter().enumerate() {
        let r = create(&app, U_OWNER_A, &format!("k-bad-{i}"), d).await;
        assert_eq!(
            r.error(),
            (422, "invalid_policy".to_owned(), (*code).to_owned()),
            "{d}"
        );
    }
    assert_eq!(f.count("SELECT count(*) FROM smart_boxes").await, 1);

    // Preview without a model: every in-scope message is pending, nothing is guessed, no clarification yet.
    let p = preview(&bare, U_OWNER_A, &b.id).await.preview();
    assert_eq!(p.model_version, None);
    assert_eq!(
        (
            p.coverage.candidates,
            p.coverage.scored,
            p.coverage.complete,
            p.coverage.window_complete
        ),
        (3, 0, false, true)
    );
    assert!(p.matches.is_empty() && p.clarification.is_none());

    // Background scoring: one message not answered yet → partial coverage, the answered match is shown.
    let mut s = Scorer::new(
        M1,
        &[
            (MSG_A[0], Some(0.9)),
            (MSG_A[1], Some(0.2)),
            (MSG_A[2], None),
        ],
    );
    let out = rescore(&service, &b.id, &mut s).await;
    assert_eq!((out.scored, out.pending, out.stale), (2, 1, 0));
    assert_eq!(
        out.remaining, 1,
        "the unanswered message still needs a pass"
    );
    let p = preview(&app, U_OWNER_A, &b.id).await.preview();
    assert_eq!(p.model_version.as_deref(), Some(M1));
    assert_eq!(
        (
            p.coverage.candidates,
            p.coverage.scored,
            p.coverage.complete
        ),
        (3, 2, false)
    );
    assert_eq!(ids(&p), vec![(MSG_A[0].to_owned(), 0.9)]);
    assert!(p.clarification.is_none(), "no clarification while partial");

    // The next pass asks only for the message whose score is not current.
    let mut s = Scorer::new(M1, &[(MSG_A[2], Some(0.85))]);
    let out = rescore(&service, &b.id, &mut s).await;
    assert_eq!((out.scored, out.pending, out.remaining), (1, 0, 0));
    assert_eq!(s.asked, vec![MSG_A[2].to_owned()]);
    let p = preview(&app, U_OWNER_A, &b.id).await.preview();
    assert_eq!((p.coverage.scored, p.coverage.complete), (3, true));
    assert_eq!(
        ids(&p),
        vec![(MSG_A[0].to_owned(), 0.9), (MSG_A[2].to_owned(), 0.85)]
    );
    assert!(p.clarification.is_none());
    // Everything current: nothing to ask.
    let mut s = Scorer::new(M1, &[]);
    rescore(&service, &b.id, &mut s).await;
    assert!(s.asked.is_empty());
    // A message that changed is stale again and asked again.
    f.exec(&format!(
        "UPDATE messages SET flags = 2 WHERE id = '{}'",
        MSG_A[1]
    ))
    .await;
    let mut s = Scorer::new(M1, &[(MSG_A[1], Some(0.2))]);
    rescore(&service, &b.id, &mut s).await;
    assert_eq!(s.asked, vec![MSG_A[1].to_owned()]);
    f.exec(&format!(
        "UPDATE messages SET flags = 0 WHERE id = '{}'",
        MSG_A[1]
    ))
    .await;
    let mut s = Scorer::new(M1, &[(MSG_A[1], Some(0.2))]);
    rescore(&service, &b.id, &mut s).await;
    // Scores from a model that is not the active one are discarded.
    f.exec(&format!(
        "DELETE FROM semantic_box_matches WHERE message_id = '{}'",
        MSG_A[2]
    ))
    .await;
    let mut s = Scorer::new("box-model-old", &[(MSG_A[2], Some(0.85))]);
    let out = rescore(&service, &b.id, &mut s).await;
    assert_eq!((out.scored, out.stale), (0, 1));
    let mut s = Scorer::new(M1, &[(MSG_A[2], Some(0.85))]);
    rescore(&service, &b.id, &mut s).await;

    // A threshold-only edit keeps coverage (no model run) and re-decides: nothing reaches 0.95 → clarification.
    let e = patch(
        &app,
        U_OWNER_A,
        &b.id,
        Some(definition(2, LABEL, 0.95, None)),
        None,
    )
    .await
    .smart_box();
    assert_eq!(e.version, 2);
    let p = preview(&app, U_OWNER_A, &b.id).await.preview();
    assert_eq!(
        (p.version, p.coverage.scored, p.coverage.complete),
        (2, 3, true)
    );
    assert!(p.matches.is_empty());
    assert_eq!(
        p.clarification,
        Some(wire::SmartBoxClarification::NoMatches)
    );
    // Everything reaches 0.1: the description does not tell mail apart either.
    patch(
        &app,
        U_OWNER_A,
        &b.id,
        Some(definition(3, LABEL, 0.1, None)),
        None,
    )
    .await
    .smart_box();
    let p = preview(&app, U_OWNER_A, &b.id).await.preview();
    assert_eq!(p.matches.len(), 3);
    assert_eq!(
        p.clarification,
        Some(wire::SmartBoxClarification::MatchesEverything)
    );
    // A stale edit (not stored version + 1) is 409 and changes nothing.
    for v in [3, 5] {
        assert_eq!(
            patch(
                &app,
                U_OWNER_A,
                &b.id,
                Some(definition(v, LABEL, 0.5, None)),
                None
            )
            .await
            .error()
            .1,
            "conflict"
        );
    }
    // A label change: the old scores no longer count, coverage restarts, rescoring is queued (coalesced).
    patch(
        &app,
        U_OWNER_A,
        &b.id,
        Some(definition(4, "bir müşteri ödeme istiyor", 0.5, None)),
        None,
    )
    .await
    .smart_box();
    let p = preview(&app, U_OWNER_A, &b.id).await.preview();
    assert_eq!(
        (
            p.version,
            p.coverage.candidates,
            p.coverage.scored,
            p.coverage.complete
        ),
        (4, 3, 0, false)
    );
    assert_eq!(
        f.count(&jobs(&b.id)).await,
        2,
        "coalesced into the pending jobs"
    );
    let mut s = Scorer::new(
        M1,
        &[
            (MSG_A[0], Some(0.6)),
            (MSG_A[1], Some(0.1)),
            (MSG_A[2], Some(0.3)),
        ],
    );
    rescore(&service, &b.id, &mut s).await;
    assert_eq!(s.asked.len(), 3);
    let p = preview(&app, U_OWNER_A, &b.id).await.preview();
    assert_eq!(ids(&p), vec![(MSG_A[0].to_owned(), 0.6)]);

    // Confirmation activates the draft; `confirm: false` and an empty change are refused.
    assert_eq!(
        patch(&app, U_OWNER_A, &b.id, None, Some(false))
            .await
            .error()
            .1,
        "bad_request"
    );
    assert_eq!(
        patch(&app, U_OWNER_A, &b.id, None, None).await.error().1,
        "bad_request"
    );
    let c = patch(&app, U_OWNER_A, &b.id, None, Some(true))
        .await
        .smart_box();
    assert_eq!((c.status, c.version), (wire::SmartBoxStatus::Active, 4));

    // Query filters: unread mail from one sender domain (any case) only.
    f.store_sender(ORG_A, ACCT_A, MSG_A[1], "Ali@Example.COM")
        .await;
    f.store_sender(ORG_A, ACCT_A, MSG_A[2], "veli@other.test")
        .await;
    let filtered = definition(
        1,
        LABEL,
        0.5,
        Some(json!({"all": [
            {"field": "unread", "op": "eq", "value": true},
            {"field": "sender_domain", "op": "in", "value": ["example.com"]},
            {"field": "account_id", "op": "in", "value": [ACCT_A]}
        ]})),
    );
    let b2 = create(&app, U_OWNER_A, "k-create-2", &filtered)
        .await
        .smart_box();
    let mut s = Scorer::new(M1, &[(MSG_A[1], Some(0.7))]);
    rescore(&service, &b2.id, &mut s).await;
    assert_eq!(s.asked, vec![MSG_A[1].to_owned()]);
    let p = preview(&app, U_OWNER_A, &b2.id).await.preview();
    assert_eq!(
        (
            p.coverage.candidates,
            p.coverage.scored,
            p.coverage.complete
        ),
        (1, 1, true)
    );
    assert_eq!(ids(&p), vec![(MSG_A[1].to_owned(), 0.7)]);

    // The owner's list, oldest first.
    let r = call(
        &app,
        wire::list_smart_boxes_request(None, Some(ORG_A)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200);
    let list: wire::SmartBoxList = serde_json::from_slice(&r.body).expect("list");
    assert_eq!(
        list.boxes.iter().map(|b| b.id.clone()).collect::<Vec<_>>(),
        vec![b.id.clone(), b2.id.clone()]
    );

    // Isolation: another member of A, another tenant and a member without grants never see the box.
    let r = call(
        &app,
        wire::list_smart_boxes_request(None, Some(ORG_A)),
        U_READER_A,
    )
    .await;
    let list: wire::SmartBoxList = serde_json::from_slice(&r.body).expect("list");
    assert!(list.boxes.is_empty());
    for (user, org) in [
        (U_READER_A, Some(ORG_A)),
        (U_OWNER_B, Some(ORG_B)),
        (U_OWNER_B, Some(ORG_A)),
        (U_NOGRANT_A, Some(ORG_A)),
    ] {
        for req in [
            wire::get_smart_box_request(&b.id, None, org),
            wire::preview_smart_box_request(&b.id, None, org),
            wire::delete_smart_box_request(&b.id, "k-del", None, org),
            wire::update_smart_box_request(
                &b.id,
                "k-up",
                None,
                org,
                &wire::SmartBoxUpdate {
                    definition: None,
                    confirm: Some(true),
                },
            ),
        ] {
            let r = call(&app, req, user).await;
            assert_eq!(r.error().1, "not_found", "{user} {org:?}");
        }
    }
    assert_eq!(
        call(
            &app,
            wire::list_smart_boxes_request(None, Some(ORG_A)),
            U_NOGRANT_A
        )
        .await
        .error()
        .1,
        "not_found"
    );
    assert_eq!(
        create(&app, U_NOGRANT_A, "k-ng", &def).await.error().1,
        "not_found"
    );

    // Delete: the box and its cached scores go; a repeat is 404.
    let r = call(
        &app,
        wire::delete_smart_box_request(&b.id, "k-del", None, Some(ORG_A)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM semantic_box_matches WHERE box_id = '{}'",
            b.id
        ))
        .await,
        0
    );
    for req in [
        wire::get_smart_box_request(&b.id, None, Some(ORG_A)),
        wire::delete_smart_box_request(&b.id, "k-del", None, Some(ORG_A)),
    ] {
        assert_eq!(call(&app, req, U_OWNER_A).await.error().1, "not_found");
    }

    // Nothing reached the provider (I-07).
    assert_eq!(provider_side(&f).await, before);
}
