// SPDX-License-Identifier: AGPL-3.0-only
//! Server-side search fallback (P7.07, blueprint §7.5): `UID SEARCH` with a structured query, or Gmail's
//! `X-GM-RAW` when the server has `X-GM-EXT-1`. Works on a mailbox opened read-only (`EXAMINE`): searching
//! never changes a flag (I-07).
//!
//! The query is a tree, never text spliced into a command: every user value is sent as an IMAP string
//! (quoted or a literal), so a value such as `x" OR ALL` or one with CRLF cannot change the command. A
//! non-ASCII value adds `CHARSET UTF-8`. Results are UIDs of the selected mailbox's epoch; both the classic
//! `SEARCH` response and `ESEARCH` (RFC 4731, IMAP4rev2) are read, and only the newest `limit` UIDs are kept
//! (a response's UID ranges are never expanded beyond that).

use std::num::NonZeroU32;

use crate::error::{ImapError, Result};
use crate::parse::{Status, Untagged};
use crate::session::{ImapSession, UidRange, refusal};
use crate::uidset::UidSet;
use crate::wire::Arg;

/// Deepest query tree accepted (a hostile or buggy client cannot build an unbounded command).
const MAX_DEPTH: usize = 8;
/// Most keys in one query.
const MAX_KEYS: usize = 64;

/// A calendar date for `SINCE` / `BEFORE` (RFC 3501 `date`: day-month-year, no time zone).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct SearchDate {
    year: u16,
    month: u8,
    day: u8,
}

impl SearchDate {
    /// A valid Gregorian date between years 1 and 9999, or `None`.
    pub fn new(year: u16, month: u8, day: u8) -> Option<Self> {
        if !(1..=9999).contains(&year) || !(1..=12).contains(&month) || day == 0 {
            return None;
        }
        let leap =
            (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400);
        let days = match month {
            2 if leap => 29,
            2 => 28,
            4 | 6 | 9 | 11 => 30,
            _ => 31,
        };
        (day <= days).then_some(Self { year, month, day })
    }

    fn imap(self) -> String {
        const M: [&str; 12] = [
            "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
        ];
        format!(
            "{}-{}-{}",
            self.day,
            M[usize::from(self.month - 1)],
            self.year
        )
    }
}

/// One search criterion. How text criteria match is the server's choice: RFC 9051 asks for case-insensitive
/// substrings, full-text servers (Stalwart) match whole words and index new mail asynchronously.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SearchQuery {
    /// Every message.
    All,
    /// Header or body text (`TEXT`).
    Text(String),
    /// Body text (`BODY`).
    Body(String),
    /// `SUBJECT`.
    Subject(String),
    /// `FROM`.
    From(String),
    /// `TO`.
    To(String),
    /// `CC`.
    Cc(String),
    /// Internal date on or after (`SINCE`).
    Since(SearchDate),
    /// Internal date before (`BEFORE`).
    Before(SearchDate),
    /// `SEEN` (`true`) or `UNSEEN` (`false`).
    Seen(bool),
    /// `FLAGGED` or `UNFLAGGED`.
    Flagged(bool),
    /// `UID n:m`: the UID is in this range.
    Uids(UidRange),
    /// `UNDELETED`: not marked `\Deleted`.
    Undeleted,
    /// `LARGER n` (octets).
    Larger(u32),
    /// `SMALLER n` (octets).
    Smaller(u32),
    /// Every criterion matches.
    And(Vec<SearchQuery>),
    /// Either matches.
    Or(Box<SearchQuery>, Box<SearchQuery>),
    /// Does not match.
    Not(Box<SearchQuery>),
    /// Gmail search syntax (`X-GM-RAW`, e.g. `has:attachment from:ana`); Gmail only.
    GmailRaw(String),
    /// The message with this Gmail id (`X-GM-MSGID`); Gmail only.
    GmailMessageId(u64),
    /// Carries this Gmail label (`X-GM-LABELS`: the folder name as the server spells it, or a system label such as
    /// `\Inbox`); Gmail only.
    GmailLabel(Vec<u8>),
}

/// One encoded token.
enum Tok {
    Raw(String),
    Str(Vec<u8>),
    Open,
    Close,
}

struct Encoder {
    toks: Vec<Tok>,
    keys: usize,
    non_ascii: bool,
    gmail_only: bool,
}

impl Encoder {
    fn key(&mut self, raw: &str) -> Result<()> {
        self.keys += 1;
        if self.keys > MAX_KEYS {
            return Err(ImapError::InvalidRequest);
        }
        self.toks.push(Tok::Raw(raw.to_owned()));
        Ok(())
    }

    fn text(&mut self, raw: &str, value: &str) -> Result<()> {
        self.key(raw)?;
        self.non_ascii |= !value.is_ascii();
        self.toks.push(Tok::Str(value.as_bytes().to_vec()));
        Ok(())
    }

    fn query(&mut self, q: &SearchQuery, depth: usize) -> Result<()> {
        if depth > MAX_DEPTH {
            return Err(ImapError::InvalidRequest);
        }
        match q {
            SearchQuery::All => self.key("ALL"),
            SearchQuery::Text(v) => self.text("TEXT", v),
            SearchQuery::Body(v) => self.text("BODY", v),
            SearchQuery::Subject(v) => self.text("SUBJECT", v),
            SearchQuery::From(v) => self.text("FROM", v),
            SearchQuery::To(v) => self.text("TO", v),
            SearchQuery::Cc(v) => self.text("CC", v),
            SearchQuery::Since(d) => self.key(&format!("SINCE {}", d.imap())),
            SearchQuery::Before(d) => self.key(&format!("BEFORE {}", d.imap())),
            SearchQuery::Seen(true) => self.key("SEEN"),
            SearchQuery::Seen(false) => self.key("UNSEEN"),
            SearchQuery::Flagged(true) => self.key("FLAGGED"),
            SearchQuery::Flagged(false) => self.key("UNFLAGGED"),
            SearchQuery::Uids(range) => self.key(&format!("UID {}", range.to_set())),
            SearchQuery::Undeleted => self.key("UNDELETED"),
            SearchQuery::Larger(n) => self.key(&format!("LARGER {n}")),
            SearchQuery::Smaller(n) => self.key(&format!("SMALLER {n}")),
            SearchQuery::And(qs) => {
                if qs.is_empty() {
                    return self.key("ALL");
                }
                // A parenthesized list is one search key (RFC 3501 §6.4.4), so `And` nests under OR/NOT.
                self.toks.push(Tok::Open);
                for q in qs {
                    self.query(q, depth + 1)?;
                }
                self.toks.push(Tok::Close);
                Ok(())
            }
            SearchQuery::Or(a, b) => {
                self.key("OR")?;
                self.query(a, depth + 1)?;
                self.query(b, depth + 1)
            }
            SearchQuery::Not(a) => {
                self.key("NOT")?;
                self.query(a, depth + 1)
            }
            SearchQuery::GmailRaw(v) => {
                self.gmail_only = true;
                self.text("X-GM-RAW", v)
            }
            SearchQuery::GmailMessageId(id) => {
                self.gmail_only = true;
                self.key(&format!("X-GM-MSGID {id}"))
            }
            SearchQuery::GmailLabel(label) => {
                self.gmail_only = true;
                self.key("X-GM-LABELS")?;
                self.non_ascii |= !label.is_ascii();
                self.toks.push(Tok::Str(label.clone()));
                Ok(())
            }
        }
    }
}

/// The UIDs a search found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchResult {
    /// The epoch the UIDs belong to (the selected mailbox's UIDVALIDITY).
    pub uidvalidity: NonZeroU32,
    /// The newest `limit` matches, ascending.
    pub uids: Vec<NonZeroU32>,
    /// How many messages matched in total.
    pub total: u64,
}

impl SearchResult {
    /// Whether matches beyond `limit` were left out.
    pub fn truncated(&self) -> bool {
        self.total > self.uids.len() as u64
    }
}

impl ImapSession {
    /// Runs `UID SEARCH` for `query` in the selected (examined or selected) mailbox and returns the newest
    /// `limit` UIDs. A Gmail query on a server without `X-GM-EXT-1` is [`ImapError::Unsupported`].
    pub async fn search(&mut self, query: &SearchQuery, limit: usize) -> Result<SearchResult> {
        self.search_below(query, limit, None).await
    }

    /// The UID of the Gmail message `id` (`X-GM-MSGID`) in the selected mailbox, `None` when it is not there.
    pub async fn find_gmail_message(&mut self, id: u64) -> Result<Option<NonZeroU32>> {
        let found = self.search(&SearchQuery::GmailMessageId(id), 1).await?;
        Ok(found.uids.last().copied())
    }

    /// Whether the selected mailbox has a message with this UID.
    pub(crate) async fn has_message(&mut self, uid: NonZeroU32) -> Result<bool> {
        let n = uid.to_string();
        let done = self
            .command(&[Arg::Raw("UID SEARCH UID"), Arg::Raw(&n)])
            .await?;
        if done.status != Status::Ok {
            return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
        }
        Ok(done.untagged.iter().any(|u| match u {
            Untagged::Search(set) => set.contains(uid),
            Untagged::Esearch {
                uid: true,
                all: Some(all),
                ..
            } => all.contains(uid),
            _ => false,
        }))
    }

    /// [`ImapSession::search`] restricted to UIDs strictly below `below` (all UIDs without one): the next page
    /// of a search whose previous page ended at `below`. `total` counts the matches below `below`.
    pub async fn search_below(
        &mut self,
        query: &SearchQuery,
        limit: usize,
        below: Option<NonZeroU32>,
    ) -> Result<SearchResult> {
        self.require_auth()?;
        let (_, state) = self.selected.clone().ok_or(ImapError::NotSelected)?;
        let mut enc = Encoder {
            toks: Vec::new(),
            keys: 0,
            non_ascii: false,
            gmail_only: false,
        };
        enc.query(query, 0)?;
        if enc.gmail_only && !self.caps.gmail() {
            return Err(ImapError::Unsupported);
        }
        let mut args = vec![Arg::Raw("UID SEARCH")];
        if enc.non_ascii {
            args.push(Arg::Raw("CHARSET UTF-8"));
        }
        args.extend(enc.toks.iter().map(|t| match t {
            Tok::Raw(r) => Arg::Raw(r),
            Tok::Str(s) => Arg::Str(s),
            Tok::Open => Arg::Open,
            Tok::Close => Arg::Close,
        }));
        let done = self.command(&args).await?;
        if done.status != Status::Ok {
            // `[BADCHARSET]` and the like: the server cannot run this query.
            return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
        }
        let mut found = UidSet::default();
        let mut count = None;
        for u in &done.untagged {
            match u {
                Untagged::Search(set) => found.extend(set),
                Untagged::Esearch {
                    uid: true,
                    all,
                    count: c,
                } => {
                    if let Some(all) = all {
                        found.extend(all);
                    }
                    count = count.or(*c);
                }
                _ => {}
            }
        }
        let total = match below {
            // ESEARCH `COUNT` covers every match; below a bound only the set can be counted.
            Some(b) => {
                found = found.below(b);
                found.len()
            }
            None => found.len().max(count.unwrap_or(0)),
        };
        Ok(SearchResult {
            uidvalidity: state.uidvalidity,
            uids: found.highest(limit),
            total,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode(q: &SearchQuery) -> Result<String> {
        let mut enc = Encoder {
            toks: Vec::new(),
            keys: 0,
            non_ascii: false,
            gmail_only: false,
        };
        enc.query(q, 0)?;
        Ok(enc
            .toks
            .iter()
            .map(|t| match t {
                Tok::Raw(r) => r.clone(),
                Tok::Str(s) => format!("<{}>", String::from_utf8_lossy(s)),
                Tok::Open => "(".into(),
                Tok::Close => ")".into(),
            })
            .collect::<Vec<_>>()
            .join(" "))
    }

    #[test]
    fn dates() {
        assert_eq!(SearchDate::new(2026, 12, 9).unwrap().imap(), "9-Dec-2026");
        assert_eq!(SearchDate::new(2024, 2, 29).unwrap().imap(), "29-Feb-2024");
        for (y, m, d) in [
            (2025, 2, 29),
            (1900, 2, 29),
            (2026, 4, 31),
            (2026, 13, 1),
            (0, 1, 1),
            (2026, 1, 0),
        ] {
            assert!(SearchDate::new(y, m, d).is_none(), "{y}-{m}-{d}");
        }
        assert!(SearchDate::new(2000, 2, 29).is_some());
    }

    #[test]
    fn tree_encoding() {
        let q = SearchQuery::And(vec![
            SearchQuery::From("ana".into()),
            SearchQuery::Or(
                Box::new(SearchQuery::Seen(false)),
                Box::new(SearchQuery::Not(Box::new(SearchQuery::Flagged(true)))),
            ),
            SearchQuery::Since(SearchDate::new(2026, 1, 5).unwrap()),
        ]);
        assert_eq!(
            encode(&q).unwrap(),
            "( FROM <ana> OR UNSEEN NOT FLAGGED SINCE 5-Jan-2026 )" // tokens; wire glues the parens
        );
        assert_eq!(encode(&SearchQuery::And(vec![])).unwrap(), "ALL");
    }

    #[test]
    fn bounds() {
        let mut q = SearchQuery::All;
        for _ in 0..=MAX_DEPTH {
            q = SearchQuery::Not(Box::new(q));
        }
        assert_eq!(encode(&q), Err(ImapError::InvalidRequest));
        let wide = SearchQuery::And(vec![SearchQuery::Seen(true); MAX_KEYS + 1]);
        assert_eq!(encode(&wide), Err(ImapError::InvalidRequest));
    }
}
