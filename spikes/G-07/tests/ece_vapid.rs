// SPDX-License-Identifier: AGPL-3.0-only
//! Offline checks: RFC 8291 Appendix A test vector, round trips, the VAPID JWT rules a push service enforces and
//! the opaque wake-up payload contract.

use p256::SecretKey;
use towhom_spike_g07::*;

// RFC 8291 Appendix A ("Intermediate Values for Encryption").
const PLAINTEXT: &str = "When I grow up, I want to be a watermelon";
const AS_PRIVATE: &str = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
const AS_PUBLIC: &str =
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const UA_PRIVATE: &str = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94";
const UA_PUBLIC: &str =
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const AUTH: &str = "BTBZMqHH6r4Tts7J_aSIgg";
const SALT: &str = "DGv6ra1nlYgDCS1FRnbzlw";
const BODY: &str = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

fn key(b: &str) -> SecretKey {
    SecretKey::from_slice(&unb64(b).unwrap()).unwrap()
}

#[test]
fn rfc8291_vector_encrypts_byte_for_byte() {
    let as_key = key(AS_PRIVATE);
    assert_eq!(b64(as_key.public_key().to_sec1_bytes().as_ref()), AS_PUBLIC);
    let salt: [u8; 16] = unb64(SALT).unwrap().try_into().unwrap();
    let body = encrypt_with(
        &unb64(UA_PUBLIC).unwrap(),
        &unb64(AUTH).unwrap(),
        PLAINTEXT.as_bytes(),
        &as_key,
        &salt,
    )
    .unwrap();
    assert_eq!(b64(&body), BODY);
}

#[test]
fn rfc8291_vector_decrypts_as_the_user_agent() {
    let plain = decrypt(
        &key(UA_PRIVATE),
        &unb64(AUTH).unwrap(),
        &unb64(BODY).unwrap(),
    )
    .unwrap();
    assert_eq!(String::from_utf8(plain).unwrap(), PLAINTEXT);
}

fn fake_browser() -> (SecretKey, Subscription) {
    let ua = SecretKey::random(&mut rand_core::OsRng);
    let mut auth = [0u8; 16];
    rand_core::RngCore::fill_bytes(&mut rand_core::OsRng, &mut auth);
    let json = format!(
        r#"{{"endpoint":"https://push.example.net/wpush/abc","expirationTime":null,"keys":{{"p256dh":"{}","auth":"{}"}}}}"#,
        b64(ua.public_key().to_sec1_bytes().as_ref()),
        b64(&auth)
    );
    (ua, Subscription::from_json(&json).unwrap())
}

#[test]
fn every_send_uses_a_fresh_key_and_salt() {
    let (ua, sub) = fake_browser();
    let wake = WakeUp::new(WakeKind::Mail);
    let a = encrypt(&sub, wake.to_json().as_bytes()).unwrap();
    let b = encrypt(&sub, wake.to_json().as_bytes()).unwrap();
    assert_ne!(a[..16], b[..16], "salt reused");
    assert_ne!(a[21..86], b[21..86], "ephemeral key reused");
    for body in [&a, &b] {
        assert_eq!(
            WakeUp::parse(std::str::from_utf8(&decrypt(&ua, &sub.auth, body).unwrap()).unwrap())
                .unwrap(),
            wake
        );
    }
    // A wake-up is tiny: header 86 + JSON + delimiter 1 + tag 16, far under the 4096-byte push limit.
    assert!(a.len() < 200, "{} bytes", a.len());
}

#[test]
fn wrong_auth_secret_or_tampering_fails_to_decrypt() {
    let (ua, sub) = fake_browser();
    let mut body = encrypt(&sub, b"x").unwrap();
    assert!(decrypt(&ua, &[0u8; 16], &body).is_err());
    let last = body.len() - 1;
    body[last] ^= 1;
    assert!(decrypt(&ua, &sub.auth, &body).is_err());
}

#[test]
fn oversized_plaintext_is_refused_before_sending() {
    let (_, sub) = fake_browser();
    assert!(encrypt(&sub, &vec![b'a'; MAX_PLAINTEXT]).unwrap().len() <= 4096);
    assert!(matches!(
        encrypt(&sub, &vec![b'a'; MAX_PLAINTEXT + 1]),
        Err(PushError::Invalid(_))
    ));
}

#[test]
fn malformed_subscriptions_are_rejected() {
    let ok_key =
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
    let sub = |endpoint: &str, p256dh: &str, auth: &str| {
        Subscription::from_json(&format!(
            r#"{{"endpoint":"{endpoint}","keys":{{"p256dh":"{p256dh}","auth":"{auth}"}}}}"#
        ))
    };
    assert!(sub("https://p.example/x", ok_key, AUTH).is_ok());
    assert!(
        sub("https://p.example/x", ok_key, &format!("{AUTH}==")).is_ok(),
        "padded base64url accepted"
    );
    assert!(
        sub("http://p.example/x", ok_key, AUTH).is_err(),
        "plain http endpoint"
    );
    // Plaintext http is allowed only when the host is exactly a loopback address, not a prefix match on the string.
    assert!(
        sub("http://127.0.0.1:4000/p/1", ok_key, AUTH).is_ok(),
        "loopback with port"
    );
    assert!(sub("http://127.0.0.1/p", ok_key, AUTH).is_ok(), "loopback");
    assert!(
        sub("http://[::1]:4000/p", ok_key, AUTH).is_ok(),
        "IPv6 loopback"
    );
    for spoof in [
        "http://127.0.0.1.attacker.example/push",
        "http://127.0.0.1.attacker.example:80/push",
        "http://127.0.0.1@attacker.example/push",
        "http://user@127.0.0.1/push",
        "http://127.0.0.10/push",
        "http://127.0.0.1:/push",
        "http://127.0.0.1:4000x/push",
        "http://127.0.0.1:99999/push",
        "HTTP://127.0.0.1.attacker.example/push",
        "http://localhost.attacker.example/push",
        "http:///push",
    ] {
        assert!(
            matches!(sub(spoof, ok_key, AUTH), Err(PushError::Invalid(_))),
            "non-loopback plaintext endpoint {spoof} must be PushError::Invalid"
        );
    }
    assert!(
        sub("https://p.example/x", &ok_key[..ok_key.len() - 2], AUTH).is_err(),
        "truncated key"
    );
    assert!(sub("https://p.example/x", "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", AUTH).is_err(), "not on the curve");
    assert!(
        sub("https://p.example/x", ok_key, "c2hvcnQ").is_err(),
        "short auth"
    );
    assert!(
        sub("https://p.example/x", ok_key, "%%%").is_err(),
        "not base64url"
    );
    assert!(Subscription::from_json("{}").is_err());
    assert!(Subscription::from_json("").is_err());
}

#[test]
fn vapid_header_verifies_like_a_push_service() {
    let vapid = VapidKey::generate();
    let endpoint = "https://updates.push.services.mozilla.com/wpush/v2/abc";
    let now = 1_800_000_000;
    let h = vapid
        .authorization(endpoint, "mailto:ops@example.com", now, 12 * 3600)
        .unwrap();
    let claims = verify_vapid(&h, endpoint, now).unwrap();
    assert_eq!(claims.aud, "https://updates.push.services.mozilla.com");
    assert_eq!(claims.exp, now + 12 * 3600);
    assert_eq!(b64(&claims.public_key), vapid.public_key_b64());
    assert_eq!(unb64(&vapid.public_key_b64()).unwrap().len(), 65);

    // Another push service's origin, an expired token, a token over 24 h, a foreign signature, a bad sub.
    assert!(verify_vapid(&h, "https://fcm.googleapis.com/fcm/send/abc", now).is_err());
    assert!(verify_vapid(&h, endpoint, now + 12 * 3600).is_err());
    let long = vapid
        .authorization(
            endpoint,
            "mailto:ops@example.com",
            now,
            MAX_JWT_LIFETIME_SECS + 1,
        )
        .unwrap();
    assert!(verify_vapid(&long, endpoint, now).is_err());
    let day = vapid
        .authorization(
            endpoint,
            "mailto:ops@example.com",
            now,
            MAX_JWT_LIFETIME_SECS,
        )
        .unwrap();
    assert!(verify_vapid(&day, endpoint, now).is_ok());
    let other = VapidKey::generate();
    let forged = format!(
        "{}, k={}",
        h.split(", k=").next().unwrap(),
        other.public_key_b64()
    );
    assert_eq!(
        verify_vapid(&forged, endpoint, now).unwrap_err(),
        "bad signature"
    );
    let no_sub = vapid
        .authorization(endpoint, "ops@example.com", now, 3600)
        .unwrap();
    assert!(verify_vapid(&no_sub, endpoint, now).is_err());
}

#[test]
fn vapid_key_round_trips_from_its_secret() {
    let raw = unb64(AS_PRIVATE).unwrap();
    let vapid = VapidKey::from_secret(&raw).unwrap();
    assert_eq!(vapid.public_key_b64(), AS_PUBLIC);
    assert!(VapidKey::from_secret(&[0u8; 32]).is_err());
    assert!(VapidKey::from_secret(&[1u8; 31]).is_err());
}

#[test]
fn wake_up_payload_is_opaque_and_strict() {
    let w = WakeUp::new(WakeKind::Approval);
    let json = w.to_json();
    assert_eq!(WakeUp::parse(&json).unwrap(), w);
    assert_eq!(w.event_id.len(), 22);
    assert_ne!(
        WakeUp::new(WakeKind::Mail).event_id,
        WakeUp::new(WakeKind::Mail).event_id
    );
    let id = &w.event_id;
    for bad in [
        format!(r#"{{"v":1,"e":"{id}","t":"mail","subject":"Invoice"}}"#), // any extra field (content leak)
        format!(r#"{{"v":1,"e":"{id}","t":"mail","from":"a@b.c"}}"#),
        format!(r#"{{"v":2,"e":"{id}","t":"mail"}}"#),
        format!(r#"{{"v":1,"e":"{id}","t":"newsletter"}}"#),
        r#"{"v":1,"e":"msg-42","t":"mail"}"#.to_string(), // a structured / guessable ID
        format!(r#"{{"v":1,"e":"{id}"}}"#),
        "Yeni e-posta: Fatura ğüşiöç".to_string(),
        String::new(),
    ] {
        assert!(WakeUp::parse(&bad).is_err(), "accepted {bad}");
    }
}
