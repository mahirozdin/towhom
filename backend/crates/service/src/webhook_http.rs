// SPDX-License-Identifier: AGPL-3.0-only
//! The production [`WebhookTransport`] (P14.05): one HTTP/1.1 POST through the SSRF egress guard (blueprint §14.1,
//! P7.04; docs/security/threat-model.md#ssrf-egress-guard).
//!
//! Every POST resolves and checks the endpoint URL afresh ([`EgressGuard::resolve_url`]: no private, loopback,
//! link-local, metadata or reserved address unless the self-hosted operator listed the network; every DNS answer
//! must pass; no cache), connects only to the pinned, checked addresses (peer re-checked) and, for `https`,
//! verifies the certificate against the URL's host. **No redirect is followed** (a `3xx` is a failed delivery). The
//! request carries only `Host`, a fixed `User-Agent`, `Content-Type: application/json` (unless the caller names
//! another type), `Connection: close` and the caller's headers; the answer body is read up to [`MAX_RESPONSE_BYTES`] (for the challenge) and the whole exchange
//! is bounded by [`DEFAULT_TIMEOUT`]. Errors carry no URL, host or address.

use std::time::Duration;

use bytes::Bytes;
use egress::{EgressError, EgressGuard, GuardedUrl, Resolve, SystemResolver};
use events::webhooks::{
    MAX_RESPONSE_BYTES, TransportError, TransportFuture, WebhookRequest, WebhookResponse,
    WebhookTransport,
};
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1;
use hyper::header;
use hyper_util::rt::TokioIo;
use rustls::RootCertStore;
use rustls::pki_types::{CertificateDer, ServerName};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_rustls::TlsConnector;

use crate::remote_http::{USER_AGENT, connector};

/// Deadline of one delivery (resolve, connect, TLS, request and bounded answer).
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);

fn egress_error(e: EgressError) -> TransportError {
    match e {
        EgressError::DnsFailed
        | EgressError::DnsTimeout
        | EgressError::NoAddress
        | EgressError::ConnectFailed => TransportError::Failed,
        _ => TransportError::Refused,
    }
}

/// [`WebhookTransport`] over the egress guard.
pub struct GuardedWebhookTransport<R = SystemResolver> {
    guard: EgressGuard<R>,
    tls: TlsConnector,
    schemes: &'static [&'static str],
    timeout: Duration,
}

impl GuardedWebhookTransport<SystemResolver> {
    /// POSTs through `guard` to `https` endpoints, trusting Mozilla's root store.
    pub fn new(guard: EgressGuard<SystemResolver>) -> Self {
        Self::with_guard(guard)
    }
}

impl<R: Resolve> GuardedWebhookTransport<R> {
    /// POSTs through `guard` (any resolver) to `https` endpoints, trusting Mozilla's root store.
    pub fn with_guard(guard: EgressGuard<R>) -> Self {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        Self {
            guard,
            tls: connector(roots),
            schemes: &["https"],
            timeout: DEFAULT_TIMEOUT,
        }
    }

    /// Also accepts plain `http` endpoints (self-hosted operator opt-in, tests). The address checks still apply.
    pub fn allow_http(mut self) -> Self {
        self.schemes = &["https", "http"];
        self
    }

    /// Trusts only `roots` (DER): a self-hosted deployment with a private CA, and tests.
    pub fn with_only_roots(mut self, roots: Vec<CertificateDer<'static>>) -> Self {
        let mut store = RootCertStore::empty();
        for cert in roots {
            let _ = store.add(cert);
        }
        self.tls = connector(store);
        self
    }

    /// Another deadline per delivery.
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    async fn deliver(
        &self,
        request: &WebhookRequest<'_>,
    ) -> Result<WebhookResponse, TransportError> {
        let url = self
            .guard
            .resolve_url(request.url, self.schemes)
            .await
            .map_err(egress_error)?;
        if url.url().scheme() == "https" {
            let name = ServerName::try_from(url.target().host().to_owned())
                .map_err(|_| TransportError::Refused)?;
            let handshake = |tcp| self.tls.connect(name.clone(), tcp);
            let tls = self
                .guard
                .connect_ready(url.target(), handshake)
                .await
                .map_err(egress_error)?
                .map_err(|_| TransportError::Failed)?;
            exchange(tls, &url, request).await
        } else {
            let tcp = self
                .guard
                .connect(url.target())
                .await
                .map_err(egress_error)?;
            exchange(tcp, &url, request).await
        }
    }
}

impl<R: Resolve + 'static> WebhookTransport for GuardedWebhookTransport<R> {
    fn post<'a>(&'a self, request: &'a WebhookRequest<'a>) -> TransportFuture<'a> {
        Box::pin(async move {
            tokio::time::timeout(self.timeout, self.deliver(request))
                .await
                .map_err(|_| TransportError::Failed)?
        })
    }
}

async fn exchange<IO>(
    io: IO,
    url: &GuardedUrl,
    request: &WebhookRequest<'_>,
) -> Result<WebhookResponse, TransportError>
where
    IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut sender, conn) = http1::handshake::<_, Full<Bytes>>(TokioIo::new(io))
        .await
        .map_err(|_| TransportError::Failed)?;
    let driver = tokio::spawn(async move {
        let _ = conn.await;
    });
    let u = url.url();
    let mut path = u.path().to_owned();
    if let Some(q) = u.query() {
        path.push('?');
        path.push_str(q);
    }
    let host = match u.port() {
        Some(port) => format!("{}:{port}", u.host_str().unwrap_or_default()),
        None => u.host_str().unwrap_or_default().to_owned(),
    };
    let mut builder = hyper::Request::builder()
        .method(hyper::Method::POST)
        .uri(path)
        .header(header::HOST, host)
        .header(header::USER_AGENT, USER_AGENT)
        .header(header::ACCEPT_ENCODING, "identity")
        .header(header::CONNECTION, "close");
    // JSON unless the caller names its own type (the Web Push gateway sends `application/octet-stream`, P16.05).
    if !request
        .headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("content-type"))
    {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    for (name, value) in &request.headers {
        builder = builder.header(*name, value);
    }
    let req = builder
        .body(Full::new(Bytes::copy_from_slice(request.body)))
        .map_err(|_| TransportError::Refused)?;
    let result = async {
        let res = sender
            .send_request(req)
            .await
            .map_err(|_| TransportError::Failed)?;
        let status = res.status().as_u16();
        let mut body = res.into_body();
        let mut out = Vec::new();
        while out.len() < MAX_RESPONSE_BYTES {
            match body.frame().await {
                Some(Ok(frame)) => {
                    if let Ok(data) = frame.into_data() {
                        let room = MAX_RESPONSE_BYTES - out.len();
                        out.extend_from_slice(&data[..data.len().min(room)]);
                    }
                }
                Some(Err(_)) => return Err(TransportError::Failed),
                None => break,
            }
        }
        Ok(WebhookResponse { status, body: out })
    }
    .await;
    driver.abort();
    result
}
