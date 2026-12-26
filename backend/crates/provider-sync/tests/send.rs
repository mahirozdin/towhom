// SPDX-License-Identifier: AGPL-3.0-only
//! P8.09 acceptance: provider drafts and the §8.5 send state machine (blueprint §8.5, ADR-0007, ADR-0011, I-06,
//! I-08, I-09; `.claude/rules/sync-send.md`).
//!
//! Expected behaviour comes from the blueprint and the sync/send rule, not from the implementation:
//!
//! * a draft lives at the provider (Drafts folder); an edit replaces the provider copy (one copy, not two) and a
//!   stale edit is a conflict that touches nothing (a draft body is never silently overwritten);
//! * Send is idempotent per key: same key + same payload replays, same key + other payload is a conflict (409);
//!   a draft with a live send is read-only and cannot be sent a second time;
//! * the undo window holds the send back; cancel before submission wins atomically, after it is too late;
//! * a failure before `DATA` retries with backoff; `ambiguous_submission` ends in `unknown_outcome` and is never
//!   resubmitted; a crash mid-submission ends in `unknown_outcome` after recovery, never in a resend;
//! * **property** — over random interleavings of edits, sends, replays, cancels, provider failures, crashes and
//!   restarts: no send operation is ever submitted again after a submission that may have delivered it, at most
//!   one send per draft may be delivered, and a possibly delivered send is never reported as cancelled, failed
//!   before delivery or waiting to retry;
//! * the PostgreSQL store keeps the same rules (dedupe, conflict, busy draft, one winner of concurrent claims;
//!   P8.17: concurrent retries of one key that queue on the draft lock replay instead of reporting a busy draft),
//!   stores no draft content (I-06) and shows nothing to another organization (I-09).
//!
//! The PostgreSQL part needs `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container (Docker).

use std::collections::{BTreeMap, HashSet};
use std::future::Future;
use std::sync::Mutex;
use std::time::Duration;

use domain::capability::Capabilities;
use domain::command::SendState;
use domain::error::ProviderErrorKind;
use domain::id::{
    DraftId, FolderId, MailboxAccountId, MembershipId, OperationId, OrganizationId, Uuid,
};
use domain::mail::Timestamp;
use domain::provider::ProviderKey;
use provider_core::fake::{Effect, FakeAccount, FakeProvider, Op, ScriptedFailure};
use provider_core::{
    AccountRef, ChangePage, CommandOutcome, DraftMessage, FetchFields, MessagePayload,
    OpaqueCursor, ProviderAdapter, ProviderCommand, ProviderDraftRef, ProviderError, ProviderQuery,
    ProviderRef, Result, SearchPage, SnapshotPage, SubmissionOutcome,
};
use provider_sync::pg::PgSendStore;
use provider_sync::send::{
    DraftRecord, MemorySendStore, SendChange, SendConfig, SendEngine, SendError, SendRecord,
    SendRequest, SendStore, SendStoreError,
};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_B: &str = "01900000-0000-7000-8000-0000000000b1";
const MEMBER_A: &str = "01900000-0000-7000-8000-0000000000a3";
const MEMBER_B: &str = "01900000-0000-7000-8000-0000000000b3";
const INBOX: &str = "01900000-0000-7000-8000-0000000000f1";
const TRASH: &str = "01900000-0000-7000-8000-0000000000f2";
const DRAFTS: &str = "01900000-0000-7000-8000-0000000000f3";
/// 2026-12-09T08:00:00Z.
const T0: i64 = 1_796_803_200_000;
/// One hour later: a scheduled time.
const AT_SCHEDULED: i64 = T0 + 3_600_000;
const CANARY: &str = "CANARY-DRAFT-9d1e";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}
fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}
fn member(s: &str) -> MembershipId {
    s.parse().expect("member")
}
fn account() -> AccountRef {
    AccountRef::new(org(ORG_A), acct(ACCT_A))
}
fn id(n: u64) -> Uuid {
    format!("01900000-0000-7000-8000-{n:012x}")
        .parse()
        .expect("uuid")
}
fn draft_id(n: u64) -> DraftId {
    DraftId::from_uuid(id(0xd000 + n))
}
fn op(n: u64) -> OperationId {
    OperationId::from_uuid(id(0xe000 + n))
}
fn raw(text: &str) -> DraftMessage {
    DraftMessage::new(
        format!("From: a@example.test\r\nSubject: {text}\r\n\r\n{CANARY} {text} çğış\r\n")
            .into_bytes(),
    )
}
fn digest(seed: u8) -> [u8; 32] {
    [seed; 32]
}

fn provider() -> FakeProvider {
    let p = FakeProvider::new(10);
    let folder = |s: &str| -> FolderId { s.parse().expect("folder") };
    p.add_account(
        FakeAccount::new(
            org(ORG_A),
            acct(ACCT_A),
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

fn request(op_n: u64, draft: u64, revision: i64, key: &str, d: u8) -> SendRequest {
    SendRequest {
        operation: op(op_n),
        draft: draft_id(draft),
        draft_revision: revision,
        idempotency_key: key.to_owned(),
        digest: digest(d),
        requested_by: member(MEMBER_A),
        undo_window_ms: None,
    }
}

const CONFIG: SendConfig = SendConfig {
    undo_window_ms: 10_000,
    max_attempts: 3,
    retry_base_ms: 1_000,
    retry_max_ms: 8_000,
};

/// Where a simulated crash hits a submission.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Crash {
    /// The worker dies after the claim, before the provider saw anything.
    BeforeProvider,
    /// The worker dies after the provider accepted, before the outcome was recorded.
    AfterProvider,
}

/// The fake provider behind a watcher that records every submission, flags any submission of an operation
/// that may already have been delivered, and can crash the worker mid-submission.
struct Watched<'a> {
    inner: &'a FakeProvider,
    crash: Mutex<Option<Crash>>,
    maybe_delivered: Mutex<HashSet<OperationId>>,
    violations: Mutex<Vec<String>>,
    submits: Mutex<usize>,
}

impl<'a> Watched<'a> {
    fn new(inner: &'a FakeProvider) -> Self {
        Self {
            inner,
            crash: Mutex::new(None),
            maybe_delivered: Mutex::new(HashSet::new()),
            violations: Mutex::new(Vec::new()),
            submits: Mutex::new(0),
        }
    }
    fn delivered(&self) -> HashSet<OperationId> {
        self.maybe_delivered.lock().unwrap().clone()
    }
    fn violations(&self) -> Vec<String> {
        self.violations.lock().unwrap().clone()
    }
}

impl ProviderAdapter for Watched<'_> {
    fn capabilities(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = Result<Capabilities>> + Send {
        self.inner.capabilities(account)
    }
    fn bootstrap(
        &self,
        account: &AccountRef,
        page: Option<OpaqueCursor>,
    ) -> impl Future<Output = Result<SnapshotPage>> + Send {
        self.inner.bootstrap(account, page)
    }
    fn changes(
        &self,
        account: &AccountRef,
        cursor: OpaqueCursor,
    ) -> impl Future<Output = Result<ChangePage>> + Send {
        self.inner.changes(account, cursor)
    }
    fn fetch_message(
        &self,
        message: &ProviderRef,
        fields: FetchFields,
    ) -> impl Future<Output = Result<MessagePayload>> + Send {
        self.inner.fetch_message(message, fields)
    }
    fn search(
        &self,
        account: &AccountRef,
        query: ProviderQuery,
    ) -> impl Future<Output = Result<SearchPage>> + Send {
        self.inner.search(account, query)
    }
    fn apply(
        &self,
        command: &ProviderCommand,
    ) -> impl Future<Output = Result<CommandOutcome>> + Send {
        self.inner.apply(command)
    }
    fn save_draft(
        &self,
        account: &AccountRef,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> impl Future<Output = Result<ProviderKey>> + Send {
        self.inner.save_draft(account, draft, replaces)
    }
    async fn submit(
        &self,
        draft: &ProviderDraftRef,
        key: OperationId,
    ) -> Result<SubmissionOutcome> {
        *self.submits.lock().unwrap() += 1;
        if self.maybe_delivered.lock().unwrap().contains(&key) {
            self.violations
                .lock()
                .unwrap()
                .push(format!("{key:?} submitted again after a possible delivery"));
        }
        let crash = self.crash.lock().unwrap().take();
        if crash == Some(Crash::BeforeProvider) {
            return std::future::pending().await;
        }
        let before = self.inner.sent_count(draft.account());
        let result = self.inner.submit(draft, key).await;
        let after = self.inner.sent_count(draft.account());
        let ambiguous =
            matches!(&result, Err(e) if e.kind() == ProviderErrorKind::AmbiguousSubmission);
        if after > before || ambiguous || result.is_ok() {
            self.maybe_delivered.lock().unwrap().insert(key);
        }
        if crash == Some(Crash::AfterProvider) {
            return std::future::pending().await;
        }
        result
    }
    async fn find_by_message_id(
        &self,
        account: &AccountRef,
        folder: FolderId,
        message_id: &str,
    ) -> Result<Vec<ProviderKey>> {
        self.inner
            .find_by_message_id(account, folder, message_id)
            .await
    }
}

/// Runs a submission; a crashed worker (the future never finishes) is dropped like a dead process.
async fn submit_or_crash<A, S>(
    engine: &SendEngine<'_, A, S>,
    op: OperationId,
    now: i64,
) -> Option<SendRecord>
where
    A: ProviderAdapter + Sync,
    S: SendStore + Sync,
{
    tokio::time::timeout(
        Duration::from_millis(200),
        engine.submit_one(&account(), op, Timestamp(now)),
    )
    .await
    .ok()
    .map(|r| r.expect("submit"))
}

#[tokio::test]
async fn drafts_live_at_the_provider_and_edits_never_overwrite_silently() {
    let p = provider();
    let store = MemorySendStore::new();
    let e = SendEngine::new(&p, &store, CONFIG);
    let a = account();
    let d = e
        .create_draft(&a, draft_id(1), member(MEMBER_A), &raw("v1"))
        .await
        .expect("create");
    assert_eq!(d.revision, 1);
    assert_eq!(p.draft_count(&a), 1);
    assert_eq!(
        e.create_draft(&a, draft_id(1), member(MEMBER_A), &raw("again"))
            .await,
        Err(SendError::Conflict),
        "an existing draft id is not created twice"
    );
    let d2 = e
        .update_draft(&a, draft_id(1), 1, &raw("v2"))
        .await
        .expect("edit");
    assert_eq!(d2.revision, 2);
    assert_ne!(d2.key, d.key, "the edit is a new provider copy");
    assert_eq!(p.draft_count(&a), 1, "the old copy was replaced, not kept");
    // An edit made from revision 1 after revision 2 exists: conflict, provider untouched.
    assert_eq!(
        e.update_draft(&a, draft_id(1), 1, &raw("stale")).await,
        Err(SendError::Conflict)
    );
    assert_eq!(p.draft_count(&a), 1);
    assert_eq!(
        e.update_draft(&a, draft_id(9), 1, &raw("x")).await,
        Err(SendError::NotFound)
    );
    // Another organization naming the same account sees nothing.
    let other = AccountRef::new(org(ORG_B), acct(ACCT_A));
    assert_eq!(store.draft(&other, draft_id(1)).await, Ok(None));
    // A provider failure is reported and records nothing.
    p.script(
        &a,
        Op::SaveDraft,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    assert!(matches!(
        e.update_draft(&a, draft_id(1), 2, &raw("v3")).await,
        Err(SendError::Provider(_))
    ));
    assert_eq!(
        store
            .draft(&a, draft_id(1))
            .await
            .unwrap()
            .unwrap()
            .revision,
        2
    );
}

#[tokio::test]
async fn send_is_idempotent_undoable_and_a_draft_is_sent_once() {
    let p = provider();
    let w = Watched::new(&p);
    let store = MemorySendStore::new();
    let e = SendEngine::new(&w, &store, CONFIG);
    let a = account();
    e.create_draft(&a, draft_id(1), member(MEMBER_A), &raw("hello"))
        .await
        .unwrap();
    let s = e
        .request_send(&a, &request(1, 1, 1, "k1", 1), Timestamp(T0))
        .await
        .expect("send");
    assert_eq!(s.state, SendState::PendingUndo);
    assert_eq!(s.due_at, Timestamp(T0 + 10_000));
    // Replay: same key, same payload → the first record, nothing new.
    let replay = e
        .request_send(&a, &request(2, 1, 1, "k1", 1), Timestamp(T0 + 5))
        .await
        .expect("replay");
    assert_eq!(replay, s);
    // Same key, other payload → 409.
    assert_eq!(
        e.request_send(&a, &request(3, 1, 1, "k1", 2), Timestamp(T0))
            .await,
        Err(SendError::Conflict)
    );
    // A second Send of the same draft (new key) while one is live → busy; the draft is read-only.
    assert_eq!(
        e.request_send(&a, &request(4, 1, 1, "k2", 3), Timestamp(T0))
            .await,
        Err(SendError::DraftBusy)
    );
    assert_eq!(
        e.update_draft(&a, draft_id(1), 1, &raw("edit")).await,
        Err(SendError::DraftBusy)
    );
    // The refused edit left the queued send's provider copy in place.
    assert!(
        p.fetch_message(
            &ProviderRef::new(a, s.draft_key.clone()),
            FetchFields::Headers
        )
        .await
        .is_ok()
    );
    assert_eq!(p.draft_count(&a), 1);
    // Inside the undo window nothing is submitted.
    assert!(
        e.submit_due(&a, Timestamp(T0 + 9_999), 10)
            .await
            .unwrap()
            .is_empty()
    );
    let early = e.submit_one(&a, op(1), Timestamp(T0 + 1)).await.unwrap();
    assert_eq!(early.state, SendState::PendingUndo);
    assert_eq!(*w.submits.lock().unwrap(), 0);
    // Cancel wins before submission; a repeat is harmless; nothing is ever submitted.
    assert_eq!(
        e.cancel(&a, op(1)).await.unwrap().state,
        SendState::Cancelled
    );
    assert_eq!(
        e.cancel(&a, op(1)).await.unwrap().state,
        SendState::Cancelled
    );
    assert!(
        e.submit_due(&a, Timestamp(T0 + 60_000), 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(p.sent_count(&a), 0);
    // After a cancel the draft is editable and a new Send (new key) goes through once.
    let d = e
        .update_draft(&a, draft_id(1), 1, &raw("edited"))
        .await
        .unwrap();
    let s2 = e
        .request_send(&a, &request(5, 1, d.revision, "k3", 5), Timestamp(T0))
        .await
        .unwrap();
    assert_eq!(s2.draft_key, d.key, "the send binds the current copy");
    let sent = e.submit_due(&a, Timestamp(T0 + 10_000), 10).await.unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].state, SendState::Accepted);
    assert_eq!(sent[0].attempts, 1);
    assert_eq!(p.sent_count(&a), 1);
    // Too late to cancel; a later Send of the same draft is refused; resubmitting does nothing.
    assert_eq!(e.cancel(&a, op(5)).await, Err(SendError::TooLate));
    assert_eq!(
        e.request_send(&a, &request(6, 1, d.revision, "k4", 6), Timestamp(T0))
            .await,
        Err(SendError::DraftBusy)
    );
    assert_eq!(
        e.submit_one(&a, op(5), Timestamp(T0 + 99_000))
            .await
            .unwrap()
            .state,
        SendState::Accepted
    );
    assert_eq!(
        e.reconcile_sent(&a, op(5)).await.unwrap().state,
        SendState::SentReconciled
    );
    assert_eq!(p.sent_count(&a), 1);
    assert!(w.violations().is_empty(), "{:?}", w.violations());
}

#[tokio::test]
async fn failures_retry_before_data_and_never_after_an_ambiguous_submission() {
    let p = provider();
    let w = Watched::new(&p);
    let store = MemorySendStore::new();
    let e = SendEngine::new(&w, &store, CONFIG);
    let a = account();
    for n in 1..=4 {
        e.create_draft(&a, draft_id(n), member(MEMBER_A), &raw("m"))
            .await
            .unwrap();
        e.request_send(&a, &request(n, n, 1, &format!("k{n}"), 1), Timestamp(T0))
            .await
            .unwrap();
    }
    let due = T0 + 10_000;
    // 1: a transient failure before DATA → retry_wait with backoff, then accepted.
    p.script(
        &a,
        Op::Submit,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    let r = e.submit_one(&a, op(1), Timestamp(due)).await.unwrap();
    assert_eq!(r.state, SendState::RetryWait);
    assert_eq!(r.due_at, Timestamp(due + 1_000));
    assert_eq!(
        r.result_code.as_deref(),
        Some(ProviderErrorKind::Transient.as_str())
    );
    assert_eq!(
        e.submit_one(&a, op(1), Timestamp(due + 999))
            .await
            .unwrap()
            .state,
        SendState::RetryWait,
        "not before the backoff"
    );
    assert_eq!(
        e.submit_one(&a, op(1), Timestamp(due + 1_000))
            .await
            .unwrap()
            .state,
        SendState::Accepted
    );
    // 2: the provider's Retry-After is honoured; attempts are bounded → permanent.
    for _ in 0..3 {
        p.script(
            &a,
            Op::Submit,
            ScriptedFailure::new(ProviderErrorKind::RateLimited)
                .retry_after(Duration::from_secs(60)),
        );
    }
    let r = e.submit_one(&a, op(2), Timestamp(due)).await.unwrap();
    assert_eq!(
        (r.state, r.due_at),
        (SendState::RetryWait, Timestamp(due + 60_000))
    );
    let r = e
        .submit_one(&a, op(2), Timestamp(due + 60_000))
        .await
        .unwrap();
    assert_eq!(r.state, SendState::RetryWait);
    let r = e
        .submit_one(&a, op(2), Timestamp(due + 120_000))
        .await
        .unwrap();
    assert_eq!((r.state, r.attempts), (SendState::Permanent, 3));
    // 4: a permanent refusal fails visibly, no retry.
    p.script(
        &a,
        Op::Submit,
        // P21.06: for its size, which the user is told.
        ScriptedFailure::new(ProviderErrorKind::MessageTooLarge),
    );
    let r = e.submit_one(&a, op(4), Timestamp(due)).await.unwrap();
    assert_eq!(
        (r.state, r.result_code.as_deref()),
        (SendState::Permanent, Some("message_too_large"))
    );
    // 3: delivered but the final reply was lost → unknown_outcome, terminal, never resubmitted.
    p.script(
        &a,
        Op::Submit,
        ScriptedFailure::new(ProviderErrorKind::AmbiguousSubmission).effect(Effect::After),
    );
    let r = e.submit_one(&a, op(3), Timestamp(due)).await.unwrap();
    assert_eq!(r.state, SendState::UnknownOutcome);
    let before = *w.submits.lock().unwrap();
    assert!(
        e.submit_due(&a, Timestamp(due + 10_000_000), 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        e.submit_one(&a, op(3), Timestamp(due + 10_000_000))
            .await
            .unwrap()
            .state,
        SendState::UnknownOutcome
    );
    assert_eq!(*w.submits.lock().unwrap(), before);
    assert_eq!(e.cancel(&a, op(3)).await, Err(SendError::TooLate));
    assert_eq!(p.sent_count(&a), 2);
    assert!(w.violations().is_empty(), "{:?}", w.violations());
}

#[tokio::test]
async fn a_crash_mid_submission_ends_in_unknown_outcome_never_a_resend() {
    for crash in [Crash::BeforeProvider, Crash::AfterProvider] {
        let p = provider();
        let w = Watched::new(&p);
        let store = MemorySendStore::new();
        let e = SendEngine::new(&w, &store, CONFIG);
        let a = account();
        e.create_draft(&a, draft_id(1), member(MEMBER_A), &raw("m"))
            .await
            .unwrap();
        e.request_send(&a, &request(1, 1, 1, "k1", 1), Timestamp(T0))
            .await
            .unwrap();
        *w.crash.lock().unwrap() = Some(crash);
        assert_eq!(
            submit_or_crash(&e, op(1), T0 + 10_000).await,
            None,
            "{crash:?}"
        );
        // Still claimed: neither cancel nor another worker's due scan touches it.
        assert_eq!(e.cancel(&a, op(1)).await, Err(SendError::TooLate));
        assert!(
            e.submit_due(&a, Timestamp(T0 + 99_000), 10)
                .await
                .unwrap()
                .is_empty()
        );
        // A new worker takes the account.
        assert_eq!(e.recover(&a).await, Ok(1));
        let r = store.send(&a, op(1)).await.unwrap().unwrap();
        assert_eq!(r.state, SendState::UnknownOutcome, "{crash:?}");
        assert!(
            e.submit_due(&a, Timestamp(T0 + 999_000), 10)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            *w.submits.lock().unwrap(),
            1,
            "{crash:?}: submitted exactly once"
        );
        assert_eq!(e.recover(&a).await, Ok(0));
    }
}

/// A [`MemorySendStore`] whose account lease is lost after `transitions` more state changes: every later
/// change is [`SendStoreError::Fenced`] and changes nothing (the worker died or was taken over between two writes).
struct LeaseLostAfter<'a> {
    inner: &'a MemorySendStore,
    transitions: Mutex<usize>,
    /// Another process records the same provider copy just before (P21.16).
    rival: bool,
}

impl SendStore for LeaseLostAfter<'_> {
    fn draft(
        &self,
        account: &AccountRef,
        id: DraftId,
    ) -> impl Future<Output = std::result::Result<Option<DraftRecord>, SendStoreError>> + Send {
        self.inner.draft(account, id)
    }
    fn insert_draft(
        &self,
        record: &DraftRecord,
    ) -> impl Future<Output = std::result::Result<DraftRecord, SendStoreError>> + Send {
        self.inner.insert_draft(record)
    }
    fn draft_held(
        &self,
        account: &AccountRef,
        id: DraftId,
    ) -> impl Future<Output = std::result::Result<bool, SendStoreError>> + Send {
        self.inner.draft_held(account, id)
    }
    async fn replace_draft_key(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected: i64,
        key: &ProviderKey,
        mark: Option<&[u8; 32]>,
    ) -> std::result::Result<DraftRecord, SendStoreError> {
        if self.rival {
            self.inner
                .replace_draft_key(account, id, expected, key, None)
                .await?;
        }
        self.inner
            .replace_draft_key(account, id, expected, key, mark)
            .await
    }
    fn delete_draft(
        &self,
        account: &AccountRef,
        id: DraftId,
        expected: i64,
    ) -> impl Future<Output = std::result::Result<(), SendStoreError>> + Send {
        self.inner.delete_draft(account, id, expected)
    }
    fn insert_send(
        &self,
        account: &AccountRef,
        request: &SendRequest,
        due_at: Timestamp,
        scheduled: bool,
    ) -> impl Future<Output = std::result::Result<(SendRecord, bool), SendStoreError>> + Send {
        self.inner.insert_send(account, request, due_at, scheduled)
    }
    fn send(
        &self,
        account: &AccountRef,
        operation: OperationId,
    ) -> impl Future<Output = std::result::Result<Option<SendRecord>, SendStoreError>> + Send {
        self.inner.send(account, operation)
    }
    async fn transition(
        &self,
        account: &AccountRef,
        operation: OperationId,
        change: &SendChange,
    ) -> std::result::Result<Option<SendRecord>, SendStoreError> {
        {
            let mut left = self.transitions.lock().unwrap();
            if *left == 0 {
                return Err(SendStoreError::Fenced);
            }
            *left -= 1;
        }
        self.inner.transition(account, operation, change).await
    }
    fn due(
        &self,
        account: &AccountRef,
        now: Timestamp,
        limit: u32,
    ) -> impl Future<Output = std::result::Result<Vec<OperationId>, SendStoreError>> + Send {
        self.inner.due(account, now, limit)
    }
    fn in_state(
        &self,
        account: &AccountRef,
        state: SendState,
    ) -> impl Future<Output = std::result::Result<Vec<OperationId>, SendStoreError>> + Send {
        self.inner.in_state(account, state)
    }
}

#[tokio::test]
async fn a_postponed_send_is_never_left_where_recovery_takes_it_for_submitted() {
    // P8 unpark r3: a postponed send never reached the provider, so a lease lost (or a crash) while postponing
    // must never leave it in `submitting`, which recovery turns into `unknown_outcome`.
    for (n, start) in [(1u64, None), (2, Some(AT_SCHEDULED))] {
        let p = provider();
        let w = Watched::new(&p);
        let store = MemorySendStore::new();
        let e = SendEngine::new(&w, &store, CONFIG);
        let a = account();
        e.create_draft(&a, draft_id(n), member(MEMBER_A), &raw("m"))
            .await
            .unwrap();
        let req = request(n, n, 1, &format!("pp{n}"), 1);
        let due = match start {
            None => {
                e.request_send(&a, &req, Timestamp(T0)).await.unwrap();
                T0 + CONFIG.undo_window_ms
            }
            Some(at) => {
                e.schedule_send(&a, &req, Timestamp(at), Timestamp(T0))
                    .await
                    .unwrap();
                at
            }
        };
        // The lease is lost right after the first state change of the postponement.
        let lossy = LeaseLostAfter {
            inner: &store,
            transitions: Mutex::new(1),
            rival: false,
        };
        let dying = SendEngine::new(&w, &lossy, CONFIG);
        let transient = ProviderError::new(ProviderErrorKind::Transient);
        let _ = dying.postpone(&a, op(n), Timestamp(due), transient).await;
        let r = store.send(&a, op(n)).await.unwrap().unwrap();
        assert_ne!(r.state, SendState::Submitting, "{start:?}: {r:?}");
        // The next worker takes the account: nothing may be taken for a possibly delivered submission.
        assert_eq!(e.recover(&a).await, Ok(0), "{start:?}");
        let r = store.send(&a, op(n)).await.unwrap().unwrap();
        assert_eq!(r.state, SendState::RetryWait, "{start:?}");
        assert_eq!(r.attempts, 1);
        assert_eq!(r.due_at, Timestamp(due + CONFIG.retry_base_ms));
        assert_eq!(r.result_code.as_deref(), Some("transient"));
        // Postponed until the attempts run out, then permanent; never submitted, never `unknown_outcome`.
        let r = e.postpone(&a, op(n), r.due_at, transient).await.unwrap();
        assert_eq!((r.state, r.attempts), (SendState::RetryWait, 2));
        let r = e.postpone(&a, op(n), r.due_at, transient).await.unwrap();
        assert_eq!((r.state, r.attempts), (SendState::Permanent, 3));
        assert_eq!(*w.submits.lock().unwrap(), 0);
        assert_eq!(e.recover(&a).await, Ok(0));
    }
}

/// SplitMix64 (deterministic; the failing seed is in the panic message).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

const FAILURE_KINDS: [ProviderErrorKind; 6] = [
    ProviderErrorKind::Transient,
    ProviderErrorKind::RateLimited,
    ProviderErrorKind::Unauthorized,
    ProviderErrorKind::Permanent,
    ProviderErrorKind::NotFound,
    ProviderErrorKind::PermissionDenied,
];

/// The one provider error a submission reports instead of recording it (P20.13).
fn sign_in_refused(e: SendError) -> bool {
    matches!(e, SendError::Provider(p) if p.sign_in_refused())
}

/// P20.13 (ADR-0033): a refused mailbox sign-in is no failed attempt; a refusal by the submission server alone is one.
#[tokio::test]
async fn a_refused_mailbox_sign_in_charges_no_attempt() {
    let p = provider();
    let w = Watched::new(&p);
    let store = MemorySendStore::new();
    let e = SendEngine::new(&w, &store, CONFIG);
    let a = account();
    for n in 1..=2 {
        e.create_draft(&a, draft_id(n), member(MEMBER_A), &raw("m"))
            .await
            .unwrap();
    }
    e.request_send(&a, &request(1, 1, 1, "k1", 1), Timestamp(T0))
        .await
        .unwrap();
    let at = Timestamp(T0 + 60_000);
    e.schedule_send(&a, &request(2, 2, 1, "k2", 2), at, Timestamp(T0))
        .await
        .unwrap();
    let refused = ScriptedFailure::new(ProviderErrorKind::Unauthorized);

    // More often than a send has attempts.
    for _ in 0..5 {
        p.script(&a, Op::Submit, refused);
        let r = e.submit_one(&a, op(1), at).await;
        assert!(sign_in_refused(r.unwrap_err()));
        let s = store.send(&a, op(1)).await.unwrap().unwrap();
        assert_eq!((s.state, s.attempts), (SendState::RetryWait, 0));
        assert!(s.due_at <= at, "due at once with the new credential");
    }
    // A scheduled send meets it when its draft is checked: nothing is submitted, and it stays scheduled.
    let submits = *w.submits.lock().unwrap();
    p.script(&a, Op::Fetch, refused);
    let r = e.submit_one(&a, op(2), at).await;
    assert!(sign_in_refused(r.unwrap_err()));
    assert_eq!(*w.submits.lock().unwrap(), submits);
    let s = store.send(&a, op(2)).await.unwrap().unwrap();
    assert_eq!((s.state, s.attempts), (SendState::Scheduled, 0));

    p.script(&a, Op::Submit, refused.from_submission());
    let s = e.submit_one(&a, op(1), at).await.unwrap();
    assert_eq!((s.state, s.attempts), (SendState::RetryWait, 1));
    assert_eq!(
        e.submit_one(&a, op(2), at).await.unwrap().state,
        SendState::Accepted
    );
}

/// Property: no automatic duplicate send, whatever the interleaving.
#[tokio::test]
async fn property_no_automatic_duplicate_send() {
    for case in 0..400u64 {
        let seed = 0x5e4d_0000 ^ case.wrapping_mul(0x1000_0001);
        let mut rng = Rng(seed);
        let p = provider();
        let w = Watched::new(&p);
        let store = MemorySendStore::new();
        let e = SendEngine::new(&w, &store, CONFIG);
        let a = account();
        let drafts = 1 + rng.below(3);
        let mut revision: BTreeMap<u64, i64> = BTreeMap::new();
        for d in 1..=drafts {
            e.create_draft(&a, draft_id(d), member(MEMBER_A), &raw("m"))
                .await
                .unwrap();
            revision.insert(d, 1);
        }
        let mut now = T0;
        let mut next_op = 1u64;
        let mut ops: Vec<u64> = Vec::new();
        for _step in 0..40 {
            now += i64::try_from(rng.below(4_000)).unwrap();
            match rng.below(10) {
                0 => {
                    // Edit (sometimes from a stale revision).
                    let d = 1 + rng.below(drafts);
                    let rev = revision[&d] - i64::try_from(rng.below(2)).unwrap();
                    if let Ok(r) = e.update_draft(&a, draft_id(d), rev, &raw("e")).await {
                        revision.insert(d, r.revision);
                    }
                }
                1 | 2 => {
                    // Send (new key), or a replay / payload change of an earlier key.
                    let d = 1 + rng.below(drafts);
                    let (n, key, dg) = if !ops.is_empty() && rng.below(3) == 0 {
                        let o = ops[rng.below(ops.len() as u64) as usize];
                        (
                            next_op,
                            format!("k{o}"),
                            u8::try_from(o % 2 + rng.below(2)).unwrap(),
                        )
                    } else {
                        (
                            next_op,
                            format!("k{next_op}"),
                            u8::try_from(next_op % 2).unwrap(),
                        )
                    };
                    let req = request(n, d, revision[&d], &key, dg);
                    if let Ok(r) = e.request_send(&a, &req, Timestamp(now)).await
                        && r.operation == op(n)
                    {
                        ops.push(n);
                    }
                    next_op += 1;
                }
                3 => {
                    if !ops.is_empty() {
                        let o = ops[rng.below(ops.len() as u64) as usize];
                        let _ = e.cancel(&a, op(o)).await;
                    }
                }
                4 => {
                    let f = if rng.below(3) == 0 {
                        ScriptedFailure::new(ProviderErrorKind::AmbiguousSubmission)
                            .effect(Effect::After)
                    } else {
                        ScriptedFailure::new(FAILURE_KINDS[rng.below(6) as usize])
                    };
                    p.script(&a, Op::Submit, f);
                }
                5 => {
                    // A crash during the next submission of a due send, then a restart.
                    let due = store_due(&store, &a, now).await;
                    if let Some(o) = due {
                        *w.crash.lock().unwrap() = Some(if rng.below(2) == 0 {
                            Crash::BeforeProvider
                        } else {
                            Crash::AfterProvider
                        });
                        let _ = submit_or_crash(&e, o, now).await;
                        *w.crash.lock().unwrap() = None;
                        e.recover(&a).await.unwrap();
                    }
                }
                6 => {
                    if !ops.is_empty() {
                        let o = ops[rng.below(ops.len() as u64) as usize];
                        let _ = e.reconcile_sent(&a, op(o)).await;
                    }
                }
                _ => {
                    // The worker's due scan, sometimes twice in a row, sometimes for one op out of turn.
                    if rng.below(4) == 0 && !ops.is_empty() {
                        let o = ops[rng.below(ops.len() as u64) as usize];
                        let r = e.submit_one(&a, op(o), Timestamp(now)).await;
                        assert!(r.is_ok() || r.is_err_and(sign_in_refused));
                    } else {
                        let r = e.submit_due(&a, Timestamp(now), 10).await;
                        assert!(r.is_ok() || r.is_err_and(sign_in_refused));
                    }
                }
            }
        }
        let ctx = format!("seed {seed:#x} (case {case})");
        assert_eq!(w.violations(), Vec::<String>::new(), "{ctx}");
        let delivered = w.delivered();
        let sends = store.sends(&a);
        let mut per_draft: BTreeMap<DraftId, usize> = BTreeMap::new();
        for s in &sends {
            if delivered.contains(&s.operation) {
                *per_draft.entry(s.draft).or_default() += 1;
                assert!(
                    matches!(
                        s.state,
                        SendState::Accepted | SendState::SentReconciled | SendState::UnknownOutcome
                    ),
                    "{ctx}: possibly delivered send reported as {:?}",
                    s.state
                );
            }
        }
        assert!(
            per_draft.values().all(|n| *n <= 1),
            "{ctx}: a draft was delivered by two sends: {per_draft:?}"
        );
        assert!(
            p.sent_count(&a) as usize <= sends.len(),
            "{ctx}: more provider acceptances than send operations"
        );
    }
}

async fn store_due(store: &MemorySendStore, a: &AccountRef, now: i64) -> Option<OperationId> {
    store
        .due(a, Timestamp(now), 1)
        .await
        .unwrap()
        .into_iter()
        .next()
}

// ---------------------------------------------------------------- PostgreSQL

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = String::new();
    for (o, a, m, n) in [(ORG_A, ACCT_A, MEMBER_A, 1), (ORG_B, ACCT_B, MEMBER_B, 2)] {
        sql += &format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');
             INSERT INTO users (id, identity_issuer, identity_subject, locale)
             VALUES ('01900000-0000-7000-8000-00000000{n:04}', 'https://id.example.test', 'u{n}', 'en');
             INSERT INTO memberships (id, organization_id, user_id, role, status)
             VALUES ('{m}', '{o}', '01900000-0000-7000-8000-00000000{n:04}', 'owner', 'active');
             INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                 external_identity_hash, identity_key_version, email_enc, connection_state)
             VALUES ('{a}', '{o}', 'personal', 'fastmail', 'imap', decode(lpad(to_hex({n}), 64, '0'), 'hex'), 1,
                     decode('01' || repeat('ab', 48), 'hex'), 'connected');
             -- An agent replaying events (`events:read`): without a reader no webhook event is written (P14.22).
             INSERT INTO agent_grants (id, organization_id, grant_scope, membership_id, principal_id, scopes)
             VALUES ('01900000-0000-7000-8000-0000000f{n:04}', '{o}', 'user', '{m}', 'replay-agent', '{{events:read}}');"
        );
    }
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
async fn postgres_send_store_dedupes_claims_once_and_keeps_no_content() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let store = PgSendStore::new(pool.clone());
    let p = provider();
    let w = Watched::new(&p);
    let e = SendEngine::new(&w, &store, CONFIG);
    let a = account();

    // Drafts: create, edit, stale edit.
    let d = e
        .create_draft(&a, draft_id(1), member(MEMBER_A), &raw("v1"))
        .await
        .expect("create");
    let d = e
        .update_draft(&a, draft_id(1), d.revision, &raw("v2"))
        .await
        .expect("edit");
    assert_eq!(d.revision, 2);
    assert_eq!(store.draft(&a, draft_id(1)).await.unwrap(), Some(d.clone()));
    assert_eq!(
        e.update_draft(&a, draft_id(1), 1, &raw("stale")).await,
        Err(SendError::Conflict)
    );
    assert_eq!(p.draft_count(&a), 1);
    // A draft for a membership of another tenant is refused by the composite foreign key.
    assert_eq!(
        e.create_draft(&a, draft_id(2), member(MEMBER_B), &raw("x"))
            .await,
        Err(SendError::NotFound)
    );

    // Send: replay, conflict, stale revision, busy draft.
    assert_eq!(
        e.request_send(&a, &request(1, 1, 1, "k1", 1), Timestamp(T0))
            .await,
        Err(SendError::Conflict),
        "a Send of a revision the draft no longer has"
    );
    let s = e
        .request_send(&a, &request(1, 1, 2, "k1", 1), Timestamp(T0))
        .await
        .expect("send");
    assert_eq!(
        (s.state, s.due_at, s.draft_key.clone()),
        (
            SendState::PendingUndo,
            Timestamp(T0 + 10_000),
            d.key.clone()
        )
    );
    assert_eq!(
        e.request_send(&a, &request(2, 1, 2, "k1", 1), Timestamp(T0 + 3))
            .await,
        Ok(s.clone())
    );
    assert_eq!(
        e.request_send(&a, &request(3, 1, 2, "k1", 9), Timestamp(T0))
            .await,
        Err(SendError::Conflict)
    );
    assert_eq!(
        e.request_send(&a, &request(4, 1, 2, "k2", 1), Timestamp(T0))
            .await,
        Err(SendError::DraftBusy)
    );
    assert_eq!(
        e.update_draft(&a, draft_id(1), 2, &raw("busy")).await,
        Err(SendError::DraftBusy)
    );
    // The database refuses a second live send of the draft even without the engine.
    let direct = sqlx::query(
        "INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, action,
             requested_by_membership_id, draft_id, provider_ref, send_state)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'direct', decode(repeat('aa', 32), 'hex'), 'send', $4::uuid, $5::uuid,
                 'imap:x', 'pending_undo')",
    )
    .bind(op(77).to_string())
    .bind(ORG_A)
    .bind(ACCT_A)
    .bind(MEMBER_A)
    .bind(draft_id(1).to_string())
    .execute(&db)
    .await;
    assert!(direct.is_err(), "one live send per draft (unique index)");

    // Two workers claim the same due send at once: exactly one submits.
    let store2 = PgSendStore::new(pool.clone());
    let e2 = SendEngine::new(&w, &store2, CONFIG);
    let due = Timestamp(T0 + 10_000);
    let (r1, r2) = tokio::join!(e.submit_one(&a, op(1), due), e2.submit_one(&a, op(1), due));
    let (r1, r2) = (r1.unwrap(), r2.unwrap());
    // The losing claim returns a snapshot: the winner may still be submitting at that moment.
    for r in [&r1, &r2] {
        assert!(
            matches!(r.state, SendState::Accepted | SendState::Submitting),
            "{r:?}"
        );
    }
    assert!(
        r1.state == SendState::Accepted || r2.state == SendState::Accepted,
        "the winner reports its accept"
    );
    assert_eq!(
        store.send(&a, op(1)).await.unwrap().unwrap().state,
        SendState::Accepted
    );
    assert_eq!(*w.submits.lock().unwrap(), 1, "one claim wins");
    assert_eq!(p.sent_count(&a), 1);
    assert_eq!(e.cancel(&a, op(1)).await, Err(SendError::TooLate));
    let state: String =
        sqlx::query_scalar("SELECT state FROM operation_dedupe WHERE id = $1::uuid")
            .bind(op(1).to_string())
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(state, "applied");

    // Crash + recovery against the database: unknown_outcome, never resubmitted.
    e.create_draft(&a, draft_id(3), member(MEMBER_A), &raw("m3"))
        .await
        .unwrap();
    e.request_send(&a, &request(5, 3, 1, "k5", 5), Timestamp(T0))
        .await
        .unwrap();
    *w.crash.lock().unwrap() = Some(Crash::AfterProvider);
    assert_eq!(submit_or_crash(&e, op(5), T0 + 10_000).await, None);
    assert_eq!(e.recover(&a).await, Ok(1));
    assert_eq!(
        store.send(&a, op(5)).await.unwrap().unwrap().state,
        SendState::UnknownOutcome
    );
    assert!(
        e.submit_due(&a, Timestamp(T0 + 999_999), 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(*w.submits.lock().unwrap(), 2);

    // Undo + retry against the database.
    e.create_draft(&a, draft_id(4), member(MEMBER_A), &raw("m4"))
        .await
        .unwrap();
    e.request_send(&a, &request(6, 4, 1, "k6", 6), Timestamp(T0))
        .await
        .unwrap();
    assert_eq!(
        e.cancel(&a, op(6)).await.unwrap().state,
        SendState::Cancelled
    );
    let s7 = e
        .request_send(&a, &request(7, 4, 1, "k7", 7), Timestamp(T0))
        .await
        .unwrap();
    assert_eq!(
        s7.state,
        SendState::PendingUndo,
        "a cancelled send frees the draft"
    );
    p.script(
        &a,
        Op::Submit,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    let r = e.submit_due(&a, due, 10).await.unwrap();
    assert_eq!(r.len(), 1);
    assert_eq!(
        (r[0].state, r[0].due_at, r[0].attempts),
        (SendState::RetryWait, Timestamp(T0 + 11_000), 1)
    );
    assert!(
        e.submit_due(&a, Timestamp(T0 + 10_999), 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        e.submit_due(&a, Timestamp(T0 + 11_000), 10).await.unwrap()[0].state,
        SendState::Accepted
    );

    // P14.13 webhook outbox: provider acceptance is `message.sent` (once, although two workers raced for op 1), an
    // unknown outcome is `message.submission_failed` with a code; a cancel, a retry wait or a pending send is no
    // event. Every event names the account and carries IDs and codes only.
    type Hook = (
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let hooks: Vec<Hook> = sqlx::query_as(
        "SELECT event_type, mailbox_account_id::text, data->>'operation_id', data->>'draft_id', data->>'error_code'
           FROM webhook_events ORDER BY sequence",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    let ids = |o: u64, d: u64| (Some(op(o).to_string()), Some(draft_id(d).to_string()));
    let shape: Vec<(&str, Option<String>, Option<String>)> = hooks
        .iter()
        .map(|(t, _, o, d, _)| (t.as_str(), o.clone(), d.clone()))
        .collect();
    assert_eq!(
        shape,
        vec![
            ("message.sent", ids(1, 1).0, ids(1, 1).1),
            ("message.submission_failed", ids(5, 3).0, ids(5, 3).1),
            ("message.sent", ids(7, 4).0, ids(7, 4).1),
        ]
    );
    assert!(hooks.iter().all(|h| h.1.as_deref() == Some(ACCT_A)));
    let code = hooks[1].4.clone().expect("error_code");
    assert!(domain::log::is_code(&code), "{code}");
    assert!(hooks[0].4.is_none() && hooks[2].4.is_none());

    // Another organization sees nothing (I-09): neither through the store nor through RLS.
    let other = AccountRef::new(org(ORG_B), acct(ACCT_A));
    assert_eq!(store.draft(&other, draft_id(1)).await, Ok(None));
    assert_eq!(store.send(&other, op(1)).await, Ok(None));
    let mut tx = tenancy_tx(&pool, ORG_B).await;
    let seen: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM provider_drafts) + (SELECT count(*) FROM operation_dedupe)",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(seen, 0);
    let forged = sqlx::query(
        "INSERT INTO provider_drafts (id, organization_id, mailbox_account_id, created_by_membership_id, provider_key)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'imap:x')",
    )
    .bind(draft_id(50).to_string())
    .bind(ORG_A)
    .bind(ACCT_A)
    .bind(MEMBER_A)
    .execute(&mut *tx)
    .await;
    assert!(forged.is_err(), "RLS refuses a row of another tenant");
    drop(tx);

    // No draft content reached the database (I-06).
    assert_eq!(
        harness::canary_hits(&db, &[CANARY, "çğış"])
            .await
            .expect("canary"),
        Vec::<String>::new()
    );
    assert!(w.violations().is_empty(), "{:?}", w.violations());
}

async fn tenancy_tx(
    pool: &PgPool,
    organization: &str,
) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(organization)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

/// Takes the draft row lock in its own transaction. Called before the concurrent requests start, so they can only
/// queue behind it (a lock taken after them could lose the race under load and see no waiters).
async fn lock_draft(db: &PgPool, draft: DraftId) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut holder = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM provider_drafts WHERE id = $1::uuid FOR UPDATE")
        .bind(draft.to_string())
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    holder
}

/// Keeps the held draft lock until `waiters` requests wait on it, then releases it.
async fn release_after_waiters(
    db: &PgPool,
    holder: sqlx::Transaction<'static, sqlx::Postgres>,
    waiters: i64,
) {
    let mut waiting = 0;
    for _ in 0..3000 {
        waiting = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM provider_drafts%FOR UPDATE%'",
        )
        .fetch_one(db)
        .await
        .unwrap();
        if waiting >= waiters {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(waiting, waiters, "both requests wait on the draft lock");
    holder.commit().await.unwrap();
}

/// P8.17 acceptance: two concurrent retries of one Send (same idempotency key) that both miss the key lookup and
/// queue on the draft lock: the same payload replays the first's send (never `DraftBusy`), another payload is a
/// conflict (409, the dedupe rule), and exactly one send row exists.
#[tokio::test]
async fn postgres_concurrent_send_retries_replay_through_the_draft_lock() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let (s1, s2) = (
        PgSendStore::new(pool.clone()),
        PgSendStore::new(pool.clone()),
    );
    let p = provider();
    let (e1, e2) = (
        SendEngine::new(&p, &s1, CONFIG),
        SendEngine::new(&p, &s2, CONFIG),
    );
    let a = account();

    for (n, other_digest) in [(1u64, false), (2, false), (3, true)] {
        e1.create_draft(&a, draft_id(n), member(MEMBER_A), &raw("c"))
            .await
            .expect("create");
        let key = format!("retry-{n}");
        let first = request(10 * n, n, 1, &key, 1);
        let retry = request(10 * n + 1, n, 1, &key, if other_digest { 2 } else { 1 });
        let holder = lock_draft(&db, draft_id(n)).await;
        let (r1, r2, ()) = tokio::join!(
            e1.request_send(&a, &first, Timestamp(T0)),
            e2.request_send(&a, &retry, Timestamp(T0)),
            release_after_waiters(&db, holder, 2),
        );
        let rows: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM operation_dedupe WHERE action = 'send' AND draft_id = $1::uuid",
        )
        .bind(draft_id(n).to_string())
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(rows, 1, "one send row for the key");
        if other_digest {
            let mut r = [
                r1.clone().map(|s| s.operation),
                r2.clone().map(|s| s.operation),
            ];
            r.sort_by_key(|x| x.is_err());
            assert!(
                matches!(r, [Ok(_), Err(SendError::Conflict)]),
                "same key + other payload is a conflict: {r1:?} {r2:?}"
            );
        } else {
            let (r1, r2) = (
                r1.expect("first"),
                r2.expect("retry replays, not DraftBusy"),
            );
            assert_eq!(r1, r2, "both return the one recorded send");
            assert_eq!(r1.state, SendState::PendingUndo);
            assert!([op(10 * n), op(10 * n + 1)].contains(&r1.operation));
        }
    }
}

/// P21.16: two processes save the same draft at once. Both pass the revision check and both write a copy; the one that
/// loses is a conflict and its copy goes to Trash, so Drafts holds the recorded copy only.
#[tokio::test]
async fn postgres_concurrent_saves_leave_one_copy_in_drafts() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let (s1, s2) = (
        PgSendStore::new(pool.clone()),
        PgSendStore::new(pool.clone()),
    );
    let p = provider();
    let (e1, e2) = (
        SendEngine::new(&p, &s1, CONFIG),
        SendEngine::new(&p, &s2, CONFIG),
    );
    let a = account();
    e1.create_draft(&a, draft_id(1), member(MEMBER_A), &raw("v1"))
        .await
        .expect("create");
    let holder = lock_draft(&db, draft_id(1)).await;
    let (v2, v3) = (raw("v2"), raw("v3"));
    let (r1, r2, ()) = tokio::join!(
        e1.update_draft(&a, draft_id(1), 1, &v2),
        e2.update_draft(&a, draft_id(1), 1, &v3),
        release_after_waiters(&db, holder, 2),
    );
    let mut r = [r1, r2];
    r.sort_by_key(|x| x.is_err());
    let [Ok(won), Err(SendError::Conflict)] = r else {
        panic!("one save wins, the other is a conflict: {r:?}");
    };
    assert_eq!(p.draft_count(&a), 1, "no second copy in Drafts");
    assert_eq!(p.trash_count(&a), 1, "the refused text is not destroyed");
    let copy = ProviderRef::new(a, won.key.clone());
    p.fetch_message(&copy, FetchFields::Full)
        .await
        .expect("the recorded copy is there");
    assert_eq!(s1.draft(&a, draft_id(1)).await, Ok(Some(won)));
}

/// P21.16: a server without UIDPLUS can name one copy to both saves. The save refused by the store then keeps its hands
/// off the copy the record points at.
#[tokio::test]
async fn a_refused_save_never_removes_the_recorded_copy() {
    let p = provider();
    let store = MemorySendStore::new();
    let a = account();
    SendEngine::new(&p, &store, CONFIG)
        .create_draft(&a, draft_id(1), member(MEMBER_A), &raw("v1"))
        .await
        .expect("create");
    let shared = LeaseLostAfter {
        inner: &store,
        transitions: Mutex::new(0),
        rival: true,
    };
    let r = SendEngine::new(&p, &shared, CONFIG)
        .update_draft(&a, draft_id(1), 1, &raw("v2"))
        .await;
    assert_eq!(r, Err(SendError::Conflict));
    assert_eq!((p.draft_count(&a), p.trash_count(&a)), (1, 0));
}
