// SPDX-License-Identifier: AGPL-3.0-only
//! `GET /v1/entitlements` (P15.01; blueprint §2.1–§2.2, ADR-0012): the organization's plan as the backend computes
//! it, through the same organization, authorization and quota steps as every other call (I-11).
//!
//! The plan comes only from the organization's live `entitlements` row (written from verified billing events,
//! P15.03), read in the request's RLS-scoped transaction, and the instance's config-driven matrix
//! (`billing::entitlements::EntitlementMatrix`; default: the §2.1 proposal, provisional until M11). The request
//! carries no plan input, so a client's own claim never grants anything. Classification is identical on every
//! plan and never consulted here.
//!
//! [`organization_entitlements`] is the one lookup enforcement uses too (the custom smart box count at create).
//!
//! P15.07: a self-hosted instance (the default of the API process, `TOWHOM_BILLING`) runs the local provider
//! (`EntitlementMatrix::self_hosted`): everything unlocked, and no billing record is read at all.

use std::sync::Arc;

use billing::entitlements::StoredEntitlement;
use domain::id::OrganizationId;
use sqlx::PgConnection;
use tenancy::authz::Permission;

use crate::{Caller, Service, ServiceError};

pub use billing::deployment::{Deployment, DeploymentError};
pub use billing::entitlements::{
    EntitlementMatrix, EntitlementSource, Entitlements, Limit, MatrixError, PlanEntitlements,
    RecordStatus,
};

/// The organization's entitlements: its live (`active`/`grace`) row resolved through `matrix` (RLS-scoped
/// `conn`). Two live rows cannot exist (`entitlements_org_live_key`); an unreadable status counts as no row.
pub async fn organization_entitlements(
    conn: &mut PgConnection,
    matrix: &EntitlementMatrix,
    organization: OrganizationId,
) -> Result<Entitlements, ServiceError> {
    if matrix.is_local() {
        return Ok(matrix.resolve(None));
    }
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT plan, status FROM entitlements
          WHERE organization_id = $1::uuid AND status IN ('active', 'grace')
          LIMIT 1",
    )
    .bind(organization.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    let stored = row.as_ref().and_then(|(plan, status)| {
        RecordStatus::parse(status).map(|status| StoredEntitlement { plan, status })
    });
    Ok(matrix.resolve(stored))
}

impl Service {
    /// Resolves plans through `matrix` instead of the §2.1 proposal (`EntitlementMatrix::self_hosted` on a
    /// self-hosted instance).
    pub fn with_entitlements(mut self, matrix: EntitlementMatrix) -> Self {
        self.entitlements = Arc::new(matrix);
        self
    }

    /// `GET /v1/entitlements`: the request organization's plan and what it includes.
    pub async fn entitlements(
        &self,
        caller: &Caller,
    ) -> Result<(OrganizationId, Entitlements), ServiceError> {
        let mut auth = self.begin(caller, Permission::OrganizationRead).await?;
        self.charge(&auth, None)?;
        let organization = auth.context.organization;
        let e = organization_entitlements(&mut auth.tx, &self.entitlements, organization).await?;
        Ok((organization, e))
    }
}
