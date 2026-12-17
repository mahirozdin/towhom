// SPDX-License-Identifier: AGPL-3.0-only
//! The OAuth endpoints MCP clients use to obtain an `mcp` agent token (P14.12; MCP 2025-06-18 authorization,
//! OAuth 2.1, RFC 7591, RFC 8414, RFC 9207). The flow itself lives in [`service::mcp_oauth`]; this is its HTTP
//! transport, merged into the MCP router and served only when the composition root enabled the flow
//! (`Service::with_mcp_oauth`; otherwise every path here is `404`):
//!
//! * `GET /.well-known/oauth-authorization-server` — RFC 8414 metadata (code flow, PKCE S256, public clients,
//!   `iss` in the authorization response, the grantable scopes);
//! * `POST /oauth/register` — RFC 7591 registration of a public client (`201`, stateless `client_id`);
//! * `GET /oauth/authorize` — `302` to ToWhom's consent screen, or back to the client with an OAuth error; a bad
//!   client or redirect URI is `400` and never redirects; a source over its pending-authorization cap is `429`
//!   with `Retry-After` (P14.23). The source is the TCP peer ([`request_source`]); `X-Forwarded-For` counts only
//!   when that peer is a proxy on a private or loopback address;
//! * `POST /oauth/token` — `authorization_code` with the PKCE verifier; the answer (`Cache-Control: no-store`)
//!   carries the agent grant's token once.
//!
//! The consent decision itself is first-party REST (`decideMcpAuthorization`): an agent never approves its own
//! access. Nothing here logs; no error echoes a code, token or verifier.

use axum::Router;
use axum::body::Bytes;
use std::net::{IpAddr, SocketAddr};

use axum::Extension;
use axum::extract::{ConnectInfo, RawQuery, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::Deserialize;
use serde_json::{Value, json};
use service::mcp_oauth::{self, AuthorizeRedirect, McpAuthorizeRequest, McpClient};
use service::{Service, ServiceError};
use tenancy::scopes::{AGENT_SCOPES, HIGH_RISK_SCOPES};

/// RFC 8414 metadata path.
pub const AS_METADATA_PATH: &str = "/.well-known/oauth-authorization-server";
/// RFC 7591 registration endpoint path.
pub const REGISTER_PATH: &str = "/oauth/register";
/// Authorization endpoint path.
pub const AUTHORIZE_PATH: &str = "/oauth/authorize";
/// Token endpoint path.
pub const TOKEN_PATH: &str = "/oauth/token";
/// Largest registration or token request body.
pub const MAX_OAUTH_BODY: usize = 16 * 1024;

/// The OAuth routes over `service`.
pub fn router(service: Service) -> Router {
    Router::new()
        .route(AS_METADATA_PATH, get(metadata))
        .route(REGISTER_PATH, post(register))
        .route(AUTHORIZE_PATH, get(authorize))
        .route(TOKEN_PATH, post(token))
        .layer(axum::extract::DefaultBodyLimit::max(MAX_OAUTH_BODY))
        .with_state(service)
}

/// The issuer's RFC 8414 metadata.
pub fn metadata_document(issuer: &str) -> Value {
    let issuer = issuer.trim_end_matches('/');
    let scopes: Vec<&str> = AGENT_SCOPES
        .iter()
        .chain(HIGH_RISK_SCOPES)
        .copied()
        .collect();
    json!({
        "issuer": issuer,
        "authorization_endpoint": format!("{issuer}{AUTHORIZE_PATH}"),
        "token_endpoint": format!("{issuer}{TOKEN_PATH}"),
        "registration_endpoint": format!("{issuer}{REGISTER_PATH}"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none"],
        "authorization_response_iss_parameter_supported": true,
        "scopes_supported": scopes,
    })
}

fn oauth_error(status: StatusCode, error: &str, description: &str) -> Response {
    let mut res = (
        status,
        axum::Json(json!({ "error": error, "error_description": description })),
    )
        .into_response();
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

async fn metadata(State(service): State<Service>) -> Response {
    match service.mcp_oauth_config() {
        Some(c) => axum::Json(metadata_document(&c.issuer)).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
struct Registration {
    client_name: Option<String>,
    redirect_uris: Option<Vec<String>>,
    token_endpoint_auth_method: Option<String>,
    grant_types: Option<Vec<String>>,
    response_types: Option<Vec<String>>,
}

async fn register(State(service): State<Service>, body: Bytes) -> Response {
    if service.mcp_oauth_config().is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(r) = serde_json::from_slice::<Registration>(&body) else {
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_client_metadata",
            "malformed registration",
        );
    };
    if r.token_endpoint_auth_method
        .as_deref()
        .is_some_and(|m| m != "none")
        || r.grant_types.as_ref().is_some_and(|g| {
            g.iter()
                .any(|g| g != "authorization_code" && g != "refresh_token")
        })
        || r.response_types
            .as_ref()
            .is_some_and(|t| t.iter().any(|t| t != "code"))
    {
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_client_metadata",
            "only public clients of the authorization-code flow are registered",
        );
    }
    let client = McpClient {
        name: r.client_name.unwrap_or_default(),
        redirect_uris: r.redirect_uris.unwrap_or_default(),
    };
    match mcp_oauth::register_client(&client) {
        Ok(client_id) => (
            StatusCode::CREATED,
            axum::Json(json!({
                "client_id": client_id,
                "client_name": client.name,
                "redirect_uris": client.redirect_uris,
                "token_endpoint_auth_method": "none",
                "grant_types": ["authorization_code"],
                "response_types": ["code"],
            })),
        )
            .into_response(),
        Err(ServiceError::BadRequest(why)) if why.starts_with("redirect_uris") => {
            oauth_error(StatusCode::BAD_REQUEST, "invalid_redirect_uri", why)
        }
        Err(e) => oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_client_metadata",
            e.message(),
        ),
    }
}

fn form(raw: &[u8]) -> Vec<(String, String)> {
    url::form_urlencoded::parse(raw).into_owned().collect()
}

/// The single value of `name`; a repeated parameter counts as absent (RFC 6749 §3.1).
fn single<'a>(params: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let mut found = params.iter().filter(|(k, _)| k == name);
    let first = found.next()?;
    found.next().is_none().then_some(first.1.as_str())
}

/// Whether `ip` is where a reverse proxy in front of the API sits (loopback, private, unique-local or link-local).
fn is_proxy_address(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.is_unique_local() || v6.is_unicast_link_local(),
    }
}

/// The client address of a request for per-source limits: the TCP peer, or, when the peer is a proxy on a private
/// or loopback address, the right-most `X-Forwarded-For` entry (the address that proxy saw; earlier entries are
/// whatever the client sent). A public peer never chooses its source with the header. `None` without a peer.
pub fn request_source(peer: Option<SocketAddr>, headers: &HeaderMap) -> Option<IpAddr> {
    let peer = peer?.ip();
    if !is_proxy_address(peer) {
        return Some(peer);
    }
    let forwarded = headers
        .get_all("x-forwarded-for")
        .iter()
        .next_back()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit(',').next())
        .and_then(|v| v.trim().parse::<IpAddr>().ok());
    Some(forwarded.unwrap_or(peer))
}

async fn authorize(
    State(service): State<Service>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    if service.mcp_oauth_config().is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let params = form(query.unwrap_or_default().as_bytes());
    let get = |n: &str| single(&params, n).map(str::to_owned);
    let request = McpAuthorizeRequest {
        response_type: get("response_type").unwrap_or_default(),
        client_id: get("client_id").unwrap_or_default(),
        redirect_uri: get("redirect_uri").unwrap_or_default(),
        code_challenge: get("code_challenge").unwrap_or_default(),
        code_challenge_method: get("code_challenge_method").unwrap_or_default(),
        state: get("state"),
        scope: get("scope"),
        resource: get("resource"),
        source: request_source(peer.map(|Extension(ConnectInfo(a))| a), &headers),
    };
    match service.begin_mcp_authorization(&request) {
        Ok(AuthorizeRedirect::Consent(to) | AuthorizeRedirect::Refused(to)) => {
            match HeaderValue::from_str(&to) {
                Ok(v) => {
                    let mut res = StatusCode::FOUND.into_response();
                    res.headers_mut().insert(header::LOCATION, v);
                    res.headers_mut()
                        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                    res
                }
                Err(_) => oauth_error(StatusCode::BAD_REQUEST, "invalid_request", "bad redirect"),
            }
        }
        Err(ServiceError::BadRequest(why)) => {
            oauth_error(StatusCode::BAD_REQUEST, "invalid_request", why)
        }
        Err(ServiceError::RateLimited { retry_after_s }) => {
            let mut res = oauth_error(
                StatusCode::TOO_MANY_REQUESTS,
                "temporarily_unavailable",
                "too many pending authorizations from this address; try again later",
            );
            res.headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from(retry_after_s));
            res
        }
        Err(e) => oauth_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "temporarily_unavailable",
            e.message(),
        ),
    }
}

async fn token(State(service): State<Service>, body: Bytes) -> Response {
    if service.mcp_oauth_config().is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let params = form(&body);
    let get = |n: &str| single(&params, n);
    match service.redeem_mcp_code(
        get("grant_type"),
        get("code"),
        get("client_id"),
        get("redirect_uri"),
        get("code_verifier"),
    ) {
        Ok(t) => {
            let mut doc = json!({
                "access_token": t.access_token.expose(),
                "token_type": "Bearer",
                "scope": t.scopes.join(" "),
            });
            if let Some(e) = t.expires_in {
                doc["expires_in"] = json!(e);
            }
            let mut res = axum::Json(doc).into_response();
            res.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            res
        }
        Err(e) => {
            let status = if e == mcp_oauth::TokenError::Unavailable {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::BAD_REQUEST
            };
            oauth_error(status, e.as_str(), "the token request was refused")
        }
    }
}
