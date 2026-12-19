// SPDX-License-Identifier: AGPL-3.0-only
//! Push delivery (P10.08; blueprint §6.6, §8.3; ADR-0013, ADR-0007; I-06, I-09, I-12, I-15; acceptance E07).
//!
//! A push is a **wake-up hint**, never the truth: the client always reconciles by the change feed (delta) after a
//! wake-up or on open, and delivery is never guaranteed (force-quit, focus modes, OS limits). So:
//!
//! * **Opaque by default** ([`WakeUp`]): `{"v":1,"e":<event id>,"t":<kind>}` — `e` is 128 random bits (22
//!   characters base64url) with no structure: not a message, thread or account ID; `t` is a [`PushKind`]. Nothing
//!   else unless the user opted in to **previews** (consent purpose [`PREVIEWS_PURPOSE`], newest record wins) and
//!   no enabled `notification_previews` policy that applies to the user refuses — organization-wide, aimed at the
//!   user's membership or at a team they are in (`{"allowed": true}` or no policy; anything else fails closed): then the sender's display name (or address) and the subject, cleaned of control characters
//!   and cut to
//!   [`PREVIEW_SENDER_CHARS`] / [`PREVIEW_SUBJECT_CHARS`], ride along as `"p":{"f":…,"s":…}` so the lock screen can
//!   show them. A preview that cannot be decrypted is left out (fail closed: opaque).
//! * **Per channel** ([`WakeUp::encode`]): Web Push sends the JSON as the message (the gateway encrypts it per
//!   RFC 8291); APNs wraps it as `{"aps":{"content-available":1},"towhom":{…}}` (a background wake-up; with a
//!   preview also an `alert` with title = sender, body = subject); FCM sends a data-only message
//!   `{"data":{…string values…},"android":{"priority":"high"}}`. The gateway adds the address (endpoint or token).
//! * **Encrypted subscriptions** ([`Subscription`]): the Web Push endpoint + keys or the APNs/FCM device token are
//!   stored only as `devices.push_token_enc` — a field envelope (`storage::field`) bound to the organization, the
//!   column and the device row, so a copied value does not decrypt elsewhere — next to `devices.push_channel`.
//!   They are never logged or printed (`Debug` redacts).
//! * **Who gets a push** ([`dispatch`]): every active member whose decision for the message is `important` (their
//!   own priority row, after overrides) and who still holds a live grant on the account. One `push_events` row per
//!   user, message and kind (unique) makes it at-most-once even when classification runs again; the same event ID
//!   goes to all of that user's live devices, so a client can dedupe. A device is live only while the user holds a
//!   live sign-in session on it (same installation ID, not revoked, not expired: [`live_devices`]); a device the user
//!   signed out, revoked from the Sessions list or let expire keeps its stored row but gets nothing (sign-out wipe,
//!   ADR-0002; device theft). Organization scope and RLS on every read
//!   (I-09): a device of another tenant can never be reached.
//! * **Gateways** ([`PushGateway`]): one per channel; a channel without a configured gateway is skipped
//!   (`unavailable`). `gone` (unregistered endpoint/token) clears the device's subscription; `failed` is not retried
//!   (a wake-up is a hint; the change feed carries the truth). [`MockGateway`] records what would be sent (tests,
//!   and the default until the APNs/FCM credentials exist, M07/M08). Network I/O runs after the event rows commit,
//!   outside any transaction. Right before each device's delivery the device's subscription and the user's preview
//!   consent are read again: a device unregistered meanwhile gets nothing (`withdrawn`), and a withdrawn consent
//!   drops the preview for every delivery not yet started.

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use domain::id::{MailboxAccountId, MembershipId, MessageId, OrganizationId, UserId, Uuid};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::postgres::{PgConnection, PgPool};
use storage::field::{FieldContext, FieldKeyring};
use zeroize::Zeroizing;

/// Consent purpose (`consent_records.purpose`) for sender and subject on the lock screen. Default: not granted.
pub const PREVIEWS_PURPOSE: &str = "notification_previews";
/// Version of the previews consent text recorded with each choice.
pub const PREVIEWS_CONSENT_VERSION: &str = "notification-previews/1";
/// Longest sender in a preview (characters).
pub const PREVIEW_SENDER_CHARS: usize = 100;
/// Longest subject in a preview (characters).
pub const PREVIEW_SUBJECT_CHARS: usize = 200;
/// Largest encoded payload of any channel (bytes): under APNs' and FCM's 4 KiB and Web Push's 4078 bytes after
/// RFC 8291 encryption overhead.
pub const MAX_PAYLOAD: usize = 3_900;
/// Longest Web Push endpoint URL.
pub const MAX_ENDPOINT: usize = 2_048;
/// Longest APNs or FCM device token.
pub const MAX_DEVICE_TOKEN: usize = 4_096;

const TOKEN_COLUMN: &str = "devices.push_token_enc";

/// The channel that delivers to a device.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PushChannel {
    /// Web Push (VAPID, RFC 8030/8291/8292) through the browser's push service.
    WebPush,
    /// Apple Push Notification service.
    Apns,
    /// Firebase Cloud Messaging.
    Fcm,
}

impl PushChannel {
    /// The `devices.push_channel` value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WebPush => "web_push",
            Self::Apns => "apns",
            Self::Fcm => "fcm",
        }
    }

    /// Parses a `devices.push_channel` value.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "web_push" => Some(Self::WebPush),
            "apns" => Some(Self::Apns),
            "fcm" => Some(Self::Fcm),
            _ => None,
        }
    }

    /// The only channel a device platform registers with: web → Web Push, iOS → APNs, Android → FCM. Desktop
    /// shells have no push channel (the tray process keeps the live WebSocket).
    pub fn for_platform(platform: &str) -> Option<Self> {
        match platform {
            "web" => Some(Self::WebPush),
            "ios" => Some(Self::Apns),
            "android" => Some(Self::Fcm),
            _ => None,
        }
    }
}

/// What a wake-up is about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PushKind {
    /// New important mail.
    Mail,
}

impl PushKind {
    /// The `t` value and `push_events.kind`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mail => "mail",
        }
    }
}

/// A 128-bit random event ID with no structure.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct EventId([u8; 16]);

impl EventId {
    /// A fresh ID from the OS random source.
    pub fn random() -> Result<Self, PushError> {
        let mut b = [0u8; 16];
        getrandom::fill(&mut b).map_err(|_| PushError::Randomness)?;
        Ok(EventId(b))
    }

    /// From stored bytes (`push_events.event_id`).
    pub fn from_slice(b: &[u8]) -> Option<Self> {
        b.try_into().ok().map(EventId)
    }

    /// The raw bytes.
    pub fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }

    /// The wire form: 22 characters base64url without padding.
    pub fn encode(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.0)
    }
}

impl fmt::Debug for EventId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "EventId({})", self.encode())
    }
}

/// Opt-in lock-screen detail. `Debug` redacts it.
#[derive(Clone, PartialEq, Eq)]
pub struct Preview {
    sender: String,
    subject: String,
}

impl Preview {
    /// A preview of `sender` and `subject`: control characters dropped, whitespace runs collapsed, cut to the limits.
    pub fn new(sender: &str, subject: &str) -> Self {
        Preview {
            sender: clean(sender, PREVIEW_SENDER_CHARS),
            subject: clean(subject, PREVIEW_SUBJECT_CHARS),
        }
    }

    /// The cleaned sender.
    pub fn sender(&self) -> &str {
        &self.sender
    }

    /// The cleaned subject.
    pub fn subject(&self) -> &str {
        &self.subject
    }
}

impl fmt::Debug for Preview {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Preview(<redacted>)")
    }
}

fn clean(s: &str, max: usize) -> String {
    let mut out = String::new();
    let mut n = 0;
    let mut space = false;
    for c in s.chars() {
        if c.is_control() || c.is_whitespace() {
            space = !out.is_empty();
            continue;
        }
        if n + usize::from(space) + 1 > max {
            break;
        }
        if space {
            out.push(' ');
            n += 1;
            space = false;
        }
        out.push(c);
        n += 1;
    }
    out
}

/// One wake-up.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WakeUp {
    /// Event ID (the same on every device of the user).
    pub event: EventId,
    /// Kind.
    pub kind: PushKind,
    /// Sender and subject, only with the user's consent.
    pub preview: Option<Preview>,
}

impl WakeUp {
    fn wake_object(&self) -> serde_json::Map<String, Value> {
        let mut o = serde_json::Map::new();
        o.insert("v".into(), json!(1));
        o.insert("e".into(), json!(self.event.encode()));
        o.insert("t".into(), json!(self.kind.as_str()));
        if let Some(p) = &self.preview {
            o.insert("p".into(), json!({"f": p.sender, "s": p.subject}));
        }
        o
    }

    /// The payload for `channel` (see the module docs). At most [`MAX_PAYLOAD`] bytes by construction.
    pub fn encode(&self, channel: PushChannel) -> Vec<u8> {
        let v = match channel {
            PushChannel::WebPush => Value::Object(self.wake_object()),
            PushChannel::Apns => {
                let mut aps = serde_json::Map::new();
                aps.insert("content-available".into(), json!(1));
                if let Some(p) = &self.preview {
                    aps.insert(
                        "alert".into(),
                        json!({"title": p.sender, "body": p.subject}),
                    );
                }
                let mut wake = self.wake_object();
                wake.remove("p");
                json!({"aps": aps, "towhom": wake})
            }
            PushChannel::Fcm => {
                let mut data = serde_json::Map::new();
                data.insert("v".into(), json!("1"));
                data.insert("e".into(), json!(self.event.encode()));
                data.insert("t".into(), json!(self.kind.as_str()));
                if let Some(p) = &self.preview {
                    data.insert("f".into(), json!(p.sender));
                    data.insert("s".into(), json!(p.subject));
                }
                json!({"data": data, "android": {"priority": "high"}})
            }
        };
        serde_json::to_vec(&v).expect("wake-ups serialize")
    }
}

/// A device's push subscription. Never logged: `Debug` shows only the channel.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "c", rename_all = "snake_case", deny_unknown_fields)]
pub enum Subscription {
    /// Web Push: the push service endpoint and the browser's keys (base64url).
    WebPush {
        /// HTTPS endpoint of the browser's push service.
        endpoint: String,
        /// The browser's P-256 public key (65 bytes uncompressed, base64url).
        p256dh: String,
        /// The 16-byte authentication secret (base64url).
        auth: String,
    },
    /// APNs device token (hex).
    Apns {
        /// Device token.
        token: String,
    },
    /// FCM registration token.
    Fcm {
        /// Registration token.
        token: String,
    },
}

impl fmt::Debug for Subscription {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Subscription({}, <redacted>)", self.channel().as_str())
    }
}

impl Subscription {
    /// The channel that delivers it.
    pub fn channel(&self) -> PushChannel {
        match self {
            Self::WebPush { .. } => PushChannel::WebPush,
            Self::Apns { .. } => PushChannel::Apns,
            Self::Fcm { .. } => PushChannel::Fcm,
        }
    }

    /// Shape check: an `https://` endpoint without credentials or fragment and keys of the right length; a hex APNs
    /// token; an FCM token of URL-safe characters (`:` allowed). Content-free error text.
    pub fn validate(&self) -> Result<(), PushError> {
        let bad = |why| Err(PushError::InvalidSubscription(why));
        match self {
            Self::WebPush {
                endpoint,
                p256dh,
                auth,
            } => {
                let rest = endpoint.strip_prefix("https://");
                let host = rest.and_then(|r| r.split(['/', '?']).next()).unwrap_or("");
                if endpoint.len() > MAX_ENDPOINT
                    || host.is_empty()
                    || host.contains('@')
                    || endpoint.contains('#')
                    || endpoint
                        .chars()
                        .any(|c| c.is_whitespace() || c.is_control())
                {
                    return bad("web push endpoint must be an https URL");
                }
                if URL_SAFE_NO_PAD
                    .decode(p256dh.trim_end_matches('='))
                    .map(|k| k.len() != 65 || k[0] != 4)
                    .unwrap_or(true)
                {
                    return bad("p256dh must be an uncompressed P-256 key");
                }
                if URL_SAFE_NO_PAD
                    .decode(auth.trim_end_matches('='))
                    .map(|k| k.len() != 16)
                    .unwrap_or(true)
                {
                    return bad("auth must be 16 bytes");
                }
                Ok(())
            }
            Self::Apns { token } => {
                if token.len() < 64
                    || token.len() > 200
                    || token.len() % 2 != 0
                    || !token.bytes().all(|b| b.is_ascii_hexdigit())
                {
                    return bad("apns token must be hex");
                }
                Ok(())
            }
            Self::Fcm { token } => {
                if token.is_empty()
                    || token.len() > MAX_DEVICE_TOKEN
                    || !token
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_:".contains(&b))
                {
                    return bad("fcm token has invalid characters");
                }
                Ok(())
            }
        }
    }

    /// Encrypts the subscription for `device` (the `devices.id` row) under `keys`.
    pub fn seal(&self, keys: &FieldKeyring, device: Uuid) -> Result<Vec<u8>, PushError> {
        let plain = Zeroizing::new(serde_json::to_vec(self).map_err(|_| PushError::Crypto)?);
        keys.encrypt(&FieldContext::new(TOKEN_COLUMN, device), &plain)
            .map_err(|_| PushError::Crypto)
    }

    /// Decrypts a stored subscription of `device`; fails for a value of another row, column or tenant.
    pub fn open(keys: &FieldKeyring, device: Uuid, envelope: &[u8]) -> Result<Self, PushError> {
        let plain = keys
            .decrypt(&FieldContext::new(TOKEN_COLUMN, device), envelope)
            .map_err(|_| PushError::Crypto)?;
        serde_json::from_slice(&plain).map_err(|_| PushError::Crypto)
    }
}

/// A push failure. Carries no token, endpoint or content.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PushError {
    /// The subscription is malformed (content-free reason).
    InvalidSubscription(&'static str),
    /// The platform has no push channel, or the subscription's channel is not the platform's.
    ChannelMismatch,
    /// Encryption or decryption failed.
    Crypto,
    /// The OS random source failed.
    Randomness,
    /// The database call failed.
    Database,
}

impl fmt::Display for PushError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidSubscription(why) => f.write_str(why),
            Self::ChannelMismatch => f.write_str("push channel does not match the platform"),
            Self::Crypto => f.write_str("push subscription crypto failed"),
            Self::Randomness => f.write_str("random source unavailable"),
            Self::Database => f.write_str("database"),
        }
    }
}

impl std::error::Error for PushError {}

impl From<sqlx::Error> for PushError {
    fn from(_: sqlx::Error) -> Self {
        Self::Database
    }
}

fn new_row_id() -> Result<Uuid, PushError> {
    let mut rand = [0u8; 16];
    getrandom::fill(&mut rand).map_err(|_| PushError::Randomness)?;
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(Uuid::v7(ms, u128::from_be_bytes(rand)))
}

/// Stores `subscription` for `user`'s device `device_id` (installation ID) on `platform`, inside the caller's tenant
/// transaction (RLS). Creates the device row if needed, re-activates a revoked one (the caller is authenticated)
/// and replaces any earlier subscription. Returns the `devices.id` row.
pub async fn register(
    conn: &mut PgConnection,
    keys: &FieldKeyring,
    user: UserId,
    device_id: &str,
    platform: &str,
    subscription: &Subscription,
) -> Result<Uuid, PushError> {
    subscription.validate()?;
    if device_id.is_empty() || device_id.len() > 128 {
        return Err(PushError::InvalidSubscription(
            "device_id must be 1-128 characters",
        ));
    }
    if PushChannel::for_platform(platform) != Some(subscription.channel()) {
        return Err(PushError::ChannelMismatch);
    }
    let organization = keys.organization();
    let existing: Option<String> = sqlx::query_scalar(
        "SELECT id::text FROM devices WHERE organization_id = $1::uuid AND user_id = $2::uuid AND device_id = $3
            FOR UPDATE",
    )
    .bind(organization.to_string())
    .bind(user.to_string())
    .bind(device_id)
    .fetch_optional(&mut *conn)
    .await?;
    let mut row = match existing {
        Some(id) => id.parse().map_err(|_| PushError::Database)?,
        None => new_row_id()?,
    };
    // Two attempts: a concurrent first registration may win the insert with another row ID, and the envelope is
    // bound to the row, so seal again for the winner's ID. On that conflict the statement leaves the winner's
    // subscription untouched (no error that would abort the transaction) and returns the winner's ID.
    for _ in 0..2 {
        let sealed = subscription.seal(keys, row)?;
        let stored: String = sqlx::query_scalar(
            "INSERT INTO devices (id, organization_id, user_id, device_id, platform, push_channel, push_token_enc,
                                  last_seen_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, now())
             ON CONFLICT ON CONSTRAINT devices_org_user_device_key DO UPDATE
                SET platform = CASE WHEN devices.id = EXCLUDED.id THEN EXCLUDED.platform ELSE devices.platform END,
                    push_channel = CASE WHEN devices.id = EXCLUDED.id THEN EXCLUDED.push_channel
                                        ELSE devices.push_channel END,
                    push_token_enc = CASE WHEN devices.id = EXCLUDED.id THEN EXCLUDED.push_token_enc
                                          ELSE devices.push_token_enc END,
                    last_seen_at = now(), revoked_at = NULL
             RETURNING id::text",
        )
        .bind(row.to_string())
        .bind(organization.to_string())
        .bind(user.to_string())
        .bind(device_id)
        .bind(platform)
        .bind(subscription.channel().as_str())
        .bind(sealed.as_slice())
        .fetch_one(&mut *conn)
        .await?;
        if stored == row.to_string() {
            return Ok(row);
        }
        row = stored.parse().map_err(|_| PushError::Database)?;
    }
    Err(PushError::Database)
}

/// Removes the push subscription of `user`'s device `device_id` (the device row stays). True when one was removed.
pub async fn unregister(
    conn: &mut PgConnection,
    organization: OrganizationId,
    user: UserId,
    device_id: &str,
) -> Result<bool, PushError> {
    let n = sqlx::query(
        "UPDATE devices SET push_channel = NULL, push_token_enc = NULL
          WHERE organization_id = $1::uuid AND user_id = $2::uuid AND device_id = $3 AND push_channel IS NOT NULL",
    )
    .bind(organization.to_string())
    .bind(user.to_string())
    .bind(device_id)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    Ok(n > 0)
}

/// Records `user`'s previews choice (append-only consent record; the newest one counts).
pub async fn record_previews_consent(
    conn: &mut PgConnection,
    organization: OrganizationId,
    user: UserId,
    granted: bool,
) -> Result<(), PushError> {
    sqlx::query(
        "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6)",
    )
    .bind(new_row_id()?.to_string())
    .bind(organization.to_string())
    .bind(user.to_string())
    .bind(PREVIEWS_PURPOSE)
    .bind(PREVIEWS_CONSENT_VERSION)
    .bind(if granted { "granted" } else { "withdrawn" })
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Whether `user`'s newest previews consent record in the organization is `granted` (none = not granted).
pub async fn previews_granted(
    conn: &mut PgConnection,
    organization: OrganizationId,
    user: UserId,
) -> Result<bool, PushError> {
    let status: Option<String> = sqlx::query_scalar(
        "SELECT status FROM consent_records
          WHERE organization_id = $1::uuid AND user_id = $2::uuid AND purpose = $3
          ORDER BY recorded_at DESC, id DESC LIMIT 1",
    )
    .bind(organization.to_string())
    .bind(user.to_string())
    .bind(PREVIEWS_PURPOSE)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(status.as_deref() == Some("granted"))
}

/// Whether the policies that apply to `user` let previews through: no enabled `notification_previews` policy aimed
/// at the whole organization, at `user`'s membership (scope `user`) or at a team that membership is in (scope
/// `team`), or every such policy says `{"allowed": true}` (anything else fails closed; a narrower `true` never lifts
/// a wider refusal).
pub async fn previews_allowed_by_policy(
    conn: &mut PgConnection,
    organization: OrganizationId,
    user: UserId,
) -> Result<bool, PushError> {
    let blocked: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM policies p
                         WHERE p.organization_id = $1::uuid
                           AND p.kind = 'notification_previews' AND p.enabled AND p.deleted_at IS NULL
                           AND p.document -> 'allowed' IS DISTINCT FROM 'true'::jsonb
                           AND (p.scope = 'organization'
                                OR (p.scope = 'user' AND EXISTS (
                                        SELECT 1 FROM memberships m
                                         WHERE m.id = p.membership_id AND m.organization_id = $1::uuid
                                           AND m.user_id = $2::uuid))
                                OR (p.scope = 'team' AND EXISTS (
                                        SELECT 1 FROM team_members tm
                                          JOIN memberships m ON m.id = tm.membership_id
                                                            AND m.organization_id = tm.organization_id
                                         WHERE tm.team_id = p.team_id AND tm.organization_id = $1::uuid
                                           AND m.user_id = $2::uuid))))",
    )
    .bind(organization.to_string())
    .bind(user.to_string())
    .fetch_one(&mut *conn)
    .await?;
    Ok(!blocked)
}

/// A gateway's answer for one delivery.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Delivery {
    /// The push service accepted it (not proof of display).
    Accepted,
    /// The endpoint or token is no longer valid (Web Push 404/410, APNs `Unregistered`, FCM `UNREGISTERED`).
    Gone,
    /// Any other refusal or a transport failure; not retried.
    Failed,
}

/// The outcome of one device in a dispatch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttemptOutcome {
    /// The gateway answered.
    Delivered(Delivery),
    /// No gateway is configured for the device's channel.
    Unavailable,
    /// The stored subscription did not decrypt (left in place; the client registers again).
    Undecryptable,
    /// The device was unregistered, revoked or registered again while the dispatch ran: nothing was sent.
    Withdrawn,
}

/// The future a gateway returns.
pub type DeliverFuture<'a> = Pin<Box<dyn Future<Output = Delivery> + Send + 'a>>;

/// Sends one payload to one subscription. Implementations bound their own time and never log the subscription or
/// the payload.
pub trait PushGateway: Send + Sync {
    /// Delivers `payload` (already encoded for the channel by [`WakeUp::encode`]) to `subscription`.
    fn deliver<'a>(
        &'a self,
        subscription: &'a Subscription,
        payload: &'a [u8],
    ) -> DeliverFuture<'a>;
}

/// The configured gateway of each channel.
#[derive(Clone, Default)]
pub struct PushGateways {
    /// Web Push sender (the instance's VAPID key).
    pub web_push: Option<Arc<dyn PushGateway>>,
    /// APNs sender (official app identity, M07).
    pub apns: Option<Arc<dyn PushGateway>>,
    /// FCM sender (official app identity, M08).
    pub fcm: Option<Arc<dyn PushGateway>>,
}

impl fmt::Debug for PushGateways {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PushGateways")
            .field("web_push", &self.web_push.is_some())
            .field("apns", &self.apns.is_some())
            .field("fcm", &self.fcm.is_some())
            .finish()
    }
}

impl PushGateways {
    fn get(&self, channel: PushChannel) -> Option<&Arc<dyn PushGateway>> {
        match channel {
            PushChannel::WebPush => self.web_push.as_ref(),
            PushChannel::Apns => self.apns.as_ref(),
            PushChannel::Fcm => self.fcm.as_ref(),
        }
    }
}

/// A recording gateway: answers [`Delivery::Accepted`] unless an answer is set for a subscription, and keeps every
/// payload it was given (for tests and for builds without real push credentials).
#[derive(Debug, Default)]
pub struct MockGateway {
    answers: Mutex<HashMap<String, Delivery>>,
    sent: Mutex<Vec<(Subscription, Vec<u8>)>>,
}

impl MockGateway {
    /// A gateway that accepts everything.
    pub fn new() -> Arc<Self> {
        Arc::new(MockGateway::default())
    }

    fn key(s: &Subscription) -> String {
        match s {
            Subscription::WebPush { endpoint, .. } => endpoint.clone(),
            Subscription::Apns { token } | Subscription::Fcm { token } => token.clone(),
        }
    }

    /// Answers `answer` for `subscription` from now on.
    pub fn answer(&self, subscription: &Subscription, answer: Delivery) {
        self.answers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(Self::key(subscription), answer);
    }

    /// Every `(subscription, payload)` delivered so far, in order.
    pub fn sent(&self) -> Vec<(Subscription, Vec<u8>)> {
        self.sent.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

impl PushGateway for MockGateway {
    fn deliver<'a>(
        &'a self,
        subscription: &'a Subscription,
        payload: &'a [u8],
    ) -> DeliverFuture<'a> {
        let answer = self
            .answers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&Self::key(subscription))
            .copied()
            .unwrap_or(Delivery::Accepted);
        self.sent
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((subscription.clone(), payload.to_vec()));
        Box::pin(std::future::ready(answer))
    }
}

/// One device attempt of a dispatch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attempt {
    /// The recipient.
    pub user: UserId,
    /// The `devices.id` row.
    pub device: Uuid,
    /// Its channel.
    pub channel: PushChannel,
    /// The event ID sent.
    pub event: EventId,
    /// What happened.
    pub outcome: AttemptOutcome,
}

/// What one [`dispatch`] did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DispatchReport {
    /// Users who got a new push event (one event ID each).
    pub events: Vec<(UserId, EventId)>,
    /// Users skipped because the message was already pushed to them.
    pub already_pushed: usize,
    /// Every device attempt.
    pub attempts: Vec<Attempt>,
}

struct Planned {
    event_row: Uuid,
    user: UserId,
    event: EventId,
    preview: Option<Preview>,
    devices: Vec<(Uuid, PushChannel, Vec<u8>)>,
}

fn parse<T: std::str::FromStr>(s: &str) -> Result<T, PushError> {
    s.parse().map_err(|_| PushError::Database)
}

/// Decrypts the preview of `message` (sender, subject); `None` when anything is missing or does not decrypt.
async fn load_preview(
    conn: &mut PgConnection,
    keys: &FieldKeyring,
    message: MessageId,
) -> Result<Option<Preview>, PushError> {
    let subject: Option<Option<Vec<u8>>> =
        sqlx::query_scalar("SELECT subject_enc FROM messages WHERE id = $1::uuid")
            .bind(message.to_string())
            .fetch_optional(&mut *conn)
            .await?;
    let from = sqlx::query(
        "SELECT id::text, address_enc, display_name_enc FROM participants
          WHERE message_id = $1::uuid AND role = 'from' ORDER BY position LIMIT 1",
    )
    .bind(message.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    let text = |column: &str, row: Uuid, enc: &[u8]| {
        keys.decrypt(&FieldContext::new(column, row), enc)
            .ok()
            .and_then(|p| String::from_utf8(p.to_vec()).ok())
    };
    let subject = match subject.flatten() {
        Some(enc) => match text("messages.subject_enc", message.uuid(), &enc) {
            Some(s) => s,
            None => return Ok(None),
        },
        None => String::new(),
    };
    let Some(from) = from else {
        return Ok(None);
    };
    let pid: Uuid = parse(&from.get::<String, _>(0))?;
    let name = from
        .get::<Option<Vec<u8>>, _>(2)
        .and_then(|enc| text("participants.display_name_enc", pid, &enc))
        .filter(|n| !n.trim().is_empty());
    let sender = match name {
        Some(n) => n,
        None => match text("participants.address_enc", pid, &from.get::<Vec<u8>, _>(1)) {
            Some(a) => a,
            None => return Ok(None),
        },
    };
    Ok(Some(Preview::new(&sender, &subject)))
}

/// Session filter on a `devices` row: the row's user holds a live sign-in session on that installation ID. RLS on
/// `auth_sessions` needs `towhom.user_id` = that user in the transaction ([`enter_user`]).
macro_rules! signed_in {
    () => {
        "EXISTS (SELECT 1 FROM auth_sessions s
                  WHERE s.user_id = devices.user_id AND s.device_id = devices.device_id
                    AND s.revoked_at IS NULL AND s.expires_at > now())"
    };
}

/// Sets the transaction's `towhom.user_id` to `user` (auth sessions are user-owned rows) and returns the previous
/// value for [`set_user`] to put back; the organization scope is unchanged. A failing statement in between aborts the
/// whole transaction, so the setting never outlives an error.
async fn enter_user(conn: &mut PgConnection, user: UserId) -> Result<String, PushError> {
    let previous: String =
        sqlx::query_scalar("SELECT coalesce(current_setting('towhom.user_id', true), '')")
            .fetch_one(&mut *conn)
            .await?;
    set_user(conn, user.to_string()).await?;
    Ok(previous)
}

/// Sets the transaction's `towhom.user_id` to `value` (the previous value from [`enter_user`]).
async fn set_user(conn: &mut PgConnection, value: String) -> Result<(), PushError> {
    sqlx::query("SELECT set_config('towhom.user_id', $1, true)")
        .bind(value)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// The push targets of `user` in `organization`: device rows (`devices.id`, channel, sealed subscription) that hold
/// a subscription, are not revoked, and on which the user is still signed in (a live, unexpired session with that
/// installation ID). Runs in the caller's organization-scoped transaction.
pub async fn live_devices(
    conn: &mut PgConnection,
    organization: OrganizationId,
    user: UserId,
) -> Result<Vec<(Uuid, PushChannel, Vec<u8>)>, PushError> {
    let previous = enter_user(conn, user).await?;
    let rows: Vec<(String, String, Vec<u8>)> = sqlx::query_as(concat!(
        "SELECT id::text, push_channel, push_token_enc FROM devices
          WHERE organization_id = $1::uuid AND user_id = $2::uuid AND revoked_at IS NULL
            AND push_channel IS NOT NULL AND ",
        signed_in!(),
        " ORDER BY id"
    ))
    .bind(organization.to_string())
    .bind(user.to_string())
    .fetch_all(&mut *conn)
    .await?;
    set_user(conn, previous).await?;
    rows.into_iter()
        .map(|(id, channel, enc)| {
            let channel = PushChannel::parse(&channel).ok_or(PushError::Database)?;
            Ok((parse(&id)?, channel, enc))
        })
        .collect()
}

/// Whether `user`'s device row `device` still holds the subscription `enc` (not revoked, not removed, not
/// replaced) and the user is still signed in on it — checked right before each delivery.
pub async fn still_deliverable(
    conn: &mut PgConnection,
    organization: OrganizationId,
    user: UserId,
    device: Uuid,
    enc: &[u8],
) -> Result<bool, PushError> {
    let previous = enter_user(conn, user).await?;
    let live: bool = sqlx::query_scalar(concat!(
        "SELECT EXISTS (SELECT 1 FROM devices
                         WHERE id = $1::uuid AND organization_id = $2::uuid AND user_id = $3::uuid
                           AND revoked_at IS NULL AND push_token_enc = $4 AND ",
        signed_in!(),
        ")"
    ))
    .bind(device.to_string())
    .bind(organization.to_string())
    .bind(user.to_string())
    .bind(enc)
    .fetch_one(&mut *conn)
    .await?;
    set_user(conn, previous).await?;
    Ok(live)
}

/// Whether `device` still holds the subscription `enc` (not revoked, not removed, not replaced, user still signed in
/// on it) and, when
/// `preview` is asked, whether `user` still allows previews (own consent and organization policy).
async fn still_current(
    pool: &PgPool,
    organization: OrganizationId,
    user: UserId,
    device: Uuid,
    enc: &[u8],
    preview: bool,
) -> Result<(bool, bool), PushError> {
    let mut tx = tenancy::scoped(pool, organization, None).await?;
    let live = still_deliverable(&mut tx, organization, user, device, enc).await?;
    let previews = preview
        && previews_allowed_by_policy(&mut tx, organization, user).await?
        && previews_granted(&mut tx, organization, user).await?;
    tx.commit().await?;
    Ok((live, previews))
}

/// Pushes `message` of `account` to every member whose decision for it is `important` and who still holds a live
/// grant on the account, on all of their live devices (see the module docs). Runs as the system in the
/// organization's scope (RLS); `keys` must be the organization's field keyring. Network I/O happens after the event
/// rows are committed; gateway answers update the counters and clear `gone` subscriptions.
pub async fn dispatch(
    pool: &PgPool,
    keys: &FieldKeyring,
    gateways: &PushGateways,
    account: MailboxAccountId,
    message: MessageId,
) -> Result<DispatchReport, PushError> {
    let organization = keys.organization();
    let mut report = DispatchReport::default();
    let mut planned = Vec::new();
    {
        let mut tx = tenancy::scoped(pool, organization, None).await?;
        let recipients: Vec<(String, String)> = sqlx::query_as(
            "SELECT p.user_id::text, m.id::text
               FROM priorities p
               JOIN messages msg ON msg.id = p.message_id AND msg.deleted_at IS NULL
               JOIN memberships m ON m.organization_id = p.organization_id AND m.user_id = p.user_id
                                 AND m.status = 'active' AND m.deleted_at IS NULL
              WHERE p.message_id = $1::uuid AND p.mailbox_account_id = $2::uuid AND p.decision = 'important'
              ORDER BY p.user_id",
        )
        .bind(message.to_string())
        .bind(account.to_string())
        .fetch_all(&mut *tx)
        .await?;
        for (user, membership) in recipients {
            let user: UserId = parse(&user)?;
            let membership: MembershipId = parse(&membership)?;
            if !crate::live::has_grant(&mut tx, account, membership).await? {
                continue;
            }
            let event = EventId::random()?;
            let row = new_row_id()?;
            let inserted: Option<String> = sqlx::query_scalar(
                "INSERT INTO push_events (id, organization_id, user_id, mailbox_account_id, message_id, kind, event_id)
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7)
                 ON CONFLICT ON CONSTRAINT push_events_user_message_kind_key DO NOTHING
                 RETURNING id::text",
            )
            .bind(row.to_string())
            .bind(organization.to_string())
            .bind(user.to_string())
            .bind(account.to_string())
            .bind(message.to_string())
            .bind(PushKind::Mail.as_str())
            .bind(event.as_bytes().as_slice())
            .fetch_optional(&mut *tx)
            .await?;
            if inserted.is_none() {
                report.already_pushed += 1;
                continue;
            }
            let preview = if previews_allowed_by_policy(&mut tx, organization, user).await?
                && previews_granted(&mut tx, organization, user).await?
            {
                load_preview(&mut tx, keys, message).await?
            } else {
                None
            };
            let devices = live_devices(&mut tx, organization, user).await?;
            report.events.push((user, event));
            planned.push(Planned {
                event_row: row,
                user,
                event,
                preview,
                devices,
            });
        }
        tx.commit().await?;
    }

    let mut gone = Vec::new();
    let mut counts = Vec::with_capacity(planned.len());
    for p in &planned {
        let mut wake = WakeUp {
            event: p.event,
            kind: PushKind::Mail,
            preview: p.preview.clone(),
        };
        let (mut attempted, mut accepted) = (0i32, 0i32);
        for (device, channel, enc) in &p.devices {
            let outcome = match (
                gateways.get(*channel),
                Subscription::open(keys, *device, enc),
            ) {
                (None, _) => AttemptOutcome::Unavailable,
                (Some(_), Err(_)) => AttemptOutcome::Undecryptable,
                (Some(_), Ok(sub)) if sub.channel() != *channel => AttemptOutcome::Undecryptable,
                (Some(g), Ok(sub)) => 'deliver: {
                    // Gateway calls take time: a withdrawal or unregistration made meanwhile applies to every
                    // delivery that has not started yet (checked again right before each one).
                    let (live, previews) = still_current(
                        pool,
                        organization,
                        p.user,
                        *device,
                        enc,
                        wake.preview.is_some(),
                    )
                    .await?;
                    if !previews {
                        wake.preview = None;
                    }
                    if !live {
                        break 'deliver AttemptOutcome::Withdrawn;
                    }
                    attempted += 1;
                    let d = g.deliver(&sub, &wake.encode(*channel)).await;
                    match d {
                        Delivery::Accepted => accepted += 1,
                        Delivery::Gone => gone.push((*device, enc.clone())),
                        Delivery::Failed => {}
                    }
                    AttemptOutcome::Delivered(d)
                }
            };
            report.attempts.push(Attempt {
                user: p.user,
                device: *device,
                channel: *channel,
                event: p.event,
                outcome,
            });
        }
        counts.push((p.event_row, attempted, accepted));
    }

    if !counts.is_empty() {
        let mut tx = tenancy::scoped(pool, organization, None).await?;
        for (row, attempted, accepted) in counts {
            sqlx::query("UPDATE push_events SET attempted = $2, accepted = $3 WHERE id = $1::uuid")
                .bind(row.to_string())
                .bind(attempted)
                .bind(accepted)
                .execute(&mut *tx)
                .await?;
        }
        for (device, enc) in gone {
            // Only the subscription that was refused: a newer registration of the device stays.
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
    Ok(report)
}
