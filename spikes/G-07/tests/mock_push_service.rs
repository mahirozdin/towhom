// SPDX-License-Identifier: AGPL-3.0-only
//! `send()` against a loopback push service that checks what real ones check (RFC 8030 headers, RFC 8292 VAPID
//! bound to the subscription's applicationServerKey) and plays the user agent (decrypts with the browser's key).
//! It also answers with the error statuses the backend must handle (410, 429, 413, 403, 5xx).

mod support;

use p256::SecretKey;
use std::sync::{Arc, Mutex};
use support::{Request, Response, serve};
use towhom_spike_g07::*;

struct Received {
    headers: std::collections::HashMap<String, String>,
    plaintext: Vec<u8>,
}

/// A push service holding one subscription made with `server_key` (the VAPID public key the page subscribed with).
/// `/gone` answers 410, `/busy` 429, `/big` 413, `/down` 503; anything else is a live subscription.
fn push_service(
    ua: SecretKey,
    auth: Vec<u8>,
    server_key: String,
) -> (String, Arc<Mutex<Vec<Received>>>) {
    let inbox = Arc::new(Mutex::new(Vec::new()));
    let sink = inbox.clone();
    let base = Arc::new(Mutex::new(String::new()));
    let base_in = base.clone();
    let url = serve(move |req: Request| {
        let endpoint = format!("{}{}", base_in.lock().unwrap(), req.path);
        match req.path.as_str() {
            "/gone" => return Response::new(410, "text/plain", "subscription expired"),
            "/busy" => return Response::new(429, "text/plain", "").header("Retry-After", "17"),
            "/big" => return Response::new(413, "text/plain", ""),
            "/down" => return Response::new(503, "text/plain", "maintenance"),
            _ => {}
        }
        if req.method != "POST" {
            return Response::new(405, "text/plain", "");
        }
        let ttl_ok = req
            .headers
            .get("ttl")
            .and_then(|v| v.parse::<u64>().ok())
            .is_some();
        if !ttl_ok || req.headers.get("content-encoding").map(String::as_str) != Some("aes128gcm") {
            return Response::new(
                400,
                "text/plain",
                "TTL and Content-Encoding: aes128gcm required",
            );
        }
        let auth_header = req
            .headers
            .get("authorization")
            .cloned()
            .unwrap_or_default();
        let claims = match verify_vapid(&auth_header, &endpoint, unix_now()) {
            Ok(c) => c,
            Err(e) => return Response::new(401, "text/plain", e),
        };
        if b64(&claims.public_key) != server_key {
            return Response::new(
                403,
                "text/plain",
                "VAPID key does not match the subscription",
            );
        }
        let plaintext = match decrypt(&ua, &auth, &req.body) {
            Ok(p) => p,
            Err(e) => return Response::new(400, "text/plain", e.to_string()),
        };
        sink.lock().unwrap().push(Received {
            headers: req.headers,
            plaintext,
        });
        Response::new(201, "text/plain", "").header("Location", "/m/1")
    });
    *base.lock().unwrap() = url.clone();
    (url, inbox)
}

fn setup(vapid: &VapidKey, path: &str) -> (Subscription, Arc<Mutex<Vec<Received>>>) {
    let ua = SecretKey::random(&mut rand_core::OsRng);
    let auth = vec![7u8; 16];
    let (base, inbox) = push_service(ua.clone(), auth.clone(), vapid.public_key_b64());
    let sub = Subscription::from_json(&format!(
        r#"{{"endpoint":"{base}{path}","keys":{{"p256dh":"{}","auth":"{}"}}}}"#,
        b64(ua.public_key().to_sec1_bytes().as_ref()),
        b64(&auth)
    ))
    .unwrap();
    (sub, inbox)
}

#[test]
fn wake_up_is_accepted_and_decrypts_to_the_opaque_payload_only() {
    let vapid = VapidKey::generate();
    let (sub, inbox) = setup(&vapid, "/wpush/s1");
    let wake = WakeUp::new(WakeKind::Mail);
    let topic = "mail-acct1".to_string();
    let opts = SendOptions {
        ttl_secs: 600,
        urgency: Urgency::High,
        topic: Some(topic.clone()),
        ..Default::default()
    };
    let out = send(&agent(), &vapid, &sub, &wake, &opts).unwrap();
    assert!(
        matches!(out, Outcome::Accepted { status: 201, .. }),
        "{out:?}"
    );
    let inbox = inbox.lock().unwrap();
    assert_eq!(inbox.len(), 1);
    let got = &inbox[0];
    assert_eq!(
        WakeUp::parse(std::str::from_utf8(&got.plaintext).unwrap()).unwrap(),
        wake
    );
    assert_eq!(got.headers["ttl"], "600");
    assert_eq!(got.headers["urgency"], "high");
    assert_eq!(got.headers["topic"], topic);
    assert_eq!(got.headers["content-type"], "application/octet-stream");
}

#[test]
fn a_different_vapid_key_is_refused() {
    let vapid = VapidKey::generate();
    let (sub, inbox) = setup(&vapid, "/wpush/s2");
    let other = VapidKey::generate();
    let out = send(
        &agent(),
        &other,
        &sub,
        &WakeUp::new(WakeKind::Mail),
        &SendOptions::default(),
    )
    .unwrap();
    assert!(
        matches!(out, Outcome::Rejected { status: 403, .. }),
        "{out:?}"
    );
    assert!(inbox.lock().unwrap().is_empty());
}

#[test]
fn error_statuses_map_to_backend_actions() {
    let vapid = VapidKey::generate();
    let a = agent();
    let w = WakeUp::new(WakeKind::Sync);
    let o = SendOptions::default();
    assert_eq!(
        send(&a, &vapid, &setup(&vapid, "/gone").0, &w, &o).unwrap(),
        Outcome::Gone { status: 410 }
    );
    assert_eq!(
        send(&a, &vapid, &setup(&vapid, "/busy").0, &w, &o).unwrap(),
        Outcome::RateLimited {
            retry_after: Some(17)
        }
    );
    assert_eq!(
        send(&a, &vapid, &setup(&vapid, "/big").0, &w, &o).unwrap(),
        Outcome::TooLarge
    );
    assert!(matches!(
        send(&a, &vapid, &setup(&vapid, "/down").0, &w, &o).unwrap(),
        Outcome::Rejected { status: 503, .. }
    ));
}

#[test]
fn invalid_topic_is_refused_before_sending() {
    let vapid = VapidKey::generate();
    let (sub, inbox) = setup(&vapid, "/wpush/s3");
    for topic in ["a".repeat(33), "has space".into(), "slash/no".into()] {
        let opts = SendOptions {
            topic: Some(topic),
            ..Default::default()
        };
        assert!(matches!(
            send(&agent(), &vapid, &sub, &WakeUp::new(WakeKind::Mail), &opts),
            Err(PushError::Invalid(_))
        ));
    }
    assert!(inbox.lock().unwrap().is_empty());
}

#[test]
fn unreachable_push_service_is_a_transport_error() {
    let vapid = VapidKey::generate();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let ua = SecretKey::random(&mut rand_core::OsRng);
    let sub = Subscription::from_json(&format!(
        r#"{{"endpoint":"http://127.0.0.1:{port}/x","keys":{{"p256dh":"{}","auth":"{}"}}}}"#,
        b64(ua.public_key().to_sec1_bytes().as_ref()),
        b64(&[1u8; 16])
    ))
    .unwrap();
    let r = send(
        &agent(),
        &vapid,
        &sub,
        &WakeUp::new(WakeKind::Mail),
        &SendOptions::default(),
    );
    assert!(matches!(r, Err(PushError::Transport(_))), "{r:?}");
}
