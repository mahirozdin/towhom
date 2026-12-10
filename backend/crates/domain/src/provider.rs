// SPDX-License-Identifier: AGPL-3.0-only
//! Provider identity (blueprint §7.1, §7.5, §7.6; ADR-0006 "Canonical IDs").
//!
//! Provider IDs are opaque and never become ToWhom IDs. An IMAP message is identified by
//! `(account, folder, UIDVALIDITY, UID)` — sequence numbers are never persistent IDs — with Gmail's
//! `X-GM-MSGID` as an additional stable key. A JMAP message is identified by its opaque `Email` id.
//! Provider cursors (IMAP MODSEQ/UIDVALIDITY state, JMAP state strings) are opaque and stay on the
//! backend (I-03): [`OpaqueCursor`] does not print its value.

use std::fmt;
use std::num::NonZeroU32;

use crate::id::{FolderId, MailboxAccountId};

/// Why a provider value is rejected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderValueError {
    /// An opaque provider string must not be empty.
    Empty,
    /// Longer than [`MAX_OPAQUE_LEN`] bytes.
    TooLong,
    /// Contains a control character (never valid in IMAP/JMAP ids or state strings).
    Control,
}

impl fmt::Display for ProviderValueError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Empty => "provider value is empty",
            Self::TooLong => "provider value is too long",
            Self::Control => "provider value contains a control character",
        })
    }
}

impl std::error::Error for ProviderValueError {}

/// Upper bound for an opaque provider string (JMAP ids are at most 255 octets, RFC 8620 §1.2; state
/// strings and cursors get the same bound plus headroom).
pub const MAX_OPAQUE_LEN: usize = 1024;

fn check_opaque(value: &str) -> Result<(), ProviderValueError> {
    if value.is_empty() {
        Err(ProviderValueError::Empty)
    } else if value.len() > MAX_OPAQUE_LEN {
        Err(ProviderValueError::TooLong)
    } else if value.chars().any(char::is_control) {
        Err(ProviderValueError::Control)
    } else {
        Ok(())
    }
}

/// An IMAP message key that stays valid while the folder's UIDVALIDITY does not change.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ImapKey {
    /// The mailbox account.
    pub account: MailboxAccountId,
    /// The ToWhom folder the UID belongs to.
    pub folder: FolderId,
    /// The folder's UIDVALIDITY when the UID was read (RFC 9051: non-zero).
    pub uidvalidity: NonZeroU32,
    /// The message UID (RFC 9051: non-zero).
    pub uid: NonZeroU32,
    /// Gmail's `X-GM-MSGID`, stable across folders, when the server offers it.
    pub gm_msgid: Option<u64>,
}

impl ImapKey {
    /// `true` when `current_uidvalidity` differs from the one this key was read under: the key is
    /// stale and the folder needs a scoped re-map (ADR-0006).
    pub fn is_stale(&self, current_uidvalidity: NonZeroU32) -> bool {
        self.uidvalidity != current_uidvalidity
    }
}

/// An opaque provider string (JMAP id, provider thread id).
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct OpaqueId(String);

impl OpaqueId {
    /// Validates and wraps an opaque provider id.
    pub fn new(value: impl Into<String>) -> Result<Self, ProviderValueError> {
        let value = value.into();
        check_opaque(&value)?;
        Ok(Self(value))
    }

    /// The provider's value, byte for byte.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for OpaqueId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "OpaqueId({:?})", self.0)
    }
}

/// A JMAP message key.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct JmapKey {
    /// The mailbox account.
    pub account: MailboxAccountId,
    /// The JMAP `Email` id (immutable for the message's lifetime, RFC 8621 §4.1.1).
    pub email_id: OpaqueId,
}

/// The provider-side identity of one message, by protocol.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum ProviderKey {
    /// IMAP (including Gmail over IMAP).
    Imap(ImapKey),
    /// JMAP.
    Jmap(JmapKey),
}

impl ProviderKey {
    /// The mailbox account the key belongs to.
    pub fn account(&self) -> MailboxAccountId {
        match self {
            Self::Imap(k) => k.account,
            Self::Jmap(k) => k.account,
        }
    }
}

/// A provider thread id (Gmail `X-GM-THRID` as decimal text, JMAP `threadId`).
pub type ProviderThreadId = OpaqueId;

/// An opaque provider sync cursor. Its value is never shown in `Debug` output, logs or client
/// responses (I-03): clients only see ToWhom's own `change_seq` cursors.
#[derive(Clone, PartialEq, Eq)]
pub struct OpaqueCursor(String);

impl OpaqueCursor {
    /// Validates and wraps a provider cursor.
    pub fn new(value: impl Into<String>) -> Result<Self, ProviderValueError> {
        let value = value.into();
        check_opaque(&value)?;
        Ok(Self(value))
    }

    /// The raw value, for the adapter that issued it.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for OpaqueCursor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("OpaqueCursor(<redacted>)")
    }
}
