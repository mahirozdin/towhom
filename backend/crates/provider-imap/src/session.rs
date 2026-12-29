// SPDX-License-Identifier: AGPL-3.0-only
//! One IMAP connection: guarded connect, TLS (implicit or STARTTLS, never plaintext), CAPABILITY, login,
//! special-use `LIST`, `EXAMINE` (UIDVALIDITY) and UID-keyed identity reads.

use std::collections::HashSet;
use std::fmt;
use std::num::NonZeroU32;

use domain::capability::Capabilities;
use domain::id::{FolderId, MailboxAccountId};
use domain::log::Slow;
use domain::provider::ImapKey;
use egress::{EgressGuard, Resolve};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

use crate::capability::ImapCapabilities;
use crate::error::{ImapError, Result};
use crate::mailbox::{Mailbox, MailboxName, MailboxState};
use crate::parse::{Code, Response, Status, Untagged, Value, parse_response};
use crate::sent::MessageIdScans;
use crate::tls::{TlsTrust, handshake};
use crate::unfinished::UnfinishedMoves;
use crate::wire::{Arg, Encoded, Limits, Wire, encode, timed};

/// How the connection is secured. There is deliberately no plaintext variant (I-04 rule file: TLS only).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Security {
    /// TLS from the first byte (IMAPS, port 993).
    ImplicitTls,
    /// Plain greeting, then `STARTTLS` before anything else; a server that does not offer it is refused.
    StartTls,
}

/// A user-supplied IMAP server. The host goes through the SSRF guard on every connect.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ImapServer {
    /// DNS name or IP literal; also the TLS server name.
    pub host: String,
    /// TCP port.
    pub port: u16,
    /// Implicit TLS or STARTTLS.
    pub security: Security,
}

impl ImapServer {
    /// IMAPS on 993.
    pub fn imaps(host: impl Into<String>) -> Self {
        Self {
            host: host.into(),
            port: 993,
            security: Security::ImplicitTls,
        }
    }

    /// STARTTLS on 143.
    pub fn starttls(host: impl Into<String>) -> Self {
        Self {
            host: host.into(),
            port: 143,
            security: Security::StartTls,
        }
    }
}

/// Password credentials (account or app password). `Debug` redacts both values (I-10).
#[derive(Clone, PartialEq, Eq)]
pub struct Credentials {
    username: String,
    password: String,
}

impl Credentials {
    /// Username and password, as decrypted from the vault for this connection only.
    pub fn password(username: impl Into<String>, password: impl Into<String>) -> Self {
        Self {
            username: username.into(),
            password: password.into(),
        }
    }

    pub(crate) fn username(&self) -> &str {
        &self.username
    }

    pub(crate) fn secret(&self) -> &str {
        &self.password
    }
}

impl fmt::Debug for Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Credentials(<redacted>)")
    }
}

/// An OAuth 2.0 bearer credential for SASL `XOAUTH2` (P8.05): the mailbox address and a short-lived access
/// token obtained by the connection manager's single-flight refresher. `Debug` redacts the token (I-10).
#[derive(Clone, PartialEq, Eq)]
pub struct OAuthBearer {
    username: String,
    access_token: String,
}

impl OAuthBearer {
    /// The mailbox address and its current access token.
    pub fn new(username: impl Into<String>, access_token: impl Into<String>) -> Self {
        Self {
            username: username.into(),
            access_token: access_token.into(),
        }
    }

    /// The SASL `XOAUTH2` initial response, base64: `user=<address>^Aauth=Bearer <token>^A^A`. `None` when a
    /// value is empty or holds a control character (it would split the SASL message).
    pub(crate) fn initial_response(&self) -> Option<String> {
        let clean = |v: &str| !v.is_empty() && !v.bytes().any(|b| b.is_ascii_control());
        if !clean(&self.username) || !clean(&self.access_token) {
            return None;
        }
        let mut msg = Vec::with_capacity(self.username.len() + self.access_token.len() + 20);
        msg.extend_from_slice(b"user=");
        msg.extend_from_slice(self.username.as_bytes());
        msg.extend_from_slice(b"\x01auth=Bearer ");
        msg.extend_from_slice(self.access_token.as_bytes());
        msg.extend_from_slice(b"\x01\x01");
        let out = base64(&msg);
        msg.fill(0);
        Some(out)
    }
}

impl fmt::Debug for OAuthBearer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("OAuthBearer(<redacted>)")
    }
}

/// What an `XOAUTH2` error challenge says (RFC 7628 §3.2.2 JSON, base64 after `+ ` / `334 `): `true` when its
/// `status` is `401` (the token is invalid or expired), `false` for anything else or an unreadable challenge.
pub(crate) fn xoauth2_challenge_is_401(challenge: &[u8]) -> bool {
    use base64::Engine;
    let text = String::from_utf8_lossy(challenge);
    let Ok(json) = base64::engine::general_purpose::STANDARD.decode(text.trim()) else {
        return false;
    };
    let Ok(serde_json::Value::Object(map)) = serde_json::from_slice::<serde_json::Value>(&json)
    else {
        return false;
    };
    match map.get("status") {
        Some(serde_json::Value::String(s)) => s == "401",
        Some(serde_json::Value::Number(n)) => n.as_u64() == Some(401),
        _ => false,
    }
}

/// An inclusive UID range for identity reads. `last: None` means "up to the newest message".
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UidRange {
    /// First UID.
    pub first: NonZeroU32,
    /// Last UID, or open-ended.
    pub last: Option<NonZeroU32>,
}

impl UidRange {
    /// Every UID.
    pub fn all() -> Self {
        Self {
            first: NonZeroU32::MIN,
            last: None,
        }
    }

    fn contains(&self, uid: NonZeroU32) -> bool {
        uid >= self.first && self.last.is_none_or(|l| uid <= l)
    }

    pub(crate) fn to_set(self) -> String {
        match self.last {
            Some(l) => format!("{}:{}", self.first, l),
            None => format!("{}:*", self.first),
        }
    }
}

/// What a completed command returned.
pub(crate) struct Done {
    pub(crate) status: Status,
    pub(crate) code: Option<Code>,
    pub(crate) untagged: Vec<Untagged>,
}

pub(crate) fn base64(input: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(T[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Maps a `NO`/`BAD` completion to an error; `default` is the meaning of a plain `NO` for this command.
pub(crate) fn refusal(status: Status, code: &Option<Code>, default: ImapError) -> ImapError {
    if let Some(Code::Other(k)) = code {
        match k.as_str() {
            "AUTHENTICATIONFAILED" | "AUTHORIZATIONFAILED" | "EXPIRED" => {
                return ImapError::AuthenticationFailed;
            }
            "CONTACTADMIN" | "NOPERM" | "PRIVACYREQUIRED" => return ImapError::PermissionDenied,
            "LIMIT" | "INUSE" | "UNAVAILABLE" | "THROTTLED" => return ImapError::Throttled,
            "NONEXISTENT" => return ImapError::NoSuchMailbox,
            "TOOBIG" => return ImapError::MessageTooLarge,
            _ => {}
        }
    }
    match status {
        Status::Bad => ImapError::CommandRejected,
        _ => default,
    }
}

/// Sends one encoded command and reads to its tagged completion. Synchronizing literals wait for the
/// server's `+`; a completion instead of `+` ends the command early.
async fn run<S: AsyncRead + AsyncWrite + Unpin>(
    wire: &mut Wire<S>,
    tag: &str,
    command: Encoded,
    max_untagged: usize,
) -> Result<Done> {
    let mut untagged = Vec::new();
    let last = command.segments.len() - 1;
    for (i, segment) in command.segments.into_iter().enumerate() {
        wire.write_all(&segment).await?;
        loop {
            let raw = wire.read_response().await?;
            match parse_response(&raw)? {
                Response::Continuation if i < last => break,
                Response::Continuation => return Err(ImapError::Protocol),
                Response::Tagged {
                    tag: t,
                    status,
                    code,
                } => {
                    if t != tag {
                        return Err(ImapError::Protocol);
                    }
                    if i < last && status == Status::Ok {
                        return Err(ImapError::Protocol);
                    }
                    return Ok(Done {
                        status,
                        code,
                        untagged,
                    });
                }
                Response::Untagged(u) => {
                    if untagged.len() >= max_untagged {
                        return Err(ImapError::ResponseTooLarge);
                    }
                    untagged.push(u);
                }
            }
        }
    }
    Err(ImapError::Protocol)
}

/// The outcome of `AUTHENTICATE XOAUTH2`: the completion, the raw tagged line and the error challenge (if any).
struct SaslDone {
    done: Done,
    tagged_line: Vec<u8>,
    challenge: Option<Vec<u8>>,
}

/// Runs `AUTHENTICATE XOAUTH2`. With SASL-IR `first` carries the initial response; otherwise the server's
/// first `+` gets `payload`. A later `+` is the RFC 7628 error challenge: it is answered with an empty line
/// and the server then completes the command with `NO`.
async fn run_xoauth2<S: AsyncRead + AsyncWrite + Unpin>(
    wire: &mut Wire<S>,
    tag: &str,
    first: &[u8],
    mut payload: Option<Vec<u8>>,
    max_untagged: usize,
) -> Result<SaslDone> {
    let mut untagged = Vec::new();
    let mut challenge = None;
    wire.write_all(first).await?;
    loop {
        let raw = wire.read_response().await?;
        match parse_response(&raw)? {
            Response::Continuation => {
                if let Some(p) = payload.take() {
                    wire.write_all(&p).await?;
                } else if challenge.is_none() {
                    let text = raw.strip_prefix(b"+").unwrap_or(&raw);
                    let text = text.strip_prefix(b" ").unwrap_or(text);
                    let end = text.len() - usize::from(text.ends_with(b"\r\n")) * 2;
                    challenge = Some(text[..end].to_vec());
                    wire.write_all(b"\r\n").await?;
                } else {
                    return Err(ImapError::Protocol);
                }
            }
            Response::Tagged {
                tag: t,
                status,
                code,
            } => {
                if t != tag {
                    return Err(ImapError::Protocol);
                }
                return Ok(SaslDone {
                    done: Done {
                        status,
                        code,
                        untagged,
                    },
                    tagged_line: raw,
                    challenge,
                });
            }
            Response::Untagged(u) => {
                if untagged.len() >= max_untagged {
                    return Err(ImapError::ResponseTooLarge);
                }
                untagged.push(u);
            }
        }
    }
}

fn contains_ignore_case(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

/// Reads the greeting: `OK` (with optional capabilities) or `PREAUTH`; `BYE` closes.
async fn greeting<S: AsyncRead + AsyncWrite + Unpin>(
    wire: &mut Wire<S>,
) -> Result<(Status, Option<ImapCapabilities>)> {
    let raw = wire.read_response().await?;
    match parse_response(&raw)? {
        Response::Untagged(Untagged::Status { status, code }) => {
            let caps = match code {
                Some(Code::Capability(c)) => Some(ImapCapabilities::from_atoms(c)),
                _ => None,
            };
            match status {
                Status::Ok | Status::Preauth => Ok((status, caps)),
                Status::Bye => Err(ImapError::ConnectionClosed),
                _ => Err(ImapError::Protocol),
            }
        }
        _ => Err(ImapError::Protocol),
    }
}

fn capabilities_of(done: &Done) -> Option<ImapCapabilities> {
    if let Some(Code::Capability(c)) = &done.code {
        return Some(ImapCapabilities::from_atoms(c));
    }
    done.untagged.iter().find_map(|u| match u {
        Untagged::Capability(c) => Some(ImapCapabilities::from_atoms(c)),
        Untagged::Status {
            code: Some(Code::Capability(c)),
            ..
        } => Some(ImapCapabilities::from_atoms(c)),
        _ => None,
    })
}

/// An IMAP session over TLS. Every method is bounded by [`Limits::command_timeout`].
pub struct ImapSession {
    pub(crate) wire: Wire<TlsStream<TcpStream>>,
    pub(crate) limits: Limits,
    next_tag: u32,
    pub(crate) caps: ImapCapabilities,
    /// Capabilities before login: the `AUTH=` mechanisms (servers drop them once authenticated).
    pre_auth_caps: ImapCapabilities,
    authenticated: bool,
    pub(crate) selected: Option<(MailboxName, MailboxState)>,
    /// The selected mailbox was opened with `SELECT` (read-write, P7.07 mutations), not `EXAMINE`.
    pub(crate) writable: bool,
    /// `ENABLE QRESYNC` succeeded on this connection (RFC 7162 §3.2.3).
    pub(crate) qresync_enabled: bool,
    /// Ticks once per answered command.
    pub(crate) progress: provider_core::Progress,
    /// The Message-IDs whole-mailbox lookups already read; an adapter keeps them across its connections.
    pub(crate) scans: MessageIdScans,
    /// Moves without `MOVE` that were interrupted; an adapter keeps them across its connections.
    pub(crate) unfinished: UnfinishedMoves,
}

impl fmt::Debug for ImapSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ImapSession")
            .field("authenticated", &self.authenticated)
            .field("selected", &self.selected.is_some())
            .finish_non_exhaustive()
    }
}

impl ImapSession {
    /// Resolves and checks `server.host` through the SSRF guard, connects to the pinned addresses only,
    /// secures the connection (implicit TLS, or STARTTLS before anything else) and reads the capabilities
    /// over TLS. Nothing that could carry a credential is ever written before the handshake.
    pub async fn connect<R: Resolve>(
        guard: &EgressGuard<R>,
        server: &ImapServer,
        trust: &TlsTrust,
        limits: Limits,
    ) -> Result<Self> {
        let attempt = async {
            let target = guard.resolve_host(&server.host, server.port).await?;
            let tcp = guard.connect(&target).await?;
            match server.security {
                Security::ImplicitTls => {
                    let tls = handshake(trust, target.host(), tcp).await?;
                    let mut wire = Wire::new(tls, limits.max_response);
                    let (status, caps) = greeting(&mut wire).await?;
                    Ok::<_, ImapError>((wire, status, caps))
                }
                Security::StartTls => {
                    let mut plain = Wire::new(tcp, limits.max_response);
                    let (status, caps) = greeting(&mut plain).await?;
                    if status == Status::Preauth {
                        // Authenticated without TLS: STARTTLS is no longer possible (RFC 9051 §7.1.4).
                        return Err(ImapError::PlaintextPreauth);
                    }
                    let caps = match caps {
                        Some(c) => c,
                        None => {
                            let done = run(
                                &mut plain,
                                "S1",
                                encode("S1", &[Arg::Raw("CAPABILITY")], false),
                                limits.max_untagged,
                            )
                            .await?;
                            if done.status != Status::Ok {
                                return Err(ImapError::Protocol);
                            }
                            capabilities_of(&done).ok_or(ImapError::Protocol)?
                        }
                    };
                    if !caps.has("STARTTLS") {
                        return Err(ImapError::StartTlsUnavailable);
                    }
                    let done = run(
                        &mut plain,
                        "S2",
                        encode("S2", &[Arg::Raw("STARTTLS")], false),
                        limits.max_untagged,
                    )
                    .await
                    .map_err(|e| match e {
                        ImapError::Protocol => ImapError::StartTlsRefused,
                        other => other,
                    })?;
                    if done.status != Status::Ok {
                        return Err(ImapError::StartTlsRefused);
                    }
                    // Anything already received belongs to the plaintext phase: an attacker could have
                    // injected responses to be read as if they came over TLS.
                    if plain.buffered() > 0 {
                        return Err(ImapError::StartTlsInjection);
                    }
                    let tls = handshake(trust, target.host(), plain.into_stream()).await?;
                    // Pre-TLS capabilities are discarded (RFC 9051 §6.2.1); read them again.
                    Ok((Wire::new(tls, limits.max_response), Status::Ok, None))
                }
            }
        };
        let connecting = Slow::after(limits.slow, "imap_connect");
        let (wire, status, caps) = tokio::time::timeout(limits.connect_timeout, attempt)
            .await
            .map_err(|_| ImapError::Timeout)??;
        drop(connecting);
        let mut session = Self {
            wire,
            limits,
            next_tag: 0,
            caps: caps.unwrap_or_default(),
            pre_auth_caps: ImapCapabilities::default(),
            authenticated: status == Status::Preauth,
            selected: None,
            writable: false,
            qresync_enabled: false,
            progress: provider_core::Progress::default(),
            scans: MessageIdScans::default(),
            unfinished: UnfinishedMoves::default(),
        };
        if session.caps.atoms().next().is_none() {
            session.refresh_capabilities().await?;
        }
        if !session.caps.is_imap4() {
            return Err(ImapError::NotImap4);
        }
        session.pre_auth_caps = session.caps.clone();
        Ok(session)
    }

    pub(crate) fn tag(&mut self) -> String {
        self.next_tag += 1;
        format!("T{:04}", self.next_tag)
    }

    pub(crate) async fn command(&mut self, args: &[Arg<'_>]) -> Result<Done> {
        let _timed = timed(args, self.limits.slow);
        let tag = self.tag();
        let encoded = encode(&tag, args, self.caps.literal_plus());
        self.send(&tag, encoded).await
    }

    async fn send(&mut self, tag: &str, encoded: Encoded) -> Result<Done> {
        let max = self.limits.max_untagged;
        let done = tokio::time::timeout(
            self.limits.command_timeout,
            run(&mut self.wire, tag, encoded, max),
        )
        .await
        .map_err(|_| ImapError::Timeout)??;
        self.progress.tick();
        if done.untagged.iter().any(|u| {
            matches!(
                u,
                Untagged::Status {
                    status: Status::Bye,
                    ..
                }
            )
        }) && done.status != Status::Ok
        {
            return Err(ImapError::ConnectionClosed);
        }
        Ok(done)
    }

    /// Issues `CAPABILITY` and replaces the cached set.
    pub async fn refresh_capabilities(&mut self) -> Result<&ImapCapabilities> {
        let done = self.command(&[Arg::Raw("CAPABILITY")]).await?;
        if done.status != Status::Ok {
            return Err(refusal(done.status, &done.code, ImapError::Protocol));
        }
        self.caps = capabilities_of(&done).ok_or(ImapError::Protocol)?;
        Ok(&self.caps)
    }

    /// The current capability set (read over TLS).
    pub fn capabilities(&self) -> &ImapCapabilities {
        &self.caps
    }

    /// The domain capability model; auth methods come from the pre-login set.
    pub fn domain_capabilities(&self, mailboxes: Option<&[Mailbox]>) -> Capabilities {
        let mut caps = self.caps.to_domain(mailboxes);
        caps.auth_methods = self.pre_auth_caps.to_domain(None).auth_methods;
        caps
    }

    /// Whether the session is authenticated.
    pub fn is_authenticated(&self) -> bool {
        self.authenticated
    }

    /// Logs in with a password: `LOGIN`, or `AUTHENTICATE PLAIN` when the server sets `LOGINDISABLED`.
    /// Re-reads the capabilities afterwards (they change on authentication).
    pub async fn login(&mut self, credentials: &Credentials) -> Result<()> {
        if self.authenticated {
            return Ok(());
        }
        let done = if !self.caps.has("LOGINDISABLED") {
            self.command(&[
                Arg::Raw("LOGIN"),
                Arg::Str(credentials.username.as_bytes()),
                Arg::Str(credentials.password.as_bytes()),
            ])
            .await?
        } else if self.caps.has("AUTH=PLAIN") {
            let mut msg = Vec::new();
            msg.push(0);
            msg.extend_from_slice(credentials.username.as_bytes());
            msg.push(0);
            msg.extend_from_slice(credentials.password.as_bytes());
            let payload = base64(&msg);
            let tag = self.tag();
            let segments = if self.caps.has("SASL-IR") {
                vec![format!("{tag} AUTHENTICATE PLAIN {payload}\r\n").into_bytes()]
            } else {
                vec![
                    format!("{tag} AUTHENTICATE PLAIN\r\n").into_bytes(),
                    format!("{payload}\r\n").into_bytes(),
                ]
            };
            let _timed = Slow::after(self.limits.slow, "imap_login");
            self.send(&tag, Encoded { segments }).await?
        } else {
            return Err(ImapError::NoLoginMechanism);
        };
        if done.status != Status::Ok {
            return Err(refusal(
                done.status,
                &done.code,
                ImapError::AuthenticationFailed,
            ));
        }
        self.authenticated = true;
        match capabilities_of(&done) {
            Some(c) => self.caps = c,
            None => {
                self.refresh_capabilities().await?;
            }
        }
        Ok(())
    }

    /// Logs in with an OAuth 2.0 access token: `AUTHENTICATE XOAUTH2` (with the initial response when the
    /// server has `SASL-IR`). Over TLS only, like every login. A refused token is [`ImapError::TokenRejected`]
    /// (refresh once, then reconnect); a mailbox or tenant with IMAP switched off is [`ImapError::ImapDisabled`].
    /// Re-reads the capabilities afterwards.
    pub async fn login_xoauth2(&mut self, bearer: &OAuthBearer) -> Result<()> {
        if self.authenticated {
            return Ok(());
        }
        if !self.caps.has("AUTH=XOAUTH2") {
            return Err(ImapError::NoLoginMechanism);
        }
        let payload = bearer.initial_response().ok_or(ImapError::InvalidRequest)?;
        let tag = self.tag();
        let (first, rest) = if self.caps.has("SASL-IR") {
            (
                format!("{tag} AUTHENTICATE XOAUTH2 {payload}\r\n").into_bytes(),
                None,
            )
        } else {
            (
                format!("{tag} AUTHENTICATE XOAUTH2\r\n").into_bytes(),
                Some(format!("{payload}\r\n").into_bytes()),
            )
        };
        drop(payload);
        let max = self.limits.max_untagged;
        let outcome = {
            let _timed = Slow::after(self.limits.slow, "imap_login");
            tokio::time::timeout(
                self.limits.command_timeout,
                run_xoauth2(&mut self.wire, &tag, &first, rest, max),
            )
            .await
            .map_err(|_| ImapError::Timeout)??
        };
        let SaslDone {
            done,
            tagged_line,
            challenge,
        } = outcome;
        if done.status != Status::Ok {
            if challenge.as_deref().is_some_and(xoauth2_challenge_is_401) {
                return Err(ImapError::TokenRejected);
            }
            if contains_ignore_case(&tagged_line, b"authenticated but not connected") {
                return Err(ImapError::ImapDisabled);
            }
            return Err(
                match refusal(done.status, &done.code, ImapError::TokenRejected) {
                    ImapError::AuthenticationFailed => ImapError::TokenRejected,
                    other => other,
                },
            );
        }
        self.authenticated = true;
        match capabilities_of(&done) {
            Some(c) => self.caps = c,
            None => {
                self.refresh_capabilities().await?;
            }
        }
        Ok(())
    }

    pub(crate) fn require_auth(&self) -> Result<()> {
        if self.authenticated {
            Ok(())
        } else {
            Err(ImapError::Protocol)
        }
    }

    /// Lists every mailbox with its special use: `LIST "" "*" RETURN (SPECIAL-USE)` when the server supports
    /// it, Gmail's legacy `XLIST` when only that exists, else plain `LIST` (legacy IMAP4rev1 servers; some
    /// still mark special use there). Duplicate names (unsolicited `LIST` lines) are dropped.
    pub async fn list_mailboxes(&mut self) -> Result<Vec<Mailbox>> {
        self.require_auth()?;
        let done = if self.caps.list_special_use() {
            self.command(&[
                Arg::Raw("LIST"),
                Arg::Str(b""),
                Arg::Str(b"*"),
                Arg::Raw("RETURN (SPECIAL-USE)"),
            ])
            .await?
        } else if self.caps.has("XLIST") {
            self.command(&[Arg::Raw("XLIST"), Arg::Str(b""), Arg::Str(b"*")])
                .await?
        } else {
            self.command(&[Arg::Raw("LIST"), Arg::Str(b""), Arg::Str(b"*")])
                .await?
        };
        if done.status != Status::Ok {
            return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
        }
        // A hash set keeps de-duplication linear: up to `Limits::max_untagged` lines from a hostile or huge
        // server must not cost a scan of every earlier mailbox each (P7.10).
        let mut out: Vec<Mailbox> = Vec::new();
        let mut seen: HashSet<MailboxName> = HashSet::new();
        for u in done.untagged {
            if let Untagged::List {
                attributes,
                delimiter,
                name,
            } = u
            {
                let mailbox = Mailbox::from_list(attributes, delimiter, name);
                if seen.insert(mailbox.name().clone()) {
                    out.push(mailbox);
                }
            }
        }
        Ok(out)
    }

    /// Opens `name` read-only (`EXAMINE`: never changes `\Recent` or any flag, I-07) and reads its
    /// UIDVALIDITY. A server that reports none (or zero) is a protocol error: without it no key is safe.
    pub async fn examine(&mut self, name: &MailboxName) -> Result<MailboxState> {
        self.examine_with(name, None).await.map(|(state, _)| state)
    }

    /// `EXAMINE name [params]` (`(CONDSTORE)` or `(QRESYNC (…))`, RFC 7162). Returns the state and every
    /// untagged response after the last `[CLOSED]` (QRESYNC marks where the previous mailbox's responses
    /// end), so `VANISHED (EARLIER)` and `FETCH` lines of the resync reach the caller.
    pub(crate) async fn examine_with(
        &mut self,
        name: &MailboxName,
        params: Option<&str>,
    ) -> Result<(MailboxState, Vec<Untagged>)> {
        self.open_mailbox("EXAMINE", name, params).await
    }

    /// `SELECT` or `EXAMINE` with optional parameters; see [`Self::examine_with`].
    pub(crate) async fn open_mailbox(
        &mut self,
        verb: &'static str,
        name: &MailboxName,
        params: Option<&str>,
    ) -> Result<(MailboxState, Vec<Untagged>)> {
        self.require_auth()?;
        self.selected = None;
        self.writable = false;
        let mut args = vec![Arg::Raw(verb), Arg::Str(name.as_bytes())];
        if let Some(p) = params {
            args.push(Arg::Raw(p));
        }
        let done = self.command(&args).await?;
        if done.status != Status::Ok {
            // Only `[NONEXISTENT]` says that the mailbox is gone. `[INUSE]` and `[UNAVAILABLE]` are about this one here.
            return Err(match &done.code {
                Some(Code::Other(k)) if k == "INUSE" || k == "UNAVAILABLE" => {
                    ImapError::MailboxUnavailable
                }
                code => refusal(done.status, code, ImapError::MailboxUnavailable),
            });
        }
        let start = done
            .untagged
            .iter()
            .rposition(|u| {
                matches!(u, Untagged::Status { status: Status::Ok, code: Some(Code::Other(k)) } if k == "CLOSED")
            })
            .map_or(0, |i| i + 1);
        let untagged: Vec<Untagged> = done.untagged.into_iter().skip(start).collect();
        let mut uidvalidity = None;
        let mut uidnext = None;
        let mut exists = 0;
        let mut highest_modseq = None;
        for u in &untagged {
            match u {
                Untagged::Exists(n) => exists = *n,
                Untagged::Status {
                    status: Status::Ok,
                    code: Some(code),
                } => match code {
                    Code::UidValidity(v) => uidvalidity = Some(*v),
                    Code::UidNext(n) => uidnext = Some(*n),
                    Code::HighestModseq(m) => highest_modseq = Some(*m),
                    Code::NoModseq => highest_modseq = None,
                    _ => {}
                },
                _ => {}
            }
        }
        let state = MailboxState {
            uidvalidity: uidvalidity
                .and_then(NonZeroU32::new)
                .ok_or(ImapError::Protocol)?,
            uidnext,
            exists,
            highest_modseq,
        };
        // A server may open a mailbox read-only even on SELECT (`[READ-ONLY]`, shared folders, ACL).
        self.writable =
            verb == "SELECT" && !matches!(&done.code, Some(Code::Other(k)) if k == "READ-ONLY");
        self.selected = Some((name.clone(), state));
        Ok((state, untagged))
    }

    /// Reads the canonical keys `(account, folder, UIDVALIDITY, UID)` — plus `X-GM-MSGID` on Gmail — of the
    /// messages in `uids` of the mailbox opened by [`Self::examine`]. Sequence numbers in the responses are
    /// ignored; a UID outside the range (the `n:*` rule of RFC 9051 §6.4.8 returns the newest message even
    /// when its UID is below `n`) is dropped. Keys are sorted by UID, without duplicates.
    pub async fn fetch_keys(
        &mut self,
        account: MailboxAccountId,
        folder: FolderId,
        uids: UidRange,
    ) -> Result<Vec<ImapKey>> {
        self.require_auth()?;
        let (_, state) = self.selected.clone().ok_or(ImapError::Protocol)?;
        let gmail = self.caps.gmail();
        let set = uids.to_set();
        let items = if gmail { "(UID X-GM-MSGID)" } else { "(UID)" };
        let done = self
            .command(&[Arg::Raw("UID FETCH"), Arg::Raw(&set), Arg::Raw(items)])
            .await?;
        if done.status != Status::Ok {
            return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
        }
        let mut keys: Vec<ImapKey> = Vec::new();
        for u in done.untagged {
            let Untagged::Fetch { items, .. } = u else {
                continue;
            };
            let mut uid = None;
            let mut gm_msgid = None;
            for pair in items.chunks(2) {
                let [Value::Atom(name), value] = pair else {
                    return Err(ImapError::Protocol);
                };
                if name.eq_ignore_ascii_case("UID") {
                    let n = value.as_number().ok_or(ImapError::Protocol)?;
                    uid = Some(
                        u32::try_from(n)
                            .ok()
                            .and_then(NonZeroU32::new)
                            .ok_or(ImapError::Protocol)?,
                    );
                } else if name.eq_ignore_ascii_case("X-GM-MSGID") {
                    gm_msgid = Some(value.as_number().ok_or(ImapError::Protocol)?);
                }
            }
            // An unsolicited FETCH (flag change pushed by the server) carries no UID: not an identity.
            let Some(uid) = uid else { continue };
            if !uids.contains(uid) {
                continue;
            }
            keys.push(ImapKey {
                account,
                folder,
                uidvalidity: state.uidvalidity,
                uid,
                gm_msgid: if gmail { gm_msgid } else { None },
            });
        }
        keys.sort_by_key(|k| k.uid);
        keys.dedup_by_key(|k| k.uid);
        Ok(keys)
    }

    /// Appends `message` to `mailbox` with `flags` (e.g. `["\\Draft"]`). Returns `(UIDVALIDITY, UID)` from
    /// UIDPLUS `APPENDUID` when the server reports it. Drafts use [`ImapSession::save_draft`] (P8.09).
    pub async fn append(
        &mut self,
        mailbox: &MailboxName,
        flags: &[&str],
        message: &[u8],
    ) -> Result<Option<(NonZeroU32, NonZeroU32)>> {
        self.require_auth()?;
        if flags
            .iter()
            .any(|f| f.is_empty() || f.bytes().any(|b| b"(){ \"%*]\r\n".contains(&b) || b < 0x20))
        {
            return Err(ImapError::Protocol);
        }
        if self
            .caps
            .append_limit()
            .is_some_and(|l| message.len() as u64 > l)
        {
            return Err(ImapError::MessageTooLarge);
        }
        let flags = format!("({})", flags.join(" "));
        let tag = self.tag();
        let mut first = encode(
            &tag,
            &[
                Arg::Raw("APPEND"),
                Arg::Str(mailbox.as_bytes()),
                Arg::Raw(&flags),
            ],
            self.caps.literal_plus(),
        );
        // The message is always a literal (it holds CRLFs); replace the trailing CRLF of the last segment.
        let mut head = first.segments.pop().ok_or(ImapError::Protocol)?;
        head.truncate(head.len() - 2);
        let segments = if self.caps.literal_plus() {
            head.extend_from_slice(format!(" {{{}+}}\r\n", message.len()).as_bytes());
            head.extend_from_slice(message);
            head.extend_from_slice(b"\r\n");
            first.segments.push(head);
            first.segments
        } else {
            head.extend_from_slice(format!(" {{{}}}\r\n", message.len()).as_bytes());
            first.segments.push(head);
            let mut tail = message.to_vec();
            tail.extend_from_slice(b"\r\n");
            first.segments.push(tail);
            first.segments
        };
        let _timed = Slow::after(self.limits.slow, "imap_append");
        let done = self.send(&tag, Encoded { segments }).await?;
        if done.status != Status::Ok {
            return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
        }
        Ok(match done.code {
            Some(Code::AppendUid { uidvalidity, uid }) => {
                NonZeroU32::new(uidvalidity).zip(NonZeroU32::new(uid))
            }
            _ => None,
        })
    }

    /// Sends `LOGOUT` and closes; errors are ignored (the connection is going away).
    pub async fn logout(mut self) {
        let _ = self.command(&[Arg::Raw("LOGOUT")]).await;
    }

    /// Test-only: runs `verb` with string arguments and returns `Ok` only on a tagged `OK`.
    #[cfg(feature = "test-support")]
    pub async fn raw_command(&mut self, verb: &str, args: &[&[u8]]) -> Result<()> {
        let mut all = vec![Arg::Raw(verb)];
        all.extend(args.iter().map(|a| Arg::Str(a)));
        let done = self.command(&all).await?;
        if done.status == Status::Ok {
            Ok(())
        } else {
            Err(refusal(done.status, &done.code, ImapError::CommandRefused))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_plain() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"\0alice\0pw"), "AGFsaWNlAHB3");
    }

    #[test]
    fn credentials_debug_is_redacted() {
        let c = Credentials::password("alice@example.test", "hunter2");
        let d = format!("{c:?}");
        assert!(!d.contains("alice") && !d.contains("hunter2"));
    }

    #[test]
    fn uid_range() {
        let r = UidRange {
            first: NonZeroU32::new(5).unwrap(),
            last: None,
        };
        assert_eq!(r.to_set(), "5:*");
        assert!(!r.contains(NonZeroU32::new(4).unwrap()));
        assert!(r.contains(NonZeroU32::new(u32::MAX).unwrap()));
    }
}
