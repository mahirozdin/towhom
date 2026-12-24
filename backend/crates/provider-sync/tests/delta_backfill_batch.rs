// SPDX-License-Identifier: AGPL-3.0-only
//! Delta pipeline, staged backfill and per-mailbox batch (P8.07; blueprint §3.4, §8.2, §8.3;
//! `.claude/rules/sync-send.md`), over the fake provider and the in-memory store.
//!
//! Expected behaviour comes from the blueprint, not from the implementation's output:
//!
//! * hints are coalesced per account: one run at a time, any number of hints during it → one follow-up;
//! * reconciliation is due periodically and on reconnect; a delta run stops when the provider has nothing
//!   more waiting or the page budget is spent; a reconciliation converges to the provider's state and
//!   drops only rows the provider lost;
//! * backfill runs recent → starred/flagged → user-selected history → full archive (opt-in), newest first,
//!   never fetching a message twice; pause, resume, cancel and progress work; a provider failure resumes at
//!   the item that failed; a vanished message is skipped;
//! * a batch is split per mailbox within the provider limit, keeps per-account order, and reports partial
//!   success: a rate limit defers the rest of that account only, a missing message fails that item only;
//! * stored provider keys round-trip and refuse anything else.

use std::future::Future;
use std::num::NonZeroU32;
use std::pin::pin;
use std::sync::Mutex;
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use domain::capability::Capabilities;
use domain::error::ProviderErrorKind;
use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{ImapKey, JmapKey, OpaqueId, ProviderKey};
use provider_core::fake::{FakeAccount, FakeProvider, Op, ScriptedFailure};
use provider_core::{
    AccountRef, ChangePage, CommandOutcome, DraftMessage, FetchFields, MessagePayload,
    OpaqueCursor, ProviderAction, ProviderAdapter, ProviderCommand, ProviderDraftRef,
    ProviderError, ProviderQuery, ProviderRef, RemoteMessage, Result, SearchPage, SnapshotPage,
    SubmissionOutcome, ThreadHeaders,
};
use provider_sync::backfill::{
    Backfill, BackfillPlan, BackfillStage, BackfillState, BackfillStatus,
};
use provider_sync::batch::{ItemOutcome, run_batch, split_per_mailbox};
use provider_sync::key::{key_text, parse_key};
use provider_sync::memory::{EventKind, MemoryStore};
use provider_sync::pipeline::{HintGate, ReconcilePolicy, sync_until_caught_up};
use provider_sync::{BodySink, InitialSync, NoBodies, SyncConfig, SyncError};

const ORG: &str = "01900000-0000-7000-8000-0000000000a0";
const ACCT_1: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_2: &str = "01900000-0000-7000-8000-0000000000a2";
const INBOX: &str = "01900000-0000-7000-8000-00000000f001";
const TRASH: &str = "01900000-0000-7000-8000-00000000f003";
const DAY: i64 = 86_400_000;
/// 2026-12-09T08:00:00Z.
const NOW: i64 = 1_796_803_200_000;

fn run<F: Future>(f: F) -> F::Output {
    let mut f = pin!(f);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(v) = f.as_mut().poll(&mut cx) {
            return v;
        }
    }
}

fn org() -> OrganizationId {
    ORG.parse().expect("org")
}
fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}
fn folder(s: &str) -> FolderId {
    s.parse().expect("folder")
}
fn account(s: &str) -> AccountRef {
    AccountRef::new(org(), acct(s))
}
fn key(a: &str, n: u32) -> ProviderKey {
    ProviderKey::Jmap(JmapKey {
        account: acct(a),
        email_id: OpaqueId::new(format!("e{n:03}")).expect("id"),
    })
}

/// Message `n` of account `a`, received `age_days` ago, flagged or not.
fn msg(a: &str, n: u32, age_days: i64, flagged: bool) -> RemoteMessage {
    RemoteMessage {
        key: key(a, n),
        thread: None,
        locations: vec![folder(INBOX)],
        flags: MessageFlags {
            flagged,
            ..MessageFlags::default()
        },
        received_at: Timestamp(NOW - age_days * DAY),
        size: 100,
        headers: ThreadHeaders::default(),
    }
}

fn provider(page: usize) -> FakeProvider {
    let p = FakeProvider::new(page);
    for a in [ACCT_1, ACCT_2] {
        p.add_account(FakeAccount::new(
            org(),
            acct(a),
            Capabilities::default(),
            folder(INBOX),
            folder(TRASH),
        ));
    }
    p
}

fn raw(n: u32) -> Vec<u8> {
    format!("Subject: {n}\r\n\r\nbody {n}\r\n").into_bytes()
}

#[derive(Default)]
struct Sink(Mutex<Vec<ProviderKey>>);
impl BodySink for Sink {
    fn accept(&self, message: &ProviderRef, _: MessagePayload) {
        self.0.lock().unwrap().push(message.key().clone());
    }
}

fn sorted(mut v: Vec<RemoteMessage>) -> Vec<RemoteMessage> {
    v.sort_by(|a, b| a.key.cmp(&b.key));
    v
}

#[test]
fn hints_coalesce_per_account() {
    let gate = HintGate::new();
    assert!(gate.hint(), "first hint starts a run");
    assert!(gate.running());
    for _ in 0..5 {
        assert!(!gate.hint(), "hints during a run do not start another");
    }
    assert!(gate.finished(), "exactly one follow-up run");
    assert!(gate.running());
    assert!(!gate.finished(), "no hint during the follow-up: idle");
    assert!(!gate.running());
    assert!(gate.hint(), "a later hint starts a new run");
}

#[test]
fn reconciliation_is_due_periodically_and_on_reconnect() {
    let p = ReconcilePolicy::every(15 * 60_000);
    assert!(p.due(None, NOW, false), "never reconciled");
    assert!(!p.due(Some(NOW - 60_000), NOW, false));
    assert!(p.due(Some(NOW - 15 * 60_000), NOW, false), "period reached");
    assert!(p.due(Some(NOW - 60_000), NOW, true), "reconnect");
    assert!(
        p.due(Some(NOW + 60_000), NOW, false),
        "clock went backwards"
    );
    assert!(
        !ReconcilePolicy::every(0).due(Some(NOW - 500), NOW, false),
        "floor of one second"
    );
}

#[test]
fn delta_runs_stop_at_catch_up_or_budget_and_reconcile_converges() {
    let p = provider(3);
    let a = account(ACCT_1);
    for n in 1..=10 {
        p.deliver(&a, msg(ACCT_1, n, i64::from(20 - n), false), raw(n));
    }
    let store = MemoryStore::new();
    let mut engine = run(InitialSync::resume(
        &p,
        &store,
        &NoBodies,
        a,
        SyncConfig::default(),
    ))
    .expect("resume");
    // Budget of 2 pages: not caught up yet (4 snapshot pages of 3).
    let r = run(sync_until_caught_up(&mut engine, 2)).expect("run");
    assert_eq!((r.pages, r.caught_up), (2, false));
    let r = run(sync_until_caught_up(&mut engine, 64)).expect("run");
    assert!(r.caught_up);
    assert_eq!(store.messages(&a).len(), 10);

    // Delta: new mail, a change, an expunge — one run, events per real change only.
    p.deliver(&a, msg(ACCT_1, 11, 0, false), raw(11));
    p.deliver(&a, msg(ACCT_1, 4, 16, true), raw(4));
    p.vanish(&a, &key(ACCT_1, 2));
    let before = store.events(&a).len();
    let r = run(sync_until_caught_up(&mut engine, 64)).expect("delta");
    assert!(r.caught_up);
    assert_eq!(
        (r.applied.created, r.applied.updated, r.applied.removed),
        (1, 1, 1)
    );
    let kinds: Vec<EventKind> = store.events(&a)[before..].iter().map(|e| e.kind).collect();
    assert_eq!(
        kinds,
        vec![EventKind::Created, EventKind::Updated, EventKind::Removed]
    );

    // Reconciliation: a controlled snapshot as the next generation; equal to the provider afterwards, and
    // only the rows the provider no longer has are removed.
    p.vanish(&a, &key(ACCT_1, 7));
    assert!(engine.reconcile());
    assert!(!engine.reconcile(), "already snapshotting");
    let before = store.events(&a).len();
    let r = run(sync_until_caught_up(&mut engine, 64)).expect("reconcile");
    assert!(r.caught_up);
    assert_eq!(engine.checkpoint().generation, 2);
    let mut expected: Vec<RemoteMessage> = (1..=10)
        .filter(|n| ![2, 7].contains(n))
        .map(|n| msg(ACCT_1, n, i64::from(20 - n), n == 4))
        .collect();
    expected.push(msg(ACCT_1, 11, 0, false));
    assert_eq!(store.messages(&a), sorted(expected));
    let new: Vec<_> = store.events(&a)[before..]
        .iter()
        .map(|e| (e.kind, e.key.clone()))
        .collect();
    assert_eq!(new, vec![(EventKind::Removed, key(ACCT_1, 7))]);

    // A refused cursor (UIDVALIDITY change / cannotCalculateChanges) takes the same scoped path.
    p.invalidate_cursors(&a);
    let r = run(sync_until_caught_up(&mut engine, 64)).expect("resync");
    assert!(r.restarted && r.caught_up);
    assert_eq!(engine.checkpoint().generation, 3);
    assert_eq!(store.messages(&a).len(), 9);
}

/// 12 messages: ages 0..=11 days; flagged: 3 and 9 days old.
fn backfill_fixture() -> (FakeProvider, MemoryStore) {
    let p = provider(50);
    let a = account(ACCT_1);
    for n in 0..12u32 {
        let age = i64::from(n);
        p.deliver(&a, msg(ACCT_1, n, age, n == 3 || n == 9), raw(n));
    }
    let store = MemoryStore::new();
    let mut engine = run(InitialSync::resume(
        &p,
        &store,
        &NoBodies,
        a,
        SyncConfig::default(),
    ))
    .expect("resume");
    assert!(
        run(sync_until_caught_up(&mut engine, 64))
            .expect("sync")
            .caught_up
    );
    (p, store)
}

fn plan() -> BackfillPlan {
    BackfillPlan {
        recent_since: Timestamp(NOW - 2 * DAY),
        history_since: Some(Timestamp(NOW - 6 * DAY)),
        full_archive: true,
        batch: 2,
    }
}

#[test]
fn backfill_runs_staged_newest_first_without_repeats() {
    let (p, store) = backfill_fixture();
    let sink = Sink::default();
    let a = account(ACCT_1);
    let mut bf = Backfill::new(&p, &store, &sink, a, plan(), BackfillState::start());
    let first = run(bf.progress()).expect("progress");
    assert_eq!(
        (first.stage, first.stage_total, first.stages_total),
        (Some(BackfillStage::Recent), 3, 4)
    );
    let mut stages = Vec::new();
    while bf.state().status == BackfillStatus::Running {
        let before = run(bf.progress()).expect("progress").stage;
        let step = run(bf.step()).expect("step");
        if step.stage_finished {
            stages.push(before.expect("stage"));
        }
    }
    assert_eq!(
        stages,
        vec![
            BackfillStage::Recent,
            BackfillStage::Flagged,
            BackfillStage::History,
            BackfillStage::Full
        ]
    );
    let order: Vec<ProviderKey> = sink.0.lock().unwrap().clone();
    // recent: 0,1,2 · flagged (older): 3,9 · history [6d, 2d) not flagged: 4,5,6 · full: 7,8,10,11.
    let expected: Vec<ProviderKey> = [0, 1, 2, 3, 9, 4, 5, 6, 7, 8, 10, 11]
        .iter()
        .map(|n| key(ACCT_1, *n))
        .collect();
    assert_eq!(order, expected);
    assert_eq!(bf.state().fetched, 12);
    let done = run(bf.progress()).expect("progress");
    assert_eq!(
        (done.stage, done.stages_done, done.status),
        (None, 4, BackfillStatus::Done)
    );

    // Without history and full archive only recent + flagged run.
    let sink = Sink::default();
    let mut bf = Backfill::new(
        &p,
        &store,
        &sink,
        a,
        BackfillPlan::new(Timestamp(NOW - 2 * DAY)),
        BackfillState::start(),
    );
    while bf.state().status == BackfillStatus::Running {
        run(bf.step()).expect("step");
    }
    assert_eq!(sink.0.lock().unwrap().len(), 5);
}

#[test]
fn a_backfill_whose_sink_wants_no_bodies_is_done_at_once_without_a_provider_call() {
    let (p, store) = backfill_fixture();
    let a = account(ACCT_1);
    // Any fetch would fail the step.
    p.script(
        &a,
        Op::Fetch,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    let mut bf = Backfill::new(&p, &store, &NoBodies, a, plan(), BackfillState::start());
    let step = run(bf.step()).expect("no provider call");
    assert_eq!((step.fetched, step.skipped), (0, 0));
    assert_eq!(bf.state().status, BackfillStatus::Done);
    assert_eq!((bf.state().fetched, bf.state().skipped), (0, 0));
    let done = run(bf.progress()).expect("progress");
    assert_eq!((done.stages_done, done.stage), (4, None));

    // A paused or cancelled one stays as the user left it.
    let mut bf = Backfill::new(&p, &store, &NoBodies, a, plan(), BackfillState::start());
    bf.pause();
    run(bf.step()).expect("paused");
    assert_eq!(bf.state().status, BackfillStatus::Paused);
    bf.cancel();
    run(bf.step()).expect("cancelled");
    assert_eq!(bf.state().status, BackfillStatus::Cancelled);
}

#[test]
fn backfill_pause_resume_cancel_and_failures() {
    let (p, store) = backfill_fixture();
    let a = account(ACCT_1);
    let sink = Sink::default();
    let mut bf = Backfill::new(&p, &store, &sink, a, plan(), BackfillState::start());
    run(bf.step()).expect("step");
    assert_eq!(sink.0.lock().unwrap().len(), 2);
    let progress = run(bf.progress()).expect("progress");
    assert_eq!((progress.stage_done, progress.stage_total), (2, 3));

    bf.pause();
    for _ in 0..3 {
        assert_eq!(run(bf.step()).expect("paused").fetched, 0);
    }
    assert_eq!(
        run(bf.progress()).expect("p").status,
        BackfillStatus::Paused
    );
    // The state survives a restart of the job: a new Backfill continues from it.
    let saved = bf.state().clone();
    let mut bf = Backfill::new(&p, &store, &sink, a, plan(), saved);
    bf.resume();
    // A transient provider failure stops the step at the failing item; the retry fetches it once.
    p.script(
        &a,
        Op::Fetch,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    assert!(
        matches!(run(bf.step()), Err(SyncError::Provider(e)) if e.kind() == ProviderErrorKind::Transient)
    );
    // A message gone at the provider is skipped, not retried forever.
    p.vanish(&a, &key(ACCT_1, 3));
    while bf.state().status == BackfillStatus::Running && bf.state().stage < 2 {
        run(bf.step()).expect("step");
    }
    let got = sink.0.lock().unwrap().clone();
    assert_eq!(
        got,
        vec![
            key(ACCT_1, 0),
            key(ACCT_1, 1),
            key(ACCT_1, 2),
            key(ACCT_1, 9)
        ]
    );
    assert_eq!(bf.state().skipped, 1);

    bf.cancel();
    assert_eq!(run(bf.step()).expect("cancelled").fetched, 0);
    bf.resume();
    assert_eq!(
        bf.state().status,
        BackfillStatus::Cancelled,
        "cancel is final"
    );
    assert_eq!(run(bf.progress()).expect("p").stage, None);
}

fn command(a: &str, n: u32, action: ProviderAction) -> ProviderCommand {
    ProviderCommand::new(
        format!("01900000-0000-7000-8000-{:012x}", 0xc000 + n)
            .parse::<OperationId>()
            .expect("op"),
        ProviderRef::new(account(a), key(a, n)),
        action,
    )
}

#[test]
fn batch_is_split_per_mailbox_with_partial_success() {
    let p = provider(50);
    for a in [ACCT_1, ACCT_2] {
        for n in 1..=5 {
            p.deliver(&account(a), msg(a, n, 1, false), raw(n));
        }
    }
    // Interleaved input across two accounts; one target does not exist.
    let mut commands = Vec::new();
    for n in 1..=5 {
        commands.push(command(ACCT_1, n, ProviderAction::SetSeen(true)));
        commands.push(command(ACCT_2, n, ProviderAction::SetFlagged(true)));
    }
    commands.push(command(ACCT_2, 99, ProviderAction::SetSeen(true)));

    let chunks = split_per_mailbox(&commands, 2);
    let shape: Vec<(MailboxAccountId, Vec<usize>)> = chunks
        .iter()
        .map(|c| (c.account.account(), c.items.clone()))
        .collect();
    assert_eq!(
        shape,
        vec![
            (acct(ACCT_1), vec![0, 2]),
            (acct(ACCT_1), vec![4, 6]),
            (acct(ACCT_1), vec![8]),
            (acct(ACCT_2), vec![1, 3]),
            (acct(ACCT_2), vec![5, 7]),
            (acct(ACCT_2), vec![9, 10]),
        ]
    );
    assert_eq!(
        split_per_mailbox(&commands, 0).len(),
        11,
        "limit floor of one"
    );

    // Account 1 hits a rate limit on its third item: the rest of account 1 is deferred; account 2 goes on,
    // its missing message fails alone, and an item already in state is reported as such.
    run(p.apply(&command(ACCT_2, 5, ProviderAction::SetFlagged(true)))).expect("pre-flag");
    let limited = Limited {
        inner: &p,
        fail_at: 3,
        calls: Mutex::new(Vec::new()),
    };
    let report = run(run_batch(&limited, &commands, 2));
    let deferred = ItemOutcome::Deferred(
        ProviderError::new(ProviderErrorKind::RateLimited)
            .with_retry_after(Duration::from_secs(30)),
    );
    assert_eq!(
        report.outcomes,
        vec![
            ItemOutcome::Applied,                             // 0: a1 e1
            ItemOutcome::Applied,                             // 1: a2 e1
            ItemOutcome::Applied,                             // 2: a1 e2
            ItemOutcome::Applied,                             // 3: a2 e2
            deferred,                                         // 4: a1 e3 (rate limited)
            ItemOutcome::Applied,                             // 5: a2 e3
            deferred,                                         // 6: a1 e4 (not attempted)
            ItemOutcome::Applied,                             // 7: a2 e4
            deferred,                                         // 8: a1 e5 (not attempted)
            ItemOutcome::AlreadyInState,                      // 9: a2 e5 (already flagged)
            ItemOutcome::Failed(ProviderErrorKind::NotFound), // 10: a2 e99
        ]
    );
    assert_eq!(report.succeeded(), 7);
    assert!(report.partial());
    // Per-account order kept; nothing of account 1 was sent after its rate limit.
    let calls = limited.calls.lock().unwrap().clone();
    let a1: Vec<ProviderKey> = calls
        .iter()
        .filter(|k| k.account() == acct(ACCT_1))
        .cloned()
        .collect();
    assert_eq!(a1, vec![key(ACCT_1, 1), key(ACCT_1, 2), key(ACCT_1, 3)]);
    let a2: Vec<ProviderKey> = calls
        .iter()
        .filter(|k| k.account() == acct(ACCT_2))
        .cloned()
        .collect();
    let mut want: Vec<ProviderKey> = (1..=5).map(|n| key(ACCT_2, n)).collect();
    want.push(key(ACCT_2, 99));
    assert_eq!(a2, want);
    // The provider holds exactly the applied state.
    let snap = run(p.bootstrap(&account(ACCT_1), None)).expect("snapshot");
    let seen: Vec<bool> = {
        let mut m = snap.messages.clone();
        m.sort_by(|a, b| a.key.cmp(&b.key));
        m.iter().map(|m| m.flags.seen).collect()
    };
    assert_eq!(seen, vec![true, true, false, false, false]);
}

/// The fake provider, except that the `fail_at`-th `apply` for account 1 is rate limited (Retry-After 30 s).
struct Limited<'a> {
    inner: &'a FakeProvider,
    fail_at: usize,
    calls: Mutex<Vec<ProviderKey>>,
}

impl ProviderAdapter for Limited<'_> {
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
    async fn apply(&self, command: &ProviderCommand) -> Result<CommandOutcome> {
        let n = {
            let mut calls = self.calls.lock().unwrap();
            calls.push(command.target.key().clone());
            calls.iter().filter(|k| k.account() == acct(ACCT_1)).count()
        };
        if command.target.key().account() == acct(ACCT_1) && n == self.fail_at {
            return Err(ProviderError::new(ProviderErrorKind::RateLimited)
                .with_retry_after(Duration::from_secs(30)));
        }
        self.inner.apply(command).await
    }
    fn save_draft(
        &self,
        account: &AccountRef,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> impl Future<Output = Result<ProviderKey>> + Send {
        self.inner.save_draft(account, draft, replaces)
    }
    fn submit(
        &self,
        draft: &ProviderDraftRef,
        key: OperationId,
    ) -> impl Future<Output = Result<SubmissionOutcome>> + Send {
        self.inner.submit(draft, key)
    }
    fn find_by_message_id(
        &self,
        account: &AccountRef,
        folder: FolderId,
        message_id: &str,
    ) -> impl Future<Output = Result<Vec<ProviderKey>>> + Send {
        self.inner.find_by_message_id(account, folder, message_id)
    }
}

#[test]
fn stored_keys_round_trip_and_refuse_garbage() {
    let a = acct(ACCT_1);
    let imap = |gm| {
        ProviderKey::Imap(ImapKey {
            account: a,
            folder: folder(INBOX),
            uidvalidity: NonZeroU32::new(7).unwrap(),
            uid: NonZeroU32::new(4_294_967_295).unwrap(),
            gm_msgid: gm,
        })
    };
    let jmap = ProviderKey::Jmap(JmapKey {
        account: a,
        email_id: OpaqueId::new("M:ab/ç:1").unwrap(),
    });
    for k in [imap(None), imap(Some(u64::MAX)), jmap] {
        let text = key_text(&k);
        assert_eq!(parse_key(a, &text), Some(k), "{text}");
    }
    assert_eq!(key_text(&imap(None)), format!("imap:{INBOX}:7:4294967295"));
    for bad in [
        "",
        "jmap:",
        "pop3:1",
        &format!("imap:{INBOX}:0:1"),
        &format!("imap:{INBOX}:7:01"),
        &format!("imap:{INBOX}:7:4294967296"),
        &format!("imap:{INBOX}:7"),
        &format!("imap:{INBOX}:7:1:x"),
        &format!("imap:{INBOX}:7:1:2:3"),
        &format!("imap:{}:7:1", INBOX.to_uppercase()),
        "imap:not-a-uuid:7:1",
        "jmap:a\u{7}b",
    ] {
        assert_eq!(parse_key(a, bad), None, "{bad}");
    }
    assert_eq!(parse_key(a, &format!("jmap:{}", "x".repeat(1_200))), None);
}
