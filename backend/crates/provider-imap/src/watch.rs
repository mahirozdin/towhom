// SPDX-License-Identifier: AGPL-3.0-only
//! Which folders are watched how, and the per-folder watch loop (blueprint §7.5: IDLE on INBOX and a
//! bounded set of folders per connection, reconnect with backoff, polling for the rest).
//!
//! * [`plan_watch`]: INBOX, then Drafts (scheduled send depends on provider drafts), then Sent get IDLE —
//!   one connection each, at most `max_idle` — when the server has IDLE; every other selectable folder is
//!   polled.
//! * [`PollScheduler`]: when each polled folder is due; a hint (a `STATUS` notice, a reconnect) makes one due
//!   at once.
//! * [`watch_folder`]: connect → delta → IDLE (or sleep for the poll interval) → delta …; every IDLE end runs
//!   a delta. A transient failure (drop, timeout, throttling) reconnects after [`Backoff`] and the first
//!   thing after a reconnect is a delta, so changes pushed while the connection was down are not lost; a
//!   permanent failure (credentials, permissions, TLS) stops the loop for a person to fix.
//!
//! Intervals are engineering defaults, not measured targets; latency is provider-dependent and shown as such.

use std::collections::BTreeMap;
use std::future::Future;
use std::time::{Duration, Instant};

use provider_core::ProviderErrorKind;

use crate::capability::ImapCapabilities;
use crate::delta::{DeltaOutcome, DeltaStrategy, FolderCursor, FolderTarget, KnownMessages};
use crate::error::ImapError;
use crate::idle::Backoff;
use crate::mailbox::{Mailbox, MailboxName, SpecialUse};
use crate::session::ImapSession;

/// The folders to IDLE on and the folders to poll.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WatchPlan {
    /// One IDLE connection each, in priority order.
    pub idle: Vec<MailboxName>,
    /// Polled by the [`PollScheduler`].
    pub poll: Vec<MailboxName>,
}

/// Plans IDLE for at most `max_idle` folders (INBOX, Drafts, Sent first) when the server supports IDLE;
/// every other selectable folder is polled.
pub fn plan_watch(mailboxes: &[Mailbox], caps: &ImapCapabilities, max_idle: usize) -> WatchPlan {
    let selectable: Vec<&Mailbox> = mailboxes.iter().filter(|m| m.selectable()).collect();
    let rank = |m: &Mailbox| {
        if m.name().is_inbox() {
            0
        } else {
            match m.special_use() {
                Some(SpecialUse::Drafts) => 1,
                Some(SpecialUse::Sent) => 2,
                _ => 3,
            }
        }
    };
    let mut plan = WatchPlan::default();
    let budget = if caps.has("IDLE") { max_idle } else { 0 };
    let mut ordered = selectable.clone();
    ordered.sort_by_key(|m| rank(m));
    for m in ordered {
        if rank(m) < 3 && plan.idle.len() < budget {
            plan.idle.push(m.name().clone());
        }
    }
    plan.poll = selectable
        .into_iter()
        .map(|m| m.name().clone())
        .filter(|n| !plan.idle.contains(n))
        .collect();
    plan
}

/// When each polled folder is due next.
#[derive(Clone, Debug)]
pub struct PollScheduler {
    interval: Duration,
    next: BTreeMap<MailboxName, Instant>,
}

impl PollScheduler {
    /// Every folder is due at `now` (the first delta runs at once).
    pub fn new<I: IntoIterator<Item = MailboxName>>(
        folders: I,
        interval: Duration,
        now: Instant,
    ) -> Self {
        Self {
            interval,
            next: folders.into_iter().map(|f| (f, now)).collect(),
        }
    }

    /// Folders due at `now`, most overdue first.
    pub fn due(&self, now: Instant) -> Vec<MailboxName> {
        let mut due: Vec<(&MailboxName, &Instant)> =
            self.next.iter().filter(|(_, t)| **t <= now).collect();
        due.sort_by_key(|(n, t)| (**t, (*n).clone()));
        due.into_iter().map(|(n, _)| n.clone()).collect()
    }

    /// `folder` was polled at `now`: due again one interval later.
    pub fn polled(&mut self, folder: &MailboxName, now: Instant) {
        if let Some(t) = self.next.get_mut(folder) {
            *t = now + self.interval;
        }
    }

    /// A change hint for `folder`: due at once.
    pub fn hint(&mut self, folder: &MailboxName, now: Instant) {
        if let Some(t) = self.next.get_mut(folder) {
            *t = (*t).min(now);
        }
    }

    /// The earliest due time (to sleep until).
    pub fn next_wakeup(&self) -> Option<Instant> {
        self.next.values().min().copied()
    }
}

/// Watch-loop settings (engineering defaults).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WatchConfig {
    /// One IDLE's bound before it is re-issued (default 10 min, below RFC 2177's 29 min and common NAT
    /// idle timeouts).
    pub idle_max: Duration,
    /// Poll interval when the server has no IDLE (default 2 min).
    pub poll_interval: Duration,
    /// Delta method.
    pub strategy: DeltaStrategy,
}

impl Default for WatchConfig {
    fn default() -> Self {
        Self {
            idle_max: Duration::from_secs(600),
            poll_interval: Duration::from_secs(120),
            strategy: DeltaStrategy::Auto,
        }
    }
}

/// Opens an authenticated session (connect through the egress guard + login with vault credentials).
pub trait SessionFactory {
    /// A new logged-in session.
    fn open(&self) -> impl Future<Output = crate::Result<ImapSession>> + Send;
}

/// The backend side of one folder: its cursor and known messages, and the commit of a delta (metadata,
/// tombstones, change events and cursor in one transaction).
pub trait FolderSink {
    /// Commit failure.
    type Error;
    /// The committed cursor and known messages of the folder.
    fn state(
        &mut self,
    ) -> impl Future<Output = Result<(Option<FolderCursor>, KnownMessages), Self::Error>> + Send;
    /// Commits one outcome atomically.
    fn commit(
        &mut self,
        outcome: DeltaOutcome,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

/// Why the watch loop ended without being stopped.
#[derive(Debug, PartialEq, Eq)]
pub enum WatchError<E> {
    /// A permanent provider failure (credentials, permission, TLS, unsupported).
    Provider(ImapError),
    /// The sink failed.
    Sink(E),
}

/// Counters of a finished watch.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WatchReport {
    /// Sessions opened.
    pub connections: u32,
    /// Outcomes committed.
    pub deltas: u32,
    /// IDLE rounds that ended in a change notice.
    pub hints: u32,
    /// Connections lost after they were established (IDLE drops included).
    pub drops: u32,
}

fn retryable(e: &ImapError) -> bool {
    matches!(
        e.kind(),
        ProviderErrorKind::Transient | ProviderErrorKind::RateLimited
    )
}

/// The default reconnect backoff: 1 s up to 5 min, jittered (as the client outbox, docs/architecture/sync.md).
pub fn default_backoff() -> Backoff {
    Backoff::with_random_seed(Duration::from_secs(1), Duration::from_secs(300))
}

/// Watches one folder until `stop` resolves (→ `Ok(report)`) or a permanent failure (→ `Err`).
pub async fn watch_folder<F, S>(
    factory: &F,
    target: &FolderTarget,
    sink: &mut S,
    config: WatchConfig,
    backoff: &mut Backoff,
    stop: impl Future<Output = ()>,
) -> Result<WatchReport, WatchError<S::Error>>
where
    F: SessionFactory,
    S: FolderSink,
{
    let mut report = WatchReport::default();
    tokio::pin!(stop);
    loop {
        let opened = tokio::select! {
            biased;
            () = &mut stop => return Ok(report),
            r = factory.open() => r,
        };
        match opened {
            Ok(mut session) => {
                report.connections += 1;
                let err = loop {
                    let (cursor, known) = sink.state().await.map_err(WatchError::Sink)?;
                    let outcome = tokio::select! {
                        biased;
                        () = &mut stop => return Ok(report),
                        r = session.delta(target, cursor.as_ref(), &known, config.strategy) => r,
                    };
                    match outcome {
                        Ok(o) => {
                            sink.commit(o).await.map_err(WatchError::Sink)?;
                            report.deltas += 1;
                            backoff.reset();
                        }
                        Err(e) => break e,
                    }
                    if session.supports_idle() {
                        let ev = tokio::select! {
                            biased;
                            () = &mut stop => return Ok(report),
                            r = session.idle(config.idle_max) => r,
                        };
                        match ev {
                            Ok(crate::IdleEvent::Changed) => report.hints += 1,
                            Ok(crate::IdleEvent::Timeout) => {}
                            Err(e) => break e,
                        }
                    } else {
                        tokio::select! {
                            biased;
                            () = &mut stop => return Ok(report),
                            () = tokio::time::sleep(config.poll_interval) => {}
                        }
                    }
                };
                if !retryable(&err) {
                    return Err(WatchError::Provider(err));
                }
                report.drops += 1;
            }
            Err(e) if retryable(&e) => {}
            Err(e) => return Err(WatchError::Provider(e)),
        }
        let delay = backoff.next_delay();
        tokio::select! {
            biased;
            () = &mut stop => return Ok(report),
            () = tokio::time::sleep(delay) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mb(name: &str, attrs: &[&str]) -> Mailbox {
        Mailbox::from_list(
            attrs.iter().map(|a| a.to_string()).collect(),
            Some(b'/'),
            name.as_bytes().to_vec(),
        )
    }

    fn names(v: &[MailboxName]) -> Vec<String> {
        v.iter()
            .map(|n| String::from_utf8_lossy(n.as_bytes()).into_owned())
            .collect()
    }

    #[test]
    fn plan_prioritizes_inbox_drafts_sent_and_polls_the_rest() {
        let boxes = [
            mb("Archive", &["\\Archive"]),
            mb("Sent", &["\\Sent"]),
            mb("[Gmail]", &["\\Noselect"]),
            mb("Drafts", &["\\Drafts"]),
            mb("INBOX", &[]),
            mb("Work", &[]),
        ];
        let idle = ImapCapabilities::from_atoms(["IMAP4rev1", "IDLE"]);
        let plan = plan_watch(&boxes, &idle, 2);
        assert_eq!(names(&plan.idle), ["INBOX", "Drafts"]);
        assert_eq!(names(&plan.poll), ["Archive", "Sent", "Work"]);
        let plan = plan_watch(&boxes, &idle, 10);
        assert_eq!(
            names(&plan.idle),
            ["INBOX", "Drafts", "Sent"],
            "bounded to the priority set"
        );
        let legacy = ImapCapabilities::from_atoms(["IMAP4rev1"]);
        let plan = plan_watch(&boxes, &legacy, 3);
        assert!(plan.idle.is_empty());
        assert_eq!(
            plan.poll.len(),
            5,
            "every selectable folder is polled without IDLE"
        );
    }

    #[test]
    fn poll_scheduler() {
        let t0 = Instant::now();
        let a = MailboxName::new("A");
        let b = MailboxName::new("B");
        let mut s = PollScheduler::new([a.clone(), b.clone()], Duration::from_secs(60), t0);
        assert_eq!(s.due(t0), [a.clone(), b.clone()]);
        s.polled(&a, t0);
        s.polled(&b, t0 + Duration::from_secs(10));
        assert!(s.due(t0 + Duration::from_secs(59)).is_empty());
        assert_eq!(
            s.due(t0 + Duration::from_secs(60)),
            std::slice::from_ref(&a)
        );
        assert_eq!(s.next_wakeup(), Some(t0 + Duration::from_secs(60)));
        s.hint(&b, t0 + Duration::from_secs(20));
        assert_eq!(
            s.due(t0 + Duration::from_secs(20)),
            std::slice::from_ref(&b)
        );
        s.hint(&MailboxName::new("unknown"), t0);
        assert_eq!(s.due(t0 + Duration::from_secs(61)), [b, a]);
    }
}
