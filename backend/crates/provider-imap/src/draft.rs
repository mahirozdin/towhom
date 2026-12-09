// SPDX-License-Identifier: AGPL-3.0-only
//! Provider drafts (P8.09, blueprint §8.5, `.claude/rules/sync-send.md`): a draft is persisted in the account's
//! `\Drafts` folder with `APPEND` (`\Draft` + `\Seen`); an edit appends the new version and then removes exactly
//! the previous copy (`\Deleted` + `UID EXPUNGE` of that UID with UIDPLUS, else `\Deleted` only) — never a
//! global `EXPUNGE`. The raw message is transient (I-06): it goes from the caller to the wire and is not kept.

use std::num::NonZeroU32;

use crate::error::Result;
use crate::mailbox::MailboxName;
use crate::mutate::DeleteOutcome;
use crate::session::ImapSession;

/// Flags of a saved draft.
pub const DRAFT_FLAGS: [&str; 2] = ["\\Draft", "\\Seen"];

/// What happened to the previous copy of an edited draft.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReplacedDraft {
    /// There was no previous copy.
    Nothing,
    /// The previous copy was removed (or flagged `\Deleted` without UIDPLUS).
    Removed(DeleteOutcome),
    /// The Drafts folder has a new UIDVALIDITY: the old UID may name another message, so nothing was removed
    /// (the next delta re-maps the folder and shows the old copy, if any, as a draft of its own).
    StaleEpoch,
}

/// Result of [`ImapSession::save_draft`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DraftSaved {
    /// `(UIDVALIDITY, UID)` of the new copy from `APPENDUID`; `None` without UIDPLUS (the caller then finds the
    /// copy in the next Drafts delta).
    pub appended: Option<(NonZeroU32, NonZeroU32)>,
    /// The previous copy.
    pub replaced: ReplacedDraft,
}

impl ImapSession {
    /// Appends `raw` to `drafts` as a draft and, for an edit, then removes the previous copy `replaces`
    /// (`(UIDVALIDITY, UID)` in `drafts`). The new copy is written first, so a failure in between leaves two
    /// copies rather than none (draft conflicts keep both).
    pub async fn save_draft(
        &mut self,
        drafts: &MailboxName,
        raw: &[u8],
        replaces: Option<(NonZeroU32, NonZeroU32)>,
    ) -> Result<DraftSaved> {
        let appended = self.append(drafts, &DRAFT_FLAGS, raw).await?;
        let replaced = match replaces {
            None => ReplacedDraft::Nothing,
            Some((uidvalidity, uid)) => {
                let state = self.select(drafts).await?;
                if state.uidvalidity == uidvalidity {
                    ReplacedDraft::Removed(self.delete_permanently(uidvalidity, &[uid]).await?)
                } else {
                    ReplacedDraft::StaleEpoch
                }
            }
        };
        Ok(DraftSaved { appended, replaced })
    }
}
