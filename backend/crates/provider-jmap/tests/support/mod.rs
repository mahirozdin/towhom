// SPDX-License-Identifier: AGPL-3.0-only
//! Shared test support: a resolver that pins every name to one loopback address, a self-hosted egress policy
//! that opens only 127.0.0.0/8, test certificates, and a scripted HTTPS/1.1 server that records every request
//! (method, target, headers, body) and answers through a handler, with optional chunked/streamed bodies.

#![allow(dead_code)]

use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use egress::{Deployment, EgressGuard, EgressPolicy, Resolve};
use provider_jmap::{CertificateDer, TlsTrust};
use rustls::ServerConfig;
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;

/// Resolves every name to `ip` (the test server); records the names asked for.
pub struct Loopback {
    pub ip: IpAddr,
    pub asked: Mutex<Vec<String>>,
}

impl Resolve for Loopback {
    async fn lookup(&self, name: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        self.asked.lock().unwrap().push(name.to_owned());
        Ok(vec![SocketAddr::new(self.ip, port)])
    }
}

/// A self-hosted guard whose operator opened loopback only; names resolve to `ip`.
pub fn guard_to(ip: IpAddr) -> EgressGuard<Loopback> {
    let policy = EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"])
        .expect("policy");
    EgressGuard::with_resolver(
        policy,
        Loopback {
            ip,
            asked: Mutex::new(Vec::new()),
        },
    )
}

/// [`guard_to`] 127.0.0.1.
pub fn loopback_guard() -> EgressGuard<Loopback> {
    guard_to(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

/// The official-cloud guard over the same resolver (refuses loopback).
pub fn cloud_guard() -> EgressGuard<Loopback> {
    EgressGuard::with_resolver(
        EgressPolicy::official_cloud(),
        Loopback {
            ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
            asked: Mutex::new(Vec::new()),
        },
    )
}

/// A self-signed certificate for `names` and its PKCS#8 key, generated per run.
pub struct TestCert {
    pub cert: CertificateDer<'static>,
    pub key_der: Vec<u8>,
    pub cert_pem: String,
    pub key_pem: String,
}

pub fn test_cert(names: &[&str]) -> TestCert {
    let ck =
        rcgen::generate_simple_self_signed(names.iter().map(|n| n.to_string()).collect::<Vec<_>>())
            .expect("rcgen");
    TestCert {
        cert: ck.cert.der().clone(),
        key_der: ck.signing_key.serialize_der(),
        cert_pem: ck.cert.pem(),
        key_pem: ck.signing_key.serialize_pem(),
    }
}

impl TestCert {
    pub fn trust(&self) -> TlsTrust {
        TlsTrust::only(vec![self.cert.clone()])
    }

    pub fn acceptor(&self) -> TlsAcceptor {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![self.cert.clone()],
                PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(self.key_der.clone())),
            )
            .expect("server config");
        TlsAcceptor::from(Arc::new(config))
    }
}

/// A recorded request.
#[derive(Clone, Debug)]
pub struct Recorded {
    pub method: String,
    pub target: String,
    /// Lower-case names.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Recorded {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
    }

    pub fn path(&self) -> &str {
        self.target.split('?').next().unwrap_or("")
    }

    pub fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).expect("JSON request body")
    }
}

/// How the body is sent.
#[derive(Clone, Debug)]
pub enum Body {
    /// One body with `Content-Length`.
    Full(Vec<u8>),
    /// Chunked transfer: each chunk after its delay; then the end marker, or (when `hold`) the connection
    /// stays open without another byte.
    Chunks {
        chunks: Vec<(Duration, Vec<u8>)>,
        hold: bool,
    },
}

/// The answer to one request.
#[derive(Clone, Debug)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Body,
    /// Wait before the response head.
    pub delay: Duration,
}

impl Reply {
    pub fn json(status: u16, v: &serde_json::Value) -> Self {
        Self {
            status,
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: Body::Full(v.to_string().into_bytes()),
            delay: Duration::ZERO,
        }
    }

    pub fn empty(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: Body::Full(Vec::new()),
            delay: Duration::ZERO,
        }
    }

    pub fn redirect(status: u16, location: &str) -> Self {
        let mut r = Self::empty(status);
        r.headers.push(("Location".into(), location.into()));
        r
    }

    pub fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    pub fn delayed(mut self, d: Duration) -> Self {
        self.delay = d;
        self
    }
}

pub type Handler = Arc<dyn Fn(&Recorded) -> Reply + Send + Sync>;

/// A running scripted server.
pub struct Server {
    pub port: u16,
    pub requests: Arc<Mutex<Vec<Recorded>>>,
    pub max_in_flight: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    pub fn requests(&self) -> Vec<Recorded> {
        self.requests.lock().unwrap().clone()
    }

    /// Requests to `path` (without query).
    pub fn to(&self, path: &str) -> Vec<Recorded> {
        self.requests()
            .into_iter()
            .filter(|r| r.path() == path)
            .collect()
    }
}

/// Starts a server on 127.0.0.1; `make` gets the port and returns the handler.
pub async fn serve(cert: &TestCert, make: impl FnOnce(u16) -> Handler) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handler = make(port);
    let acceptor = cert.acceptor();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let in_flight = Arc::new(AtomicUsize::new(0));
    let max_in_flight = Arc::new(AtomicUsize::new(0));
    let (reqs, cur, max) = (requests.clone(), in_flight.clone(), max_in_flight.clone());
    let task = tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else {
                return;
            };
            let (acceptor, handler) = (acceptor.clone(), handler.clone());
            let (reqs, cur, max) = (reqs.clone(), cur.clone(), max.clone());
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(tcp).await else {
                    return;
                };
                let Some(req) = read_request(&mut tls).await else {
                    return;
                };
                reqs.lock().unwrap().push(req.clone());
                let now = cur.fetch_add(1, Ordering::SeqCst) + 1;
                max.fetch_max(now, Ordering::SeqCst);
                let reply = handler(&req);
                tokio::time::sleep(reply.delay).await;
                cur.fetch_sub(1, Ordering::SeqCst);
                let _ = write_reply(&mut tls, reply).await;
            });
        }
    });
    Server {
        port,
        requests,
        max_in_flight,
        task,
    }
}

async fn read_request<S: tokio::io::AsyncRead + Unpin>(s: &mut S) -> Option<Recorded> {
    let mut buf = Vec::new();
    let mut byte = [0u8; 4096];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        let n = s.read(&mut byte).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&byte[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let method = first.next()?.to_owned();
    let target = first.next()?.to_owned();
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(n, v)| (n.trim().to_ascii_lowercase(), v.trim().to_owned()))
        .collect();
    let len: usize = headers
        .iter()
        .find(|(n, _)| n == "content-length")
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(0);
    let mut body = buf[head_end + 4..].to_vec();
    while body.len() < len {
        let n = s.read(&mut byte).await.ok()?;
        if n == 0 {
            return None;
        }
        body.extend_from_slice(&byte[..n]);
    }
    Some(Recorded {
        method,
        target,
        headers,
        body,
    })
}

async fn write_reply<S: tokio::io::AsyncWrite + Unpin>(s: &mut S, reply: Reply) -> io::Result<()> {
    let mut head = format!("HTTP/1.1 {} X\r\nConnection: close\r\n", reply.status);
    for (n, v) in &reply.headers {
        head.push_str(&format!("{n}: {v}\r\n"));
    }
    match reply.body {
        Body::Full(b) => {
            head.push_str(&format!("Content-Length: {}\r\n\r\n", b.len()));
            s.write_all(head.as_bytes()).await?;
            s.write_all(&b).await?;
        }
        Body::Chunks { chunks, hold } => {
            head.push_str("Transfer-Encoding: chunked\r\n\r\n");
            s.write_all(head.as_bytes()).await?;
            s.flush().await?;
            for (delay, c) in chunks {
                tokio::time::sleep(delay).await;
                s.write_all(format!("{:x}\r\n", c.len()).as_bytes()).await?;
                s.write_all(&c).await?;
                s.write_all(b"\r\n").await?;
                s.flush().await?;
            }
            if hold {
                tokio::time::sleep(Duration::from_secs(3600)).await;
            }
            s.write_all(b"0\r\n\r\n").await?;
        }
    }
    s.flush().await?;
    s.shutdown().await
}
