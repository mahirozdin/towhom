// SPDX-License-Identifier: AGPL-3.0-only
//! The delta pipeline (P8.07; blueprint §8.3, docs/architecture/sync.md#real-time-reconciliation-and-idempotency).
//!
//! * **Hints, not truth:** an IDLE / EventSource / push / poll signal only asks for a run. [`HintGate`]
//!   coalesces them per account: one run at a time, any number of hints during a run become exactly one
//!   follow-up run. Duplicate, late and lost hints are harmless: the run reads the provider's own delta
//!   from the stored cursor, and a lost hint is covered by the next poll or reconciliation.
//! * **Delta run:** [`sync_until_caught_up`] steps the engine (each page committed atomically with its
//!   cursor, metadata and change events) until the provider has nothing more waiting, bounded by a
//!   page budget so one account cannot starve the worker. The worker steps the engine itself
//!   ([`RunReport::record`]) and runs the user's work between and during the steps (P20.06).
//! * **Reconciliation:** [`ReconcilePolicy`] says when a periodic or on-reconnect reconciliation is due;
//!   [`crate::InitialSync::reconcile`] runs it as a controlled snapshot generation. A refused cursor
//!   (`cursor_invalid`: UIDVALIDITY change, `cannotCalculateChanges`, expired state) takes the same
//!   path on its own. Both are scoped to one account and keep pending actions (rows stay until the new
//!   snapshot's last page; the action tables are never touched).

use std::sync::Mutex;

use provider_core::ProviderAdapter;

use crate::engine::{BodySink, InitialSync, StepReport, SyncError};
use crate::store::{Applied, Checkpoint, SyncStore};

/// Default page budget of one delta run.
pub const DEFAULT_MAX_PAGES: u32 = 64;

/// Per-account hint coalescing.
#[derive(Debug, Default)]
pub struct HintGate {
    state: Mutex<(bool, bool)>,
}

impl HintGate {
    /// A gate with no run.
    pub fn new() -> Self {
        Self::default()
    }

    /// A hint arrived. `true`: start a run now. `false`: a run is going on; one follow-up is queued.
    pub fn hint(&self) -> bool {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if s.0 {
            s.1 = true;
            false
        } else {
            s.0 = true;
            true
        }
    }

    /// The run ended. `true`: hints came in meanwhile; run again (the gate stays taken). `false`: idle.
    pub fn finished(&self) -> bool {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if s.1 {
            s.1 = false;
            true
        } else {
            s.0 = false;
            false
        }
    }

    /// `true` while a run is going on.
    pub fn running(&self) -> bool {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).0
    }
}

/// When to reconcile.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReconcilePolicy {
    every_ms: i64,
}

impl ReconcilePolicy {
    /// Periodic reconciliation every `every_ms` milliseconds (at least one second).
    pub fn every(every_ms: i64) -> Self {
        Self {
            every_ms: every_ms.max(1_000),
        }
    }

    /// `true` when a reconciliation is due: the connection was re-established, none ever ran, or the
    /// last one is at least the period old (a clock that went backwards counts as due).
    pub fn due(&self, last_reconciled_ms: Option<i64>, now_ms: i64, reconnected: bool) -> bool {
        match last_reconciled_ms {
            _ if reconnected => true,
            None => true,
            Some(last) => now_ms < last || now_ms - last >= self.every_ms,
        }
    }
}

/// What one delta run did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RunReport {
    /// Provider pages read.
    pub pages: u32,
    /// Rows changed, summed over the pages.
    pub applied: Applied,
    /// A refused cursor started a new snapshot generation during the run.
    pub restarted: bool,
    /// The provider had nothing more waiting at the end (`false`: the page budget ran out first).
    pub caught_up: bool,
}

impl RunReport {
    /// Adds one step, after which the engine stands at `checkpoint`. The run is over once [`Self::caught_up`] is set.
    pub fn record(&mut self, step: &StepReport, checkpoint: &Checkpoint) {
        self.pages += 1;
        self.restarted |= step.restarted;
        self.applied.created += step.applied.created;
        self.applied.updated += step.applied.updated;
        self.applied.removed += step.applied.removed;
        self.applied.unchanged += step.applied.unchanged;
        self.caught_up = !step.restarted && checkpoint.caught_up();
    }
}

/// Steps `engine` until it is caught up with the provider or `max_pages` pages were read. An error
/// leaves everything committed so far in place; the caller retries with a fresh engine.
pub async fn sync_until_caught_up<P, S, B>(
    engine: &mut InitialSync<'_, P, S, B>,
    max_pages: u32,
) -> Result<RunReport, SyncError>
where
    P: ProviderAdapter + Sync,
    S: SyncStore + Sync,
    B: BodySink + Sync,
{
    let mut report = RunReport::default();
    while report.pages < max_pages.max(1) && !report.caught_up {
        let step = engine.step().await?;
        report.record(&step, engine.checkpoint());
    }
    Ok(report)
}
