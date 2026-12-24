// SPDX-License-Identifier: AGPL-3.0-only
//! `POST /v1/accounts/{account}/envelopes` (P16.22, ADR-0028): the production source of the message list's sender,
//! subject, snippet and attachment metadata.
//!
//! The change feed carries metadata only (I-06), so the client asks for the envelopes of the messages it holds
//! without one. Steps: organization, explicit authorization `MailboxRead`, a live grant on the account (any scope
//! reads; else `not_found`), the live messages of that account among the requested IDs (every other ID is
//! `missing`, existence is never revealed), the quota; then the database transaction is closed and each message is
//! fetched through the account's adapter (the stream source) transiently: the whole message when its stored size is
//! at most [`ENVELOPE_FULL_FETCH_BYTES`], else the header block only (no snippet, attachments not known). Parsing and
//! extraction run in RAM; nothing is stored, queued, logged or cached (I-06): the envelope exists only in the
//! response, and the client seals it into its own store.
//!
//! [`EnvelopeStep::Headers`] (P20.08, ADR-0032) reads the header fields of all messages with one bulk call instead: no
//! snippet, attachments not known. The client asks for the full envelope of the same messages afterwards.
//!
//! A provider failure fails the whole request (`provider_unavailable`, retryable); a message the provider no longer
//! has, or one that does not parse, is `missing`. An agent reaches this through the REST gate with `mail:body`
//! (the operation's contract scope): the snippet is body text.

use std::collections::{HashMap, HashSet};
use std::fmt;

use domain::id::{MailboxAccountId, MessageId};
use provider_core::{AccountRef, ProviderRef};
use provider_sync::key::parse_key;
use provider_sync::stream::StreamError;
use tenancy::authz::Permission;

use crate::streams::{AttachmentInfo, rfc3339_ms, stream_error};
use crate::{Caller, Service, ServiceError, require_read};

/// Most message IDs one request names.
pub const MAX_ENVELOPE_BATCH: usize = 50;

/// Largest stored size fetched whole for an envelope; a larger message is read as its header block only.
pub const ENVELOPE_FULL_FETCH_BYTES: u64 = 4 * 1024 * 1024;

/// Most characters of a snippet.
pub const SNIPPET_CHARS: usize = 200;

/// Which step of the envelopes a request wants (P20.08).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EnvelopeStep {
    /// Addresses, subject and date, from one bulk header read.
    Headers,
    /// The full envelope: the bounded fetch of each message.
    Full,
}

/// One mailbox of an address header.
#[derive(Clone, PartialEq, Eq)]
pub struct EnvelopeAddress {
    /// Display name; empty when absent.
    pub name: String,
    /// Address; empty when absent.
    pub address: String,
}

impl fmt::Debug for EnvelopeAddress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("EnvelopeAddress(..)")
    }
}

/// The envelope of one message. Transient and email-derived; `Debug` shows no content.
#[derive(Clone, PartialEq, Eq)]
pub struct Envelope {
    /// The message.
    pub message: MessageId,
    /// Decoded subject.
    pub subject: Option<String>,
    /// The `Date` header, RFC 3339 UTC.
    pub sent_at: Option<String>,
    /// `From`.
    pub from: Vec<EnvelopeAddress>,
    /// `Sender`.
    pub sender: Vec<EnvelopeAddress>,
    /// `To`.
    pub to: Vec<EnvelopeAddress>,
    /// `Cc`.
    pub cc: Vec<EnvelopeAddress>,
    /// `Bcc`.
    pub bcc: Vec<EnvelopeAddress>,
    /// `Reply-To`.
    pub reply_to: Vec<EnvelopeAddress>,
    /// The start of the author's own text; `None` for a header-only envelope.
    pub snippet: Option<String>,
    /// Attachment descriptors; `None` for a header-only envelope (not known).
    pub attachments: Option<Vec<AttachmentInfo>>,
}

impl fmt::Debug for Envelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Envelope")
            .field("message", &self.message)
            .field("snippet", &self.snippet.as_ref().map(String::len))
            .field("attachments", &self.attachments.as_ref().map(Vec::len))
            .finish_non_exhaustive()
    }
}

/// The answer: envelopes in request order, and the IDs that have none.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Envelopes {
    /// Built envelopes.
    pub envelopes: Vec<Envelope>,
    /// Unknown, deleted, foreign, gone or unparseable messages.
    pub missing: Vec<MessageId>,
}

fn addresses(list: &[mime::Mailbox]) -> Vec<EnvelopeAddress> {
    list.iter()
        .map(|m| EnvelopeAddress {
            name: m.name.clone().unwrap_or_default(),
            address: m.address.clone().unwrap_or_default(),
        })
        .collect()
}

/// The author's own text of the first top-level body part (plain text preferred), whitespace collapsed and cut to
/// [`SNIPPET_CHARS`] characters.
fn snippet(parsed: &mime::CanonicalMessage) -> String {
    let top = |kind| {
        parsed
            .body
            .iter()
            .find(|p| p.nested_depth == 0 && p.kind == kind)
    };
    let Some(part) = top(mime::TextKind::Plain).or_else(|| top(mime::TextKind::Html)) else {
        return String::new();
    };
    let text = mime::extract_part(part, &mime::HtmlLimits::default());
    let mut out = String::new();
    let mut count = 0usize;
    'segments: for s in text
        .segments
        .iter()
        .filter(|s| s.kind == mime::SegmentKind::Body)
    {
        for word in text.text[s.start..s.end].split_whitespace() {
            let need = word.chars().count() + usize::from(!out.is_empty());
            if count + need > SNIPPET_CHARS {
                if out.is_empty() {
                    out.extend(word.chars().take(SNIPPET_CHARS));
                }
                break 'segments;
            }
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(word);
            count += need;
        }
    }
    out
}

/// Builds the envelope of `message` from its fetched bytes (`full`: the whole message, else the header block).
fn build(message: MessageId, raw: &[u8], full: bool) -> Option<Envelope> {
    let parsed = mime::parse(raw, &mime::Limits::default()).ok()?;
    let h = &parsed.headers;
    let (snippet, attachments) = if full {
        let parts = parsed
            .attachments
            .iter()
            .filter(|a| !a.is_message)
            .map(|a| AttachmentInfo {
                part_id: a.part_id.clone(),
                filename: a.filename.clone(),
                content_type: a.mime_type.clone(),
                size: a.size,
                inline: a.disposition == mime::Disposition::Inline,
            })
            .collect();
        (Some(snippet(&parsed)), Some(parts))
    } else {
        (None, None)
    };
    Some(Envelope {
        message,
        subject: h.subject.clone(),
        sent_at: h.date.and_then(|s| s.checked_mul(1000)).map(rfc3339_ms),
        from: addresses(&h.from),
        sender: addresses(&h.sender),
        to: addresses(&h.to),
        cc: addresses(&h.cc),
        bcc: addresses(&h.bcc),
        reply_to: addresses(&h.reply_to),
        snippet,
        attachments,
    })
}

impl Service {
    /// `POST /v1/accounts/{account}/envelopes`: the envelopes of `messages` (1 to [`MAX_ENVELOPE_BATCH`] distinct
    /// IDs) of a granted account, as far as `step` asks (module docs).
    pub async fn message_envelopes(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        messages: &[MessageId],
        step: EnvelopeStep,
    ) -> Result<Envelopes, ServiceError> {
        if messages.is_empty() || messages.len() > MAX_ENVELOPE_BATCH {
            return Err(ServiceError::BadRequest(
                "message_ids must name 1 to 50 messages",
            ));
        }
        let distinct: HashSet<_> = messages.iter().collect();
        if distinct.len() != messages.len() {
            return Err(ServiceError::BadRequest("message_ids must be distinct"));
        }
        let config = self.streams_config()?;

        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        require_read(&mut auth, account).await?;
        let wanted: Vec<String> = messages.iter().map(ToString::to_string).collect();
        let rows: Vec<(String, String, i64)> = sqlx::query_as(
            "SELECT id::text, provider_key, size FROM messages
              WHERE mailbox_account_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL",
        )
        .bind(account.to_string())
        .bind(&wanted)
        .fetch_all(&mut *auth.tx)
        .await?;
        self.charge(&auth, Some(account))?;
        let organization = auth.context.organization;
        drop(auth);

        let live: HashMap<String, (String, i64)> = rows
            .into_iter()
            .map(|(id, key, size)| (id, (key, size)))
            .collect();
        let mut out = Envelopes {
            envelopes: Vec::new(),
            missing: Vec::new(),
        };
        let reference = |key: &str| {
            let key = parse_key(account, key).ok_or(ServiceError::Internal("provider_key"))?;
            Ok::<_, ServiceError>(ProviderRef::new(
                AccountRef::new(organization, account),
                key,
            ))
        };
        if step == EnvelopeStep::Headers {
            let mut asked = Vec::with_capacity(live.len());
            let mut refs = Vec::with_capacity(live.len());
            for (message, id) in messages.iter().zip(&wanted) {
                match live.get(id) {
                    Some((key, _)) => {
                        asked.push(*message);
                        refs.push(reference(key)?);
                    }
                    None => out.missing.push(*message),
                }
            }
            if refs.is_empty() {
                return Ok(out);
            }
            let found = config
                .source
                .open_header_batch(&refs)
                .await
                .map_err(stream_error)?;
            let mut found = found.into_iter();
            for message in asked {
                let raw = found.next().flatten();
                match raw.and_then(|raw| build(message, &raw, false)) {
                    Some(envelope) => out.envelopes.push(envelope),
                    None => out.missing.push(message),
                }
            }
            return Ok(out);
        }
        for (message, id) in messages.iter().zip(&wanted) {
            let Some((key, size)) = live.get(id) else {
                out.missing.push(*message);
                continue;
            };
            let reference = reference(key)?;
            let mut full = u64::try_from(*size).unwrap_or(u64::MAX) <= ENVELOPE_FULL_FETCH_BYTES;
            let mut fetched = if full {
                config.source.open_raw(&reference, &config.limits).await
            } else {
                config.source.open_headers(&reference).await
            };
            // The provider's copy is larger than the stream limit after all: its header block still names it.
            if matches!(fetched, Err(StreamError::TooLarge { .. })) {
                full = false;
                fetched = config.source.open_headers(&reference).await;
            }
            let raw = match fetched {
                Ok(raw) => raw,
                Err(StreamError::NotFound) => {
                    out.missing.push(*message);
                    continue;
                }
                Err(StreamError::Provider(e))
                    if e.kind() == domain::error::ProviderErrorKind::NotFound =>
                {
                    out.missing.push(*message);
                    continue;
                }
                Err(e) => return Err(stream_error(e)),
            };
            match build(*message, &raw, full) {
                Some(envelope) => out.envelopes.push(envelope),
                None => out.missing.push(*message),
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message() -> MessageId {
        "01900000-0000-7000-8000-00000004a001".parse().expect("id")
    }

    #[test]
    fn an_html_only_message_gets_its_visible_text_as_snippet() {
        let raw = b"From: a@example.test\r\nSubject: Hi\r\nMIME-Version: 1.0\r\n\
Content-Type: text/html; charset=utf-8\r\n\r\n<p>Merhaba   <b>d\xc3\xbcnya</b></p><script>x()</script>\r\n";
        let e = build(message(), raw, true).expect("envelope");
        assert_eq!(e.snippet.as_deref(), Some("Merhaba dünya"));
        assert_eq!(e.attachments.as_deref(), Some(&[][..]));
    }

    #[test]
    fn a_single_word_longer_than_the_snippet_is_cut() {
        let word = "a".repeat(500);
        let raw = format!("From: a@example.test\r\n\r\n{word}\r\n");
        let e = build(message(), raw.as_bytes(), true).expect("envelope");
        assert_eq!(e.snippet.as_deref().map(str::len), Some(SNIPPET_CHARS));
    }

    #[test]
    fn a_header_block_has_no_snippet_and_unknown_attachments() {
        let raw = b"From: Ali <ali@example.test>\r\nSubject: S\r\n\r\n";
        let e = build(message(), raw, false).expect("envelope");
        assert_eq!(e.subject.as_deref(), Some("S"));
        assert_eq!(e.from[0].name, "Ali");
        assert_eq!((e.snippet, e.attachments), (None, None));
    }

    #[test]
    fn a_message_without_any_envelope_field_still_has_an_envelope() {
        // What `HEADER.FIELDS (…)` answers for it: the closing empty line alone.
        let e = build(message(), b"\r\n", false).expect("envelope");
        assert_eq!((e.subject, e.sent_at), (None, None));
        assert!(e.from.is_empty() && e.to.is_empty());
        // No answer at all is no message.
        assert!(build(message(), b"", false).is_none());
    }
}
