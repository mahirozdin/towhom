# Webhook Events

> Last updated: 2026-12-09 — P8.04
> Source: blueprint §13.4 · Owner of: webhook event types, event payload envelope, delivery guarantees, signatures, endpoint SSRF protection and retries

Related: [REST API](rest.md) (`/v1/webhooks`, `/v1/events`) · [MCP server](mcp.md) (`mail.events.list`, `mail.webhooks.create`) · [automation](../architecture/automation.md) · [ADR-0011 API contracts, scopes, approvals](../adr/0011-api-contracts-scopes-approvals.md)

Webhooks are available on every plan, free, with plan-based rate limits ([REST API — decisions](rest.md)). Event schemas belong in `contracts/event-schemas/`.

## Event types

| Event type |
|---|
| `message.received` |
| `message.classified` |
| `message.updated` |
| `message.deleted` |
| `message.sent` |
| `message.submission_failed` |
| `thread.updated` |
| `thread.reply_received` |
| `account.sync_state_changed` |
| `grant.revoked` |
| `approval.requested` |
| `approval.decided` |
| `automation.completed` |
| `automation.blocked` |
| `box.updated` |

- Payloads carry minimal metadata, never body or attachment (**I-06**).
- `message.sent` means provider submission confirmed, not recipient delivery.
- `automation.*` events relate to post-MVP auto-send policies ([automation](../architecture/automation.md)); `approval.*` events relate to the Approval queue (UX-16, [UX](../product/ux.md)).

<sub>Blueprint §13.4</sub>

## Payload

```json
{
  "id": "evt_01",
  "type": "message.classified",
  "schema_version": 1,
  "occurred_at": "2026-12-01T09:00:00Z",
  "account_id": "acc_01",
  "sequence": 412,
  "data": {"message_id": "msg_01", "revision": 7, "important": true, "categories": ["business"]}
}
```

<sub>Blueprint §13.4</sub>

## Delivery

- At-least-once delivery, stable event ID, best-effort per-account ordering, consumer dedupe and replay (replay via `GET /v1/events` / `mail.events.list`).
- Timeouts, jittered retries, dead letter, delivery log, manual replay.
- Scopes are re-checked before each delivery.
- An endpoint limited to accounts names them in `filters.account_ids` (array of account IDs). Disconnecting an account removes it from every endpoint's list; an endpoint left with an empty list is disabled, never widened to all accounts (P8.04, [connect and disconnect](rest.md#connect-and-disconnect)).

## Signature and endpoint validation

- HMAC-SHA256 over timestamp + raw body with a per-endpoint secret.
- Endpoint validation challenge.

## SSRF protection

- No private, loopback, link-local or metadata IPs on the official cloud.
- DNS re-resolution and redirect guard.
- Private endpoints are an explicit operator opt-in on self-hosted.

The shared SSRF control is in the [threat model](../security/threat-model.md).

Acceptance: E16 "API / MCP / webhooks" (retries and replay work) in the [acceptance matrix](../quality/acceptance-matrix.md); webhook replay is part of the security tests in [testing](../quality/testing.md).

<sub>Blueprint §13.4</sub>
