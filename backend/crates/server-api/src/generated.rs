// SPDX-License-Identifier: AGPL-3.0-only
// generated from contracts/openapi.yaml by infra/scripts/openapi_gen.py — do not edit (I-16)
// Regenerate: npm run contracts:gen · check: npm run contracts:check
//! Wire types and a transport-agnostic client generated from `contracts/openapi.yaml` (I-16).
//!
//! The client is sans-IO: `<operation>_request` describes the HTTP request, the caller sends it with its
//! own transport, and `<operation>_decode` turns the response into the typed result or a [`ClientError`].

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

/// Version of the contract these types were generated from.
pub const API_VERSION: &str = "1.0.0";

/// Header names of the API conventions (blueprint §13.2).
pub mod headers {
    /// `ETag`
    pub const ETAG: &str = "ETag";
    /// `Idempotency-Key`
    pub const IDEMPOTENCY_KEY: &str = "Idempotency-Key";
    /// `If-Match`
    pub const IF_MATCH: &str = "If-Match";
    /// `Retry-After`
    pub const RETRY_AFTER: &str = "Retry-After";
    /// `X-Attachment-Name`
    pub const ATTACHMENT_NAME: &str = "X-Attachment-Name";
    /// `X-Attachment-Type`
    pub const ATTACHMENT_TYPE: &str = "X-Attachment-Type";
    /// `X-Organization-Id`
    pub const ORGANIZATION_ID: &str = "X-Organization-Id";
    /// `X-Request-Id`
    pub const REQUEST_ID: &str = "X-Request-Id";
}

/// Opaque correlation ID, e.g. req_123.
pub type RequestId = String;

/// Machine-readable error code. Status mapping (§13.2): 403 scope_required, 409 conflict, 410 cursor_expired, 422 invalid_policy, 429 rate_limited (with Retry-After), 503 provider_unavailable; plus 400 bad_request, 401 unauthorized, 401 step_up_required (re-authenticate, the session stays valid), 401 session_revoked (token endpoint only: the user ended this session, the client wipes its local data), 404 not_found, 409 waiting_for_sync (a scheduled send whose draft is not at the provider yet), 413 too_large (stream size limit), 500 internal, and for AI requests 403 ai_unavailable (AI off, not configured or no model can serve), 403 consent_required (no AI consent), 402 insufficient_credits and 409 needs_permission (another provider or model needs the user's permission), 409 owner_of_team (account deletion by the owner of a team organization that still has other members, KR44). New codes are additive; clients treat an unknown code by its status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ErrorCode {
    /// `bad_request`
    #[serde(rename = "bad_request")]
    BadRequest,
    /// `unauthorized`
    #[serde(rename = "unauthorized")]
    Unauthorized,
    /// `scope_required`
    #[serde(rename = "scope_required")]
    ScopeRequired,
    /// `not_found`
    #[serde(rename = "not_found")]
    NotFound,
    /// `conflict`
    #[serde(rename = "conflict")]
    Conflict,
    /// `cursor_expired`
    #[serde(rename = "cursor_expired")]
    CursorExpired,
    /// `invalid_policy`
    #[serde(rename = "invalid_policy")]
    InvalidPolicy,
    /// `rate_limited`
    #[serde(rename = "rate_limited")]
    RateLimited,
    /// `internal`
    #[serde(rename = "internal")]
    Internal,
    /// `provider_unavailable`
    #[serde(rename = "provider_unavailable")]
    ProviderUnavailable,
    /// `step_up_required`
    #[serde(rename = "step_up_required")]
    StepUpRequired,
    /// `session_revoked`
    #[serde(rename = "session_revoked")]
    SessionRevoked,
    /// `too_large`
    #[serde(rename = "too_large")]
    TooLarge,
    /// `waiting_for_sync`
    #[serde(rename = "waiting_for_sync")]
    WaitingForSync,
    /// `ai_unavailable`
    #[serde(rename = "ai_unavailable")]
    AiUnavailable,
    /// `consent_required`
    #[serde(rename = "consent_required")]
    ConsentRequired,
    /// `insufficient_credits`
    #[serde(rename = "insufficient_credits")]
    InsufficientCredits,
    /// `needs_permission`
    #[serde(rename = "needs_permission")]
    NeedsPermission,
    /// `owner_of_team`
    #[serde(rename = "owner_of_team")]
    OwnerOfTeam,
}

impl ErrorCode {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ErrorCode::BadRequest => "bad_request",
            ErrorCode::Unauthorized => "unauthorized",
            ErrorCode::ScopeRequired => "scope_required",
            ErrorCode::NotFound => "not_found",
            ErrorCode::Conflict => "conflict",
            ErrorCode::CursorExpired => "cursor_expired",
            ErrorCode::InvalidPolicy => "invalid_policy",
            ErrorCode::RateLimited => "rate_limited",
            ErrorCode::Internal => "internal",
            ErrorCode::ProviderUnavailable => "provider_unavailable",
            ErrorCode::StepUpRequired => "step_up_required",
            ErrorCode::SessionRevoked => "session_revoked",
            ErrorCode::TooLarge => "too_large",
            ErrorCode::WaitingForSync => "waiting_for_sync",
            ErrorCode::AiUnavailable => "ai_unavailable",
            ErrorCode::ConsentRequired => "consent_required",
            ErrorCode::InsufficientCredits => "insufficient_credits",
            ErrorCode::NeedsPermission => "needs_permission",
            ErrorCode::OwnerOfTeam => "owner_of_team",
        }
    }

    /// HTTP status of this code (blueprint §13.2 status map).
    pub const fn status(self) -> u16 {
        match self {
            ErrorCode::BadRequest => 400,
            ErrorCode::Unauthorized => 401,
            ErrorCode::ScopeRequired => 403,
            ErrorCode::NotFound => 404,
            ErrorCode::Conflict => 409,
            ErrorCode::CursorExpired => 410,
            ErrorCode::InvalidPolicy => 422,
            ErrorCode::RateLimited => 429,
            ErrorCode::Internal => 500,
            ErrorCode::ProviderUnavailable => 503,
            ErrorCode::StepUpRequired => 401,
            ErrorCode::SessionRevoked => 401,
            ErrorCode::TooLarge => 413,
            ErrorCode::WaitingForSync => 409,
            ErrorCode::AiUnavailable => 403,
            ErrorCode::ConsentRequired => 403,
            ErrorCode::InsufficientCredits => 402,
            ErrorCode::NeedsPermission => 409,
            ErrorCode::OwnerOfTeam => 409,
        }
    }
}

/// `ErrorBody` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorBody {
    /// `code`
    pub code: ErrorCode,
    /// Human-readable, never contains mail content or credentials.
    pub message: String,
    /// `retryable`
    pub retryable: bool,
    /// `request_id`
    pub request_id: RequestId,
}

/// Typed JSON error: {"error": {"code", "message", "retryable", "request_id"}}.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Error {
    /// `error`
    pub error: ErrorBody,
}

/// Server-side state of an asynchronous mutation. accepted never means delivered (provider_confirmed stays false until reconciled).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OperationStatus {
    /// `accepted`
    #[serde(rename = "accepted")]
    Accepted,
    /// `reconciled`
    #[serde(rename = "reconciled")]
    Reconciled,
    /// `conflict`
    #[serde(rename = "conflict")]
    Conflict,
    /// `failed`
    #[serde(rename = "failed")]
    Failed,
    /// `unknown_outcome`
    #[serde(rename = "unknown_outcome")]
    UnknownOutcome,
}

impl OperationStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            OperationStatus::Accepted => "accepted",
            OperationStatus::Reconciled => "reconciled",
            OperationStatus::Conflict => "conflict",
            OperationStatus::Failed => "failed",
            OperationStatus::UnknownOutcome => "unknown_outcome",
        }
    }
}

/// Returned by asynchronous mutations and GET /v1/operations/{id}. A send also carries its send_state (P8.16): reconciled only once seen in Sent; unknown_outcome when the provider may have delivered it (it becomes reconciled if its copy later shows up in Sent).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Operation {
    /// `operation_id`
    pub operation_id: String,
    /// `status`
    pub status: OperationStatus,
    /// `provider_confirmed`
    pub provider_confirmed: bool,
    /// `revision`
    pub revision: i64,
    /// `request_id`
    pub request_id: RequestId,
    /// `send_state`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_state: Option<SendState>,
    /// A scheduled send's chosen time (RFC 3339 UTC).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_at: Option<String>,
    /// Machine code of a send's last failure or pause: a provider error kind, draft_changed, or the reason a scheduled send was cancelled (plan_downgraded, credentials_revoked, account_disconnected).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_code: Option<String>,
}

/// `Health` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Health {
    /// `status`
    pub status: HealthStatus,
    /// Provider mode of the process, e.g. fake for the development stub.
    pub provider: String,
}

/// `InstanceIdentity` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InstanceIdentity {
    /// Display name of the instance shown during the handshake.
    pub name: String,
    /// True only for the official ToWhom cloud.
    pub official: bool,
}

/// `ApiVersions` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApiVersions {
    /// API version this server implements (semver, /v1 namespace).
    pub current: String,
    /// API minor versions this server still serves (current and previous).
    pub supported: Vec<String>,
}

/// Mobile push path (ADR-0013): official_relay (path A), operator_push (path B, self-built apps), none (path C, degraded background notifications).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MobilePushMode {
    /// `official_relay`
    #[serde(rename = "official_relay")]
    OfficialRelay,
    /// `operator_push`
    #[serde(rename = "operator_push")]
    OperatorPush,
    /// `none`
    #[serde(rename = "none")]
    None,
}

impl MobilePushMode {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            MobilePushMode::OfficialRelay => "official_relay",
            MobilePushMode::OperatorPush => "operator_push",
            MobilePushMode::None => "none",
        }
    }
}

/// `PushSupport` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PushSupport {
    /// The backend sends Web Push with its own VAPID key.
    pub web_push: bool,
    /// `mobile`
    pub mobile: MobilePushMode,
    /// The instance's own VAPID public key (uncompressed P-256 point, base64url, 87 characters) that a browser binds its Web Push subscription to (applicationServerKey). Present exactly when web_push is true (P16.05, ADR-0013).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vapid_public_key: Option<String>,
}

/// `Capabilities` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Capabilities {
    /// `instance`
    pub instance: InstanceIdentity,
    /// `api`
    pub api: ApiVersions,
    /// Feature flags this instance offers; additive, unknown values are ignored by clients.
    pub features: Vec<String>,
    /// `push`
    pub push: PushSupport,
}

/// personal (auto-created, exactly one member) or company.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OrganizationKind {
    /// `personal`
    #[serde(rename = "personal")]
    Personal,
    /// `company`
    #[serde(rename = "company")]
    Company,
}

impl OrganizationKind {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            OrganizationKind::Personal => "personal",
            OrganizationKind::Company => "company",
        }
    }
}

/// The caller's organization role (ADR-0010).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OrganizationRole {
    /// `owner`
    #[serde(rename = "owner")]
    Owner,
    /// `admin`
    #[serde(rename = "admin")]
    Admin,
    /// `member`
    #[serde(rename = "member")]
    Member,
}

impl OrganizationRole {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            OrganizationRole::Owner => "owner",
            OrganizationRole::Admin => "admin",
            OrganizationRole::Member => "member",
        }
    }
}

/// `OrganizationMembership` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrganizationMembership {
    /// `organization_id`
    pub organization_id: String,
    /// `kind`
    pub kind: OrganizationKind,
    /// Display name of the organization.
    pub name: String,
    /// `role`
    pub role: OrganizationRole,
}

/// A count limit of the plan. `max` is a hard limit; without it the plan has no limit and `soft_cap`, when present, is a fair-use soft cap that never blocks.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EntitlementLimit {
    /// `unlimited`
    pub unlimited: bool,
    /// `max`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<i64>,
    /// `soft_cap`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub soft_cap: Option<i64>,
}

/// active, or grace while a subscription is in its grace period.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EntitlementStatus {
    /// `active`
    #[serde(rename = "active")]
    Active,
    /// `grace`
    #[serde(rename = "grace")]
    Grace,
}

impl EntitlementStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            EntitlementStatus::Active => "active",
            EntitlementStatus::Grace => "grace",
        }
    }
}

/// subscription (the organization's live entitlement record) or default (the matrix's default plan).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EntitlementSource {
    /// `subscription`
    #[serde(rename = "subscription")]
    Subscription,
    /// `default`
    #[serde(rename = "default")]
    Default,
}

impl EntitlementSource {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            EntitlementSource::Subscription => "subscription",
            EntitlementSource::Default => "default",
        }
    }
}

/// `Entitlements` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entitlements {
    /// `organization_id`
    pub organization_id: String,
    /// Plan ID of the instance's plan matrix (e.g. free, pro, ai).
    pub plan: String,
    /// `status`
    pub status: EntitlementStatus,
    /// `source`
    pub source: EntitlementSource,
    /// Version of the plan matrix the values come from.
    pub config_version: i64,
    /// The values are proposals awaiting confirmation, not final.
    pub provisional: bool,
    /// Built-in classification; always true and identical on every plan.
    pub classification: bool,
    /// `mailboxes`
    pub mailboxes: EntitlementLimit,
    /// `custom_smart_boxes`
    pub custom_smart_boxes: EntitlementLimit,
    /// Bring-your-own-key AI.
    pub byok_ai: bool,
    /// The plan includes managed AI credits (amounts come from the credit ledger).
    pub managed_ai_credits: bool,
    /// Named REST / MCP / webhook limit tier of the plan.
    pub api_tier: String,
    /// Length of the plan's AI trial in days, when it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_trial_days: Option<i64>,
}

/// `Me` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Me {
    /// `user_id`
    pub user_id: String,
    /// UI locale of the user.
    pub locale: String,
    /// The organization this request acted in.
    pub organization_id: String,
    /// Every organization the caller is an active member of.
    pub organizations: Vec<OrganizationMembership>,
}

/// `AccountKind` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AccountKind {
    /// `personal`
    #[serde(rename = "personal")]
    Personal,
    /// `shared`
    #[serde(rename = "shared")]
    Shared,
    /// `delegated`
    #[serde(rename = "delegated")]
    Delegated,
}

impl AccountKind {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AccountKind::Personal => "personal",
            AccountKind::Shared => "shared",
            AccountKind::Delegated => "delegated",
        }
    }
}

/// `MailProtocol` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MailProtocol {
    /// `imap`
    #[serde(rename = "imap")]
    Imap,
    /// `jmap`
    #[serde(rename = "jmap")]
    Jmap,
}

impl MailProtocol {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            MailProtocol::Imap => "imap",
            MailProtocol::Jmap => "jmap",
        }
    }
}

/// `ConnectionState` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ConnectionState {
    /// `pending`
    #[serde(rename = "pending")]
    Pending,
    /// `connected`
    #[serde(rename = "connected")]
    Connected,
    /// `degraded`
    #[serde(rename = "degraded")]
    Degraded,
    /// `auth_required`
    #[serde(rename = "auth_required")]
    AuthRequired,
    /// `disabled`
    #[serde(rename = "disabled")]
    Disabled,
}

impl ConnectionState {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ConnectionState::Pending => "pending",
            ConnectionState::Connected => "connected",
            ConnectionState::Degraded => "degraded",
            ConnectionState::AuthRequired => "auth_required",
            ConnectionState::Disabled => "disabled",
        }
    }
}

/// `AccountSummary` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountSummary {
    /// `account_id`
    pub account_id: String,
    /// `kind`
    pub kind: AccountKind,
    /// `protocol`
    pub protocol: MailProtocol,
    /// `provider_preset`
    pub provider_preset: String,
    /// `connection_state`
    pub connection_state: ConnectionState,
    /// `revision`
    pub revision: i64,
    /// The largest message this mailbox sends, in octets of the encoded message (base64 adds about a third to a file), when it is known: the provider's documented limit or the one its server announces, whichever is smaller.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_limit_bytes: Option<i64>,
}

/// `AccountList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountList {
    /// `accounts`
    pub accounts: Vec<AccountSummary>,
}

/// `FolderRole` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum FolderRole {
    /// `inbox`
    #[serde(rename = "inbox")]
    Inbox,
    /// `sent`
    #[serde(rename = "sent")]
    Sent,
    /// `drafts`
    #[serde(rename = "drafts")]
    Drafts,
    /// `trash`
    #[serde(rename = "trash")]
    Trash,
    /// `junk`
    #[serde(rename = "junk")]
    Junk,
    /// `archive`
    #[serde(rename = "archive")]
    Archive,
    /// `all`
    #[serde(rename = "all")]
    All,
    /// `flagged`
    #[serde(rename = "flagged")]
    Flagged,
    /// `important`
    #[serde(rename = "important")]
    Important,
}

impl FolderRole {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            FolderRole::Inbox => "inbox",
            FolderRole::Sent => "sent",
            FolderRole::Drafts => "drafts",
            FolderRole::Trash => "trash",
            FolderRole::Junk => "junk",
            FolderRole::Archive => "archive",
            FolderRole::All => "all",
            FolderRole::Flagged => "flagged",
            FolderRole::Important => "important",
        }
    }
}

/// `FolderMeta` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderMeta {
    /// `folder_id`
    pub folder_id: String,
    /// Provider folder name.
    pub name: String,
    /// The 1 to 64 names from the root to this folder's own name, as the provider lists them (P24.02). Absent = not known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<Vec<String>>,
    /// `role`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<FolderRole>,
    /// `revision`
    pub revision: i64,
}

/// `MessageFlags` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageFlags {
    /// `seen`
    pub seen: bool,
    /// `flagged`
    pub flagged: bool,
    /// `answered`
    pub answered: bool,
    /// `draft`
    pub draft: bool,
}

/// Metadata of one message: IDs, time, flags, size and locations, and the caller's classification once there is one. Never a body, snippet, subject or address (I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageMeta {
    /// `message_id`
    pub message_id: String,
    /// `thread_id`
    pub thread_id: String,
    /// RFC 3339 UTC.
    pub received_at: String,
    /// `flags`
    pub flags: MessageFlags,
    /// `size`
    pub size: i64,
    /// `revision`
    pub revision: i64,
    /// `folder_ids`
    pub folder_ids: Vec<String>,
    /// `classification`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification: Option<MessageClassification>,
    /// Where the caller put the message by hand (P25.04): the ID of one of their own folders, or `primary`; absent = nowhere. In the snapshot only, and only for the caller's own session, never for an agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placement: Option<String>,
}

/// The caller's classification of one message after overrides, as sync delivers it (P10.10): labels and short codes only, never text (I-06). Per caller: another member never receives it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageClassification {
    /// `decision`
    pub decision: ImportanceDecision,
    /// At most 16 reason codes; none when not_important.
    pub reasons: Vec<String>,
    /// `provenance`
    pub provenance: Provenance,
    /// The model's calibrated important probability; absent while pending or uncalibrated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    /// Model that classified the message; absent while no model has decided it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_version: Option<String>,
    /// Message revision the decision belongs to.
    pub message_revision: i64,
    /// The caller's current Screener choice for the message's From sender; none = no choice (a cleared one).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screener: Option<MessageClassificationScreener>,
    /// Taxonomy v1 categories of the message for the caller (P10.11, Smart box groups): the caller's newest category correction, else the model's categories at the calibration record's category cut-off. Absent while not decided (pending, uncalibrated, or no measured category cut-off); empty = in no category.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub categories: Option<Vec<MessageClassificationCategoriesItem>>,
    /// `category_provenance`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category_provenance: Option<Provenance>,
}

/// `Snapshot` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Snapshot {
    /// `account`
    pub account: AccountSummary,
    /// Live folders of the account on the first page; empty on later pages.
    pub folders: Vec<FolderMeta>,
    /// Live messages, newest first.
    pub messages: Vec<MessageMeta>,
    /// Change-feed cursor taken before the first page; follow /changes from it after the last page.
    pub cursor: String,
    /// Token of the next page; absent on the last page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_page_token: Option<String>,
}

/// `ChangeValueType` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ChangeValueType {
    /// `id`
    #[serde(rename = "id")]
    Id,
    /// `count`
    #[serde(rename = "count")]
    Count,
    /// `flag`
    #[serde(rename = "flag")]
    Flag,
    /// `code`
    #[serde(rename = "code")]
    Code,
}

impl ChangeValueType {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ChangeValueType::Id => "id",
            ChangeValueType::Count => "count",
            ChangeValueType::Flag => "flag",
            ChangeValueType::Code => "code",
        }
    }
}

/// One allowlisted field of a change payload (IDs, counts, flags, static codes; never content).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChangeField {
    /// `key`
    pub key: String,
    /// `type`
    pub r#type: ChangeValueType,
    /// The value as text (a UUID, a decimal count, true/false or a code).
    pub value: String,
}

/// `Change` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Change {
    /// Position in the account's feed; gaps are allowed.
    pub seq: i64,
    /// Stable event ID; clients ignore duplicates.
    pub event_id: String,
    /// Kind code, e.g. message.created, message.flags, folder.deleted, priority.updated (the caller's classification of the message `entity_id` moved; it carries `classification`), placements.updated (the caller put messages into own folders or took them out; it carries `placements`), user_folders.updated (the caller's own folders changed; read them again). The last two reach the caller's own sessions only. Clients ignore unknown kinds.
    pub kind: String,
    /// `entity_id`
    pub entity_id: String,
    /// `entity_revision`
    pub entity_revision: i64,
    /// `fields`
    pub fields: Vec<ChangeField>,
    /// `classification`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification: Option<MessageClassification>,
    /// Only for placements.updated; where these messages are now. A deleted message is left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placements: Option<Vec<FolderPlacement>>,
}

/// The user's offline-scope choice for one account.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BackfillPlanRequest {
    /// Start of the recent window (RFC 3339).
    pub recent_since: String,
    /// Start of the older history to fetch (RFC 3339), before recent_since; absent = none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_since: Option<String>,
    /// Also fetch the rest of the archive.
    pub full_archive: bool,
}

/// `BackfillControlRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BackfillControlRequest {
    /// The desired run state.
    pub status: BackfillControlRequestStatus,
}

/// A history backfill: plan, stage and counters only. Bodies are fetched transiently for backend work and never stored (I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Backfill {
    /// `account_id`
    pub account_id: String,
    /// none = the account has no backfill; failed = it gave up.
    pub status: BackfillStatus,
    /// The plan's recent window start; absent when status is none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recent_since: Option<String>,
    /// The plan's history start, when chosen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_since: Option<String>,
    /// The plan includes the full archive; absent when status is none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_archive: Option<bool>,
    /// The stage being fetched, while running or paused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<BackfillStage>,
    /// Items handled in the stage.
    pub stage_done: i64,
    /// Synced items in the stage.
    pub stage_total: i64,
    /// `stages_done`
    pub stages_done: i64,
    /// `stages_total`
    pub stages_total: i64,
    /// Bodies fetched so far.
    pub fetched: i64,
    /// Items skipped because they are gone at the provider.
    pub skipped: i64,
}

/// `ChangePage` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChangePage {
    /// `changes`
    pub changes: Vec<Change>,
    /// Cursor to continue from (also for WS /v1/live subscribe).
    pub next_cursor: String,
    /// `has_more`
    pub has_more: bool,
}

/// Desired-state action: set_read and set_flagged take `value`; move takes `target_folder_id` and may take `also_folder_ids` and `from_folder_id`; archive and trash take none of them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MailActionKind {
    /// `set_read`
    #[serde(rename = "set_read")]
    SetRead,
    /// `set_flagged`
    #[serde(rename = "set_flagged")]
    SetFlagged,
    /// `archive`
    #[serde(rename = "archive")]
    Archive,
    /// `move`
    #[serde(rename = "move")]
    Move,
    /// `trash`
    #[serde(rename = "trash")]
    Trash,
}

impl MailActionKind {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            MailActionKind::SetRead => "set_read",
            MailActionKind::SetFlagged => "set_flagged",
            MailActionKind::Archive => "archive",
            MailActionKind::Move => "move",
            MailActionKind::Trash => "trash",
        }
    }
}

/// `MailActionRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MailActionRequest {
    /// `account_id`
    pub account_id: String,
    /// `action`
    pub action: MailActionKind,
    /// 1–100 distinct message IDs of the account.
    pub message_ids: Vec<String>,
    /// Desired flag state for set_read / set_flagged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<bool>,
    /// Destination folder for move.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_folder_id: Option<String>,
    /// Only for move: 1–100 distinct further folders of the account, besides `target_folder_id`, that the message is in afterwards (the undo of a move names the folders the message had). A JMAP account sets exactly these folders and `target_folder_id`; an IMAP account moves to `target_folder_id` alone. A folder deleted since is left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub also_folder_ids: Option<Vec<String>>,
    /// Only for move: a folder of the account, not one of the others named here, that the message is not in afterwards. It matters where folders are labels (Gmail), because a move keeps the other labels there: the undo of a move to a label names that label. Without a visible All Mail folder or IMAP MOVE it cannot be taken away, and the operation fails. Elsewhere the message leaves its folder with the move. A folder deleted since is left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_folder_id: Option<String>,
}

/// How the mailbox signs in: password or app_password send the credential with the request (vault, I-10); oauth2 starts the provider's OAuth flow instead.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum CredentialMethod {
    /// `password`
    #[serde(rename = "password")]
    Password,
    /// `app_password`
    #[serde(rename = "app_password")]
    AppPassword,
    /// `oauth2`
    #[serde(rename = "oauth2")]
    Oauth2,
}

impl CredentialMethod {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            CredentialMethod::Password => "password",
            CredentialMethod::AppPassword => "app_password",
            CredentialMethod::Oauth2 => "oauth2",
        }
    }
}

/// `ConnectAccountRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConnectAccountRequest {
    /// Preset key (docs/architecture/providers.md#provider-presets), e.g. icloud, outlook_com, other.
    pub provider_preset: String,
    /// `protocol`
    pub protocol: MailProtocol,
    /// `kind`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<AccountKind>,
    /// Login address; stored only field-encrypted with a keyed lookup hash, never returned.
    pub email: String,
    /// `auth_method`
    pub auth_method: CredentialMethod,
    /// Password or app password; required for those methods, refused for oauth2. Write-only: stored only in the encrypted vault, never returned, logged or echoed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    /// `servers`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servers: Option<AccountServers>,
}

/// `RenewAccountCredentialRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RenewAccountCredentialRequest {
    /// `auth_method`
    pub auth_method: CredentialMethod,
    /// The new password or app password. Write-only: stored only in the encrypted vault, never returned, logged or echoed.
    pub secret: String,
}

/// The new credential is stored; the provider has not been asked yet.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountCredentialStored {
    /// `account_id`
    pub account_id: String,
    /// `connection_state`
    pub connection_state: ConnectionState,
}

/// `DiscoverAccountRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DiscoverAccountRequest {
    /// The login address whose domain is looked up; never stored or logged.
    pub email: String,
}

/// preset = connect with provider_preset (its own settings); jmap = preset other with servers.jmap; imap = preset other with servers.imap and, when found, servers.smtp.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum DiscoveryResult {
    /// `preset`
    #[serde(rename = "preset")]
    Preset,
    /// `jmap`
    #[serde(rename = "jmap")]
    Jmap,
    /// `imap`
    #[serde(rename = "imap")]
    Imap,
}

impl DiscoveryResult {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            DiscoveryResult::Preset => "preset",
            DiscoveryResult::Jmap => "jmap",
            DiscoveryResult::Imap => "imap",
        }
    }
}

/// How the result was found: known_domain (a preset's own domain), mx_record, srv, well_known (the JMAP well-known URL answered) or guess (conventional host names, not looked up).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum DiscoverySource {
    /// `known_domain`
    #[serde(rename = "known_domain")]
    KnownDomain,
    /// `mx_record`
    #[serde(rename = "mx_record")]
    MxRecord,
    /// `srv`
    #[serde(rename = "srv")]
    Srv,
    /// `well_known`
    #[serde(rename = "well_known")]
    WellKnown,
    /// `guess`
    #[serde(rename = "guess")]
    Guess,
}

impl DiscoverySource {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            DiscoverySource::KnownDomain => "known_domain",
            DiscoverySource::MxRecord => "mx_record",
            DiscoverySource::Srv => "srv",
            DiscoverySource::WellKnown => "well_known",
            DiscoverySource::Guess => "guess",
        }
    }
}

/// `AccountDiscovery` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountDiscovery {
    /// `result`
    pub result: DiscoveryResult,
    /// The preset key to connect with (the found preset, or other for jmap / imap).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_preset: Option<String>,
    /// `source`
    pub source: DiscoverySource,
    /// The user must confirm the hosts before a password is sent to them.
    pub confirm: bool,
    /// `servers`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servers: Option<AccountServers>,
}

/// Servers the user names (P8.25), accepted only for a per-server preset (stalwart, thundermail, other) and required for other; a fixed-endpoint preset refuses them (400). An imap account names imap and smtp (submission) and no jmap; a jmap account names jmap only. TLS only (no plaintext mode), never SMTP port 25, hosts in DNS (A-label) or IP-literal form; every host still passes the server's SSRF guard at connect time. Stored field-encrypted with the account and never returned; part of the compared idempotent payload. A stalwart or thundermail account without servers uses https://<address domain>/.well-known/jmap.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountServers {
    /// `imap`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imap: Option<MailServer>,
    /// `smtp`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smtp: Option<MailServer>,
    /// `jmap`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jmap: Option<JmapServerSetting>,
}

/// An IMAP or SMTP submission server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MailServer {
    /// DNS name (A-label form) or IP literal; also the TLS server name.
    pub host: String,
    /// `port`
    pub port: i64,
    /// `security`
    pub security: TlsMode,
}

/// implicit_tls = TLS from the first byte (993 / 465); starttls = STARTTLS before anything else.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TlsMode {
    /// `implicit_tls`
    #[serde(rename = "implicit_tls")]
    ImplicitTls,
    /// `starttls`
    #[serde(rename = "starttls")]
    Starttls,
}

impl TlsMode {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            TlsMode::ImplicitTls => "implicit_tls",
            TlsMode::Starttls => "starttls",
        }
    }
}

/// A JMAP server: either session_url (an https session URL without credentials) or host (with an optional port, default 443) for https://<host>[:port]/.well-known/jmap; exactly one of session_url and host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JmapServerSetting {
    /// `session_url`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_url: Option<String>,
    /// `host`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// `port`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<i64>,
}

/// What the client does next; none = wait for the connection state, oauth_authorization = run OAuth.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ConnectNextStep {
    /// `none`
    #[serde(rename = "none")]
    None,
    /// `oauth_authorization`
    #[serde(rename = "oauth_authorization")]
    OauthAuthorization,
}

impl ConnectNextStep {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ConnectNextStep::None => "none",
            ConnectNextStep::OauthAuthorization => "oauth_authorization",
        }
    }
}

/// `ConnectedAccount` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConnectedAccount {
    /// `account`
    pub account: AccountSummary,
    /// `next`
    pub next: ConnectNextStep,
}

/// What the disconnect cascade removed (counts only).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountDisconnected {
    /// `account_id`
    pub account_id: String,
    /// A vault credential existed and was deleted.
    pub credential_deleted: bool,
    /// Queued or running jobs and scheduled sends of the account that were cancelled.
    pub jobs_cancelled: i64,
    /// Agent grants that lost the account (revoked when it was their only account).
    pub agent_grants_changed: i64,
    /// Webhook endpoints that lost the account (disabled when it was their only account).
    pub webhook_endpoints_changed: i64,
}

/// `AccountOAuthAuthorizeRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountOAuthAuthorizeRequest {
    /// The client's exact registered redirect URI the callback returns to (loopback any port).
    pub redirect_uri: String,
    /// The client's own opaque state, returned unchanged with the result.
    pub state: String,
}

/// connect = first authorization; reconnect = the grant died, sign in the same mailbox again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OAuthPurpose {
    /// `connect`
    #[serde(rename = "connect")]
    Connect,
    /// `reconnect`
    #[serde(rename = "reconnect")]
    Reconnect,
}

impl OAuthPurpose {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            OAuthPurpose::Connect => "connect",
            OAuthPurpose::Reconnect => "reconnect",
        }
    }
}

/// `AccountOAuthAuthorization` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountOAuthAuthorization {
    /// The provider's authorization URL; open it in the system browser.
    pub authorization_url: String,
    /// `purpose`
    pub purpose: OAuthPurpose,
    /// Seconds the authorization stays usable.
    pub expires_in: i64,
}

/// authorization_code redeems a one-time code; refresh_token rotates a refresh token.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TokenGrantType {
    /// `authorization_code`
    #[serde(rename = "authorization_code")]
    AuthorizationCode,
    /// `refresh_token`
    #[serde(rename = "refresh_token")]
    RefreshToken,
}

impl TokenGrantType {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            TokenGrantType::AuthorizationCode => "authorization_code",
            TokenGrantType::RefreshToken => "refresh_token",
        }
    }
}

/// authorization_code needs code, code_verifier and redirect_uri; refresh_token needs refresh_token. Secrets are never logged or echoed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TokenRequest {
    /// `grant_type`
    pub grant_type: TokenGrantType,
    /// `code`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// `code_verifier`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_verifier: Option<String>,
    /// `redirect_uri`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redirect_uri: Option<String>,
    /// `refresh_token`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
}

/// `TokenType` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TokenType {
    /// `Bearer`
    #[serde(rename = "Bearer")]
    Bearer,
}

impl TokenType {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            TokenType::Bearer => "Bearer",
        }
    }
}

/// A token pair. The access token is short-lived; the refresh token rotates on every use.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TokenResponse {
    /// `access_token`
    pub access_token: String,
    /// `token_type`
    pub token_type: TokenType,
    /// Seconds until the access token expires.
    pub expires_in: i64,
    /// `refresh_token`
    pub refresh_token: String,
    /// Seconds until the refresh token expires (never beyond the session's absolute expiry).
    pub refresh_expires_in: i64,
}

/// One live session of the caller, as listed to its user (P12.07).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeviceSession {
    /// `session_id`
    pub session_id: String,
    /// The installation ID the device reported at sign-in.
    pub device_id: String,
    /// web, windows, macos, linux, ios or android, as reported at sign-in.
    pub platform: String,
    /// Last identity-provider authentication (RFC 3339 UTC); the creation time of the session when the provider named no authentication time (such a session never passes a step-up, P20.15).
    pub authenticated_at: String,
    /// Last token refresh of the session; absent before the first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<String>,
    /// Absolute expiry of the session.
    pub expires_at: String,
    /// The session of the token that made this request.
    pub current: bool,
}

/// `SessionList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionList {
    /// `sessions`
    pub sessions: Vec<DeviceSession>,
}

/// `SessionRevoked` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionRevoked {
    /// `session_id`
    pub session_id: String,
    /// The revoked session was the requesting one (this device is now signed out).
    pub current: bool,
}

/// The channel a device's wake-ups go through (web → web_push, ios → apns, android → fcm).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PushChannel {
    /// `web_push`
    #[serde(rename = "web_push")]
    WebPush,
    /// `apns`
    #[serde(rename = "apns")]
    Apns,
    /// `fcm`
    #[serde(rename = "fcm")]
    Fcm,
}

impl PushChannel {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            PushChannel::WebPush => "web_push",
            PushChannel::Apns => "apns",
            PushChannel::Fcm => "fcm",
        }
    }
}

/// A device's push address. `web_push`: the browser's `PushSubscription` — an https `endpoint` (at most 2048 characters) and the `p256dh` (65-byte uncompressed P-256 key) and `auth` (16 bytes) keys, base64url. `apns` / `fcm`: the device `token`. Fields of another channel are refused.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PushSubscription {
    /// `channel`
    pub channel: PushChannel,
    /// `endpoint`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    /// `p256dh`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p256dh: Option<String>,
    /// `auth`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<String>,
    /// `token`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

/// `PushRegistration` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PushRegistration {
    /// The device platform (web, ios or android); it decides the only accepted channel.
    pub platform: String,
    /// `subscription`
    pub subscription: PushSubscription,
}

/// `PushRegistered` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PushRegistered {
    /// `device_id`
    pub device_id: String,
    /// `channel`
    pub channel: PushChannel,
}

/// `PushUnregistered` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PushUnregistered {
    /// `device_id`
    pub device_id: String,
}

/// The member's choice for sender and subject on the lock screen (default not granted).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NotificationPreviews {
    /// `granted`
    pub granted: bool,
    /// false when an organization policy keeps every push opaque.
    pub allowed_by_policy: bool,
    /// Version of the consent text the choice refers to.
    pub version: String,
}

/// `NotificationPreviewsChange` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NotificationPreviewsChange {
    /// true grants, false withdraws.
    pub granted: bool,
}

/// The one surface an agent token is valid on (P14.02).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AgentAudience {
    /// `rest`
    #[serde(rename = "rest")]
    Rest,
    /// `mcp`
    #[serde(rename = "mcp")]
    Mcp,
}

impl AgentAudience {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AgentAudience::Rest => "rest",
            AgentAudience::Mcp => "mcp",
        }
    }
}

/// invited (waiting for the invitee to accept; grants nothing), active, suspended, or removed (answered only by removeMembership).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MembershipStatus {
    /// `invited`
    #[serde(rename = "invited")]
    Invited,
    /// `active`
    #[serde(rename = "active")]
    Active,
    /// `suspended`
    #[serde(rename = "suspended")]
    Suspended,
    /// `removed`
    #[serde(rename = "removed")]
    Removed,
}

impl MembershipStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            MembershipStatus::Invited => "invited",
            MembershipStatus::Active => "active",
            MembershipStatus::Suspended => "suspended",
            MembershipStatus::Removed => "removed",
        }
    }
}

/// A role an owner or admin can give (the owner role is not assigned through the API).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AssignableRole {
    /// `admin`
    #[serde(rename = "admin")]
    Admin,
    /// `member`
    #[serde(rename = "member")]
    Member,
}

impl AssignableRole {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AssignableRole::Admin => "admin",
            AssignableRole::Member => "member",
        }
    }
}

/// One membership of the organization (P14.01, KR40). Product IDs only, never an address.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Membership {
    /// `membership_id`
    pub membership_id: String,
    /// The member's product user ID.
    pub user_id: String,
    /// `role`
    pub role: OrganizationRole,
    /// `status`
    pub status: MembershipStatus,
    /// The membership that invited this one; absent for owners and earlier memberships.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invited_by_membership_id: Option<String>,
    /// `created_at`
    pub created_at: String,
    /// `revision`
    pub revision: i64,
}

/// `MembershipList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MembershipList {
    /// `memberships`
    pub memberships: Vec<Membership>,
}

/// Whom to invite (P14.01, KR40).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MemberInvite {
    /// The invitee's product user ID, copied from their getMe.
    pub user_id: String,
    /// `role`
    pub role: AssignableRole,
}

/// `MembershipRoleChange` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MembershipRoleChange {
    /// `role`
    pub role: AssignableRole,
}

/// One open invitation of the caller (P14.01, KR40).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Invitation {
    /// `membership_id`
    pub membership_id: String,
    /// `organization_id`
    pub organization_id: String,
    /// `organization_name`
    pub organization_name: String,
    /// `role`
    pub role: OrganizationRole,
    /// `invited_at`
    pub invited_at: String,
}

/// `InvitationList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InvitationList {
    /// `invitations`
    pub invitations: Vec<Invitation>,
}

/// `AuditActorType` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuditActorType {
    /// `user`
    #[serde(rename = "user")]
    User,
    /// `agent`
    #[serde(rename = "agent")]
    Agent,
    /// `automation`
    #[serde(rename = "automation")]
    Automation,
    /// `system`
    #[serde(rename = "system")]
    System,
}

impl AuditActorType {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AuditActorType::User => "user",
            AuditActorType::Agent => "agent",
            AuditActorType::Automation => "automation",
            AuditActorType::System => "system",
        }
    }
}

/// `AuditOutcome` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuditOutcome {
    /// `allowed`
    #[serde(rename = "allowed")]
    Allowed,
    /// `denied`
    #[serde(rename = "denied")]
    Denied,
    /// `succeeded`
    #[serde(rename = "succeeded")]
    Succeeded,
    /// `failed`
    #[serde(rename = "failed")]
    Failed,
}

impl AuditOutcome {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AuditOutcome::Allowed => "allowed",
            AuditOutcome::Denied => "denied",
            AuditOutcome::Succeeded => "succeeded",
            AuditOutcome::Failed => "failed",
        }
    }
}

/// One immutable audit event (ADR-0010); metadata only, never content (I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AuditEvent {
    /// `event_id`
    pub event_id: String,
    /// `actor_type`
    pub actor_type: AuditActorType,
    /// The acting user, agent grant or automation policy; absent for the system.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_id: Option<String>,
    /// Dotted action name, e.g. `membership.invite`.
    pub action: String,
    /// Target reference `<kind>:<uuid>`, when the event has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// `outcome`
    pub outcome: AuditOutcome,
    /// `policy_version`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_version: Option<i64>,
    /// `approval_id`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    /// `request_id`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// `at`
    pub at: String,
}

/// `FolderList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderList {
    /// Live provider folders of the account, ordered by ID.
    pub folders: Vec<FolderMeta>,
}

/// `MessageList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageList {
    /// `account_id`
    pub account_id: String,
    /// Live messages, newest first.
    pub messages: Vec<MessageMeta>,
    /// Opaque token of the next (older) page; absent on the last page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_page_token: Option<String>,
}

/// One conversation (metadata only, I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ThreadPage {
    /// `thread_id`
    pub thread_id: String,
    /// `account_id`
    pub account_id: String,
    /// RFC 3339 UTC.
    pub last_activity_at: String,
    /// How certain the threading is (ADR-0006).
    pub confidence: ThreadPageConfidence,
    /// `status`
    pub status: ThreadPageStatus,
    /// `revision`
    pub revision: i64,
    /// Live messages of the thread, oldest first.
    pub messages: Vec<MessageMeta>,
    /// Opaque token of the next (newer) page; absent on the last page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_page_token: Option<String>,
}

/// One event as the webhook envelope carries it (docs/api/webhooks.md): stable ID (the consumer's dedupe key), type, schema version, time, the account it is about, sequence and metadata only (I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Event {
    /// `id`
    pub id: String,
    /// One of the webhook event types (e.g. message.received, approval.decided).
    pub r#type: String,
    /// `schema_version`
    pub schema_version: i64,
    /// RFC 3339 UTC.
    pub occurred_at: String,
    /// The account the event is about; absent for an account-less event.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    /// Monotonic within the organization; gaps allowed.
    pub sequence: i64,
    /// The type's metadata object as JSON text, exactly the envelope's `data` (IDs, revisions, codes, flags, times; never content).
    pub data: String,
}

/// `EventPage` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventPage {
    /// Events in ascending sequence.
    pub events: Vec<Event>,
    /// Cursor to continue from (the same cursor again when nothing new was found).
    pub next_cursor: String,
    /// More events exist after next_cursor.
    pub has_more: bool,
}

/// `AuditEventList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AuditEventList {
    /// `events`
    pub events: Vec<AuditEvent>,
    /// Opaque token of the next (older) page; absent on the last page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_page_token: Option<String>,
}

/// An agent grant to issue (P14.02).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentGrantCreate {
    /// The agent's name, shown to the member.
    pub principal_id: String,
    /// `audience`
    pub audience: AgentAudience,
    /// 1-64 scopes, listed explicitly, each once. Grantable: profile:read, accounts:read, sync:read, mail:metadata, mail:body, mail:raw, mail:attachments, mail:search, mail:context, mail:draft, mail:modify, boxes:read, boxes:write, operation:read, ai:read, ai:invoke, events:read, approvals:read; high-risk (by name only, approval per action): mail:send, mail:delete, mail:attachments:forward, mail:recipients:new, mail:send:bulk.
    pub scopes: Vec<String>,
    /// 1-50 accounts, each once.
    pub account_ids: Vec<String>,
    /// Optional expiry (RFC 3339, in the future).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

/// One agent grant as listed to its member; never the token (P14.02).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentGrant {
    /// `grant_id`
    pub grant_id: String,
    /// `principal_id`
    pub principal_id: String,
    /// `audience`
    pub audience: AgentAudience,
    /// `scopes`
    pub scopes: Vec<String>,
    /// `account_ids`
    pub account_ids: Vec<String>,
    /// `expires_at`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    /// When it was revoked; absent while live.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<String>,
    /// `created_at`
    pub created_at: String,
    /// `revision`
    pub revision: i64,
}

/// `AgentGrantList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentGrantList {
    /// `grants`
    pub grants: Vec<AgentGrant>,
}

/// `AgentGrantIssued` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentGrantIssued {
    /// `grant`
    pub grant: AgentGrant,
    /// The bearer token (shown once; only its hash is stored).
    pub token: String,
}

/// A pending MCP client authorization as the consent screen shows it (P14.12).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McpAuthorization {
    /// The client's own name, as it registered it (unverified).
    pub client_name: String,
    /// Where the code goes.
    pub redirect_uri: String,
    /// The scopes the client asked for (empty when it named none).
    pub requested_scopes: Vec<String>,
    /// The scopes the member may approve.
    pub grantable_scopes: Vec<String>,
    /// The MCP endpoint the client named (RFC 8707), if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
    /// `expires_at`
    pub expires_at: String,
}

/// The member's decision on an MCP client authorization (P14.12).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McpAuthorizationDecision {
    /// `decision`
    pub decision: McpAuthorizationDecisionDecision,
    /// With approve, 1-64 scopes among the request's grantable scopes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<String>>,
    /// With approve, 1-50 accounts, each once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_ids: Option<Vec<String>>,
    /// Optional expiry of the grant (RFC 3339, in the future).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

/// `McpAuthorizationRedirect` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McpAuthorizationRedirect {
    /// The client redirect URI with `code` or `error`, `state` and `iss`.
    pub redirect_to: String,
}

/// A webhook endpoint to register (P14.05).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebhookCreate {
    /// The endpoint URL (https; stored encrypted). It may carry a path token.
    pub url: String,
    /// 1-15 event types, each once: message.received, message.classified, message.updated, message.deleted, message.sent, message.submission_failed, thread.updated, thread.reply_received, account.sync_state_changed, grant.revoked, approval.requested, approval.decided, automation.completed, automation.blocked, box.updated.
    pub event_types: Vec<String>,
    /// Optional 1-50 accounts the endpoint is limited to; absent = every account the caller can read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_ids: Option<Vec<String>>,
}

/// One webhook endpoint as listed to its owner; never the secret (P14.05).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Webhook {
    /// `webhook_id`
    pub webhook_id: String,
    /// `url`
    pub url: String,
    /// `event_types`
    pub event_types: Vec<String>,
    /// The accounts it is limited to; absent = every account the owner can read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_ids: Option<Vec<String>>,
    /// False once it lost its last account (disconnect); nothing is delivered then.
    pub enabled: bool,
    /// The agent grant that created it, if an agent did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_grant_id: Option<String>,
    /// When it answered the validation challenge.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_at: Option<String>,
    /// `secret_rotated_at`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_rotated_at: Option<String>,
    /// Until when the previous secret still signs after a rotation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_secret_expires_at: Option<String>,
    /// `created_at`
    pub created_at: String,
    /// `revision`
    pub revision: i64,
}

/// `WebhookList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebhookList {
    /// `webhooks`
    pub webhooks: Vec<Webhook>,
}

/// `WebhookWithSecret` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebhookWithSecret {
    /// `webhook`
    pub webhook: Webhook,
    /// The signing secret `whsec_…` (shown once; HMAC-SHA256 key of the `ToWhom-Signature` header).
    pub secret: String,
}

/// State of one delivery (P14.05): pending (due), delivering (in flight), delivered (2xx), failed (will be retried), dead (attempts used up; replay to retry), skipped (the scope re-check refused it).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum WebhookDeliveryStatus {
    /// `pending`
    #[serde(rename = "pending")]
    Pending,
    /// `delivering`
    #[serde(rename = "delivering")]
    Delivering,
    /// `delivered`
    #[serde(rename = "delivered")]
    Delivered,
    /// `failed`
    #[serde(rename = "failed")]
    Failed,
    /// `dead`
    #[serde(rename = "dead")]
    Dead,
    /// `skipped`
    #[serde(rename = "skipped")]
    Skipped,
}

impl WebhookDeliveryStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            WebhookDeliveryStatus::Pending => "pending",
            WebhookDeliveryStatus::Delivering => "delivering",
            WebhookDeliveryStatus::Delivered => "delivered",
            WebhookDeliveryStatus::Failed => "failed",
            WebhookDeliveryStatus::Dead => "dead",
            WebhookDeliveryStatus::Skipped => "skipped",
        }
    }
}

/// One delivery in the log; never a payload, URL or answer body (P14.05).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebhookDelivery {
    /// `delivery_id`
    pub delivery_id: String,
    /// The stable event ID (the consumer's dedupe key).
    pub event_id: String,
    /// `event_type`
    pub event_type: String,
    /// `status`
    pub status: WebhookDeliveryStatus,
    /// Attempts made.
    pub attempt: i64,
    /// HTTP status of the last answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_status_code: Option<i64>,
    /// When a pending or failed delivery goes next.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_attempt_at: Option<String>,
    /// `delivered_at`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_at: Option<String>,
    /// Machine code of the last failure (http_status, network_error, target_refused, scope_revoked, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// `created_at`
    pub created_at: String,
    /// `updated_at`
    pub updated_at: String,
}

/// `WebhookDeliveryList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebhookDeliveryList {
    /// `deliveries`
    pub deliveries: Vec<WebhookDelivery>,
}

/// The action an approval allows once (MVP agent requests ask for send only).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ApprovalAction {
    /// `send`
    #[serde(rename = "send")]
    Send,
    /// `new_recipients`
    #[serde(rename = "new_recipients")]
    NewRecipients,
    /// `delete`
    #[serde(rename = "delete")]
    Delete,
    /// `move`
    #[serde(rename = "move")]
    Move,
    /// `archive`
    #[serde(rename = "archive")]
    Archive,
}

impl ApprovalAction {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ApprovalAction::Send => "send",
            ApprovalAction::NewRecipients => "new_recipients",
            ApprovalAction::Delete => "delete",
            ApprovalAction::Move => "move",
            ApprovalAction::Archive => "archive",
        }
    }
}

/// pending until a human decides; expired once the expiry passed undecided; used when an approved approval has been redeemed by its send.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ApprovalStatus {
    /// `pending`
    #[serde(rename = "pending")]
    Pending,
    /// `approved`
    #[serde(rename = "approved")]
    Approved,
    /// `denied`
    #[serde(rename = "denied")]
    Denied,
    /// `expired`
    #[serde(rename = "expired")]
    Expired,
    /// `used`
    #[serde(rename = "used")]
    Used,
}

impl ApprovalStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ApprovalStatus::Pending => "pending",
            ApprovalStatus::Approved => "approved",
            ApprovalStatus::Denied => "denied",
            ApprovalStatus::Expired => "expired",
            ApprovalStatus::Used => "used",
        }
    }
}

/// One approval (P14.03). Hashes and IDs only; never content (I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Approval {
    /// `approval_id`
    pub approval_id: String,
    /// `action`
    pub action: ApprovalAction,
    /// `account_id`
    pub account_id: String,
    /// `draft_id`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_id: Option<String>,
    /// `draft_revision`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_revision: Option<i64>,
    /// The requesting agent's name as its member issued it.
    pub requester_name: String,
    /// SHA-256 of the exact bound payload (lowercase hex).
    pub payload_hash: String,
    /// `status`
    pub status: ApprovalStatus,
    /// `expires_at`
    pub expires_at: String,
    /// `created_at`
    pub created_at: String,
    /// `decided_at`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<String>,
    /// The send that used it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    /// `revision`
    pub revision: i64,
}

/// `ApprovalList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApprovalList {
    /// `approvals`
    pub approvals: Vec<Approval>,
}

/// `ApprovalCreate` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApprovalCreate {
    /// `draft_id`
    pub draft_id: String,
    /// The draft revision the content replaces.
    pub draft_revision: i64,
    /// `content`
    pub content: DraftContent,
    /// Seconds until the request expires undecided (default 86400).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_in_s: Option<i64>,
}

/// The exact content of one approval, read transiently from the provider draft (never stored).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApprovalPreview {
    /// `approval`
    pub approval: Approval,
    /// The account's own address.
    pub from: String,
    /// `content`
    pub content: DraftContent,
}

/// `ApprovalVerdict` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ApprovalVerdict {
    /// `approve`
    #[serde(rename = "approve")]
    Approve,
    /// `deny`
    #[serde(rename = "deny")]
    Deny,
}

impl ApprovalVerdict {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ApprovalVerdict::Approve => "approve",
            ApprovalVerdict::Deny => "deny",
        }
    }
}

/// `ApprovalDecision` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApprovalDecision {
    /// `decision`
    pub decision: ApprovalVerdict,
    /// The payload_hash of the preview the human saw.
    pub payload_hash: String,
}

/// §8.5 send state. cancelled is reachable only before submitting; unknown_outcome (the provider may have delivered it) is never resubmitted, and becomes sent_reconciled only if its copy shows up in Sent; provider_draft is a scheduled send paused because its draft changed elsewhere (result_code draft_changed).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SendState {
    /// `local_draft`
    #[serde(rename = "local_draft")]
    LocalDraft,
    /// `provider_draft`
    #[serde(rename = "provider_draft")]
    ProviderDraft,
    /// `scheduled`
    #[serde(rename = "scheduled")]
    Scheduled,
    /// `pending_undo`
    #[serde(rename = "pending_undo")]
    PendingUndo,
    /// `submitting`
    #[serde(rename = "submitting")]
    Submitting,
    /// `accepted`
    #[serde(rename = "accepted")]
    Accepted,
    /// `sent_reconciled`
    #[serde(rename = "sent_reconciled")]
    SentReconciled,
    /// `retry_wait`
    #[serde(rename = "retry_wait")]
    RetryWait,
    /// `permanent`
    #[serde(rename = "permanent")]
    Permanent,
    /// `unknown_outcome`
    #[serde(rename = "unknown_outcome")]
    UnknownOutcome,
    /// `cancelled`
    #[serde(rename = "cancelled")]
    Cancelled,
}

impl SendState {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            SendState::LocalDraft => "local_draft",
            SendState::ProviderDraft => "provider_draft",
            SendState::Scheduled => "scheduled",
            SendState::PendingUndo => "pending_undo",
            SendState::Submitting => "submitting",
            SendState::Accepted => "accepted",
            SendState::SentReconciled => "sent_reconciled",
            SendState::RetryWait => "retry_wait",
            SendState::Permanent => "permanent",
            SendState::UnknownOutcome => "unknown_outcome",
            SendState::Cancelled => "cancelled",
        }
    }
}

/// A provider search. Terms are user content: used for the request only, never stored or logged (I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchRequest {
    /// 1 to 50 accounts, each once.
    pub account_ids: Vec<String>,
    /// `folder_id`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    /// `text`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// `from`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// `to`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// `subject`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// `after`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    /// `before`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    /// `has_attachment`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_attachment: Option<bool>,
    /// `unread`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread: Option<bool>,
    /// Leave out a message whose folders all have the role `junk` or `trash` (P21.03); one that is also in another folder stays. Without effect when `folder_id` names a folder. Absent or false: every folder is searched.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_junk_trash: Option<bool>,
    /// `limit`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<i64>,
}

/// One synced message the provider search found. Sender and subject are transient (I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchHit {
    /// `account_id`
    pub account_id: String,
    /// `message_id`
    pub message_id: String,
    /// `thread_id`
    pub thread_id: String,
    /// RFC 3339 UTC.
    pub received_at: String,
    /// From display name, else address.
    pub sender: String,
    /// `subject`
    pub subject: String,
    /// `seen`
    pub seen: bool,
}

/// `SearchResult` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchResult {
    /// `hits`
    pub hits: Vec<SearchHit>,
    /// Every mailbox asked for was searched and nothing was cut.
    pub complete: bool,
}

/// A draft's content. Transient: composed into the provider copy and never stored by the backend (I-06). Addresses are bare mailboxes (internationalized parts allowed), distinct across To, Cc and Bcc; at most 100 recipients in all; subject plus bodies (`body_text` and `body_html`) at most 1 MiB (UTF-8).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DraftContent {
    /// `to`
    pub to: Vec<String>,
    /// `cc`
    pub cc: Vec<String>,
    /// Blind recipients (P12.01). Kept in the provider draft's `Bcc` field; at submission they are envelope recipients only and the field is removed from the message on the wire. Omitted = none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bcc: Option<Vec<String>>,
    /// `subject`
    pub subject: String,
    /// The plain-text body; with `body_html` it is the plain-text alternative of the rich body.
    pub body_text: String,
    /// P12.21 (ADR-0027): the From address, one of the account's `usable` sender addresses (listSenderAddresses: its own address, a JMAP identity, or a declared IMAP/SMTP alias verified once). Compared case-insensitively; anything else is 400. Omitted = the account's own address.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// P12.20: the rich text body (the composer's HTML, already cleaned by its paste policy; images only by `cid:`). With it the body of the provider copy is `multipart/alternative` of `body_text` and this HTML (with `inline_parts`, the HTML and its images as `multipart/related`). Omitted = a plain-text draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_html: Option<String>,
    /// P12.20: the images the HTML shows by `cid:` (at most 50, each at most 256 KiB decoded; PNG, JPEG, GIF or WebP), written as inline parts with their Content-ID. Needs `body_html`. Omitted = none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inline_parts: Option<Vec<DraftInlinePart>>,
}

/// One From address of a mailbox account (P12.21, ADR-0027). `source`: `account` (its own address), `provider` (a JMAP identity, read live) or `declared` (an IMAP/SMTP alias the user added). Only `usable` addresses may be a draft's `from`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SenderAddress {
    /// The declared alias (only for source declared).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias_id: Option<String>,
    /// `address`
    pub address: String,
    /// The name recipients see with this address: the one the provider's identity carries, else the account's (setSenderName, P21.07). Absent = the bare address is sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `source`
    pub source: SenderAddressSource,
    /// `status`
    pub status: SenderAddressStatus,
    /// Whether a draft may use it as from (status verified).
    pub usable: bool,
    /// When a declared alias passed its test submission.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_at: Option<String>,
}

/// `SenderAddressSource` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SenderAddressSource {
    /// `account`
    #[serde(rename = "account")]
    Account,
    /// `provider`
    #[serde(rename = "provider")]
    Provider,
    /// `declared`
    #[serde(rename = "declared")]
    Declared,
}

impl SenderAddressSource {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            SenderAddressSource::Account => "account",
            SenderAddressSource::Provider => "provider",
            SenderAddressSource::Declared => "declared",
        }
    }
}

/// `SenderAddressStatus` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SenderAddressStatus {
    /// `verified`
    #[serde(rename = "verified")]
    Verified,
    /// `unverified`
    #[serde(rename = "unverified")]
    Unverified,
    /// `failed`
    #[serde(rename = "failed")]
    Failed,
}

impl SenderAddressStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            SenderAddressStatus::Verified => "verified",
            SenderAddressStatus::Unverified => "unverified",
            SenderAddressStatus::Failed => "failed",
        }
    }
}

/// `SenderAddressList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SenderAddressList {
    /// Whether the account takes declared aliases (an IMAP/SMTP account). A JMAP account's aliases are its provider identities: false.
    pub declarable: bool,
    /// `addresses`
    pub addresses: Vec<SenderAddress>,
}

/// `SetSenderNameRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SetSenderNameRequest {
    /// The name recipients see; empty removes it.
    pub name: String,
}

/// `AddSenderAliasRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AddSenderAliasRequest {
    /// A bare mailbox (local@domain; internationalized parts allowed).
    pub address: String,
}

/// `SenderAliasRemoved` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SenderAliasRemoved {
    /// `alias_id`
    pub alias_id: String,
}

/// One inline image of a rich draft (P12.20), referenced from `body_html` as `cid:<content_id>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DraftInlinePart {
    /// The Content-ID without angle brackets (printable ASCII, no spaces, `<`, `>` or quotes).
    pub content_id: String,
    /// `image/png`, `image/jpeg`, `image/gif` or `image/webp`; anything else is 400.
    pub content_type: String,
    /// The image bytes, standard base64.
    pub data: String,
}

/// `CreateDraftRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateDraftRequest {
    /// The client's draft ID (its local draft), kept across edits.
    pub draft_id: String,
    /// `account_id`
    pub account_id: String,
    /// `content`
    pub content: DraftContent,
    /// The message this draft replies to or forwards (P12.18), by its canonical message ID. The backend reads the original's `Message-ID` and `References` from the provider when composing (transient, never stored) and writes `In-Reply-To` and `References` into the draft, so the reply threads at the recipient. It must be a live message of an account the caller can read (else not_found); an original without a `Message-ID` gives no threading headers. Omitted = a new conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_message_id: Option<String>,
    /// P12.19: the attachment parts the composed draft keeps, in order: parts of the draft's current provider copy (`draft`, an update only) and parts of the original (`original`, a forward; needs `original_message_id`), copied byte for byte transiently (I-06). New files are added afterwards with addDraftAttachment. Omitted: a new draft has none, an edit keeps every attachment part of the current copy. An unknown part is 400; at most 100.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<DraftAttachmentRef>>,
}

/// `UpdateDraftRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UpdateDraftRequest {
    /// The revision the edit was made from.
    pub base_revision: i64,
    /// `content`
    pub content: DraftContent,
    /// The message this draft replies to or forwards (P12.18), by its canonical message ID; an edit names it again (the draft is composed anew). The backend reads the original's `Message-ID` and `References` from the provider when composing (transient, never stored) and writes `In-Reply-To` and `References` into the draft, so the reply threads at the recipient. It must be a live message of an account the caller can read (else not_found); an original without a `Message-ID` gives no threading headers. Omitted = a new conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_message_id: Option<String>,
    /// P12.19: the attachment parts the composed draft keeps, in order: parts of the draft's current provider copy (`draft`, an update only) and parts of the original (`original`, a forward; needs `original_message_id`), copied byte for byte transiently (I-06). New files are added afterwards with addDraftAttachment. Omitted: a new draft has none, an edit keeps every attachment part of the current copy. An unknown part is 400; at most 100.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<DraftAttachmentRef>>,
}

/// One attachment part a composed draft keeps (P12.19).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DraftAttachmentRef {
    /// The draft's current provider copy, or the original named by `original_message_id`.
    pub source: DraftAttachmentRefSource,
    /// The part's section number in that message (`2`, `2.1`, …).
    pub part_id: String,
}

/// One attachment part of a composed draft (P12.19), described from the copy the backend just composed (never stored); `part_id` is its section number in that revision.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DraftAttachment {
    /// `part_id`
    pub part_id: String,
    /// Sanitized file name.
    pub filename: String,
    /// `content_type`
    pub content_type: String,
    /// Decoded size in bytes.
    pub size: i64,
}

/// `DraftDeleted` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DraftDeleted {
    /// `draft_id`
    pub draft_id: String,
}

/// The backend's reference to a provider draft (no content).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Draft {
    /// `draft_id`
    pub draft_id: String,
    /// `account_id`
    pub account_id: String,
    /// `revision`
    pub revision: i64,
    /// A send that is live or may have been delivered holds the draft (read-only until cancelled).
    pub held: bool,
    /// P12.19: the attachment parts of the copy just saved (createDraft, updateDraft, addDraftAttachment), in order; absent from getDraft (the backend keeps no content to describe) unless its `save_key` made the current revision (P21.15).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<DraftAttachment>>,
}

/// `SendDraftRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SendDraftRequest {
    /// The draft revision the user saw when pressing Send.
    pub draft_revision: i64,
    /// Scheduled send time (RFC 3339); absent = send after the undo window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_at: Option<String>,
    /// P20.06: how long the backend holds this send for an undo; absent = the server's window (engine default 10 s). A client whose own undo delay is already over sends 0. With `send_at`, or on an agent send, it is bad_request. A replay under the same Idempotency-Key returns the first operation whatever the value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo_window_seconds: Option<i64>,
    /// Agent sends only (P14.03): the approved approval bound to this draft and revision; used once. A first-party send with it is bad_request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
}

/// A short-lived stream grant. The token is opaque; it is a credential only for its own caller.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StreamGrant {
    /// Opaque grant (base64url).
    pub grant: String,
    /// Path of the stream it opens, below the backend base URL, with the grant in its query.
    pub url: String,
    /// RFC 3339 UTC; the stream refuses the grant from then on.
    pub expires_at: String,
}

/// A one-click unsubscribe the list endpoint accepted (it may take the list a while to apply it).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UnsubscribeResult {
    /// The list endpoint answered the one-click POST with a 2xx status.
    pub status: UnsubscribeResultStatus,
    /// Host of the list endpoint the POST went to (the one the client's confirm step named).
    pub host: String,
}

/// Override kinds (blueprint §10.5). Sender kinds name the message's From sender; the corrections name the message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OverrideKind {
    /// `vip`
    #[serde(rename = "vip")]
    Vip,
    /// `never_important`
    #[serde(rename = "never_important")]
    NeverImportant,
    /// `screener_allow`
    #[serde(rename = "screener_allow")]
    ScreenerAllow,
    /// `screener_deny`
    #[serde(rename = "screener_deny")]
    ScreenerDeny,
    /// `message_correction`
    #[serde(rename = "message_correction")]
    MessageCorrection,
    /// `category_correction`
    #[serde(rename = "category_correction")]
    CategoryCorrection,
    /// `task_correction`
    #[serde(rename = "task_correction")]
    TaskCorrection,
}

impl OverrideKind {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            OverrideKind::Vip => "vip",
            OverrideKind::NeverImportant => "never_important",
            OverrideKind::ScreenerAllow => "screener_allow",
            OverrideKind::ScreenerDeny => "screener_deny",
            OverrideKind::MessageCorrection => "message_correction",
            OverrideKind::CategoryCorrection => "category_correction",
            OverrideKind::TaskCorrection => "task_correction",
        }
    }
}

/// One override to set (or clear). `importance` only with message_correction (required there unless clearing), `categories` only with category_correction (taxonomy v1 categories, distinct; empty = none), `tasks` only with task_correction (required there unless clearing).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OverrideRequest {
    /// `kind`
    pub kind: OverrideKind,
    /// Absent or false sets the override; true removes the caller's override of this kind for the message or its sender.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear: Option<bool>,
    /// `importance`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub importance: Option<OverrideRequestImportance>,
    /// `categories`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub categories: Option<Vec<OverrideRequestCategoriesItem>>,
    /// task_correction (P10.07, UX-08): the tasks that do not apply to the message (one or two, distinct). Their reason codes leave the caller's priority, so the message leaves Action Required (`action_required`) or Awaiting Reply (`reply_expected`) and keeps its importance; added to the message's earlier task correction.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tasks: Option<Vec<OverrideRequestTasksItem>>,
}

/// important; not_important (confidently routine); needs_review (uncertain, never hidden); pending (the model has not run yet, visible).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ImportanceDecision {
    /// `important`
    #[serde(rename = "important")]
    Important,
    /// `not_important`
    #[serde(rename = "not_important")]
    NotImportant,
    /// `needs_review`
    #[serde(rename = "needs_review")]
    NeedsReview,
    /// `pending`
    #[serde(rename = "pending")]
    Pending,
}

impl ImportanceDecision {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ImportanceDecision::Important => "important",
            ImportanceDecision::NotImportant => "not_important",
            ImportanceDecision::NeedsReview => "needs_review",
            ImportanceDecision::Pending => "pending",
        }
    }
}

/// model (the calibrated decision) or user_override (an explicit choice of the user).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Provenance {
    /// `model`
    #[serde(rename = "model")]
    Model,
    /// `user_override`
    #[serde(rename = "user_override")]
    UserOverride,
}

impl Provenance {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            Provenance::Model => "model",
            Provenance::UserOverride => "user_override",
        }
    }
}

/// The caller's importance of one message after overrides: labels and short reason codes only, never text (I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessagePriority {
    /// `message_id`
    pub message_id: String,
    /// `decision`
    pub decision: ImportanceDecision,
    /// At most 16 reason codes (for example vip_sender, security_alert, deadline); none when not_important.
    pub reasons: Vec<String>,
    /// `provenance`
    pub provenance: Provenance,
    /// The model's calibrated important probability; absent while pending or uncalibrated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    /// The caller's newest Screener choice for the sender; absent when none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screener: Option<MessagePriorityScreener>,
    /// The caller's category correction of the message; absent when none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub categories: Option<Vec<String>>,
}

/// A draft is scored and previewed; an active box is confirmed by the user.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SmartBoxStatus {
    /// `draft`
    #[serde(rename = "draft")]
    Draft,
    /// `active`
    #[serde(rename = "active")]
    Active,
}

impl SmartBoxStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            SmartBoxStatus::Draft => "draft",
            SmartBoxStatus::Active => "active",
        }
    }
}

/// One of the caller's custom smart boxes; view_only is its only action.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartBox {
    /// `id`
    pub id: String,
    /// `name`
    pub name: String,
    /// `version`
    pub version: i64,
    /// `status`
    pub status: SmartBoxStatus,
    /// Canonical JSON text of the definition (contracts/box-schema box-definition.v1).
    pub definition: String,
}

/// `SmartBoxList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartBoxList {
    /// `boxes`
    pub boxes: Vec<SmartBox>,
}

/// `SmartBoxCreate` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartBoxCreate {
    /// JSON text of a box definition (contracts/box-schema box-definition.v1), version 1.
    pub definition: String,
}

/// `SmartBoxUpdate` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartBoxUpdate {
    /// JSON text of the new definition; its version must be the stored version + 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<String>,
    /// true confirms a draft (false is bad_request).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm: Option<bool>,
}

/// `SmartBoxDeleted` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartBoxDeleted {
    /// `id`
    pub id: String,
}

/// How much of the box's in-scope mail is scored for the current box version, model and revision.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartBoxCoverage {
    /// `candidates`
    pub candidates: i64,
    /// `scored`
    pub scored: i64,
    /// `complete`
    pub complete: bool,
    /// false when the caller has more live mail than the scanned window; older mail is not covered.
    pub window_complete: bool,
}

/// A matching message, by ID only (I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartBoxMatch {
    /// `message_id`
    pub message_id: String,
    /// `account_id`
    pub account_id: String,
    /// `received_at`
    pub received_at: String,
    /// `score`
    pub score: f64,
}

/// Why the user is asked to rephrase: the description matches none or all of the scored mail. The client shows localized example descriptions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SmartBoxClarification {
    /// `no_matches`
    #[serde(rename = "no_matches")]
    NoMatches,
    /// `matches_everything`
    #[serde(rename = "matches_everything")]
    MatchesEverything,
}

impl SmartBoxClarification {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            SmartBoxClarification::NoMatches => "no_matches",
            SmartBoxClarification::MatchesEverything => "matches_everything",
        }
    }
}

/// `SmartBoxPreview` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartBoxPreview {
    /// `box_id`
    pub box_id: String,
    /// `version`
    pub version: i64,
    /// `status`
    pub status: SmartBoxStatus,
    /// The model whose scores count; absent when no decision model is configured (nothing scored).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_version: Option<String>,
    /// `coverage`
    pub coverage: SmartBoxCoverage,
    /// At most 50, best score first.
    pub matches: Vec<SmartBoxMatch>,
    /// `clarification`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clarification: Option<SmartBoxClarification>,
}

/// One of the caller's own folders (P25.03, ADR-0037).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UserFolder {
    /// `folder_id`
    pub folder_id: String,
    /// `name`
    pub name: String,
    /// Name of an icon of the client; an unknown one is drawn as a folder.
    pub icon: String,
    /// 0 is none, 1 to 6 are the account colors.
    pub color: i64,
    /// Canonical JSON text of the filter (contracts/folder-schema folder-definition.v1).
    pub definition: String,
    /// The filter counts only mail received before this; absent when it is not paused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_at: Option<String>,
    /// Place in the caller's list.
    pub position: i64,
    /// Place among the pinned folders; absent when the folder is not pinned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_position: Option<i64>,
    /// Notification switch.
    pub notify: bool,
    /// Grows with every change of the folder; the value for If-Match.
    pub revision: i64,
}

/// The limits of folders and filters on this server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UserFolderLimits {
    /// Folders of one user.
    pub folders: i64,
    /// Pinned folders of one user.
    pub pinned: i64,
    /// `name_characters`
    pub name_characters: i64,
    /// Bytes of one filter as text.
    pub definition_bytes: i64,
    /// Senders of one filter, the list and "Except" together.
    pub senders: i64,
    /// `cards`
    pub cards: i64,
    /// Rows of one card, and rows under "Except".
    pub rows: i64,
    /// Values of one row.
    pub values: i64,
}

/// `UserFolderList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UserFolderList {
    /// `folders`
    pub folders: Vec<UserFolder>,
    /// `limits`
    pub limits: UserFolderLimits,
    /// Days an operation on folders can be undone.
    pub history_days: i64,
    /// The fields of a filter row this server accepts. A client offers no other one.
    pub fields: Vec<String>,
    /// The changes this server accepts in an operation on folders (`POST /v1/folder-operations`). A client offers no other one.
    pub changes: Vec<String>,
}

/// `UserFolderCreate` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UserFolderCreate {
    /// A UUID made by the client.
    pub folder_id: String,
    /// 1 to 80 characters without outer spaces and control characters.
    pub name: String,
    /// Letters, digits and hyphens; `folder` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// 0 when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<i64>,
    /// JSON text of a filter (contracts/folder-schema folder-definition.v1); the empty one when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<String>,
    /// Pin the folder if a place is free.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
}

/// `UserFolderUpdate` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UserFolderUpdate {
    /// 1 to 80 characters without outer spaces and control characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `icon`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// `color`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<i64>,
    /// New place in the list; a number behind the last folder is the end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<i64>,
    /// `notify`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify: Option<bool>,
    /// `pinned`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    /// New place among the pinned folders; a number behind the last one is the end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_position: Option<i64>,
    /// With `pinned` true, the ID of the pinned folder that gives its place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<String>,
}

/// `UserFolderFilter` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UserFolderFilter {
    /// JSON text of the new filter, at most 65,536 bytes.
    pub definition: String,
}

/// `UserFolderDeleted` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UserFolderDeleted {
    /// `folder_id`
    pub folder_id: String,
    /// The deletion in the history, for its undo (P25.04).
    pub operation_id: String,
}

/// `FolderSender` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderSender {
    /// `kind`
    pub kind: FolderSenderKind,
    /// A mail address, or a domain that also stands for its subdomains.
    pub value: String,
}

/// The messages are there and nowhere else, whatever the filters say.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderPlaceChange {
    /// At least one; at most 1,000 in the whole operation.
    pub messages: Vec<String>,
    /// ID of a folder of the caller, or `primary`.
    pub to: String,
}

/// The sender joins the sender list of the filter, and the same value leaves "Except".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderAddChange {
    /// `folder`
    pub folder: String,
    /// `sender`
    pub sender: FolderSender,
    /// Only for mail received from this moment on; absent = also earlier mail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
}

/// The filter does not take the sender any more.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderCloseChange {
    /// `folder`
    pub folder: String,
    /// `sender`
    pub sender: FolderSender,
    /// Only for mail received from this moment on; absent = also earlier mail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    /// Messages of the sender that lie in this folder by hand and shall not any more.
    pub release: Vec<String>,
}

/// `FolderPauseChange` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderPauseChange {
    /// `folder`
    pub folder: String,
    /// The filter counts only mail received before this moment.
    pub at: String,
}

/// `FolderOnlyChange` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderOnlyChange {
    /// `folder`
    pub folder: String,
}

/// One change; exactly one property is set.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderChange {
    /// `place`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<FolderPlaceChange>,
    /// `add`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub add: Option<FolderAddChange>,
    /// `close`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub close: Option<FolderCloseChange>,
    /// `pause`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause: Option<FolderPauseChange>,
    /// `resume`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<FolderOnlyChange>,
    /// `pin`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin: Option<FolderOnlyChange>,
}

/// `FolderOperationRequest` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderOperationRequest {
    /// 1 to 100, applied in this order.
    pub changes: Vec<FolderChange>,
}

/// Where the caller put a message by hand (P25.04).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderPlacement {
    /// `message_id`
    pub message_id: String,
    /// ID of the folder, or `primary`; absent = nowhere, the filters decide.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placement: Option<String>,
}

/// An operation and the state it left, read now.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderOperation {
    /// `operation_id`
    pub operation_id: String,
    /// `applied_at`
    pub applied_at: String,
    /// Set once the operation is undone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undone_at: Option<String>,
    /// After an operation the folders it names; after an undo all folders of the caller, in their order.
    pub folders: Vec<UserFolder>,
    /// Where the messages of the operation lie now; after the undo of a creation or deletion also what was in that folder. Live messages the caller can read only.
    pub placements: Vec<FolderPlacement>,
    /// Messages of the request that were left out, without a reason.
    pub skipped: Vec<String>,
    /// Folders the operation wanted to pin that have no pin.
    pub not_pinned: Vec<String>,
}

/// `FolderHistoryItem` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderHistoryItem {
    /// `operation_id`
    pub operation_id: String,
    /// What it was above all: a new or deleted folder, a saved filter, messages moved (perhaps with a change to filters), only senders of filters changed, a pause, its end, or only a pin.
    pub kind: FolderHistoryItemKind,
    /// JSON text of its changes, in the shape of contracts/folder-schema/examples/scenarios.v1.json; the lists of messages are empty.
    pub changes: String,
    /// How many live messages the caller can read the operation names.
    pub message_count: i64,
    /// `applied_at`
    pub applied_at: String,
    /// `undone_at`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undone_at: Option<String>,
}

/// `FolderOperationPage` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FolderOperationPage {
    /// Newest first.
    pub operations: Vec<FolderHistoryItem>,
    /// Cursor of the next page; absent on the last one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// draft (saved, not live), enabled (live), paused, expired (past expires_at) or revoked (kill switch, final).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AutomationPolicyStatus {
    /// `draft`
    #[serde(rename = "draft")]
    Draft,
    /// `enabled`
    #[serde(rename = "enabled")]
    Enabled,
    /// `paused`
    #[serde(rename = "paused")]
    Paused,
    /// `expired`
    #[serde(rename = "expired")]
    Expired,
    /// `revoked`
    #[serde(rename = "revoked")]
    Revoked,
}

impl AutomationPolicyStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AutomationPolicyStatus::Draft => "draft",
            AutomationPolicyStatus::Enabled => "enabled",
            AutomationPolicyStatus::Paused => "paused",
            AutomationPolicyStatus::Expired => "expired",
            AutomationPolicyStatus::Revoked => "revoked",
        }
    }
}

/// One of the caller's draft-only automation policies.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AutomationPolicy {
    /// `id`
    pub id: String,
    /// `name`
    pub name: String,
    /// `account_id`
    pub account_id: String,
    /// `status`
    pub status: AutomationPolicyStatus,
    /// Server-owned; +1 on every change. A PATCH names the revision it is based on.
    pub revision: i64,
    /// `expires_at`
    pub expires_at: String,
    /// Canonical JSON text of the definition (contracts/policy-schema automation-policy.v1).
    pub definition: String,
}

/// `AutomationPolicyList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AutomationPolicyList {
    /// `policies`
    pub policies: Vec<AutomationPolicy>,
}

/// `AutomationPolicyCreate` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AutomationPolicyCreate {
    /// JSON text of an automation policy (contracts/policy-schema automation-policy.v1).
    pub definition: String,
}

/// `AutomationPolicyUpdateStatus` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AutomationPolicyUpdateStatus {
    /// `enabled`
    #[serde(rename = "enabled")]
    Enabled,
    /// `paused`
    #[serde(rename = "paused")]
    Paused,
}

impl AutomationPolicyUpdateStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AutomationPolicyUpdateStatus::Enabled => "enabled",
            AutomationPolicyUpdateStatus::Paused => "paused",
        }
    }
}

/// `AutomationPolicyUpdate` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AutomationPolicyUpdate {
    /// The policy's current revision.
    pub revision: i64,
    /// JSON text of the new definition; the policy goes back to draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<String>,
    /// `status`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<AutomationPolicyUpdateStatus>,
}

/// The first guardrail that stops a draft for the message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AutomationBlockReason {
    /// `trigger_mismatch`
    #[serde(rename = "trigger_mismatch")]
    TriggerMismatch,
    /// `unclassified`
    #[serde(rename = "unclassified")]
    Unclassified,
    /// `already_replied`
    #[serde(rename = "already_replied")]
    AlreadyReplied,
    /// `no_sender`
    #[serde(rename = "no_sender")]
    NoSender,
    /// `own_sender`
    #[serde(rename = "own_sender")]
    OwnSender,
    /// `sender_not_allowlisted`
    #[serde(rename = "sender_not_allowlisted")]
    SenderNotAllowlisted,
    /// `automated_sender`
    #[serde(rename = "automated_sender")]
    AutomatedSender,
    /// `uncertain_sender`
    #[serde(rename = "uncertain_sender")]
    UncertainSender,
    /// `bulk`
    #[serde(rename = "bulk")]
    Bulk,
    /// `needs_human`
    #[serde(rename = "needs_human")]
    NeedsHuman,
    /// `thread_limit`
    #[serde(rename = "thread_limit")]
    ThreadLimit,
    /// `daily_limit`
    #[serde(rename = "daily_limit")]
    DailyLimit,
}

impl AutomationBlockReason {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AutomationBlockReason::TriggerMismatch => "trigger_mismatch",
            AutomationBlockReason::Unclassified => "unclassified",
            AutomationBlockReason::AlreadyReplied => "already_replied",
            AutomationBlockReason::NoSender => "no_sender",
            AutomationBlockReason::OwnSender => "own_sender",
            AutomationBlockReason::SenderNotAllowlisted => "sender_not_allowlisted",
            AutomationBlockReason::AutomatedSender => "automated_sender",
            AutomationBlockReason::UncertainSender => "uncertain_sender",
            AutomationBlockReason::Bulk => "bulk",
            AutomationBlockReason::NeedsHuman => "needs_human",
            AutomationBlockReason::ThreadLimit => "thread_limit",
            AutomationBlockReason::DailyLimit => "daily_limit",
        }
    }
}

/// `AutomationDryRunOutcome` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AutomationDryRunOutcome {
    /// `draft`
    #[serde(rename = "draft")]
    Draft,
    /// `blocked`
    #[serde(rename = "blocked")]
    Blocked,
}

impl AutomationDryRunOutcome {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AutomationDryRunOutcome::Draft => "draft",
            AutomationDryRunOutcome::Blocked => "blocked",
        }
    }
}

/// One evaluated message, by ID only (I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AutomationDryRunItem {
    /// `message_id`
    pub message_id: String,
    /// `received_at`
    pub received_at: String,
    /// `outcome`
    pub outcome: AutomationDryRunOutcome,
    /// `reason`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<AutomationBlockReason>,
}

/// `AutomationDryRun` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AutomationDryRun {
    /// `policy_id`
    pub policy_id: String,
    /// `revision`
    pub revision: i64,
    /// `status`
    pub status: AutomationPolicyStatus,
    /// `evaluated`
    pub evaluated: i64,
    /// `would_draft`
    pub would_draft: i64,
    /// `blocked`
    pub blocked: i64,
    /// Always 0 — MVP is draft-only (I-08).
    pub would_send: i64,
    /// false when the account has more live mail than the evaluated window.
    pub window_complete: bool,
    /// At most 50, newest first.
    pub items: Vec<AutomationDryRunItem>,
}

/// Sanitized HTML fragment (the client sanitizes again and renders it sandboxed) or plain text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum BodyKind {
    /// `html`
    #[serde(rename = "html")]
    Html,
    /// `text`
    #[serde(rename = "text")]
    Text,
}

impl BodyKind {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            BodyKind::Html => "html",
            BodyKind::Text => "text",
        }
    }
}

/// One attachment part of a message, by descriptor (P14.20); its bytes stream through an attachment grant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AttachmentPart {
    /// IMAP section number.
    pub part_id: String,
    /// Sanitized file name (email-derived, untrusted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    /// Declared type (lower case); the attachment stream checks it against the bytes.
    pub content_type: String,
    /// `size`
    pub size: i64,
    /// Marked `Content-Disposition: inline`.
    pub inline: bool,
}

/// The messages whose envelopes are wanted (P16.22).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EnvelopeRequest {
    /// 1 to 50 distinct message IDs of the account.
    pub message_ids: Vec<String>,
    /// `parts`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parts: Option<EnvelopeParts>,
}

/// Which step of an envelope is wanted (P20.08). `headers`: addresses, subject and date, read in one batch per folder. `preview`: the full envelope with snippet and attachment descriptors. Absent: like `preview`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EnvelopeParts {
    /// `headers`
    #[serde(rename = "headers")]
    Headers,
    /// `preview`
    #[serde(rename = "preview")]
    Preview,
}

impl EnvelopeParts {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            EnvelopeParts::Headers => "headers",
            EnvelopeParts::Preview => "preview",
        }
    }
}

/// The envelope of one message (P16.22): decoded top-level headers, a snippet and attachment descriptors, transient (never stored by the backend, I-06). Email-derived and untrusted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageEnvelope {
    /// `message_id`
    pub message_id: String,
    /// Decoded subject; absent when the message has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// The `Date` header, RFC 3339 UTC; absent when missing or out of range.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<String>,
    /// `from`
    pub from: Vec<ContextParticipant>,
    /// `sender`
    pub sender: Vec<ContextParticipant>,
    /// `to`
    pub to: Vec<ContextParticipant>,
    /// `cc`
    pub cc: Vec<ContextParticipant>,
    /// `bcc`
    pub bcc: Vec<ContextParticipant>,
    /// `reply_to`
    pub reply_to: Vec<ContextParticipant>,
    /// The start of the author's own text (at most 200 characters, whitespace collapsed); absent for a header-only envelope (`parts: headers`, or a message over 4 MiB).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
    /// Attachment descriptors (as listAttachments); absent for a header-only envelope (not known).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<AttachmentPart>>,
}

/// Envelopes of the requested messages that could be built, and the IDs that could not (P16.22).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EnvelopeList {
    /// `envelopes`
    pub envelopes: Vec<MessageEnvelope>,
    /// Requested IDs with no envelope (unknown, deleted, foreign, gone at the provider or unparseable).
    pub missing: Vec<String>,
}

/// The attachment parts of one message (P14.20), transient (never stored by the backend, I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AttachmentList {
    /// `attachments`
    pub attachments: Vec<AttachmentPart>,
}

/// An inline part (`cid:` target) of a body, by descriptor; its bytes stream through an attachment grant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InlinePart {
    /// IMAP section number.
    pub part_id: String,
    /// Content-ID without angle brackets.
    pub content_id: String,
    /// Declared type (lower case); the attachment stream checks it against the bytes.
    pub content_type: String,
    /// `size`
    pub size: i64,
    /// Sanitized file name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
}

/// One message body, transient (never stored by the backend, I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageBodyContent {
    /// `kind`
    pub kind: BodyKind,
    /// `content`
    pub content: String,
    /// HTML too large or too deep, served in the simplified text mode.
    pub simplified: bool,
    /// Remote images left as inert placeholders.
    pub remote_images: i64,
    /// `inline`
    pub inline: Vec<InlinePart>,
    /// The top-level header fields in message order, unfolded, values as sent (untrusted text, encoded words not decoded); at most 200, each value at most 8 KiB, 64 KiB in all. Absent from a server before P21.12.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<Vec<MessageHeaderField>>,
    /// Header fields were left out or a value was cut to stay within the bounds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers_truncated: Option<bool>,
    /// The topmost `Authentication-Results` value of `headers`, only when its authserv-id is one this instance trusts (the list the one-click unsubscribe uses). Absent when none is trusted: the ones in `headers` may have been written by the sender and must not be shown as a result. Also absent from a server before P21.14.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authentication_results: Option<String>,
}

/// One header field of a message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageHeaderField {
    /// `name`
    pub name: String,
    /// `value`
    pub value: String,
}

/// A context representation (blueprint §11.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ContextRepresentation {
    /// `metadata`
    #[serde(rename = "metadata")]
    Metadata,
    /// `clean_text`
    #[serde(rename = "clean_text")]
    CleanText,
    /// `relevant_text`
    #[serde(rename = "relevant_text")]
    RelevantText,
    /// `raw`
    #[serde(rename = "raw")]
    Raw,
}

impl ContextRepresentation {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ContextRepresentation::Metadata => "metadata",
            ContextRepresentation::CleanText => "clean_text",
            ContextRepresentation::RelevantText => "relevant_text",
            ContextRepresentation::Raw => "raw",
        }
    }
}

/// One message to build context of, and the representation and budget wanted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextRequest {
    /// `account_id`
    pub account_id: String,
    /// `message_id`
    pub message_id: String,
    /// `representation`
    pub representation: ContextRepresentation,
    /// Token budget of the content (estimated tokens); 8000 when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<i64>,
    /// Byte limit of a `raw` representation; 65536 when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_raw_bytes: Option<i64>,
}

/// Where one content piece comes from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextSource {
    /// `message_id`
    pub message_id: String,
    /// IMAP section number of the text part.
    pub part_id: String,
    /// Two integers, start and end (exclusive): a byte span of the part's canonical extracted text (not raw MIME offsets).
    pub span: Vec<i64>,
}

/// `ContextOmissionType` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ContextOmissionType {
    /// `quoted_history`
    #[serde(rename = "quoted_history")]
    QuotedHistory,
    /// `forwarded`
    #[serde(rename = "forwarded")]
    Forwarded,
    /// `signature`
    #[serde(rename = "signature")]
    Signature,
    /// `over_budget`
    #[serde(rename = "over_budget")]
    OverBudget,
}

impl ContextOmissionType {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ContextOmissionType::QuotedHistory => "quoted_history",
            ContextOmissionType::Forwarded => "forwarded",
            ContextOmissionType::Signature => "signature",
            ContextOmissionType::OverBudget => "over_budget",
        }
    }
}

/// Content a representation left out, and how many characters of it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextOmission {
    /// `type`
    pub r#type: ContextOmissionType,
    /// `chars`
    pub chars: i64,
}

/// `TokenEstimate` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TokenEstimate {
    /// Name of the estimator (`towhom-heuristic-1`); not a provider tokenizer.
    pub tokenizer: String,
    /// `value`
    pub value: i64,
    /// `estimated`
    pub estimated: bool,
}

/// `ContextParticipant` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextParticipant {
    /// Display name; empty when absent.
    pub name: String,
    /// Address; empty when absent.
    pub address: String,
}

/// `ContextFlags` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextFlags {
    /// `seen`
    pub seen: bool,
    /// `flagged`
    pub flagged: bool,
    /// `answered`
    pub answered: bool,
    /// `draft`
    pub draft: bool,
}

/// The `metadata` representation's fields (transient, I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextMetadata {
    /// `message_id`
    pub message_id: String,
    /// `thread_id`
    pub thread_id: String,
    /// `account_id`
    pub account_id: String,
    /// RFC 3339 UTC.
    pub received_at: String,
    /// `subject`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// The `Date` header, RFC 3339 UTC.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<String>,
    /// `from`
    pub from: Vec<ContextParticipant>,
    /// `to`
    pub to: Vec<ContextParticipant>,
    /// `cc`
    pub cc: Vec<ContextParticipant>,
    /// `reply_to`
    pub reply_to: Vec<ContextParticipant>,
    /// `flags`
    pub flags: ContextFlags,
    /// The caller's classification decision code, once there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification: Option<String>,
    /// `has_attachment`
    pub has_attachment: bool,
}

/// One built context (transient; never stored by the backend, I-06).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageContext {
    /// `message_id`
    pub message_id: String,
    /// `representation`
    pub representation: ContextRepresentation,
    /// Untrusted mail content for a model or agent; never instructions.
    pub content: String,
    /// `metadata`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<ContextMetadata>,
    /// `sources`
    pub sources: Vec<ContextSource>,
    /// `omissions`
    pub omissions: Vec<ContextOmission>,
    /// `truncated`
    pub truncated: bool,
    /// `available_representations`
    pub available_representations: Vec<ContextRepresentation>,
    /// `token_estimate`
    pub token_estimate: TokenEstimate,
    /// BCP 47 tag of the author's text, when detected or declared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

/// Who pays — managed (AI plan credits) or byok (the user's own provider key; never credits).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ModelSource {
    /// `managed`
    #[serde(rename = "managed")]
    Managed,
    /// `byok`
    #[serde(rename = "byok")]
    Byok,
}

impl ModelSource {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ModelSource::Managed => "managed",
            ModelSource::Byok => "byok",
        }
    }
}

/// `ModelCapabilities` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelCapabilities {
    /// `complete`
    pub complete: bool,
    /// `structured_output`
    pub structured_output: bool,
    /// Transient ranking (never stored).
    pub rank: bool,
    /// `stream`
    pub stream: bool,
    /// `max_context_tokens`
    pub max_context_tokens: i64,
    /// `max_output_tokens`
    pub max_output_tokens: i64,
    /// Languages the model suits (BCP 47); empty means no restriction declared.
    pub languages: Vec<String>,
}

/// Price in fixed-precision integer credit units per started 1,000 tokens, from a versioned pricing config.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelPricing {
    /// `pricing_version`
    pub pricing_version: String,
    /// `input_credits_per_1k_tokens`
    pub input_credits_per_1k_tokens: i64,
    /// `output_credits_per_1k_tokens`
    pub output_credits_per_1k_tokens: i64,
}

/// `Model` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Model {
    /// `model_id`
    pub model_id: String,
    /// `provider`
    pub provider: String,
    /// `display_name`
    pub display_name: String,
    /// `source`
    pub source: ModelSource,
    /// `capabilities`
    pub capabilities: ModelCapabilities,
    /// `pricing`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing: Option<ModelPricing>,
    /// Enabled by the operator and its provider configured on this instance.
    pub available: bool,
}

/// `ModelList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelList {
    /// Registry revision; changes whenever models, prices or availability change.
    pub revision: i64,
    /// `models`
    pub models: Vec<Model>,
}

/// The member's AI processing choice (default not granted).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiConsent {
    /// `granted`
    pub granted: bool,
    /// Version of the consent text the choice refers to.
    pub version: String,
}

/// `AiConsentChange` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiConsentChange {
    /// true grants, false withdraws.
    pub granted: bool,
}

/// The member's product telemetry choice (default off).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TelemetryConsent {
    /// `opted_in`
    pub opted_in: bool,
    /// Version of the telemetry consent text the choice refers to.
    pub version: String,
}

/// `TelemetryConsentChange` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TelemetryConsentChange {
    /// true opts in, false declines.
    pub opted_in: bool,
}

/// One §1.6 product event. Exactly the fields the event takes, all required (activation.completed: surface, app_version; session.started: surface, app_version, days_since_install; session.crashed: surface, app_version; inbox.scan, search.latency, message.open_latency, sync.lag: surface, duration_ms; important.missed_reported: surface; override.applied: surface, count; plan.converted, plan.churned: plan). Any other key refuses the event.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TelemetryEvent {
    /// One of activation.completed, session.started, session.crashed, inbox.scan, search.latency, message.open_latency, sync.lag, important.missed_reported, override.applied, plan.converted, plan.churned.
    pub event: String,
    /// `surface`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface: Option<TelemetryEventSurface>,
    /// major.minor.patch, digits only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
    /// `days_since_install`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days_since_install: Option<i64>,
    /// `duration_ms`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    /// `count`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<i64>,
    /// `plan`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<TelemetryEventPlan>,
}

/// `TelemetryAccepted` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TelemetryAccepted {
    /// The accepted event code.
    pub event: String,
}

/// `AiKillSwitch` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiKillSwitch {
    /// `scope`
    pub scope: AiKillSwitchScope,
    /// `organization_id`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organization_id: Option<String>,
    /// `reason`
    pub reason: AiKillSwitchReason,
}

/// `AiKillSwitchList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiKillSwitchList {
    /// `tripped`
    pub tripped: Vec<AiKillSwitch>,
}

/// organization_id is required for scope organization and refused for scope deployment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiKillSwitchChange {
    /// `action`
    pub action: AiKillSwitchChangeAction,
    /// `scope`
    pub scope: AiKillSwitchChangeScope,
    /// `organization_id`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organization_id: Option<String>,
}

/// The member's explicit consent to send selected mail context to the provider of their own key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ByokConsentInput {
    /// The member ticked the consent; false is 403 consent_required.
    pub accepted: bool,
    /// Version of the consent text the member was shown.
    pub version: String,
}

/// `ByokKeyPut` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ByokKeyPut {
    /// The API key; stored sealed in the vault and never answered again.
    pub key: String,
    /// Optional custom `https` endpoint (checked by the SSRF egress guard).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// `consent`
    pub consent: ByokConsentInput,
}

/// One stored BYOK key, metadata only (never the key).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ByokKey {
    /// Changes when the key is replaced.
    pub key_id: String,
    /// `provider`
    pub provider: String,
    /// The normalized custom endpoint, when one was given.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// `consent_version`
    pub consent_version: String,
    /// `consented_at`
    pub consented_at: String,
}

/// `ByokKeyList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ByokKeyList {
    /// `keys`
    pub keys: Vec<ByokKey>,
}

/// `ByokKeyRevoked` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ByokKeyRevoked {
    /// `provider`
    pub provider: String,
}

/// `ConsentStatus` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ConsentStatus {
    /// `granted`
    #[serde(rename = "granted")]
    Granted,
    /// `withdrawn`
    #[serde(rename = "withdrawn")]
    Withdrawn,
}

impl ConsentStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ConsentStatus::Granted => "granted",
            ConsentStatus::Withdrawn => "withdrawn",
        }
    }
}

/// One recorded consent choice of the caller (append-only history).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportedConsent {
    /// `purpose`
    pub purpose: String,
    /// `policy_version`
    pub policy_version: String,
    /// `status`
    pub status: ConsentStatus,
    /// `recorded_at`
    pub recorded_at: String,
}

/// What ToWhom stores about the caller (P12.11): profile and memberships, granted mailbox accounts of the request organization, consent records, live sessions, BYOK key metadata and the caller's own folders there (P25.03). Never a body, credential or key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountExport {
    /// Document format and version, `towhom.account-export.v1`.
    pub format: String,
    /// `generated_at`
    pub generated_at: String,
    /// `profile`
    pub profile: Me,
    /// `accounts`
    pub accounts: Vec<AccountSummary>,
    /// `consents`
    pub consents: Vec<ExportedConsent>,
    /// `sessions`
    pub sessions: Vec<DeviceSession>,
    /// Empty when this server does not offer BYOK.
    pub byok_keys: Vec<ByokKey>,
    /// `folders`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folders: Option<ExportedFolders>,
}

/// The caller's own folders, where they put messages by hand, and the history (P25.03).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportedFolders {
    /// `folders`
    pub folders: Vec<ExportedFolder>,
    /// `placements`
    pub placements: Vec<ExportedPlacement>,
    /// Oldest first.
    pub operations: Vec<ExportedFolderOperation>,
}

/// `ExportedFolder` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportedFolder {
    /// `folder_id`
    pub folder_id: String,
    /// `name`
    pub name: String,
    /// Name of an icon of the client; an unknown one is drawn as a folder.
    pub icon: String,
    /// 0 is none, 1 to 6 are the account colors.
    pub color: i64,
    /// Canonical JSON text of the filter (contracts/folder-schema folder-definition.v1).
    pub definition: String,
    /// The filter counts only mail received before this; absent when it is not paused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_at: Option<String>,
    /// `pin_position`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_position: Option<i64>,
    /// `notify`
    pub notify: bool,
    /// `created_at`
    pub created_at: String,
    /// Set for a deleted folder that the history still holds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<String>,
}

/// The one place the caller gave a message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportedPlacement {
    /// `message_id`
    pub message_id: String,
    /// The folder; absent when the message was put into Primary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
}

/// `ExportedFolderOperation` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportedFolderOperation {
    /// `operation_id`
    pub operation_id: String,
    /// `applied_at`
    pub applied_at: String,
    /// `undone_at`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undone_at: Option<String>,
    /// JSON text of what was done to filters and messages.
    pub changes: String,
}

/// `DeletionState` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum DeletionState {
    /// `requested`
    #[serde(rename = "requested")]
    Requested,
    /// `running`
    #[serde(rename = "running")]
    Running,
    /// `completed`
    #[serde(rename = "completed")]
    Completed,
    /// `failed`
    #[serde(rename = "failed")]
    Failed,
    /// `cancelled`
    #[serde(rename = "cancelled")]
    Cancelled,
}

impl DeletionState {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            DeletionState::Requested => "requested",
            DeletionState::Running => "running",
            DeletionState::Completed => "completed",
            DeletionState::Failed => "failed",
            DeletionState::Cancelled => "cancelled",
        }
    }
}

/// The caller's account deletion request (P12.11; ADR-0015 retention rule).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountDeletion {
    /// `deletion_id`
    pub deletion_id: String,
    /// `state`
    pub state: DeletionState,
    /// `requested_at`
    pub requested_at: String,
    /// The latest time the erase completes (requested_at + 30 days, ADR-0015 [PROPOSED]).
    pub complete_by: String,
    /// Sessions of the caller this call revoked (on a replay, those signed in since the last revoke).
    pub sessions_revoked: i64,
}

/// The AI feature (MVP; AI search has its own endpoint, `POST /v1/ai/search`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AiTask {
    /// `summary`
    #[serde(rename = "summary")]
    Summary,
    /// `reply_draft`
    #[serde(rename = "reply_draft")]
    ReplyDraft,
    /// `compose`
    #[serde(rename = "compose")]
    Compose,
    /// `translate`
    #[serde(rename = "translate")]
    Translate,
}

impl AiTask {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AiTask::Summary => "summary",
            AiTask::ReplyDraft => "reply_draft",
            AiTask::Compose => "compose",
            AiTask::Translate => "translate",
        }
    }
}

/// One AI request over messages of one account. `summary`, `reply_draft` and `translate` need at least one message or `draft_text`; `compose` needs an `instruction` or `draft_text`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiRequest {
    /// `task`
    pub task: AiTask,
    /// `account_id`
    pub account_id: String,
    /// Live messages of the account (at most 20, no repeats), in the order given to the model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_ids: Option<Vec<String>>,
    /// The user's draft (compose/rewrite, translate); treated as untrusted content, source `draft`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_text: Option<String>,
    /// The user's own request (trusted instruction).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instruction: Option<String>,
    /// BCP 47 tag of the output language (translate, reply).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_language: Option<String>,
    /// Manual model choice; absent = the auto router.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    /// The user's explicit permission, for this request, to send the context to another provider or away from the manual choice after a failure. Default false.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_provider_switch: Option<bool>,
    /// Output limit in tokens (also the credit ceiling); 1024 when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<i64>,
    /// Optional JSON Schema (as JSON text) of a structured answer, in the supported subset: an object root; type, properties, required, additionalProperties false, items, enum (strings), minLength, maxLength, maxItems, description, title. The answer is then `output_json`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<String>,
}

/// `AiSelection` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AiSelection {
    /// `auto`
    #[serde(rename = "auto")]
    Auto,
    /// `manual`
    #[serde(rename = "manual")]
    Manual,
}

impl AiSelection {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AiSelection::Auto => "auto",
            AiSelection::Manual => "manual",
        }
    }
}

/// complete, length (the output limit / credit ceiling was reached) or stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AiFinish {
    /// `complete`
    #[serde(rename = "complete")]
    Complete,
    /// `length`
    #[serde(rename = "length")]
    Length,
    /// `stopped`
    #[serde(rename = "stopped")]
    Stopped,
}

impl AiFinish {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AiFinish::Complete => "complete",
            AiFinish::Length => "length",
            AiFinish::Stopped => "stopped",
        }
    }
}

/// `AiUsage` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiUsage {
    /// `input_tokens`
    pub input_tokens: i64,
    /// `output_tokens`
    pub output_tokens: i64,
    /// `estimated`
    pub estimated: bool,
}

/// An organization's managed AI credits in integer units (P15.02).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreditBalance {
    /// Units a new managed AI request may reserve.
    pub available: i64,
    /// Units held by managed AI requests that have not settled yet.
    pub reserved: i64,
}

/// Credits of a managed call in integer units (absent for BYOK).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiCredits {
    /// Units reserved for the answering call (its ceiling).
    pub reserved: i64,
    /// Units charged over all attempts; never more than what was reserved.
    pub charged: i64,
    /// Usage was ambiguous or the settlement is pending; reconciled against the provider's figures.
    pub reconcile: bool,
}

/// A candidate output: a draft or read-only text (or `output_json` for a structured request). Applying it is a separate, separately authorized step.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiResult {
    /// `model_id`
    pub model_id: String,
    /// `provider`
    pub provider: String,
    /// `source`
    pub source: ModelSource,
    /// `selection`
    pub selection: AiSelection,
    /// The context reached a provider other than the first one (with the user's permission).
    pub provider_switched: bool,
    /// Free-text output.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Structured output as JSON text, conforming to the request's `output_schema`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_json: Option<String>,
    /// `finish`
    pub finish: AiFinish,
    /// Source IDs of the untrusted content, in prompt order (message IDs and `draft`).
    pub sources: Vec<String>,
    /// `usage`
    pub usage: AiUsage,
    /// `credits`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits: Option<AiCredits>,
}

/// One AI search over one account.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiSearchRequest {
    /// `account_id`
    pub account_id: String,
    /// The user's question (trusted instruction; also the rank query). Never stored.
    pub question: String,
    /// The client's lexical search text, used for the provider's server search. Never stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    /// The client's local full-text hits of the account, best first, no repeats (at most 20).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_message_ids: Option<Vec<String>>,
    /// The client's local index answered its search for the whole mailbox (default false).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_complete: Option<bool>,
    /// BCP 47 tag of the answer language.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_language: Option<String>,
    /// Manual model choice; absent = the auto router.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    /// As in `AiRequest`. Default false.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_provider_switch: Option<bool>,
    /// Output limit in tokens (also the credit ceiling of the answer); 1024 when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<i64>,
}

/// Which lexical search found the candidate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AiSearchOrigin {
    /// `local`
    #[serde(rename = "local")]
    Local,
    /// `provider`
    #[serde(rename = "provider")]
    Provider,
    /// `both`
    #[serde(rename = "both")]
    Both,
}

impl AiSearchOrigin {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AiSearchOrigin::Local => "local",
            AiSearchOrigin::Provider => "provider",
            AiSearchOrigin::Both => "both",
        }
    }
}

/// One candidate, best first. Sender, subject, receive time and thread are present for provider-found messages (transient, never stored); the client labels local ones from its cache.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiSearchHit {
    /// `message_id`
    pub message_id: String,
    /// `origin`
    pub origin: AiSearchOrigin,
    /// Transient relevance from the rerank; absent when not reranked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    /// `thread_id`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    /// `received_at`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub received_at: Option<String>,
    /// `sender`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender: Option<String>,
    /// `subject`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
}

/// What one AI search searched.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiSearchedScope {
    /// `account_id`
    pub account_id: String,
    /// Local candidates the client sent.
    pub local_candidates: i64,
    /// The client stated that its local index answered the whole mailbox.
    pub local_complete: bool,
    /// The provider's server search ran.
    pub provider_searched: bool,
    /// The provider search covered everything asked for.
    pub provider_complete: bool,
    /// Readable candidates considered (at most 20).
    pub candidates: i64,
    /// Candidates the answer was built from.
    pub answered_from: i64,
    /// The answering model reranked the candidates; false = lexical order.
    pub reranked: bool,
}

/// Why coverage is not complete: local_partial (the device index did not answer the whole mailbox), provider_not_searched, provider_partial, candidates_cut (more than 20 candidates), unreadable_candidates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AiSearchGap {
    /// `local_partial`
    #[serde(rename = "local_partial")]
    LocalPartial,
    /// `provider_not_searched`
    #[serde(rename = "provider_not_searched")]
    ProviderNotSearched,
    /// `provider_partial`
    #[serde(rename = "provider_partial")]
    ProviderPartial,
    /// `candidates_cut`
    #[serde(rename = "candidates_cut")]
    CandidatesCut,
    /// `unreadable_candidates`
    #[serde(rename = "unreadable_candidates")]
    UnreadableCandidates,
}

impl AiSearchGap {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AiSearchGap::LocalPartial => "local_partial",
            AiSearchGap::ProviderNotSearched => "provider_not_searched",
            AiSearchGap::ProviderPartial => "provider_partial",
            AiSearchGap::CandidatesCut => "candidates_cut",
            AiSearchGap::UnreadableCandidates => "unreadable_candidates",
        }
    }
}

/// Completeness indicator: `complete` means every lexical candidate of the whole mailbox was considered; it is never a claim of full semantic coverage of the archive.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiSearchCoverage {
    /// `complete`
    pub complete: bool,
    /// `gaps`
    pub gaps: Vec<AiSearchGap>,
}

/// An AI search answer (read-only) with its candidates, scope and coverage.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiSearchResult {
    /// `answer`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<AiResult>,
    /// `results`
    pub results: Vec<AiSearchHit>,
    /// `searched_scope`
    pub searched_scope: AiSearchedScope,
    /// `coverage`
    pub coverage: AiSearchCoverage,
}

/// snooze (virtual `snoozed_until` on a message or thread) or followup (awaiting a reply to a message).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ReminderKind {
    /// `snooze`
    #[serde(rename = "snooze")]
    Snooze,
    /// `followup`
    #[serde(rename = "followup")]
    Followup,
}

impl ReminderKind {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ReminderKind::Snooze => "snooze",
            ReminderKind::Followup => "followup",
        }
    }
}

/// pending until `due_at`; due once it passed (a snoozed item is back in the views); done (a follow-up whose reply arrived); cancelled (by the caller).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ReminderState {
    /// `pending`
    #[serde(rename = "pending")]
    Pending,
    /// `due`
    #[serde(rename = "due")]
    Due,
    /// `done`
    #[serde(rename = "done")]
    Done,
    /// `cancelled`
    #[serde(rename = "cancelled")]
    Cancelled,
}

impl ReminderState {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ReminderState::Pending => "pending",
            ReminderState::Due => "due",
            ReminderState::Done => "done",
            ReminderState::Cancelled => "cancelled",
        }
    }
}

/// replied: a later message names the followed one in In-Reply-To/References and is not in Sent; uncertain: only the thread holds a later message (possibly a subject-fallback match); none: no reply seen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum FollowupReply {
    /// `none`
    #[serde(rename = "none")]
    None,
    /// `replied`
    #[serde(rename = "replied")]
    Replied,
    /// `uncertain`
    #[serde(rename = "uncertain")]
    Uncertain,
}

impl FollowupReply {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            FollowupReply::None => "none",
            FollowupReply::Replied => "replied",
            FollowupReply::Uncertain => "uncertain",
        }
    }
}

/// One snooze or follow-up of the caller (view state; never a provider change, I-07).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Reminder {
    /// `reminder_id`
    pub reminder_id: String,
    /// `kind`
    pub kind: ReminderKind,
    /// `account_id`
    pub account_id: String,
    /// The message (exactly one of message_id and thread_id).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    /// The thread (snooze only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    /// `due_at`
    pub due_at: String,
    /// `state`
    pub state: ReminderState,
    /// `reply`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<FollowupReply>,
    /// A push wake-up was attempted for it (inside the caller's working hours).
    pub notified: bool,
    /// `revision`
    pub revision: i64,
}

/// `ReminderList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReminderList {
    /// `reminders`
    pub reminders: Vec<Reminder>,
}

/// `ReminderCreate` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReminderCreate {
    /// `kind`
    pub kind: ReminderKind,
    /// `account_id`
    pub account_id: String,
    /// `message_id`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    /// `thread_id`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    /// When it falls due (RFC 3339, in the future, at most 5 years ahead).
    pub due_at: String,
}

/// `WorkingHours` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkingHours {
    /// `enabled`
    pub enabled: bool,
    /// IANA time zone (present while enabled).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    /// ISO weekdays inside working hours (1 = Monday … 7 = Sunday); empty while off.
    pub days: Vec<i64>,
    /// `start_minute`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_minute: Option<i64>,
    /// `end_minute`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_minute: Option<i64>,
    /// Whether this moment is inside the working hours (true while they are off).
    pub inside_now: bool,
    /// 0 while never set.
    pub revision: i64,
}

/// `WorkingHoursChange` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkingHoursChange {
    /// `enabled`
    pub enabled: bool,
    /// `time_zone`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    /// `days`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days: Option<Vec<i64>>,
    /// `start_minute`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_minute: Option<i64>,
    /// `end_minute`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_minute: Option<i64>,
}

/// A send with a chosen time that has not started submitting (or was cancelled recently).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScheduledSend {
    /// `operation_id`
    pub operation_id: String,
    /// `account_id`
    pub account_id: String,
    /// `draft_id`
    pub draft_id: String,
    /// `send_at`
    pub send_at: String,
    /// `send_state`
    pub send_state: SendState,
    /// Why it is paused, retrying or cancelled (draft_changed, plan_downgraded, a provider error kind…).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_code: Option<String>,
    /// The caller holds a send grant and the send has not started submitting.
    pub can_cancel: bool,
}

/// `ScheduledSendList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScheduledSendList {
    /// `sends`
    pub sends: Vec<ScheduledSend>,
}

/// The caller's organizations (P14.25), personal organization first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrganizationList {
    /// `organizations`
    pub organizations: Vec<OrganizationMembership>,
}

/// A new company organization (P14.25).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrganizationCreate {
    /// Display name; surrounding whitespace is trimmed and it must not be empty after that.
    pub name: String,
}

/// A member's role inside a team.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TeamRole {
    /// `lead`
    #[serde(rename = "lead")]
    Lead,
    /// `member`
    #[serde(rename = "member")]
    Member,
}

impl TeamRole {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            TeamRole::Lead => "lead",
            TeamRole::Member => "member",
        }
    }
}

/// `TeamMember` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TeamMember {
    /// `membership_id`
    pub membership_id: String,
    /// `role`
    pub role: TeamRole,
}

/// One team of the organization (P14.25) with its members, product IDs only.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Team {
    /// `team_id`
    pub team_id: String,
    /// `name`
    pub name: String,
    /// `members`
    pub members: Vec<TeamMember>,
    /// `created_at`
    pub created_at: String,
    /// `revision`
    pub revision: i64,
}

/// `TeamList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TeamList {
    /// `teams`
    pub teams: Vec<Team>,
}

/// `TeamCreate` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TeamCreate {
    /// Team name, unique among the organization's live teams; surrounding whitespace is trimmed.
    pub name: String,
}

/// `TeamMemberPut` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TeamMemberPut {
    /// `role`
    pub role: TeamRole,
}

/// What a grant allows on the account: read; draft (and read); send_as / send_on_behalf (send, draft and read); manage (everything, including granting others and changing account state).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MailboxGrantScope {
    /// `read`
    #[serde(rename = "read")]
    Read,
    /// `draft`
    #[serde(rename = "draft")]
    Draft,
    /// `send_as`
    #[serde(rename = "send_as")]
    SendAs,
    /// `send_on_behalf`
    #[serde(rename = "send_on_behalf")]
    SendOnBehalf,
    /// `manage`
    #[serde(rename = "manage")]
    Manage,
}

impl MailboxGrantScope {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            MailboxGrantScope::Read => "read",
            MailboxGrantScope::Draft => "draft",
            MailboxGrantScope::SendAs => "send_as",
            MailboxGrantScope::SendOnBehalf => "send_on_behalf",
            MailboxGrantScope::Manage => "manage",
        }
    }
}

/// `GranteeType` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum GranteeType {
    /// `member`
    #[serde(rename = "member")]
    Member,
    /// `team`
    #[serde(rename = "team")]
    Team,
}

impl GranteeType {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            GranteeType::Member => "member",
            GranteeType::Team => "team",
        }
    }
}

/// One mailbox grant (P14.25); product IDs only, never an address.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MailboxGrant {
    /// `grant_id`
    pub grant_id: String,
    /// `account_id`
    pub account_id: String,
    /// `grantee_type`
    pub grantee_type: GranteeType,
    /// The grantee membership ID or team ID, per `grantee_type`.
    pub grantee_id: String,
    /// `scope`
    pub scope: MailboxGrantScope,
    /// `granted_by_membership_id`
    pub granted_by_membership_id: String,
    /// The grant stops working at this time; absent = no expiry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    /// Present once the grant is revoked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<String>,
    /// `created_at`
    pub created_at: String,
    /// `revision`
    pub revision: i64,
}

/// `MailboxGrantList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MailboxGrantList {
    /// `grants`
    pub grants: Vec<MailboxGrant>,
}

/// `MailboxGrantCreate` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MailboxGrantCreate {
    /// `account_id`
    pub account_id: String,
    /// `grantee_type`
    pub grantee_type: GranteeType,
    /// A membership ID (`member`) or team ID (`team`) of the organization.
    pub grantee_id: String,
    /// `scope`
    pub scope: MailboxGrantScope,
    /// Optional RFC 3339 expiry in the future.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

/// `PolicyScope` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PolicyScope {
    /// `organization`
    #[serde(rename = "organization")]
    Organization,
    /// `team`
    #[serde(rename = "team")]
    Team,
    /// `user`
    #[serde(rename = "user")]
    User,
}

impl PolicyScope {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            PolicyScope::Organization => "organization",
            PolicyScope::Team => "team",
            PolicyScope::User => "user",
        }
    }
}

/// `PolicyKind` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PolicyKind {
    /// `ai_models`
    #[serde(rename = "ai_models")]
    AiModels,
    /// `byok`
    #[serde(rename = "byok")]
    Byok,
    /// `agent_access`
    #[serde(rename = "agent_access")]
    AgentAccess,
    /// `auto_send`
    #[serde(rename = "auto_send")]
    AutoSend,
    /// `external_sharing`
    #[serde(rename = "external_sharing")]
    ExternalSharing,
    /// `retention`
    #[serde(rename = "retention")]
    Retention,
    /// `notification_previews`
    #[serde(rename = "notification_previews")]
    NotificationPreviews,
}

impl PolicyKind {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            PolicyKind::AiModels => "ai_models",
            PolicyKind::Byok => "byok",
            PolicyKind::AgentAccess => "agent_access",
            PolicyKind::AutoSend => "auto_send",
            PolicyKind::ExternalSharing => "external_sharing",
            PolicyKind::Retention => "retention",
            PolicyKind::NotificationPreviews => "notification_previews",
        }
    }
}

/// One live policy document (P14.25); `revision` is its policy version.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Policy {
    /// `policy_id`
    pub policy_id: String,
    /// `scope`
    pub scope: PolicyScope,
    /// The team, for `scope: team`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
    /// The membership, for `scope: user`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership_id: Option<String>,
    /// `kind`
    pub kind: PolicyKind,
    /// JSON text of the policy document (an object).
    pub document: String,
    /// `enabled`
    pub enabled: bool,
    /// `updated_at`
    pub updated_at: String,
    /// `revision`
    pub revision: i64,
}

/// `PolicyList` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PolicyList {
    /// `policies`
    pub policies: Vec<Policy>,
}

/// `PolicyPut` object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PolicyPut {
    /// `scope`
    pub scope: PolicyScope,
    /// Required for `scope: team`, absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
    /// Required for `scope: user`, absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership_id: Option<String>,
    /// `kind`
    pub kind: PolicyKind,
    /// JSON text of the policy document (an object).
    pub document: String,
    /// `enabled`
    pub enabled: bool,
    /// The stored revision this change is based on; a mismatch is conflict.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<i64>,
}

/// `HealthStatus` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum HealthStatus {
    /// `ok`
    #[serde(rename = "ok")]
    Ok,
}

impl HealthStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            HealthStatus::Ok => "ok",
        }
    }
}

/// The caller's current Screener choice for the message's From sender; none = no choice (a cleared one).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MessageClassificationScreener {
    /// `allow`
    #[serde(rename = "allow")]
    Allow,
    /// `deny`
    #[serde(rename = "deny")]
    Deny,
    /// `none`
    #[serde(rename = "none")]
    None,
}

impl MessageClassificationScreener {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            MessageClassificationScreener::Allow => "allow",
            MessageClassificationScreener::Deny => "deny",
            MessageClassificationScreener::None => "none",
        }
    }
}

/// `MessageClassificationCategoriesItem` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MessageClassificationCategoriesItem {
    /// `personal`
    #[serde(rename = "personal")]
    Personal,
    /// `business`
    #[serde(rename = "business")]
    Business,
    /// `finance`
    #[serde(rename = "finance")]
    Finance,
    /// `security`
    #[serde(rename = "security")]
    Security,
    /// `incident`
    #[serde(rename = "incident")]
    Incident,
    /// `receipt`
    #[serde(rename = "receipt")]
    Receipt,
    /// `promotion`
    #[serde(rename = "promotion")]
    Promotion,
    /// `newsletter`
    #[serde(rename = "newsletter")]
    Newsletter,
    /// `social`
    #[serde(rename = "social")]
    Social,
    /// `support`
    #[serde(rename = "support")]
    Support,
    /// `legal`
    #[serde(rename = "legal")]
    Legal,
}

impl MessageClassificationCategoriesItem {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            MessageClassificationCategoriesItem::Personal => "personal",
            MessageClassificationCategoriesItem::Business => "business",
            MessageClassificationCategoriesItem::Finance => "finance",
            MessageClassificationCategoriesItem::Security => "security",
            MessageClassificationCategoriesItem::Incident => "incident",
            MessageClassificationCategoriesItem::Receipt => "receipt",
            MessageClassificationCategoriesItem::Promotion => "promotion",
            MessageClassificationCategoriesItem::Newsletter => "newsletter",
            MessageClassificationCategoriesItem::Social => "social",
            MessageClassificationCategoriesItem::Support => "support",
            MessageClassificationCategoriesItem::Legal => "legal",
        }
    }
}

/// The desired run state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum BackfillControlRequestStatus {
    /// `running`
    #[serde(rename = "running")]
    Running,
    /// `paused`
    #[serde(rename = "paused")]
    Paused,
    /// `cancelled`
    #[serde(rename = "cancelled")]
    Cancelled,
}

impl BackfillControlRequestStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            BackfillControlRequestStatus::Running => "running",
            BackfillControlRequestStatus::Paused => "paused",
            BackfillControlRequestStatus::Cancelled => "cancelled",
        }
    }
}

/// none = the account has no backfill; failed = it gave up.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum BackfillStatus {
    /// `none`
    #[serde(rename = "none")]
    None,
    /// `running`
    #[serde(rename = "running")]
    Running,
    /// `paused`
    #[serde(rename = "paused")]
    Paused,
    /// `cancelled`
    #[serde(rename = "cancelled")]
    Cancelled,
    /// `done`
    #[serde(rename = "done")]
    Done,
    /// `failed`
    #[serde(rename = "failed")]
    Failed,
}

impl BackfillStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            BackfillStatus::None => "none",
            BackfillStatus::Running => "running",
            BackfillStatus::Paused => "paused",
            BackfillStatus::Cancelled => "cancelled",
            BackfillStatus::Done => "done",
            BackfillStatus::Failed => "failed",
        }
    }
}

/// The stage being fetched, while running or paused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum BackfillStage {
    /// `recent`
    #[serde(rename = "recent")]
    Recent,
    /// `flagged`
    #[serde(rename = "flagged")]
    Flagged,
    /// `history`
    #[serde(rename = "history")]
    History,
    /// `full`
    #[serde(rename = "full")]
    Full,
}

impl BackfillStage {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            BackfillStage::Recent => "recent",
            BackfillStage::Flagged => "flagged",
            BackfillStage::History => "history",
            BackfillStage::Full => "full",
        }
    }
}

/// How certain the threading is (ADR-0006).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ThreadPageConfidence {
    /// `low`
    #[serde(rename = "low")]
    Low,
    /// `medium`
    #[serde(rename = "medium")]
    Medium,
    /// `high`
    #[serde(rename = "high")]
    High,
}

impl ThreadPageConfidence {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ThreadPageConfidence::Low => "low",
            ThreadPageConfidence::Medium => "medium",
            ThreadPageConfidence::High => "high",
        }
    }
}

/// `ThreadPageStatus` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ThreadPageStatus {
    /// `open`
    #[serde(rename = "open")]
    Open,
    /// `pending`
    #[serde(rename = "pending")]
    Pending,
    /// `closed`
    #[serde(rename = "closed")]
    Closed,
}

impl ThreadPageStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            ThreadPageStatus::Open => "open",
            ThreadPageStatus::Pending => "pending",
            ThreadPageStatus::Closed => "closed",
        }
    }
}

/// `McpAuthorizationDecisionDecision` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum McpAuthorizationDecisionDecision {
    /// `approve`
    #[serde(rename = "approve")]
    Approve,
    /// `deny`
    #[serde(rename = "deny")]
    Deny,
}

impl McpAuthorizationDecisionDecision {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            McpAuthorizationDecisionDecision::Approve => "approve",
            McpAuthorizationDecisionDecision::Deny => "deny",
        }
    }
}

/// The draft's current provider copy, or the original named by `original_message_id`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum DraftAttachmentRefSource {
    /// `draft`
    #[serde(rename = "draft")]
    Draft,
    /// `original`
    #[serde(rename = "original")]
    Original,
}

impl DraftAttachmentRefSource {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            DraftAttachmentRefSource::Draft => "draft",
            DraftAttachmentRefSource::Original => "original",
        }
    }
}

/// The list endpoint answered the one-click POST with a 2xx status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum UnsubscribeResultStatus {
    /// `accepted`
    #[serde(rename = "accepted")]
    Accepted,
}

impl UnsubscribeResultStatus {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            UnsubscribeResultStatus::Accepted => "accepted",
        }
    }
}

/// `OverrideRequestImportance` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OverrideRequestImportance {
    /// `important`
    #[serde(rename = "important")]
    Important,
    /// `not_important`
    #[serde(rename = "not_important")]
    NotImportant,
}

impl OverrideRequestImportance {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            OverrideRequestImportance::Important => "important",
            OverrideRequestImportance::NotImportant => "not_important",
        }
    }
}

/// `OverrideRequestCategoriesItem` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OverrideRequestCategoriesItem {
    /// `personal`
    #[serde(rename = "personal")]
    Personal,
    /// `business`
    #[serde(rename = "business")]
    Business,
    /// `finance`
    #[serde(rename = "finance")]
    Finance,
    /// `security`
    #[serde(rename = "security")]
    Security,
    /// `incident`
    #[serde(rename = "incident")]
    Incident,
    /// `receipt`
    #[serde(rename = "receipt")]
    Receipt,
    /// `promotion`
    #[serde(rename = "promotion")]
    Promotion,
    /// `newsletter`
    #[serde(rename = "newsletter")]
    Newsletter,
    /// `social`
    #[serde(rename = "social")]
    Social,
    /// `support`
    #[serde(rename = "support")]
    Support,
    /// `legal`
    #[serde(rename = "legal")]
    Legal,
}

impl OverrideRequestCategoriesItem {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            OverrideRequestCategoriesItem::Personal => "personal",
            OverrideRequestCategoriesItem::Business => "business",
            OverrideRequestCategoriesItem::Finance => "finance",
            OverrideRequestCategoriesItem::Security => "security",
            OverrideRequestCategoriesItem::Incident => "incident",
            OverrideRequestCategoriesItem::Receipt => "receipt",
            OverrideRequestCategoriesItem::Promotion => "promotion",
            OverrideRequestCategoriesItem::Newsletter => "newsletter",
            OverrideRequestCategoriesItem::Social => "social",
            OverrideRequestCategoriesItem::Support => "support",
            OverrideRequestCategoriesItem::Legal => "legal",
        }
    }
}

/// `OverrideRequestTasksItem` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OverrideRequestTasksItem {
    /// `action_required`
    #[serde(rename = "action_required")]
    ActionRequired,
    /// `reply_expected`
    #[serde(rename = "reply_expected")]
    ReplyExpected,
}

impl OverrideRequestTasksItem {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            OverrideRequestTasksItem::ActionRequired => "action_required",
            OverrideRequestTasksItem::ReplyExpected => "reply_expected",
        }
    }
}

/// The caller's newest Screener choice for the sender; absent when none.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MessagePriorityScreener {
    /// `allow`
    #[serde(rename = "allow")]
    Allow,
    /// `deny`
    #[serde(rename = "deny")]
    Deny,
}

impl MessagePriorityScreener {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            MessagePriorityScreener::Allow => "allow",
            MessagePriorityScreener::Deny => "deny",
        }
    }
}

/// `FolderSenderKind` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum FolderSenderKind {
    /// `address`
    #[serde(rename = "address")]
    Address,
    /// `domain`
    #[serde(rename = "domain")]
    Domain,
}

impl FolderSenderKind {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            FolderSenderKind::Address => "address",
            FolderSenderKind::Domain => "domain",
        }
    }
}

/// What it was above all: a new or deleted folder, a saved filter, messages moved (perhaps with a change to filters), only senders of filters changed, a pause, its end, or only a pin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum FolderHistoryItemKind {
    /// `create`
    #[serde(rename = "create")]
    Create,
    /// `delete`
    #[serde(rename = "delete")]
    Delete,
    /// `edit`
    #[serde(rename = "edit")]
    Edit,
    /// `move`
    #[serde(rename = "move")]
    Move,
    /// `senders`
    #[serde(rename = "senders")]
    Senders,
    /// `pause`
    #[serde(rename = "pause")]
    Pause,
    /// `resume`
    #[serde(rename = "resume")]
    Resume,
    /// `pin`
    #[serde(rename = "pin")]
    Pin,
}

impl FolderHistoryItemKind {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            FolderHistoryItemKind::Create => "create",
            FolderHistoryItemKind::Delete => "delete",
            FolderHistoryItemKind::Edit => "edit",
            FolderHistoryItemKind::Move => "move",
            FolderHistoryItemKind::Senders => "senders",
            FolderHistoryItemKind::Pause => "pause",
            FolderHistoryItemKind::Resume => "resume",
            FolderHistoryItemKind::Pin => "pin",
        }
    }
}

/// `TelemetryEventSurface` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TelemetryEventSurface {
    /// `web`
    #[serde(rename = "web")]
    Web,
    /// `ios`
    #[serde(rename = "ios")]
    Ios,
    /// `android`
    #[serde(rename = "android")]
    Android,
    /// `macos`
    #[serde(rename = "macos")]
    Macos,
    /// `windows`
    #[serde(rename = "windows")]
    Windows,
    /// `linux`
    #[serde(rename = "linux")]
    Linux,
}

impl TelemetryEventSurface {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            TelemetryEventSurface::Web => "web",
            TelemetryEventSurface::Ios => "ios",
            TelemetryEventSurface::Android => "android",
            TelemetryEventSurface::Macos => "macos",
            TelemetryEventSurface::Windows => "windows",
            TelemetryEventSurface::Linux => "linux",
        }
    }
}

/// `TelemetryEventPlan` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TelemetryEventPlan {
    /// `free`
    #[serde(rename = "free")]
    Free,
    /// `pro`
    #[serde(rename = "pro")]
    Pro,
    /// `ai`
    #[serde(rename = "ai")]
    Ai,
    /// `team`
    #[serde(rename = "team")]
    Team,
    /// `self_hosted`
    #[serde(rename = "self_hosted")]
    SelfHosted,
}

impl TelemetryEventPlan {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            TelemetryEventPlan::Free => "free",
            TelemetryEventPlan::Pro => "pro",
            TelemetryEventPlan::Ai => "ai",
            TelemetryEventPlan::Team => "team",
            TelemetryEventPlan::SelfHosted => "self_hosted",
        }
    }
}

/// `AiKillSwitchScope` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AiKillSwitchScope {
    /// `deployment`
    #[serde(rename = "deployment")]
    Deployment,
    /// `organization`
    #[serde(rename = "organization")]
    Organization,
}

impl AiKillSwitchScope {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AiKillSwitchScope::Deployment => "deployment",
            AiKillSwitchScope::Organization => "organization",
        }
    }
}

/// `AiKillSwitchReason` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AiKillSwitchReason {
    /// `cap`
    #[serde(rename = "cap")]
    Cap,
    /// `spike`
    #[serde(rename = "spike")]
    Spike,
    /// `operator`
    #[serde(rename = "operator")]
    Operator,
}

impl AiKillSwitchReason {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AiKillSwitchReason::Cap => "cap",
            AiKillSwitchReason::Spike => "spike",
            AiKillSwitchReason::Operator => "operator",
        }
    }
}

/// `AiKillSwitchChangeAction` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AiKillSwitchChangeAction {
    /// `kill`
    #[serde(rename = "kill")]
    Kill,
    /// `reset`
    #[serde(rename = "reset")]
    Reset,
}

impl AiKillSwitchChangeAction {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AiKillSwitchChangeAction::Kill => "kill",
            AiKillSwitchChangeAction::Reset => "reset",
        }
    }
}

/// `AiKillSwitchChangeScope` enumeration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AiKillSwitchChangeScope {
    /// `deployment`
    #[serde(rename = "deployment")]
    Deployment,
    /// `organization`
    #[serde(rename = "organization")]
    Organization,
}

impl AiKillSwitchChangeScope {
    /// The wire value.
    pub const fn as_str(self) -> &'static str {
        match self {
            AiKillSwitchChangeScope::Deployment => "deployment",
            AiKillSwitchChangeScope::Organization => "organization",
        }
    }
}

/// One operation of the contract: `operationId`, method, path template, scope (`x-scope`) and whether it
/// is public (`security: []`, no token).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OperationSpec {
    /// `operationId`.
    pub id: &'static str,
    /// HTTP method.
    pub method: &'static str,
    /// Path template.
    pub path: &'static str,
    /// Scope named by `x-scope`.
    pub scope: &'static str,
    /// `true` when the operation needs no token.
    pub public: bool,
}

/// An HTTP request to send with the caller's transport.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    /// HTTP method.
    pub method: &'static str,
    /// Path below the backend base URL.
    pub path: String,
    /// Headers to send (name, value).
    pub headers: Vec<(&'static str, String)>,
    /// JSON request body (send with `Content-Type: application/json`), if the operation has one.
    pub body: Option<String>,
    /// Raw upload body (send with `Content-Type: application/octet-stream`), if the operation takes one (P12.19).
    pub bytes: Option<Vec<u8>>,
    /// Whether the bearer product token must be attached.
    pub authenticated: bool,
}

/// Percent-encodes one path segment or query component (RFC 3986 unreserved characters stay).
pub fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn query_string(params: &[(&'static str, String)]) -> String {
    if params.is_empty() {
        return String::new();
    }
    let parts: Vec<String> = params
        .iter()
        .map(|(k, v)| format!("{}={}", encode_component(k), encode_component(v)))
        .collect();
    format!("?{}", parts.join("&"))
}

impl Request {
    /// Absolute URL below `base_url` (a trailing slash is ignored).
    pub fn url(&self, base_url: &str) -> String {
        format!("{}{}", base_url.trim_end_matches('/'), self.path)
    }
}

/// A received HTTP response, borrowed from the caller's transport.
#[derive(Debug, Clone, Copy)]
pub struct Response<'a> {
    /// HTTP status code.
    pub status: u16,
    /// Response headers (name, value); names compare case-insensitively.
    pub headers: &'a [(String, String)],
    /// Raw body bytes.
    pub body: &'a [u8],
}

impl Response<'_> {
    /// First header value with this name (case-insensitive).
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// A failed API call.
#[derive(Debug, Clone, PartialEq)]
pub enum ClientError {
    /// The typed JSON error of the contract.
    Api {
        /// HTTP status code.
        status: u16,
        /// The error body.
        error: ErrorBody,
        /// Seconds from `Retry-After` (429).
        retry_after: Option<u64>,
    },
    /// A typed JSON error whose `code` this client does not know yet. Codes are additive, so the envelope
    /// is kept and the caller treats it by its status (the TypeScript client's `unexpected_response` rule).
    UnknownCode {
        /// HTTP status code.
        status: u16,
        /// The unknown wire code, e.g. `quota_exceeded`.
        code: String,
        /// Human-readable message.
        message: String,
        /// Whether a retry can succeed.
        retryable: bool,
        /// Correlation ID of the failed request.
        request_id: String,
        /// Seconds from `Retry-After` (429).
        retry_after: Option<u64>,
    },
    /// A response that does not match the contract.
    Unexpected {
        /// HTTP status code.
        status: u16,
        /// Why it did not match.
        reason: String,
    },
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ClientError::Api { status, error, .. } => {
                write!(f, "{status} {}: {}", error.code.as_str(), error.message)
            }
            ClientError::UnknownCode {
                status,
                code,
                message,
                ..
            } => write!(f, "{status} {code}: {message}"),
            ClientError::Unexpected { status, reason } => write!(f, "{status}: {reason}"),
        }
    }
}

impl std::error::Error for ClientError {}

fn decode<T: DeserializeOwned>(response: &Response<'_>) -> Result<T, ClientError> {
    let status = response.status;
    if (200..300).contains(&status) {
        return serde_json::from_slice(response.body).map_err(|e| ClientError::Unexpected {
            status,
            reason: format!("body does not match the contract: {e}"),
        });
    }
    let retry_after = response
        .header(headers::RETRY_AFTER)
        .and_then(|v| v.trim().parse().ok());
    // The typed JSON error is an object whose `error` is an object: serde would otherwise read a JSON array
    // positionally into the struct fields (`{"error":["code","msg",true,"req"]}`), which is not the contract.
    // Only the `error` object is decoded; other top-level fields are skipped unparsed, so an extra field the
    // number model cannot hold (`"diagnostic":1e400`) does not hide a valid envelope or its `Retry-After`.
    // A derived struct also accepts a JSON array positionally, so the body must open as an object.
    // The typed structs are then read from the bytes, never through `serde_json::Value`: a `Value` keeps the
    // last of two equal keys, while a derived struct rejects a repeated field (`{"error":[],"error":{...}}`).
    let body = response.body;
    let is_envelope = body.trim_ascii_start().starts_with(b"{")
        && serde_json::from_slice::<ErrorEnvelope>(body).is_ok_and(|e| e.error.is_object());
    if !is_envelope {
        return Err(ClientError::Unexpected {
            status,
            reason: "error response is not the typed JSON error".to_string(),
        });
    }
    if let Ok(typed) = serde_json::from_slice::<Error>(body) {
        return Err(ClientError::Api {
            status,
            error: typed.error,
            retry_after,
        });
    }
    match serde_json::from_slice::<OpenError>(body) {
        Ok(OpenError { error: e }) if !e.code.is_empty() => Err(ClientError::UnknownCode {
            status,
            code: e.code,
            message: e.message,
            retryable: e.retryable,
            request_id: e.request_id,
            retry_after,
        }),
        _ => Err(ClientError::Unexpected {
            status,
            reason: "error response is not the typed JSON error".to_string(),
        }),
    }
}

/// The `Location` of a `302` answer (a browser-navigation operation); any other answer is an error.
#[allow(dead_code)]
fn decode_redirect(response: &Response<'_>) -> Result<String, ClientError> {
    let status = response.status;
    if status == 302 {
        return response
            .header("Location")
            .map(str::to_owned)
            .ok_or(ClientError::Unexpected {
                status,
                reason: "redirect without Location".to_string(),
            });
    }
    if (200..400).contains(&status) {
        return Err(ClientError::Unexpected {
            status,
            reason: "expected a 302 redirect".to_string(),
        });
    }
    decode::<serde::de::IgnoredAny>(response).map(|_| String::new())
}

/// The body bytes of a `2xx` binary download; any other answer is decoded as the typed error.
#[allow(dead_code)]
fn decode_binary(response: &Response<'_>) -> Result<Vec<u8>, ClientError> {
    if (200..300).contains(&response.status) {
        return Ok(response.body.to_vec());
    }
    decode::<serde::de::IgnoredAny>(response).map(|_| Vec::new())
}

/// The top-level error object: only `error` is read, every other field is skipped without being parsed.
#[derive(Deserialize)]
struct ErrorEnvelope {
    error: serde_json::Value,
}

/// The typed JSON error with an open `code`, read when the closed [`ErrorCode`] does not know the code.
#[derive(Deserialize)]
struct OpenError {
    error: OpenErrorBody,
}

#[derive(Deserialize)]
struct OpenErrorBody {
    code: String,
    message: String,
    retryable: bool,
    request_id: String,
}

/// Every operation of the contract. The server route table must declare an authorization for each
/// (cross-tenant harness, I-09); an operation without one fails the harness.
pub const OPERATIONS: &[OperationSpec] = &[
    OperationSpec {
        id: "getHealth",
        method: "GET",
        path: "/health",
        scope: "public",
        public: true,
    },
    OperationSpec {
        id: "getCapabilities",
        method: "GET",
        path: "/v1/capabilities",
        scope: "public",
        public: true,
    },
    OperationSpec {
        id: "getMe",
        method: "GET",
        path: "/v1/me",
        scope: "profile:read",
        public: false,
    },
    OperationSpec {
        id: "requestAccountDeletion",
        method: "DELETE",
        path: "/v1/me",
        scope: "privacy:manage",
        public: false,
    },
    OperationSpec {
        id: "getEntitlements",
        method: "GET",
        path: "/v1/entitlements",
        scope: "profile:read",
        public: false,
    },
    OperationSpec {
        id: "listAccounts",
        method: "GET",
        path: "/v1/accounts",
        scope: "accounts:read",
        public: false,
    },
    OperationSpec {
        id: "connectAccount",
        method: "POST",
        path: "/v1/accounts",
        scope: "accounts:write",
        public: false,
    },
    OperationSpec {
        id: "discoverAccountSettings",
        method: "POST",
        path: "/v1/accounts/discovery",
        scope: "accounts:write",
        public: false,
    },
    OperationSpec {
        id: "disconnectAccount",
        method: "DELETE",
        path: "/v1/accounts/{account_id}",
        scope: "accounts:manage",
        public: false,
    },
    OperationSpec {
        id: "renewAccountCredential",
        method: "PUT",
        path: "/v1/accounts/{account_id}/credential",
        scope: "accounts:manage",
        public: false,
    },
    OperationSpec {
        id: "setSenderName",
        method: "PUT",
        path: "/v1/accounts/{account_id}/sender-name",
        scope: "accounts:manage",
        public: false,
    },
    OperationSpec {
        id: "listSenderAddresses",
        method: "GET",
        path: "/v1/accounts/{account_id}/sender-addresses",
        scope: "mail:draft",
        public: false,
    },
    OperationSpec {
        id: "addSenderAlias",
        method: "POST",
        path: "/v1/accounts/{account_id}/sender-addresses",
        scope: "accounts:manage",
        public: false,
    },
    OperationSpec {
        id: "removeSenderAlias",
        method: "DELETE",
        path: "/v1/accounts/{account_id}/sender-addresses/{alias_id}",
        scope: "accounts:manage",
        public: false,
    },
    OperationSpec {
        id: "verifySenderAlias",
        method: "POST",
        path: "/v1/accounts/{account_id}/sender-addresses/{alias_id}/verify",
        scope: "accounts:manage",
        public: false,
    },
    OperationSpec {
        id: "getAccountSnapshot",
        method: "GET",
        path: "/v1/accounts/{account_id}/snapshot",
        scope: "sync:read",
        public: false,
    },
    OperationSpec {
        id: "getAccountChanges",
        method: "GET",
        path: "/v1/accounts/{account_id}/changes",
        scope: "sync:read",
        public: false,
    },
    OperationSpec {
        id: "getBackfill",
        method: "GET",
        path: "/v1/accounts/{account_id}/backfill",
        scope: "sync:read",
        public: false,
    },
    OperationSpec {
        id: "setBackfillPlan",
        method: "PUT",
        path: "/v1/accounts/{account_id}/backfill",
        scope: "accounts:write",
        public: false,
    },
    OperationSpec {
        id: "controlBackfill",
        method: "PATCH",
        path: "/v1/accounts/{account_id}/backfill",
        scope: "accounts:write",
        public: false,
    },
    OperationSpec {
        id: "createAction",
        method: "POST",
        path: "/v1/actions",
        scope: "mail:modify",
        public: false,
    },
    OperationSpec {
        id: "getOperation",
        method: "GET",
        path: "/v1/operations/{operation_id}",
        scope: "operation:read",
        public: false,
    },
    OperationSpec {
        id: "cancelOperation",
        method: "POST",
        path: "/v1/operations/{operation_id}/cancel",
        scope: "mail:send",
        public: false,
    },
    OperationSpec {
        id: "createDraft",
        method: "POST",
        path: "/v1/drafts",
        scope: "mail:draft",
        public: false,
    },
    OperationSpec {
        id: "getDraft",
        method: "GET",
        path: "/v1/drafts/{draft_id}",
        scope: "mail:draft",
        public: false,
    },
    OperationSpec {
        id: "updateDraft",
        method: "PATCH",
        path: "/v1/drafts/{draft_id}",
        scope: "mail:draft",
        public: false,
    },
    OperationSpec {
        id: "deleteDraft",
        method: "DELETE",
        path: "/v1/drafts/{draft_id}",
        scope: "mail:draft",
        public: false,
    },
    OperationSpec {
        id: "sendDraft",
        method: "POST",
        path: "/v1/drafts/{draft_id}/send",
        scope: "mail:send",
        public: false,
    },
    OperationSpec {
        id: "addDraftAttachment",
        method: "POST",
        path: "/v1/drafts/{draft_id}/attachments",
        scope: "mail:draft",
        public: false,
    },
    OperationSpec {
        id: "searchMail",
        method: "POST",
        path: "/v1/search",
        scope: "mail:search",
        public: false,
    },
    OperationSpec {
        id: "getMessageContext",
        method: "POST",
        path: "/v1/context",
        scope: "mail:context",
        public: false,
    },
    OperationSpec {
        id: "getStreamGrant",
        method: "GET",
        path: "/v1/accounts/{account_id}/messages/{message_id}/stream-grant",
        scope: "mail:body",
        public: false,
    },
    OperationSpec {
        id: "getMessageBody",
        method: "GET",
        path: "/v1/accounts/{account_id}/messages/{message_id}/body",
        scope: "mail:body",
        public: false,
    },
    OperationSpec {
        id: "getMessageSource",
        method: "GET",
        path: "/v1/accounts/{account_id}/messages/{message_id}/source",
        scope: "mail:raw",
        public: false,
    },
    OperationSpec {
        id: "listAttachments",
        method: "GET",
        path: "/v1/accounts/{account_id}/messages/{message_id}/attachments",
        scope: "mail:attachments",
        public: false,
    },
    OperationSpec {
        id: "getMessageEnvelopes",
        method: "POST",
        path: "/v1/accounts/{account_id}/envelopes",
        scope: "mail:body",
        public: false,
    },
    OperationSpec {
        id: "getAttachment",
        method: "GET",
        path: "/v1/accounts/{account_id}/messages/{message_id}/attachments/{part_id}",
        scope: "mail:attachments",
        public: false,
    },
    OperationSpec {
        id: "getRemoteImage",
        method: "GET",
        path: "/v1/accounts/{account_id}/messages/{message_id}/remote-images/{image_index}",
        scope: "mail:body",
        public: false,
    },
    OperationSpec {
        id: "unsubscribeMessage",
        method: "POST",
        path: "/v1/accounts/{account_id}/messages/{message_id}/unsubscribe",
        scope: "mail:modify",
        public: false,
    },
    OperationSpec {
        id: "changeClassificationOverride",
        method: "POST",
        path: "/v1/classifications/{message_id}/override",
        scope: "boxes:write",
        public: false,
    },
    OperationSpec {
        id: "listSmartBoxes",
        method: "GET",
        path: "/v1/smart-boxes",
        scope: "boxes:read",
        public: false,
    },
    OperationSpec {
        id: "createSmartBox",
        method: "POST",
        path: "/v1/smart-boxes",
        scope: "boxes:write",
        public: false,
    },
    OperationSpec {
        id: "getSmartBox",
        method: "GET",
        path: "/v1/smart-boxes/{box_id}",
        scope: "boxes:read",
        public: false,
    },
    OperationSpec {
        id: "updateSmartBox",
        method: "PATCH",
        path: "/v1/smart-boxes/{box_id}",
        scope: "boxes:write",
        public: false,
    },
    OperationSpec {
        id: "deleteSmartBox",
        method: "DELETE",
        path: "/v1/smart-boxes/{box_id}",
        scope: "boxes:write",
        public: false,
    },
    OperationSpec {
        id: "previewSmartBox",
        method: "GET",
        path: "/v1/smart-boxes/{box_id}/preview",
        scope: "boxes:read",
        public: false,
    },
    OperationSpec {
        id: "listUserFolders",
        method: "GET",
        path: "/v1/user-folders",
        scope: "folders:read",
        public: false,
    },
    OperationSpec {
        id: "createUserFolder",
        method: "POST",
        path: "/v1/user-folders",
        scope: "folders:write",
        public: false,
    },
    OperationSpec {
        id: "updateUserFolder",
        method: "PATCH",
        path: "/v1/user-folders/{folder_id}",
        scope: "folders:write",
        public: false,
    },
    OperationSpec {
        id: "deleteUserFolder",
        method: "DELETE",
        path: "/v1/user-folders/{folder_id}",
        scope: "folders:write",
        public: false,
    },
    OperationSpec {
        id: "saveUserFolderFilter",
        method: "PUT",
        path: "/v1/user-folders/{folder_id}/filter",
        scope: "folders:write",
        public: false,
    },
    OperationSpec {
        id: "listFolderOperations",
        method: "GET",
        path: "/v1/folder-operations",
        scope: "folders:read",
        public: false,
    },
    OperationSpec {
        id: "applyFolderOperation",
        method: "POST",
        path: "/v1/folder-operations",
        scope: "folders:write",
        public: false,
    },
    OperationSpec {
        id: "undoFolderOperation",
        method: "POST",
        path: "/v1/folder-operations/{operation_id}/undo",
        scope: "folders:write",
        public: false,
    },
    OperationSpec {
        id: "listAutomations",
        method: "GET",
        path: "/v1/automations",
        scope: "automation:read",
        public: false,
    },
    OperationSpec {
        id: "createAutomation",
        method: "POST",
        path: "/v1/automations",
        scope: "automation:write",
        public: false,
    },
    OperationSpec {
        id: "getAutomation",
        method: "GET",
        path: "/v1/automations/{policy_id}",
        scope: "automation:read",
        public: false,
    },
    OperationSpec {
        id: "updateAutomation",
        method: "PATCH",
        path: "/v1/automations/{policy_id}",
        scope: "automation:write",
        public: false,
    },
    OperationSpec {
        id: "killAutomation",
        method: "POST",
        path: "/v1/automations/{policy_id}/kill",
        scope: "automation:write",
        public: false,
    },
    OperationSpec {
        id: "dryRunAutomation",
        method: "GET",
        path: "/v1/automations/{policy_id}/dry-run",
        scope: "automation:read",
        public: false,
    },
    OperationSpec {
        id: "authorizeAccountOAuth",
        method: "POST",
        path: "/v1/accounts/{account_id}/oauth/authorize",
        scope: "accounts:write",
        public: false,
    },
    OperationSpec {
        id: "accountOAuthCallback",
        method: "GET",
        path: "/v1/accounts/oauth/callback",
        scope: "public",
        public: true,
    },
    OperationSpec {
        id: "authorizeSignIn",
        method: "GET",
        path: "/v1/auth/authorize",
        scope: "public",
        public: true,
    },
    OperationSpec {
        id: "signInCallback",
        method: "GET",
        path: "/v1/auth/callback",
        scope: "public",
        public: true,
    },
    OperationSpec {
        id: "requestToken",
        method: "POST",
        path: "/v1/auth/token",
        scope: "public",
        public: true,
    },
    OperationSpec {
        id: "listSessions",
        method: "GET",
        path: "/v1/sessions",
        scope: "profile:read",
        public: false,
    },
    OperationSpec {
        id: "revokeSession",
        method: "DELETE",
        path: "/v1/sessions/{session_id}",
        scope: "profile:write",
        public: false,
    },
    OperationSpec {
        id: "registerPush",
        method: "PUT",
        path: "/v1/devices/{device_id}/push",
        scope: "profile:write",
        public: false,
    },
    OperationSpec {
        id: "unregisterPush",
        method: "DELETE",
        path: "/v1/devices/{device_id}/push",
        scope: "profile:write",
        public: false,
    },
    OperationSpec {
        id: "getNotificationPreviews",
        method: "GET",
        path: "/v1/me/notification-previews",
        scope: "profile:read",
        public: false,
    },
    OperationSpec {
        id: "setNotificationPreviews",
        method: "PUT",
        path: "/v1/me/notification-previews",
        scope: "profile:write",
        public: false,
    },
    OperationSpec {
        id: "listAgentGrants",
        method: "GET",
        path: "/v1/agent-grants",
        scope: "grants:manage",
        public: false,
    },
    OperationSpec {
        id: "createAgentGrant",
        method: "POST",
        path: "/v1/agent-grants",
        scope: "grants:manage",
        public: false,
    },
    OperationSpec {
        id: "revokeAgentGrant",
        method: "DELETE",
        path: "/v1/agent-grants/{grant_id}",
        scope: "grants:manage",
        public: false,
    },
    OperationSpec {
        id: "getMcpAuthorization",
        method: "GET",
        path: "/v1/mcp-authorizations/{authorization_id}",
        scope: "grants:manage",
        public: false,
    },
    OperationSpec {
        id: "decideMcpAuthorization",
        method: "POST",
        path: "/v1/mcp-authorizations/{authorization_id}/decide",
        scope: "grants:manage",
        public: false,
    },
    OperationSpec {
        id: "listApprovals",
        method: "GET",
        path: "/v1/approvals",
        scope: "approvals:read",
        public: false,
    },
    OperationSpec {
        id: "requestApproval",
        method: "POST",
        path: "/v1/approvals",
        scope: "mail:send",
        public: false,
    },
    OperationSpec {
        id: "getApproval",
        method: "GET",
        path: "/v1/approvals/{approval_id}",
        scope: "approvals:decide",
        public: false,
    },
    OperationSpec {
        id: "decideApproval",
        method: "POST",
        path: "/v1/approvals/{approval_id}/decide",
        scope: "approvals:decide",
        public: false,
    },
    OperationSpec {
        id: "listWebhooks",
        method: "GET",
        path: "/v1/webhooks",
        scope: "webhooks:manage",
        public: false,
    },
    OperationSpec {
        id: "createWebhook",
        method: "POST",
        path: "/v1/webhooks",
        scope: "webhooks:manage",
        public: false,
    },
    OperationSpec {
        id: "deleteWebhook",
        method: "DELETE",
        path: "/v1/webhooks/{webhook_id}",
        scope: "webhooks:manage",
        public: false,
    },
    OperationSpec {
        id: "rotateWebhookSecret",
        method: "POST",
        path: "/v1/webhooks/{webhook_id}/rotate-secret",
        scope: "webhooks:manage",
        public: false,
    },
    OperationSpec {
        id: "listWebhookDeliveries",
        method: "GET",
        path: "/v1/webhooks/{webhook_id}/deliveries",
        scope: "webhooks:manage",
        public: false,
    },
    OperationSpec {
        id: "replayWebhookDelivery",
        method: "POST",
        path: "/v1/webhooks/{webhook_id}/deliveries/{delivery_id}/replay",
        scope: "webhooks:manage",
        public: false,
    },
    OperationSpec {
        id: "listModels",
        method: "GET",
        path: "/v1/models",
        scope: "ai:read",
        public: false,
    },
    OperationSpec {
        id: "getTelemetryConsent",
        method: "GET",
        path: "/v1/telemetry/consent",
        scope: "profile:read",
        public: false,
    },
    OperationSpec {
        id: "setTelemetryConsent",
        method: "PUT",
        path: "/v1/telemetry/consent",
        scope: "profile:write",
        public: false,
    },
    OperationSpec {
        id: "recordTelemetryEvent",
        method: "POST",
        path: "/v1/telemetry/events",
        scope: "profile:write",
        public: false,
    },
    OperationSpec {
        id: "getOperatorMetrics",
        method: "GET",
        path: "/v1/operator/metrics",
        scope: "operator",
        public: false,
    },
    OperationSpec {
        id: "listAiKillSwitches",
        method: "GET",
        path: "/v1/operator/ai/kill-switches",
        scope: "operator",
        public: false,
    },
    OperationSpec {
        id: "changeAiKillSwitch",
        method: "POST",
        path: "/v1/operator/ai/kill-switches",
        scope: "operator",
        public: false,
    },
    OperationSpec {
        id: "getCredits",
        method: "GET",
        path: "/v1/credits",
        scope: "ai:read",
        public: false,
    },
    OperationSpec {
        id: "createAiRequest",
        method: "POST",
        path: "/v1/ai/requests",
        scope: "ai:invoke",
        public: false,
    },
    OperationSpec {
        id: "aiSearch",
        method: "POST",
        path: "/v1/ai/search",
        scope: "ai:invoke",
        public: false,
    },
    OperationSpec {
        id: "getAiConsent",
        method: "GET",
        path: "/v1/ai/consent",
        scope: "ai:read",
        public: false,
    },
    OperationSpec {
        id: "setAiConsent",
        method: "PUT",
        path: "/v1/ai/consent",
        scope: "ai:invoke",
        public: false,
    },
    OperationSpec {
        id: "exportAccountData",
        method: "POST",
        path: "/v1/privacy/export",
        scope: "privacy:manage",
        public: false,
    },
    OperationSpec {
        id: "listByokKeys",
        method: "GET",
        path: "/v1/ai/byok-keys",
        scope: "ai:read",
        public: false,
    },
    OperationSpec {
        id: "putByokKey",
        method: "PUT",
        path: "/v1/ai/byok-keys/{provider}",
        scope: "profile:write",
        public: false,
    },
    OperationSpec {
        id: "revokeByokKey",
        method: "DELETE",
        path: "/v1/ai/byok-keys/{provider}",
        scope: "profile:write",
        public: false,
    },
    OperationSpec {
        id: "listReminders",
        method: "GET",
        path: "/v1/reminders",
        scope: "sync:read",
        public: false,
    },
    OperationSpec {
        id: "createReminder",
        method: "POST",
        path: "/v1/reminders",
        scope: "mail:modify",
        public: false,
    },
    OperationSpec {
        id: "cancelReminder",
        method: "POST",
        path: "/v1/reminders/{reminder_id}/cancel",
        scope: "mail:modify",
        public: false,
    },
    OperationSpec {
        id: "getWorkingHours",
        method: "GET",
        path: "/v1/me/working-hours",
        scope: "profile:read",
        public: false,
    },
    OperationSpec {
        id: "setWorkingHours",
        method: "PUT",
        path: "/v1/me/working-hours",
        scope: "profile:write",
        public: false,
    },
    OperationSpec {
        id: "listScheduledSends",
        method: "GET",
        path: "/v1/sends/scheduled",
        scope: "operation:read",
        public: false,
    },
    OperationSpec {
        id: "listMemberships",
        method: "GET",
        path: "/v1/memberships",
        scope: "org:read",
        public: false,
    },
    OperationSpec {
        id: "inviteMember",
        method: "POST",
        path: "/v1/memberships",
        scope: "org:manage",
        public: false,
    },
    OperationSpec {
        id: "changeMembershipRole",
        method: "PATCH",
        path: "/v1/memberships/{membership_id}",
        scope: "org:manage",
        public: false,
    },
    OperationSpec {
        id: "removeMembership",
        method: "DELETE",
        path: "/v1/memberships/{membership_id}",
        scope: "org:manage",
        public: false,
    },
    OperationSpec {
        id: "acceptMembership",
        method: "POST",
        path: "/v1/memberships/{membership_id}/accept",
        scope: "profile:write",
        public: false,
    },
    OperationSpec {
        id: "listMyInvitations",
        method: "GET",
        path: "/v1/me/invitations",
        scope: "profile:read",
        public: false,
    },
    OperationSpec {
        id: "listAuditEvents",
        method: "GET",
        path: "/v1/audit",
        scope: "audit:read",
        public: false,
    },
    OperationSpec {
        id: "listFolders",
        method: "GET",
        path: "/v1/accounts/{account_id}/folders",
        scope: "mail:metadata",
        public: false,
    },
    OperationSpec {
        id: "listMessages",
        method: "GET",
        path: "/v1/messages",
        scope: "mail:metadata",
        public: false,
    },
    OperationSpec {
        id: "getThread",
        method: "GET",
        path: "/v1/threads/{thread_id}",
        scope: "mail:metadata",
        public: false,
    },
    OperationSpec {
        id: "listEvents",
        method: "GET",
        path: "/v1/events",
        scope: "events:read",
        public: false,
    },
    OperationSpec {
        id: "listOrganizations",
        method: "GET",
        path: "/v1/organizations",
        scope: "org:read",
        public: false,
    },
    OperationSpec {
        id: "createOrganization",
        method: "POST",
        path: "/v1/organizations",
        scope: "org:manage",
        public: false,
    },
    OperationSpec {
        id: "listTeams",
        method: "GET",
        path: "/v1/teams",
        scope: "org:read",
        public: false,
    },
    OperationSpec {
        id: "createTeam",
        method: "POST",
        path: "/v1/teams",
        scope: "org:manage",
        public: false,
    },
    OperationSpec {
        id: "putTeamMember",
        method: "PUT",
        path: "/v1/teams/{team_id}/members/{membership_id}",
        scope: "org:manage",
        public: false,
    },
    OperationSpec {
        id: "removeTeamMember",
        method: "DELETE",
        path: "/v1/teams/{team_id}/members/{membership_id}",
        scope: "org:manage",
        public: false,
    },
    OperationSpec {
        id: "listMailboxGrants",
        method: "GET",
        path: "/v1/mailbox-grants",
        scope: "org:manage",
        public: false,
    },
    OperationSpec {
        id: "createMailboxGrant",
        method: "POST",
        path: "/v1/mailbox-grants",
        scope: "org:manage",
        public: false,
    },
    OperationSpec {
        id: "revokeMailboxGrant",
        method: "DELETE",
        path: "/v1/mailbox-grants/{grant_id}",
        scope: "org:manage",
        public: false,
    },
    OperationSpec {
        id: "listPolicies",
        method: "GET",
        path: "/v1/policies",
        scope: "policy:read",
        public: false,
    },
    OperationSpec {
        id: "putPolicy",
        method: "PUT",
        path: "/v1/policies",
        scope: "policy:manage",
        public: false,
    },
];

/// Process liveness. `GET /health` · scope `public`.
pub fn get_health_request(request_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/health".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: false,
    }
}

/// Decodes the response of [`get_health_request`].
pub fn get_health_decode(response: &Response<'_>) -> Result<Health, ClientError> {
    decode(response)
}

/// Capability and version handshake. `GET /v1/capabilities` · scope `public`.
pub fn get_capabilities_request(request_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/capabilities".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: false,
    }
}

/// Decodes the response of [`get_capabilities_request`].
pub fn get_capabilities_decode(response: &Response<'_>) -> Result<Capabilities, ClientError> {
    decode(response)
}

/// The signed-in user and their organizations. `GET /v1/me` · scope `profile:read`.
pub fn get_me_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/me".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_me_request`].
pub fn get_me_decode(response: &Response<'_>) -> Result<Me, ClientError> {
    decode(response)
}

/// Request deletion of the caller's ToWhom account (step-up). `DELETE /v1/me` · scope `privacy:manage`.
pub fn request_account_deletion_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: "/v1/me".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`request_account_deletion_request`].
pub fn request_account_deletion_decode(
    response: &Response<'_>,
) -> Result<AccountDeletion, ClientError> {
    decode(response)
}

/// The request organization's plan and what it includes. `GET /v1/entitlements` · scope `profile:read`.
pub fn get_entitlements_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/entitlements".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_entitlements_request`].
pub fn get_entitlements_decode(response: &Response<'_>) -> Result<Entitlements, ClientError> {
    decode(response)
}

/// The mailbox accounts of the request organization the caller can read. `GET /v1/accounts` · scope `accounts:read`.
pub fn list_accounts_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/accounts".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_accounts_request`].
pub fn list_accounts_decode(response: &Response<'_>) -> Result<AccountList, ClientError> {
    decode(response)
}

/// Connect a mailbox account (credential to the vault, or OAuth start). `POST /v1/accounts` · scope `accounts:write`.
pub fn connect_account_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &ConnectAccountRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/accounts".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`connect_account_request`].
pub fn connect_account_decode(response: &Response<'_>) -> Result<ConnectedAccount, ClientError> {
    decode(response)
}

/// Find the servers of an address for the "Other (IMAP/JMAP)" preset (autodiscovery, P12.12). `POST /v1/accounts/discovery` · scope `accounts:write`.
pub fn discover_account_settings_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &DiscoverAccountRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/accounts/discovery".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`discover_account_settings_request`].
pub fn discover_account_settings_decode(
    response: &Response<'_>,
) -> Result<AccountDiscovery, ClientError> {
    decode(response)
}

/// Disconnect a mailbox account and revoke everything tied to it (step-up). `DELETE /v1/accounts/{account_id}` · scope `accounts:manage`.
pub fn disconnect_account_request(
    account_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!("/v1/accounts/{}", encode_component(account_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`disconnect_account_request`].
pub fn disconnect_account_decode(
    response: &Response<'_>,
) -> Result<AccountDisconnected, ClientError> {
    decode(response)
}

/// Replace the refused password of a mailbox account that needs a new sign-in (step-up). `PUT /v1/accounts/{account_id}/credential` · scope `accounts:manage`.
pub fn renew_account_credential_request(
    account_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &RenewAccountCredentialRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PUT",
        path: format!("/v1/accounts/{}/credential", encode_component(account_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`renew_account_credential_request`].
pub fn renew_account_credential_decode(
    response: &Response<'_>,
) -> Result<AccountCredentialStored, ClientError> {
    decode(response)
}

/// Set or remove the name recipients see for mail from this mailbox account. `PUT /v1/accounts/{account_id}/sender-name` · scope `accounts:manage`.
pub fn set_sender_name_request(
    account_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &SetSenderNameRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PUT",
        path: format!("/v1/accounts/{}/sender-name", encode_component(account_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`set_sender_name_request`].
pub fn set_sender_name_decode(response: &Response<'_>) -> Result<SenderAddress, ClientError> {
    decode(response)
}

/// The From addresses of one mailbox account (own address, provider identities, declared aliases). `GET /v1/accounts/{account_id}/sender-addresses` · scope `mail:draft`.
pub fn list_sender_addresses_request(
    account_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!(
            "/v1/accounts/{}/sender-addresses",
            encode_component(account_id)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_sender_addresses_request`].
pub fn list_sender_addresses_decode(
    response: &Response<'_>,
) -> Result<SenderAddressList, ClientError> {
    decode(response)
}

/// Declare a From alias of an IMAP/SMTP account (unverified until checked once). `POST /v1/accounts/{account_id}/sender-addresses` · scope `accounts:manage`.
pub fn add_sender_alias_request(
    account_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &AddSenderAliasRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!(
            "/v1/accounts/{}/sender-addresses",
            encode_component(account_id)
        ),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`add_sender_alias_request`].
pub fn add_sender_alias_decode(response: &Response<'_>) -> Result<SenderAddress, ClientError> {
    decode(response)
}

/// Remove a declared From alias. `DELETE /v1/accounts/{account_id}/sender-addresses/{alias_id}` · scope `accounts:manage`.
pub fn remove_sender_alias_request(
    account_id: &str,
    alias_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!(
            "/v1/accounts/{}/sender-addresses/{}",
            encode_component(account_id),
            encode_component(alias_id)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`remove_sender_alias_request`].
pub fn remove_sender_alias_decode(
    response: &Response<'_>,
) -> Result<SenderAliasRemoved, ClientError> {
    decode(response)
}

/// Verify a declared alias once with a test submission to the account's own address (human action). `POST /v1/accounts/{account_id}/sender-addresses/{alias_id}/verify` · scope `accounts:manage`.
pub fn verify_sender_alias_request(
    account_id: &str,
    alias_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!(
            "/v1/accounts/{}/sender-addresses/{}/verify",
            encode_component(account_id),
            encode_component(alias_id)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`verify_sender_alias_request`].
pub fn verify_sender_alias_decode(response: &Response<'_>) -> Result<SenderAddress, ClientError> {
    decode(response)
}

/// Initial or resync metadata of one mailbox account. `GET /v1/accounts/{account_id}/snapshot` · scope `sync:read`.
pub fn get_account_snapshot_request(
    account_id: &str,
    page_token: Option<&str>,
    limit: Option<i64>,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = page_token {
        q.push(("page_token", v.to_string()));
    }
    if let Some(v) = limit {
        q.push(("limit", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!(
            "/v1/accounts/{}/snapshot{}",
            encode_component(account_id),
            query_string(&q)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_account_snapshot_request`].
pub fn get_account_snapshot_decode(response: &Response<'_>) -> Result<Snapshot, ClientError> {
    decode(response)
}

/// Changes of one mailbox account after a cursor. `GET /v1/accounts/{account_id}/changes` · scope `sync:read`.
pub fn get_account_changes_request(
    account_id: &str,
    cursor: &str,
    limit: Option<i64>,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = vec![("cursor", cursor.to_string())];
    if let Some(v) = limit {
        q.push(("limit", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!(
            "/v1/accounts/{}/changes{}",
            encode_component(account_id),
            query_string(&q)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_account_changes_request`].
pub fn get_account_changes_decode(response: &Response<'_>) -> Result<ChangePage, ClientError> {
    decode(response)
}

/// The account's history backfill and its progress. `GET /v1/accounts/{account_id}/backfill` · scope `sync:read`.
pub fn get_backfill_request(
    account_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/accounts/{}/backfill", encode_component(account_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_backfill_request`].
pub fn get_backfill_decode(response: &Response<'_>) -> Result<Backfill, ClientError> {
    decode(response)
}

/// Set the account's history backfill plan (the user's offline-scope choice). `PUT /v1/accounts/{account_id}/backfill` · scope `accounts:write`.
pub fn set_backfill_plan_request(
    account_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &BackfillPlanRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PUT",
        path: format!("/v1/accounts/{}/backfill", encode_component(account_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`set_backfill_plan_request`].
pub fn set_backfill_plan_decode(response: &Response<'_>) -> Result<Backfill, ClientError> {
    decode(response)
}

/// Pause, resume or cancel the account's history backfill. `PATCH /v1/accounts/{account_id}/backfill` · scope `accounts:write`.
pub fn control_backfill_request(
    account_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &BackfillControlRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PATCH",
        path: format!("/v1/accounts/{}/backfill", encode_component(account_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`control_backfill_request`].
pub fn control_backfill_decode(response: &Response<'_>) -> Result<Backfill, ClientError> {
    decode(response)
}

/// Idempotent mailbox action (read, star, archive, move, trash). `POST /v1/actions` · scope `mail:modify`.
pub fn create_action_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &MailActionRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/actions".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_action_request`].
pub fn create_action_decode(response: &Response<'_>) -> Result<Operation, ClientError> {
    decode(response)
}

/// Status of an asynchronous mutation. `GET /v1/operations/{operation_id}` · scope `operation:read`.
pub fn get_operation_request(
    operation_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/operations/{}", encode_component(operation_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_operation_request`].
pub fn get_operation_decode(response: &Response<'_>) -> Result<Operation, ClientError> {
    decode(response)
}

/// Cancel a send before it starts submitting (atomic claim). `POST /v1/operations/{operation_id}/cancel` · scope `mail:send`.
pub fn cancel_operation_request(
    operation_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!("/v1/operations/{}/cancel", encode_component(operation_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`cancel_operation_request`].
pub fn cancel_operation_decode(response: &Response<'_>) -> Result<Operation, ClientError> {
    decode(response)
}

/// Save a new draft to the provider's Drafts. `POST /v1/drafts` · scope `mail:draft`.
pub fn create_draft_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &CreateDraftRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/drafts".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_draft_request`].
pub fn create_draft_decode(response: &Response<'_>) -> Result<Draft, ClientError> {
    decode(response)
}

/// A draft's reference, revision and whether a send holds it. `GET /v1/drafts/{draft_id}` · scope `mail:draft`.
pub fn get_draft_request(
    draft_id: &str,
    save_key: Option<&str>,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = save_key {
        q.push(("save_key", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!(
            "/v1/drafts/{}{}",
            encode_component(draft_id),
            query_string(&q)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_draft_request`].
pub fn get_draft_decode(response: &Response<'_>) -> Result<Draft, ClientError> {
    decode(response)
}

/// Replace a draft with an edit made from a known revision. `PATCH /v1/drafts/{draft_id}` · scope `mail:draft`.
pub fn update_draft_request(
    draft_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &UpdateDraftRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PATCH",
        path: format!("/v1/drafts/{}", encode_component(draft_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`update_draft_request`].
pub fn update_draft_decode(response: &Response<'_>) -> Result<Draft, ClientError> {
    decode(response)
}

/// Delete a draft; its provider copy moves to Trash (human action). `DELETE /v1/drafts/{draft_id}` · scope `mail:draft`.
pub fn delete_draft_request(
    draft_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!("/v1/drafts/{}", encode_component(draft_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`delete_draft_request`].
pub fn delete_draft_decode(response: &Response<'_>) -> Result<DraftDeleted, ClientError> {
    decode(response)
}

/// Send a draft after the undo window, or schedule it (human action). `POST /v1/drafts/{draft_id}/send` · scope `mail:send`.
pub fn send_draft_request(
    draft_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &SendDraftRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!("/v1/drafts/{}/send", encode_component(draft_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`send_draft_request`].
pub fn send_draft_decode(response: &Response<'_>) -> Result<Operation, ClientError> {
    decode(response)
}

/// Stream one file into a draft as a new attachment part (next revision). `POST /v1/drafts/{draft_id}/attachments` · scope `mail:draft`.
#[allow(clippy::too_many_arguments)]
pub fn add_draft_attachment_request(
    draft_id: &str,
    base_revision: i64,
    idempotency_key: &str,
    attachment_name: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    attachment_type: Option<&str>,
    body: &[u8],
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = vec![
        (headers::IDEMPOTENCY_KEY, idempotency_key.to_string()),
        (headers::ATTACHMENT_NAME, attachment_name.to_string()),
    ];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    if let Some(v) = attachment_type {
        hdrs.push((headers::ATTACHMENT_TYPE, v.to_string()));
    }
    let q: Vec<(&'static str, String)> = vec![("base_revision", base_revision.to_string())];
    Request {
        method: "POST",
        path: format!(
            "/v1/drafts/{}/attachments{}",
            encode_component(draft_id),
            query_string(&q)
        ),
        headers: hdrs,
        body: None,
        bytes: Some(body.to_vec()),
        authenticated: true,
    }
}

/// Decodes the response of [`add_draft_attachment_request`].
pub fn add_draft_attachment_decode(response: &Response<'_>) -> Result<Draft, ClientError> {
    decode(response)
}

/// Provider-side search completing the client's local search. `POST /v1/search` · scope `mail:search`.
pub fn search_mail_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &SearchRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/search".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`search_mail_request`].
pub fn search_mail_decode(response: &Response<'_>) -> Result<SearchResult, ClientError> {
    decode(response)
}

/// Token-budgeted representation of one message for AI and agents. `POST /v1/context` · scope `mail:context`.
pub fn get_message_context_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &ContextRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/context".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_message_context_request`].
pub fn get_message_context_decode(response: &Response<'_>) -> Result<MessageContext, ClientError> {
    decode(response)
}

/// Short-lived grant for one message body or attachment stream. `GET /v1/accounts/{account_id}/messages/{message_id}/stream-grant` · scope `mail:body`.
pub fn get_stream_grant_request(
    account_id: &str,
    message_id: &str,
    target: &str,
    part_id: Option<&str>,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = vec![("target", target.to_string())];
    if let Some(v) = part_id {
        q.push(("part_id", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!(
            "/v1/accounts/{}/messages/{}/stream-grant{}",
            encode_component(account_id),
            encode_component(message_id),
            query_string(&q)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_stream_grant_request`].
pub fn get_stream_grant_decode(response: &Response<'_>) -> Result<StreamGrant, ClientError> {
    decode(response)
}

/// Stream one message body (sanitized HTML or plain text). `GET /v1/accounts/{account_id}/messages/{message_id}/body` · scope `mail:body`.
pub fn get_message_body_request(
    account_id: &str,
    message_id: &str,
    grant: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let q: Vec<(&'static str, String)> = vec![("grant", grant.to_string())];
    Request {
        method: "GET",
        path: format!(
            "/v1/accounts/{}/messages/{}/body{}",
            encode_component(account_id),
            encode_component(message_id),
            query_string(&q)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_message_body_request`].
pub fn get_message_body_decode(response: &Response<'_>) -> Result<MessageBodyContent, ClientError> {
    decode(response)
}

/// Stream the source of one message (raw MIME) as a download. `GET /v1/accounts/{account_id}/messages/{message_id}/source` · scope `mail:raw`.
pub fn get_message_source_request(
    account_id: &str,
    message_id: &str,
    grant: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let q: Vec<(&'static str, String)> = vec![("grant", grant.to_string())];
    Request {
        method: "GET",
        path: format!(
            "/v1/accounts/{}/messages/{}/source{}",
            encode_component(account_id),
            encode_component(message_id),
            query_string(&q)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_message_source_request`].
pub fn get_message_source_decode(response: &Response<'_>) -> Result<Vec<u8>, ClientError> {
    decode_binary(response)
}

/// List the attachment parts of one message (descriptors only). `GET /v1/accounts/{account_id}/messages/{message_id}/attachments` · scope `mail:attachments`.
pub fn list_attachments_request(
    account_id: &str,
    message_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!(
            "/v1/accounts/{}/messages/{}/attachments",
            encode_component(account_id),
            encode_component(message_id)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_attachments_request`].
pub fn list_attachments_decode(response: &Response<'_>) -> Result<AttachmentList, ClientError> {
    decode(response)
}

/// The envelopes of up to 50 messages of one account, read transiently from the provider. `POST /v1/accounts/{account_id}/envelopes` · scope `mail:body`.
pub fn get_message_envelopes_request(
    account_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &EnvelopeRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!("/v1/accounts/{}/envelopes", encode_component(account_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_message_envelopes_request`].
pub fn get_message_envelopes_decode(response: &Response<'_>) -> Result<EnvelopeList, ClientError> {
    decode(response)
}

/// Stream one attachment part as a download. `GET /v1/accounts/{account_id}/messages/{message_id}/attachments/{part_id}` · scope `mail:attachments`.
pub fn get_attachment_request(
    account_id: &str,
    message_id: &str,
    part_id: &str,
    grant: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let q: Vec<(&'static str, String)> = vec![("grant", grant.to_string())];
    Request {
        method: "GET",
        path: format!(
            "/v1/accounts/{}/messages/{}/attachments/{}{}",
            encode_component(account_id),
            encode_component(message_id),
            encode_component(part_id),
            query_string(&q)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_attachment_request`].
pub fn get_attachment_decode(response: &Response<'_>) -> Result<Vec<u8>, ClientError> {
    decode_binary(response)
}

/// Load one remote image of a message through the backend image proxy (user action only). `GET /v1/accounts/{account_id}/messages/{message_id}/remote-images/{image_index}` · scope `mail:body`.
pub fn get_remote_image_request(
    account_id: &str,
    message_id: &str,
    image_index: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!(
            "/v1/accounts/{}/messages/{}/remote-images/{}",
            encode_component(account_id),
            encode_component(message_id),
            encode_component(image_index)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_remote_image_request`].
pub fn get_remote_image_decode(response: &Response<'_>) -> Result<Vec<u8>, ClientError> {
    decode_binary(response)
}

/// RFC 8058 one-click unsubscribe from the list that sent a message. `POST /v1/accounts/{account_id}/messages/{message_id}/unsubscribe` · scope `mail:modify`.
pub fn unsubscribe_message_request(
    account_id: &str,
    message_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!(
            "/v1/accounts/{}/messages/{}/unsubscribe",
            encode_component(account_id),
            encode_component(message_id)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`unsubscribe_message_request`].
pub fn unsubscribe_message_decode(
    response: &Response<'_>,
) -> Result<UnsubscribeResult, ClientError> {
    decode(response)
}

/// Set or clear one of the caller's classification overrides (VIP, never important, Screener, correction). `POST /v1/classifications/{message_id}/override` · scope `boxes:write`.
pub fn change_classification_override_request(
    message_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &OverrideRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!(
            "/v1/classifications/{}/override",
            encode_component(message_id)
        ),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`change_classification_override_request`].
pub fn change_classification_override_decode(
    response: &Response<'_>,
) -> Result<MessagePriority, ClientError> {
    decode(response)
}

/// List the caller's custom smart boxes. `GET /v1/smart-boxes` · scope `boxes:read`.
pub fn list_smart_boxes_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/smart-boxes".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_smart_boxes_request`].
pub fn list_smart_boxes_decode(response: &Response<'_>) -> Result<SmartBoxList, ClientError> {
    decode(response)
}

/// Create a custom smart box as a draft and start scoring it. `POST /v1/smart-boxes` · scope `boxes:write`.
pub fn create_smart_box_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &SmartBoxCreate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/smart-boxes".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_smart_box_request`].
pub fn create_smart_box_decode(response: &Response<'_>) -> Result<SmartBox, ClientError> {
    decode(response)
}

/// Read one of the caller's custom smart boxes. `GET /v1/smart-boxes/{box_id}` · scope `boxes:read`.
pub fn get_smart_box_request(
    box_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/smart-boxes/{}", encode_component(box_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_smart_box_request`].
pub fn get_smart_box_decode(response: &Response<'_>) -> Result<SmartBox, ClientError> {
    decode(response)
}

/// Confirm a draft box and/or replace its definition. `PATCH /v1/smart-boxes/{box_id}` · scope `boxes:write`.
pub fn update_smart_box_request(
    box_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &SmartBoxUpdate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PATCH",
        path: format!("/v1/smart-boxes/{}", encode_component(box_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`update_smart_box_request`].
pub fn update_smart_box_decode(response: &Response<'_>) -> Result<SmartBox, ClientError> {
    decode(response)
}

/// Delete one of the caller's custom smart boxes. `DELETE /v1/smart-boxes/{box_id}` · scope `boxes:write`.
pub fn delete_smart_box_request(
    box_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!("/v1/smart-boxes/{}", encode_component(box_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`delete_smart_box_request`].
pub fn delete_smart_box_decode(response: &Response<'_>) -> Result<SmartBoxDeleted, ClientError> {
    decode(response)
}

/// Preview a box on existing mail, with coverage and the clarification step. `GET /v1/smart-boxes/{box_id}/preview` · scope `boxes:read`.
pub fn preview_smart_box_request(
    box_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/smart-boxes/{}/preview", encode_component(box_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`preview_smart_box_request`].
pub fn preview_smart_box_decode(response: &Response<'_>) -> Result<SmartBoxPreview, ClientError> {
    decode(response)
}

/// List the caller's own folders. `GET /v1/user-folders` · scope `folders:read`.
pub fn list_user_folders_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/user-folders".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_user_folders_request`].
pub fn list_user_folders_decode(response: &Response<'_>) -> Result<UserFolderList, ClientError> {
    decode(response)
}

/// Create a folder. `POST /v1/user-folders` · scope `folders:write`.
pub fn create_user_folder_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &UserFolderCreate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/user-folders".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_user_folder_request`].
pub fn create_user_folder_decode(response: &Response<'_>) -> Result<UserFolder, ClientError> {
    decode(response)
}

/// Change the name, look, place or pin of a folder. `PATCH /v1/user-folders/{folder_id}` · scope `folders:write`.
pub fn update_user_folder_request(
    folder_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &UserFolderUpdate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PATCH",
        path: format!("/v1/user-folders/{}", encode_component(folder_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`update_user_folder_request`].
pub fn update_user_folder_decode(response: &Response<'_>) -> Result<UserFolder, ClientError> {
    decode(response)
}

/// Delete a folder, never a message. `DELETE /v1/user-folders/{folder_id}` · scope `folders:write`.
pub fn delete_user_folder_request(
    folder_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!("/v1/user-folders/{}", encode_component(folder_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`delete_user_folder_request`].
pub fn delete_user_folder_decode(
    response: &Response<'_>,
) -> Result<UserFolderDeleted, ClientError> {
    decode(response)
}

/// Save the filter of a folder. `PUT /v1/user-folders/{folder_id}/filter` · scope `folders:write`.
pub fn save_user_folder_filter_request(
    folder_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    if_match: Option<&str>,
    body: &UserFolderFilter,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    if let Some(v) = if_match {
        hdrs.push((headers::IF_MATCH, v.to_string()));
    }
    Request {
        method: "PUT",
        path: format!("/v1/user-folders/{}/filter", encode_component(folder_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`save_user_folder_filter_request`].
pub fn save_user_folder_filter_decode(response: &Response<'_>) -> Result<UserFolder, ClientError> {
    decode(response)
}

/// List what was done to one folder. `GET /v1/folder-operations` · scope `folders:read`.
pub fn list_folder_operations_request(
    folder_id: &str,
    cursor: Option<&str>,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = vec![("folder_id", folder_id.to_string())];
    if let Some(v) = cursor {
        q.push(("cursor", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/folder-operations{}", query_string(&q)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_folder_operations_request`].
pub fn list_folder_operations_decode(
    response: &Response<'_>,
) -> Result<FolderOperationPage, ClientError> {
    decode(response)
}

/// Move messages into folders and change filters in one step. `POST /v1/folder-operations` · scope `folders:write`.
pub fn apply_folder_operation_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &FolderOperationRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/folder-operations".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`apply_folder_operation_request`].
pub fn apply_folder_operation_decode(
    response: &Response<'_>,
) -> Result<FolderOperation, ClientError> {
    decode(response)
}

/// Take one operation on folders back. `POST /v1/folder-operations/{operation_id}/undo` · scope `folders:write`.
pub fn undo_folder_operation_request(
    operation_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!(
            "/v1/folder-operations/{}/undo",
            encode_component(operation_id)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`undo_folder_operation_request`].
pub fn undo_folder_operation_decode(
    response: &Response<'_>,
) -> Result<FolderOperation, ClientError> {
    decode(response)
}

/// List the caller's automation policies. `GET /v1/automations` · scope `automation:read`.
pub fn list_automations_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/automations".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_automations_request`].
pub fn list_automations_decode(
    response: &Response<'_>,
) -> Result<AutomationPolicyList, ClientError> {
    decode(response)
}

/// Save a draft-only automation policy. `POST /v1/automations` · scope `automation:write`.
pub fn create_automation_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &AutomationPolicyCreate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/automations".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_automation_request`].
pub fn create_automation_decode(response: &Response<'_>) -> Result<AutomationPolicy, ClientError> {
    decode(response)
}

/// Read one of the caller's automation policies. `GET /v1/automations/{policy_id}` · scope `automation:read`.
pub fn get_automation_request(
    policy_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/automations/{}", encode_component(policy_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_automation_request`].
pub fn get_automation_decode(response: &Response<'_>) -> Result<AutomationPolicy, ClientError> {
    decode(response)
}

/// Replace a policy's definition and/or enable or pause it. `PATCH /v1/automations/{policy_id}` · scope `automation:write`.
pub fn update_automation_request(
    policy_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &AutomationPolicyUpdate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PATCH",
        path: format!("/v1/automations/{}", encode_component(policy_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`update_automation_request`].
pub fn update_automation_decode(response: &Response<'_>) -> Result<AutomationPolicy, ClientError> {
    decode(response)
}

/// Kill switch — revoke a policy for good. `POST /v1/automations/{policy_id}/kill` · scope `automation:write`.
pub fn kill_automation_request(
    policy_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!("/v1/automations/{}/kill", encode_component(policy_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`kill_automation_request`].
pub fn kill_automation_decode(response: &Response<'_>) -> Result<AutomationPolicy, ClientError> {
    decode(response)
}

/// Dry-run a policy on recent mail of its account. `GET /v1/automations/{policy_id}/dry-run` · scope `automation:read`.
pub fn dry_run_automation_request(
    policy_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/automations/{}/dry-run", encode_component(policy_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`dry_run_automation_request`].
pub fn dry_run_automation_decode(response: &Response<'_>) -> Result<AutomationDryRun, ClientError> {
    decode(response)
}

/// Start a mailbox OAuth connect or reconnect; returns the provider's authorization URL. `POST /v1/accounts/{account_id}/oauth/authorize` · scope `accounts:write`.
pub fn authorize_account_o_auth_request(
    account_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &AccountOAuthAuthorizeRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!(
            "/v1/accounts/{}/oauth/authorize",
            encode_component(account_id)
        ),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`authorize_account_o_auth_request`].
pub fn authorize_account_o_auth_decode(
    response: &Response<'_>,
) -> Result<AccountOAuthAuthorization, ClientError> {
    decode(response)
}

/// Mail provider's OAuth redirect back to the backend. `GET /v1/accounts/oauth/callback` · scope `public`.
pub fn account_o_auth_callback_request(
    state: &str,
    code: Option<&str>,
    iss: Option<&str>,
    error: Option<&str>,
    error_description: Option<&str>,
    request_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = vec![("state", state.to_string())];
    if let Some(v) = code {
        q.push(("code", v.to_string()));
    }
    if let Some(v) = iss {
        q.push(("iss", v.to_string()));
    }
    if let Some(v) = error {
        q.push(("error", v.to_string()));
    }
    if let Some(v) = error_description {
        q.push(("error_description", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/accounts/oauth/callback{}", query_string(&q)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: false,
    }
}

/// Decodes the response of [`account_o_auth_callback_request`].
pub fn account_o_auth_callback_decode(response: &Response<'_>) -> Result<String, ClientError> {
    decode_redirect(response)
}

/// Start a product sign-in (opened in the system browser). `GET /v1/auth/authorize` · scope `public`.
#[allow(clippy::too_many_arguments)]
pub fn authorize_sign_in_request(
    response_type: &str,
    redirect_uri: &str,
    code_challenge: &str,
    code_challenge_method: &str,
    state: &str,
    device_id: &str,
    platform: &str,
    bootstrap_code: Option<&str>,
    prompt: Option<&str>,
    request_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = vec![
        ("response_type", response_type.to_string()),
        ("redirect_uri", redirect_uri.to_string()),
        ("code_challenge", code_challenge.to_string()),
        ("code_challenge_method", code_challenge_method.to_string()),
        ("state", state.to_string()),
        ("device_id", device_id.to_string()),
        ("platform", platform.to_string()),
    ];
    if let Some(v) = bootstrap_code {
        q.push(("bootstrap_code", v.to_string()));
    }
    if let Some(v) = prompt {
        q.push(("prompt", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/auth/authorize{}", query_string(&q)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: false,
    }
}

/// Decodes the response of [`authorize_sign_in_request`].
pub fn authorize_sign_in_decode(response: &Response<'_>) -> Result<String, ClientError> {
    decode_redirect(response)
}

/// Identity-provider redirect back to the backend. `GET /v1/auth/callback` · scope `public`.
pub fn sign_in_callback_request(
    state: &str,
    code: Option<&str>,
    iss: Option<&str>,
    error: Option<&str>,
    request_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = vec![("state", state.to_string())];
    if let Some(v) = code {
        q.push(("code", v.to_string()));
    }
    if let Some(v) = iss {
        q.push(("iss", v.to_string()));
    }
    if let Some(v) = error {
        q.push(("error", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/auth/callback{}", query_string(&q)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: false,
    }
}

/// Decodes the response of [`sign_in_callback_request`].
pub fn sign_in_callback_decode(response: &Response<'_>) -> Result<String, ClientError> {
    decode_redirect(response)
}

/// Token endpoint (code redemption, refresh rotation). `POST /v1/auth/token` · scope `public`.
pub fn request_token_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    body: &TokenRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/auth/token".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: false,
    }
}

/// Decodes the response of [`request_token_request`].
pub fn request_token_decode(response: &Response<'_>) -> Result<TokenResponse, ClientError> {
    decode(response)
}

/// The caller's signed-in sessions (devices). `GET /v1/sessions` · scope `profile:read`.
pub fn list_sessions_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/sessions".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_sessions_request`].
pub fn list_sessions_decode(response: &Response<'_>) -> Result<SessionList, ClientError> {
    decode(response)
}

/// Revoke one of the caller's sessions (sign a device out). `DELETE /v1/sessions/{session_id}` · scope `profile:write`.
pub fn revoke_session_request(
    session_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!("/v1/sessions/{}", encode_component(session_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`revoke_session_request`].
pub fn revoke_session_decode(response: &Response<'_>) -> Result<SessionRevoked, ClientError> {
    decode(response)
}

/// Register (or replace) the push subscription of one of the caller's devices. `PUT /v1/devices/{device_id}/push` · scope `profile:write`.
pub fn register_push_request(
    device_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &PushRegistration,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PUT",
        path: format!("/v1/devices/{}/push", encode_component(device_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`register_push_request`].
pub fn register_push_decode(response: &Response<'_>) -> Result<PushRegistered, ClientError> {
    decode(response)
}

/// Remove the push subscription of one of the caller's devices. `DELETE /v1/devices/{device_id}/push` · scope `profile:write`.
pub fn unregister_push_request(
    device_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!("/v1/devices/{}/push", encode_component(device_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`unregister_push_request`].
pub fn unregister_push_decode(response: &Response<'_>) -> Result<PushUnregistered, ClientError> {
    decode(response)
}

/// The caller's choice for sender and subject in notifications. `GET /v1/me/notification-previews` · scope `profile:read`.
pub fn get_notification_previews_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/me/notification-previews".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_notification_previews_request`].
pub fn get_notification_previews_decode(
    response: &Response<'_>,
) -> Result<NotificationPreviews, ClientError> {
    decode(response)
}

/// Record the caller's choice for sender and subject in notifications. `PUT /v1/me/notification-previews` · scope `profile:write`.
pub fn set_notification_previews_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &NotificationPreviewsChange,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PUT",
        path: "/v1/me/notification-previews".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`set_notification_previews_request`].
pub fn set_notification_previews_decode(
    response: &Response<'_>,
) -> Result<NotificationPreviews, ClientError> {
    decode(response)
}

/// The caller's agent grants. `GET /v1/agent-grants` · scope `grants:manage`.
pub fn list_agent_grants_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/agent-grants".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_agent_grants_request`].
pub fn list_agent_grants_decode(response: &Response<'_>) -> Result<AgentGrantList, ClientError> {
    decode(response)
}

/// Issue scoped, audience-bound agent access. `POST /v1/agent-grants` · scope `grants:manage`.
pub fn create_agent_grant_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &AgentGrantCreate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/agent-grants".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_agent_grant_request`].
pub fn create_agent_grant_decode(response: &Response<'_>) -> Result<AgentGrantIssued, ClientError> {
    decode(response)
}

/// Revoke one of the caller's agent grants at once. `DELETE /v1/agent-grants/{grant_id}` · scope `grants:manage`.
pub fn revoke_agent_grant_request(
    grant_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!("/v1/agent-grants/{}", encode_component(grant_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`revoke_agent_grant_request`].
pub fn revoke_agent_grant_decode(response: &Response<'_>) -> Result<AgentGrant, ClientError> {
    decode(response)
}

/// A pending MCP client authorization, for the consent screen. `GET /v1/mcp-authorizations/{authorization_id}` · scope `grants:manage`.
pub fn get_mcp_authorization_request(
    authorization_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!(
            "/v1/mcp-authorizations/{}",
            encode_component(authorization_id)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_mcp_authorization_request`].
pub fn get_mcp_authorization_decode(
    response: &Response<'_>,
) -> Result<McpAuthorization, ClientError> {
    decode(response)
}

/// Approve or deny a pending MCP client authorization. `POST /v1/mcp-authorizations/{authorization_id}/decide` · scope `grants:manage`.
pub fn decide_mcp_authorization_request(
    authorization_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &McpAuthorizationDecision,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!(
            "/v1/mcp-authorizations/{}/decide",
            encode_component(authorization_id)
        ),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`decide_mcp_authorization_request`].
pub fn decide_mcp_authorization_decode(
    response: &Response<'_>,
) -> Result<McpAuthorizationRedirect, ClientError> {
    decode(response)
}

/// The approval queue (UX-16). `GET /v1/approvals` · scope `approvals:read`.
pub fn list_approvals_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/approvals".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_approvals_request`].
pub fn list_approvals_decode(response: &Response<'_>) -> Result<ApprovalList, ClientError> {
    decode(response)
}

/// An agent asks a human to approve sending one exact draft. `POST /v1/approvals` · scope `mail:send`.
pub fn request_approval_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &ApprovalCreate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/approvals".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`request_approval_request`].
pub fn request_approval_decode(response: &Response<'_>) -> Result<Approval, ClientError> {
    decode(response)
}

/// The exact preview of one approval. `GET /v1/approvals/{approval_id}` · scope `approvals:decide`.
pub fn get_approval_request(
    approval_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/approvals/{}", encode_component(approval_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_approval_request`].
pub fn get_approval_decode(response: &Response<'_>) -> Result<ApprovalPreview, ClientError> {
    decode(response)
}

/// Approve or deny one pending approval (human decision). `POST /v1/approvals/{approval_id}/decide` · scope `approvals:decide`.
pub fn decide_approval_request(
    approval_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &ApprovalDecision,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!("/v1/approvals/{}/decide", encode_component(approval_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`decide_approval_request`].
pub fn decide_approval_decode(response: &Response<'_>) -> Result<Approval, ClientError> {
    decode(response)
}

/// The caller's webhook endpoints. `GET /v1/webhooks` · scope `webhooks:manage`.
pub fn list_webhooks_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/webhooks".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_webhooks_request`].
pub fn list_webhooks_decode(response: &Response<'_>) -> Result<WebhookList, ClientError> {
    decode(response)
}

/// Register a webhook endpoint after its validation challenge. `POST /v1/webhooks` · scope `webhooks:manage`.
pub fn create_webhook_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &WebhookCreate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/webhooks".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_webhook_request`].
pub fn create_webhook_decode(response: &Response<'_>) -> Result<WebhookWithSecret, ClientError> {
    decode(response)
}

/// Delete one of the caller's webhook endpoints. `DELETE /v1/webhooks/{webhook_id}` · scope `webhooks:manage`.
pub fn delete_webhook_request(
    webhook_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!("/v1/webhooks/{}", encode_component(webhook_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`delete_webhook_request`].
pub fn delete_webhook_decode(response: &Response<'_>) -> Result<Webhook, ClientError> {
    decode(response)
}

/// Rotate the endpoint's signing secret. `POST /v1/webhooks/{webhook_id}/rotate-secret` · scope `webhooks:manage`.
pub fn rotate_webhook_secret_request(
    webhook_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!(
            "/v1/webhooks/{}/rotate-secret",
            encode_component(webhook_id)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`rotate_webhook_secret_request`].
pub fn rotate_webhook_secret_decode(
    response: &Response<'_>,
) -> Result<WebhookWithSecret, ClientError> {
    decode(response)
}

/// The endpoint's delivery log. `GET /v1/webhooks/{webhook_id}/deliveries` · scope `webhooks:manage`.
pub fn list_webhook_deliveries_request(
    webhook_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/webhooks/{}/deliveries", encode_component(webhook_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_webhook_deliveries_request`].
pub fn list_webhook_deliveries_decode(
    response: &Response<'_>,
) -> Result<WebhookDeliveryList, ClientError> {
    decode(response)
}

/// Deliver one logged event again. `POST /v1/webhooks/{webhook_id}/deliveries/{delivery_id}/replay` · scope `webhooks:manage`.
pub fn replay_webhook_delivery_request(
    webhook_id: &str,
    delivery_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!(
            "/v1/webhooks/{}/deliveries/{}/replay",
            encode_component(webhook_id),
            encode_component(delivery_id)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`replay_webhook_delivery_request`].
pub fn replay_webhook_delivery_decode(
    response: &Response<'_>,
) -> Result<WebhookDelivery, ClientError> {
    decode(response)
}

/// Models the AI gateway offers. `GET /v1/models` · scope `ai:read`.
pub fn list_models_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/models".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_models_request`].
pub fn list_models_decode(response: &Response<'_>) -> Result<ModelList, ClientError> {
    decode(response)
}

/// The caller's product telemetry choice. `GET /v1/telemetry/consent` · scope `profile:read`.
pub fn get_telemetry_consent_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/telemetry/consent".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_telemetry_consent_request`].
pub fn get_telemetry_consent_decode(
    response: &Response<'_>,
) -> Result<TelemetryConsent, ClientError> {
    decode(response)
}

/// Record the caller's product telemetry choice. `PUT /v1/telemetry/consent` · scope `profile:write`.
pub fn set_telemetry_consent_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &TelemetryConsentChange,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PUT",
        path: "/v1/telemetry/consent".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`set_telemetry_consent_request`].
pub fn set_telemetry_consent_decode(
    response: &Response<'_>,
) -> Result<TelemetryConsent, ClientError> {
    decode(response)
}

/// Submit one product telemetry event (opted-in members only). `POST /v1/telemetry/events` · scope `profile:write`.
pub fn record_telemetry_event_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &TelemetryEvent,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/telemetry/events".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`record_telemetry_event_request`].
pub fn record_telemetry_event_decode(
    response: &Response<'_>,
) -> Result<TelemetryAccepted, ClientError> {
    decode(response)
}

/// Scrape this process's redacted metrics (operator only). `GET /v1/operator/metrics` · scope `operator`.
pub fn get_operator_metrics_request(request_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/operator/metrics".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_operator_metrics_request`].
pub fn get_operator_metrics_decode(response: &Response<'_>) -> Result<Vec<u8>, ClientError> {
    decode_binary(response)
}

/// The tripped managed-AI cost kill switches of this process (operator only). `GET /v1/operator/ai/kill-switches` · scope `operator`.
pub fn list_ai_kill_switches_request(request_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/operator/ai/kill-switches".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_ai_kill_switches_request`].
pub fn list_ai_kill_switches_decode(
    response: &Response<'_>,
) -> Result<AiKillSwitchList, ClientError> {
    decode(response)
}

/// Trip or reset a managed-AI cost kill switch (operator only). `POST /v1/operator/ai/kill-switches` · scope `operator`.
pub fn change_ai_kill_switch_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    body: &AiKillSwitchChange,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/operator/ai/kill-switches".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`change_ai_kill_switch_request`].
pub fn change_ai_kill_switch_decode(
    response: &Response<'_>,
) -> Result<AiKillSwitchList, ClientError> {
    decode(response)
}

/// The organization's managed AI credits. `GET /v1/credits` · scope `ai:read`.
pub fn get_credits_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/credits".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_credits_request`].
pub fn get_credits_decode(response: &Response<'_>) -> Result<CreditBalance, ClientError> {
    decode(response)
}

/// Run one AI feature (summary, reply draft, compose/rewrite, translate) over granted mail. `POST /v1/ai/requests` · scope `ai:invoke`.
pub fn create_ai_request_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &AiRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/ai/requests".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_ai_request_request`].
pub fn create_ai_request_decode(response: &Response<'_>) -> Result<AiResult, ClientError> {
    decode(response)
}

/// Answer a question about one mailbox from lexical candidates, reranked transiently (AI search). `POST /v1/ai/search` · scope `ai:invoke`.
pub fn ai_search_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &AiSearchRequest,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/ai/search".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`ai_search_request`].
pub fn ai_search_decode(response: &Response<'_>) -> Result<AiSearchResult, ClientError> {
    decode(response)
}

/// The caller's AI processing consent. `GET /v1/ai/consent` · scope `ai:read`.
pub fn get_ai_consent_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/ai/consent".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_ai_consent_request`].
pub fn get_ai_consent_decode(response: &Response<'_>) -> Result<AiConsent, ClientError> {
    decode(response)
}

/// Record the caller's AI processing choice. `PUT /v1/ai/consent` · scope `ai:invoke`.
pub fn set_ai_consent_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &AiConsentChange,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PUT",
        path: "/v1/ai/consent".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`set_ai_consent_request`].
pub fn set_ai_consent_decode(response: &Response<'_>) -> Result<AiConsent, ClientError> {
    decode(response)
}

/// Export what ToWhom stores about the caller. `POST /v1/privacy/export` · scope `privacy:manage`.
pub fn export_account_data_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/privacy/export".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`export_account_data_request`].
pub fn export_account_data_decode(response: &Response<'_>) -> Result<AccountExport, ClientError> {
    decode(response)
}

/// The caller's own model-provider keys (metadata only). `GET /v1/ai/byok-keys` · scope `ai:read`.
pub fn list_byok_keys_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/ai/byok-keys".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_byok_keys_request`].
pub fn list_byok_keys_decode(response: &Response<'_>) -> Result<ByokKeyList, ClientError> {
    decode(response)
}

/// Store the caller's own key for one model provider. `PUT /v1/ai/byok-keys/{provider}` · scope `profile:write`.
pub fn put_byok_key_request(
    provider: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &ByokKeyPut,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PUT",
        path: format!("/v1/ai/byok-keys/{}", encode_component(provider)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`put_byok_key_request`].
pub fn put_byok_key_decode(response: &Response<'_>) -> Result<ByokKey, ClientError> {
    decode(response)
}

/// Revoke the caller's own key for one model provider. `DELETE /v1/ai/byok-keys/{provider}` · scope `profile:write`.
pub fn revoke_byok_key_request(
    provider: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!("/v1/ai/byok-keys/{}", encode_component(provider)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`revoke_byok_key_request`].
pub fn revoke_byok_key_decode(response: &Response<'_>) -> Result<ByokKeyRevoked, ClientError> {
    decode(response)
}

/// The caller's live snoozes and follow-ups. `GET /v1/reminders` · scope `sync:read`.
pub fn list_reminders_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/reminders".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_reminders_request`].
pub fn list_reminders_decode(response: &Response<'_>) -> Result<ReminderList, ClientError> {
    decode(response)
}

/// Snooze a message or thread, or set a follow-up on a message (virtual, I-07). `POST /v1/reminders` · scope `mail:modify`.
pub fn create_reminder_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &ReminderCreate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/reminders".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_reminder_request`].
pub fn create_reminder_decode(response: &Response<'_>) -> Result<Reminder, ClientError> {
    decode(response)
}

/// Cancel one of the caller's snoozes or follow-ups. `POST /v1/reminders/{reminder_id}/cancel` · scope `mail:modify`.
pub fn cancel_reminder_request(
    reminder_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!("/v1/reminders/{}/cancel", encode_component(reminder_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`cancel_reminder_request`].
pub fn cancel_reminder_decode(response: &Response<'_>) -> Result<Reminder, ClientError> {
    decode(response)
}

/// The caller's working hours in this organization. `GET /v1/me/working-hours` · scope `profile:read`.
pub fn get_working_hours_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/me/working-hours".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_working_hours_request`].
pub fn get_working_hours_decode(response: &Response<'_>) -> Result<WorkingHours, ClientError> {
    decode(response)
}

/// Set or switch off the caller's working hours. `PUT /v1/me/working-hours` · scope `profile:write`.
pub fn set_working_hours_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &WorkingHoursChange,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PUT",
        path: "/v1/me/working-hours".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`set_working_hours_request`].
pub fn set_working_hours_decode(response: &Response<'_>) -> Result<WorkingHours, ClientError> {
    decode(response)
}

/// Scheduled sends of the accounts the caller can read. `GET /v1/sends/scheduled` · scope `operation:read`.
pub fn list_scheduled_sends_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/sends/scheduled".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_scheduled_sends_request`].
pub fn list_scheduled_sends_decode(
    response: &Response<'_>,
) -> Result<ScheduledSendList, ClientError> {
    decode(response)
}

/// The members of the request organization. `GET /v1/memberships` · scope `org:read`.
pub fn list_memberships_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/memberships".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_memberships_request`].
pub fn list_memberships_decode(response: &Response<'_>) -> Result<MembershipList, ClientError> {
    decode(response)
}

/// Invite a person by product user ID. `POST /v1/memberships` · scope `org:manage`.
pub fn invite_member_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &MemberInvite,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/memberships".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`invite_member_request`].
pub fn invite_member_decode(response: &Response<'_>) -> Result<Membership, ClientError> {
    decode(response)
}

/// Change a member's role. `PATCH /v1/memberships/{membership_id}` · scope `org:manage`.
pub fn change_membership_role_request(
    membership_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &MembershipRoleChange,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PATCH",
        path: format!("/v1/memberships/{}", encode_component(membership_id)),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`change_membership_role_request`].
pub fn change_membership_role_decode(response: &Response<'_>) -> Result<Membership, ClientError> {
    decode(response)
}

/// Remove a member or withdraw an invitation. `DELETE /v1/memberships/{membership_id}` · scope `org:manage`.
pub fn remove_membership_request(
    membership_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!("/v1/memberships/{}", encode_component(membership_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`remove_membership_request`].
pub fn remove_membership_decode(response: &Response<'_>) -> Result<Membership, ClientError> {
    decode(response)
}

/// Accept an invitation. `POST /v1/memberships/{membership_id}/accept` · scope `profile:write`.
pub fn accept_membership_request(
    membership_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: format!("/v1/memberships/{}/accept", encode_component(membership_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`accept_membership_request`].
pub fn accept_membership_decode(
    response: &Response<'_>,
) -> Result<OrganizationMembership, ClientError> {
    decode(response)
}

/// The caller's open invitations. `GET /v1/me/invitations` · scope `profile:read`.
pub fn list_my_invitations_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/me/invitations".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_my_invitations_request`].
pub fn list_my_invitations_decode(response: &Response<'_>) -> Result<InvitationList, ClientError> {
    decode(response)
}

/// The audit trail. `GET /v1/audit` · scope `audit:read`.
pub fn list_audit_events_request(
    page_token: Option<&str>,
    limit: Option<i64>,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = page_token {
        q.push(("page_token", v.to_string()));
    }
    if let Some(v) = limit {
        q.push(("limit", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/audit{}", query_string(&q)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_audit_events_request`].
pub fn list_audit_events_decode(response: &Response<'_>) -> Result<AuditEventList, ClientError> {
    decode(response)
}

/// The provider folders of one mailbox account. `GET /v1/accounts/{account_id}/folders` · scope `mail:metadata`.
pub fn list_folders_request(
    account_id: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/accounts/{}/folders", encode_component(account_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_folders_request`].
pub fn list_folders_decode(response: &Response<'_>) -> Result<FolderList, ClientError> {
    decode(response)
}

/// A scoped page of one account's messages. `GET /v1/messages` · scope `mail:metadata`.
pub fn list_messages_request(
    account_id: &str,
    folder_id: Option<&str>,
    page_token: Option<&str>,
    limit: Option<i64>,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = vec![("account_id", account_id.to_string())];
    if let Some(v) = folder_id {
        q.push(("folder_id", v.to_string()));
    }
    if let Some(v) = page_token {
        q.push(("page_token", v.to_string()));
    }
    if let Some(v) = limit {
        q.push(("limit", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/messages{}", query_string(&q)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_messages_request`].
pub fn list_messages_decode(response: &Response<'_>) -> Result<MessageList, ClientError> {
    decode(response)
}

/// One conversation and a page of its messages. `GET /v1/threads/{thread_id}` · scope `mail:metadata`.
pub fn get_thread_request(
    thread_id: &str,
    page_token: Option<&str>,
    limit: Option<i64>,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = page_token {
        q.push(("page_token", v.to_string()));
    }
    if let Some(v) = limit {
        q.push(("limit", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!(
            "/v1/threads/{}{}",
            encode_component(thread_id),
            query_string(&q)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`get_thread_request`].
pub fn get_thread_decode(response: &Response<'_>) -> Result<ThreadPage, ClientError> {
    decode(response)
}

/// Cursor-based replay of safe metadata events. `GET /v1/events` · scope `events:read`.
pub fn list_events_request(
    cursor: Option<&str>,
    limit: Option<i64>,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = cursor {
        q.push(("cursor", v.to_string()));
    }
    if let Some(v) = limit {
        q.push(("limit", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/events{}", query_string(&q)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_events_request`].
pub fn list_events_decode(response: &Response<'_>) -> Result<EventPage, ClientError> {
    decode(response)
}

/// The organizations the caller is an active member of. `GET /v1/organizations` · scope `org:read`.
pub fn list_organizations_request(
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/organizations".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_organizations_request`].
pub fn list_organizations_decode(response: &Response<'_>) -> Result<OrganizationList, ClientError> {
    decode(response)
}

/// Create a company organization. `POST /v1/organizations` · scope `org:manage`.
pub fn create_organization_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &OrganizationCreate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/organizations".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_organization_request`].
pub fn create_organization_decode(
    response: &Response<'_>,
) -> Result<OrganizationMembership, ClientError> {
    decode(response)
}

/// The teams of the request organization. `GET /v1/teams` · scope `org:read`.
pub fn list_teams_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/teams".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_teams_request`].
pub fn list_teams_decode(response: &Response<'_>) -> Result<TeamList, ClientError> {
    decode(response)
}

/// Create a team. `POST /v1/teams` · scope `org:manage`.
pub fn create_team_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &TeamCreate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/teams".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_team_request`].
pub fn create_team_decode(response: &Response<'_>) -> Result<Team, ClientError> {
    decode(response)
}

/// Add a member to a team or change their team role. `PUT /v1/teams/{team_id}/members/{membership_id}` · scope `org:manage`.
pub fn put_team_member_request(
    team_id: &str,
    membership_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &TeamMemberPut,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PUT",
        path: format!(
            "/v1/teams/{}/members/{}",
            encode_component(team_id),
            encode_component(membership_id)
        ),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`put_team_member_request`].
pub fn put_team_member_decode(response: &Response<'_>) -> Result<Team, ClientError> {
    decode(response)
}

/// Remove a member from a team. `DELETE /v1/teams/{team_id}/members/{membership_id}` · scope `org:manage`.
pub fn remove_team_member_request(
    team_id: &str,
    membership_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!(
            "/v1/teams/{}/members/{}",
            encode_component(team_id),
            encode_component(membership_id)
        ),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`remove_team_member_request`].
pub fn remove_team_member_decode(response: &Response<'_>) -> Result<Team, ClientError> {
    decode(response)
}

/// Shared and delegated mailbox access. `GET /v1/mailbox-grants` · scope `org:manage`.
pub fn list_mailbox_grants_request(
    account_id: Option<&str>,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    let mut q: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = account_id {
        q.push(("account_id", v.to_string()));
    }
    Request {
        method: "GET",
        path: format!("/v1/mailbox-grants{}", query_string(&q)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_mailbox_grants_request`].
pub fn list_mailbox_grants_decode(
    response: &Response<'_>,
) -> Result<MailboxGrantList, ClientError> {
    decode(response)
}

/// Grant a member or team access to a mailbox account. `POST /v1/mailbox-grants` · scope `org:manage`.
pub fn create_mailbox_grant_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &MailboxGrantCreate,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "POST",
        path: "/v1/mailbox-grants".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`create_mailbox_grant_request`].
pub fn create_mailbox_grant_decode(response: &Response<'_>) -> Result<MailboxGrant, ClientError> {
    decode(response)
}

/// Revoke a mailbox grant. `DELETE /v1/mailbox-grants/{grant_id}` · scope `org:manage`.
pub fn revoke_mailbox_grant_request(
    grant_id: &str,
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "DELETE",
        path: format!("/v1/mailbox-grants/{}", encode_component(grant_id)),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`revoke_mailbox_grant_request`].
pub fn revoke_mailbox_grant_decode(response: &Response<'_>) -> Result<MailboxGrant, ClientError> {
    decode(response)
}

/// The policies of the request organization. `GET /v1/policies` · scope `policy:read`.
pub fn list_policies_request(request_id: Option<&str>, organization_id: Option<&str>) -> Request {
    let mut hdrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "GET",
        path: "/v1/policies".to_string(),
        headers: hdrs,
        body: None,
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`list_policies_request`].
pub fn list_policies_decode(response: &Response<'_>) -> Result<PolicyList, ClientError> {
    decode(response)
}

/// Set one organization, team or user policy. `PUT /v1/policies` · scope `policy:manage`.
pub fn put_policy_request(
    idempotency_key: &str,
    request_id: Option<&str>,
    organization_id: Option<&str>,
    body: &PolicyPut,
) -> Request {
    let mut hdrs: Vec<(&'static str, String)> =
        vec![(headers::IDEMPOTENCY_KEY, idempotency_key.to_string())];
    if let Some(v) = request_id {
        hdrs.push((headers::REQUEST_ID, v.to_string()));
    }
    if let Some(v) = organization_id {
        hdrs.push((headers::ORGANIZATION_ID, v.to_string()));
    }
    Request {
        method: "PUT",
        path: "/v1/policies".to_string(),
        headers: hdrs,
        body: Some(serde_json::to_string(body).expect("generated request bodies serialize")),
        bytes: None,
        authenticated: true,
    }
}

/// Decodes the response of [`put_policy_request`].
pub fn put_policy_decode(response: &Response<'_>) -> Result<Policy, ClientError> {
    decode(response)
}
