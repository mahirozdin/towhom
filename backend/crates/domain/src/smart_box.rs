// SPDX-License-Identifier: AGPL-3.0-only
//! Custom smart box definition contract (P10.03; `contracts/box-schema/`, docs/product/smart-boxes.md).
//!
//! A custom box is natural-language labels scored by the decision model plus plain list filters chosen in the
//! UI. [`BoxDefinition::parse`] is the one entry point for a definition sent by a client: it reads the JSON text
//! with the crate's strict, bounded reader (`strict_json`: size, nesting, duplicate keys) and decodes it into a typed AST in which
//! every key, field, operator and value type comes from a closed allowlist ([`PREDICATES`]). There is no string
//! that becomes SQL, a pattern or code: unknown keys and operators (`sql`, `regex`, `matches`, `script` …) are
//! rejected, sender values are exact addresses or domains, and `view_only` is the only box action (I-07, I-08).
//!
//! Tenant isolation (I-09): the definition carries no owner or organization; the owner comes from the caller's
//! [`TenantScope`], and every `account_id` value must be one of the scope's granted accounts. An unknown account
//! and another tenant's account fail with the same [`BoxErrorKind::AccountNotGranted`], so the error never
//! reveals that an ungranted account exists.
//!
//! Errors carry a code and a JSON-pointer-like path of schema keys and indices only, never a user value (names
//! and labels are user data; unknown keys are reported at their parent object). Limits are the `MAX_*`
//! constants, mirrored in the JSON Schema's `x-towhom-limits` (test: `tests/smart_box.rs`).

use crate::id::{MailboxAccountId, OrganizationId};
use crate::mail::Timestamp;
use crate::strict_json::{
    Json, Path, Reader, Shape, ShapeError, as_arr, as_str, get, members, parse_instant, require,
    write_instant, write_str,
};
use std::fmt::{self, Write as _};

pub use crate::strict_json::TenantScope;

/// Largest accepted definition text in bytes (checked before parsing).
pub const MAX_DEFINITION_BYTES: usize = 16 * 1024;
/// Deepest raw JSON nesting (arrays and objects) the reader accepts.
pub const MAX_JSON_DEPTH: usize = 16;
/// Most nested combinators (`all` / `any` / `not`) on the path from the filter root to a predicate.
pub const MAX_FILTER_DEPTH: usize = 4;
/// Most predicates in one filter tree.
pub const MAX_PREDICATES: usize = 32;
/// Most values in one list predicate (`in` / `not_in`).
pub const MAX_LIST_VALUES: usize = 50;
/// Most natural-language labels in one box.
pub const MAX_SEMANTIC_LABELS: usize = 4;
/// Longest label in characters (equal to the decision engine's custom label bound).
pub const MAX_LABEL_CHARS: usize = 300;
/// Longest box name in characters.
pub const MAX_NAME_CHARS: usize = 80;
/// Most sort keys.
pub const MAX_SORT_KEYS: usize = 2;
/// Largest `last_days` window.
pub const MAX_LAST_DAYS: u32 = 3650;
/// Longest sender address (RFC 5321 path limit).
pub const MAX_ADDRESS_CHARS: usize = 254;
/// Longest sender domain.
pub const MAX_DOMAIN_CHARS: usize = 253;
/// The only action a box can have.
pub const VIEW_ONLY: &str = "view_only";

/// Why a definition was rejected. [`BoxErrorKind::code`] is the stable wire code.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BoxErrorKind {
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
    /// A filter node that is neither a combinator nor a predicate, or several at once.
    InvalidNode,
    /// A filter field outside the allowlist.
    UnknownField,
    /// An operator outside the allowlist.
    UnknownOperator,
    /// A known operator that the field does not allow.
    OperatorNotAllowed,
    /// A value outside its type's range or format.
    InvalidValue,
    /// An empty combinator or value list.
    EmptyList,
    /// The same value twice in one list, the same label twice or the same sort field twice.
    DuplicateValue,
    /// More than [`MAX_FILTER_DEPTH`] nested combinators.
    FilterTooDeep,
    /// More than [`MAX_PREDICATES`] predicates.
    TooManyPredicates,
    /// More than [`MAX_LIST_VALUES`] list values or [`MAX_SORT_KEYS`] sort keys.
    TooManyValues,
    /// No label, or more than [`MAX_SEMANTIC_LABELS`].
    LabelCount,
    /// A name or label that is empty or holds control characters.
    InvalidText,
    /// A name or label over its character limit.
    TextTooLong,
    /// An action other than `view_only`.
    ActionNotAllowed,
    /// An account that is not granted to the caller (unknown or another tenant's: indistinguishable).
    AccountNotGranted,
}

impl BoxErrorKind {
    /// Every kind, in declaration order.
    pub const ALL: &'static [Self] = &[
        Self::TooLarge,
        Self::Syntax,
        Self::JsonTooDeep,
        Self::DuplicateKey,
        Self::UnknownKey,
        Self::MissingKey,
        Self::WrongType,
        Self::InvalidNode,
        Self::UnknownField,
        Self::UnknownOperator,
        Self::OperatorNotAllowed,
        Self::InvalidValue,
        Self::EmptyList,
        Self::DuplicateValue,
        Self::FilterTooDeep,
        Self::TooManyPredicates,
        Self::TooManyValues,
        Self::LabelCount,
        Self::InvalidText,
        Self::TextTooLong,
        Self::ActionNotAllowed,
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
            Self::InvalidNode => "invalid_node",
            Self::UnknownField => "unknown_field",
            Self::UnknownOperator => "unknown_operator",
            Self::OperatorNotAllowed => "operator_not_allowed",
            Self::InvalidValue => "invalid_value",
            Self::EmptyList => "empty_list",
            Self::DuplicateValue => "duplicate_value",
            Self::FilterTooDeep => "filter_too_deep",
            Self::TooManyPredicates => "too_many_predicates",
            Self::TooManyValues => "too_many_values",
            Self::LabelCount => "label_count",
            Self::InvalidText => "invalid_text",
            Self::TextTooLong => "text_too_long",
            Self::ActionNotAllowed => "action_not_allowed",
            Self::AccountNotGranted => "account_not_granted",
        }
    }
}

/// A rejected definition: what and where (a path of schema keys and indices; never a user value).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoxSchemaError {
    kind: BoxErrorKind,
    path: String,
}

impl BoxSchemaError {
    /// What is wrong.
    pub fn kind(&self) -> BoxErrorKind {
        self.kind
    }

    /// Where: `""` for the document, then `/key` and `/index` segments.
    pub fn path(&self) -> &str {
        &self.path
    }
}

impl fmt::Display for BoxSchemaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "invalid box definition at '{}': {}",
            self.path,
            self.kind.code()
        )
    }
}

impl std::error::Error for BoxSchemaError {}

/// A filter field. Message metadata only: no body, subject or header text is filterable.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Field {
    /// The mailbox account.
    AccountId,
    /// Receive time.
    ReceivedAt,
    /// The sender's address, exact match (case-insensitive).
    SenderAddress,
    /// The sender's domain, exact match (case-insensitive; no subdomain wildcard).
    SenderDomain,
    /// Has at least one non-inline attachment.
    HasAttachment,
    /// Not yet read.
    Unread,
}

impl Field {
    /// Every field, in declaration order.
    pub const ALL: &'static [Self] = &[
        Self::AccountId,
        Self::ReceivedAt,
        Self::SenderAddress,
        Self::SenderDomain,
        Self::HasAttachment,
        Self::Unread,
    ];

    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AccountId => "account_id",
            Self::ReceivedAt => "received_at",
            Self::SenderAddress => "sender_address",
            Self::SenderDomain => "sender_domain",
            Self::HasAttachment => "has_attachment",
            Self::Unread => "unread",
        }
    }

    fn from_wire(s: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|f| f.as_str() == s)
    }
}

/// A filter operator.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Op {
    /// Equal to one value.
    Eq,
    /// Equal to one of a list.
    In,
    /// Equal to none of a list.
    NotIn,
    /// Within the last N days.
    LastDays,
    /// At or after an instant.
    After,
    /// Before an instant.
    Before,
}

impl Op {
    /// Every operator, in declaration order.
    pub const ALL: &'static [Self] = &[
        Self::Eq,
        Self::In,
        Self::NotIn,
        Self::LastDays,
        Self::After,
        Self::Before,
    ];

    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Eq => "eq",
            Self::In => "in",
            Self::NotIn => "not_in",
            Self::LastDays => "last_days",
            Self::After => "after",
            Self::Before => "before",
        }
    }

    fn from_wire(s: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|o| o.as_str() == s)
    }
}

/// The value type a `(field, op)` pair takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ValueKind {
    /// `true` / `false`.
    Bool,
    /// Integer `1..=MAX_LAST_DAYS`.
    Days,
    /// RFC 3339 UTC instant (`YYYY-MM-DDTHH:MM:SS[.fff]Z`).
    Instant,
    /// One sender address.
    Address,
    /// `1..=MAX_LIST_VALUES` distinct sender addresses.
    AddressList,
    /// One sender domain.
    Domain,
    /// `1..=MAX_LIST_VALUES` distinct sender domains.
    DomainList,
    /// `1..=MAX_LIST_VALUES` distinct granted mailbox account IDs.
    AccountList,
}

impl ValueKind {
    /// Wire name (the JSON Schema `$defs` key of the value type).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bool => "bool",
            Self::Days => "days",
            Self::Instant => "instant",
            Self::Address => "address",
            Self::AddressList => "address_list",
            Self::Domain => "domain",
            Self::DomainList => "domain_list",
            Self::AccountList => "account_list",
        }
    }
}

/// The closed predicate allowlist: every accepted `(field, op)` pair and its value type.
pub const PREDICATES: &[(Field, Op, ValueKind)] = &[
    (Field::AccountId, Op::In, ValueKind::AccountList),
    (Field::AccountId, Op::NotIn, ValueKind::AccountList),
    (Field::ReceivedAt, Op::LastDays, ValueKind::Days),
    (Field::ReceivedAt, Op::After, ValueKind::Instant),
    (Field::ReceivedAt, Op::Before, ValueKind::Instant),
    (Field::SenderAddress, Op::Eq, ValueKind::Address),
    (Field::SenderAddress, Op::In, ValueKind::AddressList),
    (Field::SenderAddress, Op::NotIn, ValueKind::AddressList),
    (Field::SenderDomain, Op::Eq, ValueKind::Domain),
    (Field::SenderDomain, Op::In, ValueKind::DomainList),
    (Field::SenderDomain, Op::NotIn, ValueKind::DomainList),
    (Field::HasAttachment, Op::Eq, ValueKind::Bool),
    (Field::Unread, Op::Eq, ValueKind::Bool),
];

/// A typed predicate value. Texts are normalized (lower case) exact values, never patterns.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Value {
    /// A boolean.
    Bool(bool),
    /// A day count.
    Days(u32),
    /// A UTC instant.
    Instant(Timestamp),
    /// One address or domain.
    Text(String),
    /// Several addresses or domains.
    TextList(Vec<String>),
    /// Several granted accounts.
    Accounts(Vec<MailboxAccountId>),
}

/// One allowlisted comparison.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Predicate {
    /// The field.
    pub field: Field,
    /// The operator.
    pub op: Op,
    /// The value, typed by `(field, op)` in [`PREDICATES`].
    pub value: Value,
}

/// A filter tree node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Filter {
    /// Every child matches.
    All(Vec<Filter>),
    /// At least one child matches.
    Any(Vec<Filter>),
    /// The child does not match.
    Not(Box<Filter>),
    /// A leaf comparison.
    Predicate(Predicate),
}

/// One natural-language label, scored by the decision model as an extra task.
#[derive(Clone, PartialEq)]
pub struct SemanticLabel {
    text: String,
    min_score: f64,
}

impl SemanticLabel {
    /// The label text (user data: never logged).
    pub fn text(&self) -> &str {
        &self.text
    }

    /// The score a message needs to match, `0.0..=1.0`.
    pub fn min_score(&self) -> f64 {
        self.min_score
    }
}

impl fmt::Debug for SemanticLabel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SemanticLabel")
            .field(
                "text",
                &format_args!("<{} chars>", self.text.chars().count()),
            )
            .field("min_score", &self.min_score)
            .finish()
    }
}

/// A sort key field.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SortField {
    /// Receive time.
    ReceivedAt,
    /// The box's semantic score.
    Score,
}

impl SortField {
    /// Every sort field.
    pub const ALL: &'static [Self] = &[Self::ReceivedAt, Self::Score];

    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReceivedAt => "received_at",
            Self::Score => "score",
        }
    }
}

/// One sort key; `descending` is `"direction": "desc"`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SortKey {
    /// The field.
    pub field: SortField,
    /// Newest / highest first.
    pub descending: bool,
}

/// A validated custom box definition, owned by the scope's organization. Its only action is `view_only`.
#[derive(Clone, PartialEq)]
pub struct BoxDefinition {
    organization: OrganizationId,
    name: String,
    version: u32,
    semantic: Vec<SemanticLabel>,
    filters: Option<Filter>,
    sort: Vec<SortKey>,
}

impl fmt::Debug for BoxDefinition {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BoxDefinition")
            .field("organization", &self.organization)
            .field(
                "name",
                &format_args!("<{} chars>", self.name.chars().count()),
            )
            .field("version", &self.version)
            .field("semantic", &self.semantic)
            .field("filters", &self.filters)
            .field("sort", &self.sort)
            .finish()
    }
}

impl BoxDefinition {
    /// Parses and validates a client-sent definition for the caller's `scope`.
    pub fn parse(text: &str, scope: &TenantScope) -> Result<Self, BoxSchemaError> {
        Self::parse_bytes(text.as_bytes(), scope)
    }

    /// [`BoxDefinition::parse`] over raw request bytes (non-UTF-8 is a syntax error).
    pub fn parse_bytes(raw: &[u8], scope: &TenantScope) -> Result<Self, BoxSchemaError> {
        if raw.len() > MAX_DEFINITION_BYTES {
            return Err(err(BoxErrorKind::TooLarge, &Path::root()));
        }
        let text =
            std::str::from_utf8(raw).map_err(|_| err(BoxErrorKind::Syntax, &Path::root()))?;
        let json = Reader::new(text, MAX_JSON_DEPTH).document()?;
        Decoder { scope }.definition(&json)
    }

    /// The owning organization (from the scope, never from the text).
    pub fn organization(&self) -> OrganizationId {
        self.organization
    }

    /// Display name (user data).
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Definition version (part of the semantic score cache key).
    pub fn version(&self) -> u32 {
        self.version
    }

    /// The natural-language labels, `1..=MAX_SEMANTIC_LABELS`.
    pub fn semantic(&self) -> &[SemanticLabel] {
        &self.semantic
    }

    /// The optional list filter.
    pub fn filters(&self) -> Option<&Filter> {
        self.filters.as_ref()
    }

    /// Sort keys; absent in the text means newest first.
    pub fn sort(&self) -> &[SortKey] {
        &self.sort
    }

    /// The only action a box has.
    pub fn action(&self) -> &'static str {
        VIEW_ONLY
    }

    /// Canonical JSON (fixed key order, normalized values); parsing it again yields an equal definition.
    pub fn to_canonical_json(&self) -> String {
        let mut out = String::new();
        out.push_str("{\"name\":");
        write_str(&mut out, &self.name);
        let _ = write!(out, ",\"version\":{},\"semantic\":[", self.version);
        for (i, l) in self.semantic.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"label\":");
            write_str(&mut out, &l.text);
            let _ = write!(out, ",\"min_score\":{:?}}}", l.min_score);
        }
        out.push(']');
        if let Some(f) = &self.filters {
            out.push_str(",\"filters\":");
            write_filter(&mut out, f);
        }
        out.push_str(",\"sort\":[");
        for (i, k) in self.sort.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let _ = write!(
                out,
                "{{\"field\":\"{}\",\"direction\":\"{}\"}}",
                k.field.as_str(),
                if k.descending { "desc" } else { "asc" }
            );
        }
        let _ = write!(out, "],\"action\":\"{VIEW_ONLY}\"}}");
        out
    }
}

fn write_filter(out: &mut String, f: &Filter) {
    match f {
        Filter::All(c) | Filter::Any(c) => {
            out.push_str(if matches!(f, Filter::All(_)) {
                "{\"all\":["
            } else {
                "{\"any\":["
            });
            for (i, child) in c.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_filter(out, child);
            }
            out.push_str("]}");
        }
        Filter::Not(c) => {
            out.push_str("{\"not\":");
            write_filter(out, c);
            out.push('}');
        }
        Filter::Predicate(p) => {
            let _ = write!(
                out,
                "{{\"field\":\"{}\",\"op\":\"{}\",\"value\":",
                p.field.as_str(),
                p.op.as_str()
            );
            match &p.value {
                Value::Bool(b) => {
                    let _ = write!(out, "{b}");
                }
                Value::Days(d) => {
                    let _ = write!(out, "{d}");
                }
                Value::Instant(t) => {
                    out.push('"');
                    write_instant(out, *t);
                    out.push('"');
                }
                Value::Text(s) => write_str(out, s),
                Value::TextList(v) => {
                    out.push('[');
                    for (i, s) in v.iter().enumerate() {
                        if i > 0 {
                            out.push(',');
                        }
                        write_str(out, s);
                    }
                    out.push(']');
                }
                Value::Accounts(v) => {
                    out.push('[');
                    for (i, a) in v.iter().enumerate() {
                        if i > 0 {
                            out.push(',');
                        }
                        let _ = write!(out, "\"{a}\"");
                    }
                    out.push(']');
                }
            }
            out.push('}');
        }
    }
}

// ── Path and errors ──────────────────────────────────────────────────────────────────────────────────────────

impl From<ShapeError> for BoxSchemaError {
    fn from(e: ShapeError) -> Self {
        let kind = match e.kind {
            Shape::Syntax => BoxErrorKind::Syntax,
            Shape::JsonTooDeep => BoxErrorKind::JsonTooDeep,
            Shape::DuplicateKey => BoxErrorKind::DuplicateKey,
            Shape::UnknownKey => BoxErrorKind::UnknownKey,
            Shape::MissingKey => BoxErrorKind::MissingKey,
            Shape::WrongType => BoxErrorKind::WrongType,
        };
        err(kind, &e.path)
    }
}

fn err(kind: BoxErrorKind, path: &Path) -> BoxSchemaError {
    BoxSchemaError {
        kind,
        path: path.as_str().to_owned(),
    }
}

// ── Decoder: JSON → typed AST ─────────────────────────────────────────────────────────────────────────────────

struct Decoder<'a> {
    scope: &'a TenantScope,
}

/// A user text: trimmed, non-empty, no control characters, at most `max` characters.
fn text(v: &Json, max: usize, path: &Path) -> Result<String, BoxSchemaError> {
    let s = as_str(v, path)?.trim();
    if s.is_empty() || s.chars().any(char::is_control) {
        return Err(err(BoxErrorKind::InvalidText, path));
    }
    if s.chars().count() > max {
        return Err(err(BoxErrorKind::TextTooLong, path));
    }
    Ok(s.to_owned())
}

impl Decoder<'_> {
    fn definition(&self, v: &Json) -> Result<BoxDefinition, BoxSchemaError> {
        let root = Path::root();
        let m = members(
            v,
            &["name", "version", "semantic", "filters", "sort", "action"],
            &root,
        )?;
        let action = require(m, "action", &root)?;
        if as_str(action, &root.key("action"))? != VIEW_ONLY {
            return Err(err(BoxErrorKind::ActionNotAllowed, &root.key("action")));
        }
        let name = text(
            require(m, "name", &root)?,
            MAX_NAME_CHARS,
            &root.key("name"),
        )?;
        let vp = root.key("version");
        let version = match require(m, "version", &root)? {
            Json::Num(Some(n), _) => u32::try_from(*n)
                .ok()
                .filter(|n| (1..=i32::MAX as u32).contains(n))
                .ok_or_else(|| err(BoxErrorKind::InvalidValue, &vp))?,
            Json::Num(None, _) => return Err(err(BoxErrorKind::InvalidValue, &vp)),
            _ => return Err(err(BoxErrorKind::WrongType, &vp)),
        };
        let semantic = self.semantic(require(m, "semantic", &root)?, &root.key("semantic"))?;
        let filters = match get(m, "filters") {
            None => None,
            Some(f) => {
                let mut count = 0;
                Some(self.filter(f, 0, &mut count, &root.key("filters"))?)
            }
        };
        let sort = match get(m, "sort") {
            None => vec![SortKey {
                field: SortField::ReceivedAt,
                descending: true,
            }],
            Some(s) => self.sort(s, &root.key("sort"))?,
        };
        Ok(BoxDefinition {
            organization: self.scope.organization(),
            name,
            version,
            semantic,
            filters,
            sort,
        })
    }

    fn semantic(&self, v: &Json, path: &Path) -> Result<Vec<SemanticLabel>, BoxSchemaError> {
        let items = as_arr(v, path)?;
        if items.is_empty() || items.len() > MAX_SEMANTIC_LABELS {
            return Err(err(BoxErrorKind::LabelCount, path));
        }
        let mut out: Vec<SemanticLabel> = Vec::with_capacity(items.len());
        for (i, item) in items.iter().enumerate() {
            let p = path.index(i);
            let m = members(item, &["label", "min_score"], &p)?;
            let label = text(require(m, "label", &p)?, MAX_LABEL_CHARS, &p.key("label"))?;
            let sp = p.key("min_score");
            let min_score = match require(m, "min_score", &p)? {
                Json::Num(_, f) if (0.0..=1.0).contains(f) => *f,
                Json::Num(..) => return Err(err(BoxErrorKind::InvalidValue, &sp)),
                _ => return Err(err(BoxErrorKind::WrongType, &sp)),
            };
            if out
                .iter()
                .any(|l| l.text.to_lowercase() == label.to_lowercase())
            {
                return Err(err(BoxErrorKind::DuplicateValue, &p.key("label")));
            }
            out.push(SemanticLabel {
                text: label,
                min_score,
            });
        }
        Ok(out)
    }

    fn sort(&self, v: &Json, path: &Path) -> Result<Vec<SortKey>, BoxSchemaError> {
        let items = as_arr(v, path)?;
        if items.is_empty() {
            return Err(err(BoxErrorKind::EmptyList, path));
        }
        if items.len() > MAX_SORT_KEYS {
            return Err(err(BoxErrorKind::TooManyValues, path));
        }
        let mut out: Vec<SortKey> = Vec::new();
        for (i, item) in items.iter().enumerate() {
            let p = path.index(i);
            let m = members(item, &["field", "direction"], &p)?;
            let fp = p.key("field");
            let field = match as_str(require(m, "field", &p)?, &fp)? {
                "received_at" => SortField::ReceivedAt,
                "score" => SortField::Score,
                _ => return Err(err(BoxErrorKind::UnknownField, &fp)),
            };
            let dp = p.key("direction");
            let descending = match as_str(require(m, "direction", &p)?, &dp)? {
                "asc" => false,
                "desc" => true,
                _ => return Err(err(BoxErrorKind::InvalidValue, &dp)),
            };
            if out.iter().any(|k| k.field == field) {
                return Err(err(BoxErrorKind::DuplicateValue, &fp));
            }
            out.push(SortKey { field, descending });
        }
        Ok(out)
    }

    /// `depth` = combinators above this node; `count` = predicates seen so far in the tree.
    fn filter(
        &self,
        v: &Json,
        depth: usize,
        count: &mut usize,
        path: &Path,
    ) -> Result<Filter, BoxSchemaError> {
        let Json::Obj(m) = v else {
            return Err(err(BoxErrorKind::WrongType, path));
        };
        let combinator = m
            .iter()
            .find(|(k, _)| matches!(k.as_str(), "all" | "any" | "not"));
        if let Some((key, child)) = combinator {
            if m.len() != 1 {
                return Err(err(BoxErrorKind::InvalidNode, path));
            }
            if depth >= MAX_FILTER_DEPTH {
                return Err(err(BoxErrorKind::FilterTooDeep, path));
            }
            let cp = path.key(key);
            if key == "not" {
                return Ok(Filter::Not(Box::new(self.filter(
                    child,
                    depth + 1,
                    count,
                    &cp,
                )?)));
            }
            let items = as_arr(child, &cp)?;
            if items.is_empty() {
                return Err(err(BoxErrorKind::EmptyList, &cp));
            }
            let mut children = Vec::with_capacity(items.len());
            for (i, item) in items.iter().enumerate() {
                children.push(self.filter(item, depth + 1, count, &cp.index(i))?);
            }
            return Ok(if key == "all" {
                Filter::All(children)
            } else {
                Filter::Any(children)
            });
        }
        if m.is_empty()
            || m.iter()
                .any(|(k, _)| !matches!(k.as_str(), "field" | "op" | "value"))
        {
            return Err(err(BoxErrorKind::InvalidNode, path));
        }
        *count += 1;
        if *count > MAX_PREDICATES {
            return Err(err(BoxErrorKind::TooManyPredicates, path));
        }
        self.predicate(m, path).map(Filter::Predicate)
    }

    fn predicate(&self, m: &[(String, Json)], path: &Path) -> Result<Predicate, BoxSchemaError> {
        let fp = path.key("field");
        let field = Field::from_wire(as_str(require(m, "field", path)?, &fp)?)
            .ok_or_else(|| err(BoxErrorKind::UnknownField, &fp))?;
        let op_path = path.key("op");
        let op = Op::from_wire(as_str(require(m, "op", path)?, &op_path)?)
            .ok_or_else(|| err(BoxErrorKind::UnknownOperator, &op_path))?;
        let kind = PREDICATES
            .iter()
            .find(|(f, o, _)| *f == field && *o == op)
            .map(|(_, _, k)| *k)
            .ok_or_else(|| err(BoxErrorKind::OperatorNotAllowed, &op_path))?;
        let vp = path.key("value");
        let value = self.value(require(m, "value", path)?, kind, &vp)?;
        Ok(Predicate { field, op, value })
    }

    fn value(&self, v: &Json, kind: ValueKind, path: &Path) -> Result<Value, BoxSchemaError> {
        let invalid = || err(BoxErrorKind::InvalidValue, path);
        match kind {
            ValueKind::Bool => match v {
                Json::Bool(b) => Ok(Value::Bool(*b)),
                _ => Err(err(BoxErrorKind::WrongType, path)),
            },
            ValueKind::Days => match v {
                Json::Num(Some(n), _) => u32::try_from(*n)
                    .ok()
                    .filter(|d| (1..=MAX_LAST_DAYS).contains(d))
                    .map(Value::Days)
                    .ok_or_else(invalid),
                Json::Num(None, _) => Err(invalid()),
                _ => Err(err(BoxErrorKind::WrongType, path)),
            },
            ValueKind::Instant => parse_instant(as_str(v, path)?)
                .map(Value::Instant)
                .ok_or_else(invalid),
            ValueKind::Address => address(as_str(v, path)?)
                .map(Value::Text)
                .ok_or_else(invalid),
            ValueKind::Domain => domain(as_str(v, path)?)
                .map(Value::Text)
                .ok_or_else(invalid),
            ValueKind::AddressList | ValueKind::DomainList => {
                let one = if kind == ValueKind::AddressList {
                    address
                } else {
                    domain
                };
                let items = self.list(v, path)?;
                let mut out: Vec<String> = Vec::with_capacity(items.len());
                for (i, item) in items.iter().enumerate() {
                    let ip = path.index(i);
                    let s = one(as_str(item, &ip)?)
                        .ok_or_else(|| err(BoxErrorKind::InvalidValue, &ip))?;
                    if out.contains(&s) {
                        return Err(err(BoxErrorKind::DuplicateValue, &ip));
                    }
                    out.push(s);
                }
                Ok(Value::TextList(out))
            }
            ValueKind::AccountList => {
                let items = self.list(v, path)?;
                let mut out: Vec<MailboxAccountId> = Vec::with_capacity(items.len());
                for (i, item) in items.iter().enumerate() {
                    let ip = path.index(i);
                    let s = as_str(item, &ip)?;
                    // A malformed ID and an ID that is not granted fail alike: no existence oracle.
                    let id = s
                        .parse::<MailboxAccountId>()
                        .ok()
                        .filter(|id| self.scope.grants(*id))
                        .ok_or_else(|| err(BoxErrorKind::AccountNotGranted, &ip))?;
                    if out.contains(&id) {
                        return Err(err(BoxErrorKind::DuplicateValue, &ip));
                    }
                    out.push(id);
                }
                Ok(Value::Accounts(out))
            }
        }
    }

    fn list<'j>(&self, v: &'j Json, path: &Path) -> Result<&'j [Json], BoxSchemaError> {
        let items = as_arr(v, path)?;
        if items.is_empty() {
            return Err(err(BoxErrorKind::EmptyList, path));
        }
        if items.len() > MAX_LIST_VALUES {
            return Err(err(BoxErrorKind::TooManyValues, path));
        }
        Ok(items)
    }
}

// ── Value formats ─────────────────────────────────────────────────────────────────────────────────────────────

/// A sender domain, lower-cased: dot-separated labels of letters (any script, with combining diacritics such as
/// the dot `İ` lower-cases to), digits and inner hyphens. No wildcard, pattern or trailing dot.
fn domain(s: &str) -> Option<String> {
    let d = s.to_lowercase();
    if d.is_empty() || d.chars().count() > MAX_DOMAIN_CHARS {
        return None;
    }
    let ok = d.split('.').all(|label| {
        let n = label.chars().count();
        (1..=63).contains(&n)
            && label
                .chars()
                .all(|c| c.is_alphanumeric() || c == '-' || ('\u{300}'..='\u{36f}').contains(&c))
            && !label.starts_with('-')
            && !label.ends_with('-')
    });
    ok.then_some(d)
}

/// A sender address, lower-cased: one `@`, a local part without whitespace, control or quote characters, and a
/// valid [`domain`].
fn address(s: &str) -> Option<String> {
    let a = s.to_lowercase();
    if a.chars().count() > MAX_ADDRESS_CHARS {
        return None;
    }
    let (local, host) = a.split_once('@')?;
    let local_ok = !local.is_empty()
        && local.chars().count() <= 64
        && local.chars().all(|c| {
            !c.is_whitespace()
                && !c.is_control()
                && !matches!(c, '@' | '"' | '\\' | '<' | '>' | ',' | ';' | '*')
        });
    if !local_ok {
        return None;
    }
    let host = domain(host)?;
    Some(format!("{local}@{host}"))
}
