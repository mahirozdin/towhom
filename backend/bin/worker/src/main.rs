// SPDX-License-Identifier: AGPL-3.0-only
//! `towhom-worker`: the worker process (connection manager, sync, decision engine client, events, AI) (blueprint §5.6).
//!
//! Reads its configuration from the environment and secret files ([`worker::config::ProcessConfig`]), opens the
//! application and vault pools, and runs [`worker::process::Worker`] with the production connector (IMAP + SMTP
//! and JMAP adapters, P8.22; the configured mailbox OAuth client refreshes OAuth mailboxes' tokens) until SIGTERM/SIGINT; then every account task releases its lease. Exit codes: 2 = bad
//! configuration, 1 = runtime failure.

use std::process::ExitCode;
use std::sync::Arc;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use worker::config::ProcessConfig;
use worker::keys::FieldRoots;
use worker::process::{Worker, WorkerConfig};
use worker::production::production_connector;

fn main() -> ExitCode {
    let config = match ProcessConfig::from_env(|k| std::env::var(k).ok()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("towhom-worker: {e}");
            return ExitCode::from(2);
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("towhom-worker: cannot start the runtime: {e}");
            return ExitCode::from(1);
        }
    };
    runtime.block_on(run(config))
}

async fn run(config: ProcessConfig) -> ExitCode {
    let Ok(app_options) = config.database_url.parse::<PgConnectOptions>() else {
        eprintln!("towhom-worker: DATABASE_URL is not a valid PostgreSQL URL");
        return ExitCode::from(2);
    };
    let Ok(vault_options) = config.vault_database_url.parse::<PgConnectOptions>() else {
        eprintln!("towhom-worker: TOWHOM_VAULT_DATABASE_URL_FILE is not a valid PostgreSQL URL");
        return ExitCode::from(2);
    };
    let pool = match PgPoolOptions::new()
        .max_connections(config.max_connections)
        .after_connect(|conn, _| {
            Box::pin(async move {
                conn.execute(AssertSqlSafe(format!("SET ROLE {}", storage::APP_ROLE)))
                    .await
                    .map(|_| ())
            })
        })
        .connect_with(app_options)
        .await
    {
        Ok(p) => p,
        Err(_) => {
            eprintln!("towhom-worker: cannot connect to the application database");
            return ExitCode::from(1);
        }
    };
    let vault_pool = match PgPoolOptions::new()
        .max_connections(4)
        .connect_with(vault_options)
        .await
    {
        Ok(p) => p,
        Err(_) => {
            eprintln!("towhom-worker: cannot connect to the vault database");
            return ExitCode::from(1);
        }
    };
    let connector = match production_connector(&config, pool.clone(), vault_pool) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("towhom-worker: {e}");
            return ExitCode::from(2);
        }
    };
    let worker_roots = match FieldRoots::new(
        config
            .field_roots
            .iter()
            .map(|(v, r)| (*v, r.to_vec()))
            .collect(),
        config.field_current,
    ) {
        Ok(r) => r,
        Err(_) => return ExitCode::from(2),
    };
    let clock: worker::account::Clock = Arc::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
    });
    let worker = match Worker::new(
        pool,
        &config.worker_id,
        connector,
        provider_sync::NoBodies,
        worker_roots,
        WorkerConfig::default(),
        clock,
    ) {
        Ok(w) => w,
        Err(_) => {
            eprintln!("towhom-worker: TOWHOM_WORKER_ID is not a valid lease owner");
            return ExitCode::from(2);
        }
    };
    // P10.13: due reminders (and, once a decision model is bound, important new mail) are pushed through the
    // instance's Web Push gateway when its VAPID identity is configured.
    let worker = worker
        .with_push(config.push_gateways())
        .with_observability(config.observability.clone());
    let (stop, stopped) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        shutdown_signal().await;
        let _ = stop.send(true);
    });
    // P17.15: the operator scrape listener, when configured.
    if let Some(addr) = config.metrics_listen {
        match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => {
                tokio::spawn(worker::metrics::serve(
                    listener,
                    config.observability.clone(),
                    stopped.clone(),
                ));
            }
            Err(_) => {
                eprintln!("towhom-worker: cannot listen on TOWHOM_WORKER_METRICS_LISTEN");
                return ExitCode::from(1);
            }
        }
    }
    // P10.12: classification and `box.rescore` jobs run once the process holds a decision model
    // (`Worker::with_decisions` over a `decision_engine::ModelPool`). The runtime binding of the selected artifact
    // comes with the model selection (P2.08 / G-06, pending M15); until then mail stays visibly unclassified and
    // custom boxes at partial coverage, never guessed.
    eprintln!(
        "towhom-worker: running as {} (no decision model loaded; web push {})",
        config.worker_id,
        if config.web_push.is_some() {
            "on"
        } else {
            "off"
        }
    );
    match worker.run(stopped).await {
        Ok(()) => {
            eprintln!("towhom-worker: stopped");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("towhom-worker: {e}");
            ExitCode::from(1)
        }
    }
}

/// Resolves on SIGTERM or SIGINT.
async fn shutdown_signal() {
    let mut term = match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        Ok(s) => s,
        Err(_) => {
            let _ = tokio::signal::ctrl_c().await;
            return;
        }
    };
    tokio::select! {
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}
