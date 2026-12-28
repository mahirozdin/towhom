// SPDX-License-Identifier: AGPL-3.0-only
//! HTTPS transport. Every request resolves and checks its URL through the SSRF guard, connects only to the
//! pinned addresses, runs TLS with certificate and name verification against the URL's host, and speaks
//! HTTP/1.1 (ALPN `http/1.1`) on that one connection. No pool: a new request resolves afresh (egress rule:
//! nothing is cached across connections). Bodies are read with byte and time bounds.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use bytes::{Bytes, BytesMut};
use egress::{EgressGuard, GuardedUrl, Resolve};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::client::conn::http1;
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper_util::rt::TokioIo;
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, RootCertStore};
use tokio::task::JoinHandle;
use tokio_rustls::TlsConnector;

use crate::error::{JmapError, Result};

/// Which certificates are trusted. There is no "accept invalid certificates" switch.
#[derive(Clone, Debug, Default)]
pub struct TlsTrust {
    webpki_roots: bool,
    extra_roots: Vec<CertificateDer<'static>>,
}

impl TlsTrust {
    /// Mozilla's root store (`webpki-roots`): the default for every public JMAP host.
    pub fn public_roots() -> Self {
        Self {
            webpki_roots: true,
            extra_roots: Vec::new(),
        }
    }

    /// Only the given roots (DER): a self-hosted server with a private CA, and the contract tests.
    pub fn only(roots: Vec<CertificateDer<'static>>) -> Self {
        Self {
            webpki_roots: false,
            extra_roots: roots,
        }
    }

    /// Whether Mozilla's public root store is part of this trust.
    pub fn trusts_public_roots(&self) -> bool {
        self.webpki_roots
    }

    /// The roots trusted besides (or, with [`Self::only`], instead of) the public store.
    pub fn extra_roots(&self) -> &[CertificateDer<'static>] {
        &self.extra_roots
    }

    /// Adds an operator-supplied root (DER).
    pub fn with_root(mut self, root: CertificateDer<'static>) -> Self {
        self.extra_roots.push(root);
        self
    }

    fn connector(&self) -> Result<TlsConnector> {
        let mut roots = RootCertStore::empty();
        if self.webpki_roots {
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        }
        for cert in &self.extra_roots {
            roots
                .add(cert.clone())
                .map_err(|_| JmapError::TlsHandshake)?;
        }
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut config = ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
            .map_err(|_| JmapError::TlsHandshake)?
            .with_root_certificates(roots)
            .with_no_client_auth();
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(TlsConnector::from(Arc::new(config)))
    }
}

/// How the adapter authenticates: HTTP Basic (password or app password) or a bearer token (API token or
/// OAuth access token). `Debug` is redacted; the header value is marked sensitive.
#[derive(Clone)]
pub enum JmapAuth {
    /// `Authorization: Basic`.
    Basic {
        /// Login name.
        username: String,
        /// Password or app password.
        password: String,
    },
    /// `Authorization: Bearer`.
    Bearer(String),
}

impl JmapAuth {
    /// Basic authentication.
    pub fn basic(username: impl Into<String>, password: impl Into<String>) -> Self {
        Self::Basic {
            username: username.into(),
            password: password.into(),
        }
    }

    /// Bearer token.
    pub fn bearer(token: impl Into<String>) -> Self {
        Self::Bearer(token.into())
    }

    pub(crate) fn header(&self) -> Result<HeaderValue> {
        let text = match self {
            Self::Basic { username, password } => format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"))
            ),
            Self::Bearer(token) => format!("Bearer {token}"),
        };
        let mut value = HeaderValue::from_str(&text).map_err(|_| JmapError::InvalidRequest)?;
        value.set_sensitive(true);
        Ok(value)
    }
}

impl fmt::Debug for JmapAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Basic { .. } => f.write_str("JmapAuth::Basic(<redacted>)"),
            Self::Bearer(_) => f.write_str("JmapAuth::Bearer(<redacted>)"),
        }
    }
}

/// Aborts the connection driver when the response (and its body stream) is dropped: no stray task.
struct Driver(JoinHandle<()>);

impl Drop for Driver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// A response whose body has not been read yet.
pub(crate) struct Response {
    pub status: u16,
    pub headers: HeaderMap,
    body: Incoming,
    _driver: Driver,
}

impl Response {
    /// `Retry-After` in whole seconds (HTTP dates are ignored: no clock dependence).
    pub fn retry_after(&self) -> Option<u32> {
        self.headers
            .get(header::RETRY_AFTER)?
            .to_str()
            .ok()?
            .trim()
            .parse()
            .ok()
    }

    /// The `Content-Type` media type, lower-case, without parameters.
    pub fn media_type(&self) -> String {
        self.headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .map(|v| v.trim().to_ascii_lowercase())
            .unwrap_or_default()
    }

    fn content_length(&self) -> Option<u64> {
        self.headers
            .get(header::CONTENT_LENGTH)?
            .to_str()
            .ok()?
            .trim()
            .parse()
            .ok()
    }

    /// The next body chunk, waiting at most `idle`. `None` at the end of the body.
    pub async fn chunk(&mut self, idle: Duration) -> Result<Option<Bytes>> {
        loop {
            let frame = tokio::time::timeout(idle, self.body.frame())
                .await
                .map_err(|_| JmapError::Timeout)?;
            match frame {
                None => return Ok(None),
                Some(Err(_)) => return Err(JmapError::ConnectionClosed),
                Some(Ok(frame)) => {
                    if let Ok(data) = frame.into_data()
                        && !data.is_empty()
                    {
                        return Ok(Some(data));
                    }
                }
            }
        }
    }

    /// Reads the whole body, refusing more than `max` bytes; `deadline` bounds the whole read.
    pub async fn read_all(mut self, max: usize, deadline: Duration) -> Result<Bytes> {
        if self.content_length().is_some_and(|n| n > max as u64) {
            return Err(JmapError::ResponseTooLarge);
        }
        let read = async {
            let mut buf = BytesMut::new();
            while let Some(chunk) = self.chunk(deadline).await? {
                if buf.len() + chunk.len() > max {
                    return Err(JmapError::ResponseTooLarge);
                }
                buf.extend_from_slice(&chunk);
            }
            Ok(buf.freeze())
        };
        tokio::time::timeout(deadline, read)
            .await
            .map_err(|_| JmapError::Timeout)?
    }

    /// Whether a declared length already exceeds `max`.
    pub fn declared_over(&self, max: u64) -> bool {
        self.content_length().is_some_and(|n| n > max)
    }
}

/// One outgoing request.
pub(crate) struct Request<'a> {
    pub method: hyper::Method,
    pub url: &'a GuardedUrl,
    pub auth: Option<&'a HeaderValue>,
    pub content_type: Option<&'a str>,
    pub accept: &'a str,
    pub body: Bytes,
}

/// Opens a guarded TLS connection to `req.url` and sends the request; returns once the response head is in
/// (within `timeout`). The URL must already have passed the guard ([`GuardedUrl`]) and be `https`.
pub(crate) async fn send<R: Resolve>(
    guard: &EgressGuard<R>,
    trust: &TlsTrust,
    req: Request<'_>,
    timeout: Duration,
) -> Result<Response> {
    let url = req.url.url();
    if url.scheme() != "https" {
        return Err(JmapError::InsecureUrl);
    }
    let exchange = async {
        let target = req.url.target();
        let name =
            ServerName::try_from(target.host().to_owned()).map_err(|_| JmapError::TlsHandshake)?;
        let connector = trust.connector()?;
        let handshake = |tcp| {
            egress::notice_silence(&tcp);
            connector.connect(name.clone(), tcp)
        };
        let tls = guard
            .connect_ready(target, handshake)
            .await?
            .map_err(|_| JmapError::TlsHandshake)?;
        let (mut sender, conn) = http1::handshake::<_, Full<Bytes>>(TokioIo::new(tls))
            .await
            .map_err(|_| JmapError::Io)?;
        let driver = Driver(tokio::spawn(async move {
            let _ = conn.await;
        }));
        let mut path = url.path().to_owned();
        if let Some(q) = url.query() {
            path.push('?');
            path.push_str(q);
        }
        let host = match url.port() {
            Some(port) => format!("{}:{port}", url.host_str().unwrap_or_default()),
            None => url.host_str().unwrap_or_default().to_owned(),
        };
        let mut builder = hyper::Request::builder()
            .method(req.method)
            .uri(path)
            .header(header::HOST, host)
            .header(header::ACCEPT, req.accept)
            .header(header::USER_AGENT, "ToWhom");
        if let Some(auth) = req.auth {
            builder = builder.header(header::AUTHORIZATION, auth.clone());
        }
        if let Some(ct) = req.content_type {
            builder = builder.header(header::CONTENT_TYPE, ct);
        }
        let request = builder
            .body(Full::new(req.body))
            .map_err(|_| JmapError::InvalidRequest)?;
        let response = sender
            .send_request(request)
            .await
            .map_err(|_| JmapError::ConnectionClosed)?;
        let (parts, body) = response.into_parts();
        Ok(Response {
            status: parts.status.as_u16(),
            headers: parts.headers,
            body,
            _driver: driver,
        })
    };
    tokio::time::timeout(timeout, exchange)
        .await
        .map_err(|_| JmapError::Timeout)?
}

/// Maps a non-success HTTP status to the error taxonomy (the body is never read for text).
pub(crate) fn status_error(resp: &Response) -> JmapError {
    match resp.status {
        401 => JmapError::Unauthorized,
        403 => JmapError::Forbidden,
        404 => JmapError::NotFound,
        413 => JmapError::RequestTooLarge,
        429 => JmapError::RateLimited(resp.retry_after()),
        503 if resp.retry_after().is_some() => JmapError::RateLimited(resp.retry_after()),
        500..=599 => JmapError::ServerError,
        _ => JmapError::RequestRejected,
    }
}
