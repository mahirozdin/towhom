// SPDX-License-Identifier: AGPL-3.0-only
//! Mailboxes from `LIST` with special-use attributes (RFC 6154), and the per-mailbox identity state from
//! `EXAMINE` (UIDVALIDITY).

use std::fmt;
use std::num::NonZeroU32;

use crate::parse::decode_mutf7;

/// RFC 6154 special use (plus Gmail's `\Important`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum SpecialUse {
    /// `\All` (Gmail "All Mail").
    All,
    /// `\Archive`.
    Archive,
    /// `\Drafts`.
    Drafts,
    /// `\Flagged`.
    Flagged,
    /// `\Junk`.
    Junk,
    /// `\Sent`.
    Sent,
    /// `\Trash`.
    Trash,
    /// `\Important` (RFC 8457).
    Important,
}

impl SpecialUse {
    /// The special use an attribute names, if any (any case).
    pub fn from_attribute(attr: &str) -> Option<Self> {
        Some(match attr.to_ascii_lowercase().as_str() {
            "\\all" | "\\allmail" => Self::All,
            "\\archive" => Self::Archive,
            "\\drafts" => Self::Drafts,
            "\\flagged" | "\\starred" => Self::Flagged,
            "\\junk" | "\\spam" => Self::Junk,
            "\\sent" => Self::Sent,
            "\\trash" => Self::Trash,
            "\\important" => Self::Important,
            _ => return None,
        })
    }
}

/// A mailbox name exactly as the server spells it (mUTF-7, or UTF-8 once `UTF8=ACCEPT` is enabled). It is
/// what commands send back; [`Mailbox::display_name`] is for people. `Debug` prints only its length
/// (folder names can be personal).
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct MailboxName(Vec<u8>);

impl MailboxName {
    /// A name as the server spells it.
    pub fn new(raw: impl Into<Vec<u8>>) -> Self {
        Self(raw.into())
    }

    /// The raw octets.
    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }

    /// `INBOX` in any case (RFC 3501 §5.1: case-insensitive).
    pub fn is_inbox(&self) -> bool {
        self.0.eq_ignore_ascii_case(b"INBOX")
    }
}

impl fmt::Debug for MailboxName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "MailboxName(<{} bytes>)", self.0.len())
    }
}

/// One `LIST` entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mailbox {
    name: MailboxName,
    delimiter: Option<char>,
    attributes: Vec<String>,
    special_use: Option<SpecialUse>,
}

impl Mailbox {
    pub(crate) fn from_list(attributes: Vec<String>, delimiter: Option<u8>, name: Vec<u8>) -> Self {
        let name = MailboxName(name);
        let special_use = attributes
            .iter()
            .find_map(|a| SpecialUse::from_attribute(a));
        Self {
            name,
            delimiter: delimiter.map(char::from),
            attributes,
            special_use,
        }
    }

    /// Test-only: an entry as a `LIST` with these attributes and `/` as delimiter would give it.
    #[cfg(feature = "test-support")]
    pub fn new_for_test(name: MailboxName, attributes: &[&str]) -> Self {
        Self::from_list(
            attributes.iter().map(|a| (*a).to_owned()).collect(),
            Some(b'/'),
            name.0,
        )
    }

    /// The name to send in commands.
    pub fn name(&self) -> &MailboxName {
        &self.name
    }

    /// The name for people: `INBOX` for the inbox, mUTF-7 decoded, raw when it does not decode.
    pub fn display_name(&self) -> String {
        if self.name.is_inbox() {
            return "INBOX".to_owned();
        }
        readable(&self.name.0)
    }

    /// The names from the root to this mailbox, for people (P24.02): the raw name split at the delimiter, then each
    /// part decoded. `None` when a part is empty.
    pub fn path(&self) -> Option<Vec<String>> {
        if self.name.is_inbox() {
            return Some(vec!["INBOX".to_owned()]);
        }
        let parts: Vec<String> = match self.delimiter {
            Some(d) => (self.name.0)
                .split(|b| char::from(*b) == d)
                .map(readable)
                .collect(),
            None => vec![readable(&self.name.0)],
        };
        (!parts.iter().any(String::is_empty)).then_some(parts)
    }

    /// Hierarchy delimiter (`None` for a flat namespace).
    pub fn delimiter(&self) -> Option<char> {
        self.delimiter
    }

    /// The `LIST` attributes as sent.
    pub fn attributes(&self) -> &[String] {
        &self.attributes
    }

    /// The RFC 6154 special use, when the server marks one.
    pub fn special_use(&self) -> Option<SpecialUse> {
        self.special_use
    }

    /// `false` for `\Noselect` / `\NonExistent` entries (hierarchy placeholders such as Gmail's `[Gmail]`).
    pub fn selectable(&self) -> bool {
        !self.attributes.iter().any(|a| {
            a.eq_ignore_ascii_case("\\Noselect") || a.eq_ignore_ascii_case("\\NonExistent")
        })
    }
}

/// A name or a part of one for people: mUTF-7 decoded, raw when it does not decode.
fn readable(raw: &[u8]) -> String {
    decode_mutf7(raw).unwrap_or_else(|| String::from_utf8_lossy(raw).into_owned())
}

/// What `EXAMINE` reports about a mailbox: the identity epoch and counters.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MailboxState {
    /// UIDVALIDITY: every key read under another value is stale (ADR-0006).
    pub uidvalidity: NonZeroU32,
    /// The next UID the server will assign, when reported.
    pub uidnext: Option<u32>,
    /// Number of messages.
    pub exists: u32,
    /// CONDSTORE `HIGHESTMODSEQ`, when reported (`None` also for `NOMODSEQ`).
    pub highest_modseq: Option<u64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(delimiter: Option<u8>, name: &str) -> Option<Vec<String>> {
        Mailbox::from_list(Vec::new(), delimiter, name.as_bytes().to_vec()).path()
    }

    fn parts(p: &[&str]) -> Option<Vec<String>> {
        Some(p.iter().map(|s| (*s).to_owned()).collect())
    }

    #[test]
    fn a_name_is_split_at_the_delimiter_of_the_server_and_then_decoded() {
        // mUTF-7 of "\u{130}\u{15f}" is "&ATABXw-", of "\u{15e}irket" "&AV4-irket".
        for (delimiter, name) in [(b'/', "&ATABXw-/Fatura"), (b'.', "&ATABXw-.Fatura")] {
            assert_eq!(
                path(Some(delimiter), name),
                parts(&["\u{130}\u{15f}", "Fatura"])
            );
        }
        assert_eq!(
            path(Some(b'/'), "&ATABXw-/&AV4-irket"),
            parts(&["\u{130}\u{15f}", "\u{15e}irket"])
        );
        // The names as they are once UTF8=ACCEPT is on, and a character that is not this server's delimiter.
        assert_eq!(
            path(Some(b'/'), "\u{130}\u{15f}/a.b"),
            parts(&["\u{130}\u{15f}", "a.b"])
        );
        assert_eq!(path(None, "a/b"), parts(&["a/b"]));
        assert_eq!(path(Some(b'/'), "inbox"), parts(&["INBOX"]));
        assert_eq!(
            path(Some(b'.'), "INBOX.Faturalar"),
            parts(&["INBOX", "Faturalar"])
        );
    }

    #[test]
    fn a_name_with_an_empty_part_has_no_path() {
        for name in ["", "a//b", "/a", "a/"] {
            assert_eq!(path(Some(b'/'), name), None, "{name:?}");
        }
    }
}
