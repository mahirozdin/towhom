// SPDX-License-Identifier: AGPL-3.0-only
//! Account leases with fencing epochs (P8.03; ADR-0007, I-09; `.claude/rules/credentials.md`).
//!
//! A connection-manager worker drives a mailbox only while it holds that account's lease. [`LeaseManager::claim`]
//! hands free or expired leases to this worker (each takeover increments the epoch), [`LeaseManager::renew`] keeps
//! one alive, [`LeaseManager::release`] gives it back. Every provider-facing write runs in the caller's tenant
//! transaction behind [`fence`] (or [`advance_cursor`], which fences itself): a worker whose lease expired and was
//! taken over is refused with [`LeaseError::Lost`], so two workers never drive one mailbox. Rows carry IDs, a
//! worker code and times only (I-06). Migrations: `20261209000009_connection_leases`,
//! `20261224030000_lease_claim_exclusion`.

use std::fmt;

use domain::id::{MailboxAccountId, OrganizationId, Uuid};
use sqlx::Row;
use sqlx::postgres::{PgConnection, PgPool};

/// Longest lease a worker may take or renew (seconds); bounded in SQL as well.
pub const MAX_LEASE_SECONDS: u64 = 3_600;

/// Why a lease operation failed. Carries no row content.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LeaseError {
    /// Bad owner code, limit or lease length.
    Invalid,
    /// This worker no longer holds the lease at this epoch (expired, released or taken over): stop driving it.
    Lost,
    /// The role may not do this.
    PermissionDenied,
    /// Any other database failure (SQLSTATE only).
    Database(Option<String>),
}

impl fmt::Display for LeaseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid => f.write_str("invalid lease request"),
            Self::Lost => f.write_str("lease lost"),
            Self::PermissionDenied => f.write_str("permission denied"),
            Self::Database(Some(s)) => write!(f, "database error {s}"),
            Self::Database(None) => f.write_str("database error"),
        }
    }
}

impl std::error::Error for LeaseError {}

impl From<sqlx::Error> for LeaseError {
    fn from(e: sqlx::Error) -> Self {
        match &e {
            sqlx::Error::Database(db) => match db.code().as_deref() {
                Some("42501") => Self::PermissionDenied,
                Some("22023") | Some("23514") => Self::Invalid,
                code => Self::Database(code.map(str::to_owned)),
            },
            _ => Self::Database(None),
        }
    }
}

/// A held account lease: the fencing epoch is what every guarded write presents.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountLease {
    /// Tenant of the account.
    pub organization: OrganizationId,
    /// The mailbox account this worker drives.
    pub account: MailboxAccountId,
    /// Fencing epoch of this holding (strictly increasing per account).
    pub epoch: i64,
    /// Lease expiry (Unix ms) as granted; renew before it.
    pub expires_at_ms: i64,
}

/// `[a-z0-9_.-]{1,64}`: worker codes (host + process), never free text.
fn is_code(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.-".contains(&b))
}

fn lease_seconds(lease_ms: u64) -> Result<i32, LeaseError> {
    let s = lease_ms.div_ceil(1_000);
    if (1..=MAX_LEASE_SECONDS).contains(&s) {
        Ok(s as i32)
    } else {
        Err(LeaseError::Invalid)
    }
}

fn parse_uuid(s: &str) -> Result<Uuid, LeaseError> {
    s.parse().map_err(|_| LeaseError::Database(None))
}

/// The lease side of one connection-manager worker (`owner`), on a pool whose login role acts as the
/// application role. Cross-tenant claiming happens only inside the scheduler functions.
pub struct LeaseManager {
    pool: PgPool,
    owner: String,
}

impl fmt::Debug for LeaseManager {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LeaseManager")
            .field("owner", &self.owner)
            .finish_non_exhaustive()
    }
}

impl LeaseManager {
    /// A manager for worker `owner` (`[a-z0-9_.-]{1,64}`).
    pub fn new(pool: PgPool, owner: &str) -> Result<Self, LeaseError> {
        if !is_code(owner) {
            return Err(LeaseError::Invalid);
        }
        Ok(Self {
            pool,
            owner: owner.to_owned(),
        })
    }

    /// This worker's code.
    pub fn owner(&self) -> &str {
        &self.owner
    }

    /// Takes up to `limit` connectable accounts whose lease is free or expired, for `lease_ms`. Fair share across
    /// organizations; each takeover bumps the account's epoch.
    pub async fn claim(
        &self,
        limit: u32,
        lease_ms: u64,
        now_ms: i64,
    ) -> Result<Vec<AccountLease>, LeaseError> {
        self.claim_except(limit, lease_ms, now_ms, &[]).await
    }

    /// [`Self::claim`] without the accounts `driven` (P20.07a: the ones this process still drives), whose lease and
    /// epoch stay as they are even when expired.
    pub async fn claim_except(
        &self,
        limit: u32,
        lease_ms: u64,
        now_ms: i64,
        driven: &[MailboxAccountId],
    ) -> Result<Vec<AccountLease>, LeaseError> {
        let secs = lease_seconds(lease_ms)?;
        if !(1..=1_000).contains(&limit) {
            return Err(LeaseError::Invalid);
        }
        let rows = sqlx::query(
            "SELECT organization_id::text, mailbox_account_id::text, lease_epoch,
                    (extract(epoch FROM lease_expires_at) * 1000)::bigint
               FROM towhom_conn_lease_claim($1, $2, $3, to_timestamp($4::float8 / 1000), $5::text[]::uuid[])",
        )
        .bind(&self.owner)
        .bind(limit as i32)
        .bind(secs)
        .bind(now_ms)
        .bind(driven.iter().map(ToString::to_string).collect::<Vec<_>>())
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|r| {
                Ok(AccountLease {
                    organization: OrganizationId::from_uuid(parse_uuid(r.get::<&str, _>(0))?),
                    account: MailboxAccountId::from_uuid(parse_uuid(r.get::<&str, _>(1))?),
                    epoch: r.get(2),
                    expires_at_ms: r.get(3),
                })
            })
            .collect()
    }

    /// Extends `lease` to `lease_ms` from `now_ms`. [`LeaseError::Lost`] when it is no longer held.
    pub async fn renew(
        &self,
        lease: &mut AccountLease,
        lease_ms: u64,
        now_ms: i64,
    ) -> Result<(), LeaseError> {
        let secs = lease_seconds(lease_ms)?;
        let ok: bool = sqlx::query_scalar(
            "SELECT towhom_conn_lease_renew($1::uuid, $2, $3, $4, to_timestamp($5::float8 / 1000))",
        )
        .bind(lease.account.to_string())
        .bind(&self.owner)
        .bind(lease.epoch)
        .bind(secs)
        .bind(now_ms)
        .fetch_one(&self.pool)
        .await?;
        if !ok {
            return Err(LeaseError::Lost);
        }
        lease.expires_at_ms = now_ms.saturating_add(i64::from(secs) * 1_000);
        Ok(())
    }

    /// Gives `lease` back so another worker can take it at once. `Ok(false)` when it was no longer held.
    pub async fn release(&self, lease: &AccountLease) -> Result<bool, LeaseError> {
        Ok(
            sqlx::query_scalar("SELECT towhom_conn_lease_release($1::uuid, $2, $3)")
                .bind(lease.account.to_string())
                .bind(&self.owner)
                .bind(lease.epoch)
                .fetch_one(&self.pool)
                .await?,
        )
    }
}

/// Fencing check inside the caller's tenant transaction (`towhom.organization_id` set to the lease's
/// organization): `Ok` only while `owner` holds `lease` at its epoch. The share lock it takes lasts until the
/// transaction ends, so no takeover interleaves with the writes that follow.
pub async fn fence(
    conn: &mut PgConnection,
    owner: &str,
    lease: &AccountLease,
    now_ms: i64,
) -> Result<(), LeaseError> {
    let ok: bool = sqlx::query_scalar(
        "SELECT towhom_conn_lease_fence($1::uuid, $2, $3, to_timestamp($4::float8 / 1000))",
    )
    .bind(lease.account.to_string())
    .bind(owner)
    .bind(lease.epoch)
    .bind(now_ms)
    .fetch_one(&mut *conn)
    .await?;
    if ok { Ok(()) } else { Err(LeaseError::Lost) }
}

/// Fenced cursor write for `folder_scope` of the lease's account, inside the caller's tenant transaction (atomic
/// with the metadata and change-log commit, ADR-0007). Stamps the epoch into `sync_states.lease_epoch`, which never
/// goes backwards: a write from an older epoch is refused with [`LeaseError::Lost`]. `cursor_enc` is a
/// field-encrypted cursor.
pub async fn advance_cursor(
    conn: &mut PgConnection,
    owner: &str,
    lease: &AccountLease,
    folder_scope: &str,
    cursor_enc: &[u8],
    now_ms: i64,
) -> Result<(), LeaseError> {
    if folder_scope.is_empty() || folder_scope.len() > 1_024 {
        return Err(LeaseError::Invalid);
    }
    fence(conn, owner, lease, now_ms).await?;
    let written = sqlx::query(
        "INSERT INTO sync_states (id, organization_id, mailbox_account_id, folder_scope, cursor_enc, lease_epoch,
                                  last_ok_at)
         VALUES (uuidv7(), $1::uuid, $2::uuid, $3, $4, $5, to_timestamp($6::float8 / 1000))
         ON CONFLICT (mailbox_account_id, folder_scope) DO UPDATE
            SET cursor_enc = EXCLUDED.cursor_enc, lease_epoch = EXCLUDED.lease_epoch,
                last_ok_at = EXCLUDED.last_ok_at
          WHERE sync_states.lease_epoch <= EXCLUDED.lease_epoch",
    )
    .bind(lease.organization.to_string())
    .bind(lease.account.to_string())
    .bind(folder_scope)
    .bind(cursor_enc)
    .bind(lease.epoch)
    .bind(now_ms)
    .execute(&mut *conn)
    .await?;
    if written.rows_affected() == 1 {
        Ok(())
    } else {
        Err(LeaseError::Lost)
    }
}
