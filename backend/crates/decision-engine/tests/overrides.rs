// SPDX-License-Identifier: AGPL-3.0-only
//! P10.01 acceptance: user overrides (blueprint §4.3, §10.5; docs/architecture/decision-engine.md "User overrides").
//!
//! Pure rules ([`apply_overrides`]):
//! * VIP makes a message Important with `vip_sender` first; never-important makes it not important without codes;
//!   a correction sets the message's importance; Screener and category corrections never change importance;
//! * the newest explicit override wins, whatever the order it is read in;
//! * no override: the model's decision and codes, `provenance: model`;
//! * the per-user shift counts only corrections against the model.
//!
//! Against PostgreSQL through the production app role inside `tenancy::scoped` (RLS, I-09):
//! * a VIP set on one message applies at once to every classified message of that sender for this user only (the
//!   other member of the organization keeps the model's decision), and a message not classified yet shows the
//!   choice as soon as it is committed;
//! * a newer correction of one message beats the older VIP of its sender, and the other way round;
//! * an override survives a model upgrade: the new model's commit re-applies it; clearing it restores the newest
//!   model decision, never a stale one;
//! * a message without a sender refuses sender kinds; another tenant's message is gone;
//! * provider state is untouched (I-07): message flags, revisions and folder locations stay as they were.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::BTreeMap;

use decision_engine::{
    ActiveModel, CalibratedResult, Calibration, CalibrationInput, Calibrator, Classification,
    CommitOutcome, CommitTarget, Decision, OverrideChange, OverrideError, OverrideKind,
    OverrideTarget, OverrideValue, PriorityView, Provenance, ScreenerChoice, TaskRegistry,
    TaskScores, UserOverride, VIP_REASON, apply_overrides, change_override, commit_classification,
    corrections_from, user_corrections,
};
use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ENVELOPE: &str = "decode('01' || repeat('00', 60), 'hex')";
const V1: &str = "decision-test-v1";
const V2: &str = "decision-test-v2";

fn o(kind: OverrideKind, value: OverrideValue, at: i64) -> UserOverride {
    UserOverride {
        kind,
        value,
        set_at_us: at,
        id: format!("{at:020}"),
    }
}

fn correction(to: Decision, model: Decision) -> OverrideValue {
    OverrideValue::Importance { to, model }
}

fn codes(c: &[&str]) -> Vec<String> {
    c.iter().map(|s| (*s).to_owned()).collect()
}

#[test]
fn vip_never_and_corrections_are_applied_last_newest_wins() {
    let model = codes(&["action_required", "deadline"]);
    // No override: the model's decision.
    let a = apply_overrides(Decision::NeedsReview, &model, &[]);
    assert_eq!(
        (a.decision, a.reason_codes.clone(), a.provenance),
        (Decision::NeedsReview, model.clone(), Provenance::Model)
    );
    // VIP: Important, `vip_sender` first, the model's codes kept.
    let vip = o(OverrideKind::Vip, OverrideValue::Empty, 10);
    let a = apply_overrides(Decision::NeedsReview, &model, std::slice::from_ref(&vip));
    assert_eq!(a.decision, Decision::Important);
    assert_eq!(
        a.reason_codes,
        codes(&[VIP_REASON, "action_required", "deadline"])
    );
    assert_eq!(a.provenance, Provenance::UserOverride);
    // VIP over a confidently routine model result: Important, only `vip_sender` (not_important had no codes).
    let a = apply_overrides(Decision::NotImportant, &[], std::slice::from_ref(&vip));
    assert_eq!(
        (a.decision, a.reason_codes),
        (Decision::Important, codes(&[VIP_REASON]))
    );
    // Never important: not important, no codes, whatever the model said.
    let never = o(OverrideKind::NeverImportant, OverrideValue::Empty, 20);
    let a = apply_overrides(
        Decision::Important,
        &codes(&["security_alert"]),
        std::slice::from_ref(&never),
    );
    assert_eq!(
        (a.decision, a.reason_codes.is_empty(), a.provenance),
        (Decision::NotImportant, true, Provenance::UserOverride)
    );
    // Newest wins in either read order: a later message correction beats the older VIP …
    let fix = o(
        OverrideKind::MessageCorrection,
        correction(Decision::NotImportant, Decision::Important),
        30,
    );
    for list in [
        vec![vip.clone(), fix.clone()],
        vec![fix.clone(), vip.clone()],
    ] {
        assert_eq!(
            apply_overrides(Decision::Important, &model, &list).decision,
            Decision::NotImportant
        );
    }
    // … and a later VIP beats the older correction.
    let vip_later = o(OverrideKind::Vip, OverrideValue::Empty, 40);
    for list in [
        vec![fix.clone(), vip_later.clone()],
        vec![vip_later.clone(), fix.clone()],
    ] {
        assert_eq!(
            apply_overrides(Decision::NeedsReview, &model, &list).decision,
            Decision::Important
        );
    }
    // A correction to Important keeps the model's codes, never invents one.
    let up = o(
        OverrideKind::MessageCorrection,
        correction(Decision::Important, Decision::NeedsReview),
        50,
    );
    let a = apply_overrides(Decision::NeedsReview, &model, &[up]);
    assert_eq!(
        (a.decision, a.reason_codes),
        (Decision::Important, model.clone())
    );
    // Screener and category corrections never decide importance; the newest Screener choice is reported.
    let others = [
        o(OverrideKind::ScreenerDeny, OverrideValue::Empty, 60),
        o(OverrideKind::ScreenerAllow, OverrideValue::Empty, 70),
        o(
            OverrideKind::CategoryCorrection,
            OverrideValue::Categories(vec!["finance"]),
            80,
        ),
    ];
    let a = apply_overrides(Decision::NeedsReview, &model, &others);
    assert_eq!(
        (a.decision, a.provenance),
        (Decision::NeedsReview, Provenance::Model)
    );
    assert_eq!(a.screener, Some(ScreenerChoice::Allow));
    assert_eq!(a.categories, Some(vec!["finance"]));
    // Pending mail stays pending without an override, and a VIP shows it as Important at once.
    assert_eq!(
        apply_overrides(Decision::Pending, &[], &[]).decision,
        Decision::Pending
    );
    assert_eq!(
        apply_overrides(Decision::Pending, &[], &[vip]).decision,
        Decision::Important
    );
}

#[test]
fn values_are_checked_and_corrections_count_only_against_the_model() {
    assert!(
        OverrideValue::Empty
            .check(OverrideKind::MessageCorrection)
            .is_err()
    );
    assert!(
        correction(Decision::NeedsReview, Decision::Important)
            .check(OverrideKind::MessageCorrection)
            .is_err()
    );
    assert!(
        OverrideValue::Categories(vec!["finance", "finance"])
            .check(OverrideKind::CategoryCorrection)
            .is_err()
    );
    assert!(
        OverrideValue::Categories(vec![])
            .check(OverrideKind::CategoryCorrection)
            .is_ok()
    );
    assert!(
        OverrideValue::Categories(vec!["finance"])
            .check(OverrideKind::Vip)
            .is_err()
    );
    let list = [
        o(
            OverrideKind::MessageCorrection,
            correction(Decision::Important, Decision::NeedsReview),
            1,
        ),
        o(
            OverrideKind::MessageCorrection,
            correction(Decision::Important, Decision::NotImportant),
            2,
        ),
        // Agreeing with the model is not a correction.
        o(
            OverrideKind::MessageCorrection,
            correction(Decision::Important, Decision::Important),
            3,
        ),
        o(
            OverrideKind::MessageCorrection,
            correction(Decision::NotImportant, Decision::Important),
            4,
        ),
        o(
            OverrideKind::MessageCorrection,
            correction(Decision::NotImportant, Decision::NeedsReview),
            5,
        ),
        o(OverrideKind::Vip, OverrideValue::Empty, 6),
    ];
    let c = corrections_from(&list);
    assert_eq!((c.marked_important, c.marked_not_important), (2, 1));
}

/// P10.07 (UX-08, ADR-0024, owner decision KR38): a task correction takes only that task's reason code out of the
/// user's view — the message leaves Action Required / Awaiting Reply and keeps its importance and provenance.
#[test]
fn a_task_correction_removes_only_that_task_and_keeps_importance() {
    let model = codes(&["action_required", "reply_expected", "deadline"]);
    let off = |t: Vec<&'static str>, at: i64| {
        o(OverrideKind::TaskCorrection, OverrideValue::Tasks(t), at)
    };
    let a = apply_overrides(
        Decision::Important,
        &model,
        &[off(vec!["action_required"], 1)],
    );
    assert_eq!(
        (a.decision, a.reason_codes, a.provenance),
        (
            Decision::Important,
            codes(&["reply_expected", "deadline"]),
            Provenance::Model
        )
    );
    let a = apply_overrides(
        Decision::NeedsReview,
        &model,
        &[off(vec!["reply_expected"], 1)],
    );
    assert_eq!(
        (a.decision, a.reason_codes),
        (
            Decision::NeedsReview,
            codes(&["action_required", "deadline"])
        )
    );
    // With VIP: still Important through the VIP, `vip_sender` kept, the corrected task gone (order does not matter).
    let a = apply_overrides(
        Decision::NeedsReview,
        &model,
        &[
            off(vec!["action_required", "reply_expected"], 5),
            o(OverrideKind::Vip, OverrideValue::Empty, 1),
        ],
    );
    assert_eq!(
        (a.decision, a.reason_codes, a.provenance),
        (
            Decision::Important,
            codes(&[VIP_REASON, "deadline"]),
            Provenance::UserOverride
        )
    );
    // A correction to Important keeps the model codes minus the corrected task.
    let a = apply_overrides(
        Decision::NeedsReview,
        &model,
        &[
            off(vec!["action_required"], 1),
            o(
                OverrideKind::MessageCorrection,
                correction(Decision::Important, Decision::NeedsReview),
                2,
            ),
        ],
    );
    assert_eq!(a.reason_codes, codes(&["reply_expected", "deadline"]));
    // Values: one or two distinct correctable tasks; never another kind's value; never on another kind.
    for bad in [
        vec![],
        vec!["action_required", "action_required"],
        vec!["urgent"],
        vec!["deadline"],
    ] {
        assert!(
            OverrideValue::Tasks(bad)
                .check(OverrideKind::TaskCorrection)
                .is_err()
        );
    }
    assert!(
        OverrideValue::Empty
            .check(OverrideKind::TaskCorrection)
            .is_err()
    );
    assert!(
        OverrideValue::Tasks(vec!["reply_expected", "action_required"])
            .check(OverrideKind::TaskCorrection)
            .is_ok()
    );
    assert!(
        OverrideValue::Tasks(vec!["action_required"])
            .check(OverrideKind::MessageCorrection)
            .is_err()
    );
    assert_eq!(
        OverrideKind::parse("task_correction"),
        Some(OverrideKind::TaskCorrection)
    );
    assert!(!OverrideKind::TaskCorrection.is_sender());
    // A task correction is not an importance correction: no threshold shift.
    let c = corrections_from(&[off(vec!["action_required"], 1)]);
    assert_eq!((c.marked_important, c.marked_not_important), (0, 0));
}

// ------------------------------------------------------------------------------------------------ database

fn rid(t: char, k: &str) -> String {
    format!("01900000-0000-7000-8000-000000000{t}{k}")
}

/// Org `t`: two members (01 owner, 03 member), one account, messages 60–62 from sender S, 63 from sender T, 64
/// without a sender; all in the inbox folder.
fn fixture(t: char) -> String {
    let org = if t == 'a' { ORG_A } else { ORG_B };
    let r = |k: &str| rid(t, k);
    let hash = format!("decode(repeat('{t}1', 32), 'hex')");
    let mut msgs = Vec::new();
    let mut parts = Vec::new();
    let mut locs = Vec::new();
    for (i, k) in ["60", "61", "62", "63", "64"].iter().enumerate() {
        msgs.push(format!(
            "('{}', '{org}', '{}', 'imap:1:{}', '{}', '2026-12-09T08:00:00Z', 10)",
            r(k),
            r("10"),
            i + 1,
            r("50")
        ));
        locs.push(format!(
            "(uuidv7(), '{org}', '{}', '{}', '{}', {})",
            r("10"),
            r(k),
            r("20"),
            i + 1
        ));
        let sender = match *k {
            "64" => continue,
            "63" => "'d2'",
            _ => "'d1'",
        };
        parts.push(format!(
            "(uuidv7(), '{org}', '{}', '{}', 'from', 0, {ENVELOPE}, decode(repeat({sender}, 32), 'hex'), 1)",
            r("10"),
            r(k)
        ));
    }
    format!(
        "INSERT INTO users (id, identity_issuer, identity_subject) VALUES
            ('{u}', 'https://id.test', 'u-{t}'), ('{u2}', 'https://id.test', 'u2-{t}');
         INSERT INTO organizations (id, kind, name, data_region) VALUES ('{org}', 'company', 'Org {t}', 'eu');
         INSERT INTO memberships (id, organization_id, user_id, role) VALUES
            ('{m}', '{org}', '{u}', 'owner'), ('{m2}', '{org}', '{u2}', 'member');
         INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                                       identity_key_version, email_enc) VALUES
            ('{a}', '{org}', 'personal', 'gmail', 'imap', {hash}, 1, {ENVELOPE});
         INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, role) VALUES
            ('{f}', '{org}', '{a}', 'INBOX', 'INBOX', 'inbox');
         INSERT INTO threads (id, organization_id, mailbox_account_id, last_activity_at, confidence) VALUES
            ('{th}', '{org}', '{a}', '2026-12-09T08:00:00Z', 'high');
         INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         VALUES {msgs};
         INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id, provider_uid)
         VALUES {locs};
         INSERT INTO participants (id, organization_id, mailbox_account_id, message_id, role, position, address_enc,
                                   keyed_lookup_hash, lookup_key_version)
         VALUES {parts};",
        u = r("01"),
        u2 = r("03"),
        m = r("02"),
        m2 = r("04"),
        a = r("10"),
        f = r("20"),
        th = r("50"),
        msgs = msgs.join(", "),
        locs = locs.join(", "),
        parts = parts.join(", "),
    )
}

fn org(t: char) -> OrganizationId {
    (if t == 'a' { ORG_A } else { ORG_B }).parse().expect("org")
}

fn commit_target(t: char, user: &str, msg: &str) -> CommitTarget {
    CommitTarget {
        organization: org(t),
        mailbox_account: rid(t, "10").parse::<MailboxAccountId>().expect("account"),
        message: rid(t, msg).parse::<MessageId>().expect("message"),
        user: rid(t, user).parse::<UserId>().expect("user"),
    }
}

fn override_target(t: char, msg: &str) -> OverrideTarget {
    let c = commit_target(t, "01", msg);
    OverrideTarget {
        organization: c.organization,
        mailbox_account: c.mailbox_account,
        message: c.message,
        user: c.user,
    }
}

fn calibrator(model: &str) -> Calibrator {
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
        "schema": "towhom.calibration/1", "model_version": model, "taxonomy_version": 1,
        "dataset": "synthetic-calibration-fixture@1", "sample_size": 1000, "maps": maps,
        "importance": {"important_at": 0.7, "not_important_below": 0.3, "max_user_shift": 0.1,
                       "truncation_margin": 0.1, "reason_at": 0.8}
    });
    let record = Calibration::from_json(&json.to_string(), &reg).expect("record");
    Calibrator::new(reg, record).expect("calibrator")
}

/// A result with `important` probability `important` and a confident `action_required`.
fn scored(model: &str, important: f32) -> CalibratedResult {
    scored_with(model, important, &["action_required"])
}

/// A result with `important` probability `important` and the binary `tasks` confidently `yes`.
fn scored_with(model: &str, important: f32, tasks: &[&str]) -> CalibratedResult {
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
    m.get_mut("importance")
        .expect("t")
        .insert("not_important".into(), 1.0 - important);
    for t in tasks {
        m.get_mut(*t).expect("t").insert("yes".into(), 0.9);
    }
    calibrator(model).calibrate(
        &Classification {
            model_version: model.into(),
            taxonomy_version: 1,
            message_revision: 1,
            fixed: TaskScores::new(m),
            custom: vec![],
        },
        CalibrationInput::default(),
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

async fn commit(app: &PgPool, t: &CommitTarget, r: &CalibratedResult, model: &str) {
    let mut tx = tenancy::scoped(app, t.organization, None)
        .await
        .expect("scope");
    let out = commit_classification(
        &mut tx,
        t,
        r,
        &ActiveModel {
            model_version: model.into(),
            taxonomy_version: 1,
        },
    )
    .await
    .expect("commit");
    tx.commit().await.expect("tx commit");
    assert_eq!(out, CommitOutcome::Committed);
}

async fn change(
    app: &PgPool,
    scope: char,
    t: &OverrideTarget,
    c: OverrideChange,
) -> Result<PriorityView, OverrideError> {
    let mut tx = tenancy::scoped(app, org(scope), None).await.expect("scope");
    let out = change_override(&mut tx, t, &c).await;
    if out.is_ok() {
        tx.commit().await.expect("tx commit");
    }
    out
}

/// (decision, reason codes, provenance) of a user's priority row.
async fn shown(db: &PgPool, user: &str, msg: &str) -> Option<(String, Vec<String>, String)> {
    sqlx::query(
        "SELECT decision, reason_codes, provenance FROM priorities
          WHERE user_id = $1::uuid AND message_id = $2::uuid",
    )
    .bind(user)
    .bind(msg)
    .fetch_optional(db)
    .await
    .expect("read")
    .map(|r| (r.get(0), r.get(1), r.get(2)))
}

fn s(d: &str, c: &[&str], p: &str) -> Option<(String, Vec<String>, String)> {
    Some((d.into(), codes(c), p.into()))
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
async fn overrides_apply_at_once_newest_wins_and_survive_upgrades() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    for t in ['a', 'b'] {
        db.execute(AssertSqlSafe(fixture(t)))
            .await
            .expect("fixture");
    }
    let app = app_pool(&db).await;
    let before = provider_state(&db).await;
    let (u, u2) = (rid('a', "01"), rid('a', "03"));
    let m = |k: &str| rid('a', k);

    // The model (v1) decides 60, 61 (needs review), 63 (not important) for both members; 62 is not classified yet.
    for user in ["01", "03"] {
        for msg in ["60", "61"] {
            commit(&app, &commit_target('a', user, msg), &scored(V1, 0.5), V1).await;
        }
        commit(&app, &commit_target('a', user, "63"), &scored(V1, 0.1), V1).await;
    }
    assert_eq!(
        shown(&db, &u, &m("60")).await,
        s("needs_review", &["action_required"], "model")
    );

    // VIP on 60's sender: 60 and 61 (same sender) are Important at once for this user, 63 (other sender) is not
    // touched, and the other member keeps the model's decision. 62 (no decision yet) shows the choice as soon as
    // its first result is committed.
    let v = change(
        &app,
        'a',
        &override_target('a', "60"),
        OverrideChange::Set(OverrideKind::Vip, OverrideValue::Empty),
    )
    .await
    .expect("vip");
    assert_eq!(
        (v.decision, v.provenance, v.reapplied),
        (Decision::Important, Provenance::UserOverride, 2)
    );
    assert_eq!(v.reason_codes, codes(&[VIP_REASON, "action_required"]));
    for msg in ["60", "61"] {
        assert_eq!(
            shown(&db, &u, &m(msg)).await,
            s(
                "important",
                &[VIP_REASON, "action_required"],
                "user_override"
            )
        );
        assert_eq!(
            shown(&db, &u2, &m(msg)).await,
            s("needs_review", &["action_required"], "model")
        );
    }
    assert_eq!(
        shown(&db, &u, &m("63")).await,
        s("not_important", &[], "model")
    );
    assert_eq!(shown(&db, &u, &m("62")).await, None);
    commit(&app, &commit_target('a', "01", "62"), &scored(V1, 0.1), V1).await;
    assert_eq!(
        shown(&db, &u, &m("62")).await,
        s("important", &[VIP_REASON], "user_override")
    );

    // A newer correction of 61 beats its sender's older VIP; the VIP still holds for 60.
    change(
        &app,
        'a',
        &override_target('a', "61"),
        OverrideChange::Set(
            OverrideKind::MessageCorrection,
            OverrideValue::Importance {
                to: Decision::NotImportant,
                model: Decision::Pending,
            },
        ),
    )
    .await
    .expect("correction");
    assert_eq!(
        shown(&db, &u, &m("61")).await,
        s("not_important", &[], "user_override")
    );
    assert_eq!(shown(&db, &u, &m("60")).await.expect("row").0, "important");
    // The correction recorded what the model had decided (review → not important: not a shift input).
    let mut tx = tenancy::scoped(&app, org('a'), None).await.expect("scope");
    let c = user_corrections(&mut tx, u.parse().expect("user"))
        .await
        .expect("corrections");
    tx.commit().await.expect("tx");
    assert_eq!((c.marked_important, c.marked_not_important), (0, 0));

    // Never important replaces the VIP (one importance choice per sender) and, being newest, wins for 60, 61, 62.
    change(
        &app,
        'a',
        &override_target('a', "62"),
        OverrideChange::Set(OverrideKind::NeverImportant, OverrideValue::Empty),
    )
    .await
    .expect("never");
    for msg in ["60", "61", "62"] {
        assert_eq!(
            shown(&db, &u, &m(msg)).await,
            s("not_important", &[], "user_override")
        );
    }
    let kinds: Vec<String> = sqlx::query_scalar(
        "SELECT kind FROM user_overrides WHERE user_id = $1::uuid ORDER BY kind",
    )
    .bind(&u)
    .fetch_all(&db)
    .await
    .expect("read");
    assert_eq!(kinds, codes(&["message_correction", "never_important"]));

    // A model upgrade (v2 says Important for 60) does not undo the override.
    commit(&app, &commit_target('a', "01", "60"), &scored(V2, 0.95), V2).await;
    assert_eq!(
        shown(&db, &u, &m("60")).await,
        s("not_important", &[], "user_override")
    );
    // Clearing it shows the newest model decision (v2), not the one from when the override was set.
    change(
        &app,
        'a',
        &override_target('a', "60"),
        OverrideChange::Clear(OverrideKind::NeverImportant),
    )
    .await
    .expect("clear");
    assert_eq!(
        shown(&db, &u, &m("60")).await,
        s("important", &["action_required"], "model")
    );
    // 61 keeps its own correction after the sender choice is gone.
    assert_eq!(
        shown(&db, &u, &m("61")).await,
        s("not_important", &[], "user_override")
    );

    // Screener choices never change importance.
    let v = change(
        &app,
        'a',
        &override_target('a', "60"),
        OverrideChange::Set(OverrideKind::ScreenerDeny, OverrideValue::Empty),
    )
    .await
    .expect("screener");
    assert_eq!(
        (v.decision, v.screener),
        (Decision::Important, Some(ScreenerChoice::Deny))
    );

    // A sender kind for a message without a sender; another tenant's message; an invalid value.
    assert!(matches!(
        change(
            &app,
            'a',
            &override_target('a', "64"),
            OverrideChange::Set(OverrideKind::Vip, OverrideValue::Empty)
        )
        .await,
        Err(OverrideError::NoSender)
    ));
    assert!(matches!(
        change(
            &app,
            'b',
            &OverrideTarget {
                organization: org('b'),
                ..override_target('a', "60")
            },
            OverrideChange::Set(OverrideKind::Vip, OverrideValue::Empty)
        )
        .await,
        Err(OverrideError::MessageGone)
    ));
    assert!(matches!(
        change(
            &app,
            'a',
            &override_target('a', "63"),
            OverrideChange::Set(
                OverrideKind::CategoryCorrection,
                OverrideValue::Categories(vec!["finance", "finance"])
            )
        )
        .await,
        Err(OverrideError::Invalid(_))
    ));
    // Org B saw none of it.
    let b_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM user_overrides WHERE organization_id = $1::uuid")
            .bind(ORG_B)
            .fetch_one(&db)
            .await
            .expect("count");
    assert_eq!(b_rows, 0);

    // I-07: nothing the provider sees has changed.
    assert_eq!(provider_state(&db).await, before);
}

/// Review P10-R0-9: clearing a sender kind removes that kind only. With `screener_deny` set, clearing
/// `screener_allow` keeps the Deny; with `never_important` set, clearing `vip` keeps never-important.
#[tokio::test(flavor = "multi_thread")]
async fn clearing_one_sender_override_keeps_its_opposite() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    db.execute(AssertSqlSafe(fixture('a')))
        .await
        .expect("fixture");
    let app = app_pool(&db).await;
    let u = rid('a', "01");
    commit(&app, &commit_target('a', "01", "60"), &scored(V1, 0.95), V1).await;
    let t = override_target('a', "60");
    let kinds = || async {
        sqlx::query_scalar::<_, String>(
            "SELECT kind FROM user_overrides WHERE user_id = $1::uuid ORDER BY kind",
        )
        .bind(&u)
        .fetch_all(&db)
        .await
        .expect("read")
    };

    change(
        &app,
        'a',
        &t,
        OverrideChange::Set(OverrideKind::ScreenerDeny, OverrideValue::Empty),
    )
    .await
    .expect("deny");
    change(
        &app,
        'a',
        &t,
        OverrideChange::Set(OverrideKind::NeverImportant, OverrideValue::Empty),
    )
    .await
    .expect("never");
    let v = change(
        &app,
        'a',
        &t,
        OverrideChange::Clear(OverrideKind::ScreenerAllow),
    )
    .await
    .expect("clear allow");
    assert_eq!(v.screener, Some(ScreenerChoice::Deny));
    let v = change(&app, 'a', &t, OverrideChange::Clear(OverrideKind::Vip))
        .await
        .expect("clear vip");
    assert_eq!(
        (v.decision, v.provenance, v.screener),
        (
            Decision::NotImportant,
            Provenance::UserOverride,
            Some(ScreenerChoice::Deny)
        )
    );
    assert_eq!(kinds().await, codes(&["never_important", "screener_deny"]));

    // Clearing the kind that is set does remove it; Set still replaces the family's older choice.
    let v = change(
        &app,
        'a',
        &t,
        OverrideChange::Clear(OverrideKind::ScreenerDeny),
    )
    .await
    .expect("clear deny");
    assert_eq!(v.screener, None);
    change(
        &app,
        'a',
        &t,
        OverrideChange::Set(OverrideKind::Vip, OverrideValue::Empty),
    )
    .await
    .expect("vip");
    assert_eq!(kinds().await, codes(&["vip"]));
}

/// Review P10-R0-7: a classification commit that runs while an override of the same user is being set must not
/// write a result computed without that override. The override transaction sets VIP on 60's sender and is still
/// open when the model commits "not important" for 62 (same sender, no priority row yet); once both are done, 62
/// shows the VIP, not the stale model-only decision.
#[tokio::test(flavor = "multi_thread")]
async fn a_concurrent_classification_does_not_overwrite_a_newer_override() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    db.execute(AssertSqlSafe(fixture('a')))
        .await
        .expect("fixture");
    let app = app_pool(&db).await;
    let u = rid('a', "01");

    let mut over = tenancy::scoped(&app, org('a'), None).await.expect("scope");
    change_override(
        &mut over,
        &override_target('a', "60"),
        &OverrideChange::Set(OverrideKind::Vip, OverrideValue::Empty),
    )
    .await
    .expect("vip");

    let classify = {
        let app = app.clone();
        tokio::spawn(async move {
            commit(&app, &commit_target('a', "01", "62"), &scored(V1, 0.1), V1).await;
        })
    };
    // Let the classification reach its commit while the override is still open.
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    over.commit().await.expect("override commit");
    classify.await.expect("classification task");

    assert_eq!(
        shown(&db, &u, &rid('a', "62")).await,
        s("important", &[VIP_REASON], "user_override"),
        "the VIP set meanwhile applies to the newly classified message"
    );
}

/// P10.07 against PostgreSQL: the task correction applies at once to this user's row only, adds to the message's
/// earlier one, survives a model upgrade, and clearing it restores the newest model codes; provider state untouched.
#[tokio::test(flavor = "multi_thread")]
async fn task_corrections_apply_at_once_add_up_and_survive_upgrades() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    db.execute(AssertSqlSafe(fixture('a')))
        .await
        .expect("fixture");
    let app = app_pool(&db).await;
    let before = provider_state(&db).await;
    let (u, u2) = (rid('a', "01"), rid('a', "03"));
    let m60 = rid('a', "60");
    let both = ["action_required", "reply_expected"];
    for user in ["01", "03"] {
        commit(
            &app,
            &commit_target('a', user, "60"),
            &scored_with(V1, 0.9, &both),
            V1,
        )
        .await;
    }
    assert_eq!(shown(&db, &u, &m60).await, s("important", &both, "model"));

    let set = |t: Vec<&'static str>| {
        OverrideChange::Set(OverrideKind::TaskCorrection, OverrideValue::Tasks(t))
    };
    let v = change(
        &app,
        'a',
        &override_target('a', "60"),
        set(vec!["action_required"]),
    )
    .await
    .expect("task correction");
    assert_eq!(
        (v.decision, v.reason_codes.clone(), v.provenance),
        (
            Decision::Important,
            codes(&["reply_expected"]),
            Provenance::Model
        )
    );
    assert_eq!(
        shown(&db, &u, &m60).await,
        s("important", &["reply_expected"], "model")
    );
    assert_eq!(shown(&db, &u2, &m60).await, s("important", &both, "model"));
    // The second view's correction adds to the first: one row, both tasks off.
    change(
        &app,
        'a',
        &override_target('a', "60"),
        set(vec!["reply_expected"]),
    )
    .await
    .expect("second task correction");
    assert_eq!(shown(&db, &u, &m60).await, s("important", &[], "model"));
    let stored: Vec<String> = sqlx::query_scalar(
        "SELECT value::text FROM user_overrides WHERE user_id = $1::uuid AND kind = 'task_correction'",
    )
    .bind(&u)
    .fetch_all(&db)
    .await
    .expect("read");
    assert_eq!(stored.len(), 1);
    let value: serde_json::Value = serde_json::from_str(&stored[0]).expect("json");
    assert_eq!(
        value,
        serde_json::json!({"action_required": false, "reply_expected": false})
    );

    // A model upgrade does not bring the tasks back.
    commit(
        &app,
        &commit_target('a', "01", "60"),
        &scored_with(V2, 0.95, &both),
        V2,
    )
    .await;
    assert_eq!(shown(&db, &u, &m60).await, s("important", &[], "model"));
    // Invalid values are refused.
    assert!(matches!(
        change(&app, 'a', &override_target('a', "60"), set(vec!["urgent"])).await,
        Err(OverrideError::Invalid(_))
    ));
    // Clearing restores the newest model codes.
    change(
        &app,
        'a',
        &override_target('a', "60"),
        OverrideChange::Clear(OverrideKind::TaskCorrection),
    )
    .await
    .expect("clear");
    assert_eq!(shown(&db, &u, &m60).await, s("important", &both, "model"));

    // I-07: nothing the provider sees has changed.
    assert_eq!(provider_state(&db).await, before);
}
