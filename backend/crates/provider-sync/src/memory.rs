// SPDX-License-Identifier: AGPL-3.0-only
//! In-memory reference [`SyncStore`] (P8.06) for tests and development without a database.
//!
//! It has the semantics the PostgreSQL store (P8.07) must keep: per account (bound to its
//! organization, I-09) one checkpoint, metadata rows keyed by provider key, and an append-only event
//! log with one event per real change and a per-key revision that only moves forward. A commit is
//! all-or-nothing and refused when the stored checkpoint is not the expected one. Faults can be
//! injected: a commit that fails before it lands, one whose reply is lost after it landed, and a lost
//! lease. No body is ever accepted: rows are [`RemoteMessage`] metadata (I-06).

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::future::{Future, ready};
use std::sync::{Mutex, MutexGuard};

use domain::id::FolderId;
use provider_core::{AccountRef, ProviderKey, RemoteChange, RemoteMessage};

use crate::backfill::{BackfillItem, BackfillSource, Position, StageFilter};
use crate::key::key_text;
use crate::store::{Applied, Checkpoint, StoreError, SyncStore};

/// An injected commit fault.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Fault {
    /// The commit fails; nothing lands.
    BeforeCommit,
    /// The commit lands, then the reply is lost ([`StoreError::Unavailable`]).
    AfterCommit,
}

/// The kind of a change event.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum EventKind {
    /// A new row.
    Created,
    /// Changed metadata.
    Updated,
    /// The row was removed.
    Removed,
}

/// One change event.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct StoredEvent {
    /// Per-account sequence (1, 2, …).
    pub seq: u64,
    /// The row.
    pub key: ProviderKey,
    /// What happened.
    pub kind: EventKind,
    /// The row revision after the event (the last revision for `Removed`).
    pub revision: u64,
}

struct Row {
    meta: RemoteMessage,
    revision: u64,
    generation: u64,
}

#[derive(Default)]
struct AccountData {
    checkpoint: Option<Checkpoint>,
    rows: BTreeMap<ProviderKey, Row>,
    /// Last revision per key, kept after removal so a re-created row continues upward.
    revisions: BTreeMap<ProviderKey, u64>,
    events: Vec<StoredEvent>,
    faults: VecDeque<Fault>,
    fenced: bool,
}

impl AccountData {
    fn event(&mut self, key: &ProviderKey, kind: EventKind, revision: u64) {
        let seq = self.events.len() as u64 + 1;
        self.events.push(StoredEvent {
            seq,
            key: key.clone(),
            kind,
            revision,
        });
    }

    fn upsert(
        &mut self,
        meta: &RemoteMessage,
        unreadable: &[FolderId],
        generation: u64,
        applied: &mut Applied,
    ) {
        if let Some(row) = self.rows.get_mut(&meta.key) {
            row.generation = generation;
            let mut meta = meta.clone();
            for f in &row.meta.locations {
                if unreadable.contains(f) && !meta.locations.contains(f) {
                    meta.locations.push(*f);
                }
            }
            let places = |m: &RemoteMessage| m.locations.iter().copied().collect::<BTreeSet<_>>();
            if places(&row.meta) == places(&meta) {
                meta.locations.clone_from(&row.meta.locations);
            }
            if row.meta == meta {
                applied.unchanged += 1;
                return;
            }
            let key = meta.key.clone();
            row.meta = meta;
            row.revision += 1;
            let revision = row.revision;
            self.revisions.insert(key.clone(), revision);
            self.event(&key, EventKind::Updated, revision);
            applied.updated += 1;
        } else {
            let revision = self.revisions.get(&meta.key).copied().unwrap_or(0) + 1;
            self.rows.insert(
                meta.key.clone(),
                Row {
                    meta: meta.clone(),
                    revision,
                    generation,
                },
            );
            self.revisions.insert(meta.key.clone(), revision);
            self.event(&meta.key, EventKind::Created, revision);
            applied.created += 1;
        }
    }

    fn remove(&mut self, key: &ProviderKey, applied: &mut Applied) {
        match self.rows.remove(key) {
            Some(row) => {
                self.event(key, EventKind::Removed, row.revision);
                applied.removed += 1;
            }
            None => applied.unchanged += 1,
        }
    }

    /// Runs `apply` as one all-or-nothing commit on a copy-free path: checks first, then applies.
    fn commit(
        &mut self,
        expected: Option<&Checkpoint>,
        next: &Checkpoint,
        apply: impl FnOnce(&mut Self, &mut Applied),
    ) -> Result<Applied, StoreError> {
        if self.fenced {
            return Err(StoreError::Fenced);
        }
        if self.checkpoint.as_ref() != expected {
            return Err(StoreError::Conflict);
        }
        let fault = self.faults.pop_front();
        if fault == Some(Fault::BeforeCommit) {
            return Err(StoreError::Unavailable);
        }
        let mut applied = Applied::default();
        apply(self, &mut applied);
        self.checkpoint = Some(next.clone());
        match fault {
            Some(Fault::AfterCommit) => Err(StoreError::Unavailable),
            _ => Ok(applied),
        }
    }
}

/// The in-memory store.
#[derive(Default)]
pub struct MemoryStore {
    accounts: Mutex<HashMap<AccountRef, AccountData>>,
}

impl MemoryStore {
    /// An empty store.
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<AccountRef, AccountData>> {
        self.accounts.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn with<T>(&self, account: &AccountRef, f: impl FnOnce(&mut AccountData) -> T) -> T {
        f(self.lock().entry(*account).or_default())
    }

    /// Queues a fault for the account's next commit (faults fire in order, one per commit).
    pub fn fail_next_commit(&self, account: &AccountRef, fault: Fault) {
        self.with(account, |a| a.faults.push_back(fault));
    }

    /// The account's lease is lost: every later commit is [`StoreError::Fenced`].
    pub fn fence(&self, account: &AccountRef) {
        self.with(account, |a| a.fenced = true);
    }

    /// The stored checkpoint.
    pub fn stored_checkpoint(&self, account: &AccountRef) -> Option<Checkpoint> {
        self.lock().get(account).and_then(|a| a.checkpoint.clone())
    }

    /// The account's rows, sorted by provider key.
    pub fn messages(&self, account: &AccountRef) -> Vec<RemoteMessage> {
        self.lock()
            .get(account)
            .map(|a| a.rows.values().map(|r| r.meta.clone()).collect())
            .unwrap_or_default()
    }

    /// The account's change events in commit order.
    pub fn events(&self, account: &AccountRef) -> Vec<StoredEvent> {
        self.lock()
            .get(account)
            .map(|a| a.events.clone())
            .unwrap_or_default()
    }
}

impl SyncStore for MemoryStore {
    fn checkpoint(
        &self,
        account: &AccountRef,
    ) -> impl Future<Output = Result<Option<Checkpoint>, StoreError>> + Send {
        ready(Ok(self.stored_checkpoint(account)))
    }

    fn commit_snapshot_page(
        &self,
        account: &AccountRef,
        expected: Option<&Checkpoint>,
        messages: &[RemoteMessage],
        unreadable: &[FolderId],
        next: &Checkpoint,
        sweep: bool,
    ) -> impl Future<Output = Result<Applied, StoreError>> + Send {
        let generation = next.generation;
        ready(self.with(account, |a| {
            a.commit(expected, next, |a, applied| {
                for m in messages {
                    a.upsert(m, unreadable, generation, applied);
                }
                if sweep {
                    let stale: Vec<ProviderKey> = a
                        .rows
                        .iter()
                        .filter(|(_, r)| r.generation < generation)
                        .filter(|(_, r)| !r.meta.locations.iter().any(|f| unreadable.contains(f)))
                        .map(|(k, _)| k.clone())
                        .collect();
                    for key in stale {
                        a.remove(&key, applied);
                    }
                }
            })
        }))
    }

    fn commit_changes(
        &self,
        account: &AccountRef,
        expected: Option<&Checkpoint>,
        changes: &[RemoteChange],
        unreadable: &[FolderId],
        next: &Checkpoint,
    ) -> impl Future<Output = Result<Applied, StoreError>> + Send {
        let generation = next.generation;
        ready(self.with(account, |a| {
            a.commit(expected, next, |a, applied| {
                for change in changes {
                    match change {
                        RemoteChange::Upsert(m) => a.upsert(m, unreadable, generation, applied),
                        RemoteChange::Vanished(key) => a.remove(key, applied),
                    }
                }
            })
        }))
    }
}

impl BackfillSource for MemoryStore {
    fn backfill_page(
        &self,
        account: &AccountRef,
        filter: &StageFilter,
        after: Option<&Position>,
        limit: u32,
    ) -> impl Future<Output = Result<Vec<BackfillItem>, StoreError>> + Send {
        let mut items: Vec<BackfillItem> = self
            .messages(account)
            .into_iter()
            .filter(|m| filter.matches(m.received_at, m.flags.flagged))
            .map(|m| BackfillItem {
                position: Position {
                    received_at: m.received_at,
                    key: key_text(&m.key),
                },
                key: m.key,
            })
            .filter(|i| after.is_none_or(|a| i.position < *a))
            .collect();
        items.sort_by(|a, b| b.position.cmp(&a.position));
        items.truncate(limit as usize);
        ready(Ok(items))
    }

    fn backfill_count(
        &self,
        account: &AccountRef,
        filter: &StageFilter,
    ) -> impl Future<Output = Result<u64, StoreError>> + Send {
        let n = self
            .messages(account)
            .iter()
            .filter(|m| filter.matches(m.received_at, m.flags.flagged))
            .count();
        ready(Ok(n as u64))
    }
}
