// SPDX-License-Identifier: AGPL-3.0-only
//! P8.10 acceptance: scheduled send (blueprint §8.5, ADR-0007, I-06, I-08, I-09; `.claude/rules/sync-send.md`).
//!
//! Expected behaviour comes from blueprint §8.5 and the sync/send rule, not from the implementation:
//!
//! * a scheduled send exists only after the provider draft exists; before that the answer is `waiting_for_sync`
//!   and nothing is recorded;
//! * a scheduled send waits until its time (nothing is submitted earlier), then the backend fetches the provider
//!   draft transiently and submits it once;
//! * a provider draft changed externally (another client replaced it, so its old copy is gone) pauses the send —
//!   whether the change is seen by sync before the due time or at the due time — and nothing is sent; the user
//!   is told (`draft_changed`) and can edit and schedule again;
//! * cancel is an atomic claim before submission: a cancel and a due submission racing for one send never both
//!   win;
//! * downgrade, credential revocation or disconnect cancels the account's scheduled sends (also a paused one and
//!   one waiting to retry), never an immediate send the user is undoing or one already submitted;
//! * the PostgreSQL store keeps the same rules, stores no draft content (I-06) and refuses a scheduled send
//!   without its time.
//!
//! The PostgreSQL part needs `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container (Docker).

use domain::capability::Capabilities;
use domain::command::SendState;
use domain::error::ProviderErrorKind;
use domain::id::{
    DraftId, FolderId, MailboxAccountId, MembershipId, OperationId, OrganizationId, Uuid,
};
use domain::mail::Timestamp;
use domain::provider::{ImapKey, ProviderKey};
use provider_core::DraftMessage;
use provider_core::fake::{FakeAccount, FakeProvider, Op, ScriptedFailure};
use provider_core::{AccountRef, ProviderError};
use provider_sync::pg::PgSendStore;
use provider_sync::send::{
    MemorySendStore, ScheduleCancel, SendConfig, SendEngine, SendError, SendRequest, SendStore,
};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const MEMBER_A: &str = "01900000-0000-7000-8000-0000000000a3";
const INBOX: &str = "01900000-0000-7000-8000-0000000000f1";
const TRASH: &str = "01900000-0000-7000-8000-0000000000f2";
const DRAFTS: &str = "01900000-0000-7000-8000-0000000000f3";
/// 2026-12-09T08:00:00Z.
const T0: i64 = 1_796_803_200_000;
/// One hour later: the scheduled time used throughout.
const AT: i64 = T0 + 3_600_000;
const CANARY: &str = "CANARY-SCHED-4b7c";

const CONFIG: SendConfig = SendConfig {
    undo_window_ms: 10_000,
    max_attempts: 3,
    retry_base_ms: 1_000,
    retry_max_ms: 8_000,
};

fn account() -> AccountRef {
    AccountRef::new(
        ORG_A.parse::<OrganizationId>().unwrap(),
        ACCT_A.parse::<MailboxAccountId>().unwrap(),
    )
}
fn member() -> MembershipId {
    MEMBER_A.parse().unwrap()
}
fn id(n: u64) -> Uuid {
    format!("01900000-0000-7000-8000-{n:012x}").parse().unwrap()
}
fn draft_id(n: u64) -> DraftId {
    DraftId::from_uuid(id(0xd000 + n))
}
fn op(n: u64) -> OperationId {
    OperationId::from_uuid(id(0xe000 + n))
}
fn raw(text: &str) -> DraftMessage {
    DraftMessage::new(
        format!("From: a@example.test\r\nSubject: {text}\r\n\r\n{CANARY} {text} İşçi ğü 日本\r\n")
            .into_bytes(),
    )
}
fn request(op_n: u64, draft: u64, revision: i64, key: &str, d: u8) -> SendRequest {
    SendRequest {
        operation: op(op_n),
        draft: draft_id(draft),
        draft_revision: revision,
        idempotency_key: key.to_owned(),
        digest: [d; 32],
        requested_by: member(),
        undo_window_ms: None,
    }
}
fn provider() -> FakeProvider {
    let p = FakeProvider::new(10);
    let folder = |s: &str| -> FolderId { s.parse().unwrap() };
    p.add_account(
        FakeAccount::new(
            ORG_A.parse().unwrap(),
            ACCT_A.parse().unwrap(),
            Capabilities {
                drafts: true,
                ..Capabilities::default()
            },
            folder(INBOX),
            folder(TRASH),
        )
        .with_drafts(folder(DRAFTS)),
    );
    p
}

#[tokio::test]
async fn scheduled_send_waits_for_sync_then_for_its_time_and_submits_once() {
    let p = provider();
    let store = MemorySendStore::new();
    let e = SendEngine::new(&p, &store, CONFIG);
    let a = account();

    // The draft is still only on the device: nothing can be scheduled at the backend yet.
    assert_eq!(
        e.schedule_send(&a, &request(1, 1, 1, "s1", 1), Timestamp(AT), Timestamp(T0))
            .await,
        Err(SendError::WaitingForSync)
    );
    assert!(
        store.sends(&a).is_empty(),
        "nothing recorded while waiting for sync"
    );

    let d = e
        .create_draft(&a, draft_id(1), member(), &raw("later"))
        .await
        .unwrap();
    let s = e
        .schedule_send(
            &a,
            &request(1, 1, d.revision, "s1", 1),
            Timestamp(AT),
            Timestamp(T0),
        )
        .await
        .expect("scheduled");
    assert_eq!(s.state, SendState::Scheduled);
    assert_eq!(s.due_at, Timestamp(AT));
    assert_eq!(s.scheduled_for, Some(Timestamp(AT)));
    assert_eq!(s.draft_key, d.key);
    // Replay of the same request: the first record. Same key, other payload: conflict.
    assert_eq!(
        e.schedule_send(
            &a,
            &request(2, 1, 1, "s1", 1),
            Timestamp(AT),
            Timestamp(T0 + 9)
        )
        .await,
        Ok(s.clone())
    );
    assert_eq!(
        e.schedule_send(
            &a,
            &request(3, 1, 1, "s1", 2),
            Timestamp(AT + 1),
            Timestamp(T0)
        )
        .await,
        Err(SendError::Conflict)
    );
    // A scheduled draft is read-only in ToWhom until cancelled; a second send of it is refused.
    assert_eq!(
        e.update_draft(&a, draft_id(1), 1, &raw("edit")).await,
        Err(SendError::DraftBusy)
    );
    assert_eq!(
        e.request_send(&a, &request(4, 1, 1, "s4", 4), Timestamp(T0))
            .await,
        Err(SendError::DraftBusy)
    );

    // Nothing before its time — not even after the undo window.
    assert!(
        e.submit_due(&a, Timestamp(AT - 1), 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        e.submit_one(&a, op(1), Timestamp(AT - 1))
            .await
            .unwrap()
            .state,
        SendState::Scheduled
    );
    assert_eq!(p.sent_count(&a), 0);

    // At its time: fetched from the provider draft and submitted once.
    let sent = e.submit_due(&a, Timestamp(AT), 10).await.unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!((sent[0].state, sent[0].attempts), (SendState::Accepted, 1));
    assert_eq!(p.sent_count(&a), 1);
    assert_eq!(e.cancel(&a, op(1)).await, Err(SendError::TooLate));
    assert!(
        e.submit_due(&a, Timestamp(AT + 999_999), 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(p.sent_count(&a), 1);

    // A time already in the past is due at once (never earlier than the request).
    e.create_draft(&a, draft_id(2), member(), &raw("past"))
        .await
        .unwrap();
    let past = e
        .schedule_send(
            &a,
            &request(5, 2, 1, "s5", 5),
            Timestamp(T0 - 60_000),
            Timestamp(T0),
        )
        .await
        .unwrap();
    assert_eq!(
        (past.state, past.due_at),
        (SendState::Scheduled, Timestamp(T0))
    );
}

#[tokio::test]
async fn cancel_is_an_atomic_claim_before_submission() {
    let p = provider();
    let store = MemorySendStore::new();
    let e = SendEngine::new(&p, &store, CONFIG);
    let a = account();
    e.create_draft(&a, draft_id(1), member(), &raw("c"))
        .await
        .unwrap();
    e.schedule_send(&a, &request(1, 1, 1, "c1", 1), Timestamp(AT), Timestamp(T0))
        .await
        .unwrap();
    assert_eq!(
        e.cancel(&a, op(1)).await.unwrap().state,
        SendState::Cancelled
    );
    assert!(
        e.submit_due(&a, Timestamp(AT + 1), 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(p.sent_count(&a), 0);
    // The cancelled schedule freed the draft: edit and schedule again.
    let d = e
        .update_draft(&a, draft_id(1), 1, &raw("c2"))
        .await
        .unwrap();
    let s = e
        .schedule_send(
            &a,
            &request(2, 1, d.revision, "c2", 2),
            Timestamp(AT),
            Timestamp(T0),
        )
        .await
        .unwrap();
    assert_eq!(s.draft_key, d.key);
    assert_eq!(
        e.submit_due(&a, Timestamp(AT), 10).await.unwrap()[0].state,
        SendState::Accepted
    );
    assert_eq!(p.sent_count(&a), 1);
}

/// P20.11: the key a Gmail draft was saved under has no Gmail id, the key the sync reports as gone has it.
#[tokio::test]
async fn a_vanished_gmail_draft_pauses_its_scheduled_send() {
    let p = provider();
    let store = MemorySendStore::new();
    let e = SendEngine::new(&p, &store, CONFIG);
    let a = account();
    let mut drafts = Vec::new();
    for n in 1..=2 {
        let d = e
            .create_draft(&a, draft_id(n), member(), &raw("taslak"))
            .await
            .unwrap();
        let request = request(n, n, 1, &format!("g{n}"), n as u8);
        e.schedule_send(&a, &request, Timestamp(AT), Timestamp(T0))
            .await
            .unwrap();
        drafts.push(d.key);
    }
    let ProviderKey::Imap(saved) = drafts[0] else {
        panic!("an IMAP draft")
    };
    assert_eq!(saved.gm_msgid, None);
    let seen = ProviderKey::Imap(ImapKey {
        gm_msgid: Some(1_278_455_344_230_334_865),
        ..saved
    });
    // The same UID of another epoch is another message.
    let other = ProviderKey::Imap(ImapKey {
        uidvalidity: saved.uidvalidity.saturating_add(1),
        ..saved
    });
    assert!(
        e.pause_changed_drafts(&a, &[other])
            .await
            .unwrap()
            .is_empty()
    );
    let paused = e.pause_changed_drafts(&a, &[seen]).await.unwrap();
    assert_eq!(paused.len(), 1);
    assert_eq!(paused[0].operation, op(1));
    assert_eq!(paused[0].result_code.as_deref(), Some("draft_changed"));
}

#[tokio::test]
async fn an_externally_changed_draft_pauses_its_scheduled_send() {
    let p = provider();
    let store = MemorySendStore::new();
    let e = SendEngine::new(&p, &store, CONFIG);
    let a = account();

    // (1) Sync sees the provider copy vanish before the due time (another client replaced the draft).
    let d1 = e
        .create_draft(&a, draft_id(1), member(), &raw("one"))
        .await
        .unwrap();
    e.schedule_send(&a, &request(1, 1, 1, "p1", 1), Timestamp(AT), Timestamp(T0))
        .await
        .unwrap();
    // An immediate send in its undo window is not a scheduled one: the pause leaves it alone.
    let d2 = e
        .create_draft(&a, draft_id(2), member(), &raw("two"))
        .await
        .unwrap();
    e.request_send(&a, &request(2, 2, 1, "p2", 2), Timestamp(T0))
        .await
        .unwrap();
    p.vanish(&a, &d1.key);
    let paused = e
        .pause_changed_drafts(&a, &[d1.key.clone(), d2.key.clone()])
        .await
        .unwrap();
    assert_eq!(paused.len(), 1);
    assert_eq!(paused[0].operation, op(1));
    assert_eq!(paused[0].state, SendState::ProviderDraft);
    assert_eq!(paused[0].result_code.as_deref(), Some("draft_changed"));
    assert_eq!(
        store.send(&a, op(2)).await.unwrap().unwrap().state,
        SendState::PendingUndo
    );
    // Repeating the hint changes nothing.
    assert!(
        e.pause_changed_drafts(&a, std::slice::from_ref(&d1.key))
            .await
            .unwrap()
            .is_empty()
    );
    // Nothing is sent at the due time.
    let due = e.submit_due(&a, Timestamp(AT), 10).await.unwrap();
    assert_eq!(due.len(), 1, "only the immediate send: {due:?}");
    assert_eq!(due[0].operation, op(2));
    assert_eq!(p.sent_count(&a), 1);
    assert_eq!(
        store.send(&a, op(1)).await.unwrap().unwrap().state,
        SendState::ProviderDraft
    );
    // The paused send freed the draft: the user edits it and schedules again.
    let d1b = e
        .update_draft(&a, draft_id(1), 1, &raw("one again"))
        .await
        .expect("paused draft is editable");
    let again = e
        .schedule_send(
            &a,
            &request(3, 1, d1b.revision, "p3", 3),
            Timestamp(AT + 10),
            Timestamp(T0),
        )
        .await
        .unwrap();
    assert_eq!(again.state, SendState::Scheduled);

    // (2) The change is only discovered at the due time: the transient fetch finds no draft → paused, not sent,
    // not failed.
    e.create_draft(&a, draft_id(4), member(), &raw("four"))
        .await
        .unwrap();
    let s4 = e
        .schedule_send(&a, &request(4, 4, 1, "p4", 4), Timestamp(AT), Timestamp(T0))
        .await
        .unwrap();
    p.vanish(&a, &s4.draft_key);
    let sent_before = p.sent_count(&a);
    let r = e.submit_one(&a, op(4), Timestamp(AT)).await.unwrap();
    assert_eq!(r.state, SendState::ProviderDraft);
    assert_eq!(r.result_code.as_deref(), Some("draft_changed"));
    assert_eq!(r.attempts, 0, "no submission was attempted");
    assert_eq!(p.sent_count(&a), sent_before);

    // A probe failure other than a missing draft does not pause: the submission runs its normal course.
    e.create_draft(&a, draft_id(5), member(), &raw("five"))
        .await
        .unwrap();
    e.schedule_send(&a, &request(5, 5, 1, "p5", 5), Timestamp(AT), Timestamp(T0))
        .await
        .unwrap();
    p.script(
        &a,
        Op::Fetch,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    let r5 = e.submit_one(&a, op(5), Timestamp(AT)).await.unwrap();
    assert_eq!(r5.state, SendState::Accepted);
}

#[tokio::test]
async fn a_scheduled_send_waiting_to_retry_still_pauses_on_an_external_draft_change() {
    // P8 unpark r3: a scheduled send postponed at its time (a pre-submission check that may heal) or whose
    // submission failed before anything was sent waits in `retry_wait` without having been submitted. A draft
    // changed by another client meanwhile pauses it (`provider_draft`, `draft_changed`) like a send still in
    // `scheduled`, whether sync reports the vanished copy or the retry finds it gone; it never fails as `not_found`.
    let p = provider();
    let store = MemorySendStore::new();
    let e = SendEngine::new(&p, &store, CONFIG);
    let a = account();
    let transient = ProviderError::new(ProviderErrorKind::Transient);
    let mut waiting = Vec::new();
    for n in 1..=4u64 {
        e.create_draft(&a, draft_id(n), member(), &raw("retry"))
            .await
            .unwrap();
        let s = e
            .schedule_send(
                &a,
                &request(n, n, 1, &format!("r{n}"), n as u8),
                Timestamp(AT),
                Timestamp(T0),
            )
            .await
            .unwrap();
        let r = if n % 2 == 1 {
            // Postponed by the pre-submission check.
            e.postpone(&a, op(n), Timestamp(AT), transient)
                .await
                .unwrap()
        } else {
            // The submission itself failed before anything was sent.
            p.script(
                &a,
                Op::Submit,
                ScriptedFailure::new(ProviderErrorKind::Transient),
            );
            e.submit_one(&a, op(n), Timestamp(AT)).await.unwrap()
        };
        assert_eq!(r.state, SendState::RetryWait, "op {n}");
        waiting.push(s);
    }
    let sent_before = p.sent_count(&a);

    // (1) Sync reports the vanished copies of ops 1 and 2.
    for s in &waiting[..2] {
        p.vanish(&a, &s.draft_key);
    }
    let vanished: Vec<_> = waiting[..2].iter().map(|s| s.draft_key.clone()).collect();
    let mut paused = e.pause_changed_drafts(&a, &vanished).await.unwrap();
    paused.sort_by_key(|r| r.operation);
    assert_eq!(
        paused.iter().map(|r| r.operation).collect::<Vec<_>>(),
        vec![op(1), op(2)]
    );
    for r in &paused {
        assert_eq!(r.state, SendState::ProviderDraft);
        assert_eq!(r.result_code.as_deref(), Some("draft_changed"));
    }

    // (2) Ops 3 and 4: the change is only discovered when the retry is due.
    for s in &waiting[2..] {
        p.vanish(&a, &s.draft_key);
    }
    let retried = e.submit_due(&a, Timestamp(AT + 60_000), 10).await.unwrap();
    assert_eq!(retried.len(), 2, "{retried:?}");
    for r in &retried {
        assert_eq!(r.state, SendState::ProviderDraft, "{r:?}");
        assert_eq!(r.result_code.as_deref(), Some("draft_changed"));
        assert_eq!(r.attempts, 1, "the retry submitted nothing");
    }
    assert_eq!(p.sent_count(&a), sent_before);
    // A paused send frees its draft: the user edits it and schedules again.
    e.update_draft(&a, draft_id(3), 1, &raw("edited"))
        .await
        .expect("paused draft is editable");
}

#[tokio::test]
async fn downgrade_revocation_or_disconnect_cancels_scheduled_sends() {
    for reason in [
        ScheduleCancel::PlanDowngraded,
        ScheduleCancel::CredentialsRevoked,
        ScheduleCancel::AccountDisconnected,
    ] {
        let p = provider();
        let store = MemorySendStore::new();
        let e = SendEngine::new(&p, &store, CONFIG);
        let a = account();
        for n in 1..=6 {
            e.create_draft(&a, draft_id(n), member(), &raw(&format!("d{n}")))
                .await
                .unwrap();
        }
        // 1: scheduled; 2: scheduled then paused; 3: scheduled, due, failed transiently (retry_wait);
        // 4: scheduled and already accepted; 5: an immediate send in its undo window; 6: immediate, retry_wait.
        e.schedule_send(
            &a,
            &request(1, 1, 1, "r1", 1),
            Timestamp(AT + 50),
            Timestamp(T0),
        )
        .await
        .unwrap();
        let s2 = e
            .schedule_send(
                &a,
                &request(2, 2, 1, "r2", 2),
                Timestamp(AT + 50),
                Timestamp(T0),
            )
            .await
            .unwrap();
        e.pause_changed_drafts(&a, &[s2.draft_key]).await.unwrap();
        e.schedule_send(&a, &request(3, 3, 1, "r3", 3), Timestamp(AT), Timestamp(T0))
            .await
            .unwrap();
        e.schedule_send(
            &a,
            &request(4, 4, 1, "r4", 4),
            Timestamp(AT - 5),
            Timestamp(T0),
        )
        .await
        .unwrap();
        assert_eq!(
            e.submit_one(&a, op(4), Timestamp(AT)).await.unwrap().state,
            SendState::Accepted
        );
        p.script(
            &a,
            Op::Submit,
            ScriptedFailure::new(ProviderErrorKind::Transient),
        );
        assert_eq!(
            e.submit_one(&a, op(3), Timestamp(AT)).await.unwrap().state,
            SendState::RetryWait
        );
        e.request_send(&a, &request(5, 5, 1, "r5", 5), Timestamp(AT))
            .await
            .unwrap();
        e.request_send(&a, &request(6, 6, 1, "r6", 6), Timestamp(T0))
            .await
            .unwrap();
        p.script(
            &a,
            Op::Submit,
            ScriptedFailure::new(ProviderErrorKind::Transient),
        );
        assert_eq!(
            e.submit_one(&a, op(6), Timestamp(AT)).await.unwrap().state,
            SendState::RetryWait
        );
        let sent_before = p.sent_count(&a);

        let mut cancelled: Vec<OperationId> = e
            .cancel_scheduled(&a, reason)
            .await
            .unwrap()
            .into_iter()
            .map(|r| {
                assert_eq!(r.state, SendState::Cancelled);
                assert_eq!(r.result_code.as_deref(), Some(reason.as_str()));
                r.operation
            })
            .collect();
        cancelled.sort();
        assert_eq!(cancelled, vec![op(1), op(2), op(3)], "{reason:?}");
        for (n, want) in [
            (4, SendState::Accepted),
            (5, SendState::PendingUndo),
            (6, SendState::RetryWait),
        ] {
            assert_eq!(store.send(&a, op(n)).await.unwrap().unwrap().state, want);
        }
        // Repeating it is harmless; none of the cancelled sends is ever submitted.
        assert!(e.cancel_scheduled(&a, reason).await.unwrap().is_empty());
        let later = e
            .submit_due(&a, Timestamp(AT + 3_600_000), 10)
            .await
            .unwrap();
        let later: Vec<OperationId> = later.into_iter().map(|r| r.operation).collect();
        assert!(
            !later.iter().any(|o| [op(1), op(2), op(3)].contains(o)),
            "{later:?}"
        );
        assert_eq!(
            p.sent_count(&a),
            sent_before + 2,
            "only the two immediate sends"
        );
    }
    assert_eq!(ScheduleCancel::PlanDowngraded.as_str(), "plan_downgraded");
    assert_eq!(
        ScheduleCancel::CredentialsRevoked.as_str(),
        "credentials_revoked"
    );
    assert_eq!(
        ScheduleCancel::AccountDisconnected.as_str(),
        "account_disconnected"
    );
}

// ---------------------------------------------------------------- PostgreSQL

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let sql = format!(
        "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{ORG_A}', 'company', 'Org', 'eu');
         INSERT INTO users (id, identity_issuer, identity_subject, locale)
         VALUES ('01900000-0000-7000-8000-000000000001', 'https://id.example.test', 'u1', 'en');
         INSERT INTO memberships (id, organization_id, user_id, role, status)
         VALUES ('{MEMBER_A}', '{ORG_A}', '01900000-0000-7000-8000-000000000001', 'owner', 'active');
         INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
             external_identity_hash, identity_key_version, email_enc, connection_state)
         VALUES ('{ACCT_A}', '{ORG_A}', 'personal', 'fastmail', 'imap', decode(lpad(to_hex(1), 64, '0'), 'hex'), 1,
                 decode('01' || repeat('ab', 48), 'hex'), 'connected');"
    );
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

async fn app_pool(db: &PgPool) -> PgPool {
    let login = harness::login_pool(db, APP_ROLE).await.expect("app login");
    let pool = PgPoolOptions::new()
        .max_connections(8)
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

#[tokio::test]
async fn postgres_scheduled_send_waits_pauses_cancels_and_keeps_no_content() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let store = PgSendStore::new(pool.clone());
    let p = provider();
    let e = SendEngine::new(&p, &store, CONFIG);
    let a = account();

    assert_eq!(
        e.schedule_send(&a, &request(1, 1, 1, "s1", 1), Timestamp(AT), Timestamp(T0))
            .await,
        Err(SendError::WaitingForSync)
    );
    e.create_draft(&a, draft_id(1), member(), &raw("pg"))
        .await
        .unwrap();
    let s = e
        .schedule_send(&a, &request(1, 1, 1, "s1", 1), Timestamp(AT), Timestamp(T0))
        .await
        .unwrap();
    assert_eq!(
        (s.state, s.due_at, s.scheduled_for),
        (SendState::Scheduled, Timestamp(AT), Some(Timestamp(AT)))
    );
    assert_eq!(store.send(&a, op(1)).await.unwrap(), Some(s.clone()));
    assert_eq!(
        e.schedule_send(&a, &request(2, 1, 1, "s1", 1), Timestamp(AT), Timestamp(T0))
            .await,
        Ok(s.clone())
    );
    assert!(
        store
            .due(&a, Timestamp(AT - 1), 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(store.due(&a, Timestamp(AT), 10).await.unwrap(), vec![op(1)]);

    // A due submission and a cancel race on separate connections: exactly one wins.
    let store2 = PgSendStore::new(pool.clone());
    let e2 = SendEngine::new(&p, &store2, CONFIG);
    let (sub, can) = tokio::join!(e.submit_one(&a, op(1), Timestamp(AT)), e2.cancel(&a, op(1)));
    let final_state = store.send(&a, op(1)).await.unwrap().unwrap().state;
    match (sub.unwrap().state, can) {
        (SendState::Accepted, Err(SendError::TooLate)) => {
            assert_eq!(final_state, SendState::Accepted);
            assert_eq!(p.sent_count(&a), 1);
        }
        (SendState::Cancelled, Ok(c)) => {
            assert_eq!(c.state, SendState::Cancelled);
            assert_eq!(final_state, SendState::Cancelled);
            assert_eq!(p.sent_count(&a), 0);
        }
        other => panic!("both or neither won: {other:?}"),
    }
    let sent_after_race = p.sent_count(&a);

    // External change found at the due time: paused, nothing sent.
    e.create_draft(&a, draft_id(2), member(), &raw("pg2"))
        .await
        .unwrap();
    let s2 = e
        .schedule_send(&a, &request(3, 2, 1, "s3", 3), Timestamp(AT), Timestamp(T0))
        .await
        .unwrap();
    p.vanish(&a, &s2.draft_key);
    let r = e.submit_due(&a, Timestamp(AT), 10).await.unwrap();
    assert_eq!(r.len(), 1);
    assert_eq!(
        (r[0].state, r[0].result_code.as_deref()),
        (SendState::ProviderDraft, Some("draft_changed"))
    );
    assert_eq!(p.sent_count(&a), sent_after_race);
    // External change seen by sync: paused.
    e.create_draft(&a, draft_id(3), member(), &raw("pg3"))
        .await
        .unwrap();
    let s3 = e
        .schedule_send(
            &a,
            &request(4, 3, 1, "s4", 4),
            Timestamp(AT + 9),
            Timestamp(T0),
        )
        .await
        .unwrap();
    let paused = e.pause_changed_drafts(&a, &[s3.draft_key]).await.unwrap();
    assert_eq!(paused.len(), 1);
    assert_eq!(paused[0].state, SendState::ProviderDraft);

    // Revocation cancels the scheduled and the paused sends, not an immediate one.
    e.create_draft(&a, draft_id(4), member(), &raw("pg4"))
        .await
        .unwrap();
    e.schedule_send(
        &a,
        &request(5, 4, 1, "s5", 5),
        Timestamp(AT + 99),
        Timestamp(T0),
    )
    .await
    .unwrap();
    e.create_draft(&a, draft_id(5), member(), &raw("pg5"))
        .await
        .unwrap();
    e.request_send(&a, &request(6, 5, 1, "s6", 6), Timestamp(AT))
        .await
        .unwrap();
    let mut gone: Vec<OperationId> = e
        .cancel_scheduled(&a, ScheduleCancel::CredentialsRevoked)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.operation)
        .collect();
    gone.sort();
    assert_eq!(gone, vec![op(3), op(4), op(5)]);
    assert_eq!(
        store.send(&a, op(6)).await.unwrap().unwrap().state,
        SendState::PendingUndo
    );
    let code: Option<String> =
        sqlx::query_scalar("SELECT result_code FROM operation_dedupe WHERE id = $1::uuid")
            .bind(op(5).to_string())
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(code.as_deref(), Some("credentials_revoked"));

    // The database refuses a scheduled send without its time.
    let direct = sqlx::query(
        "INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, action,
             requested_by_membership_id, draft_id, provider_ref, send_state, due_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'direct', decode(repeat('aa', 32), 'hex'), 'send', $4::uuid, $5::uuid,
                 'imap:x', 'scheduled', now())",
    )
    .bind(op(77).to_string())
    .bind(ORG_A)
    .bind(ACCT_A)
    .bind(MEMBER_A)
    .bind(draft_id(1).to_string())
    .execute(&db)
    .await;
    assert!(direct.is_err(), "scheduled needs scheduled_for");

    // No draft content reached the database (I-06).
    assert_eq!(
        harness::canary_hits(&db, &[CANARY, "İşçi"])
            .await
            .expect("canary"),
        Vec::<String>::new()
    );
}
