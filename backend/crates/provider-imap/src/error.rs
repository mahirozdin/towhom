// SPDX-License-Identifier: AGPL-3.0-only
//! Typed IMAP failures. They carry no server text, host, mailbox name or credential (logs, I-06/I-10): a
//! server's free-form text can echo user data, so only stable codes leave this crate.

use std::fmt;

use egress::EgressError;
use provider_core::{ProviderError, ProviderErrorKind};

/// Adapter result.
pub type Result<T> = std::result::Result<T, ImapError>;

/// Why an IMAP operation failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ImapError {
    /// The SSRF guard refused or could not reach the host (P7.04).
    Egress(EgressError),
    /// The TLS handshake failed (untrusted or mismatched certificate, no common protocol, a plaintext
    /// server on an implicit-TLS port). Never followed by a plaintext attempt.
    TlsHandshake,
    /// STARTTLS mode, but the server does not advertise `STARTTLS`: the connection is closed before any
    /// credential is sent (no plaintext fallback).
    StartTlsUnavailable,
    /// The server answered `STARTTLS` with something other than a tagged `OK`.
    StartTlsRefused,
    /// Bytes arrived after the `STARTTLS` `OK` before the handshake (response injection, CVE-2011-0411 class).
    StartTlsInjection,
    /// A plaintext `PREAUTH` greeting: the session would be authenticated without TLS.
    PlaintextPreauth,
    /// The server greeted with `BYE` or closed the connection.
    ConnectionClosed,
    /// Reading or writing the socket failed.
    Io,
    /// No answer within the deadline.
    Timeout,
    /// A response line or literal exceeded its bound.
    ResponseTooLarge,
    /// The server sent something that is not valid IMAP.
    Protocol,
    /// The server is neither IMAP4rev1 nor IMAP4rev2.
    NotImap4,
    /// No usable login mechanism (`LOGINDISABLED` and no `AUTH=PLAIN`).
    NoLoginMechanism,
    /// Credentials rejected (`NO` to LOGIN/AUTHENTICATE, `[AUTHENTICATIONFAILED]`).
    AuthenticationFailed,
    /// The OAuth access token was refused (XOAUTH2 `401` challenge, or a `NO` to `AUTHENTICATE XOAUTH2`):
    /// refresh the token once and retry; a second refusal means the account must be reconnected (P8.05).
    TokenRejected,
    /// The token was accepted but IMAP is switched off for the mailbox or tenant (Microsoft "User is
    /// authenticated but not connected"): only the mailbox's admin can change it (P8.05).
    ImapDisabled,
    /// The account may not use IMAP (`[CONTACTADMIN]`, `[NOPERM]`, `[PRIVACYREQUIRED]`, admin-disabled IMAP).
    PermissionDenied,
    /// The server is throttling (`[LIMIT]`, `[INUSE]`, `[UNAVAILABLE]`).
    Throttled,
    /// The mailbox does not exist (`[NONEXISTENT]`), or the message an action names is in none it may use.
    NoSuchMailbox,
    /// The server refused to open one mailbox without saying that it does not exist (P20.12). Only that mailbox is
    /// affected: the connection stays, and nothing is known about what the mailbox holds.
    MailboxUnavailable,
    /// The server takes no message of this size (`[TOOBIG]`, or over its `APPENDLIMIT`, RFC 7889).
    MessageTooLarge,
    /// A command got `NO` for another reason.
    CommandRefused,
    /// A command got `BAD` (a client bug or a server that does not speak the extension).
    CommandRejected,
    /// The command needs a capability the server does not advertise.
    Unsupported,
    /// A mutation without a mailbox opened read-write by `select` (or a Gmail archive outside INBOX).
    NotSelected,
    /// The caller's keys belong to another UIDVALIDITY epoch of the selected mailbox: the UIDs may now name
    /// other messages, so nothing is changed (re-map first, ADR-0006).
    UidValidityMismatch,
    /// A request the adapter refuses before sending it (an invalid flag, an over-deep search, an archive
    /// with no target).
    InvalidRequest,
}

impl ImapError {
    /// Stable code for logs and API errors.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Egress(e) => e.code(),
            Self::TlsHandshake => "imap_tls_handshake",
            Self::StartTlsUnavailable => "imap_starttls_unavailable",
            Self::StartTlsRefused => "imap_starttls_refused",
            Self::StartTlsInjection => "imap_starttls_injection",
            Self::PlaintextPreauth => "imap_plaintext_preauth",
            Self::ConnectionClosed => "imap_connection_closed",
            Self::Io => "imap_io",
            Self::Timeout => "imap_timeout",
            Self::ResponseTooLarge => "imap_response_too_large",
            Self::Protocol => "imap_protocol",
            Self::NotImap4 => "imap_not_imap4",
            Self::NoLoginMechanism => "imap_no_login_mechanism",
            Self::AuthenticationFailed => "imap_authentication_failed",
            Self::TokenRejected => "imap_token_rejected",
            Self::ImapDisabled => "imap_disabled",
            Self::PermissionDenied => "imap_permission_denied",
            Self::Throttled => "imap_throttled",
            Self::NoSuchMailbox => "imap_no_such_mailbox",
            Self::MailboxUnavailable => "imap_mailbox_unavailable",
            Self::MessageTooLarge => "imap_message_too_large",
            Self::CommandRefused => "imap_command_refused",
            Self::CommandRejected => "imap_command_rejected",
            Self::Unsupported => "imap_unsupported",
            Self::NotSelected => "imap_not_selected",
            Self::UidValidityMismatch => "imap_uidvalidity_mismatch",
            Self::InvalidRequest => "imap_invalid_request",
        }
    }

    /// The connection was closed, broke or fell silent (P20.31): a new one may serve the same command.
    pub fn connection_lost(&self) -> bool {
        matches!(self, Self::ConnectionClosed | Self::Io | Self::Timeout)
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
            // A certificate or TLS-offer problem needs a person (fix the server or the settings); retrying
            // cannot help and falling back to plaintext is never allowed.
            Self::TlsHandshake
            | Self::StartTlsUnavailable
            | Self::StartTlsRefused
            | Self::StartTlsInjection
            | Self::PlaintextPreauth
            | Self::NoLoginMechanism => ProviderErrorKind::Permanent,
            Self::ConnectionClosed
            | Self::Io
            | Self::Timeout
            | Self::MailboxUnavailable
            | Self::Protocol
            | Self::ResponseTooLarge => ProviderErrorKind::Transient,
            Self::NotImap4 | Self::Unsupported => ProviderErrorKind::Unsupported,
            Self::AuthenticationFailed | Self::TokenRejected => ProviderErrorKind::Unauthorized,
            Self::ImapDisabled => ProviderErrorKind::PermissionDenied,
            Self::PermissionDenied => ProviderErrorKind::PermissionDenied,
            Self::Throttled => ProviderErrorKind::RateLimited,
            Self::NoSuchMailbox => ProviderErrorKind::NotFound,
            Self::MessageTooLarge => ProviderErrorKind::MessageTooLarge,
            Self::CommandRefused
            | Self::CommandRejected
            | Self::NotSelected
            | Self::InvalidRequest => ProviderErrorKind::Permanent,
            Self::UidValidityMismatch => ProviderErrorKind::CursorInvalid,
        }
    }
}

impl fmt::Display for ImapError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for ImapError {}

impl From<EgressError> for ImapError {
    fn from(e: EgressError) -> Self {
        Self::Egress(e)
    }
}

impl From<ImapError> for ProviderError {
    fn from(e: ImapError) -> Self {
        let err = ProviderError::new(e.kind()).with_code(e.code());
        if e.connection_lost() {
            err.as_connection_lost()
        } else {
            err
        }
    }
}
