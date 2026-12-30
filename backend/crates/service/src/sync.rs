// SPDX-License-Identifier: AGPL-3.0-only
//! Backend → client sync: account snapshot and change feed (P5.13; blueprint §8.2–8.3, ADR-0006, I-06, I-09).
//!
//! * **Snapshot** ([`Service::snapshot`]): one page of an account's metadata — the account, its live folders (first
//!   page only) and its live messages newest first (IDs, time, flags, size, revision, folder IDs; never a body,
//!   snippet, subject or address). The feed head is read **before** the first page's rows, and every page carries
//!   the signed cursor of that head; the page token carries the same cursor plus the keyset position, so the cursor
//!   stays the snapshot's watermark across pages. After the last page the client follows the change feed from it:
//!   whatever committed during the snapshot is replayed (revisions make re-application idempotent).
//! * **Changes** ([`Service::changes`]): one page after a signed cursor. A cursor that is altered, of another
//!   organization or account, under a retired key, below the pruned floor or beyond the head is `CursorExpired`
//!   (410): take a snapshot. The answer is the same in every case, so it never tells whether another tenant's
//!   account exists.
//! * **Classification** (P10.10): a snapshot message carries the caller's classification once the caller has a
//!   priority row for it (decision, reason codes, provenance, score, model and message revision, and the caller's
//!   current Screener choice for its From sender). The feed's content-free `priority.updated` change names only the
//!   user whose row moved: another member's change is left out of the caller's page (the cursor still moves past it),
//!   the caller's own change carries the caller's classification as it is when the page is served. Codes only (I-06);
//!   one user's decisions never reach another member (I-09).
//! * **The user's own folders** (P25.04, [`crate::folder_operations`]): `placements.updated` and `user_folders.updated`
//!   name only the user and message IDs. They are left out for every other member and for an agent, also one of this
//!   user. The page adds where the caller's messages are when it is served; a snapshot message carries its placement.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use std::collections::HashMap;

use decision_engine::{PRIORITY_CHANGED, PRIORITY_USER_KEY};
use domain::folder::Place;
use domain::id::{FolderId, MailboxAccountId, MessageId, ThreadId, UserId, Uuid};
use sqlx::Row;
use sqlx::postgres::PgConnection;
use storage::changes::{self, ChangeError};
use tenancy::authz::Permission;

use crate::folder_operations::{
    MESSAGE_KEY, PLACEMENTS_UPDATED, USER_FOLDERS_UPDATED, USER_KEY, places,
};
use crate::{Caller, Service, ServiceError, require_read};

/// Default snapshot page size.
pub const DEFAULT_SNAPSHOT_LIMIT: u32 = 100;
/// Default change page size.
pub const DEFAULT_CHANGES_LIMIT: u32 = 500;
/// Largest page of either endpoint.
pub const MAX_LIMIT: u32 = 1_000;

/// Version prefix of a snapshot page token.
const PAGE_TOKEN_VERSION: &str = "s1";

/// The account summary of a snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountSummary {
    /// The account.
    pub account: MailboxAccountId,
    /// `personal`, `shared` or `delegated`.
    pub kind: String,
    /// `imap` or `jmap`.
    pub protocol: String,
    /// Provider preset code.
    pub provider_preset: String,
    /// `pending`, `connected`, `degraded`, `auth_required` or `disabled`.
    pub connection_state: String,
    /// Row revision.
    pub revision: i64,
    /// The largest message the mailbox sends, in octets, when known (P21.06, [`crate::accounts::message_limit`]).
    pub message_limit_bytes: Option<i64>,
}

/// A live folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FolderMeta {
    /// The folder.
    pub folder: FolderId,
    /// Provider folder name.
    pub name: String,
    /// The names from the root to the folder's own (P24.02); `None` = not known.
    pub path: Option<Vec<String>>,
    /// Special-use role, if any.
    pub role: Option<String>,
    /// Row revision.
    pub revision: i64,
}

/// Message flags (`domain::mail::MessageFlags` bits: 1 seen, 2 flagged, 4 answered, 8 draft).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Flags {
    /// `\Seen`.
    pub seen: bool,
    /// `\Flagged`.
    pub flagged: bool,
    /// `\Answered`.
    pub answered: bool,
    /// `\Draft`.
    pub draft: bool,
}

impl Flags {
    /// Decodes the stored bit set.
    pub fn from_bits(bits: i16) -> Self {
        Flags {
            seen: bits & 1 != 0,
            flagged: bits & 2 != 0,
            answered: bits & 4 != 0,
            draft: bits & 8 != 0,
        }
    }
}

/// Metadata of one live message (no content, I-06).
#[derive(Clone, Debug, PartialEq)]
pub struct MessageMeta {
    /// The message.
    pub message: MessageId,
    /// Its thread.
    pub thread: ThreadId,
    /// Receive time, RFC 3339 UTC with microseconds.
    pub received_at: String,
    /// Flags.
    pub flags: Flags,
    /// Size in bytes.
    pub size: i64,
    /// Row revision.
    pub revision: i64,
    /// Folders holding the message.
    pub folders: Vec<FolderId>,
    /// The caller's classification, once the caller has a priority row for the message.
    pub classification: Option<Classification>,
    /// Where the caller put it by hand (P25.04); the snapshot fills it, for the caller's own session only.
    pub placement: Option<Place>,
}

/// The caller's Screener choice for a message's From sender.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScreenerState {
    /// Allowed in.
    Allow,
    /// Screened out.
    Deny,
    /// No choice (none made, or cleared).
    None,
}

/// The caller's classification of one message after overrides (P10.10): codes only.
#[derive(Clone, Debug, PartialEq)]
pub struct Classification {
    /// `important`, `not_important`, `needs_review` or `pending`.
    pub decision: String,
    /// Reason codes shown.
    pub reasons: Vec<String>,
    /// `model` or `user_override`.
    pub provenance: String,
    /// Calibrated `important` probability; `None` while pending or uncalibrated.
    pub score: Option<f32>,
    /// Model of the shared classification; `None` while no model decided the message.
    pub model_version: Option<String>,
    /// Message revision the decision belongs to.
    pub message_revision: i64,
    /// The caller's current Screener choice for the From sender.
    pub screener: ScreenerState,
    /// Taxonomy categories of the message for the caller (P10.11): the caller's newest category correction, else the
    /// model's categories from a record with a calibrated category cut-off; `None` while not decided.
    pub categories: Option<Vec<String>>,
    /// `model` or `user_override` for [`Self::categories`]; `None` when they are not decided.
    pub category_provenance: Option<String>,
}

/// One snapshot page.
#[derive(Clone, Debug, PartialEq)]
pub struct Snapshot {
    /// The account.
    pub account: AccountSummary,
    /// Live folders (first page only).
    pub folders: Vec<FolderMeta>,
    /// Live messages, newest first.
    pub messages: Vec<MessageMeta>,
    /// The signed change-feed cursor of the head read before the first page.
    pub cursor: String,
    /// Token of the next page; `None` on the last page.
    pub next_page_token: Option<String>,
}

/// Type of a change field value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ValueType {
    /// A UUID.
    Id,
    /// A non-negative count.
    Count,
    /// `true` / `false`.
    Flag,
    /// A static code.
    Code,
}

/// One allowlisted field of a change payload.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChangeField {
    /// Key code.
    pub key: String,
    /// Value type.
    pub value_type: ValueType,
    /// The value as text.
    pub value: String,
}

/// One change as the client receives it.
#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    /// Position in the account's feed.
    pub seq: i64,
    /// Stable event ID.
    pub event_id: Uuid,
    /// Kind code.
    pub kind: String,
    /// The changed entity.
    pub entity_id: Uuid,
    /// The entity's revision after the change.
    pub entity_revision: i64,
    /// Payload fields.
    pub fields: Vec<ChangeField>,
    /// `priority.updated`: the caller's classification of the message now.
    pub classification: Option<Classification>,
    /// `placements.updated`: where the caller's messages are now; `None`: nowhere, the filters decide (P25.04).
    pub placements: Vec<(MessageId, Option<Place>)>,
}

/// One change page.
#[derive(Clone, Debug, PartialEq)]
pub struct ChangePage {
    /// Changes in ascending `seq`.
    pub changes: Vec<Change>,
    /// Cursor to continue from.
    pub next_cursor: String,
    /// More changes exist after `next_cursor`.
    pub has_more: bool,
}

pub(crate) fn page_limit(limit: Option<i64>, default: u32) -> Result<u32, ServiceError> {
    match limit {
        None => Ok(default),
        Some(n) if (1..=i64::from(MAX_LIMIT)).contains(&n) => Ok(n as u32),
        Some(_) => Err(ServiceError::BadRequest("limit must be between 1 and 1000")),
    }
}

/// Snapshot page position: the snapshot's signed cursor and the last returned `(received_at, id)`.
struct PageToken {
    cursor: String,
    received_at: String,
    message: MessageId,
}

impl PageToken {
    fn encode(&self) -> String {
        URL_SAFE_NO_PAD.encode(format!(
            "{PAGE_TOKEN_VERSION}|{}|{}|{}",
            self.cursor, self.received_at, self.message
        ))
    }

    fn decode(token: &str) -> Result<Self, ServiceError> {
        let bad = || ServiceError::BadRequest("malformed page_token");
        if token.len() > 1024 {
            return Err(bad());
        }
        let raw = URL_SAFE_NO_PAD.decode(token).map_err(|_| bad())?;
        let raw = String::from_utf8(raw).map_err(|_| bad())?;
        let mut it = raw.split('|');
        let (Some(PAGE_TOKEN_VERSION), Some(cursor), Some(received_at), Some(message), None) =
            (it.next(), it.next(), it.next(), it.next(), it.next())
        else {
            return Err(bad());
        };
        // `received_at` is our own UTC text and is bound as `timestamptz`: a value Postgres refuses would be a 500.
        if !is_utc_timestamp(received_at) {
            return Err(bad());
        }
        Ok(PageToken {
            cursor: cursor.to_owned(),
            received_at: received_at.to_owned(),
            message: message.parse().map_err(|_| bad())?,
        })
    }
}

/// Suffix of a page token's `received_at` before the common era (P5.20): `to_char(…, 'YYYY')` prints 2 BC as
/// `0002`, which Postgres reads back as 2 AD, so the token carries the era Postgres' `timestamptz` input understands.
pub(crate) const BC_SUFFIX: &str = " BC";

/// `YYYY-MM-DDTHH:MM:SS[.f{1,6}]Z` naming a real instant (calendar day checked, no leap second): the form the
/// snapshot emits, and nothing Postgres would refuse as `timestamptz` (P5.17). The year is 0001–9999 in four digits
/// or, as `to_char(…, 'YYYY')` prints a later year, 10000 up to Postgres' largest year 294276 in five or six digits
/// without a leading zero (P5.18). A page token adds ` BC` before the common era (P5.20): the year is then 0001–4714
/// in four digits (proleptic Gregorian, 1 BC a leap year), no earlier than Postgres' first instant
/// `4714-11-24T00:00:00Z BC`.
pub(crate) fn is_utc_timestamp(s: &str) -> bool {
    /// Postgres' largest `timestamptz` year (its last instant is `294276-12-31T23:59:59.999999Z`).
    const MAX_YEAR: u32 = 294_276;
    /// Postgres' earliest `timestamptz` year, BC (its first instant is `4714-11-24T00:00:00Z BC`).
    const MIN_BC_YEAR: u32 = 4714;
    let (s, bc) = match s.strip_suffix(BC_SUFFIX) {
        Some(rest) => (rest, true),
        None => (s, false),
    };
    let digits = |d: &[u8]| -> Option<u32> {
        d.iter()
            .all(u8::is_ascii_digit)
            .then(|| d.iter().fold(0, |n, c| n * 10 + u32::from(c - b'0')))
    };
    let full = s.as_bytes();
    // The year is everything before the first `-`.
    let Some(y) = full.iter().position(|&c| c == b'-') else {
        return false;
    };
    if !(4..=6).contains(&y) || (y > 4 && (full[0] == b'0' || bc)) {
        return false;
    }
    let year = digits(&full[..y]);
    // From here the layout is the four-digit one shifted by the extra year digits.
    let b = &full[y - 4..];
    let num = |r: std::ops::Range<usize>| b.get(r).and_then(digits);
    let shape = b.len() >= 20
        && b[4] == b'-'
        && b[7] == b'-'
        && b[10] == b'T'
        && b[13] == b':'
        && b[16] == b':';
    let tail = match b.get(19..) {
        Some(b"Z") => true,
        Some([b'.', frac @ .., b'Z']) => {
            (1..=6).contains(&frac.len()) && frac.iter().all(u8::is_ascii_digit)
        }
        _ => false,
    };
    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) = (
        year,
        num(5..7),
        num(8..10),
        num(11..13),
        num(14..16),
        num(17..19),
    ) else {
        return false;
    };
    // Leap years follow the astronomical year: 1 BC is year 0, 5 BC is year -4.
    let astro = if bc { year.wrapping_sub(1) } else { year };
    let leap = astro % 4 == 0 && (astro % 100 != 0 || astro % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    let in_range = if bc {
        (1..MIN_BC_YEAR).contains(&year) || (year == MIN_BC_YEAR && (month, day) >= (11, 24))
    } else {
        (1..=MAX_YEAR).contains(&year)
    };
    shape
        && tail
        && in_range
        && (1..=days).contains(&day)
        && hour < 24
        && minute < 60
        && second < 60
}

pub(crate) fn parse_id<T: std::str::FromStr>(s: &str) -> Result<T, ServiceError> {
    s.parse()
        .map_err(|_| ServiceError::Internal("unreadable_id"))
}

fn change_error(e: ChangeError) -> ServiceError {
    match e {
        ChangeError::ResetRequired => ServiceError::CursorExpired,
        ChangeError::UnknownAccount | ChangeError::PermissionDenied => ServiceError::NotFound,
        ChangeError::Invalid => ServiceError::BadRequest("invalid page bounds"),
        ChangeError::Randomness | ChangeError::Database(_) => ServiceError::Internal("change_feed"),
    }
}

/// Field list of a stored safe payload (a flat JSON object of IDs, counts, flags and codes).
fn fields(payload_json: &str) -> Result<Vec<ChangeField>, ServiceError> {
    let unreadable = || ServiceError::Internal("unreadable_payload");
    let value: serde_json::Value = serde_json::from_str(payload_json).map_err(|_| unreadable())?;
    let serde_json::Value::Object(map) = value else {
        return Err(unreadable());
    };
    let mut out = Vec::with_capacity(map.len());
    for (key, v) in map {
        let (value_type, value) = match v {
            serde_json::Value::Bool(b) => (ValueType::Flag, b.to_string()),
            serde_json::Value::Number(n) if n.is_u64() => (ValueType::Count, n.to_string()),
            serde_json::Value::String(s) if s.parse::<Uuid>().is_ok() => (ValueType::Id, s),
            serde_json::Value::String(s) => (ValueType::Code, s),
            // A repeatable ID field (`storage::changes::SafePayload::with_ids`): one field per ID.
            serde_json::Value::Array(ids) => {
                for id in ids {
                    match id {
                        serde_json::Value::String(s) if s.parse::<Uuid>().is_ok() => {
                            out.push(ChangeField {
                                key: key.clone(),
                                value_type: ValueType::Id,
                                value: s,
                            })
                        }
                        _ => return Err(unreadable()),
                    }
                }
                continue;
            }
            _ => return Err(unreadable()),
        };
        out.push(ChangeField {
            key,
            value_type,
            value,
        });
    }
    Ok(out)
}

/// The caller's classifications of `messages` (P10.10), read in the caller's tenant transaction: the caller's own
/// priority rows only, with the shared row's model and the newest Screener override of the message's first From sender.
pub(crate) async fn classifications_of(
    conn: &mut PgConnection,
    user: UserId,
    messages: &[MessageId],
) -> Result<HashMap<MessageId, Classification>, ServiceError> {
    if messages.is_empty() {
        return Ok(HashMap::new());
    }
    let ids: Vec<String> = messages.iter().map(ToString::to_string).collect();
    let rows = sqlx::query(
        "SELECT p.message_id::text, p.decision, p.reason_codes, p.provenance, p.score,
                COALESCE(p.message_revision, m.revision), c.model_version,
                (SELECT o.kind FROM user_overrides o
                   JOIN participants pa ON pa.keyed_lookup_hash = o.sender_hash
                                       AND pa.lookup_key_version = o.sender_key_version
                  WHERE o.user_id = p.user_id AND o.kind IN ('screener_allow', 'screener_deny')
                    AND pa.message_id = p.message_id AND pa.role = 'from'
                    AND pa.position = (SELECT min(q.position) FROM participants q
                                        WHERE q.message_id = p.message_id AND q.role = 'from')
                  ORDER BY o.updated_at DESC, o.id DESC LIMIT 1),
                (SELECT (o.value -> 'categories')::text FROM user_overrides o
                  WHERE o.user_id = p.user_id AND o.kind = 'category_correction' AND o.message_id = p.message_id
                  ORDER BY o.updated_at DESC, o.id DESC LIMIT 1),
                (c.task_outputs -> 'categories')::text
           FROM priorities p
           JOIN messages m ON m.id = p.message_id AND m.deleted_at IS NULL
           LEFT JOIN classifications c ON c.message_id = p.message_id
          WHERE p.user_id = $1::uuid AND p.message_id = ANY($2::uuid[])",
    )
    .bind(user.to_string())
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = HashMap::with_capacity(rows.len());
    for r in rows {
        let screener = match r.get::<Option<String>, _>(7).as_deref() {
            Some("screener_allow") => ScreenerState::Allow,
            Some("screener_deny") => ScreenerState::Deny,
            _ => ScreenerState::None,
        };
        let corrected = category_list(r.get::<Option<String>, _>(8).as_deref());
        let (categories, category_provenance) = match corrected {
            Some(c) => (Some(c), Some("user_override".to_owned())),
            None => match category_list(r.get::<Option<String>, _>(9).as_deref()) {
                Some(c) => (Some(c), Some("model".to_owned())),
                None => (None, None),
            },
        };
        out.insert(
            parse_id(r.get::<&str, _>(0))?,
            Classification {
                categories,
                category_provenance,
                decision: r.get(1),
                reasons: r.get(2),
                provenance: r.get(3),
                score: r.get(4),
                message_revision: r.get(5),
                model_version: r.get(6),
                screener,
            },
        );
    }
    Ok(out)
}

/// A stored JSON category list, kept to taxonomy v1 labels (distinct, in stored order); `None` when absent or not a list.
fn category_list(json: Option<&str>) -> Option<Vec<String>> {
    let value: serde_json::Value = serde_json::from_str(json?).ok()?;
    let labels = decision_engine::category_labels();
    let mut out: Vec<String> = Vec::new();
    for v in value.as_array()? {
        if let Some(l) = v.as_str()
            && labels.contains(&l)
            && !out.iter().any(|o| o == l)
        {
            out.push(l.to_owned());
        }
    }
    Some(out)
}

/// The user a stored payload names under `key`, if any.
fn user_of(payload_json: &str, key: &str) -> Option<UserId> {
    let value: serde_json::Value = serde_json::from_str(payload_json).ok()?;
    value.get(key)?.as_str()?.parse().ok()
}

/// Whether the user's own session asks, not an agent: the user's folders are no agent's business (P25.04).
fn own_session() -> bool {
    crate::agents::current_agent().is_none()
}

impl Service {
    /// `GET /v1/accounts/{account_id}/snapshot`.
    pub async fn snapshot(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        page_token: Option<&str>,
        limit: Option<i64>,
    ) -> Result<Snapshot, ServiceError> {
        let limit = page_limit(limit, DEFAULT_SNAPSHOT_LIMIT)?;
        let token = page_token.map(PageToken::decode).transpose()?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        require_read(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let organization = auth.context.organization;
        let cursor = match &token {
            Some(t) => {
                self.keyring()
                    .verify(&t.cursor, organization, account)
                    .map_err(|_| ServiceError::CursorExpired)?;
                t.cursor.clone()
            }
            None => {
                // The watermark: read before any row of the first page.
                let head = changes::head(&mut auth.tx, account)
                    .await
                    .map_err(change_error)?;
                self.keyring().issue(organization, account, head.last_seq)
            }
        };
        let row = sqlx::query(
            "SELECT kind, protocol, provider_preset, connection_state, revision,
                    (capabilities->>'message_bytes')::int8
               FROM mailbox_accounts WHERE id = $1::uuid",
        )
        .bind(account.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?
        .ok_or(ServiceError::NotFound)?;
        let summary = AccountSummary {
            message_limit_bytes: crate::accounts::message_limit(row.get(2), row.get(5)),
            account,
            kind: row.get(0),
            protocol: row.get(1),
            provider_preset: row.get(2),
            connection_state: row.get(3),
            revision: row.get(4),
        };
        let mut folders = Vec::new();
        if token.is_none() {
            let rows = sqlx::query(
                "SELECT id::text, name, role, revision, path FROM folders
                  WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL ORDER BY id",
            )
            .bind(account.to_string())
            .fetch_all(&mut *auth.tx)
            .await?;
            for r in rows {
                folders.push(FolderMeta {
                    folder: parse_id(r.get::<&str, _>(0))?,
                    name: r.get(1),
                    role: r.get(2),
                    revision: r.get(3),
                    path: r.get(4),
                });
            }
        }
        let (after_at, after_id) = match &token {
            Some(t) => (Some(t.received_at.clone()), Some(t.message.to_string())),
            None => (None, None),
        };
        let rows = sqlx::query(
            "SELECT m.id::text, m.thread_id::text,
                    to_char(m.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
                    m.flags, m.size, m.revision,
                    ARRAY(SELECT l.folder_id::text FROM message_locations l
                           WHERE l.message_id = m.id ORDER BY 1),
                    to_char(m.received_at AT TIME ZONE 'UTC', 'BC') = 'BC'
               FROM messages m
              WHERE m.mailbox_account_id = $1::uuid AND m.deleted_at IS NULL
                AND ($2::timestamptz IS NULL OR (m.received_at, m.id) < ($2::timestamptz, $3::uuid))
              ORDER BY m.received_at DESC, m.id DESC
              LIMIT $4",
        )
        .bind(account.to_string())
        .bind(after_at)
        .bind(after_id)
        .bind(i64::from(limit) + 1)
        .fetch_all(&mut *auth.tx)
        .await?;
        let more = rows.len() > limit as usize;
        let mut messages = Vec::with_capacity(rows.len().min(limit as usize));
        // Whether the last returned row is before the common era: its token position needs the era (P5.20).
        let mut last_bc = false;
        for r in rows.into_iter().take(limit as usize) {
            let folder_ids: Vec<String> = r.get(6);
            last_bc = r.get(7);
            messages.push(MessageMeta {
                message: parse_id(r.get::<&str, _>(0))?,
                thread: parse_id(r.get::<&str, _>(1))?,
                received_at: r.get(2),
                flags: Flags::from_bits(r.get(3)),
                size: r.get(4),
                revision: r.get(5),
                folders: folder_ids
                    .iter()
                    .map(|f| parse_id(f))
                    .collect::<Result<_, _>>()?,
                classification: None,
                placement: None,
            });
        }
        let ids: Vec<MessageId> = messages.iter().map(|m| m.message).collect();
        let mut found = classifications_of(&mut auth.tx, auth.context.user, &ids).await?;
        for m in &mut messages {
            m.classification = found.remove(&m.message);
        }
        if own_session() {
            let (organization, user) = (organization, auth.context.user);
            let put = places(&mut auth.tx, organization, user, &[account], &ids).await?;
            for m in &mut messages {
                m.placement = put.get(&m.message).copied().flatten();
            }
        }
        let next_page_token = match (more, messages.last()) {
            (true, Some(last)) => Some(
                PageToken {
                    cursor: cursor.clone(),
                    received_at: if last_bc {
                        format!("{}{BC_SUFFIX}", last.received_at)
                    } else {
                        last.received_at.clone()
                    },
                    message: last.message,
                }
                .encode(),
            ),
            _ => None,
        };
        Ok(Snapshot {
            account: summary,
            folders,
            messages,
            cursor,
            next_page_token,
        })
    }

    /// `GET /v1/accounts/{account_id}/changes`.
    pub async fn changes(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        cursor: &str,
        limit: Option<i64>,
    ) -> Result<ChangePage, ServiceError> {
        let limit = page_limit(limit, DEFAULT_CHANGES_LIMIT)?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        require_read(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let organization = auth.context.organization;
        let after = self
            .keyring()
            .verify(cursor, organization, account)
            .map_err(|_| ServiceError::CursorExpired)?;
        let page = changes::changes_after(&mut auth.tx, account, after, limit)
            .await
            .map_err(change_error)?;
        // P10.10: another member's priority change is left out; the caller's own carries their classification now.
        let user = auth.context.user;
        let mut changes = Vec::with_capacity(page.changes.len());
        let mut wanted = Vec::new();
        let mut placed = Vec::new();
        for c in page.changes {
            let priority = c.kind == PRIORITY_CHANGED;
            if priority {
                if user_of(&c.payload_json, PRIORITY_USER_KEY) != Some(user) {
                    continue;
                }
                wanted.push(MessageId::from_uuid(c.entity_id));
            }
            let placements = c.kind == PLACEMENTS_UPDATED;
            let personal = placements || c.kind == USER_FOLDERS_UPDATED;
            if personal && (!own_session() || user_of(&c.payload_json, USER_KEY) != Some(user)) {
                continue;
            }
            let moved: Vec<MessageId> = if placements {
                fields(&c.payload_json)?
                    .iter()
                    .filter(|f| f.key == MESSAGE_KEY)
                    .map(|f| parse_id(&f.value))
                    .collect::<Result<_, _>>()?
            } else {
                Vec::new()
            };
            placed.extend(&moved);
            changes.push(Change {
                seq: c.seq,
                event_id: c.event_id,
                kind: c.kind,
                entity_id: c.entity_id,
                entity_revision: c.entity_revision,
                fields: if priority || personal {
                    Vec::new()
                } else {
                    fields(&c.payload_json)?
                },
                classification: None,
                placements: moved.into_iter().map(|m| (m, None)).collect(),
            });
        }
        let found = classifications_of(&mut auth.tx, user, &wanted).await?;
        placed.sort_unstable();
        placed.dedup();
        let put = places(&mut auth.tx, organization, user, &[account], &placed).await?;
        for c in &mut changes {
            c.placements.retain_mut(|(m, place)| {
                let now = put.get(m);
                *place = now.copied().flatten();
                now.is_some()
            });
            if c.kind == PRIORITY_CHANGED {
                c.classification = found.get(&MessageId::from_uuid(c.entity_id)).cloned();
            }
        }
        Ok(ChangePage {
            changes,
            next_cursor: self.keyring().issue(organization, account, page.next_seq),
            has_more: page.has_more,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_token_round_trip_and_refusals() {
        let t = PageToken {
            cursor: "abc_-".into(),
            received_at: "2026-12-09T08:00:00.000000Z".into(),
            message: "01900000-0000-7000-8000-0000000a0006".parse().unwrap(),
        };
        let back = PageToken::decode(&t.encode()).unwrap();
        assert_eq!(
            (back.cursor, back.received_at, back.message),
            (t.cursor, t.received_at, t.message)
        );
        for bad in [
            "",
            "!!!",
            &URL_SAFE_NO_PAD.encode("s1|c|2026|not-a-uuid"),
            &URL_SAFE_NO_PAD
                .encode("s2|c|2026-12-09T08:00:00Z|01900000-0000-7000-8000-0000000a0006"),
            &URL_SAFE_NO_PAD.encode("s1|c|2026'; DROP|01900000-0000-7000-8000-0000000a0006"),
            &URL_SAFE_NO_PAD.encode("s1|c|2026|01900000-0000-7000-8000-0000000a0006|x"),
        ] {
            assert!(PageToken::decode(bad).is_err(), "{bad}");
        }
    }

    /// P5.17: `received_at` must be a real UTC timestamp, else Postgres fails the `timestamptz` bind (500).
    #[test]
    fn page_token_received_at_is_a_real_timestamp() {
        let token = |at: &str| {
            URL_SAFE_NO_PAD.encode(format!("s1|c|{at}|01900000-0000-7000-8000-0000000a0006"))
        };
        for good in [
            "2026-12-09T08:00:00.000000Z",
            "2026-12-09T08:00:00Z",
            "2024-02-29T23:59:59.999999Z",
            "0001-01-01T00:00:00.0Z",
            // P5.18: Postgres `to_char(…, 'YYYY')` prints a year past 9999 with more digits; up to its largest instant.
            "10000-01-01T00:00:00.000000Z",
            "99999-12-31T23:59:59.999999Z",
            "294276-12-31T23:59:59.999999Z",
            "200000-02-29T00:00:00Z",
            // P5.20: before the common era the token carries ` BC`; 1 BC and 5 BC are leap years.
            "0002-06-01T00:00:00.000000Z BC",
            "0001-02-29T00:00:00Z BC",
            "0005-02-29T00:00:00Z BC",
            "4713-01-01T00:00:00Z BC",
            "4714-11-24T00:00:00.000000Z BC",
            "4714-12-31T23:59:59.999999Z BC",
        ] {
            let t = PageToken::decode(&token(good)).unwrap_or_else(|_| panic!("{good}"));
            assert_eq!(t.received_at, good);
        }
        for bad in [
            "2026-99-99T00:00:00Z",
            "2026-00-10T00:00:00Z",
            "2026-12-00T00:00:00Z",
            "2026-12-32T00:00:00Z",
            "2026-04-31T00:00:00Z",
            "2025-02-29T00:00:00Z",
            "1900-02-29T00:00:00Z",
            "0000-01-01T00:00:00Z",
            "2026-12-09T24:00:00Z",
            "2026-12-09T08:60:00Z",
            "2026-12-09T08:00:60Z",
            "2026-12-09T08:00:00",
            "2026-12-09 08:00:00Z",
            "2026-12-09T08:00:00.Z",
            "2026-12-09T08:00:00.0000000Z",
            "2026-12-09T08:00:00.000000ZZ",
            "2026-12-9T08:00:00Z",
            "294277-01-01T00:00:00Z",
            "999999-12-31T23:59:59Z",
            "1000000-01-01T00:00:00Z",
            "010000-01-01T00:00:00Z",
            "02026-12-09T08:00:00Z",
            "10001-02-29T00:00:00Z",
            "10000-1-01T00:00:00Z",
            "-2026-12-09T08:00:00Z",
            "+10000-01-01T00:00:00Z",
            "2026-12-09T8:00:00Z",
            "2026-12-09T08:00Z",
            "2026-12-09",
            "--::TZ",
            "2026",
            "",
            // P5.20: no BC year before Postgres' first instant, none past four digits, no other era spelling.
            "0000-01-01T00:00:00Z BC",
            "4714-11-23T23:59:59.999999Z BC",
            "4715-01-01T00:00:00Z BC",
            "10000-01-01T00:00:00Z BC",
            "0002-02-29T00:00:00Z BC",
            "0004-02-29T00:00:00Z BC",
            "0002-06-01T00:00:00Z bc",
            "0002-06-01T00:00:00ZBC",
            "0002-06-01T00:00:00Z  BC",
            "0002-06-01T00:00:00Z AD",
            "0002-06-01T00:00:00Z BC BC",
        ] {
            assert!(PageToken::decode(&token(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn limits() {
        assert_eq!(page_limit(None, 100), Ok(100));
        assert_eq!(page_limit(Some(1000), 100), Ok(1000));
        assert!(page_limit(Some(0), 100).is_err());
        assert!(page_limit(Some(1001), 100).is_err());
        assert!(page_limit(Some(-5), 100).is_err());
    }

    #[test]
    fn payload_fields_are_typed() {
        let f = fields(
            r#"{"flags": 3, "folder_id": "01900000-0000-7000-8000-0000000a0004", "seen": true, "origin": "provider"}"#,
        )
        .unwrap();
        let got: Vec<_> = f
            .iter()
            .map(|c| (c.key.as_str(), c.value_type, c.value.as_str()))
            .collect();
        assert_eq!(
            got,
            vec![
                ("flags", ValueType::Count, "3"),
                (
                    "folder_id",
                    ValueType::Id,
                    "01900000-0000-7000-8000-0000000a0004"
                ),
                ("origin", ValueType::Code, "provider"),
                ("seen", ValueType::Flag, "true"),
            ]
        );
        assert!(fields(r#"{"x": {"nested": 1}}"#).is_err());
        // A repeatable ID field becomes one field per ID; anything but IDs in a list is refused.
        let f = fields(
            r#"{"folder_id": ["01900000-0000-7000-8000-0000000a0004", "01900000-0000-7000-8000-0000000a0005"], "folder_count": 2}"#,
        )
        .unwrap();
        let got: Vec<_> = f
            .iter()
            .map(|c| (c.key.as_str(), c.value_type, c.value.as_str()))
            .collect();
        assert_eq!(
            got,
            vec![
                ("folder_count", ValueType::Count, "2"),
                (
                    "folder_id",
                    ValueType::Id,
                    "01900000-0000-7000-8000-0000000a0004"
                ),
                (
                    "folder_id",
                    ValueType::Id,
                    "01900000-0000-7000-8000-0000000a0005"
                ),
            ]
        );
        assert!(fields(r#"{"folder_id": ["inbox"]}"#).is_err());
        assert!(fields(r#"{"folder_id": [1]}"#).is_err());
        assert!(fields("[1]").is_err());
    }
}
