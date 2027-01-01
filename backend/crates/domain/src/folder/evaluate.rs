// SPDX-License-Identifier: AGPL-3.0-only
//! Which message a filter lets in (docs/product/folders.md, "The filter").

use super::{
    FolderDefinition, Row, Sender, SenderEntry, Window, address, domain, fold, in_domain, is_space,
    local_part, trimmed, whole_second,
};
use crate::id::{FilterEntryId, MailboxAccountId};
use crate::mail::Timestamp;
use std::fmt;

/// An address read from a mail header. The host is as good as it came: a sender outside the rules for a filter
/// value (`a@x_y.firma.example`) still belongs to its domain.
#[derive(Clone)]
struct MailAddress {
    whole: String,
    host_at: usize,
}

impl MailAddress {
    /// `None` when the text holds no address: known, and empty.
    fn read(text: &str) -> Option<Self> {
        let text = trimmed(text);
        if let Some(a) = address(text) {
            let host_at = a.rfind('@')? + 1;
            return Some(Self { whole: a, host_at });
        }
        let (local, host) = text.split_once('@')?;
        let junk = |c: char| is_space(c) || matches!(c, '@' | '<' | '>');
        if local.is_empty() || host.is_empty() || local.contains(junk) || host.contains(junk) {
            return None;
        }
        let host = if host.is_ascii() {
            host.to_ascii_lowercase()
        } else {
            domain(host)?
        };
        let local = local_part(local);
        Some(Self {
            host_at: local.len() + 1,
            whole: format!("{local}@{host}"),
        })
    }

    fn is(&self, s: &Sender) -> bool {
        match s {
            Sender::Address(a) => *a == self.whole,
            Sender::Domain(d) => in_domain(&self.whole[self.host_at..], d),
        }
    }
}

/// What is known of a message. A fact that was not given is **unknown** (no envelope yet); an empty sender, subject
/// or recipient list is known and empty. Never logged.
#[derive(Clone)]
pub struct Facts {
    account: MailboxAccountId,
    received_at: Timestamp,
    from: Option<Option<MailAddress>>,
    to_cc: Option<Vec<MailAddress>>,
    subject: Option<String>,
    has_attachment: Option<bool>,
    size: Option<u64>,
}

impl Facts {
    /// The two facts that are always known.
    pub fn new(account: MailboxAccountId, received_at: Timestamp) -> Self {
        Self {
            account,
            received_at: whole_second(received_at),
            from: None,
            to_cc: None,
            subject: None,
            has_attachment: None,
            size: None,
        }
    }

    /// The sender's address without its name; "" when the header has none.
    pub fn with_from(mut self, address: &str) -> Self {
        self.from = Some(MailAddress::read(address));
        self
    }

    /// The addresses in To and Cc.
    pub fn with_to_cc<'a>(mut self, addresses: impl IntoIterator<Item = &'a str>) -> Self {
        self.to_cc = Some(
            addresses
                .into_iter()
                .filter_map(MailAddress::read)
                .collect(),
        );
        self
    }

    /// The decoded subject; "" when there is none.
    pub fn with_subject(mut self, subject: &str) -> Self {
        self.subject = Some(fold(subject));
        self
    }

    /// Whether the message has an attachment.
    pub fn with_attachment(mut self, has: bool) -> Self {
        self.has_attachment = Some(has);
        self
    }

    /// The size in bytes.
    pub fn with_size(mut self, bytes: u64) -> Self {
        self.size = Some(bytes);
        self
    }
}

impl fmt::Debug for Facts {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Facts")
            .field("account", &self.account)
            .field("received_at", &self.received_at)
            .finish_non_exhaustive()
    }
}

/// The entry that decided. Its text is the one of the example files.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decider {
    /// An entry of the sender list, by its index.
    Sender(usize),
    /// A card.
    Card(FilterEntryId),
    /// A sender under "Except", by its index.
    ExceptSender(usize),
    /// A row under "Except" that matches or is unknown.
    ExceptRow(FilterEntryId),
    /// The filter was paused when the message came.
    Paused,
}

impl fmt::Display for Decider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Sender(i) => write!(f, "sender:{i}"),
            Self::Card(id) => write!(f, "card:{id}"),
            Self::ExceptSender(i) => write!(f, "except_sender:{i}"),
            Self::ExceptRow(id) => write!(f, "except_row:{id}"),
            Self::Paused => f.write_str("paused"),
        }
    }
}

/// Whether a filter lets a message in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// It does, by this entry.
    In(Decider),
    /// It does not: this entry keeps it out, or nothing lets it in.
    Out(Option<Decider>),
}

/// `None` is unknown. "Or": one yes is yes; otherwise one unknown is unknown.
fn any(answers: impl IntoIterator<Item = Option<bool>>) -> Option<bool> {
    let mut all_known = true;
    for a in answers {
        match a {
            Some(true) => return Some(true),
            Some(false) => {}
            None => all_known = false,
        }
    }
    all_known.then_some(false)
}

/// "And": one no is no; otherwise one unknown is unknown.
fn all(answers: impl IntoIterator<Item = Option<bool>>) -> Option<bool> {
    any(answers.into_iter().map(|a| a.map(|b| !b))).map(|b| !b)
}

fn row_matches(row: &Row, f: &Facts) -> Option<bool> {
    match row {
        Row::From(v) => {
            let from = f.from.as_ref()?;
            Some(from.as_ref().is_some_and(|a| v.iter().any(|s| a.is(s))))
        }
        Row::ToCc(v) => {
            let to = f.to_cc.as_ref()?;
            Some(to.iter().any(|a| v.iter().any(|s| a.is(s))))
        }
        Row::Subject(v) => {
            let subject = f.subject.as_ref()?;
            Some(v.iter().any(|t| subject.contains(&t.folded)))
        }
        Row::HasAttachment(want) => f.has_attachment.map(|has| has == *want),
        Row::LargerThan(n) => f.size.map(|size| size > *n),
        Row::Account(v) => Some(v.contains(&f.account)),
    }
}

/// The closest entry that counts at `t` and matches: an address before a domain, the longer domain first.
fn closest(
    list: &[SenderEntry],
    t: Timestamp,
    matches: impl Fn(&Sender) -> bool,
) -> Option<(usize, &Sender)> {
    list.iter()
        .enumerate()
        .filter(|(_, e)| e.window.holds(t) && matches(&e.sender))
        .map(|(i, e)| (i, &e.sender))
        .max_by_key(|(_, s)| s.rank())
}

/// Whether the filter lets the message in, and the entry that decided. `paused_at`: the filter counts only mail
/// received before it. It says nothing about Spam, Trash, Sent or placements; those belong to the query.
pub fn evaluate(d: &FolderDefinition, paused_at: Option<Timestamp>, f: &Facts) -> Verdict {
    let t = f.received_at;
    if paused_at.is_some_and(|p| t >= whole_second(p)) {
        return Verdict::Out(Some(Decider::Paused));
    }
    let from = f.from.as_ref();
    let is_from = |s: &Sender| matches!(from, Some(Some(a)) if a.is(s));
    let listed = closest(&d.senders, t, is_from);
    let card = || {
        d.cards.iter().find(|c| {
            c.window.holds(t) && all(c.rows.iter().map(|r| row_matches(r, f))) == Some(true)
        })
    };
    let way_in = match listed {
        Some((i, _)) => Decider::Sender(i),
        None => match card() {
            Some(c) => Decider::Card(c.id),
            None => return Verdict::Out(None),
        },
    };
    // A row under "Except" wins over everything, also over an address in the list.
    let mut unknown = None;
    for r in d.except_rows.iter().filter(|r| r.window.holds(t)) {
        match row_matches(&r.row, f) {
            Some(true) => return Verdict::Out(Some(Decider::ExceptRow(r.id))),
            Some(false) => {}
            None => unknown = unknown.or(Some(r.id)),
        }
    }
    // Sender against sender: the closer one wins. A card never wins over a sender under "Except".
    let except = match from {
        Some(_) => closest(&d.except_senders, t, is_from)
            .filter(|(_, e)| listed.is_none_or(|(_, s)| s.rank() <= e.rank()))
            .map(|(i, _)| i),
        None => d.except_senders.iter().position(|e| e.window.holds(t)),
    };
    if let Some(i) = except {
        return Verdict::Out(Some(Decider::ExceptSender(i)));
    }
    match unknown {
        Some(id) => Verdict::Out(Some(Decider::ExceptRow(id))),
        None => Verdict::In(way_in),
    }
}

impl FolderDefinition {
    /// Whether the filter can let in a message of this sender (for a domain: of somebody there) received inside
    /// `during`, also through a card with more rows. Rows without a sender are not looked at: they can match.
    pub fn takes_sender(&self, who: &Sender, during: Window) -> bool {
        // The answer changes only where an entry starts or ends.
        let edges = |w: Window| [w.after, w.before].into_iter().flatten();
        let senders = self.senders.iter().chain(&self.except_senders);
        senders
            .map(|e| e.window)
            .chain(self.cards.iter().map(|c| c.window))
            .flat_map(edges)
            .chain([during.start()])
            .filter(|t| during.holds(*t))
            .any(|t| self.takes_sender_at(who, t))
    }

    fn takes_sender_at(&self, who: &Sender, t: Timestamp) -> bool {
        // An entry for a part of the domain is closer than every exception for the whole of it.
        let part = |s: &Sender| s != who && who.covers(s);
        if closest(&self.senders, t, part).is_some() {
            return true;
        }
        let listed = closest(&self.senders, t, |s| s.covers(who));
        let except = closest(&self.except_senders, t, |s| s.covers(who));
        match (listed, except) {
            (Some((_, s)), Some((_, e))) => s.rank() > e.rank(),
            (Some(_), None) => true,
            (None, Some(_)) => false,
            (None, None) => self.cards.iter().any(|c| {
                c.window.holds(t)
                    && c.rows.iter().all(|r| match r {
                        Row::From(v) => v.iter().any(|s| s.covers(who) || who.covers(s)),
                        _ => true,
                    })
            }),
        }
    }
}
