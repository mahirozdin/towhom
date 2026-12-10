// SPDX-License-Identifier: AGPL-3.0-only
//! The decoded bytes of one part, for a scoped attachment stream (P8.08; blueprint §8.6, I-06).
//!
//! [`part_content`] finds a part by the IMAP section number [`crate::parse`] gave it and transfer-decodes it in
//! RAM, refusing before decoding when the decoded size is over the caller's limit. Nothing is kept or logged:
//! the bytes go to the stream and are dropped; `Debug` shows only the length.

use std::fmt;

use mail_parser::{MessageParser, MessagePart, PartKind};

use crate::{AttachmentDescriptor, Len, Limits, MimeError, parse};

/// Why a part's bytes are not returned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PartError {
    /// The message itself could not be parsed.
    Mime(MimeError),
    /// No attachment or nested-message part has this section number (body parts are read through
    /// [`crate::parse`] and [`crate::extract_part`], never as raw bytes).
    NotFound,
    /// The decoded part is larger than the caller's limit.
    TooLarge {
        /// Decoded size in bytes.
        size: u64,
        /// The limit it exceeded.
        limit: u64,
    },
}

impl fmt::Display for PartError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Mime(e) => e.fmt(f),
            Self::NotFound => f.write_str("no such attachment part"),
            Self::TooLarge { size, limit } => {
                write!(f, "part of {size} bytes exceeds the {limit}-byte limit")
            }
        }
    }
}

impl std::error::Error for PartError {}

/// One attachment's descriptor and transfer-decoded bytes. Transient (I-06); `Debug` redacts the bytes.
#[derive(Clone, PartialEq, Eq)]
pub struct PartContent {
    /// The part's descriptor, as [`crate::parse`] reports it (sanitized filename, declared type).
    pub descriptor: AttachmentDescriptor,
    /// Transfer-decoded bytes.
    pub bytes: Vec<u8>,
}

impl fmt::Debug for PartContent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PartContent")
            .field("descriptor", &self.descriptor)
            .field("bytes", &Len(self.bytes.len()))
            .finish()
    }
}

/// The attachment part `part_id` of `raw`, decoded, at most `max_bytes` long.
pub fn part_content(
    raw: &[u8],
    part_id: &str,
    limits: &Limits,
    max_bytes: u64,
) -> Result<PartContent, PartError> {
    let canonical = parse(raw, limits).map_err(PartError::Mime)?;
    let descriptor = canonical
        .attachments
        .into_iter()
        .find(|a| a.part_id == part_id)
        .ok_or(PartError::NotFound)?;
    if descriptor.size > max_bytes {
        return Err(PartError::TooLarge {
            size: descriptor.size,
            limit: max_bytes,
        });
    }
    // Same parser settings as `parse`, so the section numbers line up.
    let message = MessageParser::new()
        .max_depth(limits.max_depth)
        .max_parts(limits.max_parts.max(1))
        .max_encoded_nesting(limits.max_encoded_nesting)
        .parse(raw)
        .ok_or(PartError::Mime(MimeError::NotAMessage))?;
    let root = message.root().root_part();
    let section = if root.is_multipart() {
        String::new()
    } else {
        "1".to_string()
    };
    let part = find(root, &section, part_id).ok_or(PartError::NotFound)?;
    let size = part.decoded_len() as u64;
    if size > max_bytes {
        return Err(PartError::TooLarge {
            size,
            limit: max_bytes,
        });
    }
    Ok(PartContent {
        descriptor,
        bytes: part.decoded().into_owned(),
    })
}

/// The part at IMAP section `target`, numbered exactly as `Walker::part` numbers them.
fn find<'m>(part: MessagePart<'m>, section: &str, target: &str) -> Option<MessagePart<'m>> {
    let id = if section.is_empty() { "0" } else { section };
    if id == target && !matches!(part.kind(), PartKind::Multipart) {
        return Some(part);
    }
    if !section.is_empty() && !target.starts_with(&format!("{section}.")) && id != target {
        return None;
    }
    match part.kind() {
        PartKind::Multipart => part.children().enumerate().find_map(|(i, child)| {
            let s = if section.is_empty() {
                (i + 1).to_string()
            } else {
                format!("{section}.{}", i + 1)
            };
            find(child, &s, target)
        }),
        PartKind::Message(nested) => {
            let root = nested.root_part();
            if root.is_multipart() {
                find(root, section, target)
            } else {
                find(root, &format!("{section}.1"), target)
            }
        }
        _ => None,
    }
}
