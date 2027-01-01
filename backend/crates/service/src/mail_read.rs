// SPDX-License-Identifier: AGPL-3.0-only
//! Read side of the agent REST surface (P14.18; blueprint §13.2, docs/api/rest.md#mail-and-events): an account's
//! provider folders, a scoped message list, one thread, and the event replay.
//!
//! Every call takes the same steps as the rest of the service layer (I-11): organization, explicit authorization
//! `MailboxRead` (every role), a live grant on the account (any scope; an agent also only the accounts its grant
//! lists, P14.02), the quota. An ungranted, foreign or unknown account, folder or thread is `not_found`, never
//! `403`, so its existence is not revealed (I-09). The answers are metadata only — IDs, times, flags, sizes,
//! folders, the caller's own classification — never a body, snippet, subject or address (I-06); a message's content
//! is read through `POST /v1/context` with its representation scope (P14.14). The agent's operation scope
//! (`mail:metadata`, `events:read`) is checked by the REST gate from the contract's `x-scope` before the call.
//!
//! **Events** ([`Service::list_events`]): the organization's `webhook_events` (the webhook outbox, P14.05) after an
//! opaque cursor, ascending `sequence`, filtered by the same rule as a webhook delivery's scope re-check
//! (`service::webhooks`): an account event only while the caller holds a live grant on its account (an agent: also
//! listed in the grant); an account-less event only when it names no member or names the caller's membership.
//! Events exist only while the organization has an enabled webhook endpoint or a live `events:read` agent grant
//! (P14.22, owner decision KR43, `storage::webhook_outbox::emit`): a member session without either sees no new ones.
//! That limits recording only: the replay never asks whether a reader still exists, so retained events stay
//! replayable after the last endpoint or `events:read` grant is gone (P14.29).

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use domain::id::{FolderId, MailboxAccountId, MessageId, ThreadId, Uuid};
use sqlx::Row;
use sqlx::postgres::PgConnection;
use tenancy::authz::Permission;

use crate::sync::{
    BC_SUFFIX, FolderMeta, MessageMeta, classifications_of, is_utc_timestamp, page_limit, parse_id,
};
use crate::{Caller, READ_SCOPES, Service, ServiceError, require_read};

/// Default page size of the message list and a thread.
pub const DEFAULT_MESSAGES_LIMIT: u32 = 100;
/// Default page size of the event replay.
pub const DEFAULT_EVENTS_LIMIT: u32 = 100;

const MESSAGES_TOKEN: &str = "m1";
const THREAD_TOKEN: &str = "t1";
const EVENTS_CURSOR: &str = "e1";

/// One page of an account's messages.
#[derive(Clone, Debug, PartialEq)]
pub struct MessagePage {
    /// Live messages, newest first.
    pub messages: Vec<MessageMeta>,
    /// Token of the next (older) page; `None` on the last page.
    pub next_page_token: Option<String>,
}

/// One thread with a page of its messages.
#[derive(Clone, Debug, PartialEq)]
pub struct ThreadPage {
    /// The thread.
    pub thread: ThreadId,
    /// Its account.
    pub account: MailboxAccountId,
    /// Last activity, RFC 3339 UTC.
    pub last_activity_at: String,
    /// `low`, `medium` or `high`.
    pub confidence: String,
    /// `open`, `pending` or `closed`.
    pub status: String,
    /// Row revision.
    pub revision: i64,
    /// Live messages, oldest first.
    pub messages: Vec<MessageMeta>,
    /// Token of the next (newer) page; `None` on the last page.
    pub next_page_token: Option<String>,
}

/// One replayed event, as the webhook envelope carries it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplayedEvent {
    /// Stable event ID.
    pub id: Uuid,
    /// Event type.
    pub event_type: String,
    /// Schema version of `data`.
    pub schema_version: i32,
    /// RFC 3339 UTC.
    pub occurred_at: String,
    /// The account the event is about.
    pub account: Option<MailboxAccountId>,
    /// Monotonic sequence (gaps allowed).
    pub sequence: i64,
    /// The metadata object as compact JSON text.
    pub data: String,
}

/// One page of the event replay.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventPage {
    /// Events in ascending sequence.
    pub events: Vec<ReplayedEvent>,
    /// Cursor to continue from.
    pub next_cursor: String,
    /// More events exist after `next_cursor`.
    pub has_more: bool,
}

/// A keyset position `(received_at, message)` of the message list (`m1`) or a thread (`t1`).
fn encode_position(kind: &str, received_at: &str, bc: bool, message: MessageId) -> String {
    let at = if bc {
        format!("{received_at}{BC_SUFFIX}")
    } else {
        received_at.to_owned()
    };
    URL_SAFE_NO_PAD.encode(format!("{kind}|{at}|{message}"))
}

fn decode_position(kind: &str, token: &str) -> Result<(String, MessageId), ServiceError> {
    let bad = || ServiceError::BadRequest("malformed page_token");
    if token.len() > 1024 {
        return Err(bad());
    }
    let raw =
        String::from_utf8(URL_SAFE_NO_PAD.decode(token).map_err(|_| bad())?).map_err(|_| bad())?;
    let mut it = raw.split('|');
    let (Some(k), Some(at), Some(message), None) = (it.next(), it.next(), it.next(), it.next())
    else {
        return Err(bad());
    };
    // `at` is bound as `timestamptz`: a value Postgres refuses would be a 500.
    if k != kind || !is_utc_timestamp(at) {
        return Err(bad());
    }
    Ok((at.to_owned(), message.parse().map_err(|_| bad())?))
}

fn encode_cursor(sequence: i64) -> String {
    URL_SAFE_NO_PAD.encode(format!("{EVENTS_CURSOR}|{sequence}"))
}

fn decode_cursor(cursor: &str) -> Result<i64, ServiceError> {
    let bad = || ServiceError::BadRequest("malformed cursor");
    if cursor.len() > 128 {
        return Err(bad());
    }
    let raw =
        String::from_utf8(URL_SAFE_NO_PAD.decode(cursor).map_err(|_| bad())?).map_err(|_| bad())?;
    let (k, n) = raw.split_once('|').ok_or_else(bad)?;
    if k != EVENTS_CURSOR || n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
        return Err(bad());
    }
    n.parse().map_err(|_| bad())
}

/// The selected message columns (see [`read_messages`]).
macro_rules! message_columns {
    () => {
        "m.id::text, m.thread_id::text,
        to_char(m.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
        m.flags, m.size, m.revision,
        ARRAY(SELECT l.folder_id::text FROM message_locations l WHERE l.message_id = m.id ORDER BY 1),
        to_char(m.received_at AT TIME ZONE 'UTC', 'BC') = 'BC'"
    };
}

/// One `GET /v1/messages` statement: `$1` account, then `$2` folder when `$folder` is given, then the keyset position
/// (`timestamptz`, `uuid`) when `$after` is given, then the limit.
macro_rules! list_messages_statement {
    ($folder:literal, $after:literal, $limit:literal) => {
        concat!(
            "SELECT ",
            message_columns!(),
            "
               FROM messages m
              WHERE m.mailbox_account_id = $1::uuid AND m.deleted_at IS NULL",
            $folder,
            $after,
            "
              ORDER BY m.received_at DESC, m.id DESC
              LIMIT ",
            $limit
        )
    };
}

/// The statement of one `GET /v1/messages` page (P17.11; parameters in [`list_messages_statement!`]'s order).
///
/// One statement per shape, never `($n IS NULL OR …)`: in a plan made for any parameter value (PostgreSQL's cached
/// generic plan of a pooled connection) such a disjunction cannot become a semi-join or an index condition, so the
/// folder filter hashed every location of the folder and the keyset position filtered every newer row on each
/// request (172 ms p95 at 100 000 messages, docs/benchmarks/load-and-chaos.md). With the shapes split, a page walks
/// `messages_account_received_idx` from its position and probes each candidate's locations: rows in proportion to
/// the page, not to the account or folder.
#[doc(hidden)]
pub fn list_messages_sql(folder: bool, after: bool) -> &'static str {
    match (folder, after) {
        (false, false) => list_messages_statement!("", "", "$2"),
        (false, true) => list_messages_statement!(
            "",
            "
                AND (m.received_at, m.id) < ($2::timestamptz, $3::uuid)",
            "$4"
        ),
        (true, false) => list_messages_statement!(
            "
                AND EXISTS (SELECT 1 FROM message_locations l WHERE l.message_id = m.id AND l.folder_id = $2::uuid)",
            "",
            "$3"
        ),
        (true, true) => list_messages_statement!(
            "
                AND EXISTS (SELECT 1 FROM message_locations l WHERE l.message_id = m.id AND l.folder_id = $2::uuid)",
            "
                AND (m.received_at, m.id) < ($3::timestamptz, $4::uuid)",
            "$5"
        ),
    }
}

/// Rows of `message_columns!` as messages with the caller's classifications, plus the last row's era (P5.20).
async fn read_messages(
    conn: &mut PgConnection,
    user: domain::id::UserId,
    rows: Vec<sqlx::postgres::PgRow>,
    limit: u32,
) -> Result<(Vec<MessageMeta>, bool), ServiceError> {
    let mut out = Vec::with_capacity(rows.len().min(limit as usize));
    let mut last_bc = false;
    for r in rows.into_iter().take(limit as usize) {
        let folders: Vec<String> = r.get(6);
        last_bc = r.get(7);
        out.push(MessageMeta {
            message: parse_id(r.get::<&str, _>(0))?,
            thread: parse_id(r.get::<&str, _>(1))?,
            received_at: r.get(2),
            flags: crate::sync::Flags::from_bits(r.get(3)),
            size: r.get(4),
            revision: r.get(5),
            folders: folders
                .iter()
                .map(|f| parse_id(f))
                .collect::<Result<_, _>>()?,
            classification: None,
            placement: None,
        });
    }
    let ids: Vec<MessageId> = out.iter().map(|m| m.message).collect();
    let mut found = classifications_of(conn, user, &ids).await?;
    for m in &mut out {
        m.classification = found.remove(&m.message);
    }
    Ok((out, last_bc))
}

impl Service {
    /// `GET /v1/accounts/{account_id}/folders`: the account's live provider folders, ordered by ID.
    pub async fn list_folders(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
    ) -> Result<Vec<FolderMeta>, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        require_read(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let rows = sqlx::query(
            "SELECT id::text, name, role, revision, path FROM folders
              WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL ORDER BY id",
        )
        .bind(account.to_string())
        .fetch_all(&mut *auth.tx)
        .await?;
        rows.into_iter()
            .map(|r| {
                Ok(FolderMeta {
                    folder: parse_id(r.get::<&str, _>(0))?,
                    name: r.get(1),
                    role: r.get(2),
                    revision: r.get(3),
                    path: r.get(4),
                })
            })
            .collect()
    }

    /// `GET /v1/messages`: one page of the account's live messages, newest first, optionally only those in `folder`.
    pub async fn list_messages(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        folder: Option<FolderId>,
        page_token: Option<&str>,
        limit: Option<i64>,
    ) -> Result<MessagePage, ServiceError> {
        let limit = page_limit(limit, DEFAULT_MESSAGES_LIMIT)?;
        let after = page_token
            .map(|t| decode_position(MESSAGES_TOKEN, t))
            .transpose()?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        require_read(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        if let Some(f) = folder {
            let live: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM folders
                                 WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND deleted_at IS NULL)",
            )
            .bind(f.to_string())
            .bind(account.to_string())
            .fetch_one(&mut *auth.tx)
            .await?;
            if !live {
                return Err(ServiceError::NotFound);
            }
        }
        let mut query = sqlx::query(list_messages_sql(folder.is_some(), after.is_some()))
            .bind(account.to_string());
        if let Some(f) = folder {
            query = query.bind(f.to_string());
        }
        if let Some((at, id)) = after {
            query = query.bind(at).bind(id.to_string());
        }
        let rows = query
            .bind(i64::from(limit) + 1)
            .fetch_all(&mut *auth.tx)
            .await?;
        let more = rows.len() > limit as usize;
        let user = auth.context.user;
        let (messages, last_bc) = read_messages(&mut auth.tx, user, rows, limit).await?;
        let next_page_token = match (more, messages.last()) {
            (true, Some(last)) => Some(encode_position(
                MESSAGES_TOKEN,
                &last.received_at,
                last_bc,
                last.message,
            )),
            _ => None,
        };
        Ok(MessagePage {
            messages,
            next_page_token,
        })
    }

    /// `GET /v1/threads/{thread_id}`: a live thread of a granted account and one page of its messages, oldest first.
    pub async fn get_thread(
        &self,
        caller: &Caller,
        thread: ThreadId,
        page_token: Option<&str>,
        limit: Option<i64>,
    ) -> Result<ThreadPage, ServiceError> {
        let limit = page_limit(limit, DEFAULT_MESSAGES_LIMIT)?;
        let after = page_token
            .map(|t| decode_position(THREAD_TOKEN, t))
            .transpose()?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        let row = sqlx::query(
            "SELECT mailbox_account_id::text,
                    to_char(last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
                    confidence, status, revision
               FROM threads WHERE id = $1::uuid AND deleted_at IS NULL",
        )
        .bind(thread.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?
        .ok_or(ServiceError::NotFound)?;
        let account: MailboxAccountId = parse_id(row.get::<&str, _>(0))?;
        require_read(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        let (after_at, after_id) = match after {
            Some((at, id)) => (Some(at), Some(id.to_string())),
            None => (None, None),
        };
        let rows = sqlx::query(concat!(
            "SELECT ",
            message_columns!(),
            "
               FROM messages m
              WHERE m.mailbox_account_id = $1::uuid AND m.thread_id = $2::uuid AND m.deleted_at IS NULL
                AND ($3::timestamptz IS NULL OR (m.received_at, m.id) > ($3::timestamptz, $4::uuid))
              ORDER BY m.received_at, m.id
              LIMIT $5"
        ))
        .bind(account.to_string())
        .bind(thread.to_string())
        .bind(after_at)
        .bind(after_id)
        .bind(i64::from(limit) + 1)
        .fetch_all(&mut *auth.tx)
        .await?;
        let more = rows.len() > limit as usize;
        let user = auth.context.user;
        let (messages, last_bc) = read_messages(&mut auth.tx, user, rows, limit).await?;
        let next_page_token = match (more, messages.last()) {
            (true, Some(last)) => Some(encode_position(
                THREAD_TOKEN,
                &last.received_at,
                last_bc,
                last.message,
            )),
            _ => None,
        };
        Ok(ThreadPage {
            thread,
            account,
            last_activity_at: row.get(1),
            confidence: row.get(2),
            status: row.get(3),
            revision: row.get(4),
            messages,
            next_page_token,
        })
    }

    /// `GET /v1/events`: the events the caller may receive after `cursor`, ascending sequence (module docs).
    pub async fn list_events(
        &self,
        caller: &Caller,
        cursor: Option<&str>,
        limit: Option<i64>,
    ) -> Result<EventPage, ServiceError> {
        let limit = page_limit(limit, DEFAULT_EVENTS_LIMIT)?;
        let after = cursor.map(decode_cursor).transpose()?.unwrap_or(0);
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let scopes: Vec<String> = READ_SCOPES.iter().map(|s| (*s).to_owned()).collect();
        let rows = sqlx::query(concat!(
            "SELECT e.id::text, e.event_type, e.schema_version,
                    to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
                    e.mailbox_account_id::text, e.sequence, e.data::text
               FROM webhook_events e
              WHERE e.sequence > $1
                AND (e.membership_id IS NULL OR e.membership_id = $2::uuid)
                AND (e.mailbox_account_id IS NULL OR EXISTS (
                     SELECT 1 FROM mailbox_grants g
                      WHERE g.mailbox_account_id = e.mailbox_account_id AND g.revoked_at IS NULL
                        AND (g.expires_at IS NULL OR g.expires_at > now())
                        AND g.scope = ANY($3)
                        AND ((g.grantee_type = 'member' AND g.grantee_membership_id = $2::uuid)
                          OR (g.grantee_type = 'team' AND EXISTS (
                                  SELECT 1 FROM team_members tm
                                   WHERE tm.team_id = g.grantee_team_id AND tm.membership_id = $2::uuid)))",
            crate::agents::agent_account_filter!(),
            "))
              ORDER BY e.sequence
              LIMIT $4"
        ))
        .bind(after)
        .bind(auth.context.membership.to_string())
        .bind(scopes)
        .bind(i64::from(limit) + 1)
        .fetch_all(&mut *auth.tx)
        .await?;
        let has_more = rows.len() > limit as usize;
        let mut events = Vec::with_capacity(rows.len().min(limit as usize));
        for r in rows.into_iter().take(limit as usize) {
            let data: serde_json::Value = serde_json::from_str(r.get::<&str, _>(6))
                .map_err(|_| ServiceError::Internal("unreadable_event"))?;
            events.push(ReplayedEvent {
                id: parse_id(r.get::<&str, _>(0))?,
                event_type: r.get(1),
                schema_version: r.get(2),
                occurred_at: r.get(3),
                account: r.get::<Option<&str>, _>(4).map(parse_id).transpose()?,
                sequence: r.get(5),
                data: data.to_string(),
            });
        }
        let last = events.last().map_or(after, |e| e.sequence);
        Ok(EventPage {
            events,
            next_cursor: encode_cursor(last),
            has_more,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_round_trip_and_refuse_other_kinds() {
        let m: MessageId = "01900000-0000-7000-8000-00000004a001".parse().unwrap();
        let t = encode_position(MESSAGES_TOKEN, "2026-12-09T08:00:00.000000Z", false, m);
        assert_eq!(
            decode_position(MESSAGES_TOKEN, &t).unwrap(),
            ("2026-12-09T08:00:00.000000Z".to_owned(), m)
        );
        // A message-list token is no thread token, and garbage is a 400, never a database error.
        assert!(decode_position(THREAD_TOKEN, &t).is_err());
        for bad in [
            "",
            "!!",
            "bTF8eHx5",
            &URL_SAFE_NO_PAD.encode("m1|2026-13-40T00:00:00Z|x"),
        ] {
            assert_eq!(
                decode_position(MESSAGES_TOKEN, bad),
                Err(ServiceError::BadRequest("malformed page_token"))
            );
        }
        let bc = encode_position(THREAD_TOKEN, "0002-01-01T00:00:00.000000Z", true, m);
        assert_eq!(
            decode_position(THREAD_TOKEN, &bc).unwrap().0,
            "0002-01-01T00:00:00.000000Z BC"
        );
    }

    #[test]
    fn event_cursors_round_trip_and_refuse_garbage() {
        assert_eq!(decode_cursor(&encode_cursor(0)), Ok(0));
        assert_eq!(decode_cursor(&encode_cursor(42)), Ok(42));
        for bad in [
            "",
            "e1|5",
            &URL_SAFE_NO_PAD.encode("e1|-5"),
            &URL_SAFE_NO_PAD.encode("e1|"),
            &URL_SAFE_NO_PAD.encode("x1|5"),
            &URL_SAFE_NO_PAD.encode("e1|99999999999999999999999"),
        ] {
            assert_eq!(
                decode_cursor(bad),
                Err(ServiceError::BadRequest("malformed cursor")),
                "{bad}"
            );
        }
    }
}
