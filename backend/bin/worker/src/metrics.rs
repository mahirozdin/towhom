// SPDX-License-Identifier: AGPL-3.0-only
//! The worker's metrics (P17.15; blueprint §18.3; docs/operations/observability.md#metrics).
//!
//! [`WorkerMetrics`] records the worker's producers into the process's
//! [`service::observability::Observability`]:
//!
//! * **Provider** — `towhom.provider.connections` (open account connections per preset),
//!   `towhom.provider.reconnects` (every connect of a leased account, by outcome: `ok`, `revoked`, `unavailable`),
//!   `towhom.provider.rate_limited` (an account that ended on a rate-limited provider answer).
//! * **Sync** — `towhom.sync.cursor_resets` (a delta run whose cursor the provider refused); `towhom.sync.lag` and
//!   the decision metrics are recorded by the classification pass (`crate::decide::run_classification_for`).
//! * **Queue** — `towhom.queue.depth` / `towhom.queue.age` per job type, from `towhom_queue_stats` (aggregate counts
//!   across tenants, no tenant data), refreshed on every claim tick; a type with nothing due drops to 0.
//! * **Errors** — `towhom.errors` with operation `worker.account` and the failure code of an account task.
//!
//! [`serve`] answers `GET /v1/operator/metrics` (the same contract operation as the API's) on the worker's own
//! operator listener (`TOWHOM_WORKER_METRICS_LISTEN`), authorized by the operator token only. It is a minimal
//! HTTP/1.1 responder: one request per connection, a bounded request head, a read deadline, nothing else served.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use domain::error::ProviderErrorKind;
use domain::metrics::{Label, LabelValue, Metric};
use service::observability::{OPENMETRICS_CONTENT_TYPE, Observability};
use sqlx::PgPool;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::WorkerError;
use crate::account::CycleReport;
use crate::connector::ConnectError;
use crate::process::Ended;

/// The path the operator scrape is served at (contract operation `getOperatorMetrics`).
pub const METRICS_PATH: &str = "/v1/operator/metrics";
/// Largest request head read.
const MAX_HEAD: usize = 8 * 1024;
/// Deadline for reading a request head.
const READ_DEADLINE: Duration = Duration::from_secs(5);

/// The worker's metric producers over the process's observability state (module docs).
#[derive(Clone, Debug)]
pub struct WorkerMetrics {
    observability: Arc<Observability>,
    connections: Arc<Mutex<BTreeMap<&'static str, u64>>>,
    queues: Arc<Mutex<Vec<String>>>,
}

/// One open account connection; dropping it lowers `towhom.provider.connections`.
#[derive(Debug)]
pub struct Connected {
    metrics: WorkerMetrics,
    preset: &'static str,
}

impl Drop for Connected {
    fn drop(&mut self) {
        self.metrics.change_connections(self.preset, false);
    }
}

fn code(c: &str) -> LabelValue {
    LabelValue::code(c)
}

/// Failure code of a worker error (`towhom.errors` outcome).
fn error_code(e: WorkerError) -> String {
    match e {
        WorkerError::LeaseLost => "lease_lost".to_owned(),
        WorkerError::Provider(kind) => format!("provider_{}", kind.as_str()),
        WorkerError::Vault => "vault".to_owned(),
        WorkerError::Revoked => "revoked".to_owned(),
        WorkerError::Database => "database".to_owned(),
        WorkerError::Keys => "keys".to_owned(),
        WorkerError::Invalid => "invalid".to_owned(),
    }
}

impl WorkerMetrics {
    /// Records into `observability`.
    pub fn new(observability: Arc<Observability>) -> Self {
        Self {
            observability,
            connections: Arc::new(Mutex::new(BTreeMap::new())),
            queues: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// Over an unconfigured observability state (no operator, random tenant key).
    pub fn unconfigured() -> Result<Self, WorkerError> {
        Observability::unconfigured()
            .map(|o| Self::new(Arc::new(o)))
            .map_err(|_| WorkerError::Keys)
    }

    /// The process's observability state.
    pub fn observability(&self) -> &Arc<Observability> {
        &self.observability
    }

    fn change_connections(&self, preset: &'static str, up: bool) {
        let mut map = self
            .connections
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let n = map.entry(preset).or_insert(0);
        *n = if up {
            n.saturating_add(1)
        } else {
            n.saturating_sub(1)
        };
        // Published under the count's lock (P17.21): two concurrent changes publish in the order they counted,
        // so the gauge never ends on an older count than the live one.
        self.observability.recorder().set(
            Metric::ProviderConnections,
            &[(Label::Preset, code(preset))],
            *n,
        );
    }

    /// A leased account connected to its provider (`preset`); the guard holds it open in the gauge.
    pub fn connected(&self, preset: &'static str) -> Connected {
        self.observability.recorder().add(
            Metric::ProviderReconnects,
            &[(Label::Preset, code(preset)), (Label::Outcome, code("ok"))],
            1,
        );
        self.change_connections(preset, true);
        Connected {
            metrics: self.clone(),
            preset,
        }
    }

    /// A connect that failed before the adapter (and so its preset) was known.
    pub fn record_connect_failed(&self, e: &ConnectError) {
        let r = self.observability.recorder();
        let outcome = match e {
            ConnectError::Revoked => "revoked",
            ConnectError::Unavailable(_) => "unavailable",
        };
        r.add(
            Metric::ProviderReconnects,
            &[
                (Label::Preset, code("unknown")),
                (Label::Outcome, code(outcome)),
            ],
            1,
        );
        if let ConnectError::Unavailable(p) = e
            && p.kind() == ProviderErrorKind::RateLimited
        {
            r.add(
                Metric::ProviderRateLimited,
                &[(Label::Preset, code("unknown"))],
                1,
            );
        }
    }

    /// One cycle of an account of `preset`.
    pub fn record_cycle(&self, preset: &str, report: &CycleReport) {
        if report.delta.as_ref().is_some_and(|d| d.restarted) {
            self.observability.recorder().add(
                Metric::SyncCursorResets,
                &[(Label::Preset, code(preset))],
                1,
            );
        }
    }

    /// How an account task ended.
    pub fn record_ended(&self, ended: &Ended) {
        let r = self.observability.recorder();
        let e = match ended {
            Ended::Failed(e) => e,
            Ended::Stalled => {
                r.add(
                    Metric::Errors,
                    &[
                        (Label::Operation, code("worker.account")),
                        (Label::Outcome, code("stalled")),
                    ],
                    1,
                );
                return;
            }
            Ended::SignInRefused => &WorkerError::Provider(ProviderErrorKind::Unauthorized),
            Ended::Shutdown | Ended::LeaseLost | Ended::Revoked => return,
        };
        r.add(
            Metric::Errors,
            &[
                (Label::Operation, code("worker.account")),
                (Label::Outcome, code(&error_code(*e))),
            ],
            1,
        );
        if *e == WorkerError::Provider(ProviderErrorKind::RateLimited) {
            r.add(
                Metric::ProviderRateLimited,
                &[(Label::Preset, code("unknown"))],
                1,
            );
        }
    }

    /// Refreshes the queue gauges from `towhom_queue_stats` (a database error leaves them as they were).
    pub async fn record_queues(&self, pool: &PgPool) {
        let Ok(rows) = sqlx::query_as::<_, (String, i64, i64)>(
            "SELECT queue, depth, oldest_age_s FROM towhom_queue_stats(now())",
        )
        .fetch_all(pool)
        .await
        else {
            return;
        };
        let r = self.observability.recorder();
        let mut seen = self
            .queues
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for q in seen.iter() {
            if !rows.iter().any(|(name, _, _)| name == q) {
                r.set(Metric::QueueDepth, &[(Label::Queue, code(q))], 0);
                r.set(Metric::QueueAge, &[(Label::Queue, code(q))], 0);
            }
        }
        for (name, depth, age) in &rows {
            let labels = [(Label::Queue, code(name))];
            r.set(
                Metric::QueueDepth,
                &labels,
                u64::try_from(*depth).unwrap_or(0),
            );
            r.set(Metric::QueueAge, &labels, u64::try_from(*age).unwrap_or(0));
            if !seen.contains(name) {
                seen.push(name.clone());
            }
        }
    }
}

fn response(status: &str, content_type: &str, body: &str) -> Vec<u8> {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

fn error(status: &str, code: &str, message: &str) -> Vec<u8> {
    let body = format!(
        "{{\"error\":{{\"code\":\"{code}\",\"message\":\"{message}\",\"retryable\":false,\"request_id\":\"worker\"}}}}"
    );
    response(status, "application/json", &body)
}

/// The answer to one request head (module docs).
pub fn answer(observability: &Observability, head: &str) -> Vec<u8> {
    let mut lines = head.split("\r\n");
    let request = lines.next().unwrap_or("");
    let mut parts = request.split(' ');
    let (method, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    if method != "GET" || path != METRICS_PATH {
        return error("404 Not Found", "not_found", "Not found");
    }
    let token = lines
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("authorization"))
        .and_then(|(_, v)| v.trim().split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
        .map(|(_, t)| t.trim().to_owned());
    match observability.authorize_operator(token.as_deref()) {
        Ok(()) => response("200 OK", OPENMETRICS_CONTENT_TYPE, &observability.export()),
        Err(service::ServiceError::NotFound) => error("404 Not Found", "not_found", "Not found"),
        Err(_) => error(
            "401 Unauthorized",
            "unauthorized",
            "A valid bearer token is required",
        ),
    }
}

async fn read_head(stream: &mut tokio::net::TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            return String::from_utf8(buf[..end].to_vec()).ok();
        }
        if buf.len() > MAX_HEAD {
            return None;
        }
    }
}

/// Serves the operator scrape on `listener` until `shutdown` turns `true`.
pub async fn serve(
    listener: TcpListener,
    observability: Arc<Observability>,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) {
    loop {
        let accepted = tokio::select! {
            a = listener.accept() => a,
            _ = shutdown.changed() => return,
        };
        let Ok((mut stream, _)) = accepted else {
            continue;
        };
        let observability = observability.clone();
        tokio::spawn(async move {
            let reply = match tokio::time::timeout(READ_DEADLINE, read_head(&mut stream)).await {
                Ok(Some(head)) => answer(&observability, &head),
                _ => error("400 Bad Request", "bad_request", "Malformed request"),
            };
            let _ = stream.write_all(&reply).await;
            let _ = stream.shutdown().await;
        });
    }
}
