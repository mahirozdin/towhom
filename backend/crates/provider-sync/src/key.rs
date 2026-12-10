// SPDX-License-Identifier: AGPL-3.0-only
//! The stored text of a provider key (`messages.provider_key`, ADR-0006 "Canonical IDs"; P8.07).
//!
//! * IMAP: `imap:<folder uuid>:<uidvalidity>:<uid>`, plus `:<X-GM-MSGID>` on Gmail.
//! * JMAP: `jmap:<Email id>` (the id byte for byte; it may itself contain `:`).
//!
//! The account is the row's `mailbox_account_id`, not part of the text. Sequence numbers and email
//! addresses never appear: the text is a provider identity, not content (I-06).

use std::num::NonZeroU32;

use domain::id::{FolderId, MailboxAccountId};
use domain::provider::{ImapKey, JmapKey, OpaqueId, ProviderKey};

/// Longest stored key text (`messages.provider_key` check).
pub const MAX_KEY_TEXT: usize = 1_100;

/// The stored text of `key`.
pub fn key_text(key: &ProviderKey) -> String {
    match key {
        ProviderKey::Imap(k) => match k.gm_msgid {
            Some(gm) => format!("imap:{}:{}:{}:{gm}", k.folder, k.uidvalidity, k.uid),
            None => format!("imap:{}:{}:{}", k.folder, k.uidvalidity, k.uid),
        },
        ProviderKey::Jmap(k) => format!("jmap:{}", k.email_id.as_str()),
    }
}

/// Parses a stored key text of `account` (`None` for anything [`key_text`] does not produce).
pub fn parse_key(account: MailboxAccountId, text: &str) -> Option<ProviderKey> {
    if text.len() > MAX_KEY_TEXT {
        return None;
    }
    if let Some(id) = text.strip_prefix("jmap:") {
        let email_id = OpaqueId::new(id).ok()?;
        return Some(ProviderKey::Jmap(JmapKey { account, email_id }));
    }
    let rest = text.strip_prefix("imap:")?;
    let parts: Vec<&str> = rest.split(':').collect();
    let (folder, uidvalidity, uid, gm) = match parts.as_slice() {
        [f, v, u] => (f, v, u, None),
        [f, v, u, g] => (f, v, u, Some(g)),
        _ => return None,
    };
    let number = |s: &str| -> Option<NonZeroU32> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) || s.starts_with('0') {
            return None;
        }
        s.parse().ok()
    };
    let gm_msgid = match gm {
        None => None,
        Some(g) if !g.is_empty() && g.bytes().all(|b| b.is_ascii_digit()) => {
            if g.len() > 1 && g.starts_with('0') {
                return None;
            }
            Some(g.parse().ok()?)
        }
        Some(_) => return None,
    };
    let folder: FolderId = folder.parse().ok()?;
    // Only the canonical (lower-case) UUID form round-trips.
    if folder.to_string() != parts[0] {
        return None;
    }
    Some(ProviderKey::Imap(ImapKey {
        account,
        folder,
        uidvalidity: number(uidvalidity)?,
        uid: number(uid)?,
        gm_msgid,
    }))
}
