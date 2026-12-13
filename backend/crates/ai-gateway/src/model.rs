// SPDX-License-Identifier: AGPL-3.0-only
//! Model descriptors of the registry (blueprint §11.1, §11.4): IDs, capabilities and integer credit pricing.

use serde::{Deserialize, Serialize};

use crate::registry::RegistryError;

/// Longest model ID accepted.
pub const MAX_MODEL_ID_LEN: usize = 128;

/// A model ID of the registry, e.g. `mock/writer-1`: 1–128 characters of lowercase ASCII letters, digits and
/// `.`, `_`, `-`, `:`, `/`, starting with a letter or digit. IDs are configuration, never code constants.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ModelId(String);

impl ModelId {
    /// A valid ID, else [`RegistryError::InvalidModelId`].
    pub fn parse(s: &str) -> Result<Self, RegistryError> {
        let id = ModelId(s.to_owned());
        if id.is_valid() {
            Ok(id)
        } else {
            Err(RegistryError::InvalidModelId)
        }
    }

    fn is_valid(&self) -> bool {
        let s = self.0.as_str();
        !s.is_empty()
            && s.len() <= MAX_MODEL_ID_LEN
            && s.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && s.chars().all(|c| {
                c.is_ascii_lowercase()
                    || c.is_ascii_digit()
                    || matches!(c, '.' | '_' | '-' | ':' | '/')
            })
    }

    /// The ID text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for ModelId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Who pays for a model's use.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelSource {
    /// Managed AI: billed in credits of the AI plan; always priced.
    Managed,
    /// The user's own key: never consumes credits, so never priced (D-21).
    Byok,
}

impl ModelSource {
    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            ModelSource::Managed => "managed",
            ModelSource::Byok => "byok",
        }
    }
}

/// How fast a model typically answers, as the operator declares it (router input, blueprint §11.1 "latency").
/// Ordered fastest first.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum LatencyTier {
    /// Interactive answers.
    Fast,
    /// The default when the document does not say.
    #[default]
    Standard,
    /// Large or reasoning models.
    Slow,
}

/// One operation of the gateway interface.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Operation {
    /// Free-text completion.
    Complete,
    /// Output validated against a typed schema.
    StructuredOutput,
    /// Transient relevance ranking of candidates (never stored).
    Rank,
    /// Incremental completion.
    Stream,
}

/// What a model can do and its limits.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelCapabilities {
    /// Free-text completion.
    pub complete: bool,
    /// Schema-bound output.
    pub structured_output: bool,
    /// Transient ranking.
    pub rank: bool,
    /// Streaming.
    pub stream: bool,
    /// Largest prompt, in (estimated) tokens.
    pub max_context_tokens: u32,
    /// Largest output, in tokens; at most the context.
    pub max_output_tokens: u32,
    /// Languages the model is suited for (BCP 47 tags); empty means no restriction declared.
    #[serde(default)]
    pub languages: Vec<String>,
}

impl ModelCapabilities {
    /// Whether the model offers `op`.
    pub fn supports(&self, op: Operation) -> bool {
        match op {
            Operation::Complete => self.complete,
            Operation::StructuredOutput => self.structured_output,
            Operation::Rank => self.rank,
            Operation::Stream => self.stream,
        }
    }
}

/// Price of a managed model in fixed-precision integer credit units (blueprint §11.4), from a versioned pricing
/// configuration.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelPricing {
    /// Version of the pricing configuration the price belongs to.
    pub pricing_version: String,
    /// Credits per started 1,000 input tokens.
    pub input_credits_per_1k_tokens: u64,
    /// Credits per started 1,000 output tokens.
    pub output_credits_per_1k_tokens: u64,
}

impl ModelPricing {
    /// Credits for a usage: every started thousand tokens is charged; saturates instead of wrapping.
    pub fn credits(&self, input_tokens: u64, output_tokens: u64) -> u64 {
        let part = |tokens: u64, per_1k: u64| tokens.div_ceil(1000).saturating_mul(per_1k);
        part(input_tokens, self.input_credits_per_1k_tokens)
            .saturating_add(part(output_tokens, self.output_credits_per_1k_tokens))
    }
}

/// One model of the registry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelEntry {
    /// Model ID.
    pub id: ModelId,
    /// ID of the provider that serves it ([`crate::ModelProvider::id`]).
    pub provider: String,
    /// Name shown to users.
    pub display_name: String,
    /// Managed or BYOK.
    pub source: ModelSource,
    /// Operations and limits.
    pub capabilities: ModelCapabilities,
    /// Credit price; required for managed models, absent for BYOK.
    #[serde(default)]
    pub pricing: Option<ModelPricing>,
    /// Whether the operator offers it now.
    #[serde(default = "enabled_default")]
    pub enabled: bool,
    /// Typical latency; [`LatencyTier::Standard`] when absent (P13.03 router).
    #[serde(default)]
    pub latency: LatencyTier,
}

fn enabled_default() -> bool {
    true
}

impl ModelEntry {
    /// Checks the entry on its own (the registry also refuses duplicates).
    pub fn validate(&self) -> Result<(), RegistryError> {
        if !self.id.is_valid() {
            return Err(RegistryError::InvalidModelId);
        }
        let id = || self.id.clone();
        if self.provider.trim().is_empty() {
            return Err(RegistryError::EmptyField(id(), "provider"));
        }
        if self.display_name.trim().is_empty() {
            return Err(RegistryError::EmptyField(id(), "display_name"));
        }
        let c = &self.capabilities;
        if !(c.complete || c.structured_output || c.rank || c.stream) {
            return Err(RegistryError::NoCapability(id()));
        }
        if c.max_context_tokens == 0
            || c.max_output_tokens == 0
            || c.max_output_tokens > c.max_context_tokens
        {
            return Err(RegistryError::InvalidLimits(id()));
        }
        match (self.source, &self.pricing) {
            (ModelSource::Managed, None) => Err(RegistryError::MissingPricing(id())),
            (ModelSource::Byok, Some(_)) => Err(RegistryError::UnexpectedPricing(id())),
            (ModelSource::Managed, Some(p)) if p.pricing_version.trim().is_empty() => {
                Err(RegistryError::EmptyField(id(), "pricing_version"))
            }
            _ => Ok(()),
        }
    }
}
