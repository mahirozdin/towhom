// SPDX-License-Identifier: AGPL-3.0-only
//! The dynamic model registry (blueprint §11.1: "Model IDs and prices come from a dynamic registry; nothing is
//! hardcoded").
//!
//! Models, their capabilities and credit prices come from a configuration document (JSON, `{"models": [...]}`)
//! supplied by the operator, and change at runtime: [`ModelRegistry::reload_json`] replaces the whole set,
//! [`ModelRegistry::upsert`] and [`ModelRegistry::remove`] change one model. Every change is validated as a whole
//! before it applies — an invalid change leaves the previous models in place — and bumps the revision, so a client
//! can tell its copy of `GET /v1/models` is stale. Providers register here too: a model is *available* only when
//! it is enabled and its provider is registered. Organization AI policy (P13.03) narrows the list per request on top.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, PoisonError, RwLock};

use serde::Deserialize;

use crate::model::{ModelEntry, ModelId};
use crate::provider::ModelProvider;

/// A refused registry document or change. Content-free apart from the model ID concerned.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RegistryError {
    /// Not a registry document (malformed JSON, missing `models`, unknown or mistyped field).
    InvalidDocument,
    /// A model ID outside the allowed form ([`ModelId::parse`]).
    InvalidModelId,
    /// The same model ID twice.
    DuplicateModel(ModelId),
    /// A managed model without a price.
    MissingPricing(ModelId),
    /// A BYOK model with a price (BYOK never consumes credits).
    UnexpectedPricing(ModelId),
    /// A model offering no operation.
    NoCapability(ModelId),
    /// Zero limits, or an output limit above the context limit.
    InvalidLimits(ModelId),
    /// A required text field is blank (field name).
    EmptyField(ModelId, &'static str),
    /// No such model to remove.
    UnknownModel(ModelId),
}

/// Why a model cannot serve a call now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResolveError {
    /// Not in the registry.
    UnknownModel,
    /// In the registry but switched off by the operator.
    Disabled,
    /// Its provider is not registered (not configured on this instance).
    ProviderMissing,
}

/// One model of a listing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ListedModel {
    /// The registry entry.
    pub entry: ModelEntry,
    /// Enabled and its provider registered.
    pub available: bool,
}

/// The registry's models at one revision, sorted by ID.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelListing {
    /// Registry revision (0 = never configured).
    pub revision: u64,
    /// Models sorted by ID.
    pub models: Vec<ListedModel>,
}

/// A model and the provider that serves it.
#[derive(Clone)]
pub struct ResolvedModel {
    /// The registry entry.
    pub entry: ModelEntry,
    /// Its provider.
    pub provider: Arc<dyn ModelProvider>,
}

impl std::fmt::Debug for ResolvedModel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResolvedModel")
            .field("entry", &self.entry)
            .field("provider", &self.provider.id())
            .finish()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    models: Vec<ModelEntry>,
}

#[derive(Default)]
struct State {
    revision: u64,
    models: BTreeMap<ModelId, ModelEntry>,
    providers: BTreeMap<String, Arc<dyn ModelProvider>>,
}

/// The process-wide model registry; shared behind an `Arc`, safe to change while requests read it.
#[derive(Default)]
pub struct ModelRegistry {
    state: RwLock<State>,
}

impl std::fmt::Debug for ModelRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ModelRegistry")
            .field("revision", &self.read().revision)
            .finish_non_exhaustive()
    }
}

/// Validates a whole model set: every entry, and no ID twice.
fn validated(models: Vec<ModelEntry>) -> Result<BTreeMap<ModelId, ModelEntry>, RegistryError> {
    let mut seen = BTreeSet::new();
    let mut out = BTreeMap::new();
    for m in models {
        m.validate()?;
        if !seen.insert(m.id.clone()) {
            return Err(RegistryError::DuplicateModel(m.id));
        }
        out.insert(m.id.clone(), m);
    }
    Ok(out)
}

impl ModelRegistry {
    /// An empty registry (revision 0): no model is known until configured.
    pub fn new() -> Self {
        Self::default()
    }

    /// A registry holding the models of `document` (revision 1).
    pub fn from_json(document: &str) -> Result<Self, RegistryError> {
        let r = Self::new();
        r.reload_json(document)?;
        Ok(r)
    }

    /// Parses and validates a registry document without applying it.
    pub fn parse_document(document: &str) -> Result<Vec<ModelEntry>, RegistryError> {
        let doc: Document =
            serde_json::from_str(document).map_err(|_| RegistryError::InvalidDocument)?;
        validated(doc.models.clone())?;
        Ok(doc.models)
    }

    fn read(&self) -> std::sync::RwLockReadGuard<'_, State> {
        self.state.read().unwrap_or_else(PoisonError::into_inner)
    }

    fn write(&self) -> std::sync::RwLockWriteGuard<'_, State> {
        self.state.write().unwrap_or_else(PoisonError::into_inner)
    }

    /// Replaces every model with those of `document`; returns the new revision. Invalid → nothing changes.
    pub fn reload_json(&self, document: &str) -> Result<u64, RegistryError> {
        self.replace(Self::parse_document(document)?)
    }

    /// Replaces every model with `models`; returns the new revision. Invalid → nothing changes.
    pub fn replace(&self, models: Vec<ModelEntry>) -> Result<u64, RegistryError> {
        let models = validated(models)?;
        let mut s = self.write();
        s.models = models;
        s.revision += 1;
        Ok(s.revision)
    }

    /// Adds `entry` or replaces the model with its ID; returns the new revision.
    pub fn upsert(&self, entry: ModelEntry) -> Result<u64, RegistryError> {
        entry.validate()?;
        let mut s = self.write();
        s.models.insert(entry.id.clone(), entry);
        s.revision += 1;
        Ok(s.revision)
    }

    /// Removes a model; returns the new revision.
    pub fn remove(&self, id: &ModelId) -> Result<u64, RegistryError> {
        let mut s = self.write();
        if s.models.remove(id).is_none() {
            return Err(RegistryError::UnknownModel(id.clone()));
        }
        s.revision += 1;
        Ok(s.revision)
    }

    /// Registers (or replaces) a provider under its [`ModelProvider::id`]; availability changes, so the revision
    /// is bumped.
    pub fn register_provider(&self, provider: Arc<dyn ModelProvider>) {
        let mut s = self.write();
        s.providers.insert(provider.id().to_owned(), provider);
        s.revision += 1;
    }

    /// The entry of `id`, if registered.
    pub fn get(&self, id: &ModelId) -> Option<ModelEntry> {
        self.read().models.get(id).cloned()
    }

    /// Every model with its availability, sorted by ID, at one consistent revision.
    pub fn listing(&self) -> ModelListing {
        let s = self.read();
        ModelListing {
            revision: s.revision,
            models: s
                .models
                .values()
                .map(|m| ListedModel {
                    available: m.enabled && s.providers.contains_key(&m.provider),
                    entry: m.clone(),
                })
                .collect(),
        }
    }

    /// The model and provider that serve a call on `id`.
    pub fn resolve(&self, id: &ModelId) -> Result<ResolvedModel, ResolveError> {
        let s = self.read();
        let entry = s.models.get(id).ok_or(ResolveError::UnknownModel)?;
        if !entry.enabled {
            return Err(ResolveError::Disabled);
        }
        let provider = s
            .providers
            .get(&entry.provider)
            .ok_or(ResolveError::ProviderMissing)?;
        Ok(ResolvedModel {
            entry: entry.clone(),
            provider: provider.clone(),
        })
    }
}
