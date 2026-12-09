// SPDX-License-Identifier: AGPL-3.0-only
//! The live channel behind `WS /v1/live` (P5.11; blueprint §8.3, §13.2, ADR-0006, I-03, I-06, I-09).
//!
//! The channel carries **invalidations only**: "account X has changes after your cursor". It never carries a
//! change, a body or any content; the client then reads `GET /v1/accounts/{id}/changes` with its own cursor. A
//! notification is a hint, the change feed is the truth.
//!
//! * **Protocol** (JSON text frames, [`ClientFrame`] / [`ServerFrame`]): the client subscribes per account with the
//!   signed cursor of the last change page it applied. The session verifies the cursor (authentic, issued for this
//!   organization and account), checks the caller's access to the account ([`FeedAccess`]), and compares the cursor
//!   with the account's head. If the head is already ahead, `changed` is sent at once — this is the **reconnect
//!   cursor**: nothing committed while the client was disconnected is missed. A cursor below the pruned floor or
//!   beyond the head gets `reset_required` (fresh snapshot). Afterwards each committed append wakes the session.
//! * **Dedupe**: per subscription the session remembers the highest position it has invalidated; repeated,
//!   reordered or stale notifications (and the duplicate wake-ups of the at-least-once NOTIFY path) produce no
//!   second `changed`.
//! * **Tenant binding**: the [`LiveHub`] keys wake-ups by `(organization, account)`, and a session only registers
//!   for its own organization after the access check; access is re-checked before every `changed`, so a revoked
//!   grant ends the subscription (`not_found`, existence never revealed).
//! * **Wake-up path**: `storage::changes::append` notifies `towhom_change_feed` on commit; [`listen`] forwards each
//!   notification to the hub of the API process. Memory per session is bounded (one pending position per
//!   subscribed account, [`MAX_SUBSCRIPTIONS`]).
//! * **Transport**: [`serve`] drives one session over any [`LiveTransport`] (text frames in, text frames out). The
//!   HTTP framework's WebSocket upgrade for `/v1/live` implements that trait (mounted with the API core, P5.13).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

use domain::id::{MailboxAccountId, MembershipId, OrganizationId, UserId};
use serde::{Deserialize, Serialize};
use sqlx::postgres::{PgListener, PgPool};
use storage::changes::{self, FeedHead, NOTIFY_CHANNEL};
use tenancy::authz::{Authorizer, Permission};
use tokio::sync::Notify;

use crate::cursor::CursorKeyring;

/// Most accounts one session may subscribe to.
pub const MAX_SUBSCRIPTIONS: usize = 64;
/// Longest client frame accepted (bytes).
pub const MAX_FRAME: usize = 4 * 1024;

/// A frame from the client.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ClientFrame {
    /// Watch an account from the position of `cursor` (the last applied change page's `next_cursor`).
    Subscribe {
        /// Mailbox account ID.
        account_id: String,
        /// Signed change-feed cursor.
        cursor: String,
    },
    /// Stop watching an account.
    Unsubscribe {
        /// Mailbox account ID.
        account_id: String,
    },
    /// Keep-alive (a struct variant so unknown fields are refused too).
    Ping {},
}

/// A frame to the client.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerFrame {
    /// The subscription is active and the client is up to date.
    Subscribed {
        /// Mailbox account ID.
        account_id: String,
    },
    /// The subscription ended at the client's request; nothing more arrives for the account.
    Unsubscribed {
        /// Mailbox account ID.
        account_id: String,
    },
    /// The account has changes after the client's cursor: read the change feed.
    Changed {
        /// Mailbox account ID.
        account_id: String,
    },
    /// The client's position is gone (pruned) or unknown: take a fresh snapshot, then subscribe again.
    ResetRequired {
        /// Mailbox account ID.
        account_id: String,
    },
    /// A refused frame or subscription (`bad_frame`, `not_found`, `cursor_expired`, `too_many_subscriptions`,
    /// `internal`).
    Error {
        /// Machine code.
        code: &'static str,
        /// The account concerned, if any.
        #[serde(skip_serializing_if = "Option::is_none")]
        account_id: Option<String>,
    },
    /// Keep-alive answer.
    Pong,
}

impl ServerFrame {
    /// The JSON text frame.
    pub fn to_text(&self) -> String {
        serde_json::to_string(self).expect("server frames serialize")
    }
}

/// Why access to an account's feed was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AccessError {
    /// Unknown, foreign or ungranted account, or the caller is no longer an active member (404; existence is
    /// never revealed).
    NotFound,
    /// The check could not run (fails closed).
    Internal,
}

/// The access check and head read of one caller. [`PgFeedAccess`] is the production implementation.
pub trait FeedAccess: Send + Sync {
    /// The head of `account` if the caller may read its feed.
    fn head(
        &self,
        account: MailboxAccountId,
    ) -> impl Future<Output = Result<FeedHead, AccessError>> + Send;
}

/// Production access: the explicit organization check ([`tenancy::authz::authorize`], RLS scoped), a live grant
/// on the account (member or team, any scope; not revoked, not expired), then the head under RLS.
pub struct PgFeedAccess<A: Authorizer> {
    pool: PgPool,
    authorizer: A,
    organization: OrganizationId,
    user: UserId,
}

impl<A: Authorizer> PgFeedAccess<A> {
    /// Access of `user` in `organization` (both from the authenticated session).
    pub fn new(pool: PgPool, authorizer: A, organization: OrganizationId, user: UserId) -> Self {
        PgFeedAccess {
            pool,
            authorizer,
            organization,
            user,
        }
    }
}

/// Whether `membership` holds a live grant on `account` (directly or through a team), on `conn` inside the
/// caller's tenant transaction.
pub async fn has_grant(
    conn: &mut sqlx::PgConnection,
    account: MailboxAccountId,
    membership: MembershipId,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM mailbox_grants g
              WHERE g.mailbox_account_id = $1::uuid AND g.revoked_at IS NULL
                AND (g.expires_at IS NULL OR g.expires_at > now())
                AND ((g.grantee_type = 'member' AND g.grantee_membership_id = $2::uuid)
                  OR (g.grantee_type = 'team' AND EXISTS (
                          SELECT 1 FROM team_members tm
                           WHERE tm.team_id = g.grantee_team_id AND tm.membership_id = $2::uuid))))",
    )
    .bind(account.to_string())
    .bind(membership.to_string())
    .fetch_one(&mut *conn)
    .await
}

impl<A: Authorizer + Send> FeedAccess for PgFeedAccess<A> {
    async fn head(&self, account: MailboxAccountId) -> Result<FeedHead, AccessError> {
        let mut auth = self
            .authorizer
            .authorize(
                &self.pool,
                self.organization,
                self.user,
                Permission::OrganizationRead,
            )
            .await
            .map_err(|e| match e {
                tenancy::authz::AuthzError::Internal(_) => AccessError::Internal,
                _ => AccessError::NotFound,
            })?;
        let granted = has_grant(&mut auth.tx, account, auth.context.membership)
            .await
            .map_err(|_| AccessError::Internal)?;
        if !granted {
            return Err(AccessError::NotFound);
        }
        changes::head(&mut auth.tx, account)
            .await
            .map_err(|e| match e {
                changes::ChangeError::UnknownAccount | changes::ChangeError::PermissionDenied => {
                    AccessError::NotFound
                }
                _ => AccessError::Internal,
            })
    }
}

/// Wake-up state of one session: the newest committed position per account, and a permit-holding notifier.
#[derive(Debug, Default)]
struct Signal {
    pending: Mutex<HashMap<MailboxAccountId, i64>>,
    notify: Notify,
}

impl Signal {
    fn push(&self, account: MailboxAccountId, seq: i64) {
        let mut p = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let e = p.entry(account).or_insert(seq);
        *e = (*e).max(seq);
        drop(p);
        self.notify.notify_one();
    }
}

type Key = (OrganizationId, MailboxAccountId);

/// Fan-out of committed appends to the sessions of this process, keyed by `(organization, account)`.
#[derive(Debug, Default)]
pub struct LiveHub {
    subscribers: Mutex<HashMap<Key, Vec<Weak<Signal>>>>,
}

impl LiveHub {
    /// An empty hub.
    pub fn new() -> Arc<Self> {
        Arc::new(LiveHub::default())
    }

    fn register(&self, key: Key, signal: &Arc<Signal>) {
        let mut subs = self.subscribers.lock().unwrap_or_else(|e| e.into_inner());
        let list = subs.entry(key).or_default();
        list.retain(|w| w.strong_count() > 0);
        if !list
            .iter()
            .any(|w| std::ptr::eq(w.as_ptr(), Arc::as_ptr(signal)))
        {
            list.push(Arc::downgrade(signal));
        }
    }

    /// Wakes every session of `organization` watching `account`: position `seq` is committed.
    pub fn publish(&self, organization: OrganizationId, account: MailboxAccountId, seq: i64) {
        let mut subs = self.subscribers.lock().unwrap_or_else(|e| e.into_inner());
        let Some(list) = subs.get_mut(&(organization, account)) else {
            return;
        };
        list.retain(|w| match w.upgrade() {
            Some(s) => {
                s.push(account, seq);
                true
            }
            None => false,
        });
        if list.is_empty() {
            subs.remove(&(organization, account));
        }
    }

    /// Publishes a `towhom_change_feed` payload (`<organization>:<account>:<seq>`); false when it is malformed.
    pub fn publish_notification(&self, payload: &str) -> bool {
        match parse_notification(payload) {
            Some((o, a, s)) => {
                self.publish(o, a, s);
                true
            }
            None => false,
        }
    }

    /// Number of `(organization, account)` keys with at least one registered session (for tests and metrics).
    pub fn watched_keys(&self) -> usize {
        let mut subs = self.subscribers.lock().unwrap_or_else(|e| e.into_inner());
        subs.retain(|_, l| {
            l.retain(|w| w.strong_count() > 0);
            !l.is_empty()
        });
        subs.len()
    }
}

/// Parses a `towhom_change_feed` payload.
pub fn parse_notification(payload: &str) -> Option<(OrganizationId, MailboxAccountId, i64)> {
    let mut it = payload.split(':');
    let org = it.next()?.parse().ok()?;
    let acct = it.next()?.parse().ok()?;
    let seq: i64 = it.next()?.parse().ok()?;
    (it.next().is_none() && seq > 0).then_some((org, acct, seq))
}

/// Forwards committed appends from PostgreSQL (`LISTEN towhom_change_feed`) to `hub` until the connection fails.
/// Run one per API process; restart it on error (sessions resubscribe with their cursors, so nothing is lost).
pub async fn listen(pool: &PgPool, hub: Arc<LiveHub>) -> Result<(), sqlx::Error> {
    let mut listener = PgListener::connect_with(pool).await?;
    listener.listen(NOTIFY_CHANNEL).await?;
    loop {
        let n = listener.recv().await?;
        hub.publish_notification(n.payload());
    }
}

#[derive(Debug)]
struct Subscription {
    /// Highest position already invalidated (or the client's cursor).
    notified: i64,
}

/// One `WS /v1/live` connection of an authenticated caller in `organization`.
pub struct LiveSession<A: FeedAccess> {
    organization: OrganizationId,
    keyring: Arc<CursorKeyring>,
    hub: Arc<LiveHub>,
    access: A,
    signal: Arc<Signal>,
    subs: HashMap<MailboxAccountId, Subscription>,
}

impl<A: FeedAccess> LiveSession<A> {
    /// A session without subscriptions.
    pub fn new(
        organization: OrganizationId,
        keyring: Arc<CursorKeyring>,
        hub: Arc<LiveHub>,
        access: A,
    ) -> Self {
        LiveSession {
            organization,
            keyring,
            hub,
            access,
            signal: Arc::new(Signal::default()),
            subs: HashMap::new(),
        }
    }

    /// Accounts currently subscribed.
    pub fn subscriptions(&self) -> usize {
        self.subs.len()
    }

    /// Handles one client text frame and returns the answer.
    pub async fn handle(&mut self, text: &str) -> ServerFrame {
        if text.len() > MAX_FRAME {
            return error("bad_frame", None);
        }
        let Ok(frame) = serde_json::from_str::<ClientFrame>(text) else {
            return error("bad_frame", None);
        };
        match frame {
            ClientFrame::Ping {} => ServerFrame::Pong,
            ClientFrame::Unsubscribe { account_id } => {
                if let Ok(a) = account_id.parse::<MailboxAccountId>() {
                    self.subs.remove(&a);
                }
                ServerFrame::Unsubscribed { account_id }
            }
            ClientFrame::Subscribe { account_id, cursor } => {
                self.subscribe(account_id, &cursor).await
            }
        }
    }

    async fn subscribe(&mut self, account_id: String, cursor: &str) -> ServerFrame {
        let Ok(account) = account_id.parse::<MailboxAccountId>() else {
            return error("not_found", Some(account_id));
        };
        if !self.subs.contains_key(&account) && self.subs.len() >= MAX_SUBSCRIPTIONS {
            return error("too_many_subscriptions", Some(account_id));
        }
        let seq = match self.keyring.verify(cursor, self.organization, account) {
            Ok(seq) => seq,
            Err(_) => return error("cursor_expired", Some(account_id)),
        };
        // Register before reading the head: an append committed after the read still wakes this session.
        self.hub
            .register((self.organization, account), &self.signal);
        let head = match self.access.head(account).await {
            Ok(h) => h,
            Err(e) => {
                self.subs.remove(&account);
                return access_error(e, account_id);
            }
        };
        if seq < head.floor_seq || seq > head.last_seq {
            self.subs.remove(&account);
            return ServerFrame::ResetRequired { account_id };
        }
        if head.last_seq > seq {
            self.subs.insert(
                account,
                Subscription {
                    notified: head.last_seq,
                },
            );
            return ServerFrame::Changed { account_id };
        }
        self.subs.insert(account, Subscription { notified: seq });
        ServerFrame::Subscribed { account_id }
    }

    /// Waits for the next invalidation (or access loss) of a subscribed account. Cancellation-safe: a pending
    /// position is removed only after its frame is produced, so a cancelled wait loses nothing.
    pub async fn next_event(&mut self) -> ServerFrame {
        loop {
            if let Some((account, seq)) = self.next_pending() {
                let account_id = account.to_string();
                let frame = match self.access.head(account).await {
                    Ok(head) => {
                        if let Some(sub) = self.subs.get_mut(&account) {
                            sub.notified = sub.notified.max(seq).max(head.last_seq);
                        }
                        ServerFrame::Changed { account_id }
                    }
                    Err(e) => {
                        self.subs.remove(&account);
                        access_error(e, account_id)
                    }
                };
                self.settle(account, seq);
                return frame;
            }
            self.signal.notify.notified().await;
        }
    }

    /// The first pending position that needs an invalidation; drops stale ones (duplicate, reordered, already
    /// invalidated, or for an account no longer subscribed). Synchronous: no await while the lock is held.
    fn next_pending(&self) -> Option<(MailboxAccountId, i64)> {
        let mut p = self
            .signal
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        p.retain(|a, seq| self.subs.get(a).is_some_and(|s| *seq > s.notified));
        p.iter().next().map(|(a, s)| (*a, *s))
    }

    /// Removes the handled position (unless a newer one arrived meanwhile) and wakes again if more are pending.
    fn settle(&self, account: MailboxAccountId, seq: i64) {
        let mut p = self
            .signal
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if p.get(&account).is_some_and(|s| *s <= seq) {
            p.remove(&account);
        }
        if !p.is_empty() {
            self.signal.notify.notify_one();
        }
    }
}

fn error(code: &'static str, account_id: Option<String>) -> ServerFrame {
    ServerFrame::Error { code, account_id }
}

fn access_error(e: AccessError, account_id: String) -> ServerFrame {
    match e {
        AccessError::NotFound => error("not_found", Some(account_id)),
        AccessError::Internal => error("internal", Some(account_id)),
    }
}

/// A text-frame transport (the WebSocket of `/v1/live`).
pub trait LiveTransport: Send {
    /// The next client text frame; `None` when the client closed the connection.
    fn recv(&mut self) -> impl Future<Output = Option<String>> + Send;
    /// Sends a text frame; an error ends the session.
    fn send(&mut self, text: String) -> impl Future<Output = Result<(), ()>> + Send;
}

/// Drives `session` over `transport` until the client closes or a send fails.
pub async fn serve<A: FeedAccess, T: LiveTransport>(mut session: LiveSession<A>, mut transport: T) {
    enum Step {
        Incoming(Option<String>),
        Event(ServerFrame),
    }
    loop {
        let step = tokio::select! {
            incoming = transport.recv() => Step::Incoming(incoming),
            event = session.next_event() => Step::Event(event),
        };
        let frame = match step {
            Step::Incoming(Some(text)) => session.handle(&text).await,
            Step::Incoming(None) => return,
            Step::Event(frame) => frame,
        };
        if transport.send(frame.to_text()).await.is_err() {
            return;
        }
    }
}
