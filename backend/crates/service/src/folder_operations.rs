// SPDX-License-Identifier: AGPL-3.0-only
//! Operations on a user's own folders: one gesture, its history and its undo (P25.04; ADR-0037 "Placement and
//! operations", "Undo"; I-05, I-06, I-07, I-09, I-11).
//!
//! The meaning is `domain::folder`: the state is the start plus every operation that was not undone, in order. This
//! module reads the state, lets the domain change it, writes the difference and appends the operation, all in one
//! transaction under the user's lock ([`crate::user_folders`]). So an operation is whole or absent.
//!
//! * **Messages.** A message that is gone, unknown or in no mailbox the caller can read now is left out of the operation
//!   and named in `skipped`, always without a reason (E17). The history keeps only what was done.
//! * **Undo** takes the operation out of the list and makes the state again from the start. It never writes an older
//!   copy back, so what came later stays. Undoing twice is one undo.
//! * **History.** An operation older than the history ([`Service::with_folder_history`]) becomes part of the start
//!   ([`fold`]): at the next write of the user, else by the sweep ([`Service::sweep_folder_history`]). Then nobody can
//!   undo it. The start changes nothing the user sees, so it changes no `revision` either.
//! * **Deleted messages** keep their row and their placement. Every answer joins live messages only; the sweep removes
//!   the placement when the message was deleted longer ago than the history.
//! * **Feed.** What changed is announced on the feeds of the accounts the user can read ([`PLACEMENTS_UPDATED`],
//!   [`USER_FOLDERS_UPDATED`]): content-free, and served to this user's own sessions only ([`crate::sync`]).
//! * **Order of locks:** the user's lock, then the account feeds by ID.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use domain::folder::{
    Change, Folder, FolderDefinition, FolderState, MAX_FOLDERS, MAX_NAME_CHARS,
    MAX_OPERATION_CHANGES, MAX_OPERATION_MESSAGES, Operation, Pin, Place, Refusal, apply,
    changes_from_json, changes_to_json, name_key, replay, undo,
};
use domain::id::{
    MailboxAccountId, MessageId, OperationId, OrganizationId, UserFolderId, UserId, Uuid,
};
use domain::mail::Timestamp;
use sqlx::postgres::PgConnection;
use storage::changes::{self, MAX_PAYLOAD_IDS, NewChange, SafePayload};
use storage::field::{FieldContext, FieldKeyring};

use crate::user_folders::{
    BASE_DEFINITION, DEFINITION, FolderView, NAME, Owner, PAYLOAD, decrypt, invalid, request,
    stored, unreadable,
};
use crate::{Caller, Service, ServiceError, new_id, now_ms};

/// Change kind: the caller placed messages, or they lost their place. Payload: whose, and which messages. Not a
/// `message.*` or `folder.*` kind: a client that does not know it ignores it.
pub const PLACEMENTS_UPDATED: &str = "placements.updated";
/// Change kind: the caller's folders changed; the client reads the list again.
pub const USER_FOLDERS_UPDATED: &str = "user_folders.updated";
/// Payload key naming the user the change belongs to.
pub const USER_KEY: &str = "user_id";
/// Payload key of the messages of [`PLACEMENTS_UPDATED`].
pub const MESSAGE_KEY: &str = "message_id";

/// Operations of one page of the history.
pub const HISTORY_PAGE: usize = 50;
/// Longest history an operator may keep, in days.
pub const MAX_HISTORY_DAYS: u32 = 3650;
/// Users one round of the sweep looks at.
pub const MAX_SWEEP_BATCH: i32 = 1_000;

/// The answer to an operation and to its undo: the state now, so that a repeat answers the same.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OperationAnswer {
    /// The operation.
    pub operation: OperationId,
    /// When it was applied (Unix ms).
    pub applied_at_ms: i64,
    /// When it was undone (Unix ms).
    pub undone_at_ms: Option<i64>,
    /// An operation: the folders it names. An undo: all folders of the caller.
    pub folders: Vec<FolderView>,
    /// The messages it touched and where the caller put each; `None`: nowhere, the filters decide.
    pub placements: Vec<(MessageId, Option<Place>)>,
    /// Messages of the request that were left out, without a reason.
    pub skipped: Vec<MessageId>,
    /// Folders it wanted to pin that have no pin.
    pub not_pinned: Vec<UserFolderId>,
}

/// What an operation was, for a list of changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OperationKind {
    /// A new folder.
    Create,
    /// A folder went.
    Delete,
    /// The filter editor was saved.
    Edit,
    /// Messages were placed, perhaps with a change to filters.
    Move,
    /// Only senders were added to or closed in a filter.
    Senders,
    /// The filter was paused.
    Pause,
    /// The filter goes on.
    Resume,
    /// Only a pin.
    Pin,
}

impl OperationKind {
    /// The stable code.
    pub fn code(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Delete => "delete",
            Self::Edit => "edit",
            Self::Move => "move",
            Self::Senders => "senders",
            Self::Pause => "pause",
            Self::Resume => "resume",
            Self::Pin => "pin",
        }
    }

    fn of(changes: &[Change]) -> Self {
        let one = |c: &Change| match c {
            Change::Create { .. } => Self::Create,
            Change::Delete { .. } => Self::Delete,
            Change::Edit { .. } => Self::Edit,
            Change::Place { .. } => Self::Move,
            Change::Add { .. } | Change::Close { .. } => Self::Senders,
            Change::Pause { .. } => Self::Pause,
            Change::Resume { .. } => Self::Resume,
            Change::Pin { .. } => Self::Pin,
        };
        changes
            .iter()
            .map(one)
            .min_by_key(|k| *k as u8)
            .unwrap_or(Self::Pin)
    }
}

/// One operation in the history of a folder.
#[derive(Clone, PartialEq, Eq)]
pub struct HistoryEntry {
    /// The operation.
    pub operation: OperationId,
    /// What it was.
    pub kind: OperationKind,
    /// Its changes as JSON text, without the messages.
    pub changes: String,
    /// How many live messages the caller can read it names.
    pub message_count: i64,
    /// When (Unix ms).
    pub applied_at_ms: i64,
    /// When it was undone (Unix ms).
    pub undone_at_ms: Option<i64>,
}

/// A page of the history, newest first.
#[derive(Clone, PartialEq, Eq)]
pub struct HistoryPage {
    /// At most [`HISTORY_PAGE`].
    pub operations: Vec<HistoryEntry>,
    /// For the next page; `None` on the last one.
    pub next_cursor: Option<String>,
}

/// One round of [`Service::sweep_folder_history`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HistorySweep {
    /// Users whose rows were swept.
    pub swept: u64,
    /// Users left for the next pass because of an error.
    pub failed: u64,
    /// Where the next round goes on; `None`: the pass is complete.
    pub next: Option<(OrganizationId, UserId)>,
}

/// Whose rows, and the keys to read them. Every statement names both, on top of row-level security.
pub(crate) struct Who {
    pub(crate) organization: String,
    pub(crate) user: String,
    pub(crate) keys: FieldKeyring,
}

impl Who {
    fn seal(&self, column: &str, id: Uuid, text: &str) -> Result<Vec<u8>, ServiceError> {
        self.keys
            .encrypt(&FieldContext::new(column, id), text.as_bytes())
            .map_err(|_| ServiceError::Internal("field_encrypt"))
    }
}

/// Waits until no other write on this user's folders runs; held until the end of the transaction.
pub(crate) async fn lock_user(conn: &mut PgConnection, who: &Who) -> Result<(), ServiceError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("towhom-folders:{}:{}", who.organization, who.user))
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// A stored folder: now, and at the start of the history.
struct Kept {
    id: Uuid,
    folder: UserFolderId,
    deleted: bool,
    name: Vec<u8>,
    now: Folder,
    base: Option<Folder>,
    position: i32,
    pin: Option<(i16, Option<OperationId>)>,
}

type StoredKept = (
    String,
    String,
    bool,
    Vec<u8>,
    Vec<u8>,
    Option<i64>,
    Option<Vec<u8>>,
    Option<i64>,
    i32,
    Option<i16>,
    Option<String>,
);

/// The user's folders in their order; with the deleted ones when asked for.
async fn kept(
    conn: &mut PgConnection,
    who: &Who,
    deleted: bool,
) -> Result<Vec<Kept>, ServiceError> {
    let rows: Vec<StoredKept> = sqlx::query_as(
        "SELECT id::text, folder_id::text, deleted_at IS NOT NULL, name_enc, definition_enc,
                (extract(epoch FROM paused_at) * 1000)::bigint, base_definition_enc,
                (extract(epoch FROM base_paused_at) * 1000)::bigint, position, pin_position, pinned_by::text
           FROM user_folders
          WHERE organization_id = $1::uuid AND user_id = $2::uuid AND ($3 OR deleted_at IS NULL)
          ORDER BY position, id",
    )
    .bind(&who.organization)
    .bind(&who.user)
    .bind(deleted)
    .fetch_all(&mut *conn)
    .await?;
    let folder = |column, id, enc: &[u8], paused: Option<i64>| -> Result<Folder, ServiceError> {
        let text = decrypt(&who.keys, column, id, enc)?;
        Ok(Folder {
            definition: FolderDefinition::parse_stored(&text).map_err(unreadable)?,
            paused_at: paused.map(Timestamp),
        })
    };
    rows.into_iter()
        .map(
            |(id, name_id, deleted, name, now, paused, base, base_paused, position, pin, by)| {
                let id = id.parse().map_err(unreadable)?;
                let by = by.map(|b| b.parse()).transpose().map_err(unreadable)?;
                Ok(Kept {
                    id,
                    folder: name_id.parse().map_err(unreadable)?,
                    deleted,
                    name,
                    now: folder(DEFINITION, id, &now, paused)?,
                    base: base
                        .map(|b| folder(BASE_DEFINITION, id, &b, base_paused))
                        .transpose()?,
                    position,
                    pin: pin.map(|p| (p, by)),
                })
            },
        )
        .collect()
}

/// A stored placement: now, and at the start of the history.
struct Placed {
    message: MessageId,
    now: Option<Place>,
    base: Option<Place>,
}

/// Which placements to read.
enum Which<'a> {
    All,
    Of(&'a [MessageId]),
    In(UserFolderId),
}

fn texts<T: ToString>(ids: &[T]) -> Vec<String> {
    ids.iter().map(ToString::to_string).collect()
}

fn read_place(place: &str, folder: Option<String>) -> Result<Option<Place>, ServiceError> {
    match (place, folder) {
        ("folder", Some(f)) => Ok(Some(Place::Folder(f.parse().map_err(unreadable)?))),
        ("primary", None) => Ok(Some(Place::Primary)),
        ("none", None) => Ok(None),
        _ => Err(unreadable(())),
    }
}

async fn placed(
    conn: &mut PgConnection,
    who: &Who,
    which: Which<'_>,
) -> Result<Vec<Placed>, ServiceError> {
    let (messages, folder) = match which {
        Which::All => (None, None),
        Which::Of(ids) => (Some(texts(ids)), None),
        Which::In(f) => (None, Some(f.to_string())),
    };
    type Row = (String, String, Option<String>, String, Option<String>);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT message_id::text, place, folder_id::text, base_place, base_folder_id::text
           FROM folder_placements
          WHERE organization_id = $1::uuid AND user_id = $2::uuid
            AND ($3::text[] IS NULL OR message_id = ANY($3::text[]::uuid[]))
            AND ($4::uuid IS NULL OR folder_id = $4::uuid)",
    )
    .bind(&who.organization)
    .bind(&who.user)
    .bind(messages)
    .bind(folder)
    .fetch_all(&mut *conn)
    .await?;
    rows.into_iter()
        .map(|(message, place, folder, base, base_folder)| {
            Ok(Placed {
                message: message.parse().map_err(unreadable)?,
                now: read_place(&place, folder)?,
                base: read_place(&base, base_folder)?,
            })
        })
        .collect()
}

/// The state now, of the rows read.
fn current(rows: &[Kept], placed: &[Placed]) -> FolderState {
    let live = || rows.iter().filter(|r| !r.deleted);
    let mut pins: Vec<_> = live()
        .filter_map(|r| r.pin.map(|(at, by)| (at, r.folder, by)))
        .collect();
    pins.sort_unstable_by_key(|(at, ..)| *at);
    FolderState {
        folders: live().map(|r| (r.folder, r.now.clone())).collect(),
        placements: placed
            .iter()
            .filter_map(|p| Some((p.message, p.now?)))
            .collect(),
        pins: pins
            .into_iter()
            .map(|(_, folder, by)| Pin { folder, by })
            .collect(),
    }
}

/// The state at the start of the history. It has no pins: [`undo`] does not replay them.
fn start(rows: &[Kept], placed: &[Placed]) -> FolderState {
    FolderState {
        folders: rows
            .iter()
            .filter_map(|r| Some((r.folder, r.base.clone()?)))
            .collect(),
        placements: placed
            .iter()
            .filter_map(|p| Some((p.message, p.base?)))
            .collect(),
        pins: Vec::new(),
    }
}

/// The messages that have another place in `next`, with that place.
fn moved(before: &FolderState, next: &FolderState) -> Vec<(MessageId, Option<Place>)> {
    let ids: BTreeSet<_> = before
        .placements
        .keys()
        .chain(next.placements.keys())
        .collect();
    ids.into_iter()
        .map(|m| (*m, next.placements.get(m).copied()))
        .filter(|(m, to)| before.placements.get(m) != to.as_ref())
        .collect()
}

/// Writes placements: the ones now, or (`start`) the ones at the start of the history. A message whose row is gone, or
/// that was deleted longer ago than the history, gets none.
async fn write_places(
    conn: &mut PgConnection,
    who: &Who,
    places: &[(MessageId, Option<Place>)],
    start: bool,
    days: u32,
) -> Result<(), ServiceError> {
    if places.is_empty() {
        return Ok(());
    }
    let messages: Vec<String> = places.iter().map(|(m, _)| m.to_string()).collect();
    let (kinds, folders): (Vec<&str>, Vec<Option<String>>) = places
        .iter()
        .map(|(_, to)| match to {
            Some(Place::Folder(f)) => ("folder", Some(f.to_string())),
            Some(Place::Primary) => ("primary", None),
            None => ("none", None),
        })
        .unzip();
    let sql = if start {
        "INSERT INTO folder_placements (id, organization_id, user_id, mailbox_account_id, message_id, place,
                                        base_place, base_folder_id)
         SELECT uuidv7(), $1::uuid, $2::uuid, m.mailbox_account_id, m.id, 'none', c.place, c.folder::uuid
           FROM unnest($3::text[], $4::text[], $5::text[]) AS c (message, place, folder)
           JOIN messages m ON m.id = c.message::uuid AND m.organization_id = $1::uuid
          WHERE m.deleted_at IS NULL OR m.deleted_at > now() - make_interval(days => $6)
         ON CONFLICT (organization_id, user_id, message_id)
         DO UPDATE SET base_place = EXCLUDED.base_place, base_folder_id = EXCLUDED.base_folder_id"
    } else {
        "INSERT INTO folder_placements (id, organization_id, user_id, mailbox_account_id, message_id, place, folder_id)
         SELECT uuidv7(), $1::uuid, $2::uuid, m.mailbox_account_id, m.id, c.place, c.folder::uuid
           FROM unnest($3::text[], $4::text[], $5::text[]) AS c (message, place, folder)
           JOIN messages m ON m.id = c.message::uuid AND m.organization_id = $1::uuid
          WHERE m.deleted_at IS NULL OR m.deleted_at > now() - make_interval(days => $6)
         ON CONFLICT (organization_id, user_id, message_id)
         DO UPDATE SET place = EXCLUDED.place, folder_id = EXCLUDED.folder_id"
    };
    sqlx::query(sql)
        .bind(&who.organization)
        .bind(&who.user)
        .bind(messages)
        .bind(kinds)
        .bind(folders)
        .bind(days as i32)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// How [`put_again`] writes a folder row.
struct Again {
    id: Uuid,
    name: Vec<u8>,
    definition: Vec<u8>,
    base: Option<Vec<u8>>,
    paused_at: Option<Timestamp>,
    base_paused_at: Option<Timestamp>,
    /// `Some`: live again, at this place of the list with this pin.
    live: Option<(i32, Option<i16>)>,
}

/// Replaces a folder row by a new one with the same folder ID. Two cases need it: a tombstone is never revived, and a
/// new start must not look like a change of the folder, which an `UPDATE` would (row conventions). A folder that lives
/// again keeps the revision of its tombstone, which is newer than any `If-Match` a device can hold.
async fn put_again(
    conn: &mut PgConnection,
    who: &Who,
    old: Uuid,
    new: &Again,
) -> Result<(), ServiceError> {
    let (position, pin) = new.live.unzip();
    sqlx::query(
        "WITH gone AS (DELETE FROM user_folders
                        WHERE id = $3::uuid AND organization_id = $1::uuid AND user_id = $2::uuid RETURNING *)
         INSERT INTO user_folders (id, organization_id, user_id, folder_id, name_enc, icon, color, definition_enc,
                                   base_definition_enc, paused_at, base_paused_at, position, pin_position, pinned_by,
                                   notify, revision, created_at, updated_at, deleted_at)
         SELECT $4::uuid, organization_id, user_id, folder_id, $5, icon, color, $6, $7,
                to_timestamp($8::float8 / 1000), to_timestamp($9::float8 / 1000),
                CASE WHEN $10 THEN $11::integer ELSE position END, CASE WHEN $10 THEN $12::smallint ELSE pin_position END,
                CASE WHEN $10 THEN NULL ELSE pinned_by END, notify, revision,
                created_at, CASE WHEN $10 THEN now() ELSE updated_at END, CASE WHEN $10 THEN NULL ELSE deleted_at END
           FROM gone",
    )
    .bind(&who.organization)
    .bind(&who.user)
    .bind(old.to_string())
    .bind(new.id.to_string())
    .bind(&new.name)
    .bind(&new.definition)
    .bind(&new.base)
    .bind(new.paused_at.map(|t| t.0))
    .bind(new.base_paused_at.map(|t| t.0))
    .bind(new.live.is_some())
    .bind(position)
    .bind(pin.flatten())
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// "{name} (2)", or the first number nobody uses, inside the limit of a name.
fn free_name(name: &str, used: &[String]) -> String {
    let taken = |n: &str| {
        let key = name_key(n);
        used.contains(&key)
    };
    if !taken(name) {
        return name.to_owned();
    }
    (2..)
        .map(|n| {
            let end = format!(" ({n})");
            let head: String = name.chars().take(MAX_NAME_CHARS - end.len()).collect();
            format!("{}{end}", head.trim_end())
        })
        .find(|n| !taken(n))
        .unwrap_or_default()
}

/// What a write changed.
#[derive(Default)]
pub(crate) struct Written {
    folders: bool,
    placements: Vec<MessageId>,
}

impl Written {
    /// Only folders.
    pub(crate) fn folders() -> Self {
        Self {
            folders: true,
            placements: Vec::new(),
        }
    }
}

/// Writes what differs between `before` (the state of `rows`) and `next`.
async fn write(
    conn: &mut PgConnection,
    who: &Who,
    rows: &[Kept],
    before: &FolderState,
    next: &FolderState,
    days: u32,
) -> Result<Written, ServiceError> {
    let mut written = Written::default();
    let stays = |r: &&Kept| next.folders.contains_key(&r.folder);
    let mut order: Vec<&Kept> = rows.iter().filter(|r| !r.deleted).filter(stays).collect();
    let mut names = Vec::new();
    let back: Vec<_> = rows.iter().filter(|r| r.deleted).filter(stays).collect();
    if !back.is_empty() {
        for r in &order {
            names.push(name_key(&decrypt(&who.keys, NAME, r.id, &r.name)?));
        }
    }
    for r in back {
        // Where it was, as far as the list still reaches.
        let at = usize::try_from(r.position - 1).unwrap_or(0);
        order.insert(at.min(order.len()), r);
    }
    for r in rows.iter().filter(|r| !r.deleted && !stays(r)) {
        sqlx::query(
            "UPDATE user_folders SET deleted_at = now(), pin_position = NULL, pinned_by = NULL
              WHERE id = $1::uuid AND organization_id = $2::uuid AND user_id = $3::uuid",
        )
        .bind(r.id.to_string())
        .bind(&who.organization)
        .bind(&who.user)
        .execute(&mut *conn)
        .await?;
        written.folders = true;
    }
    for (r, position) in order.into_iter().zip(1i32..) {
        let folder = next
            .folders
            .get(&r.folder)
            .ok_or(ServiceError::Internal("folder_operation"))?;
        let pin = next
            .pins
            .iter()
            .zip(1i16..)
            .find(|(p, _)| p.folder == r.folder);
        let pin = pin.map(|(p, at)| (at, p.by));
        let text = || folder.definition.to_canonical_json();
        if r.deleted {
            let id = new_id()?;
            let name = free_name(&decrypt(&who.keys, NAME, r.id, &r.name)?, &names);
            names.push(name_key(&name));
            let base = r.base.as_ref();
            let again = Again {
                id,
                name: who.seal(NAME, id, &name)?,
                definition: who.seal(DEFINITION, id, &text())?,
                base: base
                    .map(|b| who.seal(BASE_DEFINITION, id, &b.definition.to_canonical_json()))
                    .transpose()?,
                paused_at: folder.paused_at,
                base_paused_at: base.and_then(|b| b.paused_at),
                live: Some((position, pin.map(|(at, _)| at))),
            };
            put_again(conn, who, r.id, &again).await?;
            written.folders = true;
        } else if (&r.now, r.position, r.pin) != (folder, position, pin) {
            let definition = (r.now.definition != folder.definition)
                .then(|| who.seal(DEFINITION, r.id, &text()))
                .transpose()?;
            sqlx::query(
                "UPDATE user_folders SET definition_enc = coalesce($4, definition_enc),
                        paused_at = to_timestamp($5::float8 / 1000), position = $6, pin_position = $7,
                        pinned_by = $8::uuid
                  WHERE id = $1::uuid AND organization_id = $2::uuid AND user_id = $3::uuid",
            )
            .bind(r.id.to_string())
            .bind(&who.organization)
            .bind(&who.user)
            .bind(definition)
            .bind(folder.paused_at.map(|t| t.0))
            .bind(position)
            .bind(pin.map(|(at, _)| at))
            .bind(pin.and_then(|(_, by)| by).map(|o| o.to_string()))
            .execute(&mut *conn)
            .await?;
            written.folders = true;
        }
    }
    let places = moved(before, next);
    write_places(conn, who, &places, false, days).await?;
    written.placements = places.into_iter().map(|(m, _)| m).collect();
    Ok(written)
}

/// Operations of the history, oldest first.
struct Past {
    operation: Operation,
    undone: bool,
}

fn operation(who: &Who, id: &str, payload: &[u8]) -> Result<Operation, ServiceError> {
    let id: Uuid = id.parse().map_err(unreadable)?;
    Ok(Operation {
        id: OperationId::from_uuid(id),
        changes: changes_from_json(&decrypt(&who.keys, PAYLOAD, id, payload)?)
            .map_err(unreadable)?,
    })
}

/// Makes the operations older than the history part of the start. The caller holds the user's lock. An operation counts
/// as old only when every one before it is, because the start takes them in order.
pub(crate) async fn fold(
    conn: &mut PgConnection,
    who: &Who,
    days: u32,
) -> Result<(), ServiceError> {
    let old: Vec<(String, Vec<u8>, bool)> = sqlx::query_as(
        "SELECT id::text, payload_enc, undone_at IS NOT NULL FROM folder_operations
          WHERE organization_id = $1::uuid AND user_id = $2::uuid
            AND seq < coalesce((SELECT min(n.seq) FROM folder_operations n
                                 WHERE n.organization_id = $1::uuid AND n.user_id = $2::uuid
                                   AND n.created_at > now() - make_interval(days => $3)), 9223372036854775807)
          ORDER BY seq",
    )
    .bind(&who.organization)
    .bind(&who.user)
    .bind(days as i32)
    .fetch_all(&mut *conn)
    .await?;
    if old.is_empty() {
        return Ok(());
    }
    let done: Vec<Operation> = old
        .iter()
        .filter(|(_, _, undone)| !undone)
        .map(|(id, payload, _)| operation(who, id, payload))
        .collect::<Result<_, _>>()?;
    let rows = kept(conn, who, true).await?;
    let before = start(&rows, &placed(conn, who, Which::All).await?);
    let next = replay(&before, &done);
    for r in &rows {
        let base = next.folders.get(&r.folder);
        if base == r.base.as_ref() {
            continue;
        }
        let again = Again {
            id: r.id,
            name: r.name.clone(),
            definition: who.seal(DEFINITION, r.id, &r.now.definition.to_canonical_json())?,
            base: base
                .map(|b| who.seal(BASE_DEFINITION, r.id, &b.definition.to_canonical_json()))
                .transpose()?,
            paused_at: r.now.paused_at,
            base_paused_at: base.and_then(|b| b.paused_at),
            live: None,
        };
        put_again(conn, who, r.id, &again).await?;
    }
    write_places(conn, who, &moved(&before, &next), true, days).await?;
    let ids: Vec<String> = old.into_iter().map(|(id, ..)| id).collect();
    sqlx::query(
        "DELETE FROM folder_operations
          WHERE organization_id = $1::uuid AND user_id = $2::uuid AND id = ANY($3::text[]::uuid[])",
    )
    .bind(&who.organization)
    .bind(&who.user)
    .bind(ids)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Where the user put each of `messages`, of those that live in one of `accounts`; `None`: nowhere.
pub(crate) async fn places(
    conn: &mut PgConnection,
    organization: OrganizationId,
    user: UserId,
    accounts: &[MailboxAccountId],
    messages: &[MessageId],
) -> Result<BTreeMap<MessageId, Option<Place>>, ServiceError> {
    if messages.is_empty() {
        return Ok(BTreeMap::new());
    }
    let rows: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT m.id::text, p.place, p.folder_id::text
           FROM messages m
           LEFT JOIN folder_placements p ON p.organization_id = m.organization_id AND p.user_id = $2::uuid
                                        AND p.message_id = m.id
          WHERE m.organization_id = $1::uuid AND m.id = ANY($3::text[]::uuid[])
            AND m.mailbox_account_id = ANY($4::text[]::uuid[]) AND m.deleted_at IS NULL",
    )
    .bind(organization.to_string())
    .bind(user.to_string())
    .bind(texts(messages))
    .bind(texts(accounts))
    .fetch_all(&mut *conn)
    .await?;
    rows.into_iter()
        .map(|(message, place, folder)| {
            let place = read_place(place.as_deref().unwrap_or("none"), folder)?;
            Ok((message.parse().map_err(unreadable)?, place))
        })
        .collect()
}

impl Owner {
    async fn places(
        &mut self,
        messages: &[MessageId],
    ) -> Result<BTreeMap<MessageId, Option<Place>>, ServiceError> {
        let (organization, user) = (self.auth.context.organization, self.auth.context.user);
        places(
            &mut self.auth.tx,
            organization,
            user,
            &self.accounts,
            messages,
        )
        .await
    }

    /// Applies `changes` as one new operation: writes what differs, appends it and announces it. The caller holds the
    /// lock and has looked the key up.
    pub(crate) async fn operate(
        &mut self,
        key: &str,
        request: &[u8],
        changes: Vec<Change>,
    ) -> Result<Operation, ServiceError> {
        let rows = kept(&mut self.auth.tx, &self.who, false).await?;
        let mut messages: Vec<MessageId> =
            changes.iter().flat_map(Change::messages).copied().collect();
        messages.sort_unstable();
        messages.dedup();
        let mut found = placed(&mut self.auth.tx, &self.who, Which::Of(&messages)).await?;
        for change in &changes {
            if let Change::Delete { folder, .. } = change {
                found.extend(placed(&mut self.auth.tx, &self.who, Which::In(*folder)).await?);
            }
        }
        let before = current(&rows, &found);
        let operation = Operation {
            id: OperationId::from_uuid(new_id()?),
            changes,
        };
        let next = apply(&before, &operation)
            .map_err(|r| match r {
                Refusal::FolderNotFound => ServiceError::NothingThere(r.code()),
                _ => invalid(r.code()),
            })?
            .state;
        let written = write(
            &mut self.auth.tx,
            &self.who,
            &rows,
            &before,
            &next,
            self.days,
        )
        .await?;
        self.append(operation.id.uuid(), key, request, &operation.changes)
            .await?;
        self.announce(&written).await?;
        Ok(operation)
    }

    /// Appends what `written` says to the feeds of the accounts the user can read, in the order of their IDs.
    pub(crate) async fn announce(&mut self, written: &Written) -> Result<(), ServiceError> {
        let (organization, user) = (self.auth.context.organization, self.auth.context.user);
        let mut by_account: HashMap<MailboxAccountId, Vec<Uuid>> = HashMap::new();
        if !written.placements.is_empty() {
            let rows: Vec<(String, String)> = sqlx::query_as(
                "SELECT id::text, mailbox_account_id::text FROM messages
                  WHERE organization_id = $1::uuid AND id = ANY($2::text[]::uuid[]) AND deleted_at IS NULL
                  ORDER BY id",
            )
            .bind(&self.who.organization)
            .bind(texts(&written.placements))
            .fetch_all(&mut *self.auth.tx)
            .await?;
            for (message, account) in rows {
                by_account
                    .entry(account.parse().map_err(unreadable)?)
                    .or_default()
                    .push(message.parse().map_err(unreadable)?);
            }
        }
        let mut accounts = self.accounts.clone();
        accounts.sort_unstable();
        for account in accounts {
            let whose = || SafePayload::new().with(USER_KEY, user.uuid());
            let messages = by_account.remove(&account).unwrap_or_default();
            let mut news: Vec<_> = messages
                .chunks(MAX_PAYLOAD_IDS)
                .map(|ids| {
                    let payload = whose().with_ids(MESSAGE_KEY, ids.iter().copied());
                    (PLACEMENTS_UPDATED, payload)
                })
                .collect();
            if written.folders {
                news.push((USER_FOLDERS_UPDATED, whose()));
            }
            for (kind, payload) in news {
                let change = NewChange {
                    organization,
                    account,
                    event_id: new_id()?,
                    kind,
                    entity_id: account.uuid(),
                    entity_revision: 1,
                    payload,
                };
                changes::append(&mut self.auth.tx, &change)
                    .await
                    .map_err(|_| ServiceError::Internal("change_feed"))?;
            }
        }
        Ok(())
    }

    /// Everything the history still holds, oldest first.
    async fn history(&mut self) -> Result<Vec<Past>, ServiceError> {
        let rows: Vec<(String, Vec<u8>, bool)> = sqlx::query_as(
            "SELECT id::text, payload_enc, undone_at IS NOT NULL FROM folder_operations
              WHERE organization_id = $1::uuid AND user_id = $2::uuid ORDER BY seq",
        )
        .bind(&self.who.organization)
        .bind(&self.who.user)
        .fetch_all(&mut *self.auth.tx)
        .await?;
        rows.into_iter()
            .map(|(id, payload, undone)| {
                Ok(Past {
                    operation: operation(&self.who, &id, &payload)?,
                    undone,
                })
            })
            .collect()
    }

    /// The operation this key belongs to; it was applied before.
    pub(crate) async fn operation_of(&mut self, key: &str) -> Result<Operation, ServiceError> {
        let (id, payload): (String, Vec<u8>) = sqlx::query_as(
            "SELECT id::text, payload_enc FROM folder_operations
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND key_hash = $3",
        )
        .bind(&self.who.organization)
        .bind(&self.who.user)
        .bind(crate::user_folders::key_hash(key))
        .fetch_optional(&mut *self.auth.tx)
        .await?
        .ok_or(ServiceError::NotFound)?;
        operation(&self.who, &id, &payload)
    }

    /// When the operation was applied and undone (Unix ms); `404` when the history does not hold it.
    async fn times(&mut self, operation: OperationId) -> Result<(i64, Option<i64>), ServiceError> {
        sqlx::query_as(
            "SELECT (extract(epoch FROM created_at) * 1000)::bigint, (extract(epoch FROM undone_at) * 1000)::bigint
               FROM folder_operations
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND id = $3::uuid",
        )
        .bind(&self.who.organization)
        .bind(&self.who.user)
        .bind(operation.to_string())
        .fetch_optional(&mut *self.auth.tx)
        .await?
        .ok_or(ServiceError::NotFound)
    }

    async fn views(&mut self) -> Result<Vec<FolderView>, ServiceError> {
        let found = stored(&mut self.auth, &self.who.keys, None, false).await?;
        Ok(found.into_iter().map(|f| f.view).collect())
    }

    /// The answer to the operation; `asked` are the messages of the request.
    async fn applied(
        &mut self,
        operation: &Operation,
        asked: &BTreeSet<MessageId>,
    ) -> Result<OperationAnswer, ServiceError> {
        let (applied_at_ms, undone_at_ms) = self.times(operation.id).await?;
        let done: BTreeSet<MessageId> = operation
            .changes
            .iter()
            .flat_map(Change::messages)
            .copied()
            .collect();
        let named: BTreeSet<_> = operation
            .changes
            .iter()
            .filter_map(Change::folder)
            .collect();
        let mut folders = self.views().await?;
        folders.retain(|f| named.contains(&f.folder));
        let placements = self
            .places(&done.iter().copied().collect::<Vec<_>>())
            .await?;
        let wanted = |f: &FolderView| {
            let pin = Change::Pin { folder: f.folder };
            operation.changes.contains(&pin)
        };
        Ok(OperationAnswer {
            operation: operation.id,
            applied_at_ms,
            undone_at_ms,
            not_pinned: folders
                .iter()
                .filter(|f| f.pin_position.is_none() && wanted(f))
                .map(|f| f.folder)
                .collect(),
            folders,
            placements: placements.into_iter().collect(),
            skipped: asked.difference(&done).copied().collect(),
        })
    }
}

/// The messages whose place an undo of `target` may have changed: those it names, and what was put into a folder it
/// made or deleted. Made from the history alone, so a second undo answers the same ones.
fn touched(target: &Operation, history: &[Past], start: &FolderState) -> Vec<MessageId> {
    let folders: BTreeSet<_> = target
        .changes
        .iter()
        .filter_map(|c| match c {
            Change::Create { folder, .. } | Change::Delete { folder, .. } => Some(*folder),
            _ => None,
        })
        .collect();
    let mut out: BTreeSet<MessageId> = target
        .changes
        .iter()
        .flat_map(Change::messages)
        .copied()
        .collect();
    if !folders.is_empty() {
        let inside = |p: &Place| matches!(p, Place::Folder(f) if folders.contains(f));
        out.extend(
            start
                .placements
                .iter()
                .filter(|(_, p)| inside(p))
                .map(|(m, _)| *m),
        );
        for change in history.iter().flat_map(|p| &p.operation.changes) {
            if let Change::Place { messages, to } = change
                && inside(to)
            {
                out.extend(messages);
            }
        }
    }
    out.into_iter().collect()
}

/// The place after which a page of the history starts.
fn cursor_seq(cursor: &str) -> Option<i64> {
    let bytes = URL_SAFE_NO_PAD.decode(cursor).ok()?;
    let seq = std::str::from_utf8(&bytes).ok()?.strip_prefix("h1|")?;
    seq.parse().ok().filter(|s| *s > 0)
}

impl Service {
    /// Keeps the history of folders for `days` (`TOWHOM_FOLDER_HISTORY_DAYS`), 1 to [`MAX_HISTORY_DAYS`].
    pub fn with_folder_history(mut self, days: u32) -> Self {
        self.folder_history_days = days.clamp(1, MAX_HISTORY_DAYS);
        self
    }

    /// Days an operation on folders can be undone.
    pub fn folder_history_days(&self) -> u32 {
        self.folder_history_days
    }

    /// `POST /v1/folder-operations` with `Idempotency-Key: key`: one gesture, whole or refused. A time in the future
    /// becomes the server's, the same one in every change.
    pub async fn apply_folder_operation(
        &self,
        caller: &Caller,
        key: &str,
        changes: &[Change],
    ) -> Result<OperationAnswer, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut owner = self.folder_owner(caller).await?;
        if changes.is_empty() {
            return Err(ServiceError::BadRequest("changes is empty"));
        }
        if changes.len() > MAX_OPERATION_CHANGES {
            return Err(invalid("too_many_changes"));
        }
        if changes.iter().map(|c| c.messages().len()).sum::<usize>() > MAX_OPERATION_MESSAGES {
            return Err(invalid("too_many_messages"));
        }
        for change in changes {
            match change {
                Change::Create { .. } | Change::Delete { .. } | Change::Edit { .. } => {
                    return Err(ServiceError::BadRequest("this change has its own endpoint"));
                }
                Change::Place { messages, .. } if messages.is_empty() => {
                    return Err(ServiceError::BadRequest("place names no message"));
                }
                _ => {}
            }
        }
        let request = request("operation", "", &[Some(&changes_to_json(changes))]);
        let asked: BTreeSet<MessageId> =
            changes.iter().flat_map(Change::messages).copied().collect();
        owner.lock().await?;
        if owner.repeated(key, &request).await? {
            let operation = owner.operation_of(key).await?;
            return owner.applied(&operation, &asked).await;
        }
        let folders = owner.folder_ids().await?;
        if changes
            .iter()
            .filter_map(Change::folder)
            .any(|f| !folders.contains(&f))
        {
            return Err(ServiceError::NothingThere(Refusal::FolderNotFound.code()));
        }
        let now = Timestamp(now_ms());
        let readable = owner
            .places(&asked.iter().copied().collect::<Vec<_>>())
            .await?;
        let put: BTreeSet<MessageId> = changes
            .iter()
            .filter(|c| matches!(c, Change::Place { .. }))
            .flat_map(Change::messages)
            .copied()
            .collect();
        let mut changes = changes.to_vec();
        for change in &mut changes {
            if let Some(at) = change.time_mut() {
                *at = (*at).min(now);
            }
            let source = match change {
                Change::Close { folder, .. } => Some(Place::Folder(*folder)),
                _ => None,
            };
            if let Some(messages) = change.messages_mut() {
                let mut seen = BTreeSet::new();
                messages.retain(|m| {
                    let Some(place) = readable.get(m) else {
                        return false;
                    };
                    seen.insert(*m) && (source.is_none() || *place == source || put.contains(m))
                });
            }
        }
        changes.retain(|c| !matches!(c, Change::Place { messages, .. } if messages.is_empty()));
        if changes.is_empty() {
            return Err(ServiceError::NothingThere("messages_not_found"));
        }
        let operation = owner.operate(key, &request, changes).await?;
        let answer = owner.applied(&operation, &asked).await?;
        owner.auth.tx.commit().await?;
        Ok(answer)
    }

    /// `POST /v1/folder-operations/{operation_id}/undo`: the state without the operation, whatever came after it.
    pub async fn undo_folder_operation(
        &self,
        caller: &Caller,
        operation: OperationId,
        key: &str,
    ) -> Result<OperationAnswer, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut owner = self.folder_owner(caller).await?;
        let request = request("undo", &operation.to_string(), &[]);
        owner.lock().await?;
        let repeated = owner.repeated(key, &request).await?;
        // A foreign, an unknown and an operation older than the history are the same.
        let (_, undone) = owner.times(operation).await?;
        let history = owner.history().await?;
        let rows = kept(&mut owner.auth.tx, &owner.who, true).await?;
        let placed = placed(&mut owner.auth.tx, &owner.who, Which::All).await?;
        let base = start(&rows, &placed);
        let target = history
            .iter()
            .map(|p| &p.operation)
            .find(|o| o.id == operation)
            .ok_or(ServiceError::NotFound)?
            .clone();
        let touched = touched(&target, &history, &base);
        if undone.is_none() {
            let before = current(&rows, &placed);
            let done: Vec<Operation> = history
                .into_iter()
                .filter(|p| !p.undone)
                .map(|p| p.operation)
                .collect();
            let next = undo(&base, &done, operation, &before);
            if next.folders.len() > MAX_FOLDERS.max(before.folders.len()) {
                return Err(invalid("too_many_folders"));
            }
            let written = write(
                &mut owner.auth.tx,
                &owner.who,
                &rows,
                &before,
                &next,
                owner.days,
            )
            .await?;
            sqlx::query(
                "UPDATE folder_operations SET undone_at = now()
                  WHERE organization_id = $1::uuid AND user_id = $2::uuid AND id = $3::uuid",
            )
            .bind(&owner.who.organization)
            .bind(&owner.who.user)
            .bind(operation.to_string())
            .execute(&mut *owner.auth.tx)
            .await?;
            owner.announce(&written).await?;
        }
        if !repeated {
            owner.keep_request(key, &request).await?;
        }
        let (applied_at_ms, undone_at_ms) = owner.times(operation).await?;
        let answer = OperationAnswer {
            operation,
            applied_at_ms,
            undone_at_ms,
            folders: owner.views().await?,
            placements: owner.places(&touched).await?.into_iter().collect(),
            skipped: Vec::new(),
            not_pinned: Vec::new(),
        };
        owner.auth.tx.commit().await?;
        Ok(answer)
    }

    /// `GET /v1/folder-operations`: the operations that name a folder of the caller, newest first.
    pub async fn list_folder_operations(
        &self,
        caller: &Caller,
        folder: UserFolderId,
        cursor: Option<&str>,
    ) -> Result<HistoryPage, ServiceError> {
        let mut before = match cursor {
            Some(c) => cursor_seq(c).ok_or(ServiceError::BadRequest("malformed cursor"))?,
            None => i64::MAX,
        };
        let mut owner = self.folder_owner(caller).await?;
        if !owner.folder_ids().await?.contains(&folder) {
            return Err(ServiceError::NotFound);
        }
        // The payload is encrypted, so which folder an operation names is known only after reading it.
        const STEP: i64 = 200;
        let mut found: Vec<(i64, Operation, i64, Option<i64>)> = Vec::new();
        while found.len() <= HISTORY_PAGE {
            type Row = (String, i64, Vec<u8>, i64, Option<i64>);
            let rows: Vec<Row> = sqlx::query_as(
                "SELECT id::text, seq, payload_enc, (extract(epoch FROM created_at) * 1000)::bigint,
                        (extract(epoch FROM undone_at) * 1000)::bigint
                   FROM folder_operations
                  WHERE organization_id = $1::uuid AND user_id = $2::uuid AND seq < $3
                    AND created_at > now() - make_interval(days => $4)
                  ORDER BY seq DESC LIMIT $5",
            )
            .bind(&owner.who.organization)
            .bind(&owner.who.user)
            .bind(before)
            .bind(owner.days as i32)
            .bind(STEP)
            .fetch_all(&mut *owner.auth.tx)
            .await?;
            let last = rows.len() < STEP as usize;
            for (id, seq, payload, applied, undone) in rows {
                before = seq;
                let operation = operation(&owner.who, &id, &payload)?;
                if operation.changes.iter().any(|c| c.folder() == Some(folder)) {
                    found.push((seq, operation, applied, undone));
                }
            }
            if last {
                break;
            }
        }
        let more = found.len() > HISTORY_PAGE;
        found.truncate(HISTORY_PAGE);
        let next_cursor = found
            .last()
            .filter(|_| more)
            .map(|(seq, ..)| URL_SAFE_NO_PAD.encode(format!("h1|{seq}")));
        let names = |o: &Operation| -> BTreeSet<MessageId> {
            o.changes
                .iter()
                .flat_map(Change::messages)
                .copied()
                .collect()
        };
        let all: BTreeSet<MessageId> = found.iter().flat_map(|(_, o, ..)| names(o)).collect();
        let live = owner.places(&all.into_iter().collect::<Vec<_>>()).await?;
        let operations = found
            .into_iter()
            .map(|(_, mut operation, applied_at_ms, undone_at_ms)| {
                let count = names(&operation)
                    .iter()
                    .filter(|m| live.contains_key(m))
                    .count();
                for messages in operation
                    .changes
                    .iter_mut()
                    .filter_map(Change::messages_mut)
                {
                    messages.clear();
                }
                HistoryEntry {
                    operation: operation.id,
                    kind: OperationKind::of(&operation.changes),
                    changes: changes_to_json(&operation.changes),
                    message_count: count as i64,
                    applied_at_ms,
                    undone_at_ms,
                }
            })
            .collect();
        Ok(HistoryPage {
            operations,
            next_cursor,
        })
    }

    /// One round of the sweep over users who write no more: at most `limit` users after `after`, each in a transaction
    /// of its own under the user's lock. Operations older than the history become the start; request keys, deleted
    /// folders and placements of messages deleted that long ago go. A user whose rows cannot be read is skipped, so one
    /// failure never holds up the others.
    pub async fn sweep_folder_history(
        &self,
        after: Option<(OrganizationId, UserId)>,
        limit: i32,
    ) -> Result<HistorySweep, ServiceError> {
        if !(1..=MAX_SWEEP_BATCH).contains(&limit) {
            return Err(ServiceError::BadRequest("sweep batch out of range"));
        }
        let mut sweep = HistorySweep::default();
        if !self.offers_folders() {
            return Ok(sweep);
        }
        let days = self.folder_history_days;
        let (organization, user) = after.unzip();
        let due: Vec<(String, String)> = sqlx::query_as(
            "SELECT organization_id::text, user_id::text FROM towhom_folder_history_due($1, $2::uuid, $3::uuid, $4)",
        )
        .bind(days as i32)
        .bind(organization.map(|o| o.to_string()))
        .bind(user.map(|u| u.to_string()))
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        let full = due.len() == limit as usize;
        for (organization, user) in due {
            let organization: OrganizationId = organization.parse().map_err(unreadable)?;
            let user: UserId = user.parse().map_err(unreadable)?;
            match self.sweep_user(organization, user, days).await {
                Ok(()) => sweep.swept += 1,
                Err(_) => sweep.failed += 1,
            }
            sweep.next = full.then_some((organization, user));
        }
        Ok(sweep)
    }

    async fn sweep_user(
        &self,
        organization: OrganizationId,
        user: UserId,
        days: u32,
    ) -> Result<(), ServiceError> {
        let who = Who {
            organization: organization.to_string(),
            user: user.to_string(),
            keys: self.accounts_config()?.keyring(organization)?,
        };
        let mut tx = tenancy::scoped(&self.pool, organization, Some(user)).await?;
        lock_user(&mut tx, &who).await?;
        fold(&mut tx, &who, days).await?;
        for sql in [
            "DELETE FROM folder_requests
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND created_at <= now() - make_interval(days => $3)",
            "DELETE FROM folder_placements p USING messages m
              WHERE p.organization_id = $1::uuid AND p.user_id = $2::uuid AND m.id = p.message_id
                AND m.organization_id = p.organization_id AND m.deleted_at <= now() - make_interval(days => $3)",
            // Nothing now and nothing at the start: the same as no row.
            "DELETE FROM folder_placements
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND place = 'none' AND base_place = 'none'
                AND $3::integer IS NOT NULL",
            // What deleted it is no longer in the history, so nothing can bring it back.
            "DELETE FROM user_folders f
              WHERE f.organization_id = $1::uuid AND f.user_id = $2::uuid AND f.base_definition_enc IS NULL
                AND f.deleted_at <= now() - make_interval(days => $3)
                AND NOT EXISTS (SELECT 1 FROM folder_placements p
                                 WHERE p.organization_id = f.organization_id AND p.user_id = f.user_id
                                   AND f.folder_id IN (p.folder_id, p.base_folder_id))",
        ] {
            sqlx::query(sql)
                .bind(&who.organization)
                .bind(&who.user)
                .bind(days as i32)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_that_comes_back_gets_a_free_name_inside_the_limit() {
        let used = |names: &[&str]| names.iter().map(|n| name_key(n)).collect::<Vec<_>>();
        assert_eq!(free_name("Aile", &used(&["İş"])), "Aile");
        assert_eq!(
            free_name("Faturalar", &used(&["FATURALAR"])),
            "Faturalar (2)"
        );
        assert_eq!(
            free_name("Faturalar", &used(&["Faturalar", "faturalar (2)"])),
            "Faturalar (3)"
        );
        let long = "ş".repeat(MAX_NAME_CHARS);
        let name = free_name(&long, &used(&[&long]));
        assert_eq!(name.chars().count(), MAX_NAME_CHARS);
        assert!(name.ends_with("ş (2)"));
    }

    #[test]
    fn a_cursor_is_read_back_and_anything_else_refused() {
        assert_eq!(cursor_seq(&URL_SAFE_NO_PAD.encode("h1|7")), Some(7));
        for bad in [
            "",
            "7",
            "!",
            &URL_SAFE_NO_PAD.encode("h1|-7"),
            &URL_SAFE_NO_PAD.encode("h2|7"),
        ] {
            assert_eq!(cursor_seq(bad), None, "{bad}");
        }
    }
}
