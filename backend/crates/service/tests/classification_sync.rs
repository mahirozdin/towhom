// SPDX-License-Identifier: AGPL-3.0-only
//! P10.10 acceptance — classification to the client: the caller's decision, reason codes and Screener choices reach
//! the client through sync, per caller.
//!
//! Expected behaviour comes from TODO P10.10 ("Decision + reason codes in sync … the caller's Screener choices too, so
//! a choice made on another device applies here"), docs/architecture/sync.md (the classification commit writes a
//! change event; the client follows the change feed) and I-09 (one member's priorities never reach another):
//!
//! * a snapshot message carries the caller's classification once there is one, and none for a member without one;
//! * a classification commit and an override change each reach the caller's feed as `priority.updated` with the
//!   caller's classification as it is now (Screener allow / deny / none included); another member's change is left
//!   out of the caller's page while the cursor still moves past it;
//! * the stored change is content-free: its payload names the user only (no decision, code or text).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::BTreeMap;

use decision_engine::{
    ActiveModel, CalibratedResult, Calibration, CalibrationInput, Calibrator, Classification,
    CommitOutcome, CommitTarget, TaskRegistry, TaskScores, commit_classification,
};
use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use service::harness::*;
use service::overrides::OverrideRequest;
use service::sync::{ChangePage, ScreenerState};
use service::{Caller, Service};

const ENVELOPE: &str = "decode('01' || repeat('00', 60), 'hex')";
const MODEL: &str = "decision-test-v1";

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

async fn head_cursor(s: &Service, user: &str) -> String {
    s.snapshot(&caller(user), id(ACCT_A), None, Some(1000))
        .await
        .expect("snapshot")
        .cursor
}

async fn changes(s: &Service, user: &str, cursor: &str) -> ChangePage {
    s.changes(&caller(user), id(ACCT_A), cursor, Some(1000))
        .await
        .expect("changes")
}

/// The `priority.updated` changes of a page: (message, decision, reasons, provenance, screener).
fn priority_changes(
    page: &ChangePage,
) -> Vec<(String, String, Vec<String>, String, ScreenerState)> {
    page.changes
        .iter()
        .filter(|c| c.kind == "priority.updated")
        .map(|c| {
            let k = c
                .classification
                .as_ref()
                .expect("classification on a priority change");
            assert!(
                c.fields.is_empty(),
                "no payload fields on a priority change"
            );
            (
                c.entity_id.to_string(),
                k.decision.clone(),
                k.reasons.clone(),
                k.provenance.clone(),
                k.screener,
            )
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn classification_and_screener_choices_reach_only_the_callers_sync() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    // MSG_A[0] and MSG_A[1] come from one sender; MSG_A[2] has none.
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
    let mut revisions = Vec::new();
    for m in MSG_A {
        let rev = f
            .count(&format!("SELECT revision FROM messages WHERE id = '{m}'"))
            .await;
        revisions.push(u64::try_from(rev).expect("revision"));
    }

    // Before any classification: no snapshot message carries one.
    let snap = s
        .snapshot(&caller(U_OWNER_A), id(ACCT_A), None, Some(1000))
        .await
        .expect("snapshot");
    assert!(snap.messages.iter().all(|m| m.classification.is_none()));
    let owner_cursor = snap.cursor.clone();
    let reader_cursor = head_cursor(s, U_READER_A).await;

    // The owner's messages are classified: an important security alert and a newsletter.
    classify(
        &f,
        U_OWNER_A,
        MSG_A[0],
        &result(revisions[0], 0.95, 0.95, 0.05),
    )
    .await;
    classify(
        &f,
        U_OWNER_A,
        MSG_A[1],
        &result(revisions[1], 0.05, 0.05, 0.95),
    )
    .await;

    // The owner's feed carries both, with decision and reason codes; no Screener choice yet.
    let page = changes(s, U_OWNER_A, &owner_cursor).await;
    let got = priority_changes(&page);
    assert_eq!(got.len(), 2, "{got:?}");
    assert_eq!(got[0].0, MSG_A[0]);
    assert_eq!(got[0].1, "important");
    assert!(
        got[0].2.contains(&"security_alert".to_owned()),
        "{:?}",
        got[0].2
    );
    assert_eq!(got[0].3, "model");
    assert_eq!(got[0].4, ScreenerState::None);
    // The newsletter carries the decision the commit stored for the owner, whatever band it fell in.
    let stored = f
        .count(&format!(
            "SELECT CASE decision WHEN 'important' THEN 1 WHEN 'not_important' THEN 2
                                  WHEN 'needs_review' THEN 3 ELSE 4 END::bigint
               FROM priorities WHERE user_id = '{U_OWNER_A}' AND message_id = '{}'",
            MSG_A[1]
        ))
        .await;
    let band = ["important", "not_important", "needs_review", "pending"]
        [usize::try_from(stored - 1).expect("band")];
    assert_eq!((got[1].0.as_str(), got[1].1.as_str()), (MSG_A[1], band));
    assert_ne!(band, "important");
    let k = page
        .changes
        .iter()
        .find_map(|c| c.classification.as_ref())
        .expect("one");
    assert_eq!(k.model_version.as_deref(), Some(MODEL));
    assert_eq!(
        k.message_revision,
        i64::try_from(revisions[0]).expect("rev")
    );
    assert!(k.score.is_some_and(|p| p > 0.9));

    // The reader has no priority row: their page leaves the owner's changes out, the cursor still moves past them.
    let reader_page = changes(s, U_READER_A, &reader_cursor).await;
    assert!(
        priority_changes(&reader_page).is_empty(),
        "{:?}",
        reader_page.changes
    );
    let after = changes(s, U_READER_A, &reader_page.next_cursor).await;
    assert!(
        after.changes.is_empty(),
        "cursor moved past the left-out changes"
    );
    let reader_snap = s
        .snapshot(&caller(U_READER_A), id(ACCT_A), None, Some(1000))
        .await
        .expect("snapshot");
    assert!(
        reader_snap
            .messages
            .iter()
            .all(|m| m.classification.is_none())
    );

    // The owner's snapshot carries the classification of the classified messages only.
    let owner_snap = s
        .snapshot(&caller(U_OWNER_A), id(ACCT_A), None, Some(1000))
        .await
        .expect("snapshot");
    let by_id: BTreeMap<String, Option<String>> = owner_snap
        .messages
        .iter()
        .map(|m| {
            (
                m.message.to_string(),
                m.classification.as_ref().map(|c| c.decision.clone()),
            )
        })
        .collect();
    assert_eq!(by_id.get(MSG_A[0]), Some(&Some("important".to_owned())));
    assert_eq!(by_id.get(MSG_A[1]), Some(&Some(band.to_owned())));
    assert_eq!(by_id.get(MSG_A[2]), Some(&None));

    // A Screener deny made on one device reaches the owner's sync for every message of that sender.
    let cursor = page.next_cursor.clone();
    change(s, U_OWNER_A, MSG_A[1], "p1010-deny", &set("screener_deny")).await;
    let page = changes(s, U_OWNER_A, &cursor).await;
    let got = priority_changes(&page);
    let screened: BTreeMap<String, ScreenerState> =
        got.iter().map(|g| (g.0.clone(), g.4)).collect();
    assert_eq!(
        screened.get(MSG_A[0]),
        Some(&ScreenerState::Deny),
        "{got:?}"
    );
    assert_eq!(
        screened.get(MSG_A[1]),
        Some(&ScreenerState::Deny),
        "{got:?}"
    );
    // The snapshot agrees.
    let owner_snap = s
        .snapshot(&caller(U_OWNER_A), id(ACCT_A), None, Some(1000))
        .await
        .expect("snapshot");
    let m0 = owner_snap
        .messages
        .iter()
        .find(|m| m.message.to_string() == MSG_A[0])
        .expect("message");
    assert_eq!(
        m0.classification.as_ref().map(|c| c.screener),
        Some(ScreenerState::Deny)
    );

    // A VIP override: user_override provenance and the vip_sender reason reach the feed.
    let cursor = page.next_cursor.clone();
    change(s, U_OWNER_A, MSG_A[1], "p1010-vip", &set("vip")).await;
    let got = priority_changes(&changes(s, U_OWNER_A, &cursor).await);
    let m1 = got.iter().find(|g| g.0 == MSG_A[1]).expect("vip change");
    assert_eq!(
        (m1.1.as_str(), m1.3.as_str()),
        ("important", "user_override")
    );
    assert_eq!(m1.2.first().map(String::as_str), Some("vip_sender"));

    // Clearing the Screener choice reaches the feed as none.
    let cursor = changes(s, U_OWNER_A, &cursor).await.next_cursor;
    change(
        s,
        U_OWNER_A,
        MSG_A[0],
        "p1010-clear",
        &OverrideRequest {
            clear: true,
            ..set("screener_deny")
        },
    )
    .await;
    let got = priority_changes(&changes(s, U_OWNER_A, &cursor).await);
    assert!(!got.is_empty());
    assert!(got.iter().all(|g| g.4 == ScreenerState::None), "{got:?}");

    // None of it reached the reader, and the stored changes are content-free: the payload names the user only.
    let reader_all = changes(s, U_READER_A, &reader_cursor).await;
    assert!(priority_changes(&reader_all).is_empty());
    assert_eq!(
        f.count(
            "SELECT count(*) FROM change_log WHERE kind = 'priority.updated'
                AND (safe_payload - 'user_id') <> '{}'::jsonb"
        )
        .await,
        0
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM change_log WHERE kind = 'priority.updated'
                AND safe_payload ->> 'user_id' = '{U_OWNER_A}'"
        ))
        .await,
        f.count("SELECT count(*) FROM change_log WHERE kind = 'priority.updated'")
            .await
    );
}

/// A calibrator like [`calibrator`] whose record also carries the fixture category cut-off 0.6 (P10.11).
fn category_calibrator() -> Calibrator {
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
                       "truncation_margin": 0.1, "reason_at": 0.8},
        "category_at": 0.6
    });
    let record = Calibration::from_json(&json.to_string(), &reg).expect("record");
    Calibrator::new(reg, record).expect("calibrator")
}

/// A result for `revision` with the given category scores (every other label 0.05).
fn categorized(c: &Calibrator, revision: u64, categories: &[(&str, f32)]) -> CalibratedResult {
    let reg = TaskRegistry::taxonomy_v1();
    let mut m: BTreeMap<String, BTreeMap<String, f32>> = BTreeMap::new();
    for t in reg.tasks() {
        m.insert(
            t.name.into(),
            t.labels.iter().map(|l| (l.name.to_owned(), 0.05)).collect(),
        );
    }
    for (label, p) in categories {
        m.get_mut("category")
            .expect("task")
            .insert((*label).into(), *p);
    }
    m.get_mut("importance")
        .expect("task")
        .insert("important".into(), 0.5);
    c.calibrate(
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

type Cats = Option<(Option<Vec<String>>, Option<String>)>;

/// The caller's (categories, category provenance) per message in a fresh snapshot.
async fn snapshot_categories(s: &Service, user: &str) -> BTreeMap<String, Cats> {
    s.snapshot(&caller(user), id(ACCT_A), None, Some(1000))
        .await
        .expect("snapshot")
        .messages
        .iter()
        .map(|m| {
            (
                m.message.to_string(),
                m.classification
                    .as_ref()
                    .map(|c| (c.categories.clone(), c.category_provenance.clone())),
            )
        })
        .collect()
}

fn cats(list: &[&str], provenance: &str) -> Cats {
    Some((
        Some(list.iter().map(|s| (*s).to_owned()).collect()),
        Some(provenance.to_owned()),
    ))
}

/// P10.11 acceptance (Smart box groups need the categories and the user's category corrections on the client):
/// expected from TODO P10.11 and docs/product/smart-boxes.md — the model's categories reach sync only from a record
/// with a measured category cut-off (else not decided: absent, never guessed); the caller's newest
/// `category_correction` replaces them (an empty one = in no category) with `user_override` provenance, through the
/// feed and the snapshot; clearing it shows the model's categories again; another member sees none of it (I-09).
#[tokio::test(flavor = "multi_thread")]
async fn categories_and_category_corrections_reach_only_the_callers_sync() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let mut revisions = Vec::new();
    for m in MSG_A {
        let rev = f
            .count(&format!("SELECT revision FROM messages WHERE id = '{m}'"))
            .await;
        revisions.push(u64::try_from(rev).expect("revision"));
    }
    let with_cut = category_calibrator();
    // MSG_A[0]: finance 0.9 and receipt 0.6 reach the cut-off, promotion 0.59 does not.
    classify(
        &f,
        U_OWNER_A,
        MSG_A[0],
        &categorized(
            &with_cut,
            revisions[0],
            &[("finance", 0.9), ("receipt", 0.6), ("promotion", 0.59)],
        ),
    )
    .await;
    // MSG_A[1]: a record without a category cut-off decides no categories, whatever the scores.
    classify(
        &f,
        U_OWNER_A,
        MSG_A[1],
        &categorized(&calibrator(), revisions[1], &[("finance", 0.99)]),
    )
    .await;

    let got = snapshot_categories(s, U_OWNER_A).await;
    assert_eq!(
        got.get(MSG_A[0]),
        Some(&cats(&["finance", "receipt"], "model"))
    );
    assert_eq!(got.get(MSG_A[1]), Some(&Some((None, None))));
    assert_eq!(got.get(MSG_A[2]), Some(&None));

    // A category correction made on another device reaches the feed and the snapshot.
    let cursor = head_cursor(s, U_OWNER_A).await;
    change(
        s,
        U_OWNER_A,
        MSG_A[1],
        "p1011-support",
        &OverrideRequest {
            categories: Some(vec!["support".into(), "legal".into()]),
            ..set("category_correction")
        },
    )
    .await;
    let page = changes(s, U_OWNER_A, &cursor).await;
    let k = page
        .changes
        .iter()
        .filter(|c| c.kind == "priority.updated")
        .find(|c| c.entity_id.to_string() == MSG_A[1])
        .and_then(|c| c.classification.as_ref())
        .expect("priority change of the corrected message");
    assert_eq!(
        (k.categories.clone(), k.category_provenance.as_deref()),
        (
            Some(vec!["support".to_owned(), "legal".to_owned()]),
            Some("user_override")
        )
    );
    // An empty correction: in no category. Clearing it shows the model's categories again.
    change(
        s,
        U_OWNER_A,
        MSG_A[0],
        "p1011-none",
        &OverrideRequest {
            categories: Some(vec![]),
            ..set("category_correction")
        },
    )
    .await;
    let got = snapshot_categories(s, U_OWNER_A).await;
    assert_eq!(got.get(MSG_A[0]), Some(&cats(&[], "user_override")));
    assert_eq!(
        got.get(MSG_A[1]),
        Some(&cats(&["support", "legal"], "user_override"))
    );
    change(
        s,
        U_OWNER_A,
        MSG_A[0],
        "p1011-clear",
        &OverrideRequest {
            clear: true,
            ..set("category_correction")
        },
    )
    .await;
    let got = snapshot_categories(s, U_OWNER_A).await;
    assert_eq!(
        got.get(MSG_A[0]),
        Some(&cats(&["finance", "receipt"], "model"))
    );

    // The reader holds no priority row: none of it reaches them.
    let reader = snapshot_categories(s, U_READER_A).await;
    assert!(reader.values().all(Option::is_none), "{reader:?}");
}
