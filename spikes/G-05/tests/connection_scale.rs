// SPDX-License-Identifier: AGPL-3.0-only
//! P2.03 acceptance (connection scale, blueprint §16.2 `memory = connections × measured bytes`): holds N idle
//! long-lived connections against Stalwart — IMAP IDLE over implicit TLS, IMAP IDLE over plain TCP (to show
//! what TLS costs) and JMAP EventSource over HTTPS — each in its own Tokio task with an 8 KiB read buffer, the
//! shape an async engine would use, and measures the memory each idle connection adds:
//! - client: live heap bytes from a counting global allocator, i.e. task + socket wrapper + TLS state + buffers
//!   (exact and independent of allocator reuse, unlike RSS); the client kernel socket is not included;
//! - server: the Stalwart container's cgroup v2 `memory.stat` (anon + kernel socket + kernel).
//!
//! Every connection must reach its idle state and still be open at measurement time; numbers are printed as
//! `G05_SCALE …` lines and recorded in docs/benchmarks/g05-provider-engine.md. No target is asserted: §16.2 asks
//! for the measured value. TLS certificate checks are off — Stalwart's self-signed loopback certificate,
//! spike only. Synthetic account (I-15). N defaults to 500 per scenario (`G05_SCALE_N`).
//! Run through `npm --prefix spikes/G-05 test`.

use base64::{Engine, engine::general_purpose::STANDARD};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::{Semaphore, mpsc, watch};
use tokio_rustls::TlsConnector;
use towhom_spike_g05::Config;

/// Counts live heap bytes of this test process.
struct Counting;
static LIVE: AtomicI64 = AtomicI64::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(l) };
        if !p.is_null() {
            LIVE.fetch_add(l.size() as i64, Ordering::Relaxed);
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        unsafe { System.dealloc(p, l) };
        LIVE.fetch_sub(l.size() as i64, Ordering::Relaxed);
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, new: usize) -> *mut u8 {
        let q = unsafe { System.realloc(p, l, new) };
        if !q.is_null() {
            LIVE.fetch_add(new as i64 - l.size() as i64, Ordering::Relaxed);
        }
        q
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

/// Accepts any server certificate: the spike talks only to Stalwart's self-signed cert on loopback.
#[derive(Debug)]
struct AcceptAny(Arc<rustls::crypto::CryptoProvider>);

impl ServerCertVerifier for AcceptAny {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        d: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(m, c, d, &self.0.signature_verification_algorithms)
    }
    fn verify_tls13_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        d: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(m, c, d, &self.0.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

// `ring` keeps the spike free of a C/CMake build; the engine's crypto provider (aws-lc-rs with post-quantum
// key exchange, or ring) is a P7 choice and does not change the per-connection state measured here much.
#[allow(deprecated)]
fn tls() -> TlsConnector {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .expect("protocol versions")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptAny(provider)))
        .with_no_client_auth();
    TlsConnector::from(Arc::new(config))
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    ImapTls,
    ImapPlain,
    EventSourceTls,
}

impl Kind {
    fn label(self) -> &'static str {
        match self {
            Kind::ImapTls => "imap-idle-tls",
            Kind::ImapPlain => "imap-idle-plain",
            Kind::EventSourceTls => "jmap-eventsource-tls",
        }
    }
}

/// Reads lines until one starts with `prefix`; errors on EOF.
async fn until<S: AsyncRead + Unpin>(r: &mut BufReader<S>, prefix: &str) -> Result<String, String> {
    let mut line = String::new();
    loop {
        line.clear();
        if r.read_line(&mut line).await.map_err(|e| e.to_string())? == 0 {
            return Err(format!("EOF waiting for {prefix:?}"));
        }
        if line.starts_with(prefix) {
            return Ok(line);
        }
    }
}

/// Brings one connection to its idle state; returns the reader the holder keeps waiting on.
async fn to_idle<S: AsyncRead + AsyncWrite + Unpin>(
    kind: Kind,
    stream: S,
    cfg: &Config,
) -> Result<BufReader<S>, String> {
    let mut r = BufReader::with_capacity(8192, stream);
    let io = |e: std::io::Error| e.to_string();
    if kind == Kind::EventSourceTls {
        let auth = STANDARD.encode(format!("{}:{}", cfg.user, cfg.password));
        let req = format!(
            "GET /jmap/eventsource/?types=Email&closeafter=no&ping=0 HTTP/1.1\r\nHost: {}\r\n\
             Authorization: Basic {auth}\r\nAccept: text/event-stream\r\n\r\n",
            cfg.https_addr
        );
        r.get_mut().write_all(req.as_bytes()).await.map_err(io)?;
        let status = until(&mut r, "HTTP/1.1 ").await?;
        if !status.starts_with("HTTP/1.1 200") {
            return Err(status.trim().to_string());
        }
        until(&mut r, "\r\n").await?; // end of headers
        return Ok(r);
    }
    until(&mut r, "* OK").await?;
    let login = format!(
        "a LOGIN {} {}\r\n",
        towhom_spike_g05::quote(&cfg.user),
        towhom_spike_g05::quote(&cfg.password)
    );
    r.get_mut().write_all(login.as_bytes()).await.map_err(io)?;
    let done = until(&mut r, "a ").await?;
    if !done.starts_with("a OK") {
        return Err(done.trim().to_string());
    }
    r.get_mut()
        .write_all(b"b SELECT INBOX\r\n")
        .await
        .map_err(io)?;
    let done = until(&mut r, "b ").await?;
    if !done.starts_with("b OK") {
        return Err(done.trim().to_string());
    }
    r.get_mut().write_all(b"c IDLE\r\n").await.map_err(io)?;
    until(&mut r, "+").await?;
    Ok(r)
}

/// One idle holder: connect, reach idle, report ready, then wait for data or shutdown. An EOF or error
/// before shutdown is reported as a dropped connection.
async fn holder(
    kind: Kind,
    cfg: Arc<Config>,
    tls: TlsConnector,
    opening: Arc<Semaphore>,
    ready: mpsc::UnboundedSender<Result<(), String>>,
    mut stop: watch::Receiver<bool>,
) -> Result<(), String> {
    async fn hold<S: AsyncRead + AsyncWrite + Unpin>(
        mut r: BufReader<S>,
        stop: &mut watch::Receiver<bool>,
    ) -> Result<(), String> {
        let mut line = String::new();
        loop {
            line.clear();
            tokio::select! {
                _ = stop.changed() => return Ok(()),
                n = r.read_line(&mut line) => match n {
                    Ok(0) => return Err("closed by server while idle".into()),
                    Ok(_) => continue, // pushes from parallel writes are fine
                    Err(e) => return Err(e.to_string()),
                },
            }
        }
    }

    let mut attempt = 0u64;
    loop {
        let permit = opening.acquire().await.expect("semaphore");
        let addr = if kind == Kind::ImapPlain {
            &cfg.imap_addr
        } else if kind == Kind::ImapTls {
            &cfg.imaps_addr
        } else {
            &cfg.https_addr
        };
        let tcp = TcpStream::connect(addr).await.map_err(|e| e.to_string());
        let opened = match tcp {
            Err(e) => Err(e),
            Ok(tcp) if kind == Kind::ImapPlain => to_idle(kind, tcp, &cfg).await.map(either_plain),
            Ok(tcp) => {
                let name = ServerName::try_from("mail.towhom.test").expect("server name");
                match tls.connect(name, tcp).await {
                    Err(e) => Err(e.to_string()),
                    Ok(s) => to_idle(kind, s, &cfg).await.map(either_tls),
                }
            }
        };
        drop(permit);
        match opened {
            // Opening an EventSource counts against maxConcurrentRequests (4): a 400 is retried.
            Err(e) if e.starts_with("HTTP/1.1 400") && attempt < 50 => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(10 * attempt.min(10))).await;
            }
            Err(e) => {
                let _ = ready.send(Err(e.clone()));
                return Err(e);
            }
            Ok(conn) => {
                let _ = ready.send(Ok(()));
                return match conn {
                    Conn::Plain(r) => hold(r, &mut stop).await,
                    Conn::Tls(r) => hold(*r, &mut stop).await,
                };
            }
        }
    }
}

enum Conn {
    Plain(BufReader<TcpStream>),
    Tls(Box<BufReader<tokio_rustls::client::TlsStream<TcpStream>>>),
}
fn either_plain(r: BufReader<TcpStream>) -> Conn {
    Conn::Plain(r)
}
fn either_tls(r: BufReader<tokio_rustls::client::TlsStream<TcpStream>>) -> Conn {
    Conn::Tls(Box::new(r))
}

/// Live heap bytes of this process.
fn client_heap() -> i64 {
    LIVE.load(Ordering::Relaxed)
}

/// The Stalwart container's cgroup v2 memory.stat file (systemd cgroup driver), if it can be found.
fn server_stat_path() -> Option<String> {
    let out = std::process::Command::new("docker")
        .args(["inspect", "-f", "{{.Id}}", "towhom-g05-stalwart"])
        .output()
        .ok()?;
    let id = String::from_utf8(out.stdout).ok()?.trim().to_string();
    [
        format!("/sys/fs/cgroup/system.slice/docker-{id}.scope/memory.stat"),
        format!("/sys/fs/cgroup/docker/{id}/memory.stat"),
    ]
    .into_iter()
    .find(|p| std::path::Path::new(p).exists())
}

/// (anon, sock, kernel) bytes from a cgroup memory.stat.
fn server_mem(path: &str) -> (u64, u64, u64) {
    let stat = std::fs::read_to_string(path).expect("memory.stat");
    let get = |k: &str| {
        stat.lines()
            .find_map(|l| l.strip_prefix(&format!("{k} ")))
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(0)
    };
    (get("anon"), get("sock"), get("kernel"))
}

struct Measured {
    client_per_conn: f64,
    server_per_conn: Option<(f64, f64, f64)>,
    open_secs: f64,
}

async fn scenario(kind: Kind, n: usize, cfg: Arc<Config>, tls: TlsConnector) -> Measured {
    let server_path = server_stat_path();
    let width = if kind == Kind::EventSourceTls { 4 } else { 32 };
    let run = |count: usize| {
        let (ready_tx, ready_rx) = mpsc::unbounded_channel();
        let (stop_tx, stop_rx) = watch::channel(false);
        let opening = Arc::new(Semaphore::new(width));
        let tasks: Vec<_> = (0..count)
            .map(|_| {
                tokio::spawn(holder(
                    kind,
                    cfg.clone(),
                    tls.clone(),
                    opening.clone(),
                    ready_tx.clone(),
                    stop_rx.clone(),
                ))
            })
            .collect();
        (tasks, ready_rx, stop_tx)
    };
    async fn wait_ready(
        rx: &mut mpsc::UnboundedReceiver<Result<(), String>>,
        count: usize,
        label: &str,
    ) {
        for i in 0..count {
            match tokio::time::timeout(Duration::from_secs(60), rx.recv()).await {
                Ok(Some(Ok(()))) => {}
                other => panic!("{label}: connection {i} did not reach idle: {other:?}"),
            }
        }
    }
    async fn finish(
        tasks: Vec<tokio::task::JoinHandle<Result<(), String>>>,
        stop: watch::Sender<bool>,
        label: &str,
    ) {
        stop.send(true).expect("stop");
        for t in tasks {
            t.await.expect("holder task").unwrap_or_else(|e| {
                panic!("{label}: an idle connection dropped before shutdown: {e}")
            });
        }
    }

    // Warm-up: load TLS/crypto code paths and grow the allocator once, then release.
    let (tasks, mut rx, stop) = run(8);
    wait_ready(&mut rx, 8, kind.label()).await;
    finish(tasks, stop, kind.label()).await;
    tokio::time::sleep(Duration::from_secs(1)).await;

    let client0 = client_heap();
    let server0 = server_path.as_deref().map(server_mem);
    let t0 = Instant::now();
    let (tasks, mut rx, stop) = run(n);
    wait_ready(&mut rx, n, kind.label()).await;
    let open_secs = t0.elapsed().as_secs_f64();
    tokio::time::sleep(Duration::from_secs(3)).await; // settle: every connection idle, no traffic
    let client1 = client_heap();
    let server1 = server_path.as_deref().map(server_mem);
    finish(tasks, stop, kind.label()).await;

    let per = |a: u64, b: u64| (b as f64 - a as f64) / n as f64;
    let m = Measured {
        client_per_conn: (client1 - client0) as f64 / n as f64,
        server_per_conn: server0
            .zip(server1)
            .map(|(a, b)| (per(a.0, b.0), per(a.1, b.1), per(a.2, b.2))),
        open_secs,
    };
    match m.server_per_conn {
        Some((anon, sock, kernel)) => println!(
            "G05_SCALE {} n={n} open={:.1}s client_heap_per_conn={:.0}B server_anon_per_conn={anon:.0}B \
             server_sock_per_conn={sock:.0}B server_kernel_per_conn={kernel:.0}B",
            kind.label(),
            m.open_secs,
            m.client_per_conn
        ),
        None => println!(
            "G05_SCALE {} n={n} open={:.1}s client_heap_per_conn={:.0}B server=NOT MEASURED (container cgroup not found)",
            kind.label(),
            m.open_secs,
            m.client_per_conn
        ),
    }
    m
}

#[test]
fn idle_connection_memory_per_connection() {
    let n: usize = std::env::var("G05_SCALE_N")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(500);
    let cfg = Arc::new(Config::from_env());
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let tls = tls();
        for kind in [Kind::ImapTls, Kind::ImapPlain, Kind::EventSourceTls] {
            let m = scenario(kind, n, cfg.clone(), tls.clone()).await;
            // Holding N connections must cost something measurable on the client; otherwise the
            // measurement is broken (e.g. connections closed before the sample).
            assert!(
                m.client_per_conn > 0.0,
                "{}: client delta {}",
                kind.label(),
                m.client_per_conn
            );
        }
    });
}
