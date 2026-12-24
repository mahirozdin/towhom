// SPDX-License-Identifier: AGPL-3.0-only
//! The IMAP side of a submission (P7.08, ADR-0006): finding a message by `Message-ID`, reconciling an
//! ambiguous submission against Sent, and the exactly-once Sent copy for providers that do not keep one.
//!
//! The lookup reads `BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)]` (never `\Seen`-setting) on a read-only `EXAMINE`
//! and compares the header itself: `SEARCH HEADER Message-ID` is not reliable (Stalwart finds nothing, G-05).
//! A Message-ID is not assumed unique: every matching UID is returned.
//!
//! A lookup over a whole mailbox (the check before every send) reads each message once per UIDVALIDITY (P20.08): the
//! messages of an epoch never change under their UID, so [`MessageIdScans`] keeps a keyed digest per UID and the next
//! lookup reads only the newer ones. It lives in memory only, under a random key of its own (I-06). A remembered match
//! is read again before it counts, because the message may have been removed.

use std::collections::HashMap;
use std::hash::{BuildHasher, RandomState};
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex, PoisonError};

use domain::capability::SentCopy;
use domain::mail::normalize_message_id;

use crate::error::Result;
use crate::mailbox::{MailboxName, MailboxState};
use crate::session::ImapSession;
use crate::uidset::UidSet;

const MESSAGE_ID_ITEMS: &str = "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])";

/// What reconciling an [`crate::SmtpError::Ambiguous`] submission concluded. There is deliberately no
/// "resend" outcome: an ambiguous submission is never retried automatically.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SubmissionResolution {
    /// The message is in Sent: the submission was accepted (`sent_reconciled`).
    SentReconciled {
        /// The matching UIDs in Sent (in the mailbox's current UIDVALIDITY).
        uids: Vec<NonZeroU32>,
    },
    /// No evidence either way (not found yet, or the provider never saves submissions to Sent): the user
    /// sees an unknown outcome and decides.
    UnknownOutcome,
}

/// What [`ImapSession::append_sent_copy`] did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SentCopyOutcome {
    /// The copy was appended; `(UIDVALIDITY, UID)` when the server reports `APPENDUID`.
    Appended(Option<(NonZeroU32, NonZeroU32)>),
    /// A message with this `Message-ID` already is in Sent (an earlier attempt appended it): nothing done.
    AlreadyPresent,
}

/// The Message-IDs the lookups of one account read so far, per mailbox (module docs).
#[derive(Clone, Default)]
pub(crate) struct MessageIdScans(Arc<ScanTable>);

#[derive(Default)]
struct ScanTable {
    key: RandomState,
    mailboxes: Mutex<HashMap<MailboxName, Scan>>,
}

/// One mailbox in one epoch: a keyed digest per message, read from UID 1 up to (not including) `next`.
#[derive(Debug)]
struct Scan {
    uidvalidity: NonZeroU32,
    /// The first UID not read yet; `None` once the last possible UID was read.
    next: Option<NonZeroU32>,
    seen: Vec<(NonZeroU32, u64)>,
}

impl MessageIdScans {
    /// The digest of the normalized id `id`.
    fn digest(&self, id: &str) -> u64 {
        self.0.key.hash_one(id)
    }

    /// Takes the scan of `mailbox` in the epoch `uidvalidity`; an empty one when there is none.
    fn take(&self, mailbox: &MailboxName, uidvalidity: NonZeroU32) -> Scan {
        let mut all = self
            .0
            .mailboxes
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        all.remove(mailbox)
            .filter(|s| s.uidvalidity == uidvalidity)
            .unwrap_or(Scan {
                uidvalidity,
                next: Some(NonZeroU32::MIN),
                seen: Vec::new(),
            })
    }

    fn put(&self, mailbox: &MailboxName, scan: Scan) {
        let mut all = self
            .0
            .mailboxes
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        all.insert(mailbox.clone(), scan);
    }
}

impl ImapSession {
    /// UIDs in `mailbox` (from `since` on, or all) whose `Message-ID` header equals `message_id` (with or without
    /// angle brackets). Both sides are read like the reconciliation's keyed hash reads them: the canonical id of
    /// [`mime::message_id`] (comments and folding whitespace dropped), compared as [`normalize_message_id`] forms
    /// (case ignored). Opens the mailbox read-only. Without `since`, messages an earlier lookup read are not read
    /// again unless they match (module docs).
    pub async fn find_by_message_id(
        &mut self,
        mailbox: &MailboxName,
        message_id: &str,
        since: Option<NonZeroU32>,
    ) -> Result<Vec<NonZeroU32>> {
        self.require_auth()?;
        let state = self.examine(mailbox).await?;
        let Some(since) = since else {
            let mut scan = self.scans.take(mailbox, state.uidvalidity);
            let found = self.find_in_scan(&mut scan, message_id, &state).await;
            self.scans.put(mailbox, scan);
            return found;
        };
        let found = self.list_from(MESSAGE_ID_ITEMS, since, &state).await?;
        Ok(found
            .into_iter()
            .filter(|d| same_message_id(d.message_id.as_deref(), message_id))
            .filter_map(|d| d.uid)
            .collect())
    }

    /// Brings `scan` of the open mailbox up to date and returns the messages with `message_id` that are there now.
    async fn find_in_scan(
        &mut self,
        scan: &mut Scan,
        message_id: &str,
        state: &MailboxState,
    ) -> Result<Vec<NonZeroU32>> {
        let Some(wanted) = canonical_id(message_id.as_bytes()) else {
            return Ok(Vec::new());
        };
        let digest = self.scans.digest(&wanted);
        let remembered = UidSet::from_uids(
            scan.seen
                .iter()
                .filter(|(_, d)| *d == digest)
                .map(|(uid, _)| *uid),
        );
        let mut hits = Vec::new();
        if let Some(first) = scan.next {
            let uids = self.list_uids(first, None, state).await?;
            let (found, _) = self.fetch_uids(&uids, MESSAGE_ID_ITEMS, None).await?;
            let answered = UidSet::from_uids(found.iter().filter_map(|d| d.uid));
            // A message the server listed but did not answer is asked for again next time, and with it all above it.
            let end = uids
                .without_set(&answered)
                .lowest()
                .map_or(u32::MAX, |u| u.get() - 1);
            for d in found {
                let (Some(uid), Some(id)) = (d.uid, d.message_id.as_deref().and_then(canonical_id))
                else {
                    continue;
                };
                if id == wanted {
                    hits.push(uid);
                }
                if uid.get() <= end {
                    scan.seen.push((uid, self.scans.digest(&id)));
                }
            }
            if let Some(last) = answered.within(1, end).highest(1).first() {
                scan.next = last.checked_add(1);
            }
        }
        if !remembered.is_empty() {
            let (found, _) = self.fetch_uids(&remembered, MESSAGE_ID_ITEMS, None).await?;
            hits.extend(
                found
                    .iter()
                    .filter(|d| {
                        d.message_id.as_deref().and_then(canonical_id).as_ref() == Some(&wanted)
                    })
                    .filter_map(|d| d.uid),
            );
        }
        hits.sort_unstable();
        hits.dedup();
        Ok(hits)
    }

    /// Reconciles an ambiguous submission against `sent`. Only a provider that saves submissions to Sent
    /// can give evidence; for one that does not (ToWhom appends after a definite `250`, which an ambiguous
    /// submission never had) the outcome is unknown without a lookup.
    pub async fn reconcile_submission(
        &mut self,
        sent: &MailboxName,
        message_id: &str,
        sent_copy: SentCopy,
        since: Option<NonZeroU32>,
    ) -> Result<SubmissionResolution> {
        if sent_copy == SentCopy::ClientAppends {
            return Ok(SubmissionResolution::UnknownOutcome);
        }
        let uids = self.find_by_message_id(sent, message_id, since).await?;
        Ok(if uids.is_empty() {
            SubmissionResolution::UnknownOutcome
        } else {
            SubmissionResolution::SentReconciled { uids }
        })
    }

    /// Appends the sender's copy (`raw`, `\Seen`) to `sent` unless a message with `message_id` is already
    /// there — so a retried job never leaves two copies. Call only after a definite `250` and only for a
    /// provider with [`SentCopy::ClientAppends`].
    pub async fn append_sent_copy(
        &mut self,
        sent: &MailboxName,
        raw: &[u8],
        message_id: &str,
        since: Option<NonZeroU32>,
    ) -> Result<SentCopyOutcome> {
        if !self
            .find_by_message_id(sent, message_id, since)
            .await?
            .is_empty()
        {
            return Ok(SentCopyOutcome::AlreadyPresent);
        }
        let appended = self.append(sent, &["\\Seen"], raw).await?;
        Ok(SentCopyOutcome::Appended(appended))
    }
}

/// Whether a fetched `Message-ID` header value (unfolded) is `wanted`: both read through [`mime::message_id`], the
/// parse the reconciliation's keyed hash is taken of, then compared as [`normalize_message_id`] forms.
fn same_message_id(found: Option<&[u8]>, wanted: &str) -> bool {
    match (
        found.and_then(canonical_id),
        canonical_id(wanted.as_bytes()),
    ) {
        (Some(found), Some(wanted)) => found == wanted,
        _ => false,
    }
}

/// The form a `Message-ID` header value is compared in.
fn canonical_id(value: &[u8]) -> Option<String> {
    mime::message_id(&[b"Message-ID: ".as_slice(), value, b"\r\n\r\n"].concat())
        .map(|id| normalize_message_id(&id))
}

#[cfg(test)]
mod tests {
    use domain::mail::normalize_message_id;

    use super::same_message_id;
    use crate::delta::header_message_id;

    #[test]
    fn message_ids_differing_only_in_case_or_brackets_match() {
        // P8 review r2 (P8-R2-3): the lookup treats ids as the reconciliation hash does.
        assert!(same_message_id(
            Some(b"<M8@Example.TEST>"),
            "<m8@example.test>"
        ));
        assert!(same_message_id(
            Some(b"<m8@example.test>"),
            "m8@example.test"
        ));
        assert!(!same_message_id(
            Some(b"<m9@example.test>"),
            "<m8@example.test>"
        ));
        assert!(!same_message_id(None, "<m8@example.test>"));
    }

    #[test]
    fn sent_copies_with_a_comment_or_a_folded_id_match_like_the_reconciliation_hash() {
        // P8 unpark r3: the keyed hash is taken of the parsed, canonical Message-ID (comments and folding
        // whitespace dropped); the lookup must find the Sent copies that hash matches. The header values are
        // what the `HEADER.FIELDS (MESSAGE-ID)` fetch yields (unfolded, trimmed).
        let blocks: [&[u8]; 4] = [
            b"Message-ID: <m8@example.test> (relay)\r\n\r\n",
            b"Message-ID: <m8@\r\n example.test>\r\n\r\n",
            b"Message-ID: (added by relay) <M8@Example.test>\r\n\r\n",
            b"Message-ID:\r\n <m8@example.test>\r\n  (relay)\r\n\r\n",
        ];
        for block in blocks {
            // The hash side's id: the parsed section's canonical Message-ID, normalized.
            assert_eq!(
                mime::message_id(block)
                    .map(|id| normalize_message_id(&id))
                    .as_deref(),
                Some("m8@example.test")
            );
            let value = header_message_id(block);
            assert!(
                same_message_id(value.as_deref(), "m8@example.test"),
                "{:?}",
                String::from_utf8_lossy(block)
            );
            assert!(
                same_message_id(value.as_deref(), "<m8@example.test>"),
                "{:?}",
                String::from_utf8_lossy(block)
            );
            assert!(!same_message_id(value.as_deref(), "m9@example.test"));
        }
        // A comment alone is no id.
        assert!(!same_message_id(Some(b"(relay)"), "relay"));
    }
}
