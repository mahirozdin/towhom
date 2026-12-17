// SPDX-License-Identifier: AGPL-3.0-only
//! P10.04 acceptance: custom box scoring (blueprint §4.4; docs/product/smart-boxes.md "Custom smart boxes";
//! docs/architecture/decision-engine.md pipeline step F).
//!
//! Expected values come from the spec, not from the implementation:
//! * a box's labels are extra model tasks: the user's boxes become one request's custom labels in box order, and
//!   the calibrated answers are read back per box; a `pending` result caches nothing;
//! * a message matches when a label reaches that label's `min_score` (alternative descriptions); the box score is
//!   the highest label score; out-of-range or missing scores are refused, never read as zero;
//! * semantic scores are cached by `box_id + box_version + model_version + message_revision`: a cached score is
//!   answered only for that whole key, and a score of a stale message revision, box version or model is discarded,
//!   never written; a deleted box or message takes nothing;
//! * an edit that keeps the labels re-keys the cached scores to the new version and re-decides the match with the
//!   new thresholds, without a model run;
//! * tenant isolation (I-09): another organization's transaction neither sees nor writes the cache; provider state
//!   (flags, revisions, folder locations) is never touched (I-07).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::BTreeMap;

use decision_engine::{
    ActiveModel, BoxCommit, BoxScore, BoxScoreError, BoxScoreTarget, BoxStale, BoxTask,
    CalibratedResult, Calibration, CalibrationInput, Calibrator, Classification, ScoreKey,
    ServingError, TaskRegistry, TaskScores, box_scores, cached_score, commit_box_score,
    custom_labels, rekey_box_scores,
};
use domain::id::{MailboxAccountId, MessageId, OrganizationId, Uuid};
use domain::smart_box::{BoxDefinition, TenantScope};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ENVELOPE: &str = "decode('01' || repeat('00', 60), 'hex')";
const M1: &str = "box-model-v1";
const M2: &str = "box-model-v2";

fn rid(t: char, k: &str) -> String {
    format!("01900000-0000-7000-8000-00000000{t}0{k}")
}

fn org(t: char) -> OrganizationId {
    (if t == 'a' { ORG_A } else { ORG_B }).parse().expect("org")
}

fn box_id(t: char) -> Uuid {
    rid(t, "70").parse().expect("box")
}

fn definition(version: u32, labels: &[(&str, f64)]) -> BoxDefinition {
    let semantic: Vec<String> = labels
        .iter()
        .map(|(l, m)| format!(r#"{{"label":"{l}","min_score":{m}}}"#))
        .collect();
    let text = format!(
        r#"{{"name":"Invoices","version":{version},"semantic":[{}],"action":"view_only"}}"#,
        semantic.join(",")
    );
    BoxDefinition::parse(&text, &TenantScope::new(org('a'), [])).expect("definition")
}

fn task(version: u32, labels: &[(&str, f64)]) -> BoxTask {
    BoxTask::new(box_id('a'), &definition(version, labels)).expect("task")
}

fn score(label_scores: &[f32], score: f32, matched: bool) -> BoxScore {
    BoxScore {
        label_scores: label_scores.to_vec(),
        score,
        matched,
    }
}

#[test]
fn a_box_matches_when_any_label_reaches_its_min_score() {
    let t = task(
        1,
        &[
            ("a customer asks for payment", 0.8),
            ("an invoice is overdue", 0.5),
        ],
    );
    // The second label reaches its own threshold although the first, higher score does not reach 0.8.
    assert_eq!(
        t.score(&[0.6, 0.55]).expect("score"),
        score(&[0.6, 0.55], 0.6, true)
    );
    // Neither label reaches its threshold: no match, the score is still the highest label score.
    assert_eq!(
        t.score(&[0.79, 0.49]).expect("score"),
        score(&[0.79, 0.49], 0.79, false)
    );
    // Exactly at the threshold matches.
    assert!(t.score(&[0.8, 0.0]).expect("score").matched);
    // A threshold whose f32 score sits just below it in f64 (0.9 as f32 is 0.899999976...) still matches: the match
    // is decided on the stored precision (P10.17).
    for min in [0.9, 0.7, 0.3, 0.1] {
        let exact = task(1, &[("a customer asks for payment", min)]);
        assert!(
            exact.score(&[min as f32]).expect("score").matched,
            "score {min} must reach min_score {min}"
        );
        assert!(
            !exact
                .score(&[(min - 0.0001) as f32])
                .expect("score")
                .matched,
            "score below {min} must not reach it"
        );
    }
    // Scores are kept to four places and the match is decided on the kept value.
    assert_eq!(
        t.score(&[0.799_96, 0.1]).expect("score"),
        score(&[0.8, 0.1], 0.8, true)
    );
    // Malformed model output is refused, never read as a zero.
    assert_eq!(
        t.score(&[0.9]),
        Err(BoxScoreError::LabelCount {
            expected: 2,
            got: 1
        })
    );
    assert_eq!(t.score(&[1.2, 0.1]), Err(BoxScoreError::OutOfRange));
    assert_eq!(t.score(&[f32::NAN, 0.1]), Err(BoxScoreError::OutOfRange));
}

#[test]
fn box_labels_are_model_tasks_read_back_per_box() {
    let a = task(3, &[("a customer asks for payment", 0.8)]);
    let b = BoxTask::new(
        rid('a', "71").parse().expect("box"),
        &definition(
            1,
            &[
                ("a flight or hotel booking", 0.7),
                ("bir otel rezervasyonu", 0.7),
            ],
        ),
    )
    .expect("task");
    let labels = custom_labels(&[a.clone(), b.clone()]);
    assert_eq!(labels.len(), 3);
    assert_eq!(
        (labels[0].box_id(), labels[0].box_version()),
        (box_id('a').to_string().as_str(), 3)
    );
    assert_eq!(labels[2].text(), "bir otel rezervasyonu");
    assert_eq!(labels[1].box_id(), labels[2].box_id());

    let reg = TaskRegistry::taxonomy_v1();
    let raw = Classification {
        model_version: M1.into(),
        taxonomy_version: 1,
        message_revision: 1,
        fixed: fixed_scores(&reg),
        custom: vec![0.9, 0.2, 0.75],
    };
    let result = calibrator().calibrate(&raw, CalibrationInput::default());
    let scores = box_scores(&[a.clone(), b.clone()], &result)
        .expect("scores")
        .expect("classified");
    assert_eq!(scores[0], score(&[0.9], 0.9, true));
    assert_eq!(scores[1], score(&[0.2, 0.75], 0.75, true));
    // A result with a different label count is refused.
    assert!(box_scores(std::slice::from_ref(&a), &result).is_err());
    // A pending result caches nothing.
    let pending = CalibratedResult::pending(M1, &reg, 1, &ServingError::Overloaded);
    assert_eq!(box_scores(&[a, b], &pending), Ok(None));
}

#[test]
fn only_a_label_change_needs_the_model_again() {
    let v1 = task(1, &[("a customer asks for payment", 0.8)]);
    // Threshold-only edit and an edit that only changes whitespace: the same question to the model.
    assert!(v1.same_labels(&task(2, &[("a customer asks for payment", 0.5)])));
    assert!(v1.same_labels(&task(2, &[("a  customer   asks for payment", 0.8)])));
    // A new wording, an extra label or a reordering asks something else.
    assert!(!v1.same_labels(&task(2, &[("a supplier asks for payment", 0.8)])));
    assert!(!v1.same_labels(&task(
        2,
        &[("a customer asks for payment", 0.8), ("an invoice", 0.8)]
    )));
    // A label left empty by cleaning (invisible characters only) cannot be a model task.
    let text = "{\"name\":\"x\",\"version\":1,\"semantic\":[{\"label\":\"\\u200b\\u200b\",\"min_score\":0.5}],\"action\":\"view_only\"}";
    let def = BoxDefinition::parse(text, &TenantScope::new(org('a'), [])).expect("schema-valid");
    assert!(BoxTask::new(box_id('a'), &def).is_err());
}

fn fixed_scores(reg: &TaskRegistry) -> TaskScores {
    let mut m: BTreeMap<String, BTreeMap<String, f32>> = BTreeMap::new();
    for t in reg.tasks() {
        m.insert(
            t.name.into(),
            t.labels.iter().map(|l| (l.name.to_owned(), 0.1)).collect(),
        );
    }
    TaskScores::new(m)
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
        "schema": "towhom.calibration/1", "model_version": M1, "taxonomy_version": 1,
        "dataset": "synthetic-calibration-fixture@1", "sample_size": 1000, "maps": maps,
        "importance": {"important_at": 0.7, "not_important_below": 0.3, "max_user_shift": 0.1,
                       "truncation_margin": 0.1, "reason_at": 0.8}
    });
    let record = Calibration::from_json(&json.to_string(), &reg).expect("record");
    Calibrator::new(reg, record).expect("calibrator")
}

/// Org `t`: one member, one account, messages 60–62 in the inbox, and the member's box 70 (version 1).
fn fixture(t: char) -> String {
    let o = if t == 'a' { ORG_A } else { ORG_B };
    let r = |k: &str| rid(t, k);
    let mut msgs = Vec::new();
    let mut locs = Vec::new();
    for (i, k) in ["60", "61", "62"].iter().enumerate() {
        msgs.push(format!(
            "('{}', '{o}', '{}', 'imap:1:{}', '{}', '2026-12-09T08:00:00Z', 10)",
            r(k),
            r("10"),
            i + 1,
            r("50")
        ));
        locs.push(format!(
            "(uuidv7(), '{o}', '{}', '{}', '{}', {})",
            r("10"),
            r(k),
            r("20"),
            i + 1
        ));
    }
    format!(
        "INSERT INTO users (id, identity_issuer, identity_subject) VALUES ('{u}', 'https://id.test', 'u-{t}');
         INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org {t}', 'eu');
         INSERT INTO memberships (id, organization_id, user_id, role) VALUES ('{m}', '{o}', '{u}', 'owner');
         INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                                       identity_key_version, email_enc) VALUES
            ('{a}', '{o}', 'personal', 'gmail', 'imap', decode(repeat('{t}1', 32), 'hex'), 1, {ENVELOPE});
         INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, role) VALUES
            ('{f}', '{o}', '{a}', 'INBOX', 'INBOX', 'inbox');
         INSERT INTO threads (id, organization_id, mailbox_account_id, last_activity_at, confidence) VALUES
            ('{th}', '{o}', '{a}', '2026-12-09T08:00:00Z', 'high');
         INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         VALUES {msgs};
         INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id, provider_uid)
         VALUES {locs};
         INSERT INTO smart_boxes (id, organization_id, owner_scope, membership_id, name, definition, status)
         VALUES ('{b}', '{o}', 'user', '{m}', 'Invoices', '{{\"name\":\"Invoices\"}}', 'draft');",
        u = r("01"),
        m = r("02"),
        a = r("10"),
        f = r("20"),
        th = r("50"),
        b = r("70"),
        msgs = msgs.join(", "),
        locs = locs.join(", "),
    )
}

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

fn target(t: char, msg: &str) -> BoxScoreTarget {
    BoxScoreTarget {
        organization: org(t),
        mailbox_account: rid(t, "10").parse::<MailboxAccountId>().expect("account"),
        message: rid(t, msg).parse::<MessageId>().expect("message"),
    }
}

fn key(box_version: u32, model: &str, revision: u64) -> ScoreKey {
    ScoreKey {
        box_id: box_id('a'),
        box_version,
        model_version: model.into(),
        message_revision: revision,
    }
}

fn active(model: &str) -> ActiveModel {
    ActiveModel {
        model_version: model.into(),
        taxonomy_version: 1,
    }
}

/// Commits in a transaction scoped to `scope`.
async fn commit(
    app: &PgPool,
    scope: char,
    t: &BoxScoreTarget,
    k: &ScoreKey,
    s: &BoxScore,
    model: &str,
) -> BoxCommit {
    let mut tx = tenancy::scoped(app, org(scope), None).await.expect("scope");
    let out = commit_box_score(&mut tx, t, k, s, &active(model))
        .await
        .expect("commit");
    tx.commit().await.expect("tx commit");
    out
}

async fn cached(app: &PgPool, scope: char, msg: &str, k: &ScoreKey) -> Option<BoxScore> {
    let mut tx = tenancy::scoped(app, org(scope), None).await.expect("scope");
    let m: MessageId = rid('a', msg).parse().expect("message");
    cached_score(&mut tx, m, k).await.expect("read")
}

/// Provider-visible state of every message: flags, revision, folder locations.
async fn provider_state(db: &PgPool) -> Vec<(String, i64, i64, String)> {
    sqlx::query(
        "SELECT m.id::text, m.flags::bigint, m.revision,
                COALESCE(string_agg(l.folder_id::text || ':' || l.provider_uid || ':' || l.flags, ',' ORDER BY l.folder_id), '')
           FROM messages m LEFT JOIN message_locations l ON l.message_id = m.id
          GROUP BY m.id ORDER BY m.id",
    )
    .fetch_all(db)
    .await
    .expect("read")
    .into_iter()
    .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
    .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_score_cache_is_versioned_and_never_takes_a_stale_score() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    for t in ['a', 'b'] {
        db.execute(AssertSqlSafe(fixture(t)))
            .await
            .expect("fixture");
    }
    let app = app_pool(&db).await;
    let v1 = task(1, &[("a customer asks for payment", 0.8)]);
    let s = v1.score(&[0.7]).expect("score");
    assert!(!s.matched);

    // A current score is written and answered for exactly its key.
    let t60 = target('a', "60");
    assert_eq!(
        commit(&app, 'a', &t60, &key(1, M1, 1), &s, M1).await,
        BoxCommit::Committed
    );
    assert_eq!(
        cached(&app, 'a', "60", &key(1, M1, 1)).await,
        Some(s.clone())
    );
    for miss in [key(2, M1, 1), key(1, M2, 1), key(1, M1, 2)] {
        assert_eq!(cached(&app, 'a', "60", &miss).await, None, "{miss:?}");
    }
    // The same key again does not rewrite the row.
    assert_eq!(
        commit(&app, 'a', &t60, &key(1, M1, 1), &s, M1).await,
        BoxCommit::Discarded(BoxStale::Superseded)
    );

    // Stale model: discarded before anything is read.
    assert_eq!(
        commit(&app, 'a', &target('a', "61"), &key(1, M1, 1), &s, M2).await,
        BoxCommit::Discarded(BoxStale::ModelVersion {
            computed: M1.into(),
            active: M2.into()
        })
    );
    // The message changed after its state was built (a flag change bumps the revision).
    db.execute(AssertSqlSafe(format!(
        "UPDATE messages SET flags = 1 WHERE id = '{}'",
        rid('a', "61")
    )))
    .await
    .expect("touch");
    assert_eq!(
        commit(&app, 'a', &target('a', "61"), &key(1, M1, 1), &s, M1).await,
        BoxCommit::Discarded(BoxStale::MessageRevision {
            computed: 1,
            current: 2
        })
    );
    // At the new revision it is current again.
    assert_eq!(
        commit(&app, 'a', &target('a', "61"), &key(1, M1, 2), &s, M1).await,
        BoxCommit::Committed
    );
    // The box was edited (labels changed) after the labels were taken.
    db.execute(AssertSqlSafe(format!(
        "UPDATE smart_boxes SET version = 2 WHERE id = '{}'",
        box_id('a')
    )))
    .await
    .expect("edit");
    assert_eq!(
        commit(&app, 'a', &target('a', "62"), &key(1, M1, 1), &s, M1).await,
        BoxCommit::Discarded(BoxStale::BoxVersion {
            computed: 1,
            current: 2
        })
    );

    // A threshold-only edit to version 2: the cached label scores move to the new key, the match is re-decided
    // with the new threshold, no model run; the old key misses.
    let v2 = task(2, &[("a customer asks for payment", 0.6)]);
    assert!(v1.same_labels(&v2));
    {
        let mut tx = tenancy::scoped(&app, org('a'), None).await.expect("scope");
        assert_eq!(rekey_box_scores(&mut tx, 1, &v2).await.expect("rekey"), 2);
        tx.commit().await.expect("tx commit");
    }
    assert_eq!(
        cached(&app, 'a', "60", &key(2, M1, 1)).await,
        Some(score(&[0.7], 0.7, true))
    );
    assert_eq!(cached(&app, 'a', "60", &key(1, M1, 1)).await, None);
    // A threshold exactly at the stored score matches after a re-key too (0.7 as real is 0.699999988...; P10.17).
    let v3 = task(3, &[("a customer asks for payment", 0.7)]);
    {
        let mut tx = tenancy::scoped(&app, org('a'), None).await.expect("scope");
        assert_eq!(rekey_box_scores(&mut tx, 2, &v3).await.expect("rekey"), 2);
        tx.commit().await.expect("tx commit");
    }
    assert_eq!(
        cached(&app, 'a', "60", &key(3, M1, 1)).await,
        Some(score(&[0.7], 0.7, true))
    );
    // And back to version 2 for the rest of the scenario.
    {
        let mut tx = tenancy::scoped(&app, org('a'), None).await.expect("scope");
        assert_eq!(rekey_box_scores(&mut tx, 3, &v2).await.expect("rekey"), 2);
        tx.commit().await.expect("tx commit");
    }
    // The new version scores message 62.
    assert_eq!(
        commit(
            &app,
            'a',
            &target('a', "62"),
            &key(2, M1, 1),
            &v2.score(&[0.3]).expect("s"),
            M1
        )
        .await,
        BoxCommit::Committed
    );

    // Tenant isolation: B's transaction sees none of A's cache and cannot write a score for A's message.
    assert_eq!(cached(&app, 'b', "60", &key(2, M1, 1)).await, None);
    assert_eq!(
        commit(&app, 'b', &target('a', "60"), &key(2, M1, 1), &s, M1).await,
        BoxCommit::Discarded(BoxStale::MessageGone)
    );
    // A deleted message or box takes nothing.
    db.execute(AssertSqlSafe(format!(
        "UPDATE messages SET deleted_at = now() WHERE id = '{}'",
        rid('a', "62")
    )))
    .await
    .expect("delete message");
    assert_eq!(
        commit(&app, 'a', &target('a', "62"), &key(2, M1, 1), &s, M1).await,
        BoxCommit::Discarded(BoxStale::MessageGone)
    );
    let before = provider_state(&db).await;
    db.execute(AssertSqlSafe(format!(
        "UPDATE smart_boxes SET deleted_at = now() WHERE id = '{}'",
        box_id('a')
    )))
    .await
    .expect("delete box");
    assert_eq!(
        commit(&app, 'a', &target('a', "60"), &key(2, M1, 1), &s, M1).await,
        BoxCommit::Discarded(BoxStale::BoxGone)
    );
    // Scoring never touched provider state (I-07): only the test's own flag change moved a revision.
    assert_eq!(provider_state(&db).await, before);
    let flags: i64 = sqlx::query_scalar("SELECT coalesce(sum(flags), 0)::bigint FROM messages")
        .fetch_one(&db)
        .await
        .expect("flags");
    assert_eq!(flags, 1);
}
