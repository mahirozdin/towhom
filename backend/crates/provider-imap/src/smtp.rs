// SPDX-License-Identifier: AGPL-3.0-only
//! SMTP submission (P7.08, blueprint §7.5, ADR-0006, `.claude/rules/sync-send.md`).
//!
//! * **Transport:** submission on 587 with STARTTLS or 465 with implicit TLS ([`SmtpServer`]); the host goes
//!   through the SSRF guard and the socket opens only to the pinned addresses. [`Security`] has no plaintext
//!   variant. A STARTTLS server that does not offer it, refuses it or sends bytes after its `220` is refused
//!   before any credential is written; the extensions are re-read with `EHLO` over TLS (pre-TLS ones are
//!   discarded). Port 25 (relay) is refused before any lookup.
//! * **Extensions:** `SIZE` (checked before `MAIL`), `8BITMIME` (`BODY=8BITMIME` for an 8-bit body),
//!   `SMTPUTF8` (UTF-8 headers or addresses); a message that needs one the server lacks is refused before
//!   anything is sent, never down-converted.
//! * **Message:** [`OutgoingMessage::prepare`] demands exactly one `Message-ID` (the stable one from
//!   [`stable_message_id`], derived from the submission's operation id, so every rebuild and retry of the same
//!   send carries the same id and reconcile can find it), CRLF-only line ends (a bare CR or LF is refused:
//!   SMTP smuggling) and lines of at most 998 octets; it removes every `Bcc:`/`Resent-Bcc:` field — blind
//!   recipients exist only in the [`Envelope`].
//! * **DATA boundary:** the payload is dot-stuffed and written; a failure while writing it is a definite
//!   "not sent" (the server never saw the end-of-data marker). From the moment the marker is written, a
//!   missing, cut or unreadable final reply is [`SmtpError::Ambiguous`] (`ambiguous_submission`): the caller
//!   reconciles against Sent by Message-ID ([`crate::ImapSession::reconcile_submission`]) and never retries
//!   blindly. A `4xx`/`5xx` final reply is a definite rejection.
//!
//! Errors are stable codes with the numeric reply code at most — never the server's text, a host, an address
//! or a credential (I-06/I-10).

use std::fmt;
use std::time::Duration;

use domain::id::OperationId;
use domain::mail::normalize_message_id;
use egress::{EgressError, EgressGuard, Resolve};
use provider_core::{ProviderError, ProviderErrorKind};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

use crate::session::{Credentials, OAuthBearer, Security, base64, xoauth2_challenge_is_401};
use crate::tls::{TlsTrust, handshake};

/// SMTP result.
pub type SmtpResult<T> = std::result::Result<T, SmtpError>;

/// Where in the SMTP dialogue a reply code refused the request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SmtpStage {
    /// The server's greeting (`554`, `421`).
    Greeting,
    /// `EHLO`.
    Ehlo,
    /// `AUTH`.
    Auth,
    /// `MAIL FROM`.
    MailFrom,
    /// `RCPT TO` (the whole submission is abandoned; nothing is sent to anybody).
    RcptTo,
    /// `DATA` (before the payload).
    Data,
    /// The final reply after the end-of-data marker: a definite rejection, nothing was accepted.
    EndOfData,
}

impl SmtpStage {
    fn code(self) -> &'static str {
        match self {
            Self::Greeting => "greeting",
            Self::Ehlo => "ehlo",
            Self::Auth => "auth",
            Self::MailFrom => "mail_from",
            Self::RcptTo => "rcpt_to",
            Self::Data => "data",
            Self::EndOfData => "end_of_data",
        }
    }
}

/// Why an SMTP operation failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SmtpError {
    /// The SSRF guard refused or could not reach the host (P7.04).
    Egress(EgressError),
    /// Port 25 is relay, never submission: refused before any lookup.
    RelayPortRefused,
    /// The TLS handshake failed; never followed by a plaintext attempt.
    TlsHandshake,
    /// STARTTLS mode, but the server does not advertise `STARTTLS`.
    StartTlsUnavailable,
    /// The server answered `STARTTLS` with something other than `220`.
    StartTlsRefused,
    /// Bytes arrived after the `220` to `STARTTLS` before the handshake (response injection).
    StartTlsInjection,
    /// The server closed the connection.
    ConnectionClosed,
    /// Reading or writing the socket failed. Before the end-of-data marker this is a definite "not sent".
    Io,
    /// No answer within the deadline (before the end-of-data marker: not sent).
    Timeout,
    /// A reply line or a multi-line reply exceeded its bound.
    ResponseTooLarge,
    /// The server sent something that is not an SMTP reply.
    Protocol,
    /// The server does not speak ESMTP (`EHLO` refused): submission needs `AUTH`.
    NotEsmtp,
    /// No usable `AUTH` mechanism (`PLAIN` or `LOGIN`) is offered.
    NoLoginMechanism,
    /// `submit` before a successful `login`.
    NotAuthenticated,
    /// The OAuth access token was refused (`XOAUTH2` `401` challenge or `535`): refresh once and retry; a
    /// second refusal means the account must be reconnected (P8.05).
    TokenRejected,
    /// SMTP AUTH is switched off for the mailbox or tenant (Microsoft `5.7.139` "SmtpClientAuthentication is
    /// disabled"): sending is unavailable until the admin enables it; no Graph fallback (ADR-0009).
    SmtpAuthDisabled,
    /// An envelope address is not a valid mailbox (control characters, angle brackets, no `@`, too long).
    InvalidAddress,
    /// The envelope has no recipient or too many.
    InvalidEnvelope,
    /// The message is not submittable as is (bare CR/LF, NUL, a line over 998 octets, malformed header).
    InvalidMessage,
    /// The message has no `Message-ID` (or more than one): it could never be reconciled.
    MissingMessageId,
    /// UTF-8 headers or addresses, but the server lacks `SMTPUTF8`.
    SmtpUtf8Unsupported,
    /// An 8-bit body, but the server lacks `8BITMIME`.
    EightBitUnsupported,
    /// The message is larger than the server's `SIZE` limit, or the server refused it for its size (P21.06).
    TooLarge,
    /// A reply code refused the request at `stage`. Nothing was accepted.
    Rejected {
        /// Where.
        stage: SmtpStage,
        /// The three-digit reply code.
        code: u16,
    },
    /// The end-of-data marker was (or may have been) written and no final reply was read: the message may
    /// or may not have been accepted. Reconcile against Sent by Message-ID; never resend blindly.
    Ambiguous,
}

impl SmtpError {
    /// Stable code for logs and API errors.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Egress(e) => e.code(),
            Self::RelayPortRefused => "smtp_relay_port_refused",
            Self::TlsHandshake => "smtp_tls_handshake",
            Self::StartTlsUnavailable => "smtp_starttls_unavailable",
            Self::StartTlsRefused => "smtp_starttls_refused",
            Self::StartTlsInjection => "smtp_starttls_injection",
            Self::ConnectionClosed => "smtp_connection_closed",
            Self::Io => "smtp_io",
            Self::Timeout => "smtp_timeout",
            Self::ResponseTooLarge => "smtp_response_too_large",
            Self::Protocol => "smtp_protocol",
            Self::NotEsmtp => "smtp_not_esmtp",
            Self::NoLoginMechanism => "smtp_no_login_mechanism",
            Self::NotAuthenticated => "smtp_not_authenticated",
            Self::TokenRejected => "smtp_token_rejected",
            Self::SmtpAuthDisabled => "smtp_auth_disabled",
            Self::InvalidAddress => "smtp_invalid_address",
            Self::InvalidEnvelope => "smtp_invalid_envelope",
            Self::InvalidMessage => "smtp_invalid_message",
            Self::MissingMessageId => "smtp_missing_message_id",
            Self::SmtpUtf8Unsupported => "smtp_smtputf8_unsupported",
            Self::EightBitUnsupported => "smtp_8bitmime_unsupported",
            Self::TooLarge => "smtp_too_large",
            Self::Rejected { .. } => "smtp_rejected",
            Self::Ambiguous => "ambiguous_submission",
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
            Self::RelayPortRefused
            | Self::TlsHandshake
            | Self::StartTlsUnavailable
            | Self::StartTlsRefused
            | Self::StartTlsInjection
            | Self::NoLoginMechanism
            | Self::NotAuthenticated
            | Self::InvalidAddress
            | Self::InvalidEnvelope
            | Self::InvalidMessage
            | Self::MissingMessageId => ProviderErrorKind::Permanent,
            Self::TooLarge => ProviderErrorKind::MessageTooLarge,
            Self::ConnectionClosed
            | Self::Io
            | Self::Timeout
            | Self::ResponseTooLarge
            | Self::Protocol => ProviderErrorKind::Transient,
            Self::TokenRejected => ProviderErrorKind::Unauthorized,
            Self::SmtpAuthDisabled => ProviderErrorKind::PermissionDenied,
            Self::NotEsmtp | Self::SmtpUtf8Unsupported | Self::EightBitUnsupported => {
                ProviderErrorKind::Unsupported
            }
            Self::Rejected { stage, code } => match (stage, code) {
                (SmtpStage::Auth, 535) => ProviderErrorKind::Unauthorized,
                (SmtpStage::Auth, 530 | 534 | 538) => ProviderErrorKind::PermissionDenied,
                (_, 400..=499) => ProviderErrorKind::Transient,
                _ => ProviderErrorKind::Permanent,
            },
            Self::Ambiguous => ProviderErrorKind::AmbiguousSubmission,
        }
    }

    /// The reply code of a [`SmtpError::Rejected`].
    pub fn reply_code(&self) -> Option<u16> {
        match self {
            Self::Rejected { code, .. } => Some(*code),
            _ => None,
        }
    }
}

impl fmt::Display for SmtpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Rejected { stage, code } => write!(f, "smtp_rejected({}, {code})", stage.code()),
            _ => f.write_str(self.code()),
        }
    }
}

impl std::error::Error for SmtpError {}

impl From<EgressError> for SmtpError {
    fn from(e: EgressError) -> Self {
        Self::Egress(e)
    }
}

impl From<SmtpError> for ProviderError {
    fn from(e: SmtpError) -> Self {
        ProviderError::new(e.kind())
            .with_code(e.code())
            .from_source(provider_core::ErrorSource::Submission)
    }
}

/// A user-supplied submission server. The host goes through the SSRF guard on every connect.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct SmtpServer {
    /// DNS name or IP literal; also the TLS server name.
    pub host: String,
    /// TCP port (never 25).
    pub port: u16,
    /// Implicit TLS (465) or STARTTLS (587).
    pub security: Security,
}

impl SmtpServer {
    /// Submission on 587 with STARTTLS.
    pub fn submission(host: impl Into<String>) -> Self {
        Self {
            host: host.into(),
            port: 587,
            security: Security::StartTls,
        }
    }

    /// Submission over implicit TLS on 465.
    pub fn submissions(host: impl Into<String>) -> Self {
        Self {
            host: host.into(),
            port: 465,
            security: Security::ImplicitTls,
        }
    }
}

/// Size and time bounds of one SMTP connection (engineering defaults; RFC 5321 §4.5.3 for the minimums).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SmtpConfig {
    /// The name sent in `EHLO`. Default: an address literal that reveals nothing about the deployment.
    pub helo_name: String,
    /// Longest reply line in octets.
    pub max_line: usize,
    /// Most lines of one multi-line reply.
    pub max_lines: usize,
    /// TCP connect, TLS handshake, greeting and `EHLO` together.
    pub connect_timeout: Duration,
    /// One command to its reply.
    pub command_timeout: Duration,
    /// Writing the payload, and waiting for the final reply after the marker (RFC 5321: 10 minutes).
    pub data_timeout: Duration,
}

impl Default for SmtpConfig {
    fn default() -> Self {
        Self {
            helo_name: "[127.0.0.1]".into(),
            max_line: 4096,
            max_lines: 256,
            connect_timeout: Duration::from_secs(30),
            command_timeout: Duration::from_secs(300),
            data_timeout: Duration::from_secs(600),
        }
    }
}

/// The `EHLO` keywords of a server (read over TLS).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SmtpExtensions {
    /// `(KEYWORD upper-case, parameters)`.
    keywords: Vec<(String, String)>,
}

impl SmtpExtensions {
    fn from_reply(lines: &[Vec<u8>]) -> Self {
        // The first line is the server's greeting name, not a keyword.
        let keywords = lines
            .iter()
            .skip(1)
            .filter_map(|l| {
                let text = String::from_utf8_lossy(l);
                let mut it = text.trim().splitn(2, [' ', '=']);
                let kw = it.next()?.trim();
                if kw.is_empty() || !kw.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
                    return None;
                }
                Some((
                    kw.to_ascii_uppercase(),
                    it.next().unwrap_or("").trim().to_owned(),
                ))
            })
            .collect();
        Self { keywords }
    }

    fn params(&self, keyword: &str) -> Option<&str> {
        self.keywords
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(keyword))
            .map(|(_, p)| p.as_str())
    }

    /// Whether the server advertises `keyword`.
    pub fn has(&self, keyword: &str) -> bool {
        self.params(keyword).is_some()
    }

    /// The `SIZE` limit in octets; `None` when not advertised or `0` (no fixed limit, RFC 1870).
    pub fn size_limit(&self) -> Option<u64> {
        self.params("SIZE")
            .and_then(|p| p.split_whitespace().next())
            .and_then(|n| n.parse().ok())
            .filter(|n| *n > 0)
    }

    /// `SMTPUTF8` (RFC 6531).
    pub fn smtputf8(&self) -> bool {
        self.has("SMTPUTF8")
    }

    /// `8BITMIME` (RFC 6152).
    pub fn eight_bit_mime(&self) -> bool {
        self.has("8BITMIME")
    }

    /// Whether `AUTH` offers `mechanism`.
    pub fn auth(&self, mechanism: &str) -> bool {
        self.params("AUTH").is_some_and(|p| {
            p.split_whitespace()
                .any(|m| m.eq_ignore_ascii_case(mechanism))
        })
    }

    /// Every advertised keyword (upper-case).
    pub fn keywords(&self) -> impl Iterator<Item = &str> {
        self.keywords.iter().map(|(k, _)| k.as_str())
    }
}

/// Most recipients in one envelope (engineering bound; RFC 5321 only requires servers to take 100).
pub const MAX_RECIPIENTS: usize = 1000;

fn valid_address(addr: &str) -> bool {
    let Some(at) = addr.rfind('@') else {
        return false;
    };
    at > 0
        && at < addr.len() - 1
        && addr.len() <= 320
        && !addr
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '<' | '>'))
}

/// The SMTP envelope: reverse path and every forward path (To, Cc **and Bcc**). Blind recipients exist only
/// here. `Debug` redacts the addresses.
#[derive(Clone, PartialEq, Eq)]
pub struct Envelope {
    from: String,
    recipients: Vec<String>,
}

impl Envelope {
    /// Validates the addresses and drops exact duplicates (case-insensitive), keeping the first order.
    pub fn new<I, S>(from: impl Into<String>, recipients: I) -> SmtpResult<Self>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let from = from.into();
        if !valid_address(&from) {
            return Err(SmtpError::InvalidAddress);
        }
        let mut out: Vec<String> = Vec::new();
        for r in recipients {
            let r = r.into();
            if !valid_address(&r) {
                return Err(SmtpError::InvalidAddress);
            }
            if !out.iter().any(|o| o.to_lowercase() == r.to_lowercase()) {
                out.push(r);
            }
            if out.len() > MAX_RECIPIENTS {
                return Err(SmtpError::InvalidEnvelope);
            }
        }
        if out.is_empty() {
            return Err(SmtpError::InvalidEnvelope);
        }
        Ok(Self {
            from,
            recipients: out,
        })
    }

    /// Number of forward paths.
    pub fn recipient_count(&self) -> usize {
        self.recipients.len()
    }

    fn needs_smtputf8(&self) -> bool {
        !self.from.is_ascii() || self.recipients.iter().any(|r| !r.is_ascii())
    }
}

impl fmt::Debug for Envelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Envelope(<redacted>, {} recipients)",
            self.recipients.len()
        )
    }
}

/// The `Message-ID` of a submission, derived from its operation id (`<operation-uuid@domain>`): stable across
/// rebuilds and retries of the same send, unique across sends. `domain` is the sender's domain (ASCII LDH).
pub fn stable_message_id(operation: OperationId, domain: &str) -> SmtpResult<String> {
    let d = domain.trim().trim_end_matches('.').to_ascii_lowercase();
    let ok = !d.is_empty()
        && d.len() <= 253
        && d.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
    if !ok {
        return Err(SmtpError::InvalidAddress);
    }
    Ok(format!("<{operation}@{d}>"))
}

fn valid_message_id(v: &[u8]) -> bool {
    let Some(inner) = v.strip_prefix(b"<").and_then(|r| r.strip_suffix(b">")) else {
        return false;
    };
    let Some(at) = inner.iter().position(|b| *b == b'@') else {
        return false;
    };
    at > 0
        && at < inner.len() - 1
        && inner
            .iter()
            .all(|b| b.is_ascii_graphic() && !matches!(b, b'<' | b'>'))
}

/// A message ready for submission: the bytes that go on the wire (every `Bcc`/`Resent-Bcc` field removed)
/// and its `Message-ID`. `Debug` shows neither (I-06).
#[derive(Clone, PartialEq, Eq)]
pub struct OutgoingMessage {
    data: Vec<u8>,
    message_id: String,
    eight_bit_body: bool,
    utf8_headers: bool,
}

impl fmt::Debug for OutgoingMessage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "OutgoingMessage(<redacted>, {} octets)", self.data.len())
    }
}

/// Longest line of a message in octets, without CRLF (RFC 5322 §2.1.1).
pub const MAX_LINE: usize = 998;

/// The header fields of `raw` (each with its folded lines and CRLF) and the rest: the empty line and the body.
fn header_fields(raw: &[u8]) -> SmtpResult<(Vec<&[u8]>, &[u8])> {
    // Header section: up to the first empty line (or the whole message when there is no body).
    if raw.starts_with(b"\r\n") {
        return Err(SmtpError::MissingMessageId);
    }
    let (head, body) = match raw.windows(4).position(|w| w == b"\r\n\r\n") {
        Some(i) => (&raw[..i + 2], &raw[i + 2..]),
        None => (raw, &raw[raw.len()..]),
    };
    let mut fields: Vec<&[u8]> = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < head.len() {
        let end = head[i..]
            .windows(2)
            .position(|w| w == b"\r\n")
            .map_or(head.len(), |p| i + p + 2);
        let is_continuation = matches!(head[i], b' ' | b'\t');
        if is_continuation {
            if i == 0 {
                return Err(SmtpError::InvalidMessage);
            }
        } else if i > start {
            fields.push(&head[start..i]);
            start = i;
        }
        i = end;
    }
    if start < head.len() {
        fields.push(&head[start..]);
    }
    Ok((fields, body))
}

/// The message a draft is submitted (and kept in Sent) as (P20.04, ADR-0031): `raw` with its one `Message-ID` field
/// replaced by `message_id` (with angle brackets); every other byte stays. A draft without exactly one readable
/// `Message-ID` is refused as before, and so is `message_id` being the draft's own id: Gmail files no Sent copy of a
/// message whose id its draft already has, and removing that draft would remove the sender's only copy.
pub(crate) fn with_message_id(raw: &[u8], message_id: &str) -> SmtpResult<Vec<u8>> {
    let (fields, body) = header_fields(raw)?;
    let is_id = |f: &[u8]| {
        f.iter()
            .position(|b| *b == b':')
            .is_some_and(|c| f[..c].eq_ignore_ascii_case(b"message-id"))
    };
    let mut own = fields.iter().filter(|f| is_id(f));
    let (Some(field), None) = (own.next(), own.next()) else {
        return Err(SmtpError::MissingMessageId);
    };
    let own_id =
        mime::message_id(&[*field, b"\r\n"].concat()).ok_or(SmtpError::MissingMessageId)?;
    if normalize_message_id(&own_id) == normalize_message_id(message_id) {
        return Err(SmtpError::MissingMessageId);
    }
    let mut out = Vec::with_capacity(raw.len() + message_id.len());
    for f in fields {
        if is_id(f) {
            out.extend_from_slice(b"Message-ID: ");
            out.extend_from_slice(message_id.as_bytes());
            out.extend_from_slice(b"\r\n");
        } else {
            out.extend_from_slice(f);
        }
    }
    out.extend_from_slice(body);
    Ok(out)
}

/// The `Message-ID` (with angle brackets) the submission of a draft under `operation` carries (P20.04): derived, so
/// the Sent check before it and every retry compute the same one and nothing has to be stored. Its domain is the
/// `From` domain, else (an internationalized one, a missing address) the domain of the draft's own `draft_id`, else
/// `towhom.invalid`.
pub(crate) fn outgoing_message_id(
    operation: OperationId,
    draft_headers: &[u8],
    draft_id: &str,
) -> SmtpResult<String> {
    // Only the header section, so a header fetch and the whole message give the same answer.
    let head = match draft_headers.windows(4).position(|w| w == b"\r\n\r\n") {
        Some(i) => &draft_headers[..i + 4],
        None => draft_headers,
    };
    let from = mime::parse(head, &mime::Limits::default())
        .ok()
        .and_then(|m| m.headers.from.into_iter().find_map(|f| f.address));
    let domain = |addr: &str| addr.rsplit_once('@').map(|(_, d)| d.to_owned());
    from.as_deref()
        .and_then(domain)
        .and_then(|d| stable_message_id(operation, &d).ok())
        .or_else(|| domain(draft_id).and_then(|d| stable_message_id(operation, &d).ok()))
        .map_or_else(|| stable_message_id(operation, "towhom.invalid"), Ok)
}

impl OutgoingMessage {
    /// Checks and prepares an RFC 5322 message built by the composer. Refuses (never repairs) a bare CR or
    /// LF, a NUL, a line over 998 octets, a malformed header field and a missing or repeated `Message-ID`.
    pub fn prepare(raw: &[u8]) -> SmtpResult<Self> {
        if raw.is_empty() || raw.contains(&0) {
            return Err(SmtpError::InvalidMessage);
        }
        // Line ends: CRLF only (a bare CR or LF can smuggle a second end-of-data marker past a server).
        let mut line_len = 0usize;
        for (i, b) in raw.iter().enumerate() {
            match b {
                b'\r' if raw.get(i + 1) != Some(&b'\n') => return Err(SmtpError::InvalidMessage),
                b'\n' if i == 0 || raw[i - 1] != b'\r' => return Err(SmtpError::InvalidMessage),
                b'\r' | b'\n' => line_len = 0,
                _ => {
                    line_len += 1;
                    if line_len > MAX_LINE {
                        return Err(SmtpError::InvalidMessage);
                    }
                }
            }
        }
        let (fields, body) = header_fields(raw)?;
        let mut kept = Vec::with_capacity(raw.len());
        let mut message_id: Option<String> = None;
        let mut utf8_headers = false;
        for field in fields {
            let colon = field
                .iter()
                .position(|b| *b == b':')
                .ok_or(SmtpError::InvalidMessage)?;
            let name = &field[..colon];
            if name.is_empty() || !name.iter().all(|b| (33..=126).contains(b)) {
                return Err(SmtpError::InvalidMessage);
            }
            if name.eq_ignore_ascii_case(b"bcc") || name.eq_ignore_ascii_case(b"resent-bcc") {
                continue;
            }
            if name.eq_ignore_ascii_case(b"message-id") {
                if message_id.is_some() {
                    return Err(SmtpError::MissingMessageId);
                }
                let value: Vec<u8> = field[colon + 1..]
                    .iter()
                    .copied()
                    .filter(|b| !matches!(b, b'\r' | b'\n'))
                    .collect();
                let value = value.trim_ascii();
                if !valid_message_id(value) {
                    return Err(SmtpError::MissingMessageId);
                }
                message_id = Some(String::from_utf8_lossy(value).into_owned());
            }
            utf8_headers |= !field.is_ascii();
            kept.extend_from_slice(field);
        }
        let message_id = message_id.ok_or(SmtpError::MissingMessageId)?;
        kept.extend_from_slice(body);
        if !kept.ends_with(b"\r\n") {
            kept.extend_from_slice(b"\r\n");
        }
        Ok(Self {
            eight_bit_body: !body.is_ascii(),
            utf8_headers,
            data: kept,
            message_id,
        })
    }

    /// The `Message-ID` (with angle brackets), the reconcile key.
    pub fn message_id(&self) -> &str {
        &self.message_id
    }

    /// The bytes submitted (without `Bcc`, before dot-stuffing).
    pub fn data(&self) -> &[u8] {
        &self.data
    }

    /// Octets submitted (the `SIZE` value).
    pub fn len(&self) -> usize {
        self.data.len()
    }

    /// Never true: a prepared message has at least its header.
    pub fn is_empty(&self) -> bool {
        self.data.is_empty()
    }
}

/// Dot-stuffing (RFC 5321 §4.5.2): every line that starts with `.` gets one more. `data` ends with CRLF.
fn dot_stuff(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + data.len() / 64 + 2);
    let mut at_line_start = true;
    for b in data {
        if at_line_start && *b == b'.' {
            out.push(b'.');
        }
        out.push(*b);
        at_line_start = *b == b'\n';
    }
    out
}

/// One reply: code and the text of each line (kept inside the crate, never in errors).
#[derive(Debug)]
struct Reply {
    code: u16,
    lines: Vec<Vec<u8>>,
}

impl Reply {
    /// Whether the server refuses the message for its size: `552` (RFC 1870), unless an enhanced code names another
    /// reason (`5.2.2` a full mailbox, `5.7.0` a blocked attachment), or any refusal with `5.3.4` / `5.2.3`.
    fn refuses_size(&self) -> bool {
        let enhanced = self
            .lines
            .last()
            .map(|l| String::from_utf8_lossy(l).into_owned())
            .and_then(|l| l.split_whitespace().next().map(str::to_owned))
            .filter(|c| c.starts_with("5.") && c.split('.').count() == 3);
        match enhanced.as_deref() {
            Some("5.3.4" | "5.2.3") => self.code >= 500,
            Some(_) => false,
            None => self.code == 552,
        }
    }
}

/// Parses one reply line: `(code, last line?, text)`.
fn parse_reply_line(line: &[u8]) -> SmtpResult<(u16, bool, &[u8])> {
    if line.len() < 3 || !line[..3].iter().all(u8::is_ascii_digit) {
        return Err(SmtpError::Protocol);
    }
    let code = u16::from(line[0] - b'0') * 100
        + u16::from(line[1] - b'0') * 10
        + u16::from(line[2] - b'0');
    if !(200..=599).contains(&code) {
        return Err(SmtpError::Protocol);
    }
    match line.get(3) {
        None => Ok((code, true, &[])),
        Some(b' ') => Ok((code, true, &line[4..])),
        Some(b'-') => Ok((code, false, &line[4..])),
        Some(_) => Err(SmtpError::Protocol),
    }
}

/// A buffered SMTP connection.
struct SmtpWire<S> {
    stream: S,
    buf: Vec<u8>,
    max_line: usize,
    max_lines: usize,
}

impl<S: AsyncRead + AsyncWrite + Unpin> SmtpWire<S> {
    fn new(stream: S, config: &SmtpConfig) -> Self {
        Self {
            stream,
            buf: Vec::with_capacity(1024),
            max_line: config.max_line,
            max_lines: config.max_lines,
        }
    }

    fn buffered(&self) -> usize {
        self.buf.len()
    }

    fn into_stream(self) -> S {
        self.stream
    }

    async fn read_line(&mut self) -> SmtpResult<Vec<u8>> {
        loop {
            if let Some(i) = self.buf.iter().position(|b| *b == b'\n') {
                if i > self.max_line {
                    return Err(SmtpError::ResponseTooLarge);
                }
                let mut line: Vec<u8> = self.buf.drain(..=i).collect();
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                return Ok(line);
            }
            if self.buf.len() > self.max_line {
                return Err(SmtpError::ResponseTooLarge);
            }
            let mut chunk = [0u8; 4096];
            let n = self
                .stream
                .read(&mut chunk)
                .await
                .map_err(|_| SmtpError::Io)?;
            if n == 0 {
                return Err(SmtpError::ConnectionClosed);
            }
            self.buf.extend_from_slice(&chunk[..n]);
        }
    }

    async fn read_reply(&mut self) -> SmtpResult<Reply> {
        let mut lines = Vec::new();
        let mut code = None;
        loop {
            let line = self.read_line().await?;
            let (c, last, text) = parse_reply_line(&line)?;
            if code.is_some_and(|k| k != c) {
                return Err(SmtpError::Protocol);
            }
            code = Some(c);
            if lines.len() >= self.max_lines {
                return Err(SmtpError::ResponseTooLarge);
            }
            lines.push(text.to_vec());
            if last {
                return Ok(Reply { code: c, lines });
            }
        }
    }

    async fn write_all(&mut self, bytes: &[u8]) -> SmtpResult<()> {
        self.stream
            .write_all(bytes)
            .await
            .map_err(|_| SmtpError::Io)?;
        self.stream.flush().await.map_err(|_| SmtpError::Io)
    }

    async fn command(&mut self, line: &[u8]) -> SmtpResult<Reply> {
        self.write_all(line).await?;
        self.read_reply().await
    }
}

async fn greeting<S: AsyncRead + AsyncWrite + Unpin>(wire: &mut SmtpWire<S>) -> SmtpResult<()> {
    let reply = wire.read_reply().await?;
    match reply.code {
        220 => Ok(()),
        c => Err(SmtpError::Rejected {
            stage: SmtpStage::Greeting,
            code: c,
        }),
    }
}

async fn ehlo<S: AsyncRead + AsyncWrite + Unpin>(
    wire: &mut SmtpWire<S>,
    name: &str,
) -> SmtpResult<SmtpExtensions> {
    let reply = wire.command(format!("EHLO {name}\r\n").as_bytes()).await?;
    match reply.code {
        250 => Ok(SmtpExtensions::from_reply(&reply.lines)),
        500..=504 | 550 => Err(SmtpError::NotEsmtp),
        c => Err(SmtpError::Rejected {
            stage: SmtpStage::Ehlo,
            code: c,
        }),
    }
}

/// What a submission accepted: the provider's `250` after the end-of-data marker. Acceptance, never delivery.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Submitted {
    /// The message's `Message-ID` (reconcile and Sent-copy key).
    pub message_id: String,
}

/// One authenticated submission connection over TLS.
pub struct SmtpSession {
    wire: SmtpWire<TlsStream<TcpStream>>,
    config: SmtpConfig,
    ext: SmtpExtensions,
    authenticated: bool,
    /// A transport failure left the dialogue in an unknown state: the session refuses further commands.
    broken: bool,
}

impl fmt::Debug for SmtpSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SmtpSession")
            .field("authenticated", &self.authenticated)
            .field("broken", &self.broken)
            .finish_non_exhaustive()
    }
}

/// Secures one accepted connection (implicit TLS, or STARTTLS before anything else) and reads the greeting and the extensions
/// with `EHLO` over TLS. An address that fails here is not usable; the guard goes on with the others.
async fn secure(
    tcp: TcpStream,
    host: &str,
    security: Security,
    trust: &TlsTrust,
    config: &SmtpConfig,
) -> SmtpResult<(SmtpWire<TlsStream<TcpStream>>, SmtpExtensions)> {
    let tls = match security {
        Security::ImplicitTls => handshake(trust, host, tcp)
            .await
            .map_err(|_| SmtpError::TlsHandshake)?,
        Security::StartTls => {
            let mut plain = SmtpWire::new(tcp, config);
            greeting(&mut plain).await?;
            let ext = ehlo(&mut plain, &config.helo_name).await?;
            if !ext.has("STARTTLS") {
                return Err(SmtpError::StartTlsUnavailable);
            }
            let reply = plain.command(b"STARTTLS\r\n").await.map_err(|e| match e {
                SmtpError::Protocol => SmtpError::StartTlsRefused,
                other => other,
            })?;
            if reply.code != 220 {
                return Err(SmtpError::StartTlsRefused);
            }
            // Anything already received belongs to the plaintext phase (CVE-2011-0411 class).
            if plain.buffered() > 0 {
                return Err(SmtpError::StartTlsInjection);
            }
            handshake(trust, host, plain.into_stream())
                .await
                .map_err(|_| SmtpError::TlsHandshake)?
        }
    };
    let mut wire = SmtpWire::new(tls, config);
    if security == Security::ImplicitTls {
        greeting(&mut wire).await?;
    }
    // Pre-TLS extensions are discarded (RFC 3207 §4.2).
    let ext = ehlo(&mut wire, &config.helo_name).await?;
    Ok((wire, ext))
}

impl SmtpSession {
    /// Refuses port 25, resolves and checks `server.host` through the SSRF guard, connects to the pinned
    /// addresses only, secures the connection (implicit TLS, or STARTTLS before anything else) and reads the
    /// extensions with `EHLO` over TLS.
    pub async fn connect<R: Resolve>(
        guard: &EgressGuard<R>,
        server: &SmtpServer,
        trust: &TlsTrust,
        config: SmtpConfig,
    ) -> SmtpResult<Self> {
        if server.port == 25 {
            return Err(SmtpError::RelayPortRefused);
        }
        if config.helo_name.is_empty() || !config.helo_name.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(SmtpError::InvalidAddress);
        }
        let attempt = async {
            let target = guard.resolve_host(&server.host, server.port).await?;
            let open = |tcp| secure(tcp, target.host(), server.security, trust, &config);
            guard.connect_ready(&target, open).await?
        };
        let (wire, ext) = tokio::time::timeout(config.connect_timeout, attempt)
            .await
            .map_err(|_| SmtpError::Timeout)??;
        Ok(Self {
            wire,
            config,
            ext,
            authenticated: false,
            broken: false,
        })
    }

    /// The extensions read over TLS.
    pub fn extensions(&self) -> &SmtpExtensions {
        &self.ext
    }

    /// Whether `login` succeeded.
    pub fn is_authenticated(&self) -> bool {
        self.authenticated
    }

    async fn exchange(&mut self, line: &[u8]) -> SmtpResult<Reply> {
        if self.broken {
            return Err(SmtpError::ConnectionClosed);
        }
        let r = tokio::time::timeout(self.config.command_timeout, self.wire.command(line))
            .await
            .map_err(|_| SmtpError::Timeout)
            .and_then(|r| r);
        if r.is_err() {
            self.broken = true;
        }
        r
    }

    /// `AUTH PLAIN` (initial response) or `AUTH LOGIN`, over TLS only.
    pub async fn login(&mut self, credentials: &Credentials) -> SmtpResult<()> {
        if self.authenticated {
            return Ok(());
        }
        let (user, pass) = (credentials.username(), credentials.secret());
        let reply = if self.ext.auth("PLAIN") {
            let mut msg = vec![0];
            msg.extend_from_slice(user.as_bytes());
            msg.push(0);
            msg.extend_from_slice(pass.as_bytes());
            let payload = base64(&msg);
            let r = self
                .exchange(format!("AUTH PLAIN {payload}\r\n").as_bytes())
                .await?;
            if r.code == 334 {
                // A server that ignores the initial response asks again.
                self.exchange(format!("{payload}\r\n").as_bytes()).await?
            } else {
                r
            }
        } else if self.ext.auth("LOGIN") {
            let r = self.exchange(b"AUTH LOGIN\r\n").await?;
            if r.code != 334 {
                return Err(SmtpError::Rejected {
                    stage: SmtpStage::Auth,
                    code: r.code,
                });
            }
            let r = self
                .exchange(format!("{}\r\n", base64(user.as_bytes())).as_bytes())
                .await?;
            if r.code != 334 {
                return Err(SmtpError::Rejected {
                    stage: SmtpStage::Auth,
                    code: r.code,
                });
            }
            self.exchange(format!("{}\r\n", base64(pass.as_bytes())).as_bytes())
                .await?
        } else {
            return Err(SmtpError::NoLoginMechanism);
        };
        if reply.code != 235 {
            return Err(SmtpError::Rejected {
                stage: SmtpStage::Auth,
                code: reply.code,
            });
        }
        self.authenticated = true;
        Ok(())
    }

    /// `AUTH XOAUTH2` with an OAuth 2.0 access token (initial response), over TLS only (P8.05). An error
    /// challenge (`334`) is answered with an empty line; a `401` challenge or a `535` is
    /// [`SmtpError::TokenRejected`]; Microsoft's `5.7.139` (SMTP AUTH disabled for the tenant or mailbox) is
    /// [`SmtpError::SmtpAuthDisabled`].
    pub async fn login_xoauth2(&mut self, bearer: &OAuthBearer) -> SmtpResult<()> {
        if self.authenticated {
            return Ok(());
        }
        if !self.ext.auth("XOAUTH2") {
            return Err(SmtpError::NoLoginMechanism);
        }
        let payload = bearer
            .initial_response()
            .ok_or(SmtpError::NoLoginMechanism)?;
        let mut reply = self
            .exchange(format!("AUTH XOAUTH2 {payload}\r\n").as_bytes())
            .await?;
        drop(payload);
        let mut token_401 = false;
        if reply.code == 334 {
            token_401 = reply
                .lines
                .first()
                .is_some_and(|l| xoauth2_challenge_is_401(l));
            reply = self.exchange(b"\r\n").await?;
        }
        if reply.code == 235 {
            self.authenticated = true;
            return Ok(());
        }
        let disabled = reply.lines.iter().any(|l| {
            const NEEDLE: &[u8] = b"SmtpClientAuthentication";
            l.windows(7).any(|w| w == b"5.7.139")
                || l.windows(NEEDLE.len())
                    .any(|w| w.eq_ignore_ascii_case(NEEDLE))
        });
        if disabled {
            return Err(SmtpError::SmtpAuthDisabled);
        }
        if token_401 || reply.code == 535 {
            return Err(SmtpError::TokenRejected);
        }
        Err(SmtpError::Rejected {
            stage: SmtpStage::Auth,
            code: reply.code,
        })
    }

    /// Best-effort `RSET` after a refused transaction, so the session stays usable.
    async fn reset(&mut self) {
        let _ = self.exchange(b"RSET\r\n").await;
    }

    /// Submits `message` to every envelope recipient. Every check that can fail without sending happens
    /// first. A rejected recipient abandons the whole transaction (`RSET`): nobody receives a partial send.
    /// See the module documentation for the DATA boundary and [`SmtpError::Ambiguous`].
    pub async fn submit(
        &mut self,
        envelope: &Envelope,
        message: &OutgoingMessage,
    ) -> SmtpResult<Submitted> {
        if self.broken {
            return Err(SmtpError::ConnectionClosed);
        }
        if !self.authenticated {
            return Err(SmtpError::NotAuthenticated);
        }
        let utf8 = message.utf8_headers || envelope.needs_smtputf8();
        if utf8 && !self.ext.smtputf8() {
            return Err(SmtpError::SmtpUtf8Unsupported);
        }
        let eight_bit = message.eight_bit_body || message.utf8_headers;
        if eight_bit && !self.ext.eight_bit_mime() {
            return Err(SmtpError::EightBitUnsupported);
        }
        if self
            .ext
            .size_limit()
            .is_some_and(|l| message.len() as u64 > l)
        {
            return Err(SmtpError::TooLarge);
        }

        let mut mail = format!("MAIL FROM:<{}>", envelope.from);
        if self.ext.has("SIZE") {
            mail.push_str(&format!(" SIZE={}", message.len()));
        }
        if eight_bit {
            mail.push_str(" BODY=8BITMIME");
        }
        if utf8 {
            mail.push_str(" SMTPUTF8");
        }
        mail.push_str("\r\n");
        let r = self.exchange(mail.as_bytes()).await?;
        if r.code != 250 {
            self.reset().await;
            if r.refuses_size() {
                return Err(SmtpError::TooLarge);
            }
            return Err(SmtpError::Rejected {
                stage: SmtpStage::MailFrom,
                code: r.code,
            });
        }
        for rcpt in &envelope.recipients {
            let r = self
                .exchange(format!("RCPT TO:<{rcpt}>\r\n").as_bytes())
                .await?;
            if !matches!(r.code, 250 | 251) {
                self.reset().await;
                return Err(SmtpError::Rejected {
                    stage: SmtpStage::RcptTo,
                    code: r.code,
                });
            }
        }
        let r = self.exchange(b"DATA\r\n").await?;
        if r.code != 354 {
            self.reset().await;
            return Err(SmtpError::Rejected {
                stage: SmtpStage::Data,
                code: r.code,
            });
        }
        let result = tokio::time::timeout(
            self.config.data_timeout,
            send_data(&mut self.wire, &dot_stuff(&message.data)),
        )
        .await
        // The deadline can only fire inside `send_data`: while writing the payload (not sent) or after the
        // marker. `send_data` reports which side of the marker it reached; a timeout without that report
        // is resolved conservatively below.
        .unwrap_or(Err(DataFailure::Unknown));
        match result {
            Ok(r) if (200..=299).contains(&r.code) => Ok(Submitted {
                message_id: message.message_id.clone(),
            }),
            Ok(r) if r.refuses_size() => Err(SmtpError::TooLarge),
            Ok(r) => Err(SmtpError::Rejected {
                stage: SmtpStage::EndOfData,
                code: r.code,
            }),
            Err(DataFailure::BeforeMarker(e)) => {
                self.broken = true;
                Err(e)
            }
            Err(DataFailure::AfterMarker | DataFailure::Unknown) => {
                self.broken = true;
                Err(SmtpError::Ambiguous)
            }
        }
    }

    /// Sends `QUIT` and closes; errors are ignored.
    pub async fn quit(mut self) {
        let _ = self.exchange(b"QUIT\r\n").await;
    }
}

/// Where a DATA transfer failed relative to the end-of-data marker.
#[derive(Debug, PartialEq, Eq)]
enum DataFailure {
    /// The payload was not completely written: the server never saw the marker (definite "not sent").
    BeforeMarker(SmtpError),
    /// The marker was (or may have been) written; no final reply was read.
    AfterMarker,
    /// The deadline fired; treated like `AfterMarker` (the safe side: never a blind retry).
    Unknown,
}

/// Writes the dot-stuffed payload, then the marker, then reads the final reply. The marker is written
/// separately so a failure before it is distinguishable from one after it.
async fn send_data<S: AsyncRead + AsyncWrite + Unpin>(
    wire: &mut SmtpWire<S>,
    stuffed: &[u8],
) -> Result<Reply, DataFailure> {
    wire.write_all(stuffed)
        .await
        .map_err(DataFailure::BeforeMarker)?;
    wire.write_all(b".\r\n")
        .await
        .map_err(|_| DataFailure::AfterMarker)?;
    wire.read_reply()
        .await
        .map_err(|_| DataFailure::AfterMarker)
}

#[cfg(test)]
mod tests {
    use std::io;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    use tokio::io::ReadBuf;

    use super::*;

    fn msg(extra: &str, body: &str) -> Vec<u8> {
        format!(
            "From: Alice <alice@example.test>\r\nTo: bob@example.test\r\n{extra}\
             Message-ID: <op-1@example.test>\r\nSubject: hi\r\n\r\n{body}"
        )
        .into_bytes()
    }

    #[test]
    fn bcc_is_removed_from_the_header_with_its_continuations() {
        let raw = msg(
            "Bcc: secret@example.test,\r\n\tother@example.test\r\nResent-Bcc: x@example.test\r\nbcc:y@example.test\r\n",
            "Bcc: in the body stays\r\n",
        );
        let m = OutgoingMessage::prepare(&raw).unwrap();
        let text = String::from_utf8(m.data().to_vec()).unwrap();
        assert!(
            !text.contains("secret") && !text.contains("other@") && !text.contains("x@example")
        );
        assert!(!text.contains("y@example"));
        assert!(text.contains("\r\n\r\nBcc: in the body stays\r\n"));
        assert!(text.starts_with("From: Alice"));
        assert_eq!(m.message_id(), "<op-1@example.test>");
    }

    #[test]
    fn message_id_is_required_once_and_well_formed() {
        let none = b"From: a@example.test\r\nSubject: x\r\n\r\nbody\r\n";
        assert_eq!(
            OutgoingMessage::prepare(none).unwrap_err(),
            SmtpError::MissingMessageId
        );
        let twice = msg("Message-ID: <op-2@example.test>\r\n", "b\r\n");
        assert_eq!(
            OutgoingMessage::prepare(&twice).unwrap_err(),
            SmtpError::MissingMessageId
        );
        let bad = b"Message-ID: op-1 example\r\n\r\nb\r\n";
        assert_eq!(
            OutgoingMessage::prepare(bad).unwrap_err(),
            SmtpError::MissingMessageId
        );
        let folded = b"Message-ID:\r\n <folded@example.test>\r\n\r\nb\r\n";
        assert_eq!(
            OutgoingMessage::prepare(folded).unwrap().message_id(),
            "<folded@example.test>"
        );
    }

    #[test]
    fn bare_line_ends_nul_and_long_lines_are_refused() {
        for raw in [
            msg("", "smuggle\n.\r\nMAIL FROM:<x@y>\r\n"),
            msg("", "bare\rcr\r\n"),
            msg("", "nul\0\r\n"),
            msg("", &format!("{}\r\n", "a".repeat(999))),
            b"\tcontinuation first\r\nMessage-ID: <a@b>\r\n\r\n".to_vec(),
            b"no colon here\r\nMessage-ID: <a@b>\r\n\r\n".to_vec(),
        ] {
            assert_eq!(
                OutgoingMessage::prepare(&raw).unwrap_err(),
                SmtpError::InvalidMessage,
                "{:?}",
                String::from_utf8_lossy(&raw)
            );
        }
        assert!(OutgoingMessage::prepare(&msg("", &format!("{}\r\n", "a".repeat(998)))).is_ok());
    }

    #[test]
    fn eight_bit_and_utf8_header_detection() {
        let m = OutgoingMessage::prepare(&msg("", "Grüße\r\n")).unwrap();
        assert!(m.eight_bit_body && !m.utf8_headers);
        let m = OutgoingMessage::prepare(&msg("X-Note: çalışma\r\n", "plain\r\n")).unwrap();
        assert!(!m.eight_bit_body && m.utf8_headers);
        // A message without a final CRLF gets one (the marker needs it).
        let m = OutgoingMessage::prepare(&msg("", "no newline")).unwrap();
        assert!(m.data().ends_with(b"no newline\r\n"));
    }

    #[test]
    fn dot_stuffing() {
        assert_eq!(
            dot_stuff(b".first\r\nmid.dle\r\n.\r\n..two\r\n"),
            b"..first\r\nmid.dle\r\n..\r\n...two\r\n"
        );
    }

    #[test]
    fn stable_message_id_is_deterministic_per_operation() {
        let op: OperationId = "01900000-0000-7000-8000-0000000000c1".parse().unwrap();
        let other: OperationId = "01900000-0000-7000-8000-0000000000c2".parse().unwrap();
        let a = stable_message_id(op, "Example.TEST.").unwrap();
        assert_eq!(a, "<01900000-0000-7000-8000-0000000000c1@example.test>");
        assert_eq!(a, stable_message_id(op, "example.test").unwrap());
        assert_ne!(a, stable_message_id(other, "example.test").unwrap());
        for bad in ["", "exa mple.test", "-x.test", "a..b", "bücher.test", "x>y"] {
            assert_eq!(
                stable_message_id(op, bad).unwrap_err(),
                SmtpError::InvalidAddress,
                "{bad}"
            );
        }
    }

    #[test]
    fn envelope_validation_and_dedupe() {
        let e = Envelope::new(
            "a@example.test",
            ["b@example.test", "B@Example.test", "c@example.test"],
        )
        .unwrap();
        assert_eq!(e.recipient_count(), 2);
        assert!(!format!("{e:?}").contains("example"));
        assert_eq!(
            Envelope::new("a@example.test", Vec::<String>::new()).unwrap_err(),
            SmtpError::InvalidEnvelope
        );
        for bad in ["noat", "a@", "@b", "a b@c", "a@b>\r\nRCPT TO:<x@y", "a<@b"] {
            assert_eq!(
                Envelope::new("a@example.test", [bad]).unwrap_err(),
                SmtpError::InvalidAddress,
                "{bad:?}"
            );
            assert_eq!(
                Envelope::new(bad, ["b@example.test"]).unwrap_err(),
                SmtpError::InvalidAddress
            );
        }
        assert!(
            Envelope::new("ü@example.test", ["b@example.test"])
                .unwrap()
                .needs_smtputf8()
        );
    }

    #[test]
    fn extensions_parse() {
        let lines: Vec<Vec<u8>> = [
            "mx.example.test greets you",
            "SIZE 1000",
            "8bitmime",
            "AUTH PLAIN LOGIN",
            "AUTH=LOGIN",
            "SMTPUTF8",
        ]
        .iter()
        .map(|l| l.as_bytes().to_vec())
        .collect();
        let e = SmtpExtensions::from_reply(&lines);
        assert_eq!(e.size_limit(), Some(1000));
        assert!(e.eight_bit_mime() && e.smtputf8() && e.auth("plain") && e.auth("LOGIN"));
        assert!(!e.has("MX.EXAMPLE.TEST") && !e.has("STARTTLS"));
        let zero = SmtpExtensions::from_reply(&[b"x".to_vec(), b"SIZE 0".to_vec()]);
        assert!(zero.has("SIZE") && zero.size_limit().is_none());
    }

    #[test]
    fn reply_lines() {
        assert_eq!(
            parse_reply_line(b"250 OK").unwrap(),
            (250, true, &b"OK"[..])
        );
        assert_eq!(
            parse_reply_line(b"250-SIZE").unwrap(),
            (250, false, &b"SIZE"[..])
        );
        assert_eq!(parse_reply_line(b"354").unwrap(), (354, true, &b""[..]));
        for bad in [&b""[..], b"25", b"abc", b"099 x", b"600 x", b"250x"] {
            assert_eq!(parse_reply_line(bad).unwrap_err(), SmtpError::Protocol);
        }
    }

    #[test]
    fn kinds() {
        assert_eq!(
            SmtpError::Ambiguous.kind(),
            ProviderErrorKind::AmbiguousSubmission
        );
        assert_eq!(SmtpError::Ambiguous.code(), "ambiguous_submission");
        let auth = SmtpError::Rejected {
            stage: SmtpStage::Auth,
            code: 535,
        };
        assert_eq!(auth.kind(), ProviderErrorKind::Unauthorized);
        assert_eq!(auth.to_string(), "smtp_rejected(auth, 535)");
        let busy = SmtpError::Rejected {
            stage: SmtpStage::RcptTo,
            code: 451,
        };
        assert_eq!(busy.kind(), ProviderErrorKind::Transient);
        let bad = SmtpError::Rejected {
            stage: SmtpStage::RcptTo,
            code: 550,
        };
        assert_eq!(bad.kind(), ProviderErrorKind::Permanent);
        assert_eq!(
            SmtpError::RelayPortRefused.kind(),
            ProviderErrorKind::Permanent
        );
        assert_eq!(SmtpError::Io.kind(), ProviderErrorKind::Transient);
    }

    /// A stream that replies with `replies` and fails writes once `fail_after` octets were written.
    struct Scripted {
        replies: Vec<u8>,
        written: Vec<u8>,
        fail_after: usize,
    }

    impl AsyncRead for Scripted {
        fn poll_read(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            let n = self.replies.len().min(buf.remaining());
            let chunk: Vec<u8> = self.replies.drain(..n).collect();
            buf.put_slice(&chunk);
            Poll::Ready(Ok(()))
        }
    }

    impl AsyncWrite for Scripted {
        fn poll_write(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
            data: &[u8],
        ) -> Poll<io::Result<usize>> {
            let room = self.fail_after.saturating_sub(self.written.len());
            if room == 0 {
                return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
            }
            let n = room.min(data.len());
            self.written.extend_from_slice(&data[..n]);
            Poll::Ready(Ok(n))
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    fn wire(replies: &str, fail_after: usize) -> SmtpWire<Scripted> {
        SmtpWire::new(
            Scripted {
                replies: replies.as_bytes().to_vec(),
                written: Vec::new(),
                fail_after,
            },
            &SmtpConfig::default(),
        )
    }

    #[tokio::test]
    async fn data_boundary() {
        let payload = b"Subject: x\r\n\r\nbody\r\n";
        // Cut while writing the payload: the marker never left, so the message is definitely not sent.
        let mut w = wire("250 queued\r\n", 5);
        assert_eq!(
            send_data(&mut w, payload).await.unwrap_err(),
            DataFailure::BeforeMarker(SmtpError::Io)
        );
        // Cut while writing the marker: ambiguous.
        let mut w = wire("250 queued\r\n", payload.len() + 1);
        assert_eq!(
            send_data(&mut w, payload).await.unwrap_err(),
            DataFailure::AfterMarker
        );
        // Marker written, connection closed without a reply: ambiguous.
        let mut w = wire("", usize::MAX);
        assert_eq!(
            send_data(&mut w, payload).await.unwrap_err(),
            DataFailure::AfterMarker
        );
        // Garbage instead of a reply after the marker: ambiguous, not a protocol error.
        let mut w = wire("hello\r\n", usize::MAX);
        assert_eq!(
            send_data(&mut w, payload).await.unwrap_err(),
            DataFailure::AfterMarker
        );
        let mut w = wire("250 2.0.0 queued\r\n", usize::MAX);
        assert_eq!(send_data(&mut w, payload).await.unwrap().code, 250);
        assert!(w.stream.written.ends_with(b"body\r\n.\r\n"));
        let mut w = wire("554 5.7.1 no\r\n", usize::MAX);
        assert_eq!(send_data(&mut w, payload).await.unwrap().code, 554);
    }

    #[test]
    fn a_size_refusal_is_told_from_the_other_552s() {
        let refuses = |code: u16, text: &str| {
            Reply {
                code,
                lines: vec![text.as_bytes().to_vec()],
            }
            .refuses_size()
        };
        assert!(refuses(552, "5.3.4 Your message exceeded the limits"));
        assert!(refuses(552, "Message size exceeds fixed limit"));
        assert!(refuses(554, "5.2.3 message length exceeds limit"));
        assert!(refuses(552, ""));
        assert!(!refuses(552, "5.7.0 This message was blocked"));
        assert!(!refuses(552, "5.2.2 Mailbox full"));
        assert!(!refuses(554, "5.7.1 no"));
        assert!(!refuses(452, "4.3.1 Insufficient system storage"));
        assert_eq!(SmtpError::TooLarge.kind().as_str(), "message_too_large");
    }

    #[tokio::test]
    async fn reply_bounds() {
        let mut w = wire("250-a\r\n251 b\r\n", usize::MAX);
        assert_eq!(w.read_reply().await.unwrap_err(), SmtpError::Protocol);
        let long = format!("250 {}\r\n", "x".repeat(5000));
        let mut w = wire(&long, usize::MAX);
        assert_eq!(
            w.read_reply().await.unwrap_err(),
            SmtpError::ResponseTooLarge
        );
        let many = "250-x\r\n".repeat(300) + "250 end\r\n";
        let mut w = wire(&many, usize::MAX);
        assert_eq!(
            w.read_reply().await.unwrap_err(),
            SmtpError::ResponseTooLarge
        );
    }

    /// Deterministic fuzz smoke: arbitrary bytes never panic the message preparer or the reply parser.
    #[test]
    fn fuzz_smoke_prepare_and_reply() {
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let alphabet = b"\r\n\t :<>@.ABmb-0\x80\xc3\xbc\0";
        for _ in 0..20_000 {
            let len = (next() % 64) as usize;
            let mut raw: Vec<u8> = b"Message-ID: <a@b>\r\n".to_vec();
            for _ in 0..len {
                raw.push(alphabet[(next() % alphabet.len() as u64) as usize]);
            }
            if let Ok(m) = OutgoingMessage::prepare(&raw) {
                assert!(m.data().ends_with(b"\r\n"));
                let stuffed = dot_stuff(m.data());
                assert!(
                    !stuffed.windows(5).any(|w| w == b"\r\n.\r\n")
                        && !stuffed.starts_with(b".\r\n"),
                    "no end-of-data marker inside the payload"
                );
                let head_end = m
                    .data()
                    .windows(4)
                    .position(|w| w == b"\r\n\r\n")
                    .unwrap_or(m.data().len());
                assert!(
                    !m.data()[..head_end]
                        .split(|b| *b == b'\n')
                        .any(|l| l.len() >= 4 && l[..4].eq_ignore_ascii_case(b"bcc:")),
                    "no Bcc field survives in the header"
                );
            }
            let _ = parse_reply_line(&raw[19..]);
        }
    }
}
