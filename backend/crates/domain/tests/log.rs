// SPDX-License-Identifier: AGPL-3.0-only
//! Log and telemetry allowlist (P5.09; I-10, I-15; docs/operations/observability.md#log-and-telemetry-schema).
//!
//! Expected behaviour comes from the invariants, not from the implementation's output: a log line carries only
//! allowlisted keys with typed values, never a secret, body, subject or sender; a deliberately logged secret, a
//! subject/sender/body key or free text fails the scan, also when the secret is hex, base64 or percent-encoded.

use domain::id::Uuid;
use domain::log::{self, Event, Field, Level, Violation, scan, scan_all};

const APP_PASSWORD: &str = "abcd efgh ijkl mnop çğış";
const TOKEN: &str = "ya29.a0AfH6SMBx-refresh-token-canary";
const SUBJECT: &str = "Quarterly salary review — Gizli";
const SENDER: &str = "ceo@example.com";
const BODY: &str = "Please wire the funds before Friday";

fn canaries() -> Vec<&'static str> {
    vec![APP_PASSWORD, TOKEN, SUBJECT, SENDER, BODY]
}

fn id(s: &str) -> Uuid {
    s.parse().expect("uuid")
}

#[test]
fn allowlist_has_no_content_or_secret_field() {
    for forbidden in [
        "body",
        "subject",
        "snippet",
        "sender",
        "from",
        "to",
        "recipient",
        "email",
        "address",
        "password",
        "token",
        "secret",
        "key",
        "prompt",
        "message",
        "error",
        "text",
    ] {
        assert_eq!(
            Field::parse(forbidden),
            None,
            "{forbidden} must not be allowlisted"
        );
    }
    for f in Field::ALL {
        assert_eq!(Field::parse(f.as_str()), Some(*f));
        assert!(log::is_code(f.as_str()));
    }
}

#[test]
fn emitted_events_pass_the_scan() {
    let (_, lines) = log::capture(|| {
        log::emit(
            &Event::new(Level::Info, "vault.store")
                .with(
                    Field::OrganizationId,
                    id("01900000-0000-7000-8000-0000000000a0"),
                )
                .with(Field::KeyVersion, 2u32)
                .with(Field::AuthMethod, "app_password")
                .with(Field::Changed, true)
                .with(Field::Outcome, "ok"),
        );
    });
    assert_eq!(
        lines,
        vec![
            "{\"level\":\"info\",\"event\":\"vault.store\",\"organization_id\":\"01900000-0000-7000-8000-0000000000a0\",\
             \"key_version\":2,\"auth_method\":\"app_password\",\"changed\":true,\"outcome\":\"ok\"}"
                .to_owned()
        ]
    );
    assert_eq!(scan_all(&lines, &canaries()), vec![]);
}

#[test]
fn invalid_event_is_never_written_as_is() {
    // A secret smuggled in as a "code" (a leaked &'static str) and a wrong value type.
    let leaked: &'static str = Box::leak(APP_PASSWORD.to_owned().into_boxed_str());
    let bad = [
        Event::new(Level::Error, "vault.store").with(Field::ErrorCode, leaked),
        Event::new(Level::Error, "vault.store").with(Field::OrganizationId, 7u64),
        Event::new(Level::Error, "Vault Store"),
        Event::new(Level::Info, "x")
            .with(Field::Count, 1u64)
            .with(Field::Count, 2u64),
    ];
    for e in &bad {
        assert!(e.validate().is_err(), "{e:?}");
    }
    let (_, lines) = log::capture(|| bad.iter().for_each(log::emit));
    assert_eq!(lines.len(), 4);
    for l in &lines {
        assert_eq!(
            l,
            "{\"level\":\"error\",\"event\":\"log.rejected\",\"error_code\":\"schema_violation\"}"
        );
    }
    assert_eq!(scan_all(&lines, &canaries()), vec![]);
}

#[test]
fn deliberately_logged_secret_fails() {
    // Red proof: the raw sink, as `eprintln!("{password}")` or a formatted error would write it.
    let (_, lines) = log::capture(|| {
        log::write_raw(&format!("login failed for password {APP_PASSWORD}"));
        log::write_raw(&format!(
            "{{\"level\":\"error\",\"event\":\"vault.store\",\"error_code\":\"{}\"}}",
            "abcdefghijklmnop"
        ));
    });
    let found = scan_all(&lines, &["abcdefghijklmnop", APP_PASSWORD]);
    assert!(found.contains(&(0, Violation::Canary(1))), "{found:?}");
    assert!(found.contains(&(0, Violation::NotSchema)), "{found:?}");
    // A schema-shaped line whose code value is a planted secret: only the canary check can catch it.
    assert_eq!(
        scan(&lines[1], &["abcdefghijklmnop"]),
        vec![Violation::Canary(0)]
    );
}

#[test]
fn content_keys_and_free_text_fail() {
    let cases = [
        (
            format!("{{\"level\":\"info\",\"event\":\"sync.message\",\"subject\":\"{SUBJECT}\"}}"),
            2,
        ),
        (
            format!("{{\"level\":\"info\",\"event\":\"sync.message\",\"sender\":\"{SENDER}\"}}"),
            3,
        ),
        (
            format!("{{\"level\":\"info\",\"event\":\"ai.draft\",\"body\":\"{BODY}\"}}"),
            4,
        ),
        (
            format!("{{\"level\":\"info\",\"event\":\"auth.refresh\",\"token\":\"{TOKEN}\"}}"),
            1,
        ),
    ];
    for (line, canary) in &cases {
        let found = scan(line, &canaries());
        assert!(
            found.contains(&Violation::Canary(*canary)),
            "{line}: {found:?}"
        );
        assert!(
            found.iter().any(|v| matches!(v, Violation::UnknownKey(_))),
            "{line}: {found:?}"
        );
    }
    // Free text in an allowlisted code field (an error message) breaks the value shape.
    assert_eq!(
        scan(
            "{\"level\":\"error\",\"event\":\"vault.store\",\"error_code\":\"duplicate key value (a@b.c)\"}",
            &[]
        ),
        vec![Violation::BadValue("error_code")]
    );
    assert_eq!(scan("{\"event\":\"x\"}", &[]), vec![Violation::BadEnvelope]);
    assert_eq!(
        scan(
            "{\"level\":\"info\",\"event\":\"x\",\"count\":1,\"count\":2}",
            &[]
        ),
        vec![Violation::DuplicateKey("count".into())]
    );
    assert_eq!(scan("not json", &[]), vec![Violation::NotSchema]);
    assert_eq!(scan("", &[]), vec![Violation::NotSchema]);
}

#[test]
fn encoded_secrets_are_found() {
    let hex: String = TOKEN.bytes().map(|b| format!("{b:02x}")).collect();
    // Base64 of the token (standard alphabet), produced independently of the scanner.
    let b64 = "eWEyOS5hMEFmSDZTTUJ4LXJlZnJlc2gtdG9rZW4tY2FuYXJ5";
    let pct = "abcd%20efgh%20ijkl%20mnop%20%C3%A7%C4%9F%C4%B1%C5%9F";
    for (leak, idx) in [
        (hex.clone(), 1),
        (hex.to_uppercase(), 1),
        (b64.to_owned(), 1),
        (format!("Basic xx{b64}"), 1),
        (pct.to_owned(), 0),
        (SENDER.to_uppercase(), 3),
    ] {
        let line = format!("{{\"level\":\"info\",\"event\":\"x\",\"outcome\":\"{leak}\"}}");
        assert!(
            scan(&line, &canaries()).contains(&Violation::Canary(idx)),
            "{line}"
        );
    }
    // Base64 at another alignment: the token preceded by one byte.
    let shifted = "AHlhMjkuYTBBZkg2U01CeC1yZWZyZXNoLXRva2VuLWNhbmFyeQ==";
    assert!(scan(shifted, &[TOKEN]).contains(&Violation::Canary(0)));
}
