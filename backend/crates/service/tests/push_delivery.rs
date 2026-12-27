// SPDX-License-Identifier: AGPL-3.0-only
//! P10.08 acceptance — E07 "All devices off: backend classifies and attempts push; client reconnects to correct
//! metadata" — and the push delivery rules of ADR-0013 / blueprint §6.6.
//!
//! Expected behaviour comes from the blueprint and ADR-0013, not from the implementation:
//!
//! * with every client offline (no live session) a classified important message still produces a push attempt to
//!   each registered device of each member it is important for, and to nobody else (not a member who finds it not
//!   important, not a member without a grant, never another tenant);
//! * the payload is an opaque wake-up by default — exactly `v`, `e` (128-bit random ID, 22 base64url characters,
//!   not a message/account ID) and `t` — with sender and subject only after the user opted in;
//! * a push is a hint: at most once per user and message, the same event ID on every device of the user, a `gone`
//!   endpoint is dropped, a failure is not retried; the client reconnects with its old cursor and the change feed
//!   gives it what changed while it was off (delta reconcile);
//! * subscriptions are stored only encrypted, bound to their device row; a subscription must match the platform's
//!   channel and be well formed; another tenant cannot touch a member's device.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::{BTreeMap, BTreeSet};

use decision_engine::{
    ActiveModel, CalibratedResult, Calibration, CalibrationInput, Calibrator, Classification,
    CommitOutcome, CommitTarget, TaskRegistry, TaskScores, commit_classification,
};
use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId, Uuid};
use events::push::{Delivery, MockGateway, PushGateways, Subscription};
use serde_json::Value;
use service::harness::*;
use service::push::PushConfig;
use service::{Caller, Service, ServiceError};
use storage::field::FieldKeyring;

const MODEL: &str = "decision-test-v1";

fn id<T: std::str::FromStr>(s: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    s.parse().expect("fixture id")
}

fn caller(user: &str, org: &str) -> Caller {
    Caller {
        user: id::<UserId>(user),
        organization: Some(id::<OrganizationId>(org)),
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

fn result(revision: u64, important: f32) -> CalibratedResult {
    let reg = TaskRegistry::taxonomy_v1();
    let mut m: BTreeMap<String, BTreeMap<String, f32>> = BTreeMap::new();
    for t in reg.tasks() {
        m.insert(
            t.name.into(),
            t.labels.iter().map(|l| (l.name.to_owned(), 0.05)).collect(),
        );
    }
    m.get_mut("importance")
        .expect("task")
        .insert("important".into(), important);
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

/// The backend's classification commit for `user` at the message's current revision (no client involved).
async fn classify(
    f: &ApiFixture,
    org: &str,
    account: &str,
    user: &str,
    message: &str,
    important: f32,
) {
    let mut tx = tenancy::scoped(f.app_pool(), id(org), None)
        .await
        .expect("scope");
    let target = CommitTarget {
        organization: id::<OrganizationId>(org),
        mailbox_account: id::<MailboxAccountId>(account),
        message: id::<MessageId>(message),
        user: id::<UserId>(user),
    };
    let active = ActiveModel {
        model_version: MODEL.into(),
        taxonomy_version: 1,
    };
    let revision: i64 = sqlx::query_scalar("SELECT revision FROM messages WHERE id = $1::uuid")
        .bind(message)
        .fetch_one(f.admin_pool())
        .await
        .expect("revision");
    let out = commit_classification(
        &mut tx,
        &target,
        &result(revision as u64, important),
        &active,
    )
    .await
    .expect("commit");
    assert_eq!(out, CommitOutcome::Committed, "{user} {message}");
    tx.commit().await.expect("tx commit");
}

fn web(n: u8) -> Subscription {
    let mut key = vec![4u8];
    key.extend([n; 64]);
    Subscription::WebPush {
        endpoint: format!("https://push.example.test/send/endpoint-{n}"),
        p256dh: base64_url(&key),
        auth: base64_url(&[n; 16]),
    }
}

fn apns(n: u8) -> Subscription {
    Subscription::Apns {
        token: format!("{n:02x}").repeat(32),
    }
}

fn fcm(n: u8) -> Subscription {
    Subscription::Fcm {
        token: format!("fcm-token-{n}:APA91b"),
    }
}

fn base64_url(b: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

fn json(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).expect("payload is JSON")
}

fn keys(o: &Value) -> BTreeSet<String> {
    o.as_object().expect("object").keys().cloned().collect()
}

fn set(keys: &[&str]) -> BTreeSet<String> {
    keys.iter().map(|k| (*k).to_owned()).collect()
}

/// Asserts the default opaque wake-up of each channel and returns its event ID.
fn opaque_event(channel: &str, bytes: &[u8]) -> String {
    let v = json(bytes);
    let wake = match channel {
        "web" => v.clone(),
        "apns" => {
            assert_eq!(keys(&v), set(&["aps", "towhom"]), "apns: {v}");
            assert_eq!(
                v["aps"],
                serde_json::json!({"content-available": 1}),
                "no alert"
            );
            v["towhom"].clone()
        }
        "fcm" => {
            assert_eq!(keys(&v), set(&["android", "data"]), "fcm: {v}");
            assert_eq!(keys(&v["data"]), set(&["e", "t", "v"]), "fcm: only v, e, t");
            assert_eq!(v["data"]["v"], "1", "fcm data values are strings");
            serde_json::json!({"v": 1, "e": v["data"]["e"], "t": v["data"]["t"]})
        }
        _ => unreachable!(),
    };
    assert_eq!(keys(&wake), set(&["e", "t", "v"]), "{channel}: {wake}");
    assert_eq!(wake["v"], 1);
    assert_eq!(wake["t"], "mail");
    let e = wake["e"].as_str().expect("e").to_owned();
    assert_eq!(e.len(), 22, "128 bits base64url");
    assert!(
        e.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    );
    e
}

#[tokio::test(flavor = "multi_thread")]
async fn push_reaches_devices_while_all_clients_are_off() {
    let f = ApiFixture::start().await.expect("fixture");
    let web_gw = MockGateway::new();
    let apns_gw = MockGateway::new();
    let fcm_gw = MockGateway::new();
    let gateways = PushGateways {
        web_push: Some(web_gw.clone()),
        apns: Some(apns_gw.clone()),
        fcm: Some(fcm_gw.clone()),
    };
    let s: Service = f.service.clone().with_push(PushConfig { gateways });
    let a = |u: &str| caller(u, ORG_A);

    // Every device below is signed in (a live session with its installation ID): push reaches only those.
    for (user, device) in [
        (U_OWNER_A, "owner-browser"),
        (U_OWNER_A, "owner-phone"),
        (U_READER_A, "reader-phone"),
        (U_TEAM_A, "team-browser"),
        (U_NOGRANT_A, "nogrant-browser"),
        (U_READER_A, "reader-b-browser"),
        (U_OWNER_B, "owner-b-browser"),
    ] {
        f.sign_in_device(user, device).await;
    }

    // ---- registration: validation, platform ↔ channel, tenant binding.
    s.register_push(&a(U_OWNER_A), "owner-browser", "web", &web(1))
        .await
        .expect("owner web");
    s.register_push(&a(U_OWNER_A), "owner-phone", "ios", &apns(2))
        .await
        .expect("owner ios");
    s.register_push(&a(U_READER_A), "reader-phone", "android", &fcm(3))
        .await
        .expect("reader android");
    s.register_push(&a(U_TEAM_A), "team-browser", "web", &web(4))
        .await
        .expect("team web");
    s.register_push(&a(U_NOGRANT_A), "nogrant-browser", "web", &web(5))
        .await
        .expect("nogrant web");
    // reader_a is also an admin of B: a device registered there belongs to B only.
    s.register_push(
        &caller(U_READER_A, ORG_B),
        "reader-b-browser",
        "web",
        &web(6),
    )
    .await
    .expect("reader in B");
    s.register_push(&caller(U_OWNER_B, ORG_B), "owner-b-browser", "web", &web(7))
        .await
        .expect("owner B");
    // Re-registering replaces the subscription of the same device (no second row).
    s.register_push(&a(U_TEAM_A), "team-browser", "web", &web(8))
        .await
        .expect("team web again");
    assert_eq!(
        f.count("SELECT count(*) FROM devices WHERE device_id = 'team-browser'")
            .await,
        1
    );

    for (platform, sub, why) in [
        ("web", apns(9), "platform/channel mismatch"),
        ("ios", web(9), "platform/channel mismatch"),
        ("windows", web(9), "desktop has no push channel"),
    ] {
        let e = s
            .register_push(&a(U_OWNER_A), "bad", platform, &sub)
            .await
            .expect_err(why);
        assert!(matches!(e, ServiceError::BadRequest(_)), "{why}: {e:?}");
    }
    let bad_subs = [
        Subscription::WebPush {
            endpoint: "http://push.example.test/x".into(),
            p256dh: base64_url(&[4u8; 65]),
            auth: base64_url(&[1u8; 16]),
        },
        Subscription::WebPush {
            endpoint: "https://user:pw@push.example.test/x".into(),
            p256dh: base64_url(&[4u8; 65]),
            auth: base64_url(&[1u8; 16]),
        },
        Subscription::WebPush {
            endpoint: "https://push.example.test/x".into(),
            p256dh: base64_url(&[4u8; 33]),
            auth: base64_url(&[1u8; 16]),
        },
        Subscription::WebPush {
            endpoint: "https://push.example.test/x".into(),
            p256dh: base64_url(&[4u8; 65]),
            auth: base64_url(&[1u8; 8]),
        },
        Subscription::WebPush {
            endpoint: format!("https://push.example.test/{}", "a".repeat(2100)),
            p256dh: base64_url(&[4u8; 65]),
            auth: base64_url(&[1u8; 16]),
        },
    ];
    for sub in &bad_subs {
        let e = s
            .register_push(&a(U_OWNER_A), "bad", "web", sub)
            .await
            .expect_err("malformed web push subscription");
        assert!(matches!(e, ServiceError::BadRequest(_)), "{e:?}");
    }
    for sub in [
        Subscription::Apns {
            token: "zz".repeat(32),
        },
        Subscription::Apns { token: "ab".into() },
    ] {
        assert!(matches!(
            s.register_push(&a(U_OWNER_A), "bad", "ios", &sub).await,
            Err(ServiceError::BadRequest(_))
        ));
    }
    for sub in [
        Subscription::Fcm {
            token: String::new(),
        },
        Subscription::Fcm {
            token: "has space".into(),
        },
        Subscription::Fcm {
            token: "ğ-token".into(),
        },
    ] {
        assert!(matches!(
            s.register_push(&a(U_OWNER_A), "bad", "android", &sub).await,
            Err(ServiceError::BadRequest(_))
        ));
    }
    assert_eq!(
        f.count("SELECT count(*) FROM devices WHERE device_id = 'bad'")
            .await,
        0
    );
    // Outsiders and other tenants: no registration, no unregistration of A's device.
    assert_eq!(
        s.register_push(&caller(U_OUTSIDER, ORG_A), "x", "web", &web(9))
            .await,
        Err(ServiceError::NotFound)
    );
    assert_eq!(
        s.unregister_push(&caller(U_OWNER_B, ORG_B), "owner-browser")
            .await,
        Err(ServiceError::NotFound)
    );
    assert_eq!(
        s.unregister_push(&caller(U_OWNER_B, ORG_A), "owner-browser")
            .await,
        Err(ServiceError::NotFound)
    );

    // ---- subscriptions are stored only encrypted, bound to their row.
    let raw: Vec<(String, Vec<u8>)> = sqlx::query_as(
        "SELECT id::text, push_token_enc FROM devices WHERE push_token_enc IS NOT NULL ORDER BY id",
    )
    .fetch_all(f.admin_pool())
    .await
    .expect("devices");
    assert_eq!(raw.len(), 7);
    for (_, enc) in &raw {
        assert_eq!(enc[0], 0x01, "field envelope");
        for needle in [&b"push.example.test"[..], b"fcm-token", b"0202020202"] {
            assert!(
                !enc.windows(needle.len()).any(|w| w == needle),
                "plaintext subscription in the database"
            );
        }
    }
    let org_a_keys = FieldKeyring::derive(id(ORG_A), &[(1, FIELD_ROOT)], 1).expect("keyring A");
    let owner_browser: String =
        sqlx::query_scalar("SELECT id::text FROM devices WHERE device_id = 'owner-browser'")
            .fetch_one(f.admin_pool())
            .await
            .expect("row");
    let owner_browser: Uuid = owner_browser.parse().expect("uuid");
    let (_, owner_enc) = raw
        .iter()
        .find(|(r, _)| *r == owner_browser.to_string())
        .expect("owner row");
    assert_eq!(
        Subscription::open(&org_a_keys, owner_browser, owner_enc).expect("opens in its row"),
        web(1)
    );
    let other_row: Uuid = raw
        .iter()
        .find(|(r, _)| *r != owner_browser.to_string())
        .map(|(r, _)| r.parse().expect("uuid"))
        .expect("other");
    assert!(
        Subscription::open(&org_a_keys, other_row, owner_enc).is_err(),
        "copied to another row"
    );
    let org_b_keys = FieldKeyring::derive(id(ORG_B), &[(1, FIELD_ROOT)], 1).expect("keyring B");
    assert!(
        Subscription::open(&org_b_keys, owner_browser, owner_enc).is_err(),
        "other tenant"
    );
    assert!(
        !format!("{:?}", web(1)).contains("push.example.test"),
        "Debug redacts"
    );
    // The database refuses a plaintext token and a token without its channel.
    for sql in [
        "UPDATE devices SET push_token_enc = 'plain' WHERE device_id = 'owner-browser'",
        "UPDATE devices SET push_channel = NULL WHERE device_id = 'owner-browser'",
    ] {
        assert!(
            sqlx::query(sql).execute(f.admin_pool()).await.is_err(),
            "{sql}"
        );
    }

    // ---- E07: every client is off. The client last synced ACCT_A at `cursor`.
    let owner = a(U_OWNER_A);
    let acct: MailboxAccountId = id(ACCT_A);
    let cursor = s
        .snapshot(&owner, acct, None, None)
        .await
        .expect("snapshot")
        .cursor;
    assert_eq!(s.live_hub().watched_keys(), 0, "no client is connected");

    // New mail arrives at the backend (sync appends its metadata change) and is classified for every member.
    let new_mail = MSG_A[2];
    let seq = f.append_change(ORG_A, ACCT_A, new_mail).await;
    classify(&f, ORG_A, ACCT_A, U_OWNER_A, new_mail, 0.95).await;
    classify(&f, ORG_A, ACCT_A, U_READER_A, new_mail, 0.9).await;
    classify(&f, ORG_A, ACCT_A, U_TEAM_A, new_mail, 0.05).await;
    // nogrant_a holds no grant: even an important priority row (written by hand) must not reach them.
    classify(&f, ORG_A, ACCT_A, U_NOGRANT_A, new_mail, 0.95).await;

    let report = s
        .dispatch_push(id(ORG_A), acct, id(new_mail))
        .await
        .expect("dispatch");
    let pushed: BTreeSet<String> = report.events.iter().map(|(u, _)| u.to_string()).collect();
    assert_eq!(
        pushed,
        [U_OWNER_A, U_READER_A]
            .iter()
            .map(|u| (*u).to_owned())
            .collect(),
        "only members who find it important and hold a grant"
    );
    assert_eq!(report.attempts.len(), 3, "{:?}", report.attempts);

    let web_sent = web_gw.sent();
    let apns_sent = apns_gw.sent();
    let fcm_sent = fcm_gw.sent();
    assert_eq!(
        web_sent.len(),
        1,
        "owner's browser only (team: not important; B: other tenant)"
    );
    assert_eq!(web_sent[0].0, web(1));
    assert_eq!(apns_sent.len(), 1);
    assert_eq!(apns_sent[0].0, apns(2));
    assert_eq!(fcm_sent.len(), 1);
    assert_eq!(fcm_sent[0].0, fcm(3));
    let e_web = opaque_event("web", &web_sent[0].1);
    let e_apns = opaque_event("apns", &apns_sent[0].1);
    let e_fcm = opaque_event("fcm", &fcm_sent[0].1);
    assert_eq!(e_web, e_apns, "one event ID on every device of a user");
    assert_ne!(e_web, e_fcm, "another user, another event ID");
    for (_, payload) in web_sent.iter().chain(&apns_sent).chain(&fcm_sent) {
        let text = String::from_utf8_lossy(payload);
        for id in [new_mail, ACCT_A, ORG_A, U_OWNER_A, U_READER_A] {
            assert!(!text.contains(id), "payload names {id}");
        }
        assert!(payload.len() < 4_000);
    }
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM push_events WHERE message_id = '{new_mail}' AND attempted = accepted
                AND ((user_id = '{U_OWNER_A}' AND attempted = 2) OR (user_id = '{U_READER_A}' AND attempted = 1))"
        ))
        .await,
        2,
        "attempts recorded"
    );

    // Classification runs again (retry, reprocessing): no second push.
    let again = s
        .dispatch_push(id(ORG_A), acct, id(new_mail))
        .await
        .expect("dispatch again");
    assert!(again.events.is_empty() && again.attempts.is_empty());
    assert_eq!(again.already_pushed, 2);
    assert_eq!(
        web_gw.sent().len() + apns_gw.sent().len() + fcm_gw.sent().len(),
        3
    );

    // The client comes back: reconnect with the old cursor, the delta gives exactly the change made while off, and
    // (P10.10) the owner's own classification of it; the other members' priority changes are left out.
    let page = s
        .changes(&owner, acct, &cursor, None)
        .await
        .expect("changes");
    let mail: Vec<_> = page
        .changes
        .iter()
        .filter(|c| c.kind != "priority.updated")
        .collect();
    assert_eq!(mail.len(), 1);
    assert_eq!(mail[0].seq, seq);
    assert_eq!(mail[0].entity_id.to_string(), new_mail);
    let mine: Vec<_> = page
        .changes
        .iter()
        .filter(|c| c.kind == "priority.updated")
        .collect();
    assert_eq!(mine.len(), 1, "the owner's own priority change only");
    assert_eq!(mine[0].entity_id.to_string(), new_mail);
    assert_eq!(
        mine[0].classification.as_ref().map(|k| k.decision.as_str()),
        Some("important")
    );
    let decision: String = sqlx::query_scalar(
        "SELECT decision FROM priorities WHERE user_id = $1::uuid AND message_id = $2::uuid",
    )
    .bind(U_OWNER_A)
    .bind(new_mail)
    .fetch_one(f.admin_pool())
    .await
    .expect("priority");
    assert_eq!(
        decision, "important",
        "classified while every client was off"
    );

    // ---- gone / failed answers, previews by consent.
    let preview_mail = MSG_A[1];
    f.store_subject(
        ORG_A,
        preview_mail,
        "Invoice\u{7} 2026-12\n  overdue — ödeme",
    )
    .await;
    f.store_sender(ORG_A, ACCT_A, preview_mail, "billing@vendor.example")
        .await;
    s.set_push_previews(&owner, true).await.expect("opt in");
    // reader opted in and out again: newest record counts.
    s.set_push_previews(&a(U_READER_A), true).await.expect("in");
    s.set_push_previews(&a(U_READER_A), false)
        .await
        .expect("out");
    fcm_gw.answer(&fcm(3), Delivery::Gone);
    apns_gw.answer(&apns(2), Delivery::Failed);
    classify(&f, ORG_A, ACCT_A, U_OWNER_A, preview_mail, 0.95).await;
    classify(&f, ORG_A, ACCT_A, U_READER_A, preview_mail, 0.95).await;
    let r = s
        .dispatch_push(id(ORG_A), acct, id(preview_mail))
        .await
        .expect("dispatch preview");
    assert_eq!(r.attempts.len(), 3);
    let w = json(&web_gw.sent().last().expect("web").1);
    assert_eq!(keys(&w), set(&["e", "p", "t", "v"]));
    assert_eq!(
        w["p"],
        serde_json::json!({"f": "billing@vendor.example", "s": "Invoice 2026-12 overdue — ödeme"}),
        "sender and subject after opt-in, control characters and whitespace runs cleaned"
    );
    let ap = json(&apns_gw.sent().last().expect("apns").1);
    assert_eq!(ap["aps"]["alert"]["title"], "billing@vendor.example");
    assert_eq!(
        ap["aps"]["alert"]["body"],
        "Invoice 2026-12 overdue — ödeme"
    );
    assert_eq!(keys(&ap["towhom"]), set(&["e", "t", "v"]));
    // The reader withdrew consent: opaque.
    let fc = fcm_gw.sent().last().expect("fcm").1.clone();
    opaque_event("fcm", &fc);
    // Gone drops the reader's subscription; Failed keeps the owner's phone.
    assert_eq!(
        f.count(
            "SELECT count(*) FROM devices WHERE device_id = 'reader-phone' AND push_channel IS NULL
                   AND push_token_enc IS NULL"
        )
        .await,
        1
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM devices WHERE device_id = 'owner-phone' AND push_channel = 'apns'"
        )
        .await,
        1
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM push_events WHERE message_id = '{preview_mail}' AND user_id = '{U_OWNER_A}'
                AND attempted = 2 AND accepted = 1"
        ))
        .await,
        1
    );

    // ---- a revoked grant ends pushes; a channel without a gateway is skipped, nothing is sent; an organization
    // policy that refuses previews wins over the owner's consent (the message has a sender and subject).
    f.store_subject(ORG_A, MSG_A[0], "Quarterly numbers").await;
    f.store_sender(ORG_A, ACCT_A, MSG_A[0], "cfo@alpha.example")
        .await;
    f.exec(&format!(
        "INSERT INTO policies (id, organization_id, scope, kind, document) VALUES
            ('01900000-0000-7000-8000-0000000f0801', '{ORG_A}', 'organization', 'notification_previews',
             '{{\"allowed\": false}}')"
    ))
    .await;
    f.exec("UPDATE mailbox_grants SET revoked_at = now() WHERE id = '01900000-0000-7000-8000-00000006a003'")
        .await;
    classify(&f, ORG_A, ACCT_A, U_READER_A, MSG_A[0], 0.95).await;
    classify(&f, ORG_A, ACCT_A, U_OWNER_A, MSG_A[0], 0.95).await;
    let only_web = f.service.clone().with_push(PushConfig {
        gateways: PushGateways {
            web_push: Some(web_gw.clone()),
            ..PushGateways::default()
        },
    });
    let before = (
        web_gw.sent().len(),
        apns_gw.sent().len(),
        fcm_gw.sent().len(),
    );
    let r = only_web
        .dispatch_push(id(ORG_A), acct, id(MSG_A[0]))
        .await
        .expect("dispatch");
    assert_eq!(
        r.events
            .iter()
            .map(|(u, _)| u.to_string())
            .collect::<Vec<_>>(),
        vec![U_OWNER_A.to_owned()],
        "revoked grant: no push"
    );
    assert_eq!(
        (
            web_gw.sent().len(),
            apns_gw.sent().len(),
            fcm_gw.sent().len()
        ),
        (before.0 + 1, before.1, before.2)
    );
    assert!(
        r.attempts
            .iter()
            .any(|x| x.outcome == events::push::AttemptOutcome::Unavailable)
    );
    let last = web_gw.sent().last().expect("web").1.clone();
    opaque_event("web", &last);

    // ---- org B: its own push reaches only B's devices, never A's.
    classify(&f, ORG_B, ACCT_B, U_OWNER_B, MSG_B, 0.95).await;
    let before = web_gw.sent().len();
    let r = s
        .dispatch_push(id(ORG_B), id(ACCT_B), id(MSG_B))
        .await
        .expect("dispatch B");
    assert_eq!(r.attempts.len(), 1);
    let sent = web_gw.sent();
    assert_eq!(sent.len(), before + 1);
    assert_eq!(sent.last().expect("sent").0, web(7));
    // A message ID of another tenant dispatched under A's scope reaches nobody.
    let r = s
        .dispatch_push(id(ORG_A), id(ACCT_B), id(MSG_B))
        .await
        .expect("cross-tenant dispatch");
    assert!(r.events.is_empty() && r.attempts.is_empty());

    // Unregister removes the subscription; a second time is 404.
    s.unregister_push(&owner, "owner-browser")
        .await
        .expect("unregister");
    assert_eq!(
        s.unregister_push(&owner, "owner-browser").await,
        Err(ServiceError::NotFound)
    );
}

type Hook = Box<
    dyn FnOnce(Subscription) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        + Send,
>;

/// A gateway that runs a one-shot hook (shared across gateways) while its first delivery is pending, then records
/// the delivery like [`MockGateway`]: models a user acting while a gateway call is in flight.
struct PendingGateway {
    inner: std::sync::Arc<MockGateway>,
    hook: std::sync::Arc<std::sync::Mutex<Option<Hook>>>,
}

impl events::push::PushGateway for PendingGateway {
    fn deliver<'a>(
        &'a self,
        subscription: &'a Subscription,
        payload: &'a [u8],
    ) -> events::push::DeliverFuture<'a> {
        Box::pin(async move {
            let hook = self.hook.lock().expect("hook").take();
            if let Some(hook) = hook {
                hook(subscription.clone()).await;
            }
            self.inner.deliver(subscription, payload).await
        })
    }
}

/// Review P10-R0-1: consent withdrawal and unregistration take effect for the remaining devices of a dispatch that
/// is already under way (blueprint §6.6: previews only while opted in; an unregistered device gets nothing).
#[tokio::test(flavor = "multi_thread")]
async fn a_dispatch_in_flight_honours_withdrawn_consent_and_unregistered_devices() {
    let f = ApiFixture::start().await.expect("fixture");
    let web_gw = MockGateway::new();
    let apns_gw = MockGateway::new();
    let hook: std::sync::Arc<std::sync::Mutex<Option<Hook>>> = Default::default();
    let gateways = PushGateways {
        web_push: Some(std::sync::Arc::new(PendingGateway {
            inner: web_gw.clone(),
            hook: hook.clone(),
        })),
        apns: Some(std::sync::Arc::new(PendingGateway {
            inner: apns_gw.clone(),
            hook: hook.clone(),
        })),
        fcm: None,
    };
    let s: Service = f.service.clone().with_push(PushConfig { gateways });
    let owner = caller(U_OWNER_A, ORG_A);
    let acct: MailboxAccountId = id(ACCT_A);
    f.sign_in_device(U_OWNER_A, "owner-browser").await;
    f.sign_in_device(U_OWNER_A, "owner-phone").await;
    s.register_push(&owner, "owner-browser", "web", &web(1))
        .await
        .expect("web");
    s.register_push(&owner, "owner-phone", "ios", &apns(2))
        .await
        .expect("ios");
    s.set_push_previews(&owner, true).await.expect("opt in");
    for m in [MSG_A[0], MSG_A[1]] {
        f.store_subject(ORG_A, m, "Salary review").await;
        f.store_sender(ORG_A, ACCT_A, m, "hr@alpha.example").await;
        classify(&f, ORG_A, ACCT_A, U_OWNER_A, m, 0.95).await;
    }
    let sent = |gw: &MockGateway| gw.sent();
    let all = || {
        let mut v = sent(&web_gw);
        v.extend(sent(&apns_gw));
        v
    };
    let has_preview = |payload: &[u8]| {
        let v = json(payload);
        v.get("p").is_some() || v["aps"].get("alert").is_some()
    };

    // 1. Consent is withdrawn while the first device's delivery is pending: the second device gets no preview.
    let svc = s.clone();
    let who = owner;
    *hook.lock().expect("hook") = Some(Box::new(move |_| {
        Box::pin(async move {
            svc.set_push_previews(&who, false).await.expect("opt out");
        })
    }));
    let r = s
        .dispatch_push(id(ORG_A), acct, id(MSG_A[0]))
        .await
        .expect("dispatch");
    assert_eq!(r.attempts.len(), 2);
    let out = all();
    assert_eq!(out.len(), 2, "both devices are still registered");
    let with_preview = out.iter().filter(|(_, p)| has_preview(p)).count();
    assert_eq!(
        with_preview, 1,
        "only the delivery that started before the withdrawal carries the preview"
    );

    // 2. The other device is unregistered while the first delivery is pending: it gets nothing.
    s.set_push_previews(&owner, true)
        .await
        .expect("opt in again");
    let svc = s.clone();
    let who = owner;
    *hook.lock().expect("hook") = Some(Box::new(move |first| {
        Box::pin(async move {
            let other = if first == web(1) {
                "owner-phone"
            } else {
                "owner-browser"
            };
            svc.unregister_push(&who, other).await.expect("unregister");
        })
    }));
    let before = all().len();
    let r = s
        .dispatch_push(id(ORG_A), acct, id(MSG_A[1]))
        .await
        .expect("dispatch");
    assert_eq!(
        all().len(),
        before + 1,
        "the unregistered device is not sent to: {:?}",
        r.attempts
    );
    assert_eq!(
        r.attempts
            .iter()
            .filter(|a| matches!(a.outcome, events::push::AttemptOutcome::Delivered(_)))
            .count(),
        1
    );
}

/// Review P10-R0-10: two first registrations of the same device race. The loser's insert meets the winner's row
/// (another row ID) and must end up storing its own subscription in the winner's row, sealed for that row — not
/// fail with a database error because the losing statement aborted its transaction.
#[tokio::test(flavor = "multi_thread")]
async fn concurrent_first_registrations_of_one_device_both_succeed() {
    let f = ApiFixture::start().await.expect("fixture");
    let s: Service = f.service.clone().with_push(PushConfig {
        gateways: PushGateways {
            web_push: Some(MockGateway::new()),
            apns: None,
            fcm: None,
        },
    });
    let owner = caller(U_OWNER_A, ORG_A);
    let keys = FieldKeyring::derive(id(ORG_A), &[(1, FIELD_ROOT)], 1).expect("keyring A");

    // The winner inserts the device row in an open transaction.
    let mut winner = tenancy::scoped(f.app_pool(), id(ORG_A), None)
        .await
        .expect("scope");
    let winner_row = events::push::register(
        &mut winner,
        &keys,
        id(U_OWNER_A),
        "race-browser",
        "web",
        &web(1),
    )
    .await
    .expect("winner registers");

    // The loser saw no row and inserts with its own row ID; it waits on the winner's uncommitted row.
    let svc = s.clone();
    let loser = tokio::spawn(async move {
        svc.register_push(&owner, "race-browser", "web", &web(2))
            .await
    });
    let mut waiting = false;
    for _ in 0..200 {
        let n: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%INSERT INTO devices%'",
        )
        .fetch_one(f.admin_pool())
        .await
        .expect("activity");
        if n > 0 {
            waiting = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(
        waiting,
        "the second registration blocks on the first insert"
    );
    winner.commit().await.expect("winner commits");

    loser
        .await
        .expect("join")
        .expect("the losing registration recovers from the insert race");

    let rows: Vec<(String, Option<Vec<u8>>)> = sqlx::query_as(
        "SELECT id::text, push_token_enc FROM devices WHERE device_id = 'race-browser'",
    )
    .fetch_all(f.admin_pool())
    .await
    .expect("rows");
    assert_eq!(rows.len(), 1, "one device row");
    assert_eq!(
        rows[0].0,
        winner_row.to_string(),
        "the winner's row is kept"
    );
    let enc = rows[0].1.as_deref().expect("subscription stored");
    assert_eq!(
        Subscription::open(&keys, winner_row, enc).expect("sealed for the winner's row"),
        web(2),
        "the later registration replaced the subscription"
    );
}

/// Review P10-R0-1 (round 1): a device the user signed out, revoked from the Sessions list, or whose session
/// expired gets no push any more, though its subscription row is still stored (sign-out wipe, ADR-0002; device theft,
/// threat model). Only a device with a live session of that user is a delivery target — for important mail and for
/// due reminders alike.
#[tokio::test(flavor = "multi_thread")]
async fn signed_out_and_revoked_devices_get_no_push() {
    use service::sessions::{SessionCaller, SessionTarget};
    let f = ApiFixture::start().await.expect("fixture");
    let gw = MockGateway::new();
    let s: Service = f.service.clone().with_push(PushConfig {
        gateways: PushGateways {
            web_push: Some(gw.clone()),
            apns: None,
            fcm: None,
        },
    });
    let owner = caller(U_OWNER_A, ORG_A);
    let acct: MailboxAccountId = id(ACCT_A);
    let here = f.sign_in_device(U_OWNER_A, "owner-browser").await;
    let laptop = f.sign_in_device(U_OWNER_A, "owner-laptop").await;
    let old = f.sign_in_device(U_OWNER_A, "owner-old").await;
    // Another user's live session on the same installation ID does not make the owner's device a target.
    f.sign_in_device(U_READER_A, "owner-unsigned").await;
    for (device, n) in [
        ("owner-browser", 1),
        ("owner-laptop", 2),
        ("owner-old", 3),
        ("owner-unsigned", 4),
    ] {
        s.register_push(&owner, device, "web", &web(n))
            .await
            .expect("register");
    }
    for m in [MSG_A[0], MSG_A[1], MSG_A[2]] {
        classify(&f, ORG_A, ACCT_A, U_OWNER_A, m, 0.95).await;
    }
    let delivered_to = |r: &events::push::DispatchReport| {
        r.attempts
            .iter()
            .filter(|a| matches!(a.outcome, events::push::AttemptOutcome::Delivered(_)))
            .count()
    };

    // All three signed-in devices get the wake-up; the device without the owner's session does not.
    let r = s
        .dispatch_push(id(ORG_A), acct, id(MSG_A[0]))
        .await
        .expect("dispatch");
    assert_eq!(delivered_to(&r), 3, "{:?}", r.attempts);
    assert_eq!(gw.sent().len(), 3);
    assert!(
        !gw.sent().iter().any(|(sub, _)| *sub == web(4)),
        "no session of the owner on it"
    );

    // The laptop is revoked from the Sessions list here; the old session expired.
    let who = SessionCaller {
        caller: owner,
        session: here,
    };
    s.revoke_session(&who, "rv1", SessionTarget::Id(laptop))
        .await
        .expect("revoke laptop");
    f.exec(&format!(
        "UPDATE auth_sessions SET authenticated_at = now() - interval '2 days',
                                  expires_at = now() - interval '1 second' WHERE id = '{old}'"
    ))
    .await;
    let before = gw.sent().len();
    let r = s
        .dispatch_push(id(ORG_A), acct, id(MSG_A[1]))
        .await
        .expect("dispatch");
    assert_eq!(delivered_to(&r), 1, "{:?}", r.attempts);
    assert_eq!(gw.sent().len(), before + 1);
    assert_eq!(
        gw.sent().last().expect("sent").0,
        web(1),
        "only this browser"
    );

    // This browser signs out: no device of the owner is reached any more.
    s.revoke_session(&who, "rv2", SessionTarget::Current)
        .await
        .expect("sign out");
    let before = gw.sent().len();
    let r = s
        .dispatch_push(id(ORG_A), acct, id(MSG_A[2]))
        .await
        .expect("dispatch");
    assert_eq!(delivered_to(&r), 0, "{:?}", r.attempts);
    assert_eq!(
        gw.sent().len(),
        before,
        "a signed-out device gets no wake-up"
    );
}

/// P14.31 (P14 review): a `notification_previews` policy aimed at one member (scope `user`) or at a team the member
/// is in (scope `team`) keeps that member's pushes opaque exactly like an organization-wide one — the policy API
/// accepts those scopes, so the push worker must honour them — while members it does not apply to still get the
/// preview they opted in to. `GET /v1/me/notification-previews` reports the same answer per member.
#[tokio::test(flavor = "multi_thread")]
async fn user_and_team_scoped_preview_policies_keep_that_members_push_opaque() {
    let f = ApiFixture::start().await.expect("fixture");
    let gw = MockGateway::new();
    let s: Service = f.service.clone().with_push(PushConfig {
        gateways: PushGateways {
            web_push: Some(gw.clone()),
            apns: None,
            fcm: None,
        },
    });
    let owner = caller(U_OWNER_A, ORG_A);
    let reader = caller(U_READER_A, ORG_A);
    let acct: MailboxAccountId = id(ACCT_A);
    f.sign_in_device(U_OWNER_A, "owner-browser").await;
    f.sign_in_device(U_READER_A, "reader-browser").await;
    s.register_push(&owner, "owner-browser", "web", &web(1))
        .await
        .expect("register owner");
    s.register_push(&reader, "reader-browser", "web", &web(2))
        .await
        .expect("register reader");
    s.set_push_previews(&owner, true).await.expect("owner in");
    s.set_push_previews(&reader, true).await.expect("reader in");
    for m in [MSG_A[0], MSG_A[1], MSG_A[2]] {
        f.store_subject(ORG_A, m, "Quarterly numbers").await;
        f.store_sender(ORG_A, ACCT_A, m, "cfo@alpha.example").await;
    }
    let preview = serde_json::json!({"f": "cfo@alpha.example", "s": "Quarterly numbers"});
    let payload_of = |sub: Subscription| {
        let sent = gw.sent();
        let (_, bytes) = sent
            .iter()
            .rev()
            .find(|(s, _)| *s == sub)
            .expect("a payload for the device");
        bytes.clone()
    };
    let membership = |user: &str| {
        format!(
            "(SELECT id FROM memberships WHERE organization_id = '{ORG_A}' AND user_id = '{user}')"
        )
    };

    // A user-scoped refusal on the reader: the reader's push is opaque, the owner keeps the preview.
    f.exec(&format!(
        "INSERT INTO policies (id, organization_id, scope, membership_id, kind, document) VALUES
            ('01900000-0000-7000-8000-0000000f0901', '{ORG_A}', 'user', {}, 'notification_previews',
             '{{\"allowed\": false}}')",
        membership(U_READER_A)
    ))
    .await;
    for u in [U_OWNER_A, U_READER_A] {
        classify(&f, ORG_A, ACCT_A, u, MSG_A[0], 0.95).await;
    }
    let r = s
        .dispatch_push(id(ORG_A), acct, id(MSG_A[0]))
        .await
        .expect("dispatch");
    assert_eq!(r.attempts.len(), 2, "{:?}", r.attempts);
    opaque_event("web", &payload_of(web(2)));
    assert_eq!(
        json(&payload_of(web(1)))["p"],
        preview,
        "policy not aimed at the owner"
    );
    let mine = s.push_previews(&reader).await.expect("reader previews");
    assert!(mine.granted && !mine.allowed_by_policy, "{mine:?}");
    let mine = s.push_previews(&owner).await.expect("owner previews");
    assert!(mine.granted && mine.allowed_by_policy, "{mine:?}");

    // A team-scoped refusal on a team the owner is in: now the owner's push is opaque as well.
    f.exec(&format!(
        "INSERT INTO teams (id, organization_id, name) VALUES
            ('01900000-0000-7000-8000-0000000f0a01', '{ORG_A}', 'Finance');
         INSERT INTO team_members (id, organization_id, team_id, membership_id, role) VALUES
            ('01900000-0000-7000-8000-0000000f0a02', '{ORG_A}', '01900000-0000-7000-8000-0000000f0a01', {}, 'member');
         INSERT INTO policies (id, organization_id, scope, team_id, kind, document) VALUES
            ('01900000-0000-7000-8000-0000000f0902', '{ORG_A}', 'team', '01900000-0000-7000-8000-0000000f0a01',
             'notification_previews', '{{\"allowed\": false}}')",
        membership(U_OWNER_A)
    ))
    .await;
    classify(&f, ORG_A, ACCT_A, U_OWNER_A, MSG_A[1], 0.95).await;
    let r = s
        .dispatch_push(id(ORG_A), acct, id(MSG_A[1]))
        .await
        .expect("dispatch");
    assert_eq!(r.attempts.len(), 1, "{:?}", r.attempts);
    opaque_event("web", &payload_of(web(1)));
    assert!(
        !s.push_previews(&owner)
            .await
            .expect("owner")
            .allowed_by_policy
    );

    // A disabled or deleted member policy no longer applies; a user-scoped `{"allowed": true}` cannot lift the
    // team's refusal (every applicable policy must allow).
    f.exec(
        "UPDATE policies SET enabled = false WHERE id = '01900000-0000-7000-8000-0000000f0901';
         UPDATE policies SET deleted_at = now() WHERE id = '01900000-0000-7000-8000-0000000f0902'",
    )
    .await;
    f.exec(&format!(
        "INSERT INTO policies (id, organization_id, scope, membership_id, kind, document) VALUES
            ('01900000-0000-7000-8000-0000000f0903', '{ORG_A}', 'user', {}, 'notification_previews',
             '{{\"allowed\": true}}');
         INSERT INTO policies (id, organization_id, scope, team_id, kind, document) VALUES
            ('01900000-0000-7000-8000-0000000f0904', '{ORG_A}', 'team', '01900000-0000-7000-8000-0000000f0a01',
             'notification_previews', '{{\"allowed\": false}}')",
        membership(U_OWNER_A)
    ))
    .await;
    for u in [U_OWNER_A, U_READER_A] {
        classify(&f, ORG_A, ACCT_A, u, MSG_A[2], 0.95).await;
    }
    let r = s
        .dispatch_push(id(ORG_A), acct, id(MSG_A[2]))
        .await
        .expect("dispatch");
    assert_eq!(r.attempts.len(), 2, "{:?}", r.attempts);
    assert_eq!(
        json(&payload_of(web(2)))["p"],
        preview,
        "the reader's policy is off"
    );
    opaque_event("web", &payload_of(web(1)));
}
