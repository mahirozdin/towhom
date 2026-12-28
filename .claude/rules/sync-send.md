---
paths:
  - "backend/crates/provider-*/**"
  - "backend/crates/egress/**"
  - "apps/client/src/sync/**"
---
# Sync & send — critical path

- **K1 extra gate:** `npm run verify:task -- <path>` plus the provider contract suite against Stalwart IMAP
  (`backend/crates/provider-imap/tests/stalwart_contract.rs`, needs Docker) + JMAP
  (`backend/crates/provider-jmap/tests/stalwart_contract.rs`, P8.01) and the sync chaos suite
  (`backend/crates/provider-sync/tests/chaos.rs`, P8.11); connection deadlines: also `backend/bin/worker/tests/outage.rs`;
  for `apps/client/src/sync/` also the client network-layer test (I-03): `apps/client/tests/network-boundary.test.ts`.
- **Invariants:** I-03 (client talks only to backend), I-04 (IMAP/SMTP and JMAP only), I-07 (virtual state never mutates provider).
- **Must:**
  - TLS only: IMAPS 993 or STARTTLS; SMTP submission 587 STARTTLS or 465 implicit TLS; no plaintext fallback.
  - IMAP identity is `(account, mailbox, uidvalidity, uid)`; provider IDs are opaque. Gmail: one `X-GM-MSGID` per account
    is one message, its key is the canonical copy (Drafts, `\All`, Trash/Spam, …), its folders are locations (ADR-0031).
  - Cursor advance is atomic with the metadata + change-event commit; classification commits separately and only
    if `message_revision` and `model_version` still match.
  - Per-account `change_seq` is monotonic with gaps allowed; the client applies each page in one local SQLite
    transaction and follows `next_cursor`; cursors are opaque, signed, bound to tenant and account.
  - Actions carry a stable UUID and desired state (`set_read=true`, never toggles), are sent in per-account order,
    deduped by idempotency key per tenant/account + payload digest.
  - Send chain `local_draft → provider_draft → scheduled / pending_undo → submitting → accepted → sent_reconciled`;
    scheduled send only after the provider draft exists (`waiting_for_sync`); cancel is an atomic claim.
  - `MOVE`/`UIDPLUS` when present, else copy + safe delete with correct UID mapping; JMAP writes use `ifInState`.
  - Every user-supplied host and every discovered JMAP URL passes the SSRF guard (`egress`: resolve, check,
    connect only to the pinned addresses; never open a socket by name).
- **Never:**
  - Use IMAP sequence numbers or an email address as a persistent ID; assume RFC Message-ID is unique.
  - Issue a global `EXPUNGE`; use port 25 relay; add a Gmail REST, Microsoft Graph or client-side provider connection.
  - Expose provider cursors to clients, put a body in a delta event, or write a body to a queue (retries re-fetch).
  - Change provider folders, labels or flags from classification, boxes, Screener or snooze (`snoozed_until` is virtual).
  - Merge threads across accounts or silently overwrite a draft body (draft conflicts keep both and ask).
- **Traps:**
  - No final reply after SMTP `DATA` = `ambiguous_submission`: reconcile against Sent by the outgoing Message-ID
    (IMAP/SMTP: per operation, never the draft's; Gmail files no copy of a shared ID), never blind-retry; append to
    Sent exactly once only when the provider does not (filed later only for `accepted`); the draft goes only after a confirmed Sent copy.
  - UIDVALIDITY change → scoped re-map of that folder + review of pending optimistic actions;
    `cannotCalculateChanges` → controlled snapshot; old client → `reset_required`.
  - IDLE, EventSource and push are hints: duplicate, out-of-order and lost events are normal; stale cursor →
    scoped resync that preserves local pending actions.
  - `accepted` ≠ delivered; API acceptance and provider confirmation are separate states; SMTP cannot be exactly-once.
  - Same idempotency key + different payload → `409`. An externally changed draft pauses its scheduled send;
    downgrade, revocation or disconnect cancels scheduled and automation jobs.
- **Detail:**
  - [Sync](../../docs/architecture/sync.md) ([sync planes](../../docs/architecture/sync.md#sync-planes),
    [offline commands](../../docs/architecture/sync.md#offline-commands-optimistic-state-and-conflicts),
    [sending](../../docs/architecture/sync.md#sending-scheduled-send-and-snooze))
  - [IMAP + SMTP adapter](../../docs/architecture/providers.md#imap--smtp-adapter) ·
    [JMAP adapter](../../docs/architecture/providers.md#jmap-adapter) ·
    [Provider contract tests](../../docs/quality/testing.md#provider-contract-tests)
  - [ADR-0006](../../docs/adr/0006-canonical-ids-threading-sync-protocol.md) ·
    [ADR-0007](../../docs/adr/0007-postgres-jobs-outbox-leasing.md) ·
    [ADR-0009](../../docs/adr/0009-provider-presets-and-auth.md) ·
    [ADR-0019](../../docs/adr/0019-virtual-boxes-never-mutate-provider.md)
