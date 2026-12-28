// SPDX-License-Identifier: AGPL-3.0-only
//! Typed JMAP failures. They carry no server text, URL, host, id or credential (logs, I-06/I-10): a server's
//! `description` can echo user data, so only stable codes leave this crate.

use std::fmt;
use std::time::Duration;

use egress::EgressError;
use provider_core::{ProviderError, ProviderErrorKind};

/// Adapter result.
pub type Result<T> = std::result::Result<T, JmapError>;

/// A JMAP method-level error type (RFC 8620 §3.6.2, RFC 8621). Only the type, never the description.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MethodErrorType {
    /// `serverUnavailable`.
    ServerUnavailable,
    /// `serverFail`.
    ServerFail,
    /// `serverPartialFail`.
    ServerPartialFail,
    /// `unknownMethod`.
    UnknownMethod,
    /// `invalidArguments`.
    InvalidArguments,
    /// `invalidResultReference`.
    InvalidResultReference,
    /// `forbidden`.
    Forbidden,
    /// `accountNotFound`.
    AccountNotFound,
    /// `accountNotSupportedByMethod`.
    AccountNotSupportedByMethod,
    /// `accountReadOnly`.
    AccountReadOnly,
    /// `requestTooLarge`.
    RequestTooLarge,
    /// `cannotCalculateChanges`.
    CannotCalculateChanges,
    /// `stateMismatch`.
    StateMismatch,
    /// `tooManyChanges`.
    TooManyChanges,
    /// `unsupportedSort`.
    UnsupportedSort,
    /// `unsupportedFilter`.
    UnsupportedFilter,
    /// `anchorNotFound`.
    AnchorNotFound,
    /// Any other type.
    Other,
}

impl MethodErrorType {
    /// Maps the wire `type` string.
    pub fn parse(s: &str) -> Self {
        match s {
            "serverUnavailable" => Self::ServerUnavailable,
            "serverFail" => Self::ServerFail,
            "serverPartialFail" => Self::ServerPartialFail,
            "unknownMethod" => Self::UnknownMethod,
            "invalidArguments" => Self::InvalidArguments,
            "invalidResultReference" => Self::InvalidResultReference,
            "forbidden" => Self::Forbidden,
            "accountNotFound" => Self::AccountNotFound,
            "accountNotSupportedByMethod" => Self::AccountNotSupportedByMethod,
            "accountReadOnly" => Self::AccountReadOnly,
            "requestTooLarge" => Self::RequestTooLarge,
            "cannotCalculateChanges" => Self::CannotCalculateChanges,
            "stateMismatch" => Self::StateMismatch,
            "tooManyChanges" => Self::TooManyChanges,
            "unsupportedSort" => Self::UnsupportedSort,
            "unsupportedFilter" => Self::UnsupportedFilter,
            "anchorNotFound" => Self::AnchorNotFound,
            _ => Self::Other,
        }
    }

    /// Stable code.
    pub fn code(&self) -> &'static str {
        match self {
            Self::ServerUnavailable => "jmap_method_server_unavailable",
            Self::ServerFail => "jmap_method_server_fail",
            Self::ServerPartialFail => "jmap_method_server_partial_fail",
            Self::UnknownMethod => "jmap_method_unknown_method",
            Self::InvalidArguments => "jmap_method_invalid_arguments",
            Self::InvalidResultReference => "jmap_method_invalid_result_reference",
            Self::Forbidden => "jmap_method_forbidden",
            Self::AccountNotFound => "jmap_method_account_not_found",
            Self::AccountNotSupportedByMethod => "jmap_method_account_not_supported",
            Self::AccountReadOnly => "jmap_method_account_read_only",
            Self::RequestTooLarge => "jmap_method_request_too_large",
            Self::CannotCalculateChanges => "jmap_method_cannot_calculate_changes",
            Self::StateMismatch => "jmap_method_state_mismatch",
            Self::TooManyChanges => "jmap_method_too_many_changes",
            Self::UnsupportedSort => "jmap_method_unsupported_sort",
            Self::UnsupportedFilter => "jmap_method_unsupported_filter",
            Self::AnchorNotFound => "jmap_method_anchor_not_found",
            Self::Other => "jmap_method_error",
        }
    }
}

/// Why a JMAP operation failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum JmapError {
    /// The SSRF guard refused or could not reach the URL (P7.04), including a refused redirect.
    Egress(EgressError),
    /// The TLS handshake failed (untrusted or mismatched certificate, no common protocol). No plaintext.
    TlsHandshake,
    /// A non-`https` URL (session, discovered or template) — never contacted.
    InsecureUrl,
    /// A redirect to another origin that the caller did not allow credentials to follow.
    CrossOriginRedirect,
    /// The server closed the connection (or an EventSource stream ended).
    ConnectionClosed,
    /// Reading or writing the socket failed.
    Io,
    /// No answer (or no stream byte) within the deadline.
    Timeout,
    /// A response, event or blob exceeded its bound.
    ResponseTooLarge,
    /// Refused before sending: more calls, objects or bytes than the server's (or the engine's) limit.
    RequestTooLarge,
    /// The server sent something that is not valid HTTP/JSON/JMAP.
    Protocol,
    /// The session lacks `urn:ietf:params:jmap:core` or `…:mail`, or a primary mail account.
    NotJmap,
    /// The operation needs a capability the session does not advertise (submission, EventSource, upload).
    Unsupported,
    /// `401`: credentials rejected.
    Unauthorized,
    /// `403`: the account may not use this.
    Forbidden,
    /// `404` for the session or a blob.
    NotFound,
    /// `429`, `503` with `Retry-After`, or the request-level `limit` error. Seconds to wait when given.
    RateLimited(Option<u32>),
    /// `5xx`.
    ServerError,
    /// Another `4xx` or request-level problem (`unknownCapability`, `notJSON`, `notRequest`).
    RequestRejected,
    /// A method-level error the operation does not turn into an outcome.
    Method(MethodErrorType),
    /// A request the adapter refuses before sending it (an invalid id, keyword or argument).
    InvalidRequest,
}

impl JmapError {
    /// Stable code for logs and API errors.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Egress(e) => e.code(),
            Self::TlsHandshake => "jmap_tls_handshake",
            Self::InsecureUrl => "jmap_insecure_url",
            Self::CrossOriginRedirect => "jmap_cross_origin_redirect",
            Self::ConnectionClosed => "jmap_connection_closed",
            Self::Io => "jmap_io",
            Self::Timeout => "jmap_timeout",
            Self::ResponseTooLarge => "jmap_response_too_large",
            Self::RequestTooLarge => "jmap_request_too_large",
            Self::Protocol => "jmap_protocol",
            Self::NotJmap => "jmap_not_jmap",
            Self::Unsupported => "jmap_unsupported",
            Self::Unauthorized => "jmap_unauthorized",
            Self::Forbidden => "jmap_forbidden",
            Self::NotFound => "jmap_not_found",
            Self::RateLimited(_) => "jmap_rate_limited",
            Self::ServerError => "jmap_server_error",
            Self::RequestRejected => "jmap_request_rejected",
            Self::Method(m) => m.code(),
            Self::InvalidRequest => "jmap_invalid_request",
        }
    }

    /// The §7.1 taxonomy kind (one recovery policy each, ADR-0006).
    pub fn kind(&self) -> ProviderErrorKind {
        match self {
            Self::Egress(e) => match e {
                EgressError::DnsFailed
                | EgressError::DnsTimeout
                | EgressError::ConnectFailed
                | EgressError::NoAddress => ProviderErrorKind::Transient,
                _ => ProviderErrorKind::Permanent,
            },
            Self::TlsHandshake | Self::InsecureUrl | Self::CrossOriginRedirect => {
                ProviderErrorKind::Permanent
            }
            Self::ConnectionClosed
            | Self::Io
            | Self::Timeout
            | Self::Protocol
            | Self::ResponseTooLarge
            | Self::ServerError => ProviderErrorKind::Transient,
            Self::NotJmap | Self::Unsupported => ProviderErrorKind::Unsupported,
            Self::Unauthorized => ProviderErrorKind::Unauthorized,
            Self::Forbidden => ProviderErrorKind::PermissionDenied,
            Self::NotFound => ProviderErrorKind::NotFound,
            Self::RateLimited(_) => ProviderErrorKind::RateLimited,
            Self::RequestTooLarge | Self::RequestRejected | Self::InvalidRequest => {
                ProviderErrorKind::Permanent
            }
            Self::Method(m) => match m {
                MethodErrorType::ServerUnavailable
                | MethodErrorType::ServerFail
                | MethodErrorType::ServerPartialFail => ProviderErrorKind::Transient,
                MethodErrorType::Forbidden | MethodErrorType::AccountReadOnly => {
                    ProviderErrorKind::PermissionDenied
                }
                MethodErrorType::AccountNotFound => ProviderErrorKind::NotFound,
                MethodErrorType::CannotCalculateChanges | MethodErrorType::TooManyChanges => {
                    ProviderErrorKind::CursorInvalid
                }
                MethodErrorType::StateMismatch => ProviderErrorKind::Conflict,
                MethodErrorType::UnknownMethod
                | MethodErrorType::AccountNotSupportedByMethod
                | MethodErrorType::UnsupportedSort
                | MethodErrorType::UnsupportedFilter => ProviderErrorKind::Unsupported,
                _ => ProviderErrorKind::Permanent,
            },
        }
    }

    /// `Retry-After` in seconds, when the server gave one.
    pub fn retry_after(&self) -> Option<Duration> {
        match self {
            Self::RateLimited(Some(s)) => Some(Duration::from_secs(u64::from(*s))),
            _ => None,
        }
    }
}

impl fmt::Display for JmapError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for JmapError {}

impl From<EgressError> for JmapError {
    fn from(e: EgressError) -> Self {
        Self::Egress(e)
    }
}

impl From<JmapError> for ProviderError {
    fn from(e: JmapError) -> Self {
        let err = ProviderError::new(e.kind()).with_code(e.code());
        match e.retry_after() {
            Some(after) => err.with_retry_after(after),
            None => err,
        }
    }
}
