// SPDX-License-Identifier: AGPL-3.0-only
//! Deterministic preprocessing (P9.01; docs/architecture/decision-engine.md "Pipeline"): one raw message in RAM →
//! [`DecisionState`]. MIME decode, HTML pass, quote/signature segmentation and the language tag come from `mime`;
//! this module selects the author's text, cleans it, truncates head + tail, extracts header facts and attaches the
//! caller's trusted authentication and user-context facts. Same input, same state: no clock, no randomness, no
//! network, no model. Nothing is persisted or logged (I-06).

use std::fmt;

use mail_parser::MessageParser;
use mime::{Disposition, HtmlLimits, Limits, MimeError, SegmentKind, TextKind, TextPart};

use crate::state::{
    AuthFacts, DecisionState, HeaderFacts, Precedence, SECTIONS, Truncation, UserContext,
};

/// Bounds of the clean text. Engineering defaults sized for the decision model's input window (G-06 spike:
/// 1,600 body characters, head 1,100 + tail 400); they are not product entitlements.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PreprocessConfig {
    /// Body characters kept without truncation.
    pub max_body_chars: usize,
    /// Characters kept from the start of a longer body.
    pub head_chars: usize,
    /// Characters kept from the end of a longer body.
    pub tail_chars: usize,
    /// Characters kept of the subject.
    pub max_subject_chars: usize,
    /// MIME parse bounds (text budgets tightened: only the start and end of the text are used).
    pub mime: Limits,
    /// HTML pass bounds.
    pub html: HtmlLimits,
}

impl Default for PreprocessConfig {
    fn default() -> Self {
        Self {
            max_body_chars: 1600,
            head_chars: 1100,
            tail_chars: 400,
            max_subject_chars: 300,
            mime: Limits {
                max_text_bytes_per_part: 512 * 1024,
                max_text_bytes_total: 1024 * 1024,
                ..Limits::default()
            },
            html: HtmlLimits::default(),
        }
    }
}

/// Marker placed between head and tail.
pub const TRUNCATION_MARKER: &str = " [...] ";

/// One message to preprocess.
#[derive(Clone, Copy)]
pub struct PreprocessInput<'a> {
    /// Raw RFC 5322 message (transient, RAM only).
    pub raw: &'a [u8],
    /// The mailbox account's own addresses (identity and aliases).
    pub account_addresses: &'a [&'a str],
    /// SPF/DKIM/DMARC from the provider's trusted `Authentication-Results` context; [`AuthFacts::unknown`] when
    /// the provider gives none. Never taken from the message itself.
    pub trusted_auth: AuthFacts,
    /// Per-user facts.
    pub user_context: UserContext,
}

impl fmt::Debug for PreprocessInput<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PreprocessInput")
            .field("raw", &format_args!("<{} bytes>", self.raw.len()))
            .field("account_addresses", &self.account_addresses.len())
            .field("trusted_auth", &self.trusted_auth)
            .field("user_context", &self.user_context)
            .finish()
    }
}

/// Why no state could be built. The message stays visible as `pending` (never hidden).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PreprocessError {
    /// The MIME parser rejected the message.
    Mime(MimeError),
}

impl fmt::Display for PreprocessError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Mime(e) => write!(f, "preprocessing failed: {e}"),
        }
    }
}

impl std::error::Error for PreprocessError {}

/// Builds the decision state of one message.
pub fn preprocess(
    input: &PreprocessInput<'_>,
    config: &PreprocessConfig,
) -> Result<DecisionState, PreprocessError> {
    let message = mime::parse(input.raw, &config.mime).map_err(PreprocessError::Mime)?;
    let mut headers = header_facts(&message, input.account_addresses);
    bulk_facts(input.raw, &mut headers);

    // The author's text: top-level parts of one kind (plain preferred when it has text, else HTML).
    let top: Vec<&TextPart> = message
        .body
        .iter()
        .filter(|p| p.nested_depth == 0)
        .collect();
    let has_plain = top
        .iter()
        .any(|p| p.kind == TextKind::Plain && !p.text.trim().is_empty());
    let kind = if has_plain {
        TextKind::Plain
    } else {
        TextKind::Html
    };
    let mut kept = String::new();
    let mut omitted: Vec<&'static str> = Vec::new();
    let mut declared = None;
    let mut mime_truncated = false;
    for part in top.into_iter().filter(|p| p.kind == kind) {
        mime_truncated |= part.truncated;
        let extracted = mime::extract_part(part, &config.html);
        if declared.is_none() {
            declared = extracted
                .language
                .as_ref()
                .filter(|l| l.source == mime::LanguageSource::Declared)
                .map(|l| l.tag.clone());
        }
        if !kept.is_empty() {
            kept.push_str("\n\n");
        }
        for s in &extracted.segments {
            match s.kind {
                SegmentKind::Body | SegmentKind::Forwarded => {
                    kept.push_str(&extracted.text[s.start..s.end]);
                }
                other => {
                    let name = other.as_str();
                    if !omitted.contains(&name) {
                        omitted.push(name);
                    }
                }
            }
        }
    }

    let clean = neutralize_markers(&clean_text(&kept));
    let language = mime::detect_language(&clean, declared.as_deref()).map(|t| t.tag);
    let (body, omitted_chars) = truncate(&clean, config);
    let subject = neutralize_markers(&clean_subject(
        message.headers.subject.as_deref().unwrap_or(""),
        config.max_subject_chars,
    ));
    Ok(DecisionState {
        headers,
        auth: input.trusted_auth,
        user: input.user_context,
        language,
        truncation: Truncation {
            truncated: omitted_chars > 0 || mime_truncated,
            omitted_chars,
        },
        omitted,
        subject,
        body,
    })
}

fn lower_addresses(list: &[mime::Mailbox]) -> Vec<String> {
    list.iter()
        .filter_map(|m| m.address.as_deref())
        .map(str::to_lowercase)
        .collect()
}

fn header_facts(message: &mime::CanonicalMessage, account: &[&str]) -> HeaderFacts {
    let h = &message.headers;
    let mine: Vec<String> = account.iter().map(|a| a.trim().to_lowercase()).collect();
    let from = lower_addresses(&h.from);
    let to = lower_addresses(&h.to);
    let cc = lower_addresses(&h.cc);
    let differs = |list: &[mime::Mailbox]| lower_addresses(list).iter().any(|a| !from.contains(a));
    let to_me_direct = to.iter().any(|a| mine.contains(a));
    HeaderFacts {
        list_unsubscribe: false,
        list_id: h.list_id.is_some(),
        auto_submitted: false,
        precedence: Precedence::None,
        from_domain: from.first().and_then(|a| domain_of(a)),
        reply_to_differs: differs(&h.reply_to),
        sender_differs: differs(&h.sender),
        to_me_direct,
        cc_me: !to_me_direct && cc.iter().any(|a| mine.contains(a)),
        recipients: h.to.len() + h.cc.len(),
        is_reply: !h.in_reply_to.is_empty() || !h.references.is_empty(),
        attachments: message
            .attachments
            .iter()
            .filter(|a| {
                a.nested_depth == 0 && (a.is_message || a.disposition == Disposition::Attachment)
            })
            .count(),
    }
}

/// The domain of an address when it is well formed (letters, digits, `.` and `-`, at most 253 bytes).
fn domain_of(address: &str) -> Option<String> {
    let (local, domain) = address.rsplit_once('@')?;
    let ok = !local.is_empty()
        && !domain.is_empty()
        && domain.len() <= 253
        && !domain.starts_with(['.', '-'])
        && !domain.ends_with(['.', '-'])
        && !domain.contains("..")
        && domain
            .chars()
            .all(|c| c.is_alphanumeric() || c == '.' || c == '-');
    ok.then(|| domain.to_lowercase())
}

/// `List-Unsubscribe`, `Auto-Submitted` and `Precedence` from the top-level header block.
fn bulk_facts(raw: &[u8], facts: &mut HeaderFacts) {
    let Some(parsed) = MessageParser::new().parse_headers(raw) else {
        return;
    };
    let headers = parsed.root().headers();
    let value = |name: &str| {
        headers.get(name).map(|h| {
            String::from_utf8_lossy(h.raw_value())
                .trim()
                .to_ascii_lowercase()
        })
    };
    facts.list_unsubscribe = value("List-Unsubscribe").is_some_and(|v| !v.is_empty());
    facts.auto_submitted = value("Auto-Submitted").is_some_and(|v| {
        let token = v.split([';', ' ', '(']).next().unwrap_or("");
        !token.is_empty() && token != "no"
    });
    facts.precedence = match value("Precedence") {
        None => Precedence::None,
        Some(v) => match v.split([';', ' ', '(']).next().unwrap_or("") {
            "" => Precedence::None,
            "bulk" => Precedence::Bulk,
            "list" => Precedence::List,
            "junk" => Precedence::Junk,
            _ => Precedence::Other,
        },
    };
}

/// Zero-width, bidi-override and other invisible formatting characters, plus controls other than `\n`.
fn is_invisible(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}'
            | '\u{034F}'
            | '\u{061C}'
            | '\u{180E}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{2069}'
            | '\u{FEFF}'
    ) || (c.is_control() && c != '\n' && c != '\t')
}

/// Drops invisible characters, collapses whitespace runs inside a line, trims lines and keeps at most one blank
/// line between paragraphs.
pub(crate) fn clean_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut blank_pending = false;
    for line in text.split('\n') {
        let mut cleaned = String::with_capacity(line.len());
        let mut space = false;
        for c in line.chars().filter(|c| !is_invisible(*c)) {
            if c.is_whitespace() {
                space = true;
            } else {
                if space && !cleaned.is_empty() {
                    cleaned.push(' ');
                }
                space = false;
                cleaned.push(c);
            }
        }
        if cleaned.is_empty() {
            blank_pending = !out.is_empty();
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
            if blank_pending {
                out.push('\n');
            }
        }
        blank_pending = false;
        out.push_str(&cleaned);
    }
    out
}

fn clean_subject(subject: &str, max_chars: usize) -> String {
    let one_line = clean_text(&subject.replace('\n', " "));
    let one_line = one_line.replace('\n', " ");
    match one_line.char_indices().nth(max_chars) {
        Some((cut, _)) => one_line[..cut].trim_end().to_string(),
        None => one_line,
    }
}

/// Rewrites every spelling of a section marker (ASCII case-insensitive) from `[X]` to `(X)`.
pub(crate) fn neutralize_markers(text: &str) -> String {
    if !text.contains('[') {
        return text.to_string();
    }
    let lower = text.to_ascii_lowercase();
    let mut bytes = text.as_bytes().to_vec();
    for marker in SECTIONS {
        let m = marker.to_ascii_lowercase();
        for (at, _) in lower.match_indices(&m) {
            bytes[at] = b'(';
            bytes[at + m.len() - 1] = b')';
        }
    }
    // Only ASCII brackets were replaced by ASCII parentheses: still valid UTF-8.
    String::from_utf8(bytes).unwrap_or_default()
}

/// Head + tail truncation on character boundaries; returns the body and the characters left out.
fn truncate(text: &str, config: &PreprocessConfig) -> (String, usize) {
    let total = text.chars().count();
    if total <= config.max_body_chars {
        return (text.to_string(), 0);
    }
    let head_end = text
        .char_indices()
        .nth(config.head_chars)
        .map_or(text.len(), |(i, _)| i);
    let tail_start = text
        .char_indices()
        .nth(total - config.tail_chars)
        .map_or(text.len(), |(i, _)| i);
    let body = format!(
        "{}{TRUNCATION_MARKER}{}",
        &text[..head_end],
        &text[tail_start..]
    );
    (body, total - config.head_chars - config.tail_chars)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_text_collapses_whitespace_and_blank_lines() {
        assert_eq!(
            clean_text("\n\n  a \t b\u{a0}c \n\n\n\n d\u{200b}e\r\n"),
            "a b c\n\nde"
        );
        assert_eq!(clean_text(""), "");
        assert_eq!(clean_text(" \n \n"), "");
    }

    #[test]
    fn markers_are_neutralized_in_any_case() {
        assert_eq!(
            neutralize_markers("x [body] y [User Context] z [AUTH] [other]"),
            "x (body) y (User Context) z (AUTH) [other]"
        );
    }

    #[test]
    fn domains_are_validated() {
        assert_eq!(domain_of("a@Ex-Ample.COM").as_deref(), Some("ex-ample.com"));
        assert_eq!(domain_of("a@örnek.com.tr").as_deref(), Some("örnek.com.tr"));
        for bad in [
            "noat",
            "@x.com",
            "a@",
            "a@.x",
            "a@x..y",
            "a@x_y.com",
            "a@x y",
        ] {
            assert_eq!(domain_of(bad), None, "{bad}");
        }
    }
}
