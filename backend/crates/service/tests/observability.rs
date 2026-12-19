// SPDX-License-Identifier: AGPL-3.0-only
//! P17.15: the observability configuration of a process (`service::observability`), without a database.
//!
//! Expected behaviour from docs/operations/observability.md and docs/self-hosting/deployment.md: the tenant hash is
//! HMAC-SHA256 under the environment's key (first 8 bytes), so different keys never correlate; secrets shorter than
//! 32 bytes are refused and never echoed; the operator check is 404 without a configured token and 401 for any
//! other token; cost limits are all five keys exactly once; telemetry is `none` unless `opt_in_aggregate`.

use std::collections::BTreeMap;

use domain::id::OrganizationId;
use service::ServiceError;
use service::observability::{
    Observability, ObservabilityConfig, TenantHasher, parse_config, parse_cost_limits,
};
use zeroize::Zeroizing;

const ORG: &str = "01900000-0000-7000-8000-00000000a0a0";
const KEY: &[u8] = b"tenant-hash-key-prod-0123456789abcdef";
const TOKEN: &str = "op-token-0123456789abcdef0123456789abcdef";

fn org() -> OrganizationId {
    ORG.parse().expect("uuid")
}

#[test]
fn the_tenant_hash_is_keyed_hmac_sha256_and_never_correlates_across_keys() {
    let h = TenantHasher::new(KEY).expect("key").hash(org());
    // Computed independently with ring's HMAC: first 8 bytes, lower-case hex.
    let tag = ring::hmac::sign(
        &ring::hmac::Key::new(ring::hmac::HMAC_SHA256, KEY),
        ORG.as_bytes(),
    );
    let want: String = tag.as_ref()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(h.as_str(), want);
    assert_eq!(h.as_str().len(), 16);
    assert!(!h.as_str().contains("a0a0"), "no part of the ID");
    let other = TenantHasher::new(b"tenant-hash-key-stg-0123456789abcdef")
        .expect("key")
        .hash(org());
    assert_ne!(h, other);
    // Stable within a key; two random per-process keys differ.
    assert_eq!(TenantHasher::new(KEY).expect("key").hash(org()), h);
    assert_ne!(
        TenantHasher::random().expect("rng").hash(org()),
        TenantHasher::random().expect("rng").hash(org())
    );
    assert!(
        TenantHasher::new(&KEY[..31]).is_err(),
        "31 bytes is too short"
    );
}

#[test]
fn the_operator_check_is_404_unconfigured_and_401_for_any_other_token() {
    let none = Observability::unconfigured().expect("obs");
    assert_eq!(
        none.authorize_operator(Some(TOKEN)),
        Err(ServiceError::NotFound)
    );
    assert_eq!(none.authorize_operator(None), Err(ServiceError::NotFound));
    let obs = Observability::new(ObservabilityConfig {
        operator_token: Some(Zeroizing::new(TOKEN.to_owned())),
        ..ObservabilityConfig::default()
    })
    .expect("obs");
    assert_eq!(obs.authorize_operator(Some(TOKEN)), Ok(()));
    for bad in [
        None,
        Some(""),
        Some("op-token-0123456789abcdef0123456789abcdeF"),
        Some("op-token-0123456789abcdef0123456789abcde"),
        Some("op-token-0123456789abcdef0123456789abcdef "),
    ] {
        assert_eq!(
            obs.authorize_operator(bad),
            Err(ServiceError::Unauthorized),
            "{bad:?}"
        );
    }
    let weak = Observability::new(ObservabilityConfig {
        operator_token: Some(Zeroizing::new("short".to_owned())),
        ..ObservabilityConfig::default()
    });
    assert!(weak.is_err());
}

fn parse(vars: &[(&str, &str)], files: &[(&str, &str)]) -> Result<ObservabilityConfig, String> {
    let vars: BTreeMap<String, String> = vars
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    let files: BTreeMap<String, String> = files
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    parse_config(
        |k| vars.get(k).cloned(),
        |path, var| {
            files
                .get(path)
                .cloned()
                .ok_or_else(|| format!("{var}: cannot read the file it names"))
        },
    )
}

#[test]
fn configuration_reads_secret_files_and_refuses_weak_or_unknown_values() {
    let c = parse(&[], &[]).expect("defaults");
    assert!(c.tenant_hash_key.is_none() && c.operator_token.is_none());
    assert!(c.cost_limits.is_none());
    assert!(!c.telemetry);

    let c = parse(
        &[
            ("TOWHOM_TENANT_HASH_KEY_FILE", "/k"),
            ("TOWHOM_OPERATOR_TOKEN_FILE", "/t"),
            (
                "TOWHOM_AI_COST_LIMITS",
                "organization_per_hour=50, deployment_per_hour=1000,spike_factor=4,spike_floor=200,baseline_hours=24",
            ),
            ("TOWHOM_TELEMETRY", "opt_in_aggregate"),
        ],
        &[
            ("/k", "tenant-hash-key-prod-0123456789abcdef\n"),
            ("/t", &format!("{TOKEN}\n")),
        ],
    )
    .expect("configured");
    assert_eq!(c.tenant_hash_key.as_deref().map(Vec::as_slice), Some(KEY));
    assert_eq!(c.operator_token.as_deref().map(String::as_str), Some(TOKEN));
    let l = c.cost_limits.expect("limits");
    assert_eq!(
        (
            l.deployment_per_hour,
            l.organization_per_hour,
            l.spike_factor,
            l.spike_floor,
            l.baseline_hours
        ),
        (1000, 50, 4, 200, 24)
    );
    assert!(c.telemetry);
    assert!(Observability::new(c).is_ok());

    // Weak secrets: refused, naming the variable, never echoing the value.
    let e = parse(
        &[("TOWHOM_TENANT_HASH_KEY_FILE", "/k")],
        &[("/k", "short-secret-value")],
    )
    .unwrap_err();
    assert!(
        e.contains("TOWHOM_TENANT_HASH_KEY_FILE") && !e.contains("short-secret-value"),
        "{e}"
    );
    let e = parse(
        &[("TOWHOM_OPERATOR_TOKEN_FILE", "/t")],
        &[("/t", "two words 0123456789abcdef0123456789")],
    )
    .unwrap_err();
    assert!(
        e.contains("TOWHOM_OPERATOR_TOKEN_FILE") && !e.contains("0123456789abcdef"),
        "{e}"
    );
    assert!(parse(&[("TOWHOM_OPERATOR_TOKEN_FILE", "/missing")], &[]).is_err());
    assert!(parse(&[("TOWHOM_TELEMETRY", "everything")], &[]).is_err());
    assert!(parse(&[("TOWHOM_TELEMETRY", "none")], &[]).is_ok());
}

#[test]
fn cost_limits_take_every_key_exactly_once() {
    let full = "deployment_per_hour=1,organization_per_hour=2,spike_factor=3,spike_floor=4,baseline_hours=5";
    assert!(parse_cost_limits(full).is_ok());
    for bad in [
        "",
        "deployment_per_hour=1,organization_per_hour=2,spike_factor=3,spike_floor=4",
        &format!("{full},spike_floor=9"),
        &format!("{full},budget=1"),
        "deployment_per_hour=-1,organization_per_hour=2,spike_factor=3,spike_floor=4,baseline_hours=5",
        "deployment_per_hour=1,organization_per_hour=2,spike_factor=3,spike_floor=4,baseline_hours=100000",
        "deployment_per_hour 1,organization_per_hour=2,spike_factor=3,spike_floor=4,baseline_hours=5",
    ] {
        assert!(parse_cost_limits(bad).is_err(), "{bad}");
    }
}

/// P17 review r1: the operator docs name the keys the parser takes. The deployment table's example and the
/// observability page's key list, with a value for every key, configure the guard.
#[test]
fn the_documented_cost_limit_keys_parse() {
    let docs = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../docs");
    let read = |rel: &str| std::fs::read_to_string(format!("{docs}/{rel}")).expect(rel);
    let deployment = read("self-hosting/deployment.md");
    let row = deployment
        .lines()
        .find(|l| l.starts_with("| `TOWHOM_AI_COST_LIMITS`"))
        .expect("TOWHOM_AI_COST_LIMITS row");
    // The example is the first code span holding `=…,`.
    let example = row
        .split('`')
        .find(|span| span.contains("=…,"))
        .expect("example in the row");
    let documented = example.replace('…', "7");
    assert!(
        parse_cost_limits(&documented).is_ok(),
        "deployment.md example does not parse: {documented}"
    );
    let observability = read("operations/observability.md");
    let at = observability
        .find("Limits come from `TOWHOM_AI_COST_LIMITS`")
        .expect("observability key list");
    let list = &observability[at..];
    let list = &list[list.find('(').expect("(") + 1..list.find(", all required)").expect(")")];
    let keys: Vec<String> = list
        .split(',')
        .map(|k| format!("{}=7", k.trim().trim_matches('`')))
        .collect();
    assert!(
        parse_cost_limits(&keys.join(",")).is_ok(),
        "observability.md keys do not parse: {keys:?}"
    );
}

#[test]
fn an_error_records_only_codes() {
    let obs = Observability::unconfigured().expect("obs");
    obs.record_error(&ServiceError::Internal("db_lock"));
    obs.record_error(&ServiceError::Internal("database"));
    obs.record_error(&ServiceError::Unavailable);
    obs.record_error(&ServiceError::Unauthorized);
    obs.record_error(&ServiceError::ScopeRequired);
    obs.record_error(&ServiceError::NotFound);
    obs.record_quota_exhausted(org());
    let text = obs.export();
    for line in [
        "towhom_errors_total{operation=\"api.request\",outcome=\"internal\"} 2\n",
        "towhom_errors_total{operation=\"api.request\",outcome=\"unavailable\"} 1\n",
        "towhom_db_lock_waits_total{operation=\"api.request\"} 1\n",
        "towhom_security_anomalies_total{operation=\"auth.unauthorized\"} 1\n",
        "towhom_security_anomalies_total{operation=\"auth.scope_denied\"} 1\n",
    ] {
        assert!(text.contains(line), "{line}\n{text}");
    }
    assert_eq!(domain::metrics::scan_export(&text, &[ORG]), vec![]);
    assert_eq!(obs.recorder().refused(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lock_timeout_or_deadlock_is_the_db_lock_error() {
    // Against PostgreSQL (`TOWHOM_TEST_DATABASE_URL` or Docker): a real lock refusal (SQLSTATE 55P03) becomes
    // `Internal("db_lock")`, counted in `towhom.db.lock_waits`; any other database error stays `database`.
    let f = service::harness::ApiFixture::start()
        .await
        .expect("fixture");
    let held = f
        .exec_held(&format!(
            "SELECT id FROM organizations WHERE id = '{ORG}' FOR UPDATE"
        ))
        .await;
    let err = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT id FROM organizations WHERE id = '{ORG}' FOR UPDATE NOWAIT"
    )))
    .execute(f.admin_pool())
    .await
    .expect_err("the row is locked");
    assert_eq!(ServiceError::from(err), ServiceError::Internal("db_lock"));
    drop(held);
    let err = sqlx::query("SELECT * FROM no_such_table")
        .execute(f.admin_pool())
        .await
        .expect_err("no table");
    assert_eq!(ServiceError::from(err), ServiceError::Internal("database"));
}
