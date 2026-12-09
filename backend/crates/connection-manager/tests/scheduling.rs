// SPDX-License-Identifier: AGPL-3.0-only
//! Connection limits, circuit breakers, push/poll scheduling and reconnect backoff (P8.03; ADR-0007;
//! docs/architecture/providers.md).
//!
//! Expected values come from ADR-0007 and the provider docs: per-account bounds from the preset table (Google 15
//! IMAP connections, engine default 4, Stalwart 4 JMAP requests), per-provider bounds as configured, breakers that
//! isolate provider outages (not account errors), IDLE for at most INBOX/Drafts/Sent with one connection left for
//! commands, and reconnect backoff 1 s → 5 min that respects `Retry-After` and resets after success.

use connection_manager::breaker::{BreakerConfig, BreakerState, Breakers, CircuitBreaker};
use connection_manager::limits::{ConnectionLimiter, LimitError, account_cap};
use connection_manager::schedule::{
    DEFAULT_POLL_MS, MAX_IDLE_FOLDERS, PollQueue, Reconnect, push_budget,
};
use domain::error::{PROVIDER_ERROR_KINDS, ProviderErrorKind};
use domain::id::MailboxAccountId;
use provider_presets::{PresetId, Protocol};

const T0: i64 = 1_796_803_200_000;

fn acct(n: u8) -> MailboxAccountId {
    format!("01900000-0000-7000-8000-0000000000{n:02x}")
        .parse()
        .expect("account")
}

#[test]
fn account_caps_follow_the_preset_table() {
    let gmail = PresetId::from_key("gmail").expect("gmail").preset();
    assert_eq!(account_cap(&gmail.limits, Protocol::Imap, None), 15);
    let other = PresetId::from_key("other").expect("other").preset();
    assert_eq!(account_cap(&other.limits, Protocol::Imap, None), 4);
    // JMAP: preset bound, else the session's maxConcurrentRequests, else one request at a time.
    assert_eq!(account_cap(&other.limits, Protocol::Jmap, Some(8)), 8);
    assert_eq!(account_cap(&other.limits, Protocol::Jmap, None), 1);
    assert_eq!(
        account_cap(&other.limits, Protocol::Jmap, Some(0)),
        1,
        "never 0"
    );
}

#[test]
fn limiter_enforces_account_and_provider_bounds_and_frees_on_drop() {
    let limiter = ConnectionLimiter::new(3).with_provider_cap("fastmail", 1);
    let (a, b, c) = (acct(1), acct(2), acct(3));

    let p1 = limiter.try_acquire("gmail", a, 2).expect("first");
    let p2 = limiter.try_acquire("gmail", a, 2).expect("second");
    assert_eq!(
        limiter.try_acquire("gmail", a, 2).err(),
        Some(LimitError::AccountFull)
    );
    assert_eq!(limiter.account_in_use(a), 2);
    let p3 = limiter.try_acquire("gmail", b, 2).expect("other account");
    assert_eq!(
        limiter.try_acquire("gmail", c, 2).err(),
        Some(LimitError::ProviderFull),
        "3 gmail connections on this worker"
    );
    // Another provider has its own bound.
    let f1 = limiter.try_acquire("fastmail", c, 4).expect("fastmail");
    assert_eq!(
        limiter.try_acquire("fastmail", b, 4).err(),
        Some(LimitError::ProviderFull)
    );
    assert_eq!(limiter.provider_in_use("gmail"), 3);

    drop(p2);
    assert_eq!(limiter.account_in_use(a), 1);
    let p4 = limiter.try_acquire("gmail", c, 2).expect("slot freed");
    drop((p1, p3, p4, f1));
    assert_eq!(limiter.account_in_use(a), 0);
    assert_eq!(limiter.provider_in_use("gmail"), 0);
    assert_eq!(limiter.provider_in_use("fastmail"), 0);

    // Shared across clones and threads: never more than the cap at once.
    let limiter = ConnectionLimiter::new(5);
    let held: Vec<_> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..16)
            .map(|i| {
                let l = limiter.clone();
                s.spawn(move || l.try_acquire("icloud", acct(10 + (i % 4)), 4).ok())
            })
            .collect();
        hs.into_iter()
            .filter_map(|h| h.join().expect("thread"))
            .collect()
    });
    assert_eq!(held.len(), 5);
    assert_eq!(limiter.provider_in_use("icloud"), 5);
}

#[test]
fn breaker_opens_on_outages_only_and_probes_after_the_open_period() {
    let cfg = BreakerConfig {
        failure_threshold: 3,
        open_ms: 10_000,
        max_open_ms: 25_000,
    };
    let mut b = CircuitBreaker::new(cfg);
    assert!(b.allow(T0));
    // Account-level answers prove the provider is up: they never open it and reset the streak.
    b.record(Some(ProviderErrorKind::Transient), T0);
    b.record(Some(ProviderErrorKind::Transient), T0);
    b.record(Some(ProviderErrorKind::Unauthorized), T0);
    b.record(Some(ProviderErrorKind::Transient), T0);
    b.record(Some(ProviderErrorKind::RateLimited), T0);
    assert_eq!(b.state(T0), BreakerState::Closed);
    b.record(Some(ProviderErrorKind::Transient), T0 + 1);
    assert_eq!(
        b.state(T0 + 1),
        BreakerState::Open {
            until_ms: T0 + 10_001
        }
    );
    assert!(!b.allow(T0 + 5_000));
    // Half-open: one probe only.
    assert!(b.allow(T0 + 10_001));
    assert!(!b.allow(T0 + 10_002), "second caller waits for the probe");
    // Failed probe → open for twice as long; then capped.
    b.record(Some(ProviderErrorKind::Transient), T0 + 10_100);
    assert_eq!(
        b.state(T0 + 10_100),
        BreakerState::Open {
            until_ms: T0 + 30_100
        }
    );
    assert!(b.allow(T0 + 30_100));
    b.record(Some(ProviderErrorKind::RateLimited), T0 + 30_200);
    assert_eq!(
        b.state(T0 + 30_200),
        BreakerState::Open {
            until_ms: T0 + 55_200
        },
        "capped at max_open_ms"
    );
    // Healthy probe closes it and resets the period.
    assert!(b.allow(T0 + 55_200));
    b.record(None, T0 + 55_300);
    assert_eq!(b.state(T0 + 55_300), BreakerState::Closed);
    for _ in 0..3 {
        b.record(Some(ProviderErrorKind::Transient), T0 + 60_000);
    }
    assert_eq!(
        b.state(T0 + 60_000),
        BreakerState::Open {
            until_ms: T0 + 70_000
        }
    );

    // Only transient and rate-limit errors are outages.
    for kind in PROVIDER_ERROR_KINDS {
        let mut b = CircuitBreaker::new(BreakerConfig {
            failure_threshold: 1,
            ..cfg
        });
        b.record(Some(kind), T0);
        let open = matches!(b.state(T0), BreakerState::Open { .. });
        assert_eq!(
            open,
            matches!(
                kind,
                ProviderErrorKind::Transient | ProviderErrorKind::RateLimited
            ),
            "{kind:?}"
        );
    }

    // Breakers are per provider: an outlook outage does not stop gmail.
    let mut all = Breakers::new(BreakerConfig {
        failure_threshold: 2,
        ..cfg
    });
    all.record("outlook", Some(ProviderErrorKind::Transient), T0);
    all.record("outlook", Some(ProviderErrorKind::Transient), T0);
    assert!(!all.allow("outlook", T0 + 1));
    assert!(all.allow("gmail", T0 + 1));
    assert_eq!(all.state("yahoo", T0), BreakerState::Closed);
}

#[test]
fn push_budget_keeps_a_command_connection() {
    assert_eq!(MAX_IDLE_FOLDERS, 3);
    assert_eq!(push_budget(Protocol::Imap, true, 15), 3);
    assert_eq!(push_budget(Protocol::Imap, true, 4), 3);
    assert_eq!(push_budget(Protocol::Imap, true, 3), 2);
    assert_eq!(
        push_budget(Protocol::Imap, true, 1),
        0,
        "one connection: poll"
    );
    assert_eq!(push_budget(Protocol::Imap, false, 15), 0, "no IDLE: poll");
    assert_eq!(push_budget(Protocol::Jmap, true, 4), 1, "one EventSource");
    assert_eq!(push_budget(Protocol::Jmap, true, 1), 0);
    assert_eq!(push_budget(Protocol::Jmap, false, 4), 0);
}

#[test]
fn poll_queue_orders_spreads_hints_and_drops_accounts() {
    assert_eq!(DEFAULT_POLL_MS, 120_000);
    let mut q = PollQueue::new();
    let (a, b) = (acct(1), acct(2));
    q.schedule(a, "Archive", 120_000, T0, 0.0);
    q.schedule(a, "Spam", 120_000, T0, 0.5); // 6 s earlier: 10 % spread × 0.5
    q.schedule(b, "Archive", 60_000, T0, 0.0);
    q.schedule(b, "Lists", 60_000, T0, f64::NAN);
    assert_eq!(q.len(), 4);
    assert_eq!(q.next_due(), Some(T0 + 60_000));
    assert!(q.take_due(T0 + 59_999, 10).is_empty());
    let due = q.take_due(T0 + 114_000, 10);
    assert_eq!(
        due,
        vec![
            (b, "Archive".to_owned()),
            (b, "Lists".to_owned()),
            (a, "Spam".to_owned())
        ]
    );
    assert_eq!(q.len(), 1);
    // Rescheduling replaces the old due time; a hint makes a folder due at once, never later.
    q.schedule(a, "Archive", 120_000, T0 + 100_000, 0.0);
    assert_eq!(q.len(), 1);
    assert_eq!(q.next_due(), Some(T0 + 220_000));
    q.hint(a, "Archive", T0 + 150_000);
    assert_eq!(
        q.take_due(T0 + 150_000, 10),
        vec![(a, "Archive".to_owned())]
    );
    q.schedule(a, "Archive", 120_000, T0, 0.0);
    q.hint(a, "Archive", T0 + 500_000);
    assert_eq!(q.next_due(), Some(T0 + 120_000), "a hint never delays");
    // The limit bounds one batch.
    q.hint(b, "Inbox2", T0);
    q.hint(b, "Inbox3", T0);
    assert_eq!(q.take_due(T0 + 200_000, 2).len(), 2);
    assert_eq!(q.len(), 1);
    // Losing an account's lease drops all its folders.
    q.schedule(a, "X", 1_000, T0, 0.0);
    q.schedule(b, "Y", 1_000, T0, 0.0);
    q.remove_account(a);
    assert_eq!(q.take_due(i64::MAX, 10), vec![(b, "Y".to_owned())]);
    assert!(q.is_empty());
}

#[test]
fn reconnect_backs_off_respects_retry_after_and_resets() {
    let mut r = Reconnect::default();
    assert!(r.ready(T0));
    // Equal jitter over min(5 min, 1 s · 2^(n-1)): jitter 0 → half the ceiling.
    assert_eq!(r.failed(T0, None, 0.0), T0 + 500);
    assert!(!r.ready(T0 + 499));
    assert!(r.ready(T0 + 500));
    assert_eq!(r.failed(T0, None, 0.0), T0 + 1_000);
    assert_eq!(r.failed(T0, None, 0.0), T0 + 2_000);
    for _ in 0..20 {
        r.failed(T0, None, 0.0);
    }
    assert_eq!(r.failed(T0, None, 0.0), T0 + 150_000, "ceiling 5 min");
    assert!((T0 + 150_000..T0 + 300_000).contains(&r.failed(T0, None, 0.999)));
    // Retry-After is a floor, clamped to 24 h.
    assert_eq!(r.failed(T0, Some(900_000), 0.0), T0 + 900_000);
    assert_eq!(r.failed(T0, Some(u64::MAX), 0.0), T0 + 24 * 60 * 60_000);
    assert_eq!(r.failures(), 27);
    r.succeeded();
    assert_eq!(r.failures(), 0);
    assert!(r.ready(T0));
    assert_eq!(
        r.failed(T0, None, 0.0),
        T0 + 500,
        "starts from the base again"
    );
}
