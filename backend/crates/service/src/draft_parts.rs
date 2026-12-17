// SPDX-License-Identifier: AGPL-3.0-only
//! Attachment parts of a composed draft (P12.19; UX-04, blueprint §8.5, I-06; `.claude/rules/sync-send.md`).
//!
//! A draft's attachments live only in its provider copy. Every save composes the copy anew, so the parts a draft
//! keeps are copied, transiently, from the messages they come from:
//!
//! * [`AttachmentSource::Draft`]: a part of the draft's current provider copy (an edit, or a new file added to it);
//! * [`AttachmentSource::Original`]: a part of the original a forward names (the user chose to keep it);
//! * a new file streamed in by `addDraftAttachment` ([`NewAttachment`]).
//!
//! The bytes are read with [`mime::part_content`] (the same section numbers the reader and the attachment stream
//! use), written base64-encoded into a `multipart/mixed` copy ([`DraftPart`], [`crate::drafts::compose_with_parts`])
//! and dropped; no part, file name or byte is written to a database, queue, log or cache (I-06). `Debug` of every
//! type here shows only lengths and counts.

use std::fmt;

use base64::Engine as _;

use crate::ServiceError;

/// Most attachment parts of one draft.
pub const MAX_PARTS: usize = 100;
/// Largest file one upload carries (decoded bytes; an engineering default, not an entitlement: the provider's
/// own limit can be lower and its refusal is `provider_unavailable`).
pub const MAX_FILE_BYTES: usize = 25 * 1024 * 1024;
/// Largest composed draft (encoded bytes, headers included; engineering default below the 64 MiB stream limit,
/// so the copy can still be read back for the approval preview and for the next edit).
pub const MAX_DRAFT_BYTES: usize = 48 * 1024 * 1024;
/// Longest declared media type kept.
const MAX_TYPE_CHARS: usize = 255;

/// Where a kept part comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttachmentSource {
    /// The draft's current provider copy.
    Draft,
    /// The original a forward names (`original_message_id`).
    Original,
}

/// One part a composed draft keeps, by its section number in its source message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttachmentRef {
    /// The message it comes from.
    pub source: AttachmentSource,
    /// Its section number there (`2`, `2.1`, …).
    pub part_id: String,
}

impl AttachmentRef {
    /// A reference; `None` unless `part_id` is a section number.
    pub fn new(source: AttachmentSource, part_id: &str) -> Option<Self> {
        let ok = !part_id.is_empty()
            && part_id.len() <= 64
            && part_id
                .split('.')
                .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        ok.then(|| Self {
            source,
            part_id: part_id.to_owned(),
        })
    }
}

/// Checks a list of kept parts: at most [`MAX_PARTS`], no part twice, `Draft` only on an edit (`edit`), `Original`
/// only with an original (`original`).
pub fn check_refs(refs: &[AttachmentRef], edit: bool, original: bool) -> Result<(), ServiceError> {
    if refs.len() > MAX_PARTS {
        return Err(ServiceError::BadRequest("at most 100 attachments"));
    }
    for (i, r) in refs.iter().enumerate() {
        if refs[..i].contains(r) {
            return Err(ServiceError::BadRequest("attachments must be distinct"));
        }
        match r.source {
            AttachmentSource::Draft if !edit => {
                return Err(ServiceError::BadRequest(
                    "a new draft has no parts of its own to keep",
                ));
            }
            AttachmentSource::Original if !original => {
                return Err(ServiceError::BadRequest(
                    "original attachments need original_message_id",
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

/// A file streamed into a draft (`addDraftAttachment`). Transient.
#[derive(Clone, PartialEq, Eq)]
pub struct NewAttachment {
    /// The file name as the client sent it (percent-decoded; sanitized when composed).
    pub filename: String,
    /// The declared media type, if any.
    pub content_type: Option<String>,
    /// The file's bytes.
    pub bytes: Vec<u8>,
}

impl fmt::Debug for NewAttachment {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NewAttachment")
            .field("filename_len", &self.filename.len())
            .field("content_type", &self.content_type.is_some())
            .field("bytes", &self.bytes.len())
            .finish()
    }
}

/// One attachment part to write into a composed draft. Transient.
#[derive(Clone, PartialEq, Eq)]
pub struct DraftPart {
    /// Sanitized file name.
    pub filename: String,
    /// `type/subtype`, lower case.
    pub content_type: String,
    /// Decoded bytes.
    pub bytes: Vec<u8>,
}

impl fmt::Debug for DraftPart {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DraftPart")
            .field("filename_len", &self.filename.len())
            .field("content_type", &self.content_type)
            .field("bytes", &self.bytes.len())
            .finish()
    }
}

/// One attachment part of a composed copy, as the API describes it (never stored).
#[derive(Clone, PartialEq, Eq)]
pub struct AttachmentInfo {
    /// Section number in the composed copy.
    pub part_id: String,
    /// Sanitized file name.
    pub filename: String,
    /// `type/subtype`.
    pub content_type: String,
    /// Decoded size in bytes.
    pub size: u64,
}

impl fmt::Debug for AttachmentInfo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AttachmentInfo")
            .field("part_id", &self.part_id)
            .field("content_type", &self.content_type)
            .field("size", &self.size)
            .finish()
    }
}

fn token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || "!#$&-^_.+".contains(c)
}

/// The declared media type as written into the draft: `type/subtype` of RFC 2045 token characters in lower case,
/// anything else (absent, parameters, spaces, line breaks) `application/octet-stream`.
pub fn media_type(declared: Option<&str>) -> String {
    let fallback = "application/octet-stream".to_owned();
    let Some(t) = declared.map(str::trim) else {
        return fallback;
    };
    let Some((a, b)) = t.split_once('/') else {
        return fallback;
    };
    if t.len() > MAX_TYPE_CHARS
        || a.is_empty()
        || b.is_empty()
        || !a.chars().all(token_char)
        || !b.chars().all(token_char)
    {
        return fallback;
    }
    t.to_ascii_lowercase()
}

impl NewAttachment {
    /// The part to compose: the name sanitized (`attachment` when nothing usable is left), the type checked; an
    /// empty file is `bad_request`, one over [`MAX_FILE_BYTES`] `too_large`.
    pub fn into_part(self) -> Result<DraftPart, ServiceError> {
        if self.bytes.is_empty() {
            return Err(ServiceError::BadRequest("an attachment cannot be empty"));
        }
        if self.bytes.len() > MAX_FILE_BYTES {
            return Err(ServiceError::TooLarge);
        }
        Ok(DraftPart {
            filename: mime::sanitize_filename(&self.filename)
                .unwrap_or_else(|| "attachment".to_owned()),
            content_type: media_type(self.content_type.as_deref()),
            bytes: self.bytes,
        })
    }
}

/// MIME limits for reading a draft or an original back (the stream's message limit).
fn read_limits() -> mime::Limits {
    mime::Limits {
        max_message_bytes: 64 * 1024 * 1024,
        ..mime::Limits::default()
    }
}

/// The part `part_id` of `raw` (decoded), as a part to compose again. Unknown → `bad_request`, larger than
/// [`MAX_FILE_BYTES`] → `too_large`, an unreadable message → `provider_unavailable`.
pub fn copy_part(raw: &[u8], part_id: &str) -> Result<DraftPart, ServiceError> {
    match mime::part_content(raw, part_id, &read_limits(), MAX_FILE_BYTES as u64) {
        Ok(c) => Ok(DraftPart {
            filename: c
                .descriptor
                .filename
                .clone()
                .unwrap_or_else(|| "attachment".to_owned()),
            content_type: media_type(Some(&c.descriptor.mime_type)),
            bytes: c.bytes,
        }),
        Err(mime::PartError::NotFound) => Err(ServiceError::BadRequest("unknown attachment part")),
        Err(mime::PartError::TooLarge { .. })
        | Err(mime::PartError::Mime(mime::MimeError::TooLarge { .. })) => {
            Err(ServiceError::TooLarge)
        }
        Err(mime::PartError::Mime(_)) => Err(ServiceError::Unavailable),
    }
}

/// Every attachment part of a draft copy `raw`, in order: parts offered as downloads (`Content-Disposition:
/// attachment` or a named non-inline part) outside a forwarded message (a forwarded `message/rfc822` is kept whole).
/// What an edit that names no parts keeps. `beside_body`: leave out parts inside the first part of a multipart
/// copy (an upload keeps that body part whole, its own parts included).
pub fn all_parts(raw: &[u8], beside_body: bool) -> Result<Vec<DraftPart>, ServiceError> {
    let parsed = mime::parse(raw, &read_limits()).map_err(|_| ServiceError::Unavailable)?;
    let messages: Vec<String> = parsed
        .attachments
        .iter()
        .filter(|a| a.is_message)
        .map(|a| format!("{}.", a.part_id))
        .collect();
    parsed
        .attachments
        .iter()
        .filter(|a| a.disposition == mime::Disposition::Attachment)
        .filter(|a| !messages.iter().any(|m| a.part_id.starts_with(m.as_str())))
        .filter(|a| !beside_body || !a.part_id.starts_with("1."))
        .map(|a| copy_part(raw, &a.part_id))
        .collect()
}

/// The `Content-Type` and `Content-Disposition` header lines of one attachment part: `name` / `filename` quoted
/// when the sanitized name is plain printable ASCII, else RFC 2231 `filename*` (UTF-8, percent-encoded), so no
/// name can break out of the header.
pub(crate) fn part_headers(part: &DraftPart) -> String {
    let plain = part
        .filename
        .bytes()
        .all(|b| (0x20..0x7f).contains(&b) && b != b'"' && b != b'\\')
        && part.filename.len() <= 200;
    let (name, filename) = if plain {
        (
            format!("; name=\"{}\"", part.filename),
            format!("; filename=\"{}\"", part.filename),
        )
    } else {
        let encoded: String = part
            .filename
            .bytes()
            .map(|b| {
                if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                    (b as char).to_string()
                } else {
                    format!("%{b:02X}")
                }
            })
            .collect();
        (
            format!(";\r\n name*=utf-8''{encoded}"),
            format!(";\r\n filename*=utf-8''{encoded}"),
        )
    };
    format!(
        "Content-Type: {}{name}\r\nContent-Disposition: attachment{filename}\r\nContent-Transfer-Encoding: base64\r\n",
        part.content_type
    )
}

/// `bytes` base64-encoded in lines of 76 characters, each ended by CRLF.
pub(crate) fn base64_lines(bytes: &[u8]) -> String {
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    let mut out = String::with_capacity(encoded.len() + encoded.len() / 76 * 2 + 2);
    for line in encoded.as_bytes().chunks(76) {
        out += std::str::from_utf8(line).unwrap_or("");
        out += "\r\n";
    }
    out
}

/// What the API reports for the parts of a copy composed with `parts` (the text part is `1`, attachments follow
/// from `2`).
pub fn describe(parts: &[DraftPart]) -> Vec<AttachmentInfo> {
    parts
        .iter()
        .enumerate()
        .map(|(i, p)| AttachmentInfo {
            part_id: (i + 2).to_string(),
            filename: p.filename.clone(),
            content_type: p.content_type.clone(),
            size: p.bytes.len() as u64,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_types_are_checked() {
        assert_eq!(media_type(Some("Application/PDF")), "application/pdf");
        assert_eq!(media_type(Some("image/svg+xml")), "image/svg+xml");
        for bad in [
            None,
            Some(""),
            Some("pdf"),
            Some("text/plain; charset=utf-8"),
            Some("text/plain\r\nBcc: x@y.z"),
            Some("text/"),
            Some("/x"),
        ] {
            assert_eq!(media_type(bad), "application/octet-stream", "{bad:?}");
        }
    }

    #[test]
    fn refs_are_checked() {
        let d = AttachmentRef::new(AttachmentSource::Draft, "2").expect("ref");
        let o = AttachmentRef::new(AttachmentSource::Original, "2.1").expect("ref");
        assert!(AttachmentRef::new(AttachmentSource::Draft, "2.").is_none());
        assert!(AttachmentRef::new(AttachmentSource::Draft, "a").is_none());
        assert!(AttachmentRef::new(AttachmentSource::Draft, "").is_none());
        assert!(check_refs(&[d.clone(), o.clone()], true, true).is_ok());
        assert!(check_refs(std::slice::from_ref(&d), false, true).is_err());
        assert!(check_refs(std::slice::from_ref(&o), true, false).is_err());
        assert!(check_refs(&[d.clone(), d.clone()], true, false).is_err());
        let many: Vec<AttachmentRef> = (0..=MAX_PARTS)
            .map(|i| {
                AttachmentRef::new(AttachmentSource::Draft, &(i + 2).to_string()).expect("ref")
            })
            .collect();
        assert!(check_refs(&many, true, false).is_err());
    }

    #[test]
    fn new_files_are_bounded_and_named() {
        let f = |name: &str, bytes: Vec<u8>| NewAttachment {
            filename: name.to_owned(),
            content_type: None,
            bytes,
        };
        assert!(matches!(
            f("a.txt", Vec::new()).into_part(),
            Err(ServiceError::BadRequest(_))
        ));
        assert!(matches!(
            f("a.bin", vec![0; MAX_FILE_BYTES + 1]).into_part(),
            Err(ServiceError::TooLarge)
        ));
        let p = f("../../etc/\u{202e}fdp.exe", vec![1])
            .into_part()
            .expect("part");
        assert_eq!(p.filename, "fdp.exe");
        assert_eq!(p.content_type, "application/octet-stream");
        assert_eq!(
            f("\u{0}", vec![1]).into_part().expect("part").filename,
            "attachment"
        );
    }

    #[test]
    fn part_headers_cannot_inject() {
        let p = DraftPart {
            filename: "rapor şubat \"son\".pdf".to_owned(),
            content_type: "application/pdf".to_owned(),
            bytes: vec![1],
        };
        let h = part_headers(&p);
        assert!(
            h.contains("filename*=utf-8''rapor%20%C5%9Fubat%20%22son%22.pdf"),
            "{h}"
        );
        assert!(!h.contains('"'), "{h}");
        let ascii = DraftPart {
            filename: "report.pdf".to_owned(),
            ..p
        };
        assert!(part_headers(&ascii).contains("filename=\"report.pdf\""));
    }
}
