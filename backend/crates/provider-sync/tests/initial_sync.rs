// SPDX-License-Identifier: AGPL-3.0-only
//! Initial sync, E05 "first sync + incoming race" (P8.06; blueprint §8.2, ADR-0006, ADR-0007,
//! docs/architecture/sync.md#initial-sync, `.claude/rules/sync-send.md`).
//!
//! Expected behaviour comes from blueprint §8.2 and the E05 row ("no missed new message; recent mail
//! visible before full history"), not from the implementation's output:
//!
//! * the first committed page is the newest mail, so the inbox is usable before the full history;
//! * mail that arrives, changes or vanishes while the snapshot runs is replayed after the watermark, so
//!   the result equals the provider's state — also when another thread delivers mail concurrently;
//! * an interrupted bootstrap (crash between pages, a commit that failed, a commit whose reply was lost,
//!   a provider failure) resumes from the stored checkpoint and is duplicate-safe: the change events are
//!   exactly those of an uninterrupted run;
//! * a refused page token or replay cursor takes a fresh snapshot generation, and rows the new snapshot
//!   no longer sees are dropped;
//! * bodies are fetched only for the prefetch scope (the newest visible items), handed over transiently
//!   and never reach the store (I-06); a failed body fetch never blocks the metadata;
//! * a checkpoint moved by another writer or a lost lease stops the engine; another organization's
//!   account is `not_found` and the store stays untouched (I-09);
//! * random histories with crashes, faults and cursor loss converge to the provider's state.

use std::collections::BTreeSet;
use std::future::Future;
use std::pin::pin;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::task::{Context, Poll, Waker};

use domain::capability::Capabilities;
use domain::error::ProviderErrorKind;
use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{JmapKey, OpaqueCursor, OpaqueId, ProviderKey};
use provider_core::fake::{FakeAccount, FakeProvider, Op, ScriptedFailure};
use provider_core::{
    AccountRef, ChangePage, CommandOutcome, DraftMessage, FetchFields, MessagePayload,
    ProviderAdapter, ProviderCommand, ProviderDraftRef, ProviderQuery, ProviderRef, RemoteMessage,
    Result, SearchPage, SnapshotPage, SubmissionOutcome, ThreadHeaders,
};
use provider_sync::memory::{EventKind, Fault, MemoryStore};
use provider_sync::{
    BodySink, Checkpoint, InitialSync, NoBodies, Stage, StoreError, SyncConfig, SyncError,
    SyncStore,
};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT: &str = "01900000-0000-7000-8000-0000000000a1";
const INBOX: &str = "01900000-0000-7000-8000-00000000f001";
const TRASH: &str = "01900000-0000-7000-8000-00000000f003";

/// Polls a future to completion on the current thread (the fake never pends).
fn run<F: Future>(f: F) -> F::Output {
    let mut f = pin!(f);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(v) = f.as_mut().poll(&mut cx) {
            return v;
        }
    }
}

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}
fn acct() -> MailboxAccountId {
    ACCT.parse().expect("account")
}
fn folder(s: &str) -> FolderId {
    s.parse().expect("folder")
}
fn account() -> AccountRef {
    AccountRef::new(org(ORG_A), acct())
}

fn key(n: u32) -> ProviderKey {
    ProviderKey::Jmap(JmapKey {
        account: acct(),
        email_id: OpaqueId::new(format!("e{n}")).expect("id"),
    })
}

fn msg(n: u32) -> RemoteMessage {
    RemoteMessage {
        key: key(n),
        thread: None,
        locations: vec![folder(INBOX)],
        flags: MessageFlags::default(),
        received_at: Timestamp(1_000 + i64::from(n)),
        size: 100 + u64::from(n),
        headers: ThreadHeaders::default(),
    }
}

fn seen(n: u32) -> RemoteMessage {
    let mut m = msg(n);
    m.flags.seen = true;
    m
}

fn raw(n: u32) -> Vec<u8> {
    format!("Subject: message {n}\r\n\r\nbody {n} çğış\r\n").into_bytes()
}

/// A provider with `count` messages delivered oldest first (e1 … e`count`).
fn provider(page: usize, count: u32) -> FakeProvider {
    let p = FakeProvider::new(page);
    p.add_account(FakeAccount::new(
        org(ORG_A),
        acct(),
        Capabilities::default(),
        folder(INBOX),
        folder(TRASH),
    ));
    for n in 1..=count {
        p.deliver(&account(), msg(n), raw(n));
    }
    p
}

/// The provider's current state through the adapter contract, sorted by key.
fn provider_state<P: ProviderAdapter>(p: &P) -> Vec<RemoteMessage> {
    let mut out = Vec::new();
    let mut page = None;
    loop {
        // Scripted failures still queued for `bootstrap` fire once each; read the page again.
        let snap = (0..100)
            .find_map(|_| run(p.bootstrap(&account(), page.clone())).ok())
            .expect("bootstrap");
        out.extend(snap.messages);
        match snap.next_page {
            Some(next) => page = Some(next),
            None => break,
        }
    }
    out.sort_by(|a, b| a.key.cmp(&b.key));
    out
}

fn keys(messages: &[RemoteMessage]) -> BTreeSet<ProviderKey> {
    messages.iter().map(|m| m.key.clone()).collect()
}

fn config() -> SyncConfig {
    SyncConfig::default().prefetch_bodies(0)
}

fn engine<'a, P: ProviderAdapter + Sync, B: BodySink + Sync>(
    p: &'a P,
    store: &'a MemoryStore,
    bodies: &'a B,
    config: SyncConfig,
) -> InitialSync<'a, P, MemoryStore, B> {
    run(InitialSync::resume(p, store, bodies, account(), config)).expect("resume")
}

/// Steps until the engine has caught up; panics on an error or after `limit` steps.
fn to_caught_up<P: ProviderAdapter + Sync, B: BodySink + Sync>(
    e: &mut InitialSync<'_, P, MemoryStore, B>,
    limit: usize,
) -> usize {
    for i in 1..=limit {
        run(e.step()).expect("step");
        if e.checkpoint().caught_up() {
            return i;
        }
    }
    panic!("not caught up after {limit} steps");
}

#[test]
fn first_page_is_the_newest_mail_and_usable_before_full_history() {
    let p = provider(50, 230);
    let store = MemoryStore::new();
    let mut e = engine(&p, &store, &NoBodies, config());
    assert!(!e.checkpoint().inbox_ready(), "nothing committed yet");

    let first = run(e.step()).expect("first page");
    assert_eq!(first.applied.created, 50);
    let visible = keys(&store.messages(&account()));
    let newest: BTreeSet<_> = (181..=230).map(key).collect();
    assert_eq!(
        visible, newest,
        "the first committed page is the 50 newest messages"
    );
    assert!(e.checkpoint().inbox_ready());
    assert!(
        !e.checkpoint().caught_up(),
        "full history still to come: the inbox did not wait for it"
    );
    assert!(matches!(e.checkpoint().stage, Stage::Snapshot { .. }));

    // 4 more snapshot pages (180 rows), then one replay page that finds nothing.
    let steps = to_caught_up(&mut e, 20);
    assert_eq!(steps, 5);
    assert_eq!(store.messages(&account()), provider_state(&p));
    assert_eq!(
        store
            .events(&account())
            .iter()
            .filter(|ev| ev.kind == EventKind::Created)
            .count(),
        230,
        "one created event per message, no duplicates"
    );
}

#[test]
fn mail_arriving_during_the_snapshot_is_replayed_after_the_watermark() {
    let p = provider(50, 120);
    let store = MemoryStore::new();
    let mut e = engine(&p, &store, &NoBodies, config());
    run(e.step()).expect("page 1: e71..e120");

    // The incoming race (E05): new mail is newer than every page still to come, so only the replay
    // after the watermark can deliver it.
    p.deliver(&account(), msg(121), raw(121));
    p.deliver(&account(), msg(122), raw(122));
    p.deliver(&account(), seen(100), raw(100)); // already committed
    p.deliver(&account(), seen(10), raw(10)); // not paged yet
    p.vanish(&account(), &key(30)); // not paged yet
    p.vanish(&account(), &key(110)); // already committed
    run(e.step()).expect("page 2");
    p.deliver(&account(), msg(123), raw(123)); // between later pages
    to_caught_up(&mut e, 20);

    let stored = store.messages(&account());
    assert_eq!(stored, provider_state(&p), "store = provider");
    let have = keys(&stored);
    for n in [121, 122, 123] {
        assert!(have.contains(&key(n)), "new mail e{n} is not missed");
    }
    assert!(!have.contains(&key(30)) && !have.contains(&key(110)));
    assert!(stored.contains(&seen(100)) && stored.contains(&seen(10)));
}

#[test]
fn concurrent_delivery_never_loses_a_message() {
    let p = provider(25, 200);
    let store = MemoryStore::new();
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            for n in 201..=600 {
                p.deliver(&account(), msg(n), raw(n));
                if n.is_multiple_of(7) {
                    p.deliver(&account(), seen(n - 150), raw(n - 150));
                }
                if n.is_multiple_of(11) {
                    p.vanish(&account(), &key(n - 190));
                }
                std::thread::yield_now();
            }
            done.store(true, Ordering::SeqCst);
        });
        let mut e = engine(&p, &store, &NoBodies, config());
        // Steps while the writer runs are unbounded (scheduling decides how many); once it has
        // stopped, catching up must take a bounded number of pages.
        let mut steps_after_writer = 0;
        loop {
            let finished = done.load(Ordering::SeqCst);
            run(e.step()).expect("step");
            if finished {
                steps_after_writer += 1;
                assert!(
                    steps_after_writer < 1_000,
                    "runaway after the writer stopped"
                );
            }
            // Caught up after the writer stopped: every delivery is behind the cursor.
            if finished && e.checkpoint().caught_up() {
                break;
            }
        }
    });
    let stored = store.messages(&account());
    let expected = provider_state(&p);
    assert_eq!(stored, expected, "store = provider after a concurrent race");
    let have = keys(&stored);
    for n in 201..=600 {
        let vanished = (201..=600).any(|m: u32| m.is_multiple_of(11) && m - 190 == n);
        assert_eq!(have.contains(&key(n)), !vanished, "e{n}");
    }
}

/// Runs a sync of `p` with a new provider-side change after the first committed page.
fn after_first_page(p: &FakeProvider) {
    p.deliver(&account(), msg(500), raw(500));
    p.deliver(&account(), seen(3), raw(3));
    p.vanish(&account(), &key(4));
}

#[test]
fn interrupted_bootstrap_resumes_duplicate_safe() {
    // Reference: one uninterrupted run.
    let p1 = provider(10, 45);
    let s1 = MemoryStore::new();
    let mut e1 = engine(&p1, &s1, &NoBodies, config());
    run(e1.step()).expect("page 1");
    after_first_page(&p1);
    to_caught_up(&mut e1, 50);

    // Same history, but the worker crashes after every step and meets every kind of interruption.
    let p2 = provider(10, 45);
    let s2 = MemoryStore::new();
    run(engine(&p2, &s2, &NoBodies, config()).step()).expect("page 1");
    after_first_page(&p2);
    p2.script(
        &account(),
        Op::Bootstrap,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    let mut faults = vec![
        Some(Fault::AfterCommit),
        None,
        Some(Fault::BeforeCommit),
        Some(Fault::AfterCommit),
        None,
        Some(Fault::BeforeCommit),
        Some(Fault::AfterCommit),
    ]
    .into_iter();
    let mut failures = 0;
    let mut caught_up = false;
    for _ in 0..80 {
        if let Some(Some(f)) = faults.next() {
            s2.fail_next_commit(&account(), f);
        }
        // A fresh engine each time: the crashed worker's memory is gone.
        let mut e = engine(&p2, &s2, &NoBodies, config());
        assert_eq!(
            Some(e.checkpoint().clone()),
            s2.stored_checkpoint(&account()),
            "resumes from the stored checkpoint"
        );
        match run(e.step()) {
            Ok(_) => {}
            Err(SyncError::Store(StoreError::Unavailable) | SyncError::Provider(_)) => {
                failures += 1;
            }
            Err(other) => panic!("unexpected {other:?}"),
        }
        if e.checkpoint().caught_up()
            && s2
                .stored_checkpoint(&account())
                .is_some_and(|c| c.caught_up())
        {
            caught_up = true;
            break;
        }
    }
    assert!(caught_up, "interrupted run finished");
    assert_eq!(failures, 6, "one provider failure + five commit faults");
    assert_eq!(s2.messages(&account()), s1.messages(&account()));
    assert_eq!(s2.messages(&account()), provider_state(&p2));
    let shape = |s: &MemoryStore| {
        s.events(&account())
            .into_iter()
            .map(|ev| (ev.kind, ev.key, ev.revision))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        shape(&s2),
        shape(&s1),
        "re-applied pages and changes emit no duplicate events"
    );
}

#[test]
fn refused_page_token_restarts_the_snapshot_and_drops_rows_gone_meanwhile() {
    let p = provider(50, 120);
    let store = MemoryStore::new();
    let mut e = engine(&p, &store, &NoBodies, config());
    run(e.step()).expect("page 1");
    assert_eq!(e.checkpoint().generation, 1);
    p.vanish(&account(), &key(100)); // committed in generation 1
    p.invalidate_cursors(&account()); // e.g. UIDVALIDITY change / cannotCalculateChanges

    let report = run(e.step()).expect("restart");
    assert!(report.restarted);
    assert_eq!(e.checkpoint().generation, 2);
    to_caught_up(&mut e, 20);
    let stored = store.messages(&account());
    assert_eq!(stored, provider_state(&p));
    assert!(!keys(&stored).contains(&key(100)));
    let removed: Vec<_> = store
        .events(&account())
        .into_iter()
        .filter(|ev| ev.kind == EventKind::Removed)
        .map(|ev| ev.key)
        .collect();
    assert_eq!(removed, vec![key(100)], "the stale row is dropped once");
}

#[test]
fn cursor_invalid_during_replay_takes_a_controlled_snapshot() {
    let p = provider(50, 60);
    let store = MemoryStore::new();
    let mut e = engine(&p, &store, &NoBodies, config());
    run(e.step()).expect("page 1");
    run(e.step()).expect("last page");
    assert!(matches!(e.checkpoint().stage, Stage::Replay { .. }));
    p.deliver(&account(), msg(61), raw(61));
    p.invalidate_cursors(&account());
    let report = run(e.step()).expect("restart");
    assert!(report.restarted);
    assert_eq!(e.checkpoint().generation, 2);
    assert!(matches!(
        e.checkpoint().stage,
        Stage::Snapshot {
            next_page: None,
            ..
        }
    ));
    to_caught_up(&mut e, 20);
    assert_eq!(store.messages(&account()), provider_state(&p));
}

/// Records the bodies the engine hands over (transiently) and drops them.
#[derive(Default)]
struct Sink {
    keys: Mutex<Vec<ProviderKey>>,
    bytes: AtomicUsize,
}

impl BodySink for Sink {
    fn accept(&self, message: &ProviderRef, payload: MessagePayload) {
        assert_eq!(message.key(), payload.key());
        self.bytes.fetch_add(payload.raw().len(), Ordering::SeqCst);
        self.keys.lock().expect("lock").push(payload.key().clone());
    }
}

/// Counts `fetch_message` calls and their fields.
struct Counting<'a> {
    inner: &'a FakeProvider,
    fetches: AtomicUsize,
    headers_only: AtomicUsize,
}

impl ProviderAdapter for Counting<'_> {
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
        self.fetches.fetch_add(1, Ordering::SeqCst);
        if fields == FetchFields::Headers {
            self.headers_only.fetch_add(1, Ordering::SeqCst);
        }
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

fn counting(p: &FakeProvider) -> Counting<'_> {
    Counting {
        inner: p,
        fetches: AtomicUsize::new(0),
        headers_only: AtomicUsize::new(0),
    }
}

#[test]
fn bodies_are_fetched_only_for_the_prefetch_scope_and_never_stored() {
    // Scope 70 over pages of 50: the whole first page and the 20 newest of the second.
    let p = provider(50, 120);
    let c = counting(&p);
    let store = MemoryStore::new();
    let sink = Sink::default();
    let mut e = run(InitialSync::resume(
        &c,
        &store,
        &sink,
        account(),
        SyncConfig::default().prefetch_bodies(70),
    ))
    .expect("resume");
    let first = run(e.step()).expect("page 1");
    assert_eq!(first.bodies_fetched, 50);
    assert_eq!(
        store.messages(&account()).len(),
        50,
        "metadata is committed with the page"
    );
    p.deliver(&account(), msg(121), raw(121));
    to_caught_up(&mut e, 20);

    let got = sink.keys.lock().expect("lock").clone();
    let want: Vec<_> = (51..=120).rev().map(key).collect();
    assert_eq!(
        got, want,
        "exactly the 70 newest snapshot messages, newest first"
    );
    assert_eq!(
        c.fetches.load(Ordering::SeqCst),
        70,
        "nothing outside the scope"
    );
    assert_eq!(c.headers_only.load(Ordering::SeqCst), 0);
    assert!(sink.bytes.load(Ordering::SeqCst) > 0);
    // The store holds metadata only: exactly what the provider reports, no bytes (I-06).
    assert_eq!(store.messages(&account()), provider_state(&p));

    // No scope, no fetch.
    let p0 = provider(50, 120);
    let c0 = counting(&p0);
    let s0 = MemoryStore::new();
    let mut e0 = run(InitialSync::resume(
        &c0,
        &s0,
        &NoBodies,
        account(),
        SyncConfig::default().prefetch_bodies(0),
    ))
    .expect("resume");
    to_caught_up(&mut e0, 20);
    assert_eq!(c0.fetches.load(Ordering::SeqCst), 0);
}

#[test]
fn a_sink_that_wants_no_bodies_costs_no_fetch() {
    // P20.07c: the worker drops every body, so none is downloaded; a real sink still gets the newest 50.
    let p = provider(50, 60);
    let c = counting(&p);
    let store = MemoryStore::new();
    let mut e = run(InitialSync::resume(
        &c,
        &store,
        &NoBodies,
        account(),
        SyncConfig::default(),
    ))
    .expect("resume");
    to_caught_up(&mut e, 20);
    assert_eq!(c.fetches.load(Ordering::SeqCst), 0);
    assert_eq!(store.messages(&account()), provider_state(&p));

    let c = counting(&p);
    let sink = Sink::default();
    let store = MemoryStore::new();
    let mut e = run(InitialSync::resume(
        &c,
        &store,
        &sink,
        account(),
        SyncConfig::default(),
    ))
    .expect("resume");
    to_caught_up(&mut e, 20);
    assert_eq!(c.fetches.load(Ordering::SeqCst), 50);
    assert_eq!(sink.keys.lock().expect("lock").len(), 50);
}

#[test]
fn a_failed_body_fetch_never_blocks_the_metadata() {
    let p = provider(50, 60);
    p.script(
        &account(),
        Op::Fetch,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    let store = MemoryStore::new();
    let sink = Sink::default();
    let mut e = run(InitialSync::resume(
        &p,
        &store,
        &sink,
        account(),
        SyncConfig::default().prefetch_bodies(5),
    ))
    .expect("resume");
    let report = run(e.step()).expect("page 1");
    assert_eq!(report.applied.created, 50);
    assert_eq!((report.bodies_fetched, report.bodies_skipped), (4, 1));
    assert!(e.checkpoint().inbox_ready());
}

#[test]
fn a_moved_checkpoint_or_lost_lease_stops_the_engine() {
    let p = provider(10, 40);
    let store = MemoryStore::new();
    let mut a = engine(&p, &store, &NoBodies, config());
    let mut b = engine(&p, &store, &NoBodies, config());
    run(a.step()).expect("a commits page 1");
    let before = store.events(&account()).len();
    assert!(matches!(
        run(b.step()),
        Err(SyncError::Store(StoreError::Conflict))
    ));
    assert_eq!(store.events(&account()).len(), before, "b wrote nothing");
    // b, resumed, continues from a's checkpoint.
    let mut b = engine(&p, &store, &NoBodies, config());
    assert_eq!(b.checkpoint(), a.checkpoint());
    run(b.step()).expect("b continues");

    store.fence(&account());
    let mut c = engine(&p, &store, &NoBodies, config());
    assert!(matches!(
        run(c.step()),
        Err(SyncError::Store(StoreError::Fenced))
    ));
}

#[test]
fn another_organization_is_not_found_and_leaves_the_store_untouched() {
    let p = provider(10, 20);
    let store = MemoryStore::new();
    let foreign = AccountRef::new(org(ORG_B), acct());
    let mut e = run(InitialSync::resume(
        &p,
        &store,
        &NoBodies,
        foreign,
        config(),
    ))
    .expect("resume");
    match run(e.step()) {
        Err(SyncError::Provider(err)) => assert_eq!(err.kind(), ProviderErrorKind::NotFound),
        other => panic!("expected not_found, got {other:?}"),
    }
    assert!(store.stored_checkpoint(&foreign).is_none());
    assert!(store.messages(&foreign).is_empty());
    assert!(store.stored_checkpoint(&account()).is_none());

    // The real account's rows are invisible under the foreign reference.
    let mut own = engine(&p, &store, &NoBodies, config());
    to_caught_up(&mut own, 10);
    assert!(store.messages(&foreign).is_empty());
    assert_eq!(store.messages(&account()).len(), 20);
}

#[test]
fn the_step_future_is_send() {
    fn assert_send<T: Send>(_: T) {}
    let p = provider(10, 1);
    let store = MemoryStore::new();
    let mut e = engine(&p, &store, &NoBodies, config());
    assert_send(e.step());
}

/// Deterministic xorshift for the property run (no external randomness).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }
}

#[test]
fn random_histories_with_crashes_and_faults_converge() {
    for seed in 1..=40u64 {
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15 ^ seed.wrapping_mul(0x2545_F491_4F6C_DD1D));
        let page = 1 + rng.below(12) as usize;
        let initial = rng.below(80) as u32;
        let p = provider(page, initial);
        let store = MemoryStore::new();
        let mut next = initial + 1;
        let mut live: Vec<u32> = (1..=initial).collect();
        let mut e = engine(&p, &store, &NoBodies, config());
        for _ in 0..120 {
            match rng.below(100) {
                0..=34 => {
                    p.deliver(&account(), msg(next), raw(next));
                    live.push(next);
                    next += 1;
                }
                35..=49 if !live.is_empty() => {
                    let n = live[rng.below(live.len() as u64) as usize];
                    let m = if rng.below(2) == 0 { seen(n) } else { msg(n) };
                    p.deliver(&account(), m, raw(n));
                }
                50..=59 if !live.is_empty() => {
                    let i = rng.below(live.len() as u64) as usize;
                    p.vanish(&account(), &key(live.swap_remove(i)));
                }
                60..=62 => p.invalidate_cursors(&account()),
                63..=72 => e = engine(&p, &store, &NoBodies, config()),
                73..=77 => {
                    let f = if rng.below(2) == 0 {
                        Fault::BeforeCommit
                    } else {
                        Fault::AfterCommit
                    };
                    store.fail_next_commit(&account(), f);
                }
                78..=81 => {
                    let op = if rng.below(2) == 0 {
                        Op::Bootstrap
                    } else {
                        Op::Changes
                    };
                    p.script(
                        &account(),
                        op,
                        ScriptedFailure::new(ProviderErrorKind::Transient),
                    );
                }
                _ => {}
            }
            if run(e.step()).is_err() {
                // The job retries with a fresh engine from the stored checkpoint.
                e = engine(&p, &store, &NoBodies, config());
            }
        }
        // Quiet provider: finish, retrying through any fault still queued.
        // Three caught-up steps in a row: a queued `changes` failure has fired by then (a queued
        // `bootstrap` one cannot matter any more).
        let mut finished = false;
        let mut quiet = 0;
        for _ in 0..2_000 {
            match run(e.step()) {
                Ok(_) if e.checkpoint().caught_up() => {
                    quiet += 1;
                    if quiet == 3 {
                        finished = true;
                        break;
                    }
                }
                Ok(_) => quiet = 0,
                Err(_) => {
                    quiet = 0;
                    e = engine(&p, &store, &NoBodies, config());
                }
            }
        }
        assert!(finished, "seed {seed}: not caught up");
        let stored = store.messages(&account());
        assert_eq!(stored, provider_state(&p), "seed {seed}: store = provider");
        let want: BTreeSet<_> = live.iter().copied().map(key).collect();
        assert_eq!(
            keys(&stored),
            want,
            "seed {seed}: no missed or stale message"
        );
        // Revisions only move forward per key.
        let mut last = std::collections::BTreeMap::new();
        for ev in store.events(&account()) {
            if ev.kind != EventKind::Removed {
                let prev = last.insert(ev.key.clone(), ev.revision).unwrap_or(0);
                assert!(ev.revision > prev, "seed {seed}: revision regressed");
            }
        }
    }
}

/// P20.12: the reference store keeps what is in a folder that could not be read, as the PostgreSQL one does
/// (`pg_store.rs`).
#[test]
fn an_unreadable_folder_keeps_its_rows_and_locations() {
    let (store, at) = (MemoryStore::new(), account());
    let (inbox, work) = (folder(INBOX), folder(TRASH));
    let place = |n: u32, folders: &[FolderId]| RemoteMessage {
        locations: folders.to_vec(),
        ..msg(n)
    };
    let [first, second, third] = [1, 2, 3].map(Checkpoint::snapshot);
    let all = [
        place(1, &[work]),
        place(2, &[work, inbox]),
        place(3, &[inbox]),
    ];
    run(store.commit_snapshot_page(&at, None, &all, &[], &first, true)).expect("first");
    let seen = [place(2, &[inbox])];
    let done =
        run(store.commit_snapshot_page(&at, Some(&first), &seen, &[work], &second, true)).unwrap();
    assert_eq!((done.updated, done.unchanged, done.removed), (0, 1, 1));
    assert_eq!(store.messages(&at), all[..2]);
    let done =
        run(store.commit_snapshot_page(&at, Some(&second), &seen, &[], &third, true)).unwrap();
    assert_eq!((done.updated, done.removed), (1, 1));
    assert_eq!(store.messages(&at), seen);
}
