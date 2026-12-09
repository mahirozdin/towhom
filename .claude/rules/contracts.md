---
paths:
  - "contracts/**"
---
# Contracts — critical path

- **K1 extra gate:** `npm run verify:task -- contracts` plus the generated-code drift check `npm run contracts:check` (I-16;
  runs in K1 and every K2 since P4.07)
  and `npm run docs:check` (the matching `docs/api/*` page changes in the same commit).
- **Invariants:** I-16 (OpenAPI is the source of truth).
- **Must:**
  - Change `contracts/openapi.yaml` first, then regenerate the TypeScript and Rust clients (version-pinned) in the
    same commit.
  - `/v1` is stable: only additive, backward-compatible changes; anything else is an ADR with an announced
    deprecation window.
  - Conventions: UUID operation/event IDs, RFC 3339 UTC, opaque cursors, streaming for bodies and attachments,
    `X-Request-Id`, `Idempotency-Key` on mutations, conditional revision/ETag.
  - Typed JSON errors `{"error": {"code", "message", "retryable", "request_id"}}`; status mapping `429 Retry-After`,
    `409 conflict`, `410 cursor_expired`, `422 invalid_policy`, `403 scope_required`, `503 provider_unavailable`.
  - Every endpoint names its scope; every MCP tool documents side effects, JSON Schema, output limits, failure
    modes and approval behavior.
  - Event schemas carry `schema_version`; webhook payloads carry minimal metadata only.
  - Box filters are an allowlisted, type-validated AST with nesting and predicate limits; `view_only` is the only
    box action.
- **Never:**
  - Hand-edit generated clients (`apps/client/src/generated/`).
  - Add a raw SQL endpoint or a generic HTTP proxy.
  - Expose provider credentials or provider cursors; reveal the existence of ungranted accounts.
  - Put a body or attachment in an event or webhook payload.
  - Allow user-supplied regex or code in box or policy schemas.
- **Traps:**
  - `accepted` never means delivered (`provider_confirmed: false` until reconciled).
  - Same idempotency key + different payload → `409`.
  - `change_seq` has gaps; clients follow `next_cursor`, never assume +1.
  - Official apps support the current and previous API minor version [PROPOSED]: a
    change must keep the previous minor working.
- **Detail:**
  - [API conventions](../../docs/api/rest.md#api-conventions--design) ·
    [Endpoint map](../../docs/api/rest.md#endpoint-map) · [MCP](../../docs/api/mcp.md) ·
    [Webhooks](../../docs/api/webhooks.md)
  - [Monorepo layout](../../docs/development/conventions.md#monorepo-layout) ·
    [Doc protocol](../../docs/development/doc-protocol.md)
  - [ADR-0011](../../docs/adr/0011-api-contracts-scopes-approvals.md)
