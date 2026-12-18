// SPDX-License-Identifier: AGPL-3.0-only
//! P14.13 acceptance: a classification commit queues the member's `message.classified` webhook event in the same
//! transaction (blueprint §13.4, docs/api/webhooks.md: "The decision model classified a message (the caller's own
//! decision)"; ADR-0007 transactional outbox; I-06, I-09, I-15). Against PostgreSQL through the app role:
//!
//! * a committed decision writes one event `{message_id, revision, important}` (true for `important`, false for
//!   `not_important`) about the message's account, delivered only to the deciding member's endpoints — not to
//!   another member's endpoint subscribed to the same type in the same organization;
//! * a `pending` result (model unavailable) and a discarded stale result write no event;
//! * another tenant's commit never reaches this tenant's endpoints (I-09); `data` is metadata only.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::BTreeMap;

use decision_engine::{
    ActiveModel, CalibratedResult, Calibration, CalibrationInput, Calibrator, Classification,
    CommitOutcome, CommitTarget, ServingError, TaskRegistry, TaskScores, UserCorrections,
    commit_classification,
};
use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ENVELOPE: &str = "decode('01' || repeat('00', 60), 'hex')";
const MODEL: &str = "decision-test-v1";

fn rid(t: char, k: &str) -> String {
    format!("01900000-0000-7000-8000-000000000{t}{k}")
}

fn fixture(t: char) -> String {
    let org = if t == 'a' { ORG_A } else { ORG_B };
    let r = |k: &str| rid(t, k);
    let hash = format!("decode(repeat('{t}1', 32), 'hex')");
    let msgs: Vec<String> = ["60", "61", "62", "63", "64"]
        .iter()
        .enumerate()
        .map(|(i, k)| {
            format!(
                "('{}', '{org}', '{}', 'imap:1:{}', '{}', '2026-12-09T08:00:00Z', 10)",
                r(k),
                r("10"),
                i + 1,
                r("50")
            )
        })
        .collect();
    format!(
        "INSERT INTO users (id, identity_issuer, identity_subject) VALUES ('{u}', 'https://id.test', 'u-{t}');
         INSERT INTO organizations (id, kind, name, data_region) VALUES ('{org}', 'company', 'Org {t}', 'eu');
         INSERT INTO memberships (id, organization_id, user_id, role) VALUES ('{m}', '{org}', '{u}', 'owner');
         INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                                       identity_key_version, email_enc) VALUES
            ('{a}', '{org}', 'personal', 'gmail', 'imap', {hash}, 1, {ENVELOPE});
         INSERT INTO threads (id, organization_id, mailbox_account_id, last_activity_at, confidence) VALUES
            ('{th}', '{org}', '{a}', '2026-12-09T08:00:00Z', 'high');
         INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         VALUES {msgs};",
        u = r("01"),
        m = r("02"),
        a = r("10"),
        th = r("50"),
        msgs = msgs.join(", "),
    )
}

fn target(t: char, msg: &str) -> CommitTarget {
    CommitTarget {
        organization: (if t == 'a' { ORG_A } else { ORG_B })
            .parse::<OrganizationId>()
            .expect("org"),
        mailbox_account: rid(t, "10").parse::<MailboxAccountId>().expect("account"),
        message: rid(t, msg).parse::<MessageId>().expect("message"),
        user: rid(t, "01").parse::<UserId>().expect("user"),
    }
}

fn active() -> ActiveModel {
    ActiveModel {
        model_version: MODEL.into(),
        taxonomy_version: 1,
    }
}

fn calibrator() -> Calibrator {
    let reg = TaskRegistry::taxonomy_v1();
    let mut maps = serde_json::Map::new();
    for t in reg.tasks() {
        for l in t.labels {
            maps.insert(
                format!("{}.{}", t.name, l.name),
                serde_json::json!({"a": 1.0, "b": 0.0}),
            );
        }
    }
    maps.insert("custom".into(), serde_json::json!({"a": 1.0, "b": 0.0}));
    let json = serde_json::json!({
        "schema": "towhom.calibration/1", "model_version": MODEL, "taxonomy_version": 1,
        "dataset": "synthetic-calibration-fixture@1", "sample_size": 1000, "maps": maps,
        "importance": {"important_at": 0.7, "not_important_below": 0.3, "max_user_shift": 0.1,
                       "truncation_margin": 0.1, "reason_at": 0.8}
    });
    let record = Calibration::from_json(&json.to_string(), &reg).expect("record");
    Calibrator::new(reg, record).expect("calibrator")
}

/// An important, security-alert result computed from `revision`.
fn result(revision: u64, model: &str) -> CalibratedResult {
    scored(revision, model, 0.9, UserCorrections::default())
}

/// A security-alert result with `important` probability `important`, calibrated for a user with `corrections`.
fn scored(
    revision: u64,
    model: &str,
    important: f32,
    corrections: UserCorrections,
) -> CalibratedResult {
    let reg = TaskRegistry::taxonomy_v1();
    let mut m: BTreeMap<String, BTreeMap<String, f32>> = BTreeMap::new();
    for t in reg.tasks() {
        m.insert(
            t.name.into(),
            t.labels.iter().map(|l| (l.name.to_owned(), 0.05)).collect(),
        );
    }
    m.get_mut("importance")
        .expect("t")
        .insert("important".into(), important);
    m.get_mut("security_event")
        .expect("t")
        .insert("yes".into(), 0.95);
    m.get_mut("sender_type")
        .expect("t")
        .insert("automated".into(), 0.9);
    calibrator().calibrate(
        &Classification {
            model_version: model.into(),
            taxonomy_version: 1,
            message_revision: revision,
            fixed: TaskScores::new(m),
            custom: vec![],
        },
        CalibrationInput {
            corrections,
            ..CalibrationInput::default()
        },
    )
}

fn pending(revision: u64) -> CalibratedResult {
    CalibratedResult::pending(
        MODEL,
        &TaskRegistry::taxonomy_v1(),
        revision,
        &ServingError::Overloaded,
    )
}

async fn commit(
    app: &PgPool,
    scope: char,
    t: &CommitTarget,
    r: &CalibratedResult,
) -> CommitOutcome {
    let org = (if scope == 'a' { ORG_A } else { ORG_B })
        .parse()
        .expect("org");
    let mut tx = tenancy::scoped(app, org, None).await.expect("scope");
    let out = commit_classification(&mut tx, t, r, &active())
        .await
        .expect("commit");
    tx.commit().await.expect("tx commit");
    out
}

/// A pool in the production shape: a login role acting as the application role.
async fn app_pool(db: &PgPool) -> PgPool {
    let login = harness::login_pool(db, APP_ROLE).await.expect("app login");
    let pool = PgPoolOptions::new()
        .max_connections(4)
        .after_connect(|conn, _| {
            Box::pin(async move {
                conn.execute(AssertSqlSafe(format!("SET ROLE {APP_ROLE}")))
                    .await
                    .map(|_| ())
            })
        })
        .connect_with(login.connect_options().as_ref().clone())
        .await
        .expect("app pool");
    login.close().await;
    pool
}

/// A second member of organization A with their own endpoint, and A's member's endpoint; both subscribed. B's
/// member has an `events:read` agent grant (a reader without an endpoint).
fn endpoints() -> String {
    let (u2, m2) = (rid('a', "03"), rid('a', "04"));
    format!(
        "INSERT INTO users (id, identity_issuer, identity_subject) VALUES ('{u2}', 'https://id.test', 'u-a2');
         INSERT INTO memberships (id, organization_id, user_id, role) VALUES ('{m2}', '{ORG_A}', '{u2}', 'member');
         INSERT INTO webhook_endpoints (id, organization_id, membership_id, url_enc, secret_ref, filters, verified_at)
         VALUES ('{h1}', '{ORG_A}', '{m1}', {ENVELOPE}, 'gen:1', '{{\"event_types\": [\"message.classified\"]}}', now()),
                ('{h2}', '{ORG_A}', '{m2}', {ENVELOPE}, 'gen:1', '{{\"event_types\": [\"message.classified\"]}}', now());
         -- B has no endpoint but an agent replaying its events: without any reader B would write nothing (P14.22).
         INSERT INTO agent_grants (id, organization_id, grant_scope, membership_id, principal_id, scopes)
         VALUES ('{g}', '{ORG_B}', 'user', '{mb}', 'replay-agent', '{{events:read}}');",
        h1 = rid('a', "d1"),
        h2 = rid('a', "d2"),
        m1 = rid('a', "02"),
        g = rid('b', "e1"),
        mb = rid('b', "02"),
    )
}

/// `(organization, account, membership, data)` of one webhook event.
type Event = (String, Option<String>, Option<String>, serde_json::Value);
/// One stored row: `(type, organization, account, membership, data text)`.
type Row = (String, String, Option<String>, Option<String>, String);

/// Every webhook event, oldest first.
async fn events(db: &PgPool) -> Vec<Event> {
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT event_type, organization_id::text, mailbox_account_id::text, membership_id::text, data::text
           FROM webhook_events ORDER BY sequence",
    )
    .fetch_all(db)
    .await
    .expect("events");
    rows.into_iter()
        .map(|(t, o, a, m, d)| {
            assert_eq!(t, "message.classified");
            (o, a, m, serde_json::from_str(&d).expect("json"))
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_committed_decision_queues_the_members_message_classified_event() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    for t in ['a', 'b'] {
        db.execute(AssertSqlSafe(fixture(t)))
            .await
            .expect("fixture");
    }
    db.execute(AssertSqlSafe(endpoints()))
        .await
        .expect("endpoints");
    let app = app_pool(&db).await;

    // Pending (model overloaded): visible as pending, but not a classification — no event.
    assert_eq!(
        commit(&app, 'a', &target('a', "60"), &pending(1)).await,
        CommitOutcome::Committed
    );
    assert!(events(&db).await.is_empty());

    // Important, then not important.
    assert_eq!(
        commit(&app, 'a', &target('a', "60"), &result(1, MODEL)).await,
        CommitOutcome::Committed
    );
    assert_eq!(
        commit(
            &app,
            'a',
            &target('a', "61"),
            &scored(1, MODEL, 0.1, UserCorrections::default())
        )
        .await,
        CommitOutcome::Committed
    );
    // A stale result is discarded and writes nothing.
    assert!(matches!(
        commit(&app, 'a', &target('a', "62"), &result(7, MODEL)).await,
        CommitOutcome::Discarded(_)
    ));
    let member = Some(rid('a', "02"));
    let account = Some(rid('a', "10"));
    assert_eq!(
        events(&db).await,
        vec![
            (
                ORG_A.to_owned(),
                account.clone(),
                member.clone(),
                serde_json::json!({"message_id": rid('a', "60"), "revision": 1, "important": true})
            ),
            (
                ORG_A.to_owned(),
                account.clone(),
                member.clone(),
                serde_json::json!({"message_id": rid('a', "61"), "revision": 1, "important": false})
            ),
        ]
    );
    // Delivered only to the deciding member's endpoint.
    let deliveries: Vec<(String, i64)> = sqlx::query_as(
        "SELECT endpoint_id::text, count(*) FROM webhook_deliveries GROUP BY 1 ORDER BY 1",
    )
    .fetch_all(&db)
    .await
    .expect("deliveries");
    assert_eq!(deliveries, vec![(rid('a', "d1"), 2)]);

    // Another tenant's decision: its own event, no delivery to A's endpoints.
    assert_eq!(
        commit(&app, 'b', &target('b', "60"), &result(1, MODEL)).await,
        CommitOutcome::Committed
    );
    let all = events(&db).await;
    assert_eq!(all.len(), 3);
    assert_eq!(all[2].0, ORG_B);
    let to_a: i64 = sqlx::query_scalar("SELECT count(*) FROM webhook_deliveries")
        .fetch_one(&db)
        .await
        .expect("count");
    assert_eq!(to_a, 2);
}
