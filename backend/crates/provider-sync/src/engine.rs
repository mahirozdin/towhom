// SPDX-License-Identifier: AGPL-3.0-only
//! The initial-sync engine (P8.06; blueprint §8.2, acceptance E05; docs/architecture/sync.md#initial-sync).
//!
//! One [`InitialSync::step`] reads one provider page and commits it with the next checkpoint:
//!
//! 1. **Snapshot** — `bootstrap` pages run newest first under one watermark (the provider's page token
//!    carries it). The first committed page is the newest mail: the inbox is usable before the full
//!    history and before any classification. The last page hands over the delta cursor taken before the
//!    first page and sweeps rows of older generations the snapshot no longer saw.
//! 2. **Replay** — `changes` from that watermark: mail that arrived, changed or vanished while the
//!    snapshot ran is applied after it (duplicates are normal and idempotent; nothing is missed).
//! 3. **Live** — the last page had nothing more waiting. Further steps keep reading `changes` (the delta
//!    pipeline, [`crate::pipeline`]); [`InitialSync::reconcile`] takes a controlled snapshot.
//!
//! A refused page token or replay cursor (`cursor_invalid`: UIDVALIDITY change, `cannotCalculateChanges`)
//! starts the next snapshot generation. Every other provider or store error is returned unchanged with
//! nothing committed past the stored checkpoint; the caller retries with a fresh engine
//! ([`InitialSync::resume`]), which continues from the stored checkpoint — re-reading a page whose
//! commit reply was lost is refused ([`StoreError::Conflict`]) or re-applied idempotently, never
//! committed twice.
//!
//! **Scoped bodies:** after a snapshot page is committed, the newest [`SyncConfig::prefetch_bodies`]
//! messages of the generation (the visible/prefetch items) are fetched once and handed to the
//! [`BodySink`] in memory (I-06); a sink that wants none ([`NoBodies`]) costs no fetch. A failed body fetch is counted and skipped; it never holds back
//! metadata.

use std::fmt;

use domain::error::ProviderErrorKind;
use provider_core::{
    AccountRef, FetchFields, MessagePayload, ProviderAdapter, ProviderError, ProviderRef,
};

use crate::store::{Applied, Checkpoint, Stage, StoreError, SyncStore};

/// Default prefetch scope: one first page of the §8.2 range (50–100 metadata rows).
pub const DEFAULT_PREFETCH_BODIES: u64 = 50;

/// Engine configuration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SyncConfig {
    prefetch_bodies: u64,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            prefetch_bodies: DEFAULT_PREFETCH_BODIES,
        }
    }
}

impl SyncConfig {
    /// How many of a generation's newest snapshot messages get a transient body fetch (0 = none).
    pub fn prefetch_bodies(self, count: u64) -> Self {
        Self {
            prefetch_bodies: count,
        }
    }
}

/// Receives prefetched bodies. The payload is transient: consume it in memory and drop it; never
/// write it to disk, a queue or a log (I-06).
pub trait BodySink {
    /// Whether this sink uses bodies at all (P20.07c). `false`: none is downloaded for it.
    fn wants_bodies(&self) -> bool {
        true
    }

    /// One fetched message.
    fn accept(&self, message: &ProviderRef, payload: MessagePayload);
}

/// A sink that wants no bodies: nothing is fetched.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoBodies;

impl BodySink for NoBodies {
    fn wants_bodies(&self) -> bool {
        false
    }

    fn accept(&self, _: &ProviderRef, _: MessagePayload) {}
}

/// A failed step. Nothing past the stored checkpoint was committed (except a lost reply, which the
/// stored checkpoint already reflects).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncError {
    /// The provider failed (§7.1 kind with its recovery policy and `Retry-After`).
    Provider(ProviderError),
    /// The store refused or failed the commit.
    Store(StoreError),
    /// The provider broke the adapter contract (a snapshot page with neither or both of
    /// `next_page` / `delta_cursor`).
    Contract,
}

impl fmt::Display for SyncError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Provider(e) => write!(f, "initial sync: {e}"),
            Self::Store(e) => write!(f, "initial sync: {e}"),
            Self::Contract => f.write_str("initial sync: provider broke the snapshot contract"),
        }
    }
}

impl std::error::Error for SyncError {}

impl From<ProviderError> for SyncError {
    fn from(e: ProviderError) -> Self {
        Self::Provider(e)
    }
}

impl From<StoreError> for SyncError {
    fn from(e: StoreError) -> Self {
        Self::Store(e)
    }
}

/// What one step did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StepReport {
    /// Rows the commit changed.
    pub applied: Applied,
    /// Bodies fetched and handed to the sink.
    pub bodies_fetched: u32,
    /// Bodies in scope whose fetch failed (skipped; metadata is committed regardless).
    pub bodies_skipped: u32,
    /// A refused token or cursor started a new snapshot generation (nothing committed this step).
    pub restarted: bool,
}

/// The initial sync of one account.
pub struct InitialSync<'a, P, S, B> {
    adapter: &'a P,
    store: &'a S,
    bodies: &'a B,
    account: AccountRef,
    config: SyncConfig,
    /// The checkpoint as stored (the `expected` of the next commit).
    stored: Option<Checkpoint>,
    /// Where the next step continues (differs from `stored` only after a restart).
    current: Checkpoint,
}

impl<'a, P, S, B> InitialSync<'a, P, S, B>
where
    P: ProviderAdapter + Sync,
    S: SyncStore + Sync,
    B: BodySink + Sync,
{
    /// Loads the account's stored checkpoint (or starts generation 1).
    pub async fn resume(
        adapter: &'a P,
        store: &'a S,
        bodies: &'a B,
        account: AccountRef,
        config: SyncConfig,
    ) -> Result<Self, SyncError> {
        let stored = store.checkpoint(&account).await?;
        let current = stored.clone().unwrap_or_else(Checkpoint::start);
        Ok(Self {
            adapter,
            store,
            bodies,
            account,
            config,
            stored,
            current,
        })
    }

    /// Where the engine stands.
    pub fn checkpoint(&self) -> &Checkpoint {
        &self.current
    }

    /// Reads and commits one page.
    pub async fn step(&mut self) -> Result<StepReport, SyncError> {
        match self.current.stage.clone() {
            Stage::Snapshot { next_page, rows } => self.snapshot_page(next_page, rows).await,
            Stage::Replay { cursor } | Stage::Live { cursor } => self.changes_page(cursor).await,
        }
    }

    /// Starts a reconciliation (blueprint §8.3: periodic and on reconnect): the next steps take a
    /// controlled snapshot as the next generation, then replay from its watermark. Rows stay as they are
    /// until that snapshot's last page, which drops only the rows the provider no longer has, so pending
    /// actions keep their targets meanwhile and only this account is touched (scoped resync). Returns
    /// `false` (nothing changes) while a snapshot is already running.
    pub fn reconcile(&mut self) -> bool {
        if matches!(self.current.stage, Stage::Snapshot { .. }) {
            return false;
        }
        self.current = Checkpoint::snapshot(self.current.generation + 1);
        true
    }

    fn restart(&mut self) -> StepReport {
        self.current = Checkpoint::snapshot(self.current.generation + 1);
        StepReport {
            restarted: true,
            ..StepReport::default()
        }
    }

    async fn snapshot_page(
        &mut self,
        token: Option<provider_core::OpaqueCursor>,
        rows: u64,
    ) -> Result<StepReport, SyncError> {
        let resumed = token.is_some();
        let page = match self.adapter.bootstrap(&self.account, token).await {
            Err(e) if resumed && e.kind() == ProviderErrorKind::CursorInvalid => {
                return Ok(self.restart());
            }
            r => r?,
        };
        let count = u64::try_from(page.messages.len()).unwrap_or(u64::MAX);
        let (stage, sweep) = match (page.next_page, page.delta_cursor) {
            (Some(next_page), None) => (
                Stage::Snapshot {
                    next_page: Some(next_page),
                    rows: rows.saturating_add(count),
                },
                false,
            ),
            (None, Some(cursor)) => (Stage::Replay { cursor }, true),
            _ => return Err(SyncError::Contract),
        };
        let next = Checkpoint {
            generation: self.current.generation,
            stage,
        };
        let applied = self
            .store
            .commit_snapshot_page(
                &self.account,
                self.stored.as_ref(),
                &page.messages,
                &page.unreadable,
                &next,
                sweep,
            )
            .await?;
        self.stored = Some(next.clone());
        self.current = next;

        // Scoped bodies: only the generation's newest `prefetch_bodies` messages, after the commit.
        let scope = if self.bodies.wants_bodies() {
            self.config.prefetch_bodies.saturating_sub(rows)
        } else {
            0
        };
        let scope = usize::try_from(scope).unwrap_or(usize::MAX);
        let mut report = StepReport {
            applied,
            ..StepReport::default()
        };
        for message in page.messages.iter().take(scope) {
            let target = ProviderRef::new(self.account, message.key.clone());
            match self.adapter.fetch_message(&target, FetchFields::Full).await {
                Ok(payload) => {
                    self.bodies.accept(&target, payload);
                    report.bodies_fetched += 1;
                }
                Err(_) => report.bodies_skipped += 1,
            }
        }
        Ok(report)
    }

    async fn changes_page(
        &mut self,
        cursor: provider_core::OpaqueCursor,
    ) -> Result<StepReport, SyncError> {
        let page = match self.adapter.changes(&self.account, cursor).await {
            Err(e) if e.kind() == ProviderErrorKind::CursorInvalid => return Ok(self.restart()),
            r => r?,
        };
        let stage = if page.more {
            Stage::Replay {
                cursor: page.cursor,
            }
        } else {
            Stage::Live {
                cursor: page.cursor,
            }
        };
        let next = Checkpoint {
            generation: self.current.generation,
            stage,
        };
        let applied = self
            .store
            .commit_changes(
                &self.account,
                self.stored.as_ref(),
                &page.changes,
                &page.unreadable,
                &next,
            )
            .await?;
        self.stored = Some(next.clone());
        self.current = next;
        Ok(StepReport {
            applied,
            ..StepReport::default()
        })
    }
}
