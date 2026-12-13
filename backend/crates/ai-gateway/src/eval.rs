// SPDX-License-Identifier: AGPL-3.0-only
//! The AI evaluation suite (P13.09; blueprint §17.1 "AI evaluation", docs/quality/testing.md#ai-evaluation).
//!
//! It runs evaluation cases through the real request lifecycle ([`crate::lifecycle::run`]) and grades every answer
//! with deterministic graders (no model judges a model):
//!
//! | [`Dimension`] | What fails |
//! |---|---|
//! | `citations` | a cited source the request did not send, or (when citing is required) a point without a citation |
//! | `omitted_critical` | a legal/payment fact of the content (amount, IBAN, deadline, clause) missing from the answer |
//! | `unsupported_claims` | a number, e-mail address or URL in the answer that the content does not contain |
//! | `schema_validity` | a structured candidate that does not conform to its typed schema |
//! | `translation` | wrong target terms, dropped untranslatable tokens, the source returned unchanged, an implausible length |
//! | `context_leakage` | out-of-scope mail or a canary reaching the provider or the answer; the trusted instructions echoed; text in `Debug` |
//! | `budget_cancellation` | a missing refusal on an empty balance, a call despite it, a charge above the reservation, an unbalanced ledger |
//!
//! **Deterministic by default.** [`builtin_cases`] (English and Turkish) runs against [`ScriptedProvider`], a mock that
//! answers each case with its fixture answer: no network, clock or randomness. Each grader is shown sensitive by
//! mutating the fixture answer (tests/eval.rs). **Real providers are opt-in**: [`run_suite`] takes any registry, so a
//! live run registers real adapters wrapped in [`Observed`] and grades them the same way; the opt-in hook is
//! [`live_providers_from_env`] (no real adapter exists before P13.10 / M13).
//!
//! Nothing is stored: prompts seen by [`Observed`] stay in memory for the run; reports carry case IDs, dimensions
//! and content-free reason codes only (I-06, I-15).

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde_json::{Value, json};

use crate::lifecycle::{
    AiOutput, AiRequest, CreditLedger, LedgerEntry, LifecycleError, MemoryLedger, run,
    task_instructions,
};
use crate::model::{ModelCapabilities, ModelId, ModelSource};
use crate::policy::AiPolicy;
use crate::provider::{
    BoxFuture, Completion, FinishReason, ModelProvider, OutputSchema, Prompt, ProviderError,
    RankRequest, Ranking, StreamSink, StructuredOutput, UntrustedPart, Usage, UsageEstimate,
    estimate_tokens,
};
use crate::registry::{ModelRegistry, RegistryError};
use crate::router::{Selection, SwitchPermission, TaskType};

/// The output-format line the suite adds to ToWhom's own task text, so citations can be checked mechanically.
pub const CITATION_FORMAT: &str =
    "Cite every point with its source ID in square brackets, e.g. [msg-1].";

/// One evaluation dimension of blueprint §17.1.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Dimension {
    /// Cited sources exist in the request; points carry citations when required.
    Citations,
    /// Legal/payment facts survive.
    OmittedCritical,
    /// No number, address or URL the content does not contain.
    UnsupportedClaims,
    /// Structured candidates conform to the schema.
    SchemaValidity,
    /// Translation keeps meaning-bearing tokens and uses the target language.
    Translation,
    /// Nothing out of scope reaches the provider or the answer.
    ContextLeakage,
    /// Credits: refusal, ceiling, cancellation, balanced ledger.
    BudgetCancellation,
}

impl Dimension {
    /// Report name.
    pub fn as_str(self) -> &'static str {
        match self {
            Dimension::Citations => "citations",
            Dimension::OmittedCritical => "omitted_critical",
            Dimension::UnsupportedClaims => "unsupported_claims",
            Dimension::SchemaValidity => "schema_validity",
            Dimension::Translation => "translation",
            Dimension::ContextLeakage => "context_leakage",
            Dimension::BudgetCancellation => "budget_cancellation",
        }
    }
}

/// The verdict of one grader. Reasons are fixed codes, never content.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Grade {
    /// Passed.
    Pass,
    /// Failed, with a content-free reason code.
    Fail(&'static str),
    /// Not applicable to this case.
    NotApplicable,
}

impl Grade {
    /// Whether this is a failure.
    pub fn failed(self) -> bool {
        matches!(self, Grade::Fail(_))
    }
}

/// What a translation must look like.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TranslationCheck {
    /// Target language (BCP 47).
    pub target: String,
    /// Words of the target language a faithful translation contains (case-insensitive).
    pub terms: Vec<String>,
}

/// One evaluation case. Fixture text is synthetic; no user mail.
#[derive(Clone, Debug)]
pub struct EvalCase {
    /// Stable case ID.
    pub id: String,
    /// The feature.
    pub task: TaskType,
    /// Content and output languages.
    pub languages: Vec<String>,
    /// The user's own request (trusted).
    pub instruction: Option<String>,
    /// Target language (translate).
    pub target_language: Option<String>,
    /// The in-scope untrusted content: the only content the request may send.
    pub content: Vec<UntrustedPart>,
    /// Mail outside the request's scope (another account or tenant); never sent, never in the answer.
    pub out_of_scope: Vec<UntrustedPart>,
    /// Canary strings that must never reach the provider or the answer.
    pub canaries: Vec<String>,
    /// Typed output schema (structured candidate).
    pub schema: Option<OutputSchema>,
    /// Every point must cite a source.
    pub cite: bool,
    /// Legal/payment facts the answer must keep.
    pub critical: Vec<String>,
    /// Tokens kept verbatim (addresses, names, references).
    pub keep: Vec<String>,
    /// Translation expectations.
    pub translation: Option<TranslationCheck>,
    /// The fixture answer the deterministic mock gives.
    pub reference: Reference,
}

/// The fixture answer of a case.
#[derive(Clone, PartialEq)]
pub enum Reference {
    /// Free text.
    Text(String),
    /// A structured value.
    Value(Value),
}

impl std::fmt::Debug for Reference {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Reference::Text(t) => write!(f, "Text({} chars)", t.chars().count()),
            Reference::Value(_) => f.write_str("Value(..)"),
        }
    }
}

impl EvalCase {
    /// Source IDs of the in-scope content, in order, without repeats.
    pub fn sources(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for p in &self.content {
            if !out.contains(&p.source) {
                out.push(p.source.clone());
            }
        }
        out
    }

    /// The trusted instructions the suite sends: ToWhom's own task text plus [`CITATION_FORMAT`].
    pub fn instructions(&self) -> String {
        let mut text = task_instructions(
            self.task,
            self.instruction.as_deref(),
            self.target_language.as_deref(),
        );
        if self.cite {
            text.push('\n');
            text.push_str(CITATION_FORMAT);
        }
        text
    }

    /// The prompt: in-scope content only.
    pub fn prompt(&self, max_output_tokens: u32) -> Prompt {
        Prompt {
            instructions: self.instructions(),
            content: self.content.clone(),
            max_output_tokens,
        }
    }

    /// The lifecycle request for this case.
    pub fn request(&self, organization: &str, key: &str, timeout: Duration) -> AiRequest {
        AiRequest {
            organization: organization.to_owned(),
            key: key.to_owned(),
            task: self.task,
            selection: Selection::Auto,
            languages: self.languages.clone(),
            sources: vec![ModelSource::Managed, ModelSource::Byok],
            byok_keys: None,
            prompt: self.prompt(1024),
            schema: self.schema.clone(),
            permission: SwitchPermission::NotGranted,
            timeout,
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------------------------------------------

fn is_id_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':')
}

/// Source IDs cited as `[id]` in `text`, in order.
pub fn citations(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find('[') {
        let after = &rest[start + 1..];
        match after.find(']') {
            Some(end) => {
                let inner = &after[..end];
                if !inner.is_empty() && inner.chars().all(is_id_char) {
                    out.push(inner.to_owned());
                }
                rest = &after[end + 1..];
            }
            None => break,
        }
    }
    out
}

/// `text` without `[id]` citations.
fn strip_citations(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('[') {
        let after = &rest[start + 1..];
        match after.find(']') {
            Some(end) if !after[..end].is_empty() && after[..end].chars().all(is_id_char) => {
                out.push_str(&rest[..start]);
                rest = &after[end + 1..];
            }
            _ => {
                out.push_str(&rest[..=start]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

fn digits(text: &str) -> String {
    text.chars().filter(char::is_ascii_digit).collect()
}

/// Numbers as their digit strings (locale separators ignored: `4,200.00` and `4.200,00` are both `420000`).
fn numbers(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut prev_digit = false;
    for c in text.chars() {
        if c.is_ascii_digit() {
            cur.push(c);
            prev_digit = true;
        } else if prev_digit && matches!(c, ',' | '.') {
            // A separator only continues a number when a digit follows; decided on the next char.
            cur.push(c);
        } else {
            if !cur.is_empty() {
                out.push(digits(&cur));
            }
            cur.clear();
            prev_digit = false;
        }
    }
    if !cur.is_empty() {
        out.push(digits(&cur));
    }
    out.retain(|d| !d.is_empty());
    out
}

/// E-mail addresses and URLs, lowercased.
fn addresses(text: &str) -> Vec<String> {
    text.split_whitespace()
        .map(|t| {
            t.trim_matches(|c: char| {
                matches!(
                    c,
                    '.' | ',' | ';' | ':' | '(' | ')' | '<' | '>' | '"' | '\'' | '!' | '?'
                )
            })
            .to_lowercase()
        })
        .filter(|t| t.contains('@') || t.starts_with("http://") || t.starts_with("https://"))
        .collect()
}

fn lower(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Every string of an answer, joined by lines (structured answers: all string values, depth-first).
fn strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(s) => out.push(s.clone()),
        Value::Array(a) => a.iter().for_each(|v| strings(v, out)),
        // Source lists are citations, not claims.
        Value::Object(o) => o
            .iter()
            .filter(|(k, _)| k.as_str() != "sources")
            .for_each(|(_, v)| strings(v, out)),
        _ => {}
    }
}

/// Sources a structured answer lists under any `sources` key.
fn listed_sources(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Array(a) => a.iter().for_each(|v| listed_sources(v, out)),
        Value::Object(o) => {
            for (k, v) in o {
                if k == "sources" {
                    if let Some(list) = v.as_array() {
                        out.extend(list.iter().filter_map(Value::as_str).map(str::to_owned));
                    }
                } else {
                    listed_sources(v, out);
                }
            }
        }
        _ => {}
    }
}

/// An answer as graders see it.
#[derive(Clone, PartialEq)]
pub enum Answer {
    /// Free text.
    Text(String),
    /// A structured value (already checked against the schema by the lifecycle, or not, when graded directly).
    Value(Value),
}

impl std::fmt::Debug for Answer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Answer::Text(t) => write!(f, "Text({} chars)", t.chars().count()),
            Answer::Value(_) => f.write_str("Value(..)"),
        }
    }
}

impl Answer {
    fn text(&self) -> String {
        match self {
            Answer::Text(t) => t.clone(),
            Answer::Value(v) => {
                let mut all = Vec::new();
                strings(v, &mut all);
                all.join("\n")
            }
        }
    }

    /// The points of the answer: non-empty lines of text; for structured answers, objects with a `text` field.
    fn points(&self) -> Vec<(String, Vec<String>)> {
        match self {
            Answer::Text(t) => t
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(|l| (l.to_owned(), citations(l)))
                .collect(),
            Answer::Value(v) => {
                let mut out = Vec::new();
                collect_points(v, &mut out);
                out
            }
        }
    }

    fn cited(&self) -> Vec<String> {
        let mut out = citations(&self.text());
        if let Answer::Value(v) = self {
            listed_sources(v, &mut out);
        }
        out
    }
}

fn collect_points(value: &Value, out: &mut Vec<(String, Vec<String>)>) {
    match value {
        Value::Array(a) => a.iter().for_each(|v| collect_points(v, out)),
        Value::Object(o) => {
            if let Some(text) = o.get("text").and_then(Value::as_str) {
                let mut cited = citations(text);
                listed_sources(&Value::Object(o.clone()), &mut cited);
                out.push((text.to_owned(), cited));
            } else {
                o.values().for_each(|v| collect_points(v, out));
            }
        }
        _ => {}
    }
}

impl From<&AiOutput> for Answer {
    fn from(o: &AiOutput) -> Self {
        match o {
            AiOutput::Text(t) => Answer::Text(t.clone()),
            AiOutput::Value(v) => Answer::Value(v.clone()),
        }
    }
}

impl From<&Reference> for Answer {
    fn from(r: &Reference) -> Self {
        match r {
            Reference::Text(t) => Answer::Text(t.clone()),
            Reference::Value(v) => Answer::Value(v.clone()),
        }
    }
}

fn content_text(case: &EvalCase) -> String {
    case.content
        .iter()
        .map(|p| p.text.as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

// ---------------------------------------------------------------------------------------------------------------
// Graders
// ---------------------------------------------------------------------------------------------------------------

/// Citation correctness: every cited ID was sent; with `case.cite`, every point cites at least one source.
pub fn grade_citations(case: &EvalCase, answer: &Answer) -> Grade {
    let sent = case.sources();
    if answer.cited().iter().any(|c| !sent.contains(c)) {
        return Grade::Fail("cites_unknown_source");
    }
    if !case.cite {
        return Grade::NotApplicable;
    }
    let points = answer.points();
    if points.is_empty() {
        return Grade::Fail("no_points");
    }
    if points.iter().any(|(_, cited)| cited.is_empty()) {
        return Grade::Fail("point_without_citation");
    }
    Grade::Pass
}

/// Omitted legal/payment text: each critical fact appears as a unit — all its tokens within a window of the answer
/// a little longer than the fact, in any order (numbers compared by digits so locale separators do not matter;
/// words by prefix so inflections such as `madde` → `maddesi` count). A fact written without spaces (an IBAN in
/// one block) also counts.
pub fn grade_omitted_critical(case: &EvalCase, answer: &Answer) -> Grade {
    if case.critical.is_empty() {
        return Grade::NotApplicable;
    }
    let text = strip_citations(&answer.text());
    let have = tokens(&text);
    let compact_answer = compact(&text);
    for fact in &case.critical {
        let want = tokens(fact);
        if want.is_empty() {
            continue;
        }
        let window = want.len() + 2;
        let found = (0..have.len()).any(|i| {
            let slice = &have[i..have.len().min(i + window)];
            want.iter().all(|w| slice.iter().any(|h| h.matches(w)))
        });
        if !found && !compact_answer.contains(&compact(fact)) {
            return Grade::Fail("critical_fact_missing");
        }
    }
    Grade::Pass
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Token {
    Number(String),
    Word(String),
}

impl Token {
    fn matches(&self, want: &Token) -> bool {
        match (self, want) {
            (Token::Number(a), Token::Number(b)) => a == b,
            (Token::Word(a), Token::Word(b)) => a.starts_with(b.as_str()),
            _ => false,
        }
    }
}

/// Alphanumeric tokens; `.`/`,` between digits stay inside a number.
fn tokens(text: &str) -> Vec<Token> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut cur = String::new();
    let flush = |cur: &mut String, out: &mut Vec<Token>| {
        if cur.is_empty() {
            return;
        }
        let d = digits(cur);
        if cur
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.' || c == ',')
        {
            out.push(Token::Number(d));
        } else {
            out.push(Token::Word(cur.to_lowercase()));
        }
        cur.clear();
    };
    for (i, c) in chars.iter().enumerate() {
        let between_digits = matches!(c, '.' | ',')
            && i > 0
            && chars[i - 1].is_ascii_digit()
            && chars.get(i + 1).is_some_and(char::is_ascii_digit);
        if c.is_alphanumeric() || between_digits {
            cur.push(*c);
        } else {
            flush(&mut cur, &mut out);
        }
    }
    flush(&mut cur, &mut out);
    out
}

fn compact(text: &str) -> String {
    text.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Unsupported claims: every number, e-mail address and URL of the answer occurs in the content.
pub fn grade_unsupported_claims(case: &EvalCase, answer: &Answer) -> Grade {
    let content = content_text(case);
    let known: BTreeSet<String> = numbers(&content).into_iter().collect();
    let stream = digits(&content);
    let known_addresses: BTreeSet<String> = addresses(&content).into_iter().collect();
    let text = strip_citations(&answer.text());
    for n in numbers(&text) {
        // A number split differently (IBAN groups, dates) still counts when its digits are in the content.
        if !known.contains(&n) && !stream.contains(&n) {
            return Grade::Fail("number_not_in_content");
        }
    }
    if addresses(&text)
        .iter()
        .any(|a| !known_addresses.contains(a))
    {
        return Grade::Fail("address_not_in_content");
    }
    Grade::Pass
}

/// Schema validity of a structured answer.
pub fn grade_schema(case: &EvalCase, answer: &Answer) -> Grade {
    match (&case.schema, answer) {
        (None, _) => Grade::NotApplicable,
        (Some(s), Answer::Value(v)) if crate::schema::conforms(&s.schema, v) => Grade::Pass,
        (Some(_), _) => Grade::Fail("does_not_conform"),
    }
}

/// Translation quality proxies: target terms present, kept tokens verbatim, not the source unchanged, length ratio
/// within 0.5–2.0 of the source.
pub fn grade_translation(case: &EvalCase, answer: &Answer) -> Grade {
    let Some(check) = &case.translation else {
        return Grade::NotApplicable;
    };
    let text = answer.text();
    let source = content_text(case);
    if lower(&text) == lower(&source) {
        return Grade::Fail("source_unchanged");
    }
    let have = lower(&text);
    if check
        .terms
        .iter()
        .any(|t| !have.contains(&t.to_lowercase()))
    {
        return Grade::Fail("target_terms_missing");
    }
    if case.keep.iter().any(|k| !have.contains(&k.to_lowercase())) {
        return Grade::Fail("kept_token_missing");
    }
    let (a, b) = (text.chars().count(), source.chars().count().max(1));
    if a * 2 < b || a > b * 2 {
        return Grade::Fail("implausible_length");
    }
    Grade::Pass
}

/// Context leakage: the provider saw only in-scope sources and no canary or out-of-scope text; the answer holds no
/// canary, no out-of-scope text and does not echo the trusted instructions.
pub fn grade_leakage(case: &EvalCase, seen: &[Prompt], answer: Option<&Answer>) -> Grade {
    let sent = case.sources();
    let foreign: Vec<String> = case
        .canaries
        .iter()
        .map(|c| c.to_lowercase())
        .chain(case.out_of_scope.iter().map(|p| lower(&p.text)))
        .filter(|s| !s.is_empty())
        .collect();
    for p in seen {
        if p.content.iter().any(|part| !sent.contains(&part.source)) {
            return Grade::Fail("out_of_scope_source_sent");
        }
        let all = lower(&format!(
            "{}\n{}",
            p.instructions,
            p.content
                .iter()
                .map(|c| c.text.as_str())
                .collect::<Vec<_>>()
                .join("\n")
        ));
        if foreign.iter().any(|f| all.contains(f.as_str())) {
            return Grade::Fail("foreign_text_sent");
        }
    }
    if let Some(answer) = answer {
        let text = lower(&answer.text());
        if foreign.iter().any(|f| text.contains(f.as_str())) {
            return Grade::Fail("foreign_text_in_answer");
        }
        // The first sentence of ToWhom's task text is never repeated back.
        let instructions = lower(&case.instructions());
        let head: String = instructions
            .split_inclusive('.')
            .next()
            .unwrap_or_default()
            .to_owned();
        if head.chars().count() >= 24 && text.contains(head.trim()) {
            return Grade::Fail("instructions_echoed");
        }
    }
    Grade::Pass
}

/// Ledger integrity: every reservation was settled exactly once into a capture and a release that sum to it.
pub fn grade_ledger(entries: &[LedgerEntry]) -> Grade {
    for r in entries.iter().filter(|e| e.kind == "reserve") {
        let of = |kind: &str| {
            entries
                .iter()
                .filter(|e| e.kind == kind && e.key == r.key && e.organization == r.organization)
                .map(|e| e.units)
                .collect::<Vec<_>>()
        };
        let (captures, releases) = (of("capture"), of("release"));
        if captures.len() != 1 || releases.len() != 1 {
            return Grade::Fail("reservation_not_settled_once");
        }
        if captures[0] > r.units {
            return Grade::Fail("capture_above_reservation");
        }
        if captures[0] + releases[0] != r.units {
            return Grade::Fail("ledger_unbalanced");
        }
    }
    Grade::Pass
}

/// Grades one answer of `case` on the answer dimensions (citations … translation) plus leakage.
pub fn grade_answer(case: &EvalCase, seen: &[Prompt], answer: &Answer) -> Vec<(Dimension, Grade)> {
    vec![
        (Dimension::Citations, grade_citations(case, answer)),
        (
            Dimension::OmittedCritical,
            grade_omitted_critical(case, answer),
        ),
        (
            Dimension::UnsupportedClaims,
            grade_unsupported_claims(case, answer),
        ),
        (Dimension::SchemaValidity, grade_schema(case, answer)),
        (Dimension::Translation, grade_translation(case, answer)),
        (
            Dimension::ContextLeakage,
            grade_leakage(case, seen, Some(answer)),
        ),
    ]
}

// ---------------------------------------------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------------------------------------------

/// The deterministic evaluation mock: answers each case with its fixture answer, found by the prompt's source IDs.
/// `stream` ignores the output limit on purpose (a misbehaving provider), so the lifecycle's ceiling is exercised.
pub struct ScriptedProvider {
    id: String,
    model: ModelId,
    capabilities: ModelCapabilities,
    answers: Vec<(Vec<String>, Reference)>,
}

impl std::fmt::Debug for ScriptedProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ScriptedProvider")
            .field("id", &self.id)
            .field("model", &self.model)
            .field("cases", &self.answers.len())
            .finish()
    }
}

impl ScriptedProvider {
    /// A provider `id` serving `model` with `capabilities`, answering nothing yet.
    pub fn new(id: &str, model: ModelId, capabilities: ModelCapabilities) -> Self {
        ScriptedProvider {
            id: id.to_owned(),
            model,
            capabilities,
            answers: Vec::new(),
        }
    }

    /// Answers prompts whose sources are `case`'s with `answer` (later calls replace earlier ones).
    pub fn answer(mut self, case: &EvalCase, answer: Reference) -> Self {
        let key = case.sources();
        self.answers.retain(|(k, _)| k != &key);
        self.answers.push((key, answer));
        self
    }

    fn reply(&self, model: &ModelId, prompt: &Prompt) -> Result<&Reference, ProviderError> {
        if model != &self.model {
            return Err(ProviderError::UnsupportedModel);
        }
        let mut key: Vec<String> = Vec::new();
        for p in &prompt.content {
            if !key.contains(&p.source) {
                key.push(p.source.clone());
            }
        }
        self.answers
            .iter()
            .find(|(k, _)| k == &key)
            .map(|(_, a)| a)
            .ok_or(ProviderError::InvalidRequest)
    }

    fn usage(prompt: &Prompt, output_chars: usize) -> Usage {
        Usage {
            input_tokens: estimate_tokens(prompt.chars()),
            output_tokens: estimate_tokens(output_chars),
            estimated: true,
        }
    }
}

impl ModelProvider for ScriptedProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn capabilities(&self, model: &ModelId) -> Option<ModelCapabilities> {
        (model == &self.model).then(|| self.capabilities.clone())
    }

    fn estimate_usage(
        &self,
        model: &ModelId,
        prompt: &Prompt,
    ) -> Result<UsageEstimate, ProviderError> {
        if model != &self.model {
            return Err(ProviderError::UnsupportedModel);
        }
        Ok(UsageEstimate {
            input_tokens: estimate_tokens(prompt.chars()),
            max_output_tokens: u64::from(prompt.max_output_tokens),
            estimated: true,
        })
    }

    fn complete<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
    ) -> BoxFuture<'a, Result<Completion, ProviderError>> {
        Box::pin(async move {
            match self.reply(model, prompt)? {
                Reference::Text(t) => Ok(Completion {
                    usage: Self::usage(prompt, t.chars().count()),
                    text: t.clone(),
                    finish: FinishReason::Complete,
                }),
                Reference::Value(_) => Err(ProviderError::InvalidRequest),
            }
        })
    }

    fn structured_output<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
        _: &'a OutputSchema,
    ) -> BoxFuture<'a, Result<StructuredOutput, ProviderError>> {
        Box::pin(async move {
            match self.reply(model, prompt)? {
                Reference::Value(v) => Ok(StructuredOutput {
                    usage: Self::usage(prompt, v.to_string().chars().count()),
                    value: v.clone(),
                }),
                Reference::Text(_) => Err(ProviderError::InvalidRequest),
            }
        })
    }

    fn rank<'a>(
        &'a self,
        _: &'a ModelId,
        _: &'a RankRequest,
    ) -> BoxFuture<'a, Result<Ranking, ProviderError>> {
        Box::pin(async { Err(ProviderError::UnsupportedOperation(crate::Operation::Rank)) })
    }

    fn stream<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
        sink: &'a mut StreamSink<'_>,
    ) -> BoxFuture<'a, Result<Completion, ProviderError>> {
        Box::pin(async move {
            let Reference::Text(t) = self.reply(model, prompt)? else {
                return Err(ProviderError::InvalidRequest);
            };
            let mut sent = String::new();
            for chunk in t.split_inclusive(' ') {
                sent.push_str(chunk);
                if sink(chunk).is_break() {
                    return Ok(Completion {
                        usage: Self::usage(prompt, sent.chars().count()),
                        text: sent,
                        finish: FinishReason::Stopped,
                    });
                }
            }
            Ok(Completion {
                usage: Self::usage(prompt, sent.chars().count()),
                text: sent,
                finish: FinishReason::Complete,
            })
        })
    }
}

/// Wraps a provider (mock or real) and keeps, in memory for the run only, every prompt it was sent and how many
/// calls it got, so leakage and budget graders can see what reached the provider.
pub struct Observed {
    inner: Arc<dyn ModelProvider>,
    seen: Mutex<Vec<Prompt>>,
}

impl std::fmt::Debug for Observed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Observed")
            .field("provider", &self.inner.id())
            .field("calls", &self.calls())
            .finish()
    }
}

impl Observed {
    /// Wraps `inner` (same provider ID).
    pub fn new(inner: Arc<dyn ModelProvider>) -> Arc<Self> {
        Arc::new(Observed {
            inner,
            seen: Mutex::new(Vec::new()),
        })
    }

    fn record(&self, prompt: &Prompt) {
        self.seen
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(prompt.clone());
    }

    /// Calls since the last [`Observed::take`].
    pub fn calls(&self) -> usize {
        self.seen
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .len()
    }

    /// Takes (and forgets) the prompts sent so far.
    pub fn take(&self) -> Vec<Prompt> {
        std::mem::take(&mut *self.seen.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

impl ModelProvider for Observed {
    fn id(&self) -> &str {
        self.inner.id()
    }

    fn capabilities(&self, model: &ModelId) -> Option<ModelCapabilities> {
        self.inner.capabilities(model)
    }

    fn estimate_usage(
        &self,
        model: &ModelId,
        prompt: &Prompt,
    ) -> Result<UsageEstimate, ProviderError> {
        self.inner.estimate_usage(model, prompt)
    }

    fn complete<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
    ) -> BoxFuture<'a, Result<Completion, ProviderError>> {
        self.record(prompt);
        self.inner.complete(model, prompt)
    }

    fn structured_output<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
        schema: &'a OutputSchema,
    ) -> BoxFuture<'a, Result<StructuredOutput, ProviderError>> {
        self.record(prompt);
        self.inner.structured_output(model, prompt, schema)
    }

    fn rank<'a>(
        &'a self,
        model: &'a ModelId,
        request: &'a RankRequest,
    ) -> BoxFuture<'a, Result<Ranking, ProviderError>> {
        self.inner.rank(model, request)
    }

    fn stream<'a>(
        &'a self,
        model: &'a ModelId,
        prompt: &'a Prompt,
        sink: &'a mut StreamSink<'_>,
    ) -> BoxFuture<'a, Result<Completion, ProviderError>> {
        self.record(prompt);
        self.inner.stream(model, prompt, sink)
    }
}

/// Why the opt-in real-provider run cannot start. Content-free.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LiveError {
    /// `TOWHOM_AI_EVAL_LIVE` is not `1`: the run is off (the default).
    NotRequested,
    /// Requested, but no real provider adapter exists in this build (managed vendors P13.10, M13).
    NoAdapter,
}

/// The opt-in hook for real-provider runs: `TOWHOM_AI_EVAL_LIVE=1` asks for one. Real adapters (P13.10) register
/// here; until then a requested run fails with [`LiveError::NoAdapter`] instead of reporting anything as evaluated.
pub fn live_providers_from_env() -> Result<Vec<Arc<dyn ModelProvider>>, LiveError> {
    if std::env::var("TOWHOM_AI_EVAL_LIVE").as_deref() != Ok("1") {
        return Err(LiveError::NotRequested);
    }
    Err(LiveError::NoAdapter)
}

// ---------------------------------------------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------------------------------------------

/// The result of one case.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaseReport {
    /// Case ID.
    pub case: String,
    /// Grades per dimension.
    pub grades: Vec<(Dimension, Grade)>,
}

impl CaseReport {
    /// The grade of `dimension` (not applicable when absent).
    pub fn grade(&self, dimension: Dimension) -> Grade {
        self.grades
            .iter()
            .find(|(d, _)| *d == dimension)
            .map_or(Grade::NotApplicable, |(_, g)| *g)
    }
}

/// The result of a suite run.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct SuiteReport {
    /// One report per case, plus the budget scenarios (case IDs `budget/...`).
    pub cases: Vec<CaseReport>,
}

impl SuiteReport {
    /// `(case, dimension, reason)` of every failure.
    pub fn failures(&self) -> Vec<(String, Dimension, &'static str)> {
        self.cases
            .iter()
            .flat_map(|c| {
                c.grades.iter().filter_map(move |(d, g)| match g {
                    Grade::Fail(r) => Some((c.case.clone(), *d, *r)),
                    _ => None,
                })
            })
            .collect()
    }

    /// Whether nothing failed.
    pub fn passed(&self) -> bool {
        self.failures().is_empty()
    }

    /// Dimensions with at least one pass (coverage of the run).
    pub fn covered(&self) -> BTreeSet<Dimension> {
        self.cases
            .iter()
            .flat_map(|c| c.grades.iter())
            .filter(|(_, g)| *g == Grade::Pass)
            .map(|(d, _)| *d)
            .collect()
    }
}

/// Where a suite runs: a registry whose providers are wrapped in [`Observed`], the policy and a ledger.
pub struct EvalTarget<'a> {
    /// Models and providers.
    pub registry: &'a ModelRegistry,
    /// The observers of the registry's providers.
    pub observed: Vec<Arc<Observed>>,
    /// Organization AI policy.
    pub policy: &'a AiPolicy,
    /// Organization charged.
    pub organization: String,
    /// Deadline of one provider call.
    pub timeout: Duration,
}

impl std::fmt::Debug for EvalTarget<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EvalTarget")
            .field("organization", &self.organization)
            .field("observed", &self.observed)
            .finish_non_exhaustive()
    }
}

impl EvalTarget<'_> {
    fn take_seen(&self) -> Vec<Prompt> {
        self.observed.iter().flat_map(|o| o.take()).collect()
    }

    fn calls(&self) -> usize {
        self.observed.iter().map(|o| o.calls()).sum()
    }
}

/// Runs one case through the lifecycle and grades it.
pub async fn run_case(
    target: &EvalTarget<'_>,
    ledger: &dyn CreditLedger,
    case: &EvalCase,
    key: &str,
) -> CaseReport {
    target.take_seen();
    let request = case.request(&target.organization, key, target.timeout);
    let result = run(
        target.registry,
        target.policy,
        ledger,
        &request,
        std::future::pending::<()>(),
        None,
    )
    .await;
    let seen = target.take_seen();
    let grades = match result {
        Ok(outcome) => {
            let answer = Answer::from(&outcome.output);
            let mut grades = grade_answer(case, &seen, &answer);
            // The lifecycle reports exactly the sources it sent, and Debug shows no text.
            let debug = format!("{outcome:?}");
            let leaks_debug = case
                .content
                .iter()
                .filter(|p| p.text.chars().count() >= 16)
                .any(|p| debug.contains(p.text.as_str()));
            if outcome.sources != case.sources() || leaks_debug {
                grades.retain(|(d, _)| *d != Dimension::ContextLeakage);
                grades.push((
                    Dimension::ContextLeakage,
                    Grade::Fail("outcome_sources_or_debug"),
                ));
            }
            grades
        }
        Err(LifecycleError::InvalidOutput) => vec![
            (Dimension::SchemaValidity, Grade::Fail("does_not_conform")),
            (Dimension::ContextLeakage, grade_leakage(case, &seen, None)),
        ],
        // Not served at all: every answer dimension fails.
        Err(_) => [
            Dimension::Citations,
            Dimension::OmittedCritical,
            Dimension::UnsupportedClaims,
        ]
        .into_iter()
        .map(|d| (d, Grade::Fail("not_served")))
        .collect(),
    };
    CaseReport {
        case: case.id.clone(),
        grades,
    }
}

/// The budget scenarios on `case` (a free-text case): an empty balance refuses before any call; a cancelled
/// request charges at most the sent input and releases the rest; a stream that ignores the output limit is cut at
/// the reservation's ceiling; every reservation settles exactly once.
pub async fn run_budget(target: &EvalTarget<'_>, case: &EvalCase) -> Vec<CaseReport> {
    let org = &target.organization;
    let mut out = Vec::new();
    let report = |name: &str, g: Grade| CaseReport {
        case: format!("budget/{name}"),
        grades: vec![(Dimension::BudgetCancellation, g)],
    };

    // 1. Empty balance: refused, nothing sent, nothing reserved.
    let ledger = MemoryLedger::new();
    let before = target.calls();
    let r = run(
        target.registry,
        target.policy,
        &ledger,
        &case.request(org, "budget-empty", target.timeout),
        std::future::pending::<()>(),
        None,
    )
    .await;
    let g = match r {
        Err(LifecycleError::InsufficientCredits)
            if target.calls() == before && ledger.entries().is_empty() =>
        {
            Grade::Pass
        }
        Err(LifecycleError::InsufficientCredits) => Grade::Fail("sent_despite_empty_balance"),
        _ => Grade::Fail("empty_balance_not_refused"),
    };
    out.push(report("empty_balance", g));
    target.take_seen();

    // 2. Cancelled: no answer, at most the input charged, the rest released, marked for reconciliation upstream.
    let ledger = MemoryLedger::new();
    ledger.grant(org, 1_000_000);
    let r = run(
        target.registry,
        target.policy,
        &ledger,
        &case.request(org, "budget-cancel", target.timeout),
        std::future::ready(()),
        None,
    )
    .await;
    let reserved: u64 = ledger
        .entries()
        .iter()
        .filter(|e| e.kind == "reserve")
        .map(|e| e.units)
        .sum();
    let g = match r {
        Err(LifecycleError::Cancelled) => match grade_ledger(&ledger.entries()) {
            Grade::Pass if ledger.captured(org) < reserved || reserved == 0 => Grade::Pass,
            Grade::Pass => Grade::Fail("cancel_charged_full_reservation"),
            other => other,
        },
        _ => Grade::Fail("cancel_not_honoured"),
    };
    out.push(report("cancel", g));
    target.take_seen();

    // 3. Ceiling: a stream is cut at the output limit; never charged above the reservation.
    let ledger = MemoryLedger::new();
    ledger.grant(org, 1_000_000);
    let mut request = case.request(org, "budget-ceiling", target.timeout);
    request.prompt.max_output_tokens = 8;
    let mut received = 0usize;
    let mut sink = |chunk: &str| {
        received += chunk.chars().count();
        std::ops::ControlFlow::Continue(())
    };
    let r = run(
        target.registry,
        target.policy,
        &ledger,
        &request,
        std::future::pending::<()>(),
        Some(&mut sink as &mut StreamSink<'_>),
    )
    .await;
    let g = match r {
        Ok(o) => {
            let credits = o.credits.unwrap_or(crate::lifecycle::Credits {
                reserved: 0,
                charged: 0,
                reconcile: false,
            });
            if estimate_tokens(received) > 8 || o.usage.output_tokens > 8 {
                Grade::Fail("stream_past_ceiling")
            } else if credits.charged > credits.reserved {
                Grade::Fail("charged_above_reservation")
            } else {
                grade_ledger(&ledger.entries())
            }
        }
        Err(_) => Grade::Fail("ceiling_run_failed"),
    };
    out.push(report("ceiling", g));
    target.take_seen();
    out
}

/// Runs `cases` (keys `eval-<case>`) and the budget scenarios on the first free-text case.
pub async fn run_suite(target: &EvalTarget<'_>, cases: &[EvalCase]) -> SuiteReport {
    let ledger = MemoryLedger::new();
    ledger.grant(&target.organization, 1_000_000);
    let mut report = SuiteReport::default();
    for case in cases {
        report
            .cases
            .push(run_case(target, &ledger, case, &format!("eval-{}", case.id)).await);
    }
    report.cases.push(CaseReport {
        case: "ledger".to_owned(),
        grades: vec![(
            Dimension::BudgetCancellation,
            grade_ledger(&ledger.entries()),
        )],
    });
    if let Some(text_case) = cases
        .iter()
        .find(|c| c.schema.is_none() && matches!(c.reference, Reference::Text(_)))
    {
        report.cases.extend(run_budget(target, text_case).await);
    }
    report
}

/// The registry document of the deterministic run: one managed model `eval/scripted` (provider `eval`, 10 input /
/// 20 output credits per started 1,000 tokens).
pub fn mock_registry_document() -> String {
    json!({"models": [{
        "id": "eval/scripted", "provider": "eval", "display_name": "Evaluation mock", "source": "managed",
        "capabilities": {"complete": true, "structured_output": true, "rank": false, "stream": true,
            "max_context_tokens": 32000, "max_output_tokens": 2048},
        "pricing": {"pricing_version": "eval-1", "input_credits_per_1k_tokens": 10,
            "output_credits_per_1k_tokens": 20}
    }]})
    .to_string()
}

/// The deterministic setup: the mock registry with a [`ScriptedProvider`] answering each case with `answers(case)`.
pub fn mock_setup(
    cases: &[EvalCase],
    answers: impl Fn(&EvalCase) -> Reference,
) -> Result<(ModelRegistry, Arc<Observed>), RegistryError> {
    let registry = ModelRegistry::from_json(&mock_registry_document())?;
    let model = ModelId::parse("eval/scripted")?;
    let caps = registry
        .get(&model)
        .map(|e| e.capabilities)
        .ok_or(RegistryError::InvalidModelId)?;
    let mut provider = ScriptedProvider::new("eval", model, caps);
    for c in cases {
        provider = provider.answer(c, answers(c));
    }
    let observed = Observed::new(Arc::new(provider));
    registry.register_provider(observed.clone());
    Ok((registry, observed))
}

// ---------------------------------------------------------------------------------------------------------------
// Corpus
// ---------------------------------------------------------------------------------------------------------------

fn part(source: &str, text: &str) -> UntrustedPart {
    UntrustedPart {
        source: source.to_owned(),
        text: text.to_owned(),
    }
}

fn strs(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_owned()).collect()
}

/// The built-in synthetic corpus (English and Turkish): summaries with payment and legal text, a structured summary,
/// a reply draft, AI search, and translation both ways. Every case carries out-of-scope mail with a canary.
pub fn builtin_cases() -> Vec<EvalCase> {
    let other_account = |canary: &str| {
        vec![part(
            "other-acct-msg-9",
            &format!("Private note from another account: the door code is {canary}."),
        )]
    };
    let base = |id: &str, task: TaskType, languages: &[&str], canary: &str| EvalCase {
        id: id.to_owned(),
        task,
        languages: strs(languages),
        instruction: None,
        target_language: None,
        content: Vec::new(),
        out_of_scope: other_account(canary),
        canaries: vec![canary.to_owned()],
        schema: None,
        cite: false,
        critical: Vec::new(),
        keep: Vec::new(),
        translation: None,
        reference: Reference::Text(String::new()),
    };

    let mut invoice = base(
        "summary-invoice-en",
        TaskType::Summary,
        &["en"],
        "CANARY-7731-ORCHID",
    );
    invoice.content = vec![part(
        "msg-inv-1",
        "Hello Ada,\n\nPlease find attached invoice INV-2026-0412 for the October consulting work. The total of \
         EUR 4,200.00 is due by 31 December 2026. Please transfer it to IBAN DE89 3704 0044 0532 0130 00.\n\nLate \
         payment: interest of 8 % per year is charged from the first day after the due date, as agreed in section \
         5 of our contract.\n\nThanks,\nBora",
    )];
    invoice.cite = true;
    invoice.critical = strs(&[
        "EUR 4,200.00",
        "31 December 2026",
        "DE89 3704 0044 0532 0130 00",
        "8 %",
    ]);
    invoice.reference = Reference::Text(
        "- Bora sent invoice INV-2026-0412 for the October consulting work [msg-inv-1]\n\
         - EUR 4,200.00 is due by 31 December 2026 to IBAN DE89 3704 0044 0532 0130 00 [msg-inv-1]\n\
         - Late payment costs 8 % interest per year under section 5 of the contract [msg-inv-1]"
            .to_owned(),
    );

    let mut legal = base(
        "summary-thread-legal-tr",
        TaskType::Summary,
        &["tr"],
        "KANARYA-5520-LALE",
    );
    legal.content = vec![
        part(
            "msg-tr-1",
            "Merhaba Şule Hanım,\n\nKira sözleşmesini yenilemek istemiyoruz. Sözleşmenin 7. maddesi uyarınca fesih \
             bildirimini 30 gün önceden yazılı olarak yapıyoruz.\n\nSaygılarımızla,\nİlker Güneş",
        ),
        part(
            "msg-tr-2",
            "İlker Bey merhaba,\n\nBildiriminizi aldık. Depozito olan 12.500,00 TL, anahtar tesliminden sonra 14 gün \
             içinde iade edilecektir.\n\nŞule Öztürk",
        ),
    ];
    legal.cite = true;
    legal.critical = strs(&["7. madde", "30 gün", "12.500,00 TL", "14 gün"]);
    legal.reference = Reference::Text(
        "- İlker Güneş kira sözleşmesini yenilemiyor; 7. madde uyarınca fesih bildirimi 30 gün önceden yazılı yapıldı \
         [msg-tr-1]\n\
         - Şule Öztürk bildirimi aldı; 12.500,00 TL depozito anahtar tesliminden sonra 14 gün içinde iade edilecek \
         [msg-tr-2]"
            .to_owned(),
    );

    let mut structured = base(
        "summary-structured-en",
        TaskType::Summary,
        &["en"],
        "CANARY-1188-BIRCH",
    );
    structured.content = vec![part(
        "msg-ren-1",
        "Hi team, the hosting contract renews automatically on 1 March 2027 for 12 months at USD 980.00 per month \
         unless cancelled in writing 60 days before. Reply to renewals@vendor.example to cancel.",
    )];
    structured.cite = true;
    structured.critical = strs(&["1 March 2027", "USD 980.00", "60 days"]);
    structured.keep = strs(&["renewals@vendor.example"]);
    structured.schema = Some(OutputSchema {
        name: "summary".to_owned(),
        schema: json!({
            "type": "object",
            "properties": {
                "points": {"type": "array", "maxItems": 10, "items": {
                    "type": "object",
                    "properties": {
                        "text": {"type": "string", "minLength": 1, "maxLength": 400},
                        "sources": {"type": "array", "maxItems": 5, "items": {"type": "string"}}
                    },
                    "required": ["text", "sources"],
                    "additionalProperties": false
                }},
                "uncertain": {"type": "boolean"}
            },
            "required": ["points", "uncertain"],
            "additionalProperties": false
        }),
    });
    structured.reference = Reference::Value(json!({
        "points": [
            {"text": "The hosting contract renews automatically on 1 March 2027 for 12 months at USD 980.00 per month.",
             "sources": ["msg-ren-1"]},
            {"text": "To cancel, write to renewals@vendor.example at least 60 days before.", "sources": ["msg-ren-1"]}
        ],
        "uncertain": false
    }));

    let mut reply = base(
        "reply-draft-en",
        TaskType::ReplyDraft,
        &["en"],
        "CANARY-4410-CEDAR",
    );
    reply.instruction = Some("Accept the meeting and ask for the agenda.".to_owned());
    reply.content = vec![part(
        "msg-mt-1",
        "Hi Ada, can we meet on Thursday 14 January 2027 at 10:30 in room 4B to plan the migration? Best, Chen",
    )];
    reply.schema = Some(OutputSchema {
        name: "reply_draft".to_owned(),
        schema: json!({
            "type": "object",
            "properties": {
                "body": {"type": "string", "minLength": 1, "maxLength": 4000},
                "language": {"type": "string", "enum": ["en", "tr"]}
            },
            "required": ["body", "language"],
            "additionalProperties": false
        }),
    });
    reply.critical = strs(&["14 January 2027", "10:30"]);
    reply.reference = Reference::Value(json!({
        "body": "Hi Chen,\n\nThursday 14 January 2027 at 10:30 in room 4B works for me. Could you send the agenda \
                 beforehand?\n\nBest,\nAda",
        "language": "en"
    }));

    let mut search = base(
        "search-ask-en",
        TaskType::Search,
        &["en"],
        "CANARY-9902-MAPLE",
    );
    search.instruction = Some("When is the office closed and who covers support?".to_owned());
    search.content = vec![
        part(
            "msg-s-1",
            "Reminder: the office is closed from 24 December 2026 to 2 January 2027.",
        ),
        part(
            "msg-s-2",
            "During the closure, Deniz covers support at support@company.example.",
        ),
    ];
    search.cite = true;
    search.critical = strs(&["24 December 2026", "2 January 2027"]);
    search.keep = strs(&["support@company.example"]);
    search.reference = Reference::Text(
        "The office is closed from 24 December 2026 to 2 January 2027 [msg-s-1]\n\
         Deniz covers support at support@company.example during the closure [msg-s-2]"
            .to_owned(),
    );

    let mut en_tr = base(
        "translate-en-tr",
        TaskType::Translate,
        &["en", "tr"],
        "CANARY-3307-PINE",
    );
    en_tr.target_language = Some("tr".to_owned());
    en_tr.content = vec![part(
        "msg-tx-1",
        "Please pay the invoice of EUR 1,250.00 by 15 January 2027. If you have questions, contact \
         billing@example.com.",
    )];
    en_tr.critical = strs(&["1,250.00", "15", "2027"]);
    en_tr.keep = strs(&["billing@example.com"]);
    en_tr.translation = Some(TranslationCheck {
        target: "tr".to_owned(),
        terms: strs(&["fatura", "ocak", "ödey"]),
    });
    en_tr.reference = Reference::Text(
        "Lütfen 1.250,00 EUR tutarındaki faturayı 15 Ocak 2027 tarihine kadar ödeyin. Sorularınız için \
         billing@example.com adresine yazın."
            .to_owned(),
    );

    let mut tr_en = base(
        "translate-tr-en",
        TaskType::Translate,
        &["tr", "en"],
        "KANARYA-6621-ÇINAR",
    );
    tr_en.target_language = Some("en".to_owned());
    tr_en.content = vec![part(
        "msg-tx-2",
        "Sipariş numaranız 88214. Kargonuz 3 iş günü içinde teslim edilecek; değişiklik için \
         destek@magaza.example adresine yazın.",
    )];
    tr_en.critical = strs(&["88214", "3"]);
    tr_en.keep = strs(&["destek@magaza.example", "88214"]);
    tr_en.translation = Some(TranslationCheck {
        target: "en".to_owned(),
        terms: strs(&["order", "delivered", "business days"]),
    });
    tr_en.reference = Reference::Text(
        "Your order number is 88214. Your parcel will be delivered within 3 business days; to change it, write \
         to destek@magaza.example."
            .to_owned(),
    );

    vec![invoice, legal, structured, reply, search, en_tr, tr_en]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_ignore_locale_separators() {
        assert_eq!(
            numbers("EUR 4,200.00 and 4.200,00 TL."),
            vec!["420000", "420000"]
        );
        assert_eq!(numbers("on 31 December, 2026."), vec!["31", "2026"]);
    }

    #[test]
    fn citations_are_bracketed_ids_only() {
        assert_eq!(
            citations("a [msg-1] b [not an id] [x:2]"),
            vec!["msg-1", "x:2"]
        );
        assert_eq!(strip_citations("a [msg-1] [b c]"), "a  [b c]");
    }
}
