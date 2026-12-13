// SPDX-License-Identifier: AGPL-3.0-only
//! Snooze, follow-up, working hours and the scheduled-send list (P12.04, UX-09; blueprint §3, §8.5; I-06, I-07,
//! I-09, I-11).
//!
//! * **Reminders** ([`Service::create_reminder`], [`Service::cancel_reminder`], [`Service::list_reminders`]): a snooze
//!   is the caller's virtual `snoozed_until` on a message or a thread (`snoozes`), a follow-up waits for a reply to a
//!   message (`followups`). Both are the caller's own view state: any live grant on the account is enough, and
//!   nothing reaches the provider — no folder, label or flag (I-07). A new reminder of the same kind and target
//!   replaces the caller's live one. The `Idempotency-Key` is unique per member: the reminder ID is derived from the
//!   organization, the user and the key, so a retry answers the same row (same payload) or `409 conflict`.
//! * **Follow-up replies** ([`ReplyState`]): `replied` when a later message of the account names the followed
//!   message's `Message-ID` in `In-Reply-To` / `References` (the keyed thread-key hashes, P8.08) and is not in a
//!   Sent folder; `uncertain` when only the thread holds such a later message (the thread may be a subject-fallback
//!   match); else `none`. The due pass closes a `replied` follow-up (`done`); `uncertain` stays visible as uncertain.
//! * **Due pass** ([`fire_due`], [`Service::fire_due_reminders`]): the system call the worker makes per held account.
//!   Pending reminders whose time came become `due` (a snoozed item is back in the views: clients compute that from
//!   `due_at` too, also offline). Due reminders not yet notified are pushed as one opaque wake-up per user — kind
//!   `mail`, so a lock screen learns nothing about reminders, and the client reconciles — only **inside the user's
//!   working hours**; outside them they wait for the next pass inside them. `notified_at` is set in the claiming
//!   update, so a reminder pushes at most once. Without any configured push gateway nothing is claimed (deferred).
//! * **Working hours** ([`Service::working_hours`], [`Service::set_working_hours`]): IANA time zone, ISO weekdays and
//!   a `[start, end)` minute window, one row per member; they affect only notification and send timing (blueprint
//!   §3). Local time comes from PostgreSQL's time zone database, so the server needs no time zone crate.
//! * **Scheduled sends** ([`Service::list_scheduled_sends`]): sends with a chosen time that have not started
//!   submitting (`scheduled`, paused `provider_draft`, `retry_wait`) plus recently cancelled ones with their reason,
//!   on the accounts the caller can read; `can_cancel` needs a send grant.
//!
//! Responses carry IDs, states, times and flags only — never a subject, address or body (I-06).

use std::collections::HashMap;

use domain::command::SendState;
use domain::id::{
    MailboxAccountId, MembershipId, MessageId, OperationId, OrganizationId, ThreadId, UserId, Uuid,
};
use events::push::{
    AttemptOutcome, Delivery, EventId, PushChannel, PushKind, Subscription, WakeUp,
};
use provider_sync::send::parse_send_state;
use sha2::{Digest, Sha256};
use sqlx::postgres::{PgConnection, PgPool};
use sqlx::{AssertSqlSafe, Row};
use storage::field::FieldKeyring;
use tenancy::authz::{Authorized, Permission};

pub use events::push::PushGateways;

use crate::drafts::SEND_SCOPES;
use crate::{Caller, READ_SCOPES, Service, ServiceError, has_grant, now_ms};

/// Furthest a reminder may be set ahead (5 years, ms).
pub const MAX_AHEAD_MS: i64 = 5 * 366 * 24 * 3_600_000;
/// Reminders handled per table and pass at most.
pub const PASS_LIMIT: i64 = 200;
/// How long a cancelled scheduled send stays in the list (ms).
pub const CANCELLED_VISIBLE_MS: i64 = 7 * 24 * 3_600_000;

/// What a reminder is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReminderKind {
    /// Virtual `snoozed_until` on a message or thread.
    Snooze,
    /// Waiting for a reply to a message.
    Followup,
}

impl ReminderKind {
    /// Contract value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Snooze => "snooze",
            Self::Followup => "followup",
        }
    }

    fn table(self) -> &'static str {
        match self {
            Self::Snooze => "snoozes",
            Self::Followup => "followups",
        }
    }
}

/// What a reminder points at (exactly one).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReminderTarget {
    /// One message.
    Message(MessageId),
    /// One thread (snooze only).
    Thread(ThreadId),
}

/// Lifecycle (`snoozes.state` / `followups.state`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReminderState {
    /// Before `due_at`.
    Pending,
    /// `due_at` passed.
    Due,
    /// A follow-up whose reply arrived.
    Done,
    /// Cancelled by the user (or replaced by a newer reminder of the same target).
    Cancelled,
}

impl ReminderState {
    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "pending" => Self::Pending,
            "due" => Self::Due,
            "done" => Self::Done,
            "cancelled" => Self::Cancelled,
            _ => return None,
        })
    }

    /// Contract value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Due => "due",
            Self::Done => "done",
            Self::Cancelled => "cancelled",
        }
    }
}

/// Whether a follow-up's reply was seen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReplyState {
    /// No later message from someone else.
    None,
    /// A later message names the followed one in `In-Reply-To` / `References` and is not in Sent.
    Replied,
    /// Only the thread holds a later message (possibly a subject-fallback match).
    Uncertain,
}

impl ReplyState {
    /// Contract value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Replied => "replied",
            Self::Uncertain => "uncertain",
        }
    }
}

/// A reminder as returned to its owner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReminderView {
    /// Row ID.
    pub id: Uuid,
    /// Snooze or follow-up.
    pub kind: ReminderKind,
    /// The account of the target.
    pub account: MailboxAccountId,
    /// The target.
    pub target: ReminderTarget,
    /// When it falls (fell) due, Unix ms.
    pub due_at_ms: i64,
    /// Lifecycle.
    pub state: ReminderState,
    /// Follow-ups only.
    pub reply: Option<ReplyState>,
    /// A push wake-up was attempted.
    pub notified: bool,
    /// Row revision.
    pub revision: i64,
}

/// A reminder to create.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NewReminder {
    /// Snooze or follow-up.
    pub kind: ReminderKind,
    /// The account of the target.
    pub account: MailboxAccountId,
    /// The target (a follow-up names a message).
    pub target: ReminderTarget,
    /// When it falls due, Unix ms (in the future).
    pub due_at_ms: i64,
}

/// The caller's working hours.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkingHoursView {
    /// Off = no row.
    pub enabled: bool,
    /// IANA time zone (while enabled).
    pub time_zone: Option<String>,
    /// ISO weekdays inside working hours, ascending (empty while off).
    pub days: Vec<u8>,
    /// Minutes after local midnight (while enabled).
    pub start_minute: Option<u16>,
    /// Exclusive end, minutes after local midnight (while enabled).
    pub end_minute: Option<u16>,
    /// Whether now is inside them (true while off).
    pub inside_now: bool,
    /// Row revision; 0 when never set.
    pub revision: i64,
}

/// A change of the caller's working hours.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkingHoursChange {
    /// `false` switches them off (the other fields are ignored).
    pub enabled: bool,
    /// IANA time zone the server knows.
    pub time_zone: Option<String>,
    /// ISO weekdays (1 = Monday … 7 = Sunday), at least one.
    pub days: Vec<i64>,
    /// 0–1439.
    pub start_minute: Option<i64>,
    /// 1–1440, after `start_minute`.
    pub end_minute: Option<i64>,
}

/// One scheduled send as listed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScheduledSendView {
    /// The send operation (cancel with `cancelOperation`).
    pub operation: OperationId,
    /// Its account.
    pub account: MailboxAccountId,
    /// The provider draft it holds.
    pub draft: Uuid,
    /// The chosen time, Unix ms.
    pub send_at_ms: i64,
    /// §8.5 state.
    pub state: SendState,
    /// Pause, retry or cancel reason.
    pub result_code: Option<String>,
    /// The caller holds a send grant and the send has not started submitting.
    pub can_cancel: bool,
}

/// What one due pass did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReminderPass {
    /// Reminders that became due.
    pub due: u32,
    /// Follow-ups closed because their reply arrived.
    pub closed: u32,
    /// Due reminders claimed for a push (inside working hours).
    pub notified: u32,
    /// Due reminders waiting (outside working hours, or no push gateway configured).
    pub deferred: u32,
    /// Users who got a wake-up, with the device outcomes.
    pub wakeups: Vec<(UserId, Vec<AttemptOutcome>)>,
}

/// Dynamic SQL here only splices a table name from [`ReminderKind::table`] or a fixed list: never input.
fn safe(sql: String) -> AssertSqlSafe<String> {
    AssertSqlSafe(sql)
}

fn unreadable() -> ServiceError {
    ServiceError::Internal("unreadable_reminder")
}

fn parse<T: std::str::FromStr>(s: &str) -> Result<T, ServiceError> {
    s.parse().map_err(|_| unreadable())
}

/// The reminder ID a member's `Idempotency-Key` names (from SHA-256 of organization, user and key).
fn reminder_id(
    organization: OrganizationId,
    user: UserId,
    key: &str,
) -> Result<Uuid, ServiceError> {
    let mut h = Sha256::new();
    h.update(b"towhom-reminder\0");
    h.update(organization.to_string().as_bytes());
    h.update(b"\0");
    h.update(user.to_string().as_bytes());
    h.update(b"\0");
    h.update(key.as_bytes());
    let digest = h.finalize();
    let mut ms = [0u8; 8];
    ms[2..].copy_from_slice(&digest[..6]);
    let mut rand = [0u8; 16];
    rand.copy_from_slice(&digest[16..32]);
    // A UUIDv7 shape (IDs here are v7) whose 122 free bits all come from the digest.
    Ok(Uuid::v7(u64::from_be_bytes(ms), u128::from_be_bytes(rand)))
}

const REMINDER_COLUMNS: &str =
    "id::text, mailbox_account_id::text, message_id::text, thread_id::text,
        (extract(epoch FROM due_at) * 1000)::int8, state, notified_at IS NOT NULL, revision";

/// A stored reminder row without the reply state.
fn row_view(kind: ReminderKind, row: &sqlx::postgres::PgRow) -> Result<ReminderView, ServiceError> {
    let target = match (
        row.get::<Option<String>, _>(2),
        row.get::<Option<String>, _>(3),
    ) {
        (Some(m), None) => ReminderTarget::Message(parse(&m)?),
        (None, Some(t)) => ReminderTarget::Thread(parse(&t)?),
        _ => return Err(unreadable()),
    };
    Ok(ReminderView {
        id: parse(&row.get::<String, _>(0))?,
        kind,
        account: parse(&row.get::<String, _>(1))?,
        target,
        due_at_ms: row.get(4),
        state: ReminderState::parse(row.get(5)).ok_or_else(unreadable)?,
        reply: None,
        notified: row.get(6),
        revision: row.get(7),
    })
}

/// Reads reminder `id` of `user` from either table.
async fn load(
    conn: &mut PgConnection,
    user: UserId,
    id: Uuid,
) -> Result<Option<ReminderView>, ServiceError> {
    for kind in [ReminderKind::Snooze, ReminderKind::Followup] {
        let sql = format!(
            "SELECT {REMINDER_COLUMNS} FROM {} WHERE id = $1::uuid AND user_id = $2::uuid",
            kind.table()
        );
        if let Some(row) = sqlx::query(safe(sql))
            .bind(id.to_string())
            .bind(user.to_string())
            .fetch_optional(&mut *conn)
            .await?
        {
            return Ok(Some(row_view(kind, &row)?));
        }
    }
    Ok(None)
}

/// The reply state of a follow-up on `message` (see the module docs).
pub async fn reply_state(
    conn: &mut PgConnection,
    message: MessageId,
) -> Result<ReplyState, ServiceError> {
    let row = sqlx::query(
        "WITH f AS (
             SELECT id, mailbox_account_id, thread_id, received_at FROM messages WHERE id = $1::uuid
         ), later AS (
             SELECT m.id FROM messages m, f
              WHERE m.mailbox_account_id = f.mailbox_account_id AND m.id <> f.id AND m.deleted_at IS NULL
                AND m.received_at > f.received_at
                AND NOT EXISTS (SELECT 1 FROM message_locations l JOIN folders fo ON fo.id = l.folder_id
                                 WHERE l.message_id = m.id AND fo.role = 'sent')
         )
         SELECT
             EXISTS (SELECT 1 FROM message_thread_keys own
                       JOIN message_thread_keys r ON r.mailbox_account_id = own.mailbox_account_id
                                                AND r.key_hash = own.key_hash AND r.key_version = own.key_version
                                                AND r.kind = 'ref'
                      WHERE own.message_id = $1::uuid AND own.kind = 'id'
                        AND r.message_id IN (SELECT id FROM later)),
             EXISTS (SELECT 1 FROM messages m, f
                      WHERE m.id IN (SELECT id FROM later) AND m.thread_id = f.thread_id)",
    )
    .bind(message.to_string())
    .fetch_one(&mut *conn)
    .await?;
    Ok(match (row.get::<bool, _>(0), row.get::<bool, _>(1)) {
        (true, _) => ReplyState::Replied,
        (false, true) => ReplyState::Uncertain,
        (false, false) => ReplyState::None,
    })
}

/// Adds the reply state to a follow-up view.
async fn with_reply(
    conn: &mut PgConnection,
    mut v: ReminderView,
) -> Result<ReminderView, ServiceError> {
    if let (ReminderKind::Followup, ReminderTarget::Message(m)) = (v.kind, v.target) {
        v.reply = Some(reply_state(conn, m).await?);
    }
    Ok(v)
}

/// Whether `user` is inside their working hours at `now_ms` (true without a row).
async fn inside_hours(
    conn: &mut PgConnection,
    user: UserId,
    now_ms: i64,
) -> Result<bool, ServiceError> {
    let inside: Option<bool> = sqlx::query_scalar(
        "SELECT ((w.days >> (extract(isodow FROM l.t)::int - 1)) & 1) = 1
                AND (extract(hour FROM l.t)::int * 60 + extract(minute FROM l.t)::int)
                    BETWEEN w.start_minute AND w.end_minute - 1
           FROM working_hours w,
                LATERAL (SELECT to_timestamp($2::float8 / 1000) AT TIME ZONE w.time_zone AS t) l
          WHERE w.user_id = $1::uuid",
    )
    .bind(user.to_string())
    .bind(now_ms as f64)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(inside.unwrap_or(true))
}

/// The accounts `membership` holds a live grant on with one of `scopes`, by account (cached per call).
struct Grants<'a> {
    membership: MembershipId,
    scopes: &'a [&'a str],
    cache: HashMap<MailboxAccountId, bool>,
}

impl<'a> Grants<'a> {
    fn new(membership: MembershipId, scopes: &'a [&'a str]) -> Self {
        Self {
            membership,
            scopes,
            cache: HashMap::new(),
        }
    }

    async fn has(
        &mut self,
        conn: &mut PgConnection,
        account: MailboxAccountId,
    ) -> Result<bool, ServiceError> {
        if let Some(v) = self.cache.get(&account) {
            return Ok(*v);
        }
        let v = has_grant(conn, account, self.membership, self.scopes).await?;
        self.cache.insert(account, v);
        Ok(v)
    }
}

/// 404 unless the member holds at least one live grant (a list for a member who can read nothing is not served).
async fn any_grant(conn: &mut PgConnection, membership: MembershipId) -> Result<(), ServiceError> {
    let scopes: Vec<String> = READ_SCOPES.iter().map(|s| (*s).to_owned()).collect();
    let some: bool = sqlx::query_scalar(concat!(
        "SELECT EXISTS (
             SELECT 1 FROM mailbox_grants g
              WHERE g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())
                AND g.scope = ANY($2)
                AND ((g.grantee_type = 'member' AND g.grantee_membership_id = $1::uuid)
                  OR (g.grantee_type = 'team' AND EXISTS (
                          SELECT 1 FROM team_members tm
                           WHERE tm.team_id = g.grantee_team_id AND tm.membership_id = $1::uuid)))",
        crate::agents::agent_account_filter!(),
        ")"
    ))
    .bind(membership.to_string())
    .bind(scopes)
    .fetch_one(&mut *conn)
    .await?;
    if some {
        Ok(())
    } else {
        Err(ServiceError::NotFound)
    }
}

async fn read_hours(
    conn: &mut PgConnection,
    user: UserId,
    now_ms: i64,
) -> Result<WorkingHoursView, ServiceError> {
    let row = sqlx::query(
        "SELECT time_zone, days, start_minute, end_minute, revision FROM working_hours WHERE user_id = $1::uuid",
    )
    .bind(user.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    let inside_now = inside_hours(conn, user, now_ms).await?;
    let Some(row) = row else {
        return Ok(WorkingHoursView {
            enabled: false,
            time_zone: None,
            days: Vec::new(),
            start_minute: None,
            end_minute: None,
            inside_now,
            revision: 0,
        });
    };
    let mask: i16 = row.get(1);
    let start: i16 = row.get(2);
    let end: i16 = row.get(3);
    Ok(WorkingHoursView {
        enabled: true,
        time_zone: Some(row.get(0)),
        days: (1u8..=7).filter(|d| (mask >> (d - 1)) & 1 == 1).collect(),
        start_minute: Some(u16::try_from(start).map_err(|_| unreadable())?),
        end_minute: Some(u16::try_from(end).map_err(|_| unreadable())?),
        inside_now,
        revision: row.get(4),
    })
}

impl Service {
    /// `POST /v1/reminders` with `Idempotency-Key: key`.
    pub async fn create_reminder(
        &self,
        caller: &Caller,
        key: &str,
        new: &NewReminder,
    ) -> Result<ReminderView, ServiceError> {
        crate::actions::validate_key(key)?;
        let now = now_ms();
        if new.due_at_ms <= now || new.due_at_ms > now + MAX_AHEAD_MS {
            return Err(ServiceError::BadRequest(
                "due_at must be in the future and at most 5 years ahead",
            ));
        }
        if new.kind == ReminderKind::Followup && matches!(new.target, ReminderTarget::Thread(_)) {
            return Err(ServiceError::BadRequest("a follow-up names a message"));
        }
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        crate::require_read(&mut auth, new.account).await?;
        self.charge(&auth, Some(new.account))?;
        let id = reminder_id(auth.context.organization, auth.context.user, key)?;
        if let Some(existing) = load(&mut auth.tx, auth.context.user, id).await? {
            let same = existing.kind == new.kind
                && existing.account == new.account
                && existing.target == new.target
                && existing.due_at_ms == new.due_at_ms;
            if !same {
                return Err(ServiceError::Conflict);
            }
            return with_reply(&mut auth.tx, existing).await;
        }
        let (message, thread, exists_sql) = match new.target {
            ReminderTarget::Message(m) => (
                Some(m.to_string()),
                None,
                "SELECT EXISTS (SELECT 1 FROM messages WHERE id = $1::uuid AND mailbox_account_id = $2::uuid
                                   AND deleted_at IS NULL)",
            ),
            ReminderTarget::Thread(t) => (
                None,
                Some(t.to_string()),
                "SELECT EXISTS (SELECT 1 FROM threads WHERE id = $1::uuid AND mailbox_account_id = $2::uuid
                                   AND deleted_at IS NULL)",
            ),
        };
        let exists: bool = sqlx::query_scalar(exists_sql)
            .bind(message.clone().or_else(|| thread.clone()))
            .bind(new.account.to_string())
            .fetch_one(&mut *auth.tx)
            .await?;
        if !exists {
            return Err(ServiceError::NotFound);
        }
        let table = new.kind.table();
        // A newer reminder of the same target replaces the caller's live one.
        sqlx::query(safe(format!(
            "UPDATE {table} SET state = 'cancelled'
              WHERE user_id = $1::uuid AND mailbox_account_id = $2::uuid
                AND message_id IS NOT DISTINCT FROM $3::uuid AND thread_id IS NOT DISTINCT FROM $4::uuid
                AND state IN ('pending', 'due')"
        )))
        .bind(auth.context.user.to_string())
        .bind(new.account.to_string())
        .bind(message.clone())
        .bind(thread.clone())
        .execute(&mut *auth.tx)
        .await?;
        let row = sqlx::query(safe(format!(
            "INSERT INTO {table} (id, organization_id, user_id, mailbox_account_id, message_id, thread_id, due_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, to_timestamp($7::float8 / 1000))
             RETURNING {REMINDER_COLUMNS}"
        )))
        .bind(id.to_string())
        .bind(auth.context.organization.to_string())
        .bind(auth.context.user.to_string())
        .bind(new.account.to_string())
        .bind(message)
        .bind(thread)
        .bind(new.due_at_ms as f64)
        .fetch_one(&mut *auth.tx)
        .await?;
        let view = row_view(new.kind, &row)?;
        let view = with_reply(&mut auth.tx, view).await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `POST /v1/reminders/{id}/cancel`.
    pub async fn cancel_reminder(
        &self,
        caller: &Caller,
        key: &str,
        id: Uuid,
    ) -> Result<ReminderView, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        let current = load(&mut auth.tx, auth.context.user, id)
            .await?
            .ok_or(ServiceError::NotFound)?;
        crate::require_read(&mut auth, current.account).await?;
        self.charge(&auth, Some(current.account))?;
        let view = if matches!(current.state, ReminderState::Pending | ReminderState::Due) {
            let row = sqlx::query(safe(format!(
                "UPDATE {} SET state = 'cancelled' WHERE id = $1::uuid AND state IN ('pending', 'due')
                 RETURNING {REMINDER_COLUMNS}",
                current.kind.table()
            )))
            .bind(id.to_string())
            .fetch_optional(&mut *auth.tx)
            .await?;
            match row {
                Some(row) => row_view(current.kind, &row)?,
                None => load(&mut auth.tx, auth.context.user, id)
                    .await?
                    .ok_or(ServiceError::NotFound)?,
            }
        } else {
            current
        };
        let view = with_reply(&mut auth.tx, view).await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `GET /v1/reminders`: the caller's pending and due reminders on accounts they still read, soonest first.
    pub async fn list_reminders(&self, caller: &Caller) -> Result<Vec<ReminderView>, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        any_grant(&mut auth.tx, auth.context.membership).await?;
        let mut grants = Grants::new(auth.context.membership, READ_SCOPES);
        let mut out = Vec::new();
        for kind in [ReminderKind::Snooze, ReminderKind::Followup] {
            let rows = sqlx::query(safe(format!(
                "SELECT {REMINDER_COLUMNS} FROM {} WHERE user_id = $1::uuid AND state IN ('pending', 'due')
                  ORDER BY due_at, id LIMIT 1000",
                kind.table()
            )))
            .bind(auth.context.user.to_string())
            .fetch_all(&mut *auth.tx)
            .await?;
            for row in &rows {
                let v = row_view(kind, row)?;
                if grants.has(&mut auth.tx, v.account).await? {
                    out.push(with_reply(&mut auth.tx, v).await?);
                }
            }
        }
        out.sort_by_key(|r| (r.due_at_ms, r.id));
        Ok(out)
    }

    /// `GET /v1/me/working-hours`.
    pub async fn working_hours(&self, caller: &Caller) -> Result<WorkingHoursView, ServiceError> {
        let mut auth = self.begin(caller, Permission::OrganizationRead).await?;
        self.charge(&auth, None)?;
        read_hours(&mut auth.tx, auth.context.user, now_ms()).await
    }

    /// `PUT /v1/me/working-hours`.
    pub async fn set_working_hours(
        &self,
        caller: &Caller,
        key: &str,
        change: &WorkingHoursChange,
    ) -> Result<WorkingHoursView, ServiceError> {
        crate::actions::validate_key(key)?;
        let valid = if change.enabled {
            Some(validate_hours(change)?)
        } else {
            None
        };
        let mut auth = self.begin(caller, Permission::OrganizationRead).await?;
        self.charge(&auth, None)?;
        let user = auth.context.user;
        match valid {
            None => {
                sqlx::query("DELETE FROM working_hours WHERE user_id = $1::uuid")
                    .bind(user.to_string())
                    .execute(&mut *auth.tx)
                    .await?;
            }
            Some((zone, mask, start, end)) => {
                let known: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = $1)",
                )
                .bind(&zone)
                .fetch_one(&mut *auth.tx)
                .await?;
                if !known {
                    return Err(ServiceError::BadRequest(
                        "time_zone is not a known IANA time zone",
                    ));
                }
                sqlx::query(
                    "INSERT INTO working_hours (id, organization_id, user_id, time_zone, days, start_minute, end_minute)
                     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7)
                     ON CONFLICT ON CONSTRAINT working_hours_member_key DO UPDATE
                        SET time_zone = EXCLUDED.time_zone, days = EXCLUDED.days,
                            start_minute = EXCLUDED.start_minute, end_minute = EXCLUDED.end_minute",
                )
                .bind(crate::new_id()?.to_string())
                .bind(auth.context.organization.to_string())
                .bind(user.to_string())
                .bind(zone)
                .bind(mask)
                .bind(start)
                .bind(end)
                .execute(&mut *auth.tx)
                .await?;
            }
        }
        let view = read_hours(&mut auth.tx, user, now_ms()).await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `GET /v1/sends/scheduled`.
    pub async fn list_scheduled_sends(
        &self,
        caller: &Caller,
    ) -> Result<Vec<ScheduledSendView>, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        any_grant(&mut auth.tx, auth.context.membership).await?;
        let rows = sqlx::query(
            "SELECT id::text, mailbox_account_id::text, draft_id::text,
                    (extract(epoch FROM scheduled_for) * 1000)::int8, send_state, result_code
               FROM operation_dedupe
              WHERE action = 'send' AND scheduled_for IS NOT NULL
                AND (send_state IN ('scheduled', 'provider_draft', 'retry_wait')
                     OR (send_state = 'cancelled' AND updated_at > to_timestamp($1::float8 / 1000)))
              ORDER BY scheduled_for, id LIMIT 500",
        )
        .bind((now_ms() - CANCELLED_VISIBLE_MS) as f64)
        .fetch_all(&mut *auth.tx)
        .await?;
        list_sends(&mut auth, &rows).await
    }
}

async fn list_sends(
    auth: &mut Authorized,
    rows: &[sqlx::postgres::PgRow],
) -> Result<Vec<ScheduledSendView>, ServiceError> {
    let mut read = Grants::new(auth.context.membership, READ_SCOPES);
    let mut send = Grants::new(auth.context.membership, SEND_SCOPES);
    let mut out = Vec::new();
    for row in rows {
        let account: MailboxAccountId = parse(&row.get::<String, _>(1))?;
        if !read.has(&mut auth.tx, account).await? {
            continue;
        }
        let state = parse_send_state(row.get(4)).ok_or_else(unreadable)?;
        let live = matches!(
            state,
            SendState::Scheduled | SendState::ProviderDraft | SendState::RetryWait
        );
        out.push(ScheduledSendView {
            operation: parse(&row.get::<String, _>(0))?,
            account,
            draft: parse(&row.get::<String, _>(2))?,
            send_at_ms: row.get(3),
            state,
            result_code: row.get(5),
            can_cancel: live && send.has(&mut auth.tx, account).await?,
        });
    }
    Ok(out)
}

/// Checks an enabled change: (zone, weekday mask, start, end).
fn validate_hours(c: &WorkingHoursChange) -> Result<(String, i16, i16, i16), ServiceError> {
    let bad = ServiceError::BadRequest;
    let zone = c
        .time_zone
        .as_deref()
        .map(str::trim)
        .filter(|z| !z.is_empty() && z.len() <= 64 && z.chars().all(|ch| ch.is_ascii_graphic()))
        .ok_or(bad("enabled working hours need an IANA time_zone"))?;
    if c.days.is_empty() {
        return Err(bad("enabled working hours need at least one day"));
    }
    let mut mask = 0i16;
    for d in &c.days {
        if !(1..=7).contains(d) {
            return Err(bad("days are ISO weekdays 1 (Monday) to 7 (Sunday)"));
        }
        mask |= 1 << (d - 1);
    }
    let (Some(start), Some(end)) = (c.start_minute, c.end_minute) else {
        return Err(bad(
            "enabled working hours need start_minute and end_minute",
        ));
    };
    if !(0..=1439).contains(&start) || !(1..=1440).contains(&end) || start >= end {
        return Err(bad(
            "start_minute must be before end_minute, both within one day",
        ));
    }
    Ok((zone.to_owned(), mask, start as i16, end as i16))
}

/// The due pass of one account (see the module docs): system call, organization scope (RLS), no caller.
pub async fn fire_due(
    pool: &PgPool,
    keys: &FieldKeyring,
    gateways: &PushGateways,
    account: MailboxAccountId,
    now_ms: i64,
) -> Result<ReminderPass, ServiceError> {
    let organization = keys.organization();
    let push_on = gateways.web_push.is_some() || gateways.apns.is_some() || gateways.fcm.is_some();
    let mut pass = ReminderPass::default();
    let mut claimed: Vec<UserId> = Vec::new();
    {
        let mut tx = tenancy::scoped(pool, organization, None).await?;
        let now = now_ms as f64;
        // Follow-ups: a reply closes one (also before its time); the rest fall due at their time.
        let pending: Vec<(String, String, bool)> = sqlx::query_as(
            "SELECT id::text, message_id::text, due_at <= to_timestamp($2::float8 / 1000) FROM followups
              WHERE mailbox_account_id = $1::uuid AND state = 'pending' AND message_id IS NOT NULL
              ORDER BY due_at LIMIT $3",
        )
        .bind(account.to_string())
        .bind(now)
        .bind(PASS_LIMIT)
        .fetch_all(&mut *tx)
        .await?;
        for (id, message, is_due) in pending {
            let reply = reply_state(&mut tx, parse(&message)?).await?;
            let next = match (reply, is_due) {
                (ReplyState::Replied, _) => "done",
                (_, true) => "due",
                _ => continue,
            };
            sqlx::query(
                "UPDATE followups SET state = $2 WHERE id = $1::uuid AND state = 'pending'",
            )
            .bind(&id)
            .bind(next)
            .execute(&mut *tx)
            .await?;
            if next == "done" {
                pass.closed += 1;
            } else {
                pass.due += 1;
            }
        }
        let snoozed = sqlx::query(
            "UPDATE snoozes SET state = 'due'
              WHERE id IN (SELECT id FROM snoozes
                            WHERE mailbox_account_id = $1::uuid AND state = 'pending'
                              AND due_at <= to_timestamp($2::float8 / 1000)
                            ORDER BY due_at LIMIT $3)",
        )
        .bind(account.to_string())
        .bind(now)
        .bind(PASS_LIMIT)
        .execute(&mut *tx)
        .await?;
        pass.due += u32::try_from(snoozed.rows_affected()).unwrap_or(u32::MAX);

        // Due and not notified: claim per user inside their working hours.
        let mut waiting: Vec<(String, String, String)> = Vec::new();
        for table in ["snoozes", "followups"] {
            let rows: Vec<(String, String)> = sqlx::query_as(safe(format!(
                "SELECT id::text, user_id::text FROM {table}
                  WHERE mailbox_account_id = $1::uuid AND state = 'due' AND notified_at IS NULL
                  ORDER BY due_at LIMIT $2"
            )))
            .bind(account.to_string())
            .bind(PASS_LIMIT)
            .fetch_all(&mut *tx)
            .await?;
            waiting.extend(
                rows.into_iter()
                    .map(|(id, user)| (table.to_owned(), id, user)),
            );
        }
        let mut by_user: HashMap<String, Vec<(String, String)>> = HashMap::new();
        for (table, id, user) in waiting {
            by_user.entry(user).or_default().push((table, id));
        }
        let mut users: Vec<String> = by_user.keys().cloned().collect();
        users.sort();
        for user in users {
            let rows = &by_user[&user];
            let user_id: UserId = parse(&user)?;
            if !push_on || !inside_hours(&mut tx, user_id, now_ms).await? {
                pass.deferred += u32::try_from(rows.len()).unwrap_or(u32::MAX);
                continue;
            }
            let mut got = 0u32;
            for (table, id) in rows {
                let r = sqlx::query(safe(format!(
                    "UPDATE {table} SET notified_at = to_timestamp($2::float8 / 1000)
                      WHERE id = $1::uuid AND state = 'due' AND notified_at IS NULL"
                )))
                .bind(id)
                .bind(now)
                .execute(&mut *tx)
                .await?;
                got += u32::try_from(r.rows_affected()).unwrap_or(0);
            }
            if got == 0 {
                continue;
            }
            pass.notified += got;
            // Only a member who still reads the account is woken (the claim stands either way: at most once).
            let membership: Option<String> = sqlx::query_scalar(
                "SELECT id::text FROM memberships
                  WHERE user_id = $1::uuid AND status = 'active' AND deleted_at IS NULL",
            )
            .bind(&user)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(m) = membership
                && has_grant(&mut tx, account, parse(&m)?, READ_SCOPES).await?
            {
                claimed.push(user_id);
            }
        }
        tx.commit().await?;
    }
    for user in claimed {
        let outcomes = wake(pool, keys, gateways, user).await?;
        pass.wakeups.push((user, outcomes));
    }
    Ok(pass)
}

/// One opaque wake-up (kind `mail`, no preview) to every live device of `user`; `gone` clears the subscription.
async fn wake(
    pool: &PgPool,
    keys: &FieldKeyring,
    gateways: &PushGateways,
    user: UserId,
) -> Result<Vec<AttemptOutcome>, ServiceError> {
    let organization = keys.organization();
    let push_err = |_| ServiceError::Internal("push");
    let devices: Vec<(String, String, Vec<u8>)> = {
        let mut tx = tenancy::scoped(pool, organization, None).await?;
        let rows = sqlx::query_as(
            "SELECT id::text, push_channel, push_token_enc FROM devices
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND revoked_at IS NULL
                AND push_channel IS NOT NULL
              ORDER BY id",
        )
        .bind(organization.to_string())
        .bind(user.to_string())
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        rows
    };
    let wake = WakeUp {
        event: EventId::random().map_err(push_err)?,
        kind: PushKind::Mail,
        preview: None,
    };
    let mut out = Vec::with_capacity(devices.len());
    let mut gone = Vec::new();
    for (id, channel, enc) in devices {
        let device: Uuid = parse(&id)?;
        let channel = PushChannel::parse(&channel).ok_or_else(unreadable)?;
        let gateway = match channel {
            PushChannel::WebPush => gateways.web_push.as_ref(),
            PushChannel::Apns => gateways.apns.as_ref(),
            PushChannel::Fcm => gateways.fcm.as_ref(),
        };
        let outcome = match (gateway, Subscription::open(keys, device, &enc)) {
            (None, _) => AttemptOutcome::Unavailable,
            (Some(_), Err(_)) => AttemptOutcome::Undecryptable,
            (Some(_), Ok(sub)) if sub.channel() != channel => AttemptOutcome::Undecryptable,
            (Some(g), Ok(sub)) => {
                // Unregistered or replaced meanwhile: nothing is sent.
                let mut tx = tenancy::scoped(pool, organization, None).await?;
                let live: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM devices WHERE id = $1::uuid AND revoked_at IS NULL
                                       AND push_token_enc = $2)",
                )
                .bind(device.to_string())
                .bind(&enc)
                .fetch_one(&mut *tx)
                .await?;
                tx.commit().await?;
                if live {
                    let d = g.deliver(&sub, &wake.encode(channel)).await;
                    if d == Delivery::Gone {
                        gone.push((device, enc.clone()));
                    }
                    AttemptOutcome::Delivered(d)
                } else {
                    AttemptOutcome::Withdrawn
                }
            }
        };
        out.push(outcome);
    }
    if !gone.is_empty() {
        let mut tx = tenancy::scoped(pool, organization, None).await?;
        for (device, enc) in gone {
            sqlx::query(
                "UPDATE devices SET push_channel = NULL, push_token_enc = NULL
                  WHERE id = $1::uuid AND push_token_enc = $2",
            )
            .bind(device.to_string())
            .bind(enc)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
    }
    Ok(out)
}

impl Service {
    /// The due pass of `account` with this process's push gateways (none configured: reminders still fall due and
    /// wait for a push). System call: the worker makes it per held account.
    pub async fn fire_due_reminders(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        now_ms: i64,
    ) -> Result<ReminderPass, ServiceError> {
        let keys = self.accounts_config()?.keyring(organization)?;
        let gateways = self
            .push
            .as_ref()
            .map(|p| p.gateways.clone())
            .unwrap_or_default();
        fire_due(&self.pool, &keys, &gateways, account, now_ms).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hours(
        enabled: bool,
        zone: Option<&str>,
        days: &[i64],
        start: i64,
        end: i64,
    ) -> WorkingHoursChange {
        WorkingHoursChange {
            enabled,
            time_zone: zone.map(str::to_owned),
            days: days.to_vec(),
            start_minute: Some(start),
            end_minute: Some(end),
        }
    }

    #[test]
    fn working_hours_are_validated_before_the_database() {
        // Monday–Friday 09:00–18:00 → mask 0b0011111.
        assert_eq!(
            validate_hours(&hours(
                true,
                Some("Europe/Istanbul"),
                &[1, 2, 3, 4, 5, 5],
                540,
                1080
            )),
            Ok(("Europe/Istanbul".to_owned(), 31, 540, 1080))
        );
        // Sunday only, the whole day.
        assert_eq!(
            validate_hours(&hours(true, Some("UTC"), &[7], 0, 1440)),
            Ok(("UTC".to_owned(), 64, 0, 1440))
        );
        for bad in [
            hours(true, None, &[1], 540, 1080),
            hours(true, Some(" "), &[1], 540, 1080),
            hours(true, Some("Europe/Istanbul"), &[], 540, 1080),
            hours(true, Some("Europe/Istanbul"), &[0], 540, 1080),
            hours(true, Some("Europe/Istanbul"), &[8], 540, 1080),
            hours(true, Some("Europe/Istanbul"), &[1], 1080, 540),
            hours(true, Some("Europe/Istanbul"), &[1], 540, 540),
            hours(true, Some("Europe/Istanbul"), &[1], -1, 540),
            hours(true, Some("Europe/Istanbul"), &[1], 540, 1441),
            hours(true, Some("Europe/İstanbul"), &[1], 540, 1080),
        ] {
            assert!(validate_hours(&bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn a_key_names_one_reminder_per_member() {
        let org: OrganizationId = "01900000-0000-7000-8000-00000000b002".parse().unwrap();
        let a: UserId = "01900000-0000-7000-8000-00000000a001".parse().unwrap();
        let b: UserId = "01900000-0000-7000-8000-00000000a002".parse().unwrap();
        let k1 = reminder_id(org, a, "k").unwrap();
        assert_eq!(k1, reminder_id(org, a, "k").unwrap());
        assert_ne!(k1, reminder_id(org, b, "k").unwrap());
        assert_ne!(k1, reminder_id(org, a, "k2").unwrap());
    }
}
