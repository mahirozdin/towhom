// SPDX-License-Identifier: AGPL-3.0-only
//! The canonical context builder (P13.01; blueprint §11.3, docs/architecture/ai-gateway.md#token-optimized-representations).
//!
//! One message, already fetched transiently from its provider, becomes one token-budgeted representation. First-party
//! AI, `POST /v1/context` and the MCP tools all call [`build`], so they see identical representations (I-11):
//!
//! * [`Representation::Metadata`]: IDs, participants, subject, timestamps, flags, classification, `has_attachment`
//!   — no body text at all.
//! * [`Representation::CleanText`]: the decoded visible text of every text part (HTML through the server sanitizer
//!   pass), one alternative per `multipart/alternative` (plain text preferred when it has text).
//! * [`Representation::RelevantText`]: only the author's own text of the top-level parts; quoted history, forwarded
//!   messages (banners and attached `message/rfc822` parts) and signatures are left out and **reported** with their
//!   character counts in [`MessageContext::omissions`] — omission is never silent, because forwarded legal or
//!   payment text can matter.
//! * [`Representation::Raw`]: the RFC 5322 message itself, only on explicit request and cut at a byte limit (a
//!   line boundary); never the default.
//!
//! Rules kept here: every content piece is a verbatim range of the canonical extracted text of one part and is
//! named by a [`Source`] (part section number and byte span `[start, end)` of that text, not raw MIME offsets);
//! sentences are never rewritten — the token budget cuts whole pieces or ends a piece at a sentence or line end,
//! and whatever the budget left out is reported as an `over_budget` omission with `truncated: true`. Token counts are
//! a provider-independent estimate ([`estimate_tokens`], `estimated: true`); the provider's own tokenizer is the
//! gateway's business (P13.02).
//!
//! `structured` (requested fields with source references, model-extracted values marked uncertain) needs a model
//! call and therefore the AI request lifecycle (P13.05); this builder never calls a model.
//!
//! Nothing here is persisted or logged (I-06): the context lives in RAM for one request, and its `Debug` output shows
//! only lengths and counts.

use std::fmt;

use mime::{
    CanonicalMessage, Disposition, HtmlLimits, Limits, Mailbox, MimeError, PartText, SegmentKind,
    TextKind, TextPart,
};

/// Tokenizer name of [`estimate_tokens`] in [`TokenEstimate::tokenizer`].
pub const TOKENIZER: &str = "towhom-heuristic-1";

/// Separator between two non-adjacent content pieces.
const SEPARATOR: &str = "\n\n";

/// A context representation (blueprint §11.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Representation {
    /// IDs, participants, subject, timestamps, flags, classification, `has_attachment`.
    Metadata,
    /// Decoded MIME/HTML visible text.
    CleanText,
    /// The author's own text; quoted history, forwards and signatures reported as omissions.
    RelevantText,
    /// The raw RFC 5322 message, explicitly requested, byte-limited.
    Raw,
}

impl Representation {
    /// Every representation this builder serves, in API order.
    pub const ALL: [Self; 4] = [
        Self::Metadata,
        Self::CleanText,
        Self::RelevantText,
        Self::Raw,
    ];

    /// Wire name (`metadata`, `clean_text`, `relevant_text`, `raw`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Metadata => "metadata",
            Self::CleanText => "clean_text",
            Self::RelevantText => "relevant_text",
            Self::Raw => "raw",
        }
    }

    /// The representation of a wire name.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|r| r.as_str() == name)
    }
}

/// Engineering bounds of one build (not product entitlements; every caller may tighten them).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContextLimits {
    /// Token budget when the request names none.
    pub default_max_tokens: u32,
    /// Largest token budget a request may ask for.
    pub max_tokens_cap: u32,
    /// Raw byte limit when the request names none.
    pub default_raw_bytes: u32,
    /// Largest raw byte limit a request may ask for.
    pub raw_bytes_cap: u32,
    /// MIME parse bounds.
    pub mime: Limits,
    /// Server HTML pass bounds.
    pub html: HtmlLimits,
}

impl Default for ContextLimits {
    fn default() -> Self {
        Self {
            default_max_tokens: 8_000,
            max_tokens_cap: 128_000,
            default_raw_bytes: 64 * 1024,
            raw_bytes_cap: 1024 * 1024,
            mime: Limits::default(),
            html: HtmlLimits::default(),
        }
    }
}

/// What the caller asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContextRequest {
    /// The representation.
    pub representation: Representation,
    /// Token budget of the content; [`ContextLimits::default_max_tokens`] when `None`.
    pub max_tokens: Option<u32>,
    /// Byte limit of a `raw` representation; [`ContextLimits::default_raw_bytes`] when `None`.
    pub max_raw_bytes: Option<u32>,
}

/// What the backend knows about the message besides its content (stored metadata; codes only).
#[derive(Clone, PartialEq, Eq)]
pub struct MessageFacts {
    /// Message ID (backend UUID).
    pub message_id: String,
    /// Thread ID.
    pub thread_id: String,
    /// Mailbox account ID.
    pub account_id: String,
    /// Receive time, RFC 3339 UTC.
    pub received_at: String,
    /// Message flags.
    pub flags: Flags,
    /// The caller's classification decision code (`important`, `not_important`, `needs_review`, `pending`).
    pub classification: Option<String>,
}

impl fmt::Debug for MessageFacts {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageFacts")
            .field("flags", &self.flags)
            .field("classification", &self.classification)
            .finish_non_exhaustive()
    }
}

/// Message flags.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Flags {
    /// `\Seen`.
    pub seen: bool,
    /// `\Flagged`.
    pub flagged: bool,
    /// `\Answered`.
    pub answered: bool,
    /// `\Draft`.
    pub draft: bool,
}

/// One participant.
#[derive(Clone, PartialEq, Eq)]
pub struct Participant {
    /// Display name.
    pub name: Option<String>,
    /// Address.
    pub address: Option<String>,
}

impl fmt::Debug for Participant {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Participant(<redacted>)")
    }
}

/// The `metadata` representation.
#[derive(Clone, PartialEq, Eq)]
pub struct Metadata {
    /// Stored facts (IDs, receive time, flags, classification).
    pub facts: MessageFacts,
    /// Decoded subject.
    pub subject: Option<String>,
    /// `From`.
    pub from: Vec<Participant>,
    /// `To`.
    pub to: Vec<Participant>,
    /// `Cc`.
    pub cc: Vec<Participant>,
    /// `Reply-To`.
    pub reply_to: Vec<Participant>,
    /// `Date` header, Unix seconds UTC.
    pub date: Option<i64>,
    /// A non-inline part or an attached message exists.
    pub has_attachment: bool,
}

impl fmt::Debug for Metadata {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Metadata")
            .field("facts", &self.facts)
            .field("from", &self.from.len())
            .field("to", &self.to.len())
            .field("cc", &self.cc.len())
            .field("has_attachment", &self.has_attachment)
            .finish_non_exhaustive()
    }
}

/// Where a content piece comes from: a byte span `[start, end)` of the canonical extracted text of one part.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    /// Message ID.
    pub message_id: String,
    /// IMAP section number of the part.
    pub part_id: String,
    /// Byte span of the part's canonical extracted text.
    pub span: (usize, usize),
}

/// What a representation left out, and how much.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Omission {
    /// `quoted_history`, `forwarded`, `signature` or `over_budget`.
    pub kind: &'static str,
    /// Characters (Unicode scalar values) left out.
    pub chars: usize,
}

/// A token count.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TokenEstimate {
    /// [`TOKENIZER`].
    pub tokenizer: &'static str,
    /// Tokens.
    pub value: u64,
    /// Always `true`: an estimate, not a provider count.
    pub estimated: bool,
}

/// One built context. Transient; `Debug` shows only lengths and counts.
#[derive(Clone, PartialEq, Eq)]
pub struct MessageContext {
    /// Message ID.
    pub message_id: String,
    /// The representation built.
    pub representation: Representation,
    /// The content handed to a model or agent.
    pub content: String,
    /// The `metadata` representation's fields (only for [`Representation::Metadata`]).
    pub metadata: Option<Metadata>,
    /// One source per content piece, in content order.
    pub sources: Vec<Source>,
    /// What was left out, per kind, in first-seen order.
    pub omissions: Vec<Omission>,
    /// The content was cut by the token budget, the raw byte limit or a MIME text limit.
    pub truncated: bool,
    /// The other representations of the message.
    pub available_representations: Vec<Representation>,
    /// Token estimate of [`MessageContext::content`].
    pub token_estimate: TokenEstimate,
    /// BCP 47 tag of the author's text, when detected or declared.
    pub language: Option<String>,
}

impl fmt::Debug for MessageContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MessageContext")
            .field("representation", &self.representation)
            .field("content_len", &self.content.len())
            .field("sources", &self.sources.len())
            .field("omissions", &self.omissions)
            .field("truncated", &self.truncated)
            .field("token_estimate", &self.token_estimate)
            .finish_non_exhaustive()
    }
}

/// Why no context could be built.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContextError {
    /// `max_tokens` is 0 or above [`ContextLimits::max_tokens_cap`].
    TokenBudget,
    /// `max_raw_bytes` is 0 or above [`ContextLimits::raw_bytes_cap`].
    RawLimit,
    /// The message could not be parsed at all.
    Mime(MimeError),
}

impl fmt::Display for ContextError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TokenBudget => f.write_str("max_tokens is out of range"),
            Self::RawLimit => f.write_str("max_raw_bytes is out of range"),
            Self::Mime(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for ContextError {}

/// Tokens of `text`, estimated without a provider tokenizer: four ASCII characters, two other characters or one
/// CJK/kana/hangul character per token, rounded up. Deterministic, so budgets and benchmarks are reproducible.
pub fn estimate_tokens(text: &str) -> u64 {
    let quarters: u64 = text.chars().map(quarter_units).sum();
    quarters.div_ceil(4)
}

fn quarter_units(c: char) -> u64 {
    if c.is_ascii() {
        1
    } else if is_cjk(c) {
        4
    } else {
        2
    }
}

fn is_cjk(c: char) -> bool {
    matches!(u32::from(c),
        0x2E80..=0x9FFF      // CJK radicals, kana, CJK unified ideographs and extension A
        | 0xAC00..=0xD7AF    // Hangul syllables
        | 0xF900..=0xFAFF    // CJK compatibility ideographs
        | 0xFF00..=0xFFEF    // half/full-width forms
        | 0x20000..=0x3FFFF) // CJK extensions B and later
}

/// Builds `request`'s representation of the raw message `raw` with the stored `facts`. Runs in RAM; nothing is kept.
pub fn build(
    raw: &[u8],
    facts: &MessageFacts,
    request: &ContextRequest,
    limits: &ContextLimits,
) -> Result<MessageContext, ContextError> {
    let budget = request.max_tokens.unwrap_or(limits.default_max_tokens);
    if budget == 0 || budget > limits.max_tokens_cap {
        return Err(ContextError::TokenBudget);
    }
    let raw_limit = request.max_raw_bytes.unwrap_or(limits.default_raw_bytes);
    if raw_limit == 0 || raw_limit > limits.raw_bytes_cap {
        return Err(ContextError::RawLimit);
    }
    let available = Representation::ALL
        .into_iter()
        .filter(|r| *r != request.representation)
        .collect();
    if request.representation == Representation::Raw {
        // `raw` is never parsed into anything: the bytes up to the limit, cut at a line end.
        let limit = usize::try_from(raw_limit).unwrap_or(usize::MAX);
        let cut = if raw.len() <= limit {
            raw.len()
        } else {
            raw[..limit]
                .iter()
                .rposition(|b| *b == b'\n')
                .map_or(limit, |i| i + 1)
        };
        let content = String::from_utf8_lossy(&raw[..cut]).into_owned();
        let rest = String::from_utf8_lossy(&raw[cut..]).chars().count();
        return Ok(MessageContext {
            message_id: facts.message_id.clone(),
            representation: Representation::Raw,
            token_estimate: estimate(&content),
            content,
            metadata: None,
            sources: Vec::new(),
            omissions: if rest > 0 {
                vec![Omission {
                    kind: "over_budget",
                    chars: rest,
                }]
            } else {
                Vec::new()
            },
            truncated: rest > 0,
            available_representations: available,
            language: None,
        });
    }

    let message = mime::parse(raw, &limits.mime).map_err(ContextError::Mime)?;
    let mime_cut = message.body.iter().any(|p| p.truncated);
    let parts: Vec<(usize, PartText)> = chosen_parts(&message.body)
        .into_iter()
        .map(|p| (p.nested_depth, mime::extract_part(p, &limits.html)))
        .collect();
    let language = parts
        .iter()
        .filter(|(depth, _)| *depth == 0)
        .find_map(|(_, p)| p.language.as_ref())
        .map(|l| l.tag.clone());

    let mut omissions: Vec<Omission> = Vec::new();
    let mut pieces: Vec<Piece> = Vec::new();
    let mut metadata = None;
    let mut fixed_content = None;
    match request.representation {
        Representation::Metadata => {
            let m = metadata_of(&message, facts);
            fixed_content = Some(render_metadata(&m));
            metadata = Some(m);
        }
        Representation::CleanText => {
            for (index, (_, part)) in parts.iter().enumerate() {
                push_trimmed(&mut pieces, index, &part.text, 0, part.text.len());
            }
        }
        Representation::RelevantText => {
            for (index, (depth, part)) in parts.iter().enumerate() {
                if *depth > 0 {
                    // An attached message/rfc822: forwarded content, never the author's own text.
                    add_omission(
                        &mut omissions,
                        "forwarded",
                        part.text.trim().chars().count(),
                    );
                    continue;
                }
                for s in &part.segments {
                    if s.kind == SegmentKind::Body {
                        push_trimmed(&mut pieces, index, &part.text, s.start, s.end);
                    } else {
                        let chars = part.text[s.start..s.end].trim().chars().count();
                        add_omission(&mut omissions, s.kind.as_str(), chars);
                    }
                }
            }
        }
        Representation::Raw => unreachable!("handled above"),
    }

    let (content, sources, over_budget) = match fixed_content {
        Some(text) => fit_text(text, u64::from(budget)),
        None => assemble(&pieces, &parts, facts, u64::from(budget)),
    };
    add_omission(&mut omissions, "over_budget", over_budget);
    Ok(MessageContext {
        message_id: facts.message_id.clone(),
        representation: request.representation,
        token_estimate: estimate(&content),
        content,
        metadata,
        sources,
        omissions,
        truncated: over_budget > 0
            || (mime_cut && request.representation != Representation::Metadata),
        available_representations: available,
        language,
    })
}

fn estimate(content: &str) -> TokenEstimate {
    TokenEstimate {
        tokenizer: TOKENIZER,
        value: estimate_tokens(content),
        estimated: true,
    }
}

fn add_omission(out: &mut Vec<Omission>, kind: &'static str, chars: usize) {
    if chars == 0 {
        return;
    }
    match out.iter_mut().find(|o| o.kind == kind) {
        Some(o) => o.chars += chars,
        None => out.push(Omission { kind, chars }),
    }
}

/// A content piece: a non-empty, whitespace-trimmed byte range of `parts[part].text`.
#[derive(Clone, Copy)]
struct Piece {
    part: usize,
    start: usize,
    end: usize,
}

fn push_trimmed(out: &mut Vec<Piece>, part: usize, text: &str, start: usize, end: usize) {
    let slice = &text[start..end];
    let lead = slice.len() - slice.trim_start().len();
    let trail = slice.len() - slice.trim_end().len();
    if lead + trail >= slice.len() {
        return;
    }
    out.push(Piece {
        part,
        start: start + lead,
        end: end - trail,
    });
}

/// The text parts a reader sees: per `multipart/alternative`-style sibling group (same depth and parent section),
/// the plain-text parts when one of them has text, else the HTML ones; document order kept.
fn chosen_parts(body: &[TextPart]) -> Vec<&TextPart> {
    let parent = |p: &TextPart| -> (usize, String) {
        let parent = p.part_id.rsplit_once('.').map_or("", |(head, _)| head);
        (p.nested_depth, parent.to_owned())
    };
    body.iter()
        .filter(|p| {
            if p.kind == TextKind::Plain {
                return true;
            }
            let key = parent(p);
            !body
                .iter()
                .any(|q| q.kind == TextKind::Plain && !q.text.trim().is_empty() && parent(q) == key)
        })
        .collect()
}

/// Joins `pieces` within `budget` tokens; returns content, sources and the characters left out by the budget.
fn assemble(
    pieces: &[Piece],
    parts: &[(usize, PartText)],
    facts: &MessageFacts,
    budget: u64,
) -> (String, Vec<Source>, usize) {
    let mut content = String::new();
    let mut sources = Vec::new();
    let mut used = 0u64;
    let mut left_out = 0usize;
    let mut cut = false;
    for piece in pieces {
        let part = &parts[piece.part].1;
        let text = &part.text[piece.start..piece.end];
        if cut {
            left_out += text.chars().count();
            continue;
        }
        let separator = if content.is_empty() { 0 } else { 1 };
        let tokens = estimate_tokens(text);
        let keep = if used + separator + tokens <= budget {
            text.len()
        } else {
            cut = true;
            sentence_prefix(text, budget.saturating_sub(used + separator))
        };
        if keep > 0 {
            if separator > 0 {
                content.push_str(SEPARATOR);
            }
            content.push_str(&text[..keep]);
            used += separator + estimate_tokens(&text[..keep]);
            sources.push(Source {
                message_id: facts.message_id.clone(),
                part_id: part.part_id.clone(),
                span: (piece.start, piece.start + keep),
            });
        }
        left_out += text[keep..].chars().count();
    }
    (content, sources, left_out)
}

/// A whole text within `budget`, else its longest sentence/line prefix within it.
fn fit_text(text: String, budget: u64) -> (String, Vec<Source>, usize) {
    if estimate_tokens(&text) <= budget {
        return (text, Vec::new(), 0);
    }
    let keep = sentence_prefix(&text, budget);
    let left_out = text[keep..].chars().count();
    (text[..keep].to_owned(), Vec::new(), left_out)
}

/// Length in bytes of the longest prefix of `text` that ends at a sentence or line end and fits `budget` tokens
/// (trailing whitespace excluded); 0 when not even the first sentence fits. Sentences are never cut.
fn sentence_prefix(text: &str, budget: u64) -> usize {
    let max_quarters = budget.saturating_mul(4);
    let mut quarters = 0u64;
    let mut best = 0usize;
    let mut chars = text.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        quarters += quarter_units(c);
        if quarters > max_quarters {
            break;
        }
        let end = i + c.len_utf8();
        let next = chars.peek().map(|(_, n)| *n);
        let boundary = c == '\n'
            || (matches!(c, '.' | '!' | '?' | '…') && next.is_none_or(char::is_whitespace))
            || matches!(c, '。' | '！' | '？');
        if boundary || next.is_none() {
            best = end;
        }
    }
    text[..best].trim_end().len()
}

fn participants(list: &[Mailbox]) -> Vec<Participant> {
    list.iter()
        .map(|m| Participant {
            name: m.name.clone(),
            address: m.address.clone(),
        })
        .collect()
}

fn metadata_of(message: &CanonicalMessage, facts: &MessageFacts) -> Metadata {
    let h = &message.headers;
    Metadata {
        facts: facts.clone(),
        subject: h.subject.clone(),
        from: participants(&h.from),
        to: participants(&h.to),
        cc: participants(&h.cc),
        reply_to: participants(&h.reply_to),
        date: h.date,
        has_attachment: message
            .attachments
            .iter()
            .any(|a| a.disposition == Disposition::Attachment || a.is_message),
    }
}

fn render_participants(list: &[Participant]) -> String {
    list.iter()
        .map(|p| match (&p.name, &p.address) {
            (Some(n), Some(a)) => format!("{n} <{a}>"),
            (Some(n), None) => n.clone(),
            (None, Some(a)) => a.clone(),
            (None, None) => String::new(),
        })
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

/// The metadata as compact `Key: value` lines (the `content` of the `metadata` representation).
fn render_metadata(m: &Metadata) -> String {
    let mut lines = vec![
        format!("Message-ID: {}", m.facts.message_id),
        format!("Thread-ID: {}", m.facts.thread_id),
        format!("Received: {}", m.facts.received_at),
    ];
    for (key, list) in [
        ("From", &m.from),
        ("To", &m.to),
        ("Cc", &m.cc),
        ("Reply-To", &m.reply_to),
    ] {
        let rendered = render_participants(list);
        if !rendered.is_empty() {
            lines.push(format!("{key}: {rendered}"));
        }
    }
    if let Some(subject) = &m.subject {
        lines.push(format!("Subject: {subject}"));
    }
    let f = m.facts.flags;
    let flags: Vec<&str> = [
        (f.seen, "seen"),
        (f.flagged, "flagged"),
        (f.answered, "answered"),
        (f.draft, "draft"),
    ]
    .into_iter()
    .filter_map(|(on, name)| on.then_some(name))
    .collect();
    if !flags.is_empty() {
        lines.push(format!("Flags: {}", flags.join(", ")));
    }
    if let Some(c) = &m.facts.classification {
        lines.push(format!("Classification: {c}"));
    }
    lines.push(format!(
        "Has-Attachment: {}",
        if m.has_attachment { "yes" } else { "no" }
    ));
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_estimate_counts_ascii_other_and_cjk() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("abcd"), 1);
        assert_eq!(estimate_tokens("abcde"), 2);
        // Turkish letters outside ASCII count double.
        assert_eq!(estimate_tokens("çğ"), 1);
        // One CJK character is one token.
        assert_eq!(estimate_tokens("家計簿"), 3);
    }

    #[test]
    fn sentence_prefix_never_cuts_a_sentence() {
        let text = "First sentence. Second one here. Third.";
        assert_eq!(&text[..sentence_prefix(text, 5)], "First sentence.");
        assert_eq!(
            &text[..sentence_prefix(text, 9)],
            "First sentence. Second one here."
        );
        assert_eq!(sentence_prefix(text, 1), 0);
        assert_eq!(sentence_prefix(text, 100), text.len());
        // A decimal point is not a sentence end.
        let price = "Total 1.250 TL due. Pay now.";
        assert_eq!(&price[..sentence_prefix(price, 6)], "Total 1.250 TL due.");
    }

    #[test]
    fn representation_names_round_trip() {
        for r in Representation::ALL {
            assert_eq!(Representation::parse(r.as_str()), Some(r));
        }
        assert_eq!(Representation::parse("structured"), None);
    }
}
