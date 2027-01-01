// SPDX-License-Identifier: AGPL-3.0-only
//! A folder of the user: its filter, which messages the filter lets in, and the operations that change folders
//! (P25.01; ADR-0037, `contracts/folder-schema/`, docs/product/folders.md).
//!
//! [`FolderDefinition::parse`] is the one entry point for a filter sent by a client: strict, bounded JSON and a
//! closed set of fields ([`FIELDS`]). A filter is data: no value is a pattern, SQL text or code. [`evaluate`] says
//! whether a filter lets a message in and which entry decided; [`apply`], [`replay`] and [`undo`] change the
//! folders and placements of one user. Everything here is pure: no database and no clock. The client has the same
//! functions and runs the same example files; neither side may differ from them.
//!
//! What is not known does not match ([`Facts`]). Spam, Trash, Primary and pins belong to the query, not to the
//! filter. Nothing here is classification (I-05) and nothing names a provider action (I-07).
//!
//! A filter holds addresses and words of the user: errors carry a code and a path of keys and indices, and `Debug`
//! shows counts only.

mod evaluate;
mod operations;
mod payload;

pub use crate::strict_json::TenantScope;
pub use evaluate::{Decider, Facts, Verdict, evaluate};
pub use operations::{
    Applied, Change, Entry, Folder, FolderState, MAX_OPERATION_CHANGES, MAX_OPERATION_MESSAGES,
    OPERATION_CHANGES, Operation, Pin, Place, Refusal, apply, replay, undo,
};
pub use payload::{changes_from_json, changes_to_json};

use crate::id::{FilterEntryId, MailboxAccountId};
use crate::mail::Timestamp;
use crate::strict_json::{
    Json, Path, Reader, Shape, ShapeError, as_arr, as_str, get, members, parse_instant, require,
    write_instant, write_str,
};
use idna::AsciiDenyList;
use std::collections::HashSet;
use std::fmt::{self, Write as _};
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;
use unicode_normalization::char::is_combining_mark;

/// Largest filter text in bytes, as sent and in its canonical form.
pub const MAX_DEFINITION_BYTES: usize = 64 * 1024;
/// Deepest raw JSON nesting the reader accepts.
pub const MAX_JSON_DEPTH: usize = 16;
/// Most senders in one filter, the sender list and "Except" together.
pub const MAX_SENDERS: usize = 500;
/// Most cards in one filter.
pub const MAX_CARDS: usize = 16;
/// Most rows in one card, and most rows under "Except".
pub const MAX_ROWS: usize = 8;
/// Most values in one row.
pub const MAX_VALUES: usize = 50;
/// Largest number of bytes in a size row: the largest whole number every client can hold.
pub const MAX_SIZE_BYTES: u64 = (1 << 53) - 1;
/// Longest address (RFC 5321 path limit).
pub const MAX_ADDRESS_CHARS: usize = 254;
/// Longest domain in its ASCII form.
pub const MAX_DOMAIN_CHARS: usize = 253;
/// Most folders of one user.
pub const MAX_FOLDERS: usize = 200;
/// Longest folder name in characters.
pub const MAX_NAME_CHARS: usize = 80;
/// Most pinned folders of one user.
pub const MAX_PINNED: usize = 8;

/// The fields of a row, in the order of the schema. Only a card can hold a `from` row.
pub const FIELDS: &[&str] = &[
    "from",
    "to_cc",
    "subject",
    "has_attachment",
    "size",
    "account",
];

/// Why a filter was refused. [`ErrorKind::code`] is the stable wire code.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ErrorKind {
    /// Longer than [`MAX_DEFINITION_BYTES`].
    TooLarge,
    /// Not valid JSON (or not UTF-8).
    Syntax,
    /// JSON nested deeper than [`MAX_JSON_DEPTH`].
    JsonTooDeep,
    /// The same key twice in one object.
    DuplicateKey,
    /// A key outside the schema.
    UnknownKey,
    /// A required key is absent.
    MissingKey,
    /// A value of the wrong JSON type.
    WrongType,
    /// A row field outside [`FIELDS`].
    UnknownField,
    /// A value outside its range or format.
    InvalidValue,
    /// Not a mail address.
    InvalidAddress,
    /// Not a domain with at least two labels.
    InvalidDomain,
    /// A subject text that is empty, folds to nothing or holds control characters.
    InvalidText,
    /// A card without a row.
    EmptyCard,
    /// A row without a value.
    EmptyRow,
    /// The same value twice in one row, or in one sender list at overlapping times.
    DuplicateValue,
    /// The same ID on two cards or "Except" rows.
    DuplicateId,
    /// The same sender in the list and under "Except" at overlapping times.
    ValueInBoth,
    /// A `from` row that is not joined to another field: its values belong into a sender list.
    SenderOnlyCard,
    /// More than [`MAX_SENDERS`].
    TooManySenders,
    /// More than [`MAX_CARDS`].
    TooManyCards,
    /// More than [`MAX_ROWS`].
    TooManyRows,
    /// More than [`MAX_VALUES`].
    TooManyValues,
    /// An account that is not granted to the caller (unknown or another tenant's: indistinguishable).
    AccountNotGranted,
}

impl ErrorKind {
    /// Every kind, in declaration order.
    pub const ALL: &'static [Self] = &[
        Self::TooLarge,
        Self::Syntax,
        Self::JsonTooDeep,
        Self::DuplicateKey,
        Self::UnknownKey,
        Self::MissingKey,
        Self::WrongType,
        Self::UnknownField,
        Self::InvalidValue,
        Self::InvalidAddress,
        Self::InvalidDomain,
        Self::InvalidText,
        Self::EmptyCard,
        Self::EmptyRow,
        Self::DuplicateValue,
        Self::DuplicateId,
        Self::ValueInBoth,
        Self::SenderOnlyCard,
        Self::TooManySenders,
        Self::TooManyCards,
        Self::TooManyRows,
        Self::TooManyValues,
        Self::AccountNotGranted,
    ];

    /// Stable snake_case code.
    pub fn code(self) -> &'static str {
        match self {
            Self::TooLarge => "too_large",
            Self::Syntax => "syntax",
            Self::JsonTooDeep => "json_too_deep",
            Self::DuplicateKey => "duplicate_key",
            Self::UnknownKey => "unknown_key",
            Self::MissingKey => "missing_key",
            Self::WrongType => "wrong_type",
            Self::UnknownField => "unknown_field",
            Self::InvalidValue => "invalid_value",
            Self::InvalidAddress => "invalid_address",
            Self::InvalidDomain => "invalid_domain",
            Self::InvalidText => "invalid_text",
            Self::EmptyCard => "empty_card",
            Self::EmptyRow => "empty_row",
            Self::DuplicateValue => "duplicate_value",
            Self::DuplicateId => "duplicate_id",
            Self::ValueInBoth => "value_in_both",
            Self::SenderOnlyCard => "sender_only_card",
            Self::TooManySenders => "too_many_senders",
            Self::TooManyCards => "too_many_cards",
            Self::TooManyRows => "too_many_rows",
            Self::TooManyValues => "too_many_values",
            Self::AccountNotGranted => "account_not_granted",
        }
    }
}

/// A refused filter: what and where (schema keys and indices; never a user value).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DefinitionError {
    kind: ErrorKind,
    path: String,
}

impl DefinitionError {
    /// What is wrong.
    pub fn kind(&self) -> ErrorKind {
        self.kind
    }

    /// Where: `""` for the document, then `/key` and `/index` segments.
    pub fn path(&self) -> &str {
        &self.path
    }
}

impl fmt::Display for DefinitionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "invalid folder definition at '{}': {}",
            self.path,
            self.kind.code()
        )
    }
}

impl std::error::Error for DefinitionError {}

impl From<ShapeError> for DefinitionError {
    fn from(e: ShapeError) -> Self {
        let kind = match e.kind {
            Shape::Syntax => ErrorKind::Syntax,
            Shape::JsonTooDeep => ErrorKind::JsonTooDeep,
            Shape::DuplicateKey => ErrorKind::DuplicateKey,
            Shape::UnknownKey => ErrorKind::UnknownKey,
            Shape::MissingKey => ErrorKind::MissingKey,
            Shape::WrongType => ErrorKind::WrongType,
        };
        err(kind, &e.path)
    }
}

fn err(kind: ErrorKind, path: &Path) -> DefinitionError {
    DefinitionError {
        kind,
        path: path.as_str().to_owned(),
    }
}

// ── Times ─────────────────────────────────────────────────────────────────────────────────────────────────────

/// A time cut to whole seconds: the client keeps no more of `received_at`.
fn whole_second(t: Timestamp) -> Timestamp {
    Timestamp(t.0.div_euclid(1000) * 1000)
}

/// When an entry counts: from `after` (included) to `before` (not included), whole seconds, never empty.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Window {
    after: Option<Timestamp>,
    before: Option<Timestamp>,
}

impl Window {
    /// Always.
    pub const ALWAYS: Self = Self {
        after: None,
        before: None,
    };

    /// A window cut to whole seconds; `None` when nothing is in it.
    pub fn new(after: Option<Timestamp>, before: Option<Timestamp>) -> Option<Self> {
        let w = Self {
            after: after.map(whole_second),
            before: before.map(whole_second),
        };
        (w.start() < w.end()).then_some(w)
    }

    /// The first second, included.
    pub fn after(self) -> Option<Timestamp> {
        self.after
    }

    /// The end, not included.
    pub fn before(self) -> Option<Timestamp> {
        self.before
    }

    fn start(self) -> Timestamp {
        self.after.unwrap_or(Timestamp(i64::MIN))
    }

    fn end(self) -> Timestamp {
        self.before.unwrap_or(Timestamp(i64::MAX))
    }

    /// `t` must be a whole second.
    fn holds(self, t: Timestamp) -> bool {
        self.start() <= t && t < self.end()
    }

    fn overlaps(self, other: Self) -> bool {
        self.start() < other.end() && other.start() < self.end()
    }

    /// Overlapping, or one starts where the other ends.
    fn touches(self, other: Self) -> bool {
        self.start() <= other.end() && other.start() <= self.end()
    }

    /// Both together; only for windows that touch.
    fn join(self, other: Self) -> Self {
        Self {
            after: self.after.min(other.after), // None (from ever) is the smallest
            before: match (self.before, other.before) {
                (Some(a), Some(b)) => Some(a.max(b)),
                _ => None,
            },
        }
    }

    /// What is left of this window without `other`: nothing, one part or two.
    fn without(self, other: Self) -> impl Iterator<Item = Self> {
        let parts = if self.overlaps(other) {
            let head = other.after.and_then(|t| Self::new(self.after, Some(t)));
            let tail = other.before.and_then(|t| Self::new(Some(t), self.before));
            [head, tail]
        } else {
            [Some(self), None]
        };
        parts.into_iter().flatten()
    }
}

// ── Parts of a filter ─────────────────────────────────────────────────────────────────────────────────────────

/// An address, or a domain with its subdomains, in canonical form. User data: never logged.
#[derive(Clone, PartialEq, Eq, Hash)]
pub enum Sender {
    /// Exactly this address.
    Address(String),
    /// This domain and every subdomain of it, in ASCII.
    Domain(String),
}

impl Sender {
    /// An address in canonical form; `None` when the text is none.
    pub fn address(text: &str) -> Option<Self> {
        address(text).map(Self::Address)
    }

    /// A domain in canonical form; `None` when the text is none.
    pub fn domain(text: &str) -> Option<Self> {
        domain(text).map(Self::Domain)
    }

    /// The canonical text.
    pub fn value(&self) -> &str {
        match self {
            Self::Address(v) | Self::Domain(v) => v,
        }
    }

    fn host(&self) -> &str {
        match self {
            Self::Address(v) => v.rsplit_once('@').map_or("", |(_, h)| h),
            Self::Domain(v) => v,
        }
    }

    /// Whether every mail address `other` stands for is also one of this entry.
    fn covers(&self, other: &Self) -> bool {
        match self {
            Self::Address(_) => self == other,
            Self::Domain(d) => in_domain(other.host(), d),
        }
    }

    /// An address before a domain, a longer domain before a shorter one.
    fn rank(&self) -> usize {
        match self {
            Self::Address(_) => usize::MAX,
            Self::Domain(d) => d.len(),
        }
    }
}

impl fmt::Debug for Sender {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Address(_) => "Address(<redacted>)",
            Self::Domain(_) => "Domain(<redacted>)",
        })
    }
}

/// Equal, or a subdomain; both in ASCII lower case.
fn in_domain(host: &str, domain: &str) -> bool {
    host.strip_suffix(domain)
        .is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
}

/// A sender in the list or under "Except", and when it counts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SenderEntry {
    /// Who.
    pub sender: Sender,
    /// When.
    pub window: Window,
}

impl SenderEntry {
    /// An entry from `after` (included) to `before` (not included); `None` when no moment is left.
    pub fn new(
        sender: Sender,
        after: Option<Timestamp>,
        before: Option<Timestamp>,
    ) -> Option<Self> {
        Window::new(after, before).map(|window| Self { sender, window })
    }
}

/// A subject text: as the user wrote it, and folded for the comparison. User data: never logged.
#[derive(Clone)]
pub struct SubjectText {
    text: String,
    folded: String,
}

impl SubjectText {
    /// The text as written, trimmed.
    pub fn text(&self) -> &str {
        &self.text
    }
}

impl PartialEq for SubjectText {
    fn eq(&self, other: &Self) -> bool {
        self.text == other.text
    }
}

/// One condition: a field and its values, joined by "or".
#[derive(Clone, PartialEq)]
pub enum Row {
    /// The sender is one of these.
    From(Vec<Sender>),
    /// An address in To or Cc is one of these.
    ToCc(Vec<Sender>),
    /// The subject contains one of these.
    Subject(Vec<SubjectText>),
    /// Has an attachment, or has none.
    HasAttachment(bool),
    /// Larger than this many bytes.
    LargerThan(u64),
    /// In one of these mailboxes.
    Account(Vec<MailboxAccountId>),
}

impl Row {
    /// The wire name of the field.
    pub fn field(&self) -> &'static str {
        FIELDS[match self {
            Self::From(_) => 0,
            Self::ToCc(_) => 1,
            Self::Subject(_) => 2,
            Self::HasAttachment(_) => 3,
            Self::LargerThan(_) => 4,
            Self::Account(_) => 5,
        }]
    }
}

impl fmt::Debug for Row {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let values = match self {
            Self::From(v) | Self::ToCc(v) => v.len(),
            Self::Subject(v) => v.len(),
            Self::Account(v) => v.len(),
            Self::HasAttachment(_) | Self::LargerThan(_) => 1,
        };
        write!(f, "Row({}, {values} values)", self.field())
    }
}

/// Rows joined by "and"; cards are joined by "or else".
#[derive(Clone, Debug, PartialEq)]
pub struct Card {
    /// Made by the client; names the card in an edit.
    pub id: FilterEntryId,
    /// When the card counts.
    pub window: Window,
    rows: Vec<Row>,
}

impl Card {
    /// The rows, at least one, never only `from`.
    pub fn rows(&self) -> &[Row] {
        &self.rows
    }
}

/// A row under "Except" (never `from`: that is an entry of the exception's sender list).
#[derive(Clone, Debug, PartialEq)]
pub struct ExceptRow {
    /// Made by the client; names the row in an edit.
    pub id: FilterEntryId,
    /// When the row counts.
    pub window: Window,
    row: Row,
}

impl ExceptRow {
    /// The condition.
    pub fn row(&self) -> &Row {
        &self.row
    }
}

/// The filter of a folder. The empty one lets nothing in.
#[derive(Clone, PartialEq)]
pub struct FolderDefinition {
    senders: Vec<SenderEntry>,
    cards: Vec<Card>,
    except_senders: Vec<SenderEntry>,
    except_rows: Vec<ExceptRow>,
}

impl fmt::Debug for FolderDefinition {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "FolderDefinition({} senders, {} cards, except {} senders and {} rows)",
            self.senders.len(),
            self.cards.len(),
            self.except_senders.len(),
            self.except_rows.len()
        )
    }
}

impl FolderDefinition {
    /// The filter of a folder that holds only what the user moves there.
    pub const fn empty() -> Self {
        Self {
            senders: Vec::new(),
            cards: Vec::new(),
            except_senders: Vec::new(),
            except_rows: Vec::new(),
        }
    }

    /// Reads and checks a filter sent by a client for the caller's `scope`.
    pub fn parse(text: &str, scope: &TenantScope) -> Result<Self, DefinitionError> {
        Self::parse_bytes(text.as_bytes(), scope)
    }

    /// [`FolderDefinition::parse`] over raw bytes (non-UTF-8 is a syntax error).
    pub fn parse_bytes(raw: &[u8], scope: &TenantScope) -> Result<Self, DefinitionError> {
        let root = Path::root();
        if raw.len() > MAX_DEFINITION_BYTES {
            return Err(err(ErrorKind::TooLarge, &root));
        }
        let text = std::str::from_utf8(raw).map_err(|_| err(ErrorKind::Syntax, &root))?;
        let json = Reader::new(text, MAX_JSON_DEPTH).document()?;
        let parsed = Decoder { scope: Some(scope) }.definition(&json)?;
        // An international domain is longer in ASCII; what is accepted must be accepted again.
        if parsed.to_canonical_json().len() > MAX_DEFINITION_BYTES {
            return Err(err(ErrorKind::TooLarge, &root));
        }
        Ok(parsed)
    }

    /// Reads a filter the server stored. It may name an account whose grant ended (the row matches nothing the user
    /// can see), and an undo may have left more in it than a user can save, so grants and counts are not checked.
    pub fn parse_stored(text: &str) -> Result<Self, DefinitionError> {
        Self::from_stored_json(&Reader::new(text, MAX_JSON_DEPTH).document()?)
    }

    fn from_stored_json(json: &Json) -> Result<Self, DefinitionError> {
        Decoder { scope: None }.definition(json)
    }

    /// The sender list.
    pub fn senders(&self) -> &[SenderEntry] {
        &self.senders
    }

    /// The cards.
    pub fn cards(&self) -> &[Card] {
        &self.cards
    }

    /// The senders under "Except".
    pub fn except_senders(&self) -> &[SenderEntry] {
        &self.except_senders
    }

    /// The other rows under "Except".
    pub fn except_rows(&self) -> &[ExceptRow] {
        &self.except_rows
    }

    /// Canonical JSON (fixed key order, canonical values); reading it gives an equal filter.
    pub fn to_canonical_json(&self) -> String {
        let mut out = String::from("{\"version\":1,\"senders\":");
        write_list(&mut out, &self.senders, write_sender_entry);
        out.push_str(",\"cards\":");
        write_list(&mut out, &self.cards, write_card);
        out.push_str(",\"except\":{\"senders\":");
        write_list(&mut out, &self.except_senders, write_sender_entry);
        out.push_str(",\"rows\":");
        write_list(&mut out, &self.except_rows, write_except_row);
        out.push_str("}}");
        out
    }
}

fn write_list<T>(out: &mut String, items: &[T], mut one: impl FnMut(&mut String, &T)) {
    out.push('[');
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        one(out, item);
    }
    out.push(']');
}

fn write_window(out: &mut String, w: Window) {
    for (key, t) in [("after", w.after), ("before", w.before)] {
        if let Some(t) = t {
            let _ = write!(out, ",\"{key}\":\"");
            write_instant(out, t);
            out.push('"');
        }
    }
}

fn write_sender(out: &mut String, s: &Sender) {
    out.push_str(match s {
        Sender::Address(_) => "{\"kind\":\"address\",\"value\":",
        Sender::Domain(_) => "{\"kind\":\"domain\",\"value\":",
    });
    write_str(out, s.value());
}

fn write_sender_entry(out: &mut String, e: &SenderEntry) {
    write_sender(out, &e.sender);
    write_window(out, e.window);
    out.push('}');
}

fn write_card(out: &mut String, c: &Card) {
    let _ = write!(out, "{{\"id\":\"{}\"", c.id);
    write_window(out, c.window);
    out.push_str(",\"rows\":");
    write_list(out, &c.rows, |out, r| {
        out.push('{');
        write_row(out, r);
        out.push('}');
    });
    out.push('}');
}

fn write_except_row(out: &mut String, r: &ExceptRow) {
    let _ = write!(out, "{{\"id\":\"{}\"", r.id);
    write_window(out, r.window);
    out.push(',');
    write_row(out, &r.row);
    out.push('}');
}

/// The keys of a row without its braces, because an "Except" row has more keys.
fn write_row(out: &mut String, r: &Row) {
    let _ = write!(out, "\"field\":\"{}\",", r.field());
    match r {
        Row::From(v) | Row::ToCc(v) => {
            out.push_str("\"any\":");
            write_list(out, v, |out, s| {
                write_sender(out, s);
                out.push('}');
            });
        }
        Row::Subject(v) => {
            out.push_str("\"any\":");
            write_list(out, v, |out, t| write_str(out, &t.text));
        }
        Row::Account(v) => {
            out.push_str("\"any\":");
            write_list(out, v, |out, a| {
                let _ = write!(out, "\"{a}\"");
            });
        }
        Row::HasAttachment(b) => {
            let _ = write!(out, "\"is\":{b}");
        }
        Row::LargerThan(n) => {
            let _ = write!(out, "\"larger_than\":{n}");
        }
    }
}

// ── Decoder: JSON → typed filter ──────────────────────────────────────────────────────────────────────────────

/// `scope: None` reads a stored filter: neither grants nor counts are checked.
struct Decoder<'a> {
    scope: Option<&'a TenantScope>,
}

impl Decoder<'_> {
    fn at_most(
        &self,
        n: usize,
        max: usize,
        kind: ErrorKind,
        path: &Path,
    ) -> Result<(), DefinitionError> {
        if self.scope.is_some() && n > max {
            return Err(err(kind, path));
        }
        Ok(())
    }

    fn definition(&self, v: &Json) -> Result<FolderDefinition, DefinitionError> {
        let root = Path::root();
        let m = members(v, &["version", "senders", "cards", "except"], &root)?;
        match require(m, "version", &root)? {
            Json::Num(Some(1), _) => {}
            Json::Num(..) => return Err(err(ErrorKind::InvalidValue, &root.key("version"))),
            _ => return Err(err(ErrorKind::WrongType, &root.key("version"))),
        }
        let sp = root.key("senders");
        let senders = as_arr(require(m, "senders", &root)?, &sp)?;
        self.at_most(senders.len(), MAX_SENDERS, ErrorKind::TooManySenders, &sp)?;
        let cp = root.key("cards");
        let cards = as_arr(require(m, "cards", &root)?, &cp)?;
        self.at_most(cards.len(), MAX_CARDS, ErrorKind::TooManyCards, &cp)?;
        let ep = root.key("except");
        let em = members(require(m, "except", &root)?, &["senders", "rows"], &ep)?;
        let esp = ep.key("senders");
        let except_senders = as_arr(require(em, "senders", &ep)?, &esp)?;
        self.at_most(
            senders.len() + except_senders.len(),
            MAX_SENDERS,
            ErrorKind::TooManySenders,
            &esp,
        )?;
        let erp = ep.key("rows");
        let except_rows = as_arr(require(em, "rows", &ep)?, &erp)?;
        self.at_most(except_rows.len(), MAX_ROWS, ErrorKind::TooManyRows, &erp)?;

        let senders = self.sender_list(senders, &sp)?;
        let mut ids = HashSet::new();
        let cards = cards
            .iter()
            .enumerate()
            .map(|(i, c)| self.card(c, &mut ids, &cp.index(i)))
            .collect::<Result<_, _>>()?;
        let except_senders = self.sender_list(except_senders, &esp)?;
        for (i, e) in except_senders.iter().enumerate() {
            if same_at_a_time(&senders, e) {
                return Err(err(ErrorKind::ValueInBoth, &esp.index(i)));
            }
        }
        let except_rows = except_rows
            .iter()
            .enumerate()
            .map(|(i, r)| self.except_row(r, &mut ids, &erp.index(i)))
            .collect::<Result<_, _>>()?;
        Ok(FolderDefinition {
            senders,
            cards,
            except_senders,
            except_rows,
        })
    }

    fn sender_list(
        &self,
        items: &[Json],
        path: &Path,
    ) -> Result<Vec<SenderEntry>, DefinitionError> {
        let mut out: Vec<SenderEntry> = Vec::with_capacity(items.len());
        for (i, item) in items.iter().enumerate() {
            let p = path.index(i);
            let m = members(item, &["kind", "value", "after", "before"], &p)?;
            let entry = SenderEntry {
                sender: sender(m, &p)?,
                window: window(m, &p)?,
            };
            if same_at_a_time(&out, &entry) {
                return Err(err(ErrorKind::DuplicateValue, &p));
            }
            out.push(entry);
        }
        Ok(out)
    }

    fn card(
        &self,
        v: &Json,
        ids: &mut HashSet<FilterEntryId>,
        path: &Path,
    ) -> Result<Card, DefinitionError> {
        let m = members(v, &["id", "after", "before", "rows"], path)?;
        let id = entry_id(m, ids, path)?;
        let window = window(m, path)?;
        let rp = path.key("rows");
        let items = as_arr(require(m, "rows", path)?, &rp)?;
        if items.is_empty() {
            return Err(err(ErrorKind::EmptyCard, &rp));
        }
        self.at_most(items.len(), MAX_ROWS, ErrorKind::TooManyRows, &rp)?;
        let mut rows = Vec::with_capacity(items.len());
        for (i, item) in items.iter().enumerate() {
            rows.push(self.row(item, &[], &rp.index(i))?);
        }
        if rows.iter().all(|r| matches!(r, Row::From(_))) {
            return Err(err(ErrorKind::SenderOnlyCard, &rp));
        }
        Ok(Card { id, window, rows })
    }

    fn except_row(
        &self,
        v: &Json,
        ids: &mut HashSet<FilterEntryId>,
        path: &Path,
    ) -> Result<ExceptRow, DefinitionError> {
        let row = self.row(v, &["id", "after", "before"], path)?;
        if matches!(row, Row::From(_)) {
            return Err(err(ErrorKind::SenderOnlyCard, &path.key("field")));
        }
        let Json::Obj(m) = v else {
            return Err(err(ErrorKind::WrongType, path));
        };
        Ok(ExceptRow {
            id: entry_id(m, ids, path)?,
            window: window(m, path)?,
            row,
        })
    }

    /// A row whose object may also hold the keys `more`.
    fn row(&self, v: &Json, more: &[&str], path: &Path) -> Result<Row, DefinitionError> {
        let Json::Obj(m) = v else {
            return Err(err(ErrorKind::WrongType, path));
        };
        let fp = path.key("field");
        let field = as_str(require(m, "field", path)?, &fp)?;
        let key = match field {
            "from" | "to_cc" | "subject" | "account" => "any",
            "has_attachment" => "is",
            "size" => "larger_than",
            _ => return Err(err(ErrorKind::UnknownField, &fp)),
        };
        let allowed: Vec<&str> = more.iter().copied().chain(["field", key]).collect();
        members(v, &allowed, path)?;
        let value = require(m, key, path)?;
        let vp = path.key(key);
        match field {
            "has_attachment" => match value {
                Json::Bool(b) => Ok(Row::HasAttachment(*b)),
                _ => Err(err(ErrorKind::WrongType, &vp)),
            },
            "size" => match value {
                Json::Num(n, _) => n
                    .and_then(|n| u64::try_from(n).ok())
                    .filter(|n| *n <= MAX_SIZE_BYTES)
                    .map(Row::LargerThan)
                    .ok_or_else(|| err(ErrorKind::InvalidValue, &vp)),
                _ => Err(err(ErrorKind::WrongType, &vp)),
            },
            "subject" => self.values(value, &vp, subject_text).map(Row::Subject),
            "account" => self
                .values(value, &vp, |v, p| self.account(v, p))
                .map(Row::Account),
            _ => {
                let people = self.values(value, &vp, |v, p| {
                    sender(members(v, &["kind", "value"], p)?, p)
                })?;
                Ok(if field == "from" {
                    Row::From(people)
                } else {
                    Row::ToCc(people)
                })
            }
        }
    }

    /// The values of a row, each once. `one` reads a value; two are the same when their keys are.
    fn values<T: ValueKey>(
        &self,
        v: &Json,
        path: &Path,
        one: impl Fn(&Json, &Path) -> Result<T, DefinitionError>,
    ) -> Result<Vec<T>, DefinitionError> {
        let items = as_arr(v, path)?;
        if items.is_empty() {
            return Err(err(ErrorKind::EmptyRow, path));
        }
        self.at_most(items.len(), MAX_VALUES, ErrorKind::TooManyValues, path)?;
        let mut out: Vec<T> = Vec::with_capacity(items.len());
        for (i, item) in items.iter().enumerate() {
            let p = path.index(i);
            let value = one(item, &p)?;
            if out.iter().any(|o| o.same(&value)) {
                return Err(err(ErrorKind::DuplicateValue, &p));
            }
            out.push(value);
        }
        Ok(out)
    }

    fn account(&self, v: &Json, path: &Path) -> Result<MailboxAccountId, DefinitionError> {
        // A malformed ID and an ID that is not granted fail alike: no existence oracle.
        as_str(v, path)?
            .parse::<MailboxAccountId>()
            .ok()
            .filter(|id| self.scope.is_none_or(|s| s.grants(*id)))
            .ok_or_else(|| err(ErrorKind::AccountNotGranted, path))
    }
}

/// When two values of a row are the same one.
trait ValueKey {
    fn same(&self, other: &Self) -> bool;
}

impl ValueKey for Sender {
    fn same(&self, other: &Self) -> bool {
        self == other
    }
}

impl ValueKey for MailboxAccountId {
    fn same(&self, other: &Self) -> bool {
        self == other
    }
}

impl ValueKey for SubjectText {
    fn same(&self, other: &Self) -> bool {
        self.folded == other.folded
    }
}

/// Whether the list holds the same sender at an overlapping time.
fn same_at_a_time(list: &[SenderEntry], e: &SenderEntry) -> bool {
    list.iter()
        .any(|o| o.window.overlaps(e.window) && o.sender == e.sender)
}

fn sender(m: &[(String, Json)], path: &Path) -> Result<Sender, DefinitionError> {
    let kp = path.key("kind");
    let kind = as_str(require(m, "kind", path)?, &kp)?;
    let vp = path.key("value");
    let value = as_str(require(m, "value", path)?, &vp)?;
    match kind {
        "address" => Sender::address(value).ok_or_else(|| err(ErrorKind::InvalidAddress, &vp)),
        "domain" => Sender::domain(value).ok_or_else(|| err(ErrorKind::InvalidDomain, &vp)),
        _ => Err(err(ErrorKind::InvalidValue, &kp)),
    }
}

fn window(m: &[(String, Json)], path: &Path) -> Result<Window, DefinitionError> {
    let time = |key: &str| -> Result<Option<Timestamp>, DefinitionError> {
        let Some(v) = get(m, key) else {
            return Ok(None);
        };
        let p = path.key(key);
        let s = as_str(v, &p)?;
        // Whole seconds only: "YYYY-MM-DDTHH:MM:SSZ" has 20 characters.
        parse_instant(s)
            .filter(|_| s.len() == 20)
            .map(Some)
            .ok_or_else(|| err(ErrorKind::InvalidValue, &p))
    };
    Window::new(time("after")?, time("before")?)
        .ok_or_else(|| err(ErrorKind::InvalidValue, &path.key("before")))
}

fn entry_id(
    m: &[(String, Json)],
    ids: &mut HashSet<FilterEntryId>,
    path: &Path,
) -> Result<FilterEntryId, DefinitionError> {
    let p = path.key("id");
    let id = as_str(require(m, "id", path)?, &p)?
        .parse::<FilterEntryId>()
        .map_err(|_| err(ErrorKind::InvalidValue, &p))?;
    if !ids.insert(id) {
        return Err(err(ErrorKind::DuplicateId, &p));
    }
    Ok(id)
}

fn subject_text(v: &Json, path: &Path) -> Result<SubjectText, DefinitionError> {
    let text = trimmed(as_str(v, path)?);
    let folded = fold(text);
    // A text that folds to nothing (a lone accent) would be contained in every subject.
    if folded.is_empty() || text.chars().any(char::is_control) {
        return Err(err(ErrorKind::InvalidText, path));
    }
    Ok(SubjectText {
        text: text.to_owned(),
        folded,
    })
}

// ── Text rules, the same on the client ────────────────────────────────────────────────────────────────────────

/// White space as the client's `trim()` and `\s` see it: the byte order mark counts.
fn is_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

fn trimmed(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// NFC with `İ`, `I` and `ı` as `i`, in lower case.
fn lower_turkish(s: &str) -> String {
    s.nfc()
        .map(|c| {
            if matches!(c, 'İ' | 'I' | 'ı') {
                'i'
            } else {
                c
            }
        })
        .collect::<String>()
        .to_lowercase()
}

/// `foldText` of `apps/client/src/store/searchText.ts`: [`lower_turkish`] without the Latin accents.
fn fold(s: &str) -> String {
    lower_turkish(s)
        .nfd()
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .nfc()
        .collect()
}

/// What two folder names are compared by: no case, no outer or double spaces, one Unicode form. Accents stay, so
/// "Ödeme" and "Odeme" are two names. The client joins provider folders by
/// the same rule, except that U+0085 is no space there.
pub fn name_key(name: &str) -> String {
    lower_turkish(name)
        .split(is_space)
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// A folder name as it is kept: without outer spaces, 1 to [`MAX_NAME_CHARS`] characters, no control character.
/// `None` when the text is no name.
pub fn folder_name(text: &str) -> Option<String> {
    let name = trimmed(text);
    let ok =
        (1..=MAX_NAME_CHARS).contains(&name.chars().count()) && !name.chars().any(char::is_control);
    ok.then(|| name.to_owned())
}

/// A letter or mark of any script (general categories L and M), an ASCII digit, `-` or `.`.
fn in_domain_text(c: char) -> bool {
    // `is_alphabetic` also holds letter numbers and circled letters, which are no letters by category.
    let circled = matches!(c, '\u{24b6}'..='\u{24e9}' | '\u{1f130}'..='\u{1f189}');
    c.is_ascii_digit()
        || matches!(c, '-' | '.')
        || is_combining_mark(c)
        || (c.is_alphabetic() && !c.is_numeric() && !circled)
}

/// A last label that a URL parser takes for a part of an IPv4 address: digits, or `0x` and hexadecimal digits.
fn is_number(label: &str) -> bool {
    let hex = label
        .strip_prefix("0x")
        .or_else(|| label.strip_prefix("0X"));
    match hex {
        Some(h) => h.bytes().all(|b| b.is_ascii_hexdigit()),
        None => label.bytes().all(|b| b.is_ascii_digit()),
    }
}

/// A domain in lower-case ASCII (UTS 46, as the URL parser of the client maps it), with at least two labels. It is
/// checked before the mapping, because that accepts and drops too much, and again after it, because a mark can vanish
/// and leave an empty label.
fn domain(s: &str) -> Option<String> {
    let s = trimmed(s);
    let labels_ok = |s: &str| {
        s.contains('.')
            && s.split('.').all(|l| !l.is_empty())
            && !s.rsplit('.').next().is_some_and(is_number)
    };
    if s.len() > MAX_DEFINITION_BYTES || !s.chars().all(in_domain_text) || !labels_ok(s) {
        return None;
    }
    let ascii = idna::domain_to_ascii_cow(s.as_bytes(), AsciiDenyList::URL).ok()?;
    let ok = labels_ok(&ascii)
        && ascii.len() <= MAX_DOMAIN_CHARS
        && ascii.split('.').all(|l| l.len() <= 63);
    ok.then(|| ascii.into_owned())
}

/// The part before the `@`: one Unicode form, lower case. Composed again after lower case, because some capitals
/// have a composed form only in lower case.
fn local_part(s: &str) -> String {
    s.nfc().collect::<String>().to_lowercase().nfc().collect()
}

/// An address in canonical form: one `@`, a local part without spaces, quotes or list signs, and a [`domain`].
fn address(s: &str) -> Option<String> {
    let (local, host) = trimmed(s).split_once('@')?;
    let local = local_part(local);
    let ok = (1..=64).contains(&local.chars().count())
        && !local.chars().any(|c| {
            is_space(c)
                || c.is_control()
                || matches!(c, '"' | '\\' | '<' | '>' | ',' | ';' | '*' | '(' | ')')
        })
        && !host.starts_with(is_space);
    if !ok {
        return None;
    }
    let address = format!("{local}@{}", domain(host)?);
    (address.chars().count() <= MAX_ADDRESS_CHARS).then_some(address)
}

// ── Public domains and shared endings ─────────────────────────────────────────────────────────────────────────

struct DomainLists {
    public: HashSet<String>,
    endings: HashSet<String>,
}

fn domain_lists() -> &'static DomainLists {
    static LISTS: OnceLock<DomainLists> = OnceLock::new();
    LISTS.get_or_init(|| {
        let text = include_str!("../../../../contracts/folder-schema/public-mail-domains.v1.json");
        let read = |part: &str| -> Result<HashSet<String>, ShapeError> {
            let root = Path::root();
            let doc = Reader::new(text, MAX_JSON_DEPTH).document()?;
            let keys = [
                "version",
                "description",
                "public_mail_domains",
                "shared_endings",
            ];
            let m = members(&doc, &keys, &root)?;
            let p = root.key(part);
            let keys = ["origin", "license", "rules", "domains"];
            let m = members(require(m, part, &root)?, &keys, &p)?;
            as_arr(require(m, "domains", &p)?, &p)?
                .iter()
                .map(|d| as_str(d, &p).map(str::to_owned))
                .collect()
        };
        // The file is compiled in and read by tests/folder_definition.rs: it cannot fail in a build that passed.
        DomainLists {
            public: read("public_mail_domains").unwrap_or_default(),
            endings: read("shared_endings").unwrap_or_default(),
        }
    })
}

/// Whether anybody can get an address at exactly this domain (`gmail.com`).
pub fn is_public_mail_domain(host: &str) -> bool {
    domain(host).is_some_and(|d| domain_lists().public.contains(&d))
}

/// Whether many owners share this ending (`com.tr`, `co.uk`, and every last label alone), so that it names nobody.
pub fn is_shared_ending(host: &str) -> bool {
    if !host.contains('.') {
        return true;
    }
    let endings = &domain_lists().endings;
    domain(host).is_some_and(|d| {
        endings.contains(&d)
            || d.split_once('.').is_some_and(|(_, parent)| {
                endings.contains(&format!("*.{parent}")) && !endings.contains(&format!("!{d}"))
            })
    })
}
