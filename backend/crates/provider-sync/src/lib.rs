// SPDX-License-Identifier: AGPL-3.0-only
//! `provider-sync`: Sync cursors, leases, reconciliation and backfill.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). Implemented so far:
//!
//! * [`InitialSync`] (P8.06, blueprint §8.2, acceptance E05) — the provider → backend bootstrap of one
//!   account over any [`provider_core::ProviderAdapter`]: snapshot pages newest first under one
//!   watermark, scoped transient body prefetch, replay of the changes that arrived during the
//!   snapshot, and a stored [`Checkpoint`] so an interrupted bootstrap resumes duplicate-safe.
//! * [`SyncStore`] — the persistence port the engine commits through: every page or change batch is
//!   committed together with the next checkpoint in one atomic write, refused when the stored
//!   checkpoint moved ([`StoreError::Conflict`]) or the worker's lease is gone
//!   ([`StoreError::Fenced`]).
//! * [`memory::MemoryStore`] — the in-memory reference store for tests and development. The
//!   PostgreSQL store (`messages` / `change_log` / `sync_states` in one transaction) is P8.07.
//!
//! Provider cursors and page tokens stay inside the checkpoint (they are never shown to clients,
//! I-03); bodies are handed to a [`BodySink`] in memory and never reach the store (I-06).

mod engine;
pub mod memory;
mod store;

pub use engine::{
    BodySink, DEFAULT_PREFETCH_BODIES, InitialSync, NoBodies, StepReport, SyncConfig, SyncError,
};
pub use store::{Applied, Checkpoint, Stage, StoreError, SyncStore};
