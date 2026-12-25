// SPDX-License-Identifier: AGPL-3.0-only
//! One Gmail message is one row (P20.11, ADR-0031). Gmail shows every label as a folder, so one message has one copy
//! per label. The copies of one account that share an `X-GM-MSGID` are one message: its locations are all folders that
//! hold a copy, and its key names one canonical copy ([`rank`]).
//!
//! Only messages with a Gmail id are grouped; on another server none has one and nothing here applies.

use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroU32;

use domain::id::{FolderId, MailboxAccountId};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::ImapKey;

use crate::adapter::Folder;
use crate::mailbox::SpecialUse;

/// What the adapter remembers of one message (metadata only).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Known {
    pub(crate) flags: MessageFlags,
    pub(crate) size: u64,
    pub(crate) received_at: Timestamp,
    pub(crate) gm_msgid: Option<u64>,
    pub(crate) gm_thrid: Option<u64>,
}

/// The known messages of one folder, by UID and by Gmail id.
#[derive(Clone, Debug, Default)]
pub(crate) struct KnownCopies {
    by_uid: BTreeMap<NonZeroU32, Known>,
    /// The newest UID of each Gmail message: one that left and came back is known twice until the next delta.
    by_gm: BTreeMap<u64, NonZeroU32>,
}

impl KnownCopies {
    pub(crate) fn insert(&mut self, uid: NonZeroU32, known: Known) {
        if let Some(id) = known.gm_msgid {
            let newest = self.by_gm.entry(id).or_insert(uid);
            *newest = uid.max(*newest);
        }
        self.by_uid.insert(uid, known);
    }

    pub(crate) fn remove(&mut self, uid: NonZeroU32) {
        if let Some(id) = self.by_uid.remove(&uid).and_then(|k| k.gm_msgid)
            && self.by_gm.get(&id) == Some(&uid)
        {
            self.by_gm.remove(&id);
        }
    }

    pub(crate) fn get(&self, uid: NonZeroU32) -> Option<&Known> {
        self.by_uid.get(&uid)
    }

    pub(crate) fn get_mut(&mut self, uid: NonZeroU32) -> Option<&mut Known> {
        self.by_uid.get_mut(&uid)
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = (NonZeroU32, &Known)> {
        self.by_uid.iter().map(|(uid, k)| (*uid, k))
    }

    /// The UID of the Gmail message `id`.
    pub(crate) fn uid_of(&self, id: u64) -> Option<NonZeroU32> {
        self.by_gm.get(&id).copied()
    }

    /// The Gmail ids in this folder.
    pub(crate) fn gmail_ids(&self) -> impl Iterator<Item = u64> {
        self.by_gm.keys().copied()
    }
}

/// Trash and Spam: a message there has no other copy.
pub(crate) fn holds_alone(special: Option<SpecialUse>) -> bool {
    matches!(special, Some(SpecialUse::Trash | SpecialUse::Junk))
}

/// The [`rank`] of INBOX.
pub(crate) const INBOX_RANK: u8 = 3;

/// The order in which a folder's copy is the canonical one: Drafts (the send engine tracks a draft by that key), All
/// Mail, Trash or Spam, INBOX, Sent, other labels. Equal ranks are ordered by folder id.
pub(crate) fn rank(folder: &Folder) -> u8 {
    match folder.special {
        Some(SpecialUse::Drafts) => 0,
        Some(SpecialUse::All) => 1,
        s if holds_alone(s) => 2,
        _ if folder.name.is_inbox() => INBOX_RANK,
        Some(SpecialUse::Sent) => 4,
        _ => 5,
    }
}

/// The order in which one run reads the folders. A message seen under a label is read in All Mail (or, moved
/// meanwhile, in Trash) later in the same run, so mail that arrives during the run gets no key of a mere label.
pub(crate) fn read_turn(folder: &Folder) -> u8 {
    match rank(folder) {
        1 => 1,
        0 | 2 => 2,
        _ => 0,
    }
}

/// One copy of a Gmail message.
#[derive(Clone, Copy, Debug)]
pub(crate) struct GmailCopy {
    pub(crate) key: ImapKey,
    pub(crate) known: Known,
}

/// The copies of the Gmail message `id`, the canonical one first. `gone` holds copies that left since they were read.
pub(crate) fn copies(
    account: MailboxAccountId,
    folders: &BTreeMap<FolderId, Folder>,
    gone: &BTreeSet<(FolderId, NonZeroU32)>,
    id: u64,
) -> Vec<GmailCopy> {
    let mut found: Vec<(u8, GmailCopy)> = folders
        .iter()
        .filter_map(|(folder, f)| {
            let uid = f
                .known
                .uid_of(id)
                .filter(|u| !gone.contains(&(*folder, *u)))?;
            let key = ImapKey {
                account,
                folder: *folder,
                uidvalidity: f.cursor?.uidvalidity,
                uid,
                gm_msgid: Some(id),
            };
            let known = *f.known.get(uid)?;
            Some((rank(f), GmailCopy { key, known }))
        })
        .collect();
    // Stable: the map is in folder id order.
    found.sort_by_key(|(rank, _)| *rank);
    found.into_iter().map(|(_, copy)| copy).collect()
}

/// Copies of the Gmail message `id` remembered in the `unreadable` folders (P20.12) that the folders read in this run
/// contradict. A message is either in All Mail or in Trash or Spam, never in both; with All Mail hidden from IMAP nothing
/// can be concluded.
pub(crate) fn outdated(
    folders: &BTreeMap<FolderId, Folder>,
    unreadable: &BTreeSet<FolderId>,
    id: u64,
) -> Vec<(FolderId, NonZeroU32)> {
    let Some(all) = folders
        .values()
        .find(|f| f.special == Some(SpecialUse::All))
    else {
        return Vec::new();
    };
    let in_all = all.known.uid_of(id).is_some();
    unreadable
        .iter()
        .filter_map(|folder| {
            let f = folders.get(folder)?;
            (holds_alone(f.special) == in_all).then_some((*folder, f.known.uid_of(id)?))
        })
        .collect()
}

/// Whether the canonical key of a message is not known, because it is a draft and Drafts could not be read (P20.12).
/// It is left out then: its row stays as it is until Drafts is read.
pub(crate) fn draft_out_of_sight(
    folders: &BTreeMap<FolderId, Folder>,
    unreadable: &BTreeSet<FolderId>,
    copies: &[GmailCopy],
) -> bool {
    let special = |id: &FolderId| folders.get(id).and_then(|f| f.special);
    copies.first().is_some_and(|c| {
        c.known.flags.draft
            && special(&c.key.folder) != Some(SpecialUse::Drafts)
            && !holds_alone(special(&c.key.folder))
    }) && unreadable
        .iter()
        .any(|id| special(id) == Some(SpecialUse::Drafts))
}

/// The `X-GM-LABELS` value that names the folder's label in a search.
pub(crate) fn label(folder: &Folder) -> Vec<u8> {
    match folder.special {
        _ if folder.name.is_inbox() => b"\\Inbox".to_vec(),
        Some(SpecialUse::Sent) => b"\\Sent".to_vec(),
        Some(SpecialUse::Flagged) => b"\\Starred".to_vec(),
        Some(SpecialUse::Important) => b"\\Important".to_vec(),
        _ => folder.name.as_bytes().to_vec(),
    }
}
