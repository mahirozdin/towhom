# MCP Server

> Last updated: 2026-12-13 — P14.04
> Source: blueprint §13.3 · Owner of: ToWhom's remote MCP server — transport, authorization, consent, endpoint profiles, tool catalogue and high-risk scopes

Related: [REST API](rest.md) · [webhooks](webhooks.md) · [automation and send safety](../architecture/automation.md) · [AI Gateway](../architecture/ai-gateway.md) · [ADR-0011 API contracts, scopes, approvals](../adr/0011-api-contracts-scopes-approvals.md)

The MCP server is one of the three surfaces (first-party UI, REST, MCP) that share one application service layer, one authorization implementation and one quota system (**I-11**). Agents reach user mail only through ToWhom's own MCP/REST — no Google Workspace MCP ([REST API — decisions](rest.md)). Tool contracts belong in `contracts/mcp/`.

## Transport, authorization and consent

- Remote MCP over Streamable HTTP with OAuth authorization (audience validation, no token passthrough to providers, authorization on every tool call).
- P14.02: agent grants carry one audience; an `mcp` token is valid only on the MCP server (`Service::authenticate_agent(token, Audience::Mcp)`), and every tool call checks its scope with the same rule as REST (`tenancy::scopes::check_agent_scope`, [agent grants and scopes](rest.md#agent-grants-and-scopes)).
- P14.04 (`backend/crates/agent-api/src/mcp.rs`): stateless Streamable HTTP (protocol `2025-06-18`, `2025-03-26` accepted): one `POST` per JSON-RPC message answered with one `application/json` response, `202` for notifications, `405` for `GET`/`DELETE` (no server stream, no session ID), no batches; a foreign `Origin` is `403`, an unsupported `MCP-Protocol-Version` `400`. Every message is authenticated: a missing token is `401` with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"` (RFC 9728 metadata: resource, grantable scopes, bearer in header, configured authorization servers); a REST agent token, a first-party session token, a forged, expired or revoked token is `401 invalid_token`. Every `tools/call` runs `admit_agent` with the tool's contract operation and scope: a missing scope is `403` with `error="insufficient_scope", scope="…"`; the service call then runs as the agent (member role, grant accounts, per-agent quota, unlisted or foreign accounts `not_found`). Tools call the service in-process: the token is never passed on. Served by `towhom-api` when `TOWHOM_MCP_PUBLIC_ORIGIN` is set ([self-hosting deployment](../self-hosting/deployment.md)).
- The consent screen shows tool scopes, mailboxes, allowed recipients and expiry. The tokens are agent grants (`audience: mcp`) a member issues first-party (`POST /v1/agent-grants`); the OAuth authorization-code endpoint for MCP clients and its consent screen are TODO P14.12.
- A second endpoint profile without write tools is offered for clients that cannot perform user confirmation: `/mcp/read-only` lists and serves no tool whose contract has `write: true`; `tools/list` on either profile shows only the tools the grant's scopes allow.
- Self-hosted instances may add a local stdio bridge with no privilege bypass ([self-hosting deployment](../self-hosting/deployment.md)): `agent_api::mcp::serve_stdio` runs the same dispatcher over newline-delimited JSON with the same token on every message; its `towhom-api` command is TODO P14.12.

<sub>Blueprint §13.3</sub>

## Tools

| Tool | Semantics | Default permission |
|---|---|---|
| `mail.accounts.list` | Granted mailboxes only | read metadata |
| `mail.messages.list` / `mail.messages.get` | Paged; `relevant_text` by default | metadata / body scopes |
| `mail.search` | Scoped search with coverage | search |
| `mail.threads.get` / `mail.context.get` | Source refs + token budget | context / body |
| `mail.attachments.get` | Metadata; explicit scoped download | attachments |
| `mail.drafts.create` / `.update` | Provider draft | draft |
| `mail.messages.reply` / `.send` | Creates a draft and an approval request; sends only after user approval | send (high-risk) + approval |
| `mail.messages.set_flags` / `.archive` | Non-destructive scoped mutation | modify |
| `mail.boxes.list` / `mail.boxes.query` | Smart boxes and their contents | boxes read |
| `mail.snooze.set` / `mail.followup.set` | Client-specific actions | modify |
| `mail.events.list` | Cursor-based event replay | events |
| `mail.webhooks.create` | Only with explicit endpoint scope | webhook manage |

- P14.04 serves `mail.search`, `mail.context.get`, `mail.drafts.create`, `mail.drafts.update`, `mail.messages.send`, `mail.messages.set_flags`, `mail.messages.archive`, `mail.boxes.list`, `mail.boxes.query`, `mail.snooze.set` and `mail.followup.set` (`contracts/mcp/<tool>.json`: operation, scope, `write`, `untrusted_output`, description, `inputSchema`; each tool shares its REST operation's scope and permission, checked by `agent-api/tests/contracts.rs`). Write tools take an explicit `idempotency_key`. `mail.messages.send` without `approval_id` saves the content as the draft's next revision and creates a pending approval (nothing is sent); with the `approval_id` of an approval a human approved it submits that revision once (`sendDraft` rule). Results carry `structuredContent.data`; email-derived output (`untrusted_output`) is labelled `untrusted: true` and the text starts with an untrusted-data notice; service refusals are tool errors (`isError: true`) with the contract error code. The other tools (`mail.accounts.list`, `mail.messages.list`/`.get`, `mail.threads.get`, `mail.attachments.get`, `mail.messages.reply`, `mail.events.list`, `mail.webhooks.create`) are TODO P14.12.
- Representations (`relevant_text`, source refs, token budget, coverage) come from the canonical context builder in the [AI Gateway](../architecture/ai-gateway.md).
- `mail.messages.reply` / `.send` enforce the draft-only MVP (**I-08**): send requires the high-risk scope **and** per-action approval in the Approval queue (UX-16, [UX](../product/ux.md)); see [automation](../architecture/automation.md).
- Smart boxes: [smart boxes](../product/smart-boxes.md). Event replay and webhook creation: [webhooks](webhooks.md).

<sub>Blueprint §13.3</sub>

## High-risk scopes and tool descriptions

Destructive delete, forwarding attachments, new recipients and bulk send are separate high-risk scopes, not granted by default. Every tool description documents side effects, JSON Schema, output limits, failure modes and approval behavior. Email content is returned as untrusted data and labelled as such ([prompt-injection defense](../architecture/ai-gateway.md)).

Acceptance: E15 "Draft-only safety" and E16 "API / MCP / webhooks" in the [acceptance matrix](../quality/acceptance-matrix.md); cross-tenant negative tests for every tool (**I-09**).

<sub>Blueprint §13.3</sub>
