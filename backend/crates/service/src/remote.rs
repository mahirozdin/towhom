// SPDX-License-Identifier: AGPL-3.0-only
//! Image proxy and one-click unsubscribe (P8.20; ADR-0003 step 3, RFC 8058, I-03, I-06, I-08, I-09, I-11).
//!
//! The backend sources of the reader's remote content (P11.04). The client never sends or opens a remote URL: it
//! names a message (and, for an image, a placeholder index) and the backend takes the URL from the message it
//! fetches itself, transiently, through the account's adapter.
//!
//! * [`Service::remote_image`] — organization, `MailboxRead`, a live grant on the account (any scope reads), the
//!   quota; the message's stored size is admitted, the message is fetched and run through the same server HTML
//!   pass as the body, and image `index` of its `remote_images` list (tracking pixels are not listed) is fetched
//!   through [`RemoteFetch`] (production: [`crate::remote_http::GuardedFetch`], every hop through the SSRF egress
//!   guard, no cookie/referrer/authorization/client IP/client user agent, bounded size and time). Only bytes that
//!   sniff as PNG, GIF, JPEG or WebP are served, under that type; nothing is cached or stored (I-06).
//! * [`Service::unsubscribe`] — organization, `MailboxModify`, a live `manage` grant (read-only `403`, ungranted
//!   `404`), the quota and a dedicated per-user and per-account unsubscribe limit. Never for a message in a junk
//!   folder or flagged `phishing_suspected`. The headers are re-read from the provider ([`header_fields`]) and
//!   [`one_click_target`] decides: exactly one `List-Unsubscribe` whose first HTTPS URI is a safe target, exactly
//!   one `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, and a `DKIM-Signature` covering both that the
//!   provider's trusted `Authentication-Results` reports as `dkim=pass` — that signature itself: the result's
//!   `header.b` prefix names it and no other signature of the domain, or without `header.b` it is the only
//!   signature of the result's domain. "Trusted" is the topmost
//!   `Authentication-Results` field (RFC 8601 §5: the receiving MTA adds it on top and removes copies claiming its
//!   own authserv-id) and only when its authserv-id is one the deployment configured
//!   ([`RemoteConfig::trusted_authserv_ids`]); with none configured nothing qualifies (fail closed). Then the
//!   RFC 8058 POST is made through the egress guard (HTTPS only, no redirect followed). Every attempt that passed
//!   authorization is audited (`mail.unsubscribe`: succeeded, denied or failed; codes and IDs only).
//!
//! Errors: an unknown index, a refused target and a non-image answer are `not_found`; an over-limit message or
//! image is `too_large`; a remote failure is `provider_unavailable`; a message that does not qualify for one-click
//! unsubscribe is `409 conflict` ([`ServiceError::NotOffered`]). Without [`RemoteConfig`] (and the stream
//! configuration for the account adapters) every call is `provider_unavailable`. Errors and `Debug` never carry a
//! URL, header value or body.

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use billing::quota::{Limit, Quota, QuotaConfig, Subject};
use domain::id::{MailboxAccountId, MessageId};
use mime::{HtmlLimits, TextKind};
use provider_core::{AccountRef, ProviderRef};
use provider_sync::key::parse_key;
use provider_sync::stream::{Sniffed, StreamError, StreamLimits, admit_size, sniff};
use storage::audit::{self, AuditEvent, AuditOutcome};
use tenancy::authz::Permission;

use crate::streams::stream_error;
use crate::{
    Caller, MODIFY_SCOPES, READ_SCOPES, Service, ServiceError, has_grant, now_ms, require_read,
};

/// Audit action of every one-click unsubscribe attempt.
pub const AUDIT_ACTION: &str = "mail.unsubscribe";
/// Longest `List-Unsubscribe` URI accepted (the client's limit, `reader/unsubscribe.ts`).
pub const MAX_UNSUBSCRIBE_URL: usize = 2048;
/// The RFC 8058 POST body.
pub const ONE_CLICK_BODY: &str = "List-Unsubscribe=One-Click";
/// Longest top-level header block read for the unsubscribe decision; a longer one never qualifies.
pub const MAX_HEADER_BYTES: usize = 256 * 1024;
/// Most top-level header fields read; a message with more never qualifies.
pub const MAX_HEADER_FIELDS: usize = 2000;

/// Image proxy and unsubscribe bounds. Engineering defaults, not entitlements.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RemoteLimits {
    /// Largest image served (the reader accepts at most 1 MiB, `reader/remote.ts`).
    pub max_image_bytes: u64,
    /// Placeholder indices served per message (the reader loads at most 100).
    pub max_images: usize,
    /// Deadline of one remote exchange, redirects and body included.
    pub timeout: Duration,
    /// Redirects followed for an image (none for unsubscribe).
    pub max_redirects: u32,
    /// One-click unsubscribes per user per window.
    pub unsubscribe_per_user: Limit,
    /// One-click unsubscribes per mailbox account per window.
    pub unsubscribe_per_account: Limit,
}

impl Default for RemoteLimits {
    fn default() -> Self {
        Self {
            max_image_bytes: 1024 * 1024,
            max_images: 100,
            timeout: Duration::from_secs(10),
            max_redirects: 3,
            unsubscribe_per_user: Limit {
                requests: 30,
                window_ms: 60 * 60 * 1000,
            },
            unsubscribe_per_account: Limit {
                requests: 30,
                window_ms: 60 * 60 * 1000,
            },
        }
    }
}

/// Why a remote exchange failed. Carries no URL, host or address.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FetchError {
    /// The target is not allowed: egress policy (private, metadata, reserved), scheme, credentials in the URL,
    /// malformed URL, too many redirects or an `https` → `http` downgrade.
    Refused,
    /// The answer is over the size limit.
    TooLarge,
    /// DNS, connect, TLS, protocol, timeout or a non-success status.
    Failed,
}

impl FetchError {
    /// Stable code for logs.
    pub fn code(self) -> &'static str {
        match self {
            Self::Refused => "remote_refused",
            Self::TooLarge => "remote_too_large",
            Self::Failed => "remote_failed",
        }
    }
}

/// A boxed, sendable future of the remote port.
pub type FetchFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, FetchError>> + Send + 'a>>;

/// The outbound side: an image GET and the RFC 8058 POST. Production: [`crate::remote_http::GuardedFetch`].
pub trait RemoteFetch: Send + Sync {
    /// GETs an `http`/`https` image URL (redirects re-checked, at most [`RemoteLimits::max_redirects`]); the body
    /// bytes, at most [`RemoteLimits::max_image_bytes`].
    fn fetch_image<'a>(
        &'a self,
        url: &'a str,
        limits: &'a RemoteLimits,
    ) -> FetchFuture<'a, Vec<u8>>;

    /// POSTs [`ONE_CLICK_BODY`] to an `https` URL; `Ok` for a 2xx answer (no redirect is followed).
    fn one_click<'a>(&'a self, url: &'a str, limits: &'a RemoteLimits) -> FetchFuture<'a, ()>;
}

/// Image proxy and unsubscribe configuration of the API process.
pub struct RemoteConfig {
    /// The outbound port.
    pub fetch: Box<dyn RemoteFetch>,
    /// Bounds.
    pub limits: RemoteLimits,
    /// Authserv-ids of the providers' receiving MTAs whose topmost `Authentication-Results` is trusted for the
    /// unsubscribe DKIM check and for the result a body reports (P21.14; lower case compared). Empty: no message
    /// qualifies and no result is reported.
    pub trusted_authserv_ids: Vec<String>,
    quota: Quota,
}

impl RemoteConfig {
    /// A configuration over `fetch` with `limits`, trusting `trusted_authserv_ids`.
    pub fn new(
        fetch: Box<dyn RemoteFetch>,
        limits: RemoteLimits,
        trusted_authserv_ids: Vec<String>,
    ) -> Self {
        let quota = Quota::new(QuotaConfig {
            user: Some(limits.unsubscribe_per_user),
            mailbox: Some(limits.unsubscribe_per_account),
            ..QuotaConfig::unlimited()
        });
        Self {
            fetch,
            limits,
            trusted_authserv_ids: trusted_authserv_ids
                .into_iter()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect(),
            quota,
        }
    }
}

impl fmt::Debug for RemoteConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RemoteConfig")
            .field("limits", &self.limits)
            .field("trusted_authserv_ids", &self.trusted_authserv_ids.len())
            .finish_non_exhaustive()
    }
}

/// A proxied image. Transient; `Debug` shows only the type and length.
#[derive(Clone, PartialEq, Eq)]
pub struct RemoteImage {
    /// The sniffed type: `image/png`, `image/gif`, `image/jpeg` or `image/webp`.
    pub content_type: &'static str,
    /// The bytes.
    pub bytes: Vec<u8>,
}

impl RemoteImage {
    /// Response headers: the sniffed type and length, no sniffing, no script, no referrer, same-origin only
    /// (`Cache-Control: no-store` is set on every API response).
    pub fn response_headers(&self) -> Vec<(&'static str, String)> {
        vec![
            ("content-type", self.content_type.to_owned()),
            ("content-length", self.bytes.len().to_string()),
            ("x-content-type-options", "nosniff".to_owned()),
            (
                "content-security-policy",
                "default-src 'none'; sandbox".to_owned(),
            ),
            ("referrer-policy", "no-referrer".to_owned()),
            ("cross-origin-resource-policy", "same-origin".to_owned()),
        ]
    }
}

impl fmt::Debug for RemoteImage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RemoteImage")
            .field("content_type", &self.content_type)
            .field("len", &self.bytes.len())
            .finish()
    }
}

/// A one-click unsubscribe the list endpoint accepted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Unsubscribed {
    /// Host of the list endpoint.
    pub host: String,
}

/// One top-level header field, unfolded. `Debug` shows only the name.
#[derive(Clone, PartialEq, Eq)]
pub struct HeaderField {
    /// Field name as written.
    pub name: String,
    /// Unfolded value (CRLF of folds removed), lossy UTF-8, surrounding whitespace trimmed.
    pub value: String,
}

impl HeaderField {
    fn is(&self, name: &str) -> bool {
        self.name.trim().eq_ignore_ascii_case(name)
    }
}

impl fmt::Debug for HeaderField {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HeaderField")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

/// The top-level header fields of a raw message, unfolded, in order. `None` when the header block is longer than
/// [`MAX_HEADER_BYTES`] or has more than [`MAX_HEADER_FIELDS`] fields (a field beyond the bound could change the
/// decision, so such a message never qualifies). Lines without a colon are skipped.
pub fn header_fields(raw: &[u8]) -> Option<Vec<HeaderField>> {
    let (fields, complete) = read_fields(raw, MAX_HEADER_BYTES, MAX_HEADER_FIELDS);
    complete.then_some(fields)
}

/// Header fields shown to the reader (P21.12): at most this many …
pub const SHOWN_HEADER_FIELDS: usize = 200;
/// … each value at most this many bytes …
pub const SHOWN_HEADER_VALUE_BYTES: usize = 8 * 1024;
/// … and all names and values together at most this many.
pub const SHOWN_HEADER_BYTES: usize = 64 * 1024;

/// `s` cut to at most `max` bytes at a character boundary; `true` when something was cut.
fn cut(s: &mut String, max: usize) -> bool {
    if s.len() <= max {
        return false;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
    true
}

/// The header fields the reader shows, in order, and whether something was left out or cut to stay within
/// [`SHOWN_HEADER_FIELDS`], [`SHOWN_HEADER_VALUE_BYTES`] and [`SHOWN_HEADER_BYTES`].
pub fn shown_header_fields(block: &[u8]) -> (Vec<HeaderField>, bool) {
    let (fields, complete) = read_fields(block, MAX_HEADER_BYTES, SHOWN_HEADER_FIELDS);
    let mut truncated = !complete;
    let mut left = SHOWN_HEADER_BYTES;
    let mut out = Vec::with_capacity(fields.len());
    for mut f in fields {
        if f.name.len() >= left {
            return (out, true);
        }
        left -= f.name.len();
        truncated |= cut(&mut f.value, SHOWN_HEADER_VALUE_BYTES.min(left));
        left -= f.value.len();
        out.push(f);
    }
    (out, truncated)
}

/// The top-level header fields in order, and whether the whole header block was read within the bounds.
fn read_fields(raw: &[u8], max_bytes: usize, max_fields: usize) -> (Vec<HeaderField>, bool) {
    let mut out: Vec<HeaderField> = Vec::new();
    let mut read = 0usize;
    let mut current: Option<(String, Vec<u8>)> = None;
    let flush = |current: &mut Option<(String, Vec<u8>)>, out: &mut Vec<HeaderField>| {
        if let Some((name, value)) = current.take() {
            out.push(HeaderField {
                name,
                value: String::from_utf8_lossy(&value).trim().to_owned(),
            });
        }
    };
    for line in raw.split(|&b| b == b'\n') {
        read += line.len() + 1;
        if read > max_bytes + 1 {
            flush(&mut current, &mut out);
            return (out, false);
        }
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.is_empty() {
            break;
        }
        if line[0] == b' ' || line[0] == b'\t' {
            if let Some((_, value)) = current.as_mut() {
                value.extend_from_slice(line);
            }
            continue;
        }
        flush(&mut current, &mut out);
        if out.len() >= max_fields {
            return (out, false);
        }
        if let Some(colon) = line.iter().position(|&b| b == b':') {
            let name = String::from_utf8_lossy(&line[..colon]).into_owned();
            current = Some((name, line[colon + 1..].to_vec()));
        }
    }
    flush(&mut current, &mut out);
    (out, true)
}

/// A safe one-click target: `https`, at most [`MAX_UNSUBSCRIBE_URL`] characters, no control character, space or
/// backslash, no credentials, a DNS name with a dot that is not a local name (never an IP literal). The egress
/// guard checks the resolved addresses again when the POST is made.
fn safe_https(raw: &str) -> Option<url::Url> {
    if raw.len() > MAX_UNSUBSCRIBE_URL
        || raw
            .chars()
            .any(|c| c.is_control() || c == ' ' || c == '\\' || c == '\u{7f}')
    {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let Some(url::Host::Domain(host)) = url.host() else {
        return None;
    };
    let host = host.to_ascii_lowercase();
    if !host.contains('.')
        || [".localhost", ".local", ".internal"]
            .iter()
            .any(|s| host.ends_with(s))
    {
        return None;
    }
    Some(url)
}

/// Removes RFC 5322 comments (nested parentheses, backslash escapes) outside quoted strings.
fn strip_comments(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut depth = 0usize;
    let mut quoted = false;
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                let next = chars.next();
                if depth == 0 {
                    out.push(c);
                    out.extend(next);
                }
            }
            '"' if depth == 0 => {
                quoted = !quoted;
                out.push(c);
            }
            '(' if !quoted => depth += 1,
            ')' if !quoted && depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    out
}

fn domain_of(value: &str) -> String {
    let v = value.trim().trim_matches('"');
    let v = v.rsplit_once('@').map_or(v, |(_, d)| d);
    v.trim_end_matches('.').to_ascii_lowercase()
}

/// One `dkim=pass` result of the trusted `Authentication-Results`: the signing domain and, when reported, the
/// RFC 6008 `header.b` prefix of the signature that passed.
struct DkimPass {
    domain: String,
    b_prefix: Option<String>,
}

/// The topmost `Authentication-Results` when a trusted server wrote it (`trusted` holds lower-case authserv-ids),
/// else `None`. The ones below it came with the message, whatever server they name (RFC 8601 §5).
pub(crate) fn trusted_results<'a>(
    fields: &'a [HeaderField],
    trusted: &[String],
) -> Option<&'a HeaderField> {
    let top = fields.iter().find(|f| f.is("authentication-results"))?;
    let value = strip_comments(&top.value);
    let authserv = value
        .split(';')
        .next()
        .and_then(|p| p.split_whitespace().next())?
        .to_ascii_lowercase();
    trusted.contains(&authserv).then_some(top)
}

/// The `dkim=pass` results of the topmost `Authentication-Results` from a trusted authserv-id (`header.d`, or the
/// domain of `header.i`; plus `header.b`).
fn trusted_dkim_pass(fields: &[HeaderField], trusted: &[String]) -> Vec<DkimPass> {
    let Some(top) = trusted_results(fields, trusted) else {
        return Vec::new();
    };
    let value = strip_comments(&top.value);
    let mut out = Vec::new();
    for resinfo in value.split(';').skip(1) {
        let mut tokens = resinfo.split_whitespace();
        let Some(method) = tokens.next() else {
            continue;
        };
        let Some((name, result)) = method.split_once('=') else {
            continue;
        };
        let name = name.split('/').next().unwrap_or(name);
        if !name.eq_ignore_ascii_case("dkim") || !result.eq_ignore_ascii_case("pass") {
            continue;
        }
        let mut domain = None;
        let mut b_prefix = None;
        for prop in tokens {
            let Some((key, val)) = prop.split_once('=') else {
                continue;
            };
            if key.eq_ignore_ascii_case("header.d")
                || (key.eq_ignore_ascii_case("header.i") && domain.is_none())
            {
                let d = domain_of(val);
                if !d.is_empty() {
                    domain = Some(d);
                }
            } else if key.eq_ignore_ascii_case("header.b") {
                let b = val.trim().trim_matches('"');
                if !b.is_empty() {
                    b_prefix = Some(b.to_owned());
                }
            }
        }
        if let Some(domain) = domain {
            out.push(DkimPass { domain, b_prefix });
        }
    }
    out
}

/// A `DKIM-Signature`'s `d=` domain, `b=` value (whitespace removed) and whether its `h=` covers both list headers.
struct Signature {
    domain: String,
    b: String,
    covers: bool,
}

fn signature(sig: &HeaderField) -> Option<Signature> {
    let mut domain = None;
    let mut b = String::new();
    let mut covers = false;
    for tag in sig.value.split(';') {
        let Some((k, v)) = tag.split_once('=') else {
            continue;
        };
        let v: String = v.chars().filter(|c| !c.is_whitespace()).collect();
        match k.trim().to_ascii_lowercase().as_str() {
            "d" => domain = Some(domain_of(&v)),
            "b" => b = v,
            "h" => {
                let signed: Vec<String> = v.split(':').map(str::to_ascii_lowercase).collect();
                covers = signed.iter().any(|h| h == "list-unsubscribe")
                    && signed.iter().any(|h| h == "list-unsubscribe-post");
            }
            _ => {}
        }
    }
    domain
        .filter(|d| !d.is_empty())
        .map(|domain| Signature { domain, b, covers })
}

/// The RFC 8058 one-click target of a message, or `None` when it does not qualify: exactly one `List-Unsubscribe`
/// whose first HTTPS URI in angle brackets is safe, exactly one `List-Unsubscribe-Post` equal to
/// `List-Unsubscribe=One-Click`, and a `DKIM-Signature` covering both that the topmost, trusted
/// `Authentication-Results` reports as `dkim=pass` (its `d=` domain, and its `b=` the only one of that domain the
/// `header.b` prefix names, or the only signature of that domain; `trusted` holds lower-case authserv-ids).
pub fn one_click_target(fields: &[HeaderField], trusted: &[String]) -> Option<url::Url> {
    let list: Vec<&HeaderField> = fields.iter().filter(|f| f.is("list-unsubscribe")).collect();
    let post: Vec<&HeaderField> = fields
        .iter()
        .filter(|f| f.is("list-unsubscribe-post"))
        .collect();
    let ([list], [post]) = (list.as_slice(), post.as_slice()) else {
        return None;
    };
    let post: String = post.value.chars().filter(|c| !c.is_whitespace()).collect();
    if !post.eq_ignore_ascii_case(ONE_CLICK_BODY) {
        return None;
    }
    let first_https = list
        .value
        .split('<')
        .skip(1)
        .filter_map(|s| s.split_once('>').map(|(uri, _)| uri.trim()))
        .find(|uri| {
            uri.get(..8)
                .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
        })?;
    let target = safe_https(first_https)?;
    let passed = trusted_dkim_pass(fields, trusted);
    let signatures: Vec<Signature> = fields
        .iter()
        .filter(|f| f.is("dkim-signature"))
        .filter_map(signature)
        .collect();
    // A pass belongs to one signature: the only signature of its domain its `header.b` prefix names, or, without
    // `header.b`, the only signature of its domain. A prefix naming several signatures proves none of them, and a
    // covering signature never borrows the pass of another one.
    let named = |sig: &Signature, prefix: &str| !sig.b.is_empty() && sig.b.starts_with(prefix);
    let verified = |sig: &Signature| {
        passed.iter().any(|p| {
            p.domain == sig.domain
                && match &p.b_prefix {
                    Some(prefix) => {
                        named(sig, prefix)
                            && signatures
                                .iter()
                                .filter(|s| s.domain == sig.domain && named(s, prefix))
                                .count()
                                == 1
                    }
                    None => signatures.iter().filter(|s| s.domain == sig.domain).count() == 1,
                }
        })
    };
    let covered = signatures.iter().any(|sig| sig.covers && verified(sig));
    covered.then_some(target)
}

/// Remote image URLs of a raw message, indexed like the body's placeholders: the top-level HTML part through the
/// server sanitizer pass, exactly as the body stream serves it (none for a text body or the simplified mode).
pub fn remote_image_urls(raw: &[u8], limits: &StreamLimits) -> Result<Vec<String>, StreamError> {
    let mime_limits = mime::Limits {
        max_message_bytes: usize::try_from(limits.max_message_bytes).unwrap_or(usize::MAX),
        ..mime::Limits::default()
    };
    let canonical = mime::parse(raw, &mime_limits).map_err(|e| match e {
        mime::MimeError::TooLarge { size, limit } => StreamError::TooLarge {
            size: size as u64,
            limit: limit as u64,
        },
        mime::MimeError::NotAMessage => StreamError::NotFound,
    })?;
    let Some(part) = canonical
        .body
        .iter()
        .find(|p| p.nested_depth == 0 && p.kind == TextKind::Html)
    else {
        return Ok(Vec::new());
    };
    Ok(mime::extract_part(part, &HtmlLimits::default())
        .html
        .filter(|pass| pass.html.is_some())
        .map(|pass| pass.remote_images)
        .unwrap_or_default())
}

fn fetch_error(e: FetchError) -> ServiceError {
    match e {
        FetchError::Refused => ServiceError::NotFound,
        FetchError::TooLarge => ServiceError::TooLarge,
        FetchError::Failed => ServiceError::Unavailable,
    }
}

/// A placeholder index: 1–6 ASCII digits below `max`; anything else matches no image.
fn image_index(raw: &str, max: usize) -> Option<usize> {
    if raw.is_empty() || raw.len() > 6 || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse::<usize>().ok().filter(|i| *i < max)
}

impl Service {
    /// Enables the image proxy and one-click unsubscribe (they also need [`Service::with_streams`] for the
    /// account adapters).
    pub fn with_remote(mut self, config: RemoteConfig) -> Self {
        self.remote = Some(Arc::new(config));
        self
    }

    fn remote_config(&self) -> Result<Arc<RemoteConfig>, ServiceError> {
        self.remote.clone().ok_or(ServiceError::Unavailable)
    }

    /// `GET /v1/accounts/{account}/messages/{message}/remote-images/{index}`: remote image `index` of the message's
    /// sanitized body, fetched through the egress guard and served only as a sniffed raster image.
    pub async fn remote_image(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
        index: &str,
    ) -> Result<RemoteImage, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        require_read(&mut auth, account).await?;
        let (key, size) = self.live_message(&mut auth, account, message).await?;
        self.charge(&auth, Some(account))?;
        let organization = auth.context.organization;
        drop(auth);
        let streams = self.streams.clone().ok_or(ServiceError::Unavailable)?;
        let remote = self.remote_config()?;
        let index = image_index(index, remote.limits.max_images).ok_or(ServiceError::NotFound)?;
        admit_size(u64::try_from(size).unwrap_or(0), &streams.limits).map_err(stream_error)?;
        let key = parse_key(account, &key).ok_or(ServiceError::Internal("provider_key"))?;
        let reference = ProviderRef::new(AccountRef::new(organization, account), key);
        let urls = streams
            .source
            .open_remote_images(&reference, &streams.limits)
            .await
            .map_err(stream_error)?;
        let url = urls.get(index).ok_or(ServiceError::NotFound)?;
        let bytes = remote
            .fetch
            .fetch_image(url, &remote.limits)
            .await
            .map_err(fetch_error)?;
        drop(urls);
        if bytes.len() as u64 > remote.limits.max_image_bytes {
            return Err(ServiceError::TooLarge);
        }
        let content_type = match sniff(&bytes) {
            Some(Sniffed::Png) => "image/png",
            Some(Sniffed::Gif) => "image/gif",
            Some(Sniffed::Jpeg) => "image/jpeg",
            Some(Sniffed::Webp) => "image/webp",
            _ => return Err(ServiceError::NotFound),
        };
        Ok(RemoteImage {
            content_type,
            bytes,
        })
    }

    /// `POST /v1/accounts/{account}/messages/{message}/unsubscribe` with `Idempotency-Key: key`: the RFC 8058
    /// one-click POST for a qualifying message, re-checked from the provider's copy of its headers.
    pub async fn unsubscribe(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
        key: &str,
    ) -> Result<Unsubscribed, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let membership = auth.context.membership;
        if !has_grant(&mut auth.tx, account, membership, MODIFY_SCOPES).await? {
            return Err(
                if has_grant(&mut auth.tx, account, membership, READ_SCOPES).await? {
                    ServiceError::ScopeRequired
                } else {
                    ServiceError::NotFound
                },
            );
        }
        let (provider_key, size) = self.live_message(&mut auth, account, message).await?;
        let (junk, phishing): (bool, bool) = sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM message_locations l JOIN folders f ON f.id = l.folder_id
                             WHERE l.message_id = $1::uuid AND f.role = 'junk' AND f.deleted_at IS NULL),
                    EXISTS (SELECT 1 FROM classifications c
                             WHERE c.message_id = $1::uuid AND 'phishing_suspected' = ANY (c.reason_codes))",
        )
        .bind(message.to_string())
        .fetch_one(&mut *auth.tx)
        .await?;
        self.charge(&auth, Some(account))?;
        let organization = auth.context.organization;
        let user = auth.context.user;
        drop(auth);
        let streams = self.streams.clone().ok_or(ServiceError::Unavailable)?;
        let remote = self.remote_config()?;
        remote
            .quota
            .check(
                &[Subject::User(user), Subject::Mailbox(account)],
                now_ms() as u64,
            )
            .map_err(|e| ServiceError::RateLimited {
                retry_after_s: e.retry_after_s,
            })?;
        let audit = |outcome| self.audit_unsubscribe(organization, caller, message, outcome);
        if junk || phishing {
            audit(AuditOutcome::Denied).await?;
            return Err(ServiceError::NotOffered);
        }
        admit_size(u64::try_from(size).unwrap_or(0), &streams.limits).map_err(stream_error)?;
        let parsed =
            parse_key(account, &provider_key).ok_or(ServiceError::Internal("provider_key"))?;
        let reference = ProviderRef::new(AccountRef::new(organization, account), parsed);
        let fields = streams
            .source
            .open_header_fields(&reference, &streams.limits)
            .await
            .map_err(stream_error)?;
        let Some(target) = one_click_target(&fields, &remote.trusted_authserv_ids) else {
            audit(AuditOutcome::Denied).await?;
            return Err(ServiceError::NotOffered);
        };
        drop(fields);
        let host = target.host_str().unwrap_or_default().to_owned();
        match remote
            .fetch
            .one_click(target.as_str(), &remote.limits)
            .await
        {
            Ok(()) => {
                audit(AuditOutcome::Succeeded).await?;
                Ok(Unsubscribed { host })
            }
            Err(FetchError::Refused) => {
                audit(AuditOutcome::Denied).await?;
                Err(ServiceError::NotOffered)
            }
            Err(_) => {
                audit(AuditOutcome::Failed).await?;
                Err(ServiceError::Unavailable)
            }
        }
    }

    /// The stored provider key and size of a live message of the account (404 otherwise).
    async fn live_message(
        &self,
        auth: &mut tenancy::authz::Authorized,
        account: MailboxAccountId,
        message: MessageId,
    ) -> Result<(String, i64), ServiceError> {
        let row: Option<(String, i64)> = sqlx::query_as(
            "SELECT provider_key, size FROM messages
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND deleted_at IS NULL",
        )
        .bind(message.to_string())
        .bind(account.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        row.ok_or(ServiceError::NotFound)
    }

    async fn audit_unsubscribe(
        &self,
        organization: domain::id::OrganizationId,
        caller: &Caller,
        message: MessageId,
        outcome: AuditOutcome,
    ) -> Result<(), ServiceError> {
        let mut tx = tenancy::scoped(&self.pool, organization, Some(caller.user)).await?;
        let mut event = AuditEvent::new(
            organization,
            crate::agents::audit_actor(caller.user),
            AUDIT_ACTION,
            outcome,
            now_ms(),
        );
        event.target = Some(("message", message.uuid()));
        audit::record(&mut tx, &event)
            .await
            .map_err(|_| ServiceError::Internal("audit"))?;
        tx.commit().await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{HeaderField, header_fields, image_index, one_click_target, strip_comments};

    fn trusted() -> Vec<String> {
        vec!["mx.provider.test".to_owned()]
    }

    fn fields(raw: &str) -> Vec<HeaderField> {
        header_fields(raw.as_bytes()).expect("bounded")
    }

    const GOOD: &str = "Authentication-Results: mx.provider.test;\r\n\
\tdkim=pass (2048-bit key) header.d=news.example header.i=@news.example header.b=xyz;\r\n\
\tspf=pass smtp.mailfrom=news.example\r\n\
DKIM-Signature: v=1; a=rsa-sha256; d=news.example; s=s1;\r\n\
\th=from:subject:list-unsubscribe:\r\n\
\t list-unsubscribe-post; b=xyz\r\n\
List-Unsubscribe: <mailto:u@news.example>, <https://news.example/u?t=1>\r\n\
List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\
Subject: Hi\r\n\r\nbody\r\nList-Unsubscribe: <https://body.example/x>\r\n";

    #[test]
    fn a_signed_verified_pair_qualifies() {
        let t = one_click_target(&fields(GOOD), &trusted()).expect("qualifies");
        assert_eq!(t.as_str(), "https://news.example/u?t=1");
    }

    #[test]
    fn folded_fields_unfold_and_the_body_is_not_read() {
        let f = fields(GOOD);
        assert_eq!(f.iter().filter(|h| h.is("list-unsubscribe")).count(), 1);
        let sig = f.iter().find(|h| h.is("dkim-signature")).expect("sig");
        assert!(
            sig.value
                .contains("list-unsubscribe:\t list-unsubscribe-post")
        );
    }

    #[test]
    fn untrusted_or_missing_authentication_results_never_qualify() {
        assert!(one_click_target(&fields(GOOD), &[]).is_none());
        assert!(one_click_target(&fields(GOOD), &["mx.other.test".to_owned()]).is_none());
        // A sender-written result below the provider's topmost one is never read.
        let spoof = GOOD.replacen(
            "Authentication-Results: mx.provider.test;\r\n\tdkim=pass",
            "Authentication-Results: mx.provider.test; dkim=fail header.d=news.example\r\n\
Authentication-Results: mx.provider.test;\r\n\tdkim=pass",
            1,
        );
        assert!(one_click_target(&fields(&spoof), &trusted()).is_none());
        let none = GOOD.replacen("Authentication-Results:", "X-Authentication-Results:", 1);
        assert!(one_click_target(&fields(&none), &trusted()).is_none());
    }

    #[test]
    fn dkim_must_pass_for_the_signing_domain_and_cover_both_headers() {
        let other = GOOD.replacen(
            "header.d=news.example header.i=@news.example",
            "header.d=evil.example",
            1,
        );
        assert!(one_click_target(&fields(&other), &trusted()).is_none());
        let failed = GOOD.replacen("dkim=pass", "dkim=fail", 1);
        assert!(one_click_target(&fields(&failed), &trusted()).is_none());
        let uncovered = GOOD.replacen("\t list-unsubscribe-post; b=xyz", "\t x-other; b=xyz", 1);
        assert!(one_click_target(&fields(&uncovered), &trusted()).is_none());
        let comment_only = GOOD.replacen(
            "dkim=pass (2048-bit key) header.d=news.example header.i=@news.example",
            "dkim=fail (dkim=pass header.d=news.example)",
            1,
        );
        assert!(one_click_target(&fields(&comment_only), &trusted()).is_none());
    }

    /// Two signatures from the same domain: `s1` covers ordinary headers only, `s2` covers both list headers.
    const TWO_SIGS: &str = "Authentication-Results: mx.provider.test;\r\n\
\tdkim=pass header.d=news.example header.b=AAAAaaaa1111;\r\n\
\tdkim=fail header.d=news.example header.b=BBBBbbbb2222\r\n\
DKIM-Signature: v=1; a=rsa-sha256; d=news.example; s=s1; h=from:subject;\r\n\
\t b=AAAAaaaa1111zzzz\r\n\
DKIM-Signature: v=1; a=rsa-sha256; d=news.example; s=s2;\r\n\
\th=from:list-unsubscribe:list-unsubscribe-post; b=BBBBbbbb2222zzzz\r\n\
List-Unsubscribe: <https://news.example/u?t=1>\r\n\
List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\
Subject: Hi\r\n\r\nbody\r\n";

    #[test]
    fn a_covering_signature_never_borrows_another_signatures_pass() {
        // P8 review r1: the pass belongs to `s1` (header.b), the covering `s2` failed.
        assert!(one_click_target(&fields(TWO_SIGS), &trusted()).is_none());
        // Without header.b the pass cannot be tied to one of two same-domain signatures.
        let ambiguous = TWO_SIGS.replacen(" header.b=AAAAaaaa1111", "", 1).replacen(
            "\tdkim=fail header.d=news.example header.b=BBBBbbbb2222",
            "\tspf=pass",
            1,
        );
        assert!(one_click_target(&fields(&ambiguous), &trusted()).is_none());
        // When the pass names the covering signature, it qualifies.
        let covering = TWO_SIGS
            .replacen(
                "dkim=pass header.d=news.example header.b=AAAAaaaa1111",
                "dkim=pass header.d=news.example header.b=BBBBbbbb2222",
                1,
            )
            .replacen(
                "dkim=fail header.d=news.example header.b=BBBBbbbb2222",
                "dkim=fail header.d=news.example header.b=AAAAaaaa1111",
                1,
            );
        let t = one_click_target(&fields(&covering), &trusted()).expect("qualifies");
        assert_eq!(t.as_str(), "https://news.example/u?t=1");
        // A header.b that matches no signature never qualifies.
        let other = GOOD.replacen("header.b=xyz", "header.b=nomatch", 1);
        assert!(one_click_target(&fields(&other), &trusted()).is_none());
    }

    #[test]
    fn a_header_b_prefix_matching_two_signatures_proves_neither() {
        // P8 review r2: the pass names `header.b=SAME` and both same-domain signatures start with it; only the
        // non-covering one may have passed, so the covering one is not verified.
        let ambiguous = TWO_SIGS
            .replacen("header.b=AAAAaaaa1111", "header.b=SAME", 1)
            .replacen(
                "\tdkim=fail header.d=news.example header.b=BBBBbbbb2222",
                "\tspf=pass",
                1,
            )
            .replacen("b=AAAAaaaa1111zzzz", "b=SAMEaaaa1111zzzz", 1)
            .replacen("b=BBBBbbbb2222zzzz", "b=SAMEbbbb2222zzzz", 1);
        assert!(one_click_target(&fields(&ambiguous), &trusted()).is_none());
        // A longer prefix that names exactly the covering signature still qualifies.
        let exact = ambiguous.replacen("header.b=SAME;", "header.b=SAMEbbbb;", 1);
        assert!(one_click_target(&fields(&exact), &trusted()).is_some());
    }

    #[test]
    fn exactly_one_of_each_header_and_the_exact_post_value() {
        let two = GOOD.replacen(
            "Subject: Hi",
            "List-Unsubscribe: <https://other.example/u>\r\nSubject: Hi",
            1,
        );
        assert!(one_click_target(&fields(&two), &trusted()).is_none());
        let two_post = GOOD.replacen(
            "Subject: Hi",
            "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\nSubject: Hi",
            1,
        );
        assert!(one_click_target(&fields(&two_post), &trusted()).is_none());
        let wrong = GOOD.replacen("List-Unsubscribe=One-Click", "List-Unsubscribe=Yes", 1);
        assert!(one_click_target(&fields(&wrong), &trusted()).is_none());
        let no_post = GOOD.replacen(
            "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
            "",
            1,
        );
        assert!(one_click_target(&fields(&no_post), &trusted()).is_none());
    }

    #[test]
    fn unsafe_targets_never_qualify() {
        for target in [
            "http://news.example/u",
            "https://user:pw@news.example/u",
            "https://127.0.0.1/u",
            "https://[::1]/u",
            "https://intranet/u",
            "https://printer.local/u",
            "https://svc.internal/u",
            "https://news.example/a b",
            "https://news.example\\@evil.example/",
        ] {
            let raw = GOOD.replacen(
                "<mailto:u@news.example>, <https://news.example/u?t=1>",
                &format!("<{target}>"),
                1,
            );
            assert!(
                one_click_target(&fields(&raw), &trusted()).is_none(),
                "{target}"
            );
        }
        let long = format!("https://news.example/{}", "a".repeat(2100));
        let raw = GOOD.replacen("https://news.example/u?t=1", &long, 1);
        assert!(one_click_target(&fields(&raw), &trusted()).is_none());
        // Only mailto: no one-click (a mailto unsubscribe would send mail).
        let mailto = GOOD.replacen(", <https://news.example/u?t=1>", "", 1);
        assert!(one_click_target(&fields(&mailto), &trusted()).is_none());
    }

    #[test]
    fn oversized_header_blocks_are_refused() {
        let mut raw = String::from("Subject: x\r\n");
        while raw.len() < 300 * 1024 {
            raw.push_str("X-Pad: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\n");
        }
        assert!(header_fields(raw.as_bytes()).is_none());
        assert!(header_fields(b"").expect("empty").is_empty());
    }

    #[test]
    fn comments_and_indices() {
        assert_eq!(strip_comments("a (b (c) d) e \"(q)\""), "a  e \"(q)\"");
        assert_eq!(image_index("0", 100), Some(0));
        assert_eq!(image_index("99", 100), Some(99));
        assert_eq!(image_index("100", 100), None);
        assert_eq!(image_index("-1", 100), None);
        assert_eq!(image_index("+1", 100), None);
        assert_eq!(image_index("", 100), None);
        assert_eq!(image_index("1234567", 10_000_000), None);
    }
}
