// SPDX-License-Identifier: AGPL-3.0-only
//! P16.05 acceptance: the API process reads the instance's own Web Push identity from the environment.
//!
//! Expected behaviour (TODO P16.05, ADR-0013 "Web Push needs no relay (the self-hosted backend uses its own VAPID
//! keys)", docs/self-hosting/deployment.md "Push on a self-hosted instance"): both `TOWHOM_VAPID_PRIVATE_KEY_FILE`
//! and `TOWHOM_VAPID_SUBJECT` unset (or blank) → no Web Push; both set → the key from the PEM file and the contact;
//! only one of them, an unreadable file, a malformed key or a malformed contact → a configuration error naming the
//! variable and never containing the key material.

use api::root::parse_web_push;

/// An operator key file's content: a fresh P-256 key from `rcgen` as PKCS#8 PEM and its public point, base64url
/// (generated per run: no key material in the repository).
fn operator_key() -> (String, String) {
    use base64::Engine;
    let k = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).expect("rcgen");
    let public = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(k.public_key_raw());
    (k.serialize_pem(), public)
}

fn env(pairs: Vec<(&'static str, String)>) -> impl Fn(&str) -> Option<String> {
    move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone())
}

fn key_file(name: &str, text: &str) -> String {
    let dir = std::env::temp_dir().join(format!("towhom-vapid-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("vapid.pem");
    std::fs::write(&path, text).unwrap();
    path.to_string_lossy().into_owned()
}

#[test]
fn unset_or_blank_means_no_web_push() {
    assert!(parse_web_push(env(vec![])).unwrap().is_none());
    assert!(
        parse_web_push(env(vec![
            ("TOWHOM_VAPID_PRIVATE_KEY_FILE", " ".into()),
            ("TOWHOM_VAPID_SUBJECT", "".into()),
        ]))
        .unwrap()
        .is_none()
    );
}

#[test]
fn key_file_and_contact_give_the_instance_identity() {
    let (pem, public) = operator_key();
    let path = key_file("ok", &pem);
    let w = parse_web_push(env(vec![
        ("TOWHOM_VAPID_PRIVATE_KEY_FILE", path),
        ("TOWHOM_VAPID_SUBJECT", "mailto:ops@mail.example.org".into()),
    ]))
    .unwrap()
    .expect("configured");
    assert_eq!(w.key.public_key(), public);
    assert_eq!(w.subject.as_str(), "mailto:ops@mail.example.org");
}

#[test]
fn incomplete_or_malformed_settings_are_refused_without_the_key() {
    let (pem, _) = operator_key();
    let good = key_file("good", &pem);
    let body: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
    let (first, last) = (pem.lines().next().unwrap(), pem.lines().last().unwrap());
    let bad_key = key_file("bad", &format!("{first}\n{}\n{last}\n", &body[..32]));
    let cases: Vec<(Vec<(&'static str, String)>, &str)> = vec![
        (
            vec![("TOWHOM_VAPID_PRIVATE_KEY_FILE", good.clone())],
            "TOWHOM_VAPID_SUBJECT",
        ),
        (
            vec![("TOWHOM_VAPID_SUBJECT", "mailto:ops@mail.example.org".into())],
            "TOWHOM_VAPID_PRIVATE_KEY_FILE",
        ),
        (
            vec![
                (
                    "TOWHOM_VAPID_PRIVATE_KEY_FILE",
                    "/nonexistent/towhom/vapid.pem".into(),
                ),
                ("TOWHOM_VAPID_SUBJECT", "mailto:ops@mail.example.org".into()),
            ],
            "TOWHOM_VAPID_PRIVATE_KEY_FILE",
        ),
        (
            vec![
                ("TOWHOM_VAPID_PRIVATE_KEY_FILE", bad_key),
                ("TOWHOM_VAPID_SUBJECT", "mailto:ops@mail.example.org".into()),
            ],
            "TOWHOM_VAPID_PRIVATE_KEY_FILE",
        ),
        (
            vec![
                ("TOWHOM_VAPID_PRIVATE_KEY_FILE", good),
                ("TOWHOM_VAPID_SUBJECT", "http://mail.example.org".into()),
            ],
            "TOWHOM_VAPID_SUBJECT",
        ),
    ];
    for (vars, names) in cases {
        let err = parse_web_push(env(vars.clone())).unwrap_err();
        assert!(err.contains(names), "{err} should name {names} ({vars:?})");
        assert!(!err.contains(&body[..24]) && !err.contains(first), "{err}");
    }
}
