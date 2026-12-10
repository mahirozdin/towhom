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

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use domain::id::{FolderId, MailboxAccountId, MessageId, ThreadId, Uuid};
use sqlx::Row;
use storage::changes::{self, ChangeError};
use tenancy::authz::Permission;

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
}

/// A live folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FolderMeta {
    /// The folder.
    pub folder: FolderId,
    /// Provider folder name.
    pub name: String,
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
#[derive(Clone, Debug, PartialEq, Eq)]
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
}

/// One snapshot page.
#[derive(Clone, Debug, PartialEq, Eq)]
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
#[derive(Clone, Debug, PartialEq, Eq)]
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
}

/// One change page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChangePage {
    /// Changes in ascending `seq`.
    pub changes: Vec<Change>,
    /// Cursor to continue from.
    pub next_cursor: String,
    /// More changes exist after `next_cursor`.
    pub has_more: bool,
}

fn page_limit(limit: Option<i64>, default: u32) -> Result<u32, ServiceError> {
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
        // `received_at` is our own RFC 3339 text: digits, '-', ':', 'T', '.', 'Z' only.
        if received_at.is_empty()
            || received_at.len() > 40
            || !received_at
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'-' | b':' | b'T' | b'.' | b'Z'))
        {
            return Err(bad());
        }
        Ok(PageToken {
            cursor: cursor.to_owned(),
            received_at: received_at.to_owned(),
            message: message.parse().map_err(|_| bad())?,
        })
    }
}

fn parse_id<T: std::str::FromStr>(s: &str) -> Result<T, ServiceError> {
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
            "SELECT kind, protocol, provider_preset, connection_state, revision
               FROM mailbox_accounts WHERE id = $1::uuid",
        )
        .bind(account.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?
        .ok_or(ServiceError::NotFound)?;
        let summary = AccountSummary {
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
                "SELECT id::text, name, role, revision FROM folders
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
                           WHERE l.message_id = m.id ORDER BY 1)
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
        for r in rows.into_iter().take(limit as usize) {
            let folder_ids: Vec<String> = r.get(6);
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
            });
        }
        let next_page_token = match (more, messages.last()) {
            (true, Some(last)) => Some(
                PageToken {
                    cursor: cursor.clone(),
                    received_at: last.received_at.clone(),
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
        let changes = page
            .changes
            .into_iter()
            .map(|c| {
                Ok(Change {
                    seq: c.seq,
                    event_id: c.event_id,
                    kind: c.kind,
                    entity_id: c.entity_id,
                    entity_revision: c.entity_revision,
                    fields: fields(&c.payload_json)?,
                })
            })
            .collect::<Result<Vec<_>, ServiceError>>()?;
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
