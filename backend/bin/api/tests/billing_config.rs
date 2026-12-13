// SPDX-License-Identifier: AGPL-3.0-only
//! P15.07 acceptance: the API process picks its entitlement provider from the environment.
//!
//! Expected behaviour (TODO P15.07, docs/self-hosting/deployment.md#api-process-configuration, ADR-0012, I-12):
//! the open-source process with no billing configuration is a self-hosted instance — every organization gets the
//! local all-unlocked plan, never the Free plan limits; `TOWHOM_BILLING=official_cloud` selects the plan matrix
//! (the operator's file, else the §2.1 proposal); a matrix file on a self-hosted instance, an unknown value or an
//! invalid matrix is a configuration error that names the variable, never the file's content.

use std::path::PathBuf;

use api::root::parse_billing;
use service::entitlements::{EntitlementMatrix, Limit};

fn env(pairs: Vec<(&'static str, String)>) -> impl Fn(&str) -> Option<String> {
    move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone())
}

fn temp_file(tag: &str, content: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("towhom-p1507-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("matrix.json");
    std::fs::write(&path, content).expect("write");
    path
}

const MATRIX: &str = r#"{"config_version": 4, "provisional": false, "default_plan": "basic",
    "plans": {"basic": {"mailboxes": {"max": 1}, "custom_smart_boxes": {"max": 2},
                        "byok_ai": true, "managed_ai_credits": false, "api_tier": "low"}}}"#;

#[test]
fn no_billing_configuration_is_a_self_hosted_instance_with_everything_unlocked() {
    for pairs in [
        vec![],
        vec![("TOWHOM_BILLING", " ".to_owned())],
        vec![("TOWHOM_BILLING", "self_hosted".to_owned())],
        vec![("TOWHOM_ENTITLEMENT_MATRIX_FILE", "".to_owned())],
    ] {
        let m = parse_billing(env(pairs.clone())).expect("ok");
        assert!(m.is_local(), "{pairs:?}");
        let e = m.resolve(None);
        assert_eq!(e.plan, "self_hosted");
        assert_eq!(e.values.mailboxes, Limit::Unlimited { soft_cap: None });
        assert_eq!(
            e.values.custom_smart_boxes,
            Limit::Unlimited { soft_cap: None }
        );
    }
}

#[test]
fn official_cloud_uses_the_plan_matrix() {
    let m = parse_billing(env(vec![("TOWHOM_BILLING", "official_cloud".to_owned())])).expect("ok");
    assert_eq!(m, EntitlementMatrix::proposed());
    assert_eq!(m.resolve(None).plan, "free");

    let path = temp_file("ok", MATRIX);
    let m = parse_billing(env(vec![
        ("TOWHOM_BILLING", "official_cloud".to_owned()),
        ("TOWHOM_ENTITLEMENT_MATRIX_FILE", path.display().to_string()),
    ]))
    .expect("ok");
    assert_eq!(m.config_version(), 4);
    assert_eq!(m.resolve(None).values.mailboxes, Limit::Max(1));
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn billing_configuration_errors_name_the_variable_only() {
    let path = temp_file("self", MATRIX);
    let err = parse_billing(env(vec![(
        "TOWHOM_ENTITLEMENT_MATRIX_FILE",
        path.display().to_string(),
    )]))
    .unwrap_err();
    assert!(err.contains("TOWHOM_ENTITLEMENT_MATRIX_FILE"), "{err}");
    assert!(err.contains("self_hosted"), "{err}");

    let err = parse_billing(env(vec![("TOWHOM_BILLING", "cloud".to_owned())])).unwrap_err();
    assert!(err.contains("TOWHOM_BILLING"), "{err}");

    let bad = temp_file("bad", r#"{"config_version": 1, "secret-canary": true}"#);
    let err = parse_billing(env(vec![
        ("TOWHOM_BILLING", "official_cloud".to_owned()),
        ("TOWHOM_ENTITLEMENT_MATRIX_FILE", bad.display().to_string()),
    ]))
    .unwrap_err();
    assert!(err.contains("TOWHOM_ENTITLEMENT_MATRIX_FILE"), "{err}");
    assert!(!err.contains("secret-canary"), "{err}");

    let err = parse_billing(env(vec![
        ("TOWHOM_BILLING", "official_cloud".to_owned()),
        (
            "TOWHOM_ENTITLEMENT_MATRIX_FILE",
            "/nonexistent/towhom/matrix.json".to_owned(),
        ),
    ]))
    .unwrap_err();
    assert!(err.contains("cannot read"), "{err}");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
    let _ = std::fs::remove_dir_all(bad.parent().unwrap());
}
