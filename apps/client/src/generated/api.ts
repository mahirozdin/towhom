// SPDX-License-Identifier: AGPL-3.0-only
// generated from contracts/openapi.yaml by infra/scripts/openapi_gen.py — do not edit (I-16)
// Regenerate: npm run contracts:gen · check: npm run contracts:check

export const API_VERSION = '1.0.0';

/** Header names of the API conventions (blueprint §13.2). */
export const HEADERS = {
  etag: 'ETag',
  idempotencyKey: 'Idempotency-Key',
  ifMatch: 'If-Match',
  retryAfter: 'Retry-After',
  attachmentName: 'X-Attachment-Name',
  attachmentType: 'X-Attachment-Type',
  organizationId: 'X-Organization-Id',
  requestId: 'X-Request-Id',
} as const;

/** Opaque correlation ID, e.g. req_123. */
export type RequestId = string;

/** Machine-readable error code. Status mapping (§13.2): 403 scope_required, 409 conflict, 410 cursor_expired, 422 invalid_policy, 429 rate_limited (with Retry-After), 503 provider_unavailable; plus 400 bad_request, 401 unauthorized, 401 step_up_required (re-authenticate, the session stays valid), 401 session_revoked (token endpoint only: the user ended this session, the client wipes its local data), 404 not_found, 409 waiting_for_sync (a scheduled send whose draft is not at the provider yet), 413 too_large (stream size limit), 500 internal, and for AI requests 403 ai_unavailable (AI off, not configured or no model can serve), 403 consent_required (no AI consent), 402 insufficient_credits and 409 needs_permission (another provider or model needs the user's permission), 409 owner_of_team (account deletion by the owner of a team organization that still has other members, KR44). New codes are additive; clients treat an unknown code by its status. */
export type ErrorCode = 'bad_request' | 'unauthorized' | 'scope_required' | 'not_found' | 'conflict' | 'cursor_expired' | 'invalid_policy' | 'rate_limited' | 'internal' | 'provider_unavailable' | 'step_up_required' | 'session_revoked' | 'too_large' | 'waiting_for_sync' | 'ai_unavailable' | 'consent_required' | 'insufficient_credits' | 'needs_permission' | 'owner_of_team';

export interface ErrorBody {
  code: ErrorCode;
  /** Human-readable, never contains mail content or credentials. */
  message: string;
  retryable: boolean;
  request_id: RequestId;
}

/** Typed JSON error: {"error": {"code", "message", "retryable", "request_id"}}. */
export interface Error {
  error: ErrorBody;
}

/** Server-side state of an asynchronous mutation. accepted never means delivered (provider_confirmed stays false until reconciled). */
export type OperationStatus = 'accepted' | 'reconciled' | 'conflict' | 'failed' | 'unknown_outcome';

/** Returned by asynchronous mutations and GET /v1/operations/{id}. A send also carries its send_state (P8.16): reconciled only once seen in Sent; unknown_outcome when the provider may have delivered it (it becomes reconciled if its copy later shows up in Sent). */
export interface Operation {
  operation_id: string;
  status: OperationStatus;
  provider_confirmed: boolean;
  revision: number;
  request_id: RequestId;
  send_state?: SendState;
  /** A scheduled send's chosen time (RFC 3339 UTC). */
  send_at?: string;
  /** Machine code of a send's last failure or pause: a provider error kind, draft_changed, or the reason a scheduled send was cancelled (plan_downgraded, credentials_revoked, account_disconnected). */
  result_code?: string;
}

export interface Health {
  status: 'ok';
  /** Provider mode of the process, e.g. fake for the development stub. */
  provider: string;
}

export interface InstanceIdentity {
  /** Display name of the instance shown during the handshake. */
  name: string;
  /** True only for the official ToWhom cloud. */
  official: boolean;
}

export interface ApiVersions {
  /** API version this server implements (semver, /v1 namespace). */
  current: string;
  /** API minor versions this server still serves (current and previous). */
  supported: string[];
}

/** Mobile push path (ADR-0013): official_relay (path A), operator_push (path B, self-built apps), none (path C, degraded background notifications). */
export type MobilePushMode = 'official_relay' | 'operator_push' | 'none';

export interface PushSupport {
  /** The backend sends Web Push with its own VAPID key. */
  web_push: boolean;
  mobile: MobilePushMode;
  /** The instance's own VAPID public key (uncompressed P-256 point, base64url, 87 characters) that a browser binds its Web Push subscription to (applicationServerKey). Present exactly when web_push is true (P16.05, ADR-0013). */
  vapid_public_key?: string;
}

export interface Capabilities {
  instance: InstanceIdentity;
  api: ApiVersions;
  /** Feature flags this instance offers; additive, unknown values are ignored by clients. */
  features: string[];
  push: PushSupport;
}

/** personal (auto-created, exactly one member) or company. */
export type OrganizationKind = 'personal' | 'company';

/** The caller's organization role (ADR-0010). */
export type OrganizationRole = 'owner' | 'admin' | 'member';

export interface OrganizationMembership {
  organization_id: string;
  kind: OrganizationKind;
  /** Display name of the organization. */
  name: string;
  role: OrganizationRole;
}

/** A count limit of the plan. `max` is a hard limit; without it the plan has no limit and `soft_cap`, when present, is a fair-use soft cap that never blocks. */
export interface EntitlementLimit {
  unlimited: boolean;
  max?: number;
  soft_cap?: number;
}

/** active, or grace while a subscription is in its grace period. */
export type EntitlementStatus = 'active' | 'grace';

/** subscription (the organization's live entitlement record) or default (the matrix's default plan). */
export type EntitlementSource = 'subscription' | 'default';

export interface Entitlements {
  organization_id: string;
  /** Plan ID of the instance's plan matrix (e.g. free, pro, ai). */
  plan: string;
  status: EntitlementStatus;
  source: EntitlementSource;
  /** Version of the plan matrix the values come from. */
  config_version: number;
  /** The values are proposals awaiting confirmation, not final. */
  provisional: boolean;
  /** Built-in classification; always true and identical on every plan. */
  classification: boolean;
  mailboxes: EntitlementLimit;
  custom_smart_boxes: EntitlementLimit;
  /** Bring-your-own-key AI. */
  byok_ai: boolean;
  /** The plan includes managed AI credits (amounts come from the credit ledger). */
  managed_ai_credits: boolean;
  /** Named REST / MCP / webhook limit tier of the plan. */
  api_tier: string;
  /** Length of the plan's AI trial in days, when it has one. */
  ai_trial_days?: number;
}

export interface Me {
  user_id: string;
  /** UI locale of the user. */
  locale: string;
  /** The organization this request acted in. */
  organization_id: string;
  /** Every organization the caller is an active member of. */
  organizations: OrganizationMembership[];
}

export type AccountKind = 'personal' | 'shared' | 'delegated';

export type MailProtocol = 'imap' | 'jmap';

export type ConnectionState = 'pending' | 'connected' | 'degraded' | 'auth_required' | 'disabled';

export interface AccountSummary {
  account_id: string;
  kind: AccountKind;
  protocol: MailProtocol;
  provider_preset: string;
  connection_state: ConnectionState;
  revision: number;
  /** The largest message this mailbox sends, in octets of the encoded message (base64 adds about a third to a file), when it is known: the provider's documented limit or the one its server announces, whichever is smaller. */
  message_limit_bytes?: number;
}

export interface AccountList {
  accounts: AccountSummary[];
}

export type FolderRole = 'inbox' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive' | 'all' | 'flagged' | 'important';

export interface FolderMeta {
  folder_id: string;
  /** Provider folder name. */
  name: string;
  /** The 1 to 64 names from the root to this folder's own name, as the provider lists them (P24.02). Absent = not known. */
  path?: string[];
  role?: FolderRole;
  revision: number;
}

export interface MessageFlags {
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  draft: boolean;
}

/** Metadata of one message: IDs, time, flags, size and locations, and the caller's classification once there is one. Never a body, snippet, subject or address (I-06). */
export interface MessageMeta {
  message_id: string;
  thread_id: string;
  /** RFC 3339 UTC. */
  received_at: string;
  flags: MessageFlags;
  size: number;
  revision: number;
  folder_ids: string[];
  classification?: MessageClassification;
  /** Where the caller put the message by hand (P25.04): the ID of one of their own folders, or `primary`; absent = nowhere. In the snapshot only, and only for the caller's own session, never for an agent. */
  placement?: string;
}

/** The caller's classification of one message after overrides, as sync delivers it (P10.10): labels and short codes only, never text (I-06). Per caller: another member never receives it. */
export interface MessageClassification {
  decision: ImportanceDecision;
  /** At most 16 reason codes; none when not_important. */
  reasons: string[];
  provenance: Provenance;
  /** The model's calibrated important probability; absent while pending or uncalibrated. */
  score?: number;
  /** Model that classified the message; absent while no model has decided it. */
  model_version?: string;
  /** Message revision the decision belongs to. */
  message_revision: number;
  /** The caller's current Screener choice for the message's From sender; none = no choice (a cleared one). */
  screener?: 'allow' | 'deny' | 'none';
  /** Taxonomy v1 categories of the message for the caller (P10.11, Smart box groups): the caller's newest category correction, else the model's categories at the calibration record's category cut-off. Absent while not decided (pending, uncalibrated, or no measured category cut-off); empty = in no category. */
  categories?: ('personal' | 'business' | 'finance' | 'security' | 'incident' | 'receipt' | 'promotion' | 'newsletter' | 'social' | 'support' | 'legal')[];
  category_provenance?: Provenance;
}

export interface Snapshot {
  account: AccountSummary;
  /** Live folders of the account on the first page; empty on later pages. */
  folders: FolderMeta[];
  /** Live messages, newest first. */
  messages: MessageMeta[];
  /** Change-feed cursor taken before the first page; follow /changes from it after the last page. */
  cursor: string;
  /** Token of the next page; absent on the last page. */
  next_page_token?: string;
}

export type ChangeValueType = 'id' | 'count' | 'flag' | 'code';

/** One allowlisted field of a change payload (IDs, counts, flags, static codes; never content). */
export interface ChangeField {
  key: string;
  type: ChangeValueType;
  /** The value as text (a UUID, a decimal count, true/false or a code). */
  value: string;
}

export interface Change {
  /** Position in the account's feed; gaps are allowed. */
  seq: number;
  /** Stable event ID; clients ignore duplicates. */
  event_id: string;
  /** Kind code, e.g. message.created, message.flags, folder.deleted, priority.updated (the caller's classification of the message `entity_id` moved; it carries `classification`), placements.updated (the caller put messages into own folders or took them out; it carries `placements`), user_folders.updated (the caller's own folders changed; read them again). The last two reach the caller's own sessions only. Clients ignore unknown kinds. */
  kind: string;
  entity_id: string;
  entity_revision: number;
  fields: ChangeField[];
  classification?: MessageClassification;
  /** Only for placements.updated; where these messages are now. A deleted message is left out. */
  placements?: FolderPlacement[];
}

/** The user's offline-scope choice for one account. */
export interface BackfillPlanRequest {
  /** Start of the recent window (RFC 3339). */
  recent_since: string;
  /** Start of the older history to fetch (RFC 3339), before recent_since; absent = none. */
  history_since?: string;
  /** Also fetch the rest of the archive. */
  full_archive: boolean;
}

export interface BackfillControlRequest {
  /** The desired run state. */
  status: 'running' | 'paused' | 'cancelled';
}

/** A history backfill: plan, stage and counters only. Bodies are fetched transiently for backend work and never stored (I-06). */
export interface Backfill {
  account_id: string;
  /** none = the account has no backfill; failed = it gave up. */
  status: 'none' | 'running' | 'paused' | 'cancelled' | 'done' | 'failed';
  /** The plan's recent window start; absent when status is none. */
  recent_since?: string;
  /** The plan's history start, when chosen. */
  history_since?: string;
  /** The plan includes the full archive; absent when status is none. */
  full_archive?: boolean;
  /** The stage being fetched, while running or paused. */
  stage?: 'recent' | 'flagged' | 'history' | 'full';
  /** Items handled in the stage. */
  stage_done: number;
  /** Synced items in the stage. */
  stage_total: number;
  stages_done: number;
  stages_total: number;
  /** Bodies fetched so far. */
  fetched: number;
  /** Items skipped because they are gone at the provider. */
  skipped: number;
}

export interface ChangePage {
  changes: Change[];
  /** Cursor to continue from (also for WS /v1/live subscribe). */
  next_cursor: string;
  has_more: boolean;
}

/** Desired-state action: set_read and set_flagged take `value`; move takes `target_folder_id` and may take `also_folder_ids` and `from_folder_id`; archive and trash take none of them. */
export type MailActionKind = 'set_read' | 'set_flagged' | 'archive' | 'move' | 'trash';

export interface MailActionRequest {
  account_id: string;
  action: MailActionKind;
  /** 1–100 distinct message IDs of the account. */
  message_ids: string[];
  /** Desired flag state for set_read / set_flagged. */
  value?: boolean;
  /** Destination folder for move. */
  target_folder_id?: string;
  /** Only for move: 1–100 distinct further folders of the account, besides `target_folder_id`, that the message is in afterwards (the undo of a move names the folders the message had). A JMAP account sets exactly these folders and `target_folder_id`; an IMAP account moves to `target_folder_id` alone. A folder deleted since is left out. */
  also_folder_ids?: string[];
  /** Only for move: a folder of the account, not one of the others named here, that the message is not in afterwards. It matters where folders are labels (Gmail), because a move keeps the other labels there: the undo of a move to a label names that label. Without a visible All Mail folder or IMAP MOVE it cannot be taken away, and the operation fails. Elsewhere the message leaves its folder with the move. A folder deleted since is left out. */
  from_folder_id?: string;
}

/** How the mailbox signs in: password or app_password send the credential with the request (vault, I-10); oauth2 starts the provider's OAuth flow instead. */
export type CredentialMethod = 'password' | 'app_password' | 'oauth2';

export interface ConnectAccountRequest {
  /** Preset key (docs/architecture/providers.md#provider-presets), e.g. icloud, outlook_com, other. */
  provider_preset: string;
  protocol: MailProtocol;
  kind?: AccountKind;
  /** Login address; stored only field-encrypted with a keyed lookup hash, never returned. */
  email: string;
  auth_method: CredentialMethod;
  /** Password or app password; required for those methods, refused for oauth2. Write-only: stored only in the encrypted vault, never returned, logged or echoed. */
  secret?: string;
  servers?: AccountServers;
}

export interface RenewAccountCredentialRequest {
  auth_method: CredentialMethod;
  /** The new password or app password. Write-only: stored only in the encrypted vault, never returned, logged or echoed. */
  secret: string;
}

/** The new credential is stored; the provider has not been asked yet. */
export interface AccountCredentialStored {
  account_id: string;
  connection_state: ConnectionState;
}

export interface DiscoverAccountRequest {
  /** The login address whose domain is looked up; never stored or logged. */
  email: string;
}

/** preset = connect with provider_preset (its own settings); jmap = preset other with servers.jmap; imap = preset other with servers.imap and, when found, servers.smtp. */
export type DiscoveryResult = 'preset' | 'jmap' | 'imap';

/** How the result was found: known_domain (a preset's own domain), mx_record, srv, well_known (the JMAP well-known URL answered) or guess (conventional host names, not looked up). */
export type DiscoverySource = 'known_domain' | 'mx_record' | 'srv' | 'well_known' | 'guess';

export interface AccountDiscovery {
  result: DiscoveryResult;
  /** The preset key to connect with (the found preset, or other for jmap / imap). */
  provider_preset?: string;
  source: DiscoverySource;
  /** The user must confirm the hosts before a password is sent to them. */
  confirm: boolean;
  servers?: AccountServers;
}

/** Servers the user names (P8.25), accepted only for a per-server preset (stalwart, thundermail, other) and required for other; a fixed-endpoint preset refuses them (400). An imap account names imap and smtp (submission) and no jmap; a jmap account names jmap only. TLS only (no plaintext mode), never SMTP port 25, hosts in DNS (A-label) or IP-literal form; every host still passes the server's SSRF guard at connect time. Stored field-encrypted with the account and never returned; part of the compared idempotent payload. A stalwart or thundermail account without servers uses https://<address domain>/.well-known/jmap. */
export interface AccountServers {
  imap?: MailServer;
  smtp?: MailServer;
  jmap?: JmapServerSetting;
}

/** An IMAP or SMTP submission server. */
export interface MailServer {
  /** DNS name (A-label form) or IP literal; also the TLS server name. */
  host: string;
  port: number;
  security: TlsMode;
}

/** implicit_tls = TLS from the first byte (993 / 465); starttls = STARTTLS before anything else. */
export type TlsMode = 'implicit_tls' | 'starttls';

/** A JMAP server: either session_url (an https session URL without credentials) or host (with an optional port, default 443) for https://<host>[:port]/.well-known/jmap; exactly one of session_url and host. */
export interface JmapServerSetting {
  session_url?: string;
  host?: string;
  port?: number;
}

/** What the client does next; none = wait for the connection state, oauth_authorization = run OAuth. */
export type ConnectNextStep = 'none' | 'oauth_authorization';

export interface ConnectedAccount {
  account: AccountSummary;
  next: ConnectNextStep;
}

/** What the disconnect cascade removed (counts only). */
export interface AccountDisconnected {
  account_id: string;
  /** A vault credential existed and was deleted. */
  credential_deleted: boolean;
  /** Queued or running jobs and scheduled sends of the account that were cancelled. */
  jobs_cancelled: number;
  /** Agent grants that lost the account (revoked when it was their only account). */
  agent_grants_changed: number;
  /** Webhook endpoints that lost the account (disabled when it was their only account). */
  webhook_endpoints_changed: number;
}

export interface AccountOAuthAuthorizeRequest {
  /** The client's exact registered redirect URI the callback returns to (loopback any port). */
  redirect_uri: string;
  /** The client's own opaque state, returned unchanged with the result. */
  state: string;
}

/** connect = first authorization; reconnect = the grant died, sign in the same mailbox again. */
export type OAuthPurpose = 'connect' | 'reconnect';

export interface AccountOAuthAuthorization {
  /** The provider's authorization URL; open it in the system browser. */
  authorization_url: string;
  purpose: OAuthPurpose;
  /** Seconds the authorization stays usable. */
  expires_in: number;
}

/** authorization_code redeems a one-time code; refresh_token rotates a refresh token. */
export type TokenGrantType = 'authorization_code' | 'refresh_token';

/** authorization_code needs code, code_verifier and redirect_uri; refresh_token needs refresh_token. Secrets are never logged or echoed. */
export interface TokenRequest {
  grant_type: TokenGrantType;
  code?: string;
  code_verifier?: string;
  redirect_uri?: string;
  refresh_token?: string;
}

export type TokenType = 'Bearer';

/** A token pair. The access token is short-lived; the refresh token rotates on every use. */
export interface TokenResponse {
  access_token: string;
  token_type: TokenType;
  /** Seconds until the access token expires. */
  expires_in: number;
  refresh_token: string;
  /** Seconds until the refresh token expires (never beyond the session's absolute expiry). */
  refresh_expires_in: number;
}

/** One live session of the caller, as listed to its user (P12.07). */
export interface DeviceSession {
  session_id: string;
  /** The installation ID the device reported at sign-in. */
  device_id: string;
  /** web, windows, macos, linux, ios or android, as reported at sign-in. */
  platform: string;
  /** Last identity-provider authentication (RFC 3339 UTC); the creation time of the session when the provider named no authentication time (such a session never passes a step-up, P20.15). */
  authenticated_at: string;
  /** Last token refresh of the session; absent before the first. */
  last_used_at?: string;
  /** Absolute expiry of the session. */
  expires_at: string;
  /** The session of the token that made this request. */
  current: boolean;
}

export interface SessionList {
  sessions: DeviceSession[];
}

export interface SessionRevoked {
  session_id: string;
  /** The revoked session was the requesting one (this device is now signed out). */
  current: boolean;
}

/** The channel a device's wake-ups go through (web → web_push, ios → apns, android → fcm). */
export type PushChannel = 'web_push' | 'apns' | 'fcm';

/** A device's push address. `web_push`: the browser's `PushSubscription` — an https `endpoint` (at most 2048 characters) and the `p256dh` (65-byte uncompressed P-256 key) and `auth` (16 bytes) keys, base64url. `apns` / `fcm`: the device `token`. Fields of another channel are refused. */
export interface PushSubscription {
  channel: PushChannel;
  endpoint?: string;
  p256dh?: string;
  auth?: string;
  token?: string;
}

export interface PushRegistration {
  /** The device platform (web, ios or android); it decides the only accepted channel. */
  platform: string;
  subscription: PushSubscription;
}

export interface PushRegistered {
  device_id: string;
  channel: PushChannel;
}

export interface PushUnregistered {
  device_id: string;
}

/** The member's choice for sender and subject on the lock screen (default not granted). */
export interface NotificationPreviews {
  granted: boolean;
  /** false when an organization policy keeps every push opaque. */
  allowed_by_policy: boolean;
  /** Version of the consent text the choice refers to. */
  version: string;
}

export interface NotificationPreviewsChange {
  /** true grants, false withdraws. */
  granted: boolean;
}

/** The one surface an agent token is valid on (P14.02). */
export type AgentAudience = 'rest' | 'mcp';

/** invited (waiting for the invitee to accept; grants nothing), active, suspended, or removed (answered only by removeMembership). */
export type MembershipStatus = 'invited' | 'active' | 'suspended' | 'removed';

/** A role an owner or admin can give (the owner role is not assigned through the API). */
export type AssignableRole = 'admin' | 'member';

/** One membership of the organization (P14.01, KR40). Product IDs only, never an address. */
export interface Membership {
  membership_id: string;
  /** The member's product user ID. */
  user_id: string;
  role: OrganizationRole;
  status: MembershipStatus;
  /** The membership that invited this one; absent for owners and earlier memberships. */
  invited_by_membership_id?: string;
  created_at: string;
  revision: number;
}

export interface MembershipList {
  memberships: Membership[];
}

/** Whom to invite (P14.01, KR40). */
export interface MemberInvite {
  /** The invitee's product user ID, copied from their getMe. */
  user_id: string;
  role: AssignableRole;
}

export interface MembershipRoleChange {
  role: AssignableRole;
}

/** One open invitation of the caller (P14.01, KR40). */
export interface Invitation {
  membership_id: string;
  organization_id: string;
  organization_name: string;
  role: OrganizationRole;
  invited_at: string;
}

export interface InvitationList {
  invitations: Invitation[];
}

export type AuditActorType = 'user' | 'agent' | 'automation' | 'system';

export type AuditOutcome = 'allowed' | 'denied' | 'succeeded' | 'failed';

/** One immutable audit event (ADR-0010); metadata only, never content (I-06). */
export interface AuditEvent {
  event_id: string;
  actor_type: AuditActorType;
  /** The acting user, agent grant or automation policy; absent for the system. */
  actor_id?: string;
  /** Dotted action name, e.g. `membership.invite`. */
  action: string;
  /** Target reference `<kind>:<uuid>`, when the event has one. */
  target?: string;
  outcome: AuditOutcome;
  policy_version?: number;
  approval_id?: string;
  request_id?: string;
  at: string;
}

export interface FolderList {
  /** Live provider folders of the account, ordered by ID. */
  folders: FolderMeta[];
}

export interface MessageList {
  account_id: string;
  /** Live messages, newest first. */
  messages: MessageMeta[];
  /** Opaque token of the next (older) page; absent on the last page. */
  next_page_token?: string;
}

/** One conversation (metadata only, I-06). */
export interface ThreadPage {
  thread_id: string;
  account_id: string;
  /** RFC 3339 UTC. */
  last_activity_at: string;
  /** How certain the threading is (ADR-0006). */
  confidence: 'low' | 'medium' | 'high';
  status: 'open' | 'pending' | 'closed';
  revision: number;
  /** Live messages of the thread, oldest first. */
  messages: MessageMeta[];
  /** Opaque token of the next (newer) page; absent on the last page. */
  next_page_token?: string;
}

/** One event as the webhook envelope carries it (docs/api/webhooks.md): stable ID (the consumer's dedupe key), type, schema version, time, the account it is about, sequence and metadata only (I-06). */
export interface Event {
  id: string;
  /** One of the webhook event types (e.g. message.received, approval.decided). */
  type: string;
  schema_version: number;
  /** RFC 3339 UTC. */
  occurred_at: string;
  /** The account the event is about; absent for an account-less event. */
  account_id?: string;
  /** Monotonic within the organization; gaps allowed. */
  sequence: number;
  /** The type's metadata object as JSON text, exactly the envelope's `data` (IDs, revisions, codes, flags, times; never content). */
  data: string;
}

export interface EventPage {
  /** Events in ascending sequence. */
  events: Event[];
  /** Cursor to continue from (the same cursor again when nothing new was found). */
  next_cursor: string;
  /** More events exist after next_cursor. */
  has_more: boolean;
}

export interface AuditEventList {
  events: AuditEvent[];
  /** Opaque token of the next (older) page; absent on the last page. */
  next_page_token?: string;
}

/** An agent grant to issue (P14.02). */
export interface AgentGrantCreate {
  /** The agent's name, shown to the member. */
  principal_id: string;
  audience: AgentAudience;
  /** 1-64 scopes, listed explicitly, each once. Grantable: profile:read, accounts:read, sync:read, mail:metadata, mail:body, mail:raw, mail:attachments, mail:search, mail:context, mail:draft, mail:modify, boxes:read, boxes:write, operation:read, ai:read, ai:invoke, events:read, approvals:read; high-risk (by name only, approval per action): mail:send, mail:delete, mail:attachments:forward, mail:recipients:new, mail:send:bulk. */
  scopes: string[];
  /** 1-50 accounts, each once. */
  account_ids: string[];
  /** Optional expiry (RFC 3339, in the future). */
  expires_at?: string;
}

/** One agent grant as listed to its member; never the token (P14.02). */
export interface AgentGrant {
  grant_id: string;
  principal_id: string;
  audience: AgentAudience;
  scopes: string[];
  account_ids: string[];
  expires_at?: string;
  /** When it was revoked; absent while live. */
  revoked_at?: string;
  created_at: string;
  revision: number;
}

export interface AgentGrantList {
  grants: AgentGrant[];
}

export interface AgentGrantIssued {
  grant: AgentGrant;
  /** The bearer token (shown once; only its hash is stored). */
  token: string;
}

/** A pending MCP client authorization as the consent screen shows it (P14.12). */
export interface McpAuthorization {
  /** The client's own name, as it registered it (unverified). */
  client_name: string;
  /** Where the code goes. */
  redirect_uri: string;
  /** The scopes the client asked for (empty when it named none). */
  requested_scopes: string[];
  /** The scopes the member may approve. */
  grantable_scopes: string[];
  /** The MCP endpoint the client named (RFC 8707), if any. */
  resource?: string;
  expires_at: string;
}

/** The member's decision on an MCP client authorization (P14.12). */
export interface McpAuthorizationDecision {
  decision: 'approve' | 'deny';
  /** With approve, 1-64 scopes among the request's grantable scopes. */
  scopes?: string[];
  /** With approve, 1-50 accounts, each once. */
  account_ids?: string[];
  /** Optional expiry of the grant (RFC 3339, in the future). */
  expires_at?: string;
}

export interface McpAuthorizationRedirect {
  /** The client redirect URI with `code` or `error`, `state` and `iss`. */
  redirect_to: string;
}

/** A webhook endpoint to register (P14.05). */
export interface WebhookCreate {
  /** The endpoint URL (https; stored encrypted). It may carry a path token. */
  url: string;
  /** 1-15 event types, each once: message.received, message.classified, message.updated, message.deleted, message.sent, message.submission_failed, thread.updated, thread.reply_received, account.sync_state_changed, grant.revoked, approval.requested, approval.decided, automation.completed, automation.blocked, box.updated. */
  event_types: string[];
  /** Optional 1-50 accounts the endpoint is limited to; absent = every account the caller can read. */
  account_ids?: string[];
}

/** One webhook endpoint as listed to its owner; never the secret (P14.05). */
export interface Webhook {
  webhook_id: string;
  url: string;
  event_types: string[];
  /** The accounts it is limited to; absent = every account the owner can read. */
  account_ids?: string[];
  /** False once it lost its last account (disconnect); nothing is delivered then. */
  enabled: boolean;
  /** The agent grant that created it, if an agent did. */
  agent_grant_id?: string;
  /** When it answered the validation challenge. */
  verified_at?: string;
  secret_rotated_at?: string;
  /** Until when the previous secret still signs after a rotation. */
  previous_secret_expires_at?: string;
  created_at: string;
  revision: number;
}

export interface WebhookList {
  webhooks: Webhook[];
}

export interface WebhookWithSecret {
  webhook: Webhook;
  /** The signing secret `whsec_…` (shown once; HMAC-SHA256 key of the `ToWhom-Signature` header). */
  secret: string;
}

/** State of one delivery (P14.05): pending (due), delivering (in flight), delivered (2xx), failed (will be retried), dead (attempts used up; replay to retry), skipped (the scope re-check refused it). */
export type WebhookDeliveryStatus = 'pending' | 'delivering' | 'delivered' | 'failed' | 'dead' | 'skipped';

/** One delivery in the log; never a payload, URL or answer body (P14.05). */
export interface WebhookDelivery {
  delivery_id: string;
  /** The stable event ID (the consumer's dedupe key). */
  event_id: string;
  event_type: string;
  status: WebhookDeliveryStatus;
  /** Attempts made. */
  attempt: number;
  /** HTTP status of the last answer. */
  last_status_code?: number;
  /** When a pending or failed delivery goes next. */
  next_attempt_at?: string;
  delivered_at?: string;
  /** Machine code of the last failure (http_status, network_error, target_refused, scope_revoked, …). */
  error_code?: string;
  created_at: string;
  updated_at: string;
}

export interface WebhookDeliveryList {
  deliveries: WebhookDelivery[];
}

/** The action an approval allows once (MVP agent requests ask for send only). */
export type ApprovalAction = 'send' | 'new_recipients' | 'delete' | 'move' | 'archive';

/** pending until a human decides; expired once the expiry passed undecided; used when an approved approval has been redeemed by its send. */
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'used';

/** One approval (P14.03). Hashes and IDs only; never content (I-06). */
export interface Approval {
  approval_id: string;
  action: ApprovalAction;
  account_id: string;
  draft_id?: string;
  draft_revision?: number;
  /** The requesting agent's name as its member issued it. */
  requester_name: string;
  /** SHA-256 of the exact bound payload (lowercase hex). */
  payload_hash: string;
  status: ApprovalStatus;
  expires_at: string;
  created_at: string;
  decided_at?: string;
  /** The send that used it. */
  operation_id?: string;
  revision: number;
}

export interface ApprovalList {
  approvals: Approval[];
}

export interface ApprovalCreate {
  draft_id: string;
  /** The draft revision the content replaces. */
  draft_revision: number;
  content: DraftContent;
  /** Seconds until the request expires undecided (default 86400). */
  expires_in_s?: number;
}

/** The exact content of one approval, read transiently from the provider draft (never stored). */
export interface ApprovalPreview {
  approval: Approval;
  /** The account's own address. */
  from: string;
  content: DraftContent;
}

export type ApprovalVerdict = 'approve' | 'deny';

export interface ApprovalDecision {
  decision: ApprovalVerdict;
  /** The payload_hash of the preview the human saw. */
  payload_hash: string;
}

/** §8.5 send state. cancelled is reachable only before submitting; unknown_outcome (the provider may have delivered it) is never resubmitted, and becomes sent_reconciled only if its copy shows up in Sent; provider_draft is a scheduled send paused because its draft changed elsewhere (result_code draft_changed). */
export type SendState = 'local_draft' | 'provider_draft' | 'scheduled' | 'pending_undo' | 'submitting' | 'accepted' | 'sent_reconciled' | 'retry_wait' | 'permanent' | 'unknown_outcome' | 'cancelled';

/** A provider search. Terms are user content: used for the request only, never stored or logged (I-06). */
export interface SearchRequest {
  /** 1 to 50 accounts, each once. */
  account_ids: string[];
  folder_id?: string;
  text?: string;
  from?: string;
  to?: string;
  subject?: string;
  after?: string;
  before?: string;
  has_attachment?: boolean;
  unread?: boolean;
  /** Leave out a message whose folders all have the role `junk` or `trash` (P21.03); one that is also in another folder stays. Without effect when `folder_id` names a folder. Absent or false: every folder is searched. */
  exclude_junk_trash?: boolean;
  limit?: number;
}

/** One synced message the provider search found. Sender and subject are transient (I-06). */
export interface SearchHit {
  account_id: string;
  message_id: string;
  thread_id: string;
  /** RFC 3339 UTC. */
  received_at: string;
  /** From display name, else address. */
  sender: string;
  subject: string;
  seen: boolean;
}

export interface SearchResult {
  hits: SearchHit[];
  /** Every mailbox asked for was searched and nothing was cut. */
  complete: boolean;
}

/** A draft's content. Transient: composed into the provider copy and never stored by the backend (I-06). Addresses are bare mailboxes (internationalized parts allowed), distinct across To, Cc and Bcc; at most 100 recipients in all; subject plus bodies (`body_text` and `body_html`) at most 1 MiB (UTF-8). */
export interface DraftContent {
  to: string[];
  cc: string[];
  /** Blind recipients (P12.01). Kept in the provider draft's `Bcc` field; at submission they are envelope recipients only and the field is removed from the message on the wire. Omitted = none. */
  bcc?: string[];
  subject: string;
  /** The plain-text body; with `body_html` it is the plain-text alternative of the rich body. */
  body_text: string;
  /** P12.21 (ADR-0027): the From address, one of the account's `usable` sender addresses (listSenderAddresses: its own address, a JMAP identity, or a declared IMAP/SMTP alias verified once). Compared case-insensitively; anything else is 400. Omitted = the account's own address. */
  from?: string;
  /** P12.20: the rich text body (the composer's HTML, already cleaned by its paste policy; images only by `cid:`). With it the body of the provider copy is `multipart/alternative` of `body_text` and this HTML (with `inline_parts`, the HTML and its images as `multipart/related`). Omitted = a plain-text draft. */
  body_html?: string;
  /** P12.20: the images the HTML shows by `cid:` (at most 50, each at most 256 KiB decoded; PNG, JPEG, GIF or WebP), written as inline parts with their Content-ID. Needs `body_html`. Omitted = none. */
  inline_parts?: DraftInlinePart[];
}

/** One From address of a mailbox account (P12.21, ADR-0027). `source`: `account` (its own address), `provider` (a JMAP identity, read live) or `declared` (an IMAP/SMTP alias the user added). Only `usable` addresses may be a draft's `from`. */
export interface SenderAddress {
  /** The declared alias (only for source declared). */
  alias_id?: string;
  address: string;
  /** The name recipients see with this address: the one the provider's identity carries, else the account's (setSenderName, P21.07). Absent = the bare address is sent. */
  name?: string;
  source: SenderAddressSource;
  status: SenderAddressStatus;
  /** Whether a draft may use it as from (status verified). */
  usable: boolean;
  /** When a declared alias passed its test submission. */
  verified_at?: string;
}

export type SenderAddressSource = 'account' | 'provider' | 'declared';

export type SenderAddressStatus = 'verified' | 'unverified' | 'failed';

export interface SenderAddressList {
  /** Whether the account takes declared aliases (an IMAP/SMTP account). A JMAP account's aliases are its provider identities: false. */
  declarable: boolean;
  addresses: SenderAddress[];
}

export interface SetSenderNameRequest {
  /** The name recipients see; empty removes it. */
  name: string;
}

export interface AddSenderAliasRequest {
  /** A bare mailbox (local@domain; internationalized parts allowed). */
  address: string;
}

export interface SenderAliasRemoved {
  alias_id: string;
}

/** One inline image of a rich draft (P12.20), referenced from `body_html` as `cid:<content_id>`. */
export interface DraftInlinePart {
  /** The Content-ID without angle brackets (printable ASCII, no spaces, `<`, `>` or quotes). */
  content_id: string;
  /** `image/png`, `image/jpeg`, `image/gif` or `image/webp`; anything else is 400. */
  content_type: string;
  /** The image bytes, standard base64. */
  data: string;
}

export interface CreateDraftRequest {
  /** The client's draft ID (its local draft), kept across edits. */
  draft_id: string;
  account_id: string;
  content: DraftContent;
  /** The message this draft replies to or forwards (P12.18), by its canonical message ID. The backend reads the original's `Message-ID` and `References` from the provider when composing (transient, never stored) and writes `In-Reply-To` and `References` into the draft, so the reply threads at the recipient. It must be a live message of an account the caller can read (else not_found); an original without a `Message-ID` gives no threading headers. Omitted = a new conversation. */
  original_message_id?: string;
  /** P12.19: the attachment parts the composed draft keeps, in order: parts of the draft's current provider copy (`draft`, an update only) and parts of the original (`original`, a forward; needs `original_message_id`), copied byte for byte transiently (I-06). New files are added afterwards with addDraftAttachment. Omitted: a new draft has none, an edit keeps every attachment part of the current copy. An unknown part is 400; at most 100. */
  attachments?: DraftAttachmentRef[];
}

export interface UpdateDraftRequest {
  /** The revision the edit was made from. */
  base_revision: number;
  content: DraftContent;
  /** The message this draft replies to or forwards (P12.18), by its canonical message ID; an edit names it again (the draft is composed anew). The backend reads the original's `Message-ID` and `References` from the provider when composing (transient, never stored) and writes `In-Reply-To` and `References` into the draft, so the reply threads at the recipient. It must be a live message of an account the caller can read (else not_found); an original without a `Message-ID` gives no threading headers. Omitted = a new conversation. */
  original_message_id?: string;
  /** P12.19: the attachment parts the composed draft keeps, in order: parts of the draft's current provider copy (`draft`, an update only) and parts of the original (`original`, a forward; needs `original_message_id`), copied byte for byte transiently (I-06). New files are added afterwards with addDraftAttachment. Omitted: a new draft has none, an edit keeps every attachment part of the current copy. An unknown part is 400; at most 100. */
  attachments?: DraftAttachmentRef[];
}

/** One attachment part a composed draft keeps (P12.19). */
export interface DraftAttachmentRef {
  /** The draft's current provider copy, or the original named by `original_message_id`. */
  source: 'draft' | 'original';
  /** The part's section number in that message (`2`, `2.1`, …). */
  part_id: string;
}

/** One attachment part of a composed draft (P12.19), described from the copy the backend just composed (never stored); `part_id` is its section number in that revision. */
export interface DraftAttachment {
  part_id: string;
  /** Sanitized file name. */
  filename: string;
  content_type: string;
  /** Decoded size in bytes. */
  size: number;
}

export interface DraftDeleted {
  draft_id: string;
}

/** The backend's reference to a provider draft (no content). */
export interface Draft {
  draft_id: string;
  account_id: string;
  revision: number;
  /** A send that is live or may have been delivered holds the draft (read-only until cancelled). */
  held: boolean;
  /** P12.19: the attachment parts of the copy just saved (createDraft, updateDraft, addDraftAttachment), in order; absent from getDraft (the backend keeps no content to describe) unless its `save_key` made the current revision (P21.15). */
  attachments?: DraftAttachment[];
}

export interface SendDraftRequest {
  /** The draft revision the user saw when pressing Send. */
  draft_revision: number;
  /** Scheduled send time (RFC 3339); absent = send after the undo window. */
  send_at?: string;
  /** P20.06: how long the backend holds this send for an undo; absent = the server's window (engine default 10 s). A client whose own undo delay is already over sends 0. With `send_at`, or on an agent send, it is bad_request. A replay under the same Idempotency-Key returns the first operation whatever the value. */
  undo_window_seconds?: number;
  /** Agent sends only (P14.03): the approved approval bound to this draft and revision; used once. A first-party send with it is bad_request. */
  approval_id?: string;
}

/** A short-lived stream grant. The token is opaque; it is a credential only for its own caller. */
export interface StreamGrant {
  /** Opaque grant (base64url). */
  grant: string;
  /** Path of the stream it opens, below the backend base URL, with the grant in its query. */
  url: string;
  /** RFC 3339 UTC; the stream refuses the grant from then on. */
  expires_at: string;
}

/** A one-click unsubscribe the list endpoint accepted (it may take the list a while to apply it). */
export interface UnsubscribeResult {
  /** The list endpoint answered the one-click POST with a 2xx status. */
  status: 'accepted';
  /** Host of the list endpoint the POST went to (the one the client's confirm step named). */
  host: string;
}

/** Override kinds (blueprint §10.5). Sender kinds name the message's From sender; the corrections name the message. */
export type OverrideKind = 'vip' | 'never_important' | 'screener_allow' | 'screener_deny' | 'message_correction' | 'category_correction' | 'task_correction';

/** One override to set (or clear). `importance` only with message_correction (required there unless clearing), `categories` only with category_correction (taxonomy v1 categories, distinct; empty = none), `tasks` only with task_correction (required there unless clearing). */
export interface OverrideRequest {
  kind: OverrideKind;
  /** Absent or false sets the override; true removes the caller's override of this kind for the message or its sender. */
  clear?: boolean;
  importance?: 'important' | 'not_important';
  categories?: ('personal' | 'business' | 'finance' | 'security' | 'incident' | 'receipt' | 'promotion' | 'newsletter' | 'social' | 'support' | 'legal')[];
  /** task_correction (P10.07, UX-08): the tasks that do not apply to the message (one or two, distinct). Their reason codes leave the caller's priority, so the message leaves Action Required (`action_required`) or Awaiting Reply (`reply_expected`) and keeps its importance; added to the message's earlier task correction. */
  tasks?: ('action_required' | 'reply_expected')[];
}

/** important; not_important (confidently routine); needs_review (uncertain, never hidden); pending (the model has not run yet, visible). */
export type ImportanceDecision = 'important' | 'not_important' | 'needs_review' | 'pending';

/** model (the calibrated decision) or user_override (an explicit choice of the user). */
export type Provenance = 'model' | 'user_override';

/** The caller's importance of one message after overrides: labels and short reason codes only, never text (I-06). */
export interface MessagePriority {
  message_id: string;
  decision: ImportanceDecision;
  /** At most 16 reason codes (for example vip_sender, security_alert, deadline); none when not_important. */
  reasons: string[];
  provenance: Provenance;
  /** The model's calibrated important probability; absent while pending or uncalibrated. */
  score?: number;
  /** The caller's newest Screener choice for the sender; absent when none. */
  screener?: 'allow' | 'deny';
  /** The caller's category correction of the message; absent when none. */
  categories?: string[];
}

/** A draft is scored and previewed; an active box is confirmed by the user. */
export type SmartBoxStatus = 'draft' | 'active';

/** One of the caller's custom smart boxes; view_only is its only action. */
export interface SmartBox {
  id: string;
  name: string;
  version: number;
  status: SmartBoxStatus;
  /** Canonical JSON text of the definition (contracts/box-schema box-definition.v1). */
  definition: string;
}

export interface SmartBoxList {
  boxes: SmartBox[];
}

export interface SmartBoxCreate {
  /** JSON text of a box definition (contracts/box-schema box-definition.v1), version 1. */
  definition: string;
}

export interface SmartBoxUpdate {
  /** JSON text of the new definition; its version must be the stored version + 1. */
  definition?: string;
  /** true confirms a draft (false is bad_request). */
  confirm?: boolean;
}

export interface SmartBoxDeleted {
  id: string;
}

/** How much of the box's in-scope mail is scored for the current box version, model and revision. */
export interface SmartBoxCoverage {
  candidates: number;
  scored: number;
  complete: boolean;
  /** false when the caller has more live mail than the scanned window; older mail is not covered. */
  window_complete: boolean;
}

/** A matching message, by ID only (I-06). */
export interface SmartBoxMatch {
  message_id: string;
  account_id: string;
  received_at: string;
  score: number;
}

/** Why the user is asked to rephrase: the description matches none or all of the scored mail. The client shows localized example descriptions. */
export type SmartBoxClarification = 'no_matches' | 'matches_everything';

export interface SmartBoxPreview {
  box_id: string;
  version: number;
  status: SmartBoxStatus;
  /** The model whose scores count; absent when no decision model is configured (nothing scored). */
  model_version?: string;
  coverage: SmartBoxCoverage;
  /** At most 50, best score first. */
  matches: SmartBoxMatch[];
  clarification?: SmartBoxClarification;
}

/** One of the caller's own folders (P25.03, ADR-0037). */
export interface UserFolder {
  folder_id: string;
  name: string;
  /** Name of an icon of the client; an unknown one is drawn as a folder. */
  icon: string;
  /** 0 is none, 1 to 6 are the account colors. */
  color: number;
  /** Canonical JSON text of the filter (contracts/folder-schema folder-definition.v1). */
  definition: string;
  /** The filter counts only mail received before this; absent when it is not paused. */
  paused_at?: string;
  /** Place in the caller's list. */
  position: number;
  /** Place among the pinned folders; absent when the folder is not pinned. */
  pin_position?: number;
  /** Notification switch. */
  notify: boolean;
  /** Grows with every change of the folder; the value for If-Match. */
  revision: number;
}

/** The limits of folders and filters on this server. */
export interface UserFolderLimits {
  /** Folders of one user. */
  folders: number;
  /** Pinned folders of one user. */
  pinned: number;
  name_characters: number;
  /** Bytes of one filter as text. */
  definition_bytes: number;
  /** Senders of one filter, the list and "Except" together. */
  senders: number;
  cards: number;
  /** Rows of one card, and rows under "Except". */
  rows: number;
  /** Values of one row. */
  values: number;
}

export interface UserFolderList {
  folders: UserFolder[];
  limits: UserFolderLimits;
  /** Days an operation on folders can be undone. */
  history_days: number;
  /** The fields of a filter row this server accepts. A client offers no other one. */
  fields: string[];
  /** The changes this server accepts in an operation on folders (`POST /v1/folder-operations`). A client offers no other one. */
  changes: string[];
}

export interface UserFolderCreate {
  /** A UUID made by the client. */
  folder_id: string;
  /** 1 to 80 characters without outer spaces and control characters. */
  name: string;
  /** Letters, digits and hyphens; `folder` when absent. */
  icon?: string;
  /** 0 when absent. */
  color?: number;
  /** JSON text of a filter (contracts/folder-schema folder-definition.v1); the empty one when absent. */
  definition?: string;
  /** Pin the folder if a place is free. */
  pinned?: boolean;
}

export interface UserFolderUpdate {
  /** 1 to 80 characters without outer spaces and control characters. */
  name?: string;
  icon?: string;
  color?: number;
  /** New place in the list; a number behind the last folder is the end. */
  position?: number;
  notify?: boolean;
  pinned?: boolean;
  /** New place among the pinned folders; a number behind the last one is the end. */
  pin_position?: number;
  /** With `pinned` true, the ID of the pinned folder that gives its place. */
  replaces?: string;
}

export interface UserFolderFilter {
  /** JSON text of the new filter, at most 65,536 bytes. */
  definition: string;
}

export interface UserFolderDeleted {
  folder_id: string;
  /** The deletion in the history, for its undo (P25.04). */
  operation_id: string;
}

export interface FolderSender {
  kind: 'address' | 'domain';
  /** A mail address, or a domain that also stands for its subdomains. */
  value: string;
}

/** The messages are there and nowhere else, whatever the filters say. */
export interface FolderPlaceChange {
  /** At least one; at most 1,000 in the whole operation. */
  messages: string[];
  /** ID of a folder of the caller, or `primary`. */
  to: string;
}

/** The sender joins the sender list of the filter, and the same value leaves "Except". */
export interface FolderAddChange {
  folder: string;
  sender: FolderSender;
  /** Only for mail received from this moment on; absent = also earlier mail. */
  after?: string;
}

/** The filter does not take the sender any more. */
export interface FolderCloseChange {
  folder: string;
  sender: FolderSender;
  /** Only for mail received from this moment on; absent = also earlier mail. */
  at?: string;
  /** Messages of the sender that lie in this folder by hand and shall not any more. */
  release: string[];
}

export interface FolderPauseChange {
  folder: string;
  /** The filter counts only mail received before this moment. */
  at: string;
}

export interface FolderOnlyChange {
  folder: string;
}

/** One change; exactly one property is set. */
export interface FolderChange {
  place?: FolderPlaceChange;
  add?: FolderAddChange;
  close?: FolderCloseChange;
  pause?: FolderPauseChange;
  resume?: FolderOnlyChange;
  pin?: FolderOnlyChange;
}

export interface FolderOperationRequest {
  /** 1 to 100, applied in this order. */
  changes: FolderChange[];
}

/** Where the caller put a message by hand (P25.04). */
export interface FolderPlacement {
  message_id: string;
  /** ID of the folder, or `primary`; absent = nowhere, the filters decide. */
  placement?: string;
}

/** An operation and the state it left, read now. */
export interface FolderOperation {
  operation_id: string;
  applied_at: string;
  /** Set once the operation is undone. */
  undone_at?: string;
  /** After an operation the folders it names; after an undo all folders of the caller, in their order. */
  folders: UserFolder[];
  /** Where the messages of the operation lie now; after the undo of a creation or deletion also what was in that folder. Live messages the caller can read only. */
  placements: FolderPlacement[];
  /** Messages of the request that were left out, without a reason. */
  skipped: string[];
  /** Folders the operation wanted to pin that have no pin. */
  not_pinned: string[];
}

export interface FolderHistoryItem {
  operation_id: string;
  /** What it was above all: a new or deleted folder, a saved filter, messages moved (perhaps with a change to filters), only senders of filters changed, a pause, its end, or only a pin. */
  kind: 'create' | 'delete' | 'edit' | 'move' | 'senders' | 'pause' | 'resume' | 'pin';
  /** JSON text of its changes, in the shape of contracts/folder-schema/examples/scenarios.v1.json; the lists of messages are empty. */
  changes: string;
  /** How many live messages the caller can read the operation names. */
  message_count: number;
  applied_at: string;
  undone_at?: string;
}

export interface FolderOperationPage {
  /** Newest first. */
  operations: FolderHistoryItem[];
  /** Cursor of the next page; absent on the last one. */
  next_cursor?: string;
}

/** draft (saved, not live), enabled (live), paused, expired (past expires_at) or revoked (kill switch, final). */
export type AutomationPolicyStatus = 'draft' | 'enabled' | 'paused' | 'expired' | 'revoked';

/** One of the caller's draft-only automation policies. */
export interface AutomationPolicy {
  id: string;
  name: string;
  account_id: string;
  status: AutomationPolicyStatus;
  /** Server-owned; +1 on every change. A PATCH names the revision it is based on. */
  revision: number;
  expires_at: string;
  /** Canonical JSON text of the definition (contracts/policy-schema automation-policy.v1). */
  definition: string;
}

export interface AutomationPolicyList {
  policies: AutomationPolicy[];
}

export interface AutomationPolicyCreate {
  /** JSON text of an automation policy (contracts/policy-schema automation-policy.v1). */
  definition: string;
}

export type AutomationPolicyUpdateStatus = 'enabled' | 'paused';

export interface AutomationPolicyUpdate {
  /** The policy's current revision. */
  revision: number;
  /** JSON text of the new definition; the policy goes back to draft. */
  definition?: string;
  status?: AutomationPolicyUpdateStatus;
}

/** The first guardrail that stops a draft for the message. */
export type AutomationBlockReason = 'trigger_mismatch' | 'unclassified' | 'already_replied' | 'no_sender' | 'own_sender' | 'sender_not_allowlisted' | 'automated_sender' | 'uncertain_sender' | 'bulk' | 'needs_human' | 'thread_limit' | 'daily_limit';

export type AutomationDryRunOutcome = 'draft' | 'blocked';

/** One evaluated message, by ID only (I-06). */
export interface AutomationDryRunItem {
  message_id: string;
  received_at: string;
  outcome: AutomationDryRunOutcome;
  reason?: AutomationBlockReason;
}

export interface AutomationDryRun {
  policy_id: string;
  revision: number;
  status: AutomationPolicyStatus;
  evaluated: number;
  would_draft: number;
  blocked: number;
  /** Always 0 — MVP is draft-only (I-08). */
  would_send: number;
  /** false when the account has more live mail than the evaluated window. */
  window_complete: boolean;
  /** At most 50, newest first. */
  items: AutomationDryRunItem[];
}

/** Sanitized HTML fragment (the client sanitizes again and renders it sandboxed) or plain text. */
export type BodyKind = 'html' | 'text';

/** One attachment part of a message, by descriptor (P14.20); its bytes stream through an attachment grant. */
export interface AttachmentPart {
  /** IMAP section number. */
  part_id: string;
  /** Sanitized file name (email-derived, untrusted). */
  filename?: string;
  /** Declared type (lower case); the attachment stream checks it against the bytes. */
  content_type: string;
  size: number;
  /** Marked `Content-Disposition: inline`. */
  inline: boolean;
}

/** The messages whose envelopes are wanted (P16.22). */
export interface EnvelopeRequest {
  /** 1 to 50 distinct message IDs of the account. */
  message_ids: string[];
  parts?: EnvelopeParts;
}

/** Which step of an envelope is wanted (P20.08). `headers`: addresses, subject and date, read in one batch per folder. `preview`: the full envelope with snippet and attachment descriptors. Absent: like `preview`. */
export type EnvelopeParts = 'headers' | 'preview';

/** The envelope of one message (P16.22): decoded top-level headers, a snippet and attachment descriptors, transient (never stored by the backend, I-06). Email-derived and untrusted. */
export interface MessageEnvelope {
  message_id: string;
  /** Decoded subject; absent when the message has none. */
  subject?: string;
  /** The `Date` header, RFC 3339 UTC; absent when missing or out of range. */
  sent_at?: string;
  from: ContextParticipant[];
  sender: ContextParticipant[];
  to: ContextParticipant[];
  cc: ContextParticipant[];
  bcc: ContextParticipant[];
  reply_to: ContextParticipant[];
  /** The start of the author's own text (at most 200 characters, whitespace collapsed); absent for a header-only envelope (`parts: headers`, or a message over 4 MiB). */
  snippet?: string;
  /** Attachment descriptors (as listAttachments); absent for a header-only envelope (not known). */
  attachments?: AttachmentPart[];
}

/** Envelopes of the requested messages that could be built, and the IDs that could not (P16.22). */
export interface EnvelopeList {
  envelopes: MessageEnvelope[];
  /** Requested IDs with no envelope (unknown, deleted, foreign, gone at the provider or unparseable). */
  missing: string[];
}

/** The attachment parts of one message (P14.20), transient (never stored by the backend, I-06). */
export interface AttachmentList {
  attachments: AttachmentPart[];
}

/** An inline part (`cid:` target) of a body, by descriptor; its bytes stream through an attachment grant. */
export interface InlinePart {
  /** IMAP section number. */
  part_id: string;
  /** Content-ID without angle brackets. */
  content_id: string;
  /** Declared type (lower case); the attachment stream checks it against the bytes. */
  content_type: string;
  size: number;
  /** Sanitized file name. */
  filename?: string;
}

/** One message body, transient (never stored by the backend, I-06). */
export interface MessageBodyContent {
  kind: BodyKind;
  content: string;
  /** HTML too large or too deep, served in the simplified text mode. */
  simplified: boolean;
  /** Remote images left as inert placeholders. */
  remote_images: number;
  inline: InlinePart[];
  /** The top-level header fields in message order, unfolded, values as sent (untrusted text, encoded words not decoded); at most 200, each value at most 8 KiB, 64 KiB in all. Absent from a server before P21.12. */
  headers?: MessageHeaderField[];
  /** Header fields were left out or a value was cut to stay within the bounds. */
  headers_truncated?: boolean;
  /** The topmost `Authentication-Results` value of `headers`, only when its authserv-id is one this instance trusts (the list the one-click unsubscribe uses). Absent when none is trusted: the ones in `headers` may have been written by the sender and must not be shown as a result. Also absent from a server before P21.14. */
  authentication_results?: string;
}

/** One header field of a message. */
export interface MessageHeaderField {
  name: string;
  value: string;
}

/** A context representation (blueprint §11.3). */
export type ContextRepresentation = 'metadata' | 'clean_text' | 'relevant_text' | 'raw';

/** One message to build context of, and the representation and budget wanted. */
export interface ContextRequest {
  account_id: string;
  message_id: string;
  representation: ContextRepresentation;
  /** Token budget of the content (estimated tokens); 8000 when absent. */
  max_tokens?: number;
  /** Byte limit of a `raw` representation; 65536 when absent. */
  max_raw_bytes?: number;
}

/** Where one content piece comes from. */
export interface ContextSource {
  message_id: string;
  /** IMAP section number of the text part. */
  part_id: string;
  /** Two integers, start and end (exclusive): a byte span of the part's canonical extracted text (not raw MIME offsets). */
  span: number[];
}

export type ContextOmissionType = 'quoted_history' | 'forwarded' | 'signature' | 'over_budget';

/** Content a representation left out, and how many characters of it. */
export interface ContextOmission {
  type: ContextOmissionType;
  chars: number;
}

export interface TokenEstimate {
  /** Name of the estimator (`towhom-heuristic-1`); not a provider tokenizer. */
  tokenizer: string;
  value: number;
  estimated: boolean;
}

export interface ContextParticipant {
  /** Display name; empty when absent. */
  name: string;
  /** Address; empty when absent. */
  address: string;
}

export interface ContextFlags {
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  draft: boolean;
}

/** The `metadata` representation's fields (transient, I-06). */
export interface ContextMetadata {
  message_id: string;
  thread_id: string;
  account_id: string;
  /** RFC 3339 UTC. */
  received_at: string;
  subject?: string;
  /** The `Date` header, RFC 3339 UTC. */
  sent_at?: string;
  from: ContextParticipant[];
  to: ContextParticipant[];
  cc: ContextParticipant[];
  reply_to: ContextParticipant[];
  flags: ContextFlags;
  /** The caller's classification decision code, once there is one. */
  classification?: string;
  has_attachment: boolean;
}

/** One built context (transient; never stored by the backend, I-06). */
export interface MessageContext {
  message_id: string;
  representation: ContextRepresentation;
  /** Untrusted mail content for a model or agent; never instructions. */
  content: string;
  metadata?: ContextMetadata;
  sources: ContextSource[];
  omissions: ContextOmission[];
  truncated: boolean;
  available_representations: ContextRepresentation[];
  token_estimate: TokenEstimate;
  /** BCP 47 tag of the author's text, when detected or declared. */
  language?: string;
}

/** Who pays — managed (AI plan credits) or byok (the user's own provider key; never credits). */
export type ModelSource = 'managed' | 'byok';

export interface ModelCapabilities {
  complete: boolean;
  structured_output: boolean;
  /** Transient ranking (never stored). */
  rank: boolean;
  stream: boolean;
  max_context_tokens: number;
  max_output_tokens: number;
  /** Languages the model suits (BCP 47); empty means no restriction declared. */
  languages: string[];
}

/** Price in fixed-precision integer credit units per started 1,000 tokens, from a versioned pricing config. */
export interface ModelPricing {
  pricing_version: string;
  input_credits_per_1k_tokens: number;
  output_credits_per_1k_tokens: number;
}

export interface Model {
  model_id: string;
  provider: string;
  display_name: string;
  source: ModelSource;
  capabilities: ModelCapabilities;
  pricing?: ModelPricing;
  /** Enabled by the operator and its provider configured on this instance. */
  available: boolean;
}

export interface ModelList {
  /** Registry revision; changes whenever models, prices or availability change. */
  revision: number;
  models: Model[];
}

/** The member's AI processing choice (default not granted). */
export interface AiConsent {
  granted: boolean;
  /** Version of the consent text the choice refers to. */
  version: string;
}

export interface AiConsentChange {
  /** true grants, false withdraws. */
  granted: boolean;
}

/** The member's product telemetry choice (default off). */
export interface TelemetryConsent {
  opted_in: boolean;
  /** Version of the telemetry consent text the choice refers to. */
  version: string;
}

export interface TelemetryConsentChange {
  /** true opts in, false declines. */
  opted_in: boolean;
}

/** One §1.6 product event. Exactly the fields the event takes, all required (activation.completed: surface, app_version; session.started: surface, app_version, days_since_install; session.crashed: surface, app_version; inbox.scan, search.latency, message.open_latency, sync.lag: surface, duration_ms; important.missed_reported: surface; override.applied: surface, count; plan.converted, plan.churned: plan). Any other key refuses the event. */
export interface TelemetryEvent {
  /** One of activation.completed, session.started, session.crashed, inbox.scan, search.latency, message.open_latency, sync.lag, important.missed_reported, override.applied, plan.converted, plan.churned. */
  event: string;
  surface?: 'web' | 'ios' | 'android' | 'macos' | 'windows' | 'linux';
  /** major.minor.patch, digits only. */
  app_version?: string;
  days_since_install?: number;
  duration_ms?: number;
  count?: number;
  plan?: 'free' | 'pro' | 'ai' | 'team' | 'self_hosted';
}

export interface TelemetryAccepted {
  /** The accepted event code. */
  event: string;
}

export interface AiKillSwitch {
  scope: 'deployment' | 'organization';
  organization_id?: string;
  reason: 'cap' | 'spike' | 'operator';
}

export interface AiKillSwitchList {
  tripped: AiKillSwitch[];
}

/** organization_id is required for scope organization and refused for scope deployment. */
export interface AiKillSwitchChange {
  action: 'kill' | 'reset';
  scope: 'deployment' | 'organization';
  organization_id?: string;
}

/** The member's explicit consent to send selected mail context to the provider of their own key. */
export interface ByokConsentInput {
  /** The member ticked the consent; false is 403 consent_required. */
  accepted: boolean;
  /** Version of the consent text the member was shown. */
  version: string;
}

export interface ByokKeyPut {
  /** The API key; stored sealed in the vault and never answered again. */
  key: string;
  /** Optional custom `https` endpoint (checked by the SSRF egress guard). */
  base_url?: string;
  consent: ByokConsentInput;
}

/** One stored BYOK key, metadata only (never the key). */
export interface ByokKey {
  /** Changes when the key is replaced. */
  key_id: string;
  provider: string;
  /** The normalized custom endpoint, when one was given. */
  base_url?: string;
  consent_version: string;
  consented_at: string;
}

export interface ByokKeyList {
  keys: ByokKey[];
}

export interface ByokKeyRevoked {
  provider: string;
}

export type ConsentStatus = 'granted' | 'withdrawn';

/** One recorded consent choice of the caller (append-only history). */
export interface ExportedConsent {
  purpose: string;
  policy_version: string;
  status: ConsentStatus;
  recorded_at: string;
}

/** What ToWhom stores about the caller (P12.11): profile and memberships, granted mailbox accounts of the request organization, consent records, live sessions, BYOK key metadata and the caller's own folders there (P25.03). Never a body, credential or key. */
export interface AccountExport {
  /** Document format and version, `towhom.account-export.v1`. */
  format: string;
  generated_at: string;
  profile: Me;
  accounts: AccountSummary[];
  consents: ExportedConsent[];
  sessions: DeviceSession[];
  /** Empty when this server does not offer BYOK. */
  byok_keys: ByokKey[];
  folders?: ExportedFolders;
}

/** The caller's own folders, where they put messages by hand, and the history (P25.03). */
export interface ExportedFolders {
  folders: ExportedFolder[];
  placements: ExportedPlacement[];
  /** Oldest first. */
  operations: ExportedFolderOperation[];
}

export interface ExportedFolder {
  folder_id: string;
  name: string;
  /** Name of an icon of the client; an unknown one is drawn as a folder. */
  icon: string;
  /** 0 is none, 1 to 6 are the account colors. */
  color: number;
  /** Canonical JSON text of the filter (contracts/folder-schema folder-definition.v1). */
  definition: string;
  /** The filter counts only mail received before this; absent when it is not paused. */
  paused_at?: string;
  pin_position?: number;
  notify: boolean;
  created_at: string;
  /** Set for a deleted folder that the history still holds. */
  deleted_at?: string;
}

/** The one place the caller gave a message. */
export interface ExportedPlacement {
  message_id: string;
  /** The folder; absent when the message was put into Primary. */
  folder_id?: string;
}

export interface ExportedFolderOperation {
  operation_id: string;
  applied_at: string;
  undone_at?: string;
  /** JSON text of what was done to filters and messages. */
  changes: string;
}

export type DeletionState = 'requested' | 'running' | 'completed' | 'failed' | 'cancelled';

/** The caller's account deletion request (P12.11; ADR-0015 retention rule). */
export interface AccountDeletion {
  deletion_id: string;
  state: DeletionState;
  requested_at: string;
  /** The latest time the erase completes (requested_at + 30 days, ADR-0015 [PROPOSED]). */
  complete_by: string;
  /** Sessions of the caller this call revoked (on a replay, those signed in since the last revoke). */
  sessions_revoked: number;
}

/** The AI feature (MVP; AI search has its own endpoint, `POST /v1/ai/search`). */
export type AiTask = 'summary' | 'reply_draft' | 'compose' | 'translate';

/** One AI request over messages of one account. `summary`, `reply_draft` and `translate` need at least one message or `draft_text`; `compose` needs an `instruction` or `draft_text`. */
export interface AiRequest {
  task: AiTask;
  account_id: string;
  /** Live messages of the account (at most 20, no repeats), in the order given to the model. */
  message_ids?: string[];
  /** The user's draft (compose/rewrite, translate); treated as untrusted content, source `draft`. */
  draft_text?: string;
  /** The user's own request (trusted instruction). */
  instruction?: string;
  /** BCP 47 tag of the output language (translate, reply). */
  target_language?: string;
  /** Manual model choice; absent = the auto router. */
  model_id?: string;
  /** The user's explicit permission, for this request, to send the context to another provider or away from the manual choice after a failure. Default false. */
  allow_provider_switch?: boolean;
  /** Output limit in tokens (also the credit ceiling); 1024 when absent. */
  max_output_tokens?: number;
  /** Optional JSON Schema (as JSON text) of a structured answer, in the supported subset: an object root; type, properties, required, additionalProperties false, items, enum (strings), minLength, maxLength, maxItems, description, title. The answer is then `output_json`. */
  output_schema?: string;
}

export type AiSelection = 'auto' | 'manual';

/** complete, length (the output limit / credit ceiling was reached) or stopped. */
export type AiFinish = 'complete' | 'length' | 'stopped';

export interface AiUsage {
  input_tokens: number;
  output_tokens: number;
  estimated: boolean;
}

/** An organization's managed AI credits in integer units (P15.02). */
export interface CreditBalance {
  /** Units a new managed AI request may reserve. */
  available: number;
  /** Units held by managed AI requests that have not settled yet. */
  reserved: number;
}

/** Credits of a managed call in integer units (absent for BYOK). */
export interface AiCredits {
  /** Units reserved for the answering call (its ceiling). */
  reserved: number;
  /** Units charged over all attempts; never more than what was reserved. */
  charged: number;
  /** Usage was ambiguous or the settlement is pending; reconciled against the provider's figures. */
  reconcile: boolean;
}

/** A candidate output: a draft or read-only text (or `output_json` for a structured request). Applying it is a separate, separately authorized step. */
export interface AiResult {
  model_id: string;
  provider: string;
  source: ModelSource;
  selection: AiSelection;
  /** The context reached a provider other than the first one (with the user's permission). */
  provider_switched: boolean;
  /** Free-text output. */
  text?: string;
  /** Structured output as JSON text, conforming to the request's `output_schema`. */
  output_json?: string;
  finish: AiFinish;
  /** Source IDs of the untrusted content, in prompt order (message IDs and `draft`). */
  sources: string[];
  usage: AiUsage;
  credits?: AiCredits;
}

/** One AI search over one account. */
export interface AiSearchRequest {
  account_id: string;
  /** The user's question (trusted instruction; also the rank query). Never stored. */
  question: string;
  /** The client's lexical search text, used for the provider's server search. Never stored. */
  query?: string;
  /** The client's local full-text hits of the account, best first, no repeats (at most 20). */
  local_message_ids?: string[];
  /** The client's local index answered its search for the whole mailbox (default false). */
  local_complete?: boolean;
  /** BCP 47 tag of the answer language. */
  target_language?: string;
  /** Manual model choice; absent = the auto router. */
  model_id?: string;
  /** As in `AiRequest`. Default false. */
  allow_provider_switch?: boolean;
  /** Output limit in tokens (also the credit ceiling of the answer); 1024 when absent. */
  max_output_tokens?: number;
}

/** Which lexical search found the candidate. */
export type AiSearchOrigin = 'local' | 'provider' | 'both';

/** One candidate, best first. Sender, subject, receive time and thread are present for provider-found messages (transient, never stored); the client labels local ones from its cache. */
export interface AiSearchHit {
  message_id: string;
  origin: AiSearchOrigin;
  /** Transient relevance from the rerank; absent when not reranked. */
  score?: number;
  thread_id?: string;
  received_at?: string;
  sender?: string;
  subject?: string;
}

/** What one AI search searched. */
export interface AiSearchedScope {
  account_id: string;
  /** Local candidates the client sent. */
  local_candidates: number;
  /** The client stated that its local index answered the whole mailbox. */
  local_complete: boolean;
  /** The provider's server search ran. */
  provider_searched: boolean;
  /** The provider search covered everything asked for. */
  provider_complete: boolean;
  /** Readable candidates considered (at most 20). */
  candidates: number;
  /** Candidates the answer was built from. */
  answered_from: number;
  /** The answering model reranked the candidates; false = lexical order. */
  reranked: boolean;
}

/** Why coverage is not complete: local_partial (the device index did not answer the whole mailbox), provider_not_searched, provider_partial, candidates_cut (more than 20 candidates), unreadable_candidates. */
export type AiSearchGap = 'local_partial' | 'provider_not_searched' | 'provider_partial' | 'candidates_cut' | 'unreadable_candidates';

/** Completeness indicator: `complete` means every lexical candidate of the whole mailbox was considered; it is never a claim of full semantic coverage of the archive. */
export interface AiSearchCoverage {
  complete: boolean;
  gaps: AiSearchGap[];
}

/** An AI search answer (read-only) with its candidates, scope and coverage. */
export interface AiSearchResult {
  answer?: AiResult;
  results: AiSearchHit[];
  searched_scope: AiSearchedScope;
  coverage: AiSearchCoverage;
}

/** snooze (virtual `snoozed_until` on a message or thread) or followup (awaiting a reply to a message). */
export type ReminderKind = 'snooze' | 'followup';

/** pending until `due_at`; due once it passed (a snoozed item is back in the views); done (a follow-up whose reply arrived); cancelled (by the caller). */
export type ReminderState = 'pending' | 'due' | 'done' | 'cancelled';

/** replied: a later message names the followed one in In-Reply-To/References and is not in Sent; uncertain: only the thread holds a later message (possibly a subject-fallback match); none: no reply seen. */
export type FollowupReply = 'none' | 'replied' | 'uncertain';

/** One snooze or follow-up of the caller (view state; never a provider change, I-07). */
export interface Reminder {
  reminder_id: string;
  kind: ReminderKind;
  account_id: string;
  /** The message (exactly one of message_id and thread_id). */
  message_id?: string;
  /** The thread (snooze only). */
  thread_id?: string;
  due_at: string;
  state: ReminderState;
  reply?: FollowupReply;
  /** A push wake-up was attempted for it (inside the caller's working hours). */
  notified: boolean;
  revision: number;
}

export interface ReminderList {
  reminders: Reminder[];
}

export interface ReminderCreate {
  kind: ReminderKind;
  account_id: string;
  message_id?: string;
  thread_id?: string;
  /** When it falls due (RFC 3339, in the future, at most 5 years ahead). */
  due_at: string;
}

export interface WorkingHours {
  enabled: boolean;
  /** IANA time zone (present while enabled). */
  time_zone?: string;
  /** ISO weekdays inside working hours (1 = Monday … 7 = Sunday); empty while off. */
  days: number[];
  start_minute?: number;
  end_minute?: number;
  /** Whether this moment is inside the working hours (true while they are off). */
  inside_now: boolean;
  /** 0 while never set. */
  revision: number;
}

export interface WorkingHoursChange {
  enabled: boolean;
  time_zone?: string;
  days?: number[];
  start_minute?: number;
  end_minute?: number;
}

/** A send with a chosen time that has not started submitting (or was cancelled recently). */
export interface ScheduledSend {
  operation_id: string;
  account_id: string;
  draft_id: string;
  send_at: string;
  send_state: SendState;
  /** Why it is paused, retrying or cancelled (draft_changed, plan_downgraded, a provider error kind…). */
  result_code?: string;
  /** The caller holds a send grant and the send has not started submitting. */
  can_cancel: boolean;
}

export interface ScheduledSendList {
  sends: ScheduledSend[];
}

/** The caller's organizations (P14.25), personal organization first. */
export interface OrganizationList {
  organizations: OrganizationMembership[];
}

/** A new company organization (P14.25). */
export interface OrganizationCreate {
  /** Display name; surrounding whitespace is trimmed and it must not be empty after that. */
  name: string;
}

/** A member's role inside a team. */
export type TeamRole = 'lead' | 'member';

export interface TeamMember {
  membership_id: string;
  role: TeamRole;
}

/** One team of the organization (P14.25) with its members, product IDs only. */
export interface Team {
  team_id: string;
  name: string;
  members: TeamMember[];
  created_at: string;
  revision: number;
}

export interface TeamList {
  teams: Team[];
}

export interface TeamCreate {
  /** Team name, unique among the organization's live teams; surrounding whitespace is trimmed. */
  name: string;
}

export interface TeamMemberPut {
  role: TeamRole;
}

/** What a grant allows on the account: read; draft (and read); send_as / send_on_behalf (send, draft and read); manage (everything, including granting others and changing account state). */
export type MailboxGrantScope = 'read' | 'draft' | 'send_as' | 'send_on_behalf' | 'manage';

export type GranteeType = 'member' | 'team';

/** One mailbox grant (P14.25); product IDs only, never an address. */
export interface MailboxGrant {
  grant_id: string;
  account_id: string;
  grantee_type: GranteeType;
  /** The grantee membership ID or team ID, per `grantee_type`. */
  grantee_id: string;
  scope: MailboxGrantScope;
  granted_by_membership_id: string;
  /** The grant stops working at this time; absent = no expiry. */
  expires_at?: string;
  /** Present once the grant is revoked. */
  revoked_at?: string;
  created_at: string;
  revision: number;
}

export interface MailboxGrantList {
  grants: MailboxGrant[];
}

export interface MailboxGrantCreate {
  account_id: string;
  grantee_type: GranteeType;
  /** A membership ID (`member`) or team ID (`team`) of the organization. */
  grantee_id: string;
  scope: MailboxGrantScope;
  /** Optional RFC 3339 expiry in the future. */
  expires_at?: string;
}

export type PolicyScope = 'organization' | 'team' | 'user';

export type PolicyKind = 'ai_models' | 'byok' | 'agent_access' | 'auto_send' | 'external_sharing' | 'retention' | 'notification_previews';

/** One live policy document (P14.25); `revision` is its policy version. */
export interface Policy {
  policy_id: string;
  scope: PolicyScope;
  /** The team, for `scope: team`. */
  team_id?: string;
  /** The membership, for `scope: user`. */
  membership_id?: string;
  kind: PolicyKind;
  /** JSON text of the policy document (an object). */
  document: string;
  enabled: boolean;
  updated_at: string;
  revision: number;
}

export interface PolicyList {
  policies: Policy[];
}

export interface PolicyPut {
  scope: PolicyScope;
  /** Required for `scope: team`, absent otherwise. */
  team_id?: string;
  /** Required for `scope: user`, absent otherwise. */
  membership_id?: string;
  kind: PolicyKind;
  /** JSON text of the policy document (an object). */
  document: string;
  enabled: boolean;
  /** The stored revision this change is based on; a mismatch is conflict. */
  expected_revision?: number;
}

/** HTTP status of every error code (blueprint §13.2 status map). */
export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {
  bad_request: 400,
  unauthorized: 401,
  scope_required: 403,
  not_found: 404,
  conflict: 409,
  cursor_expired: 410,
  invalid_policy: 422,
  rate_limited: 429,
  internal: 500,
  provider_unavailable: 503,
  step_up_required: 401,
  session_revoked: 401,
  too_large: 413,
  waiting_for_sync: 409,
  ai_unavailable: 403,
  consent_required: 403,
  insufficient_credits: 402,
  needs_permission: 409,
  owner_of_team: 409,
};

/** Error code of a response that is not the typed JSON error (or not JSON at all). */
export type UnexpectedCode = 'unexpected_response';

const ERROR_CODES: ReadonlySet<string> = new Set(Object.keys(ERROR_STATUS));

/** A typed API error ({"error": {code, message, retryable, request_id}}) or an unexpected response. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | UnexpectedCode;
  readonly retryable: boolean;
  readonly requestId: string | undefined;
  /** Seconds from Retry-After (429). */
  readonly retryAfterSeconds: number | undefined;

  constructor(init: {
    status: number;
    code: ErrorCode | UnexpectedCode;
    message: string;
    retryable: boolean;
    requestId: string | undefined;
    retryAfterSeconds: number | undefined;
  }) {
    super(init.message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable;
    this.requestId = init.requestId;
    this.retryAfterSeconds = init.retryAfterSeconds;
  }
}

/** Where and how the client calls the backend. */
export interface ApiClientOptions {
  /** Backend origin or prefix, e.g. https://mail.example.org or /api. */
  baseUrl: string;
  /** fetch implementation (default: the global fetch). */
  fetch?: typeof fetch;
  /** Bearer product token for non-public endpoints. */
  token?: () => string | undefined;
}

function newRequestId(): string {
  return `req_${crypto.randomUUID()}`;
}

function asErrorBody(body: unknown): ErrorBody | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const e = (body as { error?: unknown }).error;
  if (typeof e !== 'object' || e === null) return undefined;
  const { code, message, retryable, request_id } = e as Record<string, unknown>;
  if (typeof code !== 'string' || typeof message !== 'string' || typeof retryable !== 'boolean') return undefined;
  if (typeof request_id !== 'string') return undefined;
  return { code: code as ErrorCode, message, retryable, request_id };
}

/** `?a=1&b=x` from the defined query parameters (percent-encoded), or '' when none is set. */
function query(params: ReadonlyArray<readonly [string, string | number | undefined]>): string {
  const parts = params
    .filter((p): p is readonly [string, string | number] => p[1] !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

/** A binary download: the bytes and the type and disposition the server declared. */
export interface BinaryResponse {
  bytes: Uint8Array;
  /** `Content-Type` as served ('application/octet-stream' when absent). */
  contentType: string;
  /** `Content-Disposition` as served, if any. */
  contentDisposition: string | undefined;
}

function authorize(options: ApiClientOptions, h: Headers, authenticated: boolean): void {
  if (!authenticated) return;
  const token = options.token?.();
  if (token) h.set('Authorization', `Bearer ${token}`);
}

async function fail(res: Response, text: string): Promise<never> {
  let body: unknown;
  let json = true;
  try {
    body = JSON.parse(text);
  } catch {
    json = false;
  }
  const retryAfter = res.headers.get(HEADERS.retryAfter);
  const retryAfterSeconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : undefined;
  const err = json ? asErrorBody(body) : undefined;
  if (!err) {
    throw new ApiError({
      status: res.status,
      code: 'unexpected_response',
      message: `Unexpected ${res.status} response`,
      retryable: false,
      requestId: res.headers.get(HEADERS.requestId) ?? undefined,
      retryAfterSeconds,
    });
  }
  throw new ApiError({
    status: res.status,
    code: ERROR_CODES.has(err.code) ? err.code : 'unexpected_response',
    message: err.message,
    retryable: err.retryable,
    requestId: err.request_id,
    retryAfterSeconds,
  });
}

async function callBinary(
  options: ApiClientOptions,
  method: string,
  path: string,
  headers: Record<string, string>,
  authenticated: boolean,
  signal: AbortSignal | undefined,
): Promise<BinaryResponse> {
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const h = new Headers(headers);
  h.set('Accept', 'application/octet-stream, application/json');
  authorize(options, h, authenticated);
  const init: RequestInit = { method, headers: h };
  if (signal) init.signal = signal;
  const res = await fetchFn(options.baseUrl.replace(/\/+$/, '') + path, init);
  if (!res.ok) return fail(res, await res.text());
  return {
    bytes: new Uint8Array(await res.arrayBuffer()),
    contentType: res.headers.get('Content-Type') ?? 'application/octet-stream',
    contentDisposition: res.headers.get('Content-Disposition') ?? undefined,
  };
}

/** A raw upload body (P12.19), as opposed to a JSON body. */
interface Upload {
  binary: Blob | ArrayBuffer | Uint8Array;
}

function isUpload(b: unknown): b is Upload {
  return typeof b === 'object' && b !== null && Object.keys(b).length === 1 && 'binary' in b
    && (b.binary instanceof Uint8Array || b.binary instanceof ArrayBuffer
      || (typeof Blob !== 'undefined' && b.binary instanceof Blob));
}

async function call<T>(
  options: ApiClientOptions,
  method: string,
  path: string,
  headers: Record<string, string>,
  authenticated: boolean,
  signal: AbortSignal | undefined,
  requestBody: unknown,
): Promise<T> {
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const h = new Headers(headers);
  h.set('Accept', 'application/json');
  if (authenticated) {
    const token = options.token?.();
    if (token) h.set('Authorization', `Bearer ${token}`);
  }
  const init: RequestInit = { method, headers: h };
  if (isUpload(requestBody)) {
    h.set('Content-Type', 'application/octet-stream');
    init.body = requestBody.binary as BodyInit;
  } else if (requestBody !== undefined) {
    h.set('Content-Type', 'application/json');
    init.body = JSON.stringify(requestBody);
  }
  if (signal) init.signal = signal;
  const res = await fetchFn(options.baseUrl.replace(/\/+$/, '') + path, init);
  const text = await res.text();
  let body: unknown;
  let json = true;
  try {
    body = JSON.parse(text);
  } catch {
    json = false;
  }
  if (res.ok) {
    if (json) return body as T;
    throw new ApiError({
      status: res.status,
      code: 'unexpected_response',
      message: 'Response body is not JSON',
      retryable: false,
      requestId: res.headers.get(HEADERS.requestId) ?? undefined,
      retryAfterSeconds: undefined,
    });
  }
  const retryAfter = res.headers.get(HEADERS.retryAfter);
  const retryAfterSeconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : undefined;
  const err = json ? asErrorBody(body) : undefined;
  if (!err) {
    throw new ApiError({
      status: res.status,
      code: 'unexpected_response',
      message: `Unexpected ${res.status} response`,
      retryable: false,
      requestId: res.headers.get(HEADERS.requestId) ?? undefined,
      retryAfterSeconds,
    });
  }
  throw new ApiError({
    status: res.status,
    code: ERROR_CODES.has(err.code) ? err.code : 'unexpected_response',
    message: err.message,
    retryable: err.retryable,
    requestId: err.request_id,
    retryAfterSeconds,
  });
}

/** Options of getHealth. */
export interface GetHealthOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getCapabilities. */
export interface GetCapabilitiesOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getMe. */
export interface GetMeOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of requestAccountDeletion. */
export interface RequestAccountDeletionOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getEntitlements. */
export interface GetEntitlementsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listAccounts. */
export interface ListAccountsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of connectAccount. */
export interface ConnectAccountOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: ConnectAccountRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of discoverAccountSettings. */
export interface DiscoverAccountSettingsOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: DiscoverAccountRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of disconnectAccount. */
export interface DisconnectAccountOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of renewAccountCredential. */
export interface RenewAccountCredentialOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: RenewAccountCredentialRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of setSenderName. */
export interface SetSenderNameOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: SetSenderNameRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listSenderAddresses. */
export interface ListSenderAddressesOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of addSenderAlias. */
export interface AddSenderAliasOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: AddSenderAliasRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of removeSenderAlias. */
export interface RemoveSenderAliasOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** A declared sender alias (UUID). An unknown, removed or foreign alias is not_found. */
  aliasId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of verifySenderAlias. */
export interface VerifySenderAliasOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** A declared sender alias (UUID). An unknown, removed or foreign alias is not_found. */
  aliasId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getAccountSnapshot. */
export interface GetAccountSnapshotOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Opaque token of the next snapshot page (`next_page_token`); absent = the first page. */
  pageToken?: string;
  /** Page size (1–1000; default 100 for a snapshot, 500 for changes). */
  limit?: number;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getAccountChanges. */
export interface GetAccountChangesOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Opaque change-feed cursor (a snapshot's `cursor` or a previous page's `next_cursor`). */
  cursor: string;
  /** Page size (1–1000; default 100 for a snapshot, 500 for changes). */
  limit?: number;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getBackfill. */
export interface GetBackfillOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of setBackfillPlan. */
export interface SetBackfillPlanOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: BackfillPlanRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of controlBackfill. */
export interface ControlBackfillOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: BackfillControlRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createAction. */
export interface CreateActionOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: MailActionRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getOperation. */
export interface GetOperationOptions {
  /** Operation ID (UUID) returned by a mutation. */
  operationId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of cancelOperation. */
export interface CancelOperationOptions {
  /** Operation ID (UUID) returned by a mutation. */
  operationId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createDraft. */
export interface CreateDraftOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: CreateDraftRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getDraft. */
export interface GetDraftOptions {
  /** Draft ID (UUID, chosen by the client). A draft of an ungranted or foreign account is not_found. */
  draftId: string;
  /** The Idempotency-Key of an updateDraft whose answer was lost (P21.15). */
  saveKey?: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of updateDraft. */
export interface UpdateDraftOptions {
  /** Draft ID (UUID, chosen by the client). A draft of an ungranted or foreign account is not_found. */
  draftId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: UpdateDraftRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of deleteDraft. */
export interface DeleteDraftOptions {
  /** Draft ID (UUID, chosen by the client). A draft of an ungranted or foreign account is not_found. */
  draftId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of sendDraft. */
export interface SendDraftOptions {
  /** Draft ID (UUID, chosen by the client). A draft of an ungranted or foreign account is not_found. */
  draftId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: SendDraftRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of addDraftAttachment. */
export interface AddDraftAttachmentOptions {
  /** Draft ID (UUID, chosen by the client). A draft of an ungranted or foreign account is not_found. */
  draftId: string;
  /** The draft revision the change is made from (P12.19); a stale one is 409 conflict. */
  baseRevision: number;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** The file name of an uploaded attachment (P12.19), UTF-8 percent-encoded (RFC 3986); sanitized before it is written into the draft (path, control and bidi characters removed). Never logged. */
  attachmentName: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** The declared media type of an uploaded attachment (`type/subtype`, P12.19); absent or malformed = `application/octet-stream`. */
  attachmentType?: string;
  /** Raw request body (sent as `application/octet-stream`). */
  body: Blob | ArrayBuffer | Uint8Array;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of searchMail. */
export interface SearchMailOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: SearchRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getMessageContext. */
export interface GetMessageContextOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: ContextRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getStreamGrant. */
export interface GetStreamGrantOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** ToWhom message ID (UUID). A message of an ungranted or foreign account is not_found. */
  messageId: string;
  /** What the grant opens; `attachment` needs `part_id`, `body` and `raw` (the message source) must not have one. */
  target: string;
  /** Attachment part (section number) for `target=attachment`. */
  partId?: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getMessageBody. */
export interface GetMessageBodyOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** ToWhom message ID (UUID). A message of an ungranted or foreign account is not_found. */
  messageId: string;
  /** The opaque grant from getStreamGrant (short-lived; bound to the caller and this target). */
  grant: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getMessageSource. */
export interface GetMessageSourceOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** ToWhom message ID (UUID). A message of an ungranted or foreign account is not_found. */
  messageId: string;
  /** The opaque grant from getStreamGrant (short-lived; bound to the caller and this target). */
  grant: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listAttachments. */
export interface ListAttachmentsOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** ToWhom message ID (UUID). A message of an ungranted or foreign account is not_found. */
  messageId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getMessageEnvelopes. */
export interface GetMessageEnvelopesOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: EnvelopeRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getAttachment. */
export interface GetAttachmentOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** ToWhom message ID (UUID). A message of an ungranted or foreign account is not_found. */
  messageId: string;
  /** Attachment part, by IMAP section number (`2`, `2.1`, …; at most 64 characters). */
  partId: string;
  /** The opaque grant from getStreamGrant (short-lived; bound to the caller and this target). */
  grant: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getRemoteImage. */
export interface GetRemoteImageOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** ToWhom message ID (UUID). A message of an ungranted or foreign account is not_found. */
  messageId: string;
  /** Remote image placeholder index (`data-towhom-remote` in the sanitized body): decimal digits, below 100 (the reader loads at most 100 remote images of a message). */
  imageIndex: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of unsubscribeMessage. */
export interface UnsubscribeMessageOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** ToWhom message ID (UUID). A message of an ungranted or foreign account is not_found. */
  messageId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of changeClassificationOverride. */
export interface ChangeClassificationOverrideOptions {
  /** ToWhom message ID (UUID). A message of an ungranted or foreign account is not_found. */
  messageId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: OverrideRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listSmartBoxes. */
export interface ListSmartBoxesOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createSmartBox. */
export interface CreateSmartBoxOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: SmartBoxCreate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getSmartBox. */
export interface GetSmartBoxOptions {
  /** Smart box ID (UUID). Another member's or tenant's box is not_found. */
  boxId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of updateSmartBox. */
export interface UpdateSmartBoxOptions {
  /** Smart box ID (UUID). Another member's or tenant's box is not_found. */
  boxId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: SmartBoxUpdate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of deleteSmartBox. */
export interface DeleteSmartBoxOptions {
  /** Smart box ID (UUID). Another member's or tenant's box is not_found. */
  boxId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of previewSmartBox. */
export interface PreviewSmartBoxOptions {
  /** Smart box ID (UUID). Another member's or tenant's box is not_found. */
  boxId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listUserFolders. */
export interface ListUserFoldersOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createUserFolder. */
export interface CreateUserFolderOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: UserFolderCreate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of updateUserFolder. */
export interface UpdateUserFolderOptions {
  /** ID of one of the caller's own folders (UUID). Another user's folder is not_found. */
  folderId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: UserFolderUpdate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of deleteUserFolder. */
export interface DeleteUserFolderOptions {
  /** ID of one of the caller's own folders (UUID). Another user's folder is not_found. */
  folderId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of saveUserFolderFilter. */
export interface SaveUserFolderFilterOptions {
  /** ID of one of the caller's own folders (UUID). Another user's folder is not_found. */
  folderId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** The `revision` of the resource the change starts from, as an entity tag (`"7"`; plain digits are accepted). A stale value is 409 conflict; an operation that needs the header answers 400 without it. */
  ifMatch?: string;
  /** JSON request body. */
  body: UserFolderFilter;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listFolderOperations. */
export interface ListFolderOperationsOptions {
  /** ID of one of the caller's own folders (UUID). */
  folderId: string;
  /** Opaque cursor of the next page (`next_cursor`); absent = the newest operations. */
  cursor?: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of applyFolderOperation. */
export interface ApplyFolderOperationOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: FolderOperationRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of undoFolderOperation. */
export interface UndoFolderOperationOptions {
  /** ID of an operation on the caller's folders (UUID). */
  operationId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listAutomations. */
export interface ListAutomationsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createAutomation. */
export interface CreateAutomationOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: AutomationPolicyCreate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getAutomation. */
export interface GetAutomationOptions {
  /** Automation policy ID (UUID). Another member's or tenant's policy is not_found. */
  policyId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of updateAutomation. */
export interface UpdateAutomationOptions {
  /** Automation policy ID (UUID). Another member's or tenant's policy is not_found. */
  policyId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: AutomationPolicyUpdate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of killAutomation. */
export interface KillAutomationOptions {
  /** Automation policy ID (UUID). Another member's or tenant's policy is not_found. */
  policyId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of dryRunAutomation. */
export interface DryRunAutomationOptions {
  /** Automation policy ID (UUID). Another member's or tenant's policy is not_found. */
  policyId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of authorizeAccountOAuth. */
export interface AuthorizeAccountOAuthOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: AccountOAuthAuthorizeRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of accountOAuthCallback. */
export interface AccountOAuthCallbackOptions {
  /** Opaque login state: the client's own state on authorize (returned unchanged to its redirect URI), the backend's state on the identity-provider callback. */
  state: string;
  /** The identity provider's authorization code. */
  code?: string;
  /** RFC 9207 issuer of the authorization response (required when the provider advertises it). */
  iss?: string;
  /** The identity provider's error code when it refused the login. */
  error?: string;
  /** The provider's error description; only Microsoft AADSTS codes in it are read (P8.13). */
  errorDescription?: string;
}

/** Options of authorizeSignIn. */
export interface AuthorizeSignInOptions {
  /** Always `code` (authorization-code flow). */
  responseType: string;
  /** The client's exact registered redirect URI (a loopback `http://127.0.0.1/<path>` entry matches any port, RFC 8252). */
  redirectUri: string;
  /** The client's PKCE S256 challenge (43 base64url characters). */
  codeChallenge: string;
  /** Always `S256`; `plain` is refused. */
  codeChallengeMethod: string;
  /** Opaque login state: the client's own state on authorize (returned unchanged to its redirect URI), the backend's state on the identity-provider callback. */
  state: string;
  /** Client-generated installation ID of the device signing in (1–128 characters). */
  deviceId: string;
  /** web, windows, macos, linux, ios or android. */
  platform: string;
  /** P16.10. The one-time admin bootstrap code of a fresh self-hosted instance (printed once by towhom-migrate). While the instance is unclaimed every sign-in without the right code ends at the client's redirect URI with error=access_denied and creates nothing; the first sign-in that presents it becomes the instance admin. Ignored once the instance is claimed. Never logged or stored; only its SHA-256 is kept until the claim. */
  bootstrapCode?: string;
  /** P20.13. `login` when the user signs in again for an action that needs a recent authentication (`step_up_required`): the identity provider is asked to authenticate the user now (`prompt=login`, `max_age=0`) instead of reusing its open session. An answer that names an older authentication, or no authentication time (no `auth_time`, P20.15), ends at the client's redirect URI with error=access_denied and creates nothing. Any other value is refused with 400. */
  prompt?: string;
}

/** Options of signInCallback. */
export interface SignInCallbackOptions {
  /** Opaque login state: the client's own state on authorize (returned unchanged to its redirect URI), the backend's state on the identity-provider callback. */
  state: string;
  /** The identity provider's authorization code. */
  code?: string;
  /** RFC 9207 issuer of the authorization response (required when the provider advertises it). */
  iss?: string;
  /** The identity provider's error code when it refused the login. */
  error?: string;
}

/** Options of requestToken. */
export interface RequestTokenOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** JSON request body. */
  body: TokenRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listSessions. */
export interface ListSessionsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of revokeSession. */
export interface RevokeSessionOptions {
  /** Session ID (UUID) from listSessions, or `current` for the session making the request. */
  sessionId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of registerPush. */
export interface RegisterPushOptions {
  /** The caller's installation ID (the `device_id` the device signs in with), 1–128 characters. */
  deviceId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: PushRegistration;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of unregisterPush. */
export interface UnregisterPushOptions {
  /** The caller's installation ID (the `device_id` the device signs in with), 1–128 characters. */
  deviceId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getNotificationPreviews. */
export interface GetNotificationPreviewsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of setNotificationPreviews. */
export interface SetNotificationPreviewsOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: NotificationPreviewsChange;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listAgentGrants. */
export interface ListAgentGrantsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createAgentGrant. */
export interface CreateAgentGrantOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: AgentGrantCreate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of revokeAgentGrant. */
export interface RevokeAgentGrantOptions {
  /** Agent grant ID (UUID) from listAgentGrants. */
  grantId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getMcpAuthorization. */
export interface GetMcpAuthorizationOptions {
  /** The pending MCP authorization's request ID (the consent screen URL's `request` parameter). */
  authorizationId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of decideMcpAuthorization. */
export interface DecideMcpAuthorizationOptions {
  /** The pending MCP authorization's request ID (the consent screen URL's `request` parameter). */
  authorizationId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: McpAuthorizationDecision;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listApprovals. */
export interface ListApprovalsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of requestApproval. */
export interface RequestApprovalOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: ApprovalCreate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getApproval. */
export interface GetApprovalOptions {
  /** Approval ID (UUID) from listApprovals. */
  approvalId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of decideApproval. */
export interface DecideApprovalOptions {
  /** Approval ID (UUID) from listApprovals. */
  approvalId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: ApprovalDecision;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listWebhooks. */
export interface ListWebhooksOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createWebhook. */
export interface CreateWebhookOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: WebhookCreate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of deleteWebhook. */
export interface DeleteWebhookOptions {
  /** Webhook endpoint ID (UUID) from listWebhooks. */
  webhookId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of rotateWebhookSecret. */
export interface RotateWebhookSecretOptions {
  /** Webhook endpoint ID (UUID) from listWebhooks. */
  webhookId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listWebhookDeliveries. */
export interface ListWebhookDeliveriesOptions {
  /** Webhook endpoint ID (UUID) from listWebhooks. */
  webhookId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of replayWebhookDelivery. */
export interface ReplayWebhookDeliveryOptions {
  /** Webhook endpoint ID (UUID) from listWebhooks. */
  webhookId: string;
  /** Delivery ID (UUID) from listWebhookDeliveries. */
  deliveryId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listModels. */
export interface ListModelsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getTelemetryConsent. */
export interface GetTelemetryConsentOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of setTelemetryConsent. */
export interface SetTelemetryConsentOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: TelemetryConsentChange;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of recordTelemetryEvent. */
export interface RecordTelemetryEventOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: TelemetryEvent;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getOperatorMetrics. */
export interface GetOperatorMetricsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listAiKillSwitches. */
export interface ListAiKillSwitchesOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of changeAiKillSwitch. */
export interface ChangeAiKillSwitchOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** JSON request body. */
  body: AiKillSwitchChange;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getCredits. */
export interface GetCreditsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createAiRequest. */
export interface CreateAiRequestOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: AiRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of aiSearch. */
export interface AiSearchOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: AiSearchRequest;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getAiConsent. */
export interface GetAiConsentOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of setAiConsent. */
export interface SetAiConsentOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: AiConsentChange;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of exportAccountData. */
export interface ExportAccountDataOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listByokKeys. */
export interface ListByokKeysOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of putByokKey. */
export interface PutByokKeyOptions {
  /** Model provider ID of the registry (`[a-z0-9][a-z0-9._-]{0,63}`). */
  provider: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: ByokKeyPut;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of revokeByokKey. */
export interface RevokeByokKeyOptions {
  /** Model provider ID of the registry (`[a-z0-9][a-z0-9._-]{0,63}`). */
  provider: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listReminders. */
export interface ListRemindersOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createReminder. */
export interface CreateReminderOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: ReminderCreate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of cancelReminder. */
export interface CancelReminderOptions {
  /** Reminder ID (UUID). Another member's or tenant's reminder is not_found. */
  reminderId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getWorkingHours. */
export interface GetWorkingHoursOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of setWorkingHours. */
export interface SetWorkingHoursOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: WorkingHoursChange;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listScheduledSends. */
export interface ListScheduledSendsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listMemberships. */
export interface ListMembershipsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of inviteMember. */
export interface InviteMemberOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: MemberInvite;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of changeMembershipRole. */
export interface ChangeMembershipRoleOptions {
  /** Membership ID (UUID) from listMemberships or listMyInvitations. Another tenant's is not_found. */
  membershipId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: MembershipRoleChange;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of removeMembership. */
export interface RemoveMembershipOptions {
  /** Membership ID (UUID) from listMemberships or listMyInvitations. Another tenant's is not_found. */
  membershipId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of acceptMembership. */
export interface AcceptMembershipOptions {
  /** Membership ID (UUID) from listMemberships or listMyInvitations. Another tenant's is not_found. */
  membershipId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listMyInvitations. */
export interface ListMyInvitationsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listAuditEvents. */
export interface ListAuditEventsOptions {
  /** Opaque token of the next snapshot page (`next_page_token`); absent = the first page. */
  pageToken?: string;
  /** Page size of listAuditEvents (1–200; default 50). */
  limit?: number;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listFolders. */
export interface ListFoldersOptions {
  /** Mailbox account ID (UUID). An ungranted or foreign account is not_found. */
  accountId: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listMessages. */
export interface ListMessagesOptions {
  /** Mailbox account ID (UUID) to list. An ungranted or foreign account is not_found. */
  accountId: string;
  /** Only messages in this folder of the account (UUID); another account's folder is not_found. */
  folderId?: string;
  /** Opaque token of the next snapshot page (`next_page_token`); absent = the first page. */
  pageToken?: string;
  /** Page size (1–1000; default 100 for a snapshot, 500 for changes). */
  limit?: number;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getThread. */
export interface GetThreadOptions {
  /** Thread ID (UUID). A thread of an ungranted or foreign account is not_found. */
  threadId: string;
  /** Opaque token of the next snapshot page (`next_page_token`); absent = the first page. */
  pageToken?: string;
  /** Page size (1–1000; default 100 for a snapshot, 500 for changes). */
  limit?: number;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listEvents. */
export interface ListEventsOptions {
  /** Opaque event cursor (a previous page's `next_cursor`); absent = from the oldest kept event. */
  cursor?: string;
  /** Page size (1–1000; default 100 for a snapshot, 500 for changes). */
  limit?: number;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listOrganizations. */
export interface ListOrganizationsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createOrganization. */
export interface CreateOrganizationOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: OrganizationCreate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listTeams. */
export interface ListTeamsOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createTeam. */
export interface CreateTeamOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: TeamCreate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of putTeamMember. */
export interface PutTeamMemberOptions {
  /** Team ID (UUID) from listTeams. Another tenant's or a deleted team is not_found. */
  teamId: string;
  /** Membership ID (UUID) from listMemberships or listMyInvitations. Another tenant's is not_found. */
  membershipId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: TeamMemberPut;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of removeTeamMember. */
export interface RemoveTeamMemberOptions {
  /** Team ID (UUID) from listTeams. Another tenant's or a deleted team is not_found. */
  teamId: string;
  /** Membership ID (UUID) from listMemberships or listMyInvitations. Another tenant's is not_found. */
  membershipId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listMailboxGrants. */
export interface ListMailboxGrantsOptions {
  /** Only the grants of this mailbox account (UUID); one the caller does not manage is not_found. */
  accountId?: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of createMailboxGrant. */
export interface CreateMailboxGrantOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: MailboxGrantCreate;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of revokeMailboxGrant. */
export interface RevokeMailboxGrantOptions {
  /** Mailbox grant ID (UUID) from listMailboxGrants. Another tenant's is not_found. */
  grantId: string;
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of listPolicies. */
export interface ListPoliciesOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of putPolicy. */
export interface PutPolicyOptions {
  /** Required on every mutation. The same key with the same payload replays the first result; the same key with a different payload is 409 conflict. */
  idempotencyKey: string;
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Organization the request acts in (UUID); absent = the caller's personal organization. A foreign, unknown or malformed organization is not_found. */
  organizationId?: string;
  /** JSON request body. */
  body: PolicyPut;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** URL of Mail provider's OAuth redirect back to the backend. `GET /v1/accounts/oauth/callback` (opened in the browser, answers 302). */
export function accountOAuthCallbackUrl(baseUrl: string, opts: AccountOAuthCallbackOptions): string {
  return baseUrl.replace(/\/+$/, '') + `/v1/accounts/oauth/callback` + query([['state', opts.state], ['code', opts.code], ['iss', opts.iss], ['error', opts.error], ['error_description', opts.errorDescription]]);
}

/** URL of Start a product sign-in (opened in the system browser). `GET /v1/auth/authorize` (opened in the browser, answers 302). */
export function authorizeSignInUrl(baseUrl: string, opts: AuthorizeSignInOptions): string {
  return baseUrl.replace(/\/+$/, '') + `/v1/auth/authorize` + query([['response_type', opts.responseType], ['redirect_uri', opts.redirectUri], ['code_challenge', opts.codeChallenge], ['code_challenge_method', opts.codeChallengeMethod], ['state', opts.state], ['device_id', opts.deviceId], ['platform', opts.platform], ['bootstrap_code', opts.bootstrapCode], ['prompt', opts.prompt]]);
}

/** URL of Identity-provider redirect back to the backend. `GET /v1/auth/callback` (opened in the browser, answers 302). */
export function signInCallbackUrl(baseUrl: string, opts: SignInCallbackOptions): string {
  return baseUrl.replace(/\/+$/, '') + `/v1/auth/callback` + query([['state', opts.state], ['code', opts.code], ['iss', opts.iss], ['error', opts.error]]);
}

/** One method per contract operation. */
export interface ApiClient {
  /** Process liveness. `GET /health` · scope `public`. */
  getHealth(options?: GetHealthOptions): Promise<Health>;
  /** Capability and version handshake. `GET /v1/capabilities` · scope `public`. */
  getCapabilities(options?: GetCapabilitiesOptions): Promise<Capabilities>;
  /** The signed-in user and their organizations. `GET /v1/me` · scope `profile:read`. */
  getMe(options?: GetMeOptions): Promise<Me>;
  /** Request deletion of the caller's ToWhom account (step-up). `DELETE /v1/me` · scope `privacy:manage`. */
  requestAccountDeletion(options: RequestAccountDeletionOptions): Promise<AccountDeletion>;
  /** The request organization's plan and what it includes. `GET /v1/entitlements` · scope `profile:read`. */
  getEntitlements(options?: GetEntitlementsOptions): Promise<Entitlements>;
  /** The mailbox accounts of the request organization the caller can read. `GET /v1/accounts` · scope `accounts:read`. */
  listAccounts(options?: ListAccountsOptions): Promise<AccountList>;
  /** Connect a mailbox account (credential to the vault, or OAuth start). `POST /v1/accounts` · scope `accounts:write`. */
  connectAccount(options: ConnectAccountOptions): Promise<ConnectedAccount>;
  /** Find the servers of an address for the "Other (IMAP/JMAP)" preset (autodiscovery, P12.12). `POST /v1/accounts/discovery` · scope `accounts:write`. */
  discoverAccountSettings(options: DiscoverAccountSettingsOptions): Promise<AccountDiscovery>;
  /** Disconnect a mailbox account and revoke everything tied to it (step-up). `DELETE /v1/accounts/{account_id}` · scope `accounts:manage`. */
  disconnectAccount(options: DisconnectAccountOptions): Promise<AccountDisconnected>;
  /** Replace the refused password of a mailbox account that needs a new sign-in (step-up). `PUT /v1/accounts/{account_id}/credential` · scope `accounts:manage`. */
  renewAccountCredential(options: RenewAccountCredentialOptions): Promise<AccountCredentialStored>;
  /** Set or remove the name recipients see for mail from this mailbox account. `PUT /v1/accounts/{account_id}/sender-name` · scope `accounts:manage`. */
  setSenderName(options: SetSenderNameOptions): Promise<SenderAddress>;
  /** The From addresses of one mailbox account (own address, provider identities, declared aliases). `GET /v1/accounts/{account_id}/sender-addresses` · scope `mail:draft`. */
  listSenderAddresses(options: ListSenderAddressesOptions): Promise<SenderAddressList>;
  /** Declare a From alias of an IMAP/SMTP account (unverified until checked once). `POST /v1/accounts/{account_id}/sender-addresses` · scope `accounts:manage`. */
  addSenderAlias(options: AddSenderAliasOptions): Promise<SenderAddress>;
  /** Remove a declared From alias. `DELETE /v1/accounts/{account_id}/sender-addresses/{alias_id}` · scope `accounts:manage`. */
  removeSenderAlias(options: RemoveSenderAliasOptions): Promise<SenderAliasRemoved>;
  /** Verify a declared alias once with a test submission to the account's own address (human action). `POST /v1/accounts/{account_id}/sender-addresses/{alias_id}/verify` · scope `accounts:manage`. */
  verifySenderAlias(options: VerifySenderAliasOptions): Promise<SenderAddress>;
  /** Initial or resync metadata of one mailbox account. `GET /v1/accounts/{account_id}/snapshot` · scope `sync:read`. */
  getAccountSnapshot(options: GetAccountSnapshotOptions): Promise<Snapshot>;
  /** Changes of one mailbox account after a cursor. `GET /v1/accounts/{account_id}/changes` · scope `sync:read`. */
  getAccountChanges(options: GetAccountChangesOptions): Promise<ChangePage>;
  /** The account's history backfill and its progress. `GET /v1/accounts/{account_id}/backfill` · scope `sync:read`. */
  getBackfill(options: GetBackfillOptions): Promise<Backfill>;
  /** Set the account's history backfill plan (the user's offline-scope choice). `PUT /v1/accounts/{account_id}/backfill` · scope `accounts:write`. */
  setBackfillPlan(options: SetBackfillPlanOptions): Promise<Backfill>;
  /** Pause, resume or cancel the account's history backfill. `PATCH /v1/accounts/{account_id}/backfill` · scope `accounts:write`. */
  controlBackfill(options: ControlBackfillOptions): Promise<Backfill>;
  /** Idempotent mailbox action (read, star, archive, move, trash). `POST /v1/actions` · scope `mail:modify`. */
  createAction(options: CreateActionOptions): Promise<Operation>;
  /** Status of an asynchronous mutation. `GET /v1/operations/{operation_id}` · scope `operation:read`. */
  getOperation(options: GetOperationOptions): Promise<Operation>;
  /** Cancel a send before it starts submitting (atomic claim). `POST /v1/operations/{operation_id}/cancel` · scope `mail:send`. */
  cancelOperation(options: CancelOperationOptions): Promise<Operation>;
  /** Save a new draft to the provider's Drafts. `POST /v1/drafts` · scope `mail:draft`. */
  createDraft(options: CreateDraftOptions): Promise<Draft>;
  /** A draft's reference, revision and whether a send holds it. `GET /v1/drafts/{draft_id}` · scope `mail:draft`. */
  getDraft(options: GetDraftOptions): Promise<Draft>;
  /** Replace a draft with an edit made from a known revision. `PATCH /v1/drafts/{draft_id}` · scope `mail:draft`. */
  updateDraft(options: UpdateDraftOptions): Promise<Draft>;
  /** Delete a draft; its provider copy moves to Trash (human action). `DELETE /v1/drafts/{draft_id}` · scope `mail:draft`. */
  deleteDraft(options: DeleteDraftOptions): Promise<DraftDeleted>;
  /** Send a draft after the undo window, or schedule it (human action). `POST /v1/drafts/{draft_id}/send` · scope `mail:send`. */
  sendDraft(options: SendDraftOptions): Promise<Operation>;
  /** Stream one file into a draft as a new attachment part (next revision). `POST /v1/drafts/{draft_id}/attachments` · scope `mail:draft`. */
  addDraftAttachment(options: AddDraftAttachmentOptions): Promise<Draft>;
  /** Provider-side search completing the client's local search. `POST /v1/search` · scope `mail:search`. */
  searchMail(options: SearchMailOptions): Promise<SearchResult>;
  /** Token-budgeted representation of one message for AI and agents. `POST /v1/context` · scope `mail:context`. */
  getMessageContext(options: GetMessageContextOptions): Promise<MessageContext>;
  /** Short-lived grant for one message body or attachment stream. `GET /v1/accounts/{account_id}/messages/{message_id}/stream-grant` · scope `mail:body`. */
  getStreamGrant(options: GetStreamGrantOptions): Promise<StreamGrant>;
  /** Stream one message body (sanitized HTML or plain text). `GET /v1/accounts/{account_id}/messages/{message_id}/body` · scope `mail:body`. */
  getMessageBody(options: GetMessageBodyOptions): Promise<MessageBodyContent>;
  /** Stream the source of one message (raw MIME) as a download. `GET /v1/accounts/{account_id}/messages/{message_id}/source` · scope `mail:raw`. */
  getMessageSource(options: GetMessageSourceOptions): Promise<BinaryResponse>;
  /** List the attachment parts of one message (descriptors only). `GET /v1/accounts/{account_id}/messages/{message_id}/attachments` · scope `mail:attachments`. */
  listAttachments(options: ListAttachmentsOptions): Promise<AttachmentList>;
  /** The envelopes of up to 50 messages of one account, read transiently from the provider. `POST /v1/accounts/{account_id}/envelopes` · scope `mail:body`. */
  getMessageEnvelopes(options: GetMessageEnvelopesOptions): Promise<EnvelopeList>;
  /** Stream one attachment part as a download. `GET /v1/accounts/{account_id}/messages/{message_id}/attachments/{part_id}` · scope `mail:attachments`. */
  getAttachment(options: GetAttachmentOptions): Promise<BinaryResponse>;
  /** Load one remote image of a message through the backend image proxy (user action only). `GET /v1/accounts/{account_id}/messages/{message_id}/remote-images/{image_index}` · scope `mail:body`. */
  getRemoteImage(options: GetRemoteImageOptions): Promise<BinaryResponse>;
  /** RFC 8058 one-click unsubscribe from the list that sent a message. `POST /v1/accounts/{account_id}/messages/{message_id}/unsubscribe` · scope `mail:modify`. */
  unsubscribeMessage(options: UnsubscribeMessageOptions): Promise<UnsubscribeResult>;
  /** Set or clear one of the caller's classification overrides (VIP, never important, Screener, correction). `POST /v1/classifications/{message_id}/override` · scope `boxes:write`. */
  changeClassificationOverride(options: ChangeClassificationOverrideOptions): Promise<MessagePriority>;
  /** List the caller's custom smart boxes. `GET /v1/smart-boxes` · scope `boxes:read`. */
  listSmartBoxes(options?: ListSmartBoxesOptions): Promise<SmartBoxList>;
  /** Create a custom smart box as a draft and start scoring it. `POST /v1/smart-boxes` · scope `boxes:write`. */
  createSmartBox(options: CreateSmartBoxOptions): Promise<SmartBox>;
  /** Read one of the caller's custom smart boxes. `GET /v1/smart-boxes/{box_id}` · scope `boxes:read`. */
  getSmartBox(options: GetSmartBoxOptions): Promise<SmartBox>;
  /** Confirm a draft box and/or replace its definition. `PATCH /v1/smart-boxes/{box_id}` · scope `boxes:write`. */
  updateSmartBox(options: UpdateSmartBoxOptions): Promise<SmartBox>;
  /** Delete one of the caller's custom smart boxes. `DELETE /v1/smart-boxes/{box_id}` · scope `boxes:write`. */
  deleteSmartBox(options: DeleteSmartBoxOptions): Promise<SmartBoxDeleted>;
  /** Preview a box on existing mail, with coverage and the clarification step. `GET /v1/smart-boxes/{box_id}/preview` · scope `boxes:read`. */
  previewSmartBox(options: PreviewSmartBoxOptions): Promise<SmartBoxPreview>;
  /** List the caller's own folders. `GET /v1/user-folders` · scope `folders:read`. */
  listUserFolders(options?: ListUserFoldersOptions): Promise<UserFolderList>;
  /** Create a folder. `POST /v1/user-folders` · scope `folders:write`. */
  createUserFolder(options: CreateUserFolderOptions): Promise<UserFolder>;
  /** Change the name, look, place or pin of a folder. `PATCH /v1/user-folders/{folder_id}` · scope `folders:write`. */
  updateUserFolder(options: UpdateUserFolderOptions): Promise<UserFolder>;
  /** Delete a folder, never a message. `DELETE /v1/user-folders/{folder_id}` · scope `folders:write`. */
  deleteUserFolder(options: DeleteUserFolderOptions): Promise<UserFolderDeleted>;
  /** Save the filter of a folder. `PUT /v1/user-folders/{folder_id}/filter` · scope `folders:write`. */
  saveUserFolderFilter(options: SaveUserFolderFilterOptions): Promise<UserFolder>;
  /** List what was done to one folder. `GET /v1/folder-operations` · scope `folders:read`. */
  listFolderOperations(options: ListFolderOperationsOptions): Promise<FolderOperationPage>;
  /** Move messages into folders and change filters in one step. `POST /v1/folder-operations` · scope `folders:write`. */
  applyFolderOperation(options: ApplyFolderOperationOptions): Promise<FolderOperation>;
  /** Take one operation on folders back. `POST /v1/folder-operations/{operation_id}/undo` · scope `folders:write`. */
  undoFolderOperation(options: UndoFolderOperationOptions): Promise<FolderOperation>;
  /** List the caller's automation policies. `GET /v1/automations` · scope `automation:read`. */
  listAutomations(options?: ListAutomationsOptions): Promise<AutomationPolicyList>;
  /** Save a draft-only automation policy. `POST /v1/automations` · scope `automation:write`. */
  createAutomation(options: CreateAutomationOptions): Promise<AutomationPolicy>;
  /** Read one of the caller's automation policies. `GET /v1/automations/{policy_id}` · scope `automation:read`. */
  getAutomation(options: GetAutomationOptions): Promise<AutomationPolicy>;
  /** Replace a policy's definition and/or enable or pause it. `PATCH /v1/automations/{policy_id}` · scope `automation:write`. */
  updateAutomation(options: UpdateAutomationOptions): Promise<AutomationPolicy>;
  /** Kill switch — revoke a policy for good. `POST /v1/automations/{policy_id}/kill` · scope `automation:write`. */
  killAutomation(options: KillAutomationOptions): Promise<AutomationPolicy>;
  /** Dry-run a policy on recent mail of its account. `GET /v1/automations/{policy_id}/dry-run` · scope `automation:read`. */
  dryRunAutomation(options: DryRunAutomationOptions): Promise<AutomationDryRun>;
  /** Start a mailbox OAuth connect or reconnect; returns the provider's authorization URL. `POST /v1/accounts/{account_id}/oauth/authorize` · scope `accounts:write`. */
  authorizeAccountOAuth(options: AuthorizeAccountOAuthOptions): Promise<AccountOAuthAuthorization>;
  /** Token endpoint (code redemption, refresh rotation). `POST /v1/auth/token` · scope `public`. */
  requestToken(options: RequestTokenOptions): Promise<TokenResponse>;
  /** The caller's signed-in sessions (devices). `GET /v1/sessions` · scope `profile:read`. */
  listSessions(options?: ListSessionsOptions): Promise<SessionList>;
  /** Revoke one of the caller's sessions (sign a device out). `DELETE /v1/sessions/{session_id}` · scope `profile:write`. */
  revokeSession(options: RevokeSessionOptions): Promise<SessionRevoked>;
  /** Register (or replace) the push subscription of one of the caller's devices. `PUT /v1/devices/{device_id}/push` · scope `profile:write`. */
  registerPush(options: RegisterPushOptions): Promise<PushRegistered>;
  /** Remove the push subscription of one of the caller's devices. `DELETE /v1/devices/{device_id}/push` · scope `profile:write`. */
  unregisterPush(options: UnregisterPushOptions): Promise<PushUnregistered>;
  /** The caller's choice for sender and subject in notifications. `GET /v1/me/notification-previews` · scope `profile:read`. */
  getNotificationPreviews(options?: GetNotificationPreviewsOptions): Promise<NotificationPreviews>;
  /** Record the caller's choice for sender and subject in notifications. `PUT /v1/me/notification-previews` · scope `profile:write`. */
  setNotificationPreviews(options: SetNotificationPreviewsOptions): Promise<NotificationPreviews>;
  /** The caller's agent grants. `GET /v1/agent-grants` · scope `grants:manage`. */
  listAgentGrants(options?: ListAgentGrantsOptions): Promise<AgentGrantList>;
  /** Issue scoped, audience-bound agent access. `POST /v1/agent-grants` · scope `grants:manage`. */
  createAgentGrant(options: CreateAgentGrantOptions): Promise<AgentGrantIssued>;
  /** Revoke one of the caller's agent grants at once. `DELETE /v1/agent-grants/{grant_id}` · scope `grants:manage`. */
  revokeAgentGrant(options: RevokeAgentGrantOptions): Promise<AgentGrant>;
  /** A pending MCP client authorization, for the consent screen. `GET /v1/mcp-authorizations/{authorization_id}` · scope `grants:manage`. */
  getMcpAuthorization(options: GetMcpAuthorizationOptions): Promise<McpAuthorization>;
  /** Approve or deny a pending MCP client authorization. `POST /v1/mcp-authorizations/{authorization_id}/decide` · scope `grants:manage`. */
  decideMcpAuthorization(options: DecideMcpAuthorizationOptions): Promise<McpAuthorizationRedirect>;
  /** The approval queue (UX-16). `GET /v1/approvals` · scope `approvals:read`. */
  listApprovals(options?: ListApprovalsOptions): Promise<ApprovalList>;
  /** An agent asks a human to approve sending one exact draft. `POST /v1/approvals` · scope `mail:send`. */
  requestApproval(options: RequestApprovalOptions): Promise<Approval>;
  /** The exact preview of one approval. `GET /v1/approvals/{approval_id}` · scope `approvals:decide`. */
  getApproval(options: GetApprovalOptions): Promise<ApprovalPreview>;
  /** Approve or deny one pending approval (human decision). `POST /v1/approvals/{approval_id}/decide` · scope `approvals:decide`. */
  decideApproval(options: DecideApprovalOptions): Promise<Approval>;
  /** The caller's webhook endpoints. `GET /v1/webhooks` · scope `webhooks:manage`. */
  listWebhooks(options?: ListWebhooksOptions): Promise<WebhookList>;
  /** Register a webhook endpoint after its validation challenge. `POST /v1/webhooks` · scope `webhooks:manage`. */
  createWebhook(options: CreateWebhookOptions): Promise<WebhookWithSecret>;
  /** Delete one of the caller's webhook endpoints. `DELETE /v1/webhooks/{webhook_id}` · scope `webhooks:manage`. */
  deleteWebhook(options: DeleteWebhookOptions): Promise<Webhook>;
  /** Rotate the endpoint's signing secret. `POST /v1/webhooks/{webhook_id}/rotate-secret` · scope `webhooks:manage`. */
  rotateWebhookSecret(options: RotateWebhookSecretOptions): Promise<WebhookWithSecret>;
  /** The endpoint's delivery log. `GET /v1/webhooks/{webhook_id}/deliveries` · scope `webhooks:manage`. */
  listWebhookDeliveries(options: ListWebhookDeliveriesOptions): Promise<WebhookDeliveryList>;
  /** Deliver one logged event again. `POST /v1/webhooks/{webhook_id}/deliveries/{delivery_id}/replay` · scope `webhooks:manage`. */
  replayWebhookDelivery(options: ReplayWebhookDeliveryOptions): Promise<WebhookDelivery>;
  /** Models the AI gateway offers. `GET /v1/models` · scope `ai:read`. */
  listModels(options?: ListModelsOptions): Promise<ModelList>;
  /** The caller's product telemetry choice. `GET /v1/telemetry/consent` · scope `profile:read`. */
  getTelemetryConsent(options?: GetTelemetryConsentOptions): Promise<TelemetryConsent>;
  /** Record the caller's product telemetry choice. `PUT /v1/telemetry/consent` · scope `profile:write`. */
  setTelemetryConsent(options: SetTelemetryConsentOptions): Promise<TelemetryConsent>;
  /** Submit one product telemetry event (opted-in members only). `POST /v1/telemetry/events` · scope `profile:write`. */
  recordTelemetryEvent(options: RecordTelemetryEventOptions): Promise<TelemetryAccepted>;
  /** Scrape this process's redacted metrics (operator only). `GET /v1/operator/metrics` · scope `operator`. */
  getOperatorMetrics(options?: GetOperatorMetricsOptions): Promise<BinaryResponse>;
  /** The tripped managed-AI cost kill switches of this process (operator only). `GET /v1/operator/ai/kill-switches` · scope `operator`. */
  listAiKillSwitches(options?: ListAiKillSwitchesOptions): Promise<AiKillSwitchList>;
  /** Trip or reset a managed-AI cost kill switch (operator only). `POST /v1/operator/ai/kill-switches` · scope `operator`. */
  changeAiKillSwitch(options: ChangeAiKillSwitchOptions): Promise<AiKillSwitchList>;
  /** The organization's managed AI credits. `GET /v1/credits` · scope `ai:read`. */
  getCredits(options?: GetCreditsOptions): Promise<CreditBalance>;
  /** Run one AI feature (summary, reply draft, compose/rewrite, translate) over granted mail. `POST /v1/ai/requests` · scope `ai:invoke`. */
  createAiRequest(options: CreateAiRequestOptions): Promise<AiResult>;
  /** Answer a question about one mailbox from lexical candidates, reranked transiently (AI search). `POST /v1/ai/search` · scope `ai:invoke`. */
  aiSearch(options: AiSearchOptions): Promise<AiSearchResult>;
  /** The caller's AI processing consent. `GET /v1/ai/consent` · scope `ai:read`. */
  getAiConsent(options?: GetAiConsentOptions): Promise<AiConsent>;
  /** Record the caller's AI processing choice. `PUT /v1/ai/consent` · scope `ai:invoke`. */
  setAiConsent(options: SetAiConsentOptions): Promise<AiConsent>;
  /** Export what ToWhom stores about the caller. `POST /v1/privacy/export` · scope `privacy:manage`. */
  exportAccountData(options: ExportAccountDataOptions): Promise<AccountExport>;
  /** The caller's own model-provider keys (metadata only). `GET /v1/ai/byok-keys` · scope `ai:read`. */
  listByokKeys(options?: ListByokKeysOptions): Promise<ByokKeyList>;
  /** Store the caller's own key for one model provider. `PUT /v1/ai/byok-keys/{provider}` · scope `profile:write`. */
  putByokKey(options: PutByokKeyOptions): Promise<ByokKey>;
  /** Revoke the caller's own key for one model provider. `DELETE /v1/ai/byok-keys/{provider}` · scope `profile:write`. */
  revokeByokKey(options: RevokeByokKeyOptions): Promise<ByokKeyRevoked>;
  /** The caller's live snoozes and follow-ups. `GET /v1/reminders` · scope `sync:read`. */
  listReminders(options?: ListRemindersOptions): Promise<ReminderList>;
  /** Snooze a message or thread, or set a follow-up on a message (virtual, I-07). `POST /v1/reminders` · scope `mail:modify`. */
  createReminder(options: CreateReminderOptions): Promise<Reminder>;
  /** Cancel one of the caller's snoozes or follow-ups. `POST /v1/reminders/{reminder_id}/cancel` · scope `mail:modify`. */
  cancelReminder(options: CancelReminderOptions): Promise<Reminder>;
  /** The caller's working hours in this organization. `GET /v1/me/working-hours` · scope `profile:read`. */
  getWorkingHours(options?: GetWorkingHoursOptions): Promise<WorkingHours>;
  /** Set or switch off the caller's working hours. `PUT /v1/me/working-hours` · scope `profile:write`. */
  setWorkingHours(options: SetWorkingHoursOptions): Promise<WorkingHours>;
  /** Scheduled sends of the accounts the caller can read. `GET /v1/sends/scheduled` · scope `operation:read`. */
  listScheduledSends(options?: ListScheduledSendsOptions): Promise<ScheduledSendList>;
  /** The members of the request organization. `GET /v1/memberships` · scope `org:read`. */
  listMemberships(options?: ListMembershipsOptions): Promise<MembershipList>;
  /** Invite a person by product user ID. `POST /v1/memberships` · scope `org:manage`. */
  inviteMember(options: InviteMemberOptions): Promise<Membership>;
  /** Change a member's role. `PATCH /v1/memberships/{membership_id}` · scope `org:manage`. */
  changeMembershipRole(options: ChangeMembershipRoleOptions): Promise<Membership>;
  /** Remove a member or withdraw an invitation. `DELETE /v1/memberships/{membership_id}` · scope `org:manage`. */
  removeMembership(options: RemoveMembershipOptions): Promise<Membership>;
  /** Accept an invitation. `POST /v1/memberships/{membership_id}/accept` · scope `profile:write`. */
  acceptMembership(options: AcceptMembershipOptions): Promise<OrganizationMembership>;
  /** The caller's open invitations. `GET /v1/me/invitations` · scope `profile:read`. */
  listMyInvitations(options?: ListMyInvitationsOptions): Promise<InvitationList>;
  /** The audit trail. `GET /v1/audit` · scope `audit:read`. */
  listAuditEvents(options?: ListAuditEventsOptions): Promise<AuditEventList>;
  /** The provider folders of one mailbox account. `GET /v1/accounts/{account_id}/folders` · scope `mail:metadata`. */
  listFolders(options: ListFoldersOptions): Promise<FolderList>;
  /** A scoped page of one account's messages. `GET /v1/messages` · scope `mail:metadata`. */
  listMessages(options: ListMessagesOptions): Promise<MessageList>;
  /** One conversation and a page of its messages. `GET /v1/threads/{thread_id}` · scope `mail:metadata`. */
  getThread(options: GetThreadOptions): Promise<ThreadPage>;
  /** Cursor-based replay of safe metadata events. `GET /v1/events` · scope `events:read`. */
  listEvents(options?: ListEventsOptions): Promise<EventPage>;
  /** The organizations the caller is an active member of. `GET /v1/organizations` · scope `org:read`. */
  listOrganizations(options?: ListOrganizationsOptions): Promise<OrganizationList>;
  /** Create a company organization. `POST /v1/organizations` · scope `org:manage`. */
  createOrganization(options: CreateOrganizationOptions): Promise<OrganizationMembership>;
  /** The teams of the request organization. `GET /v1/teams` · scope `org:read`. */
  listTeams(options?: ListTeamsOptions): Promise<TeamList>;
  /** Create a team. `POST /v1/teams` · scope `org:manage`. */
  createTeam(options: CreateTeamOptions): Promise<Team>;
  /** Add a member to a team or change their team role. `PUT /v1/teams/{team_id}/members/{membership_id}` · scope `org:manage`. */
  putTeamMember(options: PutTeamMemberOptions): Promise<Team>;
  /** Remove a member from a team. `DELETE /v1/teams/{team_id}/members/{membership_id}` · scope `org:manage`. */
  removeTeamMember(options: RemoveTeamMemberOptions): Promise<Team>;
  /** Shared and delegated mailbox access. `GET /v1/mailbox-grants` · scope `org:manage`. */
  listMailboxGrants(options?: ListMailboxGrantsOptions): Promise<MailboxGrantList>;
  /** Grant a member or team access to a mailbox account. `POST /v1/mailbox-grants` · scope `org:manage`. */
  createMailboxGrant(options: CreateMailboxGrantOptions): Promise<MailboxGrant>;
  /** Revoke a mailbox grant. `DELETE /v1/mailbox-grants/{grant_id}` · scope `org:manage`. */
  revokeMailboxGrant(options: RevokeMailboxGrantOptions): Promise<MailboxGrant>;
  /** The policies of the request organization. `GET /v1/policies` · scope `policy:read`. */
  listPolicies(options?: ListPoliciesOptions): Promise<PolicyList>;
  /** Set one organization, team or user policy. `PUT /v1/policies` · scope `policy:manage`. */
  putPolicy(options: PutPolicyOptions): Promise<Policy>;
}

/** Creates a client bound to one ToWhom backend (I-03, I-12). */
export function createApiClient(options: ApiClientOptions): ApiClient {
  return {
    getHealth(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      return call<Health>(options, 'GET', `/health`, headers, false, opts.signal, undefined);
    },
    getCapabilities(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      return call<Capabilities>(options, 'GET', `/v1/capabilities`, headers, false, opts.signal, undefined);
    },
    getMe(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Me>(options, 'GET', `/v1/me`, headers, true, opts.signal, undefined);
    },
    requestAccountDeletion(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AccountDeletion>(options, 'DELETE', `/v1/me`, headers, true, opts.signal, undefined);
    },
    getEntitlements(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Entitlements>(options, 'GET', `/v1/entitlements`, headers, true, opts.signal, undefined);
    },
    listAccounts(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AccountList>(options, 'GET', `/v1/accounts`, headers, true, opts.signal, undefined);
    },
    connectAccount(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<ConnectedAccount>(options, 'POST', `/v1/accounts`, headers, true, opts.signal, opts.body);
    },
    discoverAccountSettings(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AccountDiscovery>(options, 'POST', `/v1/accounts/discovery`, headers, true, opts.signal, opts.body);
    },
    disconnectAccount(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AccountDisconnected>(options, 'DELETE', `/v1/accounts/${encodeURIComponent(opts.accountId)}`, headers, true, opts.signal, undefined);
    },
    renewAccountCredential(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AccountCredentialStored>(options, 'PUT', `/v1/accounts/${encodeURIComponent(opts.accountId)}/credential`, headers, true, opts.signal, opts.body);
    },
    setSenderName(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SenderAddress>(options, 'PUT', `/v1/accounts/${encodeURIComponent(opts.accountId)}/sender-name`, headers, true, opts.signal, opts.body);
    },
    listSenderAddresses(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SenderAddressList>(options, 'GET', `/v1/accounts/${encodeURIComponent(opts.accountId)}/sender-addresses`, headers, true, opts.signal, undefined);
    },
    addSenderAlias(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SenderAddress>(options, 'POST', `/v1/accounts/${encodeURIComponent(opts.accountId)}/sender-addresses`, headers, true, opts.signal, opts.body);
    },
    removeSenderAlias(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SenderAliasRemoved>(options, 'DELETE', `/v1/accounts/${encodeURIComponent(opts.accountId)}/sender-addresses/${encodeURIComponent(opts.aliasId)}`, headers, true, opts.signal, undefined);
    },
    verifySenderAlias(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SenderAddress>(options, 'POST', `/v1/accounts/${encodeURIComponent(opts.accountId)}/sender-addresses/${encodeURIComponent(opts.aliasId)}/verify`, headers, true, opts.signal, undefined);
    },
    getAccountSnapshot(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Snapshot>(options, 'GET', `/v1/accounts/${encodeURIComponent(opts.accountId)}/snapshot` + query([['page_token', opts.pageToken], ['limit', opts.limit]]), headers, true, opts.signal, undefined);
    },
    getAccountChanges(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<ChangePage>(options, 'GET', `/v1/accounts/${encodeURIComponent(opts.accountId)}/changes` + query([['cursor', opts.cursor], ['limit', opts.limit]]), headers, true, opts.signal, undefined);
    },
    getBackfill(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Backfill>(options, 'GET', `/v1/accounts/${encodeURIComponent(opts.accountId)}/backfill`, headers, true, opts.signal, undefined);
    },
    setBackfillPlan(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Backfill>(options, 'PUT', `/v1/accounts/${encodeURIComponent(opts.accountId)}/backfill`, headers, true, opts.signal, opts.body);
    },
    controlBackfill(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Backfill>(options, 'PATCH', `/v1/accounts/${encodeURIComponent(opts.accountId)}/backfill`, headers, true, opts.signal, opts.body);
    },
    createAction(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Operation>(options, 'POST', `/v1/actions`, headers, true, opts.signal, opts.body);
    },
    getOperation(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Operation>(options, 'GET', `/v1/operations/${encodeURIComponent(opts.operationId)}`, headers, true, opts.signal, undefined);
    },
    cancelOperation(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Operation>(options, 'POST', `/v1/operations/${encodeURIComponent(opts.operationId)}/cancel`, headers, true, opts.signal, undefined);
    },
    createDraft(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Draft>(options, 'POST', `/v1/drafts`, headers, true, opts.signal, opts.body);
    },
    getDraft(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Draft>(options, 'GET', `/v1/drafts/${encodeURIComponent(opts.draftId)}` + query([['save_key', opts.saveKey]]), headers, true, opts.signal, undefined);
    },
    updateDraft(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Draft>(options, 'PATCH', `/v1/drafts/${encodeURIComponent(opts.draftId)}`, headers, true, opts.signal, opts.body);
    },
    deleteDraft(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<DraftDeleted>(options, 'DELETE', `/v1/drafts/${encodeURIComponent(opts.draftId)}`, headers, true, opts.signal, undefined);
    },
    sendDraft(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Operation>(options, 'POST', `/v1/drafts/${encodeURIComponent(opts.draftId)}/send`, headers, true, opts.signal, opts.body);
    },
    addDraftAttachment(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      headers[HEADERS.attachmentName] = opts.attachmentName;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      if (opts.attachmentType !== undefined) headers[HEADERS.attachmentType] = opts.attachmentType;
      return call<Draft>(options, 'POST', `/v1/drafts/${encodeURIComponent(opts.draftId)}/attachments` + query([['base_revision', opts.baseRevision]]), headers, true, opts.signal, { binary: opts.body });
    },
    searchMail(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SearchResult>(options, 'POST', `/v1/search`, headers, true, opts.signal, opts.body);
    },
    getMessageContext(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<MessageContext>(options, 'POST', `/v1/context`, headers, true, opts.signal, opts.body);
    },
    getStreamGrant(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<StreamGrant>(options, 'GET', `/v1/accounts/${encodeURIComponent(opts.accountId)}/messages/${encodeURIComponent(opts.messageId)}/stream-grant` + query([['target', opts.target], ['part_id', opts.partId]]), headers, true, opts.signal, undefined);
    },
    getMessageBody(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<MessageBodyContent>(options, 'GET', `/v1/accounts/${encodeURIComponent(opts.accountId)}/messages/${encodeURIComponent(opts.messageId)}/body` + query([['grant', opts.grant]]), headers, true, opts.signal, undefined);
    },
    getMessageSource(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return callBinary(options, 'GET', `/v1/accounts/${encodeURIComponent(opts.accountId)}/messages/${encodeURIComponent(opts.messageId)}/source` + query([['grant', opts.grant]]), headers, true, opts.signal);
    },
    listAttachments(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AttachmentList>(options, 'GET', `/v1/accounts/${encodeURIComponent(opts.accountId)}/messages/${encodeURIComponent(opts.messageId)}/attachments`, headers, true, opts.signal, undefined);
    },
    getMessageEnvelopes(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<EnvelopeList>(options, 'POST', `/v1/accounts/${encodeURIComponent(opts.accountId)}/envelopes`, headers, true, opts.signal, opts.body);
    },
    getAttachment(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return callBinary(options, 'GET', `/v1/accounts/${encodeURIComponent(opts.accountId)}/messages/${encodeURIComponent(opts.messageId)}/attachments/${encodeURIComponent(opts.partId)}` + query([['grant', opts.grant]]), headers, true, opts.signal);
    },
    getRemoteImage(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return callBinary(options, 'GET', `/v1/accounts/${encodeURIComponent(opts.accountId)}/messages/${encodeURIComponent(opts.messageId)}/remote-images/${encodeURIComponent(opts.imageIndex)}`, headers, true, opts.signal);
    },
    unsubscribeMessage(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<UnsubscribeResult>(options, 'POST', `/v1/accounts/${encodeURIComponent(opts.accountId)}/messages/${encodeURIComponent(opts.messageId)}/unsubscribe`, headers, true, opts.signal, undefined);
    },
    changeClassificationOverride(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<MessagePriority>(options, 'POST', `/v1/classifications/${encodeURIComponent(opts.messageId)}/override`, headers, true, opts.signal, opts.body);
    },
    listSmartBoxes(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SmartBoxList>(options, 'GET', `/v1/smart-boxes`, headers, true, opts.signal, undefined);
    },
    createSmartBox(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SmartBox>(options, 'POST', `/v1/smart-boxes`, headers, true, opts.signal, opts.body);
    },
    getSmartBox(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SmartBox>(options, 'GET', `/v1/smart-boxes/${encodeURIComponent(opts.boxId)}`, headers, true, opts.signal, undefined);
    },
    updateSmartBox(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SmartBox>(options, 'PATCH', `/v1/smart-boxes/${encodeURIComponent(opts.boxId)}`, headers, true, opts.signal, opts.body);
    },
    deleteSmartBox(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SmartBoxDeleted>(options, 'DELETE', `/v1/smart-boxes/${encodeURIComponent(opts.boxId)}`, headers, true, opts.signal, undefined);
    },
    previewSmartBox(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SmartBoxPreview>(options, 'GET', `/v1/smart-boxes/${encodeURIComponent(opts.boxId)}/preview`, headers, true, opts.signal, undefined);
    },
    listUserFolders(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<UserFolderList>(options, 'GET', `/v1/user-folders`, headers, true, opts.signal, undefined);
    },
    createUserFolder(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<UserFolder>(options, 'POST', `/v1/user-folders`, headers, true, opts.signal, opts.body);
    },
    updateUserFolder(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<UserFolder>(options, 'PATCH', `/v1/user-folders/${encodeURIComponent(opts.folderId)}`, headers, true, opts.signal, opts.body);
    },
    deleteUserFolder(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<UserFolderDeleted>(options, 'DELETE', `/v1/user-folders/${encodeURIComponent(opts.folderId)}`, headers, true, opts.signal, undefined);
    },
    saveUserFolderFilter(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      if (opts.ifMatch !== undefined) headers[HEADERS.ifMatch] = opts.ifMatch;
      return call<UserFolder>(options, 'PUT', `/v1/user-folders/${encodeURIComponent(opts.folderId)}/filter`, headers, true, opts.signal, opts.body);
    },
    listFolderOperations(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<FolderOperationPage>(options, 'GET', `/v1/folder-operations` + query([['folder_id', opts.folderId], ['cursor', opts.cursor]]), headers, true, opts.signal, undefined);
    },
    applyFolderOperation(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<FolderOperation>(options, 'POST', `/v1/folder-operations`, headers, true, opts.signal, opts.body);
    },
    undoFolderOperation(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<FolderOperation>(options, 'POST', `/v1/folder-operations/${encodeURIComponent(opts.operationId)}/undo`, headers, true, opts.signal, undefined);
    },
    listAutomations(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AutomationPolicyList>(options, 'GET', `/v1/automations`, headers, true, opts.signal, undefined);
    },
    createAutomation(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AutomationPolicy>(options, 'POST', `/v1/automations`, headers, true, opts.signal, opts.body);
    },
    getAutomation(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AutomationPolicy>(options, 'GET', `/v1/automations/${encodeURIComponent(opts.policyId)}`, headers, true, opts.signal, undefined);
    },
    updateAutomation(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AutomationPolicy>(options, 'PATCH', `/v1/automations/${encodeURIComponent(opts.policyId)}`, headers, true, opts.signal, opts.body);
    },
    killAutomation(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AutomationPolicy>(options, 'POST', `/v1/automations/${encodeURIComponent(opts.policyId)}/kill`, headers, true, opts.signal, undefined);
    },
    dryRunAutomation(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AutomationDryRun>(options, 'GET', `/v1/automations/${encodeURIComponent(opts.policyId)}/dry-run`, headers, true, opts.signal, undefined);
    },
    authorizeAccountOAuth(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AccountOAuthAuthorization>(options, 'POST', `/v1/accounts/${encodeURIComponent(opts.accountId)}/oauth/authorize`, headers, true, opts.signal, opts.body);
    },
    requestToken(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      return call<TokenResponse>(options, 'POST', `/v1/auth/token`, headers, false, opts.signal, opts.body);
    },
    listSessions(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SessionList>(options, 'GET', `/v1/sessions`, headers, true, opts.signal, undefined);
    },
    revokeSession(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<SessionRevoked>(options, 'DELETE', `/v1/sessions/${encodeURIComponent(opts.sessionId)}`, headers, true, opts.signal, undefined);
    },
    registerPush(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<PushRegistered>(options, 'PUT', `/v1/devices/${encodeURIComponent(opts.deviceId)}/push`, headers, true, opts.signal, opts.body);
    },
    unregisterPush(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<PushUnregistered>(options, 'DELETE', `/v1/devices/${encodeURIComponent(opts.deviceId)}/push`, headers, true, opts.signal, undefined);
    },
    getNotificationPreviews(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<NotificationPreviews>(options, 'GET', `/v1/me/notification-previews`, headers, true, opts.signal, undefined);
    },
    setNotificationPreviews(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<NotificationPreviews>(options, 'PUT', `/v1/me/notification-previews`, headers, true, opts.signal, opts.body);
    },
    listAgentGrants(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AgentGrantList>(options, 'GET', `/v1/agent-grants`, headers, true, opts.signal, undefined);
    },
    createAgentGrant(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AgentGrantIssued>(options, 'POST', `/v1/agent-grants`, headers, true, opts.signal, opts.body);
    },
    revokeAgentGrant(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AgentGrant>(options, 'DELETE', `/v1/agent-grants/${encodeURIComponent(opts.grantId)}`, headers, true, opts.signal, undefined);
    },
    getMcpAuthorization(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<McpAuthorization>(options, 'GET', `/v1/mcp-authorizations/${encodeURIComponent(opts.authorizationId)}`, headers, true, opts.signal, undefined);
    },
    decideMcpAuthorization(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<McpAuthorizationRedirect>(options, 'POST', `/v1/mcp-authorizations/${encodeURIComponent(opts.authorizationId)}/decide`, headers, true, opts.signal, opts.body);
    },
    listApprovals(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<ApprovalList>(options, 'GET', `/v1/approvals`, headers, true, opts.signal, undefined);
    },
    requestApproval(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Approval>(options, 'POST', `/v1/approvals`, headers, true, opts.signal, opts.body);
    },
    getApproval(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<ApprovalPreview>(options, 'GET', `/v1/approvals/${encodeURIComponent(opts.approvalId)}`, headers, true, opts.signal, undefined);
    },
    decideApproval(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Approval>(options, 'POST', `/v1/approvals/${encodeURIComponent(opts.approvalId)}/decide`, headers, true, opts.signal, opts.body);
    },
    listWebhooks(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<WebhookList>(options, 'GET', `/v1/webhooks`, headers, true, opts.signal, undefined);
    },
    createWebhook(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<WebhookWithSecret>(options, 'POST', `/v1/webhooks`, headers, true, opts.signal, opts.body);
    },
    deleteWebhook(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Webhook>(options, 'DELETE', `/v1/webhooks/${encodeURIComponent(opts.webhookId)}`, headers, true, opts.signal, undefined);
    },
    rotateWebhookSecret(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<WebhookWithSecret>(options, 'POST', `/v1/webhooks/${encodeURIComponent(opts.webhookId)}/rotate-secret`, headers, true, opts.signal, undefined);
    },
    listWebhookDeliveries(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<WebhookDeliveryList>(options, 'GET', `/v1/webhooks/${encodeURIComponent(opts.webhookId)}/deliveries`, headers, true, opts.signal, undefined);
    },
    replayWebhookDelivery(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<WebhookDelivery>(options, 'POST', `/v1/webhooks/${encodeURIComponent(opts.webhookId)}/deliveries/${encodeURIComponent(opts.deliveryId)}/replay`, headers, true, opts.signal, undefined);
    },
    listModels(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<ModelList>(options, 'GET', `/v1/models`, headers, true, opts.signal, undefined);
    },
    getTelemetryConsent(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<TelemetryConsent>(options, 'GET', `/v1/telemetry/consent`, headers, true, opts.signal, undefined);
    },
    setTelemetryConsent(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<TelemetryConsent>(options, 'PUT', `/v1/telemetry/consent`, headers, true, opts.signal, opts.body);
    },
    recordTelemetryEvent(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<TelemetryAccepted>(options, 'POST', `/v1/telemetry/events`, headers, true, opts.signal, opts.body);
    },
    getOperatorMetrics(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      return callBinary(options, 'GET', `/v1/operator/metrics`, headers, true, opts.signal);
    },
    listAiKillSwitches(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      return call<AiKillSwitchList>(options, 'GET', `/v1/operator/ai/kill-switches`, headers, true, opts.signal, undefined);
    },
    changeAiKillSwitch(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      return call<AiKillSwitchList>(options, 'POST', `/v1/operator/ai/kill-switches`, headers, true, opts.signal, opts.body);
    },
    getCredits(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<CreditBalance>(options, 'GET', `/v1/credits`, headers, true, opts.signal, undefined);
    },
    createAiRequest(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AiResult>(options, 'POST', `/v1/ai/requests`, headers, true, opts.signal, opts.body);
    },
    aiSearch(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AiSearchResult>(options, 'POST', `/v1/ai/search`, headers, true, opts.signal, opts.body);
    },
    getAiConsent(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AiConsent>(options, 'GET', `/v1/ai/consent`, headers, true, opts.signal, undefined);
    },
    setAiConsent(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AiConsent>(options, 'PUT', `/v1/ai/consent`, headers, true, opts.signal, opts.body);
    },
    exportAccountData(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AccountExport>(options, 'POST', `/v1/privacy/export`, headers, true, opts.signal, undefined);
    },
    listByokKeys(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<ByokKeyList>(options, 'GET', `/v1/ai/byok-keys`, headers, true, opts.signal, undefined);
    },
    putByokKey(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<ByokKey>(options, 'PUT', `/v1/ai/byok-keys/${encodeURIComponent(opts.provider)}`, headers, true, opts.signal, opts.body);
    },
    revokeByokKey(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<ByokKeyRevoked>(options, 'DELETE', `/v1/ai/byok-keys/${encodeURIComponent(opts.provider)}`, headers, true, opts.signal, undefined);
    },
    listReminders(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<ReminderList>(options, 'GET', `/v1/reminders`, headers, true, opts.signal, undefined);
    },
    createReminder(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Reminder>(options, 'POST', `/v1/reminders`, headers, true, opts.signal, opts.body);
    },
    cancelReminder(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Reminder>(options, 'POST', `/v1/reminders/${encodeURIComponent(opts.reminderId)}/cancel`, headers, true, opts.signal, undefined);
    },
    getWorkingHours(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<WorkingHours>(options, 'GET', `/v1/me/working-hours`, headers, true, opts.signal, undefined);
    },
    setWorkingHours(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<WorkingHours>(options, 'PUT', `/v1/me/working-hours`, headers, true, opts.signal, opts.body);
    },
    listScheduledSends(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<ScheduledSendList>(options, 'GET', `/v1/sends/scheduled`, headers, true, opts.signal, undefined);
    },
    listMemberships(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<MembershipList>(options, 'GET', `/v1/memberships`, headers, true, opts.signal, undefined);
    },
    inviteMember(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Membership>(options, 'POST', `/v1/memberships`, headers, true, opts.signal, opts.body);
    },
    changeMembershipRole(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Membership>(options, 'PATCH', `/v1/memberships/${encodeURIComponent(opts.membershipId)}`, headers, true, opts.signal, opts.body);
    },
    removeMembership(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Membership>(options, 'DELETE', `/v1/memberships/${encodeURIComponent(opts.membershipId)}`, headers, true, opts.signal, undefined);
    },
    acceptMembership(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<OrganizationMembership>(options, 'POST', `/v1/memberships/${encodeURIComponent(opts.membershipId)}/accept`, headers, true, opts.signal, undefined);
    },
    listMyInvitations(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<InvitationList>(options, 'GET', `/v1/me/invitations`, headers, true, opts.signal, undefined);
    },
    listAuditEvents(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<AuditEventList>(options, 'GET', `/v1/audit` + query([['page_token', opts.pageToken], ['limit', opts.limit]]), headers, true, opts.signal, undefined);
    },
    listFolders(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<FolderList>(options, 'GET', `/v1/accounts/${encodeURIComponent(opts.accountId)}/folders`, headers, true, opts.signal, undefined);
    },
    listMessages(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<MessageList>(options, 'GET', `/v1/messages` + query([['account_id', opts.accountId], ['folder_id', opts.folderId], ['page_token', opts.pageToken], ['limit', opts.limit]]), headers, true, opts.signal, undefined);
    },
    getThread(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<ThreadPage>(options, 'GET', `/v1/threads/${encodeURIComponent(opts.threadId)}` + query([['page_token', opts.pageToken], ['limit', opts.limit]]), headers, true, opts.signal, undefined);
    },
    listEvents(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<EventPage>(options, 'GET', `/v1/events` + query([['cursor', opts.cursor], ['limit', opts.limit]]), headers, true, opts.signal, undefined);
    },
    listOrganizations(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<OrganizationList>(options, 'GET', `/v1/organizations`, headers, true, opts.signal, undefined);
    },
    createOrganization(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<OrganizationMembership>(options, 'POST', `/v1/organizations`, headers, true, opts.signal, opts.body);
    },
    listTeams(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<TeamList>(options, 'GET', `/v1/teams`, headers, true, opts.signal, undefined);
    },
    createTeam(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Team>(options, 'POST', `/v1/teams`, headers, true, opts.signal, opts.body);
    },
    putTeamMember(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Team>(options, 'PUT', `/v1/teams/${encodeURIComponent(opts.teamId)}/members/${encodeURIComponent(opts.membershipId)}`, headers, true, opts.signal, opts.body);
    },
    removeTeamMember(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Team>(options, 'DELETE', `/v1/teams/${encodeURIComponent(opts.teamId)}/members/${encodeURIComponent(opts.membershipId)}`, headers, true, opts.signal, undefined);
    },
    listMailboxGrants(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<MailboxGrantList>(options, 'GET', `/v1/mailbox-grants` + query([['account_id', opts.accountId]]), headers, true, opts.signal, undefined);
    },
    createMailboxGrant(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<MailboxGrant>(options, 'POST', `/v1/mailbox-grants`, headers, true, opts.signal, opts.body);
    },
    revokeMailboxGrant(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<MailboxGrant>(options, 'DELETE', `/v1/mailbox-grants/${encodeURIComponent(opts.grantId)}`, headers, true, opts.signal, undefined);
    },
    listPolicies(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<PolicyList>(options, 'GET', `/v1/policies`, headers, true, opts.signal, undefined);
    },
    putPolicy(opts) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      headers[HEADERS.idempotencyKey] = opts.idempotencyKey;
      if (opts.organizationId !== undefined) headers[HEADERS.organizationId] = opts.organizationId;
      return call<Policy>(options, 'PUT', `/v1/policies`, headers, true, opts.signal, opts.body);
    },
  };
}
