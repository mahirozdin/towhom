// SPDX-License-Identifier: AGPL-3.0-only
//! AI search (P13.07; blueprint §8.8 "AI search", §11 AI features; docs/architecture/ai-gateway.md#ai-search,
//! docs/architecture/sync.md#ai-search).
//!
//! AI search answers a user's question about one mailbox from **lexical candidates** — the client's local full-text
//! hits plus the provider's server search — which are **reranked transiently** at request time and the best of
//! which become the untrusted content of the answer. There is no persistent embedding or vector index anywhere: the
//! ranking scores live only in the response (I-06, I-02), and nothing here stores, logs or caches content.
//!
//! * [`merge_candidates`] — local and provider candidates, each once: messages both found first, then local-only and
//!   provider-only alternately, each in its own order; at most [`MAX_CANDIDATES`] (more is a coverage gap).
//! * [`run`] — routes the answer once (task `search`, auto or manual, under the organization policy, for the largest
//!   context the answer can have), then — only when that same model offers `rank` — reranks every candidate on it
//!   ([`crate::ModelProvider::rank`], reserved and settled like any managed call under `<key>#rank`), so the context
//!   never reaches a second provider; without `rank`, or when the rank call fails, the lexical order stands. The
//!   best [`ANSWER_CANDIDATES`] candidates are the answer's untrusted content ([`crate::lifecycle::run_on_route`]).
//! * [`coverage`] — `searched_scope` facts → `coverage`: complete only when the lexical search covered the mailbox
//!   (the local index answered fully, or the provider searched it fully), no candidate was cut and every candidate
//!   could be read. Even then it never claims full semantic coverage of the archive.
//!
//! The ranking a provider returns is untrusted: unknown or repeated IDs are dropped, scores are clamped to
//! `0.0..=1.0`, and a candidate the ranking omits keeps its place after the ranked ones.

use std::future::Future;

use crate::lifecycle::{self, AiOutcome, AiRequest, CreditLedger, LifecycleError, ledger_error};
use crate::model::{ModelSource, Operation};
use crate::policy::AiPolicy;
use crate::provider::{RankCandidate, RankRequest, RankScore, UntrustedPart, estimate_tokens};
use crate::registry::ModelRegistry;
use crate::router::{RouteRequest, TaskType, route_inner};

/// Most candidates one AI search considers (local and provider together).
pub const MAX_CANDIDATES: usize = 20;
/// Candidates whose text the answer is built from (the best after reranking).
pub const ANSWER_CANDIDATES: usize = 5;
/// Characters of each candidate's text the rank call sees.
pub const RANK_CHARS: usize = 1200;

/// Which lexical search found a candidate.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Origin {
    /// The client's local full-text index.
    Local,
    /// The provider's server search.
    Provider,
    /// Both.
    Both,
}

impl Origin {
    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Origin::Local => "local",
            Origin::Provider => "provider",
            Origin::Both => "both",
        }
    }
}

/// One lexical candidate (an ID, never content).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    /// Message ID.
    pub id: String,
    /// Where it was found.
    pub origin: Origin,
}

/// The merged candidate list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Merged {
    /// Candidates in lexical order.
    pub candidates: Vec<Candidate>,
    /// More candidates existed than `max` (a coverage gap).
    pub cut: bool,
}

fn unique(ids: &[String]) -> Vec<&String> {
    let mut out: Vec<&String> = Vec::new();
    for id in ids {
        if !out.contains(&id) {
            out.push(id);
        }
    }
    out
}

/// Merges local and provider candidates (module docs): each ID once, both-found first, then local-only and
/// provider-only alternately in their own orders; at most `max`.
pub fn merge_candidates(local: &[String], provider: &[String], max: usize) -> Merged {
    let local = unique(local);
    let provider = unique(provider);
    let mut both = Vec::new();
    let mut only_local = Vec::new();
    for id in &local {
        if provider.contains(id) {
            both.push(Candidate {
                id: (*id).clone(),
                origin: Origin::Both,
            });
        } else {
            only_local.push(*id);
        }
    }
    let only_provider: Vec<&String> = provider
        .iter()
        .copied()
        .filter(|id| !local.contains(id))
        .collect();
    let mut all = both;
    let (mut l, mut p) = (only_local.into_iter(), only_provider.into_iter());
    loop {
        let (a, b) = (l.next(), p.next());
        if a.is_none() && b.is_none() {
            break;
        }
        if let Some(id) = a {
            all.push(Candidate {
                id: id.clone(),
                origin: Origin::Local,
            });
        }
        if let Some(id) = b {
            all.push(Candidate {
                id: id.clone(),
                origin: Origin::Provider,
            });
        }
    }
    let cut = all.len() > max;
    all.truncate(max);
    Merged {
        candidates: all,
        cut,
    }
}

/// Why a search's coverage is not complete.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum CoverageGap {
    /// The client's local index could not answer the search for the whole mailbox.
    LocalPartial,
    /// The provider was not searched (no search term, or no server search for this account).
    ProviderNotSearched,
    /// The provider search did not cover everything (failure, unsynced hits, a cut result).
    ProviderPartial,
    /// More candidates were found than one search considers ([`MAX_CANDIDATES`]).
    CandidatesCut,
    /// A candidate could not be read from the provider.
    UnreadableCandidates,
}

impl CoverageGap {
    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            CoverageGap::LocalPartial => "local_partial",
            CoverageGap::ProviderNotSearched => "provider_not_searched",
            CoverageGap::ProviderPartial => "provider_partial",
            CoverageGap::CandidatesCut => "candidates_cut",
            CoverageGap::UnreadableCandidates => "unreadable_candidates",
        }
    }
}

/// What was searched (the facts behind `searched_scope`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScopeFacts {
    /// The client reports that its local index answered the search for the whole mailbox.
    pub local_complete: bool,
    /// The provider's server search ran.
    pub provider_searched: bool,
    /// It covered everything asked for.
    pub provider_complete: bool,
    /// Candidates were cut at [`MAX_CANDIDATES`].
    pub cut: bool,
    /// Candidates that could not be read.
    pub unreadable: usize,
}

/// The completeness indicator.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Coverage {
    /// Every lexical candidate of the whole mailbox was considered. Never a claim of semantic coverage.
    pub complete: bool,
    /// Why not, in a stable order.
    pub gaps: Vec<CoverageGap>,
}

/// `searched_scope` facts → coverage (module docs).
pub fn coverage(f: &ScopeFacts) -> Coverage {
    let mut gaps = Vec::new();
    let lexical = f.local_complete || (f.provider_searched && f.provider_complete);
    if !lexical {
        gaps.push(CoverageGap::LocalPartial);
        gaps.push(if f.provider_searched {
            CoverageGap::ProviderPartial
        } else {
            CoverageGap::ProviderNotSearched
        });
    }
    if f.cut {
        gaps.push(CoverageGap::CandidatesCut);
    }
    if f.unreadable > 0 {
        gaps.push(CoverageGap::UnreadableCandidates);
    }
    Coverage {
        complete: gaps.is_empty(),
        gaps,
    }
}

/// A candidate after reranking.
#[derive(Clone, Debug, PartialEq)]
pub struct Ranked {
    /// Message ID.
    pub id: String,
    /// Where it was found.
    pub origin: Origin,
    /// Transient relevance in `0.0..=1.0`; `None` when not reranked (or the ranking omitted it).
    pub score: Option<f32>,
}

/// Applies an untrusted ranking to `candidates` (module docs); without one the lexical order stands.
pub fn apply_ranking(candidates: &[Candidate], ranking: Option<&[RankScore]>) -> Vec<Ranked> {
    let Some(scores) = ranking else {
        return candidates
            .iter()
            .map(|c| Ranked {
                id: c.id.clone(),
                origin: c.origin,
                score: None,
            })
            .collect();
    };
    let mut ranked: Vec<Ranked> = Vec::new();
    for s in scores {
        let Some(c) = candidates.iter().find(|c| c.id == s.id) else {
            continue;
        };
        if ranked.iter().any(|r| r.id == c.id) {
            continue;
        }
        let score = if s.score.is_finite() {
            s.score.clamp(0.0, 1.0)
        } else {
            0.0
        };
        ranked.push(Ranked {
            id: c.id.clone(),
            origin: c.origin,
            score: Some(score),
        });
    }
    // Best first whatever order the provider answered in; ties keep the provider's order.
    ranked.sort_by(|a, b| b.score.unwrap_or(0.0).total_cmp(&a.score.unwrap_or(0.0)));
    for c in candidates {
        if !ranked.iter().any(|r| r.id == c.id) {
            ranked.push(Ranked {
                id: c.id.clone(),
                origin: c.origin,
                score: None,
            });
        }
    }
    ranked
}

/// One candidate with its (untrusted) text.
#[derive(Clone, PartialEq, Eq)]
pub struct SearchCandidate {
    /// The candidate.
    pub candidate: Candidate,
    /// Its context text (untrusted; never stored).
    pub text: String,
}

impl std::fmt::Debug for SearchCandidate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SearchCandidate")
            .field("candidate", &self.candidate)
            .field("chars", &self.text.chars().count())
            .finish()
    }
}

/// One AI search after the service's checks and context building.
#[derive(Clone, Debug)]
pub struct SearchRun {
    /// Organization, key, selection, languages, sources, permission, deadline, the trusted instructions and the
    /// output limit. Its task must be [`TaskType::Search`]; its content is replaced by the best candidates; no
    /// output schema.
    pub request: AiRequest,
    /// The user's question (the rank query).
    pub question: String,
    /// Candidates in lexical order (1..=[`MAX_CANDIDATES`]).
    pub candidates: Vec<SearchCandidate>,
}

/// A served AI search.
#[derive(Clone, Debug)]
pub struct SearchOutcome {
    /// The answer; its credits include the rank call's charge.
    pub answer: AiOutcome,
    /// Every candidate, best first.
    pub ranked: Vec<Ranked>,
    /// The answering model reranked the candidates.
    pub reranked: bool,
}

fn truncate(text: &str, chars: usize) -> String {
    text.chars().take(chars).collect()
}

/// Runs one AI search (module docs). `cancel` resolving stops whichever call is running.
pub async fn run(
    registry: &ModelRegistry,
    policy: &AiPolicy,
    ledger: &dyn CreditLedger,
    search: &SearchRun,
    cancel: impl Future<Output = ()>,
) -> Result<SearchOutcome, LifecycleError> {
    let base = &search.request;
    if base.task != TaskType::Search || base.schema.is_some() {
        return Err(LifecycleError::InvalidRequest(
            "an AI search is a free-text search task",
        ));
    }
    if search.candidates.is_empty() || search.candidates.len() > MAX_CANDIDATES {
        return Err(LifecycleError::InvalidRequest(
            "an AI search needs 1 to 20 candidates",
        ));
    }
    if search.question.trim().is_empty() {
        return Err(LifecycleError::InvalidRequest(
            "an AI search needs a question",
        ));
    }
    let max_output = base.prompt.max_output_tokens;
    if max_output == 0 || max_output > lifecycle::MAX_OUTPUT_TOKENS {
        return Err(LifecycleError::InvalidRequest(
            "max_output_tokens is out of range",
        ));
    }
    if base.key.is_empty() || base.key.len() + "#rank".len() > lifecycle::MAX_KEY_BYTES {
        return Err(LifecycleError::InvalidRequest(
            "idempotency key is out of range",
        ));
    }

    // One route for rank and answer: sized for the largest answer context these candidates can make.
    let mut lengths: Vec<usize> = search
        .candidates
        .iter()
        .map(|c| c.text.chars().count())
        .collect();
    lengths.sort_unstable_by(|a, b| b.cmp(a));
    let answer_chars = base.prompt.instructions.chars().count()
        + lengths.iter().take(ANSWER_CANDIDATES).sum::<usize>();
    let route = route_inner(
        registry,
        policy,
        &RouteRequest {
            task: TaskType::Search,
            operation: Operation::Complete,
            languages: base.languages.clone(),
            context_tokens: estimate_tokens(answer_chars),
            max_output_tokens: u64::from(max_output),
            sources: base.sources.clone(),
            selection: base.selection.clone(),
        },
        base.byok_keys.as_ref(),
    )
    .map_err(LifecycleError::Route)?;

    let cancel = std::pin::pin!(cancel);
    let mut cancel = cancel;
    let candidates: Vec<Candidate> = search
        .candidates
        .iter()
        .map(|c| c.candidate.clone())
        .collect();
    let model = route.model().clone();
    let entry = &model.entry;
    let price = |input: u64, output: u64| {
        entry
            .pricing
            .as_ref()
            .map_or(0, |p| p.credits(input, output))
    };
    let mut rank_charged = 0u64;
    let mut rank_reconcile = false;
    let mut scores = None;
    let rank_request = RankRequest {
        query: search.question.clone(),
        candidates: search
            .candidates
            .iter()
            .map(|c| RankCandidate {
                id: c.candidate.id.clone(),
                text: truncate(&c.text, RANK_CHARS),
            })
            .collect(),
    };
    let rank_estimate = estimate_tokens(
        rank_request.query.chars().count()
            + rank_request
                .candidates
                .iter()
                .map(|c| c.text.chars().count())
                .sum::<usize>(),
    );
    if entry.capabilities.supports(Operation::Rank)
        && rank_estimate <= u64::from(entry.capabilities.max_context_tokens)
    {
        let reservation = if entry.source == ModelSource::Managed {
            let key = format!("{}#rank", base.key);
            Some(
                ledger
                    .reserve(&base.organization, &key, price(rank_estimate, 0))
                    .await
                    .map_err(ledger_error)?,
            )
        } else {
            None
        };
        let call = model.provider.rank(&entry.id, &rank_request);
        let outcome = tokio::select! {
            biased;
            () = cancel.as_mut() => None,
            r = tokio::time::timeout(base.timeout, call) => Some(r),
        };
        // Settle like any call: actual usage, the input only when ambiguous, nothing when unused.
        let (used, ambiguous) = match &outcome {
            Some(Ok(Ok(r))) => (price(r.usage.input_tokens, r.usage.output_tokens), false),
            None
            | Some(Err(_))
            | Some(Ok(Err(crate::ProviderError::Timeout | crate::ProviderError::InvalidOutput))) => {
                (price(rank_estimate, 0), true)
            }
            Some(Ok(Err(_))) => (0, false),
        };
        if let Some(r) = &reservation {
            rank_reconcile |= ambiguous;
            match ledger.settle(r, used).await {
                Ok(s) => rank_charged += s.captured,
                Err(_) => {
                    rank_reconcile = true;
                    rank_charged += used.min(r.units);
                }
            }
        }
        match outcome {
            None => return Err(LifecycleError::Cancelled),
            Some(Ok(Ok(r))) => scores = Some(r.scores),
            // A failed or late rank call leaves the lexical order; it never moves the context elsewhere.
            Some(_) => {}
        }
    }

    let ranked = apply_ranking(&candidates, scores.as_deref());
    let mut request = base.clone();
    request.prompt.content = ranked
        .iter()
        .take(ANSWER_CANDIDATES)
        .filter_map(|r| {
            search
                .candidates
                .iter()
                .find(|c| c.candidate.id == r.id)
                .map(|c| UntrustedPart {
                    source: r.id.clone(),
                    text: c.text.clone(),
                })
        })
        .collect();
    let mut answer =
        lifecycle::run_on_route(registry, route, ledger, &request, cancel, None).await?;
    if let Some(c) = answer.credits.as_mut() {
        c.charged += rank_charged;
        c.reconcile |= rank_reconcile;
    }
    Ok(SearchOutcome {
        answer,
        ranked,
        reranked: scores.is_some(),
    })
}
