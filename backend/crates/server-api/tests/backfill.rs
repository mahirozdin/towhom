// SPDX-License-Identifier: AGPL-3.0-only
//! P8.23 acceptance: the history backfill plan endpoint (`GET`/`PUT`/`PATCH /v1/accounts/{id}/backfill`) over the
//! shared service layer, against PostgreSQL.
//!
//! Expected behaviour comes from blueprint §8.2 / docs/architecture/sync.md ("staged history backfill: recent →
//! starred/flagged → user-selected history; full archive optional … pause, resume, progress and cancel"), ADR-0007
//! (backfill lane) and contracts/openapi.yaml — not from the implementation:
//!
//! * the user's choice (recent window, history start, full archive) becomes one backfill-lane job; progress names
//!   the stage, its synced item count and the counters; a repeat of the same choice keeps the backfill, another
//!   choice cancels it and starts over;
//! * pause / resume / cancel are desired states: a repeat changes nothing; a paused backfill is not due until
//!   resumed; a worker holding the job loses its job lease; a finished backfill cannot run or pause again (409);
//! * a read-only grantee reads progress but cannot change it (403); an ungranted, foreign or unknown account is 404;
//!   another tenant's account is untouched; `history_since` not before `recent_since` and malformed dates are 400;
//! * answers carry dates, stage and counters only, never a provider key.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

/// 2026-12-09T09:00:00Z.
const NINE: &str = "2026-12-09T09:00:00Z";
/// 2026-12-01T00:00:00Z.
const DEC_1: &str = "2026-12-01T00:00:00Z";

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

    fn show(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    fn backfill(&self) -> wire::Backfill {
        assert_eq!(self.status, 200, "{}", self.show());
        assert!(
            !self.show().contains("jmap:"),
            "a provider key in the answer: {}",
            self.show()
        );
        serde_json::from_slice(&self.body).expect("backfill")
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

fn plan(recent: &str, history: Option<&str>, full: bool) -> wire::BackfillPlanRequest {
    wire::BackfillPlanRequest {
        recent_since: recent.to_owned(),
        history_since: history.map(str::to_owned),
        full_archive: full,
    }
}

async fn get(app: &Router, user: &str, org: &str, account: &str) -> Reply {
    call(
        app,
        wire::get_backfill_request(account, None, Some(org)),
        user,
    )
    .await
}

async fn put(
    app: &Router,
    user: &str,
    org: &str,
    account: &str,
    key: &str,
    body: &wire::BackfillPlanRequest,
) -> Reply {
    call(
        app,
        wire::set_backfill_plan_request(account, key, None, Some(org), body),
        user,
    )
    .await
}

async fn patch(
    app: &Router,
    user: &str,
    org: &str,
    account: &str,
    key: &str,
    status: wire::BackfillControlRequestStatus,
) -> Reply {
    call(
        app,
        wire::control_backfill_request(
            account,
            key,
            None,
            Some(org),
            &wire::BackfillControlRequest { status },
        ),
        user,
    )
    .await
}

/// Every backfill job of `account`, oldest first.
async fn jobs(f: &ApiFixture, account: &str) -> Vec<BackfillJobRow> {
    f.backfill_jobs(account).await
}

use wire::BackfillControlRequestStatus as Want;
use wire::BackfillStage as Stage;
use wire::BackfillStatus as Status;

#[tokio::test(flavor = "multi_thread")]
async fn plan_progress_pause_resume_cancel() {
    let f = ApiFixture::start().await.expect("fixture");
    // MSG_A[0] (08:00, before the recent window) is flagged; 09:00 and 10:00 are recent.
    f.exec(&format!(
        "UPDATE messages SET flags = 3 WHERE id = '{}'",
        MSG_A[0]
    ))
    .await;
    let app = router(f.service.clone(), InstanceConfig::default());

    // No backfill yet.
    let b = get(&app, U_OWNER_A, ORG_A, ACCT_A).await.backfill();
    assert_eq!(b.status, Status::None);
    assert_eq!((b.recent_since, b.stage, b.stages_total), (None, None, 0));

    // The user's choice: recent since 09:00, history back to 1 December, full archive.
    let full = plan(NINE, Some(DEC_1), true);
    let b = put(&app, U_OWNER_A, ORG_A, ACCT_A, "p1", &full)
        .await
        .backfill();
    assert_eq!(b.account_id, ACCT_A);
    assert_eq!(b.status, Status::Running);
    assert_eq!(b.recent_since.as_deref(), Some("2026-12-09T09:00:00.000Z"));
    assert_eq!(b.history_since.as_deref(), Some("2026-12-01T00:00:00.000Z"));
    assert_eq!(b.full_archive, Some(true));
    assert_eq!(b.stage, Some(Stage::Recent));
    // Recent: 09:00 and 10:00 (the deleted 11:00 message does not count).
    assert_eq!((b.stage_done, b.stage_total), (0, 2));
    assert_eq!((b.stages_done, b.stages_total), (0, 4));
    assert_eq!((b.fetched, b.skipped), (0, 0));
    let j = jobs(&f, ACCT_A).await;
    assert_eq!(j.len(), 1);
    assert_eq!(
        (j[0].status.as_str(), j[0].priority),
        ("ready", 0),
        "one backfill-lane job"
    );
    let first = j[0].id.clone();

    // A repeat of the same choice (another key, another spelling of the same instant) keeps it.
    let b = put(
        &app,
        U_OWNER_A,
        ORG_A,
        ACCT_A,
        "p2",
        &plan("2026-12-09T12:00:00+03:00", Some(DEC_1), true),
    )
    .await
    .backfill();
    assert_eq!(b.status, Status::Running);
    let j = jobs(&f, ACCT_A).await;
    assert_eq!((j.len(), j[0].id.as_str()), (1, first.as_str()));

    // The worker stepped it into the flagged stage: progress follows the stored state.
    f.store_backfill_progress(ORG_A, ACCT_A, &first, 1, 0, 2)
        .await;
    let b = get(&app, U_OWNER_A, ORG_A, ACCT_A).await.backfill();
    assert_eq!(b.stage, Some(Stage::Flagged));
    assert_eq!((b.stage_done, b.stage_total), (0, 1));
    assert_eq!((b.stages_done, b.stages_total, b.fetched), (1, 4, 2));

    // A worker holds the job right now.
    f.exec(&format!(
        "UPDATE jobs SET status = 'running', lease_owner = 'w1', lease_token = uuidv7(),
                lease_expires_at = now() + interval '1 minute' WHERE id = '{first}'"
    ))
    .await;
    // Pause: not due until resumed, and the worker's job lease is gone. Progress is kept.
    let b = patch(&app, U_OWNER_A, ORG_A, ACCT_A, "c1", Want::Paused)
        .await
        .backfill();
    assert_eq!(b.status, Status::Paused);
    assert_eq!((b.stage, b.fetched), (Some(Stage::Flagged), 2));
    let j = jobs(&f, ACCT_A).await;
    assert_eq!(
        (j[0].status.as_str(), j[0].unleased, j[0].never_due),
        ("ready", true, true),
        "paused: lease taken back, never due"
    );
    let b = patch(&app, U_OWNER_A, ORG_A, ACCT_A, "c2", Want::Paused)
        .await
        .backfill();
    assert_eq!(b.status, Status::Paused, "a repeat changes nothing");
    assert_eq!(
        get(&app, U_OWNER_A, ORG_A, ACCT_A).await.backfill().status,
        Status::Paused
    );
    // A repeat of the same plan keeps a paused backfill paused.
    let b = put(&app, U_OWNER_A, ORG_A, ACCT_A, "p3", &full)
        .await
        .backfill();
    assert_eq!((b.status, b.fetched), (Status::Paused, 2));

    // Resume: due again, where it stopped.
    let b = patch(&app, U_OWNER_A, ORG_A, ACCT_A, "c3", Want::Running)
        .await
        .backfill();
    assert_eq!((b.status, b.stage), (Status::Running, Some(Stage::Flagged)));
    let j = jobs(&f, ACCT_A).await;
    assert_eq!(
        (j[0].status.as_str(), j[0].never_due, j[0].due),
        ("ready", false, true)
    );

    // Another choice: the old backfill is cancelled and the new one starts from the beginning.
    let b = put(
        &app,
        U_OWNER_A,
        ORG_A,
        ACCT_A,
        "p4",
        &plan(NINE, None, false),
    )
    .await
    .backfill();
    assert_eq!((b.status, b.stage), (Status::Running, Some(Stage::Recent)));
    assert_eq!((b.stages_done, b.stages_total, b.fetched), (0, 2, 0));
    assert_eq!((b.history_since, b.full_archive), (None, Some(false)));
    let j = jobs(&f, ACCT_A).await;
    assert_eq!(j.len(), 2);
    assert_eq!(
        (j[0].id.as_str(), j[0].status.as_str()),
        (first.as_str(), "cancelled")
    );
    assert_eq!(j[1].status, "ready");

    // Cancel: for good; a repeat answers it again; running or pausing it again is a conflict.
    let b = patch(&app, U_OWNER_A, ORG_A, ACCT_A, "c4", Want::Cancelled)
        .await
        .backfill();
    assert_eq!((b.status, b.stage), (Status::Cancelled, None));
    assert_eq!(jobs(&f, ACCT_A).await[1].status, "cancelled");
    let b = patch(&app, U_OWNER_A, ORG_A, ACCT_A, "c5", Want::Cancelled)
        .await
        .backfill();
    assert_eq!(b.status, Status::Cancelled);
    for (key, want) in [("c6", Want::Running), ("c7", Want::Paused)] {
        let r = patch(&app, U_OWNER_A, ORG_A, ACCT_A, key, want).await;
        assert_eq!((r.status, r.code().as_str()), (409, "conflict"), "{want:?}");
    }
    let b = get(&app, U_OWNER_A, ORG_A, ACCT_A).await.backfill();
    assert_eq!(
        (b.status, b.stage, b.full_archive),
        (Status::Cancelled, None, Some(false))
    );

    // A new plan after a cancel starts again.
    let b = put(
        &app,
        U_OWNER_A,
        ORG_A,
        ACCT_A,
        "p5",
        &plan(NINE, None, false),
    )
    .await
    .backfill();
    assert_eq!(b.status, Status::Running);
    assert_eq!(jobs(&f, ACCT_A).await.len(), 3);

    // Finished by the worker: done shows every stage finished; dead-lettered shows failed. Neither runs again.
    f.exec(&format!(
        "UPDATE jobs SET status = 'done' WHERE mailbox_account_id = '{ACCT_A}' AND status = 'ready'"
    ))
    .await;
    let b = get(&app, U_OWNER_A, ORG_A, ACCT_A).await.backfill();
    assert_eq!((b.status, b.stage), (Status::Done, None));
    assert_eq!((b.stages_done, b.stages_total), (2, 2));
    let r = patch(&app, U_OWNER_A, ORG_A, ACCT_A, "c8", Want::Running).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
    f.exec(&format!(
        "UPDATE jobs SET status = 'dead' WHERE mailbox_account_id = '{ACCT_A}' AND status = 'done'"
    ))
    .await;
    let b = get(&app, U_OWNER_A, ORG_A, ACCT_A).await.backfill();
    assert_eq!((b.status, b.stage), (Status::Failed, None));
    let r = patch(&app, U_OWNER_A, ORG_A, ACCT_A, "c9", Want::Cancelled).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));
}

#[tokio::test(flavor = "multi_thread")]
async fn grants_tenants_and_validation() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let choice = plan(NINE, None, false);

    // Validation (a manager asking): history not before recent, malformed dates, an empty idempotency key.
    for body in [
        plan(NINE, Some(NINE), false),
        plan(NINE, Some("2026-12-10T00:00:00Z"), false),
        plan("yesterday", None, false),
        plan(NINE, Some("2026-13-01T00:00:00Z"), false),
    ] {
        let r = put(&app, U_OWNER_A, ORG_A, ACCT_A, "v", &body).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{body:?}"
        );
    }
    let r = put(&app, U_OWNER_A, ORG_A, ACCT_A, "", &choice).await;
    assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));
    assert!(
        jobs(&f, ACCT_A).await.is_empty(),
        "nothing enqueued by a refused call"
    );

    // Nothing to pause or resume yet.
    let r = patch(&app, U_OWNER_A, ORG_A, ACCT_A2, "n1", Want::Paused).await;
    assert_eq!((r.status, r.code().as_str()), (409, "conflict"));

    // A manager through a team may set it; a read-only grantee may read it but not change it.
    let b = put(&app, U_TEAM_A, ORG_A, ACCT_A, "t1", &choice)
        .await
        .backfill();
    assert_eq!(b.status, Status::Running);
    let b = get(&app, U_READER_A, ORG_A, ACCT_A).await.backfill();
    assert_eq!((b.status, b.stage_total), (Status::Running, 2));
    let r = put(
        &app,
        U_READER_A,
        ORG_A,
        ACCT_A,
        "r1",
        &plan(NINE, None, true),
    )
    .await;
    assert_eq!((r.status, r.code().as_str()), (403, "scope_required"));
    let r = patch(&app, U_READER_A, ORG_A, ACCT_A, "r2", Want::Cancelled).await;
    assert_eq!((r.status, r.code().as_str()), (403, "scope_required"));
    assert_eq!(
        get(&app, U_OWNER_A, ORG_A, ACCT_A)
            .await
            .backfill()
            .full_archive,
        Some(false),
        "the read-only grantee changed nothing"
    );

    // Cross-tenant negatives: another tenant's owner, an ungranted member, a foreign or unknown account.
    let cases: &[(&str, &str, &str)] = &[
        (U_OWNER_B, ORG_B, ACCT_A),
        (U_OWNER_B, ORG_A, ACCT_A),
        (U_NOGRANT_A, ORG_A, ACCT_A),
        (U_OWNER_A, ORG_A, ACCT_B),
        (U_OWNER_A, ORG_A, ACCT_P),
        (U_OWNER_A, ORG_A, ACCT_UNKNOWN),
        (U_PERSONAL, ORG_P, ACCT_A),
    ];
    for (user, org, account) in cases {
        let r = get(&app, user, org, account).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "GET {user} {org} {account}"
        );
        let r = put(&app, user, org, account, "x1", &plan(NINE, None, true)).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "PUT {user} {org} {account}"
        );
        let r = patch(&app, user, org, account, "x2", Want::Cancelled).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "PATCH {user} {org} {account}"
        );
    }
    // A's backfill is untouched, and B's account has none.
    let b = get(&app, U_OWNER_A, ORG_A, ACCT_A).await.backfill();
    assert_eq!((b.status, b.full_archive), (Status::Running, Some(false)));
    assert_eq!(
        get(&app, U_OWNER_B, ORG_B, ACCT_B).await.backfill().status,
        Status::None
    );
    assert!(jobs(&f, ACCT_B).await.is_empty());
    // B's owner manages B's own backfill independently.
    let b = put(
        &app,
        U_OWNER_B,
        ORG_B,
        ACCT_B,
        "b1",
        &plan(NINE, None, true),
    )
    .await
    .backfill();
    assert_eq!((b.status, b.stage_total), (Status::Running, 1));
    assert_eq!(jobs(&f, ACCT_A).await.len(), 1);
}
