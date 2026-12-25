// SPDX-License-Identifier: AGPL-3.0-only
//! Error taxonomy (blueprint §7.1 provider errors, §13.2 API errors; ADR-0006, ADR-0011).
//!
//! [`ProviderErrorKind`] is the closed set every adapter maps its failures to. Each kind has exactly
//! one [`RecoveryPolicy`] and one API mapping ([`ApiError`], codes from `contracts/openapi.yaml`
//! `ErrorCode`). `ambiguous_submission` is never retried automatically (no blind resend).
//! Error messages never carry mail content or credentials.

use std::fmt;

use crate::capability::Capability;
use crate::id::IdError;
use crate::mail::Revision;

/// Provider error taxonomy (blueprint §7.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ProviderErrorKind {
    /// Credentials rejected or expired.
    Unauthorized,
    /// Authenticated, but the account may not do this (ACL, admin policy, IMAP disabled).
    PermissionDenied,
    /// Throttled by the provider.
    RateLimited,
    /// The provider cursor is no longer valid (UIDVALIDITY change, `cannotCalculateChanges`).
    CursorInvalid,
    /// The object no longer exists at the provider.
    NotFound,
    /// The provider state changed under the command (JMAP `stateMismatch`).
    Conflict,
    /// Network or server hiccup; safe to retry.
    Transient,
    /// The provider lacks the capability.
    Unsupported,
    /// A submission may or may not have been delivered (no final reply after SMTP `DATA`).
    AmbiguousSubmission,
    /// The message is over the provider's size limit (P21.06): permanent, with a code of its own.
    MessageTooLarge,
    /// The provider rejected the request for good.
    Permanent,
}

/// All provider error kinds, for exhaustive tests.
pub const PROVIDER_ERROR_KINDS: [ProviderErrorKind; 11] = [
    ProviderErrorKind::Unauthorized,
    ProviderErrorKind::PermissionDenied,
    ProviderErrorKind::RateLimited,
    ProviderErrorKind::CursorInvalid,
    ProviderErrorKind::NotFound,
    ProviderErrorKind::Conflict,
    ProviderErrorKind::Transient,
    ProviderErrorKind::Unsupported,
    ProviderErrorKind::AmbiguousSubmission,
    ProviderErrorKind::MessageTooLarge,
    ProviderErrorKind::Permanent,
];

/// What the job system does with a provider error.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RecoveryPolicy {
    /// Retry with jittered exponential backoff.
    Backoff,
    /// Retry after the provider's `Retry-After` (or backoff when absent).
    RetryAfter,
    /// Drop the cursor and take a controlled snapshot of the scope, then continue.
    Resync,
    /// Stop the account's jobs and ask the user to re-authenticate.
    Reauthenticate,
    /// Re-read provider state, then re-apply the desired state.
    Reread,
    /// Reconcile against Sent by Message-ID; never resend automatically.
    Reconcile,
    /// Fail the action visibly; no automatic retry.
    Fail,
}

impl RecoveryPolicy {
    /// `true` when the system retries on its own.
    pub fn retries_automatically(self) -> bool {
        matches!(self, Self::Backoff | Self::RetryAfter | Self::Resync)
    }
}

impl ProviderErrorKind {
    /// The wire name used in the blueprint taxonomy (snake_case).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unauthorized => "unauthorized",
            Self::PermissionDenied => "permission_denied",
            Self::RateLimited => "rate_limited",
            Self::CursorInvalid => "cursor_invalid",
            Self::NotFound => "not_found",
            Self::Conflict => "conflict",
            Self::Transient => "transient",
            Self::Unsupported => "unsupported",
            Self::AmbiguousSubmission => "ambiguous_submission",
            Self::MessageTooLarge => "message_too_large",
            Self::Permanent => "permanent",
        }
    }

    /// Parses a wire name.
    pub fn parse(name: &str) -> Option<Self> {
        PROVIDER_ERROR_KINDS
            .into_iter()
            .find(|k| k.as_str() == name)
    }

    /// The one recovery policy of this kind.
    pub fn recovery(self) -> RecoveryPolicy {
        match self {
            Self::Unauthorized => RecoveryPolicy::Reauthenticate,
            Self::RateLimited => RecoveryPolicy::RetryAfter,
            Self::CursorInvalid => RecoveryPolicy::Resync,
            Self::Conflict => RecoveryPolicy::Reread,
            Self::Transient => RecoveryPolicy::Backoff,
            Self::AmbiguousSubmission => RecoveryPolicy::Reconcile,
            Self::PermissionDenied
            | Self::NotFound
            | Self::Unsupported
            | Self::MessageTooLarge
            | Self::Permanent => RecoveryPolicy::Fail,
        }
    }

    /// How the failure reaches an API client when it surfaces synchronously. Provider cursors and
    /// provider credentials never leak (I-03, I-10): a provider-side auth failure is the account's
    /// problem (`provider_unavailable`), not the caller's `401`.
    pub fn api_error(self) -> ApiError {
        let code = match self {
            Self::RateLimited => ApiErrorCode::RateLimited,
            Self::NotFound => ApiErrorCode::NotFound,
            Self::Conflict => ApiErrorCode::Conflict,
            Self::MessageTooLarge => ApiErrorCode::TooLarge,
            Self::Unsupported | Self::Permanent => ApiErrorCode::BadRequest,
            Self::Unauthorized
            | Self::PermissionDenied
            | Self::CursorInvalid
            | Self::Transient
            | Self::AmbiguousSubmission => ApiErrorCode::ProviderUnavailable,
        };
        ApiError {
            code,
            retryable: self.recovery().retries_automatically(),
        }
    }
}

impl fmt::Display for ProviderErrorKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// API error codes (`contracts/openapi.yaml` `ErrorCode`, blueprint §13.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ApiErrorCode {
    /// 400.
    BadRequest,
    /// 401.
    Unauthorized,
    /// 403.
    ScopeRequired,
    /// 404 (also for an ungranted or foreign resource: existence is never revealed).
    NotFound,
    /// 409.
    Conflict,
    /// 410.
    CursorExpired,
    /// 422.
    InvalidPolicy,
    /// 429 (with `Retry-After`).
    RateLimited,
    /// 500.
    Internal,
    /// 503.
    ProviderUnavailable,
    /// 401: a high-risk operation needs a recent authentication (step-up); the session stays valid.
    StepUpRequired,
    /// 401 from the token endpoint only: the user ended this session (sign-out, or from the device list); the client
    /// wipes its local store (P20.02, ADR-0029).
    SessionRevoked,
    /// 413: the message or attachment is over the stream size limit (P8.15).
    TooLarge,
    /// 409: a scheduled send of a draft that is not at the provider yet; nothing was recorded (P8.16).
    WaitingForSync,
    /// 403: AI is off for the organization, not configured, or no model can serve the request (P13.05).
    AiUnavailable,
    /// 403: the user has not consented to AI processing (P13.05).
    ConsentRequired,
    /// 402: the credit balance does not cover the request's reservation; nothing was sent (P13.05).
    InsufficientCredits,
    /// 409: continuing needs the user's permission to send the context to another provider or model (P13.05).
    NeedsPermission,
    /// 409: the caller owns a team organization that still has other members; an account deletion is refused until
    /// they are removed (owner decision KR44, P17.03).
    OwnerOfTeam,
}

/// All API error codes, for exhaustive tests.
pub const API_ERROR_CODES: [ApiErrorCode; 19] = [
    ApiErrorCode::BadRequest,
    ApiErrorCode::Unauthorized,
    ApiErrorCode::ScopeRequired,
    ApiErrorCode::NotFound,
    ApiErrorCode::Conflict,
    ApiErrorCode::CursorExpired,
    ApiErrorCode::InvalidPolicy,
    ApiErrorCode::RateLimited,
    ApiErrorCode::Internal,
    ApiErrorCode::ProviderUnavailable,
    ApiErrorCode::StepUpRequired,
    ApiErrorCode::SessionRevoked,
    ApiErrorCode::TooLarge,
    ApiErrorCode::WaitingForSync,
    ApiErrorCode::AiUnavailable,
    ApiErrorCode::ConsentRequired,
    ApiErrorCode::InsufficientCredits,
    ApiErrorCode::NeedsPermission,
    ApiErrorCode::OwnerOfTeam,
];

impl ApiErrorCode {
    /// The wire code.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::BadRequest => "bad_request",
            Self::Unauthorized => "unauthorized",
            Self::ScopeRequired => "scope_required",
            Self::NotFound => "not_found",
            Self::Conflict => "conflict",
            Self::CursorExpired => "cursor_expired",
            Self::InvalidPolicy => "invalid_policy",
            Self::RateLimited => "rate_limited",
            Self::Internal => "internal",
            Self::ProviderUnavailable => "provider_unavailable",
            Self::StepUpRequired => "step_up_required",
            Self::SessionRevoked => "session_revoked",
            Self::TooLarge => "too_large",
            Self::WaitingForSync => "waiting_for_sync",
            Self::AiUnavailable => "ai_unavailable",
            Self::ConsentRequired => "consent_required",
            Self::InsufficientCredits => "insufficient_credits",
            Self::NeedsPermission => "needs_permission",
            Self::OwnerOfTeam => "owner_of_team",
        }
    }

    /// The HTTP status (`x-status` in the contract).
    pub fn http_status(self) -> u16 {
        match self {
            Self::BadRequest => 400,
            Self::Unauthorized => 401,
            Self::ScopeRequired => 403,
            Self::NotFound => 404,
            Self::Conflict => 409,
            Self::CursorExpired => 410,
            Self::InvalidPolicy => 422,
            Self::RateLimited => 429,
            Self::Internal => 500,
            Self::ProviderUnavailable => 503,
            Self::StepUpRequired => 401,
            Self::SessionRevoked => 401,
            Self::TooLarge => 413,
            Self::WaitingForSync => 409,
            Self::AiUnavailable => 403,
            Self::ConsentRequired => 403,
            Self::InsufficientCredits => 402,
            Self::NeedsPermission => 409,
            Self::OwnerOfTeam => 409,
        }
    }
}

/// An API-facing error: code plus the `retryable` flag of the error body.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ApiError {
    /// Machine-readable code.
    pub code: ApiErrorCode,
    /// Whether retrying the same request may succeed.
    pub retryable: bool,
}

/// Domain rule violations.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DomainError {
    /// A malformed ID.
    InvalidId(IdError),
    /// `If-Match` named an old revision.
    StaleRevision {
        /// The stored revision.
        current: Revision,
        /// The revision the caller read.
        expected: Revision,
    },
    /// Same idempotency key, different payload.
    IdempotencyConflict,
    /// A non-human actor tried a move, delete or send without a human approval (I-08).
    ApprovalRequired,
    /// An illegal state-machine transition.
    InvalidTransition,
    /// The provider account lacks the capability.
    Unsupported(Capability),
    /// A message of another account would join the thread.
    CrossAccountThread,
    /// A provider key of another account was attached to the message.
    AccountMismatch,
    /// The message names a different thread.
    ThreadMismatch,
    /// A provider failure.
    Provider(ProviderErrorKind),
}

impl DomainError {
    /// The API mapping (blueprint §13.2).
    pub fn api_error(self) -> ApiError {
        let code = match self {
            Self::Provider(kind) => return kind.api_error(),
            Self::StaleRevision { .. } | Self::IdempotencyConflict | Self::InvalidTransition => {
                ApiErrorCode::Conflict
            }
            Self::ApprovalRequired => ApiErrorCode::ScopeRequired,
            Self::InvalidId(_)
            | Self::Unsupported(_)
            | Self::CrossAccountThread
            | Self::AccountMismatch
            | Self::ThreadMismatch => ApiErrorCode::BadRequest,
        };
        ApiError {
            code,
            retryable: false,
        }
    }
}

impl fmt::Display for DomainError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidId(e) => write!(f, "invalid id: {e}"),
            Self::StaleRevision { current, expected } => {
                write!(
                    f,
                    "stale revision: expected {}, current {}",
                    expected.0, current.0
                )
            }
            Self::IdempotencyConflict => {
                f.write_str("idempotency key reused with a different payload")
            }
            Self::ApprovalRequired => f.write_str("a human approval is required for this action"),
            Self::InvalidTransition => f.write_str("invalid state transition"),
            Self::Unsupported(c) => write!(f, "provider does not support {c:?}"),
            Self::CrossAccountThread => f.write_str("threads never span mailbox accounts"),
            Self::AccountMismatch => f.write_str("provider key belongs to another account"),
            Self::ThreadMismatch => f.write_str("message belongs to another thread"),
            Self::Provider(k) => write!(f, "provider error: {k}"),
        }
    }
}

impl std::error::Error for DomainError {}

impl From<IdError> for DomainError {
    fn from(e: IdError) -> Self {
        Self::InvalidId(e)
    }
}

impl From<ProviderErrorKind> for DomainError {
    fn from(k: ProviderErrorKind) -> Self {
        Self::Provider(k)
    }
}
