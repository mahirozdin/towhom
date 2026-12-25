// SPDX-License-Identifier: AGPL-3.0-only
//! What an account task and its heartbeat tell each other (P20.07a; `crate::process`).
//!
//! The task reports signs of progress (a provider command answered, a page or job committed, a phase finished) and
//! marks a running submission; the heartbeat reports a lost lease. Neither side ever cancels a call through this:
//! the task reads the lost flag at its next lease check ([`crate::account::AccountWorker::keep_lease`]).

use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

use provider_core::Progress;

/// The shared state of one driven account.
#[derive(Debug, Default)]
pub struct Vitals {
    lost: AtomicBool,
    submitting: AtomicBool,
    own: Progress,
    provider: OnceLock<Progress>,
}

impl Vitals {
    /// The provider's answers count as progress from now on ([`crate::connector::MailboxAdapter::progress`]).
    pub fn watch_provider(&self, progress: Progress) {
        let _ = self.provider.set(progress);
    }

    /// The task got somewhere.
    pub fn tick(&self) {
        self.own.tick();
    }

    /// Changes with every sign of progress.
    pub fn count(&self) -> u64 {
        self.own
            .count()
            .wrapping_add(self.provider.get().map_or(0, Progress::count))
    }

    /// The lease is gone: the task stops at its next lease check.
    pub fn lose(&self) {
        self.lost.store(true, Ordering::SeqCst);
    }

    /// Whether the lease is known to be gone.
    pub fn lost(&self) -> bool {
        self.lost.load(Ordering::SeqCst)
    }

    /// Marks a submission as running until the guard drops: ending the task meanwhile would leave a send whose outcome
    /// nobody knows.
    pub fn submission(&self) -> Submission<'_> {
        self.submitting.store(true, Ordering::SeqCst);
        Submission(self)
    }

    /// Whether a submission is running.
    pub fn submitting(&self) -> bool {
        self.submitting.load(Ordering::SeqCst)
    }
}

/// A running submission ([`Vitals::submission`]).
#[derive(Debug)]
pub struct Submission<'v>(&'v Vitals);

impl Drop for Submission<'_> {
    fn drop(&mut self) {
        // The tick first: a finished submission is progress, so the watchdog starts anew.
        self.0.tick();
        self.0.submitting.store(false, Ordering::SeqCst);
    }
}
