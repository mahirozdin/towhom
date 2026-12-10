// SPDX-License-Identifier: AGPL-3.0-only
//! Push/poll scheduling and reconnect backoff across the accounts a worker holds (P8.03; ADR-0007;
//! docs/architecture/providers.md).
//!
//! * [`push_budget`]: how many long-lived push connections (IMAP IDLE folders, one JMAP EventSource) an account
//!   gets inside its connection cap; one slot always stays free for commands (fetch, actions, send). The IMAP
//!   folder choice itself is `provider_imap::plan_watch` (INBOX, Drafts, Sent first).
//! * [`PollQueue`]: due times of every polled folder of every held account; a change hint makes a folder due at
//!   once. Intervals are spread with jitter so folders do not poll in lock step.
//! * [`Reconnect`]: per-account jittered exponential backoff (1 s → 5 min), never shorter than the provider's
//!   `Retry-After`, reset after a successful sync.
//!
//! Times are Unix ms passed in by the caller. Intervals are engineering defaults, not measured targets.

use std::collections::{BTreeSet, HashMap};

use domain::id::MailboxAccountId;
use provider_presets::Protocol;
use storage::jobs::Backoff;

/// Most IMAP folders an account watches with IDLE (INBOX, Drafts, Sent); the rest are polled.
pub const MAX_IDLE_FOLDERS: u16 = 3;

/// Default poll interval of a folder without push (ms).
pub const DEFAULT_POLL_MS: u64 = 2 * 60_000;

/// Reconnect backoff: 1 s → 5 min, `Retry-After` honoured up to 24 h.
pub const RECONNECT_BACKOFF: Backoff = Backoff {
    base_ms: 1_000,
    cap_ms: 5 * 60_000,
    max_retry_after_ms: 24 * 60 * 60_000,
};

/// Push connections an account may hold inside `account_cap`, keeping one connection for commands. IMAP: one
/// IDLE connection per folder, at most [`MAX_IDLE_FOLDERS`]. JMAP: one EventSource covers the account. Without
/// push support, or with a cap of 1, everything is polled (0).
pub fn push_budget(protocol: Protocol, push_supported: bool, account_cap: u16) -> u16 {
    if !push_supported {
        return 0;
    }
    let spare = account_cap.saturating_sub(1);
    match protocol {
        Protocol::Imap => spare.min(MAX_IDLE_FOLDERS),
        Protocol::Jmap => spare.min(1),
    }
}

type Key = (MailboxAccountId, String);

/// Due times of polled folders across accounts.
#[derive(Clone, Debug, Default)]
pub struct PollQueue {
    due: BTreeSet<(i64, Key)>,
    by_key: HashMap<Key, i64>,
}

impl PollQueue {
    /// An empty queue.
    pub fn new() -> Self {
        Self::default()
    }

    fn set(&mut self, key: Key, at_ms: i64) {
        if let Some(old) = self.by_key.insert(key.clone(), at_ms) {
            self.due.remove(&(old, key.clone()));
        }
        self.due.insert((at_ms, key));
    }

    /// Schedules the next poll of `folder` `interval_ms` after `now_ms`, shortened by up to 10 % with `jitter`
    /// in `[0, 1)` (out-of-range jitter is clamped; NaN counts as 0).
    pub fn schedule(
        &mut self,
        account: MailboxAccountId,
        folder: &str,
        interval_ms: u64,
        now_ms: i64,
        jitter: f64,
    ) {
        let jitter = if jitter.is_finite() {
            jitter.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let spread = (interval_ms as f64 * 0.1 * jitter) as u64;
        let delay = interval_ms.saturating_sub(spread).max(1);
        let at = now_ms.saturating_add(i64::try_from(delay).unwrap_or(i64::MAX));
        self.set((account, folder.to_owned()), at);
    }

    /// A change hint: `folder` is due at `now_ms` (never later than it already was).
    pub fn hint(&mut self, account: MailboxAccountId, folder: &str, now_ms: i64) {
        let key = (account, folder.to_owned());
        let at = self.by_key.get(&key).map_or(now_ms, |d| (*d).min(now_ms));
        self.set(key, at);
    }

    /// Removes and returns up to `limit` folders due at `now_ms`, earliest first. The caller reschedules each
    /// after its poll.
    pub fn take_due(&mut self, now_ms: i64, limit: usize) -> Vec<(MailboxAccountId, String)> {
        let mut out = Vec::new();
        while out.len() < limit {
            let Some(first) = self.due.first().cloned() else {
                break;
            };
            if first.0 > now_ms {
                break;
            }
            self.due.remove(&first);
            self.by_key.remove(&first.1);
            out.push(first.1);
        }
        out
    }

    /// Next due time, if any folder is scheduled.
    pub fn next_due(&self) -> Option<i64> {
        self.due.first().map(|(at, _)| *at)
    }

    /// Drops every folder of `account` (lease lost, disconnect).
    pub fn remove_account(&mut self, account: MailboxAccountId) {
        let keys: Vec<Key> = self
            .by_key
            .keys()
            .filter(|(a, _)| *a == account)
            .cloned()
            .collect();
        for k in keys {
            if let Some(at) = self.by_key.remove(&k) {
                self.due.remove(&(at, k));
            }
        }
    }

    /// Scheduled folders.
    pub fn len(&self) -> usize {
        self.by_key.len()
    }

    /// No folder scheduled.
    pub fn is_empty(&self) -> bool {
        self.by_key.is_empty()
    }
}

/// Reconnect state of one account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Reconnect {
    backoff: Backoff,
    failures: u32,
    not_before_ms: i64,
}

impl Default for Reconnect {
    fn default() -> Self {
        Self::new(RECONNECT_BACKOFF)
    }
}

impl Reconnect {
    /// Fresh state with `backoff`.
    pub fn new(backoff: Backoff) -> Self {
        Self {
            backoff,
            failures: 0,
            not_before_ms: i64::MIN,
        }
    }

    /// May the account connect at `now_ms`?
    pub fn ready(&self, now_ms: i64) -> bool {
        now_ms >= self.not_before_ms
    }

    /// Consecutive failures since the last success.
    pub fn failures(&self) -> u32 {
        self.failures
    }

    /// A failed connection or sync: returns the earliest next attempt (Unix ms). `jitter` in `[0, 1)`.
    pub fn failed(&mut self, now_ms: i64, retry_after_ms: Option<u64>, jitter: f64) -> i64 {
        self.failures = self.failures.saturating_add(1);
        let delay = self.backoff.delay_ms(self.failures, retry_after_ms, jitter);
        self.not_before_ms = now_ms.saturating_add(i64::try_from(delay).unwrap_or(i64::MAX));
        self.not_before_ms
    }

    /// A successful sync: the next failure starts from the base delay again.
    pub fn succeeded(&mut self) {
        self.failures = 0;
        self.not_before_ms = i64::MIN;
    }
}
