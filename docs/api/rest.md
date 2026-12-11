# REST API

> Last updated: 2026-12-12 — P4.15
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
| Conditional revision / ETag | Conditional requests on revisioned resources |

### Status mapping

| Status | Code / meaning |
|---|---|
| `429` | `Retry-After` |
| `409` | `conflict` |
| `410` | `cursor_expired` |
| `422` | `invalid_policy` |
| `403` | `scope_required` |
| `503` | `provider_unavailable` |

Contract choices (P4.06, [`contracts/openapi.yaml`](../../contracts/openapi.yaml)): the 429 code is `rate_limited`; the remaining codes are `400 bad_request`, `401 unauthorized`, `404 not_found` and `500 internal`; P8.04 adds `401 step_up_required` (a high-risk operation needs a recent authentication; the session stays valid, so a client re-authenticates instead of signing out). A stale `If-Match` revision and a reused `Idempotency-Key` with a different payload are both `409 conflict`. An ungranted or foreign account answers `404 not_found`, never `403`, so its existence is not revealed. Every operation names its scope in `x-scope`; `GET /v1/capabilities` and `GET /health` are `public` (no token) because the handshake runs before sign-in. Clients treat an unknown future code by its status.

<sub>Blueprint §13.2</sub>

## Endpoint map

| Method + path | Purpose | Example scope |
|---|---|---|
| GET /v1/capabilities | Instance identity, features, versions, push support | public/minimal |
| GET /v1/me, GET /v1/entitlements | Profile, organizations, plan, credits | profile:read |
| GET/POST /v1/organizations, /teams, /memberships | Tenancy management (API only in MVP) | org:read / org:manage |
| GET/POST/DELETE /v1/mailbox-grants | Shared/delegated mailbox access | org:manage |
| GET/PUT /v1/policies | Organization and user policies | policy:manage |
| GET/POST /v1/accounts | List / connect mailbox (preset, credentials or OAuth start) | accounts:read/write |
| DELETE /v1/accounts/{id} | Disconnect and revoke | accounts:manage + step-up |
| GET /v1/accounts/{id}/folders | Provider folders + virtual mapping | mail:metadata |
| GET /v1/messages, GET /v1/messages/{id} | Scoped list; representations metadata/clean/relevant/raw | mail:metadata / body / raw |
| GET /v1/messages/{id}/attachments/{aid} | Stream attachment | mail:attachments |
| GET /v1/threads/{id} | Conversation, paged | mail:metadata / body |
| POST /v1/search | Scoped provider-side search | mail:search |
| POST /v1/context | Token-budgeted representation | mail:context + body scope |
| GET /v1/accounts/{id}/snapshot, /changes | Initial/resync metadata, delta after cursor | sync:read |
| POST /v1/actions | Idempotent read/star/archive/move/trash | mail:modify |
| POST/PATCH /v1/drafts[/{id}] | Provider draft create/edit | mail:draft |
| POST /v1/drafts/{id}/send | Submit or schedule | mail:send + policy + approval |
| GET /v1/operations/{id} | Async status and reconciliation | operation:read |
| GET/POST/PATCH/DELETE /v1/smart-boxes | Definition, preview, version | boxes:read/write |
| POST /v1/classifications/{id}/override | Manual correction, VIP, Screener decision | boxes:write |
| GET/POST /v1/approvals, POST /v1/approvals/{id}/decide | Approval queue | approvals:read / decide (first-party only) |
| GET/POST /v1/automations | Explicit policies (post-MVP send modes) | automation:read/write |
| POST /v1/ai/requests | Summary, draft, rewrite, translate, search | ai:invoke + mail scopes |
| GET /v1/models, GET /v1/credits | Registry and ledger | ai:read |
| GET/POST/DELETE /v1/agent-grants | Issue/revoke scoped agent access | grants:manage |
| GET/POST/DELETE /v1/webhooks | Endpoint lifecycle | webhooks:manage |
| GET /v1/events | Cursor-based replay of safe metadata events | events:read |
| GET /v1/audit | Audit trail (own events; organization-wide for admins) | audit:read |
| WS /v1/live | Invalidation with reconnect cursor | sync:read |
| POST /v1/privacy/export, DELETE /v1/me | Export / deletion workflow | privacy:manage + step-up |

Where each area is specified:

- Tenancy, organizations, teams, memberships, mailbox grants, policies, audit: [data model](../architecture/data-model.md) and [ADR-0010](../adr/0010-tenancy-roles-policy-audit.md). Enterprise tenancy is API-only in MVP (no UI).
- Accounts, presets, credentials/OAuth start, folders: [providers](../architecture/providers.md); credentials go to the vault (**I-10**, [threat model](../security/threat-model.md)).

### Connect and disconnect

Implemented in P8.04 (`service::accounts`, contract operations `connectAccount` / `disconnectAccount`):

- **Connect** (`POST /v1/accounts`, any member of the organization; the caller gets a `manage` grant on what they connect). The preset table decides the protocol and the MVP auth method ([provider presets](../architecture/providers.md#provider-presets)); a JMAP preset that signs in with an API token (Fastmail) connects over IMAP with an app password until API tokens are accepted. `password` / `app_password` carry the credential, which goes only to the vault and is never echoed; the account starts `pending`. `oauth2` takes no credential: the account starts `auth_required` and `next = oauth_authorization` (the flow is P8.05). The same address and protocol connect once per organization (`409`). The idempotency key is per membership; the compared payload excludes the credential. A failed vault write removes the account again (audited `mailbox.connect` / `failed`).
- **Disconnect** (`DELETE /v1/accounts/{id}`): a live `manage` grant (read-only `403`, anyone else `404`), then step-up — the session's last identity-provider authentication at most 5 min old (`step_up_required` otherwise, audited `denied`). The cascade: vault credential deleted first, then in one tenant transaction agent grants and webhook endpoints lose the account (revoked / disabled when it was their only one) and the account row is deleted, which removes every account-scoped row ([data model](../architecture/data-model.md#mailbox-and-message-metadata)); audited `mailbox.disconnect`. The response carries counts only. A repeat is `404`.

- Snapshot, changes, actions, drafts, send, operations: [sync and message operations](../architecture/sync.md); `WS /v1/live` frames and reconnect cursor: [live channel](../architecture/sync.md#live-channel).
- Message representations and `POST /v1/context`: [AI Gateway — token-optimized representations](../architecture/ai-gateway.md).
- Smart boxes, classification overrides, VIP, Screener: [smart boxes](../product/smart-boxes.md) and [decision engine](../architecture/decision-engine.md).
- Approvals (`decide` is first-party only): Approval queue UX-16 in [UX](../product/ux.md); send rules in [automation](../architecture/automation.md). MVP is draft-only (**I-08**): `POST /v1/drafts/{id}/send` by an agent needs the high-risk `mail:send` scope, policy **and** per-action approval.
- Automations: post-MVP send modes only — [automation](../architecture/automation.md).
- AI requests, models, credits: [AI Gateway](../architecture/ai-gateway.md), [commercial model](../product/commercial-model.md), [ADR-0012](../adr/0012-billing-credits-entitlements.md).
- Webhooks and events: [webhooks](webhooks.md).
- Privacy export/deletion: [privacy and compliance](../security/privacy-compliance.md).
- Capabilities (instance identity, push support): [deployment](../self-hosting/deployment.md) for custom server addresses.
- Product sign-in endpoints (`GET /v1/auth/authorize` opened in the system browser, the token endpoint for code redemption and refresh) are not in the contract yet: TODO P6.11. The client leg (P6.06) already sends `response_type=code`, `redirect_uri`, `code_challenge` (S256), `state`, `device_id` and `platform` ([client → sign-in](../architecture/client.md#client-rules)).

<sub>Blueprint §13.2</sub>

### Implementation (P5.13)

- **Layering (I-11):** [`service`](../../backend/crates/service/src/lib.rs) is the shared application service layer (authentication, authorization, grant checks, quota, data access); [`server-api::http`](../../backend/crates/server-api/src/http.rs) is the axum façade and holds no SQL. Every operation's permission is declared in `routes::ROUTES` and checked through `tenancy::authz::authorize`.
- **Organization:** `X-Organization-Id` selects the organization; without it the caller's personal organization is used. A malformed or foreign organization ID, a malformed path ID or an account without any grant answers `404`, so nothing tells whether another tenant's object exists.
- **Grants:** any active grant scope on the account allows reads (snapshot, changes, live); `manage` is required to modify (`POST /v1/actions`). A member with only a read grant gets `403`, a member without a grant `404`.
- **Quota:** `billing::quota` charges organization, user and mailbox subjects all-or-nothing in fixed windows, and only after authentication, authorization and the grant check, so an outsider cannot drain a tenant's quota. Limits are **[TBD]**; the default configuration is unlimited. Exceeded → `429 rate_limited` with `Retry-After`.
- **Idempotency:** `POST /v1/actions` requires `Idempotency-Key`; the key plus a SHA-256 digest of the normalized payload is stored in `operation_dedupe`. The same key and payload replays the original operation; the same key with a different payload is `409 conflict`. The action and its `mail.action` job are written in one transaction (outbox).
- **Snapshot:** the change-feed head is read before the first page and every page carries that same cursor (watermark), so changes committed while paging are replayed by `/changes`. Page tokens are opaque; folders come on the first page, messages newest first without tombstones (limit default 100, max 1000; changes default 500).
- **Live:** `WS /v1/live` takes the token in `Authorization` or as the subprotocol `towhom.bearer.<token>` (the server selects `towhom.v1`) and the organization in `X-Organization-Id` or `?organization_id=`; authentication and organization access are checked before the upgrade.
- **Transport:** every response carries `X-Request-Id` (echoed or generated) and `Cache-Control: no-store`; request bodies are limited to 64 KiB; unknown paths answer a typed `404`.
- `bin/api` still serves only the `/health` stub; wiring the router with the database pool, cursor keyring and live listener is TODO P5.16. The stub already follows the transport rules above (`X-Request-Id`, `no-store`, the typed error for unknown paths `404` and malformed requests `400`; a wrong method on `/health` is `405` with `Allow: GET` and code `bad_request`, since `ErrorCode` has no method code), proven by `backend/bin/api/tests/contract.rs` against the generated wire types (P4.15).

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

Error codes are additive: a client that meets a code it does not know keeps the envelope (message, `retryable`, `request_id`, `Retry-After`) and treats the error by its HTTP status. The generated TypeScript client maps such a code to `unexpected_response`; the Rust client returns `ClientError::UnknownCode` with the wire code (P4.14). Only a body that is not the typed error shape is `Unexpected`.

<sub>Blueprint §13.2</sub>

## Acceptance

E16 "API / MCP / webhooks" (available on all plans within limits; cross-tenant denied; retries and replay work) and E17 cross-tenant tests in the [acceptance matrix](../quality/acceptance-matrix.md).
