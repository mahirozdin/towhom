// SPDX-License-Identifier: AGPL-3.0-only
//! The API composition root (P5.16; blueprint §5.6, docs/architecture/overview.md).
//!
//! Wires the layers of one stateless API process and holds no request handler of its own: the `server-api`
//! router ([`server_api::http::router`]) over the shared service layer ([`service::Service`]), on a PostgreSQL
//! pool, a change-feed cursor keyring and request quotas read from the environment and secret files
//! ([`RootConfig::from_env`]); the `LISTEN` task that feeds `WS /v1/live` ([`service::Service::run_live_listener`],
//! restarted with backoff); and a graceful shutdown on `SIGTERM`/`SIGINT` (stop accepting, drain in-flight requests
//! for at most [`SHUTDOWN_GRACE`], stop the listener task, close the pool).
//!
//! Configuration (docs/self-hosting/deployment.md#api-process-configuration):
//!
//! | Variable | Meaning |
//! |---|---|
//! | `DATABASE_URL` or `DATABASE_URL_FILE` | `postgres://…` of a login role that is a member of `towhom_app` (the pool acts as it with `SET ROLE`); the file form is a secret file. Unset → no composition root |
//! | `TOWHOM_CURSOR_KEYS_FILE` | secret file of cursor signing keys, one `<id>:<64 hex>` per line; the first signs, the others still verify (rotation); `#` comments and blank lines ignored |
//! | `TOWHOM_DB_MAX_CONNECTIONS` | request pool size (default [`DEFAULT_MAX_CONNECTIONS`]); the live listener has one more, dedicated connection |
//! | `TOWHOM_QUOTA_ORGANIZATION`, `_USER`, `_AGENT`, `_MAILBOX` | `<requests>/<seconds>` per subject; unset = unlimited (plan limits are an open item) |
//! | `TOWHOM_INSTANCE_NAME` | name shown by `GET /v1/capabilities` (default `ToWhom`) |
//!
//! TLS to PostgreSQL follows the URL's `sslmode` (rustls, Mozilla roots; `sslrootcert` names a private CA).
//! An empty variable counts as unset. Nothing secret is ever printed: errors name the variable, never its value, the URL or a database message
//! (I-10, I-15).

use std::future::Future;
use std::time::{Duration, Instant};

use events::cursor::{CursorKey, CursorKeyring};
use server_api::http::{InstanceConfig, router};
use service::{Limit, QuotaConfig, Service, ServiceConfig};
use sqlx::postgres::PgPoolOptions;
use sqlx::{AssertSqlSafe, Executor};

use crate::ProviderMode;

/// Pool size when `TOWHOM_DB_MAX_CONNECTIONS` is not set.
pub const DEFAULT_MAX_CONNECTIONS: u32 = 16;
/// Longest wait for in-flight requests after a shutdown signal.
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);
/// Longest wait for the first database connection at start.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// First and longest pause before the live listener is restarted.
const LISTENER_BACKOFF: (Duration, Duration) = (Duration::from_secs(1), Duration::from_secs(30));
/// A listener run this long resets the backoff.
const LISTENER_HEALTHY: Duration = Duration::from_secs(60);

/// The composition root's configuration (environment + secret files). `Debug` never shows a secret.
pub struct RootConfig {
    database_url: String,
    /// Pool size.
    pub max_connections: u32,
    keys: Vec<(u8, [u8; 32])>,
    /// Request quotas.
    pub quota: QuotaConfig,
    /// `GET /v1/capabilities` instance name.
    pub instance_name: String,
}

impl std::fmt::Debug for RootConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RootConfig")
            .field("database_url", &"<redacted>")
            .field("max_connections", &self.max_connections)
            .field("cursor_key_ids", &self.key_ids())
            .field("quota", &self.quota)
            .field("instance_name", &self.instance_name)
            .finish()
    }
}

impl RootConfig {
    /// Reads the configuration through `var` (the process environment in production). `Ok(None)` when no database
    /// is configured (`DATABASE_URL` and `DATABASE_URL_FILE` both unset): the process then has no composition root.
    /// An empty value counts as unset.
    pub fn from_env(var: impl Fn(&str) -> Option<String>) -> Result<Option<RootConfig>, String> {
        let var = |name: &str| var(name).filter(|v| !v.trim().is_empty());
        let database_url = match (var("DATABASE_URL"), var("DATABASE_URL_FILE")) {
            (None, None) => return Ok(None),
            (Some(_), Some(_)) => {
                return Err("set DATABASE_URL or DATABASE_URL_FILE, not both".to_owned());
            }
            (Some(url), None) => url,
            (None, Some(path)) => read_secret(&path, "DATABASE_URL_FILE")?,
        };
        let database_url = database_url.trim().to_owned();
        if !(database_url.starts_with("postgres://") || database_url.starts_with("postgresql://")) {
            return Err("DATABASE_URL must be a postgres:// URL".to_owned());
        }
        let keys_path = var("TOWHOM_CURSOR_KEYS_FILE")
            .ok_or("TOWHOM_CURSOR_KEYS_FILE is required: the change-feed cursor signing keys")?;
        let keys = parse_cursor_keys(&read_secret(&keys_path, "TOWHOM_CURSOR_KEYS_FILE")?)?;
        let max_connections = match var("TOWHOM_DB_MAX_CONNECTIONS") {
            None => DEFAULT_MAX_CONNECTIONS,
            Some(v) => v
                .trim()
                .parse::<u32>()
                .ok()
                .filter(|n| (1..=1000).contains(n))
                .ok_or("TOWHOM_DB_MAX_CONNECTIONS must be an integer from 1 to 1000")?,
        };
        let limit = |name: &str| var(name).map(|v| parse_limit(&v, name)).transpose();
        let quota = QuotaConfig {
            organization: limit("TOWHOM_QUOTA_ORGANIZATION")?,
            user: limit("TOWHOM_QUOTA_USER")?,
            agent: limit("TOWHOM_QUOTA_AGENT")?,
            mailbox: limit("TOWHOM_QUOTA_MAILBOX")?,
        };
        let instance_name = var("TOWHOM_INSTANCE_NAME")
            .map(|n| n.trim().to_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| InstanceConfig::default().name);
        Ok(Some(RootConfig {
            database_url,
            max_connections,
            keys,
            quota,
            instance_name,
        }))
    }

    /// The cursor key IDs, signing key first.
    pub fn key_ids(&self) -> Vec<u8> {
        self.keys.iter().map(|(id, _)| *id).collect()
    }

    fn keyring(&self) -> CursorKeyring {
        let mut it = self.keys.iter();
        let (id, secret) = it
            .next()
            .expect("parse_cursor_keys returns at least one key");
        it.fold(
            CursorKeyring::new(CursorKey::new(*id, *secret)),
            |ring, (id, secret)| ring.with_previous(CursorKey::new(*id, *secret)),
        )
    }
}

fn read_secret(path: &str, var: &str) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|_| format!("{var}: cannot read the file it names"))
}

/// Parses a cursor key file: one `<id>:<64 hex>` per line (`id` 0–255), first = signing key, no duplicate IDs.
pub fn parse_cursor_keys(text: &str) -> Result<Vec<(u8, [u8; 32])>, String> {
    let mut keys: Vec<(u8, [u8; 32])> = Vec::new();
    for (n, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let bad = || {
            format!(
                "TOWHOM_CURSOR_KEYS_FILE line {}: expected <id>:<64 hex>",
                n + 1
            )
        };
        let (id, hex) = line.split_once(':').ok_or_else(bad)?;
        let id: u8 = id.trim().parse().map_err(|_| bad())?;
        let hex = hex.trim().as_bytes();
        if hex.len() != 64 || !hex.iter().all(u8::is_ascii_hexdigit) {
            return Err(bad());
        }
        let mut secret = [0u8; 32];
        for (i, pair) in hex.chunks(2).enumerate() {
            let s = std::str::from_utf8(pair).map_err(|_| bad())?;
            secret[i] = u8::from_str_radix(s, 16).map_err(|_| bad())?;
        }
        if secret.iter().all(|b| *b == 0) {
            return Err(format!(
                "TOWHOM_CURSOR_KEYS_FILE line {}: an all-zero key",
                n + 1
            ));
        }
        if keys.iter().any(|(k, _)| *k == id) {
            return Err(format!(
                "TOWHOM_CURSOR_KEYS_FILE: key id {id} appears twice"
            ));
        }
        keys.push((id, secret));
    }
    if keys.is_empty() {
        return Err("TOWHOM_CURSOR_KEYS_FILE holds no key".to_owned());
    }
    Ok(keys)
}

/// Parses a quota limit `<requests>/<seconds>` (`requests` ≥ 0, `seconds` ≥ 1).
pub fn parse_limit(value: &str, var: &str) -> Result<Limit, String> {
    let bad = || format!("{var} must be <requests>/<seconds>, e.g. 600/60");
    let (requests, seconds) = value.trim().split_once('/').ok_or_else(bad)?;
    let requests: u32 = requests.trim().parse().map_err(|_| bad())?;
    let seconds: u64 = seconds.trim().parse().map_err(|_| bad())?;
    if seconds == 0 || seconds > 86_400 {
        return Err(bad());
    }
    Ok(Limit {
        requests,
        window_ms: seconds * 1000,
    })
}

/// Why the composition root stopped.
#[derive(Debug, PartialEq, Eq)]
pub enum RootError {
    /// No database connection at start (exit 1). The database error itself is not shown (it may echo the URL).
    Database,
    /// The listening socket failed (exit 1).
    Serve,
}

impl std::fmt::Display for RootError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            RootError::Database => "cannot connect to the database (check DATABASE_URL)",
            RootError::Serve => "the listening socket failed",
        })
    }
}

/// Runs the API process on `listener` until `shutdown` resolves, then shuts down gracefully.
pub async fn run(
    config: RootConfig,
    provider: ProviderMode,
    listener: tokio::net::TcpListener,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> Result<(), RootError> {
    let options: sqlx::postgres::PgConnectOptions = config
        .database_url
        .parse()
        .map_err(|_| RootError::Database)?;
    // The login role is a NOINHERIT member of towhom_app: every connection acts as that role (no superuser, no
    // BYPASSRLS), so row-level security and the explicit check are both live (I-09).
    let pool_options = |max_connections: u32| {
        PgPoolOptions::new()
            .max_connections(max_connections)
            .acquire_timeout(CONNECT_TIMEOUT)
            .after_connect(|conn, _| {
                Box::pin(async move {
                    conn.execute(AssertSqlSafe(format!("SET ROLE {}", storage::APP_ROLE)))
                        .await
                        .map(|_| ())
                })
            })
    };
    let pool = pool_options(config.max_connections)
        .connect_with(options.clone())
        .await
        .map_err(|_| RootError::Database)?;
    // The `LISTEN` session holds its connection for its whole life: it gets its own one-connection pool, so request
    // handlers never wait for it (with `TOWHOM_DB_MAX_CONNECTIONS=1` it would otherwise take the only connection).
    let listen_pool = pool_options(1).connect_lazy_with(options);

    let service = Service::new(
        pool.clone(),
        config.keyring(),
        ServiceConfig {
            quota: config.quota,
        },
    );
    let instance = InstanceConfig {
        name: config.instance_name.clone(),
        provider_mode: provider.name().to_owned(),
        ..InstanceConfig::default()
    };

    let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
    let listener_task = tokio::spawn(live_listener(
        service.clone(),
        listen_pool.clone(),
        stop_rx.clone(),
    ));
    let mut drain = stop_rx;
    let mut server = tokio::spawn(server_api::http::serve_until(
        listener,
        router(service, instance),
        async move {
            let _ = drain.wait_for(|s| *s).await;
        },
    ));

    let shutdown = std::pin::pin!(shutdown);
    let result = tokio::select! {
        // `axum::serve` only returns on its own when the socket fails.
        r = &mut server => match r {
            Ok(Ok(())) => Ok(()),
            _ => Err(RootError::Serve),
        },
        () = shutdown => {
            // Stop accepting, let in-flight requests finish, but never wait longer than SHUTDOWN_GRACE.
            let _ = stop_tx.send(true);
            match tokio::time::timeout(SHUTDOWN_GRACE, &mut server).await {
                Ok(Ok(Ok(()))) => Ok(()),
                Ok(_) => Err(RootError::Serve),
                Err(_) => {
                    server.abort();
                    Ok(())
                }
            }
        }
    };
    let _ = stop_tx.send(true);
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, listener_task).await;
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, listen_pool.close()).await;
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, pool.close()).await;
    result
}

/// Runs the change-feed `LISTEN` loop on `pool` (its own connection) until `stop`, restarting it with exponential
/// backoff after a failure.
async fn live_listener(
    service: Service,
    pool: sqlx::PgPool,
    mut stop: tokio::sync::watch::Receiver<bool>,
) {
    let mut backoff = LISTENER_BACKOFF.0;
    loop {
        let started = Instant::now();
        tokio::select! {
            _ = stop.wait_for(|s| *s) => return,
            _ = service.run_live_listener_on(&pool) => {}
        }
        if started.elapsed() >= LISTENER_HEALTHY {
            backoff = LISTENER_BACKOFF.0;
        }
        tokio::select! {
            _ = stop.wait_for(|s| *s) => return,
            _ = tokio::time::sleep(backoff) => {}
        }
        backoff = (backoff * 2).min(LISTENER_BACKOFF.1);
    }
}
