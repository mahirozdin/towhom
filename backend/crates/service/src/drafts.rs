// SPDX-License-Identifier: AGPL-3.0-only
//! Draft and send endpoints (P8.16; blueprint §8.5, §13.2, ADR-0007, ADR-0011, I-06, I-08, I-09, I-11;
//! `.claude/rules/sync-send.md`).
//!
//! The REST surface over the P8.09/P8.10 engine ([`provider_sync::send::SendEngine`] on
//! [`provider_sync::pg::PgSendStore`]). Every call runs the service steps (organization, explicit authorization,
//! a live grant on the account with the right scope, then the quota) before anything reaches the store or the
//! provider:
//!
//! * **Drafts** ([`Service::create_draft`], [`Service::update_draft`], [`Service::get_draft`]): a draft grant
//!   (`draft`, `send_as`, `send_on_behalf` or `manage`). The plain-text [`DraftContent`] is composed into an
//!   RFC 5322 message ([`compose`]: `From` is the account's own address, decrypted from `email_enc`, with the name its
//!   owner chose (P21.07, [`Sender`]), or the content's
//!   `from` when it is one of the account's usable sender addresses (P12.21, [`crate::aliases`]); headers cannot be
//!   injected) and handed to the account's adapter (`save_draft`) — transient, never stored or logged
//!   (I-06); the backend keeps the provider key and a revision. An edit names its base revision: stale →
//!   `conflict`, a draft held by a send → `conflict`, both before the provider is touched.
//! * **Delete** ([`Service::delete_draft`], P21.05): a human's action (I-08) with a draft grant: the provider copy moves
//!   to Trash, then the reference goes. A draft held by a send is `conflict`; a copy the provider no longer has drops the
//!   reference and is `not_found`.
//! * **Threading** (P12.18): a Reply / Reply all / Forward names its original by canonical message ID. The backend
//!   keeps no RFC `Message-ID`, so it reads the original's header block from the provider when composing (after the
//!   transaction, transient, never stored or logged; I-06) and writes `In-Reply-To` and `References`
//!   ([`Threading::of_original`], RFC 5322 §3.6.4). The original must be a live message of an account the caller can
//!   read, else `not_found`; an original the provider no longer has, or one without a `Message-ID`, composes without
//!   threading headers.
//! * **Send** ([`Service::send_draft`]): a send grant (`send_as`, `send_on_behalf` or `manage`). One
//!   `operation_dedupe` row per Send, `pending_undo` for the undo window or `scheduled` for `send_at`; the
//!   Idempotency-Key with the digest of (account, draft, revision, `send_at`) replays or conflicts; a scheduled
//!   send of a draft the backend does not hold is `waiting_for_sync`. A human sends with a product token (I-08);
//!   an agent only with the `mail:send` scope and an approved approval bound to this draft and revision, claimed
//!   once ([`crate::approvals`], P14.03).
//! * **Cancel** ([`Service::cancel_send`]): the engine's atomic claim; too late (submitting or finished) →
//!   `conflict`. A non-send operation is `not_found`.
//!
//! * **Attachments** (P12.19, [`crate::draft_parts`]): a save names the attachment parts the draft keeps (of its
//!   current provider copy or of a forward's original; an edit that names none keeps every part of the current copy)
//!   and [`Service::add_draft_attachment`] streams one new file in as the next revision. The parts are copied from
//!   the provider transiently into a `multipart/mixed` copy ([`compose_with_parts`]) and dropped (I-06).
//!
//! A draft or send of an ungranted account answers exactly like an unknown one (`not_found`, or for a scheduled
//! send `waiting_for_sync`), so nothing reveals another account's drafts. Without a configured [`DraftsConfig`]
//! (and the accounts configuration for the `From` address) every draft or send call is `provider_unavailable`:
//! `towhom-api --real-providers` configures it over `worker::routing::ConnectedAccounts` (P8.24).

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};

use base64::Engine as _;
use domain::id::{DraftId, MailboxAccountId, MembershipId, MessageId, OperationId};
use domain::mail::Timestamp;
use provider_core::{AccountRef, DraftMessage, ProviderAdapter, ProviderRef};
use provider_sync::key::parse_key;
use provider_sync::pg::PgSendStore;
use provider_sync::send::{
    DraftRecord, SendConfig, SendEngine, SendError, SendRecord, SendRequest,
};
use sha2::{Digest, Sha256};
use storage::field::FieldContext;
use tenancy::authz::{Authorized, Permission};

use crate::actions::{Operation, load_operation, validate_key};
use crate::draft_parts::{
    AttachmentInfo, AttachmentRef, AttachmentSource, DraftPart, MAX_DRAFT_BYTES, NewAttachment,
    all_parts, base64_lines, check_refs, copy_part, describe, part_headers,
};
use crate::{Caller, READ_SCOPES, Service, ServiceError, has_grant, new_id, now_ms, require_read};

/// Grant scopes that allow saving drafts (every scope that can write mail).
pub(crate) const DRAFT_SCOPES: &[&str] = &["draft", "send_as", "send_on_behalf", "manage"];
/// Grant scopes that allow sending.
pub(crate) const SEND_SCOPES: &[&str] = &["send_as", "send_on_behalf", "manage"];
/// Most recipients of one draft (To, Cc and Bcc together).
pub const MAX_RECIPIENTS: usize = 100;
/// Longest address.
pub const MAX_ADDRESS_LEN: usize = 320;
/// Subject plus body limit (UTF-8 bytes; the client's local draft limit).
pub const MAX_CONTENT_BYTES: usize = 1024 * 1024;

/// Most inline images of one rich draft (P12.20).
pub const MAX_INLINE_PARTS: usize = 50;
/// Largest inline image (decoded bytes; the composer turns pasted images up to 256 KiB of data URL into parts).
pub const MAX_INLINE_BYTES: usize = 256 * 1024;
/// Media types an inline image may have (the composer's paste policy keeps only these raster types).
pub const INLINE_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/// Longest Content-ID.
const MAX_CONTENT_ID: usize = 250;

/// One inline image of a rich draft (P12.20), referenced from the HTML as `cid:<content_id>`. Transient; `Debug`
/// shows only lengths (I-06).
#[derive(Clone, PartialEq, Eq)]
pub struct InlinePart {
    /// Content-ID without angle brackets.
    pub content_id: String,
    /// One of [`INLINE_TYPES`].
    pub content_type: String,
    /// The image bytes.
    pub bytes: Vec<u8>,
}

impl fmt::Debug for InlinePart {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("InlinePart")
            .field("content_id_len", &self.content_id.len())
            .field("content_type", &self.content_type)
            .field("len", &self.bytes.len())
            .finish()
    }
}

impl InlinePart {
    /// An inline part from the API's fields: a Content-ID of printable ASCII without spaces, angle brackets,
    /// quotes or backslashes (so it cannot break out of its header), an allowed image type and standard base64
    /// of at most [`MAX_INLINE_BYTES`].
    pub fn from_base64(
        content_id: &str,
        content_type: &str,
        data: &str,
    ) -> Result<Self, ServiceError> {
        let id_ok = !content_id.is_empty()
            && content_id.len() <= MAX_CONTENT_ID
            && content_id
                .bytes()
                .all(|b| (0x21..0x7f).contains(&b) && !b"<>\"\\".contains(&b));
        if !id_ok {
            return Err(ServiceError::BadRequest("inline part: bad content_id"));
        }
        let content_type = content_type.trim().to_ascii_lowercase();
        if !INLINE_TYPES.contains(&content_type.as_str()) {
            return Err(ServiceError::BadRequest(
                "inline part: only PNG, JPEG, GIF or WebP images",
            ));
        }
        if data.len() > MAX_INLINE_BYTES / 3 * 4 + 4 {
            return Err(ServiceError::BadRequest("inline part: image too large"));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|_| ServiceError::BadRequest("inline part: data must be base64"))?;
        if bytes.is_empty() || bytes.len() > MAX_INLINE_BYTES {
            return Err(ServiceError::BadRequest("inline part: image too large"));
        }
        Ok(Self {
            content_id: content_id.to_owned(),
            content_type,
            bytes,
        })
    }
}

/// The rich text body of a draft (P12.20, ADR-0004): the composer's HTML (cleaned by its paste policy, images only
/// by `cid:`) and the images it shows. Transient; `Debug` shows only lengths and counts (I-06).
#[derive(Clone, PartialEq, Eq, Default)]
pub struct RichBody {
    /// The HTML body.
    pub html: String,
    /// Its inline images.
    pub inline: Vec<InlinePart>,
}

impl fmt::Debug for RichBody {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RichBody")
            .field("html_len", &self.html.len())
            .field("inline", &self.inline.len())
            .finish()
    }
}

/// A draft as the API receives it: plain text, or (P12.20) rich text with its plain-text alternative. Transient;
/// `Debug` shows only counts and lengths (I-06).
#[derive(Clone, PartialEq, Eq)]
pub struct DraftContent {
    /// To addresses.
    pub to: Vec<String>,
    /// Cc addresses.
    pub cc: Vec<String>,
    /// Bcc addresses (P12.01): kept in the provider draft's `Bcc` field; at submission they are envelope recipients
    /// only (the SMTP path removes the field from the message on the wire).
    pub bcc: Vec<String>,
    /// Subject.
    pub subject: String,
    /// Plain-text body (the plain-text alternative of a rich body).
    pub body_text: String,
    /// P12.20: the rich text body; `None` = a plain-text draft.
    pub rich: Option<RichBody>,
    /// P12.21 (ADR-0027): the From address, one of the account's usable sender addresses
    /// ([`crate::aliases`]); `None` = the account's own address.
    pub from: Option<String>,
}

impl fmt::Debug for DraftContent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DraftContent")
            .field("to", &self.to.len())
            .field("cc", &self.cc.len())
            .field("bcc", &self.bcc.len())
            .field("subject_len", &self.subject.len())
            .field("body_len", &self.body_text.len())
            .field("rich", &self.rich)
            .field("from", &self.from.is_some())
            .finish()
    }
}

fn address_char(c: char) -> bool {
    !(c.is_whitespace()
        || c.is_control()
        || matches!(
            c,
            '<' | '>' | '(' | ')' | '[' | ']' | '\\' | ',' | ';' | ':' | '"' | '@'
        ))
}

/// One bare mailbox (`local@domain.tld`), internationalized parts allowed; no display name, no characters that
/// could break out of an address header.
pub fn is_address(a: &str) -> bool {
    if a.len() > MAX_ADDRESS_LEN {
        return false;
    }
    let Some((local, domain)) = a.split_once('@') else {
        return false;
    };
    let labels: Vec<&str> = domain.split('.').collect();
    !local.is_empty()
        && local.chars().all(address_char)
        && labels.len() >= 2
        && labels
            .iter()
            .all(|l| !l.is_empty() && l.chars().all(address_char))
}

impl DraftContent {
    /// Checks the content: well-formed, distinct addresses (case-insensitive), at most [`MAX_RECIPIENTS`], at most
    /// [`MAX_CONTENT_BYTES`]. Recipients may be empty (a draft); sending needs at least one, checked at submission.
    pub fn validate(&self) -> Result<(), ServiceError> {
        if self.to.len() + self.cc.len() + self.bcc.len() > MAX_RECIPIENTS {
            return Err(ServiceError::BadRequest("at most 100 recipients"));
        }
        let mut seen: Vec<String> = Vec::new();
        for a in self.to.iter().chain(&self.cc).chain(&self.bcc) {
            if !is_address(a) {
                return Err(ServiceError::BadRequest(
                    "recipients must be bare addresses (local@domain)",
                ));
            }
            let key = a.to_lowercase();
            if seen.contains(&key) {
                return Err(ServiceError::BadRequest("recipients must be distinct"));
            }
            seen.push(key);
        }
        if self.from.as_deref().is_some_and(|f| !is_address(f)) {
            return Err(ServiceError::BadRequest(
                "from must be a bare address (local@domain)",
            ));
        }
        let html = self.rich.as_ref().map_or(0, |r| r.html.len());
        if self.subject.len() + self.body_text.len() + html > MAX_CONTENT_BYTES {
            return Err(ServiceError::BadRequest(
                "subject and body must be at most 1 MiB",
            ));
        }
        if let Some(rich) = &self.rich {
            if rich.inline.len() > MAX_INLINE_PARTS {
                return Err(ServiceError::BadRequest("at most 50 inline images"));
            }
            for (i, p) in rich.inline.iter().enumerate() {
                if rich.inline[..i]
                    .iter()
                    .any(|q| q.content_id == p.content_id)
                {
                    return Err(ServiceError::BadRequest("inline images must be distinct"));
                }
            }
        }
        Ok(())
    }
}

const WEEKDAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// RFC 5322 `Date` of a Unix-ms instant, in UTC (`Sat, 12 Dec 2026 08:30:15 +0000`).
pub fn rfc5322_date(ms: i64) -> String {
    let iso = crate::streams::rfc3339_ms(ms);
    let days = ms.div_euclid(1000).div_euclid(86_400);
    let weekday = WEEKDAYS[days.rem_euclid(7) as usize];
    let month = iso[5..7].parse::<usize>().unwrap_or(1);
    format!(
        "{weekday}, {} {} {} {} +0000",
        iso[8..10].trim_start_matches('0'),
        MONTHS[month - 1],
        &iso[0..4],
        &iso[11..19]
    )
}

/// Encodes `text` as RFC 2047 `B` encoded-words of at most 45 bytes each (whole characters), folded one per line.
fn encoded_words(text: &str) -> String {
    let mut words = Vec::new();
    let mut chunk = String::new();
    for c in text.chars() {
        if chunk.len() + c.len_utf8() > 45 {
            words.push(std::mem::take(&mut chunk));
        }
        chunk.push(c);
    }
    if !chunk.is_empty() {
        words.push(chunk);
    }
    words
        .iter()
        .map(|w| {
            format!(
                "=?UTF-8?B?{}?=",
                base64::engine::general_purpose::STANDARD.encode(w.as_bytes())
            )
        })
        .collect::<Vec<_>>()
        .join("\r\n ")
}

/// The `Subject` value: printable ASCII up to 900 bytes as it is, anything else as encoded-words. Line breaks and
/// control characters become spaces, so the subject can never start another header.
fn subject_value(subject: &str) -> String {
    let clean: String = subject
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if clean.len() <= 900 && clean.bytes().all(|b| (0x20..0x7f).contains(&b)) {
        clean
    } else {
        encoded_words(&clean)
    }
}

/// Most ids written to `References` (the original's root plus its most recent ones, RFC 5322 §3.6.4).
pub const MAX_REFERENCES: usize = 20;
/// Longest id written (a longer one could break the 998-byte line limit; it is dropped, never cut).
const MAX_THREAD_ID_BYTES: usize = 900;

/// The field-encryption context of [`Sender::name`] of an account (P21.07).
pub(crate) const SENDER_NAME_FIELD: &str = "mailbox_accounts.sender_name_enc";

/// Longest sender name (characters, the contract's limit).
pub const MAX_SENDER_NAME_CHARS: usize = 256;

/// The name a user typed for their sender address (P21.07): trimmed, `None` = no name. A line break or another control
/// character could start a header of its own and is refused, as is a name over [`MAX_SENDER_NAME_CHARS`].
pub fn parse_sender_name(name: &str) -> Result<Option<String>, ServiceError> {
    let name = name.trim();
    if name.chars().count() > MAX_SENDER_NAME_CHARS {
        return Err(ServiceError::BadRequest(
            "name must be at most 256 characters",
        ));
    }
    if name
        .chars()
        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
    {
        return Err(ServiceError::BadRequest(
            "name must not hold line breaks or control characters",
        ));
    }
    Ok((!name.is_empty()).then(|| name.to_owned()))
}

/// Who a message is from: a bare address ([`is_address`]) and the name recipients see (P21.07). `Debug` hides both.
#[derive(Clone, PartialEq, Eq)]
pub struct Sender {
    /// The bare address: `From`, the envelope sender and the `Message-ID` domain.
    pub address: String,
    /// The display name; `None` = the bare address.
    pub name: Option<String>,
}

impl Sender {
    /// `address` without a name.
    pub fn bare(address: impl Into<String>) -> Self {
        Self {
            address: address.into(),
            name: None,
        }
    }

    /// The `From` value: `address`, or the name as a quoted-string (printable ASCII) or as encoded-words (anything
    /// else, and text a reader could take for an encoded-word), then `<address>`. A provider's identity name is
    /// untrusted: its control characters become spaces.
    fn header_value(&self) -> String {
        let clean: String = self
            .name
            .as_deref()
            .unwrap_or_default()
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect();
        let name = clean.trim();
        if name.is_empty() {
            return self.address.clone();
        }
        let plain = name.len() <= MAX_SENDER_NAME_CHARS
            && name.bytes().all(|b| (0x20..0x7f).contains(&b))
            && !name.contains("=?");
        if plain {
            let quoted = name.replace('\\', "\\\\").replace('"', "\\\"");
            format!("\"{quoted}\" <{}>", self.address)
        } else {
            format!("{}\r\n <{}>", encoded_words(name), self.address)
        }
    }
}

impl fmt::Debug for Sender {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Sender")
            .field("name", &self.name.is_some())
            .finish_non_exhaustive()
    }
}

/// Threading headers of a reply or forward (P12.18): transient, composed into the draft and never stored (I-06).
/// `Debug` shows only counts.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Threading {
    /// `In-Reply-To`: the original's `Message-ID`.
    pub in_reply_to: Option<String>,
    /// `References`: the original's references (else its `In-Reply-To`) followed by its `Message-ID`.
    pub references: Vec<String>,
}

impl fmt::Debug for Threading {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Threading")
            .field("in_reply_to", &self.in_reply_to.is_some())
            .field("references", &self.references.len())
            .finish()
    }
}

fn thread_id(id: &str) -> Option<String> {
    (!id.is_empty()
        && id.len() <= MAX_THREAD_ID_BYTES
        && !id
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '<' || c == '>'))
    .then(|| id.to_owned())
}

impl Threading {
    /// The threading headers of a reply to the message whose header block (or whole message) is `raw` (RFC 5322
    /// §3.6.4): `In-Reply-To` is its `Message-ID`; `References` its `References` (or, without them, its single
    /// `In-Reply-To`) followed by its `Message-ID`, de-duplicated, at most [`MAX_REFERENCES`] (the root kept). An
    /// original without a `Message-ID` (or an unparseable one) gives none.
    pub fn of_original(raw: &[u8]) -> Self {
        let Ok(parsed) = mime::parse(raw, &mime::Limits::default()) else {
            return Self::default();
        };
        let h = parsed.headers;
        let Some(own) = h.message_id.as_deref().and_then(thread_id) else {
            return Self::default();
        };
        let parents: Vec<String> = if !h.references.is_empty() {
            h.references.clone()
        } else if h.in_reply_to.len() == 1 {
            h.in_reply_to.clone()
        } else {
            Vec::new()
        };
        let mut references: Vec<String> = Vec::new();
        for id in parents
            .iter()
            .filter_map(|i| thread_id(i))
            .chain([own.clone()])
        {
            if !references.contains(&id) {
                references.push(id);
            }
        }
        if references.len() > MAX_REFERENCES {
            let tail = references.split_off(references.len() - (MAX_REFERENCES - 1));
            references.truncate(1);
            references.extend(tail);
        }
        Self {
            in_reply_to: Some(own),
            references,
        }
    }

    /// The threading headers a draft already carries (its own `In-Reply-To` and `References`), so a rewrite of a
    /// reply draft stays in its conversation (P14.20: an agent's send request on a reply). Unparseable or unsafe ids
    /// are dropped, never cut; a draft without them gives none.
    pub fn of_draft(raw: &[u8]) -> Self {
        let Ok(parsed) = mime::parse(raw, &mime::Limits::default()) else {
            return Self::default();
        };
        let h = parsed.headers;
        let mut references: Vec<String> = Vec::new();
        for id in h.references.iter().filter_map(|i| thread_id(i)) {
            if !references.contains(&id) {
                references.push(id);
            }
        }
        references.truncate(MAX_REFERENCES);
        Self {
            in_reply_to: h.in_reply_to.first().and_then(|i| thread_id(i)),
            references,
        }
    }
}

/// Composes the provider copy of a plain-text draft: `From` (the account's address), `To`, `Cc`, `Bcc` (one address
/// per folded line; `Bcc` stays in the provider draft and is removed from the submitted message), `Subject`, `Date`, `Message-ID`, and a UTF-8 `text/plain` body in base64 with CRLF line ends.
/// Addresses are passed through [`DraftContent::validate`] first, so no header value holds CR or LF.
pub fn compose(from: &str, content: &DraftContent, date_ms: i64, message_id: &str) -> Vec<u8> {
    compose_threaded(from, content, date_ms, message_id, &Threading::default())
}

/// [`compose`] of a reply or forward: `In-Reply-To` and `References` (one id per folded line) follow `Message-ID`.
pub fn compose_threaded(
    from: &str,
    content: &DraftContent,
    date_ms: i64,
    message_id: &str,
    threading: &Threading,
) -> Vec<u8> {
    compose_with_parts(
        &Sender::bare(from),
        content,
        date_ms,
        message_id,
        threading,
        &[],
        "",
    )
}

/// [`compose_threaded`] with attachment parts (P12.19): without parts the message is exactly the plain-text one;
/// with parts it is `multipart/mixed` (delimiter `boundary`, which never occurs in base64 text) whose part `1` is
/// the body and whose parts `2…` are the attachments, each base64-encoded with its sanitized name
/// ([`part_headers`]). The body (P12.20) is the `text/plain` part, or for a rich draft a `multipart/alternative` of
/// that plain-text alternative and the `text/html` part — the HTML and its inline images (`Content-ID`,
/// `Content-Disposition: inline`) inside a `multipart/related` when it has any; the nested boundaries are
/// `alt-<boundary>` and `rel-<boundary>`, so no delimiter is a prefix of another.
pub fn compose_with_parts(
    from: &Sender,
    content: &DraftContent,
    date_ms: i64,
    message_id: &str,
    threading: &Threading,
    parts: &[DraftPart],
    boundary: &str,
) -> Vec<u8> {
    let mut out = String::new();
    out += &format!("From: {}\r\n", from.header_value());
    for (name, list) in [
        ("To", &content.to),
        ("Cc", &content.cc),
        ("Bcc", &content.bcc),
    ] {
        if !list.is_empty() {
            out += &format!("{name}: {}\r\n", list.join(",\r\n "));
        }
    }
    out += &format!("Subject: {}\r\n", subject_value(&content.subject));
    out += &format!("Date: {}\r\n", rfc5322_date(date_ms));
    out += &format!("Message-ID: <{message_id}>\r\n");
    if let Some(parent) = threading.in_reply_to.as_deref().and_then(thread_id) {
        out += &format!("In-Reply-To: <{parent}>\r\n");
    }
    let refs: Vec<String> = threading
        .references
        .iter()
        .filter_map(|i| thread_id(i))
        .map(|i| format!("<{i}>"))
        .collect();
    if !refs.is_empty() {
        out += &format!("References: {}\r\n", refs.join("\r\n "));
    }
    out += "MIME-Version: 1.0\r\n";
    let boundary = if boundary.is_empty() {
        "towhom-part"
    } else {
        boundary
    };
    let text = body_entity(content, boundary);
    if parts.is_empty() {
        out += &text;
        return out.into_bytes();
    }
    out += &format!("Content-Type: multipart/mixed; boundary=\"{boundary}\"\r\n\r\n");
    out += &format!("--{boundary}\r\n{text}");
    for part in parts {
        out += &format!(
            "--{boundary}\r\n{}\r\n{}",
            part_headers(part),
            base64_lines(&part.bytes)
        );
    }
    out += &format!("--{boundary}--\r\n");
    out.into_bytes()
}

/// Text with every line end as CRLF.
fn crlf(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\r\n")
}

/// The body entity of a draft (its `Content-*` header lines, a blank line and its content): the plain-text part, or
/// for a rich draft the `multipart/alternative` of it and the HTML (P12.20, see [`compose_with_parts`]).
fn body_entity(content: &DraftContent, boundary: &str) -> String {
    let text = format!(
        "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n{}",
        base64_lines(crlf(&content.body_text).as_bytes())
    );
    let Some(rich) = &content.rich else {
        return text;
    };
    let mut html = format!(
        "Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n{}",
        base64_lines(crlf(&rich.html).as_bytes())
    );
    if !rich.inline.is_empty() {
        let rel = format!("rel-{boundary}");
        let mut related = format!(
            "Content-Type: multipart/related; boundary=\"{rel}\"; type=\"text/html\"\r\n\r\n--{rel}\r\n{html}"
        );
        for p in &rich.inline {
            related += &format!(
                "--{rel}\r\nContent-Type: {}\r\nContent-ID: <{}>\r\nContent-Disposition: inline\r\nContent-Transfer-Encoding: base64\r\n\r\n{}",
                p.content_type,
                p.content_id,
                base64_lines(&p.bytes)
            );
        }
        related += &format!("--{rel}--\r\n");
        html = related;
    }
    let alt = format!("alt-{boundary}");
    format!(
        "Content-Type: multipart/alternative; boundary=\"{alt}\"\r\n\r\n--{alt}\r\n{text}--{alt}\r\n{html}--{alt}--\r\n"
    )
}

/// The provider copy of `content` from `from` (a fresh `Message-ID` in the address's domain) with `threading` and
/// the attachment `parts`; a copy over [`MAX_DRAFT_BYTES`] is `too_large`.
pub(crate) fn compose_from(
    from: &Sender,
    content: &DraftContent,
    threading: &Threading,
    parts: &[DraftPart],
) -> Result<DraftMessage, ServiceError> {
    let domain = from
        .address
        .rsplit_once('@')
        .map_or("towhom.invalid", |(_, d)| d);
    let message_id = format!("{}@{domain}", new_id()?);
    let boundary = format!("towhom-part-{}", new_id()?);
    let raw = compose_with_parts(
        from,
        content,
        now_ms(),
        &message_id,
        threading,
        parts,
        &boundary,
    );
    if raw.len() > MAX_DRAFT_BYTES {
        return Err(ServiceError::TooLarge);
    }
    Ok(DraftMessage::new(raw))
}

/// One header field of a header block: its unfolded value (first match, case-insensitive name).
fn header_value(head: &str, name: &str) -> Option<String> {
    let mut found: Option<String> = None;
    for line in head.split("\r\n") {
        if line.starts_with([' ', '\t']) {
            if let Some(v) = found.as_mut() {
                v.push(' ');
                v.push_str(line.trim());
            }
            continue;
        }
        if found.is_some() {
            break;
        }
        if let Some((n, v)) = line.split_once(':')
            && n.trim().eq_ignore_ascii_case(name)
        {
            found = Some(v.trim().to_owned());
        }
    }
    found
}

/// The `boundary` parameter of a `multipart/*` content type.
fn boundary_of(content_type: &str) -> Option<String> {
    if !content_type
        .trim_start()
        .to_ascii_lowercase()
        .starts_with("multipart/")
    {
        return None;
    }
    content_type.split(';').skip(1).find_map(|p| {
        let (k, v) = p.split_once('=')?;
        k.trim()
            .eq_ignore_ascii_case("boundary")
            .then(|| v.trim().trim_matches('"').to_owned())
            .filter(|b| !b.is_empty())
    })
}

/// The draft copy `raw` recomposed with exactly the attachment `parts` (P12.19, an upload): its header block is
/// kept line for line except the MIME structure fields, its body part is kept byte for byte (the whole body of a
/// single-part copy, or the first part of a multipart one) and a fresh boundary separates the parts; over
/// [`MAX_DRAFT_BYTES`] is `too_large`.
fn with_parts(raw: &[u8], parts: &[DraftPart]) -> Result<Vec<u8>, ServiceError> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or(ServiceError::Unavailable)?;
    let head = std::str::from_utf8(&raw[..split]).map_err(|_| ServiceError::Unavailable)?;
    let body = &raw[split + 4..];
    let content_type =
        header_value(head, "Content-Type").unwrap_or_else(|| "text/plain".to_owned());
    // A `multipart/mixed` copy holds the body as its first part; any other copy (plain text, or a rich body's
    // `multipart/alternative`, P12.20) is the body as a whole.
    let mixed = content_type
        .trim_start()
        .to_ascii_lowercase()
        .starts_with("multipart/mixed");
    let first: Vec<u8> = match boundary_of(&content_type).filter(|_| mixed) {
        Some(b) => {
            let delimiter = format!("--{b}");
            let mut framed = b"\r\n".to_vec();
            framed.extend_from_slice(body);
            let marker = format!("\r\n{delimiter}");
            let find = |from: usize| {
                framed[from..]
                    .windows(marker.len())
                    .position(|w| w == marker.as_bytes())
                    .map(|i| i + from)
            };
            let open = find(0).ok_or(ServiceError::Unavailable)?;
            let line_end = framed[open + marker.len()..]
                .windows(2)
                .position(|w| w == b"\r\n")
                .ok_or(ServiceError::Unavailable)?
                + open
                + marker.len()
                + 2;
            let close = find(line_end).ok_or(ServiceError::Unavailable)?;
            framed[line_end..close].to_vec()
        }
        None => {
            let mut section = format!("Content-Type: {content_type}\r\n");
            if let Some(cte) = header_value(head, "Content-Transfer-Encoding") {
                section += &format!("Content-Transfer-Encoding: {cte}\r\n");
            }
            section += "\r\n";
            let mut out = section.into_bytes();
            out.extend_from_slice(body);
            if !out.ends_with(b"\r\n") {
                out.extend_from_slice(b"\r\n");
            }
            out
        }
    };
    let mut kept = String::new();
    let mut skip = false;
    for line in head.split("\r\n") {
        if !line.starts_with([' ', '\t']) {
            let name = line.split(':').next().unwrap_or_default().trim();
            skip = ["mime-version", "content-type", "content-transfer-encoding"]
                .iter()
                .any(|n| name.eq_ignore_ascii_case(n));
        }
        if !skip {
            kept += line;
            kept += "\r\n";
        }
    }
    let boundary = format!("towhom-part-{}", new_id()?);
    let mut out = kept.into_bytes();
    out.extend_from_slice(b"MIME-Version: 1.0\r\n");
    out.extend_from_slice(
        format!("Content-Type: multipart/mixed; boundary=\"{boundary}\"\r\n\r\n--{boundary}\r\n")
            .as_bytes(),
    );
    out.extend_from_slice(&first);
    if !out.ends_with(b"\r\n") {
        out.extend_from_slice(b"\r\n");
    }
    for part in parts {
        out.extend_from_slice(
            format!(
                "--{boundary}\r\n{}\r\n{}",
                part_headers(part),
                base64_lines(&part.bytes)
            )
            .as_bytes(),
        );
        if out.len() > MAX_DRAFT_BYTES {
            return Err(ServiceError::TooLarge);
        }
    }
    out.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    if out.len() > MAX_DRAFT_BYTES {
        return Err(ServiceError::TooLarge);
    }
    Ok(out)
}

/// A boxed, sendable future of the draft port.
pub type DraftFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, SendError>> + Send + 'a>>;

/// The provider and store side of the drafts: the P8.09/P8.10 engine over the account's adapter.
pub trait DraftPort: Send + Sync {
    /// Saves a new draft (revision 1).
    fn create<'a>(
        &'a self,
        account: &'a AccountRef,
        id: DraftId,
        created_by: MembershipId,
        draft: &'a DraftMessage,
    ) -> DraftFuture<'a, DraftRecord>;

    /// Saves an edit made from `expected` (next revision); `mark` is the digest of the request that made it.
    fn update<'a>(
        &'a self,
        account: &'a AccountRef,
        id: DraftId,
        expected: i64,
        draft: &'a DraftMessage,
        mark: &'a [u8; 32],
    ) -> DraftFuture<'a, DraftRecord>;

    /// Moves the draft's provider copy to Trash and drops the draft (P21.05); `operation` names the provider command.
    fn delete<'a>(
        &'a self,
        account: &'a AccountRef,
        id: DraftId,
        operation: OperationId,
    ) -> DraftFuture<'a, ()>;

    /// The draft and whether a send holds it.
    fn draft<'a>(
        &'a self,
        account: &'a AccountRef,
        id: DraftId,
    ) -> DraftFuture<'a, Option<(DraftRecord, bool)>>;

    /// Records the send: after the undo window, or scheduled for `send_at`.
    fn send<'a>(
        &'a self,
        account: &'a AccountRef,
        request: &'a SendRequest,
        send_at: Option<Timestamp>,
        now: Timestamp,
    ) -> DraftFuture<'a, SendRecord>;

    /// Cancels the send (atomic claim).
    fn cancel<'a>(
        &'a self,
        account: &'a AccountRef,
        operation: OperationId,
    ) -> DraftFuture<'a, SendRecord>;

    /// The draft and the raw bytes of its current provider copy, fetched for transient use (the exact approval
    /// preview, P14.03; never stored, I-06).
    fn fetch<'a>(
        &'a self,
        account: &'a AccountRef,
        id: DraftId,
    ) -> DraftFuture<'a, Option<(DraftRecord, Vec<u8>)>>;

    /// The header block of `message` (the original of a reply, P12.18), fetched for transient use (never stored,
    /// I-06).
    fn original_headers<'a>(&'a self, message: &'a ProviderRef) -> DraftFuture<'a, Vec<u8>>;

    /// The whole of `message` (the original of a forward whose attachments the draft keeps, P12.19), fetched for
    /// transient use (never stored, I-06).
    fn original_raw<'a>(&'a self, message: &'a ProviderRef) -> DraftFuture<'a, Vec<u8>>;

    /// P12.21: the sender identities the provider offers for the account (JMAP `Identity/get`), read live.
    fn sender_identities<'a>(
        &'a self,
        account: &'a AccountRef,
    ) -> DraftFuture<'a, Vec<provider_core::SenderIdentity>>;

    /// P12.21: submits a declared alias's one-time test message (never stored, I-06).
    fn sender_check<'a>(
        &'a self,
        account: &'a AccountRef,
        message: &'a DraftMessage,
    ) -> DraftFuture<'a, ()>;
}

/// The production [`DraftPort`]: the send engine over one adapter (that serves every account it knows) and the
/// PostgreSQL send store.
pub struct EngineDrafts<A> {
    adapter: Arc<A>,
    store: PgSendStore,
    config: SendConfig,
}

impl<A> EngineDrafts<A> {
    /// Drafts through `adapter`, recorded in `store`, with engine settings `config`.
    pub fn new(adapter: Arc<A>, store: PgSendStore, config: SendConfig) -> Self {
        Self {
            adapter,
            store,
            config,
        }
    }
}

impl<A: ProviderAdapter + Send + Sync> DraftPort for EngineDrafts<A> {
    fn create<'a>(
        &'a self,
        account: &'a AccountRef,
        id: DraftId,
        created_by: MembershipId,
        draft: &'a DraftMessage,
    ) -> DraftFuture<'a, DraftRecord> {
        Box::pin(async move {
            SendEngine::new(&*self.adapter, &self.store, self.config)
                .create_draft(account, id, created_by, draft)
                .await
        })
    }

    fn update<'a>(
        &'a self,
        account: &'a AccountRef,
        id: DraftId,
        expected: i64,
        draft: &'a DraftMessage,
        mark: &'a [u8; 32],
    ) -> DraftFuture<'a, DraftRecord> {
        Box::pin(async move {
            SendEngine::new(&*self.adapter, &self.store, self.config)
                .update_draft_marked(account, id, expected, draft, Some(mark))
                .await
        })
    }

    fn delete<'a>(
        &'a self,
        account: &'a AccountRef,
        id: DraftId,
        operation: OperationId,
    ) -> DraftFuture<'a, ()> {
        Box::pin(async move {
            SendEngine::new(&*self.adapter, &self.store, self.config)
                .delete_draft(account, id, operation)
                .await
        })
    }

    fn draft<'a>(
        &'a self,
        account: &'a AccountRef,
        id: DraftId,
    ) -> DraftFuture<'a, Option<(DraftRecord, bool)>> {
        use provider_sync::send::SendStore as _;
        Box::pin(async move {
            let Some(record) = self.store.draft(account, id).await? else {
                return Ok(None);
            };
            let held = self.store.draft_held(account, id).await?;
            Ok(Some((record, held)))
        })
    }

    fn send<'a>(
        &'a self,
        account: &'a AccountRef,
        request: &'a SendRequest,
        send_at: Option<Timestamp>,
        now: Timestamp,
    ) -> DraftFuture<'a, SendRecord> {
        Box::pin(async move {
            let engine = SendEngine::new(&*self.adapter, &self.store, self.config);
            match send_at {
                Some(at) => engine.schedule_send(account, request, at, now).await,
                None => engine.request_send(account, request, now).await,
            }
        })
    }

    fn cancel<'a>(
        &'a self,
        account: &'a AccountRef,
        operation: OperationId,
    ) -> DraftFuture<'a, SendRecord> {
        Box::pin(async move {
            SendEngine::new(&*self.adapter, &self.store, self.config)
                .cancel(account, operation)
                .await
        })
    }

    fn fetch<'a>(
        &'a self,
        account: &'a AccountRef,
        id: DraftId,
    ) -> DraftFuture<'a, Option<(DraftRecord, Vec<u8>)>> {
        use provider_sync::send::SendStore as _;
        Box::pin(async move {
            let Some(record) = self.store.draft(account, id).await? else {
                return Ok(None);
            };
            let message = provider_core::ProviderRef::new(*account, record.key.clone());
            let payload = self
                .adapter
                .fetch_message(&message, provider_core::FetchFields::Full)
                .await
                .map_err(SendError::Provider)?;
            Ok(Some((record, payload.raw().to_vec())))
        })
    }

    fn original_headers<'a>(&'a self, message: &'a ProviderRef) -> DraftFuture<'a, Vec<u8>> {
        Box::pin(async move {
            let payload = self
                .adapter
                .fetch_message(message, provider_core::FetchFields::Headers)
                .await
                .map_err(SendError::Provider)?;
            Ok(payload.raw().to_vec())
        })
    }

    fn original_raw<'a>(&'a self, message: &'a ProviderRef) -> DraftFuture<'a, Vec<u8>> {
        Box::pin(async move {
            let payload = self
                .adapter
                .fetch_message(message, provider_core::FetchFields::Full)
                .await
                .map_err(SendError::Provider)?;
            Ok(payload.raw().to_vec())
        })
    }

    fn sender_identities<'a>(
        &'a self,
        account: &'a AccountRef,
    ) -> DraftFuture<'a, Vec<provider_core::SenderIdentity>> {
        Box::pin(async move {
            self.adapter
                .sender_identities(account)
                .await
                .map_err(SendError::Provider)
        })
    }

    fn sender_check<'a>(
        &'a self,
        account: &'a AccountRef,
        message: &'a DraftMessage,
    ) -> DraftFuture<'a, ()> {
        Box::pin(async move {
            self.adapter
                .submit_sender_check(account, message)
                .await
                .map_err(SendError::Provider)
        })
    }
}

/// Draft configuration of the API process.
pub struct DraftsConfig {
    /// The engine over the account adapters.
    pub port: Box<dyn DraftPort>,
    /// The turns of the requests that write a draft.
    pub turns: DraftTurns,
}

/// One writer of a draft at a time in this process (P21.16): a save writes its copy at the provider before the store
/// records it, so a second save, a delete or a send in between would work on a copy that is being replaced.
/// Another process is stopped by the store's revision check ([`SendEngine::update_draft`]).
#[derive(Clone, Default)]
pub struct DraftTurns(Arc<Mutex<HashMap<DraftId, Arc<tokio::sync::Mutex<()>>>>>);

/// The turn of one writer; dropping it lets the next one go on.
pub(crate) type DraftTurn = tokio::sync::OwnedMutexGuard<()>;

impl DraftTurns {
    /// Waits for the turn to write `draft`. The caller holds no database transaction meanwhile: the writer it waits for
    /// needs a connection of the same pool.
    pub(crate) async fn take(&self, draft: DraftId) -> DraftTurn {
        let turn = {
            let mut turns = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            // Held or waited for by nobody: only the map has it.
            turns.retain(|_, turn| Arc::strong_count(turn) > 1);
            turns.entry(draft).or_default().clone()
        };
        turn.lock_owned().await
    }
}

impl fmt::Debug for DraftsConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DraftsConfig").finish_non_exhaustive()
    }
}

/// A draft as returned to the caller (no content).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DraftView {
    /// The draft.
    pub id: DraftId,
    /// Its account.
    pub account: MailboxAccountId,
    /// Current revision.
    pub revision: i64,
    /// A live or possibly delivered send holds it.
    pub held: bool,
    /// The attachment parts of the copy just composed (P12.19); `None` when nothing was composed (`get_draft`).
    pub attachments: Option<Vec<AttachmentInfo>>,
}

fn view(record: &DraftRecord, held: bool) -> DraftView {
    DraftView {
        id: record.id,
        account: record.account.account(),
        revision: record.revision,
        held,
        attachments: None,
    }
}

/// P12.34: SHA-256 of an upload request — the member, its Idempotency-Key, the draft, the base revision and the file
/// (name, type and bytes, each length-prefixed). Only the digest is stored, never the key or the file (I-06).
fn upload_digest(
    membership: MembershipId,
    key: &str,
    draft: DraftId,
    base_revision: i64,
    file: &DraftPart,
) -> [u8; 32] {
    let fields: [&[u8]; 3] = [
        file.filename.as_bytes(),
        file.content_type.as_bytes(),
        &file.bytes,
    ];
    request_digest(
        b"towhom.draft-upload.v1",
        membership,
        key,
        draft,
        base_revision,
        &fields,
    )
}

/// P21.15: SHA-256 of an update request — the member, its Idempotency-Key, the draft and the base revision. The content
/// is left out: it only tells whose save a revision is and replays nothing.
pub(crate) fn save_digest(
    membership: MembershipId,
    key: &str,
    draft: DraftId,
    base_revision: i64,
) -> [u8; 32] {
    request_digest(
        b"towhom.draft-save.v1",
        membership,
        key,
        draft,
        base_revision,
        &[],
    )
}

fn request_digest(
    domain: &[u8],
    membership: MembershipId,
    key: &str,
    draft: DraftId,
    base_revision: i64,
    more: &[&[u8]],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(domain);
    let (membership, draft, base) = (
        membership.to_string(),
        draft.to_string(),
        base_revision.to_be_bytes(),
    );
    let fields: [&[u8]; 4] = [
        membership.as_bytes(),
        key.as_bytes(),
        draft.as_bytes(),
        &base,
    ];
    for field in fields.iter().chain(more) {
        h.update((field.len() as u64).to_be_bytes());
        h.update(field);
    }
    h.finalize().into()
}

fn composed(record: &DraftRecord, parts: &[DraftPart]) -> DraftView {
    DraftView {
        attachments: Some(describe(parts)),
        ..view(record, false)
    }
}

pub(crate) fn send_error(e: SendError) -> ServiceError {
    match e {
        SendError::Conflict => ServiceError::DraftConflict,
        SendError::DraftBusy => ServiceError::DraftBusy,
        SendError::NotFound => ServiceError::NotFound,
        SendError::TooLate => ServiceError::TooLate,
        SendError::WaitingForSync => ServiceError::WaitingForSync,
        // P21.06: sending the same draft again cannot help.
        SendError::Provider(e) if e.kind() == domain::error::ProviderErrorKind::MessageTooLarge => {
            ServiceError::TooLarge
        }
        SendError::Provider(e) => crate::streams::provider_failure(&e),
        SendError::Unavailable => ServiceError::Internal("send_store"),
        // The service's store has no lease fence; a fenced store is the worker's.
        SendError::Fenced => ServiceError::Internal("send_store"),
    }
}

/// [`send_error`] of a delete. A refusal that a retry cannot change (P21.13: the mailbox has no Trash folder, or the
/// provider does not allow the move) is final, so the client lists the draft again instead of asking on every run.
fn delete_error(e: SendError) -> ServiceError {
    use domain::error::ProviderErrorKind as Kind;
    match e {
        SendError::Provider(e)
            if matches!(
                e.kind(),
                Kind::Unsupported | Kind::PermissionDenied | Kind::Permanent
            ) =>
        {
            ServiceError::BadRequest("The mail provider refused to move the draft to Trash")
        }
        e => send_error(e),
    }
}

/// Longest undo window a send request may name (P20.06).
pub const MAX_UNDO_WINDOW_SECONDS: i64 = 30;

/// Digest of a send request: the same key with another draft, revision or time is a conflict. The undo window is not
/// part of it.
pub fn send_digest(
    account: MailboxAccountId,
    draft: DraftId,
    revision: i64,
    send_at: Option<Timestamp>,
) -> [u8; 32] {
    let canonical = format!(
        "towhom.send.v1\n{account}\n{draft}\n{revision}\n{}",
        send_at.map_or_else(|| "-".to_owned(), |t| t.0.to_string())
    );
    Sha256::digest(canonical.as_bytes()).into()
}

/// Parses an RFC 3339 date-time (`YYYY-MM-DDTHH:MM:SS[.fraction](Z|±HH:MM)`) to Unix ms.
pub fn parse_rfc3339_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't') {
        return None;
    }
    if b[13] != b':' || b[16] != b':' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let part = s.get(r)?;
        part.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| part.parse().ok())
            .flatten()
    };
    let (year, month, day) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hour, minute, second) = (num(11..13)?, num(14..16)?, num(17..19)?);
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let days_in = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if !(1..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || day < 1
        || day > days_in[(month - 1) as usize]
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let mut rest = &s[19..];
    let mut milli = 0i64;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits = frac.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        let padded = format!("{:0<3}", &frac[..digits.min(3)]);
        milli = padded.parse().ok()?;
        rest = &frac[digits..];
    }
    let offset_s = match rest {
        "Z" | "z" => 0,
        o if o.len() == 6 && matches!(&o[0..1], "+" | "-") && &o[3..4] == ":" => {
            let h: i64 = o[1..3].parse().ok()?;
            let m: i64 = o[4..6].parse().ok()?;
            if h > 23
                || m > 59
                || !o[1..3]
                    .bytes()
                    .chain(o[4..6].bytes())
                    .all(|c| c.is_ascii_digit())
            {
                return None;
            }
            let v = h * 3600 + m * 60;
            if o.starts_with('-') { -v } else { v }
        }
        _ => return None,
    };
    // Days from the civil date (H. Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some((days * 86_400 + hour * 3600 + minute * 60 + second - offset_s) * 1000 + milli)
}

impl Service {
    /// Enables the draft and send endpoints.
    pub fn with_drafts(mut self, config: DraftsConfig) -> Self {
        self.drafts = Some(Arc::new(config));
        self
    }

    pub(crate) fn drafts_config(&self) -> Result<Arc<DraftsConfig>, ServiceError> {
        self.drafts.clone().ok_or(ServiceError::Unavailable)
    }

    /// Step 3 for drafts and sends: a live grant with one of `scopes`; a read-only grantee gets `scope_required`,
    /// anyone else `hidden` (the answer of an unknown resource).
    pub(crate) async fn require_scopes(
        auth: &mut Authorized,
        account: MailboxAccountId,
        scopes: &[&str],
        hidden: ServiceError,
    ) -> Result<(), ServiceError> {
        let membership = auth.context.membership;
        if has_grant(&mut auth.tx, account, membership, scopes).await? {
            Ok(())
        } else if has_grant(&mut auth.tx, account, membership, READ_SCOPES).await? {
            Err(ServiceError::ScopeRequired)
        } else {
            Err(hidden)
        }
    }

    /// The account of a draft visible in the organization (RLS), if any.
    pub(crate) async fn draft_account(
        auth: &mut Authorized,
        draft: DraftId,
    ) -> Result<Option<MailboxAccountId>, ServiceError> {
        let account: Option<String> = sqlx::query_scalar(
            "SELECT mailbox_account_id::text FROM provider_drafts WHERE id = $1::uuid",
        )
        .bind(draft.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        account
            .map(|a| {
                a.parse()
                    .map_err(|_| ServiceError::Internal("unreadable_id"))
            })
            .transpose()
    }

    /// The account's own address and the name its owner chose (P21.07), decrypted from `email_enc` and
    /// `sender_name_enc`.
    pub(crate) async fn account_sender(
        &self,
        auth: &mut Authorized,
        account: MailboxAccountId,
    ) -> Result<Sender, ServiceError> {
        let (email, name): (Vec<u8>, Option<Vec<u8>>) = sqlx::query_as(
            "SELECT email_enc, sender_name_enc FROM mailbox_accounts WHERE id = $1::uuid",
        )
        .bind(account.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?
        .ok_or(ServiceError::NotFound)?;
        let keys = self.accounts_config()?.keyring(auth.context.organization)?;
        let open = |column: &'static str, enc: &[u8]| {
            keys.decrypt(&FieldContext::new(column, account.uuid()), enc)
                .ok()
                .and_then(|plain| String::from_utf8(plain.to_vec()).ok())
                .ok_or(ServiceError::Internal("field_decrypt"))
        };
        let address = open("mailbox_accounts.email_enc", &email)?;
        if !is_address(&address) {
            return Err(ServiceError::Internal("account_address"));
        }
        Ok(Sender {
            address,
            name: name.map(|enc| open(SENDER_NAME_FIELD, &enc)).transpose()?,
        })
    }

    /// Composes `content` for `account` (its `From`, a fresh `Message-ID`), with the transaction still open (the
    /// agent approval path, P14.03; P12.21: a JMAP identity named as `from` is checked at the provider meanwhile;
    /// P14.20: with the `threading` headers the draft already carries).
    pub(crate) async fn compose_for(
        &self,
        auth: &mut Authorized,
        account: MailboxAccountId,
        content: &DraftContent,
        threading: &Threading,
    ) -> Result<DraftMessage, ServiceError> {
        let plan = self
            .sender_plan(auth, account, content.from.as_deref())
            .await?;
        let reference = AccountRef::new(auth.context.organization, account);
        let from = crate::aliases::finish_sender(&*self.drafts_config()?, &reference, plan).await?;
        compose_from(&from, content, threading, &[])
    }

    /// The provider reference of `original` (a reply's original, P12.18): a live message of an account the caller can
    /// read; anything else answers like an unknown message (`not_found`).
    async fn original_ref(
        auth: &mut Authorized,
        original: MessageId,
    ) -> Result<ProviderRef, ServiceError> {
        let row: Option<(String, String)> = sqlx::query_as(
            "SELECT mailbox_account_id::text, provider_key FROM messages
              WHERE id = $1::uuid AND deleted_at IS NULL",
        )
        .bind(original.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        let (account, key) = row.ok_or(ServiceError::NotFound)?;
        let account: MailboxAccountId = account
            .parse()
            .map_err(|_| ServiceError::Internal("unreadable_id"))?;
        require_read(auth, account).await?;
        let key = parse_key(account, &key).ok_or(ServiceError::Internal("provider_key"))?;
        Ok(ProviderRef::new(
            AccountRef::new(auth.context.organization, account),
            key,
        ))
    }

    /// The threading headers of a reply to `original` (P12.18), read transiently from the provider after the
    /// transaction. An original the provider no longer has composes without them.
    async fn threading(
        config: &DraftsConfig,
        original: Option<&ProviderRef>,
    ) -> Result<Threading, ServiceError> {
        let Some(original) = original else {
            return Ok(Threading::default());
        };
        match config.port.original_headers(original).await {
            Ok(raw) => Ok(Threading::of_original(&raw)),
            Err(SendError::Provider(e))
                if e.kind() == domain::error::ProviderErrorKind::NotFound =>
            {
                Ok(Threading::default())
            }
            Err(e) => Err(send_error(e)),
        }
    }

    /// `POST /v1/drafts` with `Idempotency-Key: key` (format only: the client's draft ID is the natural key; an
    /// existing ID is `conflict`). `original`: the message a reply or forward answers (P12.18, threading headers);
    /// `attachments`: the parts of that original the draft keeps (P12.19, a forward).
    #[allow(clippy::too_many_arguments)]
    pub async fn create_draft(
        &self,
        caller: &Caller,
        key: &str,
        account: MailboxAccountId,
        draft: DraftId,
        content: &DraftContent,
        original: Option<MessageId>,
        attachments: &[AttachmentRef],
    ) -> Result<DraftView, ServiceError> {
        validate_key(key)?;
        content.validate()?;
        check_refs(attachments, false, original.is_some())?;
        let config = self.drafts_config()?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        Self::require_scopes(&mut auth, account, DRAFT_SCOPES, ServiceError::NotFound).await?;
        let original = match original {
            Some(m) => Some(Self::original_ref(&mut auth, m).await?),
            None => None,
        };
        self.charge(&auth, Some(account))?;
        let plan = self
            .sender_plan(&mut auth, account, content.from.as_deref())
            .await?;
        let reference = AccountRef::new(auth.context.organization, account);
        let membership = auth.context.membership;
        drop(auth);
        let from = crate::aliases::finish_sender(&config, &reference, plan).await?;
        let (threading, parts) =
            Self::threading_and_parts(&config, original.as_ref(), None, attachments).await?;
        let message = compose_from(&from, content, &threading, &parts)?;
        match Self::save_first(&config, reference, draft, membership, message).await {
            Ok(record) => Ok(composed(&record, &parts)),
            Err(ServiceError::DraftConflict) => {
                self.replayed_create(
                    caller,
                    key,
                    &config,
                    &reference,
                    draft,
                    membership,
                    content,
                    &threading,
                    attachments,
                )
                .await
            }
            Err(e) => Err(e),
        }
    }

    /// P14.27: the retry of a create whose answer was lost, or whose follow-up step failed (MCP
    /// `mail.messages.reply`: draft, then approval), answers the draft as it stands instead of `conflict` — only
    /// for an agent caller and only when it is the same request: a plain-text draft the same member created, not
    /// held by a send, whose current copy says exactly `content` (recipients Bcc included, subject, text) with the
    /// threading headers of the same original, and that carries no approval request other than one the calling
    /// agent made under this same `key`. Anything else (a reused draft ID, an edited draft, another original) stays
    /// `DraftConflict`, and nothing is written.
    #[allow(clippy::too_many_arguments)]
    async fn replayed_create(
        &self,
        caller: &Caller,
        key: &str,
        config: &DraftsConfig,
        reference: &AccountRef,
        draft: DraftId,
        membership: MembershipId,
        content: &DraftContent,
        threading: &Threading,
        attachments: &[AttachmentRef],
    ) -> Result<DraftView, ServiceError> {
        // P14 review r1 (P14-R0-1): only an agent's create (REST or MCP, whose composite reply resumes here) is
        // replayed; a first-party create of an existing draft ID stays `409` as the contract says.
        let Some(agent) = crate::agents::current_agent() else {
            return Err(ServiceError::DraftConflict);
        };
        if content.rich.is_some() || content.from.is_some() || !attachments.is_empty() {
            return Err(ServiceError::DraftConflict);
        }
        let (record, held) = config
            .port
            .draft(reference, draft)
            .await
            .map_err(send_error)?
            .ok_or(ServiceError::DraftConflict)?;
        if held || record.created_by != membership {
            return Err(ServiceError::DraftConflict);
        }
        let agent = agent.grant.to_string();
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        let foreign: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM approvals WHERE draft_id = $1::uuid
                              AND NOT (requester_type = 'agent' AND requester_id IS NOT DISTINCT FROM $2::uuid
                                       AND idempotency_key = $3))",
        )
        .bind(draft.to_string())
        .bind(agent)
        .bind(key)
        .fetch_one(&mut *auth.tx)
        .await?;
        drop(auth);
        if foreign {
            return Err(ServiceError::DraftConflict);
        }
        let current = Self::current_copy(config, reference, draft, record.revision).await?;
        let (_, existing) = crate::approvals::read_draft(&current)?;
        let bcc =
            |l: &[String]| -> Vec<String> { l.iter().map(|s| s.trim().to_lowercase()).collect() };
        if !crate::approvals::same_text(&existing, content)
            || bcc(&existing.bcc) != bcc(&content.bcc)
        {
            return Err(ServiceError::DraftConflict);
        }
        // P14 review r1 (P14-R0-4): the same original too — the copy carries the threading headers this request
        // would write (a reply naming another message is another request).
        let headers = mime::parse(&current, &mime::Limits::default())
            .map_err(|_| ServiceError::Internal("draft_unreadable"))?
            .headers;
        if headers.in_reply_to != threading.in_reply_to.iter().cloned().collect::<Vec<_>>()
            || headers.references != threading.references
        {
            return Err(ServiceError::DraftConflict);
        }
        Ok(composed(&record, &[]))
    }

    /// The threading headers (P12.18) and the attachment parts (P12.19) of a save, read transiently from the
    /// provider after the transaction: the original's whole message when a kept part comes from it (else only its
    /// header block), and the parts named by `refs` from it and from `current` (the draft's current copy).
    async fn threading_and_parts(
        config: &DraftsConfig,
        original: Option<&ProviderRef>,
        current: Option<&[u8]>,
        refs: &[AttachmentRef],
    ) -> Result<(Threading, Vec<DraftPart>), ServiceError> {
        let needs_original = refs.iter().any(|r| r.source == AttachmentSource::Original);
        let (threading, original_raw) = match original {
            Some(o) if needs_original => match config.port.original_raw(o).await {
                Ok(raw) => (Threading::of_original(&raw), Some(raw)),
                // The original is gone at the provider: its parts cannot be kept.
                Err(SendError::Provider(e))
                    if e.kind() == domain::error::ProviderErrorKind::NotFound =>
                {
                    return Err(ServiceError::BadRequest("unknown attachment part"));
                }
                Err(e) => return Err(send_error(e)),
            },
            other => (Self::threading(config, other).await?, None),
        };
        let mut parts = Vec::with_capacity(refs.len());
        for r in refs {
            let raw = match r.source {
                AttachmentSource::Original => original_raw.as_deref(),
                AttachmentSource::Draft => current,
            }
            .ok_or(ServiceError::BadRequest("unknown attachment part"))?;
            parts.push(copy_part(raw, &r.part_id)?);
        }
        Ok((threading, parts))
    }

    /// The draft's current provider copy, read for an edit made from `base_revision` (P12.19): a stale revision is
    /// `conflict` and a draft held by a send `conflict` (busy), both checked in the store before the provider is
    /// read; a copy that moved meanwhile is `conflict` too.
    pub(crate) async fn current_copy(
        config: &DraftsConfig,
        reference: &AccountRef,
        draft: DraftId,
        base_revision: i64,
    ) -> Result<Vec<u8>, ServiceError> {
        let (record, held) = config
            .port
            .draft(reference, draft)
            .await
            .map_err(send_error)?
            .ok_or(ServiceError::NotFound)?;
        if record.revision != base_revision {
            return Err(ServiceError::DraftConflict);
        }
        if held {
            return Err(ServiceError::DraftBusy);
        }
        let (record, raw) = config
            .port
            .fetch(reference, draft)
            .await
            .map_err(send_error)?
            .ok_or(ServiceError::NotFound)?;
        if record.revision != base_revision {
            return Err(ServiceError::DraftConflict);
        }
        Ok(raw)
    }

    /// `GET /v1/drafts/{draft}`. `save_key` (P21.15): the Idempotency-Key of an update whose answer the caller lost.
    /// When that request of the same member made the current revision, the answer names the copy's attachment parts;
    /// otherwise (another editor's save, a later write) it has none. Nothing is written.
    pub async fn get_draft(
        &self,
        caller: &Caller,
        draft: DraftId,
        save_key: Option<&str>,
    ) -> Result<DraftView, ServiceError> {
        if let Some(key) = save_key {
            validate_key(key)?;
        }
        let config = self.drafts_config()?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        let account = Self::draft_account(&mut auth, draft)
            .await?
            .ok_or(ServiceError::NotFound)?;
        Self::require_scopes(&mut auth, account, DRAFT_SCOPES, ServiceError::NotFound).await?;
        self.charge(&auth, Some(account))?;
        let reference = AccountRef::new(auth.context.organization, account);
        let membership = auth.context.membership;
        drop(auth);
        let (record, held) = config
            .port
            .draft(&reference, draft)
            .await
            .map_err(send_error)?
            .ok_or(ServiceError::NotFound)?;
        let Some(key) = save_key.filter(|_| !held) else {
            return Ok(view(&record, held));
        };
        let mark = save_digest(membership, key, draft, record.revision.saturating_sub(1));
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        let own: Option<bool> = sqlx::query_scalar(
            "SELECT upload_digest = $2 AND upload_revision = $3 FROM draft_upload_marks WHERE id = $1::uuid",
        )
        .bind(draft.to_string())
        .bind(mark.as_slice())
        .bind(record.revision)
        .fetch_optional(&mut *auth.tx)
        .await?
        .flatten();
        drop(auth);
        if own != Some(true) {
            return Ok(view(&record, held));
        }
        match Self::current_copy(&config, &reference, draft, record.revision).await {
            Ok(raw) => Ok(composed(&record, &all_parts(&raw, true)?)),
            // It moved, or a send took it, while the copy was read: what it is now.
            Err(ServiceError::DraftConflict | ServiceError::DraftBusy) => {
                let (record, held) = config
                    .port
                    .draft(&reference, draft)
                    .await
                    .map_err(send_error)?
                    .ok_or(ServiceError::NotFound)?;
                Ok(view(&record, held))
            }
            Err(e) => Err(e),
        }
    }

    /// `PATCH /v1/drafts/{draft}`: the edit made from `base_revision` (composed anew: `original` as in
    /// [`Service::create_draft`]), keeping exactly the attachment parts `attachments` (P12.19; `None` keeps every
    /// attachment part of the current copy).
    #[allow(clippy::too_many_arguments)]
    pub async fn update_draft(
        &self,
        caller: &Caller,
        key: &str,
        draft: DraftId,
        base_revision: i64,
        content: &DraftContent,
        original: Option<MessageId>,
        attachments: Option<&[AttachmentRef]>,
    ) -> Result<DraftView, ServiceError> {
        // P12.24: an agent (REST or MCP) names no blind recipients (I-08); its edit keeps the Bcc of the current
        // copy at `base_revision` exactly, so the member's blind recipients are never dropped (or added).
        let keep_bcc = crate::agents::current_agent().is_some();
        if keep_bcc && !content.bcc.is_empty() {
            return Err(ServiceError::BadRequest(
                "an agent cannot add blind recipients",
            ));
        }
        validate_key(key)?;
        content.validate()?;
        if base_revision < 1 {
            return Err(ServiceError::BadRequest("base_revision must be at least 1"));
        }
        if let Some(refs) = attachments {
            check_refs(refs, true, original.is_some())?;
        }
        let config = self.drafts_config()?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let account = Self::draft_account(&mut auth, draft)
            .await?
            .ok_or(ServiceError::NotFound)?;
        Self::require_scopes(&mut auth, account, DRAFT_SCOPES, ServiceError::NotFound).await?;
        let original = match original {
            Some(m) => Some(Self::original_ref(&mut auth, m).await?),
            None => None,
        };
        self.charge(&auth, Some(account))?;
        let plan = self
            .sender_plan(&mut auth, account, content.from.as_deref())
            .await?;
        let reference = AccountRef::new(auth.context.organization, account);
        let mark = save_digest(auth.context.membership, key, draft, base_revision);
        drop(auth);
        let from = crate::aliases::finish_sender(&config, &reference, plan).await?;
        let turn = config.turns.take(draft).await;
        let current_needed = keep_bcc
            || attachments
                .is_none_or(|refs| refs.iter().any(|r| r.source == AttachmentSource::Draft));
        let current = if current_needed {
            Some(Self::current_copy(&config, &reference, draft, base_revision).await?)
        } else {
            None
        };
        let kept;
        let content = match current.as_deref() {
            Some(raw) if keep_bcc => {
                let (_, existing) = crate::approvals::read_draft(raw)?;
                kept = DraftContent {
                    bcc: existing.bcc,
                    ..content.clone()
                };
                kept.validate()?;
                &kept
            }
            _ => content,
        };
        let (threading, mut parts) = Self::threading_and_parts(
            &config,
            original.as_ref(),
            current.as_deref(),
            attachments.unwrap_or(&[]),
        )
        .await?;
        if attachments.is_none()
            && let Some(raw) = current.as_deref()
        {
            parts = all_parts(raw, false)?;
        }
        drop(current);
        let message = compose_from(&from, content, &threading, &parts)?;
        let record = Self::save_edit(
            &config,
            turn,
            reference,
            draft,
            base_revision,
            message,
            mark,
        )
        .await?;
        Ok(composed(&record, &parts))
    }

    /// `DELETE /v1/drafts/{draft}` (P21.05): the provider copy moves to Trash and the draft is gone. A human's action
    /// only (I-08): deleting mail is never an agent's. `Idempotency-Key`: format only, a repeat is `not_found`. A move
    /// the provider refuses for good is `bad_request` and changes nothing (P21.13).
    pub async fn delete_draft(
        &self,
        caller: &Caller,
        key: &str,
        draft: DraftId,
    ) -> Result<(), ServiceError> {
        if crate::agents::current_agent().is_some() {
            return Err(ServiceError::ScopeRequired);
        }
        validate_key(key)?;
        let config = self.drafts_config()?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let account = Self::draft_account(&mut auth, draft)
            .await?
            .ok_or(ServiceError::NotFound)?;
        Self::require_scopes(&mut auth, account, DRAFT_SCOPES, ServiceError::NotFound).await?;
        self.charge(&auth, Some(account))?;
        let reference = AccountRef::new(auth.context.organization, account);
        drop(auth);
        let _turn = config.turns.take(draft).await;
        config
            .port
            .delete(&reference, draft, OperationId::from_uuid(new_id()?))
            .await
            .map_err(delete_error)
    }

    /// `POST /v1/drafts/{draft}/attachments` (P12.19): the draft's current copy at `base_revision`, composed anew
    /// with `file` as its last attachment part, saved as the next revision. The text, recipients and every other
    /// header are taken from the current copy as they are; the bytes are dropped after the save (I-06).
    pub async fn add_draft_attachment(
        &self,
        caller: &Caller,
        key: &str,
        draft: DraftId,
        base_revision: i64,
        file: NewAttachment,
    ) -> Result<DraftView, ServiceError> {
        validate_key(key)?;
        if base_revision < 1 {
            return Err(ServiceError::BadRequest("base_revision must be at least 1"));
        }
        let file = file.into_part()?;
        let config = self.drafts_config()?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let account = Self::draft_account(&mut auth, draft)
            .await?
            .ok_or(ServiceError::NotFound)?;
        Self::require_scopes(&mut auth, account, DRAFT_SCOPES, ServiceError::NotFound).await?;
        self.charge(&auth, Some(account))?;
        let reference = AccountRef::new(auth.context.organization, account);
        let digest = upload_digest(auth.context.membership, key, draft, base_revision, &file);
        drop(auth);
        let turn = config.turns.take(draft).await;
        let current = match Self::current_copy(&config, &reference, draft, base_revision).await {
            Ok(current) => current,
            Err(ServiceError::DraftConflict) => {
                return self
                    .replayed_upload(caller, &config, &reference, draft, base_revision, &digest)
                    .await;
            }
            Err(e) => return Err(e),
        };
        let mut parts = all_parts(&current, true)?;
        if parts.len() >= crate::draft_parts::MAX_PARTS {
            return Err(ServiceError::BadRequest("at most 100 attachments"));
        }
        parts.push(file);
        let message = DraftMessage::new(with_parts(&current, &parts)?);
        drop(current);
        // P12.34: the mark says which request made the revision, so a retry whose first answer was lost is answered.
        let record = Self::save_edit(
            &config,
            turn,
            reference,
            draft,
            base_revision,
            message,
            digest,
        )
        .await?;
        Ok(composed(&record, &parts))
    }

    /// Saves the first copy of `draft` like [`Self::save_edit`] saves the next ones (P23.20): in a task of its own that keeps
    /// the draft's turn. The client asks again with the same draft ID when it got no answer; that request then finds the
    /// draft instead of writing a second copy, which no record would name.
    async fn save_first(
        config: &Arc<DraftsConfig>,
        reference: AccountRef,
        draft: DraftId,
        membership: MembershipId,
        message: DraftMessage,
    ) -> Result<DraftRecord, ServiceError> {
        let turn = config.turns.take(draft).await;
        let config = config.clone();
        tokio::spawn(async move {
            let _turn = turn;
            config
                .port
                .create(&reference, draft, membership, &message)
                .await
        })
        .await
        .map_err(|_| ServiceError::Internal("draft_save"))?
        .map_err(send_error)
    }

    /// Saves the next revision of `draft` with its `mark` in a task of its own: a caller whose connection drops cannot
    /// stop the save between the provider and the store, which would leave a second copy in Drafts (P21.15). The task
    /// keeps `turn` until the save is over, so a retry sent meanwhile finds its revision (P21.16).
    pub(crate) async fn save_edit(
        config: &Arc<DraftsConfig>,
        turn: DraftTurn,
        reference: AccountRef,
        draft: DraftId,
        base_revision: i64,
        message: DraftMessage,
        mark: [u8; 32],
    ) -> Result<DraftRecord, ServiceError> {
        let config = config.clone();
        tokio::spawn(async move {
            let _turn = turn;
            config
                .port
                .update(&reference, draft, base_revision, &message, &mark)
                .await
        })
        .await
        .map_err(|_| ServiceError::Internal("draft_save"))?
        .map_err(send_error)
    }

    /// P12.34: the retry of an upload whose answer was lost. When the draft's current revision is the one this same
    /// request (same member, key, draft, base revision and file) saved, the current copy's parts are the answer and
    /// nothing is written; anything else (another editor's save, a later write, another file under the key) stays
    /// `conflict`, and a draft a send holds stays `draft_busy`.
    async fn replayed_upload(
        &self,
        caller: &Caller,
        config: &DraftsConfig,
        reference: &AccountRef,
        draft: DraftId,
        base_revision: i64,
        digest: &[u8; 32],
    ) -> Result<DraftView, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        let own: Option<bool> = sqlx::query_scalar(
            "SELECT m.upload_digest = $2 AND m.upload_revision = $3 AND d.revision = $3
               FROM draft_upload_marks m JOIN provider_drafts d ON d.id = m.id WHERE m.id = $1::uuid",
        )
        .bind(draft.to_string())
        .bind(digest.as_slice())
        .bind(base_revision.saturating_add(1))
        .fetch_optional(&mut *auth.tx)
        .await?
        .flatten();
        drop(auth);
        if own != Some(true) {
            return Err(ServiceError::DraftConflict);
        }
        let raw =
            Self::current_copy(config, reference, draft, base_revision.saturating_add(1)).await?;
        let parts = all_parts(&raw, true)?;
        drop(raw);
        let (record, _) = config
            .port
            .draft(reference, draft)
            .await
            .map_err(send_error)?
            .ok_or(ServiceError::NotFound)?;
        if record.revision != base_revision.saturating_add(1) {
            return Err(ServiceError::DraftConflict);
        }
        Ok(composed(&record, &parts))
    }

    /// `POST /v1/drafts/{draft}/send` with `Idempotency-Key: key`: Send of `revision` after the undo window, or
    /// scheduled for `send_at` (Unix ms). `undo_window_seconds` (0–[`MAX_UNDO_WINDOW_SECONDS`]) replaces the engine's
    /// undo window for this send of a human (P20.06); a scheduled or an agent send refuses it.
    #[allow(clippy::too_many_arguments)]
    pub async fn send_draft(
        &self,
        caller: &Caller,
        key: &str,
        draft: DraftId,
        revision: i64,
        send_at: Option<i64>,
        undo_window_seconds: Option<i64>,
        approval: Option<domain::id::Uuid>,
    ) -> Result<Operation, ServiceError> {
        validate_key(key)?;
        if revision < 1 {
            return Err(ServiceError::BadRequest(
                "draft_revision must be at least 1",
            ));
        }
        // I-08 (P14.03): an agent sends only with a human-approved approval; a human sends without one.
        let agent = crate::agents::current_agent();
        match (&agent, approval) {
            (None, Some(_)) => {
                return Err(ServiceError::BadRequest(
                    "approval_id is only for agent sends",
                ));
            }
            (Some(_), None) => return Err(ServiceError::ScopeRequired),
            _ => {}
        }
        if let Some(window) = undo_window_seconds {
            if !(0..=MAX_UNDO_WINDOW_SECONDS).contains(&window) {
                return Err(ServiceError::BadRequest(
                    "undo_window_seconds must be between 0 and 30",
                ));
            }
            if send_at.is_some() || agent.is_some() {
                return Err(ServiceError::BadRequest(
                    "undo_window_seconds is only for an immediate first-party send",
                ));
            }
        }
        let config = self.drafts_config()?;
        // What an invisible draft answers: like the engine for a draft it does not hold.
        let hidden = || {
            if send_at.is_some() {
                ServiceError::WaitingForSync
            } else {
                ServiceError::NotFound
            }
        };
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let account = Self::draft_account(&mut auth, draft)
            .await?
            .ok_or_else(hidden)?;
        Self::require_scopes(&mut auth, account, SEND_SCOPES, hidden()).await?;
        self.charge(&auth, Some(account))?;
        // P15.08: every new send (agent sends included) passes the free-tier abuse controls. P15.09: a key already
        // recorded for this account is a replay (the port answers with the original operation, or `conflict` for
        // another payload) and never a new send, so it neither spends nor is refused by the sends/burst windows.
        let replay: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM operation_dedupe
                             WHERE mailbox_account_id = $1::uuid AND dedupe_key = $2)",
        )
        .bind(account.to_string())
        .bind(key)
        .fetch_one(&mut *auth.tx)
        .await?;
        if !replay {
            self.abuse_check(&mut auth, crate::abuse::AbuseAction::Send)
                .await?;
        }
        let organization = auth.context.organization;
        let membership = auth.context.membership;
        let mut operation = OperationId::from_uuid(new_id()?);
        let mut claimed = None;
        if let (Some(agent), Some(approval)) = (&agent, approval) {
            let fresh = operation;
            operation = Self::redeem_approval(
                &mut auth.tx,
                agent.grant,
                approval,
                account,
                draft,
                revision,
                key,
                operation,
            )
            .await?;
            auth.tx.commit().await?;
            if operation == fresh {
                claimed = Some(approval);
            }
        } else {
            drop(auth);
        }
        // E15 (P14.07): the approved payload is re-read right before the send is recorded; any change since the
        // decision (recipients included) releases the claim and is `conflict`.
        if let Some(approval) = claimed
            && let Err(e) = self.verify_claimed(organization, approval).await
        {
            self.release_approval(organization, approval, operation)
                .await?;
            return Err(e);
        }
        let send_at = send_at.map(Timestamp);
        let request = SendRequest {
            operation,
            draft,
            draft_revision: revision,
            idempotency_key: key.to_owned(),
            digest: send_digest(account, draft, revision, send_at),
            requested_by: membership,
            undo_window_ms: undo_window_seconds.map(|s| s * 1_000),
        };
        let reference = AccountRef::new(organization, account);
        let turn = config.turns.take(draft).await;
        let sent = config
            .port
            .send(&reference, &request, send_at, Timestamp(now_ms()))
            .await;
        drop(turn);
        let record = match sent {
            Ok(record) => record,
            Err(e) => {
                if let Some(approval) = claimed {
                    self.release_approval(organization, approval, operation)
                        .await?;
                }
                return Err(send_error(e));
            }
        };
        self.read_operation(organization, record.operation).await
    }

    /// `POST /v1/operations/{operation}/cancel`: cancels a send that has not started submitting.
    pub async fn cancel_send(
        &self,
        caller: &Caller,
        key: &str,
        operation: OperationId,
    ) -> Result<Operation, ServiceError> {
        validate_key(key)?;
        let config = self.drafts_config()?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let account: Option<String> = sqlx::query_scalar(
            "SELECT mailbox_account_id::text FROM operation_dedupe WHERE id = $1::uuid AND action = 'send'",
        )
        .bind(operation.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        let account: MailboxAccountId = account
            .ok_or(ServiceError::NotFound)?
            .parse()
            .map_err(|_| ServiceError::Internal("unreadable_id"))?;
        Self::require_scopes(&mut auth, account, SEND_SCOPES, ServiceError::NotFound).await?;
        self.charge(&auth, Some(account))?;
        let organization = auth.context.organization;
        drop(auth);
        config
            .port
            .cancel(&AccountRef::new(organization, account), operation)
            .await
            .map_err(send_error)?;
        self.read_operation(organization, operation).await
    }

    /// The operation as `GET /v1/operations/{id}` shows it, after the caller's checks already passed.
    async fn read_operation(
        &self,
        organization: domain::id::OrganizationId,
        operation: OperationId,
    ) -> Result<Operation, ServiceError> {
        let mut tx = tenancy::scoped(&self.pool, organization, None).await?;
        let (_, op) = load_operation(&mut tx, operation)
            .await?
            .ok_or(ServiceError::Internal("operation_vanished"))?;
        tx.rollback().await?;
        Ok(op)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn content(to: &[&str], subject: &str, body: &str) -> DraftContent {
        DraftContent {
            to: to.iter().map(|s| (*s).to_owned()).collect(),
            cc: Vec::new(),
            bcc: Vec::new(),
            subject: subject.to_owned(),
            body_text: body.to_owned(),
            rich: None,
            from: None,
        }
    }

    #[test]
    fn addresses_are_bare_mailboxes() {
        for ok in [
            "a@example.test",
            "şule@örnek.com.tr",
            "東京@例え.jp",
            "a.b+c@x.y.z",
        ] {
            assert!(is_address(ok), "{ok}");
        }
        for bad in [
            "",
            "a",
            "a@b",
            "@example.test",
            "a@",
            "a@.test",
            "a@example..test",
            "A <a@example.test>",
            "a@example.test\r\nBcc: x@evil.test",
            "a,b@example.test",
            "a@b@example.test",
            "a b@example.test",
            "\"a\"@example.test",
        ] {
            assert!(!is_address(bad), "{bad:?}");
        }
        assert!(!is_address(&format!("{}@example.test", "a".repeat(320))));
    }

    #[test]
    fn content_limits() {
        assert!(
            content(&[], "", "").validate().is_ok(),
            "a draft may have no recipient"
        );
        assert!(
            content(&["a@x.test", "A@X.test"], "", "")
                .validate()
                .is_err(),
            "duplicate"
        );
        let many: Vec<String> = (0..101).map(|i| format!("u{i}@x.test")).collect();
        let refs: Vec<&str> = many.iter().map(String::as_str).collect();
        assert!(content(&refs, "", "").validate().is_err(), "101 recipients");
        assert!(
            content(&refs[..100], "", "").validate().is_ok(),
            "100 recipients"
        );
        let mut c = content(&["a@x.test"], "s", "");
        c.cc = vec!["a@x.test".to_owned()];
        assert!(c.validate().is_err(), "to and cc overlap");
        // P12.01: Bcc addresses are checked like the others and count toward the limit.
        let mut c = content(&["a@x.test"], "s", "");
        c.bcc = vec!["b@x.test".to_owned()];
        assert!(c.validate().is_ok(), "a blind recipient");
        c.bcc = vec!["A@x.TEST".to_owned()];
        assert!(c.validate().is_err(), "to and bcc overlap");
        c.bcc = vec!["b@x.test\r\nX-Evil: 1".to_owned()];
        assert!(c.validate().is_err(), "bcc must be a bare address");
        let mut c = content(&refs[..99], "", "");
        c.bcc = vec!["z@x.test".to_owned()];
        assert!(c.validate().is_ok(), "99 + 1 bcc");
        c.bcc.push("y@x.test".to_owned());
        assert!(c.validate().is_err(), "99 + 2 bcc = 101 recipients");
        assert!(
            content(&[], "", &"x".repeat(MAX_CONTENT_BYTES))
                .validate()
                .is_ok()
        );
        assert!(
            content(&[], "s", &"x".repeat(MAX_CONTENT_BYTES))
                .validate()
                .is_err()
        );
    }

    #[test]
    fn compose_writes_a_safe_plain_text_message() {
        let c = DraftContent {
            to: vec!["b@example.test".into(), "ç@örnek.tr".into()],
            cc: vec!["c@example.test".into()],
            bcc: Vec::new(),
            subject: "Toplantı\r\nBcc: evil@x.test".into(),
            body_text: "Merhaba,\nyarın görüşelim.\n".into(),
            rich: None,
            from: None,
        };
        // 2026-12-12T08:30:15.250Z, a Saturday.
        let raw = compose("a@example.test", &c, 1_797_064_215_250, "m1@example.test");
        let text = String::from_utf8(raw.clone()).unwrap();
        let (head, body) = text.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("From: a@example.test\r\n"));
        assert!(head.contains("To: b@example.test,\r\n ç@örnek.tr\r\n"));
        assert!(head.contains("Cc: c@example.test\r\n"));
        assert!(head.contains("Date: Sat, 12 Dec 2026 08:30:15 +0000\r\n"));
        assert!(head.contains("Message-ID: <m1@example.test>\r\n"));
        assert!(head.contains("Content-Type: text/plain; charset=utf-8\r\n"));
        // No header line starts with Bcc: the injected break became a space inside an encoded word.
        assert!(
            !head
                .lines()
                .any(|l| l.to_ascii_lowercase().starts_with("bcc"))
        );
        let parsed = mime_subject(&raw);
        assert_eq!(parsed, "Toplantı  Bcc: evil@x.test");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(body.replace("\r\n", ""))
            .unwrap();
        assert_eq!(decoded, "Merhaba,\r\nyarın görüşelim.\r\n".as_bytes());
        assert!(text.lines().all(|l| l.len() <= 998));
    }

    /// A message from `name` at `address`, and its `From` as a mail reader sees it.
    fn from_named(address: &str, name: Option<&str>) -> (String, mime::Mailbox) {
        let sender = Sender {
            address: address.into(),
            name: name.map(str::to_owned),
        };
        let c = content(&["b@example.test"], "s", "x");
        let raw = compose_with_parts(&sender, &c, 0, "m@x.test", &Threading::default(), &[], "");
        let parsed = mime::parse(&raw, &mime::Limits::default()).unwrap();
        assert_eq!(parsed.headers.from.len(), 1, "one sender");
        assert_eq!(parsed.headers.to.len(), 1, "no other header was opened");
        assert!(parsed.headers.bcc.is_empty(), "no other header was opened");
        let from = parsed.headers.from[0].clone();
        (String::from_utf8(raw).unwrap(), from)
    }

    #[test]
    fn the_sender_name_is_written_so_that_every_reader_reads_it_back() {
        let long = "Çok Uzun Bir Şirket Adı ".repeat(10);
        for name in [
            "Ayşe Yılmaz",
            "Doe, \"J\"",
            "Back\\slash (Sales) <x@y.test>",
            "=?UTF-8?B?eA==?=",
            "東京 📮",
            long.trim(),
        ] {
            let (raw, from) = from_named("ayse@example.test", Some(name));
            assert_eq!(from.name.as_deref(), Some(name), "{raw}");
            assert_eq!(from.address.as_deref(), Some("ayse@example.test"), "{raw}");
            assert!(raw.lines().all(|l| l.len() <= 998));
        }
        let (raw, _) = from_named("a@example.test", Some("Ayşe Yılmaz"));
        assert!(raw.starts_with("From: =?UTF-8?B?"), "{raw}");
        let (raw, _) = from_named("a@example.test", Some("Doe, \"J\""));
        assert!(
            raw.starts_with("From: \"Doe, \\\"J\\\"\" <a@example.test>\r\n"),
            "{raw}"
        );
        // No name: the bare address, as before.
        for none in [None, Some(""), Some("  ")] {
            let (raw, _) = from_named("a@example.test", none);
            assert!(raw.starts_with("From: a@example.test\r\n"), "{raw}");
        }
        // A provider's identity name is not checked by us: it cannot open a header either.
        for bad in ["Evil\r\nBcc: x@evil.test", "Kötü\r\nBcc: x@evil.test"] {
            let (raw, from) = from_named("a@example.test", Some(bad));
            assert!(!raw.contains("\nBcc:"), "{raw}");
            assert_eq!(from.address.as_deref(), Some("a@example.test"));
        }
    }

    #[test]
    fn a_sender_name_is_refused_when_it_could_open_a_header_or_is_too_long() {
        assert_eq!(
            parse_sender_name("  Ayşe Yılmaz ").unwrap().as_deref(),
            Some("Ayşe Yılmaz")
        );
        assert_eq!(parse_sender_name("   ").unwrap(), None);
        assert!(parse_sender_name(&"ş".repeat(256)).is_ok(), "characters");
        for bad in [
            "Ayşe\r\nBcc: x@evil.test",
            "a\nb",
            "a\rb",
            "a\0b",
            "a\tb",
            "a\u{7f}b",
            "a\u{85}b",
            "a\u{2028}b",
            &"a".repeat(257),
        ] {
            assert!(parse_sender_name(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn the_message_id_domain_is_the_domain_of_the_address_with_and_without_a_name() {
        for name in [None, Some("Ayşe Yılmaz"), Some("me@elsewhere.test")] {
            let sender = Sender {
                address: "a@example.test".into(),
                name: name.map(str::to_owned),
            };
            let c = content(&["b@example.test"], "s", "x");
            let m = compose_from(&sender, &c, &Threading::default(), &[]).expect("compose");
            let raw = String::from_utf8_lossy(m.raw()).into_owned();
            let id = raw
                .lines()
                .find_map(|l| l.strip_prefix("Message-ID: <"))
                .expect("id");
            assert!(id.ends_with("@example.test>"), "{name:?}: {id}");
        }
    }

    #[test]
    fn compose_keeps_blind_recipients_in_the_draft_and_the_envelope_reads_them() {
        let c = DraftContent {
            to: vec!["b@example.test".into()],
            cc: Vec::new(),
            bcc: vec!["gizli@örnek.tr".into(), "d@example.test".into()],
            subject: "s".into(),
            body_text: "x".into(),
            rich: None,
            from: None,
        };
        let raw = compose("a@example.test", &c, 0, "m2@example.test");
        let text = String::from_utf8(raw.clone()).unwrap();
        let head = text.split_once("\r\n\r\n").unwrap().0;
        assert!(head.contains("Bcc: gizli@örnek.tr,\r\n d@example.test\r\n"));
        assert!(!head.contains("Cc: "), "no empty Cc field");
        let parsed = mime::parse(&raw, &mime::Limits::default()).unwrap();
        let bcc: Vec<String> = parsed
            .headers
            .bcc
            .iter()
            .filter_map(|m| m.address.clone())
            .collect();
        assert_eq!(bcc, ["gizli@örnek.tr", "d@example.test"]);
        assert!(
            content(&["b@example.test"], "s", "x").bcc.is_empty()
                && !String::from_utf8(compose(
                    "a@example.test",
                    &content(&["b@example.test"], "s", "x"),
                    0,
                    "m3@example.test"
                ))
                .unwrap()
                .contains("Bcc:"),
            "no Bcc field without blind recipients"
        );
    }

    fn mime_subject(raw: &[u8]) -> String {
        let text = std::str::from_utf8(raw).unwrap();
        let head = text.split_once("\r\n\r\n").unwrap().0.replace("\r\n ", " ");
        let line = head
            .lines()
            .find_map(|l| l.strip_prefix("Subject: "))
            .unwrap()
            .to_owned();
        line.split(' ')
            .map(|w| {
                let inner = w
                    .strip_prefix("=?UTF-8?B?")
                    .and_then(|w| w.strip_suffix("?="));
                match inner {
                    Some(b) => String::from_utf8(
                        base64::engine::general_purpose::STANDARD.decode(b).unwrap(),
                    )
                    .unwrap(),
                    None => w.to_owned(),
                }
            })
            .collect()
    }

    #[test]
    fn long_and_ascii_subjects() {
        let raw = compose(
            "a@x.test",
            &content(&[], "Plain subject", ""),
            0,
            "m@x.test",
        );
        assert!(
            String::from_utf8(raw)
                .unwrap()
                .contains("Subject: Plain subject\r\n")
        );
        let long = "ğ".repeat(5000);
        let raw = compose("a@x.test", &content(&[], &long, ""), 0, "m@x.test");
        assert_eq!(mime_subject(&raw), long);
        assert!(
            std::str::from_utf8(&raw)
                .unwrap()
                .lines()
                .all(|l| l.len() <= 998)
        );
    }

    #[test]
    fn dates() {
        assert_eq!(rfc5322_date(0), "Thu, 1 Jan 1970 00:00:00 +0000");
        assert_eq!(
            rfc5322_date(1_835_481_599_999),
            "Tue, 29 Feb 2028 23:59:59 +0000"
        );
        assert_eq!(
            parse_rfc3339_ms("2026-12-12T08:30:15.250Z"),
            Some(1_797_064_215_250)
        );
        assert_eq!(
            parse_rfc3339_ms("2026-12-12T11:30:15.25+03:00"),
            Some(1_797_064_215_250)
        );
        assert_eq!(
            parse_rfc3339_ms("2026-12-12T08:30:15Z"),
            Some(1_797_064_215_000)
        );
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339_ms("2028-02-29T23:59:59.999Z"),
            Some(1_835_481_599_999)
        );
        for bad in [
            "",
            "2026-12-12",
            "2026-12-12T08:30:15",
            "2026-02-30T00:00:00Z",
            "2027-02-29T00:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-12-12T24:00:00Z",
            "2026-12-12T08:30:15.Z",
            "2026-12-12T08:30:15+3:00",
            "2026-12-12T08:30:15+03:60",
            "２026-12-12T08:30:15Z",
            "0000-01-01T00:00:00Z",
        ] {
            assert_eq!(parse_rfc3339_ms(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn digest_binds_draft_revision_and_time() {
        let a: MailboxAccountId = "01900000-0000-7000-8000-00000001a001".parse().unwrap();
        let d: DraftId = "01900000-0000-7000-8000-0000000d0001".parse().unwrap();
        let e: DraftId = "01900000-0000-7000-8000-0000000d0002".parse().unwrap();
        let base = send_digest(a, d, 1, None);
        assert_eq!(base, send_digest(a, d, 1, None));
        assert_ne!(base, send_digest(a, e, 1, None));
        assert_ne!(base, send_digest(a, d, 2, None));
        assert_ne!(base, send_digest(a, d, 1, Some(Timestamp(0))));
        assert_ne!(
            send_digest(a, d, 1, Some(Timestamp(1))),
            send_digest(a, d, 1, Some(Timestamp(2)))
        );
    }

    /// P14.20: a reply draft's own threading headers are kept by a rewrite; a draft without them, or with unsafe
    /// ids, gives none.
    #[test]
    fn threading_of_a_draft_keeps_its_own_headers() {
        let t = Threading::of_draft(
            b"Message-ID: <d@x.test>\r\nIn-Reply-To: <p@x.test>\r\nReferences: <r@x.test> <p@x.test> <p@x.test>\r\n\r\nmerhaba",
        );
        assert_eq!(t.in_reply_to.as_deref(), Some("p@x.test"));
        assert_eq!(t.references, ["r@x.test", "p@x.test"]);
        assert_eq!(
            Threading::of_draft(b"Message-ID: <d@x.test>\r\n\r\nyeni"),
            Threading::default()
        );
        assert_eq!(Threading::of_draft(b"\x00\x01"), Threading::default());
    }

    /// P12.18: RFC 5322 §3.6.4 threading of a reply, from the original's header block.
    #[test]
    fn threading_follows_the_original() {
        // References present: they come first, then the original's own id; duplicates once.
        let t = Threading::of_original(
            b"Message-ID: <c@x.test>\r\nIn-Reply-To: <b@x.test>\r\nReferences: <a@x.test> <b@x.test> <a@x.test>\r\n\r\n",
        );
        assert_eq!(t.in_reply_to.as_deref(), Some("c@x.test"));
        assert_eq!(t.references, ["a@x.test", "b@x.test", "c@x.test"]);
        // No References, one In-Reply-To: that parent, then the id.
        let t =
            Threading::of_original(b"Message-ID: <c@x.test>\r\nIn-Reply-To: <b@x.test>\r\n\r\n");
        assert_eq!(t.references, ["b@x.test", "c@x.test"]);
        // Several In-Reply-To ids and no References: only the original's id (the parent is ambiguous).
        let t = Threading::of_original(
            b"Message-ID: <c@x.test>\r\nIn-Reply-To: <a@x.test> <b@x.test>\r\n\r\n",
        );
        assert_eq!(t.references, ["c@x.test"]);
        // A first message: only its own id.
        let t = Threading::of_original(
            b"Message-ID: <\xc3\xbc@\xc3\xb6rnek.test>\r\nSubject: s\r\n\r\nbody\r\n",
        );
        assert_eq!(t.in_reply_to.as_deref(), Some("ü@örnek.test"));
        assert_eq!(t.references, ["ü@örnek.test"]);
        // No Message-ID (or an empty header block, or garbage): no threading headers at all.
        for raw in [
            &b"References: <a@x.test>\r\nIn-Reply-To: <a@x.test>\r\n\r\n"[..],
            b"",
            b"\x00\xff\xfe not a message",
            b"Message-ID: <>\r\n\r\n",
        ] {
            assert_eq!(Threading::of_original(raw), Threading::default(), "{raw:?}");
        }
        // A long chain keeps the root and the most recent ids.
        let refs: Vec<String> = (0..40).map(|i| format!("<r{i}@x.test>")).collect();
        let raw = format!(
            "Message-ID: <own@x.test>\r\nReferences: {}\r\n\r\n",
            refs.join(" ")
        );
        let t = Threading::of_original(raw.as_bytes());
        assert_eq!(t.references.len(), MAX_REFERENCES);
        assert_eq!(t.references[0], "r0@x.test");
        assert_eq!(t.references[MAX_REFERENCES - 2], "r39@x.test");
        assert_eq!(t.references[MAX_REFERENCES - 1], "own@x.test");
        // An id too long for a header line is dropped, never cut.
        let long = "a".repeat(950);
        let raw =
            format!("Message-ID: <own@x.test>\r\nReferences: <{long}@x.test> <b@x.test>\r\n\r\n");
        assert_eq!(
            Threading::of_original(raw.as_bytes()).references,
            ["b@x.test", "own@x.test"]
        );
    }

    #[test]
    fn compose_writes_threading_headers_that_cannot_inject() {
        let c = content(&["b@example.test"], "Re: s", "x");
        let t = Threading {
            in_reply_to: Some("p@x.test".into()),
            references: vec!["r@x.test".into(), "p@x.test".into()],
        };
        let raw = String::from_utf8(compose_threaded(
            "a@example.test",
            &c,
            0,
            "m@example.test",
            &t,
        ))
        .unwrap();
        assert!(
            raw.contains("Message-ID: <m@example.test>\r\nIn-Reply-To: <p@x.test>\r\nReferences: <r@x.test>\r\n <p@x.test>\r\n"),
            "{raw}"
        );
        let parsed = mime::parse(raw.as_bytes(), &mime::Limits::default()).unwrap();
        assert_eq!(parsed.headers.in_reply_to, ["p@x.test"]);
        assert_eq!(parsed.headers.references, ["r@x.test", "p@x.test"]);
        // Values that could start another header are dropped, never written.
        let evil = Threading {
            in_reply_to: Some("p@x.test>\r\nBcc: <e@evil.test".into()),
            references: vec!["r@x.test\r\nX-Evil: 1".into(), "ok@x.test".into()],
        };
        let raw = String::from_utf8(compose_threaded(
            "a@example.test",
            &c,
            0,
            "m@example.test",
            &evil,
        ))
        .unwrap();
        assert!(!raw.contains("In-Reply-To"), "{raw}");
        assert!(!raw.contains("Evil") && !raw.contains("evil"), "{raw}");
        assert!(raw.contains("References: <ok@x.test>\r\n"), "{raw}");
        // Without an original: no threading headers.
        let raw = String::from_utf8(compose("a@example.test", &c, 0, "m@example.test")).unwrap();
        assert!(
            !raw.contains("In-Reply-To") && !raw.contains("References"),
            "{raw}"
        );
    }

    fn rich(html: &str, inline: Vec<InlinePart>) -> DraftContent {
        let mut c = content(&["b@example.test"], "Zengin", "Merhaba\nşimdi");
        c.rich = Some(RichBody {
            html: html.to_owned(),
            inline,
        });
        c
    }

    fn png() -> InlinePart {
        InlinePart::from_base64(
            "pasted-1@towhom.invalid",
            "image/PNG",
            &base64::engine::general_purpose::STANDARD.encode(b"\x89PNG\r\n\x1a\nresim"),
        )
        .expect("inline part")
    }

    #[test]
    fn inline_parts_are_checked() {
        assert_eq!(png().content_type, "image/png");
        assert_eq!(png().bytes, b"\x89PNG\r\n\x1a\nresim");
        let data = base64::engine::general_purpose::STANDARD.encode(b"x");
        for (cid, ty, d) in [
            ("", "image/png", data.as_str()),
            ("a b@x", "image/png", data.as_str()),
            ("a>\r\nBcc: e@x.test", "image/png", data.as_str()),
            ("a\"b", "image/png", data.as_str()),
            ("ok@x", "image/svg+xml", data.as_str()),
            ("ok@x", "text/html", data.as_str()),
            ("ok@x", "image/png", "not base64!"),
            ("ok@x", "image/png", ""),
        ] {
            assert!(
                InlinePart::from_base64(cid, ty, d).is_err(),
                "{cid:?} {ty} {d}"
            );
        }
        let big = base64::engine::general_purpose::STANDARD.encode(vec![1u8; MAX_INLINE_BYTES + 1]);
        assert!(InlinePart::from_base64("a@x", "image/png", &big).is_err());
        let max = base64::engine::general_purpose::STANDARD.encode(vec![1u8; MAX_INLINE_BYTES]);
        assert!(InlinePart::from_base64("a@x", "image/png", &max).is_ok());
        assert!(
            InlinePart::from_base64(&"c".repeat(251), "image/png", &data).is_err(),
            "content id too long"
        );
        // Duplicates and too many inline images are refused; the HTML counts toward the 1 MiB.
        assert!(rich("<p>x</p>", vec![png(), png()]).validate().is_err());
        let many: Vec<InlinePart> = (0..=MAX_INLINE_PARTS)
            .map(|i| InlinePart {
                content_id: format!("i{i}@x"),
                ..png()
            })
            .collect();
        assert!(
            rich("<p>x</p>", many[..MAX_INLINE_PARTS].to_vec())
                .validate()
                .is_ok()
        );
        assert!(rich("<p>x</p>", many).validate().is_err());
        let mut c = rich(&"x".repeat(MAX_CONTENT_BYTES), Vec::new());
        c.body_text = String::new();
        c.subject = String::new();
        assert!(c.validate().is_ok());
        c.body_text = "y".into();
        assert!(c.validate().is_err(), "text plus HTML over 1 MiB");
        let dbg = format!("{:?}", rich("<p>Canary-Html</p>", vec![png()]));
        assert!(
            !dbg.contains("Canary") && !dbg.contains("pasted-1"),
            "{dbg}"
        );
    }

    #[test]
    fn a_rich_draft_is_multipart_alternative_with_its_inline_images() {
        let html = "<p dir=\"auto\">Merhaba <strong>dünya</strong></p><p dir=\"auto\"><img src=\"cid:pasted-1@towhom.invalid\"></p>";
        let raw = compose_with_parts(
            &Sender::bare("a@example.test"),
            &rich(html, vec![png()]),
            0,
            "m@example.test",
            &Threading::default(),
            &[],
            "towhom-part-1",
        );
        let text = String::from_utf8(raw.clone()).unwrap();
        let (head, _) = text.split_once("\r\n\r\n").unwrap();
        assert!(
            head.contains("Content-Type: multipart/alternative; boundary=\"alt-towhom-part-1\""),
            "{head}"
        );
        let parsed = mime::parse(&raw, &mime::Limits::default()).expect("parse");
        let kinds: Vec<(mime::TextKind, String)> = parsed
            .body
            .iter()
            .map(|p| (p.kind, p.text.clone()))
            .collect();
        assert_eq!(kinds.len(), 2, "{kinds:?}");
        assert_eq!(kinds[0].0, mime::TextKind::Plain);
        assert_eq!(kinds[0].1.replace("\r\n", "\n"), "Merhaba\nşimdi");
        assert_eq!(kinds[1].0, mime::TextKind::Html);
        assert!(
            kinds[1].1.contains("<strong>dünya</strong>"),
            "{}",
            kinds[1].1
        );
        assert_eq!(parsed.attachments.len(), 1);
        let img = &parsed.attachments[0];
        assert_eq!(img.mime_type, "image/png");
        assert_eq!(img.disposition, mime::Disposition::Inline);
        assert_eq!(img.content_id.as_deref(), Some("pasted-1@towhom.invalid"));
        let bytes = mime::part_content(&raw, &img.part_id, &mime::Limits::default(), u64::MAX)
            .expect("part")
            .bytes;
        assert_eq!(bytes, b"\x89PNG\r\n\x1a\nresim");
        // The approval reader still sees the plain-text alternative only.
        let (_, read) = crate::approvals::read_draft(&raw).expect("read");
        assert_eq!(read.body_text.replace("\r\n", "\n"), "Merhaba\nşimdi");

        // Without inline images there is no multipart/related.
        let raw = compose_with_parts(
            &Sender::bare("a@example.test"),
            &rich("<p>x</p>", Vec::new()),
            0,
            "m@example.test",
            &Threading::default(),
            &[],
            "b",
        );
        let text = String::from_utf8(raw).unwrap();
        assert!(!text.contains("multipart/related"));
        assert!(text.contains("Content-Type: text/html; charset=utf-8"));
    }

    #[test]
    fn a_rich_draft_with_attachments_keeps_its_body_whole() {
        let file = DraftPart {
            filename: "rapor.pdf".to_owned(),
            content_type: "application/pdf".to_owned(),
            bytes: b"%PDF-1".to_vec(),
        };
        let html = "<p>Ek <em>burada</em></p><img src=\"cid:pasted-1@towhom.invalid\">";
        let raw = compose_with_parts(
            &Sender::bare("a@example.test"),
            &rich(html, vec![png()]),
            0,
            "m@example.test",
            &Threading::default(),
            std::slice::from_ref(&file),
            "towhom-part-2",
        );
        let parsed = mime::parse(&raw, &mime::Limits::default()).expect("parse");
        assert_eq!(parsed.body.len(), 2);
        let att: Vec<_> = parsed
            .attachments
            .iter()
            .filter(|a| a.disposition == mime::Disposition::Attachment)
            .collect();
        assert_eq!(att.len(), 1);
        assert_eq!(
            att[0].part_id, "2",
            "the attachment follows the body part 1"
        );
        // An upload (with_parts) recomposes the copy: the whole alternative body stays, HTML and image included.
        let again = with_parts(&raw, std::slice::from_ref(&file)).expect("with parts");
        let parsed = mime::parse(&again, &mime::Limits::default()).expect("parse");
        assert_eq!(parsed.body.len(), 2);
        assert!(parsed.body[1].text.contains("<em>burada</em>"));
        assert!(
            parsed
                .attachments
                .iter()
                .any(|a| a.content_id.as_deref() == Some("pasted-1@towhom.invalid"))
        );
        // A rich copy without attachments, uploaded to: the alternative is part 1 as a whole (not only its text).
        let plain_rich = compose_with_parts(
            &Sender::bare("a@example.test"),
            &rich(html, vec![png()]),
            0,
            "m@example.test",
            &Threading::default(),
            &[],
            "towhom-part-3",
        );
        let up = with_parts(&plain_rich, std::slice::from_ref(&file)).expect("with parts");
        let parsed = mime::parse(&up, &mime::Limits::default()).expect("parse");
        assert_eq!(parsed.body.len(), 2, "HTML kept after an upload");
        assert!(parsed.body[1].text.contains("<em>burada</em>"));
        assert_eq!(
            parsed
                .attachments
                .iter()
                .filter(|a| a.disposition == mime::Disposition::Attachment)
                .count(),
            1
        );
    }
}
