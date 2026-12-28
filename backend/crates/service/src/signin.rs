// SPDX-License-Identifier: AGPL-3.0-only
//! Product sign-in over HTTP (P6.11; blueprint §14.3, threat model "Product login implementation", credentials
//! rule). The transport of the sans-IO login in `auth`:
//!
//! 1. **authorize** ([`Service::begin_sign_in`]) — the client's request (exact registered redirect URI, PKCE S256
//!    challenge, device, its own `state`) is checked first, so a bad request never reaches the identity provider
//!    and nothing redirects to an unchecked URI. Then `auth::oidc::begin` makes the backend's own PKCE S256,
//!    `state` and `nonce`; the pending login is kept in this process (single use, [`PENDING_LOGIN_TTL_S`],
//!    at most [`MAX_PENDING_LOGINS`]) keyed by the SHA-256 of the backend's `state`, and the answer is the
//!    provider's authorization URL.
//! 2. **callback** ([`Service::complete_sign_in`]) — the pending login is taken out before anything else (a
//!    callback completes it at most once); `state`, RFC 9207 `iss` and age are checked; the code is redeemed at
//!    the provider's token endpoint and the ID token verified against the provider's JWKS, both fetched over
//!    HTTPS ([`HttpsIdentityProvider`]); `auth::session::sign_in` then issues the one-time code bound to the
//!    client's PKCE challenge and redirect URI. The answer is the client's redirect URI with `code` and the
//!    client's `state`, or with `error` (`access_denied`, `server_error`) and the client's `state`.
//! 3. **token** ([`Service::token`]) — `authorization_code` (`auth::session::exchange_code`) and `refresh_token`
//!    (`auth::session::refresh`, rotation with reuse revocation).
//!
//! Nothing here logs; no error carries a code, token, verifier, nonce or ID token. The identity provider is
//! operator configuration (not a user-supplied host), so its URLs are not routed through the SSRF guard; they
//! must be HTTPS and their certificates are always verified (no "accept invalid certificates" switch).
//!
//! Pending logins live in the memory of the API process that started them: with several API replicas the
//! callback must reach the same process (sticky routing) until a shared store exists.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use auth::oidc::{self, Callback, Jwks, LoginPurpose, OidcError, OidcProvider, PendingLogin};
use auth::secret::Secret;
use auth::session::{
    self, ClientRequest, CodeRedemption, Device, NewAccountDefaults, NewUsers, RedirectUris,
    SessionError, SessionPolicy, SignInIds, SignInRequest,
};
use base64::Engine as _;
use bytes::Bytes;
use domain::id::{MembershipId, OrganizationId, UserId};
use http_body_util::{BodyExt, Full, Limited};
use hyper::client::conn::http1;
use hyper::header;
use hyper_util::rt::TokioIo;
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, RootCertStore};
use tokio_rustls::TlsConnector;
use zeroize::Zeroizing;

use crate::{Service, ServiceError, new_id, now_s};

pub use auth::oidc::PENDING_LOGIN_TTL_S;

/// Most pending logins one process keeps; beyond it a new sign-in answers 503 until older ones expire.
pub const MAX_PENDING_LOGINS: usize = 10_000;
/// Longest wait for one identity-provider request (connect, TLS, answer, body).
pub const IDP_TIMEOUT: Duration = Duration::from_secs(10);
/// Largest token-endpoint answer read (bytes).
pub const MAX_TOKEN_RESPONSE: usize = 64 * 1024;
/// Largest JWKS document read (bytes).
pub const MAX_JWKS: usize = 256 * 1024;
/// Longest `Idempotency-Key` (the contract's limit).
pub const MAX_IDEMPOTENCY_KEY: usize = 255;
/// Largest client `state` accepted (characters; the contract's limit).
pub const MAX_CLIENT_STATE: usize = 512;

/// The backend's client secret at the identity provider (zeroized on drop).
pub type ClientSecret = Zeroizing<String>;

/// Why a call to the identity provider failed. Carries nothing the provider sent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdpError {
    /// Not reachable: DNS, TCP, TLS (an untrusted certificate included) or timeout.
    Unreachable,
    /// Answered with a non-success status.
    Refused,
    /// The answer is not what the protocol expects (no JSON, no `id_token`, unusable JWKS, too large).
    Malformed,
}

/// A boxed future of the identity-provider transport.
pub type IdpFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, IdpError>> + Send + 'a>>;

/// The two calls the backend makes to its identity provider.
pub trait IdentityProviderTransport: Send + Sync {
    /// POSTs the token request (`application/x-www-form-urlencoded`, from `auth::oidc`) and returns the
    /// `id_token` of the answer.
    fn redeem(&self, form: Zeroizing<String>) -> IdpFuture<'_, Zeroizing<String>>;
    /// Fetches the provider's signing keys.
    fn jwks(&self) -> IdpFuture<'_, Jwks>;
}

/// What the instance signs users in with.
#[derive(Clone, Debug)]
pub struct SignInConfig {
    /// The identity provider (issuer, client ID, authorization endpoint, the backend's callback URI).
    pub provider: OidcProvider,
    /// The redirect URIs of ToWhom's own clients (exact; loopback any port).
    pub client_redirect_uris: RedirectUris,
    /// Token and session lifetimes.
    pub policy: SessionPolicy,
    /// Values for a first sign-in (locale, personal organization name, data region).
    pub defaults: NewAccountDefaults,
    /// Whether an identity unknown to this instance may create a user (ADR-0036).
    pub new_users: NewUsers,
}

/// One started login: the backend's pending OIDC login plus the client's request it answers.
struct Pending {
    login: PendingLogin,
    client: ClientRequest,
    client_state: String,
    /// The instance bootstrap code the client forwarded (P16.10), checked only at completion.
    bootstrap_code: Option<Zeroizing<String>>,
    started_at: i64,
}

pub(crate) struct SignInState {
    config: SignInConfig,
    transport: Arc<dyn IdentityProviderTransport>,
    pending: Mutex<HashMap<[u8; 32], Pending>>,
}

/// `GET /v1/auth/authorize` as the client sent it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AuthorizeRequest {
    /// `response_type` (must be `code`).
    pub response_type: String,
    /// Exact redirect URI.
    pub redirect_uri: String,
    /// PKCE S256 challenge.
    pub code_challenge: String,
    /// `code_challenge_method` (must be `S256`).
    pub code_challenge_method: String,
    /// The client's own state, returned unchanged.
    pub state: String,
    /// Installation ID.
    pub device_id: String,
    /// Platform.
    pub platform: String,
    /// The one-time admin bootstrap code of a fresh, unclaimed instance (P16.10, owner decision KR42); ignored once
    /// the instance is claimed. `Debug` shows only whether it is present.
    pub bootstrap_code: Option<BootstrapCode>,
    /// `login`: ask the identity provider to authenticate the user now (P20 review r1); no other value is accepted.
    pub prompt: Option<String>,
}

/// A presented admin bootstrap code (zeroized on drop, redacted in `Debug`).
#[derive(Clone, Default, PartialEq, Eq)]
pub struct BootstrapCode(pub Zeroizing<String>);

impl BootstrapCode {
    /// Wraps a presented code.
    pub fn new(code: String) -> Self {
        Self(Zeroizing::new(code))
    }
}

impl std::fmt::Debug for BootstrapCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("BootstrapCode(<redacted>)")
    }
}

/// Longest bootstrap code accepted (characters); a generated one is 47.
pub const MAX_BOOTSTRAP_CODE: usize = 128;

/// `GET /v1/auth/callback` as the identity provider sent it.
#[derive(Clone, Copy, Debug, Default)]
pub struct CallbackRequest<'a> {
    /// The backend's `state`.
    pub state: &'a str,
    /// Authorization code.
    pub code: Option<&'a str>,
    /// RFC 9207 `iss`.
    pub iss: Option<&'a str>,
    /// The provider's error code.
    pub error: Option<&'a str>,
}

/// A grant at `POST /v1/auth/token`.
#[derive(Clone, Copy, Debug)]
pub enum TokenGrant<'a> {
    /// Redeem a one-time code.
    AuthorizationCode {
        /// The one-time code.
        code: &'a str,
        /// The PKCE verifier.
        code_verifier: &'a str,
        /// The exact redirect URI of the authorization request.
        redirect_uri: &'a str,
    },
    /// Rotate a refresh token.
    RefreshToken {
        /// The current refresh token.
        refresh_token: &'a str,
    },
}

/// A token pair for the token endpoint's answer. `Debug` never shows a token.
#[derive(Debug)]
pub struct IssuedTokens {
    /// Bearer access token.
    pub access_token: Secret,
    /// Seconds until the access token expires.
    pub expires_in: i64,
    /// Refresh token.
    pub refresh_token: Secret,
    /// Seconds until the refresh token expires.
    pub refresh_expires_in: i64,
}

fn query_escape(out: &mut String, value: &str) {
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
}

/// `uri` with `params` appended as query parameters.
fn with_query(uri: &str, params: &[(&str, &str)]) -> String {
    let mut out = uri.to_owned();
    out.push(if uri.contains('?') { '&' } else { '?' });
    for (i, (k, v)) in params.iter().enumerate() {
        if i > 0 {
            out.push('&');
        }
        query_escape(&mut out, k);
        out.push('=');
        query_escape(&mut out, v);
    }
    out
}

fn session_error(e: SessionError) -> ServiceError {
    match e {
        SessionError::InvalidRequest(why) => ServiceError::BadRequest(why),
        SessionError::InvalidGrant | SessionError::CodeReused => {
            ServiceError::BadRequest("invalid grant")
        }
        SessionError::SessionRevoked => ServiceError::SessionRevoked,
        SessionError::Unauthenticated
        | SessionError::RefreshReused
        | SessionError::StepUpRequired
        | SessionError::IdentityMismatch
        | SessionError::UserInactive
        | SessionError::BootstrapRequired
        | SessionError::RegistrationClosed => ServiceError::Unauthorized,
        SessionError::Randomness => ServiceError::Internal("randomness"),
        SessionError::Database(_) => ServiceError::Internal("database"),
    }
}

impl Service {
    /// Enables product sign-in with `config` and the identity-provider `transport`.
    pub fn with_sign_in(
        mut self,
        config: SignInConfig,
        transport: Arc<dyn IdentityProviderTransport>,
    ) -> Self {
        self.sign_in = Some(Arc::new(SignInState {
            config,
            transport,
            pending: Mutex::new(HashMap::new()),
        }));
        self
    }

    fn sign_in_state(&self) -> Result<Arc<SignInState>, ServiceError> {
        self.sign_in.clone().ok_or(ServiceError::Unavailable)
    }

    /// `GET /v1/auth/authorize`: checks the client's request and returns the identity provider's authorization
    /// URL (answer `302`). Refusals are `400` and never redirect.
    pub fn begin_sign_in(&self, request: &AuthorizeRequest) -> Result<String, ServiceError> {
        let state = self.sign_in_state()?;
        if request.response_type != "code" {
            return Err(ServiceError::BadRequest("response_type must be code"));
        }
        if request.state.is_empty()
            || request.state.len() > MAX_CLIENT_STATE
            || !request.state.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(ServiceError::BadRequest(
                "state must be 1-512 printable ASCII characters",
            ));
        }
        let client = ClientRequest {
            redirect_uri: request.redirect_uri.clone(),
            code_challenge: request.code_challenge.clone(),
            code_challenge_method: request.code_challenge_method.clone(),
            device: Device {
                device_id: request.device_id.clone(),
                platform: request.platform.clone(),
            },
        };
        session::check_client_request(&state.config.client_redirect_uris, &client)
            .map_err(session_error)?;
        let bootstrap_code = match &request.bootstrap_code {
            None => None,
            Some(BootstrapCode(c)) if c.trim().is_empty() => None,
            Some(BootstrapCode(c))
                if c.len() > MAX_BOOTSTRAP_CODE || !c.bytes().all(|b| b.is_ascii_graphic()) =>
            {
                return Err(ServiceError::BadRequest(
                    "bootstrap_code must be at most 128 printable ASCII characters",
                ));
            }
            Some(BootstrapCode(c)) => Some(c.clone()),
        };
        let purpose = match request.prompt.as_deref() {
            None => LoginPurpose::SignIn,
            Some("login") => LoginPurpose::FreshSignIn,
            Some(_) => return Err(ServiceError::BadRequest("prompt must be login")),
        };
        let now = now_s();
        let (url, login) = oidc::begin(&state.config.provider, purpose, now)
            .map_err(|_| ServiceError::Internal("randomness"))?;
        let key = login.state().hash();
        let mut pending = state
            .pending
            .lock()
            .map_err(|_| ServiceError::Internal("pending_logins"))?;
        pending.retain(|_, p| now - p.started_at <= PENDING_LOGIN_TTL_S);
        if pending.len() >= MAX_PENDING_LOGINS {
            return Err(ServiceError::Unavailable);
        }
        pending.insert(
            key,
            Pending {
                login,
                client,
                client_state: request.state.clone(),
                bootstrap_code,
                started_at: now,
            },
        );
        Ok(url)
    }

    /// `GET /v1/auth/callback`: completes the login and returns the client's redirect URI with the one-time
    /// `code` (or an `error`) and the client's `state` (answer `302`). An unknown, used or expired `state` is
    /// `400`: there is no client to return to.
    pub async fn complete_sign_in(
        &self,
        callback: &CallbackRequest<'_>,
    ) -> Result<String, ServiceError> {
        let state = self.sign_in_state()?;
        let key = Secret::from_presented(callback.state).hash();
        let taken = state
            .pending
            .lock()
            .map_err(|_| ServiceError::Internal("pending_logins"))?
            .remove(&key);
        let Some(pending) = taken else {
            return Err(ServiceError::BadRequest("unknown or expired sign-in"));
        };
        let back = |params: &[(&str, &str)]| with_query(&pending.client.redirect_uri, params);
        let refused = |error: &str| back(&[("error", error), ("state", &pending.client_state)]);
        let now = now_s();
        let exchange = match pending.login.complete(
            Callback {
                state: Some(callback.state),
                code: callback.code,
                iss: callback.iss,
                error: callback.error,
            },
            now,
        ) {
            Ok(exchange) => exchange,
            Err(OidcError::ProviderDenied(_) | OidcError::LoginExpired) => {
                return Ok(refused("access_denied"));
            }
            Err(_) => return Ok(refused("server_error")),
        };
        let form = Zeroizing::new(exchange.token_request_form());
        let Ok(id_token) = state.transport.redeem(form).await else {
            return Ok(refused("server_error"));
        };
        let Ok(jwks) = state.transport.jwks().await else {
            return Ok(refused("server_error"));
        };
        let identity = match exchange.verify_id_token(&id_token, &jwks, now_s()) {
            Ok(identity) => identity,
            Err(OidcError::AuthenticationNotFresh) => return Ok(refused("access_denied")),
            Err(_) => return Ok(refused("server_error")),
        };
        let ids = SignInIds {
            code: new_id()?,
            user: UserId::from_uuid(new_id()?),
            organization: OrganizationId::from_uuid(new_id()?),
            membership: MembershipId::from_uuid(new_id()?),
        };
        let signed_in = session::sign_in(
            &self.pool,
            &state.config.policy,
            &state.config.client_redirect_uris,
            &SignInRequest {
                identity: &identity,
                client: &pending.client,
                defaults: &state.config.defaults,
                new_users: state.config.new_users,
                ids,
                bootstrap_code: pending.bootstrap_code.as_deref().map(String::as_str),
                now: now_s(),
            },
        )
        .await;
        match signed_in {
            Ok(s) => Ok(back(&[
                ("code", s.code.expose()),
                ("state", &pending.client_state),
            ])),
            Err(
                SessionError::UserInactive
                | SessionError::BootstrapRequired
                | SessionError::RegistrationClosed,
            ) => Ok(refused("access_denied")),
            Err(_) => Ok(refused("server_error")),
        }
    }

    /// `POST /v1/auth/token`: redeems a one-time code or rotates a refresh token. `idempotency_key` is the
    /// request's `Idempotency-Key`: the same grant retried with the same key after a lost answer (within
    /// `auth::session::RETRY_WINDOW_S`, while the lost pair is unused) gets a fresh pair in the same session instead
    /// of tripping reuse detection; the lost pair dies.
    pub async fn token(
        &self,
        grant: TokenGrant<'_>,
        idempotency_key: &str,
    ) -> Result<IssuedTokens, ServiceError> {
        let state = self.sign_in_state()?;
        if idempotency_key.is_empty() || idempotency_key.len() > MAX_IDEMPOTENCY_KEY {
            return Err(ServiceError::BadRequest(
                "Idempotency-Key must be 1-255 characters",
            ));
        }
        let policy = &state.config.policy;
        let now = now_s();
        let pair = match grant {
            TokenGrant::AuthorizationCode {
                code,
                code_verifier,
                redirect_uri,
            } => {
                session::exchange_code(
                    &self.pool,
                    policy,
                    &CodeRedemption {
                        code,
                        redirect_uri,
                        code_verifier,
                        session_id: new_id()?,
                        token_id: new_id()?,
                        idempotency_key: Some(idempotency_key),
                        now,
                    },
                )
                .await
            }
            TokenGrant::RefreshToken { refresh_token } => {
                session::refresh_with_key(
                    &self.pool,
                    policy,
                    refresh_token,
                    Some(idempotency_key),
                    new_id()?,
                    now,
                )
                .await
            }
        }
        .map_err(session_error)?;
        Ok(IssuedTokens {
            expires_in: (pair.access_expires_at - now).max(0),
            refresh_expires_in: (pair.refresh_expires_at - now).max(0),
            access_token: pair.access_token,
            refresh_token: pair.refresh_token,
        })
    }
}

/// The identity provider over HTTPS: the token endpoint (client authentication `client_secret_basic` when a
/// secret is configured, else a public client relying on PKCE) and the JWKS URI. TLS 1.2+ with certificate and
/// name verification against Mozilla's roots (plus operator-supplied private roots); HTTP/1.1, one connection per
/// request, bounded time and size. `Debug` never shows the secret.
#[derive(Clone)]
pub struct HttpsIdentityProvider {
    token_endpoint: url::Url,
    jwks_uri: url::Url,
    client_id: String,
    client_secret: Option<Zeroizing<String>>,
    public_roots: bool,
    extra_roots: Vec<CertificateDer<'static>>,
}

impl std::fmt::Debug for HttpsIdentityProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HttpsIdentityProvider")
            .field("token_endpoint", &self.token_endpoint.as_str())
            .field("jwks_uri", &self.jwks_uri.as_str())
            .field(
                "client_secret",
                &self.client_secret.as_ref().map(|_| "<redacted>"),
            )
            .finish_non_exhaustive()
    }
}

fn https_url(value: &str, what: &'static str) -> Result<url::Url, &'static str> {
    let url = url::Url::parse(value).map_err(|_| what)?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(what);
    }
    Ok(url)
}

impl HttpsIdentityProvider {
    /// A provider from its discovery values. Both URLs must be `https://` without credentials or fragment.
    pub fn new(
        token_endpoint: &str,
        jwks_uri: &str,
        client_id: &str,
        client_secret: Option<ClientSecret>,
    ) -> Result<Self, &'static str> {
        Ok(Self {
            token_endpoint: https_url(token_endpoint, "token endpoint must be an HTTPS URL")?,
            jwks_uri: https_url(jwks_uri, "JWKS URI must be an HTTPS URL")?,
            client_id: client_id.to_owned(),
            client_secret,
            public_roots: true,
            extra_roots: Vec::new(),
        })
    }

    /// Trusts only `roots` (a private CA; the tests' throwaway CA), not the public roots.
    pub fn with_only_roots(mut self, roots: Vec<CertificateDer<'static>>) -> Self {
        self.public_roots = false;
        self.extra_roots = roots;
        self
    }

    /// Adds the operator's private roots (`TOWHOM_OIDC_CA_FILE`, P16.17) to the public roots, never replacing them.
    pub fn with_extra_roots(mut self, roots: Vec<CertificateDer<'static>>) -> Self {
        self.extra_roots.extend(roots);
        self
    }

    /// Whether Mozilla's public root store is trusted.
    pub fn trusts_public_roots(&self) -> bool {
        self.public_roots
    }

    /// The roots trusted besides (or, with [`Self::with_only_roots`], instead of) the public store.
    pub fn extra_roots(&self) -> &[CertificateDer<'static>] {
        &self.extra_roots
    }

    fn connector(&self) -> Result<TlsConnector, IdpError> {
        let mut roots = RootCertStore::empty();
        if self.public_roots {
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        }
        for cert in &self.extra_roots {
            roots.add(cert.clone()).map_err(|_| IdpError::Unreachable)?;
        }
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut config = ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
            .map_err(|_| IdpError::Unreachable)?
            .with_root_certificates(roots)
            .with_no_client_auth();
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(TlsConnector::from(Arc::new(config)))
    }

    /// One HTTPS request; the status and at most `max` body bytes.
    async fn exchange(
        &self,
        url: &url::Url,
        method: hyper::Method,
        authorization: Option<Zeroizing<String>>,
        body: Option<Zeroizing<String>>,
        max: usize,
    ) -> Result<(u16, Bytes), IdpError> {
        let run = async {
            let host = url.host_str().ok_or(IdpError::Unreachable)?;
            let bare = host.trim_start_matches('[').trim_end_matches(']');
            let port = url.port_or_known_default().ok_or(IdpError::Unreachable)?;
            let tcp = tokio::net::TcpStream::connect((bare, port))
                .await
                .map_err(|_| IdpError::Unreachable)?;
            let name = ServerName::try_from(bare.to_owned()).map_err(|_| IdpError::Unreachable)?;
            let tls = self
                .connector()?
                .connect(name, tcp)
                .await
                .map_err(|_| IdpError::Unreachable)?;
            let (mut sender, conn) = http1::handshake::<_, Full<Bytes>>(TokioIo::new(tls))
                .await
                .map_err(|_| IdpError::Unreachable)?;
            let driver = tokio::spawn(async move {
                let _ = conn.await;
            });
            let mut path = url.path().to_owned();
            if let Some(q) = url.query() {
                path.push('?');
                path.push_str(q);
            }
            let authority = match url.port() {
                Some(p) => format!("{host}:{p}"),
                None => host.to_owned(),
            };
            let mut builder = hyper::Request::builder()
                .method(method)
                .uri(path)
                .header(header::HOST, authority)
                .header(header::ACCEPT, "application/json")
                .header(header::USER_AGENT, "ToWhom");
            if let Some(a) = &authorization {
                let mut v = header::HeaderValue::from_str(a).map_err(|_| IdpError::Malformed)?;
                v.set_sensitive(true);
                builder = builder.header(header::AUTHORIZATION, v);
            }
            let payload = match &body {
                Some(b) => {
                    builder =
                        builder.header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
                    Bytes::copy_from_slice(b.as_bytes())
                }
                None => Bytes::new(),
            };
            let request = builder
                .body(Full::new(payload))
                .map_err(|_| IdpError::Malformed)?;
            let response = sender
                .send_request(request)
                .await
                .map_err(|_| IdpError::Unreachable)?;
            let status = response.status().as_u16();
            let bytes = Limited::new(response.into_body(), max)
                .collect()
                .await
                .map_err(|_| IdpError::Malformed)?
                .to_bytes();
            driver.abort();
            Ok((status, bytes))
        };
        tokio::time::timeout(IDP_TIMEOUT, run)
            .await
            .map_err(|_| IdpError::Unreachable)?
    }

    fn basic_auth(&self) -> Option<Zeroizing<String>> {
        // RFC 6749 §2.3.1: both parts form-urlencoded before Base64.
        let secret = self.client_secret.as_ref()?;
        let mut pair = Zeroizing::new(String::new());
        query_escape(&mut pair, &self.client_id);
        pair.push(':');
        query_escape(&mut pair, secret);
        let mut value = Zeroizing::new(String::from("Basic "));
        base64::engine::general_purpose::STANDARD.encode_string(pair.as_bytes(), &mut value);
        Some(value)
    }
}

impl HttpsIdentityProvider {
    /// POSTs `form` to the token endpoint with client authentication; the status and at most `max` body bytes,
    /// whatever the status (mailbox OAuth classifies error answers, P8.13).
    pub(crate) async fn post_form(
        &self,
        form: Zeroizing<String>,
        max: usize,
    ) -> Result<(u16, Bytes), IdpError> {
        self.exchange(
            &self.token_endpoint,
            hyper::Method::POST,
            self.basic_auth(),
            Some(form),
            max,
        )
        .await
    }

    /// GETs the JWKS URI; the status and at most `max` body bytes.
    pub(crate) async fn get_jwks(&self, max: usize) -> Result<(u16, Bytes), IdpError> {
        self.exchange(&self.jwks_uri, hyper::Method::GET, None, None, max)
            .await
    }
}

impl IdentityProviderTransport for HttpsIdentityProvider {
    fn redeem(&self, form: Zeroizing<String>) -> IdpFuture<'_, Zeroizing<String>> {
        Box::pin(async move {
            let (status, body) = self
                .exchange(
                    &self.token_endpoint,
                    hyper::Method::POST,
                    self.basic_auth(),
                    Some(form),
                    MAX_TOKEN_RESPONSE,
                )
                .await?;
            if status != 200 {
                return Err(IdpError::Refused);
            }
            let doc: serde_json::Value =
                serde_json::from_slice(&body).map_err(|_| IdpError::Malformed)?;
            doc.get("id_token")
                .and_then(serde_json::Value::as_str)
                .map(|t| Zeroizing::new(t.to_owned()))
                .ok_or(IdpError::Malformed)
        })
    }

    fn jwks(&self) -> IdpFuture<'_, Jwks> {
        Box::pin(async move {
            let (status, body) = self
                .exchange(&self.jwks_uri, hyper::Method::GET, None, None, MAX_JWKS)
                .await?;
            if status != 200 {
                return Err(IdpError::Refused);
            }
            let text = std::str::from_utf8(&body).map_err(|_| IdpError::Malformed)?;
            Jwks::from_json(text).map_err(|_| IdpError::Malformed)
        })
    }
}
