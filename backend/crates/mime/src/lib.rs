// SPDX-License-Identifier: AGPL-3.0-only
//! `mime`: MIME parser, canonicalization, server-side HTML sanitizer pass, text extraction, quote/signature segmentation and attachment descriptors.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). P7.01 adds the parse and
//! canonicalization step ([`parse`]): one RFC 5322 message in RAM → [`CanonicalMessage`] with single-line
//! headers, UTF-8 body text per text/HTML part (IMAP section numbers as part ids), attachment descriptors (no
//! bytes) and the structural anomalies found. Every dimension is bounded by [`Limits`]. P7.02 adds the per-part
//! text step ([`extract_part`]): the server HTML sanitizer pass ([`sanitize_html`]: ADR-0003 first pass, remote
//! resources turned into inert placeholders, tracking pixels dropped, size/depth bounds → simplified text mode),
//! HTML→text, quote/forward/signature segmentation ([`segment_text`]) and a language tag ([`detect_language`]).
//! Fuzzing is P7.03.
//!
//! Nothing here is persisted or logged (I-06): the output lives in RAM for one request, and its `Debug` output
//! redacts every content-bearing value (body, subject, names, addresses, ids, filenames).

mod canonical;
mod css;
mod html;
mod language;
mod part;
mod segment;

use std::fmt;

use mail_parser::{
    DecodeProblems, MessageParser, MessagePart, MessageRef, PartFlags, PartKind, PartRole,
};

pub use canonical::{MAX_FILENAME_BYTES, canonical_text, sanitize_filename};
pub use html::{HtmlLimits, SanitizeReport, SanitizedHtml, SimplifyReason, sanitize_html};
pub use language::{LanguageSource, LanguageTag, detect_language};
pub use part::{PartContent, PartError, part_content};
pub use segment::{Omission, Segment, SegmentKind, omissions, segment_text};

/// Bounds applied to one parse. The defaults are engineering limits sized for real mail (providers accept
/// 25–50 MB messages); they are not product entitlements and every caller may tighten them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// Raw message size; a larger input is rejected before parsing ([`MimeError::TooLarge`]).
    pub max_message_bytes: usize,
    /// Multipart / nested-message depth; deeper structure stays in the last part and is reported.
    pub max_depth: usize,
    /// MIME parts (all nested messages included); further parts are folded into the last one and reported.
    pub max_parts: usize,
    /// Levels of transfer-encoded (`base64`/`quoted-printable`) nested messages that are decoded and parsed;
    /// bounds decompression-style amplification.
    pub max_encoded_nesting: usize,
    /// UTF-8 bytes of canonical text kept per text/HTML part.
    pub max_text_bytes_per_part: usize,
    /// UTF-8 bytes of canonical text kept for the whole message.
    pub max_text_bytes_total: usize,
    /// Characters kept of an unstructured header value (subject, display names).
    pub max_header_chars: usize,
    /// Addresses kept per address header.
    pub max_addresses: usize,
    /// Ids kept of `References` / `In-Reply-To` (first plus most recent).
    pub max_references: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_message_bytes: 64 * 1024 * 1024,
            max_depth: 16,
            max_parts: 1000,
            max_encoded_nesting: 2,
            max_text_bytes_per_part: 2 * 1024 * 1024,
            max_text_bytes_total: 8 * 1024 * 1024,
            max_header_chars: 2000,
            max_addresses: 1000,
            max_references: 100,
        }
    }
}

/// Why a message could not be parsed at all. Malformed content inside a message is never an error: it is
/// reported through [`CanonicalMessage::anomalies`] and [`TextPart::problems`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MimeError {
    /// The raw message is larger than [`Limits::max_message_bytes`].
    TooLarge {
        /// Input size in bytes.
        size: usize,
        /// The limit it exceeded.
        limit: usize,
    },
    /// The input has no header block and no blank line (or is empty).
    NotAMessage,
}

impl fmt::Display for MimeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge { size, limit } => {
                write!(f, "message of {size} bytes exceeds the {limit}-byte limit")
            }
            Self::NotAMessage => f.write_str("input is not an RFC 5322 message"),
        }
    }
}

impl std::error::Error for MimeError {}

/// One parsed, canonicalized message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanonicalMessage {
    /// Top-level header fields.
    pub headers: Headers,
    /// Text and HTML body parts in document order, nested messages included (see [`TextPart::nested_depth`]).
    pub body: Vec<TextPart>,
    /// Every other leaf part and every nested message, in document order.
    pub attachments: Vec<AttachmentDescriptor>,
    /// Structural problems and limits hit.
    pub anomalies: Vec<Anomaly>,
    /// MIME parts the parser produced (nested messages included).
    pub part_count: usize,
}

/// Canonical top-level header fields: decoded (RFC 2047/2231), single-line, control-free and bounded.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Headers {
    /// `Message-ID` without angle brackets.
    pub message_id: Option<String>,
    /// `In-Reply-To` ids.
    pub in_reply_to: Vec<String>,
    /// `References` ids, de-duplicated, in order.
    pub references: Vec<String>,
    /// Decoded subject.
    pub subject: Option<String>,
    /// `Date` as Unix seconds (UTC); `None` when absent or out of range.
    pub date: Option<i64>,
    /// `From`.
    pub from: Vec<Mailbox>,
    /// `Sender`.
    pub sender: Vec<Mailbox>,
    /// `Reply-To`.
    pub reply_to: Vec<Mailbox>,
    /// `To`.
    pub to: Vec<Mailbox>,
    /// `Cc`.
    pub cc: Vec<Mailbox>,
    /// `Bcc` (present on drafts and sent copies).
    pub bcc: Vec<Mailbox>,
    /// `List-Id` identifier (the part in angle brackets).
    pub list_id: Option<String>,
}

impl fmt::Debug for Headers {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Headers")
            .field("message_id", &self.message_id.as_ref().map(|_| Redacted))
            .field("in_reply_to", &self.in_reply_to.len())
            .field("references", &self.references.len())
            .field("subject", &self.subject.as_ref().map(|s| Len(s.len())))
            .field("date", &self.date)
            .field("from", &self.from.len())
            .field("sender", &self.sender.len())
            .field("reply_to", &self.reply_to.len())
            .field("to", &self.to.len())
            .field("cc", &self.cc.len())
            .field("bcc", &self.bcc.len())
            .field("list_id", &self.list_id.as_ref().map(|_| Redacted))
            .finish()
    }
}

/// One mailbox of an address header (groups are flattened).
#[derive(Clone, PartialEq, Eq)]
pub struct Mailbox {
    /// Display name, decoded and single-line.
    pub name: Option<String>,
    /// Address with the domain in lower case.
    pub address: Option<String>,
}

impl fmt::Debug for Mailbox {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Mailbox")
            .field("name", &self.name.as_ref().map(|_| Redacted))
            .field("address", &self.address.as_ref().map(|_| Redacted))
            .finish()
    }
}

/// Text or HTML.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TextKind {
    /// `text/plain` and every other non-HTML text part in a body list.
    Plain,
    /// `text/html`, with `<meta>` charset declarations rewritten to UTF-8. Unsanitized here: [`extract_part`] runs
    /// the sanitizer pass.
    Html,
}

/// A body part decoded to canonical UTF-8 ([`canonical_text`]).
#[derive(Clone, PartialEq, Eq)]
pub struct TextPart {
    /// IMAP section number (RFC 3501 §6.4.5), e.g. `1.2` or `3.1` inside a forwarded message.
    pub part_id: String,
    /// Plain or HTML.
    pub kind: TextKind,
    /// Declared charset label, lower case.
    pub charset: Option<String>,
    /// Canonical text, at most [`Limits::max_text_bytes_per_part`] bytes.
    pub text: String,
    /// 0 for the message itself, 1 inside a forwarded message, and so on.
    pub nested_depth: usize,
    /// The text was cut by a per-part or per-message limit.
    pub truncated: bool,
    /// Decoding problems (RFC 8621 `isEncodingProblem` when non-empty).
    pub problems: Vec<DecodeIssue>,
}

impl fmt::Debug for TextPart {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TextPart")
            .field("part_id", &self.part_id)
            .field("kind", &self.kind)
            .field("charset", &self.charset)
            .field("text", &Len(self.text.len()))
            .field("nested_depth", &self.nested_depth)
            .field("truncated", &self.truncated)
            .field("problems", &self.problems)
            .finish()
    }
}

/// A body decoding problem.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DecodeIssue {
    /// Malformed base64 / quoted-printable; decoded best-effort.
    MalformedTransferEncoding,
    /// Unknown `Content-Transfer-Encoding`; the body was left as written.
    UnknownTransferEncoding,
    /// Unknown charset; decoded as UTF-8.
    UnknownCharset,
    /// Byte sequences invalid in the charset were replaced by U+FFFD.
    MalformedCharset,
}

/// Inline (rendered in the body, e.g. a `cid:` image) or offered as a download.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Disposition {
    /// Rendered inside the message.
    Inline,
    /// Offered as a download.
    Attachment,
}

/// Metadata of a non-body part. The bytes are never copied: they stream from the provider on demand (I-06).
#[derive(Clone, PartialEq, Eq)]
pub struct AttachmentDescriptor {
    /// IMAP section number.
    pub part_id: String,
    /// Sanitized filename ([`sanitize_filename`]).
    pub filename: Option<String>,
    /// Declared `type/subtype` in lower case; `application/octet-stream` when invalid.
    pub mime_type: String,
    /// Transfer-decoded size in bytes.
    pub size: u64,
    /// Inline or attachment.
    pub disposition: Disposition,
    /// `Content-ID` without angle brackets (target of `cid:` references).
    pub content_id: Option<String>,
    /// Nesting depth, as for [`TextPart::nested_depth`].
    pub nested_depth: usize,
    /// A `message/rfc822` part whose own parts follow in the output.
    pub is_message: bool,
}

impl fmt::Debug for AttachmentDescriptor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AttachmentDescriptor")
            .field("part_id", &self.part_id)
            .field("filename", &self.filename.as_ref().map(|_| Redacted))
            .field("mime_type", &self.mime_type)
            .field("size", &self.size)
            .field("disposition", &self.disposition)
            .field("content_id", &self.content_id.as_ref().map(|_| Redacted))
            .field("nested_depth", &self.nested_depth)
            .field("is_message", &self.is_message)
            .finish()
    }
}

/// A structural problem or a limit that was hit.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Anomaly {
    /// IMAP section number of the affected part (`0` for the message as a whole).
    pub part_id: String,
    /// What happened.
    pub kind: AnomalyKind,
}

/// Kinds of [`Anomaly`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AnomalyKind {
    /// No delimiter of the enclosing multipart ended the part.
    MissingDelimiter,
    /// A delimiter was found only in the middle of a line.
    FallbackDelimiter,
    /// The header block did not end with a blank line.
    NoBlankLine,
    /// A multipart has no close delimiter.
    Unterminated,
    /// [`Limits::max_depth`] or [`Limits::max_encoded_nesting`] was reached.
    NestingLimit,
    /// [`Limits::max_parts`] was reached.
    PartLimit,
    /// [`Limits::max_text_bytes_total`] was used up; later text parts are empty.
    TextBudgetExhausted,
}

struct Redacted;

impl fmt::Debug for Redacted {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

pub(crate) struct Len(pub(crate) usize);

impl fmt::Debug for Len {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "<{} bytes>", self.0)
    }
}

/// The canonical `Message-ID` of a header section (or a whole message) `raw`: exactly the [`Headers::message_id`]
/// that [`parse`] gives — comments and folding whitespace dropped, no angle brackets — or `None`. The one path from a
/// `Message-ID` header to an id: the send reconciliation's keyed hash (taken of a parsed header section) and the
/// IMAP Sent lookup (comparing fetched header values) both go through it, so they never disagree.
pub fn message_id(raw: &[u8]) -> Option<String> {
    parse(raw, &Limits::default()).ok()?.headers.message_id
}

/// Parses one raw RFC 5322 message and canonicalizes it within `limits`.
///
/// Never panics on any input (property-tested); malformed structure and encodings are reported, not fatal.
pub fn parse(raw: &[u8], limits: &Limits) -> Result<CanonicalMessage, MimeError> {
    if raw.len() > limits.max_message_bytes {
        return Err(MimeError::TooLarge {
            size: raw.len(),
            limit: limits.max_message_bytes,
        });
    }
    let parser = MessageParser::new()
        .max_depth(limits.max_depth)
        .max_parts(limits.max_parts.max(1))
        .max_encoded_nesting(limits.max_encoded_nesting);
    let message = parser.parse(raw).ok_or(MimeError::NotAMessage)?;
    let root = message.root();

    let part_count = message.parts().len();
    let parts_full = part_count >= limits.max_parts.max(1);
    let mut walker = Walker {
        limits,
        parts_full,
        text_left: limits.max_text_bytes_total,
        out: Output::default(),
    };
    let root_part = root.root_part();
    let section = if root_part.is_multipart() {
        String::new()
    } else {
        "1".to_string()
    };
    walker.part(root_part, &section, 0);

    Ok(CanonicalMessage {
        headers: headers(root, limits),
        body: walker.out.body,
        attachments: walker.out.attachments,
        anomalies: walker.out.anomalies,
        part_count,
    })
}

#[derive(Default)]
struct Output {
    body: Vec<TextPart>,
    attachments: Vec<AttachmentDescriptor>,
    anomalies: Vec<Anomaly>,
}

struct Walker<'l> {
    limits: &'l Limits,
    /// The parser produced as many parts as [`Limits::max_parts`] allows.
    parts_full: bool,
    text_left: usize,
    out: Output,
}

fn child_section(prefix: &str, index: usize) -> String {
    if prefix.is_empty() {
        (index + 1).to_string()
    } else {
        format!("{prefix}.{}", index + 1)
    }
}

impl Walker<'_> {
    /// Visits `part` at IMAP section `section` (empty for a root multipart, whose children are `1`, `2`, …).
    fn part(&mut self, part: MessagePart<'_>, section: &str, depth: usize) {
        let id = if section.is_empty() { "0" } else { section };
        self.flags(part, id);
        match part.kind() {
            PartKind::Multipart => {
                for (i, child) in part.children().enumerate() {
                    self.part(child, &child_section(section, i), depth);
                }
            }
            PartKind::Message(nested) => {
                self.attachment(part, id, depth, true);
                self.message(nested, id, depth + 1);
            }
            PartKind::Text | PartKind::Html
                if matches!(
                    part.role(),
                    PartRole::TextBody | PartRole::HtmlBody | PartRole::CopiedBody
                ) =>
            {
                self.text(part, id, depth);
            }
            _ => self.attachment(part, id, depth, false),
        }
    }

    /// A nested message at `section`: a multipart body numbers its children under the section, a single-part
    /// body is `<section>.1` (RFC 3501 §6.4.5).
    fn message(&mut self, nested: MessageRef<'_>, section: &str, depth: usize) {
        let root = nested.root_part();
        if root.is_multipart() {
            self.part(root, section, depth);
        } else {
            self.part(root, &format!("{section}.1"), depth);
        }
    }

    fn flags(&mut self, part: MessagePart<'_>, id: &str) {
        let flags = part.flags();
        if flags.contains(PartFlags::LIMIT_REACHED) {
            // One flag covers both limits: a container kept as a leaf while parts were left is the depth limit.
            let container = part.content_type().is_some_and(|ct| {
                ct.ctype().eq_ignore_ascii_case("multipart")
                    || ct.ctype().eq_ignore_ascii_case("message")
            });
            let leaf = !matches!(part.kind(), PartKind::Multipart | PartKind::Message(_));
            let kind = if container && leaf && !self.parts_full {
                AnomalyKind::NestingLimit
            } else {
                AnomalyKind::PartLimit
            };
            self.out.anomalies.push(Anomaly {
                part_id: id.to_string(),
                kind,
            });
        }
        const MAP: [(PartFlags, AnomalyKind); 5] = [
            (PartFlags::MISSING_DELIMITER, AnomalyKind::MissingDelimiter),
            (
                PartFlags::FALLBACK_DELIMITER,
                AnomalyKind::FallbackDelimiter,
            ),
            (PartFlags::NO_BLANK_LINE, AnomalyKind::NoBlankLine),
            (PartFlags::UNTERMINATED, AnomalyKind::Unterminated),
            (PartFlags::NESTING_LIMIT, AnomalyKind::NestingLimit),
        ];
        for (flag, kind) in MAP {
            if flags.contains(flag) {
                self.out.anomalies.push(Anomaly {
                    part_id: id.to_string(),
                    kind,
                });
            }
        }
    }

    fn text(&mut self, part: MessagePart<'_>, id: &str, depth: usize) {
        let kind = if matches!(part.kind(), PartKind::Html) {
            TextKind::Html
        } else {
            TextKind::Plain
        };
        let charset_raw = part.content_type().and_then(|ct| ct.attribute("charset"));
        let cap = self.limits.max_text_bytes_per_part.min(self.text_left);
        let budget_bound = self.text_left < self.limits.max_text_bytes_per_part;

        let (mut text, mut truncated, problems) = if cap == 0 {
            (String::new(), part.decoded_len() > 0, Vec::new())
        } else if part.decoded_len() <= cap {
            // Decoded size bounds the conversion (a single-byte charset at most triples it in UTF-8).
            let (text, problems) = part.text_checked().unwrap_or_default();
            (text.into_owned(), false, issues(problems))
        } else {
            // Decode only the prefix that fits; the rest of the body is never materialized.
            let text = part
                .text_prefix_bytes(cap.saturating_add(1))
                .unwrap_or_default();
            let unknown = charset_raw
                .is_some_and(|l| mail_parser::Charset::from_label(l.as_bytes()).is_none());
            (
                text.into_owned(),
                true,
                if unknown {
                    vec![DecodeIssue::UnknownCharset]
                } else {
                    Vec::new()
                },
            )
        };
        if kind == TextKind::Html {
            text = mail_parser::strip_charset_meta(&text).into_owned();
        }
        let mut text = canonical_text(&text);
        if text.len() > cap {
            text.truncate(text.floor_char_boundary(cap));
            truncated = true;
        }
        if truncated
            && budget_bound
            && !self
                .out
                .anomalies
                .iter()
                .any(|a| a.kind == AnomalyKind::TextBudgetExhausted)
        {
            self.out.anomalies.push(Anomaly {
                part_id: id.to_string(),
                kind: AnomalyKind::TextBudgetExhausted,
            });
        }
        self.text_left -= text.len();
        self.out.body.push(TextPart {
            part_id: id.to_string(),
            kind,
            charset: charset_raw.and_then(canonical::charset_label),
            text,
            nested_depth: depth,
            truncated,
            problems,
        });
    }

    fn attachment(&mut self, part: MessagePart<'_>, id: &str, depth: usize, is_message: bool) {
        let declared = part
            .content_type()
            .and_then(|ct| canonical::mime_type(ct.ctype(), ct.subtype()));
        let mime_type = match (declared, part.content_type()) {
            (Some(t), _) => t,
            (None, None) if is_message => "message/rfc822".to_string(),
            (None, None) => "text/plain".to_string(), // RFC 2045 §5.2 default
            (None, Some(_)) => "application/octet-stream".to_string(),
        };
        self.out.attachments.push(AttachmentDescriptor {
            part_id: id.to_string(),
            filename: part.attachment_name().and_then(sanitize_filename),
            mime_type,
            size: part.decoded_len() as u64,
            disposition: if part.is_inline() {
                Disposition::Inline
            } else {
                Disposition::Attachment
            },
            content_id: part.content_id().and_then(canonical::message_id),
            nested_depth: depth,
            is_message,
        });
    }
}

fn issues(problems: DecodeProblems) -> Vec<DecodeIssue> {
    [
        (
            DecodeProblems::MALFORMED_TRANSFER_ENCODING,
            DecodeIssue::MalformedTransferEncoding,
        ),
        (
            DecodeProblems::UNKNOWN_TRANSFER_ENCODING,
            DecodeIssue::UnknownTransferEncoding,
        ),
        (DecodeProblems::UNKNOWN_CHARSET, DecodeIssue::UnknownCharset),
        (
            DecodeProblems::MALFORMED_CHARSET,
            DecodeIssue::MalformedCharset,
        ),
    ]
    .into_iter()
    .filter(|(flag, _)| problems.contains(*flag))
    .map(|(_, issue)| issue)
    .collect()
}

fn headers(root: MessageRef<'_>, limits: &Limits) -> Headers {
    let max = limits.max_header_chars;
    let mailboxes = |list: Option<mail_parser::AddressList<'_>>| -> Vec<Mailbox> {
        list.map(|l| {
            l.mailboxes()
                .map(|m| Mailbox {
                    name: m.name().and_then(|n| canonical::header_text(n, max)),
                    address: m.address().and_then(canonical::address),
                })
                .filter(|m| m.name.is_some() || m.address.is_some())
                .take(limits.max_addresses)
                .collect()
        })
        .unwrap_or_default()
    };
    let ids = |list: Option<mail_parser::TextList<'_>>| -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for id in list
            .iter()
            .flat_map(|l| l.iter())
            .filter_map(canonical::message_id)
        {
            if !out.contains(&id) {
                out.push(id);
            }
        }
        bound_ids(out, limits.max_references)
    };
    let list_id = root.headers().get("List-Id").and_then(|h| {
        let raw = String::from_utf8_lossy(h.raw_value());
        let inner = match (raw.find('<'), raw.rfind('>')) {
            (Some(a), Some(b)) if a < b => raw[a + 1..b].to_string(),
            _ => raw.into_owned(),
        };
        canonical::message_id(&inner)
    });
    Headers {
        message_id: root.message_id().and_then(canonical::message_id),
        in_reply_to: ids(root.in_reply_to()),
        references: ids(root.references()),
        subject: root.subject().and_then(|s| canonical::header_text(s, max)),
        date: root
            .date()
            .filter(|d| d.is_valid())
            .map(|d| d.to_timestamp()),
        from: mailboxes(root.from()),
        sender: mailboxes(root.sender()),
        reply_to: mailboxes(root.reply_to()),
        to: mailboxes(root.to()),
        cc: mailboxes(root.cc()),
        bcc: mailboxes(root.bcc()),
        list_id,
    }
}

/// Keeps the first id (the thread root) and the most recent ones (RFC 5322 §3.6.4).
fn bound_ids(mut ids: Vec<String>, max: usize) -> Vec<String> {
    if ids.len() > max {
        if max == 0 {
            return Vec::new();
        }
        let tail = ids.split_off(ids.len() - (max - 1));
        ids.truncate(1);
        ids.extend(tail);
    }
    ids
}

/// Canonical text of one body part with its segments and language (P7.02).
#[derive(Clone, PartialEq, Eq)]
pub struct PartText {
    /// IMAP section number of the source part ([`TextPart::part_id`]); context spans name it.
    pub part_id: String,
    /// Plain or HTML source.
    pub kind: TextKind,
    /// Canonical extracted text: the part text for `text/plain`, the visible text for HTML. Context spans and
    /// [`PartText::segments`] are byte offsets into it.
    pub text: String,
    /// Contiguous segments covering [`PartText::text`].
    pub segments: Vec<Segment>,
    /// Language of the body segments (the whole text when it has no body).
    pub language: Option<LanguageTag>,
    /// The sanitizer pass output for an HTML part.
    pub html: Option<SanitizedHtml>,
}

impl PartText {
    /// Characters per non-body kind ([`omissions`]).
    pub fn omissions(&self) -> Vec<Omission> {
        omissions(&self.text, &self.segments)
    }
}

impl fmt::Debug for PartText {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PartText")
            .field("part_id", &self.part_id)
            .field("kind", &self.kind)
            .field("text", &Len(self.text.len()))
            .field("segments", &self.segments)
            .field("language", &self.language)
            .field("html", &self.html)
            .finish()
    }
}

/// Sanitizes (HTML), extracts, segments and language-tags one body part. Runs in RAM; nothing is kept.
pub fn extract_part(part: &TextPart, limits: &HtmlLimits) -> PartText {
    let (text, hints, html, declared) = match part.kind {
        TextKind::Plain => (part.text.clone(), Vec::new(), None, None),
        TextKind::Html => {
            let mut pass = sanitize_html(&part.text, limits);
            let hints = std::mem::take(&mut pass.hints);
            let declared = pass.declared_language.clone();
            (pass.text.clone(), hints, Some(pass), declared)
        }
    };
    let segments = segment::segment_with_hints(&text, &hints);
    let mut body = String::new();
    for s in segments.iter().filter(|s| s.kind == SegmentKind::Body) {
        body.push_str(&text[s.start..s.end]);
    }
    let language = detect_language(
        if body.trim().is_empty() { &text } else { &body },
        declared.as_deref(),
    );
    PartText {
        part_id: part.part_id.clone(),
        kind: part.kind,
        text,
        segments,
        language,
        html,
    }
}
