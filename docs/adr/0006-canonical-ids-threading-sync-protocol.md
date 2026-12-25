# ADR-0006: Canonical message IDs, threading, draft and sync protocol

- **Status:** Accepted (design)
- **Date:** 2026-12-03
- **Extended by:** [ADR-0031](0031-gmail-one-message-one-row.md) (2026-12-24): Gmail copies are one message; a moved message keeps its row; the sent mail has its own
  Message-ID
- **Sources:** blueprint §7.1, §7.5, §7.6, §8.1–8.6, §13.2, §0.3, §20.3
- **Invariants:** I-03, I-06, I-08

## Context

v1.0 had Gmail REST and Microsoft Graph adapters with provider-native IDs; v2.0 uses IMAP/SMTP and JMAP only
([ADR-0009](0009-provider-presets-and-auth.md), [decision log](../reference/decisions.md)). IMAP identity is fragile
(sequence numbers, UIDVALIDITY changes, non-unique Message-IDs), notifications are lossy hints, SMTP cannot guarantee
exactly-once delivery, and clients are offline-capable caches with optimistic actions on several devices. IMAP sync
correctness across providers is a High risk ([risks](../reference/risks.md)).

## Decision

**[DESIGN]** Detail lives in [providers](../architecture/providers.md) and [sync](../architecture/sync.md).

- **Canonical adapter contract:** one `ProviderAdapter` trait (`capabilities`, `bootstrap`, `changes`, `fetch_message`,
  `search`, `apply`, `submit`) with a capability model; the UI and automation never pretend an unsupported capability exists.
  Error taxonomy: `unauthorized`, `permission_denied`, `rate_limited`, `cursor_invalid`, `not_found`, `conflict`,
  `transient`, `unsupported`, `ambiguous_submission`, `message_too_large` (P21.06), `permanent`.
- **Canonical IDs:** provider IDs are opaque; an email address is never a primary key. IMAP key
  `(account, mailbox, uidvalidity, uid)`, Gmail additionally keyed by `X-GM-MSGID`; sequence numbers are never persistent IDs.
  A UIDVALIDITY change triggers a scoped re-map of that folder and a review of pending optimistic actions. RFC Message-ID is
  not assumed unique. JMAP state strings are opaque; `cannotCalculateChanges` triggers a controlled snapshot.
- **Threading:** provider thread ID first (Gmail `X-GM-THRID`, JMAP `threadId`), then `References` / `In-Reply-To` /
  `Message-ID`; normalized subject only as a low-confidence fallback. Threads are never merged across accounts.
- **Two sync planes** ([sync planes](../architecture/sync.md#sync-planes)): provider → backend uses an opaque provider cursor,
  snapshot generation and an account-level lease; backend → client uses ToWhom's own monotonic per-account `change_seq`.
  Provider cursors are never exposed to clients (I-03). Bodies are never included in delta events (I-06).
- **Client delta rules:** gaps in `change_seq` are allowed; the client applies each page atomically and follows `next_cursor`
  (never assumes +1). Cursors are opaque, signed and bound to tenant and account. Duplicate event IDs are ignored. A client
  older than the tombstone retention window receives `reset_required` and takes a fresh snapshot.
- **Offline actions:** state machine `CREATED → QUEUED → IN_FLIGHT → ACCEPTED → RECONCILED` (with `RETRY_WAIT`,
  `CONFLICT / FAILED / UNKNOWN_OUTCOME`); outbox + optimistic projection in one local transaction; per-account order;
  idempotency key per tenant/account plus payload digest (same key, different payload → `409`); desired-state semantics, not
  toggles; API acceptance and provider confirmation are separate states (`accepted` never means delivered). Two-device
  conflict rules and the full state diagram: [offline commands](../architecture/sync.md#offline-commands-optimistic-state-and-conflicts).
  Agent and human mutations use the same pipeline.
- **Drafts and send** ([sending](../architecture/sync.md#sending-scheduled-send-and-snooze)): drafts are persisted at the
  provider (IMAP `APPEND`, JMAP `Email/set`); the backend keeps only a draft reference and due time. Send states
  `local_draft → provider_draft → scheduled / pending_undo → submitting → accepted → sent_reconciled`. An SMTP submission with
  no final reply after `DATA` is `ambiguous_submission`: reconcile against Sent by Message-ID, never blind-retry. Append to Sent
  exactly once when the provider does not. Cancel is an atomic claim before submission starts.

## Alternatives

- **Gmail REST API / Microsoft Graph native IDs (v1.0).** Removed from product (D-14).
- **Email address or RFC Message-ID as identity.** Rejected: not stable/unique.
- **Exposing provider cursors to clients.** Rejected: clients use only ToWhom's own sequence, so provider details and
  tenant binding stay on the backend.
- **Blind retry of ambiguous SMTP submissions.** Rejected: risks duplicate sends.
- **Toggle commands / server-side body spooling for commands.** Rejected for desired-state commands and provider draft
  pointers or client-held payloads.

## Consequences

- Exactly-once delivery cannot be guaranteed for SMTP; ambiguous outcomes are surfaced and reconciled.
- UIDVALIDITY changes cause scoped re-maps; low-confidence thread matches are shown as uncertain.
- Latency is provider-dependent and shown honestly; the protocol relies on dedupe at every hop ([ADR-0007](0007-postgres-jobs-outbox-leasing.md)).
- **Evidence (G-05, P2.02, Stalwart v1.2.4 — [G-05 provider engine](../benchmarks/g05-provider-engine.md)):** a
  re-created mailbox gets a new UIDVALIDITY and restarts UIDs at 1 (the full canonical key is required); QRESYNC
  with a stale UIDVALIDITY returns no incremental data, so the engine checks UIDVALIDITY itself before trusting a
  resync. A dropped reply after `<CRLF>.<CRLF>` left the message delivered (blind retry would duplicate it), and a
  cut before the marker left nothing — the client cannot tell them apart, so the engine owns the DATA boundary and
  classifies everything after the marker as `ambiguous_submission`. Reconcile needs a header-fetch Message-ID lookup
  (Stalwart's `SEARCH HEADER Message-ID` finds nothing) and a "saves submissions to Sent" provider capability: where
  it is false (Stalwart) the engine appends to Sent after a definite `250`, and an ambiguous submission ends in
  `UNKNOWN_OUTCOME` for the user, never an automatic resend.
- **Evidence (G-05, P2.03, Stalwart v1.2.4 — [G-05 provider engine](../benchmarks/g05-provider-engine.md#jmap-probes-stalwart-v124)):**
  `Email/changes` pages with `maxChanges`/`hasMoreChanges` and omits an id created and destroyed inside one window; a
  state the server never issued gives `cannotCalculateChanges`, a malformed one `invalidArguments` — the JMAP cursor
  treats any `*/changes` error as "full resync of that type". `ifInState` rejects a stale write as `stateMismatch` with
  nothing applied, so desired-state commands re-read and retry. EventSource pushes a `StateChange` whose state is a
  valid `sinceState`; no initial event on connect, ping clamped to ≥ 30 s. Push is a hint, the cursor is the truth.

## Enforcement

- Sync chaos and property tests (`tests/chaos/`): random operation sequences converge (provider = backend metadata = client
  projection); duplicate/out-of-order/lost events; stale cursor; two-device conflicts; no silent loss and no automatic duplicate send.
- Provider contract tests (`tests/provider-contracts/`, Stalwart + scrubbed fixtures): UIDVALIDITY change, QRESYNC and legacy
  servers, `cannotCalculateChanges`, ambiguous SMTP `DATA` ([testing](../quality/testing.md)).
- Acceptance tests: **E04** (pending action reconciles exactly once), **E05** (first sync + incoming race), **E15** (no send
  without human action, I-08). Contract drift: generated-code drift check (I-16, wired in TODO P4).
- Path rule `.claude/rules/sync-send.md`. Phase wiring (TODO): domain IDs + fake provider in P5; client sync engine in P6;
  adapters/send in P7–P8; chaos suite and E04/E05/E15 in P17.
