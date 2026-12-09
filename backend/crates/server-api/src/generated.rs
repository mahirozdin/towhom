// SPDX-License-Identifier: AGPL-3.0-only
// generated from contracts/openapi.yaml by infra/scripts/openapi_gen.py — do not edit (I-16)
// Regenerate: npm run contracts:gen · check: npm run contracts:check
//! Wire types and a transport-agnostic client generated from `contracts/openapi.yaml` (I-16).
//!
//! The client is sans-IO: `<operation>_request` describes the HTTP request, the caller sends it with its
//! own transport, and `<operation>_decode` turns the response into the typed result or a [`ClientError`].

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

/// Version of the contract these types were generated from.
pub const API_VERSION: &str = "1.0.0";

/// Header names of the API conventions (blueprint §13.2).
pub mod headers {
    /// `ETag`
    pub const ETAG: &str = "ETag";
    /// `Idempotency-Key`
    pub const IDEMPOTENCY_KEY: &str = "Idempotency-Key";
    /// `If-Match`
    pub const IF_MATCH: &str = "If-Match";
    /// `Retry-After`
    pub const RETRY_AFTER: &str = "Retry-After";
    /// `X-Request-Id`
    pub const REQUEST_ID: &str = "X-Request-Id";
}

/// Opaque correlation ID, e.g. req_123.
pub type RequestId = String;

/// Machine-readable error code. Status mapping (§13.2): 403 scope_required, 409 conflict, 410 cursor_expired, 422 invalid_policy, 429 rate_limited (with Retry-After), 503 provider_unavailable; plus 400 bad_request, 401 unauthorized, 404 not_found and 500 internal. New codes are additive; clients treat an unknown code by its status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ErrorCode {
    /// `bad_request`
    #[serde(rename = "bad_request")]
    BadRequest,
    /// `unauthorized`
    #[serde(rename = "unauthorized")]
    Unauthorized,
    /// `scope_required`
    #[serde(rename = "scope_required")]
    ScopeRequired,
    /// `not_found`
    #[serde(rename = "not_found")]
    NotFound,
    /// `conflict`
    #[serde(rename = "conflict")]
    Conflict,
    /// `cursor_expired`
    #[serde(rename = "cursor_expired")]
    CursorExpired,
    /// `invalid_policy`
    #[serde(rename = "invalid_policy")]
    InvalidPolicy,
    /// `rate_limited`
    #[serde(rename = "rate_limited")]
    RateLimited,
    /// `internal`
    #[serde(rename = "internal")]
    Internal,
    /// `provider_unavailable`
    #[serde(rename = "provider_unavailable")]
    ProviderUnavailable,
}

impl ErrorCode {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ErrorCode::BadRequest => "bad_request",
            ErrorCode::Unauthorized => "unauthorized",
            ErrorCode::ScopeRequired => "scope_required",
            ErrorCode::NotFound => "not_found",
            ErrorCode::Conflict => "conflict",
            ErrorCode::CursorExpired => "cursor_expired",
            ErrorCode::InvalidPolicy => "invalid_policy",
            ErrorCode::RateLimited => "rate_limited",
            ErrorCode::Internal => "internal",
            ErrorCode::ProviderUnavailable => "provider_unavailable",
        }
    }

    /// HTTP status of this code (blueprint §13.2 status map).
    pub const fn status(self) -> u16 {
        match self {
            ErrorCode::BadRequest => 400,
            ErrorCode::Unauthorized => 401,
            ErrorCode::ScopeRequired => 403,
            ErrorCode::NotFound => 404,
            ErrorCode::Conflict => 409,
            ErrorCode::CursorExpired => 410,
            ErrorCode::InvalidPolicy => 422,
            ErrorCode::RateLimited => 429,
            ErrorCode::Internal => 500,
            ErrorCode::ProviderUnavailable => 503,
        }
    }
}

/// `ErrorBody` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorBody {
    /// `code`
    pub code: ErrorCode,
    /// Human-readable, never contains mail content or credentials.
    pub message: String,
    /// `retryable`
    pub retryable: bool,
    /// `request_id`
    pub request_id: RequestId,
}

/// Typed JSON error: {"error": {"code", "message", "retryable", "request_id"}}.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Error {
    /// `error`
    pub error: ErrorBody,
}

/// Server-side state of an asynchronous mutation. accepted never means delivered (provider_confirmed stays false until reconciled).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OperationStatus {
    /// `accepted`
    #[serde(rename = "accepted")]
    Accepted,
    /// `reconciled`
    #[serde(rename = "reconciled")]
    Reconciled,
    /// `conflict`
    #[serde(rename = "conflict")]
    Conflict,
    /// `failed`
    #[serde(rename = "failed")]
    Failed,
    /// `unknown_outcome`
    #[serde(rename = "unknown_outcome")]
    UnknownOutcome,
}

impl OperationStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            OperationStatus::Accepted => "accepted",
            OperationStatus::Reconciled => "reconciled",
            OperationStatus::Conflict => "conflict",
            OperationStatus::Failed => "failed",
            OperationStatus::UnknownOutcome => "unknown_outcome",
        }
    }
}

/// Returned by asynchronous mutations and GET /v1/operations/{id}.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Operation {
    /// `operation_id`
    pub operation_id: String,
    /// `status`
    pub status: OperationStatus,
    /// `provider_confirmed`
    pub provider_confirmed: bool,
    /// `revision`
    pub revision: i64,
    /// `request_id`
    pub request_id: RequestId,
}

/// `Health` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Health {
    /// `status`
    pub status: HealthStatus,
    /// Provider mode of the process, e.g. fake for the development stub.
    pub provider: String,
}

/// `InstanceIdentity` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InstanceIdentity {
    /// Display name of the instance shown during the handshake.
    pub name: String,
    /// True only for the official ToWhom cloud.
    pub official: bool,
}

/// `ApiVersions` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApiVersions {
    /// API version this server implements (semver, /v1 namespace).
    pub current: String,
    /// API minor versions this server still serves (current and previous).
    pub supported: Vec<String>,
}

/// Mobile push path (ADR-0013): official_relay (path A), operator_push (path B, self-built apps), none (path C, degraded background notifications).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MobilePushMode {
    /// `official_relay`
    #[serde(rename = "official_relay")]
    OfficialRelay,
    /// `operator_push`
    #[serde(rename = "operator_push")]
    OperatorPush,
    /// `none`
    #[serde(rename = "none")]
    None,
}

impl MobilePushMode {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            MobilePushMode::OfficialRelay => "official_relay",
            MobilePushMode::OperatorPush => "operator_push",
            MobilePushMode::None => "none",
        }
    }
}

/// `PushSupport` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PushSupport {
    /// The backend sends Web Push with its own VAPID key.
    pub web_push: bool,
    /// `mobile`
    pub mobile: MobilePushMode,
}

/// `Capabilities` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Capabilities {
    /// `instance`
    pub instance: InstanceIdentity,
    /// `api`
    pub api: ApiVersions,
    /// Feature flags this instance offers; additive, unknown values are ignored by clients.
    pub features: Vec<String>,
    /// `push`
    pub push: PushSupport,
}

/// `HealthStatus` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum HealthStatus {
    /// `ok`
    #[serde(rename = "ok")]
    Ok,
}

impl HealthStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            HealthStatus::Ok => "ok",
        }
    }
}

/// One operation of the contract: `operationId`, method, path template, scope (`x-scope`) and whether it
/// is public (`security: []`, no token).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OperationSpec {
    /// `operationId`.
    pub id: &'static str,
    /// HTTP method.
    pub method: &'static str,
    /// Path template.
    pub path: &'static str,
    /// Scope named by `x-scope`.
    pub scope: &'static str,
    /// `true` when the operation needs no token.
    pub public: bool,
}

/// An HTTP request to send with the caller's transport.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    /// HTTP method.
    pub method: &'static str,
    /// Path below the backend base URL.
    pub path: String,
    /// Headers to send (name, value).
    pub headers: Vec<(&'static str, String)>,
    /// Whether the bearer product token must be attached.
    pub authenticated: bool,
}

impl Request {
    /// Absolute URL below `base_url` (a trailing slash is ignored).
    pub fn url(&self, base_url: &str) -> String {
        format!("{}{}", base_url.trim_end_matches('/'), self.path)
    }
}

/// A received HTTP response, borrowed from the caller's transport.
#[derive(Debug, Clone, Copy)]
pub struct Response<'a> {
    /// HTTP status code.
    pub status: u16,
    /// Response headers (name, value); names compare case-insensitively.
    pub headers: &'a [(String, String)],
    /// Raw body bytes.
    pub body: &'a [u8],
}

impl Response<'_> {
    /// First header value with this name (case-insensitive).
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// A failed API call.
#[derive(Debug, Clone, PartialEq)]
pub enum ClientError {
    /// The typed JSON error of the contract.
    Api {
        /// HTTP status code.
        status: u16,
        /// The error body.
        error: ErrorBody,
        /// Seconds from `Retry-After` (429).
        retry_after: Option<u64>,
    },
    /// A response that does not match the contract.
    Unexpected {
        /// HTTP status code.
        status: u16,
        /// Why it did not match.
        reason: String,
    },
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ClientError::Api { status, error, .. } => {
                write!(f, "{status} {}: {}", error.code.as_str(), error.message)
            }
            ClientError::Unexpected { status, reason } => write!(f, "{status}: {reason}"),
        }
    }
}

impl std::error::Error for ClientError {}

fn decode<T: DeserializeOwned>(response: &Response<'_>) -> Result<T, ClientError> {
    let status = response.status;
    if (200..300).contains(&status) {
        return serde_json::from_slice(response.body).map_err(|e| ClientError::Unexpected {
            status,
            reason: format!("body does not match the contract: {e}"),
        });
    }
    match serde_json::from_slice::<Error>(response.body) {
        Ok(envelope) => Err(ClientError::Api {
            status,
            error: envelope.error,
            retry_after: response
                .header(headers::RETRY_AFTER)
                .and_then(|v| v.trim().parse().ok()),
        }),
        Err(_) => Err(ClientError::Unexpected {
            status,
            reason: "error response is not the typed JSON error".to_string(),
        }),
    }
}

/// Every operation of the contract. The server route table must declare an authorization for each
/// (cross-tenant harness, I-09); an operation without one fails the harness.
pub const OPERATIONS: &[OperationSpec] = &[
    OperationSpec {
        id: "getHealth",
        method: "GET",
        path: "/health",
        scope: "public",
        public: true,
    },
    OperationSpec {
        id: "getCapabilities",
        method: "GET",
        path: "/v1/capabilities",
        scope: "public",
        public: true,
    },
];

/// Process liveness. `GET /health` · scope `public`.
pub fn get_health_request(request_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/health".to_string(),
        headers: hdrs,
        authenticated: false,
    }
}

/// Decodes the response of [`get_health_request`].
pub fn get_health_decode(response: &Response<'_>) -> Result<Health, ClientError> {
    decode(response)
}

/// Capability and version handshake. `GET /v1/capabilities` · scope `public`.
pub fn get_capabilities_request(request_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/capabilities".to_string(),
        headers: hdrs,
        authenticated: false,
    }
}

/// Decodes the response of [`get_capabilities_request`].
pub fn get_capabilities_decode(response: &Response<'_>) -> Result<Capabilities, ClientError> {
    decode(response)
}
