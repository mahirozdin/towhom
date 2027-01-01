# REST API

> Last updated: 2026-12-30 — P25.04, P25.03, P24.02, P23.09, P23.04, P22.33, P20.26, P21.15, P21.14, P21.13, P20.19, P20.17, P21.12, P21.11, P21.03, P21.07, P21.06
> Source: blueprint §13.1–13.2 · Owner of: agent-access decisions, REST API conventions (headers, status mapping, errors) and the `/v1` endpoint map

Related: [MCP server](mcp.md) · [webhooks](webhooks.md) · [automation and send safety](../architecture/automation.md) · [AI Gateway](../architecture/ai-gateway.md) · [ADR-0011 API contracts, scopes, approvals](../adr/0011-api-contracts-scopes-approvals.md)

**Source of truth.** [`contracts/openapi.yaml`](../../contracts/openapi.yaml) — not this document — is the machine source of truth for every path, type and schema; TypeScript and Rust clients are generated from it and never hand-edited (**I-16**): `npm run contracts:gen` writes `apps/client/src/generated/api.ts` and `backend/crates/server-api/src/generated.rs`, `npm run contracts:check` lints the contract against the conventions below and fails on drift ([commands](../development/commands.md)). This document explains the conventions and the endpoint map. The contract holds so far `GET /v1/capabilities`, `GET /health`, the error shape, the headers and the status map (P4.06) and `GET /v1/me`, `GET /v1/accounts/{account_id}/snapshot`, `GET /v1/accounts/{account_id}/changes`, `POST /v1/actions` and `GET /v1/operations/{operation_id}` (P5.13) and `POST /v1/accounts` and `DELETE /v1/accounts/{account_id}` (P8.04, [connect and disconnect](#connect-and-disconnect)); every other endpoint below is an implementation contract draft, added to the contract first by the task that builds it.

## Decisions — [DECISION]

- REST API, MCP server and webhooks are available on every plan, free, with plan-based rate limits. (Plan limits: [commercial model](../product/commercial-model.md); exact rate limits are **[TBD]** — *Open item*, see [open items](../reference/open-items.md).)
- **Agents reach user mail only through ToWhom's own MCP/REST.** No Google Workspace MCP or other provider-side agent interface is integrated or proxied. (Owner decision D-13, see [decisions](../reference/decisions.md); **I-11**, **I-04**.)
- MCP, REST and the first-party UI share one application service layer, one authorization implementation and one quota system so nothing can bypass policy (**I-11**).

<sub>Blueprint §13.1</sub>

## API conventions — [DESIGN]

- `/v1` stable namespace; additive backward-compatible changes.
- OpenAPI as the contract with generated TypeScript and Rust clients (**I-16**).
- UUID operation/event IDs; RFC 3339 UTC; opaque cursors; typed JSON errors.
- Streaming for bodies and attachments.
- Bearer tokens are audience-bound product tokens; provider credentials are never exposed to any client (**I-10**).
- Limits per organization, user, agent and mailbox.
- No raw SQL endpoint and no generic HTTP proxy.
- Responses never reveal the existence of ungranted accounts. (Tenancy isolation: **I-09**; cross-tenant negative tests for every endpoint.)

### Headers

| Header | Use |
|---|---|
| `X-Request-Id` | Request correlation |
| `Idempotency-Key` | On mutations |
| Conditional revision / ETag | Conditional requests on revisioned resources. `If-Match: "7"` (the `revision` of the answer) is needed to save a folder filter: `400` without it, `409` when it is stale (P25.03) |
| `X-Attachment-Name`, `X-Attachment-Type` | Name and type of an uploaded draft file |

A listed origin (`TOWHOM_CORS_ORIGINS`, the desktop and iOS apps too) may send every request header the contract names;
`custom_server.rs` reads them from `openapi.yaml` (P23.09).

### Status mapping

| Status | Code / meaning |
|---|---|
| `429` | `Retry-After` |
| `409` | `conflict` |
| `410` | `cursor_expired` |
| `422` | `invalid_policy` |
| `403` | `scope_required` |
| `503` | `provider_unavailable` |
| `413` | `too_large` (stream size limit, P8.15; a draft over our limit or refused by the provider for its size, P21.06) |
| `409` | `waiting_for_sync` (scheduled send of a draft not at the provider yet, P8.16) |
| `403` | `ai_unavailable`, `consent_required` (AI requests, P13.05) |
| `402` | `insufficient_credits` (AI requests, P13.05) |
| `409` | `needs_permission` (AI fallback to another provider or model, P13.05) |

Contract choices (P4.06, [`contracts/openapi.yaml`](../../contracts/openapi.yaml)): the 429 code is `rate_limited`; the remaining codes are `400 bad_request`, `401 unauthorized`, `404 not_found` and `500 internal`; P8.04 adds `401 step_up_required` (a high-risk operation needs a recent authentication; the session stays valid, so a client re-authenticates instead of signing out); P20.02 adds `401 session_revoked` (token endpoint only: the user ended this session, see [product sign-in](#product-sign-in)); P8.15 adds `413 too_large` (a message or attachment over the stream size limit); P8.16 adds `409 waiting_for_sync`. A stale `If-Match` revision and a reused `Idempotency-Key` with a different payload are both `409 conflict`. An ungranted or foreign account answers `404 not_found`, never `403`, so its existence is not revealed. Every operation names its scope in `x-scope`; `GET /v1/capabilities` and `GET /health` are `public` (no token) because the handshake runs before sign-in. Clients treat an unknown future code by its status.

<sub>Blueprint §13.2</sub>

## Endpoint map

| Method + path | Purpose | Example scope |
|---|---|---|
| GET /v1/capabilities | Instance identity, features, versions, push support (`push.web_push`, `push.mobile`, and the instance's `push.vapid_public_key` when it sends Web Push, P16.05). `features` (P21.11, [ADR-0030](../adr/0030-start-view-without-decision-model.md)): `classification` = a selected decision model with its calibration record, `ai` = a registered model provider can serve requests; both follow the wired configuration, not momentary health. Today no instance has either, so the list is empty; clients read a missing flag as "not offered" | public/minimal |
| GET /v1/me, GET /v1/entitlements | Profile, organizations, plan, credits (`GET /v1/entitlements`, P15.01: the request organization's plan from its live entitlement record and the config-driven plan matrix, default plan without one; no request input grants; `provisional` while the values are proposals; `classification` always true; any active member) | profile:read |
| GET/POST /v1/memberships, PATCH/DELETE /v1/memberships/{id}, POST …/accept, GET /v1/me/invitations | Members, invitations by product user ID, role change, removal (P14.01, KR40, [memberships](#memberships-and-invitations)) | org:read / org:manage / profile:read / profile:write |
| GET/POST /v1/organizations, GET/POST /v1/teams, PUT/DELETE /v1/teams/{id}/members/{membership_id} | The caller's organizations, creating company organizations, teams and their members (API only in MVP; P14.25, [organizations](#organizations-teams-grants-policies)) | org:read / org:manage |
| GET/POST /v1/mailbox-grants, DELETE /v1/mailbox-grants/{id} | Shared/delegated mailbox access (P14.25) | org:manage |
| GET/PUT /v1/policies | Organization, team and user policies (P14.25) | policy:read / policy:manage |
| POST /v1/accounts/discovery | "Other" autodiscovery: proposed preset or servers for an address (P12.12) | accounts:write |
| GET/POST /v1/accounts | List / connect mailbox (preset, credentials or OAuth start); `GET` (P8 review r1): the request organization's accounts the caller holds a live grant on (directly or through a team; an agent only its grant's accounts), ordered by ID, summaries only — an ungranted account is never listed; the client seeds its local store from it | accounts:read/write |
| DELETE /v1/accounts/{id} | Disconnect and revoke | accounts:manage + step-up |
| PUT /v1/accounts/{id}/credential | Replace the refused password of an `auth_required` account (P20.13, [connect and disconnect](#connect-and-disconnect)) | accounts:manage + step-up |
| GET/POST /v1/accounts/{id}/sender-addresses, DELETE …/{alias_id}, POST …/{alias_id}/verify | From addresses: own address, JMAP identities, declared IMAP/SMTP aliases; declare, remove, verify once (P12.21, [sender addresses](#sender-addresses-from-aliases)) | mail:draft / accounts:manage |
| PUT /v1/accounts/{id}/sender-name | The name recipients see for mail from this account; empty removes it (P21.07, [sender addresses](#sender-addresses-from-aliases)) | accounts:manage |
| POST /v1/accounts/{id}/oauth/authorize, GET /v1/accounts/oauth/callback | Mailbox OAuth connect/reconnect; provider redirect | accounts:write / public |
| GET /v1/accounts/{id}/folders | Provider folders with their system-box `role` (P14.18, [mail and events](#mail-and-events)) | mail:metadata |
| GET /v1/messages, GET /v1/messages/{id} | Scoped list, metadata only (P14.18); one message's representations metadata/clean/relevant/raw via `POST /v1/context` | mail:metadata / body / raw |
| GET /v1/messages/{id}/attachments/{aid} | Stream attachment | mail:attachments |
| GET /v1/accounts/{id}/messages/{mid}/stream-grant, …/body, …/source, …/attachments/{part} | Short-lived stream grant; body, source (P21.12) and attachment streams (P8.15) | mail:body / mail:attachments |
| GET /v1/accounts/{id}/messages/{mid}/attachments | Attachment part descriptors of one message (P14.20, [streams](#body-and-attachment-streams)) | mail:attachments |
| POST /v1/accounts/{id}/envelopes | Envelopes (headers, snippet, attachment descriptors) of up to 50 messages, read transiently (P16.22, [streams](#body-and-attachment-streams), [ADR-0028](../adr/0028-message-envelopes-transient-fetch.md)) | mail:body |
| GET /v1/accounts/{id}/messages/{mid}/remote-images/{n} | Image proxy by placeholder index (P8.20) | mail:body |
| POST /v1/accounts/{id}/messages/{mid}/unsubscribe | RFC 8058 one-click unsubscribe, backend-checked (P8.20) | mail:modify |
| GET /v1/threads/{id} | Conversation, paged, metadata only (P14.18) | mail:metadata |
| POST /v1/search | Scoped provider-side search (P8.21) | mail:search |
| POST /v1/context | Token-budgeted representation (P13.01); an agent also needs the representation's scope (P14.14: `metadata` → `mail:metadata`, `clean_text`/`relevant_text` → `mail:body`, `raw` → `mail:raw`) | mail:context + representation scope |
| GET /v1/accounts/{id}/snapshot, /changes | Initial/resync metadata, delta after cursor | sync:read |
| GET/PUT/PATCH /v1/accounts/{id}/backfill | History backfill progress; plan (offline scope); pause/resume/cancel (P8.23) | sync:read / accounts:write |
| POST /v1/actions | Idempotent read/star/archive/move/trash; an agent's move/trash also needs `mail:delete` + per-action approval, so it is `403` (no action approvals yet, P14.15, **I-08**) | mail:modify |
| POST /v1/drafts, GET/PATCH /v1/drafts/{id} | Provider draft create/read/edit (P8.16) | mail:draft |
| DELETE /v1/drafts/{id} | The provider copy moves to Trash (P21.05); first-party only, an agent is `403` (**I-08**) | mail:draft |
| POST /v1/drafts/{id}/send | Submit or schedule (P8.16) | mail:send + policy + approval |
| POST /v1/operations/{id}/cancel | Cancel a send before submission (P8.16) | mail:send |
| GET /v1/operations/{id} | Async status and reconciliation | operation:read |
| GET /v1/sends/scheduled | The caller's scheduled sends: state, reason, `can_cancel` (P12.04) | operation:read |
| GET/POST /v1/reminders, POST /v1/reminders/{id}/cancel | Snoozes and follow-ups (P12.04) | sync:read / mail:modify |
| GET/PUT /v1/me/working-hours | The caller's working hours (P12.04) | profile:read / profile:write |
| GET /v1/sessions · DELETE /v1/sessions/{session_id} | The caller's signed-in devices; revoke one, `current` = this device (P12.07) | profile:read / profile:write |
| PUT/DELETE /v1/devices/{device_id}/push | Store or remove the push subscription of one of the caller's devices (P10.13) | profile:write |
| GET/PUT /v1/me/notification-previews | The caller's choice for sender and subject in notifications (P10.13) | profile:read / profile:write |
| GET/POST /v1/smart-boxes, GET/PATCH/DELETE /v1/smart-boxes/{id}, GET /v1/smart-boxes/{id}/preview | Definition ([box schema](../../contracts/box-schema/box-definition.v1.schema.json), `422` on an invalid definition), draft → confirm, version, preview with coverage and clarification (P10.04) | boxes:read/write |
| POST /v1/classifications/{message_id}/override | Manual correction, VIP, Screener decision (P10.01), task correction (P10.07) | boxes:write |
| GET/POST /v1/approvals, POST /v1/approvals/{id}/decide | Approval queue | approvals:read / decide (first-party only) |
| GET/POST /v1/automations, GET/PATCH /v1/automations/{id}, POST …/kill, GET …/dry-run | Draft-only explicit policies: strict definition ([policy schema](../../contracts/policy-schema/automation-policy.v1.schema.json)), send modes `422`, revision, expiry, pause, kill switch, dry run (P14.10, [automation policies](#automation-policies)) | automation:read/write (first-party only) |
| POST /v1/ai/requests | Summary, draft, rewrite, translate (P13.05); an agent naming `message_ids` also needs `mail:body` (P14.14) | ai:invoke + mail:body |
| POST /v1/ai/search | AI search over lexical candidates with transient rerank, `searched_scope` + `coverage` (P13.07); an agent also needs `mail:body` (P14.14) | ai:invoke + mail:body |
| GET, PUT /v1/ai/consent | The caller's own AI processing consent (P13.06; read: `ai:read`, record: `ai:invoke`) | ai:read / ai:invoke |
| GET /v1/models, GET /v1/credits | Registry (`GET /v1/models`, P13.02: every model of the dynamic registry with capabilities, credit price for managed models, availability and the registry `revision`; empty without AI configured; P13.03: only the models the organization AI policy allows, empty with AI off) and ledger (`GET /v1/credits`, P15.02: the organization's `available` and `reserved` credit units; every member; stale holds released first; zero without credits) | ai:read |
| GET/PUT /v1/telemetry/consent, POST /v1/telemetry/events | The caller's product telemetry choice (default off, audited; idempotent per key, a retry never reverses a newer choice, same key + other choice `409`) and one opt-in event through the closed allowlist (`domain::telemetry::accept`; only counted; `404` where the deployment collects none; agents `403`) (P17.15) | profile:read / profile:write |
| GET /v1/operator/metrics, GET/POST /v1/operator/ai/kill-switches | Operator only (bearer `TOWHOM_OPERATOR_TOKEN_FILE`, never a member or agent token; `404` when unconfigured): OpenMetrics scrape; list, kill or reset AI cost switches (P17.15, [observability](../operations/observability.md#wiring)) | operator |
| GET/POST/DELETE /v1/agent-grants | Issue/revoke scoped, audience-bound agent access (P14.02, [agent grants and scopes](#agent-grants-and-scopes)) | grants:manage |
| GET /v1/mcp-authorizations/{id}, POST …/decide | MCP client consent: the pending OAuth request; approve (issues an `mcp` agent grant like `POST /v1/agent-grants` + a one-time code) or deny, answered with the client redirect (P14.12, [MCP OAuth](mcp.md#transport-authorization-and-consent)) | grants:manage (first-party only) |
| GET/POST/DELETE /v1/webhooks, POST /v1/webhooks/{id}/rotate-secret, GET …/deliveries, POST …/deliveries/{id}/replay | Endpoint lifecycle with validation challenge, secret rotation, delivery log and replay (P14.05, [webhooks](webhooks.md#implementation-p1405-p1413); agents also need `events:read`) | webhooks:manage |
| GET /v1/events | Cursor-based replay of safe metadata events (P14.18, [mail and events](#mail-and-events)) | events:read |
| GET /v1/audit | Audit trail (own events; organization-wide for owners and admins), newest first, opaque page token (P14.01) | audit:read |
| WS /v1/live | Invalidation with reconnect cursor | sync:read |
| GET /v1/ai/byok-keys, PUT/DELETE /v1/ai/byok-keys/{provider} | The caller's own model keys: metadata list, store with consent, revoke (P12.11) | ai:read / profile:write |
| GET/POST /v1/user-folders, PATCH/DELETE /v1/user-folders/{folder_id}, PUT /v1/user-folders/{folder_id}/filter | The caller's own folders and filters ([ADR-0037](../adr/0037-user-folders-and-filters.md)), first party only (P25.03) | folders:read/write (no agent grant can hold them) |
| GET/POST /v1/folder-operations, POST /v1/folder-operations/{operation_id}/undo | One gesture on these folders, whole or refused; what was done to a folder; its undo, whatever came later; first party only (P25.04) | folders:read/write |
| POST /v1/privacy/export, DELETE /v1/me | Export of what ToWhom stores about the caller; account deletion request (P12.11) | privacy:manage (+ step-up for deletion) |

Where each area is specified:

- Tenancy, organizations, teams, memberships, mailbox grants, policies, audit: [data model](../architecture/data-model.md) and [ADR-0010](../adr/0010-tenancy-roles-policy-audit.md). Enterprise tenancy is API-only in MVP (no UI).
- Accounts, presets, credentials/OAuth start, folders: [providers](../architecture/providers.md); credentials go to the vault (**I-10**, [threat model](../security/threat-model.md)).

### Connect and disconnect

Implemented in P8.04 (`service::accounts`, contract operations `connectAccount` / `disconnectAccount`):

- **Connect** (`POST /v1/accounts`, any member of the organization; the caller gets a `manage` grant on what they connect). The preset table decides the protocol and the MVP auth method ([provider presets](../architecture/providers.md#provider-presets)); a JMAP preset that signs in with an API token (Fastmail) connects over IMAP with an app password until API tokens are accepted. `password` / `app_password` carry the credential, which goes only to the vault and is never echoed; the account is `pending` once the vault holds it (`auth_required` before, so no worker claims an account without its credential, P20.13). `oauth2` takes no credential: the account starts `auth_required` and `next = oauth_authorization` (see Mailbox OAuth below). The same address and protocol connect once per organization (`409`). **Servers (P8.25):** a per-server preset (`stalwart`, `thundermail`, `other`) takes `servers` (`imap` + `smtp` for IMAP, `jmap` with `session_url` or `host`/`port` for JMAP; TLS modes `implicit_tls` / `starttls`, never SMTP port 25, an `https` session URL), required for `other`; a fixed-endpoint preset or servers that do not fit the protocol are `400`. They are stored field-encrypted with the account for the worker and never returned; Stalwart / Thundermail without servers use the address domain's JMAP well-known URL. The idempotency key is per membership; the compared payload excludes the credential and includes the servers. A failed vault write removes the account again (audited `mailbox.connect` / `failed`).
- **Autodiscovery for "Other"** (P12.12, `service::discovery`, operation `discoverAccountSettings`): `POST /v1/accounts/discovery` `{email}` (any member, like connect; quota-charged; the Idempotency-Key is only checked for presence) runs `provider_presets::discover` on the backend — the client never looks anything up (**I-03**) — and answers `{result: preset | jmap | imap, provider_preset, source: known_domain | mx_record | srv | well_known | guess, confirm, servers}`; `servers` has the `AccountServers` shape of connect, so the client sends it back as `servers` with preset `other`. `confirm` = a host outside the address domain or a guess: the user confirms before the password is sent. Nothing is stored, audited or connected and no credential leaves; an address without a DNS domain is `400`, no discovery configured or not finished within 20 s is `503`. Production (`towhom-api --real-providers`): SRV/MX through the system DNS configuration (`hickory-resolver`, 5 s per query), the JMAP well-known probe as one unauthenticated `GET` through the SSRF guard with the provider egress policy, no redirect followed (`2xx`, `401` or a redirect = present). Tests: `server-api/tests/account_discovery.rs`, `service/tests/remote_fetch.rs` (probe).
- **Disconnect** (`DELETE /v1/accounts/{id}`): a live `manage` grant (read-only `403`, anyone else `404`), then step-up — the session's last identity-provider authentication at most 5 min old; a provider that names no `auth_time` never confirms one, P20.15 (`step_up_required` otherwise). Both the `403` and the missing step-up are audited `denied`, after the quota charge; a `404` is not recorded (P20.19). The cascade: vault credential deleted first, then in one tenant transaction agent grants and webhook endpoints lose the account (revoked / disabled when it was their only one) and the account row is deleted, which removes every account-scoped row ([data model](../architecture/data-model.md#mailbox-and-message-metadata)); audited `mailbox.disconnect`. The response carries counts only (`jobs_cancelled`: live jobs, scheduled actions and sends still in `scheduled`, P8.19). A repeat is `404`.
- **Renew a refused password** (`PUT /v1/accounts/{id}/credential` `{auth_method, secret}`, P20.13, [ADR-0033](../adr/0033-mailbox-credential-renewal.md), operation `renewAccountCredential`): the same gate as disconnect (`manage` grant, step-up, audited `mailbox.credential` as `denied` / `failed` / `succeeded`: every refusal and failure on an account the caller can see, never a replay or a `404`, P20.19; no agent grant can hold the scope). Only an account in `auth_required`, else `409`; an account whose preset signs in with OAuth is `409` and uses `authorize`; a method the preset does not offer is `400`. The vault row is replaced first, then `auth_required` → `pending`, the change and webhook event, the key record and the audit event commit together: a failing vault changes nothing. Account ID, mail, corrections, grants and scheduled sends stay. The answer `{account_id, connection_state: pending}` says that the password is stored, not that the provider took it. The key record excludes the secret: a repeat replays the first answer and stores nothing, so a corrected password needs a new key. Tests: `service/tests/accounts.rs`, `server-api/tests/account_credential.rs`.
- **Mailbox OAuth** (P8.13, `service::mailbox_oauth`, operations `authorizeAccountOAuth` / `accountOAuthCallback`): `POST /v1/accounts/{id}/oauth/authorize` (`manage` grant: read-only `403`, anyone else `404`; OAuth preset, else `400`; `redirect_uri` one of the registered client redirect URIs, else `400`) answers `{authorization_url, purpose, expires_in}` for the system browser. No OAuth credential → `connect` (`prompt=select_account`); `refresh_status = revoked`, or any credential of an account in `auth_required` (the mail server refuses it, P20.13) → `reconnect` (`login_hint`, same mailbox); another usable credential → `409`; provider not configured → `503`. The pending authorization (PKCE S256, `state`, `nonce`) lives 10 min in the API process, single use (sticky routing with several replicas, as for sign-in). The provider's `GET /v1/accounts/oauth/callback` consumes it (unknown/used/expired `state` → typed `400`), redeems the code over HTTPS with client authentication, verifies the ID token against the JWKS, requires the signed-in mailbox to be the account's address, re-checks the `manage` grant, seals the token set into the vault and moves the account `auth_required`/`degraded` → `pending`. Answer: `302` to the client's redirect URI with `account_id`, the client's `state` and `result=authorized` or `error=<code>` (`oauth_access_denied`, `oauth_admin_consent_required`, `oauth_reconnect_required`, `oauth_mailbox_mismatch`, `oauth_transient`, `server_error`, …). Every outcome is audited `mailbox.oauth` (`succeeded` / `failed`). The composition root wires it once the Microsoft registration exists (M05).

### Backfill plan

Implemented in P8.23 (`service::backfill` over `provider_sync::backfill_job`; operations `getBackfill`, `setBackfillPlan`, `controlBackfill`):

- **`GET /v1/accounts/{id}/backfill`** (any live grant): the running or paused backfill, else the newest — `status` (`none`, `running`, `paused`, `cancelled`, `done`, `failed`), the plan's dates, the active `stage` (`recent`, `flagged`, `history`, `full`) with `stage_done` / `stage_total` (synced live messages of the stage), `stages_done` / `stages_total`, `fetched`, `skipped`. Counters and dates only (**I-06**).
- **`PUT …/backfill`** (`manage` grant: read-only `403`, anyone else `404`): `{recent_since, history_since?, full_archive}` in RFC 3339; `history_since` not before `recent_since` → `400`. The same choice as the live backfill keeps it (paused stays paused); another cancels it and enqueues the new plan from the start in the backfill lane ([sync](../architecture/sync.md#sync-worker-wiring-p814)).
- **`PATCH …/backfill`** (`manage` grant): `{status: running | paused | cancelled}`, a desired state; a repeat changes nothing, cancelling a cancelled backfill answers it again; no backfill, or a finished one asked to run or pause → `409 conflict`.
- The Idempotency-Key is required (contract rule for mutations) but not stored: both changes are idempotent by their desired state.

### Body and attachment streams

Implemented in P8.15 (`service::streams` over `provider_sync::stream`; operations `getStreamGrant`, `getMessageBody`, `getMessageSource`, `getAttachment`; permission `MailboxRead` plus a live grant on the account, any scope):

- **`GET /v1/accounts/{id}/messages/{mid}/stream-grant?target=body|raw|attachment[&part_id=2.1]`** — a live message of the account (deleted, unknown, foreign or ungranted → `404`; malformed target or part → `400`) gets an opaque HMAC grant bound to organization, account, caller, message and target, 60 s (max 300 s). Answer `{grant, url, expires_at}`; `url` is the stream path with `?grant=`. Nothing is fetched or stored.
- **`GET …/body?grant=`** — JSON `MessageBodyContent` (`kind` html/text, `content`, `simplified`, `remote_images`, `inline` descriptors of `cid:` parts, each streamed by its own grant; `headers`, P21.12: the top-level header fields in order, unfolded and undecoded, at most 200 of at most 8 KiB each and 64 KiB in all [PROPOSED], with `headers_truncated` when something was cut; both absent from an older server; `authentication_results`, P21.14: the topmost `Authentication-Results` value, only when its authserv-id is in `TOWHOM_TRUSTED_AUTHSERV_IDS`, else absent; one in `headers` proves nothing). **`GET …/attachments/{part}?grant=`** — `application/octet-stream` contract response with the bytes and the `AttachmentStream` headers (served type, `Content-Disposition: attachment` with the sanitized RFC 5987 name, `nosniff`, `no-store`, `default-src 'none'; sandbox`, `no-referrer`, `same-origin`). Both still need the bearer token and re-check membership and the account grant (a revoked grant closes an issued stream grant); the grant must match the caller and the exact path target, else `404` like an unknown message (another user's, tenant's, message's, part's, expired, altered or missing grant).
- **`GET …/source?grant=`** (P21.12, `getMessageSource`, `Service::stream_source`) — the raw message byte for byte, only with a grant of its own (`target=raw`; a body or attachment grant answers `404`, and the other way round), always as an `application/octet-stream` download named `message.eml` under the same headers and size limit as an attachment. It holds the body text and every attachment, so agents need `mail:raw`, `mail:body` and `mail:attachments`, for the `raw` grant and for the stream (`scopes::SOURCE_SCOPES`; else `403 scope_required`). Nothing is stored or logged (**I-06**).
- **`GET /v1/accounts/{id}/messages/{mid}/attachments`** (P14.20, `listAttachments`, `Service::list_attachments`) — the same steps without a stream grant (it answers descriptors only): every attachment part of a live message (inline ones included, nested `message/rfc822` containers left out) as `AttachmentList` of `AttachmentPart` (`part_id`, sanitized `filename`, declared `content_type`, decoded `size`, `inline`); the message is fetched transiently, nothing stored (**I-06**); foreign, ungranted or unknown → `404`, over the stream limit `413`. The bytes stream through a grant as below. MCP `mail.attachments.get` lists through it.
- **`POST /v1/accounts/{id}/envelopes`** (P16.22, `getMessageEnvelopes`, `Service::message_envelopes`, [ADR-0028](../adr/0028-message-envelopes-transient-fetch.md)) — `EnvelopeRequest.message_ids` (1–50 distinct IDs, else `400`; Idempotency-Key required, presence only) and optional `parts` (P20.08, [ADR-0032](../adr/0032-envelopes-two-steps-and-user-work-first.md): `headers` = addresses, subject and date of all messages from one bulk read per folder, never `snippet` or `attachments`; `preview` = the full envelope, the same as without the field; another value `400`) → `EnvelopeList`: per live message of the granted account a `MessageEnvelope` (decoded `subject`, `sent_at` from `Date`, `from` / `sender` / `to` / `cc` / `bcc` / `reply_to` as name + address, a ≤ 200-character `snippet` of the author's own text, `attachments` as `AttachmentPart`), fetched transiently (whole up to 4 MiB stored size, else the header block: no `snippet`, no `attachments`); unknown, deleted, foreign, provider-gone or unparseable IDs in `missing`; ungranted or foreign account `404`; a provider failure fails the request (`503`). Nothing stored (**I-06**). Agents need `mail:body`. The client's mail runtime is the caller ([sync — envelopes](../architecture/sync.md#message-envelopes-p1622)).
- **Order:** authorization → account grant → live message → grant verification → quota → stored size (`413 too_large` before any fetch) → transaction closed → transient provider fetch through the account's adapter (`service::streams::StreamSource`) → `413` for an over-limit attachment, `404` for an unknown part, `503 provider_unavailable` (retryable) for a provider failure. Bytes stay in memory for the response only (**I-06**).
- **Wiring:** the API process enables the streams with `Service::with_streams(StreamsConfig { keyring, limits, source })`; without it every stream call is `503`. `towhom-api --real-providers` wires the production `StreamSource` over the IMAP/JMAP adapters (`AdapterStreams` over `worker::routing::ConnectedAccounts`). The client's production sources are `createBodySource` / `createAttachmentSource` (`apps/client/src/sync/streams.ts`). Its `source` asks for the raw message only when the user does.
- Tests: `backend/crates/server-api/tests/streams.rs`, the stream cases of `tests/http.rs` (every denied principal and account), `apps/client/tests/streams.test.ts`.

### Context

Implemented in P13.01 (`service::context`; operation `getMessageContext`; permission `MailboxRead` plus a live grant,
any scope, on the account; an ungranted, foreign, unknown or deleted message is `404`). One message of one account per
request; the representation comes from the canonical context builder ([AI gateway — token-optimized
representations](../architecture/ai-gateway.md#token-optimized-representations)).

- **Request** (`ContextRequest`): `account_id`, `message_id`, `representation` (`metadata`, `clean_text`,
  `relevant_text`, `raw`), optional `max_tokens` (1–128000, default 8000) and `max_raw_bytes` (1–1048576, default
  65536). Out of range or unknown → `400`. The `Idempotency-Key` must be present (POST convention); building context
  changes nothing.
- **Answer** (`MessageContext`): `content` (untrusted mail data), `sources` (part and byte span per piece),
  `omissions` (`quoted_history`, `forwarded`, `signature`, `over_budget` with characters), `truncated`,
  `available_representations`, `token_estimate` (`estimated: true`), `language`, and `metadata` for the `metadata`
  representation.
- **Order:** range checks → authorization → grant → live message, the caller's classification code → quota →
  transaction closed → stored size admitted (`413 too_large` before any fetch) → raw message fetched transiently
  through the stream source (`StreamSource::open_raw`) → built in RAM. Provider failure → `503` (retryable); without
  configured streams every call is `503`. Nothing is stored, logged or cached (**I-06**).
- Tests: `backend/crates/server-api/tests/context.rs`, `backend/crates/ai-gateway/tests/context.rs`.

### AI requests

Implemented in P13.05 (`service::ai_requests`; operation `createAiRequest`; permission `MailboxRead` plus a live grant,
any scope, on the account). The lifecycle and credit rules are in [AI gateway — request lifecycle and
credits](../architecture/ai-gateway.md#request-lifecycle-and-credits).

- **Request** (`AiRequest`): `task` (`summary`, `reply_draft`, `compose`, `translate`), `account_id`, optional
  `message_ids` (at most 20, no repeats, all live under the account), `draft_text`, `instruction` (≤ 2000 characters),
  `target_language` (BCP 47), `model_id` (manual choice), `allow_provider_switch`, `max_output_tokens` (1–8192,
  default 1024), `output_schema` (JSON text in the supported subset). Malformed → `400` before anything is read.
- **Answer** (`AiResult`): a candidate `text` or `output_json`, `model_id`, `provider`, `source`, `selection`,
  `provider_switched`, `finish`, `sources`, `usage`, and `credits` (`reserved`, `charged`, `reconcile`) for managed
  models. Nothing is sent or applied (I-08), and nothing is stored (I-06).
- **Refusals:** foreign, ungranted or cross-account → `404`; no consent → `403 consent_required`; AI off, not
  configured, no eligible model or a refused manual choice → `403 ai_unavailable`; short balance →
  `402 insufficient_credits`; the same `Idempotency-Key` again → `409 conflict` (never billed twice); a fallback that
  needs permission → `409 needs_permission`; provider failure, deadline or invalid output → `503`.
- Tests: `backend/crates/server-api/tests/ai_requests.rs`, `backend/crates/ai-gateway/tests/lifecycle.rs`,
  `backend/crates/server-api/tests/no_body.rs`.
- **Consent** (P13.06, `getAiConsent` / `setAiConsent`, `Service::ai_consent` / `set_ai_consent`; permission
  `MailboxRead`, every role): `GET /v1/ai/consent` answers the member's own choice `{granted, version}` (purpose
  `ai_processing`, newest record wins, default not granted; consent text version `ai-processing/1`).
  `PUT /v1/ai/consent` with `{granted}` appends a consent record for the caller only and audits
  `ai.consent.grant` / `ai.consent.withdraw` (no content) in the same transaction. Withdrawing works with AI off and
  counts from the next request. Another tenant or a non-member → `404`; a malformed body → `400`.

### AI search

Implemented in P13.07 (`service::ai_search`; operation `aiSearch`; permission `MailboxRead` plus a live grant on the
one account). Behaviour: [AI gateway — AI search](../architecture/ai-gateway.md#ai-search).

- **Request** (`AiSearchRequest`): `account_id`, `question` (1–2000 characters), optional `query` (the client's search
  text, ≤ 256 printable characters), `local_message_ids` (≤ 20, no repeats, live under the account),
  `local_complete`, `target_language`, `model_id`, `allow_provider_switch`, `max_output_tokens`.
- **Answer** (`AiSearchResult`): `results` best first (`message_id`, `origin` local/provider/both, transient `score`;
  provider-found ones with sender, subject, time, thread), `searched_scope`, `coverage` (`complete`, `gaps`) and the
  read-only `answer` (`AiResult`; absent when nothing was found). Nothing is stored (I-06).
- **Refusals** as for AI requests (checks before anything is searched or fetched); a provider search that cannot run
  is a coverage gap, not an error. Audit `ai.search`. Tests: `backend/crates/server-api/tests/ai_search.rs`.

### Provider search

Implemented in P8.21 (`service::search`; operation `searchMail`; permission `MailboxRead` plus a live grant, any scope, on **every** named account — one ungranted, foreign or unknown account, or a folder of another account, is `404` for the whole request). It completes the client's local search for the mailboxes the device cannot answer ([sync — local full-text search](../architecture/sync.md#local-full-text-search)).

- **Request** (`SearchRequest`): `account_ids` (1–50, each once), optional `folder_id` (needs exactly one account), `text`, `from`, `to`, `subject` (≤ 256 printable characters), `after` (inclusive) / `before` (exclusive) RFC 3339, `has_attachment`, `unread`, `exclude_junk_trash` (P21.03: without messages whose folders are all of role `junk` or `trash`; no effect with `folder_id`; absent = every folder), `limit` (1–500, default 50). A term or filter is required (`400` otherwise). The `Idempotency-Key` must be present (POST convention); a search changes nothing, so a repeat searches again.
- **Answer** (`SearchResult`): `hits` newest first (`account_id`, `message_id`, `thread_id`, `received_at`, `sender` — From name, else address —, `subject`, `seen`) and `complete`: `false` when a mailbox has no server search or failed, a provider hit is not synced yet (it has no backend ID), a fetch failed or was too large, or the result was cut (`limit`, 1 000 provider hits per account, fetch budget). No account searchable and at least one failing at the provider → `503 provider_unavailable` (retryable).
- **Order:** checks → authorization → grants and folder → quota (organization, user, each account) → transaction closed → provider search per account (`service::search::SearchSource`; textual term = `text`, else `subject`, `from`, `to`; with `folder_id` the provider query is scoped to that folder, P8.30; no term → the synced messages are the candidates) → stored rows (synced, live; date, unread, folder) → newest first: header block fetched transiently and `from` / `to` (To/Cc/Bcc) / `subject` checked (case-insensitive, Turkish I folded); `has_attachment` fetches the message (≤ 25 MiB stored size) and needs a non-inline part. Terms, headers and bodies stay in memory (**I-06**); `Debug` redacts terms.
- **Wiring:** `Service::with_search(SearchConfig { source, limits })`; without it every call is `503`. `towhom-api --real-providers` wires the production `SearchSource` (`AdapterSearch` over `worker::routing::ConnectedAccounts`). The client's production source is `createServerSearchSource` (`apps/client/src/sync/search.ts`).
- Tests: `backend/crates/server-api/tests/search.rs`, the search case of `tests/http.rs`, `apps/client/tests/server-search.test.ts`.

### Drafts and send

`deleteDraft` (P21.05) answers `{draft_id}`; `409` while a send holds the draft, `404` when the draft is unknown, already deleted or gone at the provider (its reference is dropped then too), `400` (not retryable) when the provider refuses the move for good, for example without a Trash folder (P21.13; nothing changes), `503` when the provider cannot be reached or needs a new sign-in (nothing changes).

Implemented in P8.16 (`service::drafts` over `provider_sync::send`; operations `createDraft`, `getDraft`, `updateDraft`, `sendDraft`, `cancelOperation`; behaviour and grants in [sync — P8.16](../architecture/sync.md#p816-draft-and-send-endpoints)). Draft bodies may be up to about 39.9 MiB of JSON (`MAX_DRAFT_BODY`: the 1 MiB content limit at the JSON worst case of six bytes per byte, e.g. `\u0001` (P12.28), with room for recipients and the other fields at that worst case, plus 50 inline images at their largest base64 length at two bytes per character (an encoder may escape `/` as `\/`; P12.33), so a draft the service accepts is never refused by the transport; P12.27) and `POST /v1/ai/requests` bodies up to 512 KiB (`MAX_AI_REQUEST_BODY`, fits a `MAX_DRAFT_CHARS` draft at 6 JSON bytes per character; P13.11); every other body stays at 64 KiB. Without `Service::with_drafts` every call is `503`. `DraftContent.bcc` (P12.01, optional; omitted = none) holds blind recipients: checked like To and Cc and counted in the 100-recipient limit, kept in the provider draft, envelope-only at submission. `CreateDraftRequest` / `UpdateDraftRequest.original_message_id` (P12.18, optional) names the message a reply or forward answers: the backend writes `In-Reply-To` / `References` from its headers, read transiently from the provider ([sync — threading headers](../architecture/sync.md#p816-draft-and-send-endpoints)); an original the caller cannot read is `404`, a malformed ID `400`. Attachments (P12.19, `addDraftAttachment`): `POST /v1/drafts/{id}/attachments?base_revision=n` takes the file itself as an `application/octet-stream` body (read into memory up to `MAX_UPLOAD_BODY` = 25 MiB, never written anywhere), its name percent-encoded in `X-Attachment-Name` and its declared type in `X-Attachment-Type`, and saves the draft's next revision with the file as its last part (the same upload retried after a lost answer, same key and file, is answered from the revision it saved while the draft is still there, else `409`; P12.34); create/update take `attachments` (the parts the composed copy keeps: `draft` parts of the current copy, `original` parts of the forward's original; omitted on an update = keep every part) and every save answers the new copy's parts in `Draft.attachments` (absent from `getDraft`, unless its optional `save_key`, the Idempotency-Key of an update whose answer was lost, made the current revision and no send holds the draft; P21.15). Stale revision `409`, unknown part / empty file `400`, a file over 25 MiB or a composed draft over 48 MiB `413 too_large` ([sync — draft attachments](../architecture/sync.md#p816-draft-and-send-endpoints)). Rich text (P12.20, optional): `DraftContent.body_html` (the composer's HTML; `body_text` is then its plain-text alternative; both count in the 1 MiB) and `inline_parts` (`DraftInlinePart`: `content_id`, `content_type` PNG/JPEG/GIF/WebP, base64 `data` ≤ 256 KiB decoded, at most 50, distinct; needs `body_html`) make the copy `multipart/alternative`; a bad inline part is `400`; an agent's approval request with `body_html` is `400` (an approval binds the plain-text payload) ([sync — rich text drafts](../architecture/sync.md#p816-draft-and-send-endpoints)). Undo window (P20.06, optional): `sendDraft` takes `undo_window_seconds` (0–30); absent = the server's 10 s. A client that already held the send for its own undo sends 0. It is `400` outside the range, with `send_at` and on an agent's send, and it is not part of the compared payload: a replay under the same key answers the first operation.

- Snapshot, changes, actions, drafts, send, operations: [sync and message operations](../architecture/sync.md); `WS /v1/live` frames and reconnect cursor: [live channel](../architecture/sync.md#live-channel).
- Message representations and `POST /v1/context`: [AI Gateway — token-optimized representations](../architecture/ai-gateway.md).
- Smart boxes, classification overrides, VIP, Screener: [smart boxes](../product/smart-boxes.md) and [decision engine](../architecture/decision-engine.md#user-overrides). Overrides (P10.01, `service::overrides`, operation `changeClassificationOverride`): `MailboxRead` plus a live grant of any scope on the message's account (an override is the caller's own view state; unknown, foreign, deleted or ungranted message → `404`); `{kind, clear?, importance?, categories?, tasks?}` (`tasks` only with `task_correction`, P10.07 / ADR-0024: `action_required` / `reply_expected` do not apply; added to the message's earlier task correction); a sender kind for a message without a sender → `400`. Answer: the caller's `MessagePriority` (decision, reason codes, provenance, score, Screener choice, category correction).
- Smart boxes (P10.04, `service::smart_boxes`, operations `listSmartBoxes`, `createSmartBox`, `getSmartBox`, `updateSmartBox`, `deleteSmartBox`, `previewSmartBox`): `MailboxRead`; a box is the caller's own view state (another member's or tenant's box, a deleted or unknown one → `404`; a member without any live grant → `404` on list and create too). `definition` is the JSON text of a box definition (a string, so the strict reader sees duplicate keys); invalid → `422 invalid_policy` with the box error code as message (`account_not_granted`, `unknown_field`, `duplicate_key`, `version_must_be_1`, `label_unusable`, …). Create stores a `draft` and enqueues `box.rescore` per granted account (background lane); the `Idempotency-Key` is unique per member (same definition → replay, another → `409`). `PATCH {definition?, confirm?}`: a new definition must carry version + 1 (else `409`); `confirm: true` activates a draft. Detail: [smart boxes](../product/smart-boxes.md#scoring-and-api-p1004).
- User folders (P25.03, `service::user_folders`, operations `listUserFolders`, `createUserFolder`, `updateUserFolder`, `deleteUserFolder`, `saveUserFolderFilter`): `MailboxRead`, the user's own session only (an agent → `403 scope_required`; no MCP tool names a folder). Another member's or tenant's, a deleted and an unknown folder are the same `404`; a member without any live grant gets `404` everywhere.
  - A refusal carries its code as `message`: `422 invalid_policy` with `invalid_name`, `name_in_use`, `too_many_folders`, `too_many_pins`, `not_pinned` or a definition code (`too_large`, `account_not_granted`, …); `409 conflict` with `id_in_use` (also the ID of a deleted folder) or `stale_revision`.
  - The client makes `folder_id`. `definition` is the JSON text of a [folder filter](../../contracts/folder-schema/folder-definition.v1.schema.json). A folder asked to be pinned while eight are is made without a pin: the answer has no `pin_position`. `replaces` swaps two folders on one pin. A move sends one folder and its new place; the server moves the others.
  - A repeat under the same `Idempotency-Key` answers the folder as it is now and applies nothing again; another request under the key is `409 conflict`. The key is looked up before `If-Match`.
  - `GET` also answers `limits`, `history_days`, and the `fields` of a filter and the `changes` of an operation the server accepts; a client offers no other one. `GET /v1/capabilities` names the feature `user_folders`.
- Folder operations (P25.04, `service::folder_operations`, operations `applyFolderOperation`, `listFolderOperations`, `undoFolderOperation`): the same access as user folders; an unknown and a foreign folder, message or operation answer alike.
  - `POST` takes 1 to 100 `changes`, each with exactly one of `place`, `add`, `close`, `pause`, `resume`, `pin`, in the shape of [`scenarios.v1.json`](../../contracts/folder-schema/examples/scenarios.v1.json). All of them apply or none. At most 1,000 message IDs in one operation (`422 too_many_messages`). A time in the future becomes the server's, the same in every change.
  - A message that is deleted, unknown or not readable now is left out and named in `skipped`, without a reason; so is a message of `release` that no longer lies in that folder. `404 folder_not_found` when a folder is gone, `404 messages_not_found` when nothing is left to do. A pin without a free place is named in `not_pinned` and refuses nothing.
  - The answer is the state now: `folders` the operation names and `placements` of its messages (`placement`: a folder ID or `primary`; absent: the filters decide). A repeat under its key answers the same way and applies nothing.
  - `POST …/undo` takes that one operation out and keeps what came later. It works for creating and deleting a folder and saving a filter too; `DELETE /v1/user-folders/{folder_id}` answers its `operation_id`. A deleted folder comes back as "{name} (2)" when the name is used, unpinned when eight are pinned, and not at all over 200 folders (`422 too_many_folders`). The answer has all folders. A second undo changes nothing; an operation older than the history is `404`.
  - `GET ?folder_id=` lists 50 a page, newest first, undone ones too: `kind`, `changes` as JSON text without the message IDs, `message_count` (live and readable ones). The history keeps `TOWHOM_FOLDER_HISTORY_DAYS` (90).
  - Other sessions of the user learn of it from `/changes` (`placements.updated`, `user_folders.updated`) and from `placement` in the snapshot; no other member and no agent does ([sync](../architecture/sync.md#the-users-own-folders-in-sync-p2504)).
- Reminders and working hours (P12.04, `service::reminders`, operations `listReminders`, `createReminder`, `cancelReminder`, `getWorkingHours`, `setWorkingHours`, `listScheduledSends`): reminders need `MailboxRead` and a live grant on the account (no grant at all → `404` on every call; a foreign, ungranted or unknown target → `404`); the `Idempotency-Key` names the reminder (replay / `409`); a past due time, more than five years ahead, or a follow-up on a thread → `400`. Working hours need `OrganizationRead`; an unknown time zone, no day or an empty window → `400`; `enabled: false` deletes them. Detail: [sync — snooze, follow-up and working hours](../architecture/sync.md#snooze-follow-up-and-working-hours).
- Approvals (`decide` is first-party only): Approval queue UX-16 in [UX](../product/ux.md); send rules in [automation](../architecture/automation.md). MVP is draft-only (**I-08**): `POST /v1/drafts/{id}/send` by an agent needs the high-risk `mail:send` scope, policy **and** per-action approval.
- Automations: post-MVP send modes only — [automation](../architecture/automation.md).
- AI requests, models, credits: [AI Gateway](../architecture/ai-gateway.md), [commercial model](../product/commercial-model.md), [ADR-0012](../adr/0012-billing-credits-entitlements.md).
- Webhooks and events: [webhooks](webhooks.md).
- Privacy export/deletion: [privacy and compliance](../security/privacy-compliance.md).
- Capabilities (instance identity, push support): [deployment](../self-hosting/deployment.md) for custom server addresses.
- Product sign-in: [Product sign-in](#product-sign-in) below.

### Sender addresses (From aliases)

P12.21 ([ADR-0027](../adr/0027-from-aliases-store-and-verification.md), owner decision KR39; `service::aliases`, operations `listSenderAddresses`, `addSenderAlias`, `removeSenderAlias`, `verifySenderAlias`). `GET /v1/accounts/{id}/sender-addresses` (`mail:draft`) answers `{declarable, addresses}`: the account's own address first (`source: account`), then a JMAP account's live provider identities (`provider`, `Identity/get`, never stored) or an IMAP/SMTP account's declared aliases (`declared`, with `alias_id`, `status` `verified` / `unverified` / `failed`, `verified_at`); `usable` marks what a draft may use. `POST` (`accounts:manage`, `Idempotency-Key`) `{address}` declares an alias `unverified` (`201`); a JMAP account, the own address or a malformed address is `400`, a live duplicate `409`, more than 20 live aliases `400`. `POST …/{alias_id}/verify` submits one short test message `From` the alias `To` the own address through the account's SMTP server: accepted → `verified`, a sender refusal → `failed` (both `200` with the alias), anything else `503 provider_unavailable` with the status unchanged; an already verified alias answers at once. `DELETE …/{alias_id}` tombstones it. Declare, verify and remove are first-party only and audited (`account.alias.*`). `DraftContent.from` (optional, omitted = own address) must be a usable address of the draft's account, compared case-insensitively; anything else is `400`.

**The name recipients see** (P21.07, `setSenderName`): `PUT /v1/accounts/{id}/sender-name` `{name}` (`accounts:manage`, first-party
only, `Idempotency-Key` in format only) answers the account's own address with its name. An empty name removes it; a line
break, a control character or more than 256 characters is `400` and changes nothing. In `GET …/sender-addresses`, `name` is what
recipients see with that address: a JMAP identity's own name, else the account's; absent = the bare address. Every draft
composed from then on (also an agent's) is written `From: name <address>`; one saved before gets the name with its next save. The
envelope sender and the `Message-ID` domain stay those of the address. Audited `account.sender_name.set` / `.clear`, without the name.

### Memberships and invitations

Implemented in P14.01 (owner decision KR40, [ADR-0026](../adr/0026-membership-invitations-by-product-user-id.md);
`service::memberships`; operations `listMemberships`, `inviteMember`, `changeMembershipRole`, `removeMembership`,
`acceptMembership`, `listMyInvitations`, `listAuditEvents`). All first-party only: an agent token is `403`.

- **Members** (`GET /v1/memberships`, any active member): every membership that is not removed — `invited`, `active`,
  `suspended` — oldest first, at most 500; product user IDs only, never an address or a name.
- **Invite** (`POST /v1/memberships {user_id, role}`, owner or admin): `role` is `admin` or `member`; the membership
  starts `invited` with `invited_by_membership_id` and grants nothing until accepted. Same person and role while open
  → the same invitation; other role, active or suspended member → `409`; unknown user → `404`; personal organization
  → `400` (schema trigger); a removed member is invited again on the same row and starts with nothing.
- **Remove** (`DELETE /v1/memberships/{id}`, owner or admin; P14.21): in the removal's transaction the member's live
  account grants and agent grants are revoked (tokens refused from the next request), team memberships end and webhook
  endpoints (an agent's included) are deleted with their delivery log, as are the member's own folders, filters and their
  history there (P25.03); a withdrawn invitation the same.
- **Accept** (`POST /v1/memberships/{id}/accept`, the invitee; `X-Organization-Id` absent or the inviting one, any other → `404`):
  `tenancy::authz::authorize_invitee` takes the organization from the caller's own open invitations
  (`towhom_user_invitations()`) and locks the membership in that organization's scoped transaction; it becomes
  `active` and the answer is the `OrganizationMembership`. Another person's, withdrawn or unknown → `404`; a repeat
  answers the active membership. `GET /v1/me/invitations` lists the caller's open invitations (needs only a session:
  a person without any active organization still sees them).
- **Role change / removal** (`PATCH` `{role}` / `DELETE /v1/memberships/{id}`, owner or admin): the owner's
  membership → `403`; removed, unknown or another tenant's → `404`; a role change is a desired state (the same role
  changes nothing); removal sets `removed` (also withdraws an open invitation) and is refused from the next request.
- **Audit** (`GET /v1/audit?page_token=&limit=`, limit 1–200, default 50): owners and admins read every event of the
  organization, members only events they acted as or their own agent grants did; newest first; `next_page_token` until the last page; malformed
  token → `400`. Fields: `event_id`, `actor_type`, `actor_id`, `action`, `target` (`<kind>:<uuid>`), `outcome`,
  `policy_version`, `approval_id`, `request_id`, `at` — metadata only (I-06).
- Audited: `membership.invite`, `.accept` (actor = invitee), `.role_change`, `.remove`; replays record nothing.
- Tests: `backend/crates/server-api/tests/memberships.rs`.

### Organizations, teams, grants, policies

Implemented in P14.25 (blueprint §13.2, ADR-0010; `service::organizations`; operations `listOrganizations`,
`createOrganization`, `listTeams`, `createTeam`, `putTeamMember`, `removeTeamMember`, `listMailboxGrants`,
`createMailboxGrant`, `revokeMailboxGrant`, `listPolicies`, `putPolicy`). All first-party only (`org:*`, `policy:*`
are never grantable): an agent token is `403`. No migration: `towhom_app` already writes these tables, and a new
organization is inserted in a transaction scoped to its own ID, so RLS admits exactly that row.

- **Organizations**: `GET` lists the caller's active organizations (as `GET /v1/me`); `POST {name}` creates a `company`
  organization whose only member is the caller (active owner), with the request organization's data region; while the
  caller owns a company organization of that exact (trimmed) name it is answered instead (the user row is locked, so
  concurrent requests cannot both create). Members join by invitation. Plan limits on creating organizations are not
  enforced yet (plan entitlements are open, M11).
- **Teams**: any member lists live teams with members (membership ID + `lead`/`member`); owners and admins create
  them (unique live name; the same name answers the team) and `PUT`/`DELETE` members (active or invited memberships;
  the same role again changes nothing). A team member reaches every account the team holds a live grant on.
- **Mailbox grants**: owners and admins manage every grant of the organization; any other member only the grants of
  accounts they hold a live `manage` grant on (directly or through a team). Every other account, grant or foreign
  grantee is `404`. `POST {account_id, grantee_type, grantee_id, scope, expires_at?}`: the same live grant again
  answers it, another expiry → `409` (revoke first), an expiry in the past → `400`. The `Idempotency-Key` is
  recorded per member with the grant it answered (P14.30, `mailbox_grant_requests`, hashes only): the same key and
  request replay that grant in its current state — a delayed retry after a revocation answers the revoked grant and
  never restores the access —, the same key with another request is `409`; granting again needs a new key.
  `DELETE` sets `revoked_at`; the grantee is refused from the next request. Nothing at the provider changes (I-07).
- **Policies**: one live policy per target (`organization`, `team` + `team_id`, `user` + `membership_id`) and kind;
  `PUT` creates or replaces document and `enabled` and raises `revision` (= policy version); the same document and
  flag again change nothing; `expected_revision` is a conditional write (`409`). Documents are JSON objects (≤ 16 KiB,
  ≤ 4 levels): `ai_models`/`byok` are read by the AI gateway's own strict reader, `notification_previews` is
  `{"allowed": bool}` and push delivery honours it at every scope (organization, team, user: P14.31), other kinds are stored without evaluation yet; a mismatch → `422 invalid_policy`. Owners and
  admins list every policy, members those that apply to them (organization, their teams, their membership).
- Audited: `organization.create`, `team.create`, `team.member_put`, `team.member_remove`, `mailbox_grant.create`,
  `mailbox_grant.revoke`, `policy.put` (policy version = new revision); repeats that change nothing record nothing.
- Tests: `backend/crates/server-api/tests/organizations.rs`, the operation sweep in `tests/http.rs`.

### Mail and events

Implemented in P14.18 (`service::mail_read`; operations `listFolders`, `listMessages`, `getThread`, `listEvents`;
clients regenerated). Same steps as every call: `MailboxRead` (every role), a live grant of any scope on the account
(an agent: also listed in its grant), the quota. Metadata only (**I-06**): IDs, times, flags, size, folder IDs and the
caller's own classification — never a body, snippet, subject or address; content comes from `POST /v1/context` with
the representation's scope. Organizations, teams, mailbox grants and policies are TODO P14.25.

- **Folders** (`GET /v1/accounts/{id}/folders`): live provider folders ordered by ID with `role` (the system-box
  mapping) and `path` (P24.02: the 1–64 names from the root to the folder's own, also in the snapshot; absent = not
  known; never in a change event, like the name); virtual boxes are `GET /v1/smart-boxes`, never folders (**I-07**).
- **Messages** (`GET /v1/messages?account_id=&folder_id=&page_token=&limit=`): one account's live messages, newest
  first, optionally one of its folders; limit 1–1000 (default 100); opaque keyset `page_token`. A foreign, unknown or
  ungranted account and another account's folder are `404`; a malformed `account_id`, `folder_id` or token is `400`.
- **Thread** (`GET /v1/threads/{id}`): a live thread (confidence, status, last activity, revision) and its live
  messages oldest first, paged the same way (a message-list token is `400` here). A thread of an ungranted or foreign
  account is `404`.
- **Events** (`GET /v1/events?cursor=&limit=`): the organization's webhook outbox (`webhook_events`) after an opaque
  cursor, ascending `sequence` (gaps; commit order per organization, P14.26), each as the webhook envelope: `id`, `type`, `schema_version`, `occurred_at`,
  `account_id`, `sequence`, `data` (the metadata object as JSON text). Visible like a delivery's scope re-check: an
  account event only while the caller holds a live grant on it (agent: listed in its grant), a member event only for
  that member, an organization-wide event for every member. `next_cursor` is always answered (the same cursor when
  nothing is new), `has_more` until the end; malformed cursor `400`. An agent needs `events:read`. Recorded only
  while the organization has an enabled webhook endpoint or a live `events:read` agent grant (P14.22, KR43): a
  change made while the organization has neither is never recorded, so replay of new events starts once such a reader
  exists ([webhooks](webhooks.md)). Recording is limited, replay is not (P14.29): every event already recorded and
  kept (30 days) replays to a member it is visible to, from any earlier cursor, also after the last reader is gone.
- Tests: `backend/crates/server-api/tests/mail_read.rs`, the `tests/http.rs` sweep, unit tests in `service::mail_read`.

### Agent grants and scopes

Implemented in P14.02 (`service::agents`, `tenancy::scopes`; operations `listAgentGrants`, `createAgentGrant`, `revokeAgentGrant`; permission `MailboxRead`, every role; first-party only — `grants:manage` is never grantable).

- **Issue** (`POST /v1/agent-grants`): a grant of the caller's own membership with `principal_id` (the agent's name, 1–255 characters), one `audience` (`rest` or `mcp`), an explicit `scopes` list (1–64, each once; nothing by default) and 1–50 `account_ids` the caller can read (foreign, unknown or unreadable → `404`), optional future `expires_at`. Grantable: the read, draft and non-destructive scopes in `tenancy::scopes::AGENT_SCOPES` (P14.05 added `webhooks:manage`); high-risk scopes (`mail:send`, `mail:delete`, `mail:attachments:forward`, `mail:recipients:new`, `mail:send:bulk`) only by name; any other scope (connect/disconnect, profile changes, grants, approval decisions, organization, policy, privacy, audit) → `400`. The answer carries the bearer token once (`twg_…`); only its SHA-256 is stored. A repeated `Idempotency-Key` issues nothing (`409`; revoke and issue again). Audited `agent_grant.issue`.
- **List / revoke**: the caller's own grants only, newest first (revoked ones marked), never a token. Revoke sets `revoked_at`; the token is `401` from the next request. Another member's or tenant's grant, an unknown or already revoked one → `404`. Audited `agent_grant.revoke`.
- **Agent requests** (REST, `server-api::http` agent gate, then the same service methods): the token is checked for the surface's audience (an `mcp` token on REST, a revoked, expired, unknown token or one of a member or user no longer active → `401`), then the operation's contract `x-scope` against the grant (`tenancy::scopes::check_agent_operation`: unlisted, first-party only, or high-risk → `403 scope_required`; a high-risk scope is admitted only for the operations that check a per-action approval themselves — `requestApproval` and `sendDraft`, see [approval queue](#approval-queue) — so it never runs on the scope alone, **I-08**). The call then runs as the grant's member in the grant's organization (another organization → `404`; step-up operations refuse; AI consent is never recorded by an agent) and every grant lookup sees only accounts that are both granted to the member and listed in the agent grant: an unlisted account is `404` like a foreign one and listings leave it out. An agent token on a route that is not a contract operation (e.g. `WS /v1/live`) is `401`.
- **Limits**: the quota charges the agent grant as its own subject besides organization, user and mailbox (`QuotaConfig::agent`; amounts **[TBD]**, default unlimited): over the limit → `429 rate_limited` with `Retry-After`, while the member's own client keeps its budget.
- **Audit actor** (P14.11): every audit record a call writes names its actor through one helper (`service::agents::audit_actor`): an agent's call — allowed, denied or failed (`ai.request`, `ai.search`, `mail.unsubscribe`, `webhook.*`, `approval.request`) — is recorded as `actor_type = agent` with the grant ID, never as its member; the member's own calls stay `user`. Tests: `ai_requests.rs`, `ai_search.rs`, `remote_content.rs`, `webhooks.rs` (agent `webhook.create`, `.replay`, `.rotate_secret`, `.delete`), `approvals.rs` (agent `approval.request`, since P14.03) in `backend/crates/server-api/tests/`.
- **Not yet**: organization-wide grants (`grant_scope = organization`) are neither issued nor accepted. Tests: `backend/crates/server-api/tests/agent_grants.rs`, unit tests in `tenancy::scopes` and `service::agents`.

### Approval queue

Implemented in P14.03 (`service::approvals`; operations `listApprovals`, `requestApproval`, `getApproval`, `decideApproval`, plus `approval_id` on `sendDraft`; UX-16, **I-08**). An agent never sends on a scope alone: request → human decision → send.

- **Request** (`POST /v1/approvals`, agents only; the grant lists `mail:send` and the member holds a send grant on the draft's account — a human is `403`, an invisible draft `404`): `{draft_id, draft_revision, content, expires_in_s?}`. The content (at least one To or Cc recipient, no `bcc` — an agent adds no blind recipients, P12.01) is saved as the draft's next revision from `draft_revision` (stale → `409`), and the approval is bound to `exact_payload_hash` = keyed hash of (action, account, draft, that revision, To, Cc, subject, body as the parser reads the saved message, plus Bcc when the draft has any), `recipients_hash` (the case-insensitive recipient set, Bcc included) — both HMAC-SHA-256 under the organization's field hash key with its version in `hash_key_version` (P14.16; approvals recorded before keep their unkeyed SHA-256 and no version, and still verify; a version the deployment no longer holds is `409`) — the action `send` and an expiry (default 86 400 s, 60–604 800). A repeated `Idempotency-Key` requests nothing: for the same draft and expiry, from the revision before the one the approval binds (or from that revision: a composite retry that re-read the draft), while that revision still says the same recipients, subject and text, it answers that approval again (P14.27, a lost answer); otherwise `409`. Audited `approval.request` with the agent actor. No content is stored (**I-06**).
- **Queue** (`GET /v1/approvals`): a member sees the approvals of accounts they can send from, pending first, at most 200; an agent sees only its own requests. `status` is `pending`, `approved`, `denied`, `expired` (expiry passed undecided or unused) or `used` (with `operation_id`). IDs, hashes and times only.
- **Exact preview** (`GET /v1/approvals/{id}`, first-party; send grant: a read grantee `403`, anyone else `404`): the provider draft is fetched and parsed transiently and its hash recomputed; another revision or a provider copy that no longer matches is `409`. The answer is the approval, the account's `from` address and the content exactly as hashed.
- **Decide** (`POST /v1/approvals/{id}/decide`, first-party — `approvals:decide` is never grantable): `{decision: approve | deny, payload_hash}`; only a pending, unexpired approval whose hash equals the one the human saw (`409` otherwise; malformed hash `400`); approving re-reads and re-checks the draft. Audited `approval.approve` / `approval.deny` with the decider.
- **Send** (`POST /v1/drafts/{id}/send` with `approval_id`, agents): the agent's own approved, unexpired, unused approval of the same account, draft and revision is claimed for the send's operation (another agent's or tenant's → `404`, anything else → `409`; no `approval_id` → `403`); single use — the same `Idempotency-Key` replays the operation, another key is `409`; a send the engine refuses releases the claim. Revocation (token check) and quota are re-checked on that request, and right before the send is recorded the bound draft is re-read from the provider: another revision or a payload that no longer matches the approved hash (e.g. a recipient changed at the provider after the decision) releases the claim and is `409` (P14.07). A human passing `approval_id` is `400`.
- **Not yet**: approval actions other than `send` (new recipients, delete, move, archive). Tests: `backend/crates/server-api/tests/approvals.rs`, E15 `backend/crates/agent-api/tests/draft_only.rs` (P14.07), unit tests in `service::approvals` and `tenancy::scopes`; client `apps/client/tests/approval-queue.test.tsx`.

### Automation policies

Implemented in P14.10 (`service::automations`; operations `listAutomations`, `createAutomation`, `getAutomation`, `updateAutomation`, `killAutomation`, `dryRunAutomation`; **I-08**). Every member may keep their own policies; another member's or tenant's policy is `404`. The automation scopes are first-party only (no agent grant can hold them). Behaviour, guardrails and the validator: [automation](../architecture/automation.md#implementation-p1410).

- **Create** (`POST`): `definition` is the JSON text of a policy (strict reader: unknown or duplicate keys → `422 schema_violation`). Any `send_mode` other than `draft_only` → `422 send_mode_not_allowed`; a guardrail violation → `422` with its code as message. `account_id` needs a draft-capable grant: none → `422 account_not_granted` (like an unknown account), read-only → `403`. Starts `draft`, revision 1; the `Idempotency-Key` replays per member (another definition → `409`). Audited `automation.create`.
- **Change** (`PATCH`): `{revision, definition?, status?: enabled | paused}`; stale revision → `409 stale_revision`; a new definition puts the policy back to `draft`; enabling an expired policy → `409 policy_expired`; a revoked one → `409 policy_revoked`; the same key and request replay. Audited `automation.update` / `.enable` / `.pause` with the revision.
- **Kill switch** (`POST …/kill`): `revoked` for good, unfinished runs cancelled; a repeat answers the revoked policy. Audited `automation.kill`.
- **Dry run** (`GET …/dry-run`): the validator over the newest 200 live, non-draft messages of the account (a live grant on it is needed, else `404`): per message `draft` or `blocked` + reason, counts, `would_send` always 0. Writes nothing.
- Tests: `backend/crates/server-api/tests/automations.rs` and the automation cases of `tests/http.rs`; unit tests in `service::automations`.

### Product sign-in

Implemented in P6.11 (`service::signin` over `auth::oidc` / `auth::session`; contract operations `authorizeSignIn`, `signInCallback`, `requestToken`; all public — they run before a session exists and return no tenant data):

- **`GET /v1/auth/authorize`** — a browser navigation, never fetched (the generated TypeScript client builds it with `authorizeSignInUrl`). Query: `response_type=code`, `redirect_uri`, `code_challenge` + `code_challenge_method=S256`, the client's `state` (1–512 printable ASCII), `device_id`, `platform`, optional `bootstrap_code` (P16.10: the one-time [admin bootstrap code](../self-hosting/deployment.md#admin-bootstrap-code) of a fresh instance, ≤ 128 printable ASCII, else `400`; kept only in the pending login, ignored once the instance is claimed), optional `prompt=login` ("Sign in again" after `step_up_required`: the identity provider gets `prompt=login&max_age=0`, and an answer with an older `auth_time`, or none (P20.15), ends with `error=access_denied`; any other value `400`). The client request is checked first (exact registered redirect URI — loopback `http://127.0.0.1/<path>` any port —, S256, device); a refusal is the typed `400` and never redirects. Otherwise `302` to the identity provider with the backend's own PKCE S256, `state` and `nonce`; the pending login is single-use, 10 minutes, held in the API process (at most 10 000; `503` beyond). `503 provider_unavailable` when no identity provider is configured.
- **`GET /v1/auth/callback`** — the identity provider's redirect. The pending login named by `state` is taken out first (an unknown, used or expired `state` is `400`: no client to return to); `state`, RFC 9207 `iss` and age are checked; the code is redeemed at the provider's token endpoint (`client_secret_basic` when a secret is configured) and the ID token verified against the provider's JWKS, both over HTTPS with verified certificates (Mozilla roots or an operator-supplied private CA; 10 s, 64 KiB / 256 KiB bounds). Success: `302` to the client's exact redirect URI with a 60 s one-time `code` and the client's `state`; a refusal: `302` there with `error=access_denied` (provider refused, login expired, inactive user) or `error=server_error` (any other failure, no detail) and the client's `state`. While the instance is unclaimed, a login without the right `bootstrap_code` is also `error=access_denied`; the first with it claims the instance and its user becomes the instance admin (same transaction). On a server closed to new users (`TOWHOM_SIGNIN_NEW_USERS=closed`, [ADR-0036](../adr/0036-closed-registration.md)) so is a login of an identity without a user. Nothing is created for a refused login.
- **`POST /v1/auth/token`** (JSON `TokenRequest`, `Idempotency-Key` per the mutation convention; a lost answer is retried with the same key: within 300 s the retry gets a fresh sibling pair in the same session — no secret is stored to replay — while the first answer's pair stays valid until the first refresh with either pair ends the others; a duplicate arriving after that refresh, or the first refresh with a sibling pair it ended, is refused with `401` without revoking the session, and so is that refused request retried with the same key within 300 s (another refresh with that superseded sibling, under another key or later, is reuse); the same grant under another key or later is reuse) — `authorization_code` with `code`, `code_verifier`, `redirect_uri` opens a session; `refresh_token` rotates the pair. Answer `TokenResponse` (`access_token`, `token_type: Bearer`, `expires_in`, `refresh_token`, `refresh_expires_in`). A refused code (unknown, expired, wrong verifier or redirect URI — which burns it —, or reused — which revokes the session it opened) is `400 bad_request`; an unknown, expired or reused refresh token is `401 unauthorized` (reuse revokes the whole session). A session the user ended (sign-out, one session, one device or all sessions) answers `401 session_revoked` to its newest refresh token, and to a same-key retry of that token's rotation at any time, also after expiry; no token is issued (P20.02, P20.17, [ADR-0029](../adr/0029-product-session-persists-sealed.md)): the client then deletes the session's local data. Any other token of that session stays `401 unauthorized`, and so does every resource.
- **Sessions (P12.07, `service::sessions`, operations `listSessions`, `revokeSession`):** `GET /v1/sessions` lists the caller's own live sessions (not revoked, not expired), newest first, with `device_id`, `platform`, `authenticated_at` (the creation time of the session when the provider named no `auth_time`, P20.15), `last_used_at` (last refresh) and `expires_at`; `current` marks the requesting token's session; no token, address or location is returned. `DELETE /v1/sessions/{id}` (`Idempotency-Key`) revokes one session and every token of it at once; `current` signs the requesting device out (the client calls it on sign-out). Both need `OwnDevicesManage` in the request organization (every role); the rows are the user's own, so another user's, an unknown, a malformed or an already revoked session is `404`. Revoking protects the account and needs no step-up.
- **Push (P10.13, `service::push`, operations `registerPush`, `unregisterPush`, `getNotificationPreviews`, `setNotificationPreviews`):** `PUT /v1/devices/{device_id}/push` (`Idempotency-Key`) with `{platform, subscription}` stores the Web Push subscription (`channel: web_push`, https `endpoint`, `p256dh`, `auth`) or the APNs/FCM `token` of the caller's own device (the installation ID it signs in with); the channel must be the platform's (web → `web_push`, ios → `apns`, android → `fcm`; a desktop platform has none), so a mismatch, fields of another channel or a malformed value is `400`. The subscription is stored only field-encrypted and never answered or logged; a repeat replaces it. A stored subscription is a delivery target only while the user holds a live sign-in session on that installation ID: a device signed out, revoked from `/v1/sessions` or whose session expired gets no push (P10 review r1), and the client drops its browser subscription on sign-out. `DELETE` removes it; no subscription, another user's or an unknown device is `404`. `GET /v1/me/notification-previews` answers `{granted, allowed_by_policy, version}` (default not granted; `allowed_by_policy: false` = a policy that applies to the caller — organization-wide, on their membership or on one of their teams — keeps every push of theirs opaque, P14.31); `PUT` with `{granted}` appends the caller's own consent record. All need `OwnDevicesManage` (every role); the changes need `profile:write`, which no agent grant can hold. A push stays a wake-up hint: the client reconciles through the change feed ([sync — push](../architecture/sync.md)).
- **BYOK keys (P12.11, `service::byok`, operations `listByokKeys`, `putByokKey`, `revokeByokKey`):** the REST façade of P13.04 ([AI gateway](../architecture/ai-gateway.md)). `GET /v1/ai/byok-keys` lists the caller's own keys in the request organization as metadata (`key_id`, `provider`, `base_url`, `consent_version`, `consented_at`), never the key. `PUT /v1/ai/byok-keys/{provider}` (`Idempotency-Key`) with `{key, base_url?, consent: {accepted, version}}` stores or replaces it; no consent is `403 consent_required`, a malformed provider, key or URL and a custom URL the SSRF guard refuses are `400` (code in the message, never the key or URL), an organization policy refusal is `403 ai_unavailable` (audited `denied`). `DELETE` revokes at once, always allowed; no key for that provider is `404`. All authorize the organization before anything else (a non-member is `404`), then answer `503 provider_unavailable` when the server does not offer BYOK. The changes need `profile:write`, which no agent grant can hold.
- **Privacy (P12.11, `service::privacy`, operations `exportAccountData`, `requestAccountDeletion`):** first-party only (`privacy:manage`). `POST /v1/privacy/export` (`Idempotency-Key`) answers `AccountExport` (format `towhom.account-export.v1`): profile and memberships, the request organization's accounts the caller holds a grant on, the caller's consent records there, their live sessions, BYOK key metadata and their own folders there (names, filters and history in plain text, placements as IDs, P25.03); mail stays at the provider and no body exists to export (I-06); read-only, audited `privacy.export`. `DELETE /v1/me` (`Idempotency-Key`) needs a recent authentication (step-up, 5 min; otherwise `401 step_up_required`, audited `denied`, nothing changes): it records one irreversible request in `deletion_jobs` (target `user`, the request organization), audited `privacy.deletion.request`, revokes every session of the caller at once and answers `202` with `{deletion_id, state, requested_at, complete_by, sessions_revoked}`; `complete_by` = `requested_at` + 30 days (ADR-0015 [PROPOSED]). A repeat while the request is open answers the same request and revokes again every session of the caller (P12.23: also the retry after a failed revoke; `sessions_revoked` counts the sessions signed in since). P17.03: from the request on the account is `deleting` (every token and a new sign-in refused; the erase runner completes it, [data model](../architecture/data-model.md#retention-defaults)); the owner of a team organization that still has other active or invited members gets `409 owner_of_team` and nothing is recorded (KR44).
- **Limits:** pending logins are per process, so several API replicas need sticky routing of the callback until a shared store exists; step-up re-authentication over HTTP, discovery-document loading and the composition-root configuration of the identity provider are not built yet.

<sub>Blueprint §13.2</sub>

### Implementation (P5.13)

- **Layering (I-11):** [`service`](../../backend/crates/service/src/lib.rs) is the shared application service layer (authentication, authorization, grant checks, quota, data access); [`server-api::http`](../../backend/crates/server-api/src/http.rs) is the axum façade and holds no SQL. Every operation's permission is declared in `routes::ROUTES` and checked through `tenancy::authz::authorize`.
- **Organization:** `X-Organization-Id` selects the organization; without it the caller's personal organization is used. A malformed or foreign organization ID, a malformed path ID or an account without any grant answers `404`, so nothing tells whether another tenant's object exists.
- **Grants:** any active grant scope on the account allows reads (snapshot, changes, live); `manage` is required to modify (`POST /v1/actions`). A member with only a read grant gets `403`, a member without a grant `404`.
- **Quota:** `billing::quota` charges organization, user and mailbox subjects all-or-nothing in fixed windows, and only after authentication, authorization and the grant check, so an outsider cannot drain a tenant's quota. Limits are **[TBD]**; the default configuration is unlimited. Exceeded → `429 rate_limited` with `Retry-After`.
- **Idempotency:** `POST /v1/actions` requires `Idempotency-Key`; the key plus a SHA-256 digest of the normalized payload is stored in `operation_dedupe`. The same key and payload replays the original operation; the same key with a different payload is `409 conflict`. The action and its `mail.action` job are written in one transaction (outbox).
- **Folders of a move (P20.26):** `target_folder_id`, and optionally `also_folder_ids`: 1–100 distinct further folders the message is in afterwards. JMAP sets exactly these; IMAP takes `target_folder_id` alone. One deleted since is left out; one the account never had is `404`. The digest holds them only when there are any. A server from before this field ignores it and moves to the target.
- **The folder a move leaves (P22.33):** optional `from_folder_id`, a folder of the account besides the others named, that the message is not in afterwards. Only Gmail needs it, where a move keeps the other labels: the undo of a move to a label names it. When the label cannot be taken away (no visible All Mail folder, no `MOVE`) the message is in `target_folder_id` and the operation fails. Deleted since, never had and the digest: as for `also_folder_ids`.
- **Snapshot:** the change-feed head is read before the first page and every page carries that same cursor (watermark), so changes committed while paging are replayed by `/changes`. Page tokens are opaque; folders come on the first page, messages newest first without tombstones (limit default 100, max 1000; changes default 500).
- **Classification (P10.10):** a snapshot message carries the caller's `classification` (`MessageClassification`: decision, reason codes, provenance, score, model, message revision, Screener `allow` / `deny` / `none`; P10.11: taxonomy `categories` + `category_provenance`, absent while not decided) once the caller has one; `/changes` answers the caller's `priority.updated` changes with it and leaves other members' out ([classification in sync](../architecture/sync.md#classification-in-sync-p1010)).
- **Live:** `WS /v1/live` takes the token in `Authorization` or as the subprotocol `towhom.bearer.<token>` (the server selects `towhom.v1`) and the organization in `X-Organization-Id` or `?organization_id=`; authentication and organization access are checked before the upgrade.
- **Transport:** every response carries `X-Request-Id` (echoed or generated) and `Cache-Control: no-store`; request bodies are limited to 64 KiB (drafts about 39.9 MiB, `MAX_DRAFT_BODY`; draft attachment uploads 25 MiB, `MAX_UPLOAD_BODY`; `POST /v1/ai/requests` 512 KiB; creating a folder and saving its filter 160 KiB, `MAX_FOLDER_BODY`, because the quotes of a 64 KiB filter double; see [Drafts and send](#drafts-and-send)); unknown paths answer a typed `404`.
- `bin/api` still serves only the `/health` stub; wiring the router with the database pool, cursor keyring and live listener is TODO P5.16. The stub already follows the transport rules above (`X-Request-Id`, `no-store`, the typed error for unknown paths `404` and malformed requests `400`; a wrong method on `/health` is `405` with `Allow: GET` and code `bad_request`, since `ErrorCode` has no method code), proven by `backend/bin/api/tests/contract.rs` against the generated wire types (P4.15). Header lines are read as bytes, so a non-UTF-8 header value (e.g. Latin-1 `0xE9`) does not stop the echo of a later `X-Request-Id`; a non-UTF-8 `X-Request-Id` value is replaced with a generated one (P4.17).

## Operation response and error shape

Asynchronous mutations return an operation:

```json
{"operation_id": "op_123", "status": "accepted", "provider_confirmed": false, "revision": 8, "request_id": "req_123"}
```

`accepted` never means delivered.

Error shape:

```json
{"error": {"code": "rate_limited", "message": "Try again later", "retryable": true, "request_id": "req_123"}}
```

Error codes are additive: a client that meets a code it does not know keeps the envelope (message, `retryable`, `request_id`, `Retry-After`) and treats the error by its HTTP status. The generated TypeScript client maps such a code to `unexpected_response`; the Rust client returns `ClientError::UnknownCode` with the wire code (P4.14). Only a body that is not the typed error shape is `Unexpected`; that includes a JSON array in place of the envelope or its `error` object, which is never read positionally (P4.16), and a body that repeats a key, at the top level or inside the `error` object (P4.19). Other top-level fields beside `error` are skipped unparsed (P4.18).

<sub>Blueprint §13.2</sub>

## Acceptance

E16 "API / MCP / webhooks" (available on all plans within limits; cross-tenant denied; retries and replay work) and E17 cross-tenant tests in the [acceptance matrix](../quality/acceptance-matrix.md).
