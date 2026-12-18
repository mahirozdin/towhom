// SPDX-License-Identifier: AGPL-3.0-only
//! Shared support of the `towhom-api` load and chaos suites (P17.01): a seeded PostgreSQL fixture with a realistic
//! metadata corpus, the real `towhom-api` process on a production-shaped login role, a minimal HTTP/1.1 client,
//! latency statistics and a TCP proxy the chaos suite cuts to simulate a database outage.
//!
//! Included by `tests/load/api.rs` and `tests/chaos/api.rs` with `#[path]`; each suite uses a subset.
#![allow(dead_code)]

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use service::harness::*;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

/// The fixture keyring (id 1, `[7; 32]`): cursors the fixture and every process issue verify under it.
pub const KEYS: &str = "1:0707070707070707070707070707070707070707070707070707070707070707\n";

/// An environment knob with a default (`TOWHOM_LOAD_*`): K2 runs the short default, a measurement run more.
pub fn knob(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

pub fn temp_dir(tag: &str) -> PathBuf {
    let base = std::env::var_os("TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join(format!("towhom-p1701-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

pub fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .expect("bind")
        .local_addr()
        .expect("addr")
        .port()
}

/// Seeds `messages` live messages in `ACCT_A` (Inbox, `messages / 4` threads, UUIDv7-shaped IDs, no subject: the
/// metadata API never needs one) and `changes` change-feed rows, so pages and indexes do real work.
pub async fn seed_corpus(f: &ApiFixture, messages: u64, changes: u64) {
    let threads = (messages / 4).max(1);
    f.exec(&format!(
        "INSERT INTO threads (id, organization_id, mailbox_account_id, last_activity_at, confidence)
         SELECT ('01920000-0000-7000-8000-' || lpad(to_hex(n), 12, '0'))::uuid, '{ORG_A}', '{ACCT_A}',
                timestamptz '2026-12-01T00:00:00Z' + n * interval '1 minute', 'high'
           FROM generate_series(1, {threads}) AS n;
         INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at,
                               flags, size)
         SELECT ('01910000-0000-7000-8000-' || lpad(to_hex(n), 12, '0'))::uuid, '{ORG_A}', '{ACCT_A}',
                'jmap:L' || n, ('01920000-0000-7000-8000-' || lpad(to_hex(1 + n % {threads}), 12, '0'))::uuid,
                timestamptz '2026-12-01T00:00:00Z' + n * interval '30 seconds', (n % 2)::smallint,
                2000 + n % 50000
           FROM generate_series(1, {messages}) AS n;
         INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id, provider_uid)
         SELECT ('01930000-0000-7000-8000-' || lpad(to_hex(n), 12, '0'))::uuid, '{ORG_A}', '{ACCT_A}',
                ('01910000-0000-7000-8000-' || lpad(to_hex(n), 12, '0'))::uuid, '{FOLDER_A_INBOX}', n
           FROM generate_series(1, {messages}) AS n;
         ANALYZE threads; ANALYZE messages; ANALYZE message_locations;"
    ))
    .await;
    for _ in 0..changes {
        f.append_change(ORG_A, ACCT_A, MSG_A[0]).await;
    }
}

/// A production-shaped login: NOINHERIT member of towhom_app only, password auth, reached on `host:port`.
///
/// The role is cluster-wide, so it carries a fresh random password (never one from the source), expires after an
/// hour even if the suite process is killed, and is dropped (its sessions ended first) when the guard drops. Keep
/// the guard alive for as long as the API process that logs in with it.
pub struct Login {
    pub url: String,
    pub role: String,
    pub password: String,
    admin: sqlx::postgres::PgConnectOptions,
}

/// Lifetime of a suite login in PostgreSQL even when its guard never drops (a killed test process).
const LOGIN_TTL: &str = "1 hour";

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .expect("/dev/urandom");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

pub async fn login(f: &ApiFixture, suffix: &str, via: Option<u16>) -> Login {
    let opts = f.admin_pool().connect_options();
    let database = opts.get_database().expect("database").to_owned();
    let role = format!("{database}_{suffix}");
    let password = random_hex(24);
    let until: String = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT (now() + interval '{LOGIN_TTL}')::text"
    )))
    .fetch_one(f.admin_pool())
    .await
    .expect("expiry");
    f.exec(&format!(
        "CREATE ROLE \"{role}\" LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT PASSWORD '{password}' \
         VALID UNTIL '{until}' IN ROLE {}",
        storage::APP_ROLE
    ))
    .await;
    let (host, port) = match via {
        Some(p) => ("127.0.0.1".to_owned(), p),
        None => (opts.get_host().to_owned(), opts.get_port()),
    };
    Login {
        url: format!("postgres://{role}:{password}@{host}:{port}/{database}"),
        role,
        password,
        admin: (*opts).clone(),
    }
}

impl Drop for Login {
    /// Ends the role's sessions and drops it. Runs on its own thread and runtime: `Drop` cannot await, and it also
    /// runs while a failing assertion unwinds.
    fn drop(&mut self) {
        let (admin, role) = (self.admin.clone(), self.role.clone());
        let done = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("runtime");
            rt.block_on(async move {
                use sqlx::{ConnectOptions, Connection, Executor};
                let mut conn = admin.connect().await.map_err(|e| e.to_string())?;
                // Refuse new sessions first so a reconnecting process cannot race the drop.
                conn.execute(sqlx::AssertSqlSafe(format!(
                    "ALTER ROLE \"{role}\" NOLOGIN"
                )))
                .await
                .map_err(|e| e.to_string())?;
                sqlx::query(
                    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1",
                )
                .bind(&role)
                .execute(&mut conn)
                .await
                .map_err(|e| e.to_string())?;
                conn.execute(sqlx::AssertSqlSafe(format!(
                    "DROP ROLE IF EXISTS \"{role}\""
                )))
                .await
                .map_err(|e| e.to_string())?;
                conn.close().await.map_err(|e| e.to_string())
            })
        })
        .join();
        match done {
            Ok(Ok(())) => {}
            Ok(Err(e)) => eprintln!("suite login {} was not dropped: {e}", self.role),
            Err(_) => eprintln!(
                "suite login {} was not dropped: cleanup panicked",
                self.role
            ),
        }
    }
}

/// The fixture database's address (host, port) as the admin pool reaches it.
pub fn db_addr(f: &ApiFixture) -> String {
    let opts = f.admin_pool().connect_options();
    format!("{}:{}", opts.get_host(), opts.get_port())
}

/// The files a `towhom-api` process reads, written once per suite.
pub struct ApiFiles {
    pub url_file: PathBuf,
    pub keys_file: PathBuf,
}

impl ApiFiles {
    pub fn write(tag: &str, url: &str) -> Self {
        let dir = temp_dir(tag);
        let url_file = dir.join("database_url");
        let keys_file = dir.join("cursor_keys");
        std::fs::write(&url_file, format!("{url}\n")).expect("write url");
        std::fs::write(&keys_file, KEYS).expect("write keys");
        Self {
            url_file,
            keys_file,
        }
    }
}

/// A spawned `towhom-api`, killed and reaped when dropped (a failing assertion never leaves it running).
pub struct Api {
    child: Option<Child>,
    pub addr: String,
}

impl Api {
    /// Starts `towhom-api --fake-provider` on `addr` with `pool` request connections and unlimited quotas (unset
    /// `TOWHOM_QUOTA_*`), then waits for `/health`.
    pub fn start(files: &ApiFiles, addr: &str, pool: u32) -> Self {
        let mut c = Command::new(env!("CARGO_BIN_EXE_towhom-api"));
        for (k, _) in std::env::vars() {
            if k.starts_with("TOWHOM_") || k.starts_with("DATABASE_URL") {
                c.env_remove(k);
            }
        }
        c.env("DATABASE_URL_FILE", &files.url_file)
            .env("TOWHOM_CURSOR_KEYS_FILE", &files.keys_file)
            .env("TOWHOM_DB_MAX_CONNECTIONS", pool.to_string())
            .env("TOWHOM_INSTANCE_NAME", "P17.01 load")
            .args(["--fake-provider", "--listen", addr])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut api = Self {
            child: Some(c.spawn().expect("spawn towhom-api")),
            addr: addr.to_owned(),
        };
        api.wait_health(Duration::from_secs(30));
        api
    }

    pub fn pid(&self) -> u32 {
        self.child.as_ref().expect("child").id()
    }

    pub fn wait_health(&mut self, within: Duration) -> Duration {
        let t0 = Instant::now();
        while t0.elapsed() < within {
            if let Some(status) = self
                .child
                .as_mut()
                .expect("child")
                .try_wait()
                .expect("try_wait")
            {
                panic!("towhom-api exited early: {status}");
            }
            if let Some(r) = http(&self.addr, "GET", "/health", &[])
                && r.status == 200
            {
                return t0.elapsed();
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("towhom-api did not answer /health within {within:?}");
    }

    /// `true` while the process runs.
    pub fn alive(&mut self) -> bool {
        self.child
            .as_mut()
            .expect("child")
            .try_wait()
            .expect("try_wait")
            .is_none()
    }

    /// SIGKILL (a crash, no graceful shutdown) and reap.
    pub fn crash(mut self) {
        let mut child = self.child.take().expect("child");
        let _ = child.kill();
        let _ = child.wait();
    }

    /// Resident set size of the process (Linux `/proc`), bytes.
    pub fn rss_bytes(&self) -> Option<u64> {
        let status = std::fs::read_to_string(format!("/proc/{}/status", self.pid())).ok()?;
        let line = status.lines().find(|l| l.starts_with("VmRSS:"))?;
        let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
        Some(kb * 1024)
    }
}

impl Drop for Api {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

pub struct Reply {
    pub status: u16,
    pub body: serde_json::Value,
    pub raw: String,
}

/// One HTTP/1.1 request (`Connection: close`, 20 s read timeout); `None` when the connection fails.
pub fn http(addr: &str, method: &str, path: &str, headers: &[(&str, &str)]) -> Option<Reply> {
    let mut s = TcpStream::connect(addr).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(20))).ok()?;
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).ok()?;
    let mut out = String::new();
    s.read_to_string(&mut out).ok()?;
    let (head, body) = out.split_once("\r\n\r\n")?;
    let status = head.split(' ').nth(1)?.parse().ok()?;
    Some(Reply {
        status,
        body: serde_json::from_str(body).unwrap_or(serde_json::Value::Null),
        raw: out.clone(),
    })
}

/// An authenticated `GET` as `user` in `ORG_A`.
pub fn get(addr: &str, path: &str, user: &str) -> Option<Reply> {
    let t = format!("Bearer {}", token(user));
    http(
        addr,
        "GET",
        path,
        &[("Authorization", &t), ("X-Organization-Id", ORG_A)],
    )
}

/// The metadata endpoints a client hits while it works (§16.1 "Backend metadata API"), as `(name, path)`.
pub fn metadata_paths(cursor: &str) -> Vec<(&'static str, String)> {
    vec![
        ("GET /v1/me", "/v1/me".to_owned()),
        (
            "GET /v1/accounts/{id}/folders",
            format!("/v1/accounts/{ACCT_A}/folders"),
        ),
        (
            "GET /v1/messages (50)",
            format!("/v1/messages?account_id={ACCT_A}&folder_id={FOLDER_A_INBOX}&limit=50"),
        ),
        (
            "GET /v1/accounts/{id}/changes",
            format!("/v1/accounts/{ACCT_A}/changes?cursor={cursor}"),
        ),
        (
            "GET /v1/accounts/{id}/snapshot",
            format!("/v1/accounts/{ACCT_A}/snapshot"),
        ),
    ]
}

/// Nearest-rank percentile of sorted `v` (`p` in 0..=100).
pub fn percentile(sorted: &[Duration], p: f64) -> Duration {
    if sorted.is_empty() {
        return Duration::ZERO;
    }
    let rank = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    sorted[rank.clamp(1, sorted.len()) - 1]
}

pub fn ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 1000.0 * 100.0).round() / 100.0
}

/// One `WS /v1/live` subscription to `ACCT_A` from `cursor`, answered `subscribed`.
pub type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

pub async fn subscribe(addr: &str, cursor: &str) -> Ws {
    let mut req = format!("ws://{addr}/v1/live")
        .into_client_request()
        .expect("request");
    req.headers_mut().insert(
        "authorization",
        format!("Bearer {}", token(U_OWNER_A)).parse().unwrap(),
    );
    req.headers_mut()
        .insert("x-organization-id", ORG_A.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req)
        .await
        .expect("upgrade");
    ws.send(Message::Text(
        serde_json::json!({"type": "subscribe", "account_id": ACCT_A, "cursor": cursor})
            .to_string()
            .into(),
    ))
    .await
    .expect("send");
    let first = next_frame(&mut ws, Duration::from_secs(10))
        .await
        .expect("subscribed frame");
    assert_eq!(first["type"], "subscribed", "{first}");
    ws
}

/// The next JSON text frame within `within`; `None` on timeout or a closed socket.
pub async fn next_frame(ws: &mut Ws, within: Duration) -> Option<serde_json::Value> {
    let deadline = tokio::time::Instant::now() + within;
    loop {
        let m = tokio::time::timeout_at(deadline, ws.next())
            .await
            .ok()??
            .ok()?;
        if let Message::Text(t) = m {
            return serde_json::from_str(t.as_str()).ok();
        }
    }
}

/// A TCP forwarder to `target` that the chaos suite cuts (every forwarded connection dropped, new ones closed at
/// once: the database is down) and restores.
pub struct Proxy {
    pub port: u16,
    up: Arc<AtomicBool>,
    generation: Arc<std::sync::atomic::AtomicU64>,
}

impl Proxy {
    pub async fn start(target: String) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind proxy");
        let port = listener.local_addr().expect("addr").port();
        let up = Arc::new(AtomicBool::new(true));
        let generation = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let (u, g) = (up.clone(), generation.clone());
        tokio::spawn(async move {
            loop {
                let Ok((inbound, _)) = listener.accept().await else {
                    return;
                };
                if !u.load(Ordering::SeqCst) {
                    drop(inbound);
                    continue;
                }
                let (target, u, g) = (target.clone(), u.clone(), g.clone());
                tokio::spawn(async move {
                    let born = g.load(Ordering::SeqCst);
                    let Ok(outbound) = tokio::net::TcpStream::connect(&target).await else {
                        return;
                    };
                    let (mut ri, mut wi) = inbound.into_split();
                    let (mut ro, mut wo) = outbound.into_split();
                    let pump = async {
                        tokio::select! {
                            _ = tokio::io::copy(&mut ri, &mut wo) => {}
                            _ = tokio::io::copy(&mut ro, &mut wi) => {}
                        }
                    };
                    let cut = async {
                        while u.load(Ordering::SeqCst) && g.load(Ordering::SeqCst) == born {
                            tokio::time::sleep(Duration::from_millis(20)).await;
                        }
                    };
                    tokio::select! { () = pump => {}, () = cut => {} }
                });
            }
        });
        Self {
            port,
            up,
            generation,
        }
    }

    /// The database goes away: open connections are dropped, new ones closed at once.
    pub fn cut(&self) {
        self.up.store(false, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    /// The database is back.
    pub fn restore(&self) {
        self.up.store(true, Ordering::SeqCst);
    }
}
