// SPDX-License-Identifier: AGPL-3.0-only
//! P16.05 acceptance: Web Push with the instance's own VAPID key (ADR-0013 "Web Push needs no relay (the
//! self-hosted backend uses its own VAPID keys)", G-07 evidence docs/benchmarks/g07-push.md). Expected behaviour from
//! RFC 8291 / RFC 8292 / RFC 8030 and those documents, not from the code:
//!
//! * the message encryption reproduces RFC 8291 Appendix A byte for byte, and a browser (its static ECDH key and auth
//!   secret) decrypts every real send, which uses a fresh ephemeral key and salt each time;
//! * the VAPID header is `vapid t=<ES256 JWT>, k=<public key>`; the JWT verifies against `k`, `aud` is the endpoint's
//!   origin, `exp` is in the future and at most 24 h ahead, `sub` is the operator's `mailto:`/`https:` contact;
//! * the key comes from an operator PKCS#8 PEM file (as `openssl genpkey` writes it); key and contact are both set
//!   or both unset; a malformed key or contact is refused;
//! * the gateway POSTs the encrypted wake-up with `TTL`, `Urgency`, `Content-Encoding: aes128gcm`,
//!   `Content-Type: application/octet-stream` (exactly one content type on the wire) and the VAPID header; `201` is
//!   accepted, `404`/`410` gone, anything else or no answer failed; a non-Web-Push subscription is never sent;
//! * the browser-chosen endpoint goes through the SSRF egress guard: a loopback endpoint is never contacted.

use std::sync::Mutex;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use egress::{Deployment, EgressGuard, EgressPolicy};
use events::push::{Delivery, PushGateway, Subscription};
use events::webhooks::{
    TransportError, TransportFuture, WebhookRequest, WebhookResponse, WebhookTransport,
};
use ring::{aead, agreement, hkdf, rand::SystemRandom, signature};
use service::webhook_http::GuardedWebhookTransport;
use service::webpush::{
    JWT_LIFETIME_SECS, VapidKey, VapidSubject, WebPushError, WebPushGateway, WebPushSettings,
    audience, encrypt, seal,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn b64(b: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(b)
}
fn unb64(s: &str) -> Vec<u8> {
    URL_SAFE_NO_PAD.decode(s).expect("base64url")
}

// RFC 8291 Appendix A. The ECDH secret is the RFC's `ecdh_secret` intermediate value.
const PLAINTEXT: &str = "When I grow up, I want to be a watermelon";
const AS_PUBLIC: &str =
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const UA_PUBLIC: &str =
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const ECDH_SECRET: &str = "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs";
const AUTH: &str = "BTBZMqHH6r4Tts7J_aSIgg";
const SALT: &str = "DGv6ra1nlYgDCS1FRnbzlw";
const BODY: &str = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

/// An operator key file as another tool writes it: a fresh P-256 key from `rcgen`, PKCS#8 PEM, with its raw public
/// point (never committed: no key material in the repository).
fn operator_key() -> (String, Vec<u8>) {
    let k = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).expect("rcgen");
    (k.serialize_pem(), k.public_key_raw().to_vec())
}

fn instance_key() -> VapidKey {
    VapidKey::from_pkcs8(&VapidKey::generate_pkcs8().unwrap()).unwrap()
}

#[test]
fn encryption_reproduces_rfc8291_appendix_a() {
    let salt: [u8; 16] = unb64(SALT).try_into().unwrap();
    let body = seal(
        &unb64(ECDH_SECRET),
        &unb64(AUTH),
        &unb64(UA_PUBLIC),
        &unb64(AS_PUBLIC),
        &salt,
        PLAINTEXT.as_bytes(),
    )
    .unwrap();
    assert_eq!(b64(&body), BODY);
}

struct Len(usize);
impl hkdf::KeyType for Len {
    fn len(&self) -> usize {
        self.0
    }
}
fn expand(salt: &[u8], ikm: &[u8], info: &[u8], n: usize) -> Vec<u8> {
    let mut out = vec![0u8; n];
    hkdf::Salt::new(hkdf::HKDF_SHA256, salt)
        .extract(ikm)
        .expand(&[info], Len(n))
        .unwrap()
        .fill(&mut out)
        .unwrap();
    out
}

/// A browser: a P-256 key pair and an auth secret. `ring` keys are single use, so one browser decrypts one message.
struct Browser {
    key: agreement::EphemeralPrivateKey,
    public: Vec<u8>,
    auth: [u8; 16],
}

fn browser() -> Browser {
    let rng = SystemRandom::new();
    let key = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).unwrap();
    let public = key.compute_public_key().unwrap().as_ref().to_vec();
    let mut auth = [0u8; 16];
    ring::rand::SecureRandom::fill(&rng, &mut auth).unwrap();
    Browser { key, public, auth }
}

/// What the user agent does with an `aes128gcm` body (RFC 8291 §3.4, RFC 8188 §2).
fn decrypt(b: Browser, body: &[u8]) -> Vec<u8> {
    let salt = &body[..16];
    let rs = u32::from_be_bytes(body[16..20].try_into().unwrap());
    assert_eq!(rs, 4096);
    let idlen = body[20] as usize;
    assert_eq!(idlen, 65);
    let as_public = &body[21..21 + idlen];
    let sealed = &body[21 + idlen..];
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, as_public);
    let secret = agreement::agree_ephemeral(b.key, &peer, |s| s.to_vec()).unwrap();
    let mut info = b"WebPush: info\0".to_vec();
    info.extend_from_slice(&b.public);
    info.extend_from_slice(as_public);
    let ikm = expand(&b.auth, &secret, &info, 32);
    let cek = expand(salt, &ikm, b"Content-Encoding: aes128gcm\0", 16);
    let nonce: [u8; 12] = expand(salt, &ikm, b"Content-Encoding: nonce\0", 12)
        .try_into()
        .unwrap();
    let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_128_GCM, &cek).unwrap());
    let mut buf = sealed.to_vec();
    let plain = key
        .open_in_place(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::empty(),
            &mut buf,
        )
        .expect("the browser decrypts the record")
        .to_vec();
    assert_eq!(plain.last(), Some(&2), "single last record, no padding");
    plain[..plain.len() - 1].to_vec()
}

#[test]
fn a_browser_decrypts_every_send_and_each_send_is_fresh() {
    let wake = br#"{"v":1,"e":"AAAAAAAAAAAAAAAAAAAAAA","t":"mail"}"#;
    let b1 = browser();
    let (p, a) = (b1.public.clone(), b1.auth);
    let first = encrypt(&p, &a, wake).unwrap();
    let second = encrypt(&p, &a, wake).unwrap();
    assert_ne!(first[..16], second[..16], "a fresh salt per message");
    assert_ne!(
        first[21..86],
        second[21..86],
        "a fresh ephemeral key per message"
    );
    assert_eq!(decrypt(b1, &first), wake);

    // Malformed browser keys and an oversized payload are refused before any crypto output.
    assert_eq!(
        encrypt(&p[..64], &a, wake),
        Err(WebPushError::InvalidSubscription)
    );
    assert_eq!(
        encrypt(&p, &a[..15], wake),
        Err(WebPushError::InvalidSubscription)
    );
    assert_eq!(
        encrypt(&p, &a, &vec![b'x'; 4000]),
        Err(WebPushError::TooLarge)
    );
}

fn jwt_parts(authorization: &str) -> (String, String) {
    let rest = authorization
        .strip_prefix("vapid t=")
        .expect("vapid scheme");
    let (t, k) = rest.split_once(", k=").expect("t and k");
    (t.to_owned(), k.to_owned())
}

#[test]
fn vapid_header_verifies_against_the_instance_key_with_origin_audience() {
    let key = instance_key();
    let subject = VapidSubject::parse("mailto:ops@mail.example.org").unwrap();
    let now = 1_800_000_000;
    let header = key
        .authorization(
            "https://fcm.googleapis.com:443/fcm/send/abc?x=1",
            &subject,
            now,
        )
        .unwrap();
    let (jwt, k) = jwt_parts(&header);
    assert_eq!(k, key.public_key());
    let public = unb64(&k);
    assert_eq!(
        (public.len(), public[0]),
        (65, 4),
        "uncompressed P-256 point"
    );

    let segs: Vec<&str> = jwt.split('.').collect();
    assert_eq!(segs.len(), 3);
    let head: serde_json::Value = serde_json::from_slice(&unb64(segs[0])).unwrap();
    assert_eq!(head, serde_json::json!({"typ": "JWT", "alg": "ES256"}));
    let claims: serde_json::Value = serde_json::from_slice(&unb64(segs[1])).unwrap();
    assert_eq!(claims["aud"], "https://fcm.googleapis.com");
    assert_eq!(claims["sub"], "mailto:ops@mail.example.org");
    let exp = claims["exp"].as_u64().unwrap();
    assert!(exp > now && exp <= now + 24 * 3600, "exp within 24 h");
    assert_eq!(exp, now + JWT_LIFETIME_SECS);

    let sig = unb64(segs[2]);
    assert_eq!(sig.len(), 64, "ES256 raw r||s");
    signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, &public)
        .verify(format!("{}.{}", segs[0], segs[1]).as_bytes(), &sig)
        .expect("signature verifies against k");

    // Another instance's key does not verify it.
    let other = instance_key();
    assert!(
        signature::UnparsedPublicKey::new(
            &signature::ECDSA_P256_SHA256_FIXED,
            unb64(&other.public_key())
        )
        .verify(format!("{}.{}", segs[0], segs[1]).as_bytes(), &sig)
        .is_err()
    );
    assert_eq!(
        audience("https://updates.push.services.mozilla.com/wpush/v2/x").unwrap(),
        "https://updates.push.services.mozilla.com"
    );
    assert_eq!(
        audience("https://push.example.net:8443/p").unwrap(),
        "https://push.example.net:8443"
    );
}

#[test]
fn operator_key_file_and_contact_settings() {
    // A PKCS#8 PEM key written by another tool loads, with that tool's public point.
    let (pem, public) = operator_key();
    let key = VapidKey::from_pem(&pem).expect("PKCS#8 PEM key");
    assert_eq!(key.public_key(), b64(&public));
    assert_eq!(key.public_key().len(), 87);
    assert_eq!(
        VapidKey::from_pem(&pem).unwrap().public_key(),
        key.public_key()
    );
    let body: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
    assert!(
        !format!("{key:?}").contains(&body[..24]),
        "Debug never shows the key"
    );

    // Malformed: not PEM, a corrupted body, a truncated key, an empty file.
    let first = pem.lines().next().unwrap();
    let last = pem.lines().last().unwrap();
    for bad in [
        String::new(),
        "not a key".to_owned(),
        format!("{first}\n!!!!\n{last}\n"),
        format!("{first}\n{}\n{last}\n", &body[..32]),
        pem.replace(&body[40..48], "AAAAAAAA"),
    ] {
        assert_eq!(
            VapidKey::from_pem(&bad).unwrap_err(),
            WebPushError::InvalidKey,
            "{bad:?}"
        );
    }

    for ok in [
        "mailto:ops@mail.example.org",
        " https://mail.example.org/contact ",
        "mailto:yönetici@posta.örnek.tr",
    ] {
        assert!(VapidSubject::parse(ok).is_ok(), "{ok:?}");
    }
    for bad in [
        "",
        "   ",
        "ops@mail.example.org",
        "mailto:",
        "mailto:nobody",
        "mailto:@example.org",
        "mailto:a@b@c",
        "http://mail.example.org",
        "https://",
        "javascript:alert(1)",
        "mailto:ops@mail.example.org\nBcc: x@y",
    ] {
        assert_eq!(
            VapidSubject::parse(bad).unwrap_err(),
            WebPushError::InvalidSubject,
            "{bad:?}"
        );
    }

    assert!(WebPushSettings::from_values(None, None).unwrap().is_none());
    let s = WebPushSettings::from_values(Some(&pem), Some("mailto:ops@mail.example.org"))
        .unwrap()
        .expect("configured");
    assert_eq!(s.key.public_key(), key.public_key());
    assert_eq!(
        WebPushSettings::from_values(Some(&pem), None).unwrap_err(),
        WebPushError::Incomplete
    );
    assert_eq!(
        WebPushSettings::from_values(None, Some("mailto:ops@mail.example.org")).unwrap_err(),
        WebPushError::Incomplete
    );
    assert_eq!(
        WebPushSettings::from_values(Some("garbage"), Some("mailto:ops@mail.example.org"))
            .unwrap_err(),
        WebPushError::InvalidKey
    );
}

/// One recorded request: URL, headers, body.
type Seen = (String, Vec<(String, String)>, Vec<u8>);

/// Records each request and answers a fixed status (or a transport failure).
struct Recorder {
    answer: Result<u16, TransportError>,
    seen: Mutex<Vec<Seen>>,
}

impl Recorder {
    fn new(answer: Result<u16, TransportError>) -> Self {
        Recorder {
            answer,
            seen: Mutex::new(Vec::new()),
        }
    }
}

impl WebhookTransport for Recorder {
    fn post<'a>(&'a self, request: &'a WebhookRequest<'a>) -> TransportFuture<'a> {
        self.seen.lock().unwrap().push((
            request.url.to_owned(),
            request
                .headers
                .iter()
                .map(|(k, v)| ((*k).to_owned(), v.clone()))
                .collect(),
            request.body.to_vec(),
        ));
        let answer = self.answer.map(|status| WebhookResponse {
            status,
            body: Vec::new(),
        });
        Box::pin(std::future::ready(answer))
    }
}

fn settings() -> WebPushSettings {
    WebPushSettings {
        key: std::sync::Arc::new(instance_key()),
        subject: VapidSubject::parse("mailto:ops@mail.example.org").unwrap(),
    }
}

const ENDPOINT: &str = "https://push.example.net/wpush/v2/abc";

fn subscription(b: &Browser) -> Subscription {
    Subscription::WebPush {
        endpoint: ENDPOINT.to_owned(),
        p256dh: b64(&b.public),
        auth: b64(&b.auth),
    }
}

fn fixed_now() -> u64 {
    1_800_000_000
}

#[tokio::test]
async fn gateway_sends_an_encrypted_signed_wake_up_and_maps_answers() {
    let wake = br#"{"v":1,"e":"q83vEjRWeJA0VniQEjRWeA","t":"mail"}"#;
    let b = browser();
    let sub = subscription(&b);
    let instance = settings();
    let gw = WebPushGateway::new(instance.clone(), Recorder::new(Ok(201))).with_clock(fixed_now);
    assert_eq!(gw.deliver(&sub, wake).await, Delivery::Accepted);

    let seen = std::mem::take(&mut *gw_seen(&gw));
    assert_eq!(seen.len(), 1);
    let (url, headers, body) = &seen[0];
    assert_eq!(url, ENDPOINT);
    let h = |name: &str| {
        let v: Vec<&String> = headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v)
            .collect();
        assert_eq!(v.len(), 1, "exactly one {name}");
        v[0].clone()
    };
    assert_eq!(h("content-encoding"), "aes128gcm");
    assert_eq!(h("content-type"), "application/octet-stream");
    assert_eq!(h("urgency"), "high");
    let ttl: u32 = h("ttl").parse().unwrap();
    assert!(ttl > 0 && ttl <= 24 * 3600);
    let (jwt, k) = jwt_parts(&h("authorization"));
    assert_eq!(k, instance.key.public_key());
    let claims: serde_json::Value =
        serde_json::from_slice(&unb64(jwt.split('.').nth(1).unwrap())).unwrap();
    assert_eq!(claims["aud"], "https://push.example.net");
    assert_eq!(decrypt(b, body), wake, "only the browser's keys open it");

    for (answer, want) in [
        (Ok(200), Delivery::Accepted),
        (Ok(202), Delivery::Accepted),
        (Ok(404), Delivery::Gone),
        (Ok(410), Delivery::Gone),
        (Ok(301), Delivery::Failed),
        (Ok(400), Delivery::Failed),
        (Ok(403), Delivery::Failed),
        (Ok(413), Delivery::Failed),
        (Ok(429), Delivery::Failed),
        (Ok(500), Delivery::Failed),
        (Err(TransportError::Refused), Delivery::Failed),
        (Err(TransportError::Failed), Delivery::Failed),
    ] {
        let gw = WebPushGateway::new(settings(), Recorder::new(answer));
        assert_eq!(
            gw.deliver(&subscription(&browser()), wake).await,
            want,
            "{answer:?}"
        );
    }

    // Not a Web Push subscription, or a malformed one: nothing is sent.
    let gw = WebPushGateway::new(settings(), Recorder::new(Ok(201)));
    let bad = [
        Subscription::Apns {
            token: "ab".repeat(32),
        },
        Subscription::Fcm {
            token: "fcm-token".to_owned(),
        },
        Subscription::WebPush {
            endpoint: "http://push.example.net/x".to_owned(),
            p256dh: b64(&browser().public),
            auth: b64(&[0u8; 16]),
        },
        Subscription::WebPush {
            endpoint: ENDPOINT.to_owned(),
            p256dh: b64(&[4u8; 33]),
            auth: b64(&[0u8; 16]),
        },
    ];
    for sub in &bad {
        assert_eq!(gw.deliver(sub, wake).await, Delivery::Failed);
    }
    assert!(gw_seen(&gw).is_empty());
}

fn gw_seen<'a>(gw: &'a WebPushGateway<Recorder>) -> std::sync::MutexGuard<'a, Vec<Seen>> {
    gw.transport().seen.lock().unwrap()
}

#[tokio::test]
async fn a_loopback_endpoint_never_receives_a_push_through_the_egress_guard() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let guard = EgressGuard::new(EgressPolicy::self_hosted());
    let gw = WebPushGateway::new(settings(), GuardedWebhookTransport::new(guard));
    let b = browser();
    let sub = Subscription::WebPush {
        endpoint: format!("https://127.0.0.1:{port}/wpush/x"),
        p256dh: b64(&b.public),
        auth: b64(&b.auth),
    };
    assert_eq!(gw.deliver(&sub, b"{}").await, Delivery::Failed);
    let accepted =
        tokio::time::timeout(std::time::Duration::from_millis(300), listener.accept()).await;
    assert!(accepted.is_err(), "the guard refused before connecting");
}

#[tokio::test]
async fn the_guarded_transport_sends_exactly_one_content_type() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let mut seen = Vec::new();
        for _ in 0..2 {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let mut n = 0;
            loop {
                let r = s.read(&mut buf[n..]).await.unwrap();
                n += r;
                if r == 0 || buf[..n].windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            seen.push(String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase());
            s.write_all(b"HTTP/1.1 201 Created\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                .await
                .unwrap();
        }
        seen
    });
    let policy =
        EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"]).unwrap();
    let transport = GuardedWebhookTransport::with_guard(EgressGuard::new(policy)).allow_http();
    let url = format!("http://127.0.0.1:{port}/x");
    let custom = WebhookRequest {
        url: &url,
        headers: vec![("content-type", "application/octet-stream".to_owned())],
        body: b"x",
    };
    assert_eq!(transport.post(&custom).await.unwrap().status, 201);
    let plain = WebhookRequest {
        url: &url,
        headers: vec![],
        body: b"{}",
    };
    assert_eq!(transport.post(&plain).await.unwrap().status, 201);
    let seen = server.await.unwrap();
    let types = |raw: &str| {
        raw.lines()
            .filter(|l| l.starts_with("content-type:"))
            .map(|l| l["content-type:".len()..].trim().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(types(&seen[0]), vec!["application/octet-stream"]);
    assert_eq!(
        types(&seen[1]),
        vec!["application/json"],
        "webhooks keep JSON"
    );
}

/// P10.13: the API and worker processes read the same VAPID identity (`WebPushSettings::from_env`), and a process
/// with one builds the production Web Push gateway (APNs/FCM stay unset until their credentials exist, M07/M08).
#[test]
fn processes_share_the_vapid_settings_and_build_the_web_push_gateway() {
    let (pem, public) = operator_key();
    let dir = std::env::temp_dir().join(format!("towhom-webpush-env-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("vapid.pem");
    std::fs::write(&path, &pem).unwrap();
    let path = path.to_string_lossy().into_owned();
    let vars = |pairs: Vec<(&'static str, String)>| {
        move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone())
    };

    let none = WebPushSettings::from_env(vars(vec![("TOWHOM_VAPID_SUBJECT", " ".into())])).unwrap();
    assert!(none.is_none());
    let off = service::webpush::production_gateways(none);
    assert!(off.web_push.is_none() && off.apns.is_none() && off.fcm.is_none());

    let s = WebPushSettings::from_env(vars(vec![
        ("TOWHOM_VAPID_PRIVATE_KEY_FILE", path.clone()),
        ("TOWHOM_VAPID_SUBJECT", "mailto:ops@mail.example.org".into()),
    ]))
    .unwrap()
    .expect("configured");
    assert_eq!(unb64(&s.key.public_key()), public);
    let on = service::webpush::production_gateways(Some(s));
    assert!(on.web_push.is_some() && on.apns.is_none() && on.fcm.is_none());

    for (pairs, name) in [
        (
            vec![("TOWHOM_VAPID_PRIVATE_KEY_FILE", path.clone())],
            "TOWHOM_VAPID_SUBJECT",
        ),
        (
            vec![
                ("TOWHOM_VAPID_PRIVATE_KEY_FILE", path.clone()),
                ("TOWHOM_VAPID_SUBJECT", "ftp://ops.example.org".into()),
            ],
            "TOWHOM_VAPID_SUBJECT",
        ),
        (
            vec![
                (
                    "TOWHOM_VAPID_PRIVATE_KEY_FILE",
                    "/nonexistent/vapid.pem".into(),
                ),
                ("TOWHOM_VAPID_SUBJECT", "mailto:ops@mail.example.org".into()),
            ],
            "TOWHOM_VAPID_PRIVATE_KEY_FILE",
        ),
    ] {
        let e = WebPushSettings::from_env(vars(pairs)).unwrap_err();
        assert!(e.contains(name), "{e}");
        assert!(!e.contains("PRIVATE KEY-----"), "{e}");
    }
    std::fs::remove_dir_all(&dir).ok();
}
