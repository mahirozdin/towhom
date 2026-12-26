// SPDX-License-Identifier: AGPL-3.0-only
//! The per-account change feed (P5.11; blueprint §8.3, ADR-0006, I-06, I-09).
//!
//! * **Append** ([`append`]) runs on the caller's connection, inside the caller's tenant transaction — the same
//!   transaction that commits the metadata change and the provider cursor advance (ADR-0007 atomic commit). It
//!   locks the account's `change_feed_heads` row, hands out the next `change_seq` and keeps the lock until the
//!   transaction ends, so sequence numbers become visible in commit order: once a reader has seen seq N, no row
//!   below N appears later. A rolled-back append leaves nothing (its head update rolls back too). Clients still
//!   never assume +1: pruning and future writers may leave gaps (ADR-0006).
//! * **Event dedupe**: an event ID is stored once. Appending an event ID that already exists changes nothing and
//!   returns [`Appended::Duplicate`] (with its sequence number when the row is visible to the caller), so a worker
//!   that replays a batch after a crash never creates a second change.
//! * **Content-free** (I-06): a change carries IDs, a kind code, the entity revision and a [`SafePayload`] whose
//!   keys are codes and whose values are IDs, counts, flags or static codes ([`domain::log::Value`]) — there is no
//!   way to put a body, subject, address or any free text in it.
//! * **Read** ([`changes_after`]) returns one page after a sequence number, bounded by the head that was current
//!   when the page was read. A position below the pruned floor (tombstone retention) or beyond the head (a cursor
//!   from another database lineage, e.g. after a restore) is [`ChangeError::ResetRequired`]: the client takes a
//!   fresh snapshot.
//! * **Live wake-up**: each append notifies [`NOTIFY_CHANNEL`] with `<organization>:<account>:<seq>` (IDs only).
//!   PostgreSQL delivers it on commit and drops it on rollback; `events::live` turns it into `WS /v1/live`
//!   invalidations.
//! * **Watched** ([`watch`], [`watched`], P21.17): the head row also says until when somebody has the app open on the
//!   account. API processes with a live subscription move it ahead, the sync worker reads it.
//!
//! Signed, tenant-bound cursors are built over these sequence numbers by `events::cursor`; this module never sees
//! a cursor string. Row-level security keeps every head and change inside its organization (I-09).

use std::fmt;
use std::time::Duration;

use domain::id::{MailboxAccountId, OrganizationId, Uuid};
use domain::log::{Value, is_code};
use sqlx::Row;
use sqlx::postgres::PgConnection;

/// `LISTEN` channel of committed appends; payload `<organization uuid>:<account uuid>:<seq>`.
pub const NOTIFY_CHANNEL: &str = "towhom_change_feed";
/// Largest page [`changes_after`] returns.
pub const MAX_PAGE: u32 = 1_000;
/// Most entries a [`SafePayload`] may hold.
pub const MAX_PAYLOAD_ENTRIES: usize = 16;

/// A change-feed error. Carries codes only.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChangeError {
    /// A kind or payload key outside `[a-z0-9_.-]{1,64}`, a non-positive revision, bad page bounds.
    Invalid,
    /// No privilege or a row-level-security refusal (organization mismatch).
    PermissionDenied,
    /// The mailbox account is not one of the caller's organization (or does not exist).
    UnknownAccount,
    /// The position is below the pruned floor or beyond the head: take a fresh snapshot.
    ResetRequired,
    /// The operating system's random source failed.
    Randomness,
    /// Any other database failure, with its SQLSTATE when there is one.
    Database(Option<String>),
}

impl ChangeError {
    /// Stable machine code for logs and API errors.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid => "change_invalid",
            Self::PermissionDenied => "permission_denied",
            Self::UnknownAccount => "unknown_account",
            Self::ResetRequired => "reset_required",
            Self::Randomness => "randomness",
            Self::Database(_) => "database",
        }
    }
}

impl fmt::Display for ChangeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database(Some(state)) => write!(f, "database error {state}"),
            other => f.write_str(other.code()),
        }
    }
}

impl std::error::Error for ChangeError {}

impl From<sqlx::Error> for ChangeError {
    fn from(e: sqlx::Error) -> Self {
        match &e {
            sqlx::Error::Database(db) => match db.code().as_deref() {
                Some("42501") => Self::PermissionDenied,
                Some("23503") => Self::UnknownAccount,
                Some("22023") | Some("23514") => Self::Invalid,
                code => Self::Database(code.map(str::to_owned)),
            },
            _ => Self::Database(None),
        }
    }
}

/// Most IDs one repeatable payload entry ([`SafePayload::with_ids`]) may hold.
pub const MAX_PAYLOAD_IDS: usize = 256;

/// The allowlisted, content-free payload of a change: code keys, typed values (I-06). A key holds one value, or a
/// list of IDs ([`SafePayload::with_ids`], a repeatable field such as a message's `folder_id` set).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SafePayload(Vec<(&'static str, Value)>, Vec<(&'static str, Vec<Uuid>)>);

impl SafePayload {
    /// An empty payload.
    pub fn new() -> Self {
        SafePayload(Vec::new(), Vec::new())
    }

    /// Adds `key` (a code) with `value`; a later entry with the same key replaces the earlier.
    pub fn with(mut self, key: &'static str, value: impl Into<Value>) -> Self {
        let value = value.into();
        self.0.retain(|(k, _)| *k != key);
        self.1.retain(|(k, _)| *k != key);
        self.0.push((key, value));
        self
    }

    /// Adds `key` (a code) with a list of IDs, stored as a JSON array; a later entry with the same key replaces the
    /// earlier. The API hands each ID out as one repeated field.
    pub fn with_ids(mut self, key: &'static str, ids: impl IntoIterator<Item = Uuid>) -> Self {
        self.0.retain(|(k, _)| *k != key);
        self.1.retain(|(k, _)| *k != key);
        self.1.push((key, ids.into_iter().collect()));
        self
    }

    /// Single-value entries in insertion order.
    pub fn entries(&self) -> &[(&'static str, Value)] {
        &self.0
    }

    /// ID-list entries in insertion order.
    pub fn id_lists(&self) -> &[(&'static str, Vec<Uuid>)] {
        &self.1
    }

    /// The JSON object stored in `change_log.safe_payload`, or `Invalid` when a key or code value is not a code.
    pub fn to_json(&self) -> Result<String, ChangeError> {
        if self.0.len() + self.1.len() > MAX_PAYLOAD_ENTRIES {
            return Err(ChangeError::Invalid);
        }
        let mut out = String::from("{");
        for (i, (k, ids)) in self.1.iter().enumerate() {
            if !is_code(k) || ids.len() > MAX_PAYLOAD_IDS {
                return Err(ChangeError::Invalid);
            }
            if i > 0 {
                out.push(',');
            }
            out.push('"');
            out.push_str(k);
            out.push_str("\":[");
            for (j, id) in ids.iter().enumerate() {
                if j > 0 {
                    out.push(',');
                }
                out.push_str(&format!("\"{id}\""));
            }
            out.push(']');
        }
        for (i, (k, v)) in self.0.iter().enumerate() {
            if !is_code(k) {
                return Err(ChangeError::Invalid);
            }
            if i > 0 || !self.1.is_empty() {
                out.push(',');
            }
            out.push('"');
            out.push_str(k);
            out.push_str("\":");
            match v {
                Value::Id(id) => out.push_str(&format!("\"{id}\"")),
                Value::Count(n) => out.push_str(&n.to_string()),
                Value::Flag(b) => out.push_str(if *b { "true" } else { "false" }),
                Value::Code(c) if is_code(c) => out.push_str(&format!("\"{c}\"")),
                Value::Code(_) => return Err(ChangeError::Invalid),
            }
        }
        out.push('}');
        Ok(out)
    }
}

/// A change to append.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewChange {
    /// Organization (must equal the transaction's tenant; RLS refuses anything else).
    pub organization: OrganizationId,
    /// Mailbox account whose feed gets the change.
    pub account: MailboxAccountId,
    /// Stable event ID (dedupe key); the same event appended twice is stored once.
    pub event_id: Uuid,
    /// Kind code (`message.created`, `message.flags`, `folder.deleted`, …).
    pub kind: &'static str,
    /// The changed entity.
    pub entity_id: Uuid,
    /// The entity's revision after the change (`> 0`).
    pub entity_revision: i64,
    /// Allowlisted extra fields.
    pub payload: SafePayload,
}

/// Result of [`append`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Appended {
    /// Stored with this sequence number.
    New {
        /// The change's `change_seq`.
        seq: i64,
    },
    /// The event ID already exists; nothing changed. `seq` is its position when the row is visible to the caller.
    Duplicate {
        /// Sequence number of the existing change, if visible.
        seq: Option<i64>,
    },
}

/// One stored change, as a client receives it (IDs, codes, revision, safe payload; never content).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change {
    /// Position in the account's feed.
    pub seq: i64,
    /// Stable event ID (clients ignore duplicates).
    pub event_id: Uuid,
    /// Kind code.
    pub kind: String,
    /// The changed entity.
    pub entity_id: Uuid,
    /// The entity's revision after the change.
    pub entity_revision: i64,
    /// The safe payload as a JSON object.
    pub payload_json: String,
}

/// One page of [`changes_after`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChangePage {
    /// Changes in ascending `seq`.
    pub changes: Vec<Change>,
    /// Position to continue from: the last returned `seq`, or the requested position for an empty page.
    pub next_seq: i64,
    /// More changes exist after `next_seq` (up to the head read with this page).
    pub has_more: bool,
}

/// The feed position of an account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FeedHead {
    /// Last `change_seq` handed out (0 = no change yet).
    pub last_seq: i64,
    /// Changes up to and including this position were pruned.
    pub floor_seq: i64,
}

fn parse_uuid(s: &str) -> Result<Uuid, ChangeError> {
    s.parse().map_err(|_| ChangeError::Database(None))
}

/// Appends `change` on `conn`, which must be inside the caller's tenant transaction.
pub async fn append(conn: &mut PgConnection, change: &NewChange) -> Result<Appended, ChangeError> {
    if !is_code(change.kind) || change.entity_revision < 1 {
        return Err(ChangeError::Invalid);
    }
    let payload = change.payload.to_json()?;
    let account = change.account.to_string();
    // Create the head on first use. The composite foreign key refuses an account of another organization (even
    // one RLS hides), and the policy refuses an organization other than the transaction's.
    sqlx::query(
        "INSERT INTO change_feed_heads (organization_id, mailbox_account_id) VALUES ($1::uuid, $2::uuid)
         ON CONFLICT (mailbox_account_id) DO NOTHING",
    )
    .bind(change.organization.to_string())
    .bind(&account)
    .execute(&mut *conn)
    .await?;
    // The row lock serializes appends of one account until commit: commit order = sequence order.
    let last: Option<i64> = sqlx::query_scalar(
        "SELECT last_seq FROM change_feed_heads WHERE mailbox_account_id = $1::uuid FOR UPDATE",
    )
    .bind(&account)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(last) = last else {
        return Err(ChangeError::UnknownAccount);
    };
    let existing: Option<i64> =
        sqlx::query_scalar("SELECT seq FROM change_log WHERE event_id = $1::uuid")
            .bind(change.event_id.to_string())
            .fetch_optional(&mut *conn)
            .await?;
    if let Some(seq) = existing {
        return Ok(Appended::Duplicate { seq: Some(seq) });
    }
    let seq = last + 1;
    let id = new_id()?;
    let inserted = sqlx::query(
        "INSERT INTO change_log (id, organization_id, mailbox_account_id, seq, event_id, kind, entity_id,
                                 entity_revision, safe_payload)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6, $7::uuid, $8, $9::jsonb)
         ON CONFLICT (event_id) DO NOTHING",
    )
    .bind(id.to_string())
    .bind(change.organization.to_string())
    .bind(&account)
    .bind(seq)
    .bind(change.event_id.to_string())
    .bind(change.kind)
    .bind(change.entity_id.to_string())
    .bind(change.entity_revision)
    .bind(payload)
    .execute(&mut *conn)
    .await?;
    if inserted.rows_affected() == 0 {
        // The event ID exists in a row this caller cannot see.
        return Ok(Appended::Duplicate { seq: None });
    }
    sqlx::query("UPDATE change_feed_heads SET last_seq = $2 WHERE mailbox_account_id = $1::uuid")
        .bind(&account)
        .bind(seq)
        .execute(&mut *conn)
        .await?;
    sqlx::query("SELECT pg_notify($1, $2)")
        .bind(NOTIFY_CHANNEL)
        .bind(format!("{}:{account}:{seq}", change.organization))
        .execute(&mut *conn)
        .await?;
    Ok(Appended::New { seq })
}

/// The head of `account` as visible in the caller's tenant transaction on `conn`. An account of the caller's
/// organization without any change yet has head `(0, 0)`; any other account is `UnknownAccount`.
pub async fn head(
    conn: &mut PgConnection,
    account: MailboxAccountId,
) -> Result<FeedHead, ChangeError> {
    let row = sqlx::query(
        "SELECT h.last_seq, h.floor_seq, a.id IS NOT NULL
           FROM (SELECT 1) one
           LEFT JOIN mailbox_accounts a ON a.id = $1::uuid
           LEFT JOIN change_feed_heads h ON h.mailbox_account_id = $1::uuid",
    )
    .bind(account.to_string())
    .fetch_one(&mut *conn)
    .await?;
    let visible: bool = row.get(2);
    if !visible {
        return Err(ChangeError::UnknownAccount);
    }
    Ok(FeedHead {
        last_seq: row.get::<Option<i64>, _>(0).unwrap_or(0),
        floor_seq: row.get::<Option<i64>, _>(1).unwrap_or(0),
    })
}

/// Says that somebody has the app open on `account` for `lifetime` from now (P21.17), in the caller's tenant
/// transaction. It never shortens what another API process said.
pub async fn watch(
    conn: &mut PgConnection,
    organization: OrganizationId,
    account: MailboxAccountId,
    lifetime: Duration,
) -> Result<(), ChangeError> {
    sqlx::query(
        "INSERT INTO change_feed_heads (organization_id, mailbox_account_id, watched_until)
         VALUES ($1::uuid, $2::uuid, now() + make_interval(secs => $3))
         ON CONFLICT (mailbox_account_id) DO UPDATE
            SET watched_until = GREATEST(change_feed_heads.watched_until, EXCLUDED.watched_until)",
    )
    .bind(organization.to_string())
    .bind(account.to_string())
    .bind(lifetime.as_secs_f64())
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Whether somebody has the app open on `account` ([`watch`]), by the database's clock.
pub async fn watched(
    conn: &mut PgConnection,
    account: MailboxAccountId,
) -> Result<bool, ChangeError> {
    let watched: Option<bool> = sqlx::query_scalar(
        "SELECT coalesce(watched_until > now(), false) FROM change_feed_heads
          WHERE mailbox_account_id = $1::uuid",
    )
    .bind(account.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    Ok(watched.unwrap_or(false))
}

/// Up to `limit` changes of `account` after position `after_seq`, in the caller's tenant transaction on `conn`.
pub async fn changes_after(
    conn: &mut PgConnection,
    account: MailboxAccountId,
    after_seq: i64,
    limit: u32,
) -> Result<ChangePage, ChangeError> {
    if !(1..=MAX_PAGE).contains(&limit) || after_seq < 0 {
        return Err(ChangeError::Invalid);
    }
    let head = head(conn, account).await?;
    if after_seq < head.floor_seq || after_seq > head.last_seq {
        return Err(ChangeError::ResetRequired);
    }
    let rows = sqlx::query(
        "SELECT seq, event_id::text, kind, entity_id::text, entity_revision, safe_payload::text
           FROM change_log
          WHERE mailbox_account_id = $1::uuid AND seq > $2 AND seq <= $3
          ORDER BY seq
          LIMIT $4",
    )
    .bind(account.to_string())
    .bind(after_seq)
    .bind(head.last_seq)
    .bind(i64::from(limit) + 1)
    .fetch_all(&mut *conn)
    .await?;
    let has_more = rows.len() > limit as usize;
    let mut changes = Vec::with_capacity(rows.len().min(limit as usize));
    for r in rows.into_iter().take(limit as usize) {
        changes.push(Change {
            seq: r.get(0),
            event_id: parse_uuid(r.get::<&str, _>(1))?,
            kind: r.get(2),
            entity_id: parse_uuid(r.get::<&str, _>(3))?,
            entity_revision: r.get(4),
            payload_json: r.get(5),
        });
    }
    let next_seq = changes.last().map_or(after_seq, |c| c.seq);
    Ok(ChangePage {
        changes,
        next_seq,
        has_more,
    })
}

/// Prunes the changes of `account` up to and including `through_seq` (tombstone retention) in the caller's tenant
/// transaction on `conn`, and raises the floor. Returns the number of removed changes. The head never moves back.
pub async fn prune_through(
    conn: &mut PgConnection,
    account: MailboxAccountId,
    through_seq: i64,
) -> Result<u64, ChangeError> {
    let floor: Option<i64> = sqlx::query_scalar(
        "UPDATE change_feed_heads SET floor_seq = greatest(floor_seq, least($2, last_seq))
          WHERE mailbox_account_id = $1::uuid
         RETURNING floor_seq",
    )
    .bind(account.to_string())
    .bind(through_seq)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(floor) = floor else {
        return Err(ChangeError::UnknownAccount);
    };
    let done =
        sqlx::query("DELETE FROM change_log WHERE mailbox_account_id = $1::uuid AND seq <= $2")
            .bind(account.to_string())
            .bind(floor)
            .execute(&mut *conn)
            .await?;
    Ok(done.rows_affected())
}

fn new_id() -> Result<Uuid, ChangeError> {
    let mut rand = [0u8; 16];
    getrandom::fill(&mut rand).map_err(|_| ChangeError::Randomness)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(Uuid::v7(now, u128::from_be_bytes(rand)))
}
