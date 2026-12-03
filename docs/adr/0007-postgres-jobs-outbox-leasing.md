# ADR-0007: PostgreSQL jobs/outbox, at-least-once consistency, connection-manager leasing

- **Status:** Accepted (design)
- **Date:** 2026-12-03
- **Sources:** blueprint §5.4, §5.5, §5.6, §8.3, §9.4, §13.4, §16.2, §20.3
- **Invariants:** I-06, I-09

## Context

The backend keeps long-lived provider connections for every connected mailbox, reacts to lossy change hints, classifies
every message and fans out events to WebSocket, push and webhooks ([deployment topology](../architecture/overview.md#deployment-topology)).
It must never lose a change, never let two workers drive the same mailbox, and never put a body into a queue (I-06,
[ADR-0005](0005-server-side-sync-and-credential-vault.md)). The scale of long-lived connections is a High risk
([risks](../reference/risks.md)); capacity numbers are illustrative until measured ([capacity and cost](../benchmarks/capacity-and-cost.md)).

## Decision

**[DESIGN]** ([technology selection](../architecture/overview.md#technology-selection),
[real-time, reconciliation and idempotency](../architecture/sync.md#real-time-reconciliation-and-idempotency)):

- **PostgreSQL durable outbox and leased jobs first; a broker only if measurements demand it.** Optional Redis is for
  caching/rate limiting only, never a source of truth.
- Modular monolith with separate stateless `api` and `worker` processes (connection manager, sync, decision engine client,
  events, AI). The decision model runs as a warm pool. Sharding and partitioning are decided only from measurements.
- **Job record** `{tenant, account, cursor_hint, attempt, not_before, priority, lease_until}`; per-account coalescing; states
  `ready / running / retry / done / dead`; jittered exponential backoff; provider `Retry-After` respected. Jobs carry IDs and
  pointers only. Dead-letter rows hold only IDs and redacted errors. Retries re-fetch the body; a body is never written to a queue.
- **Atomic commits:** cursor advance is atomic with the metadata and `change_log` event commit (one transaction).
  Classification commits separately and only if `message_revision` and `model_version` still match; stale results are discarded.
- **At-least-once everywhere:** notification payloads are hints; duplicate, out-of-order and lost events are normal; consumers
  dedupe by stable event ID. Webhooks are at-least-once with best-effort per-account ordering ([webhooks](../api/webhooks.md)).
- **Connection-manager leasing:** workers own account leases with fencing epochs (`sync_states.lease_epoch`) so two workers
  never drive the same mailbox; reconnect with backoff; per-account and per-provider connection limits respected.
- **Priority lanes:** incoming/interactive > catch-up > history backfill and custom-box rescoring; fair-share scheduling;
  circuit breakers isolate provider outages; autoscaling on queue age and utilization with a warm minimum pool.
- Job records carry the tenant; like every tenant-owned table, the job, event and sync-state tables carry
  `organization_id` (I-09); schema (`jobs`, `change_log`, `sync_states`, `operation_dedupe`): [data model](../architecture/data-model.md).

## Alternatives

- **A dedicated message broker from day one.** Deferred: added only if measurements demand it.
- **Redis (or any cache) as a source of truth.** Rejected: Redis is optional and limited to caching/rate limiting.
- **Unfenced leases / multiple workers per mailbox.** Rejected: fencing epochs guarantee a single driver per mailbox.
- **Exactly-once messaging.** Not assumed; at-least-once plus idempotency and dedupe is the contract
  ([ADR-0006](0006-canonical-ids-threading-sync-protocol.md)).

## Consequences

- PostgreSQL carries metadata, jobs and events; DB locks and queue age/depth are monitored ([observability](../operations/observability.md)).
- Every consumer must be idempotent; duplicates are normal.
- Re-fetching bodies on retry costs provider traffic in exchange for no body persistence.
- Under overload, free classification degrades to visible delay, never silent disablement; new mail stays prioritized.
- Accepted Medium risk: free-tier cost of connections + inference per mailbox.

## Enforcement

- Database tests ([testing](../quality/testing.md)): fresh and upgrade migrations, transactional outbox consistency, RLS
  cross-tenant negative tests (I-09, E17).
- Sync chaos tests (`tests/chaos/`): worker crash between commit and ack, expired lease, stale cursor, network loss after a side effect.
- Acceptance tests: **E05** (no missed new message), **E06** (classification overload: new mail prioritized, pending visible),
  **E07** (all devices off), **E08** (no body in queues — I-06).
- Load tests (`tests/load/`) validate the capacity model and the "broker only if measurements demand it" decision.
- Phase wiring (TODO): jobs/outbox/events in P5; connection manager in P8; load/chaos and E05–E08 in P17.
