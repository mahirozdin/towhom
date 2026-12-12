// SPDX-License-Identifier: AGPL-3.0-only
//! Organization AI policy (blueprint §11.1 "Organization policy can restrict providers/models or disable AI. With AI
//! off, every mail function still works"; ADR-0010 policy engine: "allowed AI providers/models, BYOK allowed or not").
//!
//! The policy is evaluated deterministically from the organization's enabled `policies` rows of kind
//! [`AI_MODELS_KIND`] and [`BYOK_KIND`] (the service reads them, RLS-scoped; this module is pure):
//!
//! * `ai_models` — `{"ai_enabled": bool, "allowed_providers": [..], "allowed_models": [..],
//!   "allowed_sources": ["managed" | "byok", ..]}`, every field optional: `ai_enabled` defaults to `true`, an absent
//!   list means "no restriction", an empty list allows nothing.
//! * `byok` — `{"allowed": bool}`: `false` removes every BYOK model.
//!
//! Several documents combine to the most restrictive result (AI off if any says off; lists intersect). A document
//! that is not valid JSON of that shape, or carries an unknown field, **fails closed**: AI is off for the
//! organization ([`PolicyDenial::PolicyInvalid`]) until an administrator fixes it — mail is unaffected. The policy
//! IDs and revisions an evaluation used ([`AiPolicy::refs`]) go to the audit record (policy version); the documents
//! hold no mail content.

use std::collections::BTreeSet;

use serde::Deserialize;

use crate::model::{ModelEntry, ModelId, ModelSource};
use crate::registry::ModelListing;

/// `policies.kind` of the model/provider policy.
pub const AI_MODELS_KIND: &str = "ai_models";
/// `policies.kind` of the BYOK policy.
pub const BYOK_KIND: &str = "byok";

/// One enabled policy row as stored (`policies.id`, `kind`, `revision`, `document`).
#[derive(Clone, Copy, Debug)]
pub struct PolicyRecord<'a> {
    /// Policy ID.
    pub id: &'a str,
    /// Policy kind; kinds other than [`AI_MODELS_KIND`] and [`BYOK_KIND`] are ignored.
    pub kind: &'a str,
    /// Policy revision (the policy version an evaluation records).
    pub revision: i64,
    /// The JSON document.
    pub document: &'a str,
}

/// A policy an evaluation used: ID, kind and revision (for the audit record).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct PolicyRef {
    /// Policy ID.
    pub id: String,
    /// Policy kind.
    pub kind: String,
    /// Policy revision.
    pub revision: i64,
}

/// Why the policy refuses AI or a model. Content-free.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PolicyDenial {
    /// The organization switched AI off.
    AiDisabled,
    /// A policy document could not be read: AI is off until it is fixed (fail closed).
    PolicyInvalid,
    /// The model's source (managed / BYOK) is not allowed.
    SourceNotAllowed,
    /// The model's provider is not allowed.
    ProviderNotAllowed,
    /// The model is not on the allowed list.
    ModelNotAllowed,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AiModelsDocument {
    #[serde(default = "yes")]
    ai_enabled: bool,
    #[serde(default)]
    allowed_providers: Option<Vec<String>>,
    #[serde(default)]
    allowed_models: Option<Vec<ModelId>>,
    #[serde(default)]
    allowed_sources: Option<Vec<ModelSource>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ByokDocument {
    allowed: bool,
}

fn yes() -> bool {
    true
}

/// A policy document: a JSON object of exactly the shape `T` (an array or any other value is refused).
fn document<T: serde::de::DeserializeOwned>(text: &str) -> Option<T> {
    match serde_json::from_str::<serde_json::Value>(text) {
        Ok(v @ serde_json::Value::Object(_)) => serde_json::from_value(v).ok(),
        _ => None,
    }
}

/// Intersects an optional allow-list into `slot` (`None` = no restriction yet).
fn narrow<T: Ord + Clone>(slot: &mut Option<BTreeSet<T>>, list: Option<Vec<T>>) {
    let Some(list) = list else { return };
    let set: BTreeSet<T> = list.into_iter().collect();
    *slot = Some(match slot.take() {
        None => set,
        Some(prev) => prev.intersection(&set).cloned().collect(),
    });
}

/// The evaluated AI policy of one organization.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AiPolicy {
    ai_enabled: bool,
    invalid: bool,
    providers: Option<BTreeSet<String>>,
    models: Option<BTreeSet<ModelId>>,
    sources: Option<BTreeSet<ModelSource>>,
    refs: Vec<PolicyRef>,
}

impl Default for AiPolicy {
    fn default() -> Self {
        Self::unrestricted()
    }
}

impl AiPolicy {
    /// No policy: AI on, every model the registry offers.
    pub fn unrestricted() -> Self {
        AiPolicy {
            ai_enabled: true,
            invalid: false,
            providers: None,
            models: None,
            sources: None,
            refs: vec![],
        }
    }

    /// Evaluates the organization's enabled policy rows (other kinds are ignored).
    pub fn from_records<'a>(records: impl IntoIterator<Item = PolicyRecord<'a>>) -> Self {
        let mut p = Self::unrestricted();
        for r in records {
            match r.kind {
                AI_MODELS_KIND => match document::<AiModelsDocument>(r.document) {
                    Some(d) => {
                        p.ai_enabled &= d.ai_enabled;
                        narrow(&mut p.providers, d.allowed_providers);
                        narrow(&mut p.models, d.allowed_models);
                        narrow(&mut p.sources, d.allowed_sources);
                    }
                    None => p.invalid = true,
                },
                BYOK_KIND => match document::<ByokDocument>(r.document) {
                    Some(d) if !d.allowed => {
                        narrow(&mut p.sources, Some(vec![ModelSource::Managed]));
                    }
                    Some(_) => {}
                    None => p.invalid = true,
                },
                _ => continue,
            }
            p.refs.push(PolicyRef {
                id: r.id.to_owned(),
                kind: r.kind.to_owned(),
                revision: r.revision,
            });
        }
        p.refs.sort();
        p
    }

    /// Why AI as a whole is off for the organization, if it is.
    pub fn organization_denial(&self) -> Option<PolicyDenial> {
        if self.invalid {
            Some(PolicyDenial::PolicyInvalid)
        } else if !self.ai_enabled {
            Some(PolicyDenial::AiDisabled)
        } else {
            None
        }
    }

    /// Whether AI is on for the organization (it may still allow no model).
    pub fn ai_enabled(&self) -> bool {
        self.organization_denial().is_none()
    }

    /// Whether the policy lets `entry` serve the organization.
    pub fn check(&self, entry: &ModelEntry) -> Result<(), PolicyDenial> {
        if let Some(d) = self.organization_denial() {
            return Err(d);
        }
        if self
            .sources
            .as_ref()
            .is_some_and(|s| !s.contains(&entry.source))
        {
            return Err(PolicyDenial::SourceNotAllowed);
        }
        if self
            .providers
            .as_ref()
            .is_some_and(|s| !s.contains(&entry.provider))
        {
            return Err(PolicyDenial::ProviderNotAllowed);
        }
        if self.models.as_ref().is_some_and(|s| !s.contains(&entry.id)) {
            return Err(PolicyDenial::ModelNotAllowed);
        }
        Ok(())
    }

    /// Whether the policy lets a member store and use their own key for `provider` (P13.04): AI on, BYOK
    /// allowed (`byok` row and `allowed_sources`), and the provider allowed.
    pub fn check_byok_provider(&self, provider: &str) -> Result<(), PolicyDenial> {
        if let Some(d) = self.organization_denial() {
            return Err(d);
        }
        if self
            .sources
            .as_ref()
            .is_some_and(|s| !s.contains(&ModelSource::Byok))
        {
            return Err(PolicyDenial::SourceNotAllowed);
        }
        if self
            .providers
            .as_ref()
            .is_some_and(|s| !s.contains(provider))
        {
            return Err(PolicyDenial::ProviderNotAllowed);
        }
        Ok(())
    }

    /// The policies the evaluation used, sorted (audit: policy version).
    pub fn refs(&self) -> &[PolicyRef] {
        &self.refs
    }

    /// `listing` without the models the policy refuses (all of them when AI is off). The revision stays the
    /// registry's.
    pub fn narrow_listing(&self, mut listing: ModelListing) -> ModelListing {
        listing.models.retain(|m| self.check(&m.entry).is_ok());
        listing
    }
}
