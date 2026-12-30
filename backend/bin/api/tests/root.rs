// SPDX-License-Identifier: AGPL-3.0-only
//! P5.16 acceptance: the `towhom-api` process is the API composition root.
//!
//! Expected behaviour (TODO P5.16, docs/self-hosting/deployment.md#api-process-configuration):
//!
//! * with a database configured, the real binary serves the `server-api` router over PostgreSQL as a production
//!   login role (member of `towhom_app` only): `GET /health`, authenticated `GET /v1/me`, snapshot and changes;
//! * the cursor keyring comes from the secret file: the first key signs (a process cursor verifies under it), a
//!   later key still verifies (rotation), an unknown key is `410 cursor_expired`;
//! * quota limits come from the environment (`TOWHOM_QUOTA_USER=3/60` → the 4th call is `429` with `Retry-After`);
//! * the `run_live_listener` task runs: a committed change reaches a `WS /v1/live` subscriber as `changed`;
//! * SIGTERM shuts it down gracefully (exit 0, socket closed) even with a live WebSocket open;
//! * configuration errors exit 2 and a dead database exits 1, never printing the URL or a secret;
//! * (P14.13) with the webhook root key file the process registers endpoints (the challenge goes through the SSRF
//!   guard to the operator-listed network) and its delivery loop posts a signed `box.updated` event without any
//!   request driving it; the webhook variables are parsed strictly and never echo the key.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use api::root::{RootConfig, parse_cursor_keys, parse_limit, parse_sign_in};
use api::webhooks::parse_webhooks;
use auth::session::NewUsers;
use events::cursor::{CursorKey, CursorKeyring};
use futures_util::{SinkExt, StreamExt};
use service::harness::*;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const PASSWORD: &str = "p516-secret-password-canary";
/// The fixture keyring's key (id 1, `[7; 32]`) and a previous key (id 2, `[9; 32]`).
const KEYS: &str = "# cursor keys\n1:0707070707070707070707070707070707070707070707070707070707070707\n\n2:0909090909090909090909090909090909090909090909090909090909090909\n";

fn hex_key(b: u8) -> String {
    format!("{b:02x}").repeat(32)
}

fn temp_dir(tag: &str) -> PathBuf {
    let base = std::env::var_os("TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join(format!("towhom-p516-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .expect("bind")
        .local_addr()
        .expect("addr")
        .port()
}

fn api_command(envs: &[(&str, String)]) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_towhom-api"));
    for k in [
        "DATABASE_URL",
        "DATABASE_URL_FILE",
        "TOWHOM_CURSOR_KEYS_FILE",
        "TOWHOM_DB_MAX_CONNECTIONS",
        "TOWHOM_FOLDER_HISTORY_DAYS",
        "TOWHOM_QUOTA_ORGANIZATION",
        "TOWHOM_QUOTA_USER",
        "TOWHOM_QUOTA_AGENT",
        "TOWHOM_QUOTA_MAILBOX",
        "TOWHOM_INSTANCE_NAME",
        "TOWHOM_OIDC_ISSUER",
        "TOWHOM_OIDC_CLIENT_ID",
        "TOWHOM_OIDC_CLIENT_SECRET_FILE",
        "TOWHOM_OIDC_AUTHORIZATION_ENDPOINT",
        "TOWHOM_OIDC_TOKEN_ENDPOINT",
        "TOWHOM_OIDC_JWKS_URI",
        "TOWHOM_OIDC_REDIRECT_URI",
        "TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED",
        "TOWHOM_OIDC_CA_FILE",
        "TOWHOM_SIGNIN_REDIRECT_URIS",
        "TOWHOM_SIGNIN_DATA_REGION",
        "TOWHOM_SIGNIN_LOCALE",
        "TOWHOM_SIGNIN_ORGANIZATION_NAME",
        "TOWHOM_SIGNIN_NEW_USERS",
        "TOWHOM_VAULT_DATABASE_URL_FILE",
        "TOWHOM_KEK_FILE",
        "TOWHOM_FIELD_ROOTS_FILE",
        "TOWHOM_STREAM_KEYS_FILE",
        "TOWHOM_EGRESS",
        "TOWHOM_EGRESS_PRIVATE_ALLOW",
        "TOWHOM_MAIL_CA_FILE",
        "TOWHOM_TRUSTED_AUTHSERV_IDS",
        "TOWHOM_MAILBOX_OAUTH_CLIENT_REDIRECT_URIS",
        "TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_ID",
        "TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_SECRET_FILE",
        "TOWHOM_MAILBOX_OAUTH_MICROSOFT_ISSUER",
        "TOWHOM_MAILBOX_OAUTH_MICROSOFT_AUTHORIZATION_ENDPOINT",
        "TOWHOM_MAILBOX_OAUTH_MICROSOFT_TOKEN_ENDPOINT",
        "TOWHOM_MAILBOX_OAUTH_MICROSOFT_JWKS_URI",
        "TOWHOM_MAILBOX_OAUTH_MICROSOFT_REDIRECT_URI",
    ] {
        c.env_remove(k);
    }
    for (k, v) in envs {
        c.env(k, v);
    }
    c
}

/// A spawned `towhom-api` that is killed and reaped when it goes out of scope, so a panicking assertion (a timed-out
/// wait, a failed `assert!`) never leaves the API process running (P5.19).
struct ApiChild(Option<Child>);

impl ApiChild {
    fn spawn(c: &mut Command) -> Self {
        Self(Some(c.spawn().expect("spawn towhom-api")))
    }

    /// Kills the process (if still running) and collects its output, disarming the guard.
    fn kill_and_output(mut self) -> std::process::Output {
        let mut child = self.0.take().expect("child");
        let _ = child.kill();
        child.wait_with_output().expect("wait")
    }
}

impl std::ops::Deref for ApiChild {
    type Target = Child;
    fn deref(&self) -> &Child {
        self.0.as_ref().expect("child")
    }
}

impl std::ops::DerefMut for ApiChild {
    fn deref_mut(&mut self) -> &mut Child {
        self.0.as_mut().expect("child")
    }
}

impl Drop for ApiChild {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// P5.19: a panic while an `ApiChild` is alive kills and reaps the process (before, a timed-out listener wait
/// panicked before `child.kill()` and left the API running). A plain long-running process stands in for the API.
#[test]
fn a_panic_kills_and_reaps_the_api_child() {
    let mut sleeper = Command::new("sleep");
    sleeper.arg("300");
    let child = ApiChild::spawn(&mut sleeper);
    let pid = child.id();
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let _child = child;
        panic!("a timed-out wait");
    }));
    assert!(panicked.is_err());
    let alive = Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stderr(Stdio::null())
        .status()
        .expect("kill -0")
        .success();
    assert!(
        !alive,
        "the child {pid} is still running (or an unreaped zombie) after the panic"
    );
}

struct Reply {
    status: u16,
    head: String,
    body: serde_json::Value,
}

fn http(addr: &str, method: &str, path: &str, headers: &[(&str, &str)]) -> Option<Reply> {
    let mut s = TcpStream::connect(addr).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(10))).ok()?;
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
        head: head.to_ascii_lowercase(),
        body: serde_json::from_str(body).unwrap_or(serde_json::Value::Null),
    })
}

fn get(addr: &str, path: &str, user: &str) -> Reply {
    let t = format!("Bearer {}", token(user));
    http(
        addr,
        "GET",
        path,
        &[("Authorization", &t), ("X-Organization-Id", ORG_A)],
    )
    .unwrap_or_else(|| panic!("no answer to {path}"))
}

fn wait_health(addr: &str, child: &mut Child) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        if let Some(status) = child.try_wait().expect("try_wait") {
            panic!("towhom-api exited early: {status}");
        }
        if let Some(r) = http(addr, "GET", "/health", &[])
            && r.status == 200
        {
            assert_eq!(r.body["status"], "ok");
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("towhom-api did not answer /health within 30 s");
}

fn wait_exit(child: &mut Child, within: Duration) -> std::process::ExitStatus {
    let deadline = Instant::now() + within;
    loop {
        if let Some(s) = child.try_wait().expect("try_wait") {
            return s;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("towhom-api did not exit within {within:?}");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

async fn recv(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) -> serde_json::Value {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("frame within 10 s")
            .expect("open")
            .expect("frame");
        if let Message::Text(t) = m {
            return serde_json::from_str(t.as_str()).expect("JSON frame");
        }
    }
}

/// A production-shaped login: NOINHERIT member of towhom_app only, password auth. Returns (role, URL).
async fn login_role(f: &ApiFixture, suffix: &str) -> (String, String) {
    let opts = f.admin_pool().connect_options();
    let database = opts.get_database().expect("database").to_owned();
    let role = format!("{database}_{suffix}");
    f.exec(&format!(
        "CREATE ROLE \"{role}\" LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT PASSWORD '{PASSWORD}' IN ROLE {}",
        storage::APP_ROLE
    ))
    .await;
    let url = format!(
        "postgres://{role}:{PASSWORD}@{}:{}/{database}",
        opts.get_host(),
        opts.get_port()
    );
    (role, url)
}

#[tokio::test(flavor = "multi_thread")]
async fn process_serves_the_router_on_postgres_and_shuts_down_gracefully() {
    let f = ApiFixture::start().await.expect("fixture");
    let (_, url) = login_role(&f, "api_proc").await;
    let dir = temp_dir("ok");
    let url_file = dir.join("database_url");
    let keys_file = dir.join("cursor_keys");
    std::fs::write(&url_file, format!("{url}\n")).expect("write url");
    std::fs::write(&keys_file, KEYS).expect("write keys");

    let addr = format!("127.0.0.1:{}", free_port());
    let mut child = ApiChild::spawn(
        api_command(&[
            ("DATABASE_URL_FILE", url_file.display().to_string()),
            ("TOWHOM_CURSOR_KEYS_FILE", keys_file.display().to_string()),
            ("TOWHOM_QUOTA_USER", "3/60".to_owned()),
            ("TOWHOM_INSTANCE_NAME", "P516 Test".to_owned()),
            ("TOWHOM_DB_MAX_CONNECTIONS", "4".to_owned()),
        ])
        .args(["--fake-provider", "--listen", &addr])
        .stdout(Stdio::null())
        .stderr(Stdio::piped()),
    );
    wait_health(&addr, &mut child);

    // The router, not the stub: capabilities from the configuration, authenticated /v1/me.
    let caps = http(&addr, "GET", "/v1/capabilities", &[]).expect("capabilities");
    assert_eq!(caps.status, 200);
    assert_eq!(caps.body["instance"]["name"], "P516 Test");
    assert_eq!(caps.body["instance"]["official"], false);
    let me = get(&addr, "/v1/me", U_OWNER_A);
    assert_eq!(me.status, 200, "{:?}", me.body);
    assert_eq!(me.body["organization_id"], ORG_A);
    assert_eq!(
        http(&addr, "GET", "/v1/me", &[]).expect("me").status,
        401,
        "no token"
    );

    // Cursor keyring from the secret file.
    let snap = get(&addr, &format!("/v1/accounts/{ACCT_A}/snapshot"), U_OWNER_A);
    assert_eq!(snap.status, 200, "{:?}", snap.body);
    let cursor = snap.body["cursor"].as_str().expect("cursor").to_owned();
    let (org, acct) = (ORG_A.parse().unwrap(), ACCT_A.parse().unwrap());
    assert!(
        keyring().verify(&cursor, org, acct).is_ok(),
        "signed with the first key of the file"
    );
    let previous = CursorKeyring::new(CursorKey::new(2, [9u8; 32])).issue(org, acct, 0);
    let r = get(
        &addr,
        &format!("/v1/accounts/{ACCT_A}/changes?cursor={previous}"),
        U_TEAM_A,
    );
    assert_eq!(r.status, 200, "a previous key still verifies: {:?}", r.body);
    let unknown = CursorKeyring::new(CursorKey::new(3, [5u8; 32])).issue(org, acct, 0);
    let r = get(
        &addr,
        &format!("/v1/accounts/{ACCT_A}/changes?cursor={unknown}"),
        U_TEAM_A,
    );
    assert_eq!(
        (r.status, r.body["error"]["code"].as_str()),
        (410, Some("cursor_expired"))
    );

    // Quota from the environment: 3 per 60 s per user.
    for _ in 0..3 {
        assert_eq!(get(&addr, "/v1/me", U_READER_A).status, 200);
    }
    let limited = get(&addr, "/v1/me", U_READER_A);
    assert_eq!(
        (limited.status, limited.body["error"]["code"].as_str()),
        (429, Some("rate_limited"))
    );
    assert!(
        limited.head.contains("\r\nretry-after: "),
        "{}",
        limited.head
    );

    // The live listener task: a committed change reaches a subscriber.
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
    assert_eq!(recv(&mut ws).await["type"], "subscribed");
    // P21.17: the process says in the database that somebody has the account open.
    let mut watched = false;
    for _ in 0..100 {
        watched = sqlx::query_scalar(
            "SELECT coalesce(bool_or(watched_until > now()), false) FROM change_feed_heads
              WHERE mailbox_account_id = $1::uuid",
        )
        .bind(ACCT_A)
        .fetch_one(f.admin_pool())
        .await
        .expect("mark");
        if watched {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(watched, "the subscription is announced");
    // LISTEN is registered at start; retry the append until a frame arrives (bounded).
    let mut changed = None;
    for _ in 0..10 {
        f.append_change(ORG_A, ACCT_A, MSG_A[0]).await;
        if let Ok(frame) = tokio::time::timeout(Duration::from_secs(2), recv(&mut ws)).await {
            changed = Some(frame);
            break;
        }
    }
    let frame = changed.expect("a `changed` frame from the live listener");
    assert_eq!(
        (frame["type"].as_str(), frame["account_id"].as_str()),
        (Some("changed"), Some(ACCT_A))
    );

    // Graceful shutdown with the WebSocket still open.
    let started = Instant::now();
    let status = Command::new("kill")
        .args(["-TERM", &child.id().to_string()])
        .status()
        .expect("kill");
    assert!(status.success());
    let exit = wait_exit(&mut child, Duration::from_secs(20));
    assert_eq!(exit.code(), Some(0), "graceful exit");
    assert!(started.elapsed() < Duration::from_secs(15));
    assert!(
        TcpStream::connect(&addr).is_err(),
        "socket closed after shutdown"
    );
    let mut stderr = String::new();
    child
        .stderr
        .take()
        .expect("stderr")
        .read_to_string(&mut stderr)
        .expect("stderr");
    assert!(stderr.contains("stopped"), "{stderr}");
    assert!(
        !stderr.contains(PASSWORD) && !stderr.contains("postgres://"),
        "{stderr}"
    );
    drop(ws);
    let _ = std::fs::remove_dir_all(&dir);
}

/// P5 review r1: the live listener's `LISTEN` connection is not taken from the request pool. With the documented
/// minimum `TOWHOM_DB_MAX_CONNECTIONS=1`, an authenticated request is still served while the listener is running
/// (before the fix the listener held the only pool connection and `GET /v1/me` waited 10 s, then failed with 500).
#[tokio::test(flavor = "multi_thread")]
async fn a_one_connection_pool_still_serves_requests_while_the_live_listener_runs() {
    let f = ApiFixture::start().await.expect("fixture");
    let (role, url) = login_role(&f, "api_one").await;
    let dir = temp_dir("one");
    let keys_file = dir.join("cursor_keys");
    std::fs::write(&keys_file, KEYS).expect("write keys");

    let addr = format!("127.0.0.1:{}", free_port());
    let mut child = ApiChild::spawn(
        api_command(&[
            ("DATABASE_URL", url),
            ("TOWHOM_CURSOR_KEYS_FILE", keys_file.display().to_string()),
            ("TOWHOM_DB_MAX_CONNECTIONS", "1".to_owned()),
        ])
        .args(["--fake-provider", "--listen", &addr])
        .stdout(Stdio::null())
        .stderr(Stdio::null()),
    );
    wait_health(&addr, &mut child);

    // Wait until the listener's `LISTEN` session of this login role is up (bounded).
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let listening: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE usename = $1 AND query ILIKE 'LISTEN%'",
        )
        .bind(&role)
        .fetch_one(f.admin_pool())
        .await
        .expect("pg_stat_activity");
        if listening > 0 {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the live listener did not LISTEN within 15 s"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let started = Instant::now();
    let me = tokio::task::spawn_blocking({
        let addr = addr.clone();
        move || {
            http(
                &addr,
                "GET",
                "/v1/me",
                &[
                    ("Authorization", &format!("Bearer {}", token(U_OWNER_A))),
                    ("X-Organization-Id", ORG_A),
                ],
            )
        }
    })
    .await
    .expect("join");
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&dir);
    let me = me.expect("an answer to GET /v1/me with a one-connection pool");
    assert_eq!(me.status, 200, "{:?}", me.body);
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "served without waiting for the pool: {:?}",
        started.elapsed()
    );
}

/// The sign-in configuration of the process tests: an identity provider at `idp.towhom.test` (never contacted by
/// `authorize`, which only builds the provider's URL) and the web client's redirect URI.
fn sign_in_env(secret_file: &std::path::Path) -> Vec<(&'static str, String)> {
    vec![
        ("TOWHOM_OIDC_ISSUER", "https://idp.towhom.test".to_owned()),
        ("TOWHOM_OIDC_CLIENT_ID", "towhom-backend".to_owned()),
        (
            "TOWHOM_OIDC_CLIENT_SECRET_FILE",
            secret_file.display().to_string(),
        ),
        (
            "TOWHOM_OIDC_AUTHORIZATION_ENDPOINT",
            "https://idp.towhom.test/authorize".to_owned(),
        ),
        (
            "TOWHOM_OIDC_TOKEN_ENDPOINT",
            "https://idp.towhom.test/token".to_owned(),
        ),
        (
            "TOWHOM_OIDC_JWKS_URI",
            "https://idp.towhom.test/jwks".to_owned(),
        ),
        (
            "TOWHOM_OIDC_REDIRECT_URI",
            "https://api.towhom.test/v1/auth/callback".to_owned(),
        ),
        ("TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED", "true".to_owned()),
        (
            "TOWHOM_SIGNIN_REDIRECT_URIS",
            "https://app.towhom.test/auth/callback, towhom://auth/callback".to_owned(),
        ),
        ("TOWHOM_SIGNIN_DATA_REGION", "eu".to_owned()),
    ]
}

const OIDC_SECRET: &str = "p6-oidc-client-secret-canary";

/// P6 review r1: the shipped binary enables product sign-in from its environment. Before, `run` built the service
/// without `with_sign_in`, so `GET /v1/auth/authorize` always answered `503 provider_unavailable`.
#[tokio::test(flavor = "multi_thread")]
async fn the_process_enables_product_sign_in_from_its_environment() {
    let f = ApiFixture::start().await.expect("fixture");
    let (_, url) = login_role(&f, "api_signin").await;
    let dir = temp_dir("signin");
    let keys_file = dir.join("cursor_keys");
    let secret_file = dir.join("oidc_secret");
    std::fs::write(&keys_file, KEYS).expect("write keys");
    std::fs::write(&secret_file, format!("{OIDC_SECRET}\n")).expect("write secret");

    let addr = format!("127.0.0.1:{}", free_port());
    let mut envs = vec![
        ("DATABASE_URL", url),
        ("TOWHOM_CURSOR_KEYS_FILE", keys_file.display().to_string()),
    ];
    envs.extend(sign_in_env(&secret_file));
    let mut child = ApiChild::spawn(
        api_command(&envs)
            .args(["--fake-provider", "--listen", &addr])
            .stdout(Stdio::null())
            .stderr(Stdio::piped()),
    );
    wait_health(&addr, &mut child);

    let challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    let path = format!(
        "/v1/auth/authorize?response_type=code&redirect_uri=https%3A%2F%2Fapp.towhom.test%2Fauth%2Fcallback\
         &code_challenge={challenge}&code_challenge_method=S256&state=client-state-1&device_id=dev-1&platform=web"
    );
    let r = http(&addr, "GET", &path, &[]).expect("authorize");
    let bad = http(
        &addr,
        "GET",
        &path.replace("app.towhom.test", "evil.test"),
        &[],
    )
    .expect("authorize");
    let _ = child.kill();
    let _ = child.wait();
    let mut stderr = String::new();
    child
        .stderr
        .take()
        .expect("stderr")
        .read_to_string(&mut stderr)
        .expect("stderr");
    let _ = std::fs::remove_dir_all(&dir);

    assert_eq!(r.status, 302, "sign-in is enabled: {:?}", r.body);
    assert!(
        r.head
            .contains("\r\nlocation: https://idp.towhom.test/authorize?"),
        "{}",
        r.head
    );
    assert!(r.head.contains("client_id=towhom-backend"), "{}", r.head);
    assert!(
        r.head
            .contains("redirect_uri=https%3a%2f%2fapi.towhom.test%2fv1%2fauth%2fcallback"),
        "{}",
        r.head
    );
    assert_eq!(
        (bad.status, bad.body["error"]["code"].as_str()),
        (400, Some("bad_request")),
        "an unregistered client redirect URI is refused"
    );
    assert!(!stderr.contains(OIDC_SECRET), "{stderr}");
}

/// P5 review r1: the API speaks TLS to PostgreSQL. With `sslmode=require`, after the server accepts the
/// `SSLRequest` ('S'), the next bytes the API sends are a TLS handshake record (0x16), not an abort because SQLx was
/// built without a TLS backend. A fake server stands in for PostgreSQL; no database is needed.
#[test]
fn the_api_negotiates_tls_with_postgres_when_the_url_requires_it() {
    let dir = temp_dir("tls");
    let keys = dir.join("keys");
    std::fs::write(&keys, KEYS).expect("keys");
    let server = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let pg = server.local_addr().expect("addr");
    let addr = format!("127.0.0.1:{}", free_port());
    let child = ApiChild::spawn(
        api_command(&[
            (
                "DATABASE_URL",
                format!(
                    "postgres://u:{PASSWORD}@127.0.0.1:{}/db?sslmode=require",
                    pg.port()
                ),
            ),
            ("TOWHOM_CURSOR_KEYS_FILE", keys.display().to_string()),
        ])
        .args(["--fake-provider", "--listen", &addr])
        .stdout(Stdio::null())
        .stderr(Stdio::piped()),
    );

    server.set_nonblocking(true).expect("nonblocking");
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut conn = loop {
        match server.accept() {
            Ok((c, _)) => break c,
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Err(e) => {
                panic!("towhom-api never connected to the database address: {e}");
            }
        }
    };
    conn.set_nonblocking(false).expect("blocking");
    conn.set_read_timeout(Some(Duration::from_secs(10)))
        .expect("timeout");
    // SSLRequest: length 8, code 80877103.
    let mut req = [0u8; 8];
    conn.read_exact(&mut req).expect("SSLRequest");
    assert_eq!(
        req,
        [0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f],
        "an SSLRequest first"
    );
    conn.write_all(b"S").expect("accept TLS");
    let mut first = [0u8; 1];
    let got = conn.read(&mut first);
    let out = child.kill_and_output();
    let _ = std::fs::remove_dir_all(&dir);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(!stderr.contains(PASSWORD), "{stderr}");
    assert_eq!(
        got.ok().map(|n| (n, first[0])),
        Some((1, 0x16)),
        "a TLS ClientHello after the server accepted TLS; stderr: {stderr}"
    );
}

/// One request with a JSON body (`POST`), authenticated as `user` of organization A.
fn send_json(addr: &str, method: &str, path: &str, user: &str, body: &str) -> Reply {
    let mut s = TcpStream::connect(addr).expect("connect");
    s.set_read_timeout(Some(Duration::from_secs(20))).ok();
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAuthorization: Bearer {}\r\n\
         X-Organization-Id: {ORG_A}\r\nIdempotency-Key: key-{}\r\nContent-Type: application/json\r\n\
         Content-Length: {}\r\n\r\n{body}",
        token(user),
        body.len(),
        body.len()
    );
    s.write_all(req.as_bytes()).expect("write");
    let mut out = String::new();
    s.read_to_string(&mut out).expect("read");
    let (head, body) = out.split_once("\r\n\r\n").expect("response");
    Reply {
        status: head
            .split(' ')
            .nth(1)
            .and_then(|c| c.parse().ok())
            .expect("status"),
        head: head.to_ascii_lowercase(),
        body: serde_json::from_str(body).unwrap_or(serde_json::Value::Null),
    }
}

/// What the local webhook receiver got: `(lowercased head, body)` of every non-challenge POST.
type Got = std::sync::Arc<std::sync::Mutex<Vec<(String, String)>>>;

/// A local HTTP receiver: echoes the validation challenge, records every other POST, answers `200`.
async fn webhook_receiver() -> (String, Got) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("addr"));
    let got: Got = Default::default();
    let seen = got.clone();
    tokio::spawn(async move {
        while let Ok((mut c, _)) = listener.accept().await {
            let seen = seen.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let (head, body) = loop {
                    let Ok(n) = c.read(&mut chunk).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    if let Some((head, body)) = text.split_once("\r\n\r\n") {
                        let head = head.to_ascii_lowercase();
                        let len: usize = head
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:"))
                            .and_then(|v| v.trim().parse().ok())
                            .unwrap_or(0);
                        if body.len() >= len {
                            break (head, body.to_owned());
                        }
                    }
                };
                let v: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
                let answer = if v["type"] == "webhook.challenge" {
                    serde_json::json!({ "challenge": v["challenge"] }).to_string()
                } else {
                    seen.lock().expect("lock").push((head, body));
                    String::new()
                };
                let _ = c
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                            answer.len()
                        )
                        .as_bytes(),
                    )
                    .await;
            });
        }
    });
    (base, got)
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// The mailbox configuration of `--real-providers` for a process whose vault login is `vault_url`.
fn mail_env(dir: &std::path::Path, vault_url: &str) -> Vec<(&'static str, String)> {
    let file = |name: &str, text: &str| {
        let p = dir.join(name);
        std::fs::write(&p, text).expect("write");
        p.display().to_string()
    };
    vec![
        (
            "TOWHOM_VAULT_DATABASE_URL_FILE",
            file("vault_url", vault_url),
        ),
        (
            "TOWHOM_KEK_FILE",
            file("kek", &format!("v1 = {}\n", hex(VAULT_ROOT))),
        ),
        (
            "TOWHOM_FIELD_ROOTS_FILE",
            file("roots", &format!("v1 = {}\n", hex(FIELD_ROOT))),
        ),
        (
            "TOWHOM_STREAM_KEYS_FILE",
            file("stream_keys", &format!("1:{}\n", hex_key(0x5a))),
        ),
        ("TOWHOM_TRUSTED_AUTHSERV_IDS", "mx.provider.test".to_owned()),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_ID",
            "towhom-mail".to_owned(),
        ),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_ISSUER",
            "https://login.microsoftonline.test/{tenantid}/v2.0".to_owned(),
        ),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_AUTHORIZATION_ENDPOINT",
            "https://login.microsoftonline.test/authorize".to_owned(),
        ),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_TOKEN_ENDPOINT",
            "https://login.microsoftonline.test/token".to_owned(),
        ),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_JWKS_URI",
            "https://login.microsoftonline.test/keys".to_owned(),
        ),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_REDIRECT_URI",
            "https://api.towhom.test/v1/accounts/oauth/callback".to_owned(),
        ),
        (
            "TOWHOM_MAILBOX_OAUTH_CLIENT_REDIRECT_URIS",
            "https://app.towhom.test/accounts/callback".to_owned(),
        ),
    ]
}

/// P8.24 (API ports over the adapters; first wired in P8 review r1): the shipped API enables the mailbox services.
/// Before, `run` built the service with product sign-in only, so drafts, streams, search, remote content and mailbox
/// OAuth answered `503` before reaching a provider. With `--real-providers` and the mailbox configuration they are
/// wired: an unknown draft is `404`, a stream grant is issued, a search without a provider term answers from the
/// synced metadata, an out-of-range remote image is `404`, and mailbox OAuth refuses a preset that does not sign in
/// with OAuth (`400`) instead of `503`.
#[tokio::test(flavor = "multi_thread")]
async fn the_real_provider_process_enables_the_mailbox_services() {
    let f = ApiFixture::start().await.expect("fixture");
    let (_, url) = login_role(&f, "api_mail").await;
    let opts = f.admin_pool().connect_options();
    let database = opts.get_database().expect("database").to_owned();
    let vault_role = format!("{database}_api_vault");
    f.exec(&format!(
        "CREATE ROLE \"{vault_role}\" LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT PASSWORD '{PASSWORD}' IN ROLE {}",
        storage::VAULT_ROLE
    ))
    .await;
    let vault_url = format!(
        "postgres://{vault_role}:{PASSWORD}@{}:{}/{database}",
        opts.get_host(),
        opts.get_port()
    );
    let dir = temp_dir("mail");
    let keys_file = dir.join("cursor_keys");
    std::fs::write(&keys_file, KEYS).expect("write keys");
    let mut envs = vec![
        ("DATABASE_URL", url.clone()),
        ("TOWHOM_CURSOR_KEYS_FILE", keys_file.display().to_string()),
    ];
    envs.extend(mail_env(&dir, &vault_url));
    // P14.13: webhook delivery; the receiver below sits on loopback, the network this self-hosted operator lists.
    let root_file = dir.join("webhook_root");
    std::fs::write(&root_file, format!("{}\n", hex_key(0x3c))).expect("write root");
    envs.extend([
        (
            "TOWHOM_WEBHOOK_ROOT_KEY_FILE",
            root_file.display().to_string(),
        ),
        ("TOWHOM_WEBHOOK_PRIVATE_NETWORKS", "127.0.0.0/8".to_owned()),
        ("TOWHOM_WEBHOOK_ALLOW_HTTP", "true".to_owned()),
    ]);
    let (hook_base, hook_got) = webhook_receiver().await;

    // The provider mode and the mailbox configuration go together.
    for (mode, extra) in [("--fake-provider", true), ("--real-providers", false)] {
        let e: Vec<_> = if extra {
            envs.clone()
        } else {
            envs[..2].to_vec()
        };
        let out = api_command(&e)
            .args([mode, "--listen", &format!("127.0.0.1:{}", free_port())])
            .output()
            .expect("run");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(2), "{mode}: {stderr}");
        assert!(
            stderr.contains("TOWHOM_VAULT_DATABASE_URL_FILE"),
            "{stderr}"
        );
        assert!(!stderr.contains(PASSWORD), "{stderr}");
    }

    let addr = format!("127.0.0.1:{}", free_port());
    let mut child = ApiChild::spawn(
        api_command(&envs)
            .args(["--real-providers", "--listen", &addr])
            .stdout(Stdio::null())
            .stderr(Stdio::piped()),
    );
    wait_health(&addr, &mut child);
    let health = http(&addr, "GET", "/health", &[]).expect("health");
    // P21.11 (ADR-0030): everything this process can be configured with today offers neither sorting nor AI. The mail
    // configuration brings the field keys, so it offers folders (P25.03).
    let caps = http(&addr, "GET", "/v1/capabilities", &[]).expect("capabilities");
    assert_eq!(caps.body["features"], serde_json::json!(["user_folders"]));
    let draft = get(
        &addr,
        "/v1/drafts/01900000-0000-7000-8000-0000000d0001",
        U_OWNER_A,
    );
    let grant = get(
        &addr,
        &format!(
            "/v1/accounts/{ACCT_A}/messages/{}/stream-grant?target=body",
            MSG_A[0]
        ),
        U_OWNER_A,
    );
    let search = send_json(
        &addr,
        "POST",
        "/v1/search",
        U_OWNER_A,
        &format!(r#"{{"account_ids":["{ACCT_A}"],"unread":true}}"#),
    );
    // Remote content (P8.24): an image index past the message's limit is refused after the remote configuration
    // is read and before the provider is touched, so a wired proxy answers `404` and an unwired one `503`.
    let image = get(
        &addr,
        &format!(
            "/v1/accounts/{ACCT_A}/messages/{}/remote-images/100000",
            MSG_A[0]
        ),
        U_OWNER_A,
    );
    let oauth = send_json(
        &addr,
        "POST",
        &format!("/v1/accounts/{ACCT_A}/oauth/authorize"),
        U_OWNER_A,
        r#"{"redirect_uri":"https://app.towhom.test/accounts/callback","state":"s1"}"#,
    );
    // P14.13: register an endpoint (challenge through the guard), change a smart box, and let the process's own
    // delivery loop post the event.
    let webhook = send_json(
        &addr,
        "POST",
        "/v1/webhooks",
        U_OWNER_A,
        &format!(r#"{{"url":"{hook_base}/hook","event_types":["box.updated"]}}"#),
    );
    let definition = serde_json::json!({
        "name": "Invoices",
        "version": 1,
        "semantic": [{"label": "a customer asks for payment or sends an invoice", "min_score": 0.8}],
        "action": "view_only"
    })
    .to_string();
    let smart_box = send_json(
        &addr,
        "POST",
        "/v1/smart-boxes",
        U_OWNER_A,
        &serde_json::json!({ "definition": definition }).to_string(),
    );
    let deadline = Instant::now() + Duration::from_secs(20);
    while hook_got.lock().expect("lock").is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let delivered = hook_got.lock().expect("lock").clone();
    let _ = child.kill();
    let _ = child.wait();
    let mut stderr = String::new();
    child
        .stderr
        .take()
        .expect("stderr")
        .read_to_string(&mut stderr)
        .expect("stderr");
    let _ = std::fs::remove_dir_all(&dir);

    assert_eq!(health.body["provider"], "real");
    assert_eq!(
        (draft.status, draft.body["error"]["code"].as_str()),
        (404, Some("not_found")),
        "drafts are configured: {:?}",
        draft.body
    );
    assert_eq!(
        grant.status, 200,
        "streams are configured: {:?}",
        grant.body
    );
    assert!(grant.body["grant"].as_str().is_some_and(|g| !g.is_empty()));
    assert_eq!(
        search.status, 200,
        "search is configured: {:?}",
        search.body
    );
    assert_eq!(
        (image.status, image.body["error"]["code"].as_str()),
        (404, Some("not_found")),
        "remote content is configured: {:?}",
        image.body
    );
    assert_eq!(
        oauth.status, 400,
        "mailbox OAuth is configured: {:?}",
        oauth.body
    );
    assert_eq!(
        webhook.status, 200,
        "webhooks are configured: {:?}",
        webhook.body
    );
    assert!(
        smart_box.status == 201 || smart_box.status == 200,
        "{:?}",
        smart_box.body
    );
    assert_eq!(delivered.len(), 1, "the delivery loop posted the event");
    let (head, body) = &delivered[0];
    let event: serde_json::Value = serde_json::from_str(body).expect("event json");
    assert_eq!(event["type"], "box.updated");
    assert_eq!(event["data"]["box_id"], smart_box.body["id"]);
    assert!(head.contains("towhom-signature: t="), "{head}");
    assert!(!stderr.contains(&hex_key(0x3c)), "{stderr}");
    assert!(
        !stderr.contains(PASSWORD) && !stderr.contains("postgres://"),
        "{stderr}"
    );
}

/// Environment, expected exit code, text stderr must contain.
type Case = (Vec<(&'static str, String)>, i32, &'static str);

#[test]
fn configuration_errors_exit_2_and_a_dead_database_exits_1_without_secrets() {
    let dir = temp_dir("cfg");
    let keys = dir.join("keys");
    std::fs::write(&keys, KEYS).expect("keys");
    let oidc_secret = dir.join("oidc_secret");
    std::fs::write(&oidc_secret, OIDC_SECRET).expect("oidc secret");
    let dead = format!("postgres://u:{PASSWORD}@127.0.0.1:1/db");
    let cases: Vec<Case> = vec![
        // No cursor keys.
        (
            vec![("DATABASE_URL", dead.clone())],
            2,
            "TOWHOM_CURSOR_KEYS_FILE",
        ),
        // Both URL forms.
        (
            vec![
                ("DATABASE_URL", dead.clone()),
                ("DATABASE_URL_FILE", "/nonexistent".into()),
                ("TOWHOM_CURSOR_KEYS_FILE", keys.display().to_string()),
            ],
            2,
            "not both",
        ),
        // Unreadable secret file.
        (
            vec![
                (
                    "DATABASE_URL_FILE",
                    dir.join("missing").display().to_string(),
                ),
                ("TOWHOM_CURSOR_KEYS_FILE", keys.display().to_string()),
            ],
            2,
            "DATABASE_URL_FILE",
        ),
        // Bad quota.
        (
            vec![
                ("DATABASE_URL", dead.clone()),
                ("TOWHOM_CURSOR_KEYS_FILE", keys.display().to_string()),
                ("TOWHOM_QUOTA_ORGANIZATION", "lots".into()),
            ],
            2,
            "TOWHOM_QUOTA_ORGANIZATION",
        ),
        // Registration is neither open nor closed (P23.04): never a guess.
        (
            [
                ("DATABASE_URL", dead.clone()),
                ("TOWHOM_CURSOR_KEYS_FILE", keys.display().to_string()),
                ("TOWHOM_SIGNIN_NEW_USERS", "close".into()),
            ]
            .into_iter()
            .chain(sign_in_env(&oidc_secret))
            .collect(),
            2,
            "TOWHOM_SIGNIN_NEW_USERS",
        ),
        // Unreachable database.
        (
            vec![
                ("DATABASE_URL", dead.clone()),
                ("TOWHOM_CURSOR_KEYS_FILE", keys.display().to_string()),
            ],
            1,
            "cannot connect to the database",
        ),
    ];
    for (envs, code, says) in cases {
        let addr = format!("127.0.0.1:{}", free_port());
        let out = api_command(&envs)
            .args(["--fake-provider", "--listen", &addr])
            .output()
            .expect("run");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(code), "{envs:?}: {stderr}");
        assert!(stderr.contains(says), "{envs:?}: {stderr}");
        assert!(!stderr.contains(PASSWORD), "{stderr}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn configuration_parsing() {
    let env = |pairs: &'static [(&'static str, &'static str)]| {
        move |k: &str| {
            pairs
                .iter()
                .find(|(n, _)| *n == k)
                .map(|(_, v)| v.to_string())
        }
    };
    // No database → no composition root (the health-only stub runs instead).
    assert!(RootConfig::from_env(env(&[])).expect("ok").is_none());
    // Empty values (an `.env` with optional variables left blank) count as unset.
    assert!(
        RootConfig::from_env(env(&[("DATABASE_URL", ""), ("TOWHOM_QUOTA_USER", " ")]))
            .expect("ok")
            .is_none()
    );
    // A non-postgres URL is refused.
    assert!(RootConfig::from_env(env(&[("DATABASE_URL", "mysql://x")])).is_err());

    let keys = parse_cursor_keys(KEYS).expect("keys");
    assert_eq!(keys.iter().map(|k| k.0).collect::<Vec<_>>(), vec![1, 2]);
    assert_eq!(keys[0].1, [7u8; 32]);
    for bad in [
        "",
        "# only a comment\n",
        "1:abcd\n",
        &format!("x:{}\n", hex_key(1)),
        &format!("256:{}\n", hex_key(1)),
        &format!("1:{}\n", "zz".repeat(32)),
        &format!("1:{}\n", hex_key(0)),
        &format!("1:{}\n1:{}\n", hex_key(1), hex_key(2)),
    ] {
        assert!(parse_cursor_keys(bad).is_err(), "{bad:?}");
    }
    // A key error never echoes the key material.
    let err = parse_cursor_keys(&format!("1:{}zz\n", hex_key(0xab))).unwrap_err();
    assert!(!err.contains("abab"), "{err}");

    // P25.04: the history of folder operations, 90 days when nothing is set.
    let dir = temp_dir("folder-history");
    let keys_file = dir.join("cursor_keys");
    std::fs::write(&keys_file, KEYS).expect("write keys");
    let keys_file = keys_file.display().to_string();
    for (value, want) in [
        ("", Some(90)),
        ("1", Some(1)),
        (" 3650 ", Some(3650)),
        ("0", None),
        ("3651", None),
        ("-1", None),
        ("90 days", None),
    ] {
        let got = RootConfig::from_env(|k: &str| {
            match k {
                "DATABASE_URL" => Some("postgres://x"),
                "TOWHOM_CURSOR_KEYS_FILE" => Some(keys_file.as_str()),
                "TOWHOM_FOLDER_HISTORY_DAYS" => Some(value),
                _ => None,
            }
            .map(str::to_owned)
        });
        match want {
            Some(days) => assert_eq!(
                got.expect(value).expect("configured").folder_history_days,
                days
            ),
            None => assert!(
                got.err()
                    .is_some_and(|e| e.contains("TOWHOM_FOLDER_HISTORY_DAYS")),
                "{value:?}"
            ),
        }
    }

    // Product sign-in (P6 review r1): unset → none; set → the whole configuration; partial → an error that names
    // the variable, never a value.
    let dir = temp_dir("signin-parse");
    let secret_file = dir.join("oidc_secret");
    std::fs::write(&secret_file, format!(" {OIDC_SECRET} \n")).expect("write secret");
    let full: Vec<(&str, String)> = sign_in_env(&secret_file);
    let from = |pairs: Vec<(&'static str, String)>| {
        move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone())
    };
    assert!(parse_sign_in(from(vec![])).expect("ok").is_none());
    let settings = parse_sign_in(from(full.clone()))
        .expect("ok")
        .expect("configured");
    assert_eq!(
        settings.config.client_redirect_uris.0,
        vec![
            "https://app.towhom.test/auth/callback".to_owned(),
            "towhom://auth/callback".to_owned()
        ]
    );
    assert_eq!(settings.config.defaults.data_region, "eu");
    assert_eq!(settings.config.defaults.locale, "en");
    // P23.04: unset = open, today's behaviour; only the two words are values.
    assert_eq!(settings.config.new_users, NewUsers::Open);
    for (v, want) in [
        ("open", Some(NewUsers::Open)),
        (" closed ", Some(NewUsers::Closed)),
        ("", None),
        ("Closed", None),
        ("false", None),
    ] {
        let mut with = full.clone();
        with.push(("TOWHOM_SIGNIN_NEW_USERS", v.to_owned()));
        let got = parse_sign_in(from(with)).map(|s| s.expect("configured").config.new_users);
        match want {
            Some(want) => assert_eq!(got.expect(v), want),
            None => assert!(
                got.unwrap_err().contains("TOWHOM_SIGNIN_NEW_USERS"),
                "{v:?}"
            ),
        }
    }
    let err =
        parse_sign_in(from(vec![("TOWHOM_SIGNIN_NEW_USERS", "closed".to_owned())])).unwrap_err();
    assert!(err.contains("TOWHOM_OIDC_ISSUER"), "{err}");
    assert!(!format!("{settings:?}").contains(OIDC_SECRET));
    let err = parse_sign_in(from(vec![(
        "TOWHOM_OIDC_CLIENT_ID",
        "towhom-backend".to_owned(),
    )]))
    .unwrap_err();
    assert!(err.contains("TOWHOM_OIDC_ISSUER"), "{err}");
    for drop in [
        "TOWHOM_OIDC_CLIENT_ID",
        "TOWHOM_OIDC_AUTHORIZATION_ENDPOINT",
        "TOWHOM_OIDC_TOKEN_ENDPOINT",
        "TOWHOM_OIDC_JWKS_URI",
        "TOWHOM_OIDC_REDIRECT_URI",
        "TOWHOM_SIGNIN_REDIRECT_URIS",
        "TOWHOM_SIGNIN_DATA_REGION",
    ] {
        let partial: Vec<_> = full.iter().filter(|(k, _)| *k != drop).cloned().collect();
        let err = parse_sign_in(from(partial)).unwrap_err();
        assert!(err.contains(drop), "{drop}: {err}");
    }
    for (k, v) in [
        ("TOWHOM_OIDC_TOKEN_ENDPOINT", "http://idp.towhom.test/token"),
        ("TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED", "yes"),
        (
            "TOWHOM_SIGNIN_REDIRECT_URIS",
            "https://app.towhom.test/cb#frag",
        ),
    ] {
        let mut bad = full.clone();
        bad.retain(|(n, _)| *n != k);
        bad.push((k, v.to_owned()));
        assert!(parse_sign_in(from(bad)).is_err(), "{k}={v}");
    }
    let _ = std::fs::remove_dir_all(&dir);

    let l = parse_limit("600/60", "Q").expect("limit");
    assert_eq!((l.requests, l.window_ms), (600, 60_000));
    assert_eq!(parse_limit(" 0 / 1 ", "Q").expect("zero").requests, 0);
    for bad in ["", "600", "600/0", "-1/60", "600/x", "1/86401"] {
        assert!(parse_limit(bad, "Q").is_err(), "{bad:?}");
    }
}

/// P14.13: the webhook variables. Unset → none; the companions need the root key; the root key needs the mailbox
/// services; the `http` and private-network opt-ins are self-hosted only; errors name the variable, never the key.
#[test]
fn webhook_configuration_parsing() {
    let dir = temp_dir("webhook-parse");
    let root = dir.join("root");
    let key = hex_key(0x4d);
    std::fs::write(&root, format!("# webhook root\n{key}\n")).expect("write");
    let bad = dir.join("bad");
    std::fs::write(&bad, format!("{key}\n{key}\n")).expect("write");
    let from = |pairs: Vec<(&'static str, String)>| {
        move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone())
    };
    let root_var = ("TOWHOM_WEBHOOK_ROOT_KEY_FILE", root.display().to_string());

    assert!(parse_webhooks(from(vec![]), true).expect("ok").is_none());
    let w = parse_webhooks(from(vec![root_var.clone()]), true)
        .expect("ok")
        .expect("configured");
    assert!(!w.allow_http);
    assert!(w.policy.private_allow().is_empty());
    assert!(!format!("{w:?}").contains(&key));
    let w = parse_webhooks(
        from(vec![
            root_var.clone(),
            (
                "TOWHOM_WEBHOOK_PRIVATE_NETWORKS",
                "10.0.0.0/8, 192.168.0.0/16".to_owned(),
            ),
            ("TOWHOM_WEBHOOK_ALLOW_HTTP", "true".to_owned()),
        ]),
        true,
    )
    .expect("ok")
    .expect("configured");
    assert!(w.allow_http);
    assert_eq!(w.policy.private_allow().len(), 2);

    // Environment, mailbox services configured, the variable the error names.
    type Refusal = (Vec<(&'static str, String)>, bool, &'static str);
    let cases: Vec<Refusal> = vec![
        (
            vec![("TOWHOM_WEBHOOK_ALLOW_HTTP", "true".to_owned())],
            true,
            "TOWHOM_WEBHOOK_ROOT_KEY_FILE",
        ),
        (
            vec![root_var.clone()],
            false,
            "TOWHOM_VAULT_DATABASE_URL_FILE",
        ),
        (
            vec![("TOWHOM_WEBHOOK_ROOT_KEY_FILE", bad.display().to_string())],
            true,
            "TOWHOM_WEBHOOK_ROOT_KEY_FILE",
        ),
        (
            vec![(
                "TOWHOM_WEBHOOK_ROOT_KEY_FILE",
                dir.join("missing").display().to_string(),
            )],
            true,
            "TOWHOM_WEBHOOK_ROOT_KEY_FILE",
        ),
        (
            vec![
                root_var.clone(),
                ("TOWHOM_WEBHOOK_ALLOW_HTTP", "yes".to_owned()),
            ],
            true,
            "TOWHOM_WEBHOOK_ALLOW_HTTP",
        ),
        (
            vec![
                root_var.clone(),
                ("TOWHOM_WEBHOOK_PRIVATE_NETWORKS", "not-a-cidr".to_owned()),
            ],
            true,
            "TOWHOM_WEBHOOK_PRIVATE_NETWORKS",
        ),
        (
            vec![
                root_var.clone(),
                ("TOWHOM_BILLING", "official_cloud".to_owned()),
                ("TOWHOM_WEBHOOK_ALLOW_HTTP", "true".to_owned()),
            ],
            true,
            "TOWHOM_WEBHOOK_ALLOW_HTTP",
        ),
        (
            vec![
                root_var.clone(),
                ("TOWHOM_BILLING", "official_cloud".to_owned()),
                ("TOWHOM_WEBHOOK_PRIVATE_NETWORKS", "10.0.0.0/8".to_owned()),
            ],
            true,
            "TOWHOM_WEBHOOK_PRIVATE_NETWORKS",
        ),
    ];
    for (env, has_mail, names) in cases {
        let err = parse_webhooks(from(env.clone()), has_mail).expect_err("refused");
        assert!(err.contains(names), "{env:?}: {err}");
        assert!(!err.contains(&key), "{err}");
    }
    // The official cloud with the root key alone: public https endpoints only.
    let w = parse_webhooks(
        from(vec![
            root_var,
            ("TOWHOM_BILLING", "official_cloud".to_owned()),
        ]),
        true,
    )
    .expect("ok")
    .expect("configured");
    assert!(!w.allow_http);
    assert_eq!(w.policy.deployment(), egress::Deployment::OfficialCloud);
    let _ = std::fs::remove_dir_all(&dir);
}
