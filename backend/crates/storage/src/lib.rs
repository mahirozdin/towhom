// SPDX-License-Identifier: AGPL-3.0-only
//! `storage`: Database access and the encrypted credential vault (blueprint §18.1; ADR-0005, I-06, I-10).
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md).
//!
//! P5.02: the PostgreSQL connection pool (SQLx) and the migration runner. Migrations live in
//! `backend/migrations/` as reversible `<version>_<name>.up.sql` / `.down.sql` pairs and are embedded into the
//! binary at compile time; [`migrate`] applies the pending ones under SQLx's advisory lock, so two processes
//! starting together never run a migration twice. Row conventions every table follows (`timestamptz`,
//! server-owned `revision BIGINT`, final tombstones) come from the first migration; the test harness
//! ([`harness`], feature `harness`) proves each migration fresh, as an upgrade with data and reversed.
//!
//! P5.05: [`field`] encrypts content-derived PII columns (`*_enc`) and makes the tenant-scoped keyed lookup
//! hashes (`*_hash`) of the mailbox and message metadata tables; the vault role and table separation live in the
//! migration (`provider_secrets` is reachable only by [`VAULT_ROLE`]).
//!
//! P5.06: the remaining blueprint §9.4 tables; [`APPEND_ONLY_TABLES`] are written once and never changed by the
//! application (trigger + grants, checked by the harness lint).
//!
//! P5.08: [`vault`] is the credential vault (I-10): envelope encryption under a KMS / file key-encryption key, the
//! single writer of `provider_secrets` through [`VAULT_ROLE`], and decryption only with the `vault-open` feature,
//! which only connection-manager enables.
//!
//! P5.10: [`jobs`] is the leased job queue and transactional outbox (ADR-0007): enqueue in the caller's tenant
//! transaction with per-account coalescing, cross-tenant claiming through the [`JOB_SCHEDULER_ROLE`] functions with
//! fencing tokens, priority lanes, jittered backoff with `Retry-After`, and ID-only dead letters.
//!
//! P5.11: [`changes`] is the per-account change feed: monotonic `change_seq` handed out in commit order under the
//! account's `change_feed_heads` row lock, event-ID dedupe, content-free payloads, pages after a position with a
//! pruned floor (`reset_required`), and a commit-time `NOTIFY` for the live channel.
//!
//! P5.15: [`audit`] is the audit writer (append-only `audit_events`, §9.3 fields as codes and IDs only, in the
//! caller's tenant transaction) and the audited least-privilege operator path ([`audit::OPERATOR_ROLE`]).
//!
//! P16.02: [`backup`] writes and restores encrypted backups (metadata, sealed vault rows, billing) and re-applies
//! the tombstones, revocations and hard deletes of newer replay sets on restore (ADR-0015).
//!
//! P14.13: [`webhook_outbox`] writes webhook events and their deliveries in the caller's tenant transaction
//! (transactional outbox) for every emitter: sync, send, classification and the service layer.

use sqlx::migrate::{MigrateError, Migrator};
use sqlx::postgres::{PgPool, PgPoolOptions};

pub mod audit;
pub mod backup;
pub mod changes;
pub mod field;
#[cfg(feature = "harness")]
pub mod harness;
pub mod jobs;
pub mod vault;
pub mod webhook_outbox;

/// Database role of the API and workers (group role of their login roles): every metadata table, never
/// `provider_secrets`.
pub const APP_ROLE: &str = "towhom_app";
/// Database role of the credential vault: `provider_secrets` and `byok_secrets` only (I-10).
pub const VAULT_ROLE: &str = "towhom_vault";
/// Database role owning the cross-tenant job functions (`towhom_jobs_*`); NOLOGIN, no process is a member (P5.10).
pub const JOB_SCHEDULER_ROLE: &str = "towhom_job_scheduler";
/// Tables only [`VAULT_ROLE`] may reach.
pub const VAULT_TABLES: &[&str] = &["provider_secrets", "byok_secrets"];
/// Tables whose rows are never updated (trigger `towhom_append_only`) and on which [`APP_ROLE`] holds only
/// `SELECT, INSERT` (P5.06).
pub const APPEND_ONLY_TABLES: &[&str] = &["audit_events", "credit_ledger", "consent_records"];

/// Every migration in `backend/migrations/`, embedded at compile time.
pub static MIGRATOR: Migrator = sqlx::migrate!("../../migrations");

/// Opens a connection pool to the metadata database (`DATABASE_URL`, `postgres://…`).
pub async fn connect(url: &str, max_connections: u32) -> Result<PgPool, sqlx::Error> {
    PgPoolOptions::new()
        .max_connections(max_connections)
        .connect(url)
        .await
}

/// Applies every pending migration (no-op when the database is current). Fails without changing anything when
/// an applied migration's checksum differs from the embedded one, or when a previous run left it dirty.
pub async fn migrate(pool: &PgPool) -> Result<(), MigrateError> {
    MIGRATOR.run(pool).await
}
