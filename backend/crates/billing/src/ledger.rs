// SPDX-License-Identifier: AGPL-3.0-only
//! The credit ledger (P15.02; blueprint §2.2, §11.4; ADR-0012; docs/product/commercial-model.md#credit-ledger).
//!
//! Managed AI credits live in the append-only `credit_ledger` table (migration `20261209000003_remaining_schema`:
//! the trigger `towhom_append_only` rejects every `UPDATE`, the application role holds only `SELECT, INSERT`). Every
//! function here runs on the caller's connection inside the caller's tenant transaction (`tenancy::scoped`), so
//! row-level security keeps every row in the caller's organization.
//!
//! * **Integer units, signed rows.** `amount_units` is a signed integer; the organization's *available* balance is
//!   the sum of its rows. A credit (`grant`, `purchase`) adds; a `reserve` holds `-units`; settling returns the hold
//!   whole (`release`, `+units`) and books the charge as its own row (`capture`, `-used`). The net effect of a
//!   settled reservation is exactly `-used`: the unused part is released.
//! * **Reserve → settle or release.** [`reserve`] holds the ceiling of one managed AI attempt before the provider
//!   is called; [`settle`] captures the actual usage, capped at the hold (no surprise overage), and releases the
//!   rest. Settling again changes nothing and answers the first settlement.
//! * **Hard cap.** A reservation larger than the available balance is refused ([`LedgerError::Insufficient`]):
//!   the balance never goes below zero and there is no overage or unlimited credit. Top-ups are explicit credits.
//! * **Idempotency.** Every row carries a unique reference per organization (`credit_ledger_idempotency_key`): a
//!   reservation key is used once ([`LedgerError::Duplicate`]: a retried request is never billed twice), a replayed
//!   credit is a no-op, and the settlement rows of one reservation are written once.
//! * **Concurrency.** Every write takes a transaction-level advisory lock on the organization before it reads the
//!   balance, so concurrent reservations of one organization are serialized and can never together exceed it;
//!   other organizations do not wait.
//! * **No stuck reservation.** A hold that was never settled (the process died between reserve and settle) is
//!   released whole by [`release_stale`] once it is older than [`STALE_RESERVATION_MS`]; a late settlement of it
//!   then answers that release (nothing captured) instead of charging twice.
//! * **BYOK never debits.** Only managed models reserve; the AI gateway never calls the ledger for a BYOK model
//!   (D-21). Nothing in this module knows a model, a prompt or mail content (I-06).
//!
//! The amounts of the plans (monthly credits, top-up sizes, trial credits) are **[TBD]** (open items): nothing here
//! invents one; credits arrive only through [`credit`] from verified billing events (P15.03+) or an operator.

use std::fmt;

use domain::id::{OrganizationId, Uuid};
use sqlx::postgres::PgConnection;

/// Longest reservation key or credit reference, in bytes (the stored reference adds a short kind prefix and must
/// stay within the column's 255).
pub const MAX_REFERENCE_BYTES: usize = 240;
/// Largest amount of one row: the column is a signed 64-bit integer.
pub const MAX_UNITS: u64 = i64::MAX as u64;
/// Age after which an unsettled reservation is released whole (15 minutes). It must exceed the longest provider
/// call the AI gateway allows (the lifecycle deadline, 60 s by default), so a live attempt is never swept.
pub const STALE_RESERVATION_MS: u64 = 15 * 60 * 1000;
/// Most stale reservations one [`release_stale`] call releases (the rest go on the next call).
pub const MAX_STALE_PER_SWEEP: i64 = 1000;

/// Seed of the per-organization advisory lock key (`hashtextextended(organization, seed)`), so ledger locks do not
/// share a key space with other advisory locks.
const LOCK_SEED: i64 = 0x7477_6c65_6467_6572; // "twledger"

/// Why the ledger refused or failed. Content-free.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LedgerError {
    /// A malformed key or reference, or an amount outside `1..=MAX_UNITS` (credits) / `0..=MAX_UNITS` (holds).
    Invalid,
    /// The available balance does not cover the reservation (hard cap).
    Insufficient,
    /// The reservation key was used before (a retried request).
    Duplicate,
    /// No reservation with this ID in the organization.
    UnknownReservation,
    /// No privilege, or a row-level-security refusal (another organization's ledger).
    PermissionDenied,
    /// The operating system's random source failed.
    Randomness,
    /// Any other database failure, with its SQLSTATE when there is one.
    Database(Option<String>),
}

impl LedgerError {
    /// Stable machine code for logs.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid => "ledger_invalid",
            Self::Insufficient => "insufficient_credits",
            Self::Duplicate => "duplicate",
            Self::UnknownReservation => "unknown_reservation",
            Self::PermissionDenied => "permission_denied",
            Self::Randomness => "randomness",
            Self::Database(_) => "database",
        }
    }
}

impl fmt::Display for LedgerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database(Some(state)) => write!(f, "database error {state}"),
            other => f.write_str(other.code()),
        }
    }
}

impl std::error::Error for LedgerError {}

impl From<sqlx::Error> for LedgerError {
    fn from(e: sqlx::Error) -> Self {
        match &e {
            sqlx::Error::Database(db) => match db.code().as_deref() {
                Some("42501") => Self::PermissionDenied,
                Some("23505") => Self::Duplicate,
                Some("23514") | Some("23502") | Some("22023") => Self::Invalid,
                code => Self::Database(code.map(str::to_owned)),
            },
            _ => Self::Database(None),
        }
    }
}

/// How credits arrive (the positive row types).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CreditKind {
    /// A plan's or a trial's included credits (amounts [TBD]).
    Grant,
    /// An explicit top-up purchase.
    Purchase,
}

impl CreditKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Grant => "grant",
            Self::Purchase => "purchase",
        }
    }
}

/// An open hold on the organization's credits: the ceiling of one managed AI attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reservation {
    /// Reservation ID (the `reserve` row's ID; the settlement rows carry it as `reservation_id`).
    pub id: Uuid,
    /// The organization charged.
    pub organization: OrganizationId,
    /// The idempotency key it was reserved under.
    pub key: String,
    /// Units held.
    pub units: u64,
}

/// What a settlement did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Settlement {
    /// Units charged (at most the hold).
    pub captured: u64,
    /// Units of the hold not charged.
    pub released: u64,
}

/// An organization's credits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Balance {
    /// Units a new reservation may use: credits − charges − open holds (the sum of the rows, never negative).
    pub available: u64,
    /// Units held by open (unsettled) reservations.
    pub reserved: u64,
}

fn valid_reference(s: &str) -> bool {
    !s.is_empty() && s.len() <= MAX_REFERENCE_BYTES && !s.chars().any(char::is_control)
}

fn units_i64(units: u64) -> Result<i64, LedgerError> {
    i64::try_from(units).map_err(|_| LedgerError::Invalid)
}

fn new_id(now_ms: u64) -> Result<Uuid, LedgerError> {
    let mut rand = [0u8; 16];
    getrandom::fill(&mut rand).map_err(|_| LedgerError::Randomness)?;
    Ok(Uuid::v7(now_ms, u128::from_be_bytes(rand)))
}

/// Serializes ledger writes of `organization` until the caller's transaction ends.
async fn lock(conn: &mut PgConnection, organization: OrganizationId) -> Result<(), LedgerError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))")
        .bind(organization.to_string())
        .bind(LOCK_SEED)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

async fn sum(conn: &mut PgConnection, organization: OrganizationId) -> Result<i64, LedgerError> {
    Ok(sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount_units), 0)::bigint FROM credit_ledger WHERE organization_id = $1::uuid",
    )
    .bind(organization.to_string())
    .fetch_one(&mut *conn)
    .await?)
}

#[allow(clippy::too_many_arguments)]
async fn insert(
    conn: &mut PgConnection,
    id: Uuid,
    organization: OrganizationId,
    event: Uuid,
    reference: &str,
    amount: i64,
    reservation: Option<Uuid>,
    kind: &str,
    now_ms: u64,
) -> Result<(), LedgerError> {
    sqlx::query(
        "INSERT INTO credit_ledger
             (id, organization_id, event_id, idempotency_ref, amount_units, reservation_id, type, created_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7, to_timestamp($8::float8 / 1000))",
    )
    .bind(id.to_string())
    .bind(organization.to_string())
    .bind(event.to_string())
    .bind(reference)
    .bind(amount)
    .bind(reservation.map(|r| r.to_string()))
    .bind(kind)
    .bind(now_ms as f64)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Adds `units` (`1..=MAX_UNITS`) to `organization` from the billing event `event` under `reference` (unique per
/// organization). Answers `false` when that reference was credited before (a replayed event changes nothing).
pub async fn credit(
    conn: &mut PgConnection,
    organization: OrganizationId,
    kind: CreditKind,
    reference: &str,
    event: Uuid,
    units: u64,
    now_ms: u64,
) -> Result<bool, LedgerError> {
    if !valid_reference(reference) || units == 0 {
        return Err(LedgerError::Invalid);
    }
    let amount = units_i64(units)?;
    lock(conn, organization).await?;
    let reference = format!("{}:{reference}", kind.as_str());
    let seen: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM credit_ledger WHERE organization_id = $1::uuid AND idempotency_ref = $2",
    )
    .bind(organization.to_string())
    .bind(&reference)
    .fetch_optional(&mut *conn)
    .await?;
    if seen.is_some() {
        return Ok(false);
    }
    if sum(conn, organization).await?.checked_add(amount).is_none() {
        return Err(LedgerError::Invalid);
    }
    let id = new_id(now_ms)?;
    insert(
        conn,
        id,
        organization,
        event,
        &reference,
        amount,
        None,
        kind.as_str(),
        now_ms,
    )
    .await?;
    Ok(true)
}

/// Holds `units` (`0..=MAX_UNITS`) of `organization`'s credits under `key`: refuses a key used before
/// ([`LedgerError::Duplicate`]) and anything above the available balance ([`LedgerError::Insufficient`]).
pub async fn reserve(
    conn: &mut PgConnection,
    organization: OrganizationId,
    key: &str,
    units: u64,
    now_ms: u64,
) -> Result<Reservation, LedgerError> {
    if !valid_reference(key) {
        return Err(LedgerError::Invalid);
    }
    let amount = units_i64(units)?;
    lock(conn, organization).await?;
    let reference = format!("reserve:{key}");
    let seen: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM credit_ledger WHERE organization_id = $1::uuid AND idempotency_ref = $2",
    )
    .bind(organization.to_string())
    .bind(&reference)
    .fetch_optional(&mut *conn)
    .await?;
    if seen.is_some() {
        return Err(LedgerError::Duplicate);
    }
    if sum(conn, organization).await? < amount {
        return Err(LedgerError::Insufficient);
    }
    let id = new_id(now_ms)?;
    insert(
        conn,
        id,
        organization,
        id,
        &reference,
        -amount,
        Some(id),
        "reserve",
        now_ms,
    )
    .await?;
    Ok(Reservation {
        id,
        organization,
        key: key.to_owned(),
        units,
    })
}

/// The hold and the settlement (`captured`) of reservation `id`, when it exists.
async fn reservation_state(
    conn: &mut PgConnection,
    organization: OrganizationId,
    id: Uuid,
) -> Result<Option<(String, u64, Option<u64>)>, LedgerError> {
    let row: Option<(String, i64, Option<i64>)> = sqlx::query_as(
        "SELECT r.idempotency_ref, -r.amount_units,
                (SELECT -c.amount_units FROM credit_ledger c
                  WHERE c.organization_id = r.organization_id AND c.reservation_id = r.id AND c.type = 'capture')
           FROM credit_ledger r
          WHERE r.organization_id = $1::uuid AND r.id = $2::uuid AND r.type = 'reserve'",
    )
    .bind(organization.to_string())
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(|(reference, held, captured)| {
        let key = reference
            .strip_prefix("reserve:")
            .unwrap_or(&reference)
            .to_owned();
        (
            key,
            u64::try_from(held).unwrap_or(0),
            captured.map(|c| u64::try_from(c).unwrap_or(0)),
        )
    }))
}

/// Writes the settlement rows of a hold: the charge (`capture`, `-captured`) and the hold returned (`release`).
async fn write_settlement(
    conn: &mut PgConnection,
    organization: OrganizationId,
    reservation: Uuid,
    key: &str,
    held: u64,
    captured: u64,
    now_ms: u64,
) -> Result<(), LedgerError> {
    let event = new_id(now_ms)?;
    for (kind, amount) in [
        ("capture", -units_i64(captured)?),
        ("release", units_i64(held)?),
    ] {
        insert(
            conn,
            new_id(now_ms)?,
            organization,
            event,
            &format!("{kind}:{key}"),
            amount,
            Some(reservation),
            kind,
            now_ms,
        )
        .await?;
    }
    Ok(())
}

/// Charges `used` units of reservation `id` (capped at its hold: no overage) and releases the rest. Settling a
/// reservation again changes nothing and answers its first settlement (also after [`release_stale`] released it).
pub async fn settle(
    conn: &mut PgConnection,
    organization: OrganizationId,
    id: Uuid,
    used: u64,
    now_ms: u64,
) -> Result<Settlement, LedgerError> {
    lock(conn, organization).await?;
    let (key, held, done) = reservation_state(conn, organization, id)
        .await?
        .ok_or(LedgerError::UnknownReservation)?;
    if let Some(captured) = done {
        return Ok(Settlement {
            captured,
            released: held.saturating_sub(captured),
        });
    }
    let captured = used.min(held);
    write_settlement(conn, organization, id, &key, held, captured, now_ms).await?;
    Ok(Settlement {
        captured,
        released: held - captured,
    })
}

/// Releases, whole, every reservation of `organization` that is older than [`STALE_RESERVATION_MS`] at `now_ms` and
/// was never settled (at most [`MAX_STALE_PER_SWEEP`] per call). Answers how many it released.
pub async fn release_stale(
    conn: &mut PgConnection,
    organization: OrganizationId,
    now_ms: u64,
) -> Result<u64, LedgerError> {
    lock(conn, organization).await?;
    let cutoff = now_ms.saturating_sub(STALE_RESERVATION_MS);
    let stale: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT r.id::text, r.idempotency_ref, -r.amount_units
           FROM credit_ledger r
          WHERE r.organization_id = $1::uuid AND r.type = 'reserve'
            AND r.created_at < to_timestamp($2::float8 / 1000)
            AND NOT EXISTS (SELECT 1 FROM credit_ledger c
                             WHERE c.organization_id = r.organization_id AND c.reservation_id = r.id
                               AND c.type = 'capture')
          ORDER BY r.created_at, r.id
          LIMIT $3",
    )
    .bind(organization.to_string())
    .bind(cutoff as f64)
    .bind(MAX_STALE_PER_SWEEP)
    .fetch_all(&mut *conn)
    .await?;
    let mut released = 0;
    for (id, reference, held) in stale {
        let id: Uuid = id.parse().map_err(|_| LedgerError::Database(None))?;
        let key = reference.strip_prefix("reserve:").unwrap_or(&reference);
        let held = u64::try_from(held).unwrap_or(0);
        write_settlement(conn, organization, id, key, held, 0, now_ms).await?;
        released += 1;
    }
    Ok(released)
}

/// `organization`'s available and held credits.
pub async fn balance(
    conn: &mut PgConnection,
    organization: OrganizationId,
) -> Result<Balance, LedgerError> {
    let (available, reserved): (i64, i64) = sqlx::query_as(
        "SELECT COALESCE(SUM(amount_units), 0)::bigint,
                COALESCE(SUM(-amount_units) FILTER (
                    WHERE type = 'reserve' AND NOT EXISTS (
                        SELECT 1 FROM credit_ledger c
                         WHERE c.organization_id = l.organization_id AND c.reservation_id = l.id
                           AND c.type = 'capture')), 0)::bigint
           FROM credit_ledger l
          WHERE organization_id = $1::uuid",
    )
    .bind(organization.to_string())
    .fetch_one(&mut *conn)
    .await?;
    Ok(Balance {
        available: u64::try_from(available).unwrap_or(0),
        reserved: u64::try_from(reserved).unwrap_or(0),
    })
}
