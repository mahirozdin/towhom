// SPDX-License-Identifier: AGPL-3.0-only
//! P12.04 acceptance (UX-09): snooze, follow-up, working hours and the due pass, against PostgreSQL.
//!
//! Expected behaviour comes from blueprint §3 ("Working hours affect only notification and send timing"), §8.5
//! ("Snooze is virtual metadata (`snoozed_until`); the provider inbox is not changed. When due, the message returns to
//! the virtual view and a push is attempted"), the follow-up rule ("a sent message can be `awaiting_reply`; a
//! matching reply closes it; uncertain thread matches are shown as uncertain"), ADR-0019 (I-07) and
//! contracts/openapi.yaml — not from the implementation:
//!
//! * a snooze is the caller's own: a read-only grantee may snooze, another member or tenant never sees or cancels it,
//!   a member without a grant and a foreign or deleted target are not_found; a new snooze of the same target
//!   replaces the live one; the key replays or conflicts; a past time or a thread follow-up is refused;
//! * the due pass makes due reminders `due` and pushes one opaque wake-up per user, once — and only inside the
//!   user's working hours (outside them it waits for the next start); nothing is claimed without a push gateway;
//! * a follow-up: `replied` when a later message names it in References and is not in Sent (the pass closes it),
//!   `uncertain` when only the thread has a later message, `none` otherwise; a later message in Sent is no reply;
//! * nothing reaches the provider: no action job, no change-feed entry, message locations and flags unchanged (I-07).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::id::{MailboxAccountId, MessageId, OrganizationId, ThreadId, UserId, Uuid};
use events::push::{MockGateway, PushGateways, Subscription};
use service::harness::*;
use service::push::PushConfig;
use service::reminders::{
    NewReminder, ReminderKind, ReminderState, ReminderTarget, ReplyState, WorkingHoursChange,
};
use service::{Caller, Service, ServiceError};

const THREAD_A: &str = "01900000-0000-7000-8000-00000007a001";
/// Saturday 2030-01-05 10:00 UTC, Monday 2030-01-07 09:30 UTC (ms).
const SAT_10: i64 = 1_893_837_600_000;
const MON_0930: i64 = SAT_10 + 2 * 86_400_000 - 30 * 60_000;
/// Friday 2030-01-04 09:00 UTC: the snoozes' due time (before both passes).
const FRI_09: i64 = SAT_10 - 86_400_000 - 3_600_000;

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

fn snooze(account: &str, message: &str, due_at_ms: i64) -> NewReminder {
    NewReminder {
        kind: ReminderKind::Snooze,
        account: id::<MailboxAccountId>(account),
        target: ReminderTarget::Message(id::<MessageId>(message)),
        due_at_ms,
    }
}

fn followup(message: &str, due_at_ms: i64) -> NewReminder {
    NewReminder {
        kind: ReminderKind::Followup,
        ..snooze(ACCT_A, message, due_at_ms)
    }
}

fn web(n: u8) -> Subscription {
    use base64::Engine;
    let b64 = |b: &[u8]| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b);
    let mut key = vec![4u8];
    key.extend([n; 64]);
    Subscription::WebPush {
        endpoint: format!("https://push.example.test/send/endpoint-{n}"),
        p256dh: b64(&key),
        auth: b64(&[n; 16]),
    }
}

/// Provider-facing state that must never move: locations, flags, jobs and change-feed entries.
async fn provider_state(f: &ApiFixture) -> (i64, i64, i64, i64) {
    (
        f.count("SELECT count(*) FROM message_locations").await,
        f.count("SELECT coalesce(sum(flags), 0) FROM messages")
            .await,
        f.count("SELECT count(*) FROM jobs").await,
        f.count("SELECT count(*) FROM change_log").await,
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn snoozes_are_the_callers_own_and_never_touch_the_provider() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = f.service.clone();
    let before = provider_state(&f).await;
    let owner = caller(U_OWNER_A, ORG_A);
    let reader = caller(U_READER_A, ORG_A);

    let a = s
        .create_reminder(&owner, "k1", &snooze(ACCT_A, MSG_A[0], FRI_09))
        .await
        .expect("snooze");
    assert_eq!(
        (a.state, a.kind, a.notified, a.reply),
        (ReminderState::Pending, ReminderKind::Snooze, false, None)
    );
    // Same key, same payload: the same reminder; another payload: conflict.
    assert_eq!(
        s.create_reminder(&owner, "k1", &snooze(ACCT_A, MSG_A[0], FRI_09))
            .await,
        Ok(a.clone())
    );
    assert_eq!(
        s.create_reminder(&owner, "k1", &snooze(ACCT_A, MSG_A[0], FRI_09 + 1000))
            .await,
        Err(ServiceError::Conflict)
    );
    // A new snooze of the same message replaces the live one.
    let b = s
        .create_reminder(&owner, "k2", &snooze(ACCT_A, MSG_A[0], FRI_09 + 60_000))
        .await
        .expect("re-snooze");
    let mine = s.list_reminders(&owner).await.expect("list");
    assert_eq!(mine.iter().map(|r| r.id).collect::<Vec<_>>(), vec![b.id]);

    // A read-only grantee snoozes for themselves; the owner does not see it, and cannot cancel it.
    let r = s
        .create_reminder(&reader, "k1", &snooze(ACCT_A, MSG_A[0], FRI_09))
        .await
        .expect("reader snooze");
    assert_ne!(r.id, a.id, "the key is per member");
    assert_eq!(s.list_reminders(&owner).await.expect("list").len(), 1);
    assert_eq!(
        s.cancel_reminder(&owner, "c", r.id).await,
        Err(ServiceError::NotFound)
    );

    // A thread snooze.
    let t = s
        .create_reminder(
            &owner,
            "k3",
            &NewReminder {
                target: ReminderTarget::Thread(id::<ThreadId>(THREAD_A)),
                ..snooze(ACCT_A, MSG_A[0], FRI_09)
            },
        )
        .await
        .expect("thread snooze");
    assert_eq!(t.target, ReminderTarget::Thread(id(THREAD_A)));

    // Refusals.
    for (who, new, want) in [
        (
            &owner,
            snooze(ACCT_A, MSG_A[0], 1_000),
            ServiceError::BadRequest("due_at must be in the future and at most 5 years ahead"),
        ),
        (
            &owner,
            snooze(ACCT_A, MSG_B, FRI_09),
            ServiceError::NotFound,
        ),
        (
            &owner,
            snooze(ACCT_A, MSG_A_DELETED, FRI_09),
            ServiceError::NotFound,
        ),
        (
            &owner,
            snooze(ACCT_B, MSG_B, FRI_09),
            ServiceError::NotFound,
        ),
        (
            &caller(U_NOGRANT_A, ORG_A),
            snooze(ACCT_A, MSG_A[0], FRI_09),
            ServiceError::NotFound,
        ),
        (
            &caller(U_OWNER_B, ORG_A),
            snooze(ACCT_A, MSG_A[0], FRI_09),
            ServiceError::NotFound,
        ),
        (
            &caller(U_OWNER_B, ORG_B),
            snooze(ACCT_A, MSG_A[0], FRI_09),
            ServiceError::NotFound,
        ),
        (
            &owner,
            NewReminder {
                kind: ReminderKind::Followup,
                target: ReminderTarget::Thread(id(THREAD_A)),
                ..snooze(ACCT_A, MSG_A[0], FRI_09)
            },
            ServiceError::BadRequest("a follow-up names a message"),
        ),
    ] {
        assert_eq!(s.create_reminder(who, "kx", &new).await, Err(want));
    }
    assert_eq!(
        s.list_reminders(&caller(U_NOGRANT_A, ORG_A)).await,
        Err(ServiceError::NotFound)
    );
    assert_eq!(
        s.list_reminders(&caller(U_OWNER_B, ORG_B)).await,
        Ok(vec![])
    );
    assert_eq!(
        s.cancel_reminder(&caller(U_OWNER_B, ORG_B), "c", b.id)
            .await,
        Err(ServiceError::NotFound)
    );

    // Cancel, and a repeat answers the cancelled reminder again.
    let c = s.cancel_reminder(&owner, "c1", b.id).await.expect("cancel");
    assert_eq!(c.state, ReminderState::Cancelled);
    assert_eq!(
        s.cancel_reminder(&owner, "c2", b.id)
            .await
            .expect("again")
            .state,
        ReminderState::Cancelled
    );
    assert_eq!(
        s.list_reminders(&owner)
            .await
            .expect("list")
            .iter()
            .map(|r| r.id)
            .collect::<Vec<_>>(),
        vec![t.id]
    );

    // The due pass changes virtual state only.
    s.fire_due_reminders(id(ORG_A), id(ACCT_A), SAT_10)
        .await
        .expect("pass");
    assert_eq!(
        provider_state(&f).await,
        before,
        "I-07: nothing reached the provider"
    );
    assert_eq!(
        f.count("SELECT count(*) FROM snoozes WHERE state = 'due'")
            .await,
        2,
        "reader's and thread snooze"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn due_reminders_push_once_and_only_inside_working_hours() {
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
    f.sign_in_device(U_OWNER_A, "owner-browser").await;
    f.sign_in_device(U_READER_A, "reader-browser").await;
    s.register_push(&owner, "owner-browser", "web", &web(1))
        .await
        .expect("owner web");
    s.register_push(&reader, "reader-browser", "web", &web(2))
        .await
        .expect("reader web");

    // Owner: Monday–Friday 09:00–17:00 UTC. Reader: no working hours (always inside).
    let hours = s
        .set_working_hours(
            &owner,
            "h1",
            &WorkingHoursChange {
                enabled: true,
                time_zone: Some("UTC".to_owned()),
                days: vec![1, 2, 3, 4, 5],
                start_minute: Some(540),
                end_minute: Some(1020),
            },
        )
        .await
        .expect("hours");
    assert_eq!(
        (hours.enabled, hours.days.clone(), hours.revision),
        (true, vec![1, 2, 3, 4, 5], 1)
    );
    s.create_reminder(&owner, "o", &snooze(ACCT_A, MSG_A[0], FRI_09))
        .await
        .expect("owner snooze");
    s.create_reminder(&reader, "r", &snooze(ACCT_A, MSG_A[1], FRI_09))
        .await
        .expect("reader snooze");
    // Not due yet: nothing happens before the time.
    let early = s
        .fire_due_reminders(id(ORG_A), id(ACCT_A), FRI_09 - 1)
        .await
        .expect("early");
    assert_eq!((early.due, early.notified, gw.sent().len()), (0, 0, 0));

    // Saturday: both fall due; the reader is pushed, the owner (weekend) waits.
    let sat = s
        .fire_due_reminders(id(ORG_A), id(ACCT_A), SAT_10)
        .await
        .expect("saturday");
    assert_eq!((sat.due, sat.notified, sat.deferred), (2, 1, 1));
    assert_eq!(
        sat.wakeups
            .iter()
            .map(|(u, _)| u.to_string())
            .collect::<Vec<_>>(),
        vec![U_READER_A.to_owned()]
    );
    assert_eq!(gw.sent().len(), 1);
    let payload: serde_json::Value = serde_json::from_slice(&gw.sent()[0].1).expect("json");
    let keys: Vec<&String> = payload.as_object().expect("object").keys().collect();
    assert_eq!(
        keys,
        vec!["e", "t", "v"],
        "opaque: no preview, nothing about the reminder"
    );
    assert_eq!(payload["t"], "mail");
    // Listed as due; the reader's is notified.
    let mine = s.list_reminders(&reader).await.expect("list");
    assert_eq!(
        (mine[0].state, mine[0].notified),
        (ReminderState::Due, true)
    );

    // Again on Saturday: no second push.
    let again = s
        .fire_due_reminders(id(ORG_A), id(ACCT_A), SAT_10 + 60_000)
        .await
        .expect("again");
    assert_eq!((again.notified, again.deferred, gw.sent().len()), (0, 1, 1));
    // Monday 09:30: the owner's working hours start → pushed once.
    let mon = s
        .fire_due_reminders(id(ORG_A), id(ACCT_A), MON_0930)
        .await
        .expect("monday");
    assert_eq!((mon.notified, mon.deferred), (1, 0));
    assert_eq!(gw.sent().len(), 2);
    let last = s
        .fire_due_reminders(id(ORG_A), id(ACCT_A), MON_0930 + 60_000)
        .await
        .expect("last");
    assert_eq!((last.notified, gw.sent().len()), (0, 2));

    // Without any push gateway nothing is claimed: due reminders wait.
    s.create_reminder(&reader, "r2", &snooze(ACCT_A, MSG_A[2], FRI_09))
        .await
        .expect("snooze");
    let quiet = f
        .service
        .fire_due_reminders(id(ORG_A), id(ACCT_A), SAT_10)
        .await
        .expect("no gateway");
    assert_eq!((quiet.due, quiet.notified, quiet.deferred), (1, 0, 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn working_hours_are_validated_and_can_be_switched_off() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = f.service.clone();
    let me = caller(U_NOGRANT_A, ORG_A);
    let off = s.working_hours(&me).await.expect("default");
    assert_eq!(
        (
            off.enabled,
            off.inside_now,
            off.revision,
            off.days.is_empty()
        ),
        (false, true, 0, true)
    );
    let change = |zone: &str| WorkingHoursChange {
        enabled: true,
        time_zone: Some(zone.to_owned()),
        days: vec![1, 2, 3, 4, 5],
        start_minute: Some(540),
        end_minute: Some(1080),
    };
    assert_eq!(
        s.set_working_hours(&me, "h", &change("Mars/Olympus")).await,
        Err(ServiceError::BadRequest(
            "time_zone is not a known IANA time zone"
        ))
    );
    let on = s
        .set_working_hours(&me, "h", &change("Europe/Istanbul"))
        .await
        .expect("on");
    assert_eq!(
        (on.time_zone.as_deref(), on.start_minute, on.end_minute),
        (Some("Europe/Istanbul"), Some(540), Some(1080))
    );
    // Each member's own: another member and another tenant keep theirs.
    assert!(
        !s.working_hours(&caller(U_OWNER_A, ORG_A))
            .await
            .expect("other")
            .enabled
    );
    assert!(
        !s.working_hours(&caller(U_READER_A, ORG_B))
            .await
            .expect("other org")
            .enabled
    );
    let updated = s
        .set_working_hours(&me, "h2", &change("Asia/Tokyo"))
        .await
        .expect("update");
    assert_eq!(
        (updated.time_zone.as_deref(), updated.revision),
        (Some("Asia/Tokyo"), 2)
    );
    let cleared = s
        .set_working_hours(
            &me,
            "h3",
            &WorkingHoursChange {
                enabled: false,
                time_zone: None,
                days: vec![],
                start_minute: None,
                end_minute: None,
            },
        )
        .await
        .expect("off");
    assert_eq!((cleared.enabled, cleared.inside_now), (false, true));
    assert_eq!(
        s.working_hours(&caller(U_OUTSIDER, ORG_A)).await,
        Err(ServiceError::NotFound)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn follow_ups_see_replies_and_uncertain_thread_matches() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = f.service.clone();
    let owner = caller(U_OWNER_A, ORG_A);

    // MSG_A[2] is the newest live message: no reply.
    let none = s
        .create_reminder(&owner, "f2", &followup(MSG_A[2], FRI_09))
        .await
        .expect("f2");
    assert_eq!(none.reply, Some(ReplyState::None));
    // MSG_A[0] has later messages in its thread but none names it: uncertain.
    let unsure = s
        .create_reminder(&owner, "f0", &followup(MSG_A[0], FRI_09))
        .await
        .expect("f0");
    assert_eq!(unsure.reply, Some(ReplyState::Uncertain));

    // A later message in Sent that names MSG_A[2] is the user's own: still no reply.
    let sent_folder = "01900000-0000-7000-8000-00000002a0e5";
    let mine = "01900000-0000-7000-8000-00000004a0e1";
    let theirs = "01900000-0000-7000-8000-00000004a0e2";
    let hash = "decode(repeat('ab', 32), 'hex')";
    f.exec(&format!(
        "INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, role)
         VALUES ('{sent_folder}', '{ORG_A}', '{ACCT_A}', 'mb-sent', 'Sent', 'sent');
         INSERT INTO message_thread_keys (id, organization_id, mailbox_account_id, message_id, kind, key_hash, key_version)
         VALUES ('01900000-0000-7000-8000-0000000ca001', '{ORG_A}', '{ACCT_A}', '{m2}', 'id', {hash}, 1);
         INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         VALUES ('{mine}', '{ORG_A}', '{ACCT_A}', 'jmap:S1', '{THREAD_A}', '2026-12-09T12:00:00Z', 10);
         INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id)
         VALUES ('01900000-0000-7000-8000-0000000cb001', '{ORG_A}', '{ACCT_A}', '{mine}', '{sent_folder}');
         INSERT INTO message_thread_keys (id, organization_id, mailbox_account_id, message_id, kind, key_hash, key_version)
         VALUES ('01900000-0000-7000-8000-0000000ca002', '{ORG_A}', '{ACCT_A}', '{mine}', 'ref', {hash}, 1);",
        m2 = MSG_A[2],
    ))
    .await;
    let listed = s.list_reminders(&owner).await.expect("list");
    let f2 = listed.iter().find(|r| r.id == none.id).expect("f2 listed");
    assert_eq!(f2.reply, Some(ReplyState::None), "a Sent copy is no reply");
    // Nothing is due yet: the pass changes nothing.
    let pass = s
        .fire_due_reminders(id(ORG_A), id(ACCT_A), FRI_09 - 1)
        .await
        .expect("pass");
    assert_eq!((pass.closed, pass.due), (0, 0));

    // Their reply names MSG_A[2] in References: replied, and the pass closes it before its time.
    f.exec(&format!(
        "INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         VALUES ('{theirs}', '{ORG_A}', '{ACCT_A}', 'jmap:R1', '{THREAD_A}', '2026-12-09T13:00:00Z', 10);
         INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id)
         VALUES ('01900000-0000-7000-8000-0000000cb002', '{ORG_A}', '{ACCT_A}', '{theirs}', '{FOLDER_A_INBOX}');
         INSERT INTO message_thread_keys (id, organization_id, mailbox_account_id, message_id, kind, key_hash, key_version)
         VALUES ('01900000-0000-7000-8000-0000000ca003', '{ORG_A}', '{ACCT_A}', '{theirs}', 'ref', {hash}, 1);"
    ))
    .await;
    let listed = s.list_reminders(&owner).await.expect("list");
    assert_eq!(
        listed.iter().find(|r| r.id == none.id).expect("f2").reply,
        Some(ReplyState::Replied)
    );
    let pass = s
        .fire_due_reminders(id(ORG_A), id(ACCT_A), FRI_09 - 1)
        .await
        .expect("pass");
    assert_eq!((pass.closed, pass.due), (1, 0));
    // The uncertain one is not closed; at its time it falls due and stays visible as uncertain.
    let pass = s
        .fire_due_reminders(id(ORG_A), id(ACCT_A), SAT_10)
        .await
        .expect("due");
    assert_eq!((pass.closed, pass.due), (0, 1));
    let listed = s.list_reminders(&owner).await.expect("list");
    assert_eq!(listed.len(), 1);
    assert_eq!(
        (listed[0].id, listed[0].state, listed[0].reply),
        (unsure.id, ReminderState::Due, Some(ReplyState::Uncertain))
    );
    let _: Uuid = listed[0].id;
}

/// Review P10-R0-1 (round 1): a due reminder wakes only devices the member is still signed in on; a revoked or
/// signed-out device keeps its stored subscription but gets nothing.
#[tokio::test(flavor = "multi_thread")]
async fn due_reminders_skip_devices_without_a_live_session() {
    let f = ApiFixture::start().await.expect("fixture");
    let gw = MockGateway::new();
    let s: Service = f.service.clone().with_push(PushConfig {
        gateways: PushGateways {
            web_push: Some(gw.clone()),
            apns: None,
            fcm: None,
        },
    });
    let reader = caller(U_READER_A, ORG_A);
    let live = f.sign_in_device(U_READER_A, "reader-browser").await;
    let gone = f.sign_in_device(U_READER_A, "reader-stolen").await;
    s.register_push(&reader, "reader-browser", "web", &web(1))
        .await
        .expect("browser");
    s.register_push(&reader, "reader-stolen", "web", &web(2))
        .await
        .expect("stolen");
    s.register_push(&reader, "reader-never-signed-in", "web", &web(3))
        .await
        .expect("unsigned");
    s.revoke_session(
        &service::sessions::SessionCaller {
            caller: reader,
            session: live,
        },
        "rv",
        service::sessions::SessionTarget::Id(gone),
    )
    .await
    .expect("revoke");
    s.create_reminder(&reader, "r", &snooze(ACCT_A, MSG_A[1], FRI_09))
        .await
        .expect("snooze");
    let sat = s
        .fire_due_reminders(id(ORG_A), id(ACCT_A), SAT_10)
        .await
        .expect("pass");
    assert_eq!(sat.notified, 1);
    assert_eq!(
        gw.sent().into_iter().map(|(s, _)| s).collect::<Vec<_>>(),
        vec![web(1)],
        "only the device with a live session"
    );
}
