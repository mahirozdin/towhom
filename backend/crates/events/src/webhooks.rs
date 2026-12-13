// SPDX-License-Identifier: AGPL-3.0-only
//! Webhook events: envelope, signature, secrets, validation challenge, retry schedule and the transport port
//! (P14.05; blueprint §13.4; ADR-0011, ADR-0007; I-06, I-09, I-11; docs/api/webhooks.md).
//!
//! * **Events** ([`EVENT_TYPES`], [`envelope`]): `{id, type, schema_version, occurred_at, account_id?, sequence,
//!   data}` with minimal metadata only — IDs, revisions, codes, flags and times, never a body, subject, address or
//!   attachment (I-06). The JSON Schema is `contracts/event-schemas/webhook-event.v1.schema.json`.
//! * **Signature** ([`signature_header`], [`verify`]): `ToWhom-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>]`,
//!   each `v1` the HMAC-SHA256 under one endpoint secret over `<t>.` followed by the raw body. While a rotated
//!   secret overlaps ([`ROTATION_OVERLAP_S`]) both secrets sign, the new one first; a consumer accepts any match
//!   inside [`SIGNATURE_TOLERANCE_S`] and dedupes by the event ID (at-least-once delivery).
//! * **Secrets** ([`WebhookKeyring`]): an endpoint secret is derived, never stored: HMAC-SHA256 under the
//!   operator's webhook root key over the domain separator, organization, endpoint and secret generation. The
//!   database holds only the reference `gen:<n>` ([`secret_ref`]); rotating moves to the next generation. The
//!   secret is shown once, when it is created or rotated.
//! * **Challenge** ([`challenge_body`], [`challenge_answered`]): before an endpoint is stored, the backend POSTs
//!   `{"type":"webhook.challenge","challenge":"<random>"}` to it; the endpoint must answer `2xx` with the
//!   challenge value as the whole body or as `{"challenge": "<value>"}`.
//! * **Retries** ([`retry_delay_s`]): jittered exponential backoff (30 s doubling, at most 6 h, ±20 %) for
//!   [`MAX_ATTEMPTS`] attempts; after the last the delivery is dead (dead letter, manual replay).
//! * **Transport** ([`WebhookTransport`]): one POST, no redirect followed, a bounded answer. The production
//!   implementation goes through the SSRF egress guard (`service::webhook_http`).

use std::fmt;
use std::future::Future;
use std::pin::Pin;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use domain::id::{OrganizationId, Uuid};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use zeroize::Zeroizing;

type HmacSha256 = Hmac<Sha256>;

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

/// Type of the validation challenge request (not an event: never stored, never retried).
pub const CHALLENGE_TYPE: &str = "webhook.challenge";
/// Header with the signature.
pub const SIGNATURE_HEADER: &str = "towhom-signature";
/// Header with the event ID (the consumer's dedupe key).
pub const EVENT_ID_HEADER: &str = "towhom-event-id";
/// Header with the delivery ID.
pub const DELIVERY_ID_HEADER: &str = "towhom-delivery-id";
/// Largest gap between a signature's time and the consumer's clock that [`verify`] accepts (seconds).
pub const SIGNATURE_TOLERANCE_S: i64 = 300;
/// How long the previous secret still signs after a rotation (seconds).
pub const ROTATION_OVERLAP_S: i64 = 86_400;
/// Attempts before a delivery is dead.
pub const MAX_ATTEMPTS: i32 = 8;
/// First retry delay (seconds).
pub const RETRY_BASE_S: i64 = 30;
/// Longest retry delay (seconds).
pub const RETRY_MAX_S: i64 = 21_600;
/// Prefix of a displayed endpoint secret.
pub const SECRET_PREFIX: &str = "whsec_";
/// Largest answer body read from an endpoint (bytes): enough for the challenge, nothing else is kept.
pub const MAX_RESPONSE_BYTES: usize = 1024;

/// Domain separator of the endpoint secret derivation.
const SECRET_CONTEXT: &[u8] = b"towhom.webhook-secret.v1";

/// Whether `name` is a webhook event type.
pub fn is_event_type(name: &str) -> bool {
    EVENT_TYPES.contains(&name)
}

/// One endpoint secret (32 bytes). `Debug` never shows it.
#[derive(Clone)]
pub struct WebhookSecret(Zeroizing<[u8; 32]>);

impl WebhookSecret {
    /// The raw key bytes (the HMAC key).
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// The displayed form `whsec_<base64url>`, shown once to the endpoint's owner.
    pub fn expose(&self) -> Zeroizing<String> {
        Zeroizing::new(format!(
            "{SECRET_PREFIX}{}",
            URL_SAFE_NO_PAD.encode(self.0.as_slice())
        ))
    }

    /// Parses a displayed secret (consumer side, tests).
    pub fn parse(displayed: &str) -> Option<Self> {
        let raw = URL_SAFE_NO_PAD
            .decode(displayed.strip_prefix(SECRET_PREFIX)?)
            .ok()?;
        let bytes: [u8; 32] = raw.try_into().ok()?;
        Some(Self(Zeroizing::new(bytes)))
    }
}

impl fmt::Debug for WebhookSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("WebhookSecret(..)")
    }
}

/// Derives endpoint secrets from the operator's webhook root key (secret store). Nothing secret is stored.
pub struct WebhookKeyring {
    root: Zeroizing<[u8; 32]>,
}

impl WebhookKeyring {
    /// A keyring over `root` (32 bytes from the secret store).
    pub fn new(root: [u8; 32]) -> Self {
        Self {
            root: Zeroizing::new(root),
        }
    }

    /// The secret of `endpoint` in `organization` at `generation`.
    pub fn secret(
        &self,
        organization: OrganizationId,
        endpoint: Uuid,
        generation: u32,
    ) -> WebhookSecret {
        let mut mac = <HmacSha256 as KeyInit>::new_from_slice(self.root.as_slice())
            .expect("HMAC takes any key length");
        mac.update(SECRET_CONTEXT);
        mac.update(organization.to_string().as_bytes());
        mac.update(b"|");
        mac.update(endpoint.to_string().as_bytes());
        mac.update(b"|");
        mac.update(&generation.to_be_bytes());
        WebhookSecret(Zeroizing::new(mac.finalize().into_bytes().into()))
    }
}

impl fmt::Debug for WebhookKeyring {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("WebhookKeyring(..)")
    }
}

/// The stored reference of a secret generation (`webhook_endpoints.secret_ref`): `gen:<n>`, never key material.
pub fn secret_ref(generation: u32) -> String {
    format!("gen:{generation}")
}

/// Parses [`secret_ref`]; `None` for anything else (an endpoint whose secret cannot be derived is not delivered).
pub fn parse_secret_ref(reference: &str) -> Option<u32> {
    let n: u32 = reference.strip_prefix("gen:")?.parse().ok()?;
    (n >= 1).then_some(n)
}

/// HMAC-SHA256 under `secret` over `<timestamp_s>.` and `body`.
pub fn sign(secret: &WebhookSecret, timestamp_s: i64, body: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as KeyInit>::new_from_slice(secret.as_bytes())
        .expect("HMAC takes any key length");
    mac.update(timestamp_s.to_string().as_bytes());
    mac.update(b".");
    mac.update(body);
    mac.finalize().into_bytes().into()
}

/// The `ToWhom-Signature` value: `t=<timestamp_s>` and one `v1=<hex>` per secret, in the given order.
pub fn signature_header(secrets: &[&WebhookSecret], timestamp_s: i64, body: &[u8]) -> String {
    let mut out = format!("t={timestamp_s}");
    for s in secrets {
        out.push_str(",v1=");
        out.push_str(&hex(&sign(s, timestamp_s, body)));
    }
    out
}

/// Why a consumer refuses a signed request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignatureError {
    /// The header is not `t=…,v1=…`.
    Malformed,
    /// The signature time is outside the tolerance (replayed or delayed).
    OutsideTolerance,
    /// No `v1` matches the secret.
    Mismatch,
}

/// Checks a `ToWhom-Signature` value against `secret` over the raw `body` at `now_s` (consumer side; the
/// reference implementation for docs/api/webhooks.md). Constant-time tag comparison.
pub fn verify(
    header: &str,
    secret: &WebhookSecret,
    body: &[u8],
    now_s: i64,
    tolerance_s: i64,
) -> Result<(), SignatureError> {
    let mut timestamp = None;
    let mut tags = Vec::new();
    for part in header.split(',') {
        let (k, v) = part
            .trim()
            .split_once('=')
            .ok_or(SignatureError::Malformed)?;
        match k {
            "t" => {
                timestamp = Some(v.parse::<i64>().map_err(|_| SignatureError::Malformed)?);
            }
            "v1" => tags.push(unhex(v).ok_or(SignatureError::Malformed)?),
            _ => {}
        }
    }
    let t = timestamp.ok_or(SignatureError::Malformed)?;
    if tags.is_empty() {
        return Err(SignatureError::Malformed);
    }
    if (now_s - t).abs() > tolerance_s {
        return Err(SignatureError::OutsideTolerance);
    }
    for tag in tags {
        let mut mac = <HmacSha256 as KeyInit>::new_from_slice(secret.as_bytes())
            .expect("HMAC takes any key length");
        mac.update(t.to_string().as_bytes());
        mac.update(b".");
        mac.update(body);
        if mac.verify_slice(&tag).is_ok() {
            return Ok(());
        }
    }
    Err(SignatureError::Mismatch)
}

/// The event envelope's fields (metadata only).
#[derive(Clone, Debug, PartialEq)]
pub struct Envelope<'a> {
    /// Stable event ID (the consumer's dedupe key; the same on every retry and replay).
    pub id: Uuid,
    /// One of [`EVENT_TYPES`].
    pub event_type: &'a str,
    /// RFC 3339 UTC time the event happened.
    pub occurred_at: &'a str,
    /// The account the event is about, if any.
    pub account_id: Option<&'a str>,
    /// Monotonic sequence (gaps allowed; best-effort per-account ordering).
    pub sequence: i64,
    /// The type's metadata.
    pub data: &'a Value,
}

/// The JSON body of one event delivery.
pub fn envelope(e: &Envelope<'_>) -> Vec<u8> {
    let mut v = json!({
        "id": e.id.to_string(),
        "type": e.event_type,
        "schema_version": SCHEMA_VERSION,
        "occurred_at": e.occurred_at,
        "sequence": e.sequence,
        "data": e.data,
    });
    if let Some(a) = e.account_id {
        v["account_id"] = Value::String(a.to_owned());
    }
    serde_json::to_vec(&v).unwrap_or_else(|_| unreachable!("a JSON value always serializes"))
}

/// A fresh challenge value: 32 random bytes, base64url.
pub fn new_challenge() -> Result<String, TransportError> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|_| TransportError::Failed)?;
    Ok(URL_SAFE_NO_PAD.encode(b))
}

/// The JSON body of the validation challenge.
pub fn challenge_body(challenge: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({"type": CHALLENGE_TYPE, "challenge": challenge}))
        .unwrap_or_else(|_| unreachable!("a JSON value always serializes"))
}

/// Whether an endpoint's answer body echoes `challenge` (the whole body, trimmed, or `{"challenge": …}`).
pub fn challenge_answered(body: &[u8], challenge: &str) -> bool {
    let Ok(text) = std::str::from_utf8(body) else {
        return false;
    };
    let text = text.trim();
    if text == challenge {
        return true;
    }
    serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|v| {
            v.get("challenge")
                .and_then(Value::as_str)
                .map(|c| c == challenge)
        })
        .unwrap_or(false)
}

/// Seconds until the next attempt after `attempts` failed ones, with `jitter` (any number; its remainder picks a
/// point in ±20 %). `None` once [`MAX_ATTEMPTS`] are used: the delivery is dead.
pub fn retry_delay_s(attempts: i32, jitter: u32) -> Option<i64> {
    if attempts >= MAX_ATTEMPTS {
        return None;
    }
    let exp = attempts.clamp(1, 30) - 1;
    let base = RETRY_BASE_S
        .saturating_mul(1i64 << exp.min(20))
        .min(RETRY_MAX_S);
    let factor = 800 + i64::from(jitter % 401);
    Some((base * factor / 1000).max(1))
}

/// One POST to an endpoint.
#[derive(Clone, Debug)]
pub struct WebhookRequest<'a> {
    /// The endpoint URL (decrypted for this request only; never logged).
    pub url: &'a str,
    /// Extra headers (signature, IDs).
    pub headers: Vec<(&'static str, String)>,
    /// The JSON body.
    pub body: &'a [u8],
}

/// The endpoint's answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebhookResponse {
    /// HTTP status.
    pub status: u16,
    /// At most [`MAX_RESPONSE_BYTES`] of the body (read only for the challenge; never stored).
    pub body: Vec<u8>,
}

/// Why a POST did not get an answer. Carries no URL, host or address.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransportError {
    /// The SSRF egress guard refused the target (private, loopback, link-local, metadata, bad scheme or URL).
    Refused,
    /// Connecting, TLS, the exchange or the deadline failed.
    Failed,
}

impl TransportError {
    /// Stable code (delivery log).
    pub fn code(self) -> &'static str {
        match self {
            Self::Refused => "target_refused",
            Self::Failed => "network_error",
        }
    }
}

/// A transport future.
pub type TransportFuture<'a> =
    Pin<Box<dyn Future<Output = Result<WebhookResponse, TransportError>> + Send + 'a>>;

/// Delivers one webhook POST: resolves and checks the target on every call (no cache), follows no redirect and
/// reads a bounded answer.
pub trait WebhookTransport: Send + Sync {
    /// POSTs `request`.
    fn post<'a>(&'a self, request: &'a WebhookRequest<'a>) -> TransportFuture<'a>;
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn org() -> OrganizationId {
        "01900000-0000-7000-8000-00000000a0a0".parse().expect("org")
    }

    fn endpoint() -> Uuid {
        "01900000-0000-7000-8000-0000000fc001".parse().expect("id")
    }

    #[test]
    fn secrets_differ_by_generation_endpoint_and_organization() {
        let k = WebhookKeyring::new([9; 32]);
        let a = k.secret(org(), endpoint(), 1);
        assert_eq!(a.as_bytes(), k.secret(org(), endpoint(), 1).as_bytes());
        assert_ne!(a.as_bytes(), k.secret(org(), endpoint(), 2).as_bytes());
        let other: Uuid = "01900000-0000-7000-8000-0000000fc002".parse().expect("id");
        assert_ne!(a.as_bytes(), k.secret(org(), other, 1).as_bytes());
        let b_org: OrganizationId = "01900000-0000-7000-8000-00000000b0b0".parse().expect("org");
        assert_ne!(a.as_bytes(), k.secret(b_org, endpoint(), 1).as_bytes());
        assert_ne!(
            a.as_bytes(),
            WebhookKeyring::new([8; 32])
                .secret(org(), endpoint(), 1)
                .as_bytes()
        );
        let shown = a.expose();
        assert!(shown.starts_with(SECRET_PREFIX));
        assert_eq!(
            WebhookSecret::parse(&shown).map(|s| *s.as_bytes()),
            Some(*a.as_bytes())
        );
        assert!(!format!("{a:?}").contains(&shown[SECRET_PREFIX.len()..]));
        assert_eq!(parse_secret_ref(&secret_ref(3)), Some(3));
        for bad in ["gen:0", "gen:", "whsec-1", "gen:-1", ""] {
            assert_eq!(parse_secret_ref(bad), None, "{bad}");
        }
    }

    #[test]
    fn signature_round_trip_tamper_tolerance_and_rotation() {
        let k = WebhookKeyring::new([1; 32]);
        let old = k.secret(org(), endpoint(), 1);
        let new = k.secret(org(), endpoint(), 2);
        let body = br#"{"id":"e","type":"grant.revoked"}"#;
        let header = signature_header(&[&new, &old], 1_000, body);
        assert!(header.starts_with("t=1000,v1="));
        assert_eq!(header.matches("v1=").count(), 2);
        // Either secret verifies during the overlap.
        assert_eq!(verify(&header, &new, body, 1_100, 300), Ok(()));
        assert_eq!(verify(&header, &old, body, 1_100, 300), Ok(()));
        // A tampered body, another secret, a stale or future time, a malformed header fail.
        assert_eq!(
            verify(&header, &new, b"{}", 1_100, 300),
            Err(SignatureError::Mismatch)
        );
        let third = k.secret(org(), endpoint(), 3);
        assert_eq!(
            verify(&header, &third, body, 1_100, 300),
            Err(SignatureError::Mismatch)
        );
        assert_eq!(
            verify(&header, &new, body, 1_301, 300),
            Err(SignatureError::OutsideTolerance)
        );
        assert_eq!(
            verify(&header, &new, body, 699, 300),
            Err(SignatureError::OutsideTolerance)
        );
        for bad in ["", "v1=00", "t=1000", "t=x,v1=00", "t=1000,v1=zz"] {
            assert_eq!(
                verify(bad, &new, body, 1_000, 300),
                Err(SignatureError::Malformed),
                "{bad}"
            );
        }
        // The timestamp is bound: moving it breaks the tag.
        let moved = header.replacen("t=1000", "t=1001", 1);
        assert_eq!(
            verify(&moved, &new, body, 1_001, 300),
            Err(SignatureError::Mismatch)
        );
    }

    #[test]
    fn known_vector() {
        // HMAC-SHA256(key = 32 × 0x01, "1700000000.{}") — computed independently with Python's hmac module.
        let s = WebhookSecret(Zeroizing::new([1; 32]));
        assert_eq!(
            hex(&sign(&s, 1_700_000_000, b"{}")),
            "a690115105a3eee9b47d6123cad394cb56f2fc0d77094ae48169ee63dfb120e2"
        );
    }

    #[test]
    fn envelope_carries_metadata_only() {
        let data = json!({"approval_id": "a1", "action": "send", "decision": "approved"});
        let id: Uuid = "01900000-0000-7000-8000-0000000fe001".parse().expect("id");
        let body = envelope(&Envelope {
            id,
            event_type: "approval.decided",
            occurred_at: "2026-12-13T10:00:00Z",
            account_id: Some("01900000-0000-7000-8000-00000001a001"),
            sequence: 7,
            data: &data,
        });
        let v: Value = serde_json::from_slice(&body).expect("json");
        assert_eq!(v["id"], id.to_string());
        assert_eq!(v["type"], "approval.decided");
        assert_eq!(v["schema_version"], 1);
        assert_eq!(v["sequence"], 7);
        assert_eq!(v["account_id"], "01900000-0000-7000-8000-00000001a001");
        assert_eq!(v["data"], data);
        let mut keys: Vec<&str> = v
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "account_id",
                "data",
                "id",
                "occurred_at",
                "schema_version",
                "sequence",
                "type"
            ]
        );
        let none = envelope(&Envelope {
            account_id: None,
            ..Envelope {
                id,
                event_type: "grant.revoked",
                occurred_at: "2026-12-13T10:00:00Z",
                account_id: None,
                sequence: 8,
                data: &json!({"grant_id": "g"}),
            }
        });
        let v: Value = serde_json::from_slice(&none).expect("json");
        assert!(v.get("account_id").is_none());
    }

    #[test]
    fn challenge_echo() {
        let c = new_challenge().expect("random");
        assert_eq!(c.len(), 43);
        assert_ne!(c, new_challenge().expect("random"));
        let body: Value = serde_json::from_slice(&challenge_body(&c)).expect("json");
        assert_eq!(body, json!({"type": "webhook.challenge", "challenge": c}));
        assert!(challenge_answered(c.as_bytes(), &c));
        assert!(challenge_answered(format!(" {c}\n").as_bytes(), &c));
        assert!(challenge_answered(
            format!(r#"{{"challenge":"{c}"}}"#).as_bytes(),
            &c
        ));
        for bad in [
            String::new(),
            "ok".to_owned(),
            c[1..].to_owned(),
            format!(r#"{{"challenge":"{}"}}"#, &c[1..]),
            format!(r#"{{"value":"{c}"}}"#),
        ] {
            assert!(!challenge_answered(bad.as_bytes(), &c), "{bad}");
        }
        assert!(!challenge_answered(&[0xff, 0xfe], &c));
    }

    #[test]
    fn retry_schedule_backs_off_with_jitter_then_dies() {
        // Without jitter spread (remainder 200 = factor 1.0): 30 s, 60 s, 120 s, … capped at 6 h.
        assert_eq!(retry_delay_s(1, 200), Some(30));
        assert_eq!(retry_delay_s(2, 200), Some(60));
        assert_eq!(retry_delay_s(3, 200), Some(120));
        assert_eq!(retry_delay_s(7, 200), Some(1_920));
        assert_eq!(retry_delay_s(MAX_ATTEMPTS, 200), None);
        assert_eq!(retry_delay_s(MAX_ATTEMPTS + 5, 200), None);
        // ±20 %.
        assert_eq!(retry_delay_s(1, 0), Some(24));
        assert_eq!(retry_delay_s(1, 400), Some(36));
        for j in [0, 1, 199, 400, 401, u32::MAX] {
            let d = retry_delay_s(4, j).expect("delay");
            assert!((192..=288).contains(&d), "{j}: {d}");
        }
        assert!(retry_delay_s(0, 0).is_some_and(|d| d >= 1));
    }

    #[test]
    fn contract_schema_lists_exactly_the_event_types() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../contracts/event-schemas/webhook-event.v1.schema.json"
        );
        let schema: Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("schema")).expect("json");
        let listed: Vec<&str> = schema["properties"]["type"]["enum"]
            .as_array()
            .expect("enum")
            .iter()
            .map(|v| v.as_str().expect("string"))
            .collect();
        assert_eq!(listed, EVENT_TYPES);
        assert_eq!(
            schema["properties"]["schema_version"]["const"],
            SCHEMA_VERSION
        );
        for t in EVENT_TYPES {
            let data = &schema["$defs"][t];
            assert_eq!(data["additionalProperties"], false, "{t}: metadata only");
            for (k, _) in data["properties"].as_object().expect("properties") {
                for word in k.split('_') {
                    assert!(
                        ![
                            "body",
                            "subject",
                            "from",
                            "to",
                            "cc",
                            "bcc",
                            "address",
                            "snippet",
                            "attachment",
                            "attachments",
                            "raw",
                            "prompt"
                        ]
                        .contains(&word),
                        "{t}.{k}"
                    );
                }
            }
        }
    }

    #[test]
    fn event_types_are_known_and_unique() {
        for (i, t) in EVENT_TYPES.iter().enumerate() {
            assert!(is_event_type(t));
            assert!(!EVENT_TYPES[..i].contains(t), "{t}");
        }
        assert!(!is_event_type(CHALLENGE_TYPE));
        assert!(!is_event_type("message.*"));
    }
}
