// SPDX-License-Identifier: AGPL-3.0-only
//! P9.04 acceptance, commit half (docs/architecture/sync.md "Cursor and commit rules": classification commits
//! separately and only if `message_revision` and `model_version` still match; stale results are discarded).
//! Against PostgreSQL, through the production app role inside `tenancy::scoped` (RLS, I-09):
//!
//! * a result for the current revision and the active model writes one `classifications` row (versioned) and the
//!   user's `priorities` row;
//! * a result computed from an older revision, by a model or task set that is no longer active, for a deleted
//!   message, or for another tenant's message writes nothing and says why;
//! * `pending` is written and visible when the model has not run, is replaced by the classified result, and never
//!   replaces a classified result of the same revision;
//! * while a commit is open the message revision cannot move (the check and the write see the same revision);
//! * (P9.12) two members of one organization share the message's `classifications` row but keep their own
//!   `priorities` row: once A's result is classified, B's `pending` is still written as B's visible `pending`
//!   priority, B's classified result writes B's own decision without overwriting the shared row A committed at
//!   that revision and model, and a `pending` never replaces B's own classified priority of the same revision.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::BTreeMap;

use decision_engine::{
    ActiveModel, CalibratedResult, Calibration, CalibrationInput, Calibrator, Classification,
    CommitOutcome, CommitTarget, Decision, ServingError, Stale, TaskRegistry, TaskScores,
    UserCorrections, commit_classification,
};
use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};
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

/// (message_revision, model_version, status, sender_type, confidence, reason_codes) of a message's row.
async fn class_row(
    db: &PgPool,
    msg: &str,
) -> Option<(
    i64,
    String,
    String,
    Option<String>,
    Option<f32>,
    Vec<String>,
)> {
    sqlx::query(
        "SELECT message_revision, model_version, status, sender_type, confidence, reason_codes, taxonomy_version
           FROM classifications WHERE message_id = $1::uuid",
    )
    .bind(msg)
    .fetch_optional(db)
    .await
    .expect("read")
    .map(|r| {
        assert_eq!(r.get::<i32, _>("taxonomy_version"), 1);
        (r.get(0), r.get(1), r.get(2), r.get(3), r.get(4), r.get(5))
    })
}

async fn priority_row(db: &PgPool, msg: &str) -> Option<(String, Option<f32>, Vec<String>)> {
    sqlx::query("SELECT decision, score, reason_codes FROM priorities WHERE message_id = $1::uuid")
        .bind(msg)
        .fetch_optional(db)
        .await
        .expect("read")
        .map(|r| (r.get(0), r.get(1), r.get(2)))
}

async fn bump(db: &PgPool, msg: &str, sql_set: &str) {
    db.execute(AssertSqlSafe(format!(
        "UPDATE messages SET {sql_set} WHERE id = '{msg}'"
    )))
    .await
    .expect("bump");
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

#[tokio::test(flavor = "multi_thread")]
async fn classification_commits_only_on_matching_revision_and_model() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    for t in ['a', 'b'] {
        db.execute(AssertSqlSafe(fixture(t)))
            .await
            .expect("fixture");
    }
    let app = app_pool(&db).await;
    let m60 = rid('a', "60");

    // Current revision (1) and active model: committed, versioned, with the user's priority.
    assert_eq!(
        commit(&app, 'a', &target('a', "60"), &result(1, MODEL)).await,
        CommitOutcome::Committed
    );
    assert_eq!(
        class_row(&db, &m60).await,
        Some((
            1,
            MODEL.into(),
            "classified".into(),
            Some("automated".into()),
            Some(0.9),
            vec!["security_alert".into()]
        ))
    );
    assert_eq!(
        priority_row(&db, &m60).await,
        Some(("important".into(), Some(0.9), vec!["security_alert".into()]))
    );

    // The message changes (flag seen → revision 2): the revision-1 result in flight is discarded, nothing moves.
    bump(&db, &m60, "flags = 1").await;
    let late = result(1, MODEL);
    assert_eq!(
        commit(&app, 'a', &target('a', "60"), &late).await,
        CommitOutcome::Discarded(Stale::MessageRevision {
            computed: 1,
            current: 2
        })
    );
    assert_eq!(class_row(&db, &m60).await.expect("row").0, 1);

    // A model that is no longer active: discarded before touching the database.
    assert_eq!(
        commit(
            &app,
            'a',
            &target('a', "60"),
            &result(2, "decision-test-v0")
        )
        .await,
        CommitOutcome::Discarded(Stale::ModelVersion {
            computed: "decision-test-v0".into(),
            active: MODEL.into()
        })
    );
    let mut wrong_tax = result(2, MODEL);
    wrong_tax.taxonomy_version = 2;
    assert_eq!(
        commit(&app, 'a', &target('a', "60"), &wrong_tax).await,
        CommitOutcome::Discarded(Stale::Taxonomy {
            computed: 2,
            active: 1
        })
    );
    assert_eq!(class_row(&db, &m60).await.expect("row").0, 1);

    // The re-run at revision 2 commits and replaces the older row.
    assert_eq!(
        commit(&app, 'a', &target('a', "60"), &result(2, MODEL)).await,
        CommitOutcome::Committed
    );
    assert_eq!(class_row(&db, &m60).await.expect("row").0, 2);

    // A pending (model overloaded) never replaces a classified result of the same revision.
    assert_eq!(
        commit(&app, 'a', &target('a', "60"), &pending(2)).await,
        CommitOutcome::Discarded(Stale::Superseded)
    );
    let row = class_row(&db, &m60).await.expect("row");
    assert_eq!((row.0, row.2.as_str()), (2, "classified"));
    assert_eq!(priority_row(&db, &m60).await.expect("p").0, "important");

    // A new message the model could not classify is pending and visible, then replaced by the result.
    let m61 = rid('a', "61");
    assert_eq!(
        commit(&app, 'a', &target('a', "61"), &pending(1)).await,
        CommitOutcome::Committed
    );
    assert_eq!(
        class_row(&db, &m61).await,
        Some((1, MODEL.into(), "pending".into(), None, None, vec![]))
    );
    assert_eq!(
        priority_row(&db, &m61).await,
        Some(("pending".into(), None, vec![]))
    );
    assert_eq!(
        commit(&app, 'a', &target('a', "61"), &result(1, MODEL)).await,
        CommitOutcome::Committed
    );
    assert_eq!(class_row(&db, &m61).await.expect("row").2, "classified");
    assert_eq!(priority_row(&db, &m61).await.expect("p").0, "important");
    // An uncalibrated result commits as needs_review with raw outputs flagged.
    let m64 = rid('a', "64");
    let mut raw = result(1, MODEL);
    raw.decision = Decision::NeedsReview;
    assert_eq!(
        commit(&app, 'a', &target('a', "64"), &raw).await,
        CommitOutcome::Committed
    );
    assert_eq!(priority_row(&db, &m64).await.expect("p").0, "needs_review");

    // A deleted message: gone, nothing written.
    let m62 = rid('a', "62");
    bump(&db, &m62, "deleted_at = now()").await;
    assert_eq!(
        commit(&app, 'a', &target('a', "62"), &result(2, MODEL)).await,
        CommitOutcome::Discarded(Stale::MessageGone)
    );
    assert_eq!(class_row(&db, &m62).await, None);

    // Another tenant's scope cannot see, so cannot commit to, A's message (RLS, I-09).
    let m63 = rid('a', "63");
    assert_eq!(
        commit(&app, 'b', &target('a', "63"), &result(1, MODEL)).await,
        CommitOutcome::Discarded(Stale::MessageGone)
    );
    assert_eq!(class_row(&db, &m63).await, None);
    assert_eq!(priority_row(&db, &m63).await, None);
    // And B's own commit lands in B only.
    let b60 = rid('b', "60");
    assert_eq!(
        commit(&app, 'b', &target('b', "60"), &result(1, MODEL)).await,
        CommitOutcome::Committed
    );
    let n: i64 =
        sqlx::query_scalar("SELECT count(*) FROM classifications WHERE organization_id = $1::uuid")
            .bind(ORG_B)
            .fetch_one(&db)
            .await
            .expect("count");
    assert_eq!(n, 1);
    assert!(class_row(&db, &b60).await.is_some());

    // While a commit is open, the message revision cannot move: a concurrent change waits for it.
    let mut tx = tenancy::scoped(&app, ORG_A.parse().expect("org"), None)
        .await
        .expect("scope");
    assert_eq!(
        commit_classification(&mut tx, &target('a', "63"), &result(1, MODEL), &active())
            .await
            .expect("commit"),
        CommitOutcome::Committed
    );
    let mut other = db.begin().await.expect("other");
    other
        .execute("SET LOCAL lock_timeout = '300ms'")
        .await
        .expect("timeout");
    let blocked = other
        .execute(AssertSqlSafe(format!(
            "UPDATE messages SET flags = 1 WHERE id = '{m63}'"
        )))
        .await;
    assert!(
        blocked.is_err(),
        "the message row is share-locked until the commit ends"
    );
    other.rollback().await.expect("rollback");
    tx.commit().await.expect("tx commit");
    assert_eq!(class_row(&db, &m63).await.expect("row").0, 1);
    bump(&db, &m63, "flags = 1").await;
}

/// One user's priority row of a message: (decision, score, reason_codes).
async fn user_priority(
    db: &PgPool,
    user: &str,
    msg: &str,
) -> Option<(String, Option<f32>, Vec<String>)> {
    sqlx::query(
        "SELECT decision, score, reason_codes FROM priorities WHERE user_id = $1::uuid AND message_id = $2::uuid",
    )
    .bind(user)
    .bind(msg)
    .fetch_optional(db)
    .await
    .expect("read")
    .map(|r| (r.get(0), r.get(1), r.get(2)))
}

#[tokio::test(flavor = "multi_thread")]
async fn each_member_keeps_their_priority_over_a_shared_classification() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    db.execute(AssertSqlSafe(fixture('a')))
        .await
        .expect("fixture");
    // A second member of org A, reading the same mailbox account.
    let user_b = rid('a', "03");
    db.execute(AssertSqlSafe(format!(
        "INSERT INTO users (id, identity_issuer, identity_subject) VALUES ('{user_b}', 'https://id.test', 'u-a2');
         INSERT INTO memberships (id, organization_id, user_id, role) VALUES ('{}', '{ORG_A}', '{user_b}', 'member');",
        rid('a', "04")
    )))
    .await
    .expect("second member");
    let app = app_pool(&db).await;
    let user_a = rid('a', "01");
    let as_b = |msg: &str| CommitTarget {
        user: user_b.parse::<UserId>().expect("user"),
        ..target('a', msg)
    };
    // B corrected many Important decisions: B's cut-off sits near 0.8, A's at 0.7.
    let strict = UserCorrections {
        marked_important: 0,
        marked_not_important: 1000,
    };

    // A's result at revision 1 is classified: important, confidence 0.75.
    let m60 = rid('a', "60");
    assert_eq!(
        commit(
            &app,
            'a',
            &target('a', "60"),
            &scored(1, MODEL, 0.75, UserCorrections::default())
        )
        .await,
        CommitOutcome::Committed
    );
    let shared = class_row(&db, &m60).await.expect("row");
    assert_eq!((shared.2.as_str(), shared.4), ("classified", Some(0.75)));

    // B's model call was shed (pending) after A's classification landed: B still gets a visible `pending`
    // priority, and the shared classified row is untouched.
    assert_eq!(
        commit(&app, 'a', &as_b("60"), &pending(1)).await,
        CommitOutcome::Committed
    );
    assert_eq!(
        user_priority(&db, &user_b, &m60).await,
        Some(("pending".into(), None, vec![]))
    );
    assert_eq!(class_row(&db, &m60).await.expect("row"), shared);
    assert_eq!(
        user_priority(&db, &user_a, &m60).await.expect("a").0,
        "important"
    );

    // B's own classified result: B's decision (needs_review under B's cut-off) replaces B's pending; the shared row
    // A committed at this revision and model keeps A's confidence; A's priority stays A's.
    let for_b = scored(1, MODEL, 0.75, strict);
    assert_eq!(for_b.decision, Decision::NeedsReview);
    assert_eq!(
        commit(&app, 'a', &as_b("60"), &for_b).await,
        CommitOutcome::Committed
    );
    assert_eq!(
        user_priority(&db, &user_b, &m60).await,
        Some((
            "needs_review".into(),
            Some(0.75),
            vec!["security_alert".into()]
        ))
    );
    assert_eq!(class_row(&db, &m60).await.expect("row"), shared);
    assert_eq!(
        user_priority(&db, &user_a, &m60).await,
        Some((
            "important".into(),
            Some(0.75),
            vec!["security_alert".into()]
        ))
    );

    // A later pending of the same revision never replaces B's own classified priority.
    assert_eq!(
        commit(&app, 'a', &as_b("60"), &pending(1)).await,
        CommitOutcome::Discarded(Stale::Superseded)
    );
    assert_eq!(
        user_priority(&db, &user_b, &m60).await.expect("b").0,
        "needs_review"
    );

    // The message changes: B's pending at revision 2 replaces B's revision-1 decision, A's row is untouched.
    bump(&db, &m60, "flags = 1").await;
    assert_eq!(
        commit(&app, 'a', &as_b("60"), &pending(2)).await,
        CommitOutcome::Committed
    );
    assert_eq!(
        user_priority(&db, &user_b, &m60).await.expect("b").0,
        "pending"
    );
    assert_eq!(
        user_priority(&db, &user_a, &m60).await.expect("a").0,
        "important"
    );

    // B classifies first on another message; A's later classified result writes A's own decision.
    let m61 = rid('a', "61");
    assert_eq!(
        commit(&app, 'a', &as_b("61"), &scored(1, MODEL, 0.75, strict)).await,
        CommitOutcome::Committed
    );
    assert_eq!(
        commit(
            &app,
            'a',
            &target('a', "61"),
            &scored(1, MODEL, 0.75, UserCorrections::default())
        )
        .await,
        CommitOutcome::Committed
    );
    assert_eq!(
        user_priority(&db, &user_a, &m61).await.expect("a").0,
        "important"
    );
    assert_eq!(
        user_priority(&db, &user_b, &m61).await.expect("b").0,
        "needs_review"
    );
}
