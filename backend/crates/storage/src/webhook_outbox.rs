// SPDX-License-Identifier: AGPL-3.0-only
//! The webhook event outbox writer (P14.05, shared by every emitter since P14.13; blueprint §13.4, ADR-0007,
//! ADR-0011, I-06, I-09; docs/api/webhooks.md).
//!
//! [`emit`] runs on the caller's connection, inside the caller's tenant transaction — the same transaction that
//! commits the change the event reports (transactional outbox): the event and the change commit together or not at
//! all. It writes one `webhook_events` row and one `pending` delivery per enabled, verified endpoint of the
//! organization subscribed to the type (an account event: not limited to other accounts; an account-less event
//! with a member: only that member's endpoints). Access is re-checked right before each delivery
//! (`service::webhooks`), so queueing to an endpoint never grants anything.
//!
//! It lives here, below the service layer, because the writers of the changes do too: the sync store and the send
//! store (`provider-sync`), the classification commit (`decision-engine`) and the service layer all call it.
//!
//! **Written only when read** (P14.22, owner decision KR43): an organization with no enabled webhook endpoint and
//! no live agent grant holding `events:read` gets no row at all ([`emit`] answers `None`) — nobody could receive
//! or replay the event. **Retention**: [`prune`] (`towhom_webhook_prune`, cross-tenant) deletes events and finished
//! deliveries older than [`RETENTION_DAYS`], the replay window; an event with an unfinished delivery stays.
//!
//! **Content-free** (I-06): new emitters build `data` with [`WebhookData`], whose keys are codes and whose values
//! are IDs, integers, flags or codes — there is no way to put a body, subject, address or free text in it.

use std::fmt::Write as _;

use domain::id::{MailboxAccountId, MembershipId, OrganizationId, Uuid};
use domain::log::is_code;
use sqlx::postgres::PgConnection;

/// How long events and finished deliveries are kept (days): the event replay window (data-model retention defaults).
pub const RETENTION_DAYS: i64 = 30;
/// Most rows of each table one [`prune`] call deletes.
pub const MAX_PRUNE_BATCH: i32 = 100_000;

/// Scope an agent grant needs to replay events (`GET /v1/events`, `mail.events.list`) or receive them.
pub const EVENTS_SCOPE: &str = "events:read";

/// Version of the envelope and of every event's `data`.
pub const SCHEMA_VERSION: u32 = 1;

/// Every webhook event type (blueprint §13.4).
pub const EVENT_TYPES: &[&str] = &[
    "message.received",
    "message.classified",
    "message.updated",
    "message.deleted",
    "message.sent",
    "message.submission_failed",
    "thread.updated",
    "thread.reply_received",
    "account.sync_state_changed",
    "grant.revoked",
    "approval.requested",
    "approval.decided",
    "automation.completed",
    "automation.blocked",
    "box.updated",
];

/// One value of [`WebhookData`].
#[derive(Clone, Debug, PartialEq, Eq)]
enum Item {
    Id(Uuid),
    Int(i64),
    Bool(bool),
    Code(String),
    Codes(Vec<String>),
}

/// The content-free `data` object of one webhook event: code keys, typed values (I-06).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WebhookData(Vec<(&'static str, Item)>);

impl WebhookData {
    /// An empty object.
    pub fn new() -> Self {
        Self(Vec::new())
    }

    fn with(mut self, key: &'static str, item: Item) -> Self {
        self.0.retain(|(k, _)| *k != key);
        self.0.push((key, item));
        self
    }

    /// Adds an ID.
    pub fn id(self, key: &'static str, id: Uuid) -> Self {
        self.with(key, Item::Id(id))
    }

    /// Adds an integer (revisions, counts).
    pub fn int(self, key: &'static str, value: i64) -> Self {
        self.with(key, Item::Int(value))
    }

    /// Adds a flag.
    pub fn flag(self, key: &'static str, value: bool) -> Self {
        self.with(key, Item::Bool(value))
    }

    /// Adds a code (`[a-z0-9_.-]{1,64}`; anything else makes [`WebhookData::to_json`] fail).
    pub fn code(self, key: &'static str, value: &str) -> Self {
        self.with(key, Item::Code(value.to_owned()))
    }

    /// Adds a list of codes (at most 16).
    pub fn codes(self, key: &'static str, values: &[String]) -> Self {
        self.with(key, Item::Codes(values.to_vec()))
    }

    /// The JSON object, or `None` when a key or code is not a code or a list is too long.
    pub fn to_json(&self) -> Option<String> {
        let mut out = String::from("{");
        for (i, (key, item)) in self.0.iter().enumerate() {
            if !is_code(key) {
                return None;
            }
            if i > 0 {
                out.push(',');
            }
            let _ = write!(out, "\"{key}\":");
            match item {
                Item::Id(id) => {
                    let _ = write!(out, "\"{id}\"");
                }
                Item::Int(n) => {
                    let _ = write!(out, "{n}");
                }
                Item::Bool(b) => {
                    let _ = write!(out, "{b}");
                }
                Item::Code(c) => {
                    if !is_code(c) {
                        return None;
                    }
                    let _ = write!(out, "\"{c}\"");
                }
                Item::Codes(cs) => {
                    if cs.len() > 16 || !cs.iter().all(|c| is_code(c)) {
                        return None;
                    }
                    out.push('[');
                    for (j, c) in cs.iter().enumerate() {
                        if j > 0 {
                            out.push(',');
                        }
                        let _ = write!(out, "\"{c}\"");
                    }
                    out.push(']');
                }
            }
        }
        out.push('}');
        Some(out)
    }
}

/// Why an event was not written.
#[derive(Debug)]
pub enum OutboxError {
    /// An unknown event type, or `data` that is not a content-free object.
    Invalid,
    /// The database refused the write (the caller's transaction is then aborted).
    Database(sqlx::Error),
}

impl std::fmt::Display for OutboxError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid => f.write_str("webhook_event_invalid"),
            Self::Database(_) => f.write_str("database"),
        }
    }
}

impl std::error::Error for OutboxError {}

impl From<sqlx::Error> for OutboxError {
    fn from(e: sqlx::Error) -> Self {
        Self::Database(e)
    }
}

/// One event to write.
#[derive(Clone, Copy, Debug)]
pub struct NewWebhookEvent<'a> {
    /// The organization of the caller's tenant transaction.
    pub organization: OrganizationId,
    /// The account the event is about, if any (deliveries re-check access to it).
    pub account: Option<MailboxAccountId>,
    /// The one member an account-less event is for, if any.
    pub membership: Option<MembershipId>,
    /// One of [`EVENT_TYPES`].
    pub event_type: &'static str,
    /// The `data` object as JSON (metadata only).
    pub data: &'a str,
}

/// Writes `event` and queues its deliveries on `conn` (inside the caller's tenant transaction); returns the event
/// ID, or `None` when the organization has neither an enabled webhook endpoint nor a live agent grant with
/// `events:read` (nothing is written: no one could receive or replay it).
pub async fn emit(
    conn: &mut PgConnection,
    event: &NewWebhookEvent<'_>,
) -> Result<Option<Uuid>, OutboxError> {
    if !EVENT_TYPES.contains(&event.event_type) {
        return Err(OutboxError::Invalid);
    }
    let id: Option<String> = sqlx::query_scalar(
        "INSERT INTO webhook_events (id, organization_id, mailbox_account_id, membership_id, event_type,
                                     schema_version, data, occurred_at)
         SELECT uuidv7(), $1::uuid, $2::uuid, $3::uuid, $4, $5, $6::jsonb, now()
          WHERE EXISTS (SELECT 1 FROM webhook_endpoints w
                         WHERE w.organization_id = $1::uuid AND w.enabled AND w.deleted_at IS NULL)
             OR EXISTS (SELECT 1 FROM agent_grants g
                         WHERE g.organization_id = $1::uuid AND g.revoked_at IS NULL
                           AND (g.expires_at IS NULL OR g.expires_at > now()) AND $7 = ANY (g.scopes))
         RETURNING id::text",
    )
    .bind(event.organization.to_string())
    .bind(event.account.map(|a| a.to_string()))
    .bind(event.membership.map(|m| m.to_string()))
    .bind(event.event_type)
    .bind(SCHEMA_VERSION as i32)
    .bind(event.data)
    .bind(EVENTS_SCOPE)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(id) = id else {
        return Ok(None);
    };
    sqlx::query(
        "INSERT INTO webhook_deliveries (id, organization_id, endpoint_id, event_id, next_run_at)
         SELECT uuidv7(), e.organization_id, e.id, $1::uuid, now()
           FROM webhook_endpoints e
          WHERE e.enabled AND e.deleted_at IS NULL AND e.verified_at IS NOT NULL
            AND jsonb_typeof(e.filters -> 'event_types') = 'array' AND (e.filters -> 'event_types') ? $2
            AND ($3::text IS NULL OR NOT (e.filters ? 'account_ids') OR (e.filters -> 'account_ids') ? $3::text)
            AND ($4::uuid IS NULL OR e.membership_id = $4::uuid)",
    )
    .bind(&id)
    .bind(event.event_type)
    .bind(event.account.map(|a| a.to_string()))
    .bind(event.membership.map(|m| m.to_string()))
    .execute(&mut *conn)
    .await?;
    id.parse().map(Some).map_err(|_| OutboxError::Invalid)
}

/// What one [`prune`] call deleted.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PruneReport {
    /// Events deleted.
    pub events: u64,
    /// Finished deliveries deleted.
    pub deliveries: u64,
}

/// The retention job (P14.22): deletes, across every organization, up to `limit` (1–[`MAX_PRUNE_BATCH`]) finished
/// deliveries and up to `limit` events older than [`RETENTION_DAYS`] (an event only once no delivery points at
/// it). Runs on its own (no tenant transaction) through `towhom_webhook_prune`; call it again while it deletes.
pub async fn prune<'e, E>(executor: E, limit: i32) -> Result<PruneReport, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    let (events, deliveries): (i64, i64) = sqlx::query_as(
        "SELECT events, deliveries FROM towhom_webhook_prune(now() - make_interval(days => $1::int), $2)",
    )
    .bind(RETENTION_DAYS as i32)
    .bind(limit)
    .fetch_one(executor)
    .await?;
    Ok(PruneReport {
        events: events.max(0) as u64,
        deliveries: deliveries.max(0) as u64,
    })
}

/// Writes an event whose `data` is built with [`WebhookData`]; `Invalid` when it is not content-free.
pub async fn emit_data(
    conn: &mut PgConnection,
    organization: OrganizationId,
    account: Option<MailboxAccountId>,
    membership: Option<MembershipId>,
    event_type: &'static str,
    data: &WebhookData,
) -> Result<Option<Uuid>, OutboxError> {
    let json = data.to_json().ok_or(OutboxError::Invalid)?;
    emit(
        conn,
        &NewWebhookEvent {
            organization,
            account,
            membership,
            event_type,
            data: &json,
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_is_content_free_json() {
        let id: Uuid = "01900000-0000-7000-8000-000000000001"
            .parse()
            .expect("uuid");
        let d = WebhookData::new()
            .id("message_id", id)
            .int("revision", 3)
            .flag("important", true)
            .code("state", "pending")
            .codes("categories", &["business".to_owned()]);
        let json = d.to_json().expect("json");
        let v: serde_json::Value = serde_json::from_str(&json).expect("valid json");
        assert_eq!(v["message_id"], id.to_string());
        assert_eq!(v["revision"], 3);
        assert_eq!(v["important"], true);
        assert_eq!(v["state"], "pending");
        assert_eq!(v["categories"][0], "business");
        // Free text never passes: a subject-like value, a quote, an uppercase key.
        assert!(
            WebhookData::new()
                .code("state", "Hello \"world\"")
                .to_json()
                .is_none()
        );
        assert!(WebhookData::new().code("Bad Key", "x").to_json().is_none());
        let many: Vec<String> = (0..17).map(|i| format!("c{i}")).collect();
        assert!(
            WebhookData::new()
                .codes("categories", &many)
                .to_json()
                .is_none()
        );
        // A later entry replaces the earlier one.
        let d = WebhookData::new().int("revision", 1).int("revision", 2);
        assert_eq!(d.to_json().expect("json"), "{\"revision\":2}");
    }
}
