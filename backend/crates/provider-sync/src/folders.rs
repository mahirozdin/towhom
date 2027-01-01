// SPDX-License-Identifier: AGPL-3.0-only
//! Mailbox enumeration and the account's folder map (P8.07; blueprint §8.2 "on connect: mailbox
//! enumeration", ADR-0006).
//!
//! The adapter lists the provider's mailboxes (IMAP `LIST` + special-use, JMAP `Mailbox/get`) as
//! [`RemoteFolder`]s; the store turns that list into `folders` rows and hands back the [`FolderMap`]
//! (provider mailbox id → ToWhom [`FolderId`]) the adapters key messages with. A folder keeps its
//! ToWhom id while the provider keeps its id; a folder the provider no longer lists is tombstoned.

use std::collections::BTreeMap;
use std::num::NonZeroU32;

use domain::id::FolderId;
use domain::provider::OpaqueId;

/// A folder's role (`folders.role`): special-use or JMAP role.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum FolderRole {
    /// Inbox.
    Inbox,
    /// Sent.
    Sent,
    /// Drafts.
    Drafts,
    /// Trash.
    Trash,
    /// Junk / spam.
    Junk,
    /// Archive.
    Archive,
    /// All mail (Gmail).
    All,
    /// Flagged / starred.
    Flagged,
    /// Important (Gmail).
    Important,
}

impl FolderRole {
    /// The stored code.
    pub fn code(self) -> &'static str {
        match self {
            Self::Inbox => "inbox",
            Self::Sent => "sent",
            Self::Drafts => "drafts",
            Self::Trash => "trash",
            Self::Junk => "junk",
            Self::Archive => "archive",
            Self::All => "all",
            Self::Flagged => "flagged",
            Self::Important => "important",
        }
    }

    /// Parses a stored code.
    pub fn parse(code: &str) -> Option<Self> {
        [
            Self::Inbox,
            Self::Sent,
            Self::Drafts,
            Self::Trash,
            Self::Junk,
            Self::Archive,
            Self::All,
            Self::Flagged,
            Self::Important,
        ]
        .into_iter()
        .find(|r| r.code() == code)
    }
}

/// One mailbox as the provider lists it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteFolder {
    /// The provider's mailbox id (IMAP mailbox name, JMAP `Mailbox` id).
    pub provider_id: OpaqueId,
    /// Display name (a name longer than 1,024 bytes is cut at a character boundary; an empty one
    /// falls back to the provider id).
    pub name: String,
    /// The names from the root to the folder's own (P24.02); `None` = not known.
    pub path: Option<Vec<String>>,
    /// The provider id of the folder above (JMAP), also when that one is not listed; `None` = a root, or an IMAP
    /// mailbox, whose id holds its place.
    pub parent: Option<String>,
    /// Role, when the provider reports one.
    pub role: Option<FolderRole>,
    /// IMAP UIDVALIDITY (JMAP: none).
    pub uidvalidity: Option<NonZeroU32>,
}

impl RemoteFolder {
    /// The name as stored.
    pub(crate) fn stored_name(&self) -> String {
        let name = if self.name.is_empty() {
            self.provider_id.as_str()
        } else {
            self.name.as_str()
        };
        let mut end = name.len().min(1_024);
        while !name.is_char_boundary(end) {
            end -= 1;
        }
        name[..end].to_owned()
    }

    /// The path as stored: `None` unless it has 1 to 64 names of 1 to 1,024 bytes (`folders_path_check`).
    pub(crate) fn stored_path(&self) -> Option<&[String]> {
        self.path.as_deref().filter(|p| {
            (1..=64).contains(&p.len()) && p.iter().all(|n| (1..=1_024).contains(&n.len()))
        })
    }
}

/// Provider mailbox id → ToWhom folder id of one account (live folders only).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FolderMap(BTreeMap<String, FolderId>);

impl FolderMap {
    /// The folder of a provider mailbox id.
    pub fn get(&self, provider_id: &str) -> Option<FolderId> {
        self.0.get(provider_id).copied()
    }

    /// Number of live folders.
    pub fn len(&self) -> usize {
        self.0.len()
    }

    /// `true` without folders.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// `(provider id, folder)` pairs, by provider id.
    pub fn iter(&self) -> impl Iterator<Item = (&str, FolderId)> {
        self.0.iter().map(|(k, v)| (k.as_str(), *v))
    }

    pub(crate) fn insert(&mut self, provider_id: String, folder: FolderId) {
        self.0.insert(provider_id, folder);
    }
}

/// A map read back from the stored live folders (the API process opens an account with the map the worker keeps).
impl FromIterator<(String, FolderId)> for FolderMap {
    fn from_iter<I: IntoIterator<Item = (String, FolderId)>>(iter: I) -> Self {
        Self(iter.into_iter().collect())
    }
}

/// What a folder enumeration changed (one change event each).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct FolderChanges {
    /// New folders.
    pub created: u32,
    /// Renamed, re-roled, moved under another parent (or a parent renamed) or UIDVALIDITY changed.
    pub updated: u32,
    /// No longer listed (tombstoned).
    pub deleted: u32,
    /// Listed as before.
    pub unchanged: u32,
}
