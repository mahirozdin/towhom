// SPDX-License-Identifier: AGPL-3.0-only
//! A deterministic mock provider (P13.02) for tests and the AI evaluation suite (P13.09): no network, no clock, no
//! randomness. The same model and prompt always give the same output; any change of model, instructions, source
//! or text changes it. It honours each model's capabilities and limits like a real adapter, and can be told to fail
//! the next calls of a model (router and lifecycle tests).

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Mutex, PoisonError};

use serde_json::{Map, Value};

use crate::model::{ModelCapabilities, ModelId, Operation};
use crate::provider::{
    BoxFuture, Completion, FinishReason, ModelProvider, OutputSchema, Prompt, ProviderError,
    RankRequest, RankScore, Ranking, StreamSink, StructuredOutput, Usage, UsageEstimate,
    estimate_tokens,
};

const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

fn fnv(mut h: u64, bytes: &[u8]) -> u64 {
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(FNV_PRIME);
    }
    // Field separator, so ("ab","c") and ("a","bc") differ.
    h ^= 0xff;
    h.wrapping_mul(FNV_PRIME)
}

/// The deterministic mock provider.
pub struct MockProvider {
    id: String,
    models: BTreeMap<ModelId, ModelCapabilities>,
    failures: Mutex<BTreeMap<ModelId, VecDeque<ProviderError>>>,
}

impl std::fmt::Debug for MockProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MockProvider")
            .field("id", &self.id)
            .field("models", &self.models.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl MockProvider {
    /// A mock registered under provider ID `id`, serving no model yet.
    pub fn new(id: impl Into<String>) -> Self {
        MockProvider {
            id: id.into(),
            models: BTreeMap::new(),
            failures: Mutex::new(BTreeMap::new()),
        }
    }

    /// Serves `model` with `capabilities`.
    pub fn with_model(mut self, model: ModelId, capabilities: ModelCapabilities) -> Self {
        self.models.insert(model, capabilities);
        self
    }

    /// Makes the next call on `model` fail with `error` (queued: several calls queue several failures).
    pub fn fail_next(&self, model: &ModelId, error: ProviderError) {
        self.failures
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(model.clone())
            .or_default()
            .push_back(error);
    }

    /// The model's capabilities if it offers `op`, after any scripted failure.
    fn admit(&self, model: &ModelId, op: Operation) -> Result<&ModelCapabilities, ProviderError> {
        let caps = self
            .models
            .get(model)
            .ok_or(ProviderError::UnsupportedModel)?;
        if !caps.supports(op) {
            return Err(ProviderError::UnsupportedOperation(op));
        }
        if let Some(e) = self
            .failures
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get_mut(model)
            .and_then(VecDeque::pop_front)
        {
            return Err(e);
        }
        Ok(caps)
    }

    fn estimate(caps: &ModelCapabilities, prompt: &Prompt) -> Result<UsageEstimate, ProviderError> {
        let input_tokens = estimate_tokens(prompt.chars());
        if input_tokens > u64::from(caps.max_context_tokens) {
            return Err(ProviderError::ContextTooLarge);
        }
        Ok(UsageEstimate {
            input_tokens,
            max_output_tokens: u64::from(prompt.max_output_tokens.min(caps.max_output_tokens)),
            estimated: true,
        })
    }

    fn digest(model: &ModelId, prompt: &Prompt) -> u64 {
        let mut h = fnv(FNV_OFFSET, model.as_str().as_bytes());
        h = fnv(h, prompt.instructions.as_bytes());
        for p in &prompt.content {
            h = fnv(h, p.source.as_bytes());
            h = fnv(h, p.text.as_bytes());
        }
        h
    }

    /// The full completion `model` gives for `prompt`, cut at the output limit.
    fn completion(
        &self,
        model: &ModelId,
        caps: &ModelCapabilities,
        prompt: &Prompt,
    ) -> Result<Completion, ProviderError> {
        let est = Self::estimate(caps, prompt)?;
        let digest = Self::digest(model, prompt);
        let full = format!(
            "mock completion {digest:016x} over {} untrusted parts and {} characters",
            prompt.content.len(),
            prompt.chars()
        );
        let limit = usize::try_from(est.max_output_tokens.saturating_mul(4)).unwrap_or(usize::MAX);
        let (text, finish) = if full.chars().count() > limit {
            (full.chars().take(limit).collect(), FinishReason::Length)
        } else {
            (full, FinishReason::Complete)
        };
        Ok(Completion {
            usage: Usage {
                input_tokens: est.input_tokens,
                output_tokens: estimate_tokens(text.chars().count()),
                estimated: true,
            },
            text,
            finish,
        })
    }
}

/// A deterministic value for `schema` (objects, strings, integers, numbers, booleans, arrays).
fn fill(schema: &Value, seed: u64, name: &str) -> Value {
    let h = fnv(seed, name.as_bytes());
    match schema.get("type").and_then(Value::as_str) {
        Some("object") => {
            let mut out = Map::new();
            if let Some(props) = schema.get("properties").and_then(Value::as_object) {
                for (k, v) in props {
                    out.insert(k.clone(), fill(v, h, k));
                }
            }
            Value::Object(out)
        }
        Some("string") => Value::String(format!("mock {name} {:08x}", h as u32)),
        Some("integer") => Value::from(h % 1000),
        Some("number") => Value::from((h % 1000) as f64 / 10.0),
        Some("boolean") => Value::Bool(h & 1 == 0),
        Some("array") => Value::Array(vec![]),
        _ => Value::Null,
    }
}

/// Lowercased alphanumeric terms.
fn terms(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(str::to_lowercase)
        .collect()
}

impl ModelProvider for MockProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn capabilities(&self, model: &ModelId) -> Option<ModelCapabilities> {
        self.models.get(model).cloned()
    }

    fn estimate_usage(
        &self,
        model: &ModelId,
        prompt: &Prompt,
    ) -> Result<UsageEstimate, ProviderError> {
        let caps = self
            .models
            .get(model)
            .ok_or(ProviderError::UnsupportedModel)?;
        Self::estimate(caps, prompt)
    }

    fn complete<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
    ) -> BoxFuture<'a, Result<Completion, ProviderError>> {
        Box::pin(async move {
            let caps = self.admit(model, Operation::Complete)?;
            self.completion(model, caps, prompt)
        })
    }

    fn structured_output<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
        schema: &'a OutputSchema,
    ) -> BoxFuture<'a, Result<StructuredOutput, ProviderError>> {
        Box::pin(async move {
            let caps = self.admit(model, Operation::StructuredOutput)?;
            if schema.schema.get("type").and_then(Value::as_str) != Some("object") {
                return Err(ProviderError::InvalidRequest);
            }
            let est = Self::estimate(caps, prompt)?;
            let value = fill(&schema.schema, Self::digest(model, prompt), &schema.name);
            let output_tokens = estimate_tokens(value.to_string().chars().count());
            Ok(StructuredOutput {
                value,
                usage: Usage {
                    input_tokens: est.input_tokens,
                    output_tokens,
                    estimated: true,
                },
            })
        })
    }

    fn rank<'a>(
        &'a self,
        model: &'a ModelId,
        request: &'a RankRequest,
    ) -> BoxFuture<'a, Result<Ranking, ProviderError>> {
        Box::pin(async move {
            let caps = self.admit(model, Operation::Rank)?;
            let chars = request.query.chars().count()
                + request
                    .candidates
                    .iter()
                    .map(|c| c.text.chars().count())
                    .sum::<usize>();
            let input_tokens = estimate_tokens(chars);
            if input_tokens > u64::from(caps.max_context_tokens) {
                return Err(ProviderError::ContextTooLarge);
            }
            let mut query = terms(&request.query);
            query.sort();
            query.dedup();
            let mut scores: Vec<RankScore> = request
                .candidates
                .iter()
                .map(|c| {
                    let have = terms(&c.text);
                    let hits = query.iter().filter(|t| have.contains(t)).count();
                    RankScore {
                        id: c.id.clone(),
                        score: if query.is_empty() {
                            0.0
                        } else {
                            hits as f32 / query.len() as f32
                        },
                    }
                })
                .collect();
            // Stable: ties keep the caller's order.
            scores.sort_by(|a, b| b.score.total_cmp(&a.score));
            Ok(Ranking {
                scores,
                usage: Usage {
                    input_tokens,
                    output_tokens: 0,
                    estimated: true,
                },
            })
        })
    }

    fn stream<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
        sink: &'a mut StreamSink<'_>,
    ) -> BoxFuture<'a, Result<Completion, ProviderError>> {
        Box::pin(async move {
            let caps = self.admit(model, Operation::Stream)?;
            let full = self.completion(model, caps, prompt)?;
            let mut sent = String::new();
            for chunk in full.text.split_inclusive(' ') {
                sent.push_str(chunk);
                if sink(chunk).is_break() {
                    return Ok(Completion {
                        usage: Usage {
                            output_tokens: estimate_tokens(sent.chars().count()),
                            ..full.usage
                        },
                        text: sent,
                        finish: FinishReason::Stopped,
                    });
                }
            }
            Ok(Completion { text: sent, ..full })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fnv_separates_fields() {
        let a = fnv(fnv(FNV_OFFSET, b"ab"), b"c");
        let b = fnv(fnv(FNV_OFFSET, b"a"), b"bc");
        assert_ne!(a, b);
    }

    #[test]
    fn the_stream_split_is_lossless() {
        let s = "a b  c ";
        assert_eq!(s.split_inclusive(' ').collect::<String>(), s);
    }
}
