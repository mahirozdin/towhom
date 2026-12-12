// SPDX-License-Identifier: AGPL-3.0-only
//! The IMAP side of a submission (P7.08, ADR-0006): finding a message by `Message-ID`, reconciling an
//! ambiguous submission against Sent, and the exactly-once Sent copy for providers that do not keep one.
//!
//! The lookup reads `BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)]` (never `\Seen`-setting) on a read-only `EXAMINE`
//! and compares the header itself: `SEARCH HEADER Message-ID` is not reliable (Stalwart finds nothing, G-05).
//! A Message-ID is not assumed unique: every matching UID is returned.

use std::num::NonZeroU32;

use domain::capability::SentCopy;
use domain::mail::normalize_message_id;

use crate::error::Result;
use crate::mailbox::MailboxName;
use crate::session::ImapSession;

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

impl ImapSession {
    /// UIDs in `mailbox` (from `since` on, or all) whose `Message-ID` header equals `message_id` (with or without
    /// angle brackets; compared as [`normalize_message_id`] forms, case ignored, like the reconciliation's keyed
    /// hash). Opens the mailbox read-only.
    pub async fn find_by_message_id(
        &mut self,
        mailbox: &MailboxName,
        message_id: &str,
        since: Option<NonZeroU32>,
    ) -> Result<Vec<NonZeroU32>> {
        self.require_auth()?;
        let state = self.examine(mailbox).await?;
        let found = self
            .list_from(
                "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
                since.unwrap_or(NonZeroU32::MIN),
                state.uidnext,
            )
            .await?;
        Ok(found
            .into_iter()
            .filter(|d| same_message_id(d.message_id.as_deref(), message_id))
            .filter_map(|d| d.uid)
            .collect())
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

/// Whether a fetched `Message-ID` header value is `wanted` (normalized forms, [`normalize_message_id`]).
fn same_message_id(found: Option<&[u8]>, wanted: &str) -> bool {
    found.is_some_and(|f| {
        normalize_message_id(&String::from_utf8_lossy(f)) == normalize_message_id(wanted)
    })
}

#[cfg(test)]
mod tests {
    use super::same_message_id;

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
}
