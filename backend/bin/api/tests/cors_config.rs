// SPDX-License-Identifier: AGPL-3.0-only
//! P16.03 acceptance: the API process reads its CORS allowlist from the environment.
//!
//! Expected behaviour (TODO P16.03, docs/self-hosting/deployment.md "Official apps with a custom server address",
//! ADR-0013, I-12): unset (or blank) → the default allowlist, the official web origin(s) (default on); `none` → off;
//! a list of exact origins → exactly those; anything else is a configuration error naming the variable, never the
//! value.

use api::root::parse_cors;
use server_api::http::OFFICIAL_WEB_ORIGINS;

fn env(pairs: Vec<(&'static str, &'static str)>) -> impl Fn(&str) -> Option<String> {
    move |k: &str| {
        pairs
            .iter()
            .find(|(n, _)| *n == k)
            .map(|(_, v)| (*v).to_owned())
    }
}

#[test]
fn unset_means_the_official_web_origins() {
    let official: Vec<String> = OFFICIAL_WEB_ORIGINS
        .iter()
        .map(|o| (*o).to_owned())
        .collect();
    assert_eq!(parse_cors(env(vec![])).expect("ok"), official);
    assert_eq!(
        parse_cors(env(vec![("TOWHOM_CORS_ORIGINS", "  ")])).expect("ok"),
        official
    );
}

#[test]
fn the_operator_sets_or_turns_off_the_allowlist() {
    assert!(
        parse_cors(env(vec![("TOWHOM_CORS_ORIGINS", "none")]))
            .expect("ok")
            .is_empty()
    );
    assert_eq!(
        parse_cors(env(vec![(
            "TOWHOM_CORS_ORIGINS",
            "https://web.example.org, https://Mail.Example.org:8443"
        )]))
        .expect("ok"),
        vec!["https://web.example.org", "https://mail.example.org:8443"]
    );
    let err = parse_cors(env(vec![(
        "TOWHOM_CORS_ORIGINS",
        "https://secret-host.example.org/*",
    )]))
    .expect_err("refused");
    assert!(err.contains("TOWHOM_CORS_ORIGINS"), "{err}");
    assert!(!err.contains("secret-host"), "{err}");
}
