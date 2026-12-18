// SPDX-License-Identifier: AGPL-3.0-only
//! TLS client configuration. Certificates are always verified against the host the user gave (SNI and name
//! check); there is no "accept invalid certificates" switch. A self-hosted operator can add its own CA.

use std::sync::Arc;

use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, RootCertStore};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;

use crate::error::{ImapError, Result};

/// Which certificates are trusted.
#[derive(Clone, Debug, Default)]
pub struct TlsTrust {
    webpki_roots: bool,
    extra_roots: Vec<CertificateDer<'static>>,
}

impl TlsTrust {
    /// Mozilla's root store (`webpki-roots`): the default for every public mail host.
    pub fn public_roots() -> Self {
        Self {
            webpki_roots: true,
            extra_roots: Vec::new(),
        }
    }

    /// Only the given roots (DER), without the public store: a self-hosted deployment whose mail server
    /// uses a private CA, and the contract tests.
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

    /// Adds an operator-supplied root (DER) to this trust.
    pub fn with_root(mut self, root: CertificateDer<'static>) -> Self {
        self.extra_roots.push(root);
        self
    }

    pub(crate) fn connector(&self) -> Result<TlsConnector> {
        let mut roots = RootCertStore::empty();
        if self.webpki_roots {
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        }
        for cert in &self.extra_roots {
            roots
                .add(cert.clone())
                .map_err(|_| ImapError::TlsHandshake)?;
        }
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
            .map_err(|_| ImapError::TlsHandshake)?
            .with_root_certificates(roots)
            .with_no_client_auth();
        Ok(TlsConnector::from(Arc::new(config)))
    }
}

/// Runs the TLS handshake for `host` (DNS name or IP literal) on a connected socket.
pub(crate) async fn handshake(
    trust: &TlsTrust,
    host: &str,
    tcp: TcpStream,
) -> Result<TlsStream<TcpStream>> {
    let name = ServerName::try_from(host.to_owned()).map_err(|_| ImapError::TlsHandshake)?;
    trust
        .connector()?
        .connect(name, tcp)
        .await
        .map_err(|_| ImapError::TlsHandshake)
}
