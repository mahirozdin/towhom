// SPDX-License-Identifier: AGPL-3.0-only
//! OAuth authorization-code flow for MCP clients (P14.12; blueprint §13.3, MCP 2025-06-18 authorization, OAuth 2.1,
//! RFC 7591, RFC 8414, RFC 8707, RFC 9207; ADR-0011, I-08, I-11).
//!
//! The tokens are ordinary agent grants for the `mcp` audience: a member consents in ToWhom's own client and the
//! grant is issued there exactly like `POST /v1/agent-grants` ([`Service::create_agent_grant`]), so the scope rule,
//! the account limit and the audit are the same (I-11). This module only moves the grant's one-time token to the
//! MCP client through the authorization-code exchange:
//!
//! 1. **register** ([`register_client`], RFC 7591): stateless public clients. The `client_id` is the registration
//!    itself (`twc_` + base64url JSON of the name and redirect URIs), so nothing is stored and a restart loses
//!    nothing; a client name is shown on the consent screen as the client's own, unverified claim. Redirect URIs are
//!    `https://` or loopback `http://` (RFC 8252), without a fragment.
//! 2. **authorize** ([`Service::begin_mcp_authorization`]): `response_type=code`, a registered `redirect_uri`, PKCE
//!    S256, the client's `state`, an optional `scope` (grantable scopes only) and an optional `resource` (one of the
//!    MCP endpoints). A bad client or redirect URI is `400` and never redirects; any later refusal redirects to the
//!    client with an OAuth `error`. The pending authorization lives in this process ([`PENDING_TTL_S`], single use,
//!    at most [`MAX_PENDING`]) keyed by the SHA-256 of a random request ID, and the browser goes to the consent
//!    screen with that ID. The endpoint is unauthenticated and clients are free to register, so one source (the
//!    request's [`McpAuthorizeRequest::source`]: an IPv4 address or an IPv6 `/64`) keeps at most
//!    [`MAX_PENDING_PER_SOURCE`] of them; the next is `429` with `Retry-After` until its oldest one expires
//!    (P14.23), so nobody fills the store and locks every other consent out.
//! 3. **consent** (first-party only: [`Service::mcp_authorization`], [`Service::decide_mcp_authorization`]): the
//!    signed-in member sees the client, its redirect host, the requested scopes (high-risk ones marked) and picks
//!    the mailboxes, the scopes (a subset of the request; with no requested scope any non-high-risk scope; a
//!    high-risk scope only when the client asked for it by name) and an expiry. Approving issues the grant and a
//!    one-time code ([`CODE_TTL_S`]) bound to the client, redirect URI and PKCE challenge; denying redirects with
//!    `access_denied`. Either way the pending authorization is used up.
//! 4. **token** ([`Service::redeem_mcp_code`]): `authorization_code` with the exact client, redirect URI and PKCE
//!    verifier answers the grant's token once. A code that was not redeemed in time leaves its grant issued but
//!    unused; the member sees and revokes it in Developer settings.
//!
//! Nothing here logs; no error carries a code, token or verifier. Pending authorizations and codes live in the
//! memory of the API process (sticky routing with several replicas, as for sign-in).

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};

use auth::pkce;
use auth::secret::Secret;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use domain::id::MailboxAccountId;
use serde::{Deserialize, Serialize};
use tenancy::scopes::{AGENT_SCOPES, Audience, is_grantable, is_high_risk};

use crate::agents::{NewAgentGrant, current_agent};
use crate::{Caller, Service, ServiceError, now_s};

/// Prefix of a stateless client ID.
pub const CLIENT_PREFIX: &str = "twc_";
/// Seconds a pending authorization waits for the member's decision.
pub const PENDING_TTL_S: i64 = 600;
/// Seconds an issued code may be redeemed.
pub const CODE_TTL_S: i64 = 60;
/// Most pending authorizations (and, separately, unredeemed codes) one process keeps.
pub const MAX_PENDING: usize = 10_000;
/// Most pending authorizations one source (an IPv4 address or an IPv6 `/64`) keeps (P14.23).
pub const MAX_PENDING_PER_SOURCE: usize = 30;
/// Most redirect URIs one client registers.
pub const MAX_REDIRECT_URIS: usize = 5;
/// Longest client name (characters).
pub const MAX_CLIENT_NAME: usize = 100;
/// Longest redirect URI (bytes).
pub const MAX_REDIRECT_URI: usize = 2000;
/// Longest client `state` (bytes).
pub const MAX_STATE: usize = 512;

/// What the instance serves the flow with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpOAuthConfig {
    /// The authorization server's issuer (the API's public origin, RFC 8414 / RFC 9207 `iss`).
    pub issuer: String,
    /// The consent screen of ToWhom's own client; the request ID is appended as `request`.
    pub consent_url: String,
    /// The MCP resource identifiers a client may name in `resource` (RFC 8707).
    pub resources: Vec<String>,
    /// The reverse proxies in front of the API whose `X-Forwarded-For` names the request's source for the
    /// per-source pending cap (`TOWHOM_TRUSTED_PROXIES`). Any other peer is its own source, whatever it sends: a
    /// LAN client reaching the listener directly cannot rotate its source (P14 review r1).
    pub trusted_proxies: Vec<IpBlock>,
}

/// An address block (`address/prefix`, or one address) for [`McpOAuthConfig::trusted_proxies`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct IpBlock {
    network: IpAddr,
    prefix: u8,
}

impl IpBlock {
    /// Loopback (`127.0.0.0/8` and `::1`): a proxy on the same host, the default when nothing is configured.
    pub const LOOPBACK: [IpBlock; 2] = [
        IpBlock {
            network: IpAddr::V4(std::net::Ipv4Addr::new(127, 0, 0, 0)),
            prefix: 8,
        },
        IpBlock {
            network: IpAddr::V6(std::net::Ipv6Addr::LOCALHOST),
            prefix: 128,
        },
    ];

    /// Parses `address` or `address/prefix` (IPv4 or IPv6); host bits are masked off.
    pub fn parse(text: &str) -> Result<Self, String> {
        let text = text.trim();
        let (addr, prefix) = match text.split_once('/') {
            Some((a, p)) => (a, Some(p)),
            None => (text, None),
        };
        let addr: IpAddr = addr
            .parse()
            .map_err(|_| "not an IP address or CIDR block".to_owned())?;
        let max = if addr.is_ipv4() { 32 } else { 128 };
        let prefix = match prefix {
            None => max,
            Some(p) => p
                .parse::<u8>()
                .ok()
                .filter(|p| *p <= max)
                .ok_or_else(|| "bad CIDR prefix length".to_owned())?,
        };
        Ok(Self {
            network: mask(addr, prefix),
            prefix,
        })
    }

    /// Whether `ip` (an IPv4-mapped IPv6 address counts as IPv4) is inside the block.
    pub fn contains(&self, ip: IpAddr) -> bool {
        let ip = ip.to_canonical();
        ip.is_ipv4() == self.network.is_ipv4() && mask(ip, self.prefix) == self.network
    }
}

fn mask(ip: IpAddr, prefix: u8) -> IpAddr {
    match ip {
        IpAddr::V4(v4) => {
            let bits = if prefix == 0 {
                0
            } else {
                u32::MAX << (32 - u32::from(prefix))
            };
            IpAddr::V4((u32::from(v4) & bits).into())
        }
        IpAddr::V6(v6) => {
            let bits = if prefix == 0 {
                0
            } else {
                u128::MAX << (128 - u32::from(prefix))
            };
            IpAddr::V6((u128::from(v6) & bits).into())
        }
    }
}

/// A registered (stateless) client.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpClient {
    /// The client's own name (unverified).
    #[serde(rename = "n")]
    pub name: String,
    /// Its exact redirect URIs.
    #[serde(rename = "r")]
    pub redirect_uris: Vec<String>,
}

/// `GET /oauth/authorize` as the client sent it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct McpAuthorizeRequest {
    /// `response_type` (must be `code`).
    pub response_type: String,
    /// The stateless client ID.
    pub client_id: String,
    /// One of the client's redirect URIs.
    pub redirect_uri: String,
    /// PKCE S256 challenge.
    pub code_challenge: String,
    /// `code_challenge_method` (must be `S256`).
    pub code_challenge_method: String,
    /// The client's state, returned unchanged.
    pub state: Option<String>,
    /// Space-separated scopes asked for.
    pub scope: Option<String>,
    /// RFC 8707 resource indicator.
    pub resource: Option<String>,
    /// The address the request came from (the transport's client address), for the per-source cap. `None` (no
    /// address known, e.g. an in-process call) is one shared source.
    pub source: Option<IpAddr>,
}

/// The unit [`MAX_PENDING_PER_SOURCE`] counts: an IPv4 address, or the `/64` of an IPv6 address (the smallest
/// block one subscriber usually holds; IPv4-mapped addresses are IPv4).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Source {
    Unknown,
    V4([u8; 4]),
    V6Net([u8; 8]),
}

impl Source {
    fn of(ip: Option<IpAddr>) -> Self {
        match ip.map(|ip| ip.to_canonical()) {
            None => Self::Unknown,
            Some(IpAddr::V4(v4)) => Self::V4(v4.octets()),
            Some(IpAddr::V6(v6)) => {
                let mut net = [0u8; 8];
                net.copy_from_slice(&v6.octets()[..8]);
                Self::V6Net(net)
            }
        }
    }
}

/// Where the browser goes after `GET /oauth/authorize` (both `302`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthorizeRedirect {
    /// The consent screen with the request ID.
    Consent(String),
    /// Back to the client with an OAuth error.
    Refused(String),
}

/// A pending authorization as the consent screen shows it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpAuthorizationView {
    /// The client's own (unverified) name.
    pub client_name: String,
    /// The redirect URI the code goes to.
    pub redirect_uri: String,
    /// The scopes asked for (empty: none named).
    pub requested_scopes: Vec<String>,
    /// The scopes the member may approve.
    pub grantable_scopes: Vec<String>,
    /// The resource named, if any.
    pub resource: Option<String>,
    /// When the request expires (Unix s).
    pub expires_at_s: i64,
}

/// The member's decision on the consent screen.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum McpDecision {
    /// Issue a grant with these limits.
    Approve {
        /// Scopes (a subset of [`McpAuthorizationView::grantable_scopes`]).
        scopes: Vec<String>,
        /// Mailboxes (each readable by the member).
        accounts: Vec<MailboxAccountId>,
        /// Optional expiry (Unix ms).
        expires_at_ms: Option<i64>,
    },
    /// Refuse.
    Deny,
}

/// An OAuth token-endpoint refusal (RFC 6749 §5.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenError {
    /// Missing or malformed parameter.
    InvalidRequest,
    /// Unknown, used or expired code, or a client, redirect URI or verifier that does not match.
    InvalidGrant,
    /// Not `authorization_code`.
    UnsupportedGrantType,
    /// The flow is not configured here.
    Unavailable,
}

impl TokenError {
    /// The OAuth `error` value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidRequest => "invalid_request",
            Self::InvalidGrant => "invalid_grant",
            Self::UnsupportedGrantType => "unsupported_grant_type",
            Self::Unavailable => "temporarily_unavailable",
        }
    }
}

/// The token endpoint's answer. `Debug` never shows the token.
#[derive(Debug)]
pub struct McpTokens {
    /// The agent grant's bearer token.
    pub access_token: Secret,
    /// The granted scopes.
    pub scopes: Vec<String>,
    /// Seconds until the grant expires, when it does.
    pub expires_in: Option<i64>,
}

struct Pending {
    client: McpClient,
    redirect_uri: String,
    code_challenge: String,
    state: Option<String>,
    requested: Vec<String>,
    resource: Option<String>,
    source: Source,
    started_at: i64,
}

struct IssuedCode {
    client_id: String,
    redirect_uri: String,
    code_challenge: String,
    token: Secret,
    scopes: Vec<String>,
    expires_at_ms: Option<i64>,
    issued_at: i64,
}

pub(crate) struct McpOAuthState {
    config: McpOAuthConfig,
    pending: Mutex<HashMap<[u8; 32], Pending>>,
    codes: Mutex<HashMap<[u8; 32], IssuedCode>>,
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
pub fn with_query(uri: &str, params: &[(&str, &str)]) -> String {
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

/// Whether `uri` may receive codes: `https://` with a host, or loopback `http://` (`127.0.0.1`, `[::1]`,
/// `localhost`), no fragment, no user info.
pub fn is_acceptable_redirect_uri(uri: &str) -> bool {
    if uri.len() > MAX_REDIRECT_URI || uri.chars().any(char::is_control) {
        return false;
    }
    let Ok(url) = url::Url::parse(uri) else {
        return false;
    };
    if url.fragment().is_some() || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str().filter(|h| !h.is_empty()) else {
        return false;
    };
    match url.scheme() {
        "https" => true,
        "http" => matches!(host, "127.0.0.1" | "[::1]" | "localhost"),
        _ => false,
    }
}

/// RFC 7591 registration: checks the name and redirect URIs and returns the stateless client ID.
pub fn register_client(client: &McpClient) -> Result<String, ServiceError> {
    let name = client.name.chars().count();
    if name == 0 || name > MAX_CLIENT_NAME || client.name.chars().any(char::is_control) {
        return Err(ServiceError::BadRequest(
            "client_name must be 1-100 characters",
        ));
    }
    if client.redirect_uris.is_empty() || client.redirect_uris.len() > MAX_REDIRECT_URIS {
        return Err(ServiceError::BadRequest("redirect_uris must list 1-5 URIs"));
    }
    if !client
        .redirect_uris
        .iter()
        .all(|u| is_acceptable_redirect_uri(u))
    {
        return Err(ServiceError::BadRequest(
            "redirect_uris must be https or loopback http URIs without a fragment",
        ));
    }
    let json = serde_json::to_vec(client).map_err(|_| ServiceError::Internal("client_id"))?;
    Ok(format!("{CLIENT_PREFIX}{}", URL_SAFE_NO_PAD.encode(json)))
}

/// Decodes and re-checks a stateless client ID.
pub fn decode_client(client_id: &str) -> Option<McpClient> {
    let raw = URL_SAFE_NO_PAD
        .decode(client_id.strip_prefix(CLIENT_PREFIX)?)
        .ok()?;
    let client: McpClient = serde_json::from_slice(&raw).ok()?;
    (register_client(&client).ok()? == client_id).then_some(client)
}

/// The scopes the member may approve for `requested`.
fn grantable(requested: &[String]) -> Vec<String> {
    if requested.is_empty() {
        AGENT_SCOPES.iter().map(|s| (*s).to_owned()).collect()
    } else {
        requested.to_vec()
    }
}

fn request_key(id: &str) -> [u8; 32] {
    Secret::from_presented(id).hash()
}

impl Service {
    /// Enables the MCP OAuth flow with `config`.
    pub fn with_mcp_oauth(mut self, config: McpOAuthConfig) -> Self {
        self.mcp_oauth = Some(Arc::new(McpOAuthState {
            config,
            pending: Mutex::new(HashMap::new()),
            codes: Mutex::new(HashMap::new()),
        }));
        self
    }

    /// The flow's settings, when it is served.
    pub fn mcp_oauth_config(&self) -> Option<&McpOAuthConfig> {
        self.mcp_oauth.as_deref().map(|s| &s.config)
    }

    fn mcp_oauth_state(&self) -> Result<Arc<McpOAuthState>, ServiceError> {
        self.mcp_oauth.clone().ok_or(ServiceError::Unavailable)
    }

    /// `GET /oauth/authorize`. A bad client or redirect URI is `400` (no redirect); any other refusal goes back to
    /// the client with an OAuth error; an acceptable request goes to the consent screen.
    pub fn begin_mcp_authorization(
        &self,
        request: &McpAuthorizeRequest,
    ) -> Result<AuthorizeRedirect, ServiceError> {
        let st = self.mcp_oauth_state()?;
        let client = decode_client(&request.client_id)
            .ok_or(ServiceError::BadRequest("unknown client_id"))?;
        if !client.redirect_uris.contains(&request.redirect_uri) {
            return Err(ServiceError::BadRequest(
                "redirect_uri is not registered for this client",
            ));
        }
        if let Some(s) = &request.state
            && (s.len() > MAX_STATE || !s.bytes().all(|b| b.is_ascii_graphic()))
        {
            return Err(ServiceError::BadRequest(
                "state must be at most 512 printable ASCII characters",
            ));
        }
        let refuse = |error: &str, description: &str| {
            let mut params = vec![("error", error), ("error_description", description)];
            if let Some(s) = &request.state {
                params.push(("state", s.as_str()));
            }
            params.push(("iss", st.config.issuer.as_str()));
            Ok(AuthorizeRedirect::Refused(with_query(
                &request.redirect_uri,
                &params,
            )))
        };
        if request.response_type != "code" {
            return refuse("unsupported_response_type", "response_type must be code");
        }
        if request.code_challenge_method != pkce::METHOD
            || !pkce::is_valid_challenge(&request.code_challenge)
        {
            return refuse("invalid_request", "PKCE S256 code_challenge is required");
        }
        if let Some(r) = &request.resource
            && !st.config.resources.contains(r)
        {
            return refuse("invalid_target", "resource is not served here");
        }
        let mut requested: Vec<String> = Vec::new();
        for s in request
            .scope
            .as_deref()
            .unwrap_or("")
            .split_ascii_whitespace()
        {
            if !is_grantable(s) {
                return refuse("invalid_scope", "a requested scope cannot be granted");
            }
            if !requested.iter().any(|r| r == s) {
                requested.push(s.to_owned());
            }
        }
        let id = Secret::generate("").map_err(|_| ServiceError::Internal("randomness"))?;
        let now = now_s();
        let mut pending = st
            .pending
            .lock()
            .map_err(|_| ServiceError::Internal("pending_mcp_authorizations"))?;
        pending.retain(|_, p| now - p.started_at <= PENDING_TTL_S);
        let source = Source::of(request.source);
        let (from_source, oldest) = pending
            .values()
            .filter(|p| p.source == source)
            .fold((0usize, now), |(n, oldest), p| {
                (n + 1, oldest.min(p.started_at))
            });
        if from_source >= MAX_PENDING_PER_SOURCE {
            // Free again when the oldest one of this source expires.
            let retry_after_s = (oldest + PENDING_TTL_S + 1 - now).max(1);
            return Err(ServiceError::RateLimited {
                retry_after_s: u64::try_from(retry_after_s).unwrap_or(1),
            });
        }
        if pending.len() >= MAX_PENDING {
            return Err(ServiceError::Unavailable);
        }
        pending.insert(
            id.hash(),
            Pending {
                client,
                redirect_uri: request.redirect_uri.clone(),
                code_challenge: request.code_challenge.clone(),
                state: request.state.clone(),
                requested,
                resource: request.resource.clone(),
                source,
                started_at: now,
            },
        );
        Ok(AuthorizeRedirect::Consent(with_query(
            &st.config.consent_url,
            &[("request", id.expose())],
        )))
    }

    /// `GET /v1/mcp-authorizations/{authorization_id}` (first-party): the pending authorization for the consent screen.
    /// Unknown, used or expired requests are `404`.
    pub async fn mcp_authorization(
        &self,
        caller: &Caller,
        request_id: &str,
    ) -> Result<McpAuthorizationView, ServiceError> {
        if current_agent().is_some() {
            return Err(ServiceError::ScopeRequired);
        }
        // A signed-in, active member of the request organization only (authorization before anything else).
        let auth = self
            .begin(caller, tenancy::authz::Permission::MailboxRead)
            .await?;
        self.charge(&auth, None)?;
        drop(auth);
        let st = self.mcp_oauth_state()?;
        let now = now_s();
        let pending = st
            .pending
            .lock()
            .map_err(|_| ServiceError::Internal("pending_mcp_authorizations"))?;
        let p = pending
            .get(&request_key(request_id))
            .filter(|p| now - p.started_at <= PENDING_TTL_S)
            .ok_or(ServiceError::NotFound)?;
        Ok(McpAuthorizationView {
            client_name: p.client.name.clone(),
            redirect_uri: p.redirect_uri.clone(),
            requested_scopes: p.requested.clone(),
            grantable_scopes: grantable(&p.requested),
            resource: p.resource.clone(),
            expires_at_s: p.started_at + PENDING_TTL_S,
        })
    }

    /// `POST /v1/mcp-authorizations/{authorization_id}/decide` (first-party): uses up the pending authorization and
    /// returns the client redirect (a code on approval, `access_denied` on denial). Approval issues an `mcp` agent
    /// grant of the caller exactly as `POST /v1/agent-grants` (same checks, same audit).
    pub async fn decide_mcp_authorization(
        &self,
        caller: &Caller,
        key: &str,
        trace_id: Option<&str>,
        request_id: &str,
        decision: &McpDecision,
    ) -> Result<String, ServiceError> {
        if current_agent().is_some() {
            return Err(ServiceError::ScopeRequired);
        }
        crate::actions::validate_key(key)?;
        // Authorization before anything else; the grant is then issued under its own check and transaction.
        let auth = self
            .begin(caller, tenancy::authz::Permission::MailboxRead)
            .await?;
        drop(auth);
        let st = self.mcp_oauth_state()?;
        let now = now_s();
        let p = {
            let mut pending = st
                .pending
                .lock()
                .map_err(|_| ServiceError::Internal("pending_mcp_authorizations"))?;
            let key = request_key(request_id);
            match pending.get(&key) {
                Some(p) if now - p.started_at <= PENDING_TTL_S => {}
                _ => return Err(ServiceError::NotFound),
            }
            // A scope outside the request is refused before the request is used up (the member can correct it).
            if let McpDecision::Approve { scopes, .. } = decision {
                let allowed = grantable(&pending[&key].requested);
                if scopes.iter().any(|s| !allowed.contains(s))
                    || scopes
                        .iter()
                        .any(|s| is_high_risk(s) && !pending[&key].requested.contains(s))
                {
                    return Err(ServiceError::BadRequest(
                        "scopes must be among the scopes the client asked for",
                    ));
                }
            }
            pending.remove(&key).ok_or(ServiceError::NotFound)?
        };
        let issuer = st.config.issuer.clone();
        let back = |p: &Pending, first: (&str, &str)| {
            let mut params = vec![first];
            if let Some(s) = &p.state {
                params.push(("state", s.as_str()));
            }
            params.push(("iss", issuer.as_str()));
            with_query(&p.redirect_uri, &params)
        };
        let (scopes, accounts, expires_at_ms) = match decision {
            McpDecision::Deny => {
                return Ok(back(&p, ("error", "access_denied")));
            }
            McpDecision::Approve {
                scopes,
                accounts,
                expires_at_ms,
            } => (scopes, accounts, expires_at_ms),
        };
        // The request is taken out first so two decisions cannot both issue a grant. When the grant is refused
        // (another tenant's account, an invalid grant, a reused key, a transient failure) nothing was issued: the
        // request goes back with its original start time, so the member can correct the decision instead of the
        // client restarting the whole OAuth flow.
        let issued = match self
            .create_agent_grant(
                caller,
                key,
                trace_id,
                &NewAgentGrant {
                    principal_id: p.client.name.clone(),
                    audience: Audience::Mcp,
                    scopes: scopes.clone(),
                    accounts: accounts.clone(),
                    expires_at_ms: *expires_at_ms,
                },
            )
            .await
        {
            Ok(issued) => issued,
            Err(e) => {
                if let Ok(mut pending) = st.pending.lock() {
                    pending.insert(request_key(request_id), p);
                }
                return Err(e);
            }
        };
        let code = Secret::generate("").map_err(|_| ServiceError::Internal("randomness"))?;
        {
            let mut codes = st
                .codes
                .lock()
                .map_err(|_| ServiceError::Internal("mcp_codes"))?;
            codes.retain(|_, c| now - c.issued_at <= CODE_TTL_S);
            if codes.len() >= MAX_PENDING {
                return Err(ServiceError::Unavailable);
            }
            codes.insert(
                code.hash(),
                IssuedCode {
                    client_id: register_client(&p.client)?,
                    redirect_uri: p.redirect_uri.clone(),
                    code_challenge: p.code_challenge.clone(),
                    token: issued.token,
                    scopes: issued.grant.scopes.clone(),
                    expires_at_ms: issued.grant.expires_at_ms,
                    issued_at: now,
                },
            );
        }
        Ok(back(&p, ("code", code.expose())))
    }

    /// `POST /oauth/token` with `grant_type=authorization_code`: answers the grant's token once for the exact
    /// client, redirect URI and PKCE verifier. The code is used up by the first attempt, right or wrong.
    pub fn redeem_mcp_code(
        &self,
        grant_type: Option<&str>,
        code: Option<&str>,
        client_id: Option<&str>,
        redirect_uri: Option<&str>,
        code_verifier: Option<&str>,
    ) -> Result<McpTokens, TokenError> {
        let st = self.mcp_oauth.clone().ok_or(TokenError::Unavailable)?;
        match grant_type {
            Some("authorization_code") => {}
            Some(_) => return Err(TokenError::UnsupportedGrantType),
            None => return Err(TokenError::InvalidRequest),
        }
        let (Some(code), Some(client_id), Some(redirect_uri), Some(verifier)) =
            (code, client_id, redirect_uri, code_verifier)
        else {
            return Err(TokenError::InvalidRequest);
        };
        let now = now_s();
        let taken = st
            .codes
            .lock()
            .map_err(|_| TokenError::Unavailable)?
            .remove(&Secret::from_presented(code).hash());
        let c = taken.ok_or(TokenError::InvalidGrant)?;
        if now - c.issued_at > CODE_TTL_S
            || c.client_id != client_id
            || c.redirect_uri != redirect_uri
            || !pkce::verify_s256(verifier, &c.code_challenge)
        {
            return Err(TokenError::InvalidGrant);
        }
        let expires_in = c.expires_at_ms.map(|e| ((e / 1000) - now).max(0));
        Ok(McpTokens {
            access_token: c.token,
            scopes: c.scopes,
            expires_in,
        })
    }
}
