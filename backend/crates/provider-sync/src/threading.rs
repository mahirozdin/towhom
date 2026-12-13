// SPDX-License-Identifier: AGPL-3.0-only
//! Threading inputs (P8.08; blueprint §8.6, ADR-0006, I-06).
//!
//! Order: the provider's thread id first (Gmail `X-GM-THRID`, JMAP `threadId`), then the header chain
//! (`Message-ID` / `In-Reply-To` / `References`), the normalized subject only as a low-confidence fallback.
//! Threads are never merged across accounts: every lookup the stores run is scoped to one account.
//!
//! The sync store keeps no header value. It keeps tenant-keyed hashes ([`ThreadKeys`]): one per id of the
//! message (its own `Message-ID`, kind `id`; each `In-Reply-To` / `References` id, kind `ref`) and one of the
//! normalized subject. Two messages of one account that share any id key belong to one thread, whatever order
//! they arrive in (newest-first snapshots deliver replies before their parents): a reply finds its parent by
//! the parent's `Message-ID`, a parent finds its earlier-synced replies by their references, and siblings find
//! each other through the common root they reference. When one message links two threads, they are merged.

use domain::mail::{normalize_message_id, normalize_subject};
use provider_core::ThreadHeaders;
use storage::field::{FieldKeyring, HashPurpose, KeyedHash};

/// Ids kept from `In-Reply-To` + `References` (the `mime` default: the root plus the most recent ones).
pub const MAX_THREAD_REFS: usize = 100;
/// Longest id kept (longer values are not ids: they are dropped, never cut).
pub const MAX_ID_CHARS: usize = 998;

/// The threading header values of a parsed header block (`mime::parse` of a `FetchFields::Headers` fetch).
pub fn thread_headers(h: &mime::Headers) -> ThreadHeaders {
    ThreadHeaders {
        message_id: h.message_id.as_deref().and_then(clean_id),
        in_reply_to: h.in_reply_to.iter().filter_map(|i| clean_id(i)).collect(),
        references: h.references.iter().filter_map(|i| clean_id(i)).collect(),
        subject: h.subject.clone(),
    }
}

/// An id without surrounding whitespace and angle brackets; `None` when nothing is left or it is too long.
fn clean_id(raw: &str) -> Option<String> {
    let id = raw
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim();
    (!id.is_empty() && id.chars().count() <= MAX_ID_CHARS && !id.chars().any(char::is_control))
        .then(|| id.to_owned())
}

/// The keyed hashes of one message's threading headers.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ThreadKeys {
    /// Its own `Message-ID` under the current key version (what a write stores).
    pub own: Option<KeyedHash>,
    /// Each distinct `In-Reply-To` / `References` id under the current key version (never its own id).
    pub refs: Vec<KeyedHash>,
    /// Every id under every held key version: what a lookup matches (rows written before a rotation too).
    pub lookup: Vec<[u8; 32]>,
    /// Normalized subject under the current key version; `None` for an empty one.
    pub subject: Option<KeyedHash>,
    /// The subject under every held key version.
    pub subject_lookup: Vec<[u8; 32]>,
}

impl ThreadKeys {
    /// Hashes `headers` with the organization's keys.
    pub fn derive(keys: &FieldKeyring, headers: &ThreadHeaders) -> Self {
        let own_id = headers.message_id.as_deref().and_then(clean_id);
        let mut refs: Vec<String> = Vec::new();
        for id in headers
            .references
            .iter()
            .chain(&headers.in_reply_to)
            .filter_map(|i| clean_id(i))
        {
            let norm = normalize_message_id(&id);
            let own = own_id.as_deref().map(normalize_message_id);
            if own.as_deref() != Some(norm.as_str()) && !refs.contains(&norm) {
                refs.push(norm);
            }
        }
        if refs.len() > MAX_THREAD_REFS {
            // Keep the root and the most recent ids (RFC 5322 §3.6.4).
            let tail = refs.split_off(refs.len() - (MAX_THREAD_REFS - 1));
            refs.truncate(1);
            refs.extend(tail);
        }
        // Every id is hashed in its normalized form, the form provider lookups compare too.
        let own_id = own_id.as_deref().map(normalize_message_id);
        let mut lookup = Vec::new();
        for id in own_id.iter().chain(&refs) {
            for h in keys.lookup_candidates(HashPurpose::MessageId, id) {
                if !lookup.contains(&h.digest) {
                    lookup.push(h.digest);
                }
            }
        }
        let subject = headers
            .subject
            .as_deref()
            .map(normalize_subject)
            .filter(|s| !s.is_empty());
        ThreadKeys {
            own: own_id
                .as_deref()
                .map(|id| keys.lookup_hash(HashPurpose::MessageId, id)),
            refs: refs
                .iter()
                .map(|id| keys.lookup_hash(HashPurpose::MessageId, id))
                .collect(),
            lookup,
            subject: subject
                .as_deref()
                .map(|s| keys.lookup_hash(HashPurpose::ThreadSubject, s)),
            subject_lookup: subject
                .as_deref()
                .map(|s| {
                    keys.lookup_candidates(HashPurpose::ThreadSubject, s)
                        .into_iter()
                        .map(|h| h.digest)
                        .collect()
                })
                .unwrap_or_default(),
        }
    }
}
