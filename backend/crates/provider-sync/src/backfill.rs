// SPDX-License-Identifier: AGPL-3.0-only
//! Staged history backfill (P8.07; blueprint §8.2, ADR-0007 priority lanes, I-06).
//!
//! The metadata of the whole mailbox arrives with the snapshot; the backfill is the low-priority pass
//! (backfill lane) that fetches each already-synced message transiently for the backend's body-based
//! work (classification catch-up) in stage order:
//!
//! 1. **recent** — received at or after [`BackfillPlan::recent_since`];
//! 2. **starred/flagged** — older and flagged;
//! 3. **user-selected history** — older, not flagged, received at or after `history_since` (when chosen);
//! 4. **full archive** — everything older, only when [`BackfillPlan::full_archive`] is on.
//!
//! The stages are disjoint, so no message is fetched twice; within a stage the newest goes first
//! ([`Position`] keyset: receive time, then key text). [`Backfill`] can be paused, resumed and
//! cancelled and reports [`BackfillProgress`]; its [`BackfillState`] is a plain value the job keeps
//! between runs. Bodies go to a [`BodySink`] in memory and are never stored (I-06). New mail never
//! waits for this: it is the live sync's job, in a higher lane. Mobile Wi-Fi/charging/storage warnings
//! belong to the client's offline scope, not here.

use std::future::Future;

use domain::error::ProviderErrorKind;
use domain::mail::Timestamp;
use provider_core::{AccountRef, FetchFields, ProviderAdapter, ProviderKey, ProviderRef};

use crate::engine::{BodySink, SyncError};
use crate::store::StoreError;

/// Default messages per backfill step.
pub const DEFAULT_BACKFILL_BATCH: u32 = 50;

/// A backfill stage.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum BackfillStage {
    /// Recent mail.
    Recent,
    /// Older starred/flagged mail.
    Flagged,
    /// Older mail back to the user-selected date.
    History,
    /// The rest of the archive (opt-in).
    Full,
}

/// Which rows a stage covers: `since <= received_at < before`, flagged or not.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct StageFilter {
    /// Inclusive lower bound.
    pub since: Option<Timestamp>,
    /// Exclusive upper bound.
    pub before: Option<Timestamp>,
    /// `Some(true)`: flagged only; `Some(false)`: not flagged only.
    pub flagged: Option<bool>,
}

impl StageFilter {
    /// `true` when a row with these values is in the stage.
    pub fn matches(&self, received_at: Timestamp, flagged: bool) -> bool {
        self.since.is_none_or(|s| received_at >= s)
            && self.before.is_none_or(|b| received_at < b)
            && self.flagged.is_none_or(|f| f == flagged)
    }
}

/// Keyset position inside a stage (descending): receive time, then the stored key text (byte order).
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Position {
    /// Receive time.
    pub received_at: Timestamp,
    /// `messages.provider_key` text.
    pub key: String,
}

/// One message to backfill.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackfillItem {
    /// The provider key to fetch.
    pub key: ProviderKey,
    /// Its keyset position.
    pub position: Position,
}

/// Where the backfill reads its candidates (the sync store's metadata).
pub trait BackfillSource {
    /// Up to `limit` items of `filter` strictly after `after`, newest first.
    fn backfill_page(
        &self,
        account: &AccountRef,
        filter: &StageFilter,
        after: Option<&Position>,
        limit: u32,
    ) -> impl Future<Output = Result<Vec<BackfillItem>, StoreError>> + Send;

    /// Number of items in `filter`.
    fn backfill_count(
        &self,
        account: &AccountRef,
        filter: &StageFilter,
    ) -> impl Future<Output = Result<u64, StoreError>> + Send;
}

/// The user's backfill choice.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BackfillPlan {
    /// Start of the recent window.
    pub recent_since: Timestamp,
    /// User-selected history start (older than `recent_since`), if any.
    pub history_since: Option<Timestamp>,
    /// Include the full archive.
    pub full_archive: bool,
    /// Messages per step (1–1,000).
    pub batch: u32,
}

impl BackfillPlan {
    /// A plan with only the recent and flagged stages.
    pub fn new(recent_since: Timestamp) -> Self {
        Self {
            recent_since,
            history_since: None,
            full_archive: false,
            batch: DEFAULT_BACKFILL_BATCH,
        }
    }

    /// The stages this plan runs, in order.
    pub fn stages(&self) -> Vec<BackfillStage> {
        let mut out = vec![BackfillStage::Recent, BackfillStage::Flagged];
        if self.history_since.is_some_and(|h| h < self.recent_since) {
            out.push(BackfillStage::History);
        }
        if self.full_archive {
            out.push(BackfillStage::Full);
        }
        out
    }

    fn history_floor(&self) -> Timestamp {
        match self.history_since {
            Some(h) if h < self.recent_since => h,
            _ => self.recent_since,
        }
    }

    /// The rows of `stage` (disjoint across stages).
    pub fn filter(&self, stage: BackfillStage) -> StageFilter {
        match stage {
            BackfillStage::Recent => StageFilter {
                since: Some(self.recent_since),
                before: None,
                flagged: None,
            },
            BackfillStage::Flagged => StageFilter {
                since: None,
                before: Some(self.recent_since),
                flagged: Some(true),
            },
            BackfillStage::History => StageFilter {
                since: Some(self.history_floor()),
                before: Some(self.recent_since),
                flagged: Some(false),
            },
            BackfillStage::Full => StageFilter {
                since: None,
                before: Some(self.history_floor()),
                flagged: Some(false),
            },
        }
    }
}

/// Run state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BackfillStatus {
    /// Steps fetch.
    Running,
    /// Steps do nothing until resumed.
    Paused,
    /// Stopped for good.
    Cancelled,
    /// Every stage finished.
    Done,
}

/// The persistent backfill position (kept by the job between runs).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackfillState {
    /// Index into [`BackfillPlan::stages`].
    pub stage: usize,
    /// Last position handled in the current stage.
    pub after: Option<Position>,
    /// Items handled in the current stage.
    pub stage_done: u64,
    /// Bodies handed to the sink so far.
    pub fetched: u64,
    /// Items skipped (gone at the provider).
    pub skipped: u64,
    /// Run state.
    pub status: BackfillStatus,
}

impl BackfillState {
    /// A fresh backfill.
    pub fn start() -> Self {
        Self {
            stage: 0,
            after: None,
            stage_done: 0,
            fetched: 0,
            skipped: 0,
            status: BackfillStatus::Running,
        }
    }

    /// The stage this state is in under `plan` (`None` once done or cancelled, or past the last stage).
    pub fn active_stage(&self, plan: &BackfillPlan) -> Option<BackfillStage> {
        match self.status {
            BackfillStatus::Running | BackfillStatus::Paused => {
                plan.stages().get(self.stage).copied()
            }
            BackfillStatus::Cancelled | BackfillStatus::Done => None,
        }
    }

    /// Progress under `plan`, given the item count of [`Self::active_stage`] (`0` when there is none).
    pub fn progress(&self, plan: &BackfillPlan, stage_total: u64) -> BackfillProgress {
        let stages = plan.stages().len();
        let stage = self.active_stage(plan);
        let stage_total = if stage.is_some() { stage_total } else { 0 };
        BackfillProgress {
            stage,
            stage_done: if stage.is_some() {
                self.stage_done.min(stage_total)
            } else {
                0
            },
            stage_total,
            stages_done: if self.status == BackfillStatus::Done {
                stages
            } else {
                self.stage.min(stages)
            },
            stages_total: stages,
            status: self.status,
        }
    }
}

/// Progress for the UI.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BackfillProgress {
    /// The current stage (`None` when done or cancelled).
    pub stage: Option<BackfillStage>,
    /// Items handled in the current stage.
    pub stage_done: u64,
    /// Items in the current stage.
    pub stage_total: u64,
    /// Finished stages.
    pub stages_done: usize,
    /// Stages in the plan.
    pub stages_total: usize,
    /// Run state.
    pub status: BackfillStatus,
}

/// What one step did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BackfillStep {
    /// Bodies fetched.
    pub fetched: u32,
    /// Items skipped (gone at the provider).
    pub skipped: u32,
    /// The step finished a stage.
    pub stage_finished: bool,
}

/// The staged backfill of one account.
pub struct Backfill<'a, P, S, B> {
    adapter: &'a P,
    source: &'a S,
    bodies: &'a B,
    account: AccountRef,
    plan: BackfillPlan,
    state: BackfillState,
}

impl<'a, P, S, B> Backfill<'a, P, S, B>
where
    P: ProviderAdapter + Sync,
    S: BackfillSource + Sync,
    B: BodySink + Sync,
{
    /// A backfill continuing from `state` (use [`BackfillState::start`] for a new one).
    pub fn new(
        adapter: &'a P,
        source: &'a S,
        bodies: &'a B,
        account: AccountRef,
        plan: BackfillPlan,
        state: BackfillState,
    ) -> Self {
        let mut plan = plan;
        plan.batch = plan.batch.clamp(1, 1_000);
        Self {
            adapter,
            source,
            bodies,
            account,
            plan,
            state,
        }
    }

    /// The state to keep.
    pub fn state(&self) -> &BackfillState {
        &self.state
    }

    /// Pauses (a no-op once cancelled or done).
    pub fn pause(&mut self) {
        if self.state.status == BackfillStatus::Running {
            self.state.status = BackfillStatus::Paused;
        }
    }

    /// Resumes a paused backfill where it stopped.
    pub fn resume(&mut self) {
        if self.state.status == BackfillStatus::Paused {
            self.state.status = BackfillStatus::Running;
        }
    }

    /// Cancels for good.
    pub fn cancel(&mut self) {
        if self.state.status != BackfillStatus::Done {
            self.state.status = BackfillStatus::Cancelled;
        }
    }

    fn current_stage(&self) -> Option<BackfillStage> {
        self.plan.stages().get(self.state.stage).copied()
    }

    /// Progress of the current stage.
    pub async fn progress(&self) -> Result<BackfillProgress, SyncError> {
        let stage_total = match self.state.active_stage(&self.plan) {
            Some(s) => {
                self.source
                    .backfill_count(&self.account, &self.plan.filter(s))
                    .await?
            }
            None => 0,
        };
        Ok(self.state.progress(&self.plan, stage_total))
    }

    /// Fetches the next batch. Paused, cancelled or done: nothing happens. A sink that wants no bodies
    /// ([`BodySink::wants_bodies`]): done at once, with no provider call. A provider failure other
    /// than a vanished message stops the step with the position of the last handled item kept, so the
    /// retry continues there.
    pub async fn step(&mut self) -> Result<BackfillStep, SyncError> {
        let mut report = BackfillStep::default();
        if self.state.status != BackfillStatus::Running {
            return Ok(report);
        }
        if !self.bodies.wants_bodies() {
            // P20.07c: nobody reads the bodies, so there is nothing to download and nothing left to do.
            self.state.stage = self.plan.stages().len();
            self.state.after = None;
            self.state.stage_done = 0;
            self.state.status = BackfillStatus::Done;
            report.stage_finished = true;
            return Ok(report);
        }
        let Some(stage) = self.current_stage() else {
            self.state.status = BackfillStatus::Done;
            return Ok(report);
        };
        let items = self
            .source
            .backfill_page(
                &self.account,
                &self.plan.filter(stage),
                self.state.after.as_ref(),
                self.plan.batch,
            )
            .await?;
        let full = items.len() >= self.plan.batch as usize;
        for item in items {
            let target = ProviderRef::new(self.account, item.key.clone());
            match self.adapter.fetch_message(&target, FetchFields::Full).await {
                Ok(payload) => {
                    self.bodies.accept(&target, payload);
                    report.fetched += 1;
                    self.state.fetched += 1;
                }
                Err(e) if e.kind() == ProviderErrorKind::NotFound => {
                    report.skipped += 1;
                    self.state.skipped += 1;
                }
                Err(e) => return Err(SyncError::Provider(e)),
            }
            self.state.after = Some(item.position);
            self.state.stage_done += 1;
        }
        if !full {
            report.stage_finished = true;
            self.state.stage += 1;
            self.state.after = None;
            self.state.stage_done = 0;
            if self.current_stage().is_none() {
                self.state.status = BackfillStatus::Done;
            }
        }
        Ok(report)
    }
}
