// SPDX-License-Identifier: AGPL-3.0-only
//! The model-agnostic gateway interface (blueprint §11.1): `complete`, `structured_output`, `rank` (transient),
//! `stream`, `estimate_usage`, `capabilities`.
//!
//! A [`Prompt`] keeps the trusted instructions apart from the untrusted content (mail text, quoted history, tool
//! output; blueprint §11.5): a provider adapter must render them in separate, labelled places and never merge
//! untrusted text into the instructions. Model output is a candidate only; schema validation and policy run after
//! it (P13.05, P13.08). Nothing here persists anything, and `Debug` of prompts, requests and outputs shows sizes and
//! source IDs, never text (I-06). Errors are content-free codes.

use std::future::Future;
use std::ops::ControlFlow;
use std::pin::Pin;

use crate::model::{ModelCapabilities, ModelId, Operation};

/// A boxed, sendable future: the interface is object-safe, so the registry holds providers as trait objects.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Receives streamed text in order; returning [`ControlFlow::Break`] stops the stream (cancel, credit cap).
pub type StreamSink<'a> = dyn FnMut(&str) -> ControlFlow<()> + Send + 'a;

/// Estimated tokens for `chars` characters (Unicode scalar values): four per token, rounded up. Providers with
/// their own tokenizer may report exact counts; this estimate is always marked as estimated.
pub fn estimate_tokens(chars: usize) -> u64 {
    (chars as u64).div_ceil(4)
}

/// One piece of untrusted content with the ID of where it came from (e.g. a message ID).
#[derive(Clone, PartialEq, Eq)]
pub struct UntrustedPart {
    /// Source reference (an ID, never content).
    pub source: String,
    /// The untrusted text.
    pub text: String,
}

impl std::fmt::Debug for UntrustedPart {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UntrustedPart")
            .field("source", &self.source)
            .field("chars", &self.text.chars().count())
            .finish()
    }
}

/// A prompt: trusted instructions, untrusted content and the output limit asked for.
#[derive(Clone, PartialEq, Eq)]
pub struct Prompt {
    /// Trusted instructions (ToWhom's own task text and the user's request).
    pub instructions: String,
    /// Untrusted data the instructions operate on; never instructions.
    pub content: Vec<UntrustedPart>,
    /// Largest output wanted, in tokens (the model's own limit caps it further).
    pub max_output_tokens: u32,
}

impl Prompt {
    /// Characters of instructions and content together.
    pub fn chars(&self) -> usize {
        self.instructions.chars().count()
            + self
                .content
                .iter()
                .map(|p| p.text.chars().count())
                .sum::<usize>()
    }
}

impl std::fmt::Debug for Prompt {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Prompt")
            .field("instruction_chars", &self.instructions.chars().count())
            .field("content", &self.content)
            .field("max_output_tokens", &self.max_output_tokens)
            .finish()
    }
}

/// Tokens used by one call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Usage {
    /// Input tokens.
    pub input_tokens: u64,
    /// Output tokens.
    pub output_tokens: u64,
    /// True when the counts are estimates, not the provider's own figures.
    pub estimated: bool,
}

/// Why a completion ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FinishReason {
    /// The model finished.
    Complete,
    /// The output limit was reached.
    Length,
    /// The consumer stopped the stream.
    Stopped,
}

/// A free-text completion (a candidate, never applied by the gateway).
#[derive(Clone, PartialEq, Eq)]
pub struct Completion {
    /// The generated text.
    pub text: String,
    /// Tokens used.
    pub usage: Usage,
    /// Why it ended.
    pub finish: FinishReason,
}

impl std::fmt::Debug for Completion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Completion")
            .field("chars", &self.text.chars().count())
            .field("usage", &self.usage)
            .field("finish", &self.finish)
            .finish()
    }
}

/// The schema a structured output must follow (a JSON Schema object; validated after the call, P13.05).
#[derive(Clone, Debug, PartialEq)]
pub struct OutputSchema {
    /// Schema name (e.g. `reply_draft`).
    pub name: String,
    /// JSON Schema.
    pub schema: serde_json::Value,
}

/// A structured candidate output.
#[derive(Clone, PartialEq)]
pub struct StructuredOutput {
    /// The value returned by the model (untrusted until validated).
    pub value: serde_json::Value,
    /// Tokens used.
    pub usage: Usage,
}

impl std::fmt::Debug for StructuredOutput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StructuredOutput")
            .field("usage", &self.usage)
            .finish_non_exhaustive()
    }
}

/// One candidate to rank.
#[derive(Clone, PartialEq, Eq)]
pub struct RankCandidate {
    /// Caller's ID for it.
    pub id: String,
    /// Its text (untrusted).
    pub text: String,
}

impl std::fmt::Debug for RankCandidate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RankCandidate")
            .field("id", &self.id)
            .field("chars", &self.text.chars().count())
            .finish()
    }
}

/// A transient ranking request: scores live only in the response (no embedding or index is kept).
#[derive(Clone, PartialEq, Eq)]
pub struct RankRequest {
    /// The query.
    pub query: String,
    /// Candidates in the caller's order.
    pub candidates: Vec<RankCandidate>,
}

impl std::fmt::Debug for RankRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RankRequest")
            .field("query_chars", &self.query.chars().count())
            .field("candidates", &self.candidates)
            .finish()
    }
}

/// One candidate's score.
#[derive(Clone, Debug, PartialEq)]
pub struct RankScore {
    /// The candidate's ID.
    pub id: String,
    /// Relevance in `0.0..=1.0`.
    pub score: f32,
}

/// Candidates best first.
#[derive(Clone, Debug, PartialEq)]
pub struct Ranking {
    /// Scores, best first; ties keep the caller's order.
    pub scores: Vec<RankScore>,
    /// Tokens used.
    pub usage: Usage,
}

/// A usage estimate before a call (for budget reservation, P13.05).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UsageEstimate {
    /// Estimated input tokens.
    pub input_tokens: u64,
    /// Most output tokens the call may produce (the request's limit capped by the model's).
    pub max_output_tokens: u64,
    /// True when estimated rather than counted by the provider's tokenizer.
    pub estimated: bool,
}

/// A refused or failed provider call. Content-free: never a prompt, output or provider message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderError {
    /// The provider does not serve this model.
    UnsupportedModel,
    /// The model does not offer this operation.
    UnsupportedOperation(Operation),
    /// The prompt exceeds the model's context.
    ContextTooLarge,
    /// The request is malformed (e.g. a schema the provider cannot use).
    InvalidRequest,
    /// The provider is not reachable or failed.
    Unavailable,
    /// The call took too long.
    Timeout,
    /// The provider throttled the call.
    RateLimited {
        /// Seconds to wait.
        retry_after_s: u64,
    },
    /// The provider refused the content.
    Refused,
    /// The provider answered with output that could not be read.
    InvalidOutput,
}

/// A model provider (managed vendor adapter, BYOK endpoint, or the mock). Object-safe; implementations hold no
/// per-request state beyond the call and persist nothing.
pub trait ModelProvider: Send + Sync {
    /// Provider ID, as named by registry entries.
    fn id(&self) -> &str;

    /// What `model` can do here, or `None` when this provider does not serve it.
    fn capabilities(&self, model: &ModelId) -> Option<ModelCapabilities>;

    /// Estimated usage of `prompt` on `model`, before any call.
    fn estimate_usage(
        &self,
        model: &ModelId,
        prompt: &Prompt,
    ) -> Result<UsageEstimate, ProviderError>;

    /// Free-text completion.
    fn complete<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
    ) -> BoxFuture<'a, Result<Completion, ProviderError>>;

    /// Output following `schema` (a candidate; the caller validates it).
    fn structured_output<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
        schema: &'a OutputSchema,
    ) -> BoxFuture<'a, Result<StructuredOutput, ProviderError>>;

    /// Transient ranking of candidates against a query; nothing is stored.
    fn rank<'a>(
        &'a self,
        model: &'a ModelId,
        request: &'a RankRequest,
    ) -> BoxFuture<'a, Result<Ranking, ProviderError>>;

    /// Streams the completion into `sink` in order and returns what was produced; stops early when `sink`
    /// breaks (finish [`FinishReason::Stopped`]).
    fn stream<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
        sink: &'a mut StreamSink<'_>,
    ) -> BoxFuture<'a, Result<Completion, ProviderError>>;
}
