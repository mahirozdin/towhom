// SPDX-License-Identifier: AGPL-3.0-only
//! Mail and thread model (blueprint §9.4 `messages` / `threads`, ADR-0006 "Threading").
//!
//! [`MessageMeta`] is metadata only: there is deliberately no body, raw MIME, snippet or attachment
//! byte field (I-06). Subject and participants are not part of the domain record either; storage keeps
//! them field-encrypted (P5.05). Threads never span mailbox accounts.

use crate::error::DomainError;
use crate::id::{FolderId, MailboxAccountId, MessageId, ThreadId};
use crate::provider::{ProviderKey, ProviderThreadId};

/// UTC instant in Unix milliseconds (`timestamptz` in storage).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Timestamp(pub i64);

/// Optimistic-concurrency revision (`revision BIGINT`); a write must name the revision it read.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Revision(pub i64);

impl Revision {
    /// The first revision of a new row.
    pub const INITIAL: Self = Self(1);

    /// The revision after one more accepted write.
    pub fn next(self) -> Self {
        Self(self.0.saturating_add(1))
    }

    /// `Err(Conflict)` when `expected` (from `If-Match`) is not the current revision.
    pub fn check(self, expected: Self) -> Result<(), DomainError> {
        if self == expected {
            Ok(())
        } else {
            Err(DomainError::StaleRevision {
                current: self,
                expected,
            })
        }
    }
}

/// The provider-visible flags ToWhom tracks (IMAP system flags / JMAP keywords).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct MessageFlags {
    /// `\Seen` / `$seen`.
    pub seen: bool,
    /// `\Flagged` / `$flagged`.
    pub flagged: bool,
    /// `\Answered` / `$answered`.
    pub answered: bool,
    /// `\Draft` / `$draft`.
    pub draft: bool,
}

/// One message's persistent metadata. No body, MIME, snippet or attachment bytes (I-06).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MessageMeta {
    /// ToWhom ID.
    pub id: MessageId,
    /// Owning mailbox account.
    pub account: MailboxAccountId,
    /// Current provider identity (changes on IMAP move or UIDVALIDITY re-map; the ToWhom ID does not).
    pub provider_key: ProviderKey,
    /// The thread the message belongs to.
    pub thread: ThreadId,
    /// Folders (IMAP) or labels/mailboxes (Gmail, JMAP) holding the message.
    pub locations: Vec<FolderId>,
    /// Provider flags.
    pub flags: MessageFlags,
    /// Server receive time.
    pub received_at: Timestamp,
    /// RFC 822 size in octets as reported by the provider.
    pub size: u64,
    /// Optimistic revision.
    pub revision: Revision,
}

impl MessageMeta {
    /// Checks the cross-field invariants: the provider key and the thread's account are this
    /// message's account (threads never span accounts).
    pub fn validate(&self, thread: &Thread) -> Result<(), DomainError> {
        if self.provider_key.account() != self.account {
            return Err(DomainError::AccountMismatch);
        }
        if self.thread != thread.id {
            return Err(DomainError::ThreadMismatch);
        }
        thread.admit(self.account)
    }
}

/// How sure the threading decision is (ADR-0006): low-confidence matches are shown as uncertain.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ThreadConfidence {
    /// Normalized-subject fallback only.
    Low,
    /// `References` / `In-Reply-To` / `Message-ID` header chain.
    Medium,
    /// The provider's own thread id.
    High,
}

/// Collaboration status of a thread (post-MVP UI; the column exists from the start).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum ThreadStatus {
    /// Needs attention.
    #[default]
    Open,
    /// Waiting on someone.
    Pending,
    /// Done.
    Closed,
}

/// A thread inside one mailbox account.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Thread {
    /// ToWhom ID.
    pub id: ThreadId,
    /// The only account whose messages may join.
    pub account: MailboxAccountId,
    /// Provider thread id when the provider has one.
    pub provider_thread: Option<ProviderThreadId>,
    /// Confidence of the weakest link that formed the thread.
    pub confidence: ThreadConfidence,
    /// Collaboration status.
    pub status: ThreadStatus,
    /// Latest message time.
    pub last_activity: Timestamp,
    /// Optimistic revision.
    pub revision: Revision,
}

impl Thread {
    /// `Err(CrossAccountThread)` unless a message of `account` may join this thread.
    pub fn admit(&self, account: MailboxAccountId) -> Result<(), DomainError> {
        if account == self.account {
            Ok(())
        } else {
            Err(DomainError::CrossAccountThread)
        }
    }
}

/// Threading headers of an incoming message (header values only, never body text).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ThreadingInput {
    /// The provider's thread id, if any.
    pub provider_thread: Option<ProviderThreadId>,
    /// `Message-ID` (not assumed unique).
    pub message_id: Option<String>,
    /// `In-Reply-To` ids.
    pub in_reply_to: Vec<String>,
    /// `References` ids.
    pub references: Vec<String>,
    /// Raw subject (used only through [`normalize_subject`]).
    pub subject: String,
}

/// What the threader knows about an existing thread of the same account.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KnownThread {
    /// The thread.
    pub id: ThreadId,
    /// Its account.
    pub account: MailboxAccountId,
    /// Its provider thread id, if any.
    pub provider_thread: Option<ProviderThreadId>,
    /// `Message-ID`s of its messages.
    pub message_ids: Vec<String>,
    /// [`normalize_subject`] of its root subject.
    pub normalized_subject: String,
}

/// Picks the thread an incoming message of `account` joins, or `None` for a new thread.
///
/// Order (ADR-0006): provider thread id → header chain → normalized subject (low confidence). A
/// thread of another account never matches. Among candidates of one tier the first in `known` wins.
pub fn match_thread(
    account: MailboxAccountId,
    input: &ThreadingInput,
    known: &[KnownThread],
) -> Option<(ThreadId, ThreadConfidence)> {
    let same_account = || known.iter().filter(move |t| t.account == account);
    if let Some(pt) = &input.provider_thread {
        if let Some(t) = same_account().find(|t| t.provider_thread.as_ref() == Some(pt)) {
            return Some((t.id, ThreadConfidence::High));
        }
        // A provider that names threads is authoritative: another provider thread is a different thread.
        if same_account().any(|t| t.provider_thread.is_some()) {
            return None;
        }
    }
    let refs: Vec<&str> = input
        .in_reply_to
        .iter()
        .chain(&input.references)
        .map(|r| r.trim())
        .filter(|r| !r.is_empty())
        .collect();
    if let Some(t) = same_account().find(|t| t.message_ids.iter().any(|m| refs.contains(&m.trim())))
    {
        return Some((t.id, ThreadConfidence::Medium));
    }
    let subject = normalize_subject(&input.subject);
    if !subject.is_empty()
        && let Some(t) = same_account().find(|t| t.normalized_subject == subject)
    {
        return Some((t.id, ThreadConfidence::Low));
    }
    None
}

/// Reply/forward prefixes stripped by [`normalize_subject`], lowercase (English, German, Nordic,
/// French, Turkish Outlook forms). `i̇lt` is the lowercase of Turkish `İLT`.
const SUBJECT_PREFIXES: &[&str] = &[
    "re",
    "fw",
    "fwd",
    "aw",
    "wg",
    "sv",
    "vs",
    "tr",
    "ynt",
    "ilt",
    "i\u{307}lt",
    "antw",
    "res",
    "rif",
];

/// Normalizes an RFC 5322 `Message-ID` for comparison: surrounding whitespace and angle brackets removed, then
/// lowercased (locale-independent). Two ids are the same message id for ToWhom exactly when their normalized forms
/// are equal: the tenant-keyed threading hash is taken of this form, and every provider `Message-ID` lookup
/// (`ProviderAdapter::find_by_message_id`) compares this form, so a lookup and a hash match never disagree.
pub fn normalize_message_id(id: &str) -> String {
    id.trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .to_lowercase()
}

/// Normalizes a subject for the low-confidence threading fallback: lowercase, collapsed whitespace,
/// leading reply/forward prefixes (`Re:`, `Fwd:`, `AW:`, `YNT:`, `Re[2]:` …) removed. Idempotent.
pub fn normalize_subject(subject: &str) -> String {
    let lower = subject.to_lowercase();
    let mut rest = lower.trim_start();
    while let Some(colon) = rest.find(':') {
        let head = rest[..colon].trim_end();
        let head = strip_counter(head);
        if SUBJECT_PREFIXES.contains(&head) {
            rest = rest[colon + 1..].trim_start();
        } else {
            break;
        }
    }
    let collapsed = rest.split_whitespace().collect::<Vec<_>>().join(" ");
    // Lowercasing can, for rare code points, produce text that lowercases differently again; repeat
    // until stable so the function is idempotent.
    if collapsed.to_lowercase() != collapsed || starts_with_prefix(&collapsed) {
        normalize_subject(&collapsed)
    } else {
        collapsed
    }
}

fn starts_with_prefix(s: &str) -> bool {
    s.find(':')
        .is_some_and(|c| SUBJECT_PREFIXES.contains(&strip_counter(s[..c].trim_end())))
}

/// `re[2]` / `re(2)` → `re`.
fn strip_counter(head: &str) -> &str {
    for (open, close) in [('[', ']'), ('(', ')')] {
        if let Some(inner) = head.strip_suffix(close)
            && let Some(at) = inner.rfind(open)
            && inner[at + 1..].chars().all(|c| c.is_ascii_digit())
            && at + 1 < inner.len()
        {
            return inner[..at].trim_end();
        }
    }
    head
}
