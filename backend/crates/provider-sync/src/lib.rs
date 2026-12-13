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
//! * [`memory::MemoryStore`] — the in-memory reference store for tests and development.
//! * [`pg::PgSyncStore`] (P8.07) — the PostgreSQL store: `messages` / `message_locations` / `threads`,
//!   `change_log` and the field-encrypted `sync_states` checkpoint in one fenced tenant transaction,
//!   plus the folder map from mailbox enumeration ([`folders`]).
//! * [`pipeline`] (P8.07, blueprint §8.3) — hint coalescing, the delta run, reconciliation policy.
//! * [`backfill`] (P8.07, blueprint §8.2) — staged history backfill with pause, resume, progress and
//!   cancel; [`backfill_job`] (P8.23) keeps it in its job record and serves the user's plan, pause, resume,
//!   cancel and progress.
//! * [`batch`] (P8.07, blueprint §3.4) — batch actions split per mailbox with partial success.
//! * [`threading`] (P8.08, blueprint §8.6) — provider thread id → header chain → normalized subject, as
//!   tenant-keyed hashes; threads are never merged across accounts.
//! * [`stream`] (P8.08, blueprint §8.6) — short-lived, scope-bound body and attachment streams with
//!   size, type and decompression-bomb limits; nothing is kept (I-06).
//! * [`send`] (P8.09, blueprint §8.5) — provider drafts and the send state machine: idempotent send
//!   requests in `operation_dedupe`, undo window, atomic claim/cancel, at-most-once automatic submission
//!   (`ambiguous_submission` and a crash mid-submission end in `unknown_outcome`, never a resend); stores
//!   [`send::MemorySendStore`] and [`pg::PgSendStore`].
//!
//! Provider cursors and page tokens stay inside the checkpoint (they are never shown to clients,
//! I-03); bodies are handed to a [`BodySink`] in memory and never reach the store (I-06).

pub mod backfill;
pub mod backfill_job;
pub mod batch;
mod engine;
pub mod folders;
pub mod key;
pub mod memory;
pub mod pg;
pub mod pipeline;
pub mod send;
mod store;
pub mod stream;
pub mod threading;

pub use engine::{
    BodySink, DEFAULT_PREFETCH_BODIES, InitialSync, NoBodies, StepReport, SyncConfig, SyncError,
};
pub use store::{Applied, Checkpoint, Stage, StoreError, SyncStore};
