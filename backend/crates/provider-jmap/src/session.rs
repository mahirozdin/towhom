// SPDX-License-Identifier: AGPL-3.0-only
//! The JMAP session resource (RFC 8620 §2): where to discover it, what it promises (core limits, mail and
//! submission accounts, the API/download/upload/EventSource URLs) and its mapping to the domain capability
//! model. Every URL in it is untrusted: it is checked to be `https` here and passes the SSRF guard each time
//! it is used.

use std::fmt;
use std::time::Duration;

use domain::capability::{
    ArchiveSemantics, AuthMethods, Capabilities, DeltaSupport, MailboxModel, PushSupport,
};
use serde_json::Value;

use crate::error::{JmapError, Result};

/// `urn:ietf:params:jmap:core`.
pub const CAP_CORE: &str = "urn:ietf:params:jmap:core";
/// `urn:ietf:params:jmap:mail`.
pub const CAP_MAIL: &str = "urn:ietf:params:jmap:mail";
/// `urn:ietf:params:jmap:submission`.
pub const CAP_SUBMISSION: &str = "urn:ietf:params:jmap:submission";

/// Where the session comes from.
#[derive(Clone, PartialEq, Eq)]
pub enum JmapServer {
    /// `https://<host>[:port]/.well-known/jmap` (RFC 8620 §2.2), following guarded redirects.
    WellKnown {
        /// DNS name or IP literal.
        host: String,
        /// `None` → 443.
        port: Option<u16>,
    },
    /// A session URL given by a preset or the user.
    SessionUrl(String),
}

impl JmapServer {
    /// The URL the discovery starts at.
    pub fn start_url(&self) -> String {
        match self {
            Self::WellKnown { host, port } => {
                let host = if host.contains(':') && !host.starts_with('[') {
                    format!("[{host}]")
                } else {
                    host.clone()
                };
                match port {
                    Some(p) => format!("https://{host}:{p}/.well-known/jmap"),
                    None => format!("https://{host}/.well-known/jmap"),
                }
            }
            Self::SessionUrl(url) => url.clone(),
        }
    }
}

impl fmt::Debug for JmapServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::WellKnown { port, .. } => f
                .debug_struct("WellKnown")
                .field("port", port)
                .finish_non_exhaustive(),
            Self::SessionUrl(_) => f.write_str("SessionUrl(<redacted>)"),
        }
    }
}

/// Engine-side bounds on top of what the server advertises (the smaller one wins).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Limits {
    /// Connect + TLS + response head, per request.
    pub request_timeout: Duration,
    /// Whole JSON body read.
    pub body_timeout: Duration,
    /// Longest silence while streaming a blob.
    pub stream_idle_timeout: Duration,
    /// Largest session document.
    pub max_session_bytes: usize,
    /// Largest API response.
    pub max_response_bytes: usize,
    /// Largest single EventSource line or event.
    pub max_event_bytes: usize,
    /// Redirect hops during discovery.
    pub max_redirects: u32,
    /// Objects per `/get` or `/set` call.
    pub max_objects_per_call: usize,
    /// Method calls per HTTP request.
    pub max_calls_per_request: usize,
    /// API requests in flight per client.
    pub max_concurrent_requests: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            request_timeout: Duration::from_secs(30),
            body_timeout: Duration::from_secs(60),
            stream_idle_timeout: Duration::from_secs(30),
            max_session_bytes: 1 << 20,
            max_response_bytes: 32 << 20,
            max_event_bytes: 256 << 10,
            max_redirects: 3,
            max_objects_per_call: 500,
            max_calls_per_request: 16,
            max_concurrent_requests: 4,
        }
    }
}

/// `urn:ietf:params:jmap:core` limits as advertised. Absent values fall back to conservative ones.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CoreLimits {
    /// `maxSizeUpload`.
    pub max_size_upload: u64,
    /// `maxConcurrentUpload`.
    pub max_concurrent_upload: u64,
    /// `maxSizeRequest`.
    pub max_size_request: u64,
    /// `maxConcurrentRequests`.
    pub max_concurrent_requests: u64,
    /// `maxCallsInRequest`.
    pub max_calls_in_request: u64,
    /// `maxObjectsInGet`.
    pub max_objects_in_get: u64,
    /// `maxObjectsInSet`.
    pub max_objects_in_set: u64,
}

impl CoreLimits {
    fn parse(core: &Value) -> Self {
        let n = |k: &str, fallback: u64| {
            core.get(k)
                .and_then(Value::as_u64)
                .filter(|v| *v > 0)
                .unwrap_or(fallback)
        };
        Self {
            max_size_upload: n("maxSizeUpload", 10_000_000),
            max_concurrent_upload: n("maxConcurrentUpload", 1),
            max_size_request: n("maxSizeRequest", 1_000_000),
            max_concurrent_requests: n("maxConcurrentRequests", 1),
            max_calls_in_request: n("maxCallsInRequest", 1),
            max_objects_in_get: n("maxObjectsInGet", 50),
            max_objects_in_set: n("maxObjectsInSet", 50),
        }
    }
}

/// The parsed session resource.
#[derive(Clone, PartialEq, Eq)]
pub struct JmapSession {
    pub(crate) api_url: String,
    pub(crate) download_url: String,
    pub(crate) upload_url: String,
    pub(crate) event_source_url: Option<String>,
    pub(crate) state: String,
    pub(crate) mail_account: String,
    pub(crate) submission_account: Option<String>,
    pub(crate) limits: CoreLimits,
    /// `maxSizeUpload` only when the server announced a usable one (`limits` holds a fallback otherwise).
    pub(crate) announced_upload: Option<u64>,
    pub(crate) mailboxes_per_email: Option<u64>,
    pub(crate) attachment_limit: Option<u64>,
    pub(crate) scheduled_send: bool,
    pub(crate) mail_share: bool,
}

fn https_template(v: Option<&Value>) -> Result<Option<String>> {
    let Some(v) = v else { return Ok(None) };
    let s = v.as_str().ok_or(JmapError::Protocol)?;
    if s.is_empty() {
        return Ok(None);
    }
    if !s
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
    {
        return Err(JmapError::InsecureUrl);
    }
    Ok(Some(s.to_owned()))
}

pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 255
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

impl JmapSession {
    /// Parses a session document. Refuses one without core + mail, a primary mail account, or with a
    /// non-`https` URL.
    pub fn parse(doc: &Value) -> Result<Self> {
        let caps = doc.get("capabilities").ok_or(JmapError::NotJmap)?;
        let core = caps.get(CAP_CORE).ok_or(JmapError::NotJmap)?;
        if caps.get(CAP_MAIL).is_none() {
            return Err(JmapError::NotJmap);
        }
        let primary = |cap: &str| {
            doc.get("primaryAccounts")
                .and_then(|p| p.get(cap))
                .and_then(Value::as_str)
                .filter(|id| valid_id(id))
                .map(str::to_owned)
        };
        let mail_account = primary(CAP_MAIL).ok_or(JmapError::NotJmap)?;
        let account_caps = doc
            .get("accounts")
            .and_then(|a| a.get(&mail_account))
            .and_then(|a| a.get("accountCapabilities"));
        let mail_caps = account_caps.and_then(|c| c.get(CAP_MAIL));
        let submission_account = if caps.get(CAP_SUBMISSION).is_some() {
            primary(CAP_SUBMISSION)
        } else {
            None
        };
        let submission_caps = submission_account.as_ref().and_then(|id| {
            doc.get("accounts")
                .and_then(|a| a.get(id))
                .and_then(|a| a.get("accountCapabilities"))
                .and_then(|c| c.get(CAP_SUBMISSION))
        });
        let api_url = https_template(doc.get("apiUrl"))?.ok_or(JmapError::NotJmap)?;
        let download_url = https_template(doc.get("downloadUrl"))?.ok_or(JmapError::NotJmap)?;
        let upload_url = https_template(doc.get("uploadUrl"))?.ok_or(JmapError::NotJmap)?;
        let event_source_url = https_template(doc.get("eventSourceUrl"))?;
        let state = doc
            .get("state")
            .and_then(Value::as_str)
            .filter(|s| s.len() <= 1024)
            .ok_or(JmapError::Protocol)?
            .to_owned();
        Ok(Self {
            api_url,
            download_url,
            upload_url,
            event_source_url,
            state,
            mail_account,
            submission_account,
            limits: CoreLimits::parse(core),
            announced_upload: core
                .get("maxSizeUpload")
                .and_then(Value::as_u64)
                .filter(|v| *v > 0),
            mailboxes_per_email: mail_caps
                .and_then(|c| c.get("maxMailboxesPerEmail"))
                .and_then(Value::as_u64),
            attachment_limit: mail_caps
                .and_then(|c| c.get("maxSizeAttachmentsPerEmail"))
                .and_then(Value::as_u64),
            scheduled_send: submission_caps.is_some_and(|c| {
                c.get("maxDelayedSend").and_then(Value::as_u64).unwrap_or(0) > 0
                    && c.get("submissionExtensions")
                        .and_then(|e| e.get("FUTURERELEASE"))
                        .is_some()
            }),
            mail_share: caps.get("urn:ietf:params:jmap:mail:share").is_some(),
        })
    }

    /// Core limits as advertised.
    pub fn limits(&self) -> CoreLimits {
        self.limits
    }

    /// The session `state` (changes when accounts or capabilities change).
    pub fn state(&self) -> &str {
        &self.state
    }

    /// The primary mail account id.
    pub fn mail_account(&self) -> &str {
        &self.mail_account
    }

    /// The primary submission account id, when submission is offered (otherwise SMTP settings or
    /// "sending unavailable", providers.md).
    pub fn submission_account(&self) -> Option<&str> {
        self.submission_account.as_deref()
    }

    /// Whether the server offers EventSource push.
    pub fn has_event_source(&self) -> bool {
        self.event_source_url.is_some()
    }

    /// The domain capability model. `auth` says how this session authenticated; `has_archive` whether a
    /// mailbox with role `archive` exists.
    pub fn domain_capabilities(&self, bearer: bool, has_archive: bool) -> Capabilities {
        Capabilities {
            // `mailboxIds` is a set: labels unless the server allows one mailbox per email.
            mailbox_model: if self.mailboxes_per_email == Some(1) {
                MailboxModel::Folders
            } else {
                MailboxModel::Labels
            },
            native_thread_ids: true,
            delta: DeltaSupport::JmapState,
            server_search: true,
            push: if self.has_event_source() {
                PushSupport::JmapEventSource
            } else {
                PushSupport::None
            },
            drafts: true,
            native_scheduled_send: self.submission_account.is_some() && self.scheduled_send,
            send_as: false,
            shared_mailboxes: false,
            // A move is one `mailboxIds` patch; the id stays the same.
            atomic_move: true,
            uidplus: true,
            attachment_size_limit: self.attachment_limit,
            archive: if has_archive {
                ArchiveSemantics::ArchiveFolder
            } else {
                ArchiveSemantics::None
            },
            sent_copy: Default::default(),
            auth_methods: AuthMethods {
                password: !bearer,
                app_password: false,
                oauth2: false,
                api_token: bearer,
            },
        }
    }
}

impl fmt::Debug for JmapSession {
    /// URLs and account ids are left out (a URL can carry a token; ids are account data).
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JmapSession")
            .field("limits", &self.limits)
            .field("submission", &self.submission_account.is_some())
            .field("event_source", &self.has_event_source())
            .finish_non_exhaustive()
    }
}

/// Percent-encodes everything outside RFC 3986 unreserved (RFC 6570 simple expansion).
fn pct(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Expands RFC 6570 level-1 variables (`{name}`) of a JMAP URL template. Unknown variables expand to empty.
pub fn expand_template(template: &str, vars: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        match after.find('}') {
            Some(close) => {
                let name = &after[..close];
                if let Some((_, v)) = vars.iter().find(|(k, _)| *k == name) {
                    out.push_str(&pct(v));
                }
                rest = &after[close + 1..];
            }
            None => {
                out.push_str(&rest[open..]);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}
