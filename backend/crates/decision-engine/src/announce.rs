// SPDX-License-Identifier: AGPL-3.0-only
//! Classification to the client (P10.10; docs/architecture/sync.md "Classification in sync", ADR-0006, I-06, I-09).
//!
//! Every write of a user's `priorities` row — a versioned classification commit ([`crate::commit_classification`])
//! or an override change ([`crate::change_override`]) — appends one [`PRIORITY_CHANGED`] change to the message's
//! account feed in the same tenant transaction, so the change and the row commit together or not at all. The stored
//! change is content-free and carries no decision: its payload names only the user whose row moved (`user_id`). The
//! sync service answers it per caller: a change of another member is left out of that member's page, the caller's own
//! change carries the caller's current priority (decision, reason codes, Screener choice) read when the page is
//! served. Provider state is never touched (I-07).
//!
//! The same write queues the member's `message.classified` webhook event (P14.13) when the row holds a decision.

use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use sqlx::postgres::PgConnection;
use storage::changes::{self, NewChange, SafePayload};
use storage::webhook_outbox::{self, WebhookData};

/// Change kind of a moved priority row. Not a `message.*` kind: a client that does not know it ignores it.
pub const PRIORITY_CHANGED: &str = "priority.updated";
/// Payload key naming the user whose priority row moved.
pub const PRIORITY_USER_KEY: &str = "user_id";

/// Appends a [`PRIORITY_CHANGED`] change for `user`'s priority of `message` (entity revision: the message's
/// revision) inside the caller's tenant transaction on `conn`.
pub async fn announce_priority(
    conn: &mut PgConnection,
    organization: OrganizationId,
    account: MailboxAccountId,
    message: MessageId,
    user: UserId,
    message_revision: i64,
) -> Result<(), sqlx::Error> {
    let event: String = sqlx::query_scalar("SELECT uuidv7()::text")
        .fetch_one(&mut *conn)
        .await?;
    let event_id = event
        .parse()
        .map_err(|_| sqlx::Error::Protocol("uuidv7 returned no UUID".into()))?;
    changes::append(
        conn,
        &NewChange {
            organization,
            account,
            event_id,
            kind: PRIORITY_CHANGED,
            entity_id: message.uuid(),
            entity_revision: message_revision.max(1),
            payload: SafePayload::new().with(PRIORITY_USER_KEY, user.uuid()),
        },
    )
    .await
    .map_err(|e| sqlx::Error::Protocol(format!("change feed: {e}")))?;
    announce_classified(conn, organization, account, message, user, message_revision).await
}

/// `message.classified` for `user`'s priority of `message` (P14.13, webhook outbox, same transaction): only to the
/// endpoints of `user`'s membership (a decision is the member's own), `important` from the stored decision. A
/// `pending` row (model unavailable) is not a classification and sends nothing. Metadata only (I-06, I-15).
async fn announce_classified(
    conn: &mut PgConnection,
    organization: OrganizationId,
    account: MailboxAccountId,
    message: MessageId,
    user: UserId,
    message_revision: i64,
) -> Result<(), sqlx::Error> {
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT p.decision, m.id::text FROM priorities p
           JOIN memberships m ON m.organization_id = p.organization_id AND m.user_id = p.user_id
          WHERE p.user_id = $1::uuid AND p.message_id = $2::uuid",
    )
    .bind(user.to_string())
    .bind(message.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    let Some((decision, membership)) = row else {
        return Ok(());
    };
    if decision == "pending" {
        return Ok(());
    }
    let membership = membership
        .parse()
        .map_err(|_| sqlx::Error::Protocol("membership id is no UUID".into()))?;
    webhook_outbox::emit_data(
        conn,
        organization,
        Some(account),
        Some(membership),
        "message.classified",
        &WebhookData::new()
            .id("message_id", message.uuid())
            .int("revision", message_revision.max(1))
            .flag("important", decision == "important"),
    )
    .await
    .map_err(|e| sqlx::Error::Protocol(format!("webhook outbox: {e}")))?;
    Ok(())
}
