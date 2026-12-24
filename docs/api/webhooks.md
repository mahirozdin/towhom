# Webhook Events

> Last updated: 2026-12-24 — P20.10
> Source: blueprint §13.4 · Owner of: webhook event types, event payload envelope, delivery guarantees, signatures, endpoint SSRF protection and retries

Related: [REST API](rest.md) (`/v1/webhooks`, `/v1/events`) · [MCP server](mcp.md) (`mail.events.list`, `mail.webhooks.create`) · [automation](../architecture/automation.md) · [ADR-0011 API contracts, scopes, approvals](../adr/0011-api-contracts-scopes-approvals.md)

Webhooks are available on every plan, free, with plan-based rate limits ([REST API — decisions](rest.md)). The event schema is [`contracts/event-schemas/webhook-event.v1.schema.json`](../../contracts/event-schemas/webhook-event.v1.schema.json) (envelope, type list, per-type `data`, metadata only).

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

## Implementation (P14.05, P14.13, P14.22)

`events::webhooks` (envelope, signature, secrets, challenge, retry schedule), `storage::webhook_outbox` (the outbox writer every emitter shares, content-free `WebhookData`), `service::webhooks` (endpoints, delivery), `service::webhook_http` (transport), `towhom-api` `webhooks` module (configuration, delivery and retention loops); migrations `20261213190500_webhooks`, `20261218090000_webhook_event_retention`.

- **Endpoints** (`GET/POST /v1/webhooks`, `DELETE /v1/webhooks/{id}`, `POST /v1/webhooks/{id}/rotate-secret`; scope `webhooks:manage`, every role): an endpoint belongs to the caller's membership. Body: `url` (`https`; plain `http` only where the self-hosted operator allows it), `event_types` (1–15 of the table above), optional `account_ids` (1–50 accounts the caller can read, else `404`). An agent needs `webhooks:manage` **and** `events:read`; its endpoint is bound to its grant (`agent_grant_id`) and it lists and manages only its own. The URL is stored field-encrypted (`url_enc`) and answered to its owner only.
- **Challenge**: before anything is stored the backend POSTs `{"type":"webhook.challenge","challenge":"<random>"}` (signed with the new secret); the endpoint answers `2xx` with the challenge as the whole body or as `{"challenge":"…"}`. Anything else — no echo, a redirect (never followed), a refused target — is `400` without saying why; nothing is stored.
- **Secret**: `whsec_<base64url>`, answered once on create and rotate. It is derived (HMAC-SHA256 under the operator's webhook root key over organization, endpoint and generation), never stored; the database holds `secret_ref = gen:<n>`. Rotation moves to `gen:<n+1>`; the previous secret keeps signing next to the new one for 24 h.
- **Signature**: `ToWhom-Signature: t=<unix s>,v1=<hex>[,v1=<hex>]`, each `v1` = HMAC-SHA256(secret, `<t>.` + raw body), new secret first. Also `ToWhom-Event-Id` (dedupe key) and `ToWhom-Delivery-Id`. Consumers accept any matching `v1` within 5 min (`events::webhooks::verify` is the reference).
- **Outbox**: an event is written in the tenant transaction of its change (`webhook_events`) with one `pending` delivery per enabled, verified endpoint subscribed to the type (and not limited to other accounts; an account-less event only to its member's endpoints). Emitters (each in the transaction of its change):
  - sync store (`provider-sync` `PgSyncStore`): `message.received` `{message_id, thread_id, revision}` for mail that arrived through the provider's delta, plus `thread.reply_received` when the conversation already held live mail — the initial snapshot (and a re-snapshot) is existing mail and is not announced as received, so connecting an account never replays its history; `message.updated` `{message_id, revision}` (flags, folders, thread move, thread merge; also a move made through ToWhom, which keeps the `message_id`, P20.10); `message.deleted` `{message_id}`; `thread.updated` `{thread_id, revision}` whenever a conversation gains, loses or swaps a message;
  - send store (`PgSendStore`): `message.sent` `{operation_id, draft_id}` on provider acceptance (submission confirmed, not delivery) and when a send with an unknown outcome is found in Sent; `message.submission_failed` `{operation_id, draft_id, error_code}` on `permanent` or `unknown_outcome` (code = the result code, else the state); retries, pauses and cancels send nothing;
  - classification commit and override (`decision-engine` `announce_priority`): `message.classified` `{message_id, revision, important}` to the deciding member's endpoints only; a `pending` row sends nothing (categories are not sent yet);
  - every change of an account's `connection_state` after the connect (`service::accounts::set_connection_state`, P20.13, [ADR-0033](../adr/0033-mailbox-credential-renewal.md)): `account.sync_state_changed` `{state}` beside the feed's `account.updated` change. The worker writes `connected`, `degraded` and `auth_required` ([connection state](../architecture/sync.md#sync-worker-wiring-p814)); a mailbox OAuth (re)connect and a renewed password write `pending`;
  - smart boxes: `box.updated` `{box_id, revision}` to the owner's endpoints on create, confirm/edit, delete and a rescoring run that committed scores;
  - `grant.revoked` (revoke, to the grant's member), `approval.requested`, `approval.decided` (P14.05).
  - `automation.*` stay unemitted: automations are draft-only in the MVP and post-MVP auto-send does not exist.
- **Written only when read** (P14.22): owner decision KR43 — an event is skipped only when its organization has no enabled webhook endpoint **and** no live agent grant (not revoked, not expired) holding `events:read`, so agent replay (`GET /v1/events`, `mail.events.list`) keeps working without a webhook while most personal organizations write nothing; `emit` then answers `None`. A member's own session is deliberately not a reader here: in an organization with neither, `GET /v1/events` answers `200` with no new events, and the contract (`listEvents`) says so (KARAR review r1). The rule limits recording only: events recorded while a reader existed stay replayable to every member they are visible to for the 30-day retention, also after the endpoint is deleted or disabled and the grant revoked (P14.29; test `retained_events_replay_after_the_last_reader_is_gone` in `backend/crates/server-api/tests/webhooks.rs`).
- **Sequence is commit order** (P14.26): `sequence` is re-assigned at commit by a deferred trigger (`towhom_webhook_event_commit_sequence`) under a per-organization transaction advisory lock, so within an organization ascending `sequence` is commit order and the replay cursor never passes an event that commits later (a transaction that wrote first but committed last used to be skipped for good). Gaps stay allowed; the lock is held only during the commit; other organizations never wait. Test: `backend/crates/storage/tests/webhook_event_order.rs`.
- **Retention** (P14.22): `towhom_webhook_prune` (cross-tenant, owned by `towhom_job_scheduler`; `towhom_app` holds no `DELETE` on `webhook_events`) deletes finished deliveries (`delivered`, `dead`, `skipped`) and then events older than 30 days, the replay window (the function itself refuses a cutoff inside that window and a missing or out-of-range batch size, since `towhom_app` can execute it directly); an event keeps living while it still has an unfinished delivery (`pending`, `failed`, `delivering`). Every API process runs it (`Service::prune_webhook_history`, 1,000 rows per round, rounds back to back while full, hourly otherwise), whether or not webhook delivery is configured.
- **Delivery** (`Service::deliver_due_webhooks`): `towhom_webhook_claim` leases due deliveries across tenants (2 min lease); each is handled in its organization's tenant transaction. Right before the POST the scope is re-checked — endpoint enabled, member and user active, the creating agent grant live with `events:read` and listing the account, the member still holding a live grant on the event's account, the endpoint's own account list and types — else the delivery is `skipped` (`scope_revoked`), never retried. No transaction is held during the POST; 10 s deadline. `2xx` → `delivered`; otherwise `failed` with jittered backoff (30 s doubling, max 6 h, ±20 %), `dead` after 8 attempts. An expired lease is claimed again (at-least-once). One delivery's error never aborts the claimed batch (P14.17): it is recorded on that row — an unreadable endpoint or event row (e.g. a corrupt `url_enc`) is `dead` at once (`unreadable_webhook`), any other error `failed` (`internal_error`) on the same retry schedule — and the rest of the batch goes on; only an error recording it (database unavailable) ends the run.
- **Log and replay** (`GET /v1/webhooks/{id}/deliveries`, `POST …/deliveries/{delivery_id}/replay`): the newest 100 deliveries with state, attempts, last HTTP status, next attempt and a machine error code (`http_status`, `network_error`, `target_refused`, `scope_revoked`, `attempts_exhausted`, `unreadable_webhook`, `internal_error`); never a payload, URL or answer body. Replay re-queues a `delivered`, `dead` or `skipped` delivery at once with fresh attempts and the same event ID; a pending or in-flight one is `409`.
- Create, rotate, replay and delete are audited (`webhook.*`, never the URL or secret). Without webhook delivery configured, create and rotate answer `503`.
- **Composition root** (P14.13): `TOWHOM_WEBHOOK_ROOT_KEY_FILE` (+ the self-hosted opt-ins `TOWHOM_WEBHOOK_PRIVATE_NETWORKS`, `TOWHOM_WEBHOOK_ALLOW_HTTP`; [deployment](../self-hosting/deployment.md#api-process-configuration)) enables webhooks on a `--real-providers` API process: keyring from the root key, the guarded transport, and a delivery loop in every API process (100 per round, 2 s pause when idle, doubling backoff up to 1 min when the database fails) until shutdown.
- Tests: `backend/crates/server-api/tests/webhooks.rs` (real local receiver through the guarded transport; P14.13 `box.updated` end to end), unit tests in `events::webhooks`, `service::webhooks` and `storage::webhook_outbox`; P14.13 emitters in `backend/crates/provider-sync/tests/webhook_events.rs` (sync), `provider-sync/tests/send.rs` (send), `decision-engine/tests/webhook_classified.rs`, `server-api/tests/mailbox_oauth.rs` (account state); P14.22 skip and retention in `backend/crates/storage/tests/webhook_retention.rs`; configuration and the process's delivery loop in `backend/bin/api/tests/root.rs`.

## SSRF protection

- No private, loopback, link-local or metadata IPs on the official cloud.
- DNS re-resolution and redirect guard.
- Private endpoints are an explicit operator opt-in on self-hosted.
- P14.05: every delivery and challenge resolves the URL afresh through `egress::EgressGuard` (`service::webhook_http`); no redirect is followed.

The shared SSRF control is in the [threat model](../security/threat-model.md).

Acceptance: E16 "API / MCP / webhooks" (retries and replay work) in the [acceptance matrix](../quality/acceptance-matrix.md); webhook replay is part of the security tests in [testing](../quality/testing.md).

<sub>Blueprint §13.4</sub>
