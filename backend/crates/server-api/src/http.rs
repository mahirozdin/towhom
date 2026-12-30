// SPDX-License-Identifier: AGPL-3.0-only
//! The REST transport (P5.13; blueprint §13.2, ADR-0011, I-03, I-06, I-09, I-11, I-16).
//!
//! [`router`] maps every operation of `contracts/openapi.yaml` (and `WS /v1/live`) onto one call of the shared
//! service layer ([`service::Service`]); handlers only translate HTTP ⇄ typed values (generated wire types, I-16)
//! and hold no data, mail or authorization logic of their own (I-11, `arch:check` ARCH-FACADE).
//!
//! * **Request ID** — a valid `X-Request-Id` (`[A-Za-z0-9._-]{1,128}`) is echoed, otherwise one is generated; every
//!   response carries it and every error body names it.
//! * **Authentication** — `Authorization: Bearer <access token>` (401 `unauthorized` otherwise). The request's
//!   organization is `X-Organization-Id` (absent = the caller's personal organization); a malformed one is 404
//!   like an unknown one. A malformed path ID is 404 too: nothing distinguishes it from an unknown resource.
//! * **Errors** — the typed JSON error `{"error": {code, message, retryable, request_id}}` with the status of its
//!   code; 429 carries `Retry-After`. Messages are static and content-free. Unknown paths are a typed 404.
//! * **`WS /v1/live`** — the bearer token comes in the `Authorization` header or, from browsers (which cannot set
//!   headers on a WebSocket), as the subprotocol `towhom.bearer.<token>` next to `towhom.v1`; the organization in
//!   `X-Organization-Id` or the query parameter `organization_id`. Authentication, organization and membership
//!   are checked before the upgrade; the session protocol is `events::live`. Tokens are never put in a URL.
//! * **Accounts** (P8.04) — `POST /v1/accounts` moves the credential straight into a zeroizing buffer for the
//!   service (vault, I-10) and never echoes it; `DELETE /v1/accounts/{id}` passes the session's last
//!   authentication time to the service for the step-up check (`401 step_up_required`).
//! * **Sign-in** (P6.11) — `GET /v1/auth/authorize` and the identity provider's `GET /v1/auth/callback` are browser
//!   navigations answered `302` with `Location` (errors before a client redirect URI is checked stay typed JSON);
//!   `POST /v1/auth/token` redeems a code or rotates a refresh token. Tokens are moved out of the service's
//!   zeroizing secrets into the response body only; nothing here sees the identity provider's answers.
//! * **Mailbox OAuth** (P8.13) — `POST /v1/accounts/{id}/oauth/authorize` answers the provider's authorization URL
//!   as JSON (the client opens it in the system browser); the provider's `GET /v1/accounts/oauth/callback` is a
//!   browser navigation answered `302` to the client's redirect URI (an unknown `state` stays typed JSON).
//! * **Streams** (P8.15) — `GET …/messages/{id}/stream-grant` issues a short-lived grant for the body or one
//!   attachment part; `GET …/body?grant=` answers the sanitized body as JSON and `GET …/attachments/{part}?grant=` the
//!   decoded bytes with the download-only headers of `provider_sync::stream::AttachmentStream`. Both still need the
//!   bearer token: the grant is checked against the authenticated caller. Bytes pass through memory only (I-06).
//! * **Drafts and send** (P8.16) — `POST /v1/drafts`, `GET`/`PATCH`/`DELETE /v1/drafts/{id}` (draft content up to
//!   [`MAX_DRAFT_BODY`], passed to the service and never kept), `POST /v1/drafts/{id}/attachments` (P12.19: the
//!   file as an `application/octet-stream` body, read into memory up to [`MAX_UPLOAD_BODY`] and never written
//!   anywhere; name and type from `X-Attachment-Name` / `X-Attachment-Type`), `POST /v1/drafts/{id}/send` (optional RFC 3339
//!   `send_at`) and `POST /v1/operations/{id}/cancel`; operations of sends carry their §8.5 send state.
//! * **Remote content** (P8.20) — `GET …/messages/{id}/remote-images/{index}` answers one proxied image under its
//!   sniffed type with `nosniff`, a sandbox CSP and same-origin resource policy; `POST …/messages/{id}/unsubscribe`
//!   makes the RFC 8058 one-click POST for a qualifying message (`service::remote`). The client never sends a URL.
//! * **Search** (P8.21) — `POST /v1/search` passes the terms to `service::Service::search` and answers its hits;
//!   the terms and the hits' sender and subject pass through memory only (I-06). The Idempotency-Key must be present
//!   (contract rule for POST) but a search changes nothing, so a repeat simply searches again.
//! * **Backfill** (P8.23) — `GET`/`PUT`/`PATCH /v1/accounts/{id}/backfill` read the history backfill's progress, set
//!   its plan (RFC 3339 `recent_since`, optional `history_since`, `full_archive`) and pause, resume or cancel it
//!   (`service::backfill`).
//! * **User folders** (P25.03) — `/v1/user-folders` keeps the caller's own folders, filters, order and pins
//!   (`service::user_folders`); first party only, and nothing reaches the provider (I-07).
//! * **Folder operations** (P25.04) — `/v1/folder-operations` applies one gesture on the caller's folders, lists what was
//!   done to a folder and undoes one operation (`service::folder_operations`); first party only (I-07).
//! * **Overrides** (P10.01) — `POST /v1/classifications/{message_id}/override` sets or clears one of the caller's
//!   VIP / never-important / Screener / correction choices and answers their priority of the message
//!   (`service::overrides`); provider state is never touched (I-07).
//! * **Smart boxes** (P10.04) — `GET`/`POST /v1/smart-boxes`, `GET`/`PATCH`/`DELETE /v1/smart-boxes/{box_id}` and
//!   `GET /v1/smart-boxes/{box_id}/preview` keep the caller's custom boxes (draft, confirm, edit, delete) and preview
//!   them from the versioned score cache with coverage and the clarification step (`service::smart_boxes`); provider
//!   state is never touched (I-07).
//! * **Automations** (P14.10) — `GET`/`POST /v1/automations`, `GET`/`PATCH /v1/automations/{policy_id}`,
//!   `POST …/kill` and `GET …/dry-run` keep the caller's draft-only automation policies (strict definition with the
//!   §12.3 guardrails, send modes `422`, revision, expiry, pause, kill switch) and dry-run the deterministic
//!   validator on recent mail (`service::automations`); nothing is sent or written to the provider (I-08).
//! * **Reminders** (P12.04) — `GET`/`POST /v1/reminders` and `POST /v1/reminders/{id}/cancel` keep the caller's
//!   snoozes and follow-ups, `GET`/`PUT /v1/me/working-hours` their working hours, `GET /v1/sends/scheduled` lists
//!   scheduled sends (`service::reminders`); provider state is never touched (I-07).
//! * **Sessions** (P12.07) — `GET /v1/sessions` lists the caller's own live sessions (the requesting one marked
//!   `current`), `DELETE /v1/sessions/{id}` revokes one (`current` = this device signs out) (`service::sessions`).
//! * **Push** (P10.13) — `PUT`/`DELETE /v1/devices/{device_id}/push` store or remove the push subscription of one
//!   of the caller's devices (`service::push`, field-encrypted, never echoed); `GET`/`PUT
//!   /v1/me/notification-previews` read and record the caller's preview consent.
//! * **Webhooks** (P14.05) — `GET`/`POST /v1/webhooks`, `DELETE /v1/webhooks/{id}`, `POST …/rotate-secret`,
//!   `GET …/deliveries` and `POST …/deliveries/{id}/replay` (`service::webhooks`); the signing secret is moved into
//!   the response body only, once.
//! * **Custom server address** (P16.03) — a CORS layer grants the instance's allowlisted web origins
//!   ([`InstanceConfig::cors_origins`], `crate::cors`); `GET /v1/capabilities` advertises the current and previous
//!   API minor version ([`supported_api_minors`]).
//! * **Privacy and BYOK** (P12.11) — `POST /v1/privacy/export` answers what ToWhom stores about the caller,
//!   `DELETE /v1/me` records the step-up account deletion request and signs the caller out everywhere
//!   (`service::privacy`); `GET /v1/ai/byok-keys`, `PUT`/`DELETE /v1/ai/byok-keys/{provider}` manage the caller's own
//!   model keys (`service::byok`; the key is never answered).
//! * **Memberships and audit** (P14.01, KR40) — `GET`/`POST /v1/memberships`, `PATCH`/`DELETE
//!   /v1/memberships/{id}`, `POST …/accept`, `GET /v1/me/invitations` and `GET /v1/audit`
//!   (`service::memberships`); members are product IDs only, audit events metadata only.
//! * **Organizations, teams, mailbox grants and policies** (P14.25) — `GET`/`POST /v1/organizations`, `GET`/`POST
//!   /v1/teams`, `PUT`/`DELETE /v1/teams/{id}/members/{membership}`, `GET`/`POST /v1/mailbox-grants`, `DELETE
//!   /v1/mailbox-grants/{id}` and `GET`/`PUT /v1/policies` (`service::organizations`); product IDs only.
//! * **Mail read surface and event replay** (P14.18) — `GET /v1/accounts/{id}/folders`, `GET /v1/messages`,
//!   `GET /v1/threads/{id}` and `GET /v1/events` (`service::mail_read`); metadata only.
//! * **Nothing is logged** here: no path, header, query or body (I-06, I-15).

use std::sync::Arc;

use axum::Json;
use axum::Router;
use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, MatchedPath, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use domain::error::ApiErrorCode;
use domain::folder::{Change, Place, Sender};
use domain::id::{
    DraftId, FolderId, MailboxAccountId, MessageId, OperationId, OrganizationId, UserFolderId,
};
use domain::mail::Timestamp;
use serde::Deserialize;
use service::accounts::{ConnectNext, ConnectRequest, CredentialMethod, SecretBytes};
use service::accounts::{ImapServer, JmapServer, ManualSettings, Security, SmtpServer};
use service::actions::{ActionKind, ActionRequest};
use service::backfill::{BackfillChoice, BackfillControl, BackfillView};
use service::context::{ContextRequest, Representation};
use service::discovery::{Discovered, DiscoverySource};
use service::draft_parts::{AttachmentRef, AttachmentSource, NewAttachment};
use service::drafts::{DraftContent, DraftView, InlinePart, RichBody, parse_rfc3339_ms};
use service::envelopes::EnvelopeStep;
use service::folder_operations::OperationAnswer;
use service::mailbox_oauth::{MailboxCallback, OAuthPurpose};
use service::overrides::OverrideRequest;
use service::search::SearchRequest;
use service::signin::{AuthorizeRequest, CallbackRequest, TokenGrant};
use service::smart_boxes::{BoxPreview, BoxUpdate, SmartBoxView};
use service::streams::GrantTarget;
use service::user_folders::{FolderUpdate, FolderView, FoldersExport, NewFolder};
use service::{Caller, Service, ServiceError};

pub use crate::cors::{OFFICIAL_WEB_ORIGINS, parse_cors_origins, supported_api_minors};
use crate::generated as wire;

/// Largest request body accepted (bytes).
pub const MAX_BODY: usize = 64 * 1024;
/// Largest folder request body (bytes): a filter of 64 KiB (`domain::folder::MAX_DEFINITION_BYTES`) travels as JSON inside
/// a JSON string, so its quotes and backslashes double (P25.03).
pub const MAX_FOLDER_BODY: usize = 160 * 1024;
/// Largest draft request body (bytes): 1 MiB of subject, body and HTML (`service::drafts::MAX_CONTENT_BYTES`) at the
/// JSON worst case of six bytes per byte (a control character such as U+0001 is written `\u0001`, and any character
/// may be written as `\uXXXX` escapes; P12.28), room for 100 recipients and the other fields at that worst case too,
/// plus the most inline images (`service::drafts::MAX_INLINE_PARTS`) at their largest base64 length with room for
/// their Content-ID and type (P12.27), that base64 at two bytes per character (an encoder may escape `/` as `\/`;
/// P12.33): a draft the service accepts is never refused by the transport (about 39.9 MiB).
pub const MAX_DRAFT_BODY: usize = 6 * service::drafts::MAX_CONTENT_BYTES
    + MAX_DRAFT_FIELDS
    + service::drafts::MAX_INLINE_PARTS * (2 * MAX_INLINE_DATA_CHARS + MAX_INLINE_OVERHEAD);
/// JSON of a draft request besides its content text and inline parts: up to 100 recipients and a sender of up to
/// 320 bytes each at six bytes per byte, 100 attachment references, the IDs and the keys.
const MAX_DRAFT_FIELDS: usize = 512 * 1024;
/// Longest base64 `data` of one inline part `service::drafts::InlinePart::from_base64` accepts.
const MAX_INLINE_DATA_CHARS: usize = service::drafts::MAX_INLINE_BYTES / 3 * 4 + 4;
/// JSON of one inline part besides its data: keys, quotes, a 250-character Content-ID and the media type.
const MAX_INLINE_OVERHEAD: usize = 1024;
const _: () = assert!(
    MAX_DRAFT_FIELDS
        >= 6 * (service::drafts::MAX_RECIPIENTS + 1) * (service::drafts::MAX_ADDRESS_LEN + 3)
            + service::draft_parts::MAX_PARTS * 512
            + 16 * 1024
);
const _: () = assert!(
    MAX_DRAFT_BODY
        >= 6 * service::drafts::MAX_CONTENT_BYTES
            + service::drafts::MAX_INLINE_PARTS * 2 * MAX_INLINE_DATA_CHARS
);
/// Largest attachment upload body (bytes, P12.19): one file of `service::draft_parts::MAX_FILE_BYTES`; a larger
/// body is `too_large` as soon as it is seen.
pub const MAX_UPLOAD_BODY: usize = service::draft_parts::MAX_FILE_BYTES;
/// Largest `POST /v1/ai/requests` body (bytes): a `draft_text` of `service::ai_requests::MAX_DRAFT_CHARS`
/// characters at the JSON worst case of 6 bytes each (`\u0001`; a 4-byte UTF-8 character stays below that) plus
/// the longest instruction and 20 message IDs, with headroom. The service's length rules decide past the transport.
pub const MAX_AI_REQUEST_BODY: usize = 512 * 1024;
const _: () = assert!(
    MAX_AI_REQUEST_BODY
        >= 6 * (service::ai_requests::MAX_DRAFT_CHARS
            + service::ai_requests::MAX_INSTRUCTION_CHARS)
            + 16 * 1024
);
/// Largest WebSocket message accepted (bytes; the session refuses frames above `events::live::MAX_FRAME`).
pub const MAX_WS_MESSAGE: usize = 16 * 1024;
/// WebSocket subprotocol of the live channel.
pub const LIVE_PROTOCOL: &str = "towhom.v1";
/// Prefix of the subprotocol that carries the bearer token from browsers.
pub const BEARER_PROTOCOL_PREFIX: &str = "towhom.bearer.";

/// What `GET /v1/capabilities` reports (instance configuration; never tenant data).
#[derive(Clone, Debug, PartialEq)]
pub struct InstanceConfig {
    /// Display name shown during the handshake.
    pub name: String,
    /// True only for the official ToWhom cloud (I-12).
    pub official: bool,
    /// Feature flags offered.
    pub features: Vec<String>,
    /// The backend sends Web Push with its own VAPID key; reported only together with [`Self::vapid_public_key`].
    pub web_push: bool,
    /// The instance's VAPID public key (base64url uncompressed point, `service::webpush::VapidKey::public_key`),
    /// advertised as `push.vapid_public_key` (P16.05).
    pub vapid_public_key: Option<String>,
    /// Mobile push path (ADR-0013).
    pub mobile_push: wire::MobilePushMode,
    /// Provider mode reported by `GET /health` (e.g. `fake`).
    pub provider_mode: String,
    /// The built web client this instance serves at `/` (`TOWHOM_WEB_ROOT`, P16.01); `None` = API only.
    pub web_root: Option<std::path::PathBuf>,
    /// Web origins granted cross-origin access (exact, normalized: [`parse_cors_origins`]); empty = none (P16.03).
    pub cors_origins: Vec<String>,
}

impl Default for InstanceConfig {
    /// A self-hosted instance without push paths configured: not official, no features, no push.
    fn default() -> Self {
        InstanceConfig {
            name: "ToWhom".to_owned(),
            official: false,
            features: Vec::new(),
            web_push: false,
            vapid_public_key: None,
            mobile_push: wire::MobilePushMode::None,
            provider_mode: "fake".to_owned(),
            web_root: None,
            cors_origins: Vec::new(),
        }
    }
}

#[derive(Clone)]
struct AppState {
    service: Service,
    instance: Arc<InstanceConfig>,
}

/// The request ID of one request (echoed or generated).
#[derive(Clone, Debug)]
struct RequestId(String);

fn valid_request_id(v: &str) -> bool {
    (1..=128).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn generated_request_id() -> String {
    let n = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let c = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("req_{n:x}_{c:x}")
}

async fn request_id(mut req: Request, next: Next) -> Response {
    let id = req
        .headers()
        .get(wire::headers::REQUEST_ID)
        .and_then(|v| v.to_str().ok())
        .filter(|v| valid_request_id(v))
        .map(str::to_owned)
        .unwrap_or_else(generated_request_id);
    req.extensions_mut().insert(RequestId(id.clone()));
    let mut res = next.run(req).await;
    if let Ok(v) = HeaderValue::from_str(&id) {
        res.headers_mut()
            .insert(HeaderName::from_static("x-request-id"), v);
    }
    // API answers are never cached; only the web bundle (P16.01) sets its own caching.
    res.headers_mut()
        .entry(axum::http::header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    res
}

/// A typed error response.
struct ApiError {
    error: ServiceError,
    request_id: String,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let code = self.error.code();
        let status =
            StatusCode::from_u16(code.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let body = wire::Error {
            error: wire::ErrorBody {
                code: wire_code(code),
                message: self.error.message().to_owned(),
                retryable: self.error.retryable(),
                request_id: self.request_id,
            },
        };
        let mut res = (status, Json(body)).into_response();
        // P17.15: `record_errors` counts it (codes only).
        res.extensions_mut().insert(Recorded(self.error.clone()));
        if let ServiceError::RateLimited { retry_after_s } = self.error
            && let Ok(v) = HeaderValue::from_str(&retry_after_s.to_string())
        {
            res.headers_mut().insert(axum::http::header::RETRY_AFTER, v);
        }
        res
    }
}

/// The service error behind a typed error response, for [`record_errors`].
#[derive(Clone)]
struct Recorded(ServiceError);

/// P17.15: records every typed error answer into the process's metrics (`towhom.errors`, `towhom.db.lock_waits`,
/// `towhom.security.anomalies`; `service::observability::Observability::record_error`).
async fn record_errors(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let res = next.run(req).await;
    if let Some(Recorded(e)) = res.extensions().get::<Recorded>() {
        state.service.observability().record_error(e);
    }
    res
}

fn wire_code(code: ApiErrorCode) -> wire::ErrorCode {
    match code {
        ApiErrorCode::BadRequest => wire::ErrorCode::BadRequest,
        ApiErrorCode::Unauthorized => wire::ErrorCode::Unauthorized,
        ApiErrorCode::ScopeRequired => wire::ErrorCode::ScopeRequired,
        ApiErrorCode::NotFound => wire::ErrorCode::NotFound,
        ApiErrorCode::Conflict => wire::ErrorCode::Conflict,
        ApiErrorCode::CursorExpired => wire::ErrorCode::CursorExpired,
        ApiErrorCode::InvalidPolicy => wire::ErrorCode::InvalidPolicy,
        ApiErrorCode::RateLimited => wire::ErrorCode::RateLimited,
        ApiErrorCode::Internal => wire::ErrorCode::Internal,
        ApiErrorCode::ProviderUnavailable => wire::ErrorCode::ProviderUnavailable,
        ApiErrorCode::StepUpRequired => wire::ErrorCode::StepUpRequired,
        ApiErrorCode::SessionRevoked => wire::ErrorCode::SessionRevoked,
        ApiErrorCode::TooLarge => wire::ErrorCode::TooLarge,
        ApiErrorCode::WaitingForSync => wire::ErrorCode::WaitingForSync,
        ApiErrorCode::AiUnavailable => wire::ErrorCode::AiUnavailable,
        ApiErrorCode::ConsentRequired => wire::ErrorCode::ConsentRequired,
        ApiErrorCode::InsufficientCredits => wire::ErrorCode::InsufficientCredits,
        ApiErrorCode::NeedsPermission => wire::ErrorCode::NeedsPermission,
        ApiErrorCode::OwnerOfTeam => wire::ErrorCode::OwnerOfTeam,
    }
}

type Reply<T> = Result<T, ApiError>;

fn fail(rid: &RequestId, error: ServiceError) -> ApiError {
    ApiError {
        error,
        request_id: rid.0.clone(),
    }
}

/// A database string as a generated wire enum (the stored CHECK sets equal the contract enums).
fn wire_enum<T: serde::de::DeserializeOwned>(value: &str) -> Result<T, ServiceError> {
    serde_json::from_value(serde_json::Value::String(value.to_owned()))
        .map_err(|_| ServiceError::Internal("unmapped_enum"))
}

fn bearer(headers: &HeaderMap) -> Option<String> {
    let v = headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?;
    let (scheme, token) = v.split_once(' ')?;
    (scheme.eq_ignore_ascii_case("bearer") && !token.trim().is_empty())
        .then(|| token.trim().to_owned())
}

/// Authenticates the request and resolves its organization.
async fn caller(
    state: &AppState,
    headers: &HeaderMap,
    token: Option<String>,
    organization: Option<&str>,
) -> Result<Caller, ServiceError> {
    let token = token
        .or_else(|| bearer(headers))
        .ok_or(ServiceError::Unauthorized)?;
    if service::agents::is_agent_token(&token) {
        return agent_caller(headers, organization);
    }
    let (user, authenticated_at) = state.service.authenticate_session(&token).await?;
    let organization = organization
        .map(str::to_owned)
        .or_else(|| {
            headers
                .get(wire::headers::ORGANIZATION_ID)
                .map(|v| v.to_str().unwrap_or("").to_owned())
        })
        .map(|o| {
            o.parse::<OrganizationId>()
                .map_err(|_| ServiceError::NotFound)
        })
        .transpose()?;
    Ok(Caller {
        user,
        organization,
        authenticated_at_s: Some(authenticated_at),
    })
}

/// P14.02: the caller of an agent request admitted by [`agent_gate`] — the grant's member in the grant's
/// organization, without a recent authentication (step-up operations refuse). An agent token outside an admitted
/// request (e.g. the WebSocket live channel) is `401`; naming another organization is `404`.
fn agent_caller(headers: &HeaderMap, organization: Option<&str>) -> Result<Caller, ServiceError> {
    let agent = service::agents::current_agent().ok_or(ServiceError::Unauthorized)?;
    let named = organization.map(str::to_owned).or_else(|| {
        headers
            .get(wire::headers::ORGANIZATION_ID)
            .map(|v| v.to_str().unwrap_or("").to_owned())
    });
    if let Some(o) = named
        && o.parse::<OrganizationId>().ok() != Some(agent.organization)
    {
        return Err(ServiceError::NotFound);
    }
    Ok(Caller {
        user: agent.user,
        organization: Some(agent.organization),
        authenticated_at_s: None,
    })
}

/// P14.02: the agent gate of the REST surface. A request with an agent token is authenticated for the `rest`
/// audience (`401` otherwise) and its operation's contract scope (`x-scope`) is checked against the grant
/// (`403 scope_required`), both by the service; the handler then runs as that agent, so the service applies the
/// grant's accounts and the per-agent quota. A route that is not a contract operation refuses agent tokens.
async fn agent_gate(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let Some(token) = bearer(req.headers()).filter(|t| service::agents::is_agent_token(t)) else {
        return next.run(req).await;
    };
    let rid = req
        .extensions()
        .get::<RequestId>()
        .cloned()
        .unwrap_or_else(|| RequestId(generated_request_id()));
    let method = req.method().as_str().to_owned();
    let operation = req.extensions().get::<MatchedPath>().and_then(|p| {
        wire::OPERATIONS
            .iter()
            .find(|o| o.path == p.as_str() && o.method == method)
    });
    let admitted = async {
        let operation = operation.ok_or(ServiceError::Unauthorized)?;
        let principal = state
            .service
            .authenticate_agent(&token, tenancy::scopes::Audience::Rest)
            .await?;
        state
            .service
            .admit_agent(&principal, operation.id, operation.scope)?;
        Ok::<_, ServiceError>(principal)
    };
    match admitted.await {
        Ok(principal) => service::agents::run_as_agent(Arc::new(principal), next.run(req)).await,
        Err(e) => fail(&rid, e).into_response(),
    }
}

fn agent_grant(g: service::agents::AgentGrantView) -> wire::AgentGrant {
    use service::streams::rfc3339_ms;
    wire::AgentGrant {
        grant_id: g.id.to_string(),
        principal_id: g.principal_id,
        audience: match g.audience {
            tenancy::scopes::Audience::Rest => wire::AgentAudience::Rest,
            tenancy::scopes::Audience::Mcp => wire::AgentAudience::Mcp,
        },
        scopes: g.scopes,
        account_ids: g.accounts.iter().map(ToString::to_string).collect(),
        expires_at: g.expires_at_ms.map(rfc3339_ms),
        revoked_at: g.revoked_at_ms.map(rfc3339_ms),
        created_at: rfc3339_ms(g.created_at_ms),
        revision: g.revision,
    }
}

/// `GET /v1/agent-grants` (P14.02).
async fn list_agent_grants(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::AgentGrantList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let grants = state.service.list_agent_grants(&c).await?;
        Ok::<_, ServiceError>(wire::AgentGrantList {
            grants: grants.into_iter().map(agent_grant).collect(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/agent-grants` (P14.02).
async fn create_agent_grant(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::AgentGrantCreate>, JsonRejection>,
) -> Reply<Json<wire::AgentGrantIssued>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let bad = ServiceError::BadRequest;
        let new = service::agents::NewAgentGrant {
            principal_id: body.principal_id,
            audience: match body.audience {
                wire::AgentAudience::Rest => tenancy::scopes::Audience::Rest,
                wire::AgentAudience::Mcp => tenancy::scopes::Audience::Mcp,
            },
            scopes: body.scopes,
            accounts: body
                .account_ids
                .iter()
                .map(|a| a.parse().map_err(|_| bad("account_ids must hold IDs")))
                .collect::<Result<_, _>>()?,
            expires_at_ms: body
                .expires_at
                .map(|e| parse_rfc3339_ms(&e).ok_or(bad("expires_at must be an RFC 3339 time")))
                .transpose()?,
        };
        let issued = state
            .service
            .create_agent_grant(&c, &key, Some(&rid.0), &new)
            .await?;
        Ok::<_, ServiceError>(wire::AgentGrantIssued {
            grant: agent_grant(issued.grant),
            token: issued.token.expose().to_owned(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `GET /v1/mcp-authorizations/{authorization_id}` (P14.12).
async fn get_mcp_authorization(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::McpAuthorization>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let v = state.service.mcp_authorization(&c, &id).await?;
        Ok::<_, ServiceError>(wire::McpAuthorization {
            client_name: v.client_name,
            redirect_uri: v.redirect_uri,
            requested_scopes: v.requested_scopes,
            grantable_scopes: v.grantable_scopes,
            resource: v.resource,
            expires_at: service::streams::rfc3339_ms(v.expires_at_s.saturating_mul(1000)),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/mcp-authorizations/{authorization_id}/decide` (P14.12).
async fn decide_mcp_authorization(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<wire::McpAuthorizationDecision>, JsonRejection>,
) -> Reply<Json<wire::McpAuthorizationRedirect>> {
    use service::mcp_oauth::McpDecision;
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let bad = ServiceError::BadRequest;
        let decision = match body.decision {
            wire::McpAuthorizationDecisionDecision::Deny => {
                if body.scopes.is_some() || body.account_ids.is_some() || body.expires_at.is_some()
                {
                    return Err(bad("deny takes no scopes, account_ids or expires_at"));
                }
                McpDecision::Deny
            }
            wire::McpAuthorizationDecisionDecision::Approve => McpDecision::Approve {
                scopes: body.scopes.ok_or(bad("approve needs scopes"))?,
                accounts: body
                    .account_ids
                    .ok_or(bad("approve needs account_ids"))?
                    .iter()
                    .map(|a| a.parse().map_err(|_| bad("account_ids must hold IDs")))
                    .collect::<Result<_, _>>()?,
                expires_at_ms: body
                    .expires_at
                    .map(|e| parse_rfc3339_ms(&e).ok_or(bad("expires_at must be an RFC 3339 time")))
                    .transpose()?,
            },
        };
        let redirect_to = state
            .service
            .decide_mcp_authorization(&c, &key, Some(&rid.0), &id, &decision)
            .await?;
        Ok::<_, ServiceError>(wire::McpAuthorizationRedirect { redirect_to })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `DELETE /v1/agent-grants/{grant_id}` (P14.02).
async fn revoke_agent_grant(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::AgentGrant>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let grant = path_id(&id)?;
        let g = state
            .service
            .revoke_agent_grant(&c, &key, Some(&rid.0), grant)
            .await?;
        Ok::<_, ServiceError>(agent_grant(g))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn org_role(r: tenancy::authz::OrgRole) -> wire::OrganizationRole {
    match r {
        tenancy::authz::OrgRole::Owner => wire::OrganizationRole::Owner,
        tenancy::authz::OrgRole::Admin => wire::OrganizationRole::Admin,
        tenancy::authz::OrgRole::Member => wire::OrganizationRole::Member,
    }
}

fn assignable_role(r: wire::AssignableRole) -> tenancy::authz::OrgRole {
    match r {
        wire::AssignableRole::Admin => tenancy::authz::OrgRole::Admin,
        wire::AssignableRole::Member => tenancy::authz::OrgRole::Member,
    }
}

fn membership(m: service::memberships::MembershipView) -> Result<wire::Membership, ServiceError> {
    Ok(wire::Membership {
        membership_id: m.id.to_string(),
        user_id: m.user.to_string(),
        role: org_role(m.role),
        status: wire_enum(m.status.as_str())?,
        invited_by_membership_id: m.invited_by.map(|i| i.to_string()),
        created_at: service::streams::rfc3339_ms(m.created_at_ms),
        revision: m.revision,
    })
}

/// `GET /v1/memberships` (P14.01).
async fn list_memberships(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::MembershipList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let list = state.service.list_memberships(&c).await?;
        Ok::<_, ServiceError>(wire::MembershipList {
            memberships: list.into_iter().map(membership).collect::<Result<_, _>>()?,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/memberships` (P14.01, KR40).
async fn invite_member(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::MemberInvite>, JsonRejection>,
) -> Reply<Json<wire::Membership>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let user = body
            .user_id
            .parse()
            .map_err(|_| ServiceError::BadRequest("user_id must be a user ID"))?;
        let m = state
            .service
            .invite_member(&c, &key, Some(&rid.0), user, assignable_role(body.role))
            .await?;
        membership(m)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `PATCH /v1/memberships/{membership_id}` (P14.01).
async fn change_membership_role(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<wire::MembershipRoleChange>, JsonRejection>,
) -> Reply<Json<wire::Membership>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let target = path_id(&id)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let m = state
            .service
            .change_membership_role(&c, &key, Some(&rid.0), target, assignable_role(body.role))
            .await?;
        membership(m)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `DELETE /v1/memberships/{membership_id}` (P14.01).
async fn remove_membership(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::Membership>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let target = path_id(&id)?;
        let m = state
            .service
            .remove_membership(&c, &key, Some(&rid.0), target)
            .await?;
        membership(m)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/memberships/{membership_id}/accept` (P14.01, KR40).
async fn accept_membership(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::OrganizationMembership>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let target = path_id(&id)?;
        let m = state
            .service
            .accept_membership(&c, &key, Some(&rid.0), target)
            .await?;
        Ok::<_, ServiceError>(wire::OrganizationMembership {
            organization_id: m.organization.to_string(),
            kind: wire_enum(m.kind.as_str())?,
            name: m.name,
            role: org_role(m.role),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `GET /v1/me/invitations` (P14.01, KR40).
async fn list_my_invitations(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::InvitationList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let list = state.service.list_my_invitations(&c).await?;
        Ok::<_, ServiceError>(wire::InvitationList {
            invitations: list
                .into_iter()
                .map(|i| wire::Invitation {
                    membership_id: i.membership.to_string(),
                    organization_id: i.organization.to_string(),
                    organization_name: i.organization_name,
                    role: org_role(i.role),
                    invited_at: service::streams::rfc3339_ms(i.invited_at_ms),
                })
                .collect(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn organization_membership(
    m: service::MembershipSummary,
) -> Result<wire::OrganizationMembership, ServiceError> {
    Ok(wire::OrganizationMembership {
        organization_id: m.organization.to_string(),
        kind: wire_enum(m.kind.as_str())?,
        name: m.name,
        role: org_role(m.role),
    })
}

/// `GET /v1/organizations` (P14.25).
async fn list_organizations(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::OrganizationList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let list = state.service.list_organizations(&c).await?;
        Ok::<_, ServiceError>(wire::OrganizationList {
            organizations: list
                .into_iter()
                .map(organization_membership)
                .collect::<Result<_, _>>()?,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/organizations` (P14.25).
async fn create_organization(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::OrganizationCreate>, JsonRejection>,
) -> Reply<Json<wire::OrganizationMembership>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let m = state
            .service
            .create_organization(&c, &key, Some(&rid.0), &body.name)
            .await?;
        organization_membership(m)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn team(t: service::organizations::TeamView) -> Result<wire::Team, ServiceError> {
    Ok(wire::Team {
        team_id: t.id.to_string(),
        name: t.name,
        members: t
            .members
            .into_iter()
            .map(|m| {
                Ok(wire::TeamMember {
                    membership_id: m.membership.to_string(),
                    role: wire_enum(&m.role)?,
                })
            })
            .collect::<Result<_, ServiceError>>()?,
        created_at: service::streams::rfc3339_ms(t.created_at_ms),
        revision: t.revision,
    })
}

/// `GET /v1/teams` (P14.25).
async fn list_teams(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::TeamList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let list = state.service.list_teams(&c).await?;
        Ok::<_, ServiceError>(wire::TeamList {
            teams: list.into_iter().map(team).collect::<Result<_, _>>()?,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/teams` (P14.25).
async fn create_team(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::TeamCreate>, JsonRejection>,
) -> Reply<Json<wire::Team>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let t = state
            .service
            .create_team(&c, &key, Some(&rid.0), &body.name)
            .await?;
        team(t)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `PUT /v1/teams/{team_id}/members/{membership_id}` (P14.25).
async fn put_team_member(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((team_id, membership_id)): Path<(String, String)>,
    body: Result<Json<wire::TeamMemberPut>, JsonRejection>,
) -> Reply<Json<wire::Team>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let team_id = path_id(&team_id)?;
        let membership_id = path_id(&membership_id)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let t = state
            .service
            .put_team_member(
                &c,
                &key,
                Some(&rid.0),
                team_id,
                membership_id,
                body.role.as_str(),
            )
            .await?;
        team(t)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `DELETE /v1/teams/{team_id}/members/{membership_id}` (P14.25).
async fn remove_team_member(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((team_id, membership_id)): Path<(String, String)>,
) -> Reply<Json<wire::Team>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let team_id = path_id(&team_id)?;
        let membership_id = path_id(&membership_id)?;
        let t = state
            .service
            .remove_team_member(&c, &key, Some(&rid.0), team_id, membership_id)
            .await?;
        team(t)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn mailbox_grant(
    g: service::organizations::MailboxGrantView,
) -> Result<wire::MailboxGrant, ServiceError> {
    use service::streams::rfc3339_ms;
    Ok(wire::MailboxGrant {
        grant_id: g.id.to_string(),
        account_id: g.account.to_string(),
        grantee_type: wire_enum(&g.grantee_type)?,
        grantee_id: g.grantee.to_string(),
        scope: wire_enum(&g.scope)?,
        granted_by_membership_id: g.granted_by.to_string(),
        expires_at: g.expires_at_ms.map(rfc3339_ms),
        revoked_at: g.revoked_at_ms.map(rfc3339_ms),
        created_at: rfc3339_ms(g.created_at_ms),
        revision: g.revision,
    })
}

#[derive(Deserialize)]
struct MailboxGrantQuery {
    account_id: Option<String>,
}

/// `GET /v1/mailbox-grants` (P14.25).
async fn list_mailbox_grants(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    query: Result<Query<MailboxGrantQuery>, QueryRejection>,
) -> Reply<Json<wire::MailboxGrantList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let list = state
            .service
            .list_mailbox_grants(&c, q.account_id.as_deref())
            .await?;
        Ok::<_, ServiceError>(wire::MailboxGrantList {
            grants: list
                .into_iter()
                .map(mailbox_grant)
                .collect::<Result<_, _>>()?,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/mailbox-grants` (P14.25).
async fn create_mailbox_grant(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::MailboxGrantCreate>, JsonRejection>,
) -> Reply<Json<wire::MailboxGrant>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let bad = ServiceError::BadRequest;
        let new = service::organizations::NewMailboxGrant {
            account: body
                .account_id
                .parse()
                .map_err(|_| bad("account_id must be an ID"))?,
            grantee_type: body.grantee_type.as_str().to_owned(),
            grantee: body
                .grantee_id
                .parse()
                .map_err(|_| bad("grantee_id must be an ID"))?,
            scope: body.scope.as_str().to_owned(),
            expires_at_ms: body
                .expires_at
                .map(|e| parse_rfc3339_ms(&e).ok_or(bad("expires_at must be an RFC 3339 time")))
                .transpose()?,
        };
        let g = state
            .service
            .create_mailbox_grant(&c, &key, Some(&rid.0), &new)
            .await?;
        mailbox_grant(g)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `DELETE /v1/mailbox-grants/{grant_id}` (P14.25).
async fn revoke_mailbox_grant(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::MailboxGrant>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let grant = path_id(&id)?;
        let g = state
            .service
            .revoke_mailbox_grant(&c, &key, Some(&rid.0), grant)
            .await?;
        mailbox_grant(g)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn policy(p: service::organizations::PolicyView) -> Result<wire::Policy, ServiceError> {
    Ok(wire::Policy {
        policy_id: p.id.to_string(),
        scope: wire_enum(&p.scope)?,
        team_id: p.team.map(|t| t.to_string()),
        membership_id: p.membership.map(|m| m.to_string()),
        kind: wire_enum(&p.kind)?,
        document: p.document,
        enabled: p.enabled,
        updated_at: service::streams::rfc3339_ms(p.updated_at_ms),
        revision: p.revision,
    })
}

/// `GET /v1/policies` (P14.25).
async fn list_policies(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::PolicyList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let list = state.service.list_policies(&c).await?;
        Ok::<_, ServiceError>(wire::PolicyList {
            policies: list.into_iter().map(policy).collect::<Result<_, _>>()?,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `PUT /v1/policies` (P14.25).
async fn put_policy(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::PolicyPut>, JsonRejection>,
) -> Reply<Json<wire::Policy>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let bad = ServiceError::BadRequest;
        let change = service::organizations::PolicyChange {
            scope: body.scope.as_str().to_owned(),
            team: body
                .team_id
                .map(|t| t.parse().map_err(|_| bad("team_id must be an ID")))
                .transpose()?,
            membership: body
                .membership_id
                .map(|m| m.parse().map_err(|_| bad("membership_id must be an ID")))
                .transpose()?,
            kind: body.kind.as_str().to_owned(),
            document: body.document,
            enabled: body.enabled,
            expected_revision: body.expected_revision,
        };
        let p = state
            .service
            .put_policy(&c, &key, Some(&rid.0), &change)
            .await?;
        policy(p)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct AuditQuery {
    page_token: Option<String>,
    limit: Option<String>,
}

/// `GET /v1/audit` (P14.01).
async fn list_audit_events(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    query: Result<Query<AuditQuery>, QueryRejection>,
) -> Reply<Json<wire::AuditEventList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let limit = query_limit(q.limit.as_deref())?;
        let page = state
            .service
            .list_audit_events(&c, q.page_token.as_deref(), limit)
            .await?;
        Ok::<_, ServiceError>(wire::AuditEventList {
            events: page
                .events
                .into_iter()
                .map(|e| {
                    Ok(wire::AuditEvent {
                        event_id: e.id.to_string(),
                        actor_type: wire_enum(&e.actor_type)?,
                        actor_id: e.actor_id.map(|a| a.to_string()),
                        action: e.action,
                        target: e.target,
                        outcome: wire_enum(&e.outcome)?,
                        policy_version: e.policy_version,
                        approval_id: e.approval.map(|a| a.to_string()),
                        request_id: e.request_id,
                        at: service::streams::rfc3339_ms(e.at_ms),
                    })
                })
                .collect::<Result<_, ServiceError>>()?,
            next_page_token: page.next_page_token,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn webhook(w: service::webhooks::WebhookView) -> wire::Webhook {
    use service::streams::rfc3339_ms;
    wire::Webhook {
        webhook_id: w.id.to_string(),
        url: w.url,
        event_types: w.event_types,
        account_ids: w
            .accounts
            .map(|a| a.iter().map(ToString::to_string).collect()),
        enabled: w.enabled,
        agent_grant_id: w.agent_grant.map(|g| g.to_string()),
        verified_at: w.verified_at_ms.map(rfc3339_ms),
        secret_rotated_at: w.secret_rotated_at_ms.map(rfc3339_ms),
        previous_secret_expires_at: w.previous_secret_expires_at_ms.map(rfc3339_ms),
        created_at: rfc3339_ms(w.created_at_ms),
        revision: w.revision,
    }
}

fn webhook_delivery(
    d: service::webhooks::DeliveryView,
) -> Result<wire::WebhookDelivery, ServiceError> {
    use service::streams::rfc3339_ms;
    use wire::WebhookDeliveryStatus as S;
    let status = match d.status.as_str() {
        "pending" => S::Pending,
        "delivering" => S::Delivering,
        "delivered" => S::Delivered,
        "failed" => S::Failed,
        "dead" => S::Dead,
        "skipped" => S::Skipped,
        _ => return Err(ServiceError::Internal("unmapped_enum")),
    };
    Ok(wire::WebhookDelivery {
        delivery_id: d.id.to_string(),
        event_id: d.event.to_string(),
        event_type: d.event_type,
        status,
        attempt: i64::from(d.attempt),
        last_status_code: d.last_status_code.map(i64::from),
        next_attempt_at: d.next_attempt_at_ms.map(rfc3339_ms),
        delivered_at: d.delivered_at_ms.map(rfc3339_ms),
        error_code: d.error_code,
        created_at: rfc3339_ms(d.created_at_ms),
        updated_at: rfc3339_ms(d.updated_at_ms),
    })
}

/// `GET /v1/webhooks` (P14.05).
async fn list_webhooks(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::WebhookList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let list = state.service.list_webhooks(&c).await?;
        Ok::<_, ServiceError>(wire::WebhookList {
            webhooks: list.into_iter().map(webhook).collect(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/webhooks` (P14.05).
async fn create_webhook(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::WebhookCreate>, JsonRejection>,
) -> Reply<Json<wire::WebhookWithSecret>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let new = service::webhooks::NewWebhook {
            url: body.url,
            event_types: body.event_types,
            accounts: body
                .account_ids
                .map(|ids| {
                    ids.iter()
                        .map(|a| {
                            a.parse()
                                .map_err(|_| ServiceError::BadRequest("account_ids must hold IDs"))
                        })
                        .collect::<Result<Vec<_>, _>>()
                })
                .transpose()?,
        };
        let created = state
            .service
            .create_webhook(&c, &key, Some(&rid.0), &new)
            .await?;
        Ok::<_, ServiceError>(wire::WebhookWithSecret {
            webhook: webhook(created.webhook),
            secret: created.secret.as_str().to_owned(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `DELETE /v1/webhooks/{webhook_id}` (P14.05).
async fn delete_webhook(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::Webhook>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let w = state
            .service
            .delete_webhook(&c, &key, Some(&rid.0), path_id(&id)?)
            .await?;
        Ok::<_, ServiceError>(webhook(w))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/webhooks/{webhook_id}/rotate-secret` (P14.05).
async fn rotate_webhook_secret(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::WebhookWithSecret>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let r = state
            .service
            .rotate_webhook_secret(&c, &key, Some(&rid.0), path_id(&id)?)
            .await?;
        Ok::<_, ServiceError>(wire::WebhookWithSecret {
            webhook: webhook(r.webhook),
            secret: r.secret.as_str().to_owned(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `GET /v1/webhooks/{webhook_id}/deliveries` (P14.05).
async fn list_webhook_deliveries(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::WebhookDeliveryList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let list = state
            .service
            .list_webhook_deliveries(&c, path_id(&id)?)
            .await?;
        Ok::<_, ServiceError>(wire::WebhookDeliveryList {
            deliveries: list
                .into_iter()
                .map(webhook_delivery)
                .collect::<Result<_, _>>()?,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/webhooks/{webhook_id}/deliveries/{delivery_id}/replay` (P14.05).
async fn replay_webhook_delivery(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((id, delivery)): Path<(String, String)>,
) -> Reply<Json<wire::WebhookDelivery>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let d = state
            .service
            .replay_webhook_delivery(&c, &key, Some(&rid.0), path_id(&id)?, path_id(&delivery)?)
            .await?;
        webhook_delivery(d)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn approval(a: service::approvals::ApprovalView) -> Result<wire::Approval, ServiceError> {
    use service::approvals::{ApprovalStatus, hex};
    use service::streams::rfc3339_ms;
    Ok(wire::Approval {
        approval_id: a.id.to_string(),
        action: wire_enum(&a.action)?,
        account_id: a.account.to_string(),
        draft_id: a.draft.map(|d| d.to_string()),
        draft_revision: a.draft_revision,
        requester_name: a.requester_name,
        payload_hash: hex(&a.payload_hash),
        status: match a.status {
            ApprovalStatus::Pending => wire::ApprovalStatus::Pending,
            ApprovalStatus::Approved => wire::ApprovalStatus::Approved,
            ApprovalStatus::Denied => wire::ApprovalStatus::Denied,
            ApprovalStatus::Expired => wire::ApprovalStatus::Expired,
            ApprovalStatus::Used => wire::ApprovalStatus::Used,
        },
        expires_at: rfc3339_ms(a.expires_at_ms),
        created_at: rfc3339_ms(a.created_at_ms),
        decided_at: a.decided_at_ms.map(rfc3339_ms),
        operation_id: a.operation.map(|o| o.to_string()),
        revision: a.revision,
    })
}

/// `GET /v1/approvals` (P14.03).
async fn list_approvals(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::ApprovalList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let list = state.service.list_approvals(&c).await?;
        Ok::<_, ServiceError>(wire::ApprovalList {
            approvals: list.into_iter().map(approval).collect::<Result<_, _>>()?,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/approvals` (P14.03, agents).
async fn request_approval(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::ApprovalCreate>, JsonRejection>,
) -> Reply<Json<wire::Approval>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let draft: DraftId = body
            .draft_id
            .parse()
            .map_err(|_| ServiceError::BadRequest("draft_id must be an ID"))?;
        let content = draft_content(body.content)?;
        let a = state
            .service
            .request_approval(
                &c,
                &key,
                Some(&rid.0),
                draft,
                body.draft_revision,
                &content,
                body.expires_in_s,
            )
            .await?;
        approval(a)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `GET /v1/approvals/{approval_id}` (P14.03, first-party): the exact preview.
async fn get_approval(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::ApprovalPreview>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let id = path_id(&id)?;
        let p = state.service.approval_preview(&c, id).await?;
        Ok::<_, ServiceError>(wire::ApprovalPreview {
            approval: approval(p.approval)?,
            from: p.from,
            content: wire::DraftContent {
                to: p.content.to,
                cc: p.content.cc,
                bcc: (!p.content.bcc.is_empty()).then_some(p.content.bcc),
                subject: p.content.subject,
                body_text: p.content.body_text,
                body_html: None,
                inline_parts: None,
                from: None,
            },
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/approvals/{approval_id}/decide` (P14.03, first-party).
async fn decide_approval(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<wire::ApprovalDecision>, JsonRejection>,
) -> Reply<Json<wire::Approval>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id = path_id(&id)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let verdict = match body.decision {
            wire::ApprovalVerdict::Approve => service::approvals::Verdict::Approve,
            wire::ApprovalVerdict::Deny => service::approvals::Verdict::Deny,
        };
        let a = state
            .service
            .decide_approval(&c, &key, Some(&rid.0), id, verdict, &body.payload_hash)
            .await?;
        approval(a)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn path_id<T: std::str::FromStr>(raw: &str) -> Result<T, ServiceError> {
    raw.parse().map_err(|_| ServiceError::NotFound)
}

fn query_limit(raw: Option<&str>) -> Result<Option<i64>, ServiceError> {
    raw.map(|v| {
        v.parse::<i64>()
            .map_err(|_| ServiceError::BadRequest("limit must be an integer"))
    })
    .transpose()
}

async fn health(State(state): State<AppState>) -> Json<wire::Health> {
    Json(wire::Health {
        status: wire::HealthStatus::Ok,
        provider: state.instance.provider_mode.clone(),
    })
}

async fn capabilities(State(state): State<AppState>) -> Json<wire::Capabilities> {
    let i = &state.instance;
    Json(wire::Capabilities {
        instance: wire::InstanceIdentity {
            name: i.name.clone(),
            official: i.official,
        },
        api: wire::ApiVersions {
            current: wire::API_VERSION.to_owned(),
            supported: supported_api_minors(wire::API_VERSION),
        },
        features: i.features.clone(),
        // Web Push only with the key a browser must bind its subscription to (P16.05); the mobile mode is the
        // configured path, `none` (degraded, ADR-0013 option C) until a relay or operator push exists.
        push: {
            let key = i.vapid_public_key.clone().filter(|_| i.web_push);
            wire::PushSupport {
                web_push: key.is_some(),
                mobile: i.mobile_push,
                vapid_public_key: key,
            }
        },
    })
}

async fn me(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::Me>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        me_wire(state.service.me(&c).await?)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn me_wire(me: service::Me) -> Result<wire::Me, ServiceError> {
    Ok(wire::Me {
        user_id: me.user.to_string(),
        locale: me.locale,
        organization_id: me.organization.to_string(),
        organizations: me
            .organizations
            .into_iter()
            .map(|m| {
                Ok(wire::OrganizationMembership {
                    organization_id: m.organization.to_string(),
                    kind: wire_enum(m.kind.as_str())?,
                    name: m.name,
                    role: wire_enum(m.role.as_str())?,
                })
            })
            .collect::<Result<_, ServiceError>>()?,
    })
}

fn byok_key_wire(k: service::byok::ByokKeyInfo) -> wire::ByokKey {
    wire::ByokKey {
        key_id: k.id.to_string(),
        provider: k.provider,
        base_url: k.base_url,
        consent_version: k.consent_version,
        consented_at: service::streams::rfc3339_ms(k.consented_at_ms),
    }
}

/// `GET /v1/ai/byok-keys` (P12.11): metadata only, never a key.
async fn list_byok_keys(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::ByokKeyList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let keys = state.service.list_byok_keys(&c).await?;
        Ok::<_, ServiceError>(wire::ByokKeyList {
            keys: keys.into_iter().map(byok_key_wire).collect(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `PUT /v1/ai/byok-keys/{provider}` (P12.11): the key moves into a zeroizing buffer at once and is never answered.
async fn put_byok_key(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(provider): Path<String>,
    body: Result<Json<wire::ByokKeyPut>, JsonRejection>,
) -> Reply<Json<wire::ByokKey>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let request = service::byok::ByokKeyRequest {
            provider,
            // Moved, not copied: the only copy of the key is the zeroizing buffer.
            key: SecretBytes::new(body.key.into_bytes()),
            base_url: body.base_url,
            consent: service::byok::ByokConsent {
                accepted: body.consent.accepted,
                version: body.consent.version,
            },
        };
        let info = state
            .service
            .put_byok_key(&c, &request, Some(&rid.0))
            .await?;
        Ok::<_, ServiceError>(byok_key_wire(info))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `DELETE /v1/ai/byok-keys/{provider}` (P12.11): always allowed; no key for the provider is `404`.
async fn revoke_byok_key(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(provider): Path<String>,
) -> Reply<Json<wire::ByokKeyRevoked>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        idempotency_key(&headers)?;
        if !state
            .service
            .revoke_byok_key(&c, &provider, Some(&rid.0))
            .await?
        {
            return Err(ServiceError::NotFound);
        }
        Ok::<_, ServiceError>(wire::ByokKeyRevoked { provider })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/privacy/export` (P12.11).
async fn export_account_data(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::AccountExport>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let e = state.service.export_account(&c, &key, Some(&rid.0)).await?;
        let rfc = service::streams::rfc3339_ms;
        Ok::<_, ServiceError>(wire::AccountExport {
            format: service::privacy::EXPORT_FORMAT.to_owned(),
            generated_at: rfc(e.generated_at_ms),
            profile: me_wire(e.profile)?,
            accounts: e
                .accounts
                .into_iter()
                .map(account_summary)
                .collect::<Result<_, _>>()?,
            consents: e
                .consents
                .into_iter()
                .map(|r| {
                    Ok(wire::ExportedConsent {
                        purpose: r.purpose,
                        policy_version: r.policy_version,
                        status: wire_enum(&r.status)?,
                        recorded_at: rfc(r.recorded_at_ms),
                    })
                })
                .collect::<Result<_, ServiceError>>()?,
            sessions: e
                .sessions
                .into_iter()
                .map(|s| wire::DeviceSession {
                    session_id: s.session.to_string(),
                    device_id: s.device_id,
                    platform: s.platform,
                    authenticated_at: rfc(s.authenticated_at_s * 1000),
                    last_used_at: s.last_used_at_s.map(|t| rfc(t * 1000)),
                    expires_at: rfc(s.expires_at_s * 1000),
                    current: s.current,
                })
                .collect(),
            byok_keys: e.byok_keys.into_iter().map(byok_key_wire).collect(),
            folders: Some(exported_folders(e.folders)),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `DELETE /v1/me` (P12.11): step-up, then the deletion request; `202`.
async fn request_account_deletion(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<wire::AccountDeletion>), ApiError> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let d = state
            .service
            .request_account_deletion(&c, &key, Some(&rid.0))
            .await?;
        let rfc = service::streams::rfc3339_ms;
        Ok::<_, ServiceError>(wire::AccountDeletion {
            deletion_id: d.deletion.to_string(),
            state: wire_enum(d.state.as_str())?,
            requested_at: rfc(d.requested_at_ms),
            complete_by: rfc(d.complete_by_ms),
            sessions_revoked: i64::try_from(d.sessions_revoked).unwrap_or(i64::MAX),
        })
    };
    run.await
        .map(|d| (StatusCode::ACCEPTED, Json(d)))
        .map_err(|e| fail(&rid, e))
}

/// `GET /v1/entitlements` (P15.01): computed by the backend; nothing in the request can grant a plan.
async fn get_entitlements(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::Entitlements>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let (organization, e) = state.service.entitlements(&c).await?;
        let limit = |l: service::entitlements::Limit| match l {
            service::entitlements::Limit::Max(max) => wire::EntitlementLimit {
                unlimited: false,
                max: Some(i64::from(max)),
                soft_cap: None,
            },
            service::entitlements::Limit::Unlimited { soft_cap } => wire::EntitlementLimit {
                unlimited: true,
                max: None,
                soft_cap: soft_cap.map(i64::from),
            },
        };
        let status = match e.status {
            service::entitlements::RecordStatus::Grace => wire::EntitlementStatus::Grace,
            service::entitlements::RecordStatus::Active
            | service::entitlements::RecordStatus::Revoked => wire::EntitlementStatus::Active,
        };
        Ok::<_, ServiceError>(wire::Entitlements {
            organization_id: organization.to_string(),
            plan: e.plan,
            status,
            source: match e.source {
                service::entitlements::EntitlementSource::Subscription => {
                    wire::EntitlementSource::Subscription
                }
                service::entitlements::EntitlementSource::Default => {
                    wire::EntitlementSource::Default
                }
            },
            config_version: i64::from(e.config_version),
            provisional: e.provisional,
            classification: e.classification,
            mailboxes: limit(e.values.mailboxes),
            custom_smart_boxes: limit(e.values.custom_smart_boxes),
            byok_ai: e.values.byok_ai,
            managed_ai_credits: e.values.managed_ai_credits,
            api_tier: e.values.api_tier,
            ai_trial_days: e.values.ai_trial_days.map(i64::from),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// The caller's classification of a message as sync delivers it (P10.10).
fn classification(
    c: service::sync::Classification,
) -> Result<wire::MessageClassification, ServiceError> {
    Ok(wire::MessageClassification {
        decision: wire_enum(&c.decision)?,
        reasons: c.reasons,
        provenance: wire_enum(&c.provenance)?,
        score: c.score.map(f64::from),
        model_version: c.model_version,
        message_revision: c.message_revision,
        screener: Some(match c.screener {
            service::sync::ScreenerState::Allow => wire::MessageClassificationScreener::Allow,
            service::sync::ScreenerState::Deny => wire::MessageClassificationScreener::Deny,
            service::sync::ScreenerState::None => wire::MessageClassificationScreener::None,
        }),
        categories: c
            .categories
            .map(|list| list.iter().map(|l| wire_enum(l)).collect())
            .transpose()?,
        category_provenance: c
            .category_provenance
            .as_deref()
            .map(wire_enum)
            .transpose()?,
    })
}

fn folder_meta(f: service::sync::FolderMeta) -> Result<wire::FolderMeta, ServiceError> {
    Ok(wire::FolderMeta {
        folder_id: f.folder.to_string(),
        name: f.name,
        path: f.path,
        role: f.role.as_deref().map(wire_enum).transpose()?,
        revision: f.revision,
    })
}

fn message_meta(m: service::sync::MessageMeta) -> Result<wire::MessageMeta, ServiceError> {
    Ok(wire::MessageMeta {
        message_id: m.message.to_string(),
        thread_id: m.thread.to_string(),
        received_at: m.received_at,
        flags: wire::MessageFlags {
            seen: m.flags.seen,
            flagged: m.flags.flagged,
            answered: m.flags.answered,
            draft: m.flags.draft,
        },
        size: m.size,
        revision: m.revision,
        folder_ids: m.folders.iter().map(ToString::to_string).collect(),
        classification: m.classification.map(classification).transpose()?,
        placement: m.placement.map(placement),
    })
}

/// `GET /v1/accounts/{account_id}/folders` (P14.18).
async fn list_folders(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
) -> Reply<Json<wire::FolderList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let account: MailboxAccountId = path_id(&account)?;
        let folders = state.service.list_folders(&c, account).await?;
        Ok::<_, ServiceError>(wire::FolderList {
            folders: folders
                .into_iter()
                .map(folder_meta)
                .collect::<Result<_, ServiceError>>()?,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct MessagesQuery {
    account_id: Option<String>,
    folder_id: Option<String>,
    page_token: Option<String>,
    limit: Option<String>,
}

/// `GET /v1/messages` (P14.18).
async fn list_messages(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    query: Result<Query<MessagesQuery>, QueryRejection>,
) -> Reply<Json<wire::MessageList>> {
    let run = async {
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let c = caller(&state, &headers, None, None).await?;
        let account: MailboxAccountId = q
            .account_id
            .as_deref()
            .ok_or(ServiceError::BadRequest("account_id is required"))?
            .parse()
            .map_err(|_| ServiceError::BadRequest("malformed account_id"))?;
        let folder = q
            .folder_id
            .as_deref()
            .map(|f| {
                f.parse()
                    .map_err(|_| ServiceError::BadRequest("malformed folder_id"))
            })
            .transpose()?;
        let limit = query_limit(q.limit.as_deref())?;
        let page = state
            .service
            .list_messages(&c, account, folder, q.page_token.as_deref(), limit)
            .await?;
        Ok::<_, ServiceError>(wire::MessageList {
            account_id: account.to_string(),
            messages: page
                .messages
                .into_iter()
                .map(message_meta)
                .collect::<Result<_, ServiceError>>()?,
            next_page_token: page.next_page_token,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct ThreadQuery {
    page_token: Option<String>,
    limit: Option<String>,
}

/// `GET /v1/threads/{thread_id}` (P14.18).
async fn get_thread(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(thread): Path<String>,
    query: Result<Query<ThreadQuery>, QueryRejection>,
) -> Reply<Json<wire::ThreadPage>> {
    let run = async {
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let c = caller(&state, &headers, None, None).await?;
        let thread = path_id(&thread)?;
        let limit = query_limit(q.limit.as_deref())?;
        let t = state
            .service
            .get_thread(&c, thread, q.page_token.as_deref(), limit)
            .await?;
        Ok::<_, ServiceError>(wire::ThreadPage {
            thread_id: t.thread.to_string(),
            account_id: t.account.to_string(),
            last_activity_at: t.last_activity_at,
            confidence: wire_enum(&t.confidence)?,
            status: wire_enum(&t.status)?,
            revision: t.revision,
            messages: t
                .messages
                .into_iter()
                .map(message_meta)
                .collect::<Result<_, ServiceError>>()?,
            next_page_token: t.next_page_token,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct EventsQuery {
    cursor: Option<String>,
    limit: Option<String>,
}

/// `GET /v1/events` (P14.18).
async fn list_events(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    query: Result<Query<EventsQuery>, QueryRejection>,
) -> Reply<Json<wire::EventPage>> {
    let run = async {
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let c = caller(&state, &headers, None, None).await?;
        let limit = query_limit(q.limit.as_deref())?;
        let page = state
            .service
            .list_events(&c, q.cursor.as_deref(), limit)
            .await?;
        Ok::<_, ServiceError>(wire::EventPage {
            events: page
                .events
                .into_iter()
                .map(|e| wire::Event {
                    id: e.id.to_string(),
                    r#type: e.event_type,
                    schema_version: i64::from(e.schema_version),
                    occurred_at: e.occurred_at,
                    account_id: e.account.map(|a| a.to_string()),
                    sequence: e.sequence,
                    data: e.data,
                })
                .collect(),
            next_cursor: page.next_cursor,
            has_more: page.has_more,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct SnapshotQuery {
    page_token: Option<String>,
    limit: Option<String>,
}

async fn snapshot(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
    query: Result<Query<SnapshotQuery>, QueryRejection>,
) -> Reply<Json<wire::Snapshot>> {
    let run = async {
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let c = caller(&state, &headers, None, None).await?;
        let account: MailboxAccountId = path_id(&account)?;
        let limit = query_limit(q.limit.as_deref())?;
        let s = state
            .service
            .snapshot(&c, account, q.page_token.as_deref(), limit)
            .await?;
        Ok::<_, ServiceError>(wire::Snapshot {
            account: account_summary(s.account)?,
            folders: s
                .folders
                .into_iter()
                .map(folder_meta)
                .collect::<Result<_, ServiceError>>()?,
            messages: s
                .messages
                .into_iter()
                .map(message_meta)
                .collect::<Result<_, ServiceError>>()?,
            cursor: s.cursor,
            next_page_token: s.next_page_token,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct ChangesQuery {
    cursor: Option<String>,
    limit: Option<String>,
}

async fn changes(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
    query: Result<Query<ChangesQuery>, QueryRejection>,
) -> Reply<Json<wire::ChangePage>> {
    let run = async {
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let c = caller(&state, &headers, None, None).await?;
        let account: MailboxAccountId = path_id(&account)?;
        let cursor = q
            .cursor
            .filter(|c| !c.is_empty())
            .ok_or(ServiceError::BadRequest("cursor is required"))?;
        let limit = query_limit(q.limit.as_deref())?;
        let page = state.service.changes(&c, account, &cursor, limit).await?;
        Ok::<_, ServiceError>(wire::ChangePage {
            changes: page
                .changes
                .into_iter()
                .map(|ch| {
                    Ok(wire::Change {
                        seq: ch.seq,
                        event_id: ch.event_id.to_string(),
                        entity_id: ch.entity_id.to_string(),
                        entity_revision: ch.entity_revision,
                        fields: ch
                            .fields
                            .into_iter()
                            .map(|f| wire::ChangeField {
                                key: f.key,
                                r#type: match f.value_type {
                                    service::sync::ValueType::Id => wire::ChangeValueType::Id,
                                    service::sync::ValueType::Count => wire::ChangeValueType::Count,
                                    service::sync::ValueType::Flag => wire::ChangeValueType::Flag,
                                    service::sync::ValueType::Code => wire::ChangeValueType::Code,
                                },
                                value: f.value,
                            })
                            .collect(),
                        classification: ch.classification.map(classification).transpose()?,
                        placements: (ch.kind == service::folder_operations::PLACEMENTS_UPDATED)
                            .then(|| ch.placements.into_iter().map(folder_placement).collect()),
                        kind: ch.kind,
                    })
                })
                .collect::<Result<_, ServiceError>>()?,
            next_cursor: page.next_cursor,
            has_more: page.has_more,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn operation(op: service::actions::Operation, rid: &RequestId) -> wire::Operation {
    wire::Operation {
        operation_id: op.id.to_string(),
        status: match op.status {
            service::actions::OperationStatus::Accepted => wire::OperationStatus::Accepted,
            service::actions::OperationStatus::Reconciled => wire::OperationStatus::Reconciled,
            service::actions::OperationStatus::Failed => wire::OperationStatus::Failed,
            service::actions::OperationStatus::UnknownOutcome => {
                wire::OperationStatus::UnknownOutcome
            }
        },
        provider_confirmed: op.provider_confirmed,
        revision: op.revision,
        request_id: rid.0.clone(),
        send_state: op.send.as_ref().map(|s| send_state(s.state)),
        send_at: op
            .send
            .as_ref()
            .and_then(|s| s.send_at_ms)
            .map(service::streams::rfc3339_ms),
        result_code: op.send.and_then(|s| s.result_code),
    }
}

fn send_state(state: domain::command::SendState) -> wire::SendState {
    use domain::command::SendState as S;
    match state {
        S::LocalDraft => wire::SendState::LocalDraft,
        S::ProviderDraft => wire::SendState::ProviderDraft,
        S::Scheduled => wire::SendState::Scheduled,
        S::PendingUndo => wire::SendState::PendingUndo,
        S::Submitting => wire::SendState::Submitting,
        S::Accepted => wire::SendState::Accepted,
        S::SentReconciled => wire::SendState::SentReconciled,
        S::RetryWait => wire::SendState::RetryWait,
        S::Permanent => wire::SendState::Permanent,
        S::UnknownOutcome => wire::SendState::UnknownOutcome,
        S::Cancelled => wire::SendState::Cancelled,
    }
}

/// The optional `original_message_id` of a draft request (P12.18).
fn original_message(id: Option<&str>) -> Result<Option<MessageId>, ServiceError> {
    id.map(|m| {
        m.parse()
            .map_err(|_| ServiceError::BadRequest("original_message_id must be an ID"))
    })
    .transpose()
}

/// The kept attachment parts of a draft request (P12.19).
fn attachment_refs(
    refs: Option<Vec<wire::DraftAttachmentRef>>,
) -> Result<Option<Vec<AttachmentRef>>, ServiceError> {
    refs.map(|list| {
        list.into_iter()
            .map(|r| {
                let source = match r.source {
                    wire::DraftAttachmentRefSource::Draft => AttachmentSource::Draft,
                    wire::DraftAttachmentRefSource::Original => AttachmentSource::Original,
                };
                AttachmentRef::new(source, &r.part_id).ok_or(ServiceError::BadRequest(
                    "part_id must be a section number such as 2 or 2.1",
                ))
            })
            .collect()
    })
    .transpose()
}

/// Percent-decodes an `X-Attachment-Name` (UTF-8, RFC 3986).
fn percent_decode(raw: &str) -> Option<String> {
    let b = raw.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = raw.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The service's draft content from the wire form: `inline_parts` decoded and checked (P12.20); inline parts without
/// `body_html` are 400.
fn draft_content(c: wire::DraftContent) -> Result<DraftContent, ServiceError> {
    let inline = c
        .inline_parts
        .unwrap_or_default()
        .iter()
        .map(|p| InlinePart::from_base64(&p.content_id, &p.content_type, &p.data))
        .collect::<Result<Vec<_>, _>>()?;
    let rich = match c.body_html {
        Some(html) => Some(RichBody { html, inline }),
        None if inline.is_empty() => None,
        None => return Err(ServiceError::BadRequest("inline_parts need body_html")),
    };
    Ok(DraftContent {
        to: c.to,
        cc: c.cc,
        bcc: c.bcc.unwrap_or_default(),
        subject: c.subject,
        body_text: c.body_text,
        rich,
        from: c.from,
    })
}

fn draft(d: DraftView) -> wire::Draft {
    wire::Draft {
        draft_id: d.id.to_string(),
        account_id: d.account.to_string(),
        revision: d.revision,
        held: d.held,
        attachments: d.attachments.map(|list| {
            list.into_iter()
                .map(|a| wire::DraftAttachment {
                    part_id: a.part_id,
                    filename: a.filename,
                    content_type: a.content_type,
                    size: i64::try_from(a.size).unwrap_or(i64::MAX),
                })
                .collect()
        }),
    }
}

async fn create_draft(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::CreateDraftRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<wire::Draft>), ApiError> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let account: MailboxAccountId = body
            .account_id
            .parse()
            .map_err(|_| ServiceError::BadRequest("account_id must be an ID"))?;
        let id: DraftId = body
            .draft_id
            .parse()
            .map_err(|_| ServiceError::BadRequest("draft_id must be an ID"))?;
        let refs = attachment_refs(body.attachments)?.unwrap_or_default();
        state
            .service
            .create_draft(
                &c,
                &key,
                account,
                id,
                &draft_content(body.content)?,
                original_message(body.original_message_id.as_deref())?,
                &refs,
            )
            .await
    };
    run.await
        .map(|d| (StatusCode::CREATED, Json(draft(d))))
        .map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct DraftQuery {
    save_key: Option<String>,
}

async fn get_draft(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
    query: Result<Query<DraftQuery>, QueryRejection>,
) -> Reply<Json<wire::Draft>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let id: DraftId = path_id(&id)?;
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        state.service.get_draft(&c, id, q.save_key.as_deref()).await
    };
    run.await.map(|d| Json(draft(d))).map_err(|e| fail(&rid, e))
}

async fn update_draft(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<wire::UpdateDraftRequest>, JsonRejection>,
) -> Reply<Json<wire::Draft>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id: DraftId = path_id(&id)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let refs = attachment_refs(body.attachments)?;
        state
            .service
            .update_draft(
                &c,
                &key,
                id,
                body.base_revision,
                &draft_content(body.content)?,
                original_message(body.original_message_id.as_deref())?,
                refs.as_deref(),
            )
            .await
    };
    run.await.map(|d| Json(draft(d))).map_err(|e| fail(&rid, e))
}

/// `DELETE /v1/drafts/{draft_id}` (P21.05).
async fn delete_draft(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::DraftDeleted>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id: DraftId = path_id(&id)?;
        state.service.delete_draft(&c, &key, id).await?;
        Ok::<_, ServiceError>(wire::DraftDeleted {
            draft_id: id.to_string(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct UploadQuery {
    base_revision: i64,
}

/// `POST /v1/drafts/{draft_id}/attachments` (P12.19): the body is the file, read up to [`MAX_UPLOAD_BODY`] into
/// memory only, handed to the service and dropped.
async fn add_draft_attachment(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
    query: Result<Query<UploadQuery>, QueryRejection>,
    body: axum::body::Body,
) -> Reply<Json<wire::Draft>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id: DraftId = path_id(&id)?;
        let Query(q) =
            query.map_err(|_| ServiceError::BadRequest("base_revision must be an integer"))?;
        let filename = headers
            .get(wire::headers::ATTACHMENT_NAME)
            .and_then(|v| v.to_str().ok())
            .and_then(percent_decode)
            .filter(|n| !n.trim().is_empty())
            .ok_or(ServiceError::BadRequest(
                "X-Attachment-Name must be a percent-encoded UTF-8 file name",
            ))?;
        let content_type = headers
            .get(wire::headers::ATTACHMENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let bytes = axum::body::to_bytes(body, MAX_UPLOAD_BODY)
            .await
            .map_err(|_| ServiceError::TooLarge)?;
        state
            .service
            .add_draft_attachment(
                &c,
                &key,
                id,
                q.base_revision,
                NewAttachment {
                    filename,
                    content_type,
                    bytes: bytes.to_vec(),
                },
            )
            .await
    };
    run.await.map(|d| Json(draft(d))).map_err(|e| fail(&rid, e))
}

async fn send_draft(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<wire::SendDraftRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<wire::Operation>), ApiError> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id: DraftId = path_id(&id)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let send_at = body
            .send_at
            .map(|t| {
                parse_rfc3339_ms(&t).ok_or(ServiceError::BadRequest(
                    "send_at must be an RFC 3339 date-time",
                ))
            })
            .transpose()?;
        let approval = body
            .approval_id
            .as_deref()
            .map(|a| {
                a.parse()
                    .map_err(|_| ServiceError::BadRequest("approval_id must be an ID"))
            })
            .transpose()?;
        state
            .service
            .send_draft(
                &c,
                &key,
                id,
                body.draft_revision,
                send_at,
                body.undo_window_seconds,
                approval,
            )
            .await
    };
    run.await
        .map(|op| (StatusCode::ACCEPTED, Json(operation(op, &rid))))
        .map_err(|e| fail(&rid, e))
}

async fn cancel_operation(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::Operation>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id: OperationId = path_id(&id)?;
        state.service.cancel_send(&c, &key, id).await
    };
    run.await
        .map(|op| Json(operation(op, &rid)))
        .map_err(|e| fail(&rid, e))
}

fn action_request(body: wire::MailActionRequest) -> Result<ActionRequest, ServiceError> {
    let bad = |what| ServiceError::BadRequest(what);
    Ok(ActionRequest {
        account: body
            .account_id
            .parse()
            .map_err(|_| bad("account_id must be an ID"))?,
        kind: match body.action {
            wire::MailActionKind::SetRead => ActionKind::SetRead,
            wire::MailActionKind::SetFlagged => ActionKind::SetFlagged,
            wire::MailActionKind::Archive => ActionKind::Archive,
            wire::MailActionKind::Move => ActionKind::Move,
            wire::MailActionKind::Trash => ActionKind::Trash,
        },
        messages: body
            .message_ids
            .iter()
            .map(|m| m.parse::<MessageId>())
            .collect::<Result<_, _>>()
            .map_err(|_| bad("message_ids must be IDs"))?,
        value: body.value,
        target_folder: body
            .target_folder_id
            .map(|f| f.parse::<FolderId>())
            .transpose()
            .map_err(|_| bad("target_folder_id must be an ID"))?,
        also_folders: body
            .also_folder_ids
            .unwrap_or_default()
            .iter()
            .map(|f| f.parse::<FolderId>())
            .collect::<Result<_, _>>()
            .map_err(|_| bad("also_folder_ids must be IDs"))?,
        from_folder: body
            .from_folder_id
            .map(|f| f.parse::<FolderId>())
            .transpose()
            .map_err(|_| bad("from_folder_id must be an ID"))?,
    })
}

async fn create_action(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::MailActionRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<wire::Operation>), ApiError> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let req = action_request(body)?;
        state.service.submit_action(&c, &key, &req).await
    };
    run.await
        .map(|op| (StatusCode::ACCEPTED, Json(operation(op, &rid))))
        .map_err(|e| fail(&rid, e))
}

fn search_request(body: wire::SearchRequest) -> Result<SearchRequest, ServiceError> {
    let bad = ServiceError::BadRequest;
    Ok(SearchRequest {
        accounts: body
            .account_ids
            .iter()
            .map(|a| a.parse::<MailboxAccountId>())
            .collect::<Result<_, _>>()
            .map_err(|_| bad("account_ids must be IDs"))?,
        folder: body
            .folder_id
            .map(|f| f.parse::<FolderId>())
            .transpose()
            .map_err(|_| bad("folder_id must be an ID"))?,
        text: body.text,
        from: body.from,
        to: body.to,
        subject: body.subject,
        after: body.after,
        before: body.before,
        has_attachment: body.has_attachment == Some(true),
        unread: body.unread == Some(true),
        exclude_junk_trash: body.exclude_junk_trash == Some(true),
        limit: body
            .limit
            .map(|l| u32::try_from(l).map_err(|_| bad("limit must be 1 to 500")))
            .transpose()?,
    })
}

async fn search_mail(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::SearchRequest>, JsonRejection>,
) -> Result<Json<wire::SearchResult>, ApiError> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let req = search_request(body)?;
        state.service.search(&c, &req).await
    };
    run.await
        .map(|r| {
            Json(wire::SearchResult {
                hits: r
                    .hits
                    .into_iter()
                    .map(|h| wire::SearchHit {
                        account_id: h.account.to_string(),
                        message_id: h.message.to_string(),
                        thread_id: h.thread.to_string(),
                        received_at: h.received_at,
                        sender: h.sender,
                        subject: h.subject,
                        seen: h.seen,
                    })
                    .collect(),
                complete: r.complete,
            })
        })
        .map_err(|e| fail(&rid, e))
}

fn context_participants(list: Vec<service::context::Participant>) -> Vec<wire::ContextParticipant> {
    list.into_iter()
        .map(|p| wire::ContextParticipant {
            name: p.name.unwrap_or_default(),
            address: p.address.unwrap_or_default(),
        })
        .collect()
}

fn context_wire(c: service::context::MessageContext) -> Result<wire::MessageContext, ServiceError> {
    let count = |n: usize| i64::try_from(n).unwrap_or(i64::MAX);
    Ok(wire::MessageContext {
        message_id: c.message_id,
        representation: wire_enum(c.representation.as_str())?,
        content: c.content,
        metadata: c.metadata.map(|m| wire::ContextMetadata {
            message_id: m.facts.message_id,
            thread_id: m.facts.thread_id,
            account_id: m.facts.account_id,
            received_at: m.facts.received_at,
            subject: m.subject,
            sent_at: m
                .date
                .and_then(|s| s.checked_mul(1000))
                .map(service::streams::rfc3339_ms),
            from: context_participants(m.from),
            to: context_participants(m.to),
            cc: context_participants(m.cc),
            reply_to: context_participants(m.reply_to),
            flags: wire::ContextFlags {
                seen: m.facts.flags.seen,
                flagged: m.facts.flags.flagged,
                answered: m.facts.flags.answered,
                draft: m.facts.flags.draft,
            },
            classification: m.facts.classification,
            has_attachment: m.has_attachment,
        }),
        sources: c
            .sources
            .into_iter()
            .map(|s| wire::ContextSource {
                message_id: s.message_id,
                part_id: s.part_id,
                span: vec![count(s.span.0), count(s.span.1)],
            })
            .collect(),
        omissions: c
            .omissions
            .into_iter()
            .map(|o| {
                Ok(wire::ContextOmission {
                    r#type: wire_enum(o.kind)?,
                    chars: count(o.chars),
                })
            })
            .collect::<Result<_, ServiceError>>()?,
        truncated: c.truncated,
        available_representations: c
            .available_representations
            .into_iter()
            .map(|r| wire_enum(r.as_str()))
            .collect::<Result<_, _>>()?,
        token_estimate: wire::TokenEstimate {
            tokenizer: c.token_estimate.tokenizer.to_owned(),
            value: i64::try_from(c.token_estimate.value).unwrap_or(i64::MAX),
            estimated: c.token_estimate.estimated,
        },
        language: c.language,
    })
}

async fn get_message_context(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::ContextRequest>, JsonRejection>,
) -> Result<Json<wire::MessageContext>, ApiError> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let bad = ServiceError::BadRequest;
        let account: MailboxAccountId = body
            .account_id
            .parse()
            .map_err(|_| bad("account_id must be an ID"))?;
        let message: MessageId = body
            .message_id
            .parse()
            .map_err(|_| bad("message_id must be an ID"))?;
        let representation = serde_json::to_value(body.representation)
            .ok()
            .and_then(|v| v.as_str().and_then(Representation::parse))
            .ok_or(bad("unknown representation"))?;
        let limit = |v: Option<i64>, what: &'static str| {
            v.map(|n| u32::try_from(n).map_err(|_| bad(what)))
                .transpose()
        };
        let request = ContextRequest {
            representation,
            max_tokens: limit(body.max_tokens, "max_tokens is out of range")?,
            max_raw_bytes: limit(body.max_raw_bytes, "max_raw_bytes is out of range")?,
        };
        let built = state
            .service
            .message_context(&c, account, message, &request)
            .await?;
        context_wire(built)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn backfill_wire(v: BackfillView) -> Result<wire::Backfill, ServiceError> {
    let count = |n: u64| i64::try_from(n).unwrap_or(i64::MAX);
    Ok(wire::Backfill {
        account_id: v.account.to_string(),
        status: wire_enum(v.status.as_str())?,
        recent_since: v
            .plan
            .map(|p| service::streams::rfc3339_ms(p.recent_since_ms)),
        history_since: v
            .plan
            .and_then(|p| p.history_since_ms)
            .map(service::streams::rfc3339_ms),
        full_archive: v.plan.map(|p| p.full_archive),
        stage: v.stage.map(wire_enum).transpose()?,
        stage_done: count(v.stage_done),
        stage_total: count(v.stage_total),
        stages_done: count(v.stages_done),
        stages_total: count(v.stages_total),
        fetched: count(v.fetched),
        skipped: count(v.skipped),
    })
}

async fn get_backfill(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
) -> Reply<Json<wire::Backfill>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let account: MailboxAccountId = path_id(&account)?;
        backfill_wire(state.service.backfill(&c, account).await?)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn set_backfill_plan(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
    body: Result<Json<wire::BackfillPlanRequest>, JsonRejection>,
) -> Reply<Json<wire::Backfill>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let account: MailboxAccountId = path_id(&account)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let bad = || {
            ServiceError::BadRequest("recent_since and history_since must be RFC 3339 date-times")
        };
        let choice = BackfillChoice {
            recent_since_ms: parse_rfc3339_ms(&body.recent_since).ok_or_else(bad)?,
            history_since_ms: body
                .history_since
                .as_deref()
                .map(|h| parse_rfc3339_ms(h).ok_or_else(bad))
                .transpose()?,
            full_archive: body.full_archive,
        };
        backfill_wire(
            state
                .service
                .set_backfill_plan(&c, account, &key, &choice)
                .await?,
        )
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn control_backfill(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
    body: Result<Json<wire::BackfillControlRequest>, JsonRejection>,
) -> Reply<Json<wire::Backfill>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let account: MailboxAccountId = path_id(&account)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let desired = match body.status {
            wire::BackfillControlRequestStatus::Running => BackfillControl::Running,
            wire::BackfillControlRequestStatus::Paused => BackfillControl::Paused,
            wire::BackfillControlRequestStatus::Cancelled => BackfillControl::Cancelled,
        };
        backfill_wire(
            state
                .service
                .control_backfill(&c, account, &key, desired)
                .await?,
        )
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn idempotency_key(headers: &HeaderMap) -> Result<String, ServiceError> {
    headers
        .get(wire::headers::IDEMPOTENCY_KEY)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
        .ok_or(ServiceError::BadRequest("Idempotency-Key is required"))
}

fn account_summary(a: service::sync::AccountSummary) -> Result<wire::AccountSummary, ServiceError> {
    Ok(wire::AccountSummary {
        account_id: a.account.to_string(),
        kind: wire_enum(&a.kind)?,
        protocol: wire_enum(&a.protocol)?,
        provider_preset: a.provider_preset,
        connection_state: wire_enum(&a.connection_state)?,
        revision: a.revision,
        message_limit_bytes: a.message_limit_bytes,
    })
}

/// The wire servers of a connect (P8.25); the service checks policy and fit with the protocol.
fn account_servers(s: wire::AccountServers) -> Result<ManualSettings, ServiceError> {
    let port = |p: i64| {
        u16::try_from(p)
            .ok()
            .filter(|p| *p != 0)
            .ok_or(ServiceError::BadRequest("servers: port must be 1-65535"))
    };
    let security = |t: wire::TlsMode| match t {
        wire::TlsMode::ImplicitTls => Security::ImplicitTls,
        wire::TlsMode::Starttls => Security::StartTls,
    };
    let imap = s
        .imap
        .map(|m| {
            Ok::<_, ServiceError>(ImapServer {
                host: m.host,
                port: port(m.port)?,
                security: security(m.security),
            })
        })
        .transpose()?;
    let smtp = s
        .smtp
        .map(|m| {
            Ok::<_, ServiceError>(SmtpServer {
                host: m.host,
                port: port(m.port)?,
                security: security(m.security),
            })
        })
        .transpose()?;
    let jmap = match s.jmap {
        None => None,
        Some(j) => Some(match (j.session_url, j.host, j.port) {
            (Some(url), None, None) => JmapServer::SessionUrl(url),
            (None, Some(host), p) => JmapServer::WellKnown {
                host,
                port: p.map(port).transpose()?,
            },
            _ => {
                return Err(ServiceError::BadRequest(
                    "servers.jmap takes either session_url or host",
                ));
            }
        }),
    };
    Ok(ManualSettings { imap, smtp, jmap })
}

/// `GET /v1/accounts` (P8 review r1): the request organization's accounts the caller can read.
async fn list_accounts(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::AccountList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let accounts = state
            .service
            .list_accounts(&c)
            .await?
            .into_iter()
            .map(account_summary)
            .collect::<Result<Vec<_>, _>>()?;
        Ok::<_, ServiceError>(wire::AccountList { accounts })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn credential_method(m: wire::CredentialMethod) -> CredentialMethod {
    match m {
        wire::CredentialMethod::Password => CredentialMethod::Password,
        wire::CredentialMethod::AppPassword => CredentialMethod::AppPassword,
        wire::CredentialMethod::Oauth2 => CredentialMethod::OAuth2,
    }
}

async fn connect_account(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::ConnectAccountRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<wire::ConnectedAccount>), ApiError> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let req = ConnectRequest {
            provider_preset: body.provider_preset,
            protocol: body.protocol.as_str().to_owned(),
            kind: body.kind.map(|k| k.as_str().to_owned()),
            email: body.email,
            method: credential_method(body.auth_method),
            // Moved, not copied: the only copy of the credential is the zeroizing buffer.
            secret: body.secret.map(|s| SecretBytes::new(s.into_bytes())),
            servers: body.servers.map(account_servers).transpose()?,
        };
        let connected = state
            .service
            .connect_account(&c, &key, &req, Some(&rid.0))
            .await?;
        Ok::<_, ServiceError>(wire::ConnectedAccount {
            account: account_summary(connected.account)?,
            next: match connected.next {
                ConnectNext::None => wire::ConnectNextStep::None,
                ConnectNext::OAuthAuthorization => wire::ConnectNextStep::OauthAuthorization,
            },
        })
    };
    run.await
        .map(|c| (StatusCode::CREATED, Json(c)))
        .map_err(|e| fail(&rid, e))
}

/// The wire form of a server pair the service found or was given (P12.12).
fn wire_servers(s: &ManualSettings) -> wire::AccountServers {
    let security = |t: Security| match t {
        Security::ImplicitTls => wire::TlsMode::ImplicitTls,
        Security::StartTls => wire::TlsMode::Starttls,
    };
    wire::AccountServers {
        imap: s.imap.as_ref().map(|m| wire::MailServer {
            host: m.host.clone(),
            port: i64::from(m.port),
            security: security(m.security),
        }),
        smtp: s.smtp.as_ref().map(|m| wire::MailServer {
            host: m.host.clone(),
            port: i64::from(m.port),
            security: security(m.security),
        }),
        jmap: s.jmap.as_ref().map(|j| match j {
            JmapServer::SessionUrl(url) => wire::JmapServerSetting {
                session_url: Some(url.clone()),
                host: None,
                port: None,
            },
            JmapServer::WellKnown { host, port } => wire::JmapServerSetting {
                session_url: None,
                host: Some(host.clone()),
                port: port.map(i64::from),
            },
        }),
    }
}

/// `POST /v1/accounts/discovery` (P12.12): the proposed settings of an address for the "Other" preset.
async fn discover_account_settings(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::DiscoverAccountRequest>, JsonRejection>,
) -> Reply<Json<wire::AccountDiscovery>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let found = state
            .service
            .discover_account_settings(&c, &key, &body.email)
            .await?;
        let source = |s: DiscoverySource| match s {
            DiscoverySource::KnownDomain => wire::DiscoverySource::KnownDomain,
            DiscoverySource::MxRecord => wire::DiscoverySource::MxRecord,
            DiscoverySource::Srv => wire::DiscoverySource::Srv,
            DiscoverySource::WellKnown => wire::DiscoverySource::WellKnown,
            DiscoverySource::Guess => wire::DiscoverySource::Guess,
        };
        Ok::<_, ServiceError>(match found {
            Discovered::Preset { id, source: s } => wire::AccountDiscovery {
                result: wire::DiscoveryResult::Preset,
                provider_preset: Some(id.key().to_owned()),
                source: source(s),
                confirm: false,
                servers: None,
            },
            Discovered::Jmap {
                server,
                source: s,
                confirm,
            } => wire::AccountDiscovery {
                result: wire::DiscoveryResult::Jmap,
                provider_preset: Some("other".to_owned()),
                source: source(s),
                confirm,
                servers: Some(wire_servers(&ManualSettings {
                    imap: None,
                    smtp: None,
                    jmap: Some(server),
                })),
            },
            Discovered::Imap {
                imap,
                smtp,
                source: s,
                confirm,
            } => wire::AccountDiscovery {
                result: wire::DiscoveryResult::Imap,
                provider_preset: Some("other".to_owned()),
                source: source(s),
                confirm,
                servers: Some(wire_servers(&ManualSettings {
                    imap: Some(imap),
                    smtp,
                    jmap: None,
                })),
            },
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `PUT /v1/accounts/{account_id}/credential` (P20.13).
async fn renew_account_credential(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
    body: Result<Json<wire::RenewAccountCredentialRequest>, JsonRejection>,
) -> Reply<Json<wire::AccountCredentialStored>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let account: MailboxAccountId = path_id(&account)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        // Moved, not copied: the only copy of the credential is the zeroizing buffer.
        let secret = SecretBytes::new(body.secret.into_bytes());
        state
            .service
            .renew_credential(
                &c,
                &key,
                account,
                credential_method(body.auth_method),
                &secret,
                Some(&rid.0),
            )
            .await?;
        Ok::<_, ServiceError>(wire::AccountCredentialStored {
            account_id: account.to_string(),
            connection_state: wire::ConnectionState::Pending,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn disconnect_account(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
) -> Reply<Json<wire::AccountDisconnected>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let account: MailboxAccountId = path_id(&account)?;
        let d = state
            .service
            .disconnect_account(&c, &key, account, Some(&rid.0))
            .await?;
        Ok::<_, ServiceError>(wire::AccountDisconnected {
            account_id: d.account.to_string(),
            credential_deleted: d.credential_deleted,
            jobs_cancelled: d.jobs_cancelled,
            agent_grants_changed: d.agent_grants_changed,
            webhook_endpoints_changed: d.webhook_endpoints_changed,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn sender_address_wire(v: service::aliases::SenderAddressView) -> wire::SenderAddress {
    use service::aliases::{SenderSource, SenderStatus};
    wire::SenderAddress {
        usable: v.usable(),
        alias_id: v.alias.map(|a| a.to_string()),
        address: v.address,
        name: v.name,
        source: match v.source {
            SenderSource::Account => wire::SenderAddressSource::Account,
            SenderSource::Provider => wire::SenderAddressSource::Provider,
            SenderSource::Declared => wire::SenderAddressSource::Declared,
        },
        status: match v.status {
            SenderStatus::Verified => wire::SenderAddressStatus::Verified,
            SenderStatus::Unverified => wire::SenderAddressStatus::Unverified,
            SenderStatus::Failed => wire::SenderAddressStatus::Failed,
        },
        verified_at: v.verified_at_ms.map(service::streams::rfc3339_ms),
    }
}

/// `GET /v1/accounts/{account_id}/sender-addresses` (P12.21).
async fn list_sender_addresses(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
) -> Reply<Json<wire::SenderAddressList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let account: MailboxAccountId = path_id(&account)?;
        let (list, declarable) = state.service.list_sender_addresses(&c, account).await?;
        Ok::<_, ServiceError>(wire::SenderAddressList {
            declarable,
            addresses: list.into_iter().map(sender_address_wire).collect(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `PUT /v1/accounts/{account_id}/sender-name` (P21.07).
async fn set_sender_name(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
    body: Result<Json<wire::SetSenderNameRequest>, JsonRejection>,
) -> Reply<Json<wire::SenderAddress>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let account: MailboxAccountId = path_id(&account)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let v = state
            .service
            .set_sender_name(&c, &key, account, &body.name, Some(&rid.0))
            .await?;
        Ok::<_, ServiceError>(sender_address_wire(v))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/accounts/{account_id}/sender-addresses` (P12.21).
async fn add_sender_alias(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
    body: Result<Json<wire::AddSenderAliasRequest>, JsonRejection>,
) -> Reply<(StatusCode, Json<wire::SenderAddress>)> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let account: MailboxAccountId = path_id(&account)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        state
            .service
            .add_sender_alias(&c, &key, account, &body.address, Some(&rid.0))
            .await
    };
    run.await
        .map(|v| (StatusCode::CREATED, Json(sender_address_wire(v))))
        .map_err(|e| fail(&rid, e))
}

/// `DELETE /v1/accounts/{account_id}/sender-addresses/{alias_id}` (P12.21).
async fn remove_sender_alias(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((account, alias)): Path<(String, String)>,
) -> Reply<Json<wire::SenderAliasRemoved>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let account: MailboxAccountId = path_id(&account)?;
        let alias: domain::id::Uuid = path_id(&alias)?;
        state
            .service
            .remove_sender_alias(&c, &key, account, alias, Some(&rid.0))
            .await?;
        Ok::<_, ServiceError>(wire::SenderAliasRemoved {
            alias_id: alias.to_string(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/accounts/{account_id}/sender-addresses/{alias_id}/verify` (P12.21).
async fn verify_sender_alias(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((account, alias)): Path<(String, String)>,
) -> Reply<Json<wire::SenderAddress>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let account: MailboxAccountId = path_id(&account)?;
        let alias: domain::id::Uuid = path_id(&alias)?;
        let v = state
            .service
            .verify_sender_alias(&c, &key, account, alias, Some(&rid.0))
            .await?;
        Ok::<_, ServiceError>(sender_address_wire(v))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn get_operation(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::Operation>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let id: OperationId = path_id(&id)?;
        state.service.operation(&c, id).await
    };
    run.await
        .map(|op| Json(operation(op, &rid)))
        .map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct AuthorizeQuery {
    response_type: Option<String>,
    redirect_uri: Option<String>,
    code_challenge: Option<String>,
    code_challenge_method: Option<String>,
    state: Option<String>,
    device_id: Option<String>,
    platform: Option<String>,
    bootstrap_code: Option<String>,
    prompt: Option<String>,
}

/// A `302 Found` to `location`.
fn redirect(location: &str) -> Result<Response, ServiceError> {
    let v = HeaderValue::from_str(location).map_err(|_| ServiceError::Internal("redirect"))?;
    let mut res = StatusCode::FOUND.into_response();
    res.headers_mut().insert(axum::http::header::LOCATION, v);
    Ok(res)
}

async fn authorize(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    query: Result<Query<AuthorizeQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let run = || {
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let url = state.service.begin_sign_in(&AuthorizeRequest {
            response_type: q.response_type.unwrap_or_default(),
            redirect_uri: q.redirect_uri.unwrap_or_default(),
            code_challenge: q.code_challenge.unwrap_or_default(),
            code_challenge_method: q.code_challenge_method.unwrap_or_default(),
            state: q.state.unwrap_or_default(),
            device_id: q.device_id.unwrap_or_default(),
            platform: q.platform.unwrap_or_default(),
            bootstrap_code: q.bootstrap_code.map(service::signin::BootstrapCode::new),
            prompt: q.prompt,
        })?;
        redirect(&url)
    };
    run().map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct CallbackQuery {
    state: Option<String>,
    code: Option<String>,
    iss: Option<String>,
    error: Option<String>,
}

async fn sign_in_callback(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    query: Result<Query<CallbackQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let run = async {
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let login_state = q
            .state
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or(ServiceError::BadRequest("state is required"))?;
        let url = state
            .service
            .complete_sign_in(&CallbackRequest {
                state: login_state,
                code: q.code.as_deref(),
                iss: q.iss.as_deref(),
                error: q.error.as_deref(),
            })
            .await?;
        redirect(&url)
    };
    run.await.map_err(|e| fail(&rid, e))
}

async fn request_token(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::TokenRequest>, JsonRejection>,
) -> Reply<Json<wire::TokenResponse>> {
    let run = async {
        // The same grant retried with the same key after a lost answer is a retry, not reuse (P6 review r1).
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let missing = ServiceError::BadRequest("missing grant parameter");
        let grant = match body.grant_type {
            wire::TokenGrantType::AuthorizationCode => TokenGrant::AuthorizationCode {
                code: body.code.as_deref().ok_or(missing.clone())?,
                code_verifier: body.code_verifier.as_deref().ok_or(missing.clone())?,
                redirect_uri: body.redirect_uri.as_deref().ok_or(missing.clone())?,
            },
            wire::TokenGrantType::RefreshToken => TokenGrant::RefreshToken {
                refresh_token: body.refresh_token.as_deref().ok_or(missing)?,
            },
        };
        let t = state.service.token(grant, &key).await?;
        Ok::<_, ServiceError>(wire::TokenResponse {
            access_token: t.access_token.expose().to_owned(),
            token_type: wire::TokenType::Bearer,
            expires_in: t.expires_in,
            refresh_token: t.refresh_token.expose().to_owned(),
            refresh_expires_in: t.refresh_expires_in,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn authorize_account_oauth(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
    body: Result<Json<wire::AccountOAuthAuthorizeRequest>, JsonRejection>,
) -> Reply<Json<wire::AccountOAuthAuthorization>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let account: MailboxAccountId = path_id(&account)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let a = state
            .service
            .begin_mailbox_oauth(&c, &key, account, &body.redirect_uri, &body.state)
            .await?;
        Ok::<_, ServiceError>(wire::AccountOAuthAuthorization {
            authorization_url: a.authorization_url,
            purpose: match a.purpose {
                OAuthPurpose::Connect => wire::OAuthPurpose::Connect,
                OAuthPurpose::Reconnect => wire::OAuthPurpose::Reconnect,
            },
            expires_in: a.expires_in,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct MailboxCallbackQuery {
    state: Option<String>,
    code: Option<String>,
    iss: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

async fn account_oauth_callback(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    query: Result<Query<MailboxCallbackQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let run = async {
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let oauth_state = q
            .state
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or(ServiceError::BadRequest("state is required"))?;
        let url = state
            .service
            .complete_mailbox_oauth(
                &MailboxCallback {
                    state: oauth_state,
                    code: q.code.as_deref(),
                    iss: q.iss.as_deref(),
                    error: q.error.as_deref(),
                    error_description: q.error_description.as_deref(),
                },
                Some(&rid.0),
            )
            .await?;
        redirect(&url)
    };
    run.await.map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct GrantQuery {
    target: Option<String>,
    part_id: Option<String>,
}

/// `GET …/stream-grant` (`getStreamGrant`).
async fn get_stream_grant(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((account, message)): Path<(String, String)>,
    query: Result<Query<GrantQuery>, QueryRejection>,
) -> Reply<Json<wire::StreamGrant>> {
    let run = async {
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let c = caller(&state, &headers, None, None).await?;
        let account: MailboxAccountId = path_id(&account)?;
        let message: MessageId = path_id(&message)?;
        let target = match (q.target.as_deref(), q.part_id) {
            (Some("body"), None) => GrantTarget::Body,
            (Some("raw"), None) => GrantTarget::Raw,
            (Some("attachment"), Some(part)) => GrantTarget::Attachment(part),
            (Some("body" | "raw"), Some(_)) => {
                return Err(ServiceError::BadRequest(
                    "part_id is only for target=attachment",
                ));
            }
            (Some("attachment"), None) => {
                return Err(ServiceError::BadRequest("target=attachment needs part_id"));
            }
            _ => {
                return Err(ServiceError::BadRequest(
                    "target must be body, attachment or raw",
                ));
            }
        };
        let g = state
            .service
            .issue_stream_grant(&c, account, message, &target)
            .await?;
        Ok::<_, ServiceError>(wire::StreamGrant {
            grant: g.grant,
            url: g.url,
            expires_at: g.expires_at,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct StreamQuery {
    grant: Option<String>,
}

/// The grant of a stream request; a missing one is 404 like a wrong one (nothing tells them apart).
fn stream_grant_param(
    query: Result<Query<StreamQuery>, QueryRejection>,
) -> Result<String, ServiceError> {
    let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
    q.grant
        .filter(|g| !g.is_empty())
        .ok_or(ServiceError::NotFound)
}

async fn message_body(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((account, message)): Path<(String, String)>,
    query: Result<Query<StreamQuery>, QueryRejection>,
) -> Reply<Json<wire::MessageBodyContent>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let grant = stream_grant_param(query)?;
        let account: MailboxAccountId = path_id(&account)?;
        let message: MessageId = path_id(&message)?;
        let b = state
            .service
            .stream_body(&c, account, message, &grant)
            .await?;
        Ok::<_, ServiceError>(wire::MessageBodyContent {
            kind: if b.html {
                wire::BodyKind::Html
            } else {
                wire::BodyKind::Text
            },
            content: b.content,
            simplified: b.simplified,
            remote_images: i64::try_from(b.remote_images).unwrap_or(i64::MAX),
            inline: b
                .inline
                .into_iter()
                .map(|p| wire::InlinePart {
                    part_id: p.part_id,
                    content_id: p.content_id,
                    content_type: p.content_type,
                    size: i64::try_from(p.size).unwrap_or(i64::MAX),
                    filename: p.filename,
                })
                .collect(),
            headers: Some(
                b.headers
                    .into_iter()
                    .map(|h| wire::MessageHeaderField {
                        name: h.name,
                        value: h.value,
                    })
                    .collect(),
            ),
            headers_truncated: Some(b.headers_truncated),
            authentication_results: b.authentication_results,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// The answer of a byte stream: the bytes under exactly the headers the service named.
fn download_response(
    download: service::streams::AttachmentDownload,
) -> Result<Response, ServiceError> {
    let mut res = download.bytes.into_response();
    for (name, value) in download.headers {
        let name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| ServiceError::Internal("response_header"))?;
        let value =
            HeaderValue::from_str(&value).map_err(|_| ServiceError::Internal("response_header"))?;
        res.headers_mut().insert(name, value);
    }
    Ok(res)
}

/// `GET …/source?grant=` (`getMessageSource`, P21.12).
async fn message_source(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((account, message)): Path<(String, String)>,
    query: Result<Query<StreamQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let grant = stream_grant_param(query)?;
        let account: MailboxAccountId = path_id(&account)?;
        let message: MessageId = path_id(&message)?;
        let source = state
            .service
            .stream_source(&c, account, message, &grant)
            .await?;
        download_response(source)
    };
    run.await.map_err(|e| fail(&rid, e))
}

/// `GET …/attachments/{part_id}?grant=` (`getAttachment`).
async fn get_attachment(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((account, message, part)): Path<(String, String, String)>,
    query: Result<Query<StreamQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let grant = stream_grant_param(query)?;
        let account: MailboxAccountId = path_id(&account)?;
        let message: MessageId = path_id(&message)?;
        let download = state
            .service
            .stream_attachment(&c, account, message, &part, &grant)
            .await?;
        download_response(download)
    };
    run.await.map_err(|e| fail(&rid, e))
}

/// `GET /v1/accounts/{account_id}/messages/{message_id}/attachments` (P14.20): the message's attachment descriptors.
async fn list_attachments(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((account, message)): Path<(String, String)>,
) -> Reply<Json<wire::AttachmentList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let account: MailboxAccountId = path_id(&account)?;
        let message: MessageId = path_id(&message)?;
        let parts = state.service.list_attachments(&c, account, message).await?;
        Ok::<_, ServiceError>(wire::AttachmentList {
            attachments: parts
                .into_iter()
                .map(|p| wire::AttachmentPart {
                    part_id: p.part_id,
                    filename: p.filename,
                    content_type: p.content_type,
                    size: i64::try_from(p.size).unwrap_or(i64::MAX),
                    inline: p.inline,
                })
                .collect(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/accounts/{account_id}/envelopes` (P16.22, ADR-0028): envelopes of up to 50 messages, read transiently.
async fn message_envelopes(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(account): Path<String>,
    body: Result<Json<wire::EnvelopeRequest>, JsonRejection>,
) -> Reply<Json<wire::EnvelopeList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        idempotency_key(&headers)?;
        let account: MailboxAccountId = path_id(&account)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let messages = body
            .message_ids
            .iter()
            .map(|m| {
                m.parse::<MessageId>()
                    .map_err(|_| ServiceError::BadRequest("message_ids must hold IDs"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let step = match body.parts {
            Some(wire::EnvelopeParts::Headers) => EnvelopeStep::Headers,
            Some(wire::EnvelopeParts::Preview) | None => EnvelopeStep::Full,
        };
        let found = state
            .service
            .message_envelopes(&c, account, &messages, step)
            .await?;
        let people = |list: Vec<service::envelopes::EnvelopeAddress>| {
            list.into_iter()
                .map(|a| wire::ContextParticipant {
                    name: a.name,
                    address: a.address,
                })
                .collect()
        };
        Ok::<_, ServiceError>(wire::EnvelopeList {
            envelopes: found
                .envelopes
                .into_iter()
                .map(|e| wire::MessageEnvelope {
                    message_id: e.message.to_string(),
                    subject: e.subject,
                    sent_at: e.sent_at,
                    from: people(e.from),
                    sender: people(e.sender),
                    to: people(e.to),
                    cc: people(e.cc),
                    bcc: people(e.bcc),
                    reply_to: people(e.reply_to),
                    snippet: e.snippet,
                    attachments: e.attachments.map(|parts| {
                        parts
                            .into_iter()
                            .map(|p| wire::AttachmentPart {
                                part_id: p.part_id,
                                filename: p.filename,
                                content_type: p.content_type,
                                size: i64::try_from(p.size).unwrap_or(i64::MAX),
                                inline: p.inline,
                            })
                            .collect()
                    }),
                })
                .collect(),
            missing: found.missing.iter().map(ToString::to_string).collect(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn remote_image(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((account, message, index)): Path<(String, String, String)>,
) -> Result<Response, ApiError> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let account: MailboxAccountId = path_id(&account)?;
        let message: MessageId = path_id(&message)?;
        let image = state
            .service
            .remote_image(&c, account, message, &index)
            .await?;
        let headers = image.response_headers();
        let mut res = image.bytes.into_response();
        for (name, value) in headers {
            let name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| ServiceError::Internal("response_header"))?;
            let value = HeaderValue::from_str(&value)
                .map_err(|_| ServiceError::Internal("response_header"))?;
            res.headers_mut().insert(name, value);
        }
        Ok::<_, ServiceError>(res)
    };
    run.await.map_err(|e| fail(&rid, e))
}

async fn unsubscribe(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path((account, message)): Path<(String, String)>,
) -> Reply<Json<wire::UnsubscribeResult>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let account: MailboxAccountId = path_id(&account)?;
        let message: MessageId = path_id(&message)?;
        let done = state
            .service
            .unsubscribe(&c, account, message, &key)
            .await?;
        Ok::<_, ServiceError>(wire::UnsubscribeResult {
            status: wire::UnsubscribeResultStatus::Accepted,
            host: done.host,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn enum_str<T: serde::Serialize>(v: &T) -> Result<String, ServiceError> {
    match serde_json::to_value(v) {
        Ok(serde_json::Value::String(s)) => Ok(s),
        _ => Err(ServiceError::Internal("unmapped_enum")),
    }
}

async fn change_override(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(message): Path<String>,
    body: Result<Json<wire::OverrideRequest>, JsonRejection>,
) -> Reply<Json<wire::MessagePriority>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let message: MessageId = path_id(&message)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let request = OverrideRequest {
            kind: enum_str(&body.kind)?,
            clear: body.clear.unwrap_or(false),
            importance: body.importance.as_ref().map(enum_str).transpose()?,
            categories: body
                .categories
                .as_ref()
                .map(|c| c.iter().map(enum_str).collect::<Result<Vec<_>, _>>())
                .transpose()?,
            tasks: body
                .tasks
                .as_ref()
                .map(|c| c.iter().map(enum_str).collect::<Result<Vec<_>, _>>())
                .transpose()?,
        };
        let v = state
            .service
            .change_override(&c, message, &key, &request)
            .await?;
        Ok::<_, ServiceError>(wire::MessagePriority {
            message_id: message.to_string(),
            decision: wire_enum(v.decision.as_str())?,
            reasons: v.reason_codes,
            provenance: wire_enum(v.provenance.as_str())?,
            score: v.score.map(f64::from),
            screener: v
                .screener
                .map(|s| {
                    wire_enum(match s {
                        service::overrides::ScreenerChoice::Allow => "allow",
                        service::overrides::ScreenerChoice::Deny => "deny",
                    })
                })
                .transpose()?,
            categories: v
                .categories
                .map(|c| c.into_iter().map(str::to_owned).collect()),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn smart_box(v: SmartBoxView) -> Result<wire::SmartBox, ServiceError> {
    Ok(wire::SmartBox {
        id: v.id.to_string(),
        name: v.name,
        version: i64::from(v.version),
        status: wire_enum(v.status.as_str())?,
        definition: v.definition,
    })
}

fn box_preview(p: BoxPreview) -> Result<wire::SmartBoxPreview, ServiceError> {
    Ok(wire::SmartBoxPreview {
        box_id: p.id.to_string(),
        version: i64::from(p.version),
        status: wire_enum(p.status.as_str())?,
        model_version: p.model_version,
        coverage: wire::SmartBoxCoverage {
            candidates: i64::try_from(p.coverage.candidates).unwrap_or(i64::MAX),
            scored: i64::try_from(p.coverage.scored).unwrap_or(i64::MAX),
            complete: p.coverage.complete,
            window_complete: p.coverage.window_complete,
        },
        matches: p
            .matches
            .into_iter()
            .map(|m| wire::SmartBoxMatch {
                message_id: m.message.to_string(),
                account_id: m.account.to_string(),
                received_at: service::streams::rfc3339_ms(m.received_at_ms),
                score: f64::from(m.score),
            })
            .collect(),
        clarification: p.clarification.map(|c| wire_enum(c.as_str())).transpose()?,
    })
}

/// `GET /v1/models` (P13.02).
async fn list_models(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::ModelList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let listing = state.service.list_models(&c).await?;
        Ok::<_, ServiceError>(wire::ModelList {
            revision: i64::try_from(listing.revision)
                .map_err(|_| ServiceError::Internal("model_revision"))?,
            models: listing.models.into_iter().map(model).collect(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn create_ai_request(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::AiRequest>, JsonRejection>,
) -> Reply<Json<wire::AiResult>> {
    use service::ai_requests::AiTaskRequest;
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let bad = ServiceError::BadRequest;
        let account: MailboxAccountId = body
            .account_id
            .parse()
            .map_err(|_| bad("account_id must be an ID"))?;
        let messages = body
            .message_ids
            .unwrap_or_default()
            .iter()
            .map(|m| {
                m.parse::<MessageId>()
                    .map_err(|_| bad("message_ids must be IDs"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let task = match body.task {
            wire::AiTask::Summary => service::models::TaskType::Summary,
            wire::AiTask::ReplyDraft => service::models::TaskType::ReplyDraft,
            wire::AiTask::Compose => service::models::TaskType::Compose,
            wire::AiTask::Translate => service::models::TaskType::Translate,
        };
        let max_output_tokens = body
            .max_output_tokens
            .map(|n| u32::try_from(n).map_err(|_| bad("max_output_tokens is out of range")))
            .transpose()?;
        let request = AiTaskRequest {
            task,
            account,
            messages,
            draft_text: body.draft_text,
            instruction: body.instruction,
            target_language: body.target_language,
            model: body.model_id,
            allow_provider_switch: body.allow_provider_switch.unwrap_or(false),
            max_output_tokens,
            output_schema: body.output_schema,
        };
        let out = state.service.ai_request(&c, &key, &request).await?;
        Ok::<_, ServiceError>(ai_result(out))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// The wire form of an AI answer (P13.05; AI search reuses it, P13.07).
fn ai_result(out: service::ai_requests::AiOutcome) -> wire::AiResult {
    use service::ai_requests::AiOutput;
    let count = |n: u64| i64::try_from(n).unwrap_or(i64::MAX);
    let (text, output_json) = match out.output {
        AiOutput::Text(t) => (Some(t), None),
        AiOutput::Value(v) => (None, Some(v.to_string())),
    };
    wire::AiResult {
        model_id: out.model.as_str().to_owned(),
        provider: out.provider,
        source: match out.source {
            service::models::ModelSource::Managed => wire::ModelSource::Managed,
            service::models::ModelSource::Byok => wire::ModelSource::Byok,
        },
        selection: match out.mode {
            service::ai_requests::RouteMode::Auto => wire::AiSelection::Auto,
            service::ai_requests::RouteMode::Manual => wire::AiSelection::Manual,
        },
        provider_switched: out.provider_switched,
        text,
        output_json,
        finish: match out.finish {
            service::ai_requests::FinishReason::Complete => wire::AiFinish::Complete,
            service::ai_requests::FinishReason::Length => wire::AiFinish::Length,
            service::ai_requests::FinishReason::Stopped => wire::AiFinish::Stopped,
        },
        sources: out.sources,
        usage: wire::AiUsage {
            input_tokens: count(out.usage.input_tokens),
            output_tokens: count(out.usage.output_tokens),
            estimated: out.usage.estimated,
        },
        credits: out.credits.map(|c| wire::AiCredits {
            reserved: count(c.reserved),
            charged: count(c.charged),
            reconcile: c.reconcile,
        }),
    }
}

/// `POST /v1/ai/search` (P13.07).
async fn ai_search(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::AiSearchRequest>, JsonRejection>,
) -> Reply<Json<wire::AiSearchResult>> {
    use service::ai_search::{AiSearchRequest, CoverageGap};
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let bad = ServiceError::BadRequest;
        let account: MailboxAccountId = body
            .account_id
            .parse()
            .map_err(|_| bad("account_id must be an ID"))?;
        let local = body
            .local_message_ids
            .unwrap_or_default()
            .iter()
            .map(|m| {
                m.parse::<MessageId>()
                    .map_err(|_| bad("local_message_ids must be IDs"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let max_output_tokens = body
            .max_output_tokens
            .map(|n| u32::try_from(n).map_err(|_| bad("max_output_tokens is out of range")))
            .transpose()?;
        let request = AiSearchRequest {
            account,
            question: body.question,
            query: body.query,
            local,
            local_complete: body.local_complete.unwrap_or(false),
            target_language: body.target_language,
            model: body.model_id,
            allow_provider_switch: body.allow_provider_switch.unwrap_or(false),
            max_output_tokens,
        };
        let out = state.service.ai_search(&c, &key, &request).await?;
        let count = |n: usize| i64::try_from(n).unwrap_or(i64::MAX);
        let s = out.scope;
        Ok::<_, ServiceError>(wire::AiSearchResult {
            answer: out.answer.map(ai_result),
            results: out
                .results
                .into_iter()
                .map(|r| wire::AiSearchHit {
                    message_id: r.message.to_string(),
                    origin: match r.origin {
                        service::ai_search::Origin::Local => wire::AiSearchOrigin::Local,
                        service::ai_search::Origin::Provider => wire::AiSearchOrigin::Provider,
                        service::ai_search::Origin::Both => wire::AiSearchOrigin::Both,
                    },
                    score: r.score.map(f64::from),
                    thread_id: r.hit.as_ref().map(|h| h.thread.to_string()),
                    received_at: r.hit.as_ref().map(|h| h.received_at.clone()),
                    sender: r.hit.as_ref().map(|h| h.sender.clone()),
                    subject: r.hit.map(|h| h.subject),
                })
                .collect(),
            searched_scope: wire::AiSearchedScope {
                account_id: s.account.to_string(),
                local_candidates: count(s.local_candidates),
                local_complete: s.local_complete,
                provider_searched: s.provider_searched,
                provider_complete: s.provider_complete,
                candidates: count(s.candidates),
                answered_from: count(s.answered_from),
                reranked: s.reranked,
            },
            coverage: wire::AiSearchCoverage {
                complete: out.coverage.complete,
                gaps: out
                    .coverage
                    .gaps
                    .into_iter()
                    .map(|g| match g {
                        CoverageGap::LocalPartial => wire::AiSearchGap::LocalPartial,
                        CoverageGap::ProviderNotSearched => wire::AiSearchGap::ProviderNotSearched,
                        CoverageGap::ProviderPartial => wire::AiSearchGap::ProviderPartial,
                        CoverageGap::CandidatesCut => wire::AiSearchGap::CandidatesCut,
                        CoverageGap::UnreadableCandidates => {
                            wire::AiSearchGap::UnreadableCandidates
                        }
                    })
                    .collect(),
            },
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `GET /v1/ai/consent` (P13.06).
async fn get_ai_consent(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::AiConsent>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let consent = state.service.ai_consent(&c).await?;
        Ok::<_, ServiceError>(ai_consent(consent))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `PUT /v1/ai/consent` (P13.06): the caller's own choice only.
async fn set_ai_consent(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::AiConsentChange>, JsonRejection>,
) -> Reply<Json<wire::AiConsent>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let consent = state.service.set_ai_consent(&c, body.granted).await?;
        Ok::<_, ServiceError>(ai_consent(consent))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `GET /v1/credits` (P15.02).
async fn get_credits(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::CreditBalance>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let b = state.service.credits(&c).await?;
        Ok::<_, ServiceError>(wire::CreditBalance {
            available: i64::try_from(b.available).unwrap_or(i64::MAX),
            reserved: i64::try_from(b.reserved).unwrap_or(i64::MAX),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn telemetry_consent(c: service::observability::TelemetryChoice) -> wire::TelemetryConsent {
    wire::TelemetryConsent {
        opted_in: c.opted_in,
        version: c.version.to_owned(),
    }
}

/// `GET /v1/telemetry/consent` (P17.15): the caller's own choice, default off.
async fn get_telemetry_consent(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::TelemetryConsent>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let choice = state.service.telemetry_consent(&c).await?;
        Ok::<_, ServiceError>(telemetry_consent(choice))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `PUT /v1/telemetry/consent` (P17.15): the caller's own choice only.
async fn set_telemetry_consent(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::TelemetryConsentChange>, JsonRejection>,
) -> Reply<Json<wire::TelemetryConsent>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let choice = state
            .service
            .set_telemetry_consent(&c, body.opted_in, &key)
            .await?;
        Ok::<_, ServiceError>(telemetry_consent(choice))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/telemetry/events` (P17.15). The body is read as a raw JSON object so that every key reaches the
/// allowlist: an unknown key (`subject`, `sender`, …) refuses the whole event instead of being dropped by a typed
/// decoder. Values are strings or non-negative integers; anything else is a bad value.
async fn record_telemetry_event(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<serde_json::Map<String, serde_json::Value>>, JsonRejection>,
) -> Reply<Json<wire::TelemetryAccepted>> {
    use service::observability::TelemetryValue;
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let event = body
            .get("event")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let fields: Vec<(&str, TelemetryValue)> = body
            .iter()
            .filter(|(k, _)| k.as_str() != "event")
            .map(|(k, v)| {
                let value = match v {
                    serde_json::Value::String(t) => TelemetryValue::Text(t.clone()),
                    serde_json::Value::Number(n) => n
                        .as_u64()
                        .map_or(TelemetryValue::Bool(false), TelemetryValue::Int),
                    serde_json::Value::Bool(b) => TelemetryValue::Bool(*b),
                    // Null, arrays and objects fit no field shape: the allowlist refuses them.
                    _ => TelemetryValue::Bool(false),
                };
                (k.as_str(), value)
            })
            .collect();
        let accepted = state.service.record_telemetry(&c, event, &fields).await?;
        Ok::<_, ServiceError>(wire::TelemetryAccepted {
            event: accepted.to_owned(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// The operator check of every `operator` endpoint (P17.15): the operator token only; 404 without one configured.
fn operator(state: &AppState, headers: &HeaderMap) -> Result<(), ServiceError> {
    state
        .service
        .observability()
        .authorize_operator(bearer(headers).as_deref())
}

/// `GET /v1/operator/metrics` (P17.15): this process's OpenMetrics exposition.
async fn get_operator_metrics(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Response> {
    operator(&state, &headers).map_err(|e| fail(&rid, e))?;
    let text = state.service.observability().export();
    let mut res = text.into_response();
    res.headers_mut().insert(
        axum::http::header::CONTENT_TYPE,
        HeaderValue::from_static(service::observability::OPENMETRICS_CONTENT_TYPE),
    );
    Ok(res)
}

fn kill_switches(trips: Vec<domain::cost_guard::Trip>) -> wire::AiKillSwitchList {
    use domain::cost_guard::{Scope, TripReason};
    wire::AiKillSwitchList {
        tripped: trips
            .into_iter()
            .map(|t| {
                let (scope, organization_id) = match t.scope {
                    Scope::Deployment => (wire::AiKillSwitchScope::Deployment, None),
                    Scope::Organization(o) => (wire::AiKillSwitchScope::Organization, Some(o)),
                };
                wire::AiKillSwitch {
                    scope,
                    organization_id,
                    reason: match t.reason {
                        TripReason::Cap => wire::AiKillSwitchReason::Cap,
                        TripReason::Spike => wire::AiKillSwitchReason::Spike,
                        TripReason::Operator => wire::AiKillSwitchReason::Operator,
                    },
                }
            })
            .collect(),
    }
}

/// `GET /v1/operator/ai/kill-switches` (P17.15).
async fn list_ai_kill_switches(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::AiKillSwitchList>> {
    operator(&state, &headers).map_err(|e| fail(&rid, e))?;
    Ok(Json(kill_switches(state.service.observability().tripped())))
}

/// `POST /v1/operator/ai/kill-switches` (P17.15): kill or reset one switch of this process.
async fn change_ai_kill_switch(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::AiKillSwitchChange>, JsonRejection>,
) -> Reply<Json<wire::AiKillSwitchList>> {
    use domain::cost_guard::Scope;
    let run = async {
        operator(&state, &headers)?;
        idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let scope = match (body.scope, body.organization_id) {
            (wire::AiKillSwitchChangeScope::Deployment, None) => Scope::Deployment,
            (wire::AiKillSwitchChangeScope::Organization, Some(o)) => {
                let o: OrganizationId = o
                    .parse()
                    .map_err(|_| ServiceError::BadRequest("organization_id must be a UUID"))?;
                Scope::Organization(o.to_string())
            }
            _ => {
                return Err(ServiceError::BadRequest(
                    "organization_id is required for scope organization and refused for scope deployment",
                ));
            }
        };
        let obs = state.service.observability();
        match body.action {
            wire::AiKillSwitchChangeAction::Kill => obs.kill(scope),
            wire::AiKillSwitchChangeAction::Reset => {
                obs.reset(&scope);
            }
        }
        Ok::<_, ServiceError>(kill_switches(obs.tripped()))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn ai_consent(c: service::ai_requests::AiConsent) -> wire::AiConsent {
    wire::AiConsent {
        granted: c.granted,
        version: c.version.to_owned(),
    }
}

fn model(m: service::models::ListedModel) -> wire::Model {
    let e = m.entry;
    let c = e.capabilities;
    let clamp = |v: u64| i64::try_from(v).unwrap_or(i64::MAX);
    wire::Model {
        model_id: e.id.as_str().to_owned(),
        provider: e.provider,
        display_name: e.display_name,
        source: match e.source {
            service::models::ModelSource::Managed => wire::ModelSource::Managed,
            service::models::ModelSource::Byok => wire::ModelSource::Byok,
        },
        capabilities: wire::ModelCapabilities {
            complete: c.complete,
            structured_output: c.structured_output,
            rank: c.rank,
            stream: c.stream,
            max_context_tokens: i64::from(c.max_context_tokens),
            max_output_tokens: i64::from(c.max_output_tokens),
            languages: c.languages,
        },
        pricing: e.pricing.map(|p| wire::ModelPricing {
            pricing_version: p.pricing_version,
            input_credits_per_1k_tokens: clamp(p.input_credits_per_1k_tokens),
            output_credits_per_1k_tokens: clamp(p.output_credits_per_1k_tokens),
        }),
        available: m.available,
    }
}

async fn list_smart_boxes(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::SmartBoxList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let boxes = state.service.list_smart_boxes(&c).await?;
        Ok::<_, ServiceError>(wire::SmartBoxList {
            boxes: boxes.into_iter().map(smart_box).collect::<Result<_, _>>()?,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn create_smart_box(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::SmartBoxCreate>, JsonRejection>,
) -> Reply<Json<wire::SmartBox>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        smart_box(
            state
                .service
                .create_smart_box(&c, &key, &body.definition)
                .await?,
        )
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn get_smart_box(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::SmartBox>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        smart_box(state.service.get_smart_box(&c, path_id(&id)?).await?)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn update_smart_box(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<wire::SmartBoxUpdate>, JsonRejection>,
) -> Reply<Json<wire::SmartBox>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id = path_id(&id)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let update = BoxUpdate {
            definition: body.definition,
            confirm: body.confirm,
        };
        smart_box(
            state
                .service
                .update_smart_box(&c, id, &key, &update)
                .await?,
        )
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn delete_smart_box(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::SmartBoxDeleted>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id: domain::id::Uuid = path_id(&id)?;
        state.service.delete_smart_box(&c, id, &key).await?;
        Ok::<_, ServiceError>(wire::SmartBoxDeleted { id: id.to_string() })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn preview_smart_box(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::SmartBoxPreview>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        box_preview(state.service.preview_smart_box(&c, path_id(&id)?).await?)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn user_folder(v: FolderView) -> wire::UserFolder {
    wire::UserFolder {
        folder_id: v.folder.to_string(),
        name: v.name,
        icon: v.icon,
        color: v.color,
        definition: v.definition,
        paused_at: v.paused_at_ms.map(service::streams::rfc3339_ms),
        position: v.position,
        pin_position: v.pin_position,
        notify: v.notify,
        revision: v.revision,
    }
}

fn exported_folders(e: FoldersExport) -> wire::ExportedFolders {
    let rfc = service::streams::rfc3339_ms;
    wire::ExportedFolders {
        folders: e
            .folders
            .into_iter()
            .map(|f| wire::ExportedFolder {
                folder_id: f.view.folder.to_string(),
                name: f.view.name,
                icon: f.view.icon,
                color: f.view.color,
                definition: f.view.definition,
                paused_at: f.view.paused_at_ms.map(rfc),
                pin_position: f.view.pin_position,
                notify: f.view.notify,
                created_at: rfc(f.created_at_ms),
                deleted_at: f.deleted_at_ms.map(rfc),
            })
            .collect(),
        placements: e
            .placements
            .into_iter()
            .map(|(message, folder)| wire::ExportedPlacement {
                message_id: message.to_string(),
                folder_id: folder.map(|f| f.to_string()),
            })
            .collect(),
        operations: e
            .operations
            .into_iter()
            .map(|o| wire::ExportedFolderOperation {
                operation_id: o.operation.to_string(),
                applied_at: rfc(o.applied_at_ms),
                undone_at: o.undone_at_ms.map(rfc),
                changes: o.changes,
            })
            .collect(),
    }
}

/// The revision in `If-Match`: `"7"` or `7`.
fn if_match(headers: &HeaderMap) -> Result<i64, ServiceError> {
    let value = headers
        .get(wire::headers::IF_MATCH)
        .ok_or(ServiceError::BadRequest("If-Match is required"))?;
    let text = value.to_str().unwrap_or_default().trim();
    let digits = text
        .strip_prefix('"')
        .and_then(|t| t.strip_suffix('"'))
        .unwrap_or(text);
    digits
        .parse()
        .map_err(|_| ServiceError::BadRequest("If-Match is not a revision"))
}

async fn list_user_folders(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::UserFolderList>> {
    use domain::folder as limits;
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let folders = state.service.list_user_folders(&c).await?;
        Ok::<_, ServiceError>(wire::UserFolderList {
            folders: folders.into_iter().map(user_folder).collect(),
            limits: wire::UserFolderLimits {
                folders: limits::MAX_FOLDERS as i64,
                pinned: limits::MAX_PINNED as i64,
                name_characters: limits::MAX_NAME_CHARS as i64,
                definition_bytes: limits::MAX_DEFINITION_BYTES as i64,
                senders: limits::MAX_SENDERS as i64,
                cards: limits::MAX_CARDS as i64,
                rows: limits::MAX_ROWS as i64,
                values: limits::MAX_VALUES as i64,
            },
            history_days: i64::from(state.service.folder_history_days()),
            fields: limits::FIELDS.iter().map(|f| (*f).to_owned()).collect(),
            changes: limits::OPERATION_CHANGES
                .iter()
                .map(|c| (*c).to_owned())
                .collect(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn create_user_folder(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::UserFolderCreate>, JsonRejection>,
) -> Reply<Json<wire::UserFolder>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let new = NewFolder {
            folder: body
                .folder_id
                .parse()
                .map_err(|_| ServiceError::BadRequest("folder_id is not a UUID"))?,
            name: body.name,
            icon: body.icon,
            color: body.color,
            definition: body.definition,
            pinned: body.pinned.unwrap_or(false),
        };
        let folder = state.service.create_user_folder(&c, &key, &new).await?;
        Ok::<_, ServiceError>(user_folder(folder))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn update_user_folder(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<wire::UserFolderUpdate>, JsonRejection>,
) -> Reply<Json<wire::UserFolder>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id: UserFolderId = path_id(&id)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let update = FolderUpdate {
            name: body.name,
            icon: body.icon,
            color: body.color,
            position: body.position,
            notify: body.notify,
            pinned: body.pinned,
            pin_position: body.pin_position,
            replaces: body.replaces.as_deref().map(path_id).transpose()?,
        };
        let folder = state
            .service
            .update_user_folder(&c, id, &key, &update)
            .await?;
        Ok::<_, ServiceError>(user_folder(folder))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn save_user_folder_filter(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<wire::UserFolderFilter>, JsonRejection>,
) -> Reply<Json<wire::UserFolder>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id: UserFolderId = path_id(&id)?;
        let revision = if_match(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let folder = state
            .service
            .save_user_folder_filter(&c, id, &key, revision, &body.definition)
            .await?;
        Ok::<_, ServiceError>(user_folder(folder))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn delete_user_folder(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::UserFolderDeleted>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id: UserFolderId = path_id(&id)?;
        let operation = state.service.delete_user_folder(&c, id, &key).await?;
        Ok::<_, ServiceError>(wire::UserFolderDeleted {
            folder_id: id.to_string(),
            operation_id: operation.to_string(),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// One change of the request as the domain knows it.
fn folder_change(change: wire::FolderChange) -> Result<Change, ServiceError> {
    let bad = ServiceError::BadRequest;
    let folder = |id: &str| id.parse().map_err(|_| bad("a folder is not a UUID"));
    let messages = |ids: Vec<String>| {
        ids.iter()
            .map(|m| m.parse().map_err(|_| bad("a message is not a UUID")))
            .collect::<Result<Vec<MessageId>, _>>()
    };
    let time = |text: &str| {
        service::drafts::parse_rfc3339_ms(text)
            .filter(|ms| *ms >= 0)
            .map(Timestamp)
            .ok_or(bad("a time is not RFC 3339"))
    };
    let sender = |s: wire::FolderSender| match s.kind {
        wire::FolderSenderKind::Address => {
            Sender::address(&s.value).ok_or(ServiceError::InvalidFolder("invalid_address"))
        }
        wire::FolderSenderKind::Domain => {
            Sender::domain(&s.value).ok_or(ServiceError::InvalidFolder("invalid_domain"))
        }
    };
    let wire::FolderChange {
        place,
        add,
        close,
        pause,
        resume,
        pin,
    } = change;
    let mut given = [
        place.map(|c| {
            Ok(Change::Place {
                messages: messages(c.messages)?,
                to: match c.to.as_str() {
                    "primary" => Place::Primary,
                    id => Place::Folder(folder(id)?),
                },
            })
        }),
        add.map(|c| {
            Ok(Change::Add {
                folder: folder(&c.folder)?,
                sender: sender(c.sender)?,
                after: c.after.as_deref().map(time).transpose()?,
            })
        }),
        close.map(|c| {
            Ok(Change::Close {
                folder: folder(&c.folder)?,
                sender: sender(c.sender)?,
                at: c.at.as_deref().map(time).transpose()?,
                release: messages(c.release)?,
            })
        }),
        pause.map(|c| {
            Ok(Change::Pause {
                folder: folder(&c.folder)?,
                at: time(&c.at)?,
            })
        }),
        resume.map(|c| {
            Ok(Change::Resume {
                folder: folder(&c.folder)?,
            })
        }),
        pin.map(|c| {
            Ok(Change::Pin {
                folder: folder(&c.folder)?,
            })
        }),
    ]
    .into_iter()
    .flatten();
    match (given.next(), given.next()) {
        (Some(one), None) => one,
        _ => Err(bad("a change has exactly one property")),
    }
}

/// A place as the contract writes it: a folder ID or `primary`.
fn placement(place: Place) -> String {
    match place {
        Place::Folder(f) => f.to_string(),
        Place::Primary => "primary".to_owned(),
    }
}

fn folder_placement((message, place): (MessageId, Option<Place>)) -> wire::FolderPlacement {
    wire::FolderPlacement {
        message_id: message.to_string(),
        placement: place.map(placement),
    }
}

fn folder_operation(a: OperationAnswer) -> wire::FolderOperation {
    let rfc = service::streams::rfc3339_ms;
    wire::FolderOperation {
        operation_id: a.operation.to_string(),
        applied_at: rfc(a.applied_at_ms),
        undone_at: a.undone_at_ms.map(rfc),
        folders: a.folders.into_iter().map(user_folder).collect(),
        placements: a.placements.into_iter().map(folder_placement).collect(),
        skipped: a.skipped.iter().map(ToString::to_string).collect(),
        not_pinned: a.not_pinned.iter().map(ToString::to_string).collect(),
    }
}

async fn apply_folder_operation(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::FolderOperationRequest>, JsonRejection>,
) -> Reply<Json<wire::FolderOperation>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let changes = body
            .changes
            .into_iter()
            .map(folder_change)
            .collect::<Result<Vec<_>, _>>()?;
        let answer = state
            .service
            .apply_folder_operation(&c, &key, &changes)
            .await?;
        Ok::<_, ServiceError>(folder_operation(answer))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn undo_folder_operation(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::FolderOperation>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let answer = state
            .service
            .undo_folder_operation(&c, path_id(&id)?, &key)
            .await?;
        Ok::<_, ServiceError>(folder_operation(answer))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct FolderHistoryQuery {
    folder_id: Option<String>,
    cursor: Option<String>,
}

async fn list_folder_operations(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    query: Result<Query<FolderHistoryQuery>, QueryRejection>,
) -> Reply<Json<wire::FolderOperationPage>> {
    let run = async {
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let c = caller(&state, &headers, None, None).await?;
        let folder = q
            .folder_id
            .as_deref()
            .ok_or(ServiceError::BadRequest("folder_id is required"))?;
        let page = state
            .service
            .list_folder_operations(&c, path_id(folder)?, q.cursor.as_deref())
            .await?;
        let rfc = service::streams::rfc3339_ms;
        Ok::<_, ServiceError>(wire::FolderOperationPage {
            operations: page
                .operations
                .into_iter()
                .map(|o| {
                    Ok(wire::FolderHistoryItem {
                        operation_id: o.operation.to_string(),
                        kind: wire_enum(o.kind.code())?,
                        changes: o.changes,
                        message_count: o.message_count,
                        applied_at: rfc(o.applied_at_ms),
                        undone_at: o.undone_at_ms.map(rfc),
                    })
                })
                .collect::<Result<_, ServiceError>>()?,
            next_cursor: page.next_cursor,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn policy_status(s: service::automations::PolicyStatus) -> wire::AutomationPolicyStatus {
    use service::automations::PolicyStatus;
    match s {
        PolicyStatus::Draft => wire::AutomationPolicyStatus::Draft,
        PolicyStatus::Enabled => wire::AutomationPolicyStatus::Enabled,
        PolicyStatus::Paused => wire::AutomationPolicyStatus::Paused,
        PolicyStatus::Expired => wire::AutomationPolicyStatus::Expired,
        PolicyStatus::Revoked => wire::AutomationPolicyStatus::Revoked,
    }
}

fn automation(
    v: service::automations::AutomationView,
) -> Result<wire::AutomationPolicy, ServiceError> {
    Ok(wire::AutomationPolicy {
        id: v.id.to_string(),
        name: v.name,
        account_id: v.account.to_string(),
        status: policy_status(v.status),
        revision: i64::try_from(v.revision).map_err(|_| ServiceError::Internal("revision"))?,
        expires_at: service::streams::rfc3339_ms(v.expires_at_ms),
        definition: v.definition,
    })
}

fn dry_run(d: service::automations::DryRun) -> Result<wire::AutomationDryRun, ServiceError> {
    let n = |v: u64| i64::try_from(v).map_err(|_| ServiceError::Internal("count"));
    Ok(wire::AutomationDryRun {
        policy_id: d.id.to_string(),
        revision: n(d.revision)?,
        status: policy_status(d.status),
        evaluated: n(d.evaluated)?,
        would_draft: n(d.would_draft)?,
        blocked: n(d.blocked)?,
        would_send: n(d.would_send)?,
        window_complete: d.window_complete,
        items: d
            .items
            .into_iter()
            .map(|i| {
                Ok(wire::AutomationDryRunItem {
                    message_id: i.message.to_string(),
                    received_at: service::streams::rfc3339_ms(i.received_at_ms),
                    outcome: if i.blocked.is_some() {
                        wire::AutomationDryRunOutcome::Blocked
                    } else {
                        wire::AutomationDryRunOutcome::Draft
                    },
                    reason: i
                        .blocked
                        .map(|r| serde_json::from_value(serde_json::Value::from(r.as_str())))
                        .transpose()
                        .map_err(|_| ServiceError::Internal("block_reason"))?,
                })
            })
            .collect::<Result<_, ServiceError>>()?,
    })
}

async fn list_automations(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::AutomationPolicyList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let policies = state.service.list_automations(&c).await?;
        Ok::<_, ServiceError>(wire::AutomationPolicyList {
            policies: policies
                .into_iter()
                .map(automation)
                .collect::<Result<_, _>>()?,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn create_automation(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::AutomationPolicyCreate>, JsonRejection>,
) -> Reply<Json<wire::AutomationPolicy>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        automation(
            state
                .service
                .create_automation(&c, &key, Some(&rid.0), &body.definition)
                .await?,
        )
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn get_automation(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::AutomationPolicy>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        automation(state.service.get_automation(&c, path_id(&id)?).await?)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn update_automation(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<wire::AutomationPolicyUpdate>, JsonRejection>,
) -> Reply<Json<wire::AutomationPolicy>> {
    use service::automations::{AutomationUpdate, TargetStatus};
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id = path_id(&id)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let update = AutomationUpdate {
            revision: u64::try_from(body.revision)
                .map_err(|_| ServiceError::BadRequest("revision must be positive"))?,
            definition: body.definition,
            status: body.status.map(|s| match s {
                wire::AutomationPolicyUpdateStatus::Enabled => TargetStatus::Enabled,
                wire::AutomationPolicyUpdateStatus::Paused => TargetStatus::Paused,
            }),
        };
        automation(
            state
                .service
                .update_automation(&c, id, &key, Some(&rid.0), &update)
                .await?,
        )
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn kill_automation(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::AutomationPolicy>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id = path_id(&id)?;
        automation(
            state
                .service
                .kill_automation(&c, id, &key, Some(&rid.0))
                .await?,
        )
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

async fn dry_run_automation(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::AutomationDryRun>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        dry_run(state.service.dry_run_automation(&c, path_id(&id)?).await?)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// The caller of a session endpoint with the session its token belongs to (P12.07).
async fn session_caller(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<service::sessions::SessionCaller, ServiceError> {
    let token = bearer(headers).ok_or(ServiceError::Unauthorized)?;
    let organization = headers
        .get(wire::headers::ORGANIZATION_ID)
        .map(|v| {
            v.to_str()
                .unwrap_or("")
                .parse::<OrganizationId>()
                .map_err(|_| ServiceError::NotFound)
        })
        .transpose()?;
    state
        .service
        .authenticate_with_session(&token, organization)
        .await
}

/// `GET /v1/sessions` (P12.07).
async fn list_sessions(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::SessionList>> {
    let run = async {
        let who = session_caller(&state, &headers).await?;
        let rfc = |s: i64| service::streams::rfc3339_ms(s * 1000);
        let sessions = state
            .service
            .list_sessions(&who)
            .await?
            .into_iter()
            .map(|s| wire::DeviceSession {
                session_id: s.session.to_string(),
                device_id: s.device_id,
                platform: s.platform,
                authenticated_at: rfc(s.authenticated_at_s),
                last_used_at: s.last_used_at_s.map(rfc),
                expires_at: rfc(s.expires_at_s),
                current: s.current,
            })
            .collect();
        Ok::<_, ServiceError>(wire::SessionList { sessions })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `DELETE /v1/sessions/{session_id}` (P12.07).
async fn revoke_session(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::SessionRevoked>> {
    let run = async {
        let who = session_caller(&state, &headers).await?;
        let key = idempotency_key(&headers)?;
        let target = service::sessions::SessionTarget::parse(&id)?;
        let r = state.service.revoke_session(&who, &key, target).await?;
        Ok::<_, ServiceError>(wire::SessionRevoked {
            session_id: r.session.to_string(),
            current: r.current,
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// The push subscription of a `PUT /v1/devices/{device_id}/push` body; fields of another channel are refused.
fn push_subscription(
    s: wire::PushSubscription,
) -> Result<events::push::Subscription, ServiceError> {
    use events::push::Subscription;
    let wire::PushSubscription {
        channel,
        endpoint,
        p256dh,
        auth,
        token,
    } = s;
    match (channel, endpoint, p256dh, auth, token) {
        (wire::PushChannel::WebPush, Some(endpoint), Some(p256dh), Some(auth), None) => {
            Ok(Subscription::WebPush {
                endpoint,
                p256dh,
                auth,
            })
        }
        (wire::PushChannel::Apns, None, None, None, Some(token)) => {
            Ok(Subscription::Apns { token })
        }
        (wire::PushChannel::Fcm, None, None, None, Some(token)) => Ok(Subscription::Fcm { token }),
        _ => Err(ServiceError::BadRequest(
            "subscription fields do not match the channel",
        )),
    }
}

fn push_channel(c: events::push::PushChannel) -> wire::PushChannel {
    match c {
        events::push::PushChannel::WebPush => wire::PushChannel::WebPush,
        events::push::PushChannel::Apns => wire::PushChannel::Apns,
        events::push::PushChannel::Fcm => wire::PushChannel::Fcm,
    }
}

/// `PUT /v1/devices/{device_id}/push` (P10.13): the caller's own device only.
async fn register_push(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
    body: Result<Json<wire::PushRegistration>, JsonRejection>,
) -> Reply<Json<wire::PushRegistered>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let subscription = push_subscription(body.subscription)?;
        state
            .service
            .register_push(&c, &device_id, &body.platform, &subscription)
            .await?;
        Ok::<_, ServiceError>(wire::PushRegistered {
            device_id,
            channel: push_channel(subscription.channel()),
        })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `DELETE /v1/devices/{device_id}/push` (P10.13).
async fn unregister_push(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
) -> Reply<Json<wire::PushUnregistered>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        idempotency_key(&headers)?;
        state.service.unregister_push(&c, &device_id).await?;
        Ok::<_, ServiceError>(wire::PushUnregistered { device_id })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn notification_previews(p: service::push::PushPreviews) -> wire::NotificationPreviews {
    wire::NotificationPreviews {
        granted: p.granted,
        allowed_by_policy: p.allowed_by_policy,
        version: p.version.to_owned(),
    }
}

/// `GET /v1/me/notification-previews` (P10.13).
async fn get_notification_previews(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::NotificationPreviews>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        Ok::<_, ServiceError>(notification_previews(
            state.service.push_previews(&c).await?,
        ))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `PUT /v1/me/notification-previews` (P10.13): the caller's own choice only.
async fn set_notification_previews(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::NotificationPreviewsChange>, JsonRejection>,
) -> Reply<Json<wire::NotificationPreviews>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        Ok::<_, ServiceError>(notification_previews(
            state.service.set_push_previews(&c, body.granted).await?,
        ))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

#[derive(Deserialize)]
struct LiveQuery {
    organization_id: Option<String>,
}

/// The bearer token offered as a `towhom.bearer.<token>` subprotocol, if any.
fn bearer_protocol(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(axum::http::header::SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .find_map(|p| p.strip_prefix(BEARER_PROTOCOL_PREFIX))
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
}

async fn live(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    query: Result<Query<LiveQuery>, QueryRejection>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let run = async {
        let Query(q) = query.map_err(|_| ServiceError::BadRequest("malformed query"))?;
        let c = caller(
            &state,
            &headers,
            bearer(&headers).or_else(|| bearer_protocol(&headers)),
            q.organization_id.as_deref(),
        )
        .await?;
        state.service.live_session(&c).await
    };
    match run.await {
        Ok(session) => upgrade
            .protocols([LIVE_PROTOCOL])
            .max_message_size(MAX_WS_MESSAGE)
            .on_upgrade(move |socket| events::live::serve(session, Socket(socket)))
            .into_response(),
        Err(e) => fail(&rid, e).into_response(),
    }
}

/// The WebSocket as the live channel's text-frame transport.
struct Socket(WebSocket);

impl events::live::LiveTransport for Socket {
    async fn recv(&mut self) -> Option<String> {
        loop {
            match self.0.recv().await? {
                Ok(Message::Text(t)) => return Some(t.as_str().to_owned()),
                // A binary frame is not a protocol frame: the session answers `bad_frame`.
                Ok(Message::Binary(_)) => return Some(String::new()),
                Ok(Message::Ping(_) | Message::Pong(_)) => continue,
                Ok(Message::Close(_)) | Err(_) => return None,
            }
        }
    }

    async fn send(&mut self, text: String) -> Result<(), ()> {
        self.0
            .send(Message::Text(text.into()))
            .await
            .map_err(|_| ())
    }
}

/// Anything no route answers: the web client bundle when configured (P16.01, [`crate::web`]), else the typed `404`.
async fn fallback(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    method: axum::http::Method,
    uri: axum::http::Uri,
) -> Response {
    if let Some(root) = &state.instance.web_root
        && let Some(response) = crate::web::respond(root, &method, uri.path()).await
    {
        return response;
    }
    fail(&rid, ServiceError::NotFound).into_response()
}

fn reminder(v: service::reminders::ReminderView) -> Result<wire::Reminder, ServiceError> {
    use service::reminders::ReminderTarget;
    let (message_id, thread_id) = match v.target {
        ReminderTarget::Message(m) => (Some(m.to_string()), None),
        ReminderTarget::Thread(t) => (None, Some(t.to_string())),
    };
    Ok(wire::Reminder {
        reminder_id: v.id.to_string(),
        kind: wire_enum(v.kind.as_str())?,
        account_id: v.account.to_string(),
        message_id,
        thread_id,
        due_at: service::streams::rfc3339_ms(v.due_at_ms),
        state: wire_enum(v.state.as_str())?,
        reply: v.reply.map(|r| wire_enum(r.as_str())).transpose()?,
        notified: v.notified,
        revision: v.revision,
    })
}

/// `GET /v1/reminders` (P12.04).
async fn list_reminders(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::ReminderList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let reminders = state
            .service
            .list_reminders(&c)
            .await?
            .into_iter()
            .map(reminder)
            .collect::<Result<Vec<_>, _>>()?;
        Ok::<_, ServiceError>(wire::ReminderList { reminders })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/reminders` (P12.04).
async fn create_reminder(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::ReminderCreate>, JsonRejection>,
) -> Reply<Json<wire::Reminder>> {
    use service::reminders::{NewReminder, ReminderKind, ReminderTarget};
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let bad = ServiceError::BadRequest;
        let account: MailboxAccountId = body
            .account_id
            .parse()
            .map_err(|_| bad("account_id must be an ID"))?;
        let target = match (body.message_id, body.thread_id) {
            (Some(m), None) => {
                ReminderTarget::Message(m.parse().map_err(|_| bad("message_id must be an ID"))?)
            }
            (None, Some(t)) => {
                ReminderTarget::Thread(t.parse().map_err(|_| bad("thread_id must be an ID"))?)
            }
            _ => return Err(bad("exactly one of message_id and thread_id")),
        };
        let new = NewReminder {
            kind: match body.kind {
                wire::ReminderKind::Snooze => ReminderKind::Snooze,
                wire::ReminderKind::Followup => ReminderKind::Followup,
            },
            account,
            target,
            due_at_ms: parse_rfc3339_ms(&body.due_at)
                .ok_or(bad("due_at must be an RFC 3339 time"))?,
        };
        reminder(state.service.create_reminder(&c, &key, &new).await?)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `POST /v1/reminders/{reminder_id}/cancel` (P12.04).
async fn cancel_reminder(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply<Json<wire::Reminder>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let id: domain::id::Uuid = path_id(&id)?;
        reminder(state.service.cancel_reminder(&c, &key, id).await?)
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

fn working_hours(v: service::reminders::WorkingHoursView) -> wire::WorkingHours {
    wire::WorkingHours {
        enabled: v.enabled,
        time_zone: v.time_zone,
        days: v.days.into_iter().map(i64::from).collect(),
        start_minute: v.start_minute.map(i64::from),
        end_minute: v.end_minute.map(i64::from),
        inside_now: v.inside_now,
        revision: v.revision,
    }
}

/// `GET /v1/me/working-hours` (P12.04).
async fn get_working_hours(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::WorkingHours>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        Ok::<_, ServiceError>(working_hours(state.service.working_hours(&c).await?))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `PUT /v1/me/working-hours` (P12.04).
async fn set_working_hours(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
    body: Result<Json<wire::WorkingHoursChange>, JsonRejection>,
) -> Reply<Json<wire::WorkingHours>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let key = idempotency_key(&headers)?;
        let Json(body) = body.map_err(|_| ServiceError::BadRequest("malformed JSON body"))?;
        let change = service::reminders::WorkingHoursChange {
            enabled: body.enabled,
            time_zone: body.time_zone,
            days: body.days.unwrap_or_default(),
            start_minute: body.start_minute,
            end_minute: body.end_minute,
        };
        Ok::<_, ServiceError>(working_hours(
            state.service.set_working_hours(&c, &key, &change).await?,
        ))
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// `GET /v1/sends/scheduled` (P12.04).
async fn list_scheduled_sends(
    State(state): State<AppState>,
    axum::Extension(rid): axum::Extension<RequestId>,
    headers: HeaderMap,
) -> Reply<Json<wire::ScheduledSendList>> {
    let run = async {
        let c = caller(&state, &headers, None, None).await?;
        let sends = state
            .service
            .list_scheduled_sends(&c)
            .await?
            .into_iter()
            .map(|s| wire::ScheduledSend {
                operation_id: s.operation.to_string(),
                account_id: s.account.to_string(),
                draft_id: s.draft.to_string(),
                send_at: service::streams::rfc3339_ms(s.send_at_ms),
                send_state: send_state(s.state),
                result_code: s.result_code,
                can_cancel: s.can_cancel,
            })
            .collect();
        Ok::<_, ServiceError>(wire::ScheduledSendList { sends })
    };
    run.await.map(Json).map_err(|e| fail(&rid, e))
}

/// The REST router of one API process over `service`.
pub fn router(service: Service, instance: InstanceConfig) -> Router {
    let cors_origins: Arc<[String]> = instance.cors_origins.clone().into();
    let state = AppState {
        service,
        instance: Arc::new(instance),
    };
    Router::new()
        .route("/health", get(health))
        .route("/v1/capabilities", get(capabilities))
        .route("/v1/me", get(me).delete(request_account_deletion))
        .route("/v1/privacy/export", post(export_account_data))
        .route("/v1/entitlements", get(get_entitlements))
        .route("/v1/models", get(list_models))
        .route("/v1/accounts", get(list_accounts).post(connect_account))
        .route("/v1/accounts/discovery", post(discover_account_settings))
        .route("/v1/accounts/{account_id}", delete(disconnect_account))
        .route(
            "/v1/accounts/{account_id}/credential",
            put(renew_account_credential),
        )
        .route(
            "/v1/accounts/{account_id}/sender-name",
            put(set_sender_name),
        )
        .route(
            "/v1/accounts/{account_id}/sender-addresses",
            get(list_sender_addresses).post(add_sender_alias),
        )
        .route(
            "/v1/accounts/{account_id}/sender-addresses/{alias_id}",
            delete(remove_sender_alias),
        )
        .route(
            "/v1/accounts/{account_id}/sender-addresses/{alias_id}/verify",
            post(verify_sender_alias),
        )
        .route(
            "/v1/accounts/{account_id}/oauth/authorize",
            post(authorize_account_oauth),
        )
        .route("/v1/accounts/oauth/callback", get(account_oauth_callback))
        .route("/v1/accounts/{account_id}/snapshot", get(snapshot))
        .route("/v1/accounts/{account_id}/changes", get(changes))
        .route("/v1/accounts/{account_id}/folders", get(list_folders))
        .route("/v1/messages", get(list_messages))
        .route("/v1/threads/{thread_id}", get(get_thread))
        .route("/v1/events", get(list_events))
        .route(
            "/v1/accounts/{account_id}/backfill",
            get(get_backfill)
                .put(set_backfill_plan)
                .patch(control_backfill),
        )
        .route(
            "/v1/accounts/{account_id}/messages/{message_id}/stream-grant",
            get(get_stream_grant),
        )
        .route(
            "/v1/accounts/{account_id}/messages/{message_id}/body",
            get(message_body),
        )
        .route(
            "/v1/accounts/{account_id}/messages/{message_id}/source",
            get(message_source),
        )
        .route(
            "/v1/accounts/{account_id}/messages/{message_id}/attachments/{part_id}",
            get(get_attachment),
        )
        .route(
            "/v1/accounts/{account_id}/messages/{message_id}/attachments",
            get(list_attachments),
        )
        .route(
            "/v1/accounts/{account_id}/envelopes",
            post(message_envelopes),
        )
        .route(
            "/v1/accounts/{account_id}/messages/{message_id}/remote-images/{image_index}",
            get(remote_image),
        )
        .route(
            "/v1/accounts/{account_id}/messages/{message_id}/unsubscribe",
            post(unsubscribe),
        )
        .route(
            "/v1/classifications/{message_id}/override",
            post(change_override),
        )
        .route(
            "/v1/smart-boxes",
            get(list_smart_boxes).post(create_smart_box),
        )
        .route(
            "/v1/smart-boxes/{box_id}",
            get(get_smart_box)
                .patch(update_smart_box)
                .delete(delete_smart_box),
        )
        .route("/v1/smart-boxes/{box_id}/preview", get(preview_smart_box))
        .route(
            "/v1/user-folders",
            get(list_user_folders)
                .merge(post(create_user_folder).layer(DefaultBodyLimit::max(MAX_FOLDER_BODY))),
        )
        .route(
            "/v1/user-folders/{folder_id}",
            patch(update_user_folder).delete(delete_user_folder),
        )
        .route(
            "/v1/user-folders/{folder_id}/filter",
            put(save_user_folder_filter).layer(DefaultBodyLimit::max(MAX_FOLDER_BODY)),
        )
        .route(
            "/v1/folder-operations",
            get(list_folder_operations)
                .merge(post(apply_folder_operation).layer(DefaultBodyLimit::max(MAX_FOLDER_BODY))),
        )
        .route(
            "/v1/folder-operations/{operation_id}/undo",
            post(undo_folder_operation),
        )
        .route(
            "/v1/automations",
            get(list_automations).post(create_automation),
        )
        .route(
            "/v1/automations/{policy_id}",
            get(get_automation).patch(update_automation),
        )
        .route("/v1/automations/{policy_id}/kill", post(kill_automation))
        .route(
            "/v1/automations/{policy_id}/dry-run",
            get(dry_run_automation),
        )
        .route("/v1/reminders", get(list_reminders).post(create_reminder))
        .route("/v1/reminders/{reminder_id}/cancel", post(cancel_reminder))
        .route(
            "/v1/me/working-hours",
            get(get_working_hours).put(set_working_hours),
        )
        .route("/v1/sends/scheduled", get(list_scheduled_sends))
        .route("/v1/sessions", get(list_sessions))
        .route("/v1/sessions/{session_id}", delete(revoke_session))
        .route(
            "/v1/devices/{device_id}/push",
            put(register_push).delete(unregister_push),
        )
        .route(
            "/v1/me/notification-previews",
            get(get_notification_previews).put(set_notification_previews),
        )
        .route(
            "/v1/agent-grants",
            get(list_agent_grants).post(create_agent_grant),
        )
        .route("/v1/agent-grants/{grant_id}", delete(revoke_agent_grant))
        .route(
            "/v1/mcp-authorizations/{authorization_id}",
            get(get_mcp_authorization),
        )
        .route(
            "/v1/mcp-authorizations/{authorization_id}/decide",
            post(decide_mcp_authorization),
        )
        .route("/v1/memberships", get(list_memberships).post(invite_member))
        .route(
            "/v1/memberships/{membership_id}",
            patch(change_membership_role).delete(remove_membership),
        )
        .route(
            "/v1/memberships/{membership_id}/accept",
            post(accept_membership),
        )
        .route("/v1/me/invitations", get(list_my_invitations))
        .route("/v1/audit", get(list_audit_events))
        .route(
            "/v1/organizations",
            get(list_organizations).post(create_organization),
        )
        .route("/v1/teams", get(list_teams).post(create_team))
        .route(
            "/v1/teams/{team_id}/members/{membership_id}",
            put(put_team_member).delete(remove_team_member),
        )
        .route(
            "/v1/mailbox-grants",
            get(list_mailbox_grants).post(create_mailbox_grant),
        )
        .route(
            "/v1/mailbox-grants/{grant_id}",
            delete(revoke_mailbox_grant),
        )
        .route("/v1/policies", get(list_policies).put(put_policy))
        .route("/v1/webhooks", get(list_webhooks).post(create_webhook))
        .route("/v1/webhooks/{webhook_id}", delete(delete_webhook))
        .route(
            "/v1/webhooks/{webhook_id}/rotate-secret",
            post(rotate_webhook_secret),
        )
        .route(
            "/v1/webhooks/{webhook_id}/deliveries",
            get(list_webhook_deliveries),
        )
        .route(
            "/v1/webhooks/{webhook_id}/deliveries/{delivery_id}/replay",
            post(replay_webhook_delivery),
        )
        .route("/v1/approvals", get(list_approvals).post(request_approval))
        .route("/v1/approvals/{approval_id}", get(get_approval))
        .route("/v1/approvals/{approval_id}/decide", post(decide_approval))
        .route("/v1/actions", post(create_action))
        .route("/v1/search", post(search_mail))
        .route("/v1/context", post(get_message_context))
        .route(
            "/v1/ai/requests",
            post(create_ai_request).layer(DefaultBodyLimit::max(MAX_AI_REQUEST_BODY)),
        )
        .route("/v1/ai/search", post(ai_search))
        .route("/v1/ai/consent", get(get_ai_consent).put(set_ai_consent))
        .route("/v1/ai/byok-keys", get(list_byok_keys))
        .route(
            "/v1/ai/byok-keys/{provider}",
            put(put_byok_key).delete(revoke_byok_key),
        )
        .route("/v1/credits", get(get_credits))
        .route(
            "/v1/telemetry/consent",
            get(get_telemetry_consent).put(set_telemetry_consent),
        )
        .route("/v1/telemetry/events", post(record_telemetry_event))
        .route("/v1/operator/metrics", get(get_operator_metrics))
        .route(
            "/v1/operator/ai/kill-switches",
            get(list_ai_kill_switches).post(change_ai_kill_switch),
        )
        .route("/v1/operations/{operation_id}", get(get_operation))
        .route(
            "/v1/operations/{operation_id}/cancel",
            post(cancel_operation),
        )
        .route(
            "/v1/drafts",
            post(create_draft).layer(DefaultBodyLimit::max(MAX_DRAFT_BODY)),
        )
        .route(
            "/v1/drafts/{draft_id}",
            get(get_draft)
                .delete(delete_draft)
                .merge(patch(update_draft).layer(DefaultBodyLimit::max(MAX_DRAFT_BODY))),
        )
        .route(
            "/v1/drafts/{draft_id}/attachments",
            post(add_draft_attachment).layer(DefaultBodyLimit::disable()),
        )
        .route("/v1/drafts/{draft_id}/send", post(send_draft))
        .route("/v1/live", get(live))
        .route("/v1/auth/authorize", get(authorize))
        .route("/v1/auth/callback", get(sign_in_callback))
        .route("/v1/auth/token", post(request_token))
        .route_layer(middleware::from_fn_with_state(state.clone(), agent_gate))
        .fallback(fallback)
        .layer(middleware::from_fn_with_state(state.clone(), record_errors))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .layer(middleware::from_fn(request_id))
        .layer(middleware::from_fn(move |req: Request, next: Next| {
            crate::cors::cors(cors_origins.clone(), req, next)
        }))
        .with_state(state)
}

/// Serves `router` on `listener` until the process ends. Handlers see the TCP peer as
/// `ConnectInfo<SocketAddr>` (per-source limits, P14.23).
pub async fn serve(listener: tokio::net::TcpListener, router: Router) -> std::io::Result<()> {
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await
}

/// Serves `router` on `listener` until `shutdown` resolves, then stops accepting and waits for in-flight requests
/// (graceful shutdown of the composition root, P5.16). Upgraded `WS /v1/live` sessions are not waited for.
pub async fn serve_until(
    listener: tokio::net::TcpListener,
    router: Router,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await
}
