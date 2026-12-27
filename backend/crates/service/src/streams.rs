// SPDX-License-Identifier: AGPL-3.0-only
//! Body and attachment streams (P8.15; blueprint §8.6, ADR-0006, I-03, I-06, I-09, I-11).
//!
//! The REST endpoints over [`provider_sync::stream`]: bodies and attachments go provider → backend → client on demand,
//! through short-lived, scope-bound grants. Every call runs the service steps (organization, explicit
//! authorization `MailboxRead`, a live grant on the account — any scope reads — then the quota):
//!
//! * [`Service::issue_stream_grant`]: the message must be a live message of the account; the grant
//!   ([`StreamKeyring::issue`]) binds organization, account, caller, message and target (body or one attachment
//!   section number). Nothing is fetched or stored.
//! * [`Service::stream_body`] / [`Service::stream_attachment`] / [`Service::stream_source`] (P21.12): the same checks again, then the grant is verified
//!   against the scope this request derives (its own organization, account, message, target and the authenticated
//!   caller), so a grant of another user, tenant, message or part — or an expired, altered or retired-key one —
//!   answers `not_found` exactly like an unknown message. The stored size is checked ([`admit_size`]) before
//!   anything is fetched (`too_large`), the database transaction is closed, and the message is fetched through the
//!   account's adapter ([`StreamSource`]) transiently: the body or attachment lives only in RAM for the response;
//!   nothing is written to disk, a queue, a log or a cache (I-06).
//!
//! Errors: a provider failure is `provider_unavailable` (503, retryable); an over-limit message or attachment is
//! `too_large` (413); an unknown attachment part is `not_found`. Without a configured [`StreamsConfig`] every call is
//! `provider_unavailable`; `towhom-api --real-providers` configures it over `worker::routing::ConnectedAccounts` (P8.24).

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use domain::id::{MailboxAccountId, MessageId};
use domain::log;
use provider_core::{AccountRef, FetchFields, ProviderAdapter, ProviderError, ProviderRef};
use provider_sync::key::parse_key;
use provider_sync::stream::{
    self, AttachmentStream, BodyKind, BodyStream, StreamError, StreamKeyring, StreamScope,
    StreamTarget, admit_size,
};
use tenancy::authz::{Authorized, Permission};
use tenancy::scopes;

/// Stream size and archive limits (re-exported for the façades and their tests).
pub use provider_sync::stream::StreamLimits;

use crate::agents::require_agent_scopes;
use crate::remote::{
    HeaderField, header_fields, remote_image_urls, shown_header_fields, trusted_results,
};
use crate::{Caller, Service, ServiceError, now_ms, require_read};

/// A boxed, sendable future (the stream port is object-safe).
pub type StreamFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, StreamError>> + Send + 'a>>;

/// The provider side of the streams: fetches a message through the adapter of its account and extracts the body or
/// one attachment part ([`provider_sync::stream::open_body`] / [`provider_sync::stream::open_attachment`]).
pub trait StreamSource: Send + Sync {
    /// The body of `message`.
    fn open_body<'a>(
        &'a self,
        message: &'a ProviderRef,
        limits: &'a StreamLimits,
    ) -> StreamFuture<'a, BodyStream>;

    /// Attachment part `part_id` of `message`.
    fn open_attachment<'a>(
        &'a self,
        message: &'a ProviderRef,
        part_id: &'a str,
        limits: &'a StreamLimits,
    ) -> StreamFuture<'a, AttachmentStream>;

    /// The remote image URLs of `message`'s body, indexed like its placeholders (P8.20,
    /// [`crate::remote::remote_image_urls`]).
    fn open_remote_images<'a>(
        &'a self,
        message: &'a ProviderRef,
        limits: &'a StreamLimits,
    ) -> StreamFuture<'a, Vec<String>>;

    /// The top-level header fields of `message` (P8.20, [`crate::remote::header_fields`]); none when the header
    /// block is over its bound.
    fn open_header_fields<'a>(
        &'a self,
        message: &'a ProviderRef,
        limits: &'a StreamLimits,
    ) -> StreamFuture<'a, Vec<HeaderField>>;

    /// The raw message, transiently, after the size checks (P13.01: input of the context builder).
    fn open_raw<'a>(
        &'a self,
        message: &'a ProviderRef,
        limits: &'a StreamLimits,
    ) -> StreamFuture<'a, Vec<u8>>;

    /// The header block of `message`, transiently (P16.22: the envelope of a message too large to fetch whole).
    fn open_headers<'a>(&'a self, message: &'a ProviderRef) -> StreamFuture<'a, Vec<u8>>;

    /// The envelope header fields of `messages` of one account, transiently, in one bulk read (P20.08,
    /// [`ProviderAdapter::fetch_headers`]): one entry per message in order, `None` when the provider has none.
    fn open_header_batch<'a>(
        &'a self,
        messages: &'a [ProviderRef],
    ) -> StreamFuture<'a, Vec<Option<Vec<u8>>>>;
}

/// The raw message, transiently, after the same size checks as the streams.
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

/// A [`StreamSource`] over one adapter that serves every account it knows (the reference names its account; the
/// adapter answers `not_found` for any other).
pub struct AdapterStreams<A> {
    adapter: Arc<A>,
}

impl<A> AdapterStreams<A> {
    /// Streams through `adapter`.
    pub fn new(adapter: Arc<A>) -> Self {
        Self { adapter }
    }
}

impl<A: ProviderAdapter + Send + Sync> StreamSource for AdapterStreams<A> {
    fn open_body<'a>(
        &'a self,
        message: &'a ProviderRef,
        limits: &'a StreamLimits,
    ) -> StreamFuture<'a, BodyStream> {
        Box::pin(stream::open_body(&*self.adapter, message, limits))
    }

    fn open_attachment<'a>(
        &'a self,
        message: &'a ProviderRef,
        part_id: &'a str,
        limits: &'a StreamLimits,
    ) -> StreamFuture<'a, AttachmentStream> {
        Box::pin(stream::open_attachment(
            &*self.adapter,
            message,
            part_id,
            limits,
        ))
    }

    fn open_remote_images<'a>(
        &'a self,
        message: &'a ProviderRef,
        limits: &'a StreamLimits,
    ) -> StreamFuture<'a, Vec<String>> {
        Box::pin(async move {
            let raw = fetch_raw(&*self.adapter, message, limits).await?;
            remote_image_urls(&raw, limits)
        })
    }

    fn open_header_fields<'a>(
        &'a self,
        message: &'a ProviderRef,
        limits: &'a StreamLimits,
    ) -> StreamFuture<'a, Vec<HeaderField>> {
        Box::pin(async move {
            let raw = fetch_raw(&*self.adapter, message, limits).await?;
            Ok(header_fields(&raw).unwrap_or_default())
        })
    }

    fn open_raw<'a>(
        &'a self,
        message: &'a ProviderRef,
        limits: &'a StreamLimits,
    ) -> StreamFuture<'a, Vec<u8>> {
        Box::pin(fetch_raw(&*self.adapter, message, limits))
    }

    fn open_headers<'a>(&'a self, message: &'a ProviderRef) -> StreamFuture<'a, Vec<u8>> {
        Box::pin(async move {
            let payload = self
                .adapter
                .fetch_message(message, FetchFields::Headers)
                .await?;
            Ok(payload.raw().to_vec())
        })
    }

    fn open_header_batch<'a>(
        &'a self,
        messages: &'a [ProviderRef],
    ) -> StreamFuture<'a, Vec<Option<Vec<u8>>>> {
        Box::pin(async move {
            let found = self.adapter.fetch_headers(messages).await?;
            Ok(found
                .into_iter()
                .map(|p| p.map(|p| p.raw().to_vec()))
                .collect())
        })
    }
}

/// Stream configuration of the API process.
pub struct StreamsConfig {
    /// Grant signing keys (32-byte secrets from the secret store; rotate like change-feed cursor keys).
    pub keyring: StreamKeyring,
    /// Size and archive limits (engineering defaults: [`StreamLimits::default`]).
    pub limits: StreamLimits,
    /// The account adapters.
    pub source: Box<dyn StreamSource>,
}

impl fmt::Debug for StreamsConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StreamsConfig")
            .field("limits", &self.limits)
            .finish_non_exhaustive()
    }
}

/// What a grant opens, as the API names it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GrantTarget {
    /// The message body.
    Body,
    /// One attachment part (section number).
    Attachment(String),
    /// The raw message (its source).
    Raw,
}

/// An issued grant.
#[derive(Clone, PartialEq, Eq)]
pub struct IssuedGrant {
    /// Opaque grant.
    pub grant: String,
    /// Path of the stream it opens (grant in the query), below the backend base URL.
    pub url: String,
    /// Expiry, RFC 3339 UTC.
    pub expires_at: String,
}

impl fmt::Debug for IssuedGrant {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IssuedGrant")
            .field("grant", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// An inline part of a body (descriptor only).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InlinePart {
    /// Section number.
    pub part_id: String,
    /// Content-ID without angle brackets.
    pub content_id: String,
    /// Declared type.
    pub content_type: String,
    /// Decoded size.
    pub size: u64,
    /// Sanitized file name.
    pub filename: Option<String>,
}

/// A message body for the reader. Transient; `Debug` shows only lengths.
#[derive(Clone, PartialEq, Eq)]
pub struct BodyContent {
    /// `true`: sanitized HTML; `false`: plain text.
    pub html: bool,
    /// The content.
    pub content: String,
    /// HTML served in the simplified text mode.
    pub simplified: bool,
    /// Remote images left inert.
    pub remote_images: usize,
    /// Inline parts.
    pub inline: Vec<InlinePart>,
    /// The top-level header fields in order, bounded ([`crate::remote::shown_header_fields`], P21.12).
    pub headers: Vec<HeaderField>,
    /// Header fields were left out or cut.
    pub headers_truncated: bool,
    /// The topmost `Authentication-Results` of `headers`, only when a server this instance trusts wrote it
    /// ([`crate::remote::RemoteConfig::trusted_authserv_ids`], P21.14); `None` without such a list.
    pub authentication_results: Option<String>,
}

impl fmt::Debug for BodyContent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BodyContent")
            .field("html", &self.html)
            .field("content_len", &self.content.len())
            .field("inline", &self.inline.len())
            .finish()
    }
}

/// An attachment download: its response headers and bytes. Transient; `Debug` shows only the length.
#[derive(Clone, PartialEq, Eq)]
pub struct AttachmentDownload {
    /// Response headers (`AttachmentStream::response_headers`: type, length, download disposition, nosniff,
    /// no-store, sandbox CSP, no referrer, same-origin).
    pub headers: Vec<(&'static str, String)>,
    /// The decoded bytes.
    pub bytes: Vec<u8>,
}

impl fmt::Debug for AttachmentDownload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AttachmentDownload")
            .field("len", &self.bytes.len())
            .finish_non_exhaustive()
    }
}

/// One attachment part of a message (descriptor only, P14.20 `mail.attachments.get`).
#[derive(Clone, PartialEq, Eq)]
pub struct AttachmentInfo {
    /// Section number.
    pub part_id: String,
    /// Sanitized file name.
    pub filename: Option<String>,
    /// Declared type (lower case).
    pub content_type: String,
    /// Decoded size.
    pub size: u64,
    /// `Content-Disposition: inline`.
    pub inline: bool,
}

impl fmt::Debug for AttachmentInfo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AttachmentInfo")
            .field("part_id", &self.part_id)
            .field("content_type", &self.content_type)
            .field("size", &self.size)
            .finish_non_exhaustive()
    }
}

/// The `503` of a provider failure, logged with the adapter's code, or its kind when there is none (P21.18, P20.31): the
/// answer does not say why.
pub(crate) fn provider_failure(e: &ProviderError) -> ServiceError {
    log::emit(
        &log::Event::new(log::Level::Warn, "provider.unavailable")
            .with(log::Field::ErrorCode, e.code()),
    );
    ServiceError::Unavailable
}

pub(crate) fn stream_error(e: StreamError) -> ServiceError {
    match e {
        StreamError::Provider(e) => provider_failure(&e),
        StreamError::TooLarge { .. } => ServiceError::TooLarge,
        StreamError::NotFound => ServiceError::NotFound,
    }
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ` of a Unix-ms instant (proleptic Gregorian, UTC).
pub fn rfc3339_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let milli = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    // Civil date from days since 1970-01-01 (H. Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{milli:03}Z",
        sod / 3600,
        sod % 3600 / 60,
        sod % 60
    )
}

impl Service {
    /// Enables the body and attachment streams.
    pub fn with_streams(mut self, config: StreamsConfig) -> Self {
        self.streams = Some(Arc::new(config));
        self
    }

    pub(crate) fn streams_config(&self) -> Result<Arc<StreamsConfig>, ServiceError> {
        self.streams.clone().ok_or(ServiceError::Unavailable)
    }

    /// Steps 1–3 and the live-message lookup: the message's stored provider key and size. 404 for anything not
    /// visible to the caller (unknown, deleted, of another account or tenant, or an ungranted account).
    async fn stream_message(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
    ) -> Result<(Authorized, String, i64), ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        require_read(&mut auth, account).await?;
        let row: Option<(String, i64)> = sqlx::query_as(
            "SELECT provider_key, size FROM messages
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND deleted_at IS NULL",
        )
        .bind(message.to_string())
        .bind(account.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        let (key, size) = row.ok_or(ServiceError::NotFound)?;
        Ok((auth, key, size))
    }

    fn scope(
        auth: &Authorized,
        account: MailboxAccountId,
        message: MessageId,
        target: StreamTarget,
    ) -> StreamScope {
        StreamScope {
            organization: auth.context.organization,
            account,
            user: auth.context.user,
            message,
            target,
        }
    }

    /// `GET /v1/accounts/{account}/messages/{message}/stream-grant`: a short-lived grant for the body or one
    /// attachment part of a live message of a granted account.
    pub async fn issue_stream_grant(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
        target: &GrantTarget,
    ) -> Result<IssuedGrant, ServiceError> {
        if matches!(target, GrantTarget::Raw) {
            require_agent_scopes(scopes::SOURCE_SCOPES)?;
        }
        let config = self.streams_config()?;
        let target = match target {
            GrantTarget::Body => StreamTarget::Body,
            GrantTarget::Attachment(part) => StreamTarget::attachment(part).ok_or(
                ServiceError::BadRequest("part_id must be a section number such as 2 or 2.1"),
            )?,
            GrantTarget::Raw => StreamTarget::Raw,
        };
        let (auth, _, _) = self.stream_message(caller, account, message).await?;
        self.charge(&auth, Some(account))?;
        let scope = Self::scope(&auth, account, message, target);
        drop(auth);
        let issued = config.keyring.issue(&scope, now_ms());
        let base = format!("/v1/accounts/{account}/messages/{message}");
        let url = match &scope.target {
            StreamTarget::Body => format!("{base}/body?grant={}", issued.token),
            StreamTarget::Attachment(part) => {
                format!("{base}/attachments/{part}?grant={}", issued.token)
            }
            StreamTarget::Raw => format!("{base}/source?grant={}", issued.token),
        };
        Ok(IssuedGrant {
            grant: issued.token,
            url,
            expires_at: rfc3339_ms(issued.expires_at_ms),
        })
    }

    /// Checks the request again, verifies `grant` against the scope it derives and admits the stored size; returns
    /// the provider reference with the database transaction closed (no transaction is held across the fetch).
    async fn open_stream(
        &self,
        config: &StreamsConfig,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
        target: StreamTarget,
        grant: &str,
    ) -> Result<ProviderRef, ServiceError> {
        let (auth, key, size) = self.stream_message(caller, account, message).await?;
        let scope = Self::scope(&auth, account, message, target);
        config
            .keyring
            .verify(grant, &scope, now_ms())
            .map_err(|_| ServiceError::NotFound)?;
        self.charge(&auth, Some(account))?;
        let organization = auth.context.organization;
        drop(auth);
        admit_size(u64::try_from(size).unwrap_or(0), &config.limits).map_err(stream_error)?;
        let key = parse_key(account, &key).ok_or(ServiceError::Internal("provider_key"))?;
        Ok(ProviderRef::new(
            AccountRef::new(organization, account),
            key,
        ))
    }

    /// `GET /v1/accounts/{account}/messages/{message}/body?grant=…`: the sanitized body, fetched transiently.
    pub async fn stream_body(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
        grant: &str,
    ) -> Result<BodyContent, ServiceError> {
        let config = self.streams_config()?;
        let reference = self
            .open_stream(&config, caller, account, message, StreamTarget::Body, grant)
            .await?;
        let body = config
            .source
            .open_body(&reference, &config.limits)
            .await
            .map_err(stream_error)?;
        let (headers, headers_truncated) = shown_header_fields(&body.header_block);
        let authentication_results = self
            .remote
            .as_ref()
            .and_then(|r| trusted_results(&headers, &r.trusted_authserv_ids))
            .map(|f| f.value.clone());
        Ok(BodyContent {
            headers,
            headers_truncated,
            authentication_results,
            html: body.kind == BodyKind::Html,
            content: body.content,
            simplified: body.simplified,
            remote_images: body.remote_images,
            inline: body
                .inline
                .into_iter()
                .filter_map(|a| {
                    Some(InlinePart {
                        content_id: a.content_id?,
                        part_id: a.part_id,
                        content_type: a.mime_type,
                        size: a.size,
                        filename: a.filename,
                    })
                })
                .collect(),
        })
    }

    /// `GET /v1/accounts/{account}/messages/{message}/attachments/{part}?grant=…`: one attachment, decoded and
    /// classified, with its download-only response headers.
    pub async fn stream_attachment(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
        part_id: &str,
        grant: &str,
    ) -> Result<AttachmentDownload, ServiceError> {
        let config = self.streams_config()?;
        // A malformed part cannot match any grant: the same 404 as a foreign one.
        let target = StreamTarget::attachment(part_id).ok_or(ServiceError::NotFound)?;
        let reference = self
            .open_stream(&config, caller, account, message, target, grant)
            .await?;
        let stream = config
            .source
            .open_attachment(&reference, part_id, &config.limits)
            .await
            .map_err(stream_error)?;
        Ok(AttachmentDownload {
            headers: stream.response_headers(),
            bytes: stream.chunks().flatten().copied().collect(),
        })
    }

    /// `GET /v1/accounts/{account}/messages/{message}/source?grant=…` (P21.12): the raw message, fetched transiently,
    /// with its download-only response headers. An agent needs the scope of everything it holds
    /// ([`scopes::SOURCE_SCOPES`]), also for its grant.
    pub async fn stream_source(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
        grant: &str,
    ) -> Result<AttachmentDownload, ServiceError> {
        require_agent_scopes(scopes::SOURCE_SCOPES)?;
        let config = self.streams_config()?;
        let reference = self
            .open_stream(&config, caller, account, message, StreamTarget::Raw, grant)
            .await?;
        let bytes = config
            .source
            .open_raw(&reference, &config.limits)
            .await
            .map_err(stream_error)?;
        Ok(AttachmentDownload {
            headers: stream::download_headers(
                "application/octet-stream",
                bytes.len(),
                Some("message.eml"),
            ),
            bytes,
        })
    }

    /// The same service steps as a stream (organization, `MailboxRead`, a live grant on the account, the agent's
    /// listed accounts, the live message, the quota, the stored size) for a read that serves descriptors only, so no
    /// stream grant is involved (P14.20 [`Service::list_attachments`]). The transaction is closed before the provider
    /// is read.
    async fn open_in_process(
        &self,
        config: &StreamsConfig,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
    ) -> Result<ProviderRef, ServiceError> {
        let (auth, key, size) = self.stream_message(caller, account, message).await?;
        self.charge(&auth, Some(account))?;
        let organization = auth.context.organization;
        drop(auth);
        admit_size(u64::try_from(size).unwrap_or(0), &config.limits).map_err(stream_error)?;
        let key = parse_key(account, &key).ok_or(ServiceError::Internal("provider_key"))?;
        Ok(ProviderRef::new(
            AccountRef::new(organization, account),
            key,
        ))
    }

    /// `GET /v1/accounts/{account}/messages/{message}/attachments` (P14.20, `mail.attachments.get` without a part):
    /// descriptors only, read transiently from the provider (I-06); nested `message/rfc822` containers are left out
    /// (their own parts are listed).
    pub async fn list_attachments(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
    ) -> Result<Vec<AttachmentInfo>, ServiceError> {
        let config = self.streams_config()?;
        let reference = self
            .open_in_process(&config, caller, account, message)
            .await?;
        let raw = config
            .source
            .open_raw(&reference, &config.limits)
            .await
            .map_err(stream_error)?;
        let parsed = mime::parse(&raw, &mime::Limits::default()).map_err(|e| match e {
            mime::MimeError::TooLarge { .. } => ServiceError::TooLarge,
            mime::MimeError::NotAMessage => ServiceError::NotFound,
        })?;
        drop(raw);
        Ok(parsed
            .attachments
            .into_iter()
            .filter(|a| !a.is_message)
            .map(|a| AttachmentInfo {
                inline: a.disposition == mime::Disposition::Inline,
                part_id: a.part_id,
                filename: a.filename,
                content_type: a.mime_type,
                size: a.size,
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::rfc3339_ms;

    #[test]
    fn rfc3339_formats_utc_milliseconds() {
        assert_eq!(rfc3339_ms(0), "1970-01-01T00:00:00.000Z");
        // 2026-12-12T08:30:15.250Z
        assert_eq!(rfc3339_ms(1_797_064_215_250), "2026-12-12T08:30:15.250Z");
        // Leap day 2028-02-29T23:59:59.999Z.
        assert_eq!(rfc3339_ms(1_835_481_599_999), "2028-02-29T23:59:59.999Z");
    }
}
