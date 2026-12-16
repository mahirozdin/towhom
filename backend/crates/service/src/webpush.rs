// SPDX-License-Identifier: AGPL-3.0-only
//! Web Push with the instance's own VAPID key (P16.05; ADR-0013, blueprint §6.6, §15.3; G-07 evidence in
//! docs/benchmarks/g07-push.md). The production port of the G-07 spike sender, on `ring` (already in the graph).
//!
//! * **VAPID identity** ([`VapidKey`], RFC 8292): one P-256 signing key per backend instance, read from a PKCS#8
//!   PEM secret file (`TOWHOM_VAPID_PRIVATE_KEY_FILE`; `openssl genpkey -algorithm EC -pkeyopt
//!   ec_paramgen_curve:P-256`). A self-hosted instance uses its own key, so Web Push needs no relay and no official
//!   endpoint (I-12). The public key (uncompressed point, base64url) is what browsers bind a subscription to; the
//!   API advertises it in `GET /v1/capabilities` (`push.vapid_public_key`). `Debug` never shows the key.
//! * **Contact** ([`VapidSubject`]): the JWT `sub`, a `mailto:` or `https:` URI of the operator
//!   (`TOWHOM_VAPID_SUBJECT`). Both settings or neither ([`WebPushSettings::from_values`]).
//! * **Encryption** ([`encrypt`], RFC 8291 over `aes128gcm`, RFC 8188): a fresh ephemeral P-256 key and a random
//!   16-byte salt per message, one record, `0x02` delimiter and no padding. [`seal`] is the deterministic part after
//!   ECDH (checked byte for byte against RFC 8291 Appendix A).
//! * **Delivery** ([`WebPushGateway`], RFC 8030): one POST per device through a [`WebhookTransport`] — in
//!   production [`crate::webhook_http::GuardedWebhookTransport`], so the browser-chosen endpoint passes the SSRF
//!   egress guard (no private or metadata address, pinned DNS, no redirect, bounded time). Headers: `TTL`,
//!   `Urgency: high` (a push goes out only for an `important` decision), `Content-Encoding: aes128gcm`,
//!   `Content-Type: application/octet-stream` and `Authorization: vapid t=<ES256 JWT>, k=<public key>` with the
//!   endpoint origin as `aud`. `200`–`202` = accepted, `404`/`410` = gone (the subscription is cleared), anything
//!   else or a transport failure = failed (not retried: a wake-up is a hint, the change feed carries the truth).
//!   Neither the endpoint nor the payload is ever logged.

use std::fmt;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use events::push::{DeliverFuture, Delivery, PushGateway, Subscription};
use events::webhooks::{WebhookRequest, WebhookTransport};
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use ring::{aead, agreement, hkdf};
use rustls::pki_types::PrivatePkcs8KeyDer;
use rustls::pki_types::pem::PemObject;
use zeroize::Zeroizing;

/// Record size written into the `aes128gcm` header (one record holds the whole message).
pub const RECORD_SIZE: u32 = 4096;
/// Largest plaintext of one message: RFC 8030's 4096-byte body minus the 86-byte header, the 16-byte tag and the
/// delimiter.
pub const MAX_PLAINTEXT: usize = 4096 - 86 - 16 - 1;
/// How long a push service keeps an undelivered wake-up (seconds). Later, opening the app reconciles anyway.
pub const DEFAULT_TTL_SECS: u32 = 3600;
/// Lifetime of each VAPID JWT (seconds; RFC 8292 allows at most 24 hours).
pub const JWT_LIFETIME_SECS: u64 = 12 * 60 * 60;
/// Longest operator contact URI.
pub const MAX_SUBJECT: usize = 256;

/// Why a VAPID setting, a key or a message was refused. Carries no key, endpoint or payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WebPushError {
    /// The private key is not a PKCS#8 P-256 key in PEM.
    InvalidKey,
    /// The contact is not a `mailto:` or `https:` URI.
    InvalidSubject,
    /// Only one of the key file and the contact is configured.
    Incomplete,
    /// The subscription keys or the endpoint are malformed.
    InvalidSubscription,
    /// The plaintext does not fit one record.
    TooLarge,
    /// The cryptographic library failed (randomness, agreement, sealing).
    Crypto,
}

impl fmt::Display for WebPushError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidKey => "the VAPID private key must be a PKCS#8 PEM P-256 key",
            Self::InvalidSubject => "the VAPID subject must be a mailto: or https: URI",
            Self::Incomplete => {
                "set both the VAPID private key file and the VAPID subject, or neither"
            }
            Self::InvalidSubscription => "malformed web push subscription",
            Self::TooLarge => "web push payload too large",
            Self::Crypto => "web push cryptography failed",
        })
    }
}

impl std::error::Error for WebPushError {}

fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn unb64(s: &str) -> Result<Vec<u8>, WebPushError> {
    URL_SAFE_NO_PAD
        .decode(s.trim_end_matches('='))
        .map_err(|_| WebPushError::InvalidSubscription)
}

/// The instance's VAPID signing key (P-256, ES256).
pub struct VapidKey {
    pair: EcdsaKeyPair,
    rng: SystemRandom,
}

impl fmt::Debug for VapidKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VapidKey")
            .field("public_key", &self.public_key())
            .finish_non_exhaustive()
    }
}

impl VapidKey {
    /// A key from PKCS#8 DER.
    pub fn from_pkcs8(der: &[u8]) -> Result<Self, WebPushError> {
        let rng = SystemRandom::new();
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, der, &rng)
            .map_err(|_| WebPushError::InvalidKey)?;
        Ok(VapidKey { pair, rng })
    }

    /// A key from a PEM PKCS#8 `PRIVATE KEY` block, as `openssl genpkey` writes it.
    pub fn from_pem(pem: &str) -> Result<Self, WebPushError> {
        let der = PrivatePkcs8KeyDer::from_pem_slice(pem.as_bytes())
            .map_err(|_| WebPushError::InvalidKey)?;
        Self::from_pkcs8(der.secret_pkcs8_der())
    }

    /// A fresh key as PKCS#8 DER (tests and operator tooling).
    pub fn generate_pkcs8() -> Result<Zeroizing<Vec<u8>>, WebPushError> {
        let doc =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
                .map_err(|_| WebPushError::Crypto)?;
        Ok(Zeroizing::new(doc.as_ref().to_vec()))
    }

    /// The public key as browsers take it (`applicationServerKey`, the `k` parameter): 65-byte uncompressed point,
    /// base64url without padding.
    pub fn public_key(&self) -> String {
        b64(self.pair.public_key().as_ref())
    }

    /// An ES256 JWT for one push-service origin `aud`, expiring at `exp` (Unix seconds).
    pub fn jwt(&self, aud: &str, subject: &VapidSubject, exp: u64) -> Result<String, WebPushError> {
        let header = b64(br#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = serde_json::json!({ "aud": aud, "exp": exp, "sub": subject.0 }).to_string();
        let input = format!("{header}.{}", b64(claims.as_bytes()));
        let sig = self
            .pair
            .sign(&self.rng, input.as_bytes())
            .map_err(|_| WebPushError::Crypto)?;
        Ok(format!("{input}.{}", b64(sig.as_ref())))
    }

    /// The `Authorization` value for `endpoint` at `now` (RFC 8292 §3: `vapid t=<jwt>, k=<public key>`).
    pub fn authorization(
        &self,
        endpoint: &str,
        subject: &VapidSubject,
        now: u64,
    ) -> Result<String, WebPushError> {
        let jwt = self.jwt(&audience(endpoint)?, subject, now + JWT_LIFETIME_SECS)?;
        Ok(format!("vapid t={jwt}, k={}", self.public_key()))
    }
}

/// The JWT audience: scheme, host and port of the push endpoint.
pub fn audience(endpoint: &str) -> Result<String, WebPushError> {
    let url = url::Url::parse(endpoint).map_err(|_| WebPushError::InvalidSubscription)?;
    if url.host_str().is_none() || !matches!(url.scheme(), "https" | "http") {
        return Err(WebPushError::InvalidSubscription);
    }
    Ok(url.origin().ascii_serialization())
}

/// The operator contact sent as the JWT `sub`: a `mailto:` or `https:` URI.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VapidSubject(String);

impl VapidSubject {
    /// Validates `value` (trimmed): `mailto:<address with @>` or an `https://` URL with a host; no whitespace or
    /// control characters; at most [`MAX_SUBJECT`] bytes.
    pub fn parse(value: &str) -> Result<Self, WebPushError> {
        let v = value.trim();
        if v.is_empty()
            || v.len() > MAX_SUBJECT
            || v.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(WebPushError::InvalidSubject);
        }
        let ok = if let Some(addr) = v.strip_prefix("mailto:") {
            let mut parts = addr.splitn(2, '@');
            matches!((parts.next(), parts.next()), (Some(l), Some(d)) if !l.is_empty() && !d.is_empty() && !d.contains('@'))
        } else {
            url::Url::parse(v)
                .map(|u| u.scheme() == "https" && u.host_str().is_some())
                .unwrap_or(false)
        };
        if ok {
            Ok(VapidSubject(v.to_owned()))
        } else {
            Err(WebPushError::InvalidSubject)
        }
    }

    /// The URI.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// The instance's Web Push settings: its VAPID key and contact.
#[derive(Clone, Debug)]
pub struct WebPushSettings {
    /// Signing key.
    pub key: Arc<VapidKey>,
    /// Operator contact.
    pub subject: VapidSubject,
}

impl WebPushSettings {
    /// From the key file's PEM text and the contact; both absent → `Ok(None)` (no Web Push), one of them →
    /// [`WebPushError::Incomplete`].
    pub fn from_values(
        key_pem: Option<&str>,
        subject: Option<&str>,
    ) -> Result<Option<Self>, WebPushError> {
        match (key_pem, subject) {
            (None, None) => Ok(None),
            (Some(pem), Some(sub)) => Ok(Some(WebPushSettings {
                key: Arc::new(VapidKey::from_pem(pem)?),
                subject: VapidSubject::parse(sub)?,
            })),
            _ => Err(WebPushError::Incomplete),
        }
    }

    /// From `TOWHOM_VAPID_PRIVATE_KEY_FILE` (PKCS#8 PEM secret file) and `TOWHOM_VAPID_SUBJECT` read through `var`
    /// (the process environment in production; shared by the API and worker processes, P10.13): both unset or
    /// blank → `None`; one of them, an unreadable file, a malformed key or contact → an error naming the variable,
    /// never the key.
    pub fn from_env(var: impl Fn(&str) -> Option<String>) -> Result<Option<Self>, String> {
        let var = |name: &str| var(name).filter(|v| !v.trim().is_empty());
        let pem = var("TOWHOM_VAPID_PRIVATE_KEY_FILE")
            .map(|path| {
                std::fs::read_to_string(path.trim())
                    .map(Zeroizing::new)
                    .map_err(|_| {
                        "TOWHOM_VAPID_PRIVATE_KEY_FILE: cannot read the file it names".to_owned()
                    })
            })
            .transpose()?;
        let subject = var("TOWHOM_VAPID_SUBJECT");
        Self::from_values(pem.as_deref().map(String::as_str), subject.as_deref()).map_err(|e| {
            let name = match e {
                WebPushError::InvalidSubject => "TOWHOM_VAPID_SUBJECT",
                WebPushError::Incomplete => "TOWHOM_VAPID_PRIVATE_KEY_FILE / TOWHOM_VAPID_SUBJECT",
                _ => "TOWHOM_VAPID_PRIVATE_KEY_FILE",
            };
            format!("{name}: {e}")
        })
    }
}

/// The push gateways of a production process (P10.13): Web Push with the instance's VAPID identity when `settings`
/// is configured, delivered through the SSRF-guarded transport under the public-only egress policy (a browser's
/// push service is always a public HTTPS endpoint, also for a self-hosted instance); APNs and FCM stay unset
/// until their credentials exist (M07/M08), so those devices are skipped as `unavailable`.
pub fn production_gateways(settings: Option<WebPushSettings>) -> events::push::PushGateways {
    events::push::PushGateways {
        web_push: settings.map(|s| {
            let transport = crate::webhook_http::GuardedWebhookTransport::new(
                egress::EgressGuard::new(egress::EgressPolicy::official_cloud()),
            );
            Arc::new(WebPushGateway::new(s, transport)) as Arc<dyn PushGateway>
        }),
        apns: None,
        fcm: None,
    }
}

struct Len(usize);

impl hkdf::KeyType for Len {
    fn len(&self) -> usize {
        self.0
    }
}

fn hkdf_expand(salt: &[u8], ikm: &[u8], info: &[u8], out: &mut [u8]) -> Result<(), WebPushError> {
    hkdf::Salt::new(hkdf::HKDF_SHA256, salt)
        .extract(ikm)
        .expand(&[info], Len(out.len()))
        .and_then(|okm| okm.fill(out))
        .map_err(|_| WebPushError::Crypto)
}

/// The deterministic part of RFC 8291 after ECDH: derives the content key and nonce from `ecdh_secret`, the
/// browser's `auth` secret and both public keys, and returns the `aes128gcm` body (header `salt || rs || idlen ||
/// as_public`, then the single sealed record `plaintext || 0x02`).
pub fn seal(
    ecdh_secret: &[u8],
    auth: &[u8],
    ua_public: &[u8],
    as_public: &[u8],
    salt: &[u8; 16],
    plaintext: &[u8],
) -> Result<Vec<u8>, WebPushError> {
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(WebPushError::TooLarge);
    }
    let id_len = u8::try_from(as_public.len()).map_err(|_| WebPushError::Crypto)?;
    let mut key_info = b"WebPush: info\0".to_vec();
    key_info.extend_from_slice(ua_public);
    key_info.extend_from_slice(as_public);
    let mut ikm = Zeroizing::new([0u8; 32]);
    hkdf_expand(auth, ecdh_secret, &key_info, ikm.as_mut())?;
    let mut cek = Zeroizing::new([0u8; 16]);
    hkdf_expand(
        salt,
        ikm.as_ref(),
        b"Content-Encoding: aes128gcm\0",
        cek.as_mut(),
    )?;
    let mut nonce = [0u8; 12];
    hkdf_expand(salt, ikm.as_ref(), b"Content-Encoding: nonce\0", &mut nonce)?;
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_128_GCM, cek.as_ref())
            .map_err(|_| WebPushError::Crypto)?,
    );
    let mut record = Vec::with_capacity(plaintext.len() + 17);
    record.extend_from_slice(plaintext);
    record.push(2);
    key.seal_in_place_append_tag(
        aead::Nonce::assume_unique_for_key(nonce),
        aead::Aad::empty(),
        &mut record,
    )
    .map_err(|_| WebPushError::Crypto)?;
    let mut body = Vec::with_capacity(21 + as_public.len() + record.len());
    body.extend_from_slice(salt);
    body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    body.push(id_len);
    body.extend_from_slice(as_public);
    body.extend_from_slice(&record);
    Ok(body)
}

/// Encrypts `plaintext` for the browser key `p256dh` (65-byte uncompressed point) and `auth` (16 bytes) with a fresh
/// ephemeral key and salt, as every real send must.
pub fn encrypt(p256dh: &[u8], auth: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, WebPushError> {
    if p256dh.len() != 65 || p256dh[0] != 4 || auth.len() != 16 {
        return Err(WebPushError::InvalidSubscription);
    }
    let rng = SystemRandom::new();
    let mut salt = [0u8; 16];
    ring::rand::SecureRandom::fill(&rng, &mut salt).map_err(|_| WebPushError::Crypto)?;
    let ephemeral = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng)
        .map_err(|_| WebPushError::Crypto)?;
    let as_public = ephemeral
        .compute_public_key()
        .map_err(|_| WebPushError::Crypto)?;
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, p256dh);
    agreement::agree_ephemeral(ephemeral, &peer, |secret| {
        seal(secret, auth, p256dh, as_public.as_ref(), &salt, plaintext)
    })
    .map_err(|_| WebPushError::InvalidSubscription)?
}

/// The production Web Push [`PushGateway`]: encrypts each wake-up for the device and POSTs it to the browser's push
/// service, signed with the instance's VAPID key.
pub struct WebPushGateway<T> {
    settings: WebPushSettings,
    transport: T,
    ttl_secs: u32,
    now: fn() -> u64,
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

impl<T> fmt::Debug for WebPushGateway<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebPushGateway")
            .field("public_key", &self.settings.key.public_key())
            .field("ttl_secs", &self.ttl_secs)
            .finish_non_exhaustive()
    }
}

impl<T: WebhookTransport> WebPushGateway<T> {
    /// A gateway over `transport` (production: the SSRF-guarded transport, HTTPS only).
    pub fn new(settings: WebPushSettings, transport: T) -> Self {
        WebPushGateway {
            settings,
            transport,
            ttl_secs: DEFAULT_TTL_SECS,
            now: unix_now,
        }
    }

    /// The transport (tests inspect a recording one).
    pub fn transport(&self) -> &T {
        &self.transport
    }

    /// Another clock (tests).
    pub fn with_clock(mut self, now: fn() -> u64) -> Self {
        self.now = now;
        self
    }

    async fn send(&self, subscription: &Subscription, payload: &[u8]) -> Delivery {
        let Subscription::WebPush {
            endpoint,
            p256dh,
            auth,
        } = subscription
        else {
            return Delivery::Failed;
        };
        if subscription.validate().is_err() {
            return Delivery::Failed;
        }
        let (Ok(ua), Ok(auth)) = (unb64(p256dh), unb64(auth)) else {
            return Delivery::Failed;
        };
        let Ok(body) = encrypt(&ua, &auth, payload) else {
            return Delivery::Failed;
        };
        let Ok(authorization) =
            self.settings
                .key
                .authorization(endpoint, &self.settings.subject, (self.now)())
        else {
            return Delivery::Failed;
        };
        let request = WebhookRequest {
            url: endpoint,
            headers: vec![
                ("ttl", self.ttl_secs.to_string()),
                ("urgency", "high".to_owned()),
                ("content-encoding", "aes128gcm".to_owned()),
                ("content-type", "application/octet-stream".to_owned()),
                ("authorization", authorization),
            ],
            body: &body,
        };
        match self.transport.post(&request).await {
            Ok(r) if (200..=202).contains(&r.status) => Delivery::Accepted,
            Ok(r) if r.status == 404 || r.status == 410 => Delivery::Gone,
            _ => Delivery::Failed,
        }
    }
}

impl<T: WebhookTransport + 'static> PushGateway for WebPushGateway<T> {
    fn deliver<'a>(
        &'a self,
        subscription: &'a Subscription,
        payload: &'a [u8],
    ) -> DeliverFuture<'a> {
        Box::pin(self.send(subscription, payload))
    }
}
