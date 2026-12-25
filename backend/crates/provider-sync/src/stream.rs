// SPDX-License-Identifier: AGPL-3.0-only
//! Short-lived, scope-bound body and attachment streams (P8.08; blueprint §8.6, ADR-0006, I-03, I-06).
//!
//! Bodies and attachments go provider → backend → client on demand. The backend fetches the message
//! transiently, extracts the one thing asked for in RAM and hands it to the response; nothing is written to
//! disk, a queue, a log or a cache (I-06). A client never connects to the provider (I-03).
//!
//! * **Grant** ([`StreamKeyring`]): an opaque, HMAC-SHA256-tagged token bound to the organization, the
//!   mailbox account, the user it was issued to, the ToWhom message and the target (body, or one attachment
//!   part), with an expiry of at most [`MAX_GRANT_TTL_MS`]. Verification checks the tag in constant time,
//!   the expiry and that every scope field equals the request's; any refusal is the same `not_found`, so a
//!   token never tells whether another tenant's message exists. Keys rotate like change-feed cursors.
//! * **Limits** ([`StreamLimits`], engineering defaults, not entitlements): the raw message size is checked
//!   before the fetch and again after it; an attachment's decoded size before it is decoded.
//! * **Attachments** ([`AttachmentStream`]): sanitized filename (`mime`), declared vs sniffed type check,
//!   executables never auto-open (served as `application/octet-stream`, attachment disposition, preview
//!   blocked), scriptable types (HTML, SVG) never previewed, archives checked against decompression-bomb
//!   limits from their own directory without inflating anything, and response headers that forbid sniffing,
//!   caching and script execution.

use std::fmt;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use domain::error::{ApiError, ApiErrorCode};
use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId, Uuid};
use hmac::{Hmac, KeyInit, Mac};
use mime::{AttachmentDescriptor, HtmlLimits, Limits, PartError, TextKind};
use provider_core::{FetchFields, ProviderAdapter, ProviderError, ProviderRef};
use sha2::Sha256;
use zeroize::Zeroizing;

/// Domain separator of the grant tag.
pub const MAC_CONTEXT: &[u8] = b"towhom.stream-grant.v1";
/// Default grant lifetime: long enough to start a download, short enough that a leaked URL is useless soon.
pub const DEFAULT_GRANT_TTL_MS: i64 = 60_000;
/// Longest grant lifetime the keyring issues or accepts.
pub const MAX_GRANT_TTL_MS: i64 = 300_000;
/// Longest header block handed on with a body.
pub const MAX_HEADER_BLOCK_BYTES: usize = 256 * 1024;
/// Longest attachment part id accepted (IMAP section numbers such as `2.1.3`).
pub const MAX_PART_ID_CHARS: usize = 64;

const VERSION: u8 = 1;
const FIXED_LEN: usize = 1 + 1 + 16 * 4 + 8 + 1 + 1;
const TAG_LEN: usize = 32;
const MAX_TOKEN_CHARS: usize = 512;

type HmacSha256 = Hmac<Sha256>;

/// What a grant opens.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum StreamTarget {
    /// The message body (sanitized HTML or plain text).
    Body,
    /// One attachment part, by IMAP section number.
    Attachment(String),
    /// The raw message (its source).
    Raw,
}

impl StreamTarget {
    /// An attachment target; `None` unless `part_id` is a section number (`1`, `2.1`, …).
    pub fn attachment(part_id: &str) -> Option<Self> {
        let ok = !part_id.is_empty()
            && part_id.len() <= MAX_PART_ID_CHARS
            && part_id
                .split('.')
                .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        ok.then(|| Self::Attachment(part_id.to_owned()))
    }
}

/// Everything a grant is bound to. The request handler builds the expected scope from the authenticated
/// principal and the path, after its own authorization check (grant scope `read` on the account).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct StreamScope {
    /// Tenant.
    pub organization: OrganizationId,
    /// Mailbox account.
    pub account: MailboxAccountId,
    /// The user the grant was issued to.
    pub user: UserId,
    /// The ToWhom message.
    pub message: MessageId,
    /// Body or one attachment.
    pub target: StreamTarget,
}

/// An issued grant: the opaque token for the stream URL and when it stops working.
#[derive(Clone, PartialEq, Eq)]
pub struct StreamGrant {
    /// Opaque token (base64url).
    pub token: String,
    /// Expiry, Unix ms.
    pub expires_at_ms: i64,
}

impl fmt::Debug for StreamGrant {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StreamGrant")
            .field("token", &"<redacted>")
            .field("expires_at_ms", &self.expires_at_ms)
            .finish()
    }
}

/// One grant signing key (32 bytes from the secret store) with its key ID.
pub struct StreamKey {
    id: u8,
    secret: Zeroizing<[u8; 32]>,
}

impl StreamKey {
    /// A key with ID `id`.
    pub fn new(id: u8, secret: [u8; 32]) -> Self {
        Self {
            id,
            secret: Zeroizing::new(secret),
        }
    }

    fn mac(&self, body: &[u8]) -> HmacSha256 {
        let mut mac = <HmacSha256 as KeyInit>::new_from_slice(self.secret.as_slice())
            .expect("HMAC takes any key length");
        mac.update(MAC_CONTEXT);
        mac.update(body);
        mac
    }
}

impl fmt::Debug for StreamKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StreamKey")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

/// Why a grant was refused (internal detail: the API answer is always `not_found`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantError {
    /// Not base64url, wrong length, version or target encoding.
    Malformed,
    /// Signed with a key this keyring does not hold (retired).
    UnknownKey,
    /// Tag mismatch: forged or altered.
    BadSignature,
    /// Past its expiry, or claiming a lifetime longer than [`MAX_GRANT_TTL_MS`].
    Expired,
    /// Authentic, but for another organization, account, user, message or target.
    WrongScope,
}

impl GrantError {
    /// Stable machine code for logs.
    pub fn code(self) -> &'static str {
        match self {
            Self::Malformed => "grant_malformed",
            Self::UnknownKey => "grant_unknown_key",
            Self::BadSignature => "grant_bad_signature",
            Self::Expired => "grant_expired",
            Self::WrongScope => "grant_wrong_scope",
        }
    }

    /// Always `not_found` (404): existence is never revealed.
    pub fn api_error(self) -> ApiError {
        ApiError {
            code: ApiErrorCode::NotFound,
            retryable: false,
        }
    }
}

impl fmt::Display for GrantError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for GrantError {}

/// The keys that sign and verify stream grants.
#[derive(Debug)]
pub struct StreamKeyring {
    current: StreamKey,
    previous: Vec<StreamKey>,
    ttl_ms: i64,
}

impl StreamKeyring {
    /// Signs and verifies with `current`; grants live [`DEFAULT_GRANT_TTL_MS`].
    pub fn new(current: StreamKey) -> Self {
        Self {
            current,
            previous: Vec::new(),
            ttl_ms: DEFAULT_GRANT_TTL_MS,
        }
    }

    /// Also verifies grants signed with `key` (rotation). A key with the current key's ID is ignored.
    pub fn with_previous(mut self, key: StreamKey) -> Self {
        if key.id != self.current.id && self.previous.iter().all(|k| k.id != key.id) {
            self.previous.push(key);
        }
        self
    }

    /// Grant lifetime, clamped to `1 ..= MAX_GRANT_TTL_MS`.
    pub fn with_ttl_ms(mut self, ttl_ms: i64) -> Self {
        self.ttl_ms = ttl_ms.clamp(1, MAX_GRANT_TTL_MS);
        self
    }

    fn key(&self, id: u8) -> Option<&StreamKey> {
        std::iter::once(&self.current)
            .chain(&self.previous)
            .find(|k| k.id == id)
    }

    /// A grant for `scope`, valid from `now_ms` for the keyring's lifetime.
    pub fn issue(&self, scope: &StreamScope, now_ms: i64) -> StreamGrant {
        let expires_at_ms = now_ms.saturating_add(self.ttl_ms);
        let mut bytes = Vec::with_capacity(FIXED_LEN + MAX_PART_ID_CHARS + TAG_LEN);
        bytes.push(VERSION);
        bytes.push(self.current.id);
        for id in [
            scope.organization.uuid(),
            scope.account.uuid(),
            scope.user.uuid(),
            scope.message.uuid(),
        ] {
            bytes.extend_from_slice(id.as_bytes());
        }
        bytes.extend_from_slice(&expires_at_ms.to_be_bytes());
        match &scope.target {
            StreamTarget::Body => bytes.extend_from_slice(&[0, 0]),
            StreamTarget::Attachment(part) => {
                bytes.push(1);
                bytes.push(part.len() as u8);
                bytes.extend_from_slice(part.as_bytes());
            }
            StreamTarget::Raw => bytes.extend_from_slice(&[2, 0]),
        }
        let tag = self.current.mac(&bytes).finalize().into_bytes();
        bytes.extend_from_slice(&tag);
        StreamGrant {
            token: URL_SAFE_NO_PAD.encode(bytes),
            expires_at_ms,
        }
    }

    /// Accepts `token` only if it is authentic, unexpired at `now_ms` and bound to exactly `expected`.
    pub fn verify(
        &self,
        token: &str,
        expected: &StreamScope,
        now_ms: i64,
    ) -> Result<(), GrantError> {
        if token.len() > MAX_TOKEN_CHARS {
            return Err(GrantError::Malformed);
        }
        let bytes = URL_SAFE_NO_PAD
            .decode(token)
            .map_err(|_| GrantError::Malformed)?;
        if bytes.len() < FIXED_LEN + TAG_LEN || bytes[0] != VERSION {
            return Err(GrantError::Malformed);
        }
        let (body, tag) = bytes.split_at(bytes.len() - TAG_LEN);
        let key = self.key(body[1]).ok_or(GrantError::UnknownKey)?;
        key.mac(body)
            .verify_slice(tag)
            .map_err(|_| GrantError::BadSignature)?;
        let uuid = |at: usize| {
            Uuid::from_bytes(body[at..at + 16].try_into().expect("16 bytes"))
                .map_err(|_| GrantError::Malformed)
        };
        let (org, acct, user, msg) = (uuid(2)?, uuid(18)?, uuid(34)?, uuid(50)?);
        let expires = i64::from_be_bytes(body[66..74].try_into().expect("8 bytes"));
        let target = match (body[74], body[75] as usize, &body[FIXED_LEN..]) {
            (0, 0, []) => StreamTarget::Body,
            (2, 0, []) => StreamTarget::Raw,
            (1, n, part) if n == part.len() => std::str::from_utf8(part)
                .ok()
                .and_then(StreamTarget::attachment)
                .ok_or(GrantError::Malformed)?,
            _ => return Err(GrantError::Malformed),
        };
        if now_ms >= expires || expires.saturating_sub(now_ms) > MAX_GRANT_TTL_MS {
            return Err(GrantError::Expired);
        }
        let scope = StreamScope {
            organization: OrganizationId::from_uuid(org),
            account: MailboxAccountId::from_uuid(acct),
            user: UserId::from_uuid(user),
            message: MessageId::from_uuid(msg),
            target,
        };
        if &scope != expected {
            return Err(GrantError::WrongScope);
        }
        Ok(())
    }
}

/// Stream bounds. Engineering defaults sized for real mail (providers accept 25–50 MB messages); not product
/// entitlements, and a deployment may tighten them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamLimits {
    /// Raw message fetched for a stream (checked against the stored size before the fetch).
    pub max_message_bytes: u64,
    /// Decoded attachment served.
    pub max_attachment_bytes: u64,
    /// Bytes per response chunk.
    pub chunk_bytes: usize,
    /// Archive entries before an archive counts as a decompression bomb.
    pub max_archive_entries: u64,
    /// Declared uncompressed archive size before it counts as a bomb.
    pub max_archive_unpacked_bytes: u64,
    /// Declared uncompressed / compressed ratio before it counts as a bomb.
    pub max_archive_ratio: u64,
    /// Archives nested inside an archive before it counts as a bomb.
    pub max_nested_archives: u64,
}

impl Default for StreamLimits {
    fn default() -> Self {
        Self {
            max_message_bytes: 64 * 1024 * 1024,
            max_attachment_bytes: 50 * 1024 * 1024,
            chunk_bytes: 64 * 1024,
            max_archive_entries: 10_000,
            max_archive_unpacked_bytes: 1024 * 1024 * 1024,
            max_archive_ratio: 100,
            max_nested_archives: 16,
        }
    }
}

/// Why a stream could not be served.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StreamError {
    /// The provider failed (taxonomy kind and recovery as for any provider call).
    Provider(ProviderError),
    /// The message or the attachment is over the limit.
    TooLarge {
        /// Size in bytes.
        size: u64,
        /// The limit.
        limit: u64,
    },
    /// No such attachment part (or the message could not be parsed at all).
    NotFound,
}

impl StreamError {
    /// Stable machine code for logs.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Provider(_) => "stream_provider",
            Self::TooLarge { .. } => "stream_too_large",
            Self::NotFound => "stream_not_found",
        }
    }
}

impl From<ProviderError> for StreamError {
    fn from(e: ProviderError) -> Self {
        Self::Provider(e)
    }
}

/// Refuses a message whose stored size is already over the limit, before anything is fetched.
pub fn admit_size(size: u64, limits: &StreamLimits) -> Result<(), StreamError> {
    if size > limits.max_message_bytes {
        Err(StreamError::TooLarge {
            size,
            limit: limits.max_message_bytes,
        })
    } else {
        Ok(())
    }
}

fn mime_limits(limits: &StreamLimits) -> Limits {
    Limits {
        max_message_bytes: usize::try_from(limits.max_message_bytes).unwrap_or(usize::MAX),
        ..Limits::default()
    }
}

async fn fetch_raw<A: ProviderAdapter>(
    adapter: &A,
    message: &ProviderRef,
    limits: &StreamLimits,
) -> Result<Vec<u8>, StreamError> {
    let payload = adapter.fetch_message(message, FetchFields::Full).await?;
    let raw = payload.raw();
    admit_size(raw.len() as u64, limits)?;
    Ok(raw.to_vec())
}

/// Body kind served.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BodyKind {
    /// Sanitized HTML fragment (the client sanitizes again and renders it sandboxed).
    Html,
    /// Canonical plain text.
    Text,
}

/// A message body for the reader. Transient; `Debug` shows only lengths.
#[derive(Clone, PartialEq, Eq)]
pub struct BodyStream {
    /// HTML or text.
    pub kind: BodyKind,
    /// The content.
    pub content: String,
    /// HTML that opened in the simplified text mode (too large or too deep).
    pub simplified: bool,
    /// Remote images left as inert placeholders (they load only through the image proxy on user action).
    pub remote_images: usize,
    /// Inline parts (`cid:` targets), descriptors only; each streams through its own attachment grant.
    pub inline: Vec<AttachmentDescriptor>,
    /// The top-level header block as the provider holds it, at most [`MAX_HEADER_BLOCK_BYTES`] (P21.12).
    pub header_block: Vec<u8>,
}

/// The bytes up to the first empty line, cut at [`MAX_HEADER_BLOCK_BYTES`].
fn header_block(raw: &[u8]) -> Vec<u8> {
    let mut end = 0;
    for line in raw.split_inclusive(|&b| b == b'\n') {
        if line == b"\r\n" || line == b"\n" || end >= MAX_HEADER_BLOCK_BYTES {
            break;
        }
        end += line.len();
    }
    raw[..end.min(MAX_HEADER_BLOCK_BYTES)].to_vec()
}

impl fmt::Debug for BodyStream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BodyStream")
            .field("kind", &self.kind)
            .field("content_len", &self.content.len())
            .field("simplified", &self.simplified)
            .field("remote_images", &self.remote_images)
            .field("inline", &self.inline.len())
            .finish()
    }
}

/// Fetches `message` and returns its body: the top-level HTML part through the server sanitizer pass, else
/// the top-level plain text (an empty text body when the message has none).
pub async fn open_body<A: ProviderAdapter>(
    adapter: &A,
    message: &ProviderRef,
    limits: &StreamLimits,
) -> Result<BodyStream, StreamError> {
    let raw = fetch_raw(adapter, message, limits).await?;
    let canonical = mime::parse(&raw, &mime_limits(limits)).map_err(|e| match e {
        mime::MimeError::TooLarge { size, limit } => StreamError::TooLarge {
            size: size as u64,
            limit: limit as u64,
        },
        mime::MimeError::NotAMessage => StreamError::NotFound,
    })?;
    let header_block = header_block(&raw);
    drop(raw);
    let inline = canonical
        .attachments
        .iter()
        .filter(|a| a.disposition == mime::Disposition::Inline && a.content_id.is_some())
        .cloned()
        .collect();
    let top = |kind| {
        canonical
            .body
            .iter()
            .find(|p| p.nested_depth == 0 && p.kind == kind)
    };
    if let Some(part) = top(TextKind::Html) {
        let extracted = mime::extract_part(part, &HtmlLimits::default());
        if let Some(pass) = extracted.html {
            return Ok(match pass.html {
                Some(html) => BodyStream {
                    kind: BodyKind::Html,
                    content: html,
                    simplified: false,
                    remote_images: pass.remote_images.len(),
                    inline,
                    header_block,
                },
                None => BodyStream {
                    kind: BodyKind::Text,
                    content: pass.text,
                    simplified: true,
                    remote_images: 0,
                    inline,
                    header_block,
                },
            });
        }
    }
    let text = top(TextKind::Plain)
        .map(|p| p.text.clone())
        .unwrap_or_default();
    Ok(BodyStream {
        kind: BodyKind::Text,
        content: text,
        simplified: false,
        remote_images: 0,
        inline,
        header_block,
    })
}

/// A content type recognized from the first bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Sniffed {
    /// `%PDF-`.
    Pdf,
    /// PNG signature.
    Png,
    /// JPEG SOI.
    Jpeg,
    /// `GIF87a` / `GIF89a`.
    Gif,
    /// `RIFF....WEBP`.
    Webp,
    /// ZIP local file header (also OOXML, ODF, EPUB, JAR, APK).
    Zip,
    /// gzip.
    Gzip,
    /// RAR.
    Rar,
    /// 7-Zip.
    SevenZip,
    /// OLE compound file (legacy Office, MSI).
    Ole,
    /// Windows PE (`MZ`).
    WindowsExecutable,
    /// ELF.
    Elf,
    /// Mach-O (or a fat binary).
    MachO,
    /// `#!` script.
    Script,
    /// HTML document.
    Html,
    /// SVG image (scriptable).
    Svg,
}

impl Sniffed {
    fn executable(self) -> bool {
        matches!(
            self,
            Self::WindowsExecutable | Self::Elf | Self::MachO | Self::Script
        )
    }

    fn archive(self) -> bool {
        matches!(self, Self::Zip | Self::Gzip | Self::Rar | Self::SevenZip)
    }

    fn scriptable(self) -> bool {
        matches!(self, Self::Html | Self::Svg)
    }

    /// Whether a declared `type/subtype` is consistent with these bytes.
    fn fits(self, declared: &str) -> bool {
        let starts = |p: &str| declared.starts_with(p);
        match self {
            Self::Pdf => declared == "application/pdf",
            Self::Png => declared == "image/png",
            Self::Jpeg => matches!(declared, "image/jpeg" | "image/jpg" | "image/pjpeg"),
            Self::Gif => declared == "image/gif",
            Self::Webp => declared == "image/webp",
            Self::Zip => {
                matches!(
                    declared,
                    "application/zip"
                        | "application/x-zip-compressed"
                        | "application/epub+zip"
                        | "application/java-archive"
                        | "application/vnd.android.package-archive"
                ) || starts("application/vnd.openxmlformats-officedocument.")
                    || starts("application/vnd.oasis.opendocument.")
                    || starts("application/vnd.ms-") && declared.contains(".macroenabled")
            }
            Self::Gzip => matches!(declared, "application/gzip" | "application/x-gzip"),
            Self::Rar => matches!(
                declared,
                "application/vnd.rar" | "application/x-rar-compressed"
            ),
            Self::SevenZip => declared == "application/x-7z-compressed",
            Self::Ole => {
                matches!(
                    declared,
                    "application/msword"
                        | "application/vnd.ms-excel"
                        | "application/vnd.ms-powerpoint"
                        | "application/vnd.ms-outlook"
                        | "application/x-msi"
                )
            }
            Self::WindowsExecutable => matches!(
                declared,
                "application/x-msdownload"
                    | "application/x-dosexec"
                    | "application/vnd.microsoft.portable-executable"
            ),
            Self::Elf => matches!(declared, "application/x-executable" | "application/x-elf"),
            Self::MachO => declared == "application/x-mach-binary",
            Self::Script => starts("text/x-") || declared == "application/x-sh",
            Self::Html => declared == "text/html",
            Self::Svg => declared == "image/svg+xml",
        }
    }
}

/// Types whose signature is reliable: declaring one of them while the bytes say otherwise is a mismatch.
const SIGNED_TYPES: &[&str] = &[
    "application/pdf",
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "application/zip",
    "application/gzip",
];

/// Recognizes a content type from the first bytes; `None` when no signature matches.
pub fn sniff(bytes: &[u8]) -> Option<Sniffed> {
    let head = &bytes[..bytes.len().min(1024)];
    let starts = |sig: &[u8]| head.starts_with(sig);
    let found = if starts(b"\x89PNG\r\n\x1a\n") {
        Sniffed::Png
    } else if starts(b"\xff\xd8\xff") {
        Sniffed::Jpeg
    } else if starts(b"GIF87a") || starts(b"GIF89a") {
        Sniffed::Gif
    } else if head.len() >= 12 && starts(b"RIFF") && &head[8..12] == b"WEBP" {
        Sniffed::Webp
    } else if starts(b"PK\x03\x04") || starts(b"PK\x05\x06") {
        Sniffed::Zip
    } else if starts(b"\x1f\x8b") {
        Sniffed::Gzip
    } else if starts(b"Rar!\x1a\x07") {
        Sniffed::Rar
    } else if starts(b"7z\xbc\xaf\x27\x1c") {
        Sniffed::SevenZip
    } else if starts(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1") {
        Sniffed::Ole
    } else if starts(b"MZ") {
        Sniffed::WindowsExecutable
    } else if starts(b"\x7fELF") {
        Sniffed::Elf
    } else if [
        b"\xfe\xed\xfa\xce",
        b"\xfe\xed\xfa\xcf",
        b"\xce\xfa\xed\xfe",
        b"\xcf\xfa\xed\xfe",
        b"\xca\xfe\xba\xbe",
    ]
    .iter()
    .any(|s| starts(*s))
    {
        Sniffed::MachO
    } else if starts(b"#!") {
        Sniffed::Script
    } else if head.windows(5).any(|w| w == b"%PDF-") {
        // Readers accept a PDF header anywhere in the first KiB.
        Sniffed::Pdf
    } else {
        let text = String::from_utf8_lossy(head)
            .trim_start_matches('\u{feff}')
            .trim_start()
            .to_ascii_lowercase();
        if text.starts_with("<!doctype html")
            || text.starts_with("<html")
            || text.starts_with("<script")
            || text.starts_with("<head")
            || text.starts_with("<body")
        {
            Sniffed::Html
        } else if text.starts_with("<svg") || (text.starts_with("<?xml") && text.contains("<svg")) {
            Sniffed::Svg
        } else {
            return None;
        }
    };
    Some(found)
}

/// Filename extensions that run code when opened (never auto-opened, whatever the declared type).
const EXECUTABLE_EXTENSIONS: &[&str] = &[
    "exe", "msi", "msix", "msp", "appx", "bat", "cmd", "com", "scr", "pif", "cpl", "ps1", "psm1",
    "vbs", "vbe", "js", "jse", "wsf", "wsh", "hta", "jar", "apk", "app", "dmg", "pkg", "sh",
    "command", "lnk", "reg", "inf", "iso", "img", "vhd", "vhdx", "dll", "sys", "elf", "run", "deb",
    "rpm", "docm", "xlsm", "pptm",
];

/// Declared types that run code when opened.
const EXECUTABLE_TYPES: &[&str] = &[
    "application/x-msdownload",
    "application/x-dosexec",
    "application/vnd.microsoft.portable-executable",
    "application/x-msi",
    "application/x-executable",
    "application/x-elf",
    "application/x-mach-binary",
    "application/x-sh",
    "application/java-archive",
    "application/vnd.android.package-archive",
    "application/x-apple-diskimage",
    "application/hta",
    "text/javascript",
    "application/javascript",
    "application/x-javascript",
];

/// Archive inspection result (from the archive's own directory; nothing is inflated).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArchiveVerdict {
    /// Within every limit.
    Ok {
        /// Entries.
        entries: u64,
        /// Declared uncompressed bytes.
        unpacked_bytes: u64,
    },
    /// Over an entry, size, ratio or nesting limit.
    Bomb,
    /// The directory could not be read (truncated, ZIP64 without a readable record, unknown format).
    Unreadable,
}

/// Why a preview is not offered (the user can still download the file).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PreviewBlock {
    /// Runs code when opened.
    Executable,
    /// Declared and sniffed types disagree.
    TypeMismatch,
    /// HTML or SVG: scriptable content.
    Scriptable,
    /// An archive over the decompression-bomb limits, or one whose directory cannot be read.
    DecompressionBomb,
    /// No previewer for this type.
    Unsupported,
}

/// A decoded attachment ready to stream. Transient; `Debug` redacts the filename and the bytes.
#[derive(Clone, PartialEq, Eq)]
pub struct AttachmentStream {
    /// Sanitized filename.
    pub filename: Option<String>,
    /// Declared type (lower case).
    pub declared_type: String,
    /// Recognized signature.
    pub sniffed: Option<Sniffed>,
    /// Declared and sniffed types disagree.
    pub type_mismatch: bool,
    /// Runs code when opened: never auto-opened.
    pub executable: bool,
    /// Archive inspection, for archives.
    pub archive: Option<ArchiveVerdict>,
    /// `None` when a sandboxed preview may be offered, else why not.
    pub preview_block: Option<PreviewBlock>,
    /// The type the response declares: the declared type only when it is consistent and safe, else
    /// `application/octet-stream`.
    pub content_type: String,
    bytes: Vec<u8>,
    chunk_bytes: usize,
}

impl fmt::Debug for AttachmentStream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AttachmentStream")
            .field("filename", &self.filename.as_ref().map(|_| "<redacted>"))
            .field("declared_type", &self.declared_type)
            .field("sniffed", &self.sniffed)
            .field("type_mismatch", &self.type_mismatch)
            .field("executable", &self.executable)
            .field("archive", &self.archive)
            .field("preview_block", &self.preview_block)
            .field("content_type", &self.content_type)
            .field("len", &self.bytes.len())
            .finish()
    }
}

impl AttachmentStream {
    /// Decoded size in bytes.
    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    /// No bytes.
    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    /// The bytes in response-sized chunks.
    pub fn chunks(&self) -> impl Iterator<Item = &[u8]> {
        self.bytes.chunks(self.chunk_bytes.max(1))
    }

    /// Response headers: download disposition with the sanitized name (RFC 6266 / 5987), no sniffing, no
    /// caching, no script, no referrer.
    pub fn response_headers(&self) -> Vec<(&'static str, String)> {
        download_headers(
            &self.content_type,
            self.bytes.len(),
            self.filename.as_deref(),
        )
    }
}

/// The headers of every byte stream of a message: a download that is never sniffed, cached, framed or run.
pub fn download_headers(
    content_type: &str,
    len: usize,
    filename: Option<&str>,
) -> Vec<(&'static str, String)> {
    vec![
        ("Content-Type", content_type.to_owned()),
        ("Content-Length", len.to_string()),
        ("Content-Disposition", content_disposition(filename)),
        ("X-Content-Type-Options", "nosniff".to_owned()),
        ("Cache-Control", "no-store".to_owned()),
        (
            "Content-Security-Policy",
            "default-src 'none'; sandbox".to_owned(),
        ),
        ("Referrer-Policy", "no-referrer".to_owned()),
        ("Cross-Origin-Resource-Policy", "same-origin".to_owned()),
    ]
}

/// `attachment; filename="<ASCII fallback>"; filename*=UTF-8''<percent-encoded>` (always `attachment`:
/// nothing opens inline from the stream URL).
pub fn content_disposition(filename: Option<&str>) -> String {
    let Some(name) = filename.filter(|n| !n.is_empty()) else {
        return "attachment".to_owned();
    };
    let ascii: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() && c != '"' && c != '\\' || c == ' ' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let mut encoded = String::new();
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&b) {
            encoded.push(b as char);
        } else {
            encoded.push_str(&format!("%{b:02X}"));
        }
    }
    format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
}

/// Checks an archive against the decompression-bomb limits without inflating it: a ZIP by its central
/// directory, a gzip by its trailer size; other archive formats are `Unreadable` (no preview).
pub fn inspect_archive(bytes: &[u8], kind: Sniffed, limits: &StreamLimits) -> ArchiveVerdict {
    match kind {
        Sniffed::Zip => inspect_zip(bytes, limits),
        Sniffed::Gzip => {
            if bytes.len() < 18 {
                return ArchiveVerdict::Unreadable;
            }
            let isize = u32::from_le_bytes(bytes[bytes.len() - 4..].try_into().expect("4 bytes"));
            judge(1, u64::from(isize), bytes.len() as u64, 0, limits)
        }
        _ => ArchiveVerdict::Unreadable,
    }
}

fn judge(
    entries: u64,
    unpacked: u64,
    packed: u64,
    nested: u64,
    limits: &StreamLimits,
) -> ArchiveVerdict {
    if entries > limits.max_archive_entries
        || unpacked > limits.max_archive_unpacked_bytes
        || unpacked / packed.max(1) > limits.max_archive_ratio
        || nested > limits.max_nested_archives
    {
        ArchiveVerdict::Bomb
    } else {
        ArchiveVerdict::Ok {
            entries,
            unpacked_bytes: unpacked,
        }
    }
}

fn le16(b: &[u8], at: usize) -> Option<u64> {
    b.get(at..at + 2)
        .map(|s| u64::from(u16::from_le_bytes([s[0], s[1]])))
}

fn le32(b: &[u8], at: usize) -> Option<u64> {
    b.get(at..at + 4)
        .map(|s| u64::from(u32::from_le_bytes([s[0], s[1], s[2], s[3]])))
}

fn inspect_zip(bytes: &[u8], limits: &StreamLimits) -> ArchiveVerdict {
    // End of central directory: 22 bytes + a comment of at most 65535 bytes, searched from the end.
    let floor = bytes.len().saturating_sub(22 + 65_535);
    let Some(eocd) = (floor..=bytes.len().saturating_sub(22))
        .rev()
        .find(|&i| bytes[i..].starts_with(b"PK\x05\x06"))
    else {
        return ArchiveVerdict::Unreadable;
    };
    let (Some(total), Some(cd_size), Some(cd_offset)) = (
        le16(bytes, eocd + 10),
        le32(bytes, eocd + 12),
        le32(bytes, eocd + 16),
    ) else {
        return ArchiveVerdict::Unreadable;
    };
    if total == 0xffff || cd_size == 0xffff_ffff || cd_offset == 0xffff_ffff {
        // ZIP64: sizes beyond 32 bits are declared elsewhere; refuse to guess.
        return ArchiveVerdict::Unreadable;
    }
    if total > limits.max_archive_entries {
        return ArchiveVerdict::Bomb;
    }
    let (start, end) = (cd_offset as usize, cd_offset as usize + cd_size as usize);
    if end > eocd || start > end {
        return ArchiveVerdict::Unreadable;
    }
    let (mut at, mut entries, mut unpacked, mut packed, mut nested) =
        (start, 0u64, 0u64, 0u64, 0u64);
    while at < end {
        if !bytes[at..].starts_with(b"PK\x01\x02") {
            return ArchiveVerdict::Unreadable;
        }
        let (Some(comp), Some(uncomp), Some(name_len), Some(extra_len), Some(comment_len)) = (
            le32(bytes, at + 20),
            le32(bytes, at + 24),
            le16(bytes, at + 28),
            le16(bytes, at + 30),
            le16(bytes, at + 32),
        ) else {
            return ArchiveVerdict::Unreadable;
        };
        if comp == 0xffff_ffff || uncomp == 0xffff_ffff {
            return ArchiveVerdict::Unreadable;
        }
        let name_at = at + 46;
        let Some(name) = bytes.get(name_at..name_at + name_len as usize) else {
            return ArchiveVerdict::Unreadable;
        };
        let name = String::from_utf8_lossy(name).to_ascii_lowercase();
        if [".zip", ".gz", ".tgz", ".7z", ".rar", ".tar", ".bz2", ".xz"]
            .iter()
            .any(|e| name.ends_with(e))
        {
            nested += 1;
        }
        entries += 1;
        unpacked = unpacked.saturating_add(uncomp);
        packed = packed.saturating_add(comp);
        at = name_at + (name_len + extra_len + comment_len) as usize;
    }
    if entries != total {
        return ArchiveVerdict::Unreadable;
    }
    judge(entries, unpacked, packed.max(1), nested, limits)
}

fn extension(filename: Option<&str>) -> Option<String> {
    let name = filename?;
    let (_, ext) = name.rsplit_once('.')?;
    Some(ext.trim().to_ascii_lowercase())
}

/// Builds the stream of one decoded attachment: type check, executable and archive verdicts, served type.
pub fn classify_attachment(
    descriptor: &AttachmentDescriptor,
    bytes: Vec<u8>,
    limits: &StreamLimits,
) -> AttachmentStream {
    let declared = descriptor.mime_type.clone();
    let sniffed = sniff(&bytes);
    let type_mismatch = match sniffed {
        Some(s) => !s.fits(&declared) && declared != "application/octet-stream",
        None => SIGNED_TYPES.contains(&declared.as_str()),
    };
    let ext = extension(descriptor.filename.as_deref());
    let executable = sniffed.is_some_and(Sniffed::executable)
        || EXECUTABLE_TYPES.contains(&declared.as_str())
        || ext
            .as_deref()
            .is_some_and(|e| EXECUTABLE_EXTENSIONS.contains(&e));
    let archive = sniffed
        .filter(|s| s.archive())
        .map(|s| inspect_archive(&bytes, s, limits));
    let scriptable = sniffed.is_some_and(Sniffed::scriptable)
        || matches!(
            declared.as_str(),
            "text/html" | "image/svg+xml" | "application/xhtml+xml"
        );
    let previewable = matches!(
        sniffed,
        Some(Sniffed::Pdf | Sniffed::Png | Sniffed::Jpeg | Sniffed::Gif | Sniffed::Webp)
    ) || (sniffed.is_none() && declared == "text/plain");
    let preview_block = if executable {
        Some(PreviewBlock::Executable)
    } else if type_mismatch {
        Some(PreviewBlock::TypeMismatch)
    } else if scriptable {
        Some(PreviewBlock::Scriptable)
    } else if archive.is_some_and(|a| !matches!(a, ArchiveVerdict::Ok { .. })) {
        Some(PreviewBlock::DecompressionBomb)
    } else if !previewable {
        Some(PreviewBlock::Unsupported)
    } else {
        None
    };
    let content_type = if executable || type_mismatch || scriptable {
        "application/octet-stream".to_owned()
    } else {
        declared.clone()
    };
    AttachmentStream {
        filename: descriptor.filename.clone(),
        declared_type: declared,
        sniffed,
        type_mismatch,
        executable,
        archive,
        preview_block,
        content_type,
        bytes,
        chunk_bytes: limits.chunk_bytes,
    }
}

/// Fetches `message` and returns attachment part `part_id`, decoded and classified. The decoded size is
/// checked before decoding; the raw message is dropped before the stream is returned.
pub async fn open_attachment<A: ProviderAdapter>(
    adapter: &A,
    message: &ProviderRef,
    part_id: &str,
    limits: &StreamLimits,
) -> Result<AttachmentStream, StreamError> {
    let target = StreamTarget::attachment(part_id).ok_or(StreamError::NotFound)?;
    let StreamTarget::Attachment(part_id) = target else {
        return Err(StreamError::NotFound);
    };
    let raw = fetch_raw(adapter, message, limits).await?;
    let content = mime::part_content(
        &raw,
        &part_id,
        &mime_limits(limits),
        limits.max_attachment_bytes,
    )
    .map_err(|e| match e {
        PartError::TooLarge { size, limit } => StreamError::TooLarge { size, limit },
        PartError::Mime(mime::MimeError::TooLarge { size, limit }) => StreamError::TooLarge {
            size: size as u64,
            limit: limit as u64,
        },
        PartError::Mime(_) | PartError::NotFound => StreamError::NotFound,
    })?;
    drop(raw);
    Ok(classify_attachment(
        &content.descriptor,
        content.bytes,
        limits,
    ))
}
