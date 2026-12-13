// SPDX-License-Identifier: AGPL-3.0-only
//! Managed AI credits (P15.02; ADR-0012, docs/architecture/ai-gateway.md#request-lifecycle-and-credits).
//!
//! * [`PgCreditLedger`] is the database [`CreditLedger`] the AI request lifecycle reserves from and settles to:
//!   each call is one short tenant transaction (`tenancy::scoped`) over [`billing::ledger`] — append-only rows,
//!   integer units, a hard cap at the available balance, one reservation per idempotency key, writes serialized
//!   per organization. Before a reservation it releases the organization's stale holds
//!   ([`billing::ledger::release_stale`]), so a hold left by a crashed attempt never blocks the next request.
//!   The lifecycle calls it for managed models only; a BYOK request never reaches the ledger (D-21).
//! * [`Service::credits`] is `GET /v1/credits`: the caller's organization's available and held units.
//!
//! Amounts (monthly credits, top-ups, trial credits) are [TBD]; nothing here grants credits.

use ai_gateway::BoxFuture;
use billing::ledger::{self as db, Balance};
use domain::id::{OrganizationId, Uuid};
use sqlx::PgPool;
use tenancy::authz::Permission;

pub use ai_gateway::lifecycle::{CreditLedger, LedgerError, Reservation, Settlement};

use crate::{Caller, Service, ServiceError, now_ms};

/// The PostgreSQL credit ledger (application role pool).
#[derive(Clone, Debug)]
pub struct PgCreditLedger {
    pool: PgPool,
}

impl PgCreditLedger {
    /// A ledger on `pool` (the application role).
    pub fn new(pool: PgPool) -> Self {
        PgCreditLedger { pool }
    }
}

fn ledger_error(e: db::LedgerError) -> LedgerError {
    match e {
        db::LedgerError::Insufficient => LedgerError::Insufficient,
        db::LedgerError::Duplicate => LedgerError::Duplicate,
        // A malformed key, a foreign organization or a database failure: the attempt cannot be billed, so it does
        // not run.
        _ => LedgerError::Unavailable,
    }
}

impl CreditLedger for PgCreditLedger {
    fn reserve<'a>(
        &'a self,
        organization: &'a str,
        key: &'a str,
        units: u64,
    ) -> BoxFuture<'a, Result<Reservation, LedgerError>> {
        Box::pin(async move {
            let org: OrganizationId = organization.parse().map_err(|_| LedgerError::Unavailable)?;
            let now = now_ms() as u64;
            let mut tx = tenancy::scoped(&self.pool, org, None)
                .await
                .map_err(|_| LedgerError::Unavailable)?;
            db::release_stale(&mut tx, org, now)
                .await
                .map_err(ledger_error)?;
            let r = db::reserve(&mut tx, org, key, units, now)
                .await
                .map_err(ledger_error)?;
            tx.commit().await.map_err(|_| LedgerError::Unavailable)?;
            Ok(Reservation {
                id: r.id.to_string(),
                organization: organization.to_owned(),
                key: r.key,
                units: r.units,
            })
        })
    }

    fn settle<'a>(
        &'a self,
        reservation: &'a Reservation,
        used: u64,
    ) -> BoxFuture<'a, Result<Settlement, LedgerError>> {
        Box::pin(async move {
            let org: OrganizationId = reservation
                .organization
                .parse()
                .map_err(|_| LedgerError::Unavailable)?;
            let id: Uuid = reservation
                .id
                .parse()
                .map_err(|_| LedgerError::Unavailable)?;
            let mut tx = tenancy::scoped(&self.pool, org, None)
                .await
                .map_err(|_| LedgerError::Unavailable)?;
            let s = db::settle(&mut tx, org, id, used, now_ms() as u64)
                .await
                .map_err(ledger_error)?;
            tx.commit().await.map_err(|_| LedgerError::Unavailable)?;
            Ok(Settlement {
                captured: s.captured,
                released: s.released,
            })
        })
    }
}

impl Service {
    /// The caller's organization's managed AI credits (P15.02, `GET /v1/credits`): authorization `MailboxRead`
    /// (every role; the AI panel shows the balance), quota, the organization's stale holds released, then the
    /// available and held units. An organization without credits answers zero; BYOK use never appears here.
    pub async fn credits(&self, caller: &Caller) -> Result<Balance, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let org = auth.context.organization;
        db::release_stale(&mut auth.tx, org, now_ms() as u64)
            .await
            .map_err(|_| ServiceError::Internal("ledger"))?;
        let balance = db::balance(&mut auth.tx, org)
            .await
            .map_err(|_| ServiceError::Internal("ledger"))?;
        auth.tx.commit().await?;
        Ok(balance)
    }
}
