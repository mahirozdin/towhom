// SPDX-License-Identifier: AGPL-3.0-only
//! Observability acceptance (P17.06; I-15; blueprint §18.3, §1.6; docs/operations/observability.md).
//!
//! Expected behaviour comes from the blueprint, not from the implementation's output:
//! - §18.3: metrics are redacted and OpenTelemetry-compatible, carry hashed tenant identifiers only, and never a
//!   body, subject, key or prompt; every §18.3 metric family has an instrument; alerts point at catalogued
//!   metrics (checked by `ops:check` against `infra/observability/metrics.json`, mirrored here).
//! - §1.6: product telemetry is opt-in and minimal; no mail content, subject or sender; an event outside the
//!   allowlist is rejected whole ("violation fails"), never stripped and kept.
//! - Cost kill switches: a cap or spike on managed-AI spend stops further spend until an operator resets it.

use domain::cost_guard::{CostGuard, CostLimits, Scope, Trip, TripReason};
use domain::metrics::{
    Instrument, Label, LabelValue, Metric, MetricViolation, Registry, TenantHash, scan_export,
};
use domain::telemetry::{self, Consent, ProductEvent, TelemetryError, TelemetryValue};

const SUBJECT: &str = "Quarterly salary review — Gizli";
const SENDER: &str = "ceo@example.com";
const BODY: &str = "Please wire the funds before Friday";
const ORG: &str = "0190a0b2-7c4d-7e8f-9a0b-1c2d3e4f5a6b";

fn code(s: &str) -> LabelValue {
    LabelValue::code(s)
}

// ── §18.3 metric catalogue ──────────────────────────────────────────────────────────────────────────────────

#[test]
fn every_blueprint_metric_family_has_an_instrument() {
    // §18.3: "provider connection count and reconnect rate, sync lag per preset, cursor resets, queue age/depth,
    // decision-model latency and abstain rate, rate-limited calls, webhook retries/dead letters, push acceptance,
    // DB locks, AI usage/cost, stuck credit reservations, error and crash rates".
    let needed = [
        ("towhom.provider.connections", Instrument::Gauge),
        ("towhom.provider.reconnects", Instrument::Counter),
        ("towhom.sync.lag", Instrument::Histogram),
        ("towhom.sync.cursor_resets", Instrument::Counter),
        ("towhom.queue.age", Instrument::Gauge),
        ("towhom.queue.depth", Instrument::Gauge),
        ("towhom.decision.latency", Instrument::Histogram),
        ("towhom.decision.abstains", Instrument::Counter),
        ("towhom.provider.rate_limited", Instrument::Counter),
        ("towhom.webhook.retries", Instrument::Counter),
        ("towhom.webhook.dead_letters", Instrument::Counter),
        ("towhom.push.deliveries", Instrument::Counter),
        ("towhom.db.lock_waits", Instrument::Counter),
        ("towhom.ai.credits", Instrument::Counter),
        ("towhom.credits.stuck_reservations", Instrument::Gauge),
        ("towhom.errors", Instrument::Counter),
        ("towhom.client.crashes", Instrument::Counter),
        // Alert sources (§18.3 "alerts on queue age, quota exhaustion, security anomalies and budget spikes").
        ("towhom.quota.exhausted", Instrument::Counter),
        ("towhom.security.anomalies", Instrument::Counter),
        ("towhom.ai.kill_switch", Instrument::Gauge),
    ];
    for (name, instrument) in needed {
        let m = Metric::parse(name).unwrap_or_else(|| panic!("{name} is not catalogued"));
        assert_eq!(m.instrument(), instrument, "{name}");
    }
    assert_eq!(
        Metric::parse("towhom.sync.lag").map(Metric::unit),
        Some("ms")
    );
}

#[test]
fn no_label_can_carry_content_or_a_raw_identity() {
    for forbidden in [
        "subject",
        "sender",
        "from",
        "to",
        "recipient",
        "email",
        "address",
        "body",
        "snippet",
        "prompt",
        "key",
        "token",
        "secret",
        "password",
        "organization_id",
        "user_id",
        "mailbox_account_id",
        "ip",
    ] {
        assert!(
            Label::parse(forbidden).is_none(),
            "{forbidden} must not be a label"
        );
    }
}

#[test]
fn catalogue_matches_the_ops_config_mirror() {
    // infra/observability/metrics.json is what `ops:check` validates alerts against: it must be exactly the
    // Rust catalogue, both directions.
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/observability/metrics.json"
    );
    let doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("metrics.json")).expect("json");
    let listed = doc["metrics"].as_array().expect("metrics array");
    assert_eq!(
        listed.len(),
        Metric::ALL.len(),
        "metrics.json and Metric::ALL differ in size"
    );
    for (entry, m) in listed.iter().zip(Metric::ALL) {
        assert_eq!(entry["name"], m.as_str());
        assert_eq!(
            entry["instrument"],
            m.instrument().as_str(),
            "{}",
            m.as_str()
        );
        assert_eq!(entry["unit"], m.unit(), "{}", m.as_str());
        let labels: Vec<&str> = entry["labels"]
            .as_array()
            .expect("labels")
            .iter()
            .map(|l| l.as_str().expect("label"))
            .collect();
        let want: Vec<&str> = m.labels().iter().map(|l| l.as_str()).collect();
        assert_eq!(labels, want, "{}", m.as_str());
    }
}

// ── Recording and redaction ─────────────────────────────────────────────────────────────────────────────────

#[test]
fn tenant_label_takes_only_a_hash_never_a_raw_id() {
    let mut r = Registry::new();
    let hash = TenantHash::from_digest(&[0xab; 32]).expect("digest");
    assert_eq!(hash.as_str(), "abababababababab");
    r.add(
        Metric::QuotaExhausted,
        &[
            (Label::Operation, code("api.request")),
            (Label::Tenant, LabelValue::Tenant(hash)),
        ],
        1,
    )
    .expect("hashed tenant accepted");

    // The raw organization UUID as a code label is refused; so is a code value where the tenant hash belongs.
    assert_eq!(
        r.add(
            Metric::QuotaExhausted,
            &[
                (Label::Operation, code(ORG)),
                (
                    Label::Tenant,
                    LabelValue::Tenant(TenantHash::from_digest(&[1; 8]).unwrap())
                )
            ],
            1,
        ),
        Err(MetricViolation::BadLabelValue(Label::Operation))
    );
    assert_eq!(
        r.add(
            Metric::QuotaExhausted,
            &[
                (Label::Operation, code("api.request")),
                (Label::Tenant, code("tenant-a"))
            ],
            1,
        ),
        Err(MetricViolation::BadLabelValue(Label::Tenant))
    );
    assert!(
        TenantHash::from_digest(&[1; 4]).is_none(),
        "a digest under 8 bytes is not a hash"
    );
}

#[test]
fn content_cannot_enter_a_label() {
    let mut r = Registry::new();
    for bad in [SUBJECT, SENDER, BODY, "", "Gmail"] {
        assert_eq!(
            r.add(
                Metric::ProviderReconnects,
                &[(Label::Preset, code(bad)), (Label::Outcome, code("ok"))],
                1
            ),
            Err(MetricViolation::BadLabelValue(Label::Preset)),
            "{bad:?}"
        );
    }
    // A long hex string is an identifier or a hash outside the tenant label: refused as well.
    assert_eq!(
        r.set(
            Metric::QueueDepth,
            &[(Label::Queue, code("9f86d081884c7d659a2feaa0c55ad015"))],
            1
        ),
        Err(MetricViolation::BadLabelValue(Label::Queue))
    );
}

#[test]
fn labels_and_instrument_are_checked() {
    let mut r = Registry::new();
    assert_eq!(
        r.set(
            Metric::QueueAge,
            &[(Label::Queue, code("sync")), (Label::Preset, code("gmail"))],
            3
        ),
        Err(MetricViolation::LabelNotAllowed(Label::Preset))
    );
    assert_eq!(
        r.set(Metric::QueueAge, &[], 3),
        Err(MetricViolation::MissingLabel(Label::Queue))
    );
    assert_eq!(
        r.set(
            Metric::QueueAge,
            &[(Label::Queue, code("sync")), (Label::Queue, code("send"))],
            3
        ),
        Err(MetricViolation::DuplicateLabel(Label::Queue))
    );
    assert_eq!(
        r.add(Metric::QueueAge, &[(Label::Queue, code("sync"))], 3),
        Err(MetricViolation::WrongInstrument(Metric::QueueAge))
    );
    assert_eq!(
        r.observe(Metric::WebhookDeadLetters, &[], 3),
        Err(MetricViolation::WrongInstrument(Metric::WebhookDeadLetters))
    );
}

#[test]
fn series_cardinality_is_bounded() {
    let mut r = Registry::with_series_cap(3);
    for q in ["a", "b", "c"] {
        r.set(Metric::QueueDepth, &[(Label::Queue, code(q))], 1)
            .expect("under cap");
    }
    r.set(Metric::QueueDepth, &[(Label::Queue, code("a"))], 9)
        .expect("existing series");
    assert_eq!(
        r.set(Metric::QueueDepth, &[(Label::Queue, code("d"))], 1),
        Err(MetricViolation::TooManySeries(Metric::QueueDepth))
    );
    assert_eq!(
        r.value(Metric::QueueDepth, &[(Label::Queue, code("a"))]),
        Some(9)
    );
}

#[test]
fn counters_add_gauges_set_histograms_bucket() {
    let mut r = Registry::new();
    let l = [
        (Label::Preset, code("fastmail")),
        (Label::Outcome, code("ok")),
    ];
    r.add(Metric::ProviderReconnects, &l, 2).unwrap();
    r.add(Metric::ProviderReconnects, &l, 3).unwrap();
    assert_eq!(r.value(Metric::ProviderReconnects, &l), Some(5));
    let g = [(Label::Queue, code("sync"))];
    r.set(Metric::QueueAge, &g, 40).unwrap();
    r.set(Metric::QueueAge, &g, 7).unwrap();
    assert_eq!(r.value(Metric::QueueAge, &g), Some(7));
    let h = [(Label::Preset, code("icloud"))];
    for v in [4, 30, 30_000, 999_999] {
        r.observe(Metric::SyncLag, &h, v).unwrap();
    }
    assert_eq!(
        r.value(Metric::SyncLag, &h),
        Some(4),
        "histogram value is its count"
    );

    let text = r.export();
    // OpenMetrics text (ingested by an OpenTelemetry Collector's prometheus receiver): counter `_total`,
    // histogram cumulative buckets with `+Inf`, `_sum`, `_count`, terminated by `# EOF`.
    assert!(
        text.contains("# TYPE towhom_provider_reconnects counter\n"),
        "{text}"
    );
    assert!(
        text.contains("towhom_provider_reconnects_total{outcome=\"ok\",preset=\"fastmail\"} 5\n"),
        "{text}"
    );
    assert!(
        text.contains("towhom_queue_age_seconds{queue=\"sync\"} 7\n"),
        "{text}"
    );
    // OpenMetrics 1.0: a family that declares a unit must end in `_<unit>` (P17 review r1).
    assert!(
        text.contains("# UNIT towhom_queue_age_seconds seconds\n"),
        "{text}"
    );
    assert!(
        text.contains("towhom_sync_lag_milliseconds_bucket{preset=\"icloud\",le=\"5\"} 1\n"),
        "{text}"
    );
    assert!(
        text.contains("towhom_sync_lag_milliseconds_bucket{preset=\"icloud\",le=\"30000\"} 3\n"),
        "{text}"
    );
    assert!(
        text.contains("towhom_sync_lag_milliseconds_bucket{preset=\"icloud\",le=\"+Inf\"} 4\n"),
        "{text}"
    );
    assert!(
        text.contains("towhom_sync_lag_milliseconds_sum{preset=\"icloud\"} 1030033\n"),
        "{text}"
    );
    assert!(
        text.contains("towhom_sync_lag_milliseconds_count{preset=\"icloud\"} 4\n"),
        "{text}"
    );
    assert!(text.ends_with("# EOF\n"));
    assert_eq!(scan_export(&text, &[SUBJECT, SENDER, BODY, ORG]), vec![]);
}

/// P17 review r1: OpenMetrics 1.0 requires a family that declares `# UNIT` to end in `_<unit>`; a strict consumer
/// rejects the exposition otherwise, so the export must comply and the scanner must refuse a family without it.
#[test]
fn every_unit_family_ends_in_its_unit_and_the_scan_refuses_one_that_does_not() {
    let mut r = Registry::new();
    let q = [(Label::Queue, code("sync"))];
    r.set(Metric::QueueAge, &q, 3).unwrap();
    r.observe(Metric::SyncLag, &[(Label::Preset, code("icloud"))], 12)
        .unwrap();
    r.observe(
        Metric::DecisionLatency,
        &[(Label::Operation, code("classify"))],
        40,
    )
    .unwrap();
    let text = r.export();
    let units: Vec<&str> = text.lines().filter(|l| l.starts_with("# UNIT ")).collect();
    assert_eq!(units.len(), 3, "{text}");
    for line in &units {
        let (name, unit) = line["# UNIT ".len()..].split_once(' ').unwrap();
        assert!(name.ends_with(&format!("_{unit}")), "{line}");
        let typed = format!("# TYPE {name} ");
        assert!(
            text.contains(&typed),
            "TYPE and UNIT name one family: {text}"
        );
    }
    for line in text.lines().filter(|l| !l.starts_with('#')) {
        assert!(
            line.starts_with("towhom_queue_age_seconds{")
                || line.starts_with("towhom_sync_lag_milliseconds_")
                || line.starts_with("towhom_decision_latency_milliseconds_"),
            "a sample outside its unit family: {line}"
        );
    }
    assert_eq!(scan_export(&text, &[]), vec![]);

    let legacy = "# TYPE towhom_queue_age gauge\n# UNIT towhom_queue_age seconds\ntowhom_queue_age{queue=\"sync\"} 3\n# EOF\n";
    assert!(
        !scan_export(legacy, &[]).is_empty(),
        "the scan accepts a unit family without its suffix"
    );
}

#[test]
fn export_scan_fails_on_a_planted_leak_or_an_unknown_series() {
    let mut r = Registry::new();
    r.set(Metric::QueueDepth, &[(Label::Queue, code("sync"))], 1)
        .unwrap();
    let clean = r.export();
    assert_eq!(scan_export(&clean, &[SUBJECT]), vec![]);

    // A sample with a content label, an unknown metric, a raw org ID and an encoded canary all fail.
    let tampered = clean.replace(
        "# EOF\n",
        &format!(
            "towhom_queue_depth{{queue=\"sync\",subject=\"x\"}} 1\nmail_subjects_total 1\ntowhom_errors_total{{operation=\"{ORG}\",outcome=\"error\"}} 1\n# HELP towhom_errors {}\n# EOF\n",
            SUBJECT.to_lowercase()
        ),
    );
    let found = scan_export(&tampered, &[SUBJECT]);
    assert!(found.contains(&MetricViolation::Canary(0)), "{found:?}");
    assert!(
        found
            .iter()
            .any(|v| matches!(v, MetricViolation::UnknownLabel(k) if k == "subject")),
        "{found:?}"
    );
    assert!(
        found
            .iter()
            .any(|v| matches!(v, MetricViolation::UnknownMetric(k) if k == "mail_subjects_total")),
        "{found:?}"
    );
    assert!(
        found.contains(&MetricViolation::BadLabelValue(Label::Operation)),
        "{found:?}"
    );
    assert!(
        found
            .iter()
            .any(|v| matches!(v, MetricViolation::NotExposition(_))),
        "free-text HELP: {found:?}"
    );
}

// ── §1.6 product telemetry ─────────────────────────────────────────────────────────────────────────────────

fn s(v: &str) -> TelemetryValue {
    TelemetryValue::Text(v.to_owned())
}

#[test]
fn telemetry_is_opt_in() {
    let fields = [
        ("surface", s("web")),
        ("duration_ms", TelemetryValue::Int(120)),
    ];
    assert_eq!(Consent::default(), Consent::NotAsked);
    for consent in [Consent::NotAsked, Consent::Declined] {
        assert_eq!(
            telemetry::accept(consent, "search.latency", &fields),
            Err(TelemetryError::NotOptedIn)
        );
    }
    let ev = telemetry::accept(Consent::OptedIn, "search.latency", &fields).expect("allowlisted");
    assert_eq!(ev.event(), ProductEvent::SearchLatency);
    assert_eq!(
        ev.to_line(),
        r#"{"event":"search.latency","surface":"web","duration_ms":120}"#
    );
}

#[test]
fn every_success_metric_has_an_event_and_no_event_carries_identity_or_content() {
    // §1.6 success metrics that a client or the backend can observe without content.
    for name in [
        "activation.completed",
        "session.started",
        "session.crashed",
        "inbox.scan",
        "search.latency",
        "message.open_latency",
        "sync.lag",
        "important.missed_reported",
        "override.applied",
        "plan.converted",
        "plan.churned",
    ] {
        assert!(ProductEvent::parse(name).is_some(), "{name}");
    }
    for ev in ProductEvent::ALL {
        for f in ev.fields() {
            for bad in [
                "subject",
                "sender",
                "email",
                "body",
                "user_id",
                "organization_id",
                "device_id",
                "ip",
            ] {
                assert_ne!(f.as_str(), bad, "{} carries {bad}", ev.as_str());
            }
        }
    }
}

#[test]
fn a_violation_rejects_the_whole_event() {
    let ok = |e, f: &[(&str, TelemetryValue)]| telemetry::accept(Consent::OptedIn, e, f);
    assert_eq!(
        ok("mail.opened", &[("surface", s("web"))]),
        Err(TelemetryError::UnknownEvent)
    );
    assert_eq!(
        ok(
            "search.latency",
            &[
                ("surface", s("web")),
                ("duration_ms", TelemetryValue::Int(5)),
                ("subject", s(SUBJECT))
            ]
        ),
        Err(TelemetryError::UnknownField("subject".into()))
    );
    assert_eq!(
        ok(
            "search.latency",
            &[
                ("surface", s("web")),
                ("duration_ms", TelemetryValue::Int(5)),
                ("count", TelemetryValue::Int(1))
            ]
        ),
        Err(TelemetryError::FieldNotAllowed("count".into())),
        "an allowlisted field on an event that does not take it"
    );
    assert_eq!(
        ok("search.latency", &[("surface", s("web"))]),
        Err(TelemetryError::MissingField("duration_ms"))
    );
    assert_eq!(
        ok(
            "search.latency",
            &[
                ("surface", s("web")),
                ("surface", s("ios")),
                ("duration_ms", TelemetryValue::Int(5))
            ]
        ),
        Err(TelemetryError::DuplicateField("surface".into()))
    );
    // Closed value sets: a surface or plan outside the set, a free-text version or a sender is refused.
    assert_eq!(
        ok(
            "session.crashed",
            &[("surface", s(SENDER)), ("app_version", s("1.2.3"))]
        ),
        Err(TelemetryError::BadValue("surface"))
    );
    assert_eq!(
        ok(
            "session.crashed",
            &[
                ("surface", s("linux")),
                ("app_version", s("1.2.3 (Mahir's Mac)"))
            ]
        ),
        Err(TelemetryError::BadValue("app_version"))
    );
    assert_eq!(
        ok("plan.converted", &[("plan", s("enterprise"))]),
        Err(TelemetryError::BadValue("plan"))
    );
    assert_eq!(
        ok(
            "search.latency",
            &[("surface", s("web")), ("duration_ms", s("120"))]
        ),
        Err(TelemetryError::BadValue("duration_ms"))
    );
    assert_eq!(
        ok(
            "session.started",
            &[
                ("surface", s("ios")),
                ("app_version", s("1.0.0")),
                ("days_since_install", TelemetryValue::Int(99_999))
            ]
        ),
        Err(TelemetryError::BadValue("days_since_install"))
    );
}

// ── Cost kill switches ──────────────────────────────────────────────────────────────────────────────────────

const HOUR: u64 = 3_600_000;

fn limits() -> CostLimits {
    CostLimits {
        deployment_per_hour: 10_000,
        organization_per_hour: 1_000,
        spike_factor: 5,
        spike_floor: 2_000,
        baseline_hours: 3,
    }
}

#[test]
fn organization_cap_trips_that_organization_only_and_latches() {
    let mut g = CostGuard::new(limits());
    assert_eq!(g.record("org-a", 999, 0), vec![]);
    assert_eq!(g.check("org-a"), Ok(()));
    assert_eq!(
        g.record("org-a", 2, 10),
        vec![Trip {
            scope: Scope::Organization("org-a".into()),
            reason: TripReason::Cap
        }]
    );
    assert_eq!(
        g.check("org-a"),
        Err(Trip {
            scope: Scope::Organization("org-a".into()),
            reason: TripReason::Cap
        })
    );
    assert_eq!(g.check("org-b"), Ok(()), "another tenant keeps working");
    // A new hour does not re-open it: only an operator does.
    assert!(g.check("org-a").is_err());
    g.record("org-b", 1, 5 * HOUR);
    assert!(g.check("org-a").is_err(), "latched across hours");
    assert!(g.reset(&Scope::Organization("org-a".into())));
    assert_eq!(g.check("org-a"), Ok(()));
    assert!(
        !g.reset(&Scope::Organization("org-a".into())),
        "nothing left to reset"
    );
}

#[test]
fn deployment_cap_stops_every_organization() {
    let mut g = CostGuard::new(limits());
    for i in 0..10 {
        g.record(&format!("org-{i}"), 999, HOUR + i);
    }
    assert_eq!(g.check("org-new"), Ok(()));
    assert_eq!(
        g.record("org-x", 11, HOUR + 20),
        vec![Trip {
            scope: Scope::Deployment,
            reason: TripReason::Cap
        }]
    );
    assert_eq!(
        g.check("org-new"),
        Err(Trip {
            scope: Scope::Deployment,
            reason: TripReason::Cap
        })
    );
    assert_eq!(
        g.tripped(),
        vec![Trip {
            scope: Scope::Deployment,
            reason: TripReason::Cap
        }]
    );
}

#[test]
fn spend_spike_against_the_trailing_baseline_trips_the_deployment() {
    let mut g = CostGuard::new(limits());
    // Three quiet hours at 300 / hour (many tenants), then a burst in the fourth hour.
    for h in 0..3 {
        for o in 0..3 {
            g.record(&format!("o{o}"), 100, h * HOUR);
        }
    }
    // Baseline 300/h × 5 = 1 500, but the floor is 2 000: 1 900 is not a spike yet.
    for o in 0..19 {
        assert_eq!(g.record(&format!("p{o}"), 100, 3 * HOUR + o), vec![]);
    }
    assert_eq!(
        g.record("p19", 101, 3 * HOUR + 99),
        vec![Trip {
            scope: Scope::Deployment,
            reason: TripReason::Spike
        }]
    );
    assert!(g.check("o0").is_err());
}

#[test]
fn no_baseline_means_no_spike_only_caps() {
    let mut g = CostGuard::new(limits());
    for o in 0..9 {
        assert_eq!(g.record(&format!("o{o}"), 999, 0), vec![]);
    }
    assert_eq!(g.check("o0"), Ok(()));
}

#[test]
fn operator_switch_and_metric() {
    let mut g = CostGuard::new(limits());
    g.kill(Scope::Deployment);
    assert_eq!(
        g.check("any"),
        Err(Trip {
            scope: Scope::Deployment,
            reason: TripReason::Operator
        })
    );
    let mut r = Registry::new();
    g.export_to(&mut r).unwrap();
    assert_eq!(
        r.value(Metric::AiKillSwitch, &[(Label::Scope, code("deployment"))]),
        Some(1)
    );
    assert!(g.reset(&Scope::Deployment));
    g.export_to(&mut r).unwrap();
    assert_eq!(
        r.value(Metric::AiKillSwitch, &[(Label::Scope, code("deployment"))]),
        Some(0)
    );
    assert_eq!(g.check("any"), Ok(()));
}

#[test]
fn the_shared_recorder_counts_refused_writes_and_never_exports_them() {
    // P17.15: the API and the worker record into one `Recorder` per process; a write outside the allowlist is a
    // bug at the recording site — refused, counted, never exported, and the caller's work goes on.
    use domain::metrics::Recorder;
    use std::sync::Arc;
    let r = Arc::new(Recorder::new());
    let threads: Vec<_> = (0..4)
        .map(|_| {
            let r = r.clone();
            std::thread::spawn(move || {
                for _ in 0..250 {
                    r.add(
                        Metric::TelemetryEvents,
                        &[(Label::Operation, LabelValue::code("session.started"))],
                        1,
                    );
                }
            })
        })
        .collect();
    for t in threads {
        t.join().expect("thread");
    }
    assert_eq!(
        r.value(
            Metric::TelemetryEvents,
            &[(Label::Operation, LabelValue::code("session.started"))]
        ),
        Some(1000)
    );
    // An organization ID as a code, free text, a missing label and the wrong instrument: refused.
    r.add(
        Metric::Errors,
        &[
            (
                Label::Operation,
                LabelValue::code("01900000-0000-7000-8000-00000000a0a0"),
            ),
            (Label::Outcome, LabelValue::code("x")),
        ],
        1,
    );
    r.add(
        Metric::TelemetryEvents,
        &[(Label::Operation, LabelValue::code("Renewal before Friday"))],
        1,
    );
    r.add(
        Metric::QuotaExhausted,
        &[(Label::Operation, LabelValue::code("a"))],
        1,
    );
    r.set(
        Metric::TelemetryEvents,
        &[(Label::Operation, LabelValue::code("a"))],
        1,
    );
    assert_eq!(r.refused(), 4);
    let text = r.export();
    assert_eq!(
        text,
        "# TYPE towhom_telemetry_events counter\ntowhom_telemetry_events_total{operation=\"session.started\"} 1000\n# EOF\n"
    );
    assert_eq!(
        scan_export(&text, &["01900000-0000-7000-8000-00000000a0a0"]),
        vec![]
    );
}
