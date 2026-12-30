// SPDX-License-Identifier: AGPL-3.0-only
//! The PostgreSQL [`SyncStore`] (P8.07; blueprint §8.1–§8.3, ADR-0006, ADR-0007, I-06, I-09).
//!
//! One store drives one leased account (the connection-manager lease, P8.03). Every commit is one tenant
//! transaction (`towhom.organization_id` = the lease's organization, RLS) that
//!
//! 1. fences the lease (`towhom_conn_lease_fence`: owner + epoch still current; the share lock holds a
//!    takeover off until the commit ends) — refused → [`StoreError::Fenced`];
//! 2. locks the account's checkpoint row (`sync_states`, scope [`ACCOUNT_SCOPE`]) and compares it with
//!    the engine's expected checkpoint — moved → [`StoreError::Conflict`];
//! 3. upserts `messages` / `message_locations` / `threads` keyed by provider key, appends one
//!    `change_log` event per real change (`storage::changes::append`, content-free payload) and
//!    tombstones vanished rows (and, on a generation's last page, the rows the snapshot no longer saw);
//!    Each change also writes its webhook events (P14.13, `storage::webhook_outbox`, same transaction):
//!    `message.received` (+ `thread.reply_received` when the conversation already held mail) for a message that
//!    arrived through the delta — snapshot pages are existing mail and are not announced as received —,
//!    `message.updated`, `message.deleted` and `thread.updated` whenever a conversation gained, lost or swapped a
//!    message;
//! 4. writes the next checkpoint, field-encrypted (`sync_states.cursor_enc`, bound to the account) with
//!    the lease epoch, which never goes backwards.
//!
//! All of it commits together or not at all (cursor advance is atomic with metadata and events).
//! Provider cursors live only in the encrypted checkpoint (I-03); no body ever reaches the store (I-06).
//! A row's location outside the folder map is left out until the next mailbox enumeration; the next
//! reconciliation then reports it as a change.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::future::Future;
use std::sync::Arc;

use domain::id::{FolderId, MailboxAccountId, OrganizationId, Uuid};
use domain::mail::{MessageFlags, Timestamp};
use provider_core::{AccountRef, OpaqueCursor, ProviderKey, RemoteChange, RemoteMessage};
use sqlx::postgres::{PgConnection, PgPool};
use sqlx::{Postgres, Row, Transaction};
use storage::changes::{self, NewChange, SafePayload};
use storage::field::{FieldContext, FieldKeyring};
use storage::webhook_outbox::{self, WebhookData};

use crate::backfill::{BackfillItem, BackfillSource, Position, StageFilter};
use crate::folders::{FolderChanges, FolderMap, FolderRole, RemoteFolder};
use crate::key::{key_text, parse_key};
use crate::store::{Applied, Checkpoint, Stage, StoreError, SyncStore};
use crate::threading::ThreadKeys;

#[path = "send_pg.rs"]
mod send_store;
pub use send_store::PgSendStore;

/// `threads.confidence` (domain `ThreadConfidence`), ordered weakest first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Confidence {
    Low,
    Medium,
    High,
}

impl Confidence {
    fn code(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }

    fn parse(s: &str) -> Self {
        match s {
            "high" => Self::High,
            "medium" => Self::Medium,
            _ => Self::Low,
        }
    }
}

/// `sync_states.folder_scope` of the account-level checkpoint.
pub const ACCOUNT_SCOPE: &str = "account";
/// Encryption context column of the checkpoint.
const CHECKPOINT_COLUMN: &str = "sync_states.cursor_enc";
/// Checkpoint encoding version.
const CHECKPOINT_V1: u8 = 1;

/// The lease the store writes under (from `connection_manager::lease::LeaseManager::claim`).
#[derive(Clone, PartialEq, Eq)]
pub struct SyncLease {
    /// Tenant of the account.
    pub organization: OrganizationId,
    /// The leased account.
    pub account: MailboxAccountId,
    /// The worker code holding the lease.
    pub owner: String,
    /// The fencing epoch of this holding.
    pub epoch: i64,
}

impl fmt::Debug for SyncLease {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncLease")
            .field("organization", &self.organization)
            .field("account", &self.account)
            .field("owner", &self.owner)
            .field("epoch", &self.epoch)
            .finish()
    }
}

type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// The PostgreSQL store of one leased account, on a pool acting as the application role.
pub struct PgSyncStore {
    pool: PgPool,
    keys: FieldKeyring,
    lease: SyncLease,
    clock: Clock,
}

impl fmt::Debug for PgSyncStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgSyncStore")
            .field("lease", &self.lease)
            .finish_non_exhaustive()
    }
}

fn unavailable(_: sqlx::Error) -> StoreError {
    StoreError::Unavailable
}

fn system_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn flag_bits(f: MessageFlags) -> i16 {
    i16::from(f.seen)
        | i16::from(f.flagged) << 1
        | i16::from(f.answered) << 2
        | i16::from(f.draft) << 3
}

fn parse_uuid(s: &str) -> Result<Uuid, StoreError> {
    s.parse().map_err(|_| StoreError::Unavailable)
}

/// Binary form of a checkpoint (encrypted before it is stored).
fn encode(c: &Checkpoint) -> Vec<u8> {
    let mut out = vec![CHECKPOINT_V1];
    out.extend_from_slice(&c.generation.to_be_bytes());
    let (tag, rows, cursor) = match &c.stage {
        Stage::Snapshot { next_page, rows } => (0u8, *rows, next_page.as_ref()),
        Stage::Replay { cursor } => (1, 0, Some(cursor)),
        Stage::Live { cursor } => (2, 0, Some(cursor)),
    };
    out.push(tag);
    out.extend_from_slice(&rows.to_be_bytes());
    match cursor {
        Some(c) => {
            out.push(1);
            out.extend_from_slice(c.expose().as_bytes());
        }
        None => out.push(0),
    }
    out
}

fn decode(bytes: &[u8]) -> Option<Checkpoint> {
    if bytes.len() < 19 || bytes[0] != CHECKPOINT_V1 {
        return None;
    }
    let generation = u64::from_be_bytes(bytes[1..9].try_into().ok()?);
    let tag = bytes[9];
    let rows = u64::from_be_bytes(bytes[10..18].try_into().ok()?);
    let cursor = match bytes[18] {
        0 if bytes.len() == 19 => None,
        1 => Some(OpaqueCursor::new(std::str::from_utf8(&bytes[19..]).ok()?).ok()?),
        _ => return None,
    };
    let stage = match (tag, cursor) {
        (0, next_page) => Stage::Snapshot { next_page, rows },
        (1, Some(cursor)) => Stage::Replay { cursor },
        (2, Some(cursor)) => Stage::Live { cursor },
        _ => return None,
    };
    Some(Checkpoint { generation, stage })
}

/// Threading headers holding only an own `Message-ID`.
fn id_only(id: &str) -> provider_core::ThreadHeaders {
    provider_core::ThreadHeaders {
        message_id: Some(id.to_owned()),
        ..Default::default()
    }
}

/// What one page commit knows beside its messages.
struct Page {
    /// The account's live folders.
    folders: BTreeSet<Uuid>,
    /// Those that could not be read for this page (P20.12).
    unreadable: BTreeSet<Uuid>,
    /// The snapshot generation being written.
    generation: i64,
    /// The messages arrived through the delta (they are announced), not in a snapshot.
    live: bool,
}

/// The stored state of one live message row.
struct StoredRow {
    id: Uuid,
    thread: Uuid,
    provider_thread: Option<String>,
    flags: i16,
    size: i64,
    received_ms: i64,
    folders: Vec<Uuid>,
    generation: i64,
}

impl PgSyncStore {
    /// The store of `lease`'s account; `keys` are the organization's field keys (the checkpoint is
    /// field-encrypted).
    pub fn new(pool: PgPool, keys: FieldKeyring, lease: SyncLease) -> Self {
        Self {
            pool,
            keys,
            lease,
            clock: Arc::new(system_ms),
        }
    }

    /// The own `Message-ID` of a raw header block (a transient `FetchFields::Headers` fetch; nothing is kept), without
    /// angle brackets, and its keyed hash (this store's keys, purpose `message-id`, current key version). The id is
    /// transient input for a provider lookup only; only the hash may be stored (I-06). `None` without a usable one.
    pub fn own_message_id(
        &self,
        header_block: &[u8],
    ) -> Option<(String, storage::field::KeyedHash)> {
        let parsed = mime::parse(header_block, &mime::Limits::default()).ok()?;
        let headers = crate::threading::thread_headers(&parsed.headers);
        let id = headers.message_id.clone()?;
        let hash = self.message_id_hash(&id)?;
        Some((id, hash))
    }

    /// The keyed hash of a `Message-ID` (with or without angle brackets), as [`Self::own_message_id`] makes it.
    pub fn message_id_hash(&self, id: &str) -> Option<storage::field::KeyedHash> {
        ThreadKeys::derive(&self.keys, &id_only(id)).own
    }

    /// Whether `digest` is the keyed hash of the `Message-ID` `id` under any key version this store holds.
    pub fn is_message_id(&self, id: &str, digest: &[u8]) -> bool {
        ThreadKeys::derive(&self.keys, &id_only(id))
            .lookup
            .iter()
            .any(|d| d.as_slice() == digest)
    }

    /// Replaces the clock (Unix ms) used for the lease fence and `last_ok_at` (tests).
    pub fn with_clock(mut self, clock: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        self.clock = Arc::new(clock);
        self
    }

    /// The lease this store writes under.
    pub fn lease(&self) -> &SyncLease {
        &self.lease
    }

    fn covers(&self, account: &AccountRef) -> bool {
        account.organization() == self.lease.organization
            && account.account() == self.lease.account
            && self.keys.organization() == self.lease.organization
    }

    fn context(&self) -> FieldContext<'static> {
        FieldContext::new(CHECKPOINT_COLUMN, self.lease.account.uuid())
    }

    /// A tenant transaction (no fence).
    async fn scoped(&self) -> Result<Transaction<'static, Postgres>, StoreError> {
        let mut tx = self.pool.begin().await.map_err(unavailable)?;
        sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
            .bind(self.lease.organization.to_string())
            .execute(&mut *tx)
            .await
            .map_err(unavailable)?;
        Ok(tx)
    }

    /// A tenant transaction behind the lease fence.
    async fn fenced(
        &self,
        account: &AccountRef,
    ) -> Result<Transaction<'static, Postgres>, StoreError> {
        if !self.covers(account) {
            return Err(StoreError::Fenced);
        }
        let mut tx = self.scoped().await?;
        let ok: bool = sqlx::query_scalar(
            "SELECT towhom_conn_lease_fence($1::uuid, $2, $3, to_timestamp($4::float8 / 1000))",
        )
        .bind(self.lease.account.to_string())
        .bind(&self.lease.owner)
        .bind(self.lease.epoch)
        .bind((self.clock)())
        .fetch_one(&mut *tx)
        .await
        .map_err(unavailable)?;
        if ok { Ok(tx) } else { Err(StoreError::Fenced) }
    }

    async fn read_checkpoint(
        &self,
        conn: &mut PgConnection,
        lock: bool,
    ) -> Result<(Option<Checkpoint>, i64), StoreError> {
        let sql = if lock {
            "SELECT cursor_enc, lease_epoch FROM sync_states
              WHERE mailbox_account_id = $1::uuid AND folder_scope = $2 FOR UPDATE"
        } else {
            "SELECT cursor_enc, lease_epoch FROM sync_states
              WHERE mailbox_account_id = $1::uuid AND folder_scope = $2"
        };
        let row = sqlx::query(sql)
            .bind(self.lease.account.to_string())
            .bind(ACCOUNT_SCOPE)
            .fetch_optional(&mut *conn)
            .await
            .map_err(unavailable)?;
        let Some(row) = row else {
            return Ok((None, 0));
        };
        let epoch: i64 = row.get(1);
        let Some(envelope) = row.get::<Option<Vec<u8>>, _>(0) else {
            return Ok((None, epoch));
        };
        let plain = self
            .keys
            .decrypt(&self.context(), &envelope)
            .map_err(|_| StoreError::Unavailable)?;
        let checkpoint = decode(&plain).ok_or(StoreError::Unavailable)?;
        Ok((Some(checkpoint), epoch))
    }

    /// Fence, lock and compare: the opening of every commit.
    async fn open_commit(
        &self,
        account: &AccountRef,
        expected: Option<&Checkpoint>,
    ) -> Result<Transaction<'static, Postgres>, StoreError> {
        let mut tx = self.fenced(account).await?;
        // A first sync fills empty tables faster than they are analyzed: a plan made (and cached) while they were
        // empty scans them whole for every message. Every lookup of a commit has its index (P20.07).
        sqlx::query("SET LOCAL enable_seqscan = off")
            .execute(&mut *tx)
            .await
            .map_err(unavailable)?;
        let (stored, epoch) = self.read_checkpoint(&mut tx, true).await?;
        if epoch > self.lease.epoch {
            return Err(StoreError::Fenced);
        }
        if stored.as_ref() != expected {
            return Err(StoreError::Conflict);
        }
        Ok(tx)
    }

    async fn write_checkpoint(
        &self,
        conn: &mut PgConnection,
        next: &Checkpoint,
    ) -> Result<(), StoreError> {
        let envelope = self
            .keys
            .encrypt(&self.context(), &encode(next))
            .map_err(|_| StoreError::Unavailable)?;
        let generation = i64::try_from(next.generation).map_err(|_| StoreError::Unavailable)?;
        let written = sqlx::query(
            "INSERT INTO sync_states (id, organization_id, mailbox_account_id, folder_scope, cursor_enc,
                                      lease_epoch, generation, last_ok_at)
             VALUES (uuidv7(), $1::uuid, $2::uuid, $3, $4, $5, $6, to_timestamp($7::float8 / 1000))
             ON CONFLICT (mailbox_account_id, folder_scope) DO UPDATE
                SET cursor_enc = EXCLUDED.cursor_enc, lease_epoch = EXCLUDED.lease_epoch,
                    generation = EXCLUDED.generation, last_ok_at = EXCLUDED.last_ok_at
              WHERE sync_states.lease_epoch <= EXCLUDED.lease_epoch",
        )
        .bind(self.lease.organization.to_string())
        .bind(self.lease.account.to_string())
        .bind(ACCOUNT_SCOPE)
        .bind(envelope)
        .bind(self.lease.epoch)
        .bind(generation)
        .bind((self.clock)())
        .execute(&mut *conn)
        .await
        .map_err(unavailable)?;
        if written.rows_affected() == 1 {
            Ok(())
        } else {
            Err(StoreError::Fenced)
        }
    }

    async fn event(
        &self,
        conn: &mut PgConnection,
        event_id: &str,
        kind: &'static str,
        entity: Uuid,
        revision: i64,
        payload: SafePayload,
    ) -> Result<(), StoreError> {
        changes::append(
            conn,
            &NewChange {
                organization: self.lease.organization,
                account: self.lease.account,
                event_id: parse_uuid(event_id)?,
                kind,
                entity_id: entity,
                entity_revision: revision,
                payload,
            },
        )
        .await
        .map_err(|_| StoreError::Unavailable)?;
        Ok(())
    }

    /// Writes one webhook event about the lease's account in the commit's transaction (P14.13, transactional
    /// outbox; metadata only, I-06).
    async fn hook(
        &self,
        conn: &mut PgConnection,
        event_type: &'static str,
        data: WebhookData,
    ) -> Result<(), StoreError> {
        webhook_outbox::emit_data(
            conn,
            self.lease.organization,
            Some(self.lease.account),
            None,
            event_type,
            &data,
        )
        .await
        .map_err(|_| StoreError::Unavailable)?;
        Ok(())
    }

    /// `thread.updated` for `thread` at its current revision.
    async fn thread_updated(
        &self,
        conn: &mut PgConnection,
        thread: Uuid,
    ) -> Result<(), StoreError> {
        let revision: Option<i64> =
            sqlx::query_scalar("SELECT revision FROM threads WHERE id = $1::uuid")
                .bind(thread.to_string())
                .fetch_optional(&mut *conn)
                .await
                .map_err(unavailable)?;
        let Some(revision) = revision else {
            return Ok(());
        };
        self.hook(
            conn,
            "thread.updated",
            WebhookData::new()
                .id("thread_id", thread)
                .int("revision", revision.max(1)),
        )
        .await
    }

    /// A message that arrived through the provider's delta: `message.received`, `thread.reply_received` when the
    /// conversation already held another live message, and `thread.updated`.
    async fn announce_new(
        &self,
        conn: &mut PgConnection,
        message: Uuid,
        thread: Uuid,
        revision: i64,
    ) -> Result<(), StoreError> {
        self.hook(
            conn,
            "message.received",
            WebhookData::new()
                .id("message_id", message)
                .id("thread_id", thread)
                .int("revision", revision.max(1)),
        )
        .await?;
        let others: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM messages
                             WHERE thread_id = $1::uuid AND id <> $2::uuid AND deleted_at IS NULL)",
        )
        .bind(thread.to_string())
        .bind(message.to_string())
        .fetch_one(&mut *conn)
        .await
        .map_err(unavailable)?;
        if others {
            self.hook(
                conn,
                "thread.reply_received",
                WebhookData::new()
                    .id("thread_id", thread)
                    .id("message_id", message),
            )
            .await?;
        }
        self.thread_updated(conn, thread).await
    }

    async fn live_folders(&self, conn: &mut PgConnection) -> Result<BTreeSet<Uuid>, StoreError> {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT id::text FROM folders WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL",
        )
        .bind(self.lease.account.to_string())
        .fetch_all(&mut *conn)
        .await
        .map_err(unavailable)?;
        rows.iter().map(|s| parse_uuid(s)).collect()
    }

    async fn stored_row(
        &self,
        conn: &mut PgConnection,
        key: &str,
    ) -> Result<Option<StoredRow>, StoreError> {
        let row = sqlx::query(
            "SELECT m.id::text, m.thread_id::text, t.provider_thread_id, m.flags, m.size,
                    (extract(epoch FROM m.received_at) * 1000)::bigint,
                    ARRAY(SELECT l.folder_id::text FROM message_locations l WHERE l.message_id = m.id ORDER BY 1),
                    m.sync_generation
               FROM messages m JOIN threads t ON t.id = m.thread_id
              WHERE m.mailbox_account_id = $1::uuid AND m.provider_key = $2 AND m.deleted_at IS NULL
              FOR UPDATE OF m",
        )
        .bind(self.lease.account.to_string())
        .bind(key)
        .fetch_optional(&mut *conn)
        .await
        .map_err(unavailable)?;
        let Some(r) = row else { return Ok(None) };
        let folders: Vec<String> = r.get(6);
        Ok(Some(StoredRow {
            id: parse_uuid(r.get::<&str, _>(0))?,
            thread: parse_uuid(r.get::<&str, _>(1))?,
            provider_thread: r.get(2),
            flags: r.get(3),
            size: r.get(4),
            received_ms: r.get(5),
            folders: folders
                .iter()
                .map(|s| parse_uuid(s))
                .collect::<Result<_, _>>()?,
            generation: r.get(7),
        }))
    }

    /// The thread a new (or re-threaded) message joins (blueprint §8.6, ADR-0006): the provider's thread when
    /// it names one (authoritative, confidence `high`); else every thread of this account that shares a
    /// threading key with the message (`medium`; several such threads are merged into the oldest); else the
    /// newest thread with the same normalized subject (`low`); else a new thread. Every lookup is scoped to
    /// the lease's account, so threads never span accounts. A thread's confidence is its weakest link.
    async fn thread_for(
        &self,
        conn: &mut PgConnection,
        meta: &RemoteMessage,
        keys: &ThreadKeys,
        applied: &mut Applied,
    ) -> Result<Uuid, StoreError> {
        let account = self.lease.account.to_string();
        if let Some(t) = meta.thread.as_ref().map(|t| t.as_str().to_owned()) {
            let found: Option<String> = sqlx::query_scalar(
                "SELECT id::text FROM threads
                  WHERE mailbox_account_id = $1::uuid AND provider_thread_id = $2 AND deleted_at IS NULL
                  ORDER BY created_at, id LIMIT 1",
            )
            .bind(&account)
            .bind(&t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(unavailable)?;
            return match found {
                Some(id) => parse_uuid(&id),
                None => self.new_thread(conn, meta, Some(&t), keys).await,
            };
        }
        if !keys.lookup.is_empty() {
            // Two steps from the keys to their threads (P20.07): as one statement the planner walked every thread of
            // the account per message, so a page commit of a large mailbox outlasted the lease.
            // The message lookup is a scalar subquery so that it can only run by primary key, once per found key.
            let threads: Vec<Option<String>> = sqlx::query_scalar(
                "SELECT (SELECT m.thread_id::text FROM messages m WHERE m.id = k.message_id AND m.deleted_at IS NULL)
                   FROM message_thread_keys k
                  WHERE k.mailbox_account_id = $1::uuid AND k.key_hash = ANY($2)",
            )
            .bind(&account)
            .bind(keys.lookup.iter().map(|d| d.to_vec()).collect::<Vec<_>>())
            .fetch_all(&mut *conn)
            .await
            .map_err(unavailable)?;
            let threads: Vec<String> = threads.into_iter().flatten().collect();
            let linked = if threads.is_empty() {
                Vec::new()
            } else {
                sqlx::query(
                    "SELECT id::text, confidence FROM threads
                      WHERE id = ANY($2::text[]::uuid[]) AND (mailbox_account_id = $1::uuid) IS TRUE
                        AND deleted_at IS NULL AND provider_thread_id IS NULL
                      ORDER BY created_at, id
                      FOR UPDATE",
                )
                .bind(&account)
                .bind(&threads)
                .fetch_all(&mut *conn)
                .await
                .map_err(unavailable)?
            };
            if let Some(first) = linked.first() {
                let winner = parse_uuid(first.get::<&str, _>(0))?;
                let mut confidence = Confidence::Medium;
                let mut losers = Vec::new();
                for r in &linked {
                    confidence = confidence.min(Confidence::parse(r.get::<&str, _>(1)));
                    let id = parse_uuid(r.get::<&str, _>(0))?;
                    if id != winner {
                        losers.push(id);
                    }
                }
                self.merge_threads(conn, winner, &losers, applied).await?;
                self.set_confidence(conn, winner, confidence).await?;
                return Ok(winner);
            }
        }
        if !keys.subject_lookup.is_empty() {
            let found = sqlx::query(
                "SELECT id::text, confidence FROM threads
                  WHERE mailbox_account_id = $1::uuid AND subject_hash = ANY($2)
                    AND provider_thread_id IS NULL AND deleted_at IS NULL
                  ORDER BY last_activity_at DESC, id LIMIT 1
                  FOR UPDATE",
            )
            .bind(&account)
            .bind(
                keys.subject_lookup
                    .iter()
                    .map(|d| d.to_vec())
                    .collect::<Vec<_>>(),
            )
            .fetch_optional(&mut *conn)
            .await
            .map_err(unavailable)?;
            if let Some(r) = found {
                let id = parse_uuid(r.get::<&str, _>(0))?;
                self.set_confidence(conn, id, Confidence::Low).await?;
                return Ok(id);
            }
        }
        self.new_thread(conn, meta, None, keys).await
    }

    async fn new_thread(
        &self,
        conn: &mut PgConnection,
        meta: &RemoteMessage,
        provider_thread: Option<&str>,
        keys: &ThreadKeys,
    ) -> Result<Uuid, StoreError> {
        let id: String = sqlx::query_scalar(
            "INSERT INTO threads (id, organization_id, mailbox_account_id, provider_thread_id, last_activity_at,
                                  confidence, subject_hash, subject_key_version)
             VALUES (uuidv7(), $1::uuid, $2::uuid, $3, to_timestamp(0) + $4 * interval '1 millisecond', $5, $6, $7)
             RETURNING id::text",
        )
        .bind(self.lease.organization.to_string())
        .bind(self.lease.account.to_string())
        .bind(provider_thread)
        .bind(meta.received_at.0)
        .bind(if provider_thread.is_some() {
            Confidence::High
        } else {
            Confidence::Medium
        }
        .code())
        .bind(keys.subject.map(|h| h.digest.to_vec()))
        .bind(keys.subject.map(|h| i32::try_from(h.key_version).unwrap_or(i32::MAX)))
        .fetch_one(&mut *conn)
        .await
        .map_err(unavailable)?;
        parse_uuid(&id)
    }

    /// Lowers a thread's confidence to `at_most` (never raises it).
    async fn set_confidence(
        &self,
        conn: &mut PgConnection,
        thread: Uuid,
        at_most: Confidence,
    ) -> Result<(), StoreError> {
        let current: String =
            sqlx::query_scalar("SELECT confidence FROM threads WHERE id = $1::uuid")
                .bind(thread.to_string())
                .fetch_one(&mut *conn)
                .await
                .map_err(unavailable)?;
        let next = Confidence::parse(&current).min(at_most);
        if next.code() != current {
            sqlx::query("UPDATE threads SET confidence = $2 WHERE id = $1::uuid")
                .bind(thread.to_string())
                .bind(next.code())
                .execute(&mut *conn)
                .await
                .map_err(unavailable)?;
        }
        Ok(())
    }

    /// Moves the live messages of `losers` into `winner` (one `message.updated` each) and tombstones the
    /// emptied threads. All of them are threads of the lease's account (the caller found them account-scoped).
    async fn merge_threads(
        &self,
        conn: &mut PgConnection,
        winner: Uuid,
        losers: &[Uuid],
        applied: &mut Applied,
    ) -> Result<(), StoreError> {
        if losers.is_empty() {
            return Ok(());
        }
        let ids: Vec<String> = losers.iter().map(ToString::to_string).collect();
        let moved = sqlx::query(
            "UPDATE messages SET thread_id = $1::uuid
              WHERE mailbox_account_id = $2::uuid AND thread_id::text = ANY($3) AND deleted_at IS NULL
             RETURNING id::text, revision, uuidv7()::text, flags, size,
                       (extract(epoch FROM received_at) * 1000)::bigint,
                       ARRAY(SELECT l.folder_id::text FROM message_locations l
                              WHERE l.message_id = messages.id ORDER BY 1)",
        )
        .bind(winner.to_string())
        .bind(self.lease.account.to_string())
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(unavailable)?;
        let mut latest = i64::MIN;
        for r in moved {
            let id = parse_uuid(r.get::<&str, _>(0))?;
            let revision: i64 = r.get(1);
            let event: String = r.get(2);
            let flags: i16 = r.get(3);
            let size: i64 = r.get(4);
            let received_ms: i64 = r.get(5);
            let folders: Vec<String> = r.get(6);
            let folders: Vec<Uuid> = folders
                .iter()
                .map(|s| parse_uuid(s))
                .collect::<Result<_, _>>()?;
            latest = latest.max(received_ms);
            let payload = Self::payload(
                winner,
                received_ms,
                u64::try_from(size).unwrap_or(0),
                flags,
                &folders,
            );
            self.message_updated(conn, id, revision, &event, payload)
                .await?;
            applied.updated += 1;
        }
        sqlx::query(
            "UPDATE threads SET deleted_at = now()
              WHERE mailbox_account_id = $1::uuid AND id::text = ANY($2) AND deleted_at IS NULL",
        )
        .bind(self.lease.account.to_string())
        .bind(&ids)
        .execute(&mut *conn)
        .await
        .map_err(unavailable)?;
        if latest > i64::MIN {
            self.touch_thread(conn, winner, Timestamp(latest)).await?;
            self.thread_updated(conn, winner).await?;
        }
        Ok(())
    }

    /// Records the message's threading keys (idempotent; keyed hashes only, never the ids, I-06).
    async fn record_keys(
        &self,
        conn: &mut PgConnection,
        message: Uuid,
        keys: &ThreadKeys,
    ) -> Result<(), StoreError> {
        let rows = keys
            .own
            .iter()
            .map(|h| ("id", h))
            .chain(keys.refs.iter().map(|h| ("ref", h)));
        for (kind, h) in rows {
            sqlx::query(
                "INSERT INTO message_thread_keys (id, organization_id, mailbox_account_id, message_id, kind,
                                                  key_hash, key_version)
                 VALUES (uuidv7(), $1::uuid, $2::uuid, $3::uuid, $4, $5, $6)
                 ON CONFLICT (message_id, kind, key_version, key_hash) DO NOTHING",
            )
            .bind(self.lease.organization.to_string())
            .bind(self.lease.account.to_string())
            .bind(message.to_string())
            .bind(kind)
            .bind(h.digest.to_vec())
            .bind(i32::try_from(h.key_version).unwrap_or(i32::MAX))
            .execute(&mut *conn)
            .await
            .map_err(unavailable)?;
        }
        Ok(())
    }

    async fn touch_thread(
        &self,
        conn: &mut PgConnection,
        thread: Uuid,
        at: Timestamp,
    ) -> Result<(), StoreError> {
        sqlx::query(
            "UPDATE threads SET last_activity_at = to_timestamp(0) + $2 * interval '1 millisecond'
              WHERE id = $1::uuid AND last_activity_at < to_timestamp(0) + $2 * interval '1 millisecond'",
        )
        .bind(thread.to_string())
        .bind(at.0)
        .execute(&mut *conn)
        .await
        .map_err(unavailable)?;
        Ok(())
    }

    async fn set_locations(
        &self,
        conn: &mut PgConnection,
        message: Uuid,
        key: &ProviderKey,
        bits: i16,
        folders: &[Uuid],
    ) -> Result<(), StoreError> {
        let ids: Vec<String> = folders.iter().map(ToString::to_string).collect();
        sqlx::query(
            "DELETE FROM message_locations WHERE message_id = $1::uuid AND NOT (folder_id::text = ANY($2))",
        )
        .bind(message.to_string())
        .bind(&ids)
        .execute(&mut *conn)
        .await
        .map_err(unavailable)?;
        // A kept location takes the message's current flags (a read/flag change without a move, P8.18).
        for folder in folders {
            let uid = match key {
                ProviderKey::Imap(k) if k.folder.uuid() == *folder => Some(i64::from(k.uid.get())),
                _ => None,
            };
            sqlx::query(
                "INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id,
                                                provider_uid, flags)
                 VALUES (uuidv7(), $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6)
                 ON CONFLICT (folder_id, message_id) DO UPDATE
                    SET flags = EXCLUDED.flags,
                        provider_uid = coalesce(EXCLUDED.provider_uid, message_locations.provider_uid)
                  WHERE message_locations.flags IS DISTINCT FROM EXCLUDED.flags
                     OR message_locations.provider_uid IS DISTINCT FROM
                        coalesce(EXCLUDED.provider_uid, message_locations.provider_uid)",
            )
            .bind(self.lease.organization.to_string())
            .bind(self.lease.account.to_string())
            .bind(message.to_string())
            .bind(folder.to_string())
            .bind(uid)
            .bind(bits)
            .execute(&mut *conn)
            .await
            .map_err(unavailable)?;
        }
        Ok(())
    }

    /// The content-free payload of a message change (the field keys the client reads,
    /// docs/architecture/sync.md#client-sync-engine-p604).
    fn message_payload(meta: &RemoteMessage, thread: Uuid, folders: &[Uuid]) -> SafePayload {
        Self::payload(
            thread,
            meta.received_at.0,
            meta.size,
            flag_bits(meta.flags),
            folders,
        )
    }

    fn payload(
        thread: Uuid,
        received_ms: i64,
        size: u64,
        flags: i16,
        folders: &[Uuid],
    ) -> SafePayload {
        SafePayload::new()
            .with("thread_id", thread)
            .with("received_at_ms", u64::try_from(received_ms).unwrap_or(0))
            .with("size", size)
            .with("seen", flags & 1 != 0)
            .with("flagged", flags & 2 != 0)
            .with("answered", flags & 4 != 0)
            .with("draft", flags & 8 != 0)
            .with("folder_count", folders.len() as u64)
            .with_ids("folder_id", folders.iter().copied())
    }

    async fn upsert(
        &self,
        conn: &mut PgConnection,
        page: &Page,
        meta: &RemoteMessage,
        applied: &mut Applied,
    ) -> Result<(), StoreError> {
        if meta.key.account() != self.lease.account {
            // A key of another account never lands here (threads and rows never span accounts).
            return Err(StoreError::Unavailable);
        }
        let Page {
            generation, live, ..
        } = *page;
        let key = key_text(&meta.key);
        let mut folders: BTreeSet<Uuid> = meta
            .locations
            .iter()
            .map(FolderId::uuid)
            .filter(|f| page.folders.contains(f))
            .collect();
        let bits = flag_bits(meta.flags);
        let size = i64::try_from(meta.size).map_err(|_| StoreError::Unavailable)?;
        let keys = ThreadKeys::derive(&self.keys, &meta.headers);
        let stored = self.stored_row(conn, &key).await?;
        if let Some(row) = &stored {
            // Nobody could look into these folders, so the message is not known to have left them (P20.12).
            folders.extend(row.folders.iter().filter(|f| page.unreadable.contains(f)));
        }
        let folders: Vec<Uuid> = folders.into_iter().collect();
        match stored {
            Some(row) => {
                let thread_same = match &meta.thread {
                    Some(t) => row.provider_thread.as_deref() == Some(t.as_str()),
                    None => true,
                };
                let same = thread_same
                    && row.flags == bits
                    && row.size == size
                    && row.received_ms == meta.received_at.0
                    && row.folders == folders;
                if same {
                    // Keys of a row first seen without headers (idempotent; never re-threads it).
                    self.record_keys(conn, row.id, &keys).await?;
                    if row.generation < generation {
                        sqlx::query("UPDATE messages SET sync_generation = $2 WHERE id = $1::uuid")
                            .bind(row.id.to_string())
                            .bind(generation)
                            .execute(&mut *conn)
                            .await
                            .map_err(unavailable)?;
                    }
                    applied.unchanged += 1;
                    return Ok(());
                }
                let thread = if thread_same {
                    row.thread
                } else {
                    self.thread_for(conn, meta, &keys, applied).await?
                };
                let r = sqlx::query(
                    "UPDATE messages SET thread_id = $2::uuid,
                            received_at = to_timestamp(0) + $3 * interval '1 millisecond',
                            flags = $4, size = $5, sync_generation = greatest(sync_generation, $6)
                      WHERE id = $1::uuid
                     RETURNING revision, uuidv7()::text",
                )
                .bind(row.id.to_string())
                .bind(thread.to_string())
                .bind(meta.received_at.0)
                .bind(bits)
                .bind(size)
                .bind(generation)
                .fetch_one(&mut *conn)
                .await
                .map_err(unavailable)?;
                self.set_locations(conn, row.id, &meta.key, bits, &folders)
                    .await?;
                self.record_keys(conn, row.id, &keys).await?;
                self.touch_thread(conn, thread, meta.received_at).await?;
                let revision: i64 = r.get(0);
                let event: String = r.get(1);
                let payload = Self::message_payload(meta, thread, &folders);
                self.message_updated(conn, row.id, revision, &event, payload)
                    .await?;
                if thread != row.thread {
                    self.thread_updated(conn, row.thread).await?;
                    self.thread_updated(conn, thread).await?;
                }
                applied.updated += 1;
            }
            None => {
                let thread = self.thread_for(conn, meta, &keys, applied).await?;
                let r = sqlx::query(
                    "INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id,
                                           received_at, flags, size, sync_generation)
                     VALUES (uuidv7(), $1::uuid, $2::uuid, $3, $4::uuid,
                             to_timestamp(0) + $5 * interval '1 millisecond', $6, $7, $8)
                     RETURNING id::text, revision, uuidv7()::text",
                )
                .bind(self.lease.organization.to_string())
                .bind(self.lease.account.to_string())
                .bind(&key)
                .bind(thread.to_string())
                .bind(meta.received_at.0)
                .bind(bits)
                .bind(size)
                .bind(generation)
                .fetch_one(&mut *conn)
                .await
                .map_err(unavailable)?;
                let id = parse_uuid(r.get::<&str, _>(0))?;
                self.set_locations(conn, id, &meta.key, bits, &folders)
                    .await?;
                self.record_keys(conn, id, &keys).await?;
                self.touch_thread(conn, thread, meta.received_at).await?;
                let revision: i64 = r.get(1);
                let event: String = r.get(2);
                self.event(
                    conn,
                    &event,
                    "message.created",
                    id,
                    revision,
                    Self::message_payload(meta, thread, &folders),
                )
                .await?;
                if live {
                    self.announce_new(conn, id, thread, revision).await?;
                }
                applied.created += 1;
            }
        }
        Ok(())
    }

    /// Messages that an action of ToWhom moved keep their row (P20.10, ADR-0031): in `conn`'s transaction (already
    /// scoped to the tenant and behind the lease fence) the row of each old key takes the new key and folder, with
    /// one `message.updated` change and webhook event. The next delta then finds the row under the new key and none
    /// under the old one.
    ///
    /// On Gmail (P20.11) the row is in several folders. `to` is the one the user moved the message to, when there is one:
    /// the message is there and in the folder of its key. It is out of INBOX unless that is `to`, and in Trash or Spam it
    /// is nowhere else. An archive or a move to a label usually keeps the key (`old` = `new`): only the folders change
    /// then, so the client's base follows with the operation and not a sync later. `from` is the label such a move also
    /// took away (P22.33).
    ///
    /// A row is left as it is when the old key has no live row, the new key already belongs to a live row or its folder
    /// is not a live one: the next delta tells the truth then.
    ///
    /// `generation` is the snapshot generation being written, which the store does not know before that snapshot's
    /// first page (`None`: no engine runs, the stored one holds). The rows get it, or the sweep would drop them: the
    /// listing was made without the new key.
    pub async fn rekey_moved(
        &self,
        conn: &mut PgConnection,
        moved: &[(ProviderKey, ProviderKey)],
        to: Option<FolderId>,
        from: Option<FolderId>,
        generation: Option<u64>,
    ) -> Result<(), StoreError> {
        if moved.is_empty() {
            return Ok(());
        }
        let live = self.live_folders(conn).await?;
        let (mut inbox, mut alone) = (BTreeSet::new(), BTreeSet::new());
        let roles: Vec<(String, String)> = sqlx::query_as(
            "SELECT id::text, role FROM folders
              WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL AND role IN ('inbox', 'trash', 'junk')",
        )
        .bind(self.lease.account.to_string())
        .fetch_all(&mut *conn)
        .await
        .map_err(unavailable)?;
        for (id, role) in roles {
            let ids = if role == FolderRole::Inbox.code() {
                &mut inbox
            } else {
                &mut alone
            };
            ids.insert(parse_uuid(&id)?);
        }
        let to = to.map(|f| f.uuid()).filter(|f| live.contains(f));
        let generation = match generation {
            Some(g) => i64::try_from(g).map_err(|_| StoreError::Unavailable)?,
            None => sqlx::query_scalar(
                "SELECT generation FROM sync_states WHERE mailbox_account_id = $1::uuid AND folder_scope = $2",
            )
            .bind(self.lease.account.to_string())
            .bind(ACCOUNT_SCOPE)
            .fetch_optional(&mut *conn)
            .await
            .map_err(unavailable)?
            .unwrap_or(0),
        };
        let taken = from.map(|f| f.uuid());
        for (old, new) in moved {
            let (ProviderKey::Imap(from), ProviderKey::Imap(at)) = (old, new) else {
                continue;
            };
            let target = at.folder.uuid();
            if at.account != self.lease.account || !live.contains(&target) {
                continue;
            }
            let Some(row) = self.stored_row(conn, &key_text(old)).await? else {
                continue;
            };
            let gmail = at.gm_msgid.is_some();
            if old == new {
                // The adapter did not learn the new key of a copy that did leave: the next delta does.
                let left = |f: &Uuid| alone.contains(f) || inbox.contains(f);
                if !gmail || left(&target) || to.is_some_and(|f| alone.contains(&f)) {
                    continue;
                }
            } else if self.stored_row(conn, &key_text(new)).await?.is_some() {
                continue;
            }
            let folders: Vec<Uuid> = row
                .folders
                .iter()
                .copied()
                .filter(|f| *f != from.folder.uuid() && Some(*f) != taken)
                .filter(|f| !(gmail && (inbox.contains(f) || alone.contains(&target))))
                .chain([target])
                .chain(to)
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            if old == new && folders == row.folders {
                continue;
            }
            let r = sqlx::query(
                "UPDATE messages SET provider_key = $2, sync_generation = greatest(sync_generation, $3)
                  WHERE id = $1::uuid
                 RETURNING revision, uuidv7()::text",
            )
            .bind(row.id.to_string())
            .bind(key_text(new))
            .bind(generation)
            .fetch_one(&mut *conn)
            .await
            .map_err(unavailable)?;
            self.set_locations(conn, row.id, new, row.flags, &folders)
                .await?;
            let payload = Self::payload(
                row.thread,
                row.received_ms,
                u64::try_from(row.size).unwrap_or(0),
                row.flags,
                &folders,
            );
            self.message_updated(conn, row.id, r.get(0), r.get(1), payload)
                .await?;
        }
        Ok(())
    }

    /// One `message.updated` change with its webhook event.
    async fn message_updated(
        &self,
        conn: &mut PgConnection,
        message: Uuid,
        revision: i64,
        event: &str,
        payload: SafePayload,
    ) -> Result<(), StoreError> {
        self.event(conn, event, "message.updated", message, revision, payload)
            .await?;
        self.hook(
            conn,
            "message.updated",
            WebhookData::new()
                .id("message_id", message)
                .int("revision", revision.max(1)),
        )
        .await
    }

    async fn tombstone(
        &self,
        conn: &mut PgConnection,
        rows: Vec<sqlx::postgres::PgRow>,
        applied: &mut Applied,
    ) -> Result<(), StoreError> {
        for r in rows {
            let id = parse_uuid(r.get::<&str, _>(0))?;
            let revision: i64 = r.get(1);
            let event: String = r.get(2);
            self.event(
                conn,
                &event,
                "message.deleted",
                id,
                revision,
                SafePayload::new(),
            )
            .await?;
            self.hook(
                conn,
                "message.deleted",
                WebhookData::new().id("message_id", id),
            )
            .await?;
            if let Some(thread) = r.get::<Option<&str>, _>(3) {
                self.thread_updated(conn, parse_uuid(thread)?).await?;
            }
            applied.removed += 1;
        }
        Ok(())
    }

    /// Gives the row of `old` the key `new`, under which the same page names the message again (`Self::commit_changes`).
    /// `false` when there is no such key or row, or when another live row has it.
    async fn follow(
        &self,
        conn: &mut PgConnection,
        old: &ProviderKey,
        new: Option<&ProviderKey>,
    ) -> Result<bool, StoreError> {
        let Some(new) = new else {
            return Ok(false);
        };
        if new.account() != self.lease.account
            || self.stored_row(conn, &key_text(new)).await?.is_some()
        {
            return Ok(false);
        }
        let done = sqlx::query(
            "UPDATE messages SET provider_key = $3
              WHERE mailbox_account_id = $1::uuid AND provider_key = $2 AND deleted_at IS NULL",
        )
        .bind(self.lease.account.to_string())
        .bind(key_text(old))
        .bind(key_text(new))
        .execute(&mut *conn)
        .await
        .map_err(unavailable)?;
        Ok(done.rows_affected() == 1)
    }

    async fn remove(
        &self,
        conn: &mut PgConnection,
        key: &ProviderKey,
        applied: &mut Applied,
    ) -> Result<(), StoreError> {
        let rows = sqlx::query(
            "UPDATE messages SET deleted_at = now()
              WHERE mailbox_account_id = $1::uuid AND provider_key = $2 AND deleted_at IS NULL
             RETURNING id::text, revision, uuidv7()::text, thread_id::text",
        )
        .bind(self.lease.account.to_string())
        .bind(key_text(key))
        .fetch_all(&mut *conn)
        .await
        .map_err(unavailable)?;
        if rows.is_empty() {
            applied.unchanged += 1;
        }
        self.tombstone(conn, rows, applied).await
    }

    /// Lists the provider's mailboxes into `folders` (fenced, one transaction, one change event per
    /// created, updated or tombstoned folder) and returns the account's folder map.
    pub async fn sync_folders(
        &self,
        account: &AccountRef,
        remote: &[RemoteFolder],
    ) -> Result<(FolderMap, FolderChanges), StoreError> {
        let mut tx = self.fenced(account).await?;
        let rows = sqlx::query(
            "SELECT id::text, provider_id, name, role, uidvalidity, path FROM folders
              WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL FOR UPDATE",
        )
        .bind(self.lease.account.to_string())
        .fetch_all(&mut *tx)
        .await
        .map_err(unavailable)?;
        type Stored = (
            Uuid,
            String,
            Option<String>,
            Option<i64>,
            Option<Vec<String>>,
        );
        let mut stored: HashMap<String, Stored> = HashMap::new();
        for r in rows {
            stored.insert(
                r.get(1),
                (
                    parse_uuid(r.get::<&str, _>(0))?,
                    r.get(2),
                    r.get(3),
                    r.get(4),
                    r.get(5),
                ),
            );
        }
        let mut map = FolderMap::default();
        let mut changes = FolderChanges::default();
        for f in remote {
            let provider_id = f.provider_id.as_str().to_owned();
            if map.get(&provider_id).is_some() {
                continue; // listed twice: the first entry wins
            }
            let name = f.stored_name();
            let path = f.stored_path();
            let role = f.role.map(FolderRole::code);
            let uidvalidity = f.uidvalidity.map(|v| i64::from(v.get()));
            match stored.remove(&provider_id) {
                Some((id, old_name, old_role, old_uv, old_path)) => {
                    map.insert(provider_id, FolderId::from_uuid(id));
                    if old_name == name
                        && old_role.as_deref() == role
                        && old_uv == uidvalidity
                        && old_path.as_deref() == path
                    {
                        changes.unchanged += 1;
                        continue;
                    }
                    let r = sqlx::query(
                        "UPDATE folders SET name = $2, role = $3, uidvalidity = $4, path = $5 WHERE id = $1::uuid
                         RETURNING revision, uuidv7()::text",
                    )
                    .bind(id.to_string())
                    .bind(&name)
                    .bind(role)
                    .bind(uidvalidity)
                    .bind(path)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(unavailable)?;
                    let mut payload = SafePayload::new();
                    if old_uv.is_some() && old_uv != uidvalidity {
                        payload = payload.with("uidvalidity_changed", true);
                    }
                    let event: String = r.get(1);
                    self.event(&mut tx, &event, "folder.updated", id, r.get(0), payload)
                        .await?;
                    changes.updated += 1;
                }
                None => {
                    let r = sqlx::query(
                        "INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, role,
                                              uidvalidity, path)
                         VALUES (uuidv7(), $1::uuid, $2::uuid, $3, $4, $5, $6, $7)
                         RETURNING id::text, revision, uuidv7()::text",
                    )
                    .bind(self.lease.organization.to_string())
                    .bind(self.lease.account.to_string())
                    .bind(&provider_id)
                    .bind(&name)
                    .bind(role)
                    .bind(uidvalidity)
                    .bind(path)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(unavailable)?;
                    let id = parse_uuid(r.get::<&str, _>(0))?;
                    let event: String = r.get(2);
                    self.event(
                        &mut tx,
                        &event,
                        "folder.created",
                        id,
                        r.get(1),
                        SafePayload::new(),
                    )
                    .await?;
                    map.insert(provider_id, FolderId::from_uuid(id));
                    changes.created += 1;
                }
            }
        }
        for (id, ..) in stored.into_values() {
            let r = sqlx::query(
                "UPDATE folders SET deleted_at = now() WHERE id = $1::uuid RETURNING revision, uuidv7()::text",
            )
            .bind(id.to_string())
            .fetch_one(&mut *tx)
            .await
            .map_err(unavailable)?;
            let event: String = r.get(1);
            self.event(
                &mut tx,
                &event,
                "folder.deleted",
                id,
                r.get(0),
                SafePayload::new(),
            )
            .await?;
            changes.deleted += 1;
        }
        tx.commit().await.map_err(unavailable)?;
        Ok((map, changes))
    }

    /// The special-use roles of the account's live folders, by provider mailbox id.
    pub async fn folder_roles(
        &self,
        account: &AccountRef,
    ) -> Result<BTreeMap<String, FolderRole>, StoreError> {
        if !self.covers(account) {
            return Err(StoreError::Fenced);
        }
        let mut tx = self.scoped().await?;
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT provider_id, role FROM folders
              WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL AND role IS NOT NULL",
        )
        .bind(self.lease.account.to_string())
        .fetch_all(&mut *tx)
        .await
        .map_err(unavailable)?;
        tx.commit().await.map_err(unavailable)?;
        Ok(rows
            .into_iter()
            .filter_map(|(id, role)| Some((id, FolderRole::parse(&role)?)))
            .collect())
    }

    /// The account's current folder map (live folders).
    pub async fn folder_map(&self, account: &AccountRef) -> Result<FolderMap, StoreError> {
        if !self.covers(account) {
            return Err(StoreError::Fenced);
        }
        let mut tx = self.scoped().await?;
        let rows = sqlx::query(
            "SELECT provider_id, id::text FROM folders WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL",
        )
        .bind(self.lease.account.to_string())
        .fetch_all(&mut *tx)
        .await
        .map_err(unavailable)?;
        let mut map = FolderMap::default();
        for r in rows {
            map.insert(
                r.get(0),
                FolderId::from_uuid(parse_uuid(r.get::<&str, _>(1))?),
            );
        }
        tx.commit().await.map_err(unavailable)?;
        Ok(map)
    }
}

/// The key a Gmail message gets later in the page that takes `old` away: another copy became the canonical one, because
/// another program moved the message into or out of Trash or Spam. Gmail names the message itself (`X-GM-MSGID`), so it
/// stays one row, and what hangs on the row stays too (ADR-0031, P25.04).
fn successor<'c>(old: &ProviderKey, later: &'c [RemoteChange]) -> Option<&'c ProviderKey> {
    let gmail = |key: &ProviderKey| match key {
        ProviderKey::Imap(k) => k.gm_msgid,
        ProviderKey::Jmap(_) => None,
    };
    let id = gmail(old)?;
    later
        .iter()
        .find(|c| gmail(c.key()) == Some(id))
        .filter(|c| matches!(c, RemoteChange::Upsert(_)) && c.key() != old)
        .map(RemoteChange::key)
}

impl SyncStore for PgSyncStore {
    async fn checkpoint(&self, account: &AccountRef) -> Result<Option<Checkpoint>, StoreError> {
        if !self.covers(account) {
            return Err(StoreError::Fenced);
        }
        let mut tx = self.scoped().await?;
        let (checkpoint, _) = self.read_checkpoint(&mut tx, false).await?;
        tx.commit().await.map_err(unavailable)?;
        Ok(checkpoint)
    }

    async fn commit_snapshot_page(
        &self,
        account: &AccountRef,
        expected: Option<&Checkpoint>,
        messages: &[RemoteMessage],
        unreadable: &[FolderId],
        next: &Checkpoint,
        sweep: bool,
    ) -> Result<Applied, StoreError> {
        let generation = i64::try_from(next.generation).map_err(|_| StoreError::Unavailable)?;
        let mut tx = self.open_commit(account, expected).await?;
        // A snapshot page holds the account's existing mail, not mail that just arrived: it is not announced
        // as `message.received` (a newly connected account would otherwise replay its whole history).
        let page = Page {
            folders: self.live_folders(&mut tx).await?,
            unreadable: unreadable.iter().map(FolderId::uuid).collect(),
            generation,
            live: false,
        };
        let mut applied = Applied::default();
        for m in messages {
            self.upsert(&mut tx, &page, m, &mut applied).await?;
        }
        if sweep {
            let rows = sqlx::query(
                "UPDATE messages SET deleted_at = now()
                  WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL AND sync_generation < $2
                    AND NOT EXISTS (SELECT 1 FROM message_locations l
                                     WHERE l.message_id = messages.id AND l.folder_id = ANY($3::text[]::uuid[]))
                 RETURNING id::text, revision, uuidv7()::text, thread_id::text",
            )
            .bind(self.lease.account.to_string())
            .bind(generation)
            .bind(
                page.unreadable
                    .iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>(),
            )
            .fetch_all(&mut *tx)
            .await
            .map_err(unavailable)?;
            self.tombstone(&mut tx, rows, &mut applied).await?;
        }
        self.write_checkpoint(&mut tx, next).await?;
        tx.commit().await.map_err(unavailable)?;
        Ok(applied)
    }

    async fn commit_changes(
        &self,
        account: &AccountRef,
        expected: Option<&Checkpoint>,
        changes: &[RemoteChange],
        unreadable: &[FolderId],
        next: &Checkpoint,
    ) -> Result<Applied, StoreError> {
        let generation = i64::try_from(next.generation).map_err(|_| StoreError::Unavailable)?;
        let mut tx = self.open_commit(account, expected).await?;
        let page = Page {
            folders: self.live_folders(&mut tx).await?,
            unreadable: unreadable.iter().map(FolderId::uuid).collect(),
            generation,
            live: true,
        };
        let mut applied = Applied::default();
        for (i, change) in changes.iter().enumerate() {
            match change {
                RemoteChange::Upsert(m) => {
                    self.upsert(&mut tx, &page, m, &mut applied).await?;
                }
                RemoteChange::Vanished(key) => {
                    let new = successor(key, &changes[i + 1..]);
                    if !self.follow(&mut tx, key, new).await? {
                        self.remove(&mut tx, key, &mut applied).await?;
                    }
                }
            }
        }
        self.write_checkpoint(&mut tx, next).await?;
        tx.commit().await.map_err(unavailable)?;
        Ok(applied)
    }
}

impl BackfillSource for PgSyncStore {
    fn backfill_page(
        &self,
        account: &AccountRef,
        filter: &StageFilter,
        after: Option<&Position>,
        limit: u32,
    ) -> impl Future<Output = Result<Vec<BackfillItem>, StoreError>> + Send {
        let filter = *filter;
        let after = after.cloned();
        async move {
            if !self.covers(account) {
                return Err(StoreError::Fenced);
            }
            let mut tx = self.scoped().await?;
            let rows = sqlx::query(
                "SELECT provider_key, (extract(epoch FROM received_at) * 1000)::bigint FROM messages
                  WHERE mailbox_account_id = $1::uuid AND deleted_at IS NULL
                    AND ($2::bigint IS NULL OR received_at >= to_timestamp(0) + $2 * interval '1 millisecond')
                    AND ($3::bigint IS NULL OR received_at < to_timestamp(0) + $3 * interval '1 millisecond')
                    AND ($4::boolean IS NULL OR ((flags & 2) <> 0) = $4)
                    AND ($5::bigint IS NULL
                         OR (received_at, provider_key COLLATE \"C\")
                            < (to_timestamp(0) + $5 * interval '1 millisecond', $6 COLLATE \"C\"))
                  ORDER BY received_at DESC, provider_key COLLATE \"C\" DESC
                  LIMIT $7",
            )
            .bind(self.lease.account.to_string())
            .bind(filter.since.map(|t| t.0))
            .bind(filter.before.map(|t| t.0))
            .bind(filter.flagged)
            .bind(after.as_ref().map(|p| p.received_at.0))
            .bind(after.as_ref().map(|p| p.key.clone()))
            .bind(i64::from(limit))
            .fetch_all(&mut *tx)
            .await
            .map_err(unavailable)?;
            tx.commit().await.map_err(unavailable)?;
            let mut out = Vec::with_capacity(rows.len());
            for r in rows {
                let text: String = r.get(0);
                let key = parse_key(self.lease.account, &text).ok_or(StoreError::Unavailable)?;
                out.push(BackfillItem {
                    key,
                    position: Position {
                        received_at: Timestamp(r.get(1)),
                        key: text,
                    },
                });
            }
            Ok(out)
        }
    }

    fn backfill_count(
        &self,
        account: &AccountRef,
        filter: &StageFilter,
    ) -> impl Future<Output = Result<u64, StoreError>> + Send {
        let filter = *filter;
        async move {
            if !self.covers(account) {
                return Err(StoreError::Fenced);
            }
            let mut tx = self.scoped().await?;
            let n = crate::backfill_job::stage_count(&mut tx, self.lease.account, &filter)
                .await
                .map_err(unavailable)?;
            tx.commit().await.map_err(unavailable)?;
            Ok(n)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_encoding_round_trips_and_refuses_garbage() {
        let cursor = OpaqueCursor::new("state:42/ğ").expect("cursor");
        for c in [
            Checkpoint::start(),
            Checkpoint {
                generation: 7,
                stage: Stage::Snapshot {
                    next_page: Some(cursor.clone()),
                    rows: 150,
                },
            },
            Checkpoint {
                generation: 2,
                stage: Stage::Replay {
                    cursor: cursor.clone(),
                },
            },
            Checkpoint {
                generation: u64::MAX,
                stage: Stage::Live { cursor },
            },
        ] {
            assert_eq!(decode(&encode(&c)), Some(c));
        }
        let good = encode(&Checkpoint::start());
        assert_eq!(decode(&[]), None);
        assert_eq!(decode(&good[..18]), None);
        let mut v2 = good.clone();
        v2[0] = 2;
        assert_eq!(decode(&v2), None);
        let mut trailing = good.clone();
        trailing.push(0);
        assert_eq!(decode(&trailing), None);
        let mut replay_without_cursor = good;
        replay_without_cursor[9] = 1;
        assert_eq!(decode(&replay_without_cursor), None);
    }

    #[test]
    fn flag_bits_match_the_schema() {
        let f = MessageFlags {
            seen: true,
            flagged: false,
            answered: true,
            draft: false,
        };
        assert_eq!(flag_bits(f), 5);
        assert_eq!(flag_bits(MessageFlags::default()), 0);
    }
}
