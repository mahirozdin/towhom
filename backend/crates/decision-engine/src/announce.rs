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

use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use sqlx::postgres::PgConnection;
use storage::changes::{self, NewChange, SafePayload};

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
    Ok(())
}
