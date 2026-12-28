// SPDX-License-Identifier: AGPL-3.0-only
//! P10.02 acceptance — E09 (I-07, ADR-0019): classification, user overrides, Screener and snooze never change
//! provider folders, labels or flags.
//!
//! Expected behaviour comes from ADR-0019 ("Physical mailbox ≠ virtual box … Classification never changes provider
//! folders, labels or flags"; Screener allow/deny "never moves anything at the provider"; snooze is virtual
//! metadata, "the provider inbox is not changed"; real mutations happen only on explicit user action through the
//! action pipeline) and docs/product/smart-boxes.md — not from the implementation.
//!
//! The **mutation spy** snapshots everything through which ToWhom changes, or would change, a mailbox at the
//! provider:
//!
//! * the provider mirror: `messages` (flags, provider key, tombstone), `message_locations` (folders and labels:
//!   a Gmail label is a location), `folders`;
//! * the provider-bound outbox: account-bound `jobs` (the `mail.action` and send work a worker applies at the
//!   provider), `operation_dedupe` (idempotent provider operations), `scheduled_actions`, `provider_drafts`;
//! * provider sessions and cursors: `connection_leases`, `sync_states`.
//!
//! Then it runs every virtual-view path that exists, through the production code and the application role (RLS
//! live): the versioned classification commit (`decision_engine::commit_classification`) for several users and
//! messages, every override kind set and cleared through the shared service layer (VIP, never important, message
//! and category corrections, Screener allow and deny), and the snooze lifecycle on its virtual table
//! (`snoozes` pending → due → done, message and thread targets; the snooze service arrives with P12.04 and must
//! keep this spy green). The views did change (priorities, overrides, snoozes), and the spy shows no change.
//!
//! Negative controls ("a deliberate flag write fails"): a real flag action (`set_flagged` through
//! `POST /v1/actions`), a flag bit written straight into the mirror, and a label/folder location added by hand are
//! each reported by the spy, so the spy is not vacuous.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::BTreeMap;

use decision_engine::{
    ActiveModel, CalibratedResult, Calibration, CalibrationInput, Calibrator, Classification,
    CommitOutcome, CommitTarget, TaskRegistry, TaskScores, commit_classification,
};
use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use service::actions::{ActionKind, ActionRequest};
use service::harness::*;
use service::overrides::OverrideRequest;
use service::{Caller, Service};
use sqlx::AssertSqlSafe;

const ENVELOPE: &str = "decode('01' || repeat('00', 60), 'hex')";
const MODEL: &str = "decision-test-v1";

/// Provider-bound tables and the rows of each the spy watches. Bookkeeping columns (`created_at`, `updated_at`,
/// `revision`) are left out: they are not provider state.
const SPIED: &[(&str, &str)] = &[
    ("messages", "TRUE"),
    ("message_locations", "TRUE"),
    ("folders", "TRUE"),
    ("jobs", "mailbox_account_id IS NOT NULL"),
    ("operation_dedupe", "TRUE"),
    ("scheduled_actions", "TRUE"),
    ("provider_drafts", "TRUE"),
    ("connection_leases", "TRUE"),
    ("sync_states", "TRUE"),
];

/// Every spied table's rows, as canonical JSON text, read as the owner (no RLS: every tenant).
async fn spy(f: &ApiFixture) -> BTreeMap<&'static str, String> {
    let mut out = BTreeMap::new();
    for (table, filter) in SPIED {
        let rows: String = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT coalesce(jsonb_agg(j ORDER BY j::text), '[]'::jsonb)::text
               FROM (SELECT to_jsonb(t) - 'created_at' - 'updated_at' - 'revision' AS j
                       FROM {table} t WHERE {filter}) s"
        )))
        .fetch_one(f.admin_pool())
        .await
        .unwrap_or_else(|e| panic!("spy {table}: {e}"));
        out.insert(*table, rows);
    }
    out
}

/// Names of the spied tables whose rows differ between two snapshots.
fn mutated(
    before: &BTreeMap<&'static str, String>,
    after: &BTreeMap<&'static str, String>,
) -> Vec<&'static str> {
    SPIED
        .iter()
        .map(|(t, _)| *t)
        .filter(|t| before.get(t) != after.get(t))
        .collect()
}

fn id<T: std::str::FromStr>(s: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    s.parse().expect("fixture id")
}

fn caller(user: &str) -> Caller {
    Caller {
        user: id::<UserId>(user),
        organization: Some(id::<OrganizationId>(ORG_A)),
        authenticated_at_s: None,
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

/// A calibrated result for `revision` with `important` probability `important`: a security alert, a receipt
/// or a newsletter by the scores of the other tasks — the kind of mail a classifier is tempted to flag or file.
fn result(revision: u64, important: f32, security: f32, marketing: f32) -> CalibratedResult {
    let reg = TaskRegistry::taxonomy_v1();
    let mut m: BTreeMap<String, BTreeMap<String, f32>> = BTreeMap::new();
    for t in reg.tasks() {
        m.insert(
            t.name.into(),
            t.labels.iter().map(|l| (l.name.to_owned(), 0.05)).collect(),
        );
    }
    let mut set = |task: &str, label: &str, p: f32| {
        m.get_mut(task).expect("task").insert(label.into(), p);
    };
    set("importance", "important", important);
    set("security_event", "yes", security);
    set("marketing", "yes", marketing);
    set("action_required", "yes", important);
    calibrator().calibrate(
        &Classification {
            model_version: MODEL.into(),
            taxonomy_version: 1,
            message_revision: revision,
            fixed: TaskScores::new(m),
            custom: vec![],
        },
        CalibrationInput::default(),
    )
}

/// Commits a classification of `message` for `user` through the application role (RLS, I-09).
async fn classify(f: &ApiFixture, user: &str, message: &str, r: &CalibratedResult) {
    let mut tx = tenancy::scoped(f.app_pool(), id(ORG_A), None)
        .await
        .expect("scope");
    let target = CommitTarget {
        organization: id::<OrganizationId>(ORG_A),
        mailbox_account: id::<MailboxAccountId>(ACCT_A),
        message: id::<MessageId>(message),
        user: id::<UserId>(user),
    };
    let active = ActiveModel {
        model_version: MODEL.into(),
        taxonomy_version: 1,
    };
    let out = commit_classification(&mut tx, &target, r, &active)
        .await
        .expect("commit");
    assert_eq!(out, CommitOutcome::Committed, "{user} {message}");
    tx.commit().await.expect("tx commit");
}

/// Runs `sql` as the application role inside organization A's scope (RLS live).
async fn as_app(f: &ApiFixture, sql: &str) {
    let mut tx = tenancy::scoped(f.app_pool(), id(ORG_A), None)
        .await
        .expect("scope");
    sqlx::query(AssertSqlSafe(sql.to_owned()))
        .execute(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"));
    tx.commit().await.expect("tx commit");
}

fn set(kind: &str) -> OverrideRequest {
    OverrideRequest {
        kind: kind.into(),
        clear: false,
        importance: None,
        categories: None,
        tasks: None,
    }
}

async fn change(s: &Service, user: &str, message: &str, key: &str, r: &OverrideRequest) {
    s.change_override(&caller(user), id(message), key, r)
        .await
        .unwrap_or_else(|e| panic!("{} on {message}: {e:?}", r.kind));
}

#[tokio::test(flavor = "multi_thread")]
async fn virtual_views_never_mutate_the_provider() {
    let f = ApiFixture::start().await.expect("fixture");
    // MSG_A[0] and MSG_A[1] come from one sender (the sender kinds need one); MSG_A[2] has none.
    let senders = [MSG_A[0], MSG_A[1]]
        .iter()
        .map(|m| {
            format!(
                "(uuidv7(), '{ORG_A}', '{ACCT_A}', '{m}', 'from', 0, {ENVELOPE}, decode(repeat('5a', 32), 'hex'), 1)"
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    f.exec(&format!(
        "INSERT INTO participants (id, organization_id, mailbox_account_id, message_id, role, position, address_enc,
                                   keyed_lookup_hash, lookup_key_version) VALUES {senders}"
    ))
    .await;
    let before = spy(&f).await;
    let flags_before = f
        .count("SELECT coalesce(sum(flags), 0)::bigint FROM messages")
        .await;

    // 1. Classification: an important security alert, a newsletter and an uncertain message, for two members.
    let mut revisions = Vec::new();
    for m in MSG_A {
        let rev = f
            .count(&format!("SELECT revision FROM messages WHERE id = '{m}'"))
            .await;
        revisions.push(u64::try_from(rev).expect("revision"));
    }
    for user in [U_OWNER_A, U_READER_A] {
        classify(&f, user, MSG_A[0], &result(revisions[0], 0.95, 0.95, 0.05)).await;
        classify(&f, user, MSG_A[1], &result(revisions[1], 0.05, 0.05, 0.95)).await;
        classify(&f, user, MSG_A[2], &result(revisions[2], 0.5, 0.05, 0.05)).await;
    }
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM classifications WHERE organization_id = '{ORG_A}' AND status = 'classified'"
        ))
        .await,
        3
    );
    assert_eq!(
        mutated(&before, &spy(&f).await),
        Vec::<&str>::new(),
        "classification"
    );

    // 2. Overrides: every kind set, then cleared, by two members (Screener allow and deny included).
    let s = &f.service;
    for (n, user) in [U_OWNER_A, U_READER_A].into_iter().enumerate() {
        let k = |step: &str| format!("e09-{n}-{step}");
        change(s, user, MSG_A[0], &k("vip"), &set("vip")).await;
        change(s, user, MSG_A[1], &k("never"), &set("never_important")).await;
        change(
            s,
            user,
            MSG_A[2],
            &k("corr"),
            &OverrideRequest {
                importance: Some("important".into()),
                ..set("message_correction")
            },
        )
        .await;
        change(
            s,
            user,
            MSG_A[2],
            &k("cat"),
            &OverrideRequest {
                categories: Some(vec!["finance".into()]),
                ..set("category_correction")
            },
        )
        .await;
        // P10.07: Action Required / Awaiting Reply correction (task_correction) is view state too.
        change(
            s,
            user,
            MSG_A[2],
            &k("task"),
            &OverrideRequest {
                tasks: Some(vec!["action_required".into(), "reply_expected".into()]),
                ..set("task_correction")
            },
        )
        .await;
        // Screener: deny the first-time sender, then allow it (newest wins).
        change(s, user, MSG_A[0], &k("deny"), &set("screener_deny")).await;
        change(s, user, MSG_A[1], &k("allow"), &set("screener_allow")).await;
    }
    let overrides = f
        .count(&format!(
            "SELECT count(*) FROM user_overrides WHERE organization_id = '{ORG_A}'"
        ))
        .await;
    assert!(overrides >= 8, "overrides stored: {overrides}");
    assert!(
        f.count("SELECT count(*) FROM priorities WHERE provenance = 'user_override'")
            .await
            > 0
    );
    assert_eq!(
        mutated(&before, &spy(&f).await),
        Vec::<&str>::new(),
        "overrides"
    );
    for kind in [
        "vip",
        "message_correction",
        "category_correction",
        "task_correction",
        "screener_allow",
    ] {
        let msg = if kind.starts_with("screener") || kind == "vip" {
            MSG_A[0]
        } else {
            MSG_A[2]
        };
        change(
            s,
            U_OWNER_A,
            msg,
            &format!("e09-clear-{kind}"),
            &OverrideRequest {
                clear: true,
                ..set(kind)
            },
        )
        .await;
    }
    assert_eq!(
        mutated(&before, &spy(&f).await),
        Vec::<&str>::new(),
        "override clears"
    );

    // 3. Snooze: virtual metadata only — snoozed, due (the message returns to the view), done; a thread snooze
    //    cancelled. The provider inbox is not changed.
    as_app(
        &f,
        &format!(
            "INSERT INTO snoozes (id, organization_id, user_id, mailbox_account_id, message_id, due_at)
             VALUES (uuidv7(), '{ORG_A}', '{U_OWNER_A}', '{ACCT_A}', '{m}', now() + interval '1 hour')",
            m = MSG_A[1]
        ),
    )
    .await;
    as_app(
        &f,
        &format!(
            "INSERT INTO snoozes (id, organization_id, user_id, mailbox_account_id, thread_id, due_at)
             SELECT uuidv7(), '{ORG_A}', '{U_READER_A}', '{ACCT_A}', thread_id, now() + interval '1 day'
               FROM messages WHERE id = '{m}'",
            m = MSG_A[1]
        ),
    )
    .await;
    as_app(
        &f,
        "UPDATE snoozes SET state = 'due' WHERE message_id IS NOT NULL",
    )
    .await;
    as_app(
        &f,
        "UPDATE snoozes SET state = CASE WHEN message_id IS NULL THEN 'cancelled' ELSE 'done' END",
    )
    .await;
    assert_eq!(
        f.count("SELECT count(*) FROM snoozes WHERE state IN ('done', 'cancelled')")
            .await,
        2
    );
    let after = spy(&f).await;
    assert_eq!(mutated(&before, &after), Vec::<&str>::new(), "snooze");
    assert_eq!(
        f.count("SELECT coalesce(sum(flags), 0)::bigint FROM messages")
            .await,
        flags_before
    );

    // Negative controls: a deliberate flag write is caught by the spy.
    // (a) A real flag action through the action pipeline: provider-bound work is recorded.
    s.submit_action(
        &caller(U_OWNER_A),
        "e09-deliberate-flag",
        &ActionRequest {
            account: id(ACCT_A),
            kind: ActionKind::SetFlagged,
            messages: vec![id(MSG_A[0])],
            value: Some(true),
            target_folder: None,
            also_folders: Vec::new(),
            from_folder: None,
        },
    )
    .await
    .expect("flag action");
    let caught = mutated(&after, &spy(&f).await);
    assert!(
        caught.contains(&"jobs") && caught.contains(&"operation_dedupe"),
        "flag action not caught: {caught:?}"
    );
    // (b) A flag bit written straight into the provider mirror.
    let base = spy(&f).await;
    f.exec(&format!(
        "UPDATE messages SET flags = flags | 2 WHERE id = '{}'",
        MSG_A[1]
    ))
    .await;
    assert_eq!(mutated(&base, &spy(&f).await), vec!["messages"], "flag bit");
    // (c) A label/folder location added by hand (a classifier "filing" mail).
    let base = spy(&f).await;
    f.exec(&format!(
        "INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id)
         VALUES (uuidv7(), '{ORG_A}', '{ACCT_A}', '{}', '{FOLDER_A_ARCHIVE}')",
        MSG_A[2]
    ))
    .await;
    assert_eq!(
        mutated(&base, &spy(&f).await),
        vec!["message_locations"],
        "label location"
    );
}
