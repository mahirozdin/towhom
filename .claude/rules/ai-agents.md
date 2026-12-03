---
paths:
  - "backend/crates/ai-gateway/**"
  - "backend/crates/agent-api/**"
  - "backend/crates/events/**"
  - "contracts/mcp/**"
  - "contracts/policy-schema/**"
---
# AI, agents & webhooks — critical path

- **K1 extra gate:** `npm run verify:task -- <path>` plus the prompt-injection red-team suite (`tests/injection-suite/`),
  scope + cross-tenant negative tests for every endpoint and tool (E16, E17) and the draft-only test E15
  (wired in TODO P13/P14).
- **Invariants:** I-08 (MVP draft-only, approvals required), I-11 (one service, authz, quota layer).
- **Must:**
  - Request order: auth, entitlement, consent, org policy, scope → context with token estimate → reserve budget
    (managed only) → invoke with timeout/cancel, validate output schema → settle/release → return output + sources.
  - Every prompt separates trusted instructions from untrusted content; model output is a structured candidate
    checked by a typed schema and the deterministic policy engine; applying it is a separately authorized step.
  - An approval is bound to the exact payload/draft hash, account, recipients, action and expiry; any change
    invalidates it; revocation and budget are re-checked immediately before sending.
  - `mail.messages.reply` / `.send` create a draft + approval request; send happens only after user approval
    (UX-16); approvals are decided first-party only.
  - MCP: OAuth with audience validation, authorization on every tool call, no token passthrough; email content is
    returned labelled as untrusted data.
  - Webhooks: HMAC-SHA256 over timestamp + raw body with a per-endpoint secret, validation challenge, scopes
    re-checked before each delivery, minimal metadata payloads.
  - SSRF guard on webhook and BYOK/custom-model URLs: no private, loopback, link-local or metadata IPs, DNS
    re-resolution, redirect guard; private targets only by explicit self-hosted operator opt-in.
  - Audit actor, policy revision, source message IDs, model ID, outcome, approval ref — never prompt or body.
- **Never:**
  - Let a model call tools or send directly; in MVP nothing sends, deletes, moves or archives without a human action.
  - Send context to another provider when a manually selected model fails; mix accounts in one context by default.
  - Auto-load images or links from model output; persist prompts, responses, summaries or embeddings on the backend.
  - Give MCP/REST its own authorization, quota or service path; integrate or proxy Google Workspace MCP.
  - Grant destructive delete, attachment forwarding, new recipients or bulk send by default.
- **Traps:**
  - Inbound mail, HTML, attachments, quoted text and tool output are untrusted data — injected mail must never
    change recipients.
  - `accepted` ≠ delivered; `message.sent` = provider submission confirmed, not recipient delivery.
  - Webhooks are at-least-once with best-effort per-account ordering: stable event IDs, consumer dedupe, replay.
  - AI search returns `searched_scope` and `coverage`; never claim "all mail" on a partly covered archive.
  - Uncertain risk classification fails closed; automated-to-automated replies are off by default (RFC 3834).
- **Detail:**
  - [AI gateway](../../docs/architecture/ai-gateway.md) ([prompt-injection defense](../../docs/architecture/ai-gateway.md#prompt-injection-defense--design),
    [request lifecycle](../../docs/architecture/ai-gateway.md#request-lifecycle-and-credits)) ·
    [Automation](../../docs/architecture/automation.md)
  - [REST](../../docs/api/rest.md) · [MCP](../../docs/api/mcp.md) · [Webhooks](../../docs/api/webhooks.md) ·
    [Threat model](../../docs/security/threat-model.md#threat-model)
  - [ADR-0011](../../docs/adr/0011-api-contracts-scopes-approvals.md) · [ADR-0010](../../docs/adr/0010-tenancy-roles-policy-audit.md)
