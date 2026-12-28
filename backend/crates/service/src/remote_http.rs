// SPDX-License-Identifier: AGPL-3.0-only
//! The production [`RemoteFetch`] (P8.20): HTTP/1.1 through the SSRF egress guard (blueprint §14.1, P7.04).
//!
//! Every exchange resolves and checks its URL ([`EgressGuard::resolve_url`]), connects only to the pinned, checked
//! addresses (peer re-checked) and, for `https`, verifies the certificate against the URL's host. No pool and no
//! cache: each request resolves afresh. An image GET follows at most [`RemoteLimits::max_redirects`] redirects,
//! each hop re-resolved and re-checked, never `https` → `http`; the one-click POST follows none (RFC 8058: the
//! endpoint answers directly). Requests carry only `Host`, a fixed `User-Agent`, `Accept`, `Accept-Encoding:
//! identity` and `Connection: close` (plus the form body of the POST): no cookie, referrer, authorization or
//! anything of the client. Answers are bounded in bytes and the whole exchange in time; the response body of the
//! POST is not read. Errors carry no URL, host or address.

use std::sync::Arc;

use bytes::Bytes;
use egress::{EgressError, EgressGuard, GuardedUrl, Resolve, SystemResolver};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::client::conn::http1;
use hyper::header;
use hyper_util::rt::TokioIo;
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, RootCertStore};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_rustls::TlsConnector;

use crate::remote::{FetchError, FetchFuture, ONE_CLICK_BODY, RemoteFetch, RemoteLimits};

/// Fixed user agent of every proxied request (never the client's).
pub const USER_AGENT: &str = "ToWhom";
const IMAGE_ACCEPT: &str = "image/png, image/gif, image/jpeg, image/webp";
const IMAGE_SCHEMES: &[&str] = &["http", "https"];
const UNSUBSCRIBE_SCHEMES: &[&str] = &["https"];

fn egress_error(e: EgressError) -> FetchError {
    match e {
        EgressError::DnsFailed
        | EgressError::DnsTimeout
        | EgressError::NoAddress
        | EgressError::ConnectFailed => FetchError::Failed,
        _ => FetchError::Refused,
    }
}

/// [`RemoteFetch`] over the egress guard.
pub struct GuardedFetch<R = SystemResolver> {
    guard: EgressGuard<R>,
    tls: TlsConnector,
}

impl GuardedFetch<SystemResolver> {
    /// Fetches through `guard`, trusting Mozilla's root store (`webpki-roots`).
    pub fn new(guard: EgressGuard<SystemResolver>) -> Self {
        Self::with_guard(guard)
    }
}

impl<R: Resolve> GuardedFetch<R> {
    /// Fetches through `guard` (any resolver), trusting Mozilla's root store.
    pub fn with_guard(guard: EgressGuard<R>) -> Self {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        Self {
            guard,
            tls: connector(roots),
        }
    }

    /// Trusts only `roots` (DER): a self-hosted deployment with a private CA, and tests.
    pub fn with_only_roots(mut self, roots: Vec<CertificateDer<'static>>) -> Self {
        let mut store = RootCertStore::empty();
        for cert in roots {
            // An unparsable root is skipped: it would trust nothing anyway.
            let _ = store.add(cert);
        }
        self.tls = connector(store);
        self
    }

    /// Trusts Mozilla's root store plus `roots` (DER): the operator's private CA for mail servers
    /// (`TOWHOM_MAIL_CA_FILE`, P16.17), added to the public roots, never replacing them. Only the provider-egress
    /// fetch (the JMAP well-known probe) takes it; remote content from mail never does.
    pub fn with_extra_roots(mut self, roots: Vec<CertificateDer<'static>>) -> Self {
        let mut store = RootCertStore::empty();
        store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        for cert in roots {
            // An unparsable root is skipped (the configuration parser already refused one).
            let _ = store.add(cert);
        }
        self.tls = connector(store);
        self
    }

    async fn send(
        &self,
        method: hyper::Method,
        url: &GuardedUrl,
        accept: &str,
        form: Option<&'static str>,
    ) -> Result<(hyper::Response<Incoming>, Driver), FetchError> {
        if url.url().scheme() == "https" {
            let name = ServerName::try_from(url.target().host().to_owned())
                .map_err(|_| FetchError::Refused)?;
            let handshake = |tcp| self.tls.connect(name.clone(), tcp);
            let tls = self
                .guard
                .connect_ready(url.target(), handshake)
                .await
                .map_err(egress_error)?
                .map_err(|_| FetchError::Failed)?;
            exchange(tls, method, url, accept, form).await
        } else {
            let tcp = self
                .guard
                .connect(url.target())
                .await
                .map_err(egress_error)?;
            exchange(tcp, method, url, accept, form).await
        }
    }

    async fn image(&self, url: &str, limits: &RemoteLimits) -> Result<Vec<u8>, FetchError> {
        let mut url = self
            .guard
            .resolve_url(url, IMAGE_SCHEMES)
            .await
            .map_err(egress_error)?;
        let mut hops = 0;
        loop {
            let (res, driver) = self
                .send(hyper::Method::GET, &url, IMAGE_ACCEPT, None)
                .await?;
            let status = res.status().as_u16();
            if matches!(status, 301 | 302 | 303 | 307 | 308) {
                let location = res
                    .headers()
                    .get(header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or(FetchError::Failed)?
                    .to_owned();
                drop((res, driver));
                url = self
                    .guard
                    .redirect(&url, &location, hops, limits.max_redirects, IMAGE_SCHEMES)
                    .await
                    .map_err(egress_error)?;
                hops += 1;
                continue;
            }
            if !(200..300).contains(&status) {
                return Err(FetchError::Failed);
            }
            let declared = res
                .headers()
                .get(header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().parse::<u64>().ok());
            if declared.is_some_and(|n| n > limits.max_image_bytes) {
                return Err(FetchError::TooLarge);
            }
            let mut body = res.into_body();
            let mut out = Vec::new();
            while let Some(frame) = body.frame().await {
                let frame = frame.map_err(|_| FetchError::Failed)?;
                if let Ok(data) = frame.into_data() {
                    if (out.len() + data.len()) as u64 > limits.max_image_bytes {
                        return Err(FetchError::TooLarge);
                    }
                    out.extend_from_slice(&data);
                }
            }
            drop(driver);
            return Ok(out);
        }
    }

    /// The status of one unauthenticated `GET` of `url` (scheme in `schemes`), no redirect followed and no body
    /// read (P12.12: the JMAP well-known probe of autodiscovery). Only `Host`, the fixed `User-Agent`, `Accept`
    /// and `Connection: close` are sent: never a credential.
    pub async fn probe_status(&self, url: &str, schemes: &[&str]) -> Result<u16, FetchError> {
        let url = self
            .guard
            .resolve_url(url, schemes)
            .await
            .map_err(egress_error)?;
        let (res, driver) = self
            .send(hyper::Method::GET, &url, "application/json", None)
            .await?;
        let status = res.status().as_u16();
        drop((res, driver));
        Ok(status)
    }

    async fn post(&self, url: &str) -> Result<(), FetchError> {
        let url = self
            .guard
            .resolve_url(url, UNSUBSCRIBE_SCHEMES)
            .await
            .map_err(egress_error)?;
        let (res, _driver) = self
            .send(hyper::Method::POST, &url, "*/*", Some(ONE_CLICK_BODY))
            .await?;
        if res.status().is_success() {
            Ok(())
        } else {
            Err(FetchError::Failed)
        }
    }
}

impl<R: Resolve + 'static> RemoteFetch for GuardedFetch<R> {
    fn fetch_image<'a>(
        &'a self,
        url: &'a str,
        limits: &'a RemoteLimits,
    ) -> FetchFuture<'a, Vec<u8>> {
        Box::pin(async move {
            tokio::time::timeout(limits.timeout, self.image(url, limits))
                .await
                .map_err(|_| FetchError::Failed)?
        })
    }

    fn one_click<'a>(&'a self, url: &'a str, limits: &'a RemoteLimits) -> FetchFuture<'a, ()> {
        Box::pin(async move {
            tokio::time::timeout(limits.timeout, self.post(url))
                .await
                .map_err(|_| FetchError::Failed)?
        })
    }
}

pub(crate) fn connector(roots: RootCertStore) -> TlsConnector {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let builder = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .unwrap_or_else(|_| unreachable!("TLS 1.2 and 1.3 are supported by the ring provider"));
    let mut config = builder.with_root_certificates(roots).with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    TlsConnector::from(Arc::new(config))
}

/// Aborts the connection task when the response is done with.
struct Driver(tokio::task::JoinHandle<()>);

impl Drop for Driver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn exchange<IO>(
    io: IO,
    method: hyper::Method,
    url: &GuardedUrl,
    accept: &str,
    form: Option<&'static str>,
) -> Result<(hyper::Response<Incoming>, Driver), FetchError>
where
    IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut sender, conn) = http1::handshake::<_, Full<Bytes>>(TokioIo::new(io))
        .await
        .map_err(|_| FetchError::Failed)?;
    let driver = Driver(tokio::spawn(async move {
        let _ = conn.await;
    }));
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
        .method(method)
        .uri(path)
        .header(header::HOST, host)
        .header(header::USER_AGENT, USER_AGENT)
        .header(header::ACCEPT, accept)
        .header(header::ACCEPT_ENCODING, "identity")
        .header(header::CONNECTION, "close");
    let body = match form {
        Some(text) => {
            builder = builder.header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
            Bytes::from_static(text.as_bytes())
        }
        None => Bytes::new(),
    };
    let request = builder
        .body(Full::new(body))
        .map_err(|_| FetchError::Refused)?;
    let response = sender
        .send_request(request)
        .await
        .map_err(|_| FetchError::Failed)?;
    Ok((response, driver))
}
