# MCP Server

> Last updated: 2026-12-17 — P14.12
> Source: blueprint §13.3 · Owner of: ToWhom's remote MCP server — transport, authorization, consent, endpoint profiles, tool catalogue and high-risk scopes

Related: [REST API](rest.md) · [webhooks](webhooks.md) · [automation and send safety](../architecture/automation.md) · [AI Gateway](../architecture/ai-gateway.md) · [ADR-0011 API contracts, scopes, approvals](../adr/0011-api-contracts-scopes-approvals.md)

The MCP server is one of the three surfaces (first-party UI, REST, MCP) that share one application service layer, one authorization implementation and one quota system (**I-11**). Agents reach user mail only through ToWhom's own MCP/REST — no Google Workspace MCP ([REST API — decisions](rest.md)). Tool contracts belong in `contracts/mcp/`.

## Transport, authorization and consent

- Remote MCP over Streamable HTTP with OAuth authorization (audience validation, no token passthrough to providers, authorization on every tool call).
- P14.02: agent grants carry one audience; an `mcp` token is valid only on the MCP server (`Service::authenticate_agent(token, Audience::Mcp)`), and every tool call checks its scope with the same rule as REST (`tenancy::scopes::check_agent_scope`, [agent grants and scopes](rest.md#agent-grants-and-scopes)).
- P14.04 (`backend/crates/agent-api/src/mcp.rs`): stateless Streamable HTTP (protocol `2025-06-18`, `2025-03-26` accepted): one `POST` per JSON-RPC message answered with one `application/json` response, `202` for notifications, `405` for `GET`/`DELETE` (no server stream, no session ID), no batches; a foreign `Origin` is `403`, an unsupported `MCP-Protocol-Version` `400`. Every message is authenticated: a missing token is `401` with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"` (RFC 9728 metadata: resource, grantable scopes, bearer in header, configured authorization servers); a REST agent token, a first-party session token, a forged, expired or revoked token is `401 invalid_token`. Every `tools/call` runs `admit_agent` with the tool's contract operation and scope: a missing scope is `403` with `error="insufficient_scope", scope="…"`; the service call then runs as the agent (member role, grant accounts, per-agent quota, unlisted or foreign accounts `not_found`). Tools call the service in-process: the token is never passed on. Served by `towhom-api` when `TOWHOM_MCP_PUBLIC_ORIGIN` is set ([self-hosting deployment](../self-hosting/deployment.md)).
- The consent screen shows tool scopes, mailboxes, allowed recipients and expiry. The tokens are agent grants (`audience: mcp`) a member issues first-party: in Developer settings (`POST /v1/agent-grants`) or through the OAuth flow below.
- P14.12 OAuth authorization-code flow (`service::mcp_oauth`, `agent-api/src/oauth.rs`; served when `TOWHOM_MCP_CONSENT_URL` is set, [self-hosting deployment](../self-hosting/deployment.md); otherwise `404` and no `authorization_servers` in the RFC 9728 metadata). This API is the authorization server (issuer = MCP public origin): `GET /.well-known/oauth-authorization-server` (RFC 8414: code flow, S256, public clients, `iss` in the response, grantable scopes); `POST /oauth/register` (RFC 7591, public clients only; the `client_id` is the registration itself, `twc_` + base64url of name and redirect URIs, so nothing is stored; redirect URIs `https://` or loopback `http://`, no fragment); `GET /oauth/authorize` (exact registered `redirect_uri`, PKCE S256, `state`, optional `scope` of grantable scopes and RFC 8707 `resource` = one of the two MCP endpoints) — a bad client or redirect URI is `400` and never redirects, a later refusal (`unsupported_response_type`, `invalid_request` without PKCE, `invalid_scope`, `invalid_target`) returns to the client with `state` and `iss`; an acceptable request goes `302` to the consent URL with `request=<id>` (pending 10 min, single use, in-process). Consent is first-party REST (`grants:manage`, never grantable): `GET /v1/mcp-authorizations/{id}` shows the client's claimed name, redirect URI, requested scopes, approvable scopes (none requested → every non-high-risk grantable scope; a high-risk scope only when requested by name) and expiry; `POST …/decide` `approve` issues the grant exactly like `createAgentGrant` (readable accounts else `404`, audited `agent_grant.issue`) and a one-time code (60 s) bound to client, redirect URI and challenge, `deny` issues nothing; the answer is the client redirect (`code` or `error=access_denied`, `state`, `iss`). `POST /oauth/token` (`authorization_code` + exact `client_id`, `redirect_uri`, `code_verifier`) answers the grant's token once (`Cache-Control: no-store`); the first attempt uses the code up. An unredeemed code leaves its grant visible and revocable in Developer settings. The consent screen of the web client is TODO P14.19.
- A second endpoint profile without write tools is offered for clients that cannot perform user confirmation: `/mcp/read-only` lists and serves no tool whose contract has `write: true`; `tools/list` on either profile shows only the tools the grant's scopes allow.
- Self-hosted instances may add a local stdio bridge with no privilege bypass ([self-hosting deployment](../self-hosting/deployment.md)): `agent_api::mcp::serve_stdio` runs the same dispatcher over newline-delimited JSON with the same token on every message; P14.12: `towhom-api mcp-stdio (--fake-provider | --real-providers) [--read-only]` runs it on stdin/stdout over the same database and service layer as the API process, with the `mcp` agent token from `TOWHOM_MCP_TOKEN_FILE` (or `TOWHOM_MCP_TOKEN`); diagnostics go to stderr only.

<sub>Blueprint §13.3</sub>

## Tools

| Tool | Semantics | Default permission |
|---|---|---|
| `mail.accounts.list` | Granted mailboxes only | read metadata |
| `mail.messages.list` / `mail.messages.get` | Paged; `relevant_text` by default | metadata / body scopes |
| `mail.search` | Scoped search with coverage | search |
| `mail.threads.get` / `mail.context.get` | Source refs + token budget; `mail.context.get` needs `mail:context` plus the representation's scope (`mail:metadata`, `mail:body` for `clean_text`/`relevant_text`, `mail:raw`; P14.14) | context + representation scope |
| `mail.attachments.get` | Metadata; explicit scoped download | attachments |
| `mail.drafts.create` / `.update` | Provider draft | draft |
| `mail.messages.reply` / `.send` | Creates a draft and an approval request; sends only after user approval | send (high-risk) + approval |
| `mail.messages.set_flags` / `.archive` | Non-destructive scoped mutation | modify |
| `mail.boxes.list` / `mail.boxes.query` | Smart boxes and their contents | boxes read |
| `mail.snooze.set` / `mail.followup.set` | Client-specific actions | modify |
| `mail.events.list` | Cursor-based event replay | events |
| `mail.webhooks.create` | Only with explicit endpoint scope | webhook manage |

- P14.04 serves `mail.search`, `mail.context.get`, `mail.drafts.create`, `mail.drafts.update`, `mail.messages.send`, `mail.messages.set_flags`, `mail.messages.archive`, `mail.boxes.list`, `mail.boxes.query`, `mail.snooze.set` and `mail.followup.set` (`contracts/mcp/<tool>.json`: operation, scope, `write`, `untrusted_output`, description, `inputSchema`; each tool shares its REST operation's scope and permission, checked by `agent-api/tests/contracts.rs`). Write tools take an explicit `idempotency_key`. `mail.messages.send` without `approval_id` saves the content as the draft's next revision and creates a pending approval (nothing is sent); with the `approval_id` of an approval a human approved it submits that revision once (`sendDraft` rule). Results carry `structuredContent.data`; email-derived output (`untrusted_output`) is labelled `untrusted: true` and the text starts with an untrusted-data notice; service refusals are tool errors (`isError: true`) with the contract error code. The draft tools carry no Bcc field: an agent names no blind recipients (I-08), and `mail.drafts.update` keeps the Bcc the member put on the draft exactly as the current copy has it (P12.24: `Service::update_draft` does this for every agent caller, REST `PATCH /v1/drafts/{id}` too, and refuses an agent-given Bcc); `mail.messages.send` with content keeps it the same way (`Service::request_approval`), so the revision the approval binds, and the preview the human approves, carry the member's Bcc; a To/Cc that repeats one of them is `bad_request`. P14.12 adds `mail.accounts.list` (`listAccounts`: the grant's accounts the member still holds, summaries only) and `mail.webhooks.create` (`createWebhook`: needs `webhooks:manage` and `events:read`, bound to the grant, secret answered once; a repeated key is `conflict`). The other tools (`mail.messages.list`/`.get`, `mail.threads.get`, `mail.events.list` over the P14.18 REST operations, `mail.attachments.get`, `mail.messages.reply`) are TODO P14.20.
- Representations (`relevant_text`, source refs, token budget, coverage) come from the canonical context builder in the [AI Gateway](../architecture/ai-gateway.md).
- `mail.messages.reply` / `.send` enforce the draft-only MVP (**I-08**): send requires the high-risk scope **and** per-action approval in the Approval queue (UX-16, [UX](../product/ux.md)); see [automation](../architecture/automation.md).
- Smart boxes: [smart boxes](../product/smart-boxes.md). Event replay and webhook creation: [webhooks](webhooks.md).

<sub>Blueprint §13.3</sub>

## High-risk scopes and tool descriptions

Destructive delete, forwarding attachments, new recipients and bulk send are separate high-risk scopes, not granted by default. Every tool description documents side effects, JSON Schema, output limits, failure modes and approval behavior. Email content is returned as untrusted data and labelled as such ([prompt-injection defense](../architecture/ai-gateway.md)).

Acceptance: E15 "Draft-only safety" and E16 "API / MCP / webhooks" in the [acceptance matrix](../quality/acceptance-matrix.md); cross-tenant negative tests for every tool (**I-09**).

<sub>Blueprint §13.3</sub>
