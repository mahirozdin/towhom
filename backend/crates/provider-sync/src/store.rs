// SPDX-License-Identifier: AGPL-3.0-only
//! The sync checkpoint and the persistence port of the sync engine (P8.06; blueprint §8.1–§8.3,
//! ADR-0006, ADR-0007).

use std::fmt;
use std::future::Future;

use domain::id::FolderId;
use provider_core::{AccountRef, OpaqueCursor, RemoteChange, RemoteMessage};

/// Where the provider → backend sync of one account stands.
#[derive(Clone, PartialEq, Eq)]
pub enum Stage {
    /// Paging the snapshot newest first. `next_page: None` = the first page is still to be read.
    Snapshot {
        /// The provider page token of the next page (it carries the snapshot's watermark).
        next_page: Option<OpaqueCursor>,
        /// Snapshot rows committed so far in this generation (the prefetch scope counts on it).
        rows: u64,
    },
    /// Replaying the changes after the watermark; more are waiting at the provider.
    Replay {
        /// The provider delta cursor.
        cursor: OpaqueCursor,
    },
    /// Caught up with the provider as of the last page (`more == false`).
    Live {
        /// The provider delta cursor.
        cursor: OpaqueCursor,
    },
}

impl fmt::Debug for Stage {
    // Provider cursors are opaque and redacted (`OpaqueCursor`'s own `Debug`).
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Snapshot { next_page, rows } => f
                .debug_struct("Snapshot")
                .field("next_page", next_page)
                .field("rows", rows)
                .finish(),
            Self::Replay { cursor } => f.debug_struct("Replay").field("cursor", cursor).finish(),
            Self::Live { cursor } => f.debug_struct("Live").field("cursor", cursor).finish(),
        }
    }
}

/// The stored sync position of one account: snapshot generation plus stage.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Checkpoint {
    /// Snapshot generation (blueprint §8.1). A refused page token or replay cursor starts the next
    /// one; rows the new snapshot does not see are dropped when it completes.
    pub generation: u64,
    /// The stage.
    pub stage: Stage,
}

impl Checkpoint {
    /// The first snapshot of a new account.
    pub fn start() -> Self {
        Self::snapshot(1)
    }

    /// The first page of snapshot `generation`.
    pub fn snapshot(generation: u64) -> Self {
        Self {
            generation,
            stage: Stage::Snapshot {
                next_page: None,
                rows: 0,
            },
        }
    }

    /// `true` once this generation's first (newest) page is committed: the inbox is usable without
    /// waiting for the full history or classification.
    pub fn inbox_ready(&self) -> bool {
        !matches!(
            self.stage,
            Stage::Snapshot {
                next_page: None,
                ..
            }
        )
    }

    /// `true` when the last changes page had nothing more waiting.
    pub fn caught_up(&self) -> bool {
        matches!(self.stage, Stage::Live { .. })
    }
}

/// Why a commit was refused. Nothing was written in any case except a lost reply
/// ([`StoreError::Unavailable`] can follow a commit that did land; the stored checkpoint decides).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum StoreError {
    /// The stored checkpoint is not the one this engine read: another writer moved it. Resume.
    Conflict,
    /// The worker's account lease is gone (fencing epoch, ADR-0007). Stop.
    Fenced,
    /// The store could not be reached or did not answer. Resume from the stored checkpoint.
    Unavailable,
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Conflict => "sync checkpoint moved",
            Self::Fenced => "account lease lost",
            Self::Unavailable => "sync store unavailable",
        })
    }
}

impl std::error::Error for StoreError {}

/// What a commit changed. Re-applying the same rows changes nothing and emits no event.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct Applied {
    /// New rows (one `created` event each).
    pub created: u32,
    /// Rows whose metadata changed (one `updated` event each, revision + 1).
    pub updated: u32,
    /// Rows removed (one `removed` event each).
    pub removed: u32,
    /// Rows already in the reported state.
    pub unchanged: u32,
}

/// The persistence port of the sync engine. Each commit is atomic: the rows, their change events and
/// the next checkpoint land together or not at all (`.claude/rules/sync-send.md`: cursor advance is
/// atomic with the metadata and event commit). A commit names the checkpoint it continues from and is
/// refused with [`StoreError::Conflict`] when the stored one differs, so a page is never committed
/// twice under two positions. Upserts are keyed by provider key and idempotent. The store never
/// receives a body (I-06).
pub trait SyncStore {
    /// The stored checkpoint of the account (`None` before its first commit).
    fn checkpoint(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = Result<Option<Checkpoint>, StoreError>> + Send;

    /// Upserts a snapshot page under `next.generation` and stores `next`. With `sweep` (the last page
    /// of a generation) rows of older generations that this snapshot did not return are removed.
    ///
    /// `unreadable` folders could not be read (P20.12), so the page says nothing about them: a row with a location there
    /// is not swept, and an upsert keeps the row's stored locations there.
    fn commit_snapshot_page(
        &self,
        account: &AccountRef,
        expected: Option<&Checkpoint>,
        messages: &[RemoteMessage],
        unreadable: &[FolderId],
        next: &Checkpoint,
        sweep: bool,
    ) -> impl Future<Output = Result<Applied, StoreError>> + Send;

    /// Applies provider changes in order (upsert / remove) under `next.generation` and stores `next`. `unreadable`: see
    /// [`Self::commit_snapshot_page`].
    fn commit_changes(
        &self,
        account: &AccountRef,
        expected: Option<&Checkpoint>,
        changes: &[RemoteChange],
        unreadable: &[FolderId],
        next: &Checkpoint,
    ) -> impl Future<Output = Result<Applied, StoreError>> + Send;
}
