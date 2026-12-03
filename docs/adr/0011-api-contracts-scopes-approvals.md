# ADR-0011: API contracts, scopes, event schemas, approval and automation safety

- **Status:** Accepted
- **Date:** 2026-12-03
- **Sources:** blueprint §12.1–12.3, §13.1–13.4, §11.5, §3.3 (UX-15, UX-16), §18.1, §19.3 (ADR-011); owner decisions D-13, D-16
- **Invariants:** I-08, I-11, I-16

## Context

- ToWhom positions itself as an auditable gateway for AI agents. REST, MCP and webhooks are on every plan,
  and agents act on real mailboxes, so a bypass of policy or a silent send is the costliest failure
  ([vision and scope](../product/vision-and-scope.md)).
- Inbound mail is untrusted data that can carry prompt-injection attempts; model output must never be able to
  send or call tools directly ([AI gateway](../architecture/ai-gateway.md), blueprint §11.5).
- v1.0 allowed user-authorized auto-reply; v2.0 narrows MVP to draft-only (D-16) and keeps agent access
  exclusive to ToWhom's own interfaces (D-13).
- Three surfaces (first-party UI, REST, MCP) plus generated TypeScript and Rust clients drift unless one
  contract is authoritative.

## Decision

Detail: [REST API](../api/rest.md), [MCP server](../api/mcp.md), [webhooks](../api/webhooks.md),
[automation and send safety](../architecture/automation.md).

- **[DECISION]** REST API, MCP server and webhooks are available on every plan, free, with plan-based rate
  limits.
- **[DECISION]** Agents reach user mail only through ToWhom's own MCP/REST. No Google Workspace MCP or other
  provider-side agent interface is integrated or proxied.
- **[DECISION]** First-party UI, REST and MCP share one application service layer, one authorization
  implementation and one quota system (I-11).
- **[DESIGN] Contract first.** `contracts/openapi.yaml` is the source of truth; TypeScript and Rust clients are
  generated and version-pinned, never hand-edited (I-16). `/v1` is the stable namespace; changes are additive
  and backward compatible. Event schemas live in `contracts/event-schemas/`, MCP tool schemas in
  `contracts/mcp/`, policy schemas in `contracts/policy-schema/`.
- **Scopes.** Every endpoint and tool requires a named scope; destructive delete, forwarding attachments, new
  recipients and bulk send are separate high-risk scopes, not granted by default. Approval decisions are
  first-party only.
- **MCP.** Remote Streamable HTTP with OAuth (audience validation, no token passthrough to providers,
  authorization on every tool call); a second profile without write tools; an optional self-hosted stdio
  bridge with no privilege bypass. Email content is returned as untrusted data and labelled as such.
- **Webhooks.** Versioned events (`schema_version`), at-least-once delivery, stable event ID, HMAC-SHA256
  signatures, minimal metadata — never body or attachment. `message.sent` means provider submission
  confirmed, not delivery; `accepted` never means delivered.
- **[DECISION] MVP is draft-only (I-08).** Internal AI never sends, deletes, moves or archives on its own.
  External agents can create drafts within their grant; send, new recipients and destructive changes need a
  high-risk scope **and** per-action user approval in the Approval queue (UX-16).
- **Approval binding.** An approval token is bound to the exact draft hash, account, recipients, action and
  expiry; any change invalidates it. Revocation and budget are re-checked immediately before sending.
- **[DECISION] Post-MVP auto-send** is limited to a fixed template sent to allowlisted recipients under a
  deterministic policy, explicitly enabled per policy; every policy has a version, expiry, pause and kill
  switch.
- **[DESIGN] Injection defense.** Model output is a structured candidate validated by typed schema and a
  deterministic policy engine; the model can never call tools or send directly; recipient guard;
  cross-account context forbidden by default.

## Alternatives

- **Google Workspace MCP / provider-side agent interfaces** — rejected (D-13, §0.2 removed list).
- **Separate service layer or authorization for MCP/REST** — rejected: anything outside the shared layer can
  bypass policy and quota.
- **User-authorized auto-reply in MVP (v1.0)** — rejected for MVP (D-16); auto-send is post-MVP only.
- **Hand-written API clients** — rejected: drift between contract, TypeScript and Rust.
- **General-purpose agent runtime** — out of scope (blueprint §1.5).

## Consequences

- Every agent send waits for a human in MVP; agent workflows that need autonomous sending are not served.
- MCP clients that cannot perform user confirmation get only the read-only profile.
- Webhook consumers must dedupe and tolerate replay and best-effort ordering.
- Prompt injection through email content remains a High risk ([risks](../reference/risks.md)), mitigated by
  draft-only and approvals, not eliminated.

## Enforcement

- Acceptance tests **E15** (draft-only safety) and **E16** (API / MCP / webhooks, cross-tenant denied) —
  [acceptance matrix](../quality/acceptance-matrix.md); wired in `TODO.md` P14, full run in P17.
- Architecture test for I-11 (UI, REST and MCP reach mail only through the one service layer) and the
  generated-code drift check for I-16 are wired in `TODO.md` P4 (Foundation gate wiring).
- The prompt-injection red-team suite is a gate inside `verify:batch` (see
  [ADR-0018](0018-ci-self-hosted-manual-local-merge-gate.md)), wired in `TODO.md` P13.
- Critical paths: `backend/crates/{ai-gateway,agent-api,events}/**`, `contracts/mcp/**`,
  `contracts/policy-schema/**` → `.claude/rules/ai-agents.md`; `contracts/**` → `.claude/rules/contracts.md`.
