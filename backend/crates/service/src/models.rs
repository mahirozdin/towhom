// SPDX-License-Identifier: AGPL-3.0-only
//! `GET /v1/models` (P13.02) and model routing under organization AI policy (P13.03): the AI gateway's dynamic model
//! registry (`ai_gateway::ModelRegistry`), through the same organization, authorization and quota steps as every
//! other call (I-11).
//!
//! The registry is instance configuration (models, capabilities, prices, availability), never tenant data. An
//! instance without AI configured answers an empty listing at revision 0: AI is optional and mail works without it.
//!
//! Organization AI policy (blueprint §11.1, ADR-0010) comes from the organization's enabled organization-scope
//! `policies` rows of kind `ai_models` and `byok`, read in the request's RLS-scoped transaction and evaluated by
//! `ai_gateway::AiPolicy` (unreadable documents fail closed: AI off). The listing shows only the models the policy
//! allows — none when AI is off — and [`Service::route_ai`] picks a model only among them. No mail path reads the
//! policy or the registry: with AI off every mail function works unchanged.

use std::sync::Arc;

use ai_gateway::policy::{AI_MODELS_KIND, BYOK_KIND};
use ai_gateway::{ModelRegistry, PolicyRecord};
use domain::id::OrganizationId;
use sqlx::PgConnection;
use tenancy::authz::Permission;

use crate::{Caller, Service, ServiceError};

pub use ai_gateway::{
    AiPolicy, ListedModel, ModelListing, ModelSource, PolicyDenial, Route, RouteError,
    RouteRequest, Selection, TaskType,
};

/// Why [`Service::route_ai`] chose no model.
#[derive(Debug, PartialEq, Eq)]
pub enum AiRouteFailure {
    /// The request itself failed (authentication, organization, authorization, quota, database).
    Service(ServiceError),
    /// The router found no model: AI off, nothing eligible, or the manual choice refused.
    Route(RouteError),
}

impl From<ServiceError> for AiRouteFailure {
    fn from(e: ServiceError) -> Self {
        AiRouteFailure::Service(e)
    }
}

/// The organization's AI policy: its enabled organization-scope `ai_models` and `byok` rows (RLS-scoped `conn`).
pub async fn organization_ai_policy(
    conn: &mut PgConnection,
    organization: OrganizationId,
) -> Result<AiPolicy, ServiceError> {
    let rows: Vec<(String, String, i64, String)> = sqlx::query_as(
        "SELECT id::text, kind, revision, document::text FROM policies
          WHERE organization_id = $1::uuid AND scope = 'organization' AND kind IN ($2, $3)
            AND enabled AND deleted_at IS NULL
          ORDER BY id",
    )
    .bind(organization.to_string())
    .bind(AI_MODELS_KIND)
    .bind(BYOK_KIND)
    .fetch_all(&mut *conn)
    .await?;
    Ok(AiPolicy::from_records(rows.iter().map(
        |(id, kind, revision, document)| PolicyRecord {
            id,
            kind,
            revision: *revision,
            document,
        },
    )))
}

impl Service {
    /// Serves the model listing from `registry` (shared: runtime registry changes show at once).
    pub fn with_models(mut self, registry: Arc<ModelRegistry>) -> Self {
        self.models = Some(registry);
        self
    }

    /// `GET /v1/models`: the registered models the organization's AI policy allows, with their availability,
    /// sorted by ID (none when AI is off).
    pub async fn list_models(&self, caller: &Caller) -> Result<ModelListing, ServiceError> {
        let mut auth = self.begin(caller, Permission::OrganizationRead).await?;
        self.charge(&auth, None)?;
        let Some(registry) = self.models.as_ref() else {
            return Ok(ModelListing {
                revision: 0,
                models: vec![],
            });
        };
        let policy = organization_ai_policy(&mut auth.tx, auth.context.organization).await?;
        drop(auth);
        Ok(policy.narrow_listing(registry.listing()))
    }

    /// The model for one AI call of the caller's organization (`ai_gateway::route`): the auto router or the manual
    /// choice under the organization's AI policy. With BYOK configured ([`Service::with_byok`]) a BYOK model is
    /// eligible only when the caller stored a key for its provider (P13.04). The route carries the policy revisions
    /// for the audit record. An instance without a registry has no eligible model.
    pub async fn route_ai(
        &self,
        caller: &Caller,
        request: &RouteRequest,
    ) -> Result<Route, AiRouteFailure> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let organization = auth.context.organization;
        let policy = organization_ai_policy(&mut auth.tx, organization).await?;
        drop(auth);
        let empty = ModelRegistry::new();
        let registry = self.models.as_deref().unwrap_or(&empty);
        // P13.04: with BYOK configured, a BYOK model needs the caller's stored key for its provider.
        match self.byok_providers(organization, caller.user).await? {
            Some(keys) => ai_gateway::route_with_byok_keys(registry, &policy, request, &keys),
            None => ai_gateway::route(registry, &policy, request),
        }
        .map_err(AiRouteFailure::Route)
    }
}
