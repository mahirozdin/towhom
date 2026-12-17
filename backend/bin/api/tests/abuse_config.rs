// SPDX-License-Identifier: AGPL-3.0-only
//! P15.08 acceptance: the operator's abuse configuration variable.
//!
//! Expected behaviour (TODO P15.08, ADR-0012 "self-hosted instances must have no feature or usage limits",
//! abuse-control amounts [TBD], docs/self-hosting/deployment.md#api-process-configuration): with no
//! `TOWHOM_ABUSE_CONFIG_FILE` nothing is limited on any instance; on the official cloud the file's controls are
//! used; on a self-hosted instance an abuse configuration is refused rather than enforced; an unreadable or invalid
//! file is a configuration error that names the variable, never the file's content.

use std::path::PathBuf;

use api::root::parse_abuse;
use service::Limit;
use service::abuse::AbuseConfig;

fn env(pairs: Vec<(&'static str, String)>) -> impl Fn(&str) -> Option<String> {
    move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone())
}

fn temp_file(tag: &str, content: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("towhom-p1508-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("abuse.json");
    std::fs::write(&path, content).expect("write");
    path
}

const CONFIG: &str = r#"{"plans": ["free"], "require_verified_account": true,
    "connection_attempts": {"count": 3, "window_s": 600}, "sends": {"count": 20, "window_s": 86400}}"#;

#[test]
fn no_abuse_configuration_limits_nothing() {
    for billing in [None, Some("self_hosted"), Some("official_cloud")] {
        let mut pairs = vec![("TOWHOM_ABUSE_CONFIG_FILE", " ".to_owned())];
        if let Some(b) = billing {
            pairs.push(("TOWHOM_BILLING", b.to_owned()));
        }
        let c = parse_abuse(env(pairs)).expect("ok");
        assert!(c.is_off(), "{billing:?}");
        assert_eq!(c, AbuseConfig::off());
    }
}

#[test]
fn official_cloud_uses_the_operators_abuse_configuration() {
    let path = temp_file("ok", CONFIG);
    let c = parse_abuse(env(vec![
        ("TOWHOM_BILLING", "official_cloud".to_owned()),
        ("TOWHOM_ABUSE_CONFIG_FILE", path.display().to_string()),
    ]))
    .expect("ok");
    assert_eq!(c.plans, vec!["free".to_owned()]);
    assert!(c.require_verified_account);
    assert_eq!(
        c.connection_attempts,
        Some(Limit {
            requests: 3,
            window_ms: 600_000
        })
    );
    assert_eq!(
        c.sends,
        Some(Limit {
            requests: 20,
            window_ms: 86_400_000
        })
    );
    assert_eq!(c.send_burst, None);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn abuse_configuration_errors_name_the_variable_only() {
    // Self-hosted (unset or explicit): refused, not enforced.
    let path = temp_file("self", CONFIG);
    for billing in [None, Some("self_hosted")] {
        let mut pairs = vec![("TOWHOM_ABUSE_CONFIG_FILE", path.display().to_string())];
        if let Some(b) = billing {
            pairs.push(("TOWHOM_BILLING", b.to_owned()));
        }
        let err = parse_abuse(env(pairs)).unwrap_err();
        assert!(err.contains("TOWHOM_ABUSE_CONFIG_FILE"), "{err}");
        assert!(err.contains("self_hosted"), "{err}");
    }

    let bad = temp_file("bad", r#"{"plans": ["free"], "secret-canary": 1}"#);
    let err = parse_abuse(env(vec![
        ("TOWHOM_BILLING", "official_cloud".to_owned()),
        ("TOWHOM_ABUSE_CONFIG_FILE", bad.display().to_string()),
    ]))
    .unwrap_err();
    assert!(err.contains("TOWHOM_ABUSE_CONFIG_FILE"), "{err}");
    assert!(!err.contains("secret-canary"), "{err}");

    // Controls that name no plan would silently do nothing: refused.
    let planless = temp_file("planless", r#"{"sends": {"count": 1, "window_s": 1}}"#);
    let err = parse_abuse(env(vec![
        ("TOWHOM_BILLING", "official_cloud".to_owned()),
        ("TOWHOM_ABUSE_CONFIG_FILE", planless.display().to_string()),
    ]))
    .unwrap_err();
    assert!(err.contains("TOWHOM_ABUSE_CONFIG_FILE"), "{err}");

    let err = parse_abuse(env(vec![
        ("TOWHOM_BILLING", "official_cloud".to_owned()),
        (
            "TOWHOM_ABUSE_CONFIG_FILE",
            "/nonexistent/towhom/abuse.json".to_owned(),
        ),
    ]))
    .unwrap_err();
    assert!(err.contains("cannot read"), "{err}");

    let err = parse_abuse(env(vec![("TOWHOM_BILLING", "cloud".to_owned())])).unwrap_err();
    assert!(err.contains("TOWHOM_BILLING"), "{err}");
    for p in [path, bad, planless] {
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }
}
