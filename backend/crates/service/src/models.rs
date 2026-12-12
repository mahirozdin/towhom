// SPDX-License-Identifier: AGPL-3.0-only
//! `GET /v1/models` (P13.02): the AI gateway's dynamic model registry (`ai_gateway::ModelRegistry`), through the same
//! organization, authorization and quota steps as every other call (I-11).
//!
//! The registry is instance configuration (models, capabilities, prices, availability), never tenant data. An
//! instance without AI configured answers an empty listing at revision 0: AI is optional and mail works without it.
//! Organization AI policy narrows the list in P13.03.

use std::sync::Arc;

use ai_gateway::ModelRegistry;
use tenancy::authz::Permission;

use crate::{Caller, Service, ServiceError};

pub use ai_gateway::{ListedModel, ModelListing, ModelSource};

impl Service {
    /// Serves the model listing from `registry` (shared: runtime registry changes show at once).
    pub fn with_models(mut self, registry: Arc<ModelRegistry>) -> Self {
        self.models = Some(registry);
        self
    }

    /// `GET /v1/models`: every registered model with its availability, sorted by ID.
    pub async fn list_models(&self, caller: &Caller) -> Result<ModelListing, ServiceError> {
        let auth = self.begin(caller, Permission::OrganizationRead).await?;
        self.charge(&auth, None)?;
        drop(auth);
        Ok(self
            .models
            .as_ref()
            .map(|r| r.listing())
            .unwrap_or(ModelListing {
                revision: 0,
                models: vec![],
            }))
    }
}
