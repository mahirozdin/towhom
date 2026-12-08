// SPDX-License-Identifier: AGPL-3.0-only
//! G-07 spike: Web Push from Rust. VAPID (RFC 8292, ES256 JWT), message encryption (RFC 8291 over the
//! `aes128gcm` content coding of RFC 8188) and the push-service request (RFC 8030), with a payload that carries
//! only an opaque wake-up (ADR-0013: opaque event ID + notification type, never sender, subject or body).
//! Spike code, not the backend push sender: results are in docs/benchmarks/g07-push.md.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes128Gcm, Nonce};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hkdf::Hkdf;
use p256::ecdsa::signature::{Signer, Verifier};
use p256::ecdsa::{Signature, SigningKey, VerifyingKey};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use rand_core::{OsRng, RngCore};
use serde_json::{Value, json};
use sha2::Sha256;
use std::time::Duration;

/// Record size written into the `aes128gcm` header. One record holds the whole push message (≤ 4096 bytes).
pub const RECORD_SIZE: u32 = 4096;
/// Largest plaintext a push service must accept in one message (RFC 8030 §7.2: 4096-byte body, minus the
/// 86-byte header, the 16-byte tag and the 1-byte padding delimiter).
pub const MAX_PLAINTEXT: usize = 4096 - 86 - 16 - 1;
/// Longest VAPID JWT lifetime a push service accepts (RFC 8292 §2: no more than 24 hours).
pub const MAX_JWT_LIFETIME_SECS: u64 = 24 * 60 * 60;

pub fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Decodes base64url with or without padding (browsers hand out unpadded keys; some libraries pad).
pub fn unb64(s: &str) -> Result<Vec<u8>, String> {
    URL_SAFE_NO_PAD
        .decode(s.trim_end_matches('='))
        .map_err(|e| format!("base64url: {e}"))
}

#[derive(Debug)]
pub enum PushError {
    /// Malformed subscription, key or ciphertext.
    Invalid(String),
    /// Transport failure before any HTTP status (DNS, TLS, timeout): the message may or may not have been queued.
    Transport(String),
}

impl std::fmt::Display for PushError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PushError::Invalid(m) => write!(f, "invalid: {m}"),
            PushError::Transport(m) => write!(f, "transport: {m}"),
        }
    }
}

impl std::error::Error for PushError {}

fn invalid(m: impl Into<String>) -> PushError {
    PushError::Invalid(m.into())
}

// ---------------------------------------------------------------------------------------------------------------
// Opaque wake-up payload

/// The only payload the backend pushes: a random event ID with no structure (not a message, thread or account ID)
/// and a coarse notification type. The client fetches the details from its own backend over the authenticated
/// API; the push service and anyone who breaks the encryption learn nothing about the mail.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeUp {
    pub event_id: String,
    pub kind: WakeKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeKind {
    /// Something new to look at (classified mail in a notifying box).
    Mail,
    /// An agent action waits for human approval (I-08).
    Approval,
    /// Sync state changed; refresh without notifying.
    Sync,
}

impl WakeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            WakeKind::Mail => "mail",
            WakeKind::Approval => "approval",
            WakeKind::Sync => "sync",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "mail" => Some(WakeKind::Mail),
            "approval" => Some(WakeKind::Approval),
            "sync" => Some(WakeKind::Sync),
            _ => None,
        }
    }
}

/// 128 random bits, base64url (22 characters): unlinkable to any stored identifier.
pub fn opaque_event_id() -> String {
    let mut id = [0u8; 16];
    OsRng.fill_bytes(&mut id);
    b64(&id)
}

impl WakeUp {
    pub fn new(kind: WakeKind) -> Self {
        WakeUp {
            event_id: opaque_event_id(),
            kind,
        }
    }

    /// `{"v":1,"e":"<event id>","t":"<kind>"}` — the exact key set is part of the contract (tested).
    pub fn to_json(&self) -> String {
        json!({"v": 1, "e": self.event_id, "t": self.kind.as_str()}).to_string()
    }

    /// Strict parse: exactly the keys `v`, `e`, `t`, version 1, a 22-character base64url event ID.
    pub fn parse(s: &str) -> Result<Self, String> {
        let v: Value = serde_json::from_str(s).map_err(|e| format!("json: {e}"))?;
        let obj = v.as_object().ok_or("not an object")?;
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        if keys != ["e", "t", "v"] {
            return Err(format!("unexpected keys {keys:?}"));
        }
        if obj["v"] != json!(1) {
            return Err("unsupported version".into());
        }
        let event_id = obj["e"].as_str().ok_or("event id not a string")?.to_owned();
        if event_id.len() != 22 || unb64(&event_id).map(|b| b.len()) != Ok(16) {
            return Err("event id is not 128-bit base64url".into());
        }
        let kind = obj["t"]
            .as_str()
            .and_then(WakeKind::parse)
            .ok_or("unknown kind")?;
        Ok(WakeUp { event_id, kind })
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Subscription and keys

/// True only for `http://` endpoints whose host is exactly a loopback address (`127.0.0.1` or `[::1]`), with an
/// optional numeric port. Parses the authority instead of prefix-matching the string, so
/// `http://127.0.0.1.attacker.example/…` and `http://127.0.0.1@attacker.example/…` are not loopback.
fn is_loopback_http(endpoint: &str) -> bool {
    let Some(rest) = endpoint.strip_prefix("http://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    // Userinfo (`user@host`) would let a loopback-looking prefix name another host; push endpoints never carry it.
    if authority.contains(['@', '\\']) {
        return false;
    }
    // `[::1]` or `[::1]:port`; otherwise `host` or `host:port`. The rest after the host must be empty or `:<digits>`.
    let (host, after) = match authority.strip_prefix('[') {
        Some(v6) => match v6.split_once(']') {
            Some(parts) => parts,
            None => return false,
        },
        None => authority
            .find(':')
            .map_or((authority, ""), |i| authority.split_at(i)),
    };
    let port_ok = match after.strip_prefix(':') {
        None => after.is_empty(),
        // u16 parsing alone would accept a leading `+`.
        Some(p) => p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u16>().is_ok(),
    };
    let loopback = match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST && host == "127.0.0.1",
        Ok(std::net::IpAddr::V6(ip)) => {
            ip == std::net::Ipv6Addr::LOCALHOST && authority.starts_with('[')
        }
        Err(_) => false,
    };
    port_ok && loopback
}

/// A browser `PushSubscription` (`subscription.toJSON()`): endpoint plus the user agent's ECDH key and auth secret.
#[derive(Debug, Clone)]
pub struct Subscription {
    pub endpoint: String,
    /// Uncompressed P-256 point (65 bytes, `0x04 || X || Y`).
    pub p256dh: Vec<u8>,
    /// 16-byte authentication secret.
    pub auth: Vec<u8>,
}

impl Subscription {
    pub fn from_json(s: &str) -> Result<Self, PushError> {
        let v: Value =
            serde_json::from_str(s).map_err(|e| invalid(format!("subscription json: {e}")))?;
        let endpoint = v["endpoint"]
            .as_str()
            .ok_or_else(|| invalid("no endpoint"))?
            .to_owned();
        if !endpoint.starts_with("https://") && !is_loopback_http(&endpoint) {
            return Err(invalid(
                "endpoint must be https (plain http only to a loopback host)",
            ));
        }
        let p256dh = unb64(
            v["keys"]["p256dh"]
                .as_str()
                .ok_or_else(|| invalid("no keys.p256dh"))?,
        )
        .map_err(invalid)?;
        let auth = unb64(
            v["keys"]["auth"]
                .as_str()
                .ok_or_else(|| invalid("no keys.auth"))?,
        )
        .map_err(invalid)?;
        if p256dh.len() != 65 || p256dh[0] != 4 || PublicKey::from_sec1_bytes(&p256dh).is_err() {
            return Err(invalid("p256dh is not an uncompressed P-256 point"));
        }
        if auth.len() != 16 {
            return Err(invalid("auth secret is not 16 bytes"));
        }
        Ok(Subscription {
            endpoint,
            p256dh,
            auth,
        })
    }
}

fn uncompressed(public: &PublicKey) -> Vec<u8> {
    public.to_encoded_point(false).as_bytes().to_vec()
}

/// The application server's VAPID identity: one P-256 signing key per backend instance. A self-hosted backend
/// generates its own; the browser binds each subscription to this key (`applicationServerKey`).
pub struct VapidKey {
    signing: SigningKey,
}

impl VapidKey {
    pub fn generate() -> Self {
        VapidKey {
            signing: SigningKey::random(&mut OsRng),
        }
    }

    /// Raw 32-byte private scalar (how an operator's key file stores it).
    pub fn from_secret(bytes: &[u8]) -> Result<Self, PushError> {
        if bytes.len() != 32 {
            return Err(invalid("vapid key must be 32 bytes"));
        }
        SigningKey::from_slice(bytes)
            .map(|signing| VapidKey { signing })
            .map_err(|e| invalid(format!("vapid key: {e}")))
    }

    /// `applicationServerKey` / the `k` parameter: uncompressed public point, base64url.
    pub fn public_key_b64(&self) -> String {
        b64(self
            .signing
            .verifying_key()
            .to_encoded_point(false)
            .as_bytes())
    }

    /// Signed JWT for one push-service origin (`aud`), valid from `now` for `lifetime` seconds.
    pub fn jwt(&self, aud: &str, sub: &str, now: u64, lifetime: u64) -> String {
        let header = b64(br#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = b64(json!({"aud": aud, "exp": now + lifetime, "sub": sub})
            .to_string()
            .as_bytes());
        let input = format!("{header}.{claims}");
        let sig: Signature = self.signing.sign(input.as_bytes());
        format!("{input}.{}", b64(&sig.to_bytes()))
    }

    /// `Authorization` header value (RFC 8292 §3: `vapid t=<jwt>, k=<public key>`).
    pub fn authorization(
        &self,
        endpoint: &str,
        sub: &str,
        now: u64,
        lifetime: u64,
    ) -> Result<String, PushError> {
        let aud = audience(endpoint)?;
        Ok(format!(
            "vapid t={}, k={}",
            self.jwt(&aud, sub, now, lifetime),
            self.public_key_b64()
        ))
    }
}

/// The JWT audience: the origin (scheme, host, port) of the push endpoint.
pub fn audience(endpoint: &str) -> Result<String, PushError> {
    let (scheme, rest) = endpoint
        .split_once("://")
        .ok_or_else(|| invalid("endpoint has no scheme"))?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if host.is_empty() {
        return Err(invalid("endpoint has no host"));
    }
    Ok(format!("{scheme}://{host}"))
}

/// Claims of a verified VAPID header, as a push service checks them.
#[derive(Debug)]
pub struct VapidClaims {
    pub aud: String,
    pub exp: u64,
    pub sub: String,
    pub public_key: Vec<u8>,
}

/// Verifies an `Authorization: vapid t=…, k=…` header the way a push service does: ES256 signature against `k`,
/// `aud` equal to the endpoint origin, `exp` in the future and at most 24 h ahead, `sub` a `mailto:` or `https:` URI.
pub fn verify_vapid(header: &str, endpoint: &str, now: u64) -> Result<VapidClaims, String> {
    let params = header.strip_prefix("vapid ").ok_or("scheme is not vapid")?;
    let (mut t, mut k) = (None, None);
    for part in params.split(',') {
        let part = part.trim();
        if let Some(v) = part.strip_prefix("t=") {
            t = Some(v);
        } else if let Some(v) = part.strip_prefix("k=") {
            k = Some(v);
        }
    }
    let (t, k) = (t.ok_or("no t=")?, k.ok_or("no k=")?);
    let public_key = unb64(k)?;
    let verifying = VerifyingKey::from_sec1_bytes(&public_key).map_err(|e| format!("k: {e}"))?;
    let mut parts = t.split('.');
    let (h, c, s) = (
        parts.next().ok_or("jwt")?,
        parts.next().ok_or("jwt")?,
        parts.next().ok_or("jwt")?,
    );
    if parts.next().is_some() {
        return Err("jwt has more than three parts".into());
    }
    let header: Value =
        serde_json::from_slice(&unb64(h)?).map_err(|e| format!("jwt header: {e}"))?;
    if header["alg"] != "ES256" {
        return Err("alg is not ES256".into());
    }
    let sig = Signature::from_slice(&unb64(s)?).map_err(|e| format!("signature: {e}"))?;
    verifying
        .verify(format!("{h}.{c}").as_bytes(), &sig)
        .map_err(|_| "bad signature".to_string())?;
    let claims: Value =
        serde_json::from_slice(&unb64(c)?).map_err(|e| format!("jwt claims: {e}"))?;
    let aud = claims["aud"].as_str().ok_or("no aud")?.to_owned();
    let exp = claims["exp"].as_u64().ok_or("no exp")?;
    let sub = claims["sub"].as_str().unwrap_or_default().to_owned();
    if aud != audience(endpoint).map_err(|e| e.to_string())? {
        return Err(format!("aud {aud} does not match the endpoint origin"));
    }
    if exp <= now {
        return Err("expired".into());
    }
    if exp > now + MAX_JWT_LIFETIME_SECS {
        return Err("exp more than 24 h ahead".into());
    }
    if !(sub.starts_with("mailto:") || sub.starts_with("https://")) {
        return Err("sub is not a mailto: or https: URI".into());
    }
    Ok(VapidClaims {
        aud,
        exp,
        sub,
        public_key,
    })
}

// ---------------------------------------------------------------------------------------------------------------
// RFC 8291 message encryption (aes128gcm)

fn hkdf_expand(salt: &[u8], ikm: &[u8], info: &[u8], len: usize) -> Vec<u8> {
    let mut out = vec![0u8; len];
    Hkdf::<Sha256>::new(Some(salt), ikm)
        .expand(info, &mut out)
        .expect("hkdf length");
    out
}

/// CEK and nonce for one message (RFC 8291 §3.3–3.4, RFC 8188 §2.2–2.3).
fn derive(
    ecdh_secret: &[u8],
    auth: &[u8],
    ua_public: &[u8],
    as_public: &[u8],
    salt: &[u8],
) -> (Vec<u8>, Vec<u8>) {
    let mut key_info = b"WebPush: info\0".to_vec();
    key_info.extend_from_slice(ua_public);
    key_info.extend_from_slice(as_public);
    let ikm = hkdf_expand(auth, ecdh_secret, &key_info, 32);
    let cek = hkdf_expand(salt, &ikm, b"Content-Encoding: aes128gcm\0", 16);
    let nonce = hkdf_expand(salt, &ikm, b"Content-Encoding: nonce\0", 12);
    (cek, nonce)
}

fn nonce_of(bytes: &[u8]) -> Nonce<aes_gcm::aead::consts::U12> {
    let a: [u8; 12] = bytes.try_into().expect("12-byte nonce");
    a.into()
}

/// Encrypts one push message for a subscription with an explicit ephemeral key and salt (test vectors).
pub fn encrypt_with(
    ua_public: &[u8],
    auth: &[u8],
    plaintext: &[u8],
    as_secret: &SecretKey,
    salt: &[u8; 16],
) -> Result<Vec<u8>, PushError> {
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(invalid(format!(
            "plaintext {} bytes > {MAX_PLAINTEXT}",
            plaintext.len()
        )));
    }
    let ua = PublicKey::from_sec1_bytes(ua_public).map_err(|e| invalid(format!("ua key: {e}")))?;
    let as_public = uncompressed(&as_secret.public_key());
    let shared = p256::ecdh::diffie_hellman(as_secret.to_nonzero_scalar(), ua.as_affine());
    let (cek, nonce) = derive(shared.raw_secret_bytes(), auth, ua_public, &as_public, salt);
    // Single (last) record: plaintext || 0x02, no extra padding.
    let mut record = plaintext.to_vec();
    record.push(2);
    let cipher = Aes128Gcm::new_from_slice(&cek).expect("16-byte key");
    let sealed = cipher
        .encrypt(&nonce_of(&nonce), record.as_slice())
        .map_err(|_| invalid("aead"))?;
    let mut body = Vec::with_capacity(86 + sealed.len());
    body.extend_from_slice(salt);
    body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    body.push(as_public.len() as u8);
    body.extend_from_slice(&as_public);
    body.extend_from_slice(&sealed);
    Ok(body)
}

/// Encrypts with a fresh ephemeral key and random salt, as every real send must.
pub fn encrypt(sub: &Subscription, plaintext: &[u8]) -> Result<Vec<u8>, PushError> {
    let mut salt = [0u8; 16];
    OsRng.fill_bytes(&mut salt);
    encrypt_with(
        &sub.p256dh,
        &sub.auth,
        plaintext,
        &SecretKey::random(&mut OsRng),
        &salt,
    )
}

/// The user agent's side (what the browser does), for the mock push service and the RFC vector.
pub fn decrypt(ua_secret: &SecretKey, auth: &[u8], body: &[u8]) -> Result<Vec<u8>, PushError> {
    if body.len() < 21 {
        return Err(invalid("body shorter than the header"));
    }
    let salt = &body[..16];
    let rs = u32::from_be_bytes(body[16..20].try_into().unwrap());
    let idlen = body[20] as usize;
    if rs < 18 || body.len() < 21 + idlen {
        return Err(invalid("bad header"));
    }
    let as_public = &body[21..21 + idlen];
    let sealed = &body[21 + idlen..];
    if sealed.len() > rs as usize {
        return Err(invalid("more than one record"));
    }
    let as_key =
        PublicKey::from_sec1_bytes(as_public).map_err(|e| invalid(format!("keyid: {e}")))?;
    let ua_public = uncompressed(&ua_secret.public_key());
    let shared = p256::ecdh::diffie_hellman(ua_secret.to_nonzero_scalar(), as_key.as_affine());
    let (cek, nonce) = derive(shared.raw_secret_bytes(), auth, &ua_public, as_public, salt);
    let cipher = Aes128Gcm::new_from_slice(&cek).expect("16-byte key");
    let mut record = cipher
        .decrypt(&nonce_of(&nonce), sealed)
        .map_err(|_| invalid("aead tag"))?;
    // Strip padding: trailing zeros, then the 0x02 last-record delimiter.
    while record.last() == Some(&0) {
        record.pop();
    }
    if record.pop() != Some(2) {
        return Err(invalid("missing last-record delimiter"));
    }
    Ok(record)
}

// ---------------------------------------------------------------------------------------------------------------
// Sending (RFC 8030)

#[derive(Debug, Clone, Copy)]
pub enum Urgency {
    VeryLow,
    Low,
    Normal,
    High,
}

impl Urgency {
    pub fn as_str(self) -> &'static str {
        match self {
            Urgency::VeryLow => "very-low",
            Urgency::Low => "low",
            Urgency::Normal => "normal",
            Urgency::High => "high",
        }
    }
}

/// Per-message options. `topic` lets a newer wake-up replace an undelivered older one (RFC 8030 §5.4).
#[derive(Debug, Clone)]
pub struct SendOptions {
    pub ttl_secs: u32,
    pub urgency: Urgency,
    pub topic: Option<String>,
    /// VAPID `sub`: operator contact, `mailto:` or `https:`.
    pub contact: String,
}

impl Default for SendOptions {
    fn default() -> Self {
        SendOptions {
            ttl_secs: 3600,
            urgency: Urgency::Normal,
            topic: None,
            contact: "mailto:push-spike@example.com".into(),
        }
    }
}

/// How the backend must react to a push-service answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// 201: queued by the push service (not delivered yet; delivery is never guaranteed).
    Accepted {
        status: u16,
        location: Option<String>,
    },
    /// 404 / 410: the subscription is gone; delete it and stop sending.
    Gone { status: u16 },
    /// 413: payload too large (never expected for a wake-up).
    TooLarge,
    /// 429: back off for `retry_after` seconds when given.
    RateLimited { retry_after: Option<u64> },
    /// Any other status (400 bad headers, 401/403 VAPID rejected, 5xx): keep the subscription, log, retry 5xx later.
    Rejected { status: u16, body: String },
}

pub fn classify(
    status: u16,
    location: Option<String>,
    retry_after: Option<u64>,
    body: String,
) -> Outcome {
    match status {
        200..=299 => Outcome::Accepted { status, location },
        404 | 410 => Outcome::Gone { status },
        413 => Outcome::TooLarge,
        429 => Outcome::RateLimited { retry_after },
        _ => Outcome::Rejected { status, body },
    }
}

/// An HTTP agent with rustls (ring provider) and the platform's root store; status codes are returned, not errors.
pub fn agent() -> ureq::Agent {
    // ring rather than rustls' default aws-lc-rs (C/CMake build). Deprecated in rustls 0.23 only for lacking
    // post-quantum key exchange, which push services do not require.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::Rustls)
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build();
    ureq::Agent::config_builder()
        .tls_config(tls)
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(30)))
        .build()
        .into()
}

pub fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// Encrypts `wake` for `sub` and POSTs it to the push service with a fresh VAPID JWT (12 h lifetime).
pub fn send(
    agent: &ureq::Agent,
    vapid: &VapidKey,
    sub: &Subscription,
    wake: &WakeUp,
    opts: &SendOptions,
) -> Result<Outcome, PushError> {
    let body = encrypt(sub, wake.to_json().as_bytes())?;
    let auth = vapid.authorization(&sub.endpoint, &opts.contact, unix_now(), 12 * 3600)?;
    let mut req = agent
        .post(&sub.endpoint)
        .header("TTL", opts.ttl_secs.to_string())
        .header("Content-Encoding", "aes128gcm")
        .header("Content-Type", "application/octet-stream")
        .header("Urgency", opts.urgency.as_str())
        .header("Authorization", auth);
    if let Some(topic) = &opts.topic {
        if topic.is_empty()
            || topic.len() > 32
            || !topic
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(invalid("topic must be at most 32 base64url characters"));
        }
        req = req.header("Topic", topic);
    }
    let mut resp = req
        .send(&body[..])
        .map_err(|e| PushError::Transport(e.to_string()))?;
    let status = resp.status().as_u16();
    let header = |name: &str| {
        resp.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };
    let location = header("location");
    let retry_after = header("retry-after").and_then(|v| v.trim().parse().ok());
    let text = resp.body_mut().read_to_string().unwrap_or_default();
    Ok(classify(status, location, retry_after, text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audience_is_the_endpoint_origin() {
        assert_eq!(
            audience("https://fcm.googleapis.com/fcm/send/abc").unwrap(),
            "https://fcm.googleapis.com"
        );
        assert_eq!(
            audience("https://updates.push.services.mozilla.com/wpush/v2/x?y").unwrap(),
            "https://updates.push.services.mozilla.com"
        );
        assert_eq!(
            audience("http://127.0.0.1:4000/p/1").unwrap(),
            "http://127.0.0.1:4000"
        );
        assert!(audience("no-scheme").is_err());
        assert!(audience("https:///path").is_err());
    }

    #[test]
    fn classify_maps_push_service_statuses() {
        assert_eq!(
            classify(201, Some("l".into()), None, String::new()),
            Outcome::Accepted {
                status: 201,
                location: Some("l".into())
            }
        );
        assert_eq!(
            classify(410, None, None, String::new()),
            Outcome::Gone { status: 410 }
        );
        assert_eq!(
            classify(404, None, None, String::new()),
            Outcome::Gone { status: 404 }
        );
        assert_eq!(classify(413, None, None, String::new()), Outcome::TooLarge);
        assert_eq!(
            classify(429, None, Some(30), String::new()),
            Outcome::RateLimited {
                retry_after: Some(30)
            }
        );
        assert!(matches!(
            classify(403, None, None, "x".into()),
            Outcome::Rejected { status: 403, .. }
        ));
        assert!(matches!(
            classify(503, None, None, String::new()),
            Outcome::Rejected { status: 503, .. }
        ));
    }
}
