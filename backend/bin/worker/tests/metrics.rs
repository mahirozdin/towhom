// SPDX-License-Identifier: AGPL-3.0-only
//! P17.15 acceptance: the worker's metric producers and its operator scrape listener (`worker::metrics`).
//!
//! Expected behaviour from blueprint §18.3 and docs/operations/observability.md — not from the implementation:
//!
//! * queue depth and age per job type come from `towhom_queue_stats` over every tenant's due jobs (aggregates only;
//!   the application role still reads no other tenant's job rows), a type with nothing due drops to 0;
//! * open provider connections per preset rise and fall with the account tasks, every connect counts in
//!   reconnects by outcome, a rate-limited end counts, a refused cursor counts a cursor reset, a failed task counts
//!   an error by code; concurrent connects and disconnects never leave the gauge on an older count (P17.21);
//! * the worker's `GET /v1/operator/metrics` answers the operator token only (404 unconfigured, 401 otherwise), and
//!   its exposition passes the leak scan with the organization IDs planted as canaries.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::sync::Arc;

use domain::error::ProviderErrorKind;
use domain::metrics::{Label, LabelValue, Metric, scan_export};
use provider_core::ProviderError;
use provider_sync::pipeline::RunReport;
use service::harness::{ApiFixture, ORG_A, ORG_B};
use service::observability::{Observability, ObservabilityConfig};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use worker::WorkerError;
use worker::account::CycleReport;
use worker::connector::ConnectError;
use worker::metrics::{WorkerMetrics, answer, serve};
use worker::process::Ended;
use zeroize::Zeroizing;

const OPERATOR: &str = "op-token-0123456789abcdef0123456789abcdef";

fn configured() -> Arc<Observability> {
    Arc::new(
        Observability::new(ObservabilityConfig {
            operator_token: Some(Zeroizing::new(OPERATOR.to_owned())),
            ..ObservabilityConfig::default()
        })
        .expect("observability"),
    )
}

fn gauge(obs: &Observability, metric: Metric, label: Label, value: &str) -> Option<u64> {
    obs.recorder()
        .value(metric, &[(label, LabelValue::code(value))])
}

#[tokio::test(flavor = "multi_thread")]
async fn queue_gauges_aggregate_due_jobs_across_tenants() {
    let f = ApiFixture::start().await.expect("fixture");
    // Due jobs of two tenants (one 120 s old), one not yet due, one finished.
    f.exec(&format!(
        "INSERT INTO jobs (id, organization_id, type, status, next_run_at) VALUES
           (gen_random_uuid(), '{ORG_A}', 'mail.action', 'ready', now() - interval '120 seconds'),
           (gen_random_uuid(), '{ORG_B}', 'mail.action', 'retry', now() - interval '5 seconds'),
           (gen_random_uuid(), '{ORG_A}', 'box.rescore', 'ready', now() - interval '1 second'),
           (gen_random_uuid(), '{ORG_A}', 'box.rescore', 'ready', now() + interval '1 hour'),
           (gen_random_uuid(), '{ORG_B}', 'sync.backfill', 'done', now() - interval '1 hour')"
    ))
    .await;
    let obs = configured();
    let metrics = WorkerMetrics::new(obs.clone());
    metrics.record_queues(f.app_pool()).await;
    assert_eq!(
        gauge(&obs, Metric::QueueDepth, Label::Queue, "mail.action"),
        Some(2)
    );
    let age = gauge(&obs, Metric::QueueAge, Label::Queue, "mail.action").expect("age");
    assert!((120..=180).contains(&age), "{age}");
    assert_eq!(
        gauge(&obs, Metric::QueueDepth, Label::Queue, "box.rescore"),
        Some(1)
    );
    assert_eq!(
        gauge(&obs, Metric::QueueDepth, Label::Queue, "sync.backfill"),
        None
    );
    // The application role itself still sees no job rows outside a tenant context.
    let visible: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs")
        .fetch_one(f.app_pool())
        .await
        .expect("count");
    assert_eq!(visible, 0);

    // Done: the type drops to 0 at the next refresh.
    f.exec("UPDATE jobs SET status = 'done' WHERE type = 'mail.action'")
        .await;
    metrics.record_queues(f.app_pool()).await;
    assert_eq!(
        gauge(&obs, Metric::QueueDepth, Label::Queue, "mail.action"),
        Some(0)
    );
    assert_eq!(
        gauge(&obs, Metric::QueueAge, Label::Queue, "mail.action"),
        Some(0)
    );
    assert_eq!(
        gauge(&obs, Metric::QueueDepth, Label::Queue, "box.rescore"),
        Some(1)
    );
    assert_eq!(scan_export(&obs.export(), &[ORG_A, ORG_B]), vec![]);
    assert_eq!(obs.recorder().refused(), 0);
}

#[test]
fn provider_sync_and_error_producers_record_codes_only() {
    let obs = configured();
    let metrics = WorkerMetrics::new(obs.clone());
    let a = metrics.connected("gmail");
    let b = metrics.connected("gmail");
    let c = metrics.connected("fastmail");
    assert_eq!(
        gauge(&obs, Metric::ProviderConnections, Label::Preset, "gmail"),
        Some(2)
    );
    drop(a);
    drop(c);
    assert_eq!(
        gauge(&obs, Metric::ProviderConnections, Label::Preset, "gmail"),
        Some(1)
    );
    assert_eq!(
        gauge(&obs, Metric::ProviderConnections, Label::Preset, "fastmail"),
        Some(0)
    );
    drop(b);
    assert_eq!(
        gauge(&obs, Metric::ProviderConnections, Label::Preset, "gmail"),
        Some(0)
    );
    assert_eq!(
        obs.recorder().value(
            Metric::ProviderReconnects,
            &[
                (Label::Preset, LabelValue::code("gmail")),
                (Label::Outcome, LabelValue::code("ok"))
            ]
        ),
        Some(2)
    );

    metrics.record_connect_failed(&ConnectError::Revoked);
    metrics.record_connect_failed(&ConnectError::Unavailable(ProviderError::new(
        ProviderErrorKind::RateLimited,
    )));
    metrics.record_ended(&Ended::Failed(WorkerError::Provider(
        ProviderErrorKind::RateLimited,
    )));
    metrics.record_ended(&Ended::Failed(WorkerError::Database));
    metrics.record_ended(&Ended::Stalled);
    metrics.record_ended(&Ended::Shutdown);
    let restarted = CycleReport {
        delta: Some(RunReport {
            restarted: true,
            ..RunReport::default()
        }),
        ..CycleReport::default()
    };
    metrics.record_cycle("gmail", &restarted);
    metrics.record_cycle("gmail", &CycleReport::default());

    let text = obs.export();
    for line in [
        "towhom_provider_reconnects_total{outcome=\"revoked\",preset=\"unknown\"} 1\n",
        "towhom_provider_reconnects_total{outcome=\"unavailable\",preset=\"unknown\"} 1\n",
        "towhom_provider_rate_limited_total{preset=\"unknown\"} 2\n",
        "towhom_errors_total{operation=\"worker.account\",outcome=\"provider_rate_limited\"} 1\n",
        "towhom_errors_total{operation=\"worker.account\",outcome=\"database\"} 1\n",
        "towhom_errors_total{operation=\"worker.account\",outcome=\"stalled\"} 1\n",
        "towhom_sync_cursor_resets_total{preset=\"gmail\"} 1\n",
    ] {
        assert!(text.contains(line), "{line}\n{text}");
    }
    assert_eq!(obs.recorder().refused(), 0);
}

/// P17.21: concurrent connects and disconnects never leave the gauge at an older count. Expected from the
/// gauge's meaning (open connections per preset), not from the implementation: once every thread has settled,
/// the scraped value equals the connections still open, every round.
#[test]
fn the_connection_gauge_never_publishes_an_older_count() {
    const THREADS: usize = 16;
    const ROUNDS: usize = 300;
    let obs = configured();
    let metrics = WorkerMetrics::new(obs.clone());
    for round in 0..ROUNDS {
        let barrier = Arc::new(std::sync::Barrier::new(THREADS));
        let held: Vec<_> = (0..THREADS)
            .map(|_| {
                let metrics = metrics.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    metrics.connected("gmail")
                })
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|h| h.join().expect("connect"))
            .collect();
        assert_eq!(
            gauge(&obs, Metric::ProviderConnections, Label::Preset, "gmail"),
            Some(THREADS as u64),
            "round {round}: {THREADS} open"
        );
        let barrier = Arc::new(std::sync::Barrier::new(THREADS));
        let mut held = held.into_iter();
        let keep = held.next().expect("one kept");
        let closers: Vec<_> = held
            .map(|c| {
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    drop(c);
                })
            })
            .collect();
        barrier.wait();
        let again = metrics.connected("gmail");
        for h in closers {
            h.join().expect("disconnect");
        }
        assert_eq!(
            gauge(&obs, Metric::ProviderConnections, Label::Preset, "gmail"),
            Some(2),
            "round {round}: two open"
        );
        drop(keep);
        drop(again);
        assert_eq!(
            gauge(&obs, Metric::ProviderConnections, Label::Preset, "gmail"),
            Some(0),
            "round {round}: none open"
        );
    }
    assert_eq!(obs.recorder().refused(), 0);
}

#[test]
fn the_scrape_answers_the_operator_token_only() {
    let head = |auth: Option<&str>| {
        let mut h = format!(
            "GET {} HTTP/1.1\r\nHost: worker",
            worker::metrics::METRICS_PATH
        );
        if let Some(a) = auth {
            h.push_str(&format!("\r\nAuthorization: {a}"));
        }
        h
    };
    let status = |reply: Vec<u8>| {
        String::from_utf8(reply)
            .expect("utf-8")
            .lines()
            .next()
            .unwrap_or_default()
            .to_owned()
    };
    let none = Observability::unconfigured().expect("obs");
    assert_eq!(
        status(answer(&none, &head(Some(&format!("Bearer {OPERATOR}"))))),
        "HTTP/1.1 404 Not Found"
    );
    let obs = configured();
    for bad in [
        None,
        Some("Bearer wrong"),
        Some(&*format!("Basic {OPERATOR}")),
    ] {
        assert_eq!(
            status(answer(&obs, &head(bad))),
            "HTTP/1.1 401 Unauthorized",
            "{bad:?}"
        );
    }
    let ok =
        String::from_utf8(answer(&obs, &head(Some(&format!("bearer {OPERATOR}"))))).expect("utf-8");
    assert!(ok.starts_with("HTTP/1.1 200 OK\r\n"), "{ok}");
    assert!(
        ok.contains("Content-Type: application/openmetrics-text"),
        "{ok}"
    );
    assert!(ok.ends_with("# EOF\n"), "{ok}");
    let other = format!("GET /v1/me HTTP/1.1\r\nAuthorization: Bearer {OPERATOR}");
    assert_eq!(status(answer(&obs, &other)), "HTTP/1.1 404 Not Found");
    let post = format!(
        "POST {} HTTP/1.1\r\nAuthorization: Bearer {OPERATOR}",
        worker::metrics::METRICS_PATH
    );
    assert_eq!(status(answer(&obs, &post)), "HTTP/1.1 404 Not Found");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_listener_serves_the_scrape_over_tcp() {
    let obs = configured();
    WorkerMetrics::new(obs.clone()).record_cycle(
        "gmail",
        &CycleReport {
            delta: Some(RunReport {
                restarted: true,
                ..RunReport::default()
            }),
            ..CycleReport::default()
        },
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let server = tokio::spawn(serve(listener, obs.clone(), stopped));
    let get = |auth: String| async move {
        let mut s = tokio::net::TcpStream::connect(addr).await.expect("connect");
        s.write_all(
            format!("GET /v1/operator/metrics HTTP/1.1\r\nHost: w\r\n{auth}\r\n").as_bytes(),
        )
        .await
        .expect("write");
        let mut out = String::new();
        s.read_to_string(&mut out).await.expect("read");
        out
    };
    let ok = get(format!("Authorization: Bearer {OPERATOR}\r\n")).await;
    assert!(ok.starts_with("HTTP/1.1 200 OK"), "{ok}");
    assert!(
        ok.contains("towhom_sync_cursor_resets_total{preset=\"gmail\"} 1\n"),
        "{ok}"
    );
    let body = ok.split_once("\r\n\r\n").expect("body").1;
    assert_eq!(scan_export(body, &[OPERATOR]), vec![]);
    let refused = get(String::new()).await;
    assert!(refused.starts_with("HTTP/1.1 401"), "{refused}");
    stop.send(true).expect("stop");
    server.await.expect("server stops");
}
