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

use sqlx::migrate::{MigrateError, Migrator};
use sqlx::postgres::{PgPool, PgPoolOptions};

#[cfg(feature = "harness")]
pub mod harness;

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
