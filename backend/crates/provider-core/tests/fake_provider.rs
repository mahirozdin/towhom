// SPDX-License-Identifier: AGPL-3.0-only
//! `ProviderAdapter` contract and the deterministic fake provider (P5.12; blueprint §7.1, §15.2;
//! ADR-0006; docs/architecture/providers.md#canonical-contract).
//!
//! These tests drive the fake only through the `ProviderAdapter` trait, the way the sync layer will:
//!
//! * capabilities are per account; an account of another organization, an unknown account or a key of
//!   another account is `not_found` (existence is never revealed);
//! * bootstrap pages are deterministic and end with a delta cursor taken before the first page, so mail
//!   arriving during bootstrap is replayed by `changes` (duplicates are normal, loss is not);
//! * `changes` pages are replayable from the same cursor; invalidated cursors are `cursor_invalid` →
//!   `Resync`;
//! * commands are desired state: replaying one changes nothing and emits no second change; missing
//!   capabilities are `unsupported`; an IMAP move yields a new key and the old one is gone;
//! * submission is deduplicated by operation key; a scripted `ambiguous_submission` after the effect
//!   is `Reconcile`, and the retry with the same key never sends twice;
//! * scripted failures fire once, in order, for their account and operation only, with `Retry-After`;
//!   a failure before the effect leaves state untouched;
//! * payloads, search text and cursors never show in `Debug` output.

use std::future::Future;
use std::num::NonZeroU32;
use std::pin::pin;
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use domain::capability::{ArchiveSemantics, Capabilities, MailboxModel};
use domain::error::{DomainError, ProviderErrorKind, RecoveryPolicy};
use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{ImapKey, JmapKey, OpaqueCursor, OpaqueId, ProviderKey};
use provider_core::fake::{Effect, FakeAccount, FakeProvider, Op, ScriptedFailure};
use provider_core::{
    AccountRef, CommandOutcome, FetchFields, ProviderAction, ProviderAdapter, ProviderCommand,
    ProviderError, ProviderQuery, ProviderRef, RemoteChange, RemoteMessage, SubmissionOutcome,
    ThreadHeaders,
};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_J: &str = "01900000-0000-7000-8000-0000000000a2";
const ACCT_B: &str = "01900000-0000-7000-8000-0000000000b1";
const INBOX: &str = "01900000-0000-7000-8000-00000000f001";
const ARCHIVE: &str = "01900000-0000-7000-8000-00000000f002";
const TRASH: &str = "01900000-0000-7000-8000-00000000f003";
const WORK: &str = "01900000-0000-7000-8000-00000000f004";

/// Polls a future to completion on the current thread (the fake never pends; a real adapter runs on
/// the worker's runtime).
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
fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}
fn folder(s: &str) -> FolderId {
    s.parse().expect("folder")
}
fn op_id(n: u8) -> OperationId {
    format!("01900000-0000-7000-8000-0000000000{n:02x}")
        .parse()
        .expect("op")
}
fn a_ref() -> AccountRef {
    AccountRef::new(org(ORG_A), acct(ACCT_A))
}
fn j_ref() -> AccountRef {
    AccountRef::new(org(ORG_A), acct(ACCT_J))
}
fn b_ref() -> AccountRef {
    AccountRef::new(org(ORG_B), acct(ACCT_B))
}

fn nz(n: u32) -> NonZeroU32 {
    NonZeroU32::new(n).expect("non-zero")
}

fn imap_key(uid: u32) -> ProviderKey {
    ProviderKey::Imap(ImapKey {
        account: acct(ACCT_A),
        folder: folder(INBOX),
        uidvalidity: nz(7),
        uid: nz(uid),
        gm_msgid: None,
    })
}

fn jmap_key(id: &str) -> ProviderKey {
    ProviderKey::Jmap(JmapKey {
        account: acct(ACCT_J),
        email_id: OpaqueId::new(id).expect("id"),
    })
}

fn msg(key: ProviderKey, at: i64) -> RemoteMessage {
    RemoteMessage {
        key,
        thread: None,
        locations: vec![folder(INBOX)],
        flags: MessageFlags::default(),
        received_at: Timestamp(at),
        size: 120,
        headers: ThreadHeaders::default(),
    }
}

fn raw(subject: &str, body: &str) -> Vec<u8> {
    format!("From: a@example.test\r\nSubject: {subject}\r\n\r\n{body}\r\n").into_bytes()
}

fn imap_caps() -> Capabilities {
    Capabilities {
        mailbox_model: MailboxModel::Folders,
        drafts: true,
        uidplus: true,
        atomic_move: true,
        server_search: true,
        archive: ArchiveSemantics::ArchiveFolder,
        ..Capabilities::default()
    }
}

fn jmap_caps() -> Capabilities {
    Capabilities {
        mailbox_model: MailboxModel::Labels,
        drafts: false,
        archive: ArchiveSemantics::None,
        ..Capabilities::default()
    }
}

/// Organization A owns an IMAP account (5 messages) and a JMAP account; organization B owns one IMAP
/// account with a message whose bytes must never reach A.
fn provider() -> FakeProvider {
    let fake = FakeProvider::new(2);
    fake.add_account(
        FakeAccount::new(
            org(ORG_A),
            acct(ACCT_A),
            imap_caps(),
            folder(INBOX),
            folder(TRASH),
        )
        .with_archive(folder(ARCHIVE)),
    );
    fake.add_account(FakeAccount::new(
        org(ORG_A),
        acct(ACCT_J),
        jmap_caps(),
        folder(INBOX),
        folder(TRASH),
    ));
    fake.add_account(FakeAccount::new(
        org(ORG_B),
        acct(ACCT_B),
        imap_caps(),
        folder(INBOX),
        folder(TRASH),
    ));
    for uid in 1..=5 {
        fake.deliver(
            &a_ref(),
            msg(imap_key(uid), 1_000 + i64::from(uid)),
            raw(
                &format!("Subject {uid}"),
                &format!("body number {uid} çğış"),
            ),
        );
    }
    fake.deliver(
        &j_ref(),
        msg(jmap_key("M1"), 2_000),
        raw("Hello", "jmap body"),
    );
    let b_key = ProviderKey::Imap(ImapKey {
        account: acct(ACCT_B),
        folder: folder(INBOX),
        uidvalidity: nz(1),
        uid: nz(1),
        gm_msgid: None,
    });
    fake.deliver(
        &b_ref(),
        msg(b_key, 3_000),
        raw("Org B secret", "tenant b body"),
    );
    fake
}

fn kind<T: std::fmt::Debug>(r: Result<T, ProviderError>) -> ProviderErrorKind {
    r.expect_err("expected a provider error").kind()
}

/// Full bootstrap; returns the keys in page order and the delta cursor.
fn bootstrap_all<P: ProviderAdapter>(
    p: &P,
    account: &AccountRef,
) -> (Vec<ProviderKey>, OpaqueCursor) {
    let mut keys = Vec::new();
    let mut page = None;
    loop {
        let snap = run(p.bootstrap(account, page)).expect("bootstrap page");
        keys.extend(snap.messages.iter().map(|m| m.key.clone()));
        match (snap.next_page, snap.delta_cursor) {
            (Some(next), None) => page = Some(next),
            (None, Some(cursor)) => return (keys, cursor),
            other => panic!("a page has exactly one of next_page / delta_cursor: {other:?}"),
        }
    }
}

/// All changes from `cursor` until `more == false`.
fn drain<P: ProviderAdapter>(
    p: &P,
    account: &AccountRef,
    mut cursor: OpaqueCursor,
) -> (Vec<RemoteChange>, OpaqueCursor) {
    let mut out = Vec::new();
    loop {
        let page = run(p.changes(account, cursor)).expect("changes page");
        out.extend(page.changes);
        cursor = page.cursor;
        if !page.more {
            return (out, cursor);
        }
    }
}

#[test]
fn capabilities_are_per_account_and_foreign_accounts_are_not_found() {
    let p = provider();
    assert_eq!(run(p.capabilities(&a_ref())).expect("caps"), imap_caps());
    assert_eq!(run(p.capabilities(&j_ref())).expect("caps"), jmap_caps());
    // Organization B's account named under organization A, and an unknown account: same answer.
    let cross = AccountRef::new(org(ORG_A), acct(ACCT_B));
    assert_eq!(
        kind(run(p.capabilities(&cross))),
        ProviderErrorKind::NotFound
    );
    let unknown = AccountRef::new(org(ORG_A), acct("01900000-0000-7000-8000-0000000000ff"));
    assert_eq!(
        kind(run(p.capabilities(&unknown))),
        ProviderErrorKind::NotFound
    );
}

#[test]
fn cross_tenant_and_cross_account_refs_never_reach_another_mailbox() {
    let p = provider();
    let b_key = ProviderKey::Imap(ImapKey {
        account: acct(ACCT_B),
        folder: folder(INBOX),
        uidvalidity: nz(1),
        uid: nz(1),
        gm_msgid: None,
    });
    // Organization A asking for B's message under A's account, or under B's account id.
    for account in [a_ref(), AccountRef::new(org(ORG_A), acct(ACCT_B))] {
        let r = ProviderRef::new(account, b_key.clone());
        assert_eq!(
            kind(run(p.fetch_message(&r, FetchFields::Full))),
            ProviderErrorKind::NotFound
        );
        let cmd = ProviderCommand::new(op_id(1), r, ProviderAction::SetSeen(true));
        assert_eq!(kind(run(p.apply(&cmd))), ProviderErrorKind::NotFound);
        let draft = ProviderRef::new(account, b_key.clone());
        assert_eq!(
            kind(run(p.submit(&draft, op_id(2)))),
            ProviderErrorKind::NotFound
        );
        if account.account() == acct(ACCT_A) {
            let hits =
                run(p.search(&account, ProviderQuery::new("Org B secret", 10))).expect("search");
            assert!(hits.hits.is_empty(), "search never crosses accounts");
        } else {
            assert_eq!(
                kind(run(p.bootstrap(&account, None))),
                ProviderErrorKind::NotFound
            );
        }
    }
    // B's message is untouched.
    let own = ProviderRef::new(b_ref(), b_key);
    let payload = run(p.fetch_message(&own, FetchFields::Full)).expect("own fetch");
    assert!(!payload.flags().seen);
    assert_eq!(p.sent_count(&b_ref()), 0);
}

#[test]
fn bootstrap_is_paged_deterministic_and_replays_mail_that_arrives_meanwhile() {
    let p = provider();
    let first = run(p.bootstrap(&a_ref(), None)).expect("page 1");
    assert_eq!(first.messages.len(), 2, "page size 2");
    assert_eq!(
        first
            .messages
            .iter()
            .map(|m| m.key.clone())
            .collect::<Vec<_>>(),
        vec![imap_key(5), imap_key(4)],
        "newest arrival first (blueprint §8.2)"
    );
    assert!(first.delta_cursor.is_none());
    let again = run(p.bootstrap(&a_ref(), None)).expect("page 1 again");
    assert_eq!(first, again, "same state, same page");

    // A message arrives between page 1 and page 2.
    p.deliver(&a_ref(), msg(imap_key(6), 1_006), raw("Late", "late body"));
    let mut keys: Vec<_> = first.messages.iter().map(|m| m.key.clone()).collect();
    let mut page = first.next_page;
    let cursor = loop {
        let snap = run(p.bootstrap(&a_ref(), page.take())).expect("page");
        keys.extend(snap.messages.into_iter().map(|m| m.key));
        if let Some(c) = snap.delta_cursor {
            break c;
        }
        page = snap.next_page;
    };
    let (changes, _) = drain(&p, &a_ref(), cursor);
    let mut seen: Vec<_> = keys.clone();
    seen.extend(changes.iter().map(|c| c.key().clone()));
    assert!(
        seen.contains(&imap_key(6)),
        "late mail is in the snapshot or the replayed changes"
    );
    for uid in 1..=5 {
        assert!(keys.contains(&imap_key(uid)), "uid {uid} in snapshot");
    }
    // Snapshot keys are unique.
    let mut dedup = keys.clone();
    dedup.sort();
    dedup.dedup();
    assert_eq!(dedup.len(), keys.len());
}

#[test]
fn changes_are_replayable_and_follow_the_log() {
    let p = provider();
    let (_, cursor) = bootstrap_all(&p, &a_ref());
    let empty = run(p.changes(&a_ref(), cursor.clone())).expect("no changes");
    assert!(empty.changes.is_empty() && !empty.more);
    assert_eq!(empty.cursor, cursor, "no change, same cursor");

    for uid in 10..=12 {
        p.deliver(&a_ref(), msg(imap_key(uid), 1_100), raw("New", "new"));
    }
    p.vanish(&a_ref(), &imap_key(1));
    let page1 = run(p.changes(&a_ref(), cursor.clone())).expect("page 1");
    assert_eq!(page1.changes.len(), 2);
    assert!(page1.more);
    assert_eq!(
        page1,
        run(p.changes(&a_ref(), cursor.clone())).expect("replay"),
        "replayable"
    );
    let (all, end) = drain(&p, &a_ref(), cursor);
    assert_eq!(
        all.iter().map(|c| c.key().clone()).collect::<Vec<_>>(),
        vec![imap_key(10), imap_key(11), imap_key(12), imap_key(1)]
    );
    assert!(matches!(all[3], RemoteChange::Vanished(_)));
    assert!(
        run(p.changes(&a_ref(), end))
            .expect("tail")
            .changes
            .is_empty()
    );

    // The vanished message is gone at the provider.
    let r = ProviderRef::new(a_ref(), imap_key(1));
    assert_eq!(
        kind(run(p.fetch_message(&r, FetchFields::Headers))),
        ProviderErrorKind::NotFound
    );
}

#[test]
fn invalidated_cursor_is_cursor_invalid_with_resync_recovery() {
    let p = provider();
    let (_, cursor) = bootstrap_all(&p, &a_ref());
    p.invalidate_cursors(&a_ref());
    let err = run(p.changes(&a_ref(), cursor)).expect_err("stale cursor");
    assert_eq!(err.kind(), ProviderErrorKind::CursorInvalid);
    assert_eq!(err.recovery(), RecoveryPolicy::Resync);
    // A fresh controlled snapshot works and its cursor is valid.
    let (keys, fresh) = bootstrap_all(&p, &a_ref());
    assert_eq!(keys.len(), 5);
    assert!(run(p.changes(&a_ref(), fresh)).is_ok());
    // A cursor of another account or a forged one is never accepted.
    let (_, j_cursor) = bootstrap_all(&p, &j_ref());
    assert_eq!(
        kind(run(p.changes(&a_ref(), j_cursor))),
        ProviderErrorKind::CursorInvalid
    );
    let forged = OpaqueCursor::new("fake:999:0").expect("cursor");
    assert_eq!(
        kind(run(p.changes(&a_ref(), forged))),
        ProviderErrorKind::CursorInvalid
    );
    // Bootstrap page tokens are checked too.
    let p1 = run(p.bootstrap(&a_ref(), None)).expect("page 1");
    p.invalidate_cursors(&a_ref());
    assert_eq!(
        kind(run(p.bootstrap(&a_ref(), p1.next_page))),
        ProviderErrorKind::CursorInvalid
    );
}

#[test]
fn commands_are_desired_state_and_checked_against_capabilities() {
    let p = provider();
    let (_, cursor) = bootstrap_all(&p, &a_ref());
    let r = ProviderRef::new(a_ref(), imap_key(2));
    let seen = ProviderCommand::new(op_id(1), r.clone(), ProviderAction::SetSeen(true));
    assert_eq!(
        run(p.apply(&seen)).expect("apply"),
        CommandOutcome {
            applied: true,
            new_key: None
        }
    );
    // Replay (same or a new operation): already in the desired state, no second change.
    assert_eq!(
        run(p.apply(&seen)).expect("replay"),
        CommandOutcome {
            applied: false,
            new_key: None
        }
    );
    let again = ProviderCommand::new(op_id(3), r.clone(), ProviderAction::SetSeen(true));
    assert!(!run(p.apply(&again)).expect("again").applied);
    let (changes, cursor) = drain(&p, &a_ref(), cursor);
    assert_eq!(changes.len(), 1, "one change for one effective command");
    match &changes[0] {
        RemoteChange::Upsert(m) => assert!(m.flags.seen),
        other => panic!("expected upsert, got {other:?}"),
    }

    // Labels on a folder account, archive and drafts on an account without them: unsupported, no effect.
    let label = ProviderCommand::new(
        op_id(4),
        r.clone(),
        ProviderAction::SetLabel {
            label: folder(WORK),
            present: true,
        },
    );
    let err = run(p.apply(&label)).expect_err("labels unsupported");
    assert_eq!(err.kind(), ProviderErrorKind::Unsupported);
    assert_eq!(
        DomainError::from(err),
        DomainError::Provider(ProviderErrorKind::Unsupported)
    );
    let j = ProviderRef::new(j_ref(), jmap_key("M1"));
    let archive = ProviderCommand::new(op_id(5), j.clone(), ProviderAction::Archive);
    assert_eq!(kind(run(p.apply(&archive))), ProviderErrorKind::Unsupported);
    assert_eq!(
        kind(run(p.submit(&j, op_id(6)))),
        ProviderErrorKind::Unsupported
    );
    // Labels work on a label account and keep the key.
    let jl = ProviderCommand::new(
        op_id(7),
        j.clone(),
        ProviderAction::SetLabel {
            label: folder(WORK),
            present: true,
        },
    );
    assert_eq!(
        run(p.apply(&jl)).expect("label"),
        CommandOutcome {
            applied: true,
            new_key: None
        }
    );
    let jpayload = run(p.fetch_message(&j, FetchFields::Headers)).expect("fetch");
    assert_eq!(jpayload.key(), &jmap_key("M1"));

    // P20.26: a JMAP message is in every folder the move names; an IMAP one goes to the destination alone.
    let (_, jcursor) = bootstrap_all(&p, &j_ref());
    let away = ProviderCommand::new(
        op_id(21),
        j.clone(),
        ProviderAction::Move { to: folder(WORK) },
    );
    assert!(run(p.apply(&away)).expect("away").applied);
    let both = ProviderCommand::new(op_id(20), j, ProviderAction::Move { to: folder(INBOX) })
        .also_in(vec![folder(WORK)]);
    assert!(run(p.apply(&both)).expect("move").new_key.is_none());
    let (changes, _) = drain(&p, &j_ref(), jcursor);
    let at = changes.iter().rev().find_map(|c| match c {
        RemoteChange::Upsert(m) => Some(m.locations.clone()),
        RemoteChange::Vanished(_) => None,
    });
    assert_eq!(at, Some(vec![folder(INBOX), folder(WORK)]));

    // IMAP move: a new key in the destination folder (UIDPLUS), the old key is gone.
    let mv = ProviderCommand::new(
        op_id(8),
        r.clone(),
        ProviderAction::Move { to: folder(WORK) },
    );
    let out = run(p.apply(&mv)).expect("move");
    assert!(out.applied);
    let new_key = out.new_key.expect("new key after IMAP move");
    match &new_key {
        ProviderKey::Imap(k) => {
            assert_eq!(k.folder, folder(WORK));
            assert_eq!(k.account, acct(ACCT_A));
        }
        ProviderKey::Jmap(_) => panic!("IMAP stays IMAP"),
    }
    assert_eq!(
        kind(run(p.fetch_message(&r, FetchFields::Headers))),
        ProviderErrorKind::NotFound
    );
    let moved = ProviderRef::new(a_ref(), new_key.clone());
    let payload = run(p.fetch_message(&moved, FetchFields::Full)).expect("moved fetch");
    assert!(payload.flags().seen, "flags travel with the move");
    let (changes, _) = drain(&p, &a_ref(), cursor);
    assert_eq!(
        changes.iter().map(|c| c.key().clone()).collect::<Vec<_>>(),
        vec![imap_key(2), new_key]
    );
    assert!(matches!(changes[0], RemoteChange::Vanished(_)));

    // Archive and trash on IMAP move to the configured folders.
    let arch = ProviderCommand::new(
        op_id(9),
        ProviderRef::new(a_ref(), imap_key(3)),
        ProviderAction::Archive,
    );
    let k = run(p.apply(&arch)).expect("archive").new_key.expect("key");
    assert!(matches!(&k, ProviderKey::Imap(i) if i.folder == folder(ARCHIVE)));
    let trash = ProviderCommand::new(
        op_id(10),
        ProviderRef::new(a_ref(), imap_key(4)),
        ProviderAction::Trash,
    );
    let k = run(p.apply(&trash)).expect("trash").new_key.expect("key");
    assert!(matches!(&k, ProviderKey::Imap(i) if i.folder == folder(TRASH)));
}

#[test]
fn submission_is_deduplicated_by_operation_key() {
    let p = provider();
    let draft = ProviderRef::new(a_ref(), imap_key(5));
    assert_eq!(
        run(p.submit(&draft, op_id(1))).expect("submit"),
        SubmissionOutcome::Accepted
    );
    assert_eq!(
        run(p.submit(&draft, op_id(1))).expect("replay"),
        SubmissionOutcome::AlreadyAccepted
    );
    assert_eq!(p.sent_count(&a_ref()), 1);
    // The same key for a different draft is a conflict, never a second send.
    let other = ProviderRef::new(a_ref(), imap_key(4));
    assert_eq!(
        kind(run(p.submit(&other, op_id(1)))),
        ProviderErrorKind::Conflict
    );
    assert_eq!(p.sent_count(&a_ref()), 1);
    // A missing draft is not found.
    let missing = ProviderRef::new(a_ref(), imap_key(99));
    assert_eq!(
        kind(run(p.submit(&missing, op_id(2)))),
        ProviderErrorKind::NotFound
    );
}

#[test]
fn ambiguous_submission_reconciles_and_never_sends_twice() {
    let p = provider();
    p.script(
        &a_ref(),
        Op::Submit,
        ScriptedFailure::new(ProviderErrorKind::AmbiguousSubmission).effect(Effect::After),
    );
    let draft = ProviderRef::new(a_ref(), imap_key(5));
    let err = run(p.submit(&draft, op_id(1))).expect_err("ambiguous");
    assert_eq!(err.kind(), ProviderErrorKind::AmbiguousSubmission);
    assert_eq!(err.recovery(), RecoveryPolicy::Reconcile);
    assert!(!err.recovery().retries_automatically());
    assert_eq!(p.sent_count(&a_ref()), 1, "the message did go out");
    // A manual retry with the same key reconciles instead of resending.
    assert_eq!(
        run(p.submit(&draft, op_id(1))).expect("retry"),
        SubmissionOutcome::AlreadyAccepted
    );
    assert_eq!(p.sent_count(&a_ref()), 1);
}

#[test]
fn scripted_failures_fire_once_in_order_for_their_account_and_operation() {
    let p = provider();
    p.script(
        &a_ref(),
        Op::Changes,
        ScriptedFailure::new(ProviderErrorKind::RateLimited).retry_after(Duration::from_secs(30)),
    );
    p.script(
        &a_ref(),
        Op::Changes,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    p.script(
        &a_ref(),
        Op::Capabilities,
        ScriptedFailure::new(ProviderErrorKind::Unauthorized),
    );

    // Other operations and other accounts are unaffected by the Changes script.
    let (_, cursor) = bootstrap_all(&p, &a_ref());
    let (_, j_cursor) = bootstrap_all(&p, &j_ref());
    assert!(run(p.changes(&j_ref(), j_cursor)).is_ok());

    let e1 = run(p.changes(&a_ref(), cursor.clone())).expect_err("first scripted");
    assert_eq!(e1.kind(), ProviderErrorKind::RateLimited);
    assert_eq!(e1.retry_after(), Some(Duration::from_secs(30)));
    assert_eq!(e1.recovery(), RecoveryPolicy::RetryAfter);
    let e2 = run(p.changes(&a_ref(), cursor.clone())).expect_err("second scripted");
    assert_eq!(e2.kind(), ProviderErrorKind::Transient);
    assert_eq!(e2.retry_after(), None);
    assert_eq!(e2.recovery(), RecoveryPolicy::Backoff);
    assert!(run(p.changes(&a_ref(), cursor)).is_ok(), "script exhausted");

    let e3 = run(p.capabilities(&a_ref())).expect_err("auth");
    assert_eq!(e3.kind(), ProviderErrorKind::Unauthorized);
    assert_eq!(e3.recovery(), RecoveryPolicy::Reauthenticate);
    assert!(run(p.capabilities(&a_ref())).is_ok());
    assert_eq!(p.pending_failures(&a_ref()), 0);
}

#[test]
fn failure_before_the_effect_leaves_provider_state_untouched() {
    let p = provider();
    let (_, cursor) = bootstrap_all(&p, &a_ref());
    p.script(
        &a_ref(),
        Op::Apply,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    let r = ProviderRef::new(a_ref(), imap_key(1));
    let cmd = ProviderCommand::new(op_id(1), r.clone(), ProviderAction::SetFlagged(true));
    assert_eq!(kind(run(p.apply(&cmd))), ProviderErrorKind::Transient);
    assert!(
        !run(p.fetch_message(&r, FetchFields::Headers))
            .expect("fetch")
            .flags()
            .flagged
    );
    assert!(
        run(p.changes(&a_ref(), cursor.clone()))
            .expect("changes")
            .changes
            .is_empty()
    );
    // The retry of the same desired state applies once.
    assert!(run(p.apply(&cmd)).expect("retry").applied);
    // Effect::After on apply: applied at the provider, error reported; the replay is a no-op.
    p.script(
        &a_ref(),
        Op::Apply,
        ScriptedFailure::new(ProviderErrorKind::Transient).effect(Effect::After),
    );
    let seen = ProviderCommand::new(op_id(2), r.clone(), ProviderAction::SetSeen(true));
    assert_eq!(kind(run(p.apply(&seen))), ProviderErrorKind::Transient);
    assert!(!run(p.apply(&seen)).expect("replay").applied);
    let (changes, _) = drain(&p, &a_ref(), cursor);
    assert_eq!(changes.len(), 2);
}

#[test]
fn fetch_search_and_debug_output_never_leak_content() {
    let p = provider();
    let r = ProviderRef::new(a_ref(), imap_key(3));
    let headers = run(p.fetch_message(&r, FetchFields::Headers)).expect("headers");
    assert!(
        headers
            .raw()
            .starts_with(b"From: a@example.test\r\nSubject: Subject 3\r\n")
    );
    assert!(!String::from_utf8_lossy(headers.raw()).contains("body number"));
    let full = run(p.fetch_message(&r, FetchFields::Full)).expect("full");
    assert!(String::from_utf8_lossy(full.raw()).contains("body number 3 çğış"));
    let debug = format!("{full:?}");
    assert!(
        !debug.contains("body number") && !debug.contains("Subject 3"),
        "{debug}"
    );

    let q = ProviderQuery::new("number 4", 10);
    assert!(!format!("{q:?}").contains("number 4"));
    let hits = run(p.search(&a_ref(), q)).expect("search");
    assert_eq!(hits.hits, vec![imap_key(4)]);
    let all = run(p.search(&a_ref(), ProviderQuery::new("BODY NUMBER", 2))).expect("search");
    assert_eq!(
        all.hits,
        vec![imap_key(1), imap_key(2)],
        "limit, case-insensitive, key order"
    );
    // Search needs the capability.
    assert_eq!(
        kind(run(p.search(&j_ref(), ProviderQuery::new("jmap", 5)))),
        ProviderErrorKind::Unsupported
    );

    let (_, cursor) = bootstrap_all(&p, &a_ref());
    assert_eq!(format!("{cursor:?}"), "OpaqueCursor(<redacted>)");
    let page = run(p.changes(&a_ref(), cursor)).expect("page");
    assert!(
        !format!("{page:?}").contains("fake:"),
        "cursors stay redacted in pages"
    );

    let err =
        ProviderError::new(ProviderErrorKind::RateLimited).with_retry_after(Duration::from_secs(5));
    assert_eq!(err.to_string(), "provider error: rate_limited");
}

#[test]
fn the_fake_is_deterministic_across_instances() {
    fn trace(p: &FakeProvider) -> Vec<String> {
        p.script(
            &a_ref(),
            Op::Changes,
            ScriptedFailure::new(ProviderErrorKind::Transient),
        );
        let (keys, cursor) = bootstrap_all(p, &a_ref());
        p.deliver(&a_ref(), msg(imap_key(20), 9_000), raw("x", "y"));
        let mut out = vec![format!("{keys:?}"), cursor.expose().to_owned()];
        out.push(format!(
            "{:?}",
            run(p.changes(&a_ref(), cursor.clone())).map(|c| c.changes)
        ));
        let (changes, end) = drain(p, &a_ref(), cursor);
        out.push(format!("{changes:?}"));
        out.push(end.expose().to_owned());
        let mv = ProviderCommand::new(
            op_id(1),
            ProviderRef::new(a_ref(), imap_key(1)),
            ProviderAction::Move { to: folder(WORK) },
        );
        out.push(format!("{:?}", run(p.apply(&mv))));
        out
    }
    assert_eq!(trace(&provider()), trace(&provider()));
}

/// The trait is usable generically and its futures are `Send` (the worker runs adapters on a
/// multi-threaded runtime).
#[test]
fn adapter_futures_are_send() {
    fn assert_send<T: Send>(_: T) {}
    fn check<P: ProviderAdapter + Sync>(p: &P, a: &AccountRef, c: OpaqueCursor) {
        assert_send(p.capabilities(a));
        assert_send(p.bootstrap(a, None));
        assert_send(p.changes(a, c));
    }
    let p = provider();
    let (_, c) = bootstrap_all(&p, &a_ref());
    check(&p, &a_ref(), c);
}

#[test]
fn find_by_message_id_reads_the_folder_at_the_provider_and_returns_every_match() {
    // P8 review r3: the pre-submission Sent check asks the provider (never the synced state) which messages of a
    // folder carry a Message-ID. Not unique: every match comes back. Another folder, another id or another tenant's
    // account never matches.
    let p = provider();
    let sent = folder(ARCHIVE);
    let in_sent = |uid: u32, headers_only_in_raw: bool| {
        let mut m = msg(imap_key(uid), 5_000 + i64::from(uid));
        m.locations = vec![sent];
        let raw = if headers_only_in_raw {
            b"Message-ID: <dup@example.test>\r\nSubject: s\r\n\r\nbody\r\n".to_vec()
        } else {
            m.headers.message_id = Some("dup@example.test".to_owned());
            b"x".to_vec()
        };
        p.deliver(&a_ref(), m, raw);
    };
    assert!(
        run(p.find_by_message_id(&a_ref(), sent, "dup@example.test"))
            .expect("lookup")
            .is_empty()
    );
    in_sent(10, false);
    in_sent(11, true);
    let mut elsewhere = msg(imap_key(12), 6_000);
    elsewhere.headers.message_id = Some("dup@example.test".to_owned());
    p.deliver(&a_ref(), elsewhere, b"x".to_vec());
    assert_eq!(
        run(p.find_by_message_id(&a_ref(), sent, "dup@example.test")).expect("lookup"),
        vec![imap_key(10), imap_key(11)]
    );
    assert!(
        run(p.find_by_message_id(&a_ref(), sent, "other@example.test"))
            .expect("lookup")
            .is_empty()
    );
    assert!(
        run(p.find_by_message_id(&b_ref(), sent, "dup@example.test"))
            .expect("lookup")
            .is_empty()
    );
    let foreign = AccountRef::new(org(ORG_B), acct(ACCT_A));
    assert_eq!(
        kind(run(p.find_by_message_id(
            &foreign,
            sent,
            "dup@example.test"
        ))),
        ProviderErrorKind::NotFound
    );
    p.script(
        &a_ref(),
        Op::FindByMessageId,
        ScriptedFailure::new(ProviderErrorKind::Transient),
    );
    assert_eq!(
        kind(run(p.find_by_message_id(
            &a_ref(),
            sent,
            "dup@example.test"
        ))),
        ProviderErrorKind::Transient
    );
}

#[test]
fn find_by_message_id_treats_ids_differing_only_in_case_or_brackets_as_one() {
    // P8 review r2 (P8-R2-3): the reconciliation hash normalizes a Message-ID (`domain::mail::normalize_message_id`:
    // trimmed, without angle brackets, lowercased), so the provider lookup must match the same ids, or an older Sent
    // copy with `M8@…` would pass the pre-submission check of a draft with `m8@…` and later confirm it.
    let p = provider();
    let sent = folder(ARCHIVE);
    let mut upper = msg(imap_key(20), 7_000);
    upper.locations = vec![sent];
    upper.headers.message_id = Some("M8@Example.TEST".to_owned());
    p.deliver(&a_ref(), upper, b"x".to_vec());
    let mut raw_only = msg(imap_key(21), 7_001);
    raw_only.locations = vec![sent];
    p.deliver(
        &a_ref(),
        raw_only,
        b"Message-ID:  <M8@EXAMPLE.test> \r\nSubject: s\r\n\r\n".to_vec(),
    );
    for wanted in ["m8@example.test", "<m8@example.test>", " M8@example.TEST "] {
        assert_eq!(
            run(p.find_by_message_id(&a_ref(), sent, wanted)).expect("lookup"),
            vec![imap_key(20), imap_key(21)],
            "{wanted}"
        );
    }
    assert!(
        run(p.find_by_message_id(&a_ref(), sent, "m9@example.test"))
            .expect("lookup")
            .is_empty()
    );
}
