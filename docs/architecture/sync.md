# Sync and message operations

> Last updated: 2026-12-17 — P10.11, P12.01
> Source: blueprint §8.1–§8.6 · Owner of: the two sync planes, initial and delta sync, jobs/idempotency, offline commands and conflicts, sending/scheduled send/snooze, local cache/search/threading/attachments

Related decisions: [ADR-0006 canonical IDs, threading, draft and sync protocol](../adr/0006-canonical-ids-threading-sync-protocol.md) ·
[ADR-0007 PostgreSQL jobs/outbox and leasing](../adr/0007-postgres-jobs-outbox-leasing.md) ·
[ADR-0005 server-side sync, no body persistence, credential vault](../adr/0005-server-side-sync-and-credential-vault.md) ·
[ADR-0019 virtual boxes never mutate provider state](../adr/0019-virtual-boxes-never-mutate-provider.md).
Invariants: I-03, I-06, I-07 (see `AGENTS.md`). Tables referenced here are defined in [data-model.md](data-model.md#postgresql-logical-schema).

## Sync planes

There are two independent sync planes:

| Plane | Cursor / ordering | Contract |
|---|---|---|
| **Provider → backend** | Opaque provider cursor, snapshot generation, account-level lease | Owned by the sync worker; leasing per [ADR-0007](../adr/0007-postgres-jobs-outbox-leasing.md) and the connection manager in [providers.md](providers.md) |
| **Backend → client** | ToWhom's own monotonic per-account change sequence | Provider cursors are never exposed to clients. Bodies are never included in delta events; the client fetches bodies and attachments separately according to its offline scope |

```mermaid
sequenceDiagram
  participant P as Mail provider
  participant W as Sync worker
  participant D as Metadata DB
  participant M as Decision model
  participant E as Event dispatcher
  participant C as Client
  P->>W: Change hint (IDLE / EventSource / poll)
  W->>P: Delta using cursor
  W->>D: Upsert metadata + pending classification + durable job
  W->>D: Commit cursor + change events (one transaction)
  W->>P: Fetch minimal body transiently
  W->>M: Serialized state (features + clean text) in memory
  M->>D: Versioned classification + change event
  E->>C: Invalidation (WebSocket) / push
  C->>D: via API - changes after local cursor
  C->>P: via API - on-demand body stream
  Note over C: Apply page in one local SQLite transaction, then update UI
```

"via API" means the client never reaches the database or the provider directly; the API gateway applies policy on every request (invariant **I-03**). The serialized state sent to the decision model is described in [decision-engine.md](decision-engine.md#serialized-state); the body is held only in memory (invariant **I-06**).

<sub>Blueprint §8.1</sub>

## Initial sync

- On connect: mailbox enumeration and snapshot watermark; newest inbox pages first (50–100 metadata rows); bodies only for visible/prefetch items and the chosen offline scope (offline scope options: [client.md](client.md)). The first usable inbox never waits for the full archive or for classification.
- Staged history backfill: recent → starred/flagged → user-selected history; full archive optional with Wi-Fi/charging/storage warnings on mobile. Pause, resume, progress and cancel.
- Catch-up classification jobs are low priority; new mail always has low latency.
- Changes arriving during the snapshot are replayed after the watermark. Interrupted bootstrap resumes from a checkpoint and is duplicate-safe. A client older than the tombstone retention window receives `reset_required` and takes a fresh snapshot (retention windows: [data-model.md](data-model.md#retention-defaults)).

Acceptance: E05 (first sync + incoming race) in [acceptance-matrix.md](../quality/acceptance-matrix.md).

### Initial-sync engine (P8.06)

[`provider-sync`](../../backend/crates/provider-sync/src/engine.rs) (`InitialSync`) runs the provider → backend bootstrap of one account over any `ProviderAdapter`; each `step` reads one provider page and commits it together with the next checkpoint.

- **Checkpoint:** `{generation, stage}` with stage `Snapshot {next_page, rows}` → `Replay {cursor}` → `Live {cursor}` ([`store.rs`](../../backend/crates/provider-sync/src/store.rs)). Provider tokens and cursors live only here (I-03).
- **Watermark and order:** `bootstrap` pages run newest first; the provider's page token keeps the watermark, and the last page hands over the delta cursor taken before the first page. The first committed page makes the inbox usable (`inbox_ready`) before the full history or any classification.
- **Replay:** `changes` from the watermark apply whatever arrived, changed or vanished during the snapshot (duplicates are idempotent). `Live` = the last page had nothing more waiting; further steps are the [delta pipeline](#delta-pipeline-store-backfill-and-batch-p807).
- **Scoped bodies:** after a snapshot page is committed, only the generation's newest `prefetch_bodies` messages (default 50) are fetched and handed to a `BodySink` in memory; a failed fetch is counted and skipped, never blocking metadata. The store never receives a body (I-06).
- **Duplicate-safe resume:** the `SyncStore` port commits rows, events and checkpoint atomically and refuses a commit whose expected checkpoint moved (`conflict`) or whose lease is gone (`fenced`). After any error the job resumes with a fresh engine from the stored checkpoint; re-applied rows emit no event.
- **Generations:** a refused page token or replay cursor (`cursor_invalid`) starts the next generation; its last page drops rows of older generations it no longer saw.
- **Stores:** [`memory::MemoryStore`](../../backend/crates/provider-sync/src/memory.rs) is the reference store for tests and development (fault injection: before/after commit, lost lease); [`pg::PgSyncStore`](../../backend/crates/provider-sync/src/pg.rs) is the PostgreSQL store (P8.07, below).
- **Tests:** `backend/crates/provider-sync/tests/initial_sync.rs` — newest first, the E05 race (deterministic and with a concurrent writer thread), crash/fault resume with an event log equal to an uninterrupted run, generation restart, body scope, conflict/fence, tenant isolation, 40 random-history seeds.

### Delta pipeline, store, backfill and batch (P8.07)

All in [`provider-sync`](../../backend/crates/provider-sync/src/lib.rs).

- **PostgreSQL store** ([`pg.rs`](../../backend/crates/provider-sync/src/pg.rs)): one `PgSyncStore` per leased account. Each commit is one tenant transaction: lease fence (`towhom_conn_lease_fence`, else `fenced`) → lock and compare the checkpoint (`sync_states` scope `account`, else `conflict`) → upsert `messages` / `message_locations` / `threads` by provider key (a kept location takes the message's current flags, P8.18) with one `change_log` event per real change (`message.created` / `message.updated` with `thread_id`, `received_at_ms`, `size`, the four flags, `folder_count` and every `folder_id`; `message.deleted`) → the next checkpoint, field-encrypted, stamped with the lease epoch. Re-applied rows emit nothing; the thread of each new row follows [threading](#threading) (P8.08).
- **Folder map** ([`folders.rs`](../../backend/crates/provider-sync/src/folders.rs)): `sync_folders` turns the mailbox enumeration into `folders` rows (fenced, one transaction): IDs stay while the provider keeps the mailbox; rename, role or UIDVALIDITY change → `folder.updated` (`uidvalidity_changed` flag); unlisted → tombstone + `folder.deleted`. A message location outside the map is left out until the next enumeration.
- **Delta run** ([`pipeline.rs`](../../backend/crates/provider-sync/src/pipeline.rs)): `HintGate` coalesces hints per account (one run, at most one follow-up); `sync_until_caught_up` steps until the provider has nothing more waiting or the page budget (default 64) is spent.
- **Reconciliation and scoped resync:** `ReconcilePolicy` is due periodically and on reconnect; `InitialSync::reconcile` (and any `cursor_invalid`) takes a controlled snapshot as the next generation of that account only. Rows stay until its last page, which tombstones exactly the rows the provider no longer reported; pending actions and other accounts are untouched.
- **Staged backfill** ([`backfill.rs`](../../backend/crates/provider-sync/src/backfill.rs)): over the stored metadata, recent → older flagged → user-selected history → full archive (opt-in), disjoint stages, newest first, transient fetch to a `BodySink` (I-06). Pause, resume, cancel, `progress`; the `BackfillState` value is kept by the job. A vanished message is skipped; another provider failure resumes at that item. Mobile Wi-Fi/charging warnings belong to the client's offline scope.
- **Per-mailbox batch** ([`batch.rs`](../../backend/crates/provider-sync/src/batch.rs), blueprint §3.4): `split_per_mailbox` chunks within the provider limit, keeping per-account order; `run_batch` reports one outcome per item — `rate_limited` / `transient` / `unauthorized` defer the rest of that account (with `Retry-After`), item errors fail that item only.
- **Tests:** `backend/crates/provider-sync/tests/pg_store.rs` (PostgreSQL: folder map, initial + delta + idempotent re-run, encrypted checkpoint, no body, conflict, reconciliation keeps pending actions, tenant isolation, backfill, lease takeover fences the old worker) and `tests/delta_backfill_batch.rs` (hints, policy, budget, reconcile/resync convergence, backfill order/pause/failures, batch partial success, key text).

#### Sync worker wiring (P8.14)

The [`worker`](../../backend/bin/worker/src/lib.rs) library runs the P8.07 pieces per claimed account lease.

- **Process** ([`process.rs`](../../backend/bin/worker/src/process.rs)): `Worker::run` claims free or expired account leases every tick (`LeaseManager::claim`) and runs one task per account: connect → `start` → cycles, each followed by a lease renewal and a wait for a provider notice or the poll interval. A lost lease ends the task without another write; shutdown releases the lease; a failed account backs off while holding the lease, then releases it.
- **Ports** ([`connector.rs`](../../backend/bin/worker/src/connector.rs)): a `Connector` opens a `MailboxAdapter` (`ProviderAdapter` + mailbox enumeration + change notices). `ConnectError::Revoked` (credential revoked or gone) cancels the account's scheduled sends (`credentials_revoked`).
- **Adapters (P8.22)** ([`adapters.rs`](../../backend/bin/worker/src/adapters.rs)): `MailboxAdapter` over `provider_imap::ImapAdapter` and `provider_jmap::JmapAdapter` ([providers.md](providers.md#imap--smtp-adapter)); `AnyAdapter` holds either, with the preset refining the reported capabilities. IMAP keeps per-folder cursors and known UIDs in memory, so a cursor from before a restart or takeover is `cursor_invalid` and the account re-snapshots (the worker reconciles on every take anyway).
- **Production connector (P8.22)** ([`production.rs`](../../backend/bin/worker/src/production.rs)): the account row (preset, protocol, decrypted `email_enc`) in a tenant transaction → the preset's fixed endpoints (`PresetServers`) → the vault credential through `connection-manager` at every login (password / app password as the address) or an OAuth access token (`OAuthTokens`, XOAUTH2 / bearer). A gone account or vault row and a dead grant are `Revoked`; everything else is `Unavailable`. The worker's OAuth tokens come from the configured mailbox OAuth client (`TOWHOM_MAILBOX_OAUTH_MICROSOFT_*`, `MailboxTokens`: single-flight refresh over the vault, expiry in Unix seconds); without one, OAuth accounts are unavailable (`NoOAuth`). **Per-server presets (P8.25):** Stalwart, Thundermail and Other (`Preset::takes_servers`) open at the servers stored with the account: `POST /v1/accounts` takes `servers` (required for Other, refused for fixed presets, checked by `ManualSettings::validate_for`), stored as `ManualSettings::to_stored` text field-encrypted in `mailbox_accounts.servers_enc` and validated again when read (`ProductionConnector::servers_for`). Stalwart / Thundermail without servers use `https://<address domain>/.well-known/jmap` (RFC 8620 §2.2); Other without servers is `unsupported`, unreadable stored servers `permanent`; a fixed preset never connects to a stored value. Hosts pass the SSRF guard at every connect. Tests: `provider-presets/tests/servers.rs`, `worker/tests/production.rs`, `service/tests/accounts.rs` (`connect_validation`), `server-api/tests/http.rs` (`accounts_over_http`).
- **API ports over the adapters (P8.24)** ([`routing.rs`](../../backend/bin/worker/src/routing.rs), [`mail.rs`](../../backend/bin/api/src/mail.rs)): the API process (`--real-providers`) reaches the same adapters through `worker::routing::ConnectedAccounts`: one `ProviderAdapter` that opens each account through this connector on demand, enumerates its mailboxes and applies the stored folder map, reuses it for 5 minutes (at most 256 open) and drops it after a failed call. Every call on an open account reads the stored folder map again; when the worker added or removed a folder since, it enumerates the mailboxes and applies the new map, so provider search covers a newly synced folder at once (P8.32; test `the_api_provider_port_refreshes_the_folder_map_of_an_open_account`). It holds no lease and writes nothing. The production sources run over it: body and attachment streams (`AdapterStreams`), provider search (`AdapterSearch`), drafts and sends (`EngineDrafts` over `PgSendStore`) and remote content (image proxy and one-click unsubscribe read the message through the streams; the remote fetch goes through the SSRF guard with the public-only policy). A service left unconfigured answers `503` (`provider_unavailable`). Tests: `worker/tests/wiring.rs` `the_api_provider_port_opens_accounts_with_the_stored_folder_map`, `api/tests/root.rs` `the_real_provider_process_enables_the_mailbox_services` (first wired in P8 review r1).
- **Process** (`towhom-worker`, [`config.rs`](../../backend/bin/worker/src/config.rs)): configuration from the environment and secret files ([deployment.md](../self-hosting/deployment.md#worker-process-configuration)), `Worker::run` with `NoBodies`, SIGTERM/SIGINT → every account task releases its lease.
- **Per account** ([`account.rs`](../../backend/bin/worker/src/account.rs)): taking the account runs `SendEngine::recover`, then `sync_folders` and hands the folder map to the adapter. Notices and poll ticks are hints through `HintGate`. A cycle runs `sync_until_caught_up` while hints are pending, with `ReconcilePolicy` (default every 6 h, and whenever the account is taken). Every delta run (and so every periodic reconciliation snapshot) first enumerates the mailboxes again and refreshes the folder map, so a mailbox created in another client after the account was taken is mapped without a refused cursor or a new claim (P8.29; test `worker/tests/wiring.rs` `a_folder_created_after_the_claim_is_mapped_on_the_next_delta_and_periodic_snapshot`). A refused cursor enumerates them once more. Then accepted sends are reconciled against Sent (`reconcile_sent`). The evidence is a pre-submission Sent check (`check_sent`, before every submission attempt): a transient header fetch of the provider draft gives its own `Message-ID`, and the provider itself (`ProviderAdapter::find_by_message_id`, never the synced state, which may not know an older message yet) is asked whether any live `sent`-role folder already holds it. Only if every Sent folder answers "none" does the send record the keyed hash (never the id), the database time taken before the check and the folders checked. An `accepted` or `unknown_outcome` send whose hash a live message holds in a checked Sent folder, at a location the sync stored after the check, → `sent_reconciled` + `operation.updated`. Local discovery time alone is never evidence (an older copy the sync finds late, a Sent re-snapshot) and a stale local row from before the check proves nothing. If Sent already held the Message-ID, there is no Sent folder, the draft has no usable `Message-ID` or the fetch/lookup fails for good, nothing is recorded and the send stays `accepted` / `unknown_outcome` for the user to decide (P8 review r2/r3). A fetch/lookup failure that may heal (`unauthorized`, backoff, `Retry-After`) postpones the submission instead (`SendEngine::postpone`: same attempt count and backoff as a failed submission, `retry_wait` or finally `permanent`, in one fenced change that never stores `submitting`, so recovery cannot take it for a possible delivery), so a submitted send always carries its check. The lookup and the keyed hash read one Message-ID: the header's canonical id (`mime::message_id`: comments and folding whitespace dropped) in its normalized form (`domain::mail::normalize_message_id`: no angle brackets, case ignored), so an older Sent copy differing only in case, a comment or folding blocks the evidence (P8 unpark r3). After that and come the account's `mail.action` jobs, a few backfill steps and the due sends. The lease is renewed before every phase, action job, backfill step and submission (`keep_lease`), so a worker whose lease expired or was taken over stops before its next provider call. The worker's send store is fenced too (`PgSendStore::fenced`): every send state change, the submission claim included, commits only behind the lease in the same transaction, so a holder that lost the lease while waiting on the provider (a scheduled send's draft check) can no longer claim the send and submit it (P8 review r2).
- **Vanished drafts:** the store wrapper records keys that vanished in committed change pages. `pause_changed_drafts` pauses their scheduled sends, and the user's clients get an `operation.updated` change (operation id, revision, `send_state`, `result_code`; no content). A row removed by a reconciliation sweep is not recorded, so the due-time fetch pauses that send instead.
- **Jobs follow the lease** ([`jobs.rs`](../../backend/bin/worker/src/jobs.rs)): `claim_account_jobs` reaps expired job leases, then leases due jobs of one account in a tenant transaction behind the account fence. A worker that lost the account cannot claim its jobs. Jobs of one type run per account in creation order: a job waits while an older one of its type is running or waiting to retry, and the jobs claimed behind an action that was just deferred go back unrun (`return_job`, no attempt counted), so a newer action never overtakes an older one. Ack and failure use `JobQueue::complete` / `fail`.
- **`mail.action`** ([`actions.rs`](../../backend/bin/worker/src/actions.rs)): the operation's messages are resolved to stored provider keys and applied with `run_batch`.
  - All items applied or already in state → `applied`.
  - An account-level refusal → the job retries after the backoff and `Retry-After`; the operation stays `pending`. On the last attempt the job is dead-lettered and the operation becomes `failed` with that code. The two writes are separate, so every claim of the account's action jobs also settles each `pending` operation whose job is dead (worker died between the writes, or the reaper dead-lettered an expired final attempt) as `failed` with the dead letter's code (P8 review r2).
  - Otherwise the first item failure, or `not_found` for a message gone locally → `failed`. Items that applied stay applied.
  - The final state is written behind the fence.
- **Backfill:** a `sync.backfill` job (backfill lane) keeps `BackfillPlan` + `BackfillState` field-encrypted in `jobs.cursor_hint_enc` (positions and counters only, I-06). Each cycle steps it. When the job yields with progress, its attempt count is reset. A failed step or a pause waits `backfill_retry_ms`; done or cancelled completes the job and stores the final state in the same transaction, so the view keeps the last cycle's counters (P8.31). The record's one codec and its operations are [`provider_sync::backfill_job`](../../backend/crates/provider-sync/src/backfill_job.rs) (the worker's `jobs.rs` delegates to it). **Backfill plan endpoint (P8.23):** `GET`/`PUT`/`PATCH /v1/accounts/{id}/backfill` (`service::backfill`; [REST](../api/rest.md#backfill-plan)) take the user's offline-scope choice (recent window, optional history start, full archive): the same choice as the live backfill keeps it, another cancels it and starts over; pause (`next_run_at = infinity`, not due until resumed), resume and cancel are desired states; a change to a job a worker holds takes its job lease back, so the worker's yield is refused and the steps in flight run again (bodies are transient). Changes of one account are serialized by an advisory lock. Tests: `backend/crates/server-api/tests/backfill.rs`.
- **Field keys** ([`keys.rs`](../../backend/bin/worker/src/keys.rs)): per-organization keyrings derived from the deployment's root secrets (zeroized, redacted `Debug`).
- **Tests:** `backend/bin/worker/tests/wiring.rs` (PostgreSQL) covers:
  - folder map, snapshot and delta, idempotent notice;
  - `mail.action` applied, rate limited until `Retry-After`, and partial `not_found`;
  - re-snapshot on a refused cursor, and no content stored;
  - takeover fencing of writes and job claims;
  - a vanished scheduled draft paused and notified, and revocation cancelling;
  - backfill with sealed state to completion;
  - the process loop claiming, syncing and releasing the lease on shutdown.
- `backend/bin/worker/tests/production.rs` (PostgreSQL): the production connector's sign-in (address + vault credential, XOAUTH2 token), revoked and unavailable outcomes, RLS. The adapters: `stalwart_worker_adapter` in the IMAP and JMAP Stalwart contract suites.

<sub>Blueprint §8.2</sub>

## Real-time, reconciliation and idempotency

### Hints, not truth

- Notification payloads are hints, never the source of truth. Duplicate, out-of-order and lost events are normal.

### Job record and states

- Job record `{tenant, account, cursor_hint, attempt, not_before, priority, lease_until}`.
- Per-account coalescing.
- States `ready / running / retry / done / dead`.
- Jittered exponential backoff; provider `Retry-After` respected.
- Dead-letter rows hold only IDs and redacted errors.
- Retries re-fetch the body; a body is never written to a queue (invariant **I-06**).

The `jobs` table is defined in [data-model.md](data-model.md#postgresql-logical-schema); the outbox/leasing design is [ADR-0007](../adr/0007-postgres-jobs-outbox-leasing.md). Implementation (P5.10): [Jobs and outbox](data-model.md#jobs-and-outbox). The record maps to columns as `tenant` = `organization_id`, `cursor_hint` = `cursor_hint_enc`, `not_before` = `next_run_at`, `priority` = lane, `lease_until` = `lease_expires_at`.

### Cursor and commit rules

- Cursor advance is atomic with the metadata and event commit.
- Classification commits separately and only if `message_revision` and `model_version` still match; stale results are discarded.
- Per-account `change_seq` is monotonic. Gaps are allowed; the client applies each returned page atomically and follows `next_cursor` (never assumes +1).
- Cursors are opaque, signed and bound to tenant and account.
- Duplicate event IDs are ignored.

Implementation (P5.11): sequence allocation, dedupe and pages are [Change feed](data-model.md#change-feed). Cursors are [`events::cursor`](../../backend/crates/events/src/cursor.rs): base64url of version, key ID, organization, account and `change_seq`, tagged with HMAC-SHA256 under a rotating keyring (the current key signs, previous keys still verify). A cursor that is altered, truncated, under a retired key, or issued for another organization or account is refused. Every refusal answers `cursor_expired` (410, take a snapshot), so the answer never tells whether another tenant's account exists.

### Live channel

`WS /v1/live` ([`events::live`](../../backend/crates/events/src/live.rs), P5.11) carries invalidations only, never a change or content; the client then reads `/changes` with its own cursor.

- **Frames** (JSON text): client `subscribe {account_id, cursor}`, `unsubscribe {account_id}`, `ping`. Server `subscribed`, `changed`, `reset_required`, `unsubscribed`, `pong`, `error {code}` with codes `bad_frame`, `not_found`, `cursor_expired`, `too_many_subscriptions` (64 accounts per connection) and `internal`.
- **Reconnect cursor:** the client subscribes with the cursor of the last page it applied. If the head is already ahead, `changed` comes at once, so a commit made while the client was offline is never missed. A position below the pruned floor or beyond the head gets `reset_required`.
- **Access:** an active membership (`tenancy::authz::authorize`) plus a live grant on the account (member or team, not revoked, not expired), re-checked before every `changed`. A revoked grant ends the subscription with `not_found`.
- **Wake-up:** `events::live::listen` forwards the commit-time `NOTIFY` to the process hub, keyed by organization and account. Per subscription the session remembers the highest invalidated position, so duplicate, stale or burst notifications produce one `changed`. Waits are cancellation-safe.
- **Transport (P5.13):** the axum WebSocket upgrade in [`server-api::http`](../../backend/crates/server-api/src/http.rs) implements `LiveTransport`; the bearer token and organization are checked before the upgrade ([REST implementation](../api/rest.md#implementation-p513)).

### Snapshot and actions (P5.13)

- `GET /v1/accounts/{id}/snapshot` reads the change-feed head before the first page; every page returns that cursor, so the client continues with `/changes` from the watermark and misses nothing committed while it paged.
- `POST /v1/actions` (set_read, set_flagged, archive, move, trash) records the desired state in `operation_dedupe` and enqueues a `mail.action` job in the interactive lane in the same transaction; `GET /v1/operations/{id}` reports `accepted`, `reconciled` or `failed`. The provider apply runs in the sync worker (P7/P8).

### Client sync engine (P6.04)

[`apps/client/src/sync/engine.ts`](../../apps/client/src/sync/engine.ts) brings one account of the local store up to the change feed; the page application is [`store/syncApply.ts`](../../apps/client/src/store/syncApply.ts), run by `LocalStore` inside the store Worker.

- **Atomic pages:** each snapshot page and each change page is one SQLite transaction together with the cursor, the applied `change_seq` and the remembered event IDs; a crash or failing statement leaves the previous page's state.
- **Order:** no cursor or `phase = resync` → snapshot (first page's cursor = watermark, then `next_page_token`; an interrupted snapshot resumes from its stored token, a refused token restarts it once); then `/changes` following `next_cursor` until `has_more` is false. The last snapshot page drops the account's rows the snapshot did not return.
- **Dedupe:** a change at or below the applied `seq`, or with an event ID among the last 1,024 applied, is skipped; a change applies only when its entity revision is newer than the stored row.
- **Resync:** `cursor_expired` (410), a live `reset_required` (`SyncEngine.reset`) or a change the client cannot apply alone (an unseen message without full metadata, an unknown folder: names never travel in a change) mark the account `resync` in the same transaction; the snapshot keeps `pending_actions`. Unknown kinds are ignored (codes are additive).
- **Change fields the client reads:** `thread_id` (id), `received_at_ms` (count), `size` (count), `seen`/`flagged`/`answered`/`draft` (flag), `folder_id` (id, repeatable) with `folder_count` (count) for the complete location set, `connection_state` (code). The sync worker that emits message changes (P7/P8) must use these keys.
- **Hints:** one run per account at a time; hints during a run coalesce into one follow-up run. The live-channel frame client is not built yet: `SyncEngine.sync` (a `changed` hint) and `SyncEngine.reset` (`reset_required`) are its entry points.
- **Tests:** `apps/client/tests/sync-engine.test.ts`, with property runs over random histories, page sizes, duplicated and re-delivered events, pruning, crash injection and incoming races.

### Classification in sync (P10.10)

The user's classification and Screener choices reach every device of that user through the same snapshot and change feed, never another member's (I-09).

- **Feed event:** every write of a user's `priorities` row — the versioned classification commit and each row an override change re-applies — appends `priority.updated` to the message's account feed in the same tenant transaction ([`decision_engine::announce_priority`](../../backend/crates/decision-engine/src/announce.rs)). The stored change is content-free: entity = message, revision = the message revision, payload `user_id` only (no decision, code or text, I-06).
- **Per caller:** `/changes` leaves another member's `priority.updated` out of the caller's page (the cursor still moves past it) and answers the caller's own with `classification`, read when the page is served: decision, reason codes, provenance, score, the shared row's `model_version`, `message_revision` and the caller's current Screener choice for the From sender (`allow` / `deny` / `none`), and (P10.11) the caller's `categories` with `category_provenance` — the newest `category_correction`, else the model's categories stored at the record's `category_at` cut-off, absent while not decided. Snapshot messages carry the same `classification` once the caller has a priority row ([`service::sync`](../../backend/crates/service/src/sync.rs)). The kind is not a `message.*` kind, so an older client ignores it.
- **Client:** `syncApply.ts` stores the result like `applyClassifications` (an older message revision never replaces a newer result; a result it cannot validate as codes, or of an unknown message, is skipped without failing the page) and records the Screener state for the sender like `recordScreenerChoice` (`none` clears). The state is kept on the local result (`classifications.screener`, store v10), so a choice whose sender is not known yet applies when the envelope arrives. A choice recorded locally can be cleared by an older envelope-time state until the backend's own `priority.updated` for that message arrives (it always follows the override). View state only: nothing is queued at the provider (I-07).
- **Tests:** `backend/crates/service/tests/classification_sync.rs` (per-caller delivery, another member left out, Screener allow/deny/none, content-free stored change), `apps/client/tests/classification-sync.test.ts` (snapshot and change pages into Important, review and Screener views; late sender; stale, invalid and unknown results).

### Reconciliation

- Periodic and on-reconnect reconciliation.
- A stale cursor or lost history triggers a scoped resync that preserves local pending actions.
- During a provider outage the client shows the last-sync banner and keeps offline actions in its outbox.

<sub>Blueprint §8.3</sub>

## Offline commands, optimistic state and conflicts

```text
local_action CREATED → QUEUED → IN_FLIGHT → ACCEPTED → RECONCILED
                                ↘ RETRY_WAIT → QUEUED
                                ↘ CONFLICT / FAILED / UNKNOWN_OUTCOME
```

1. The UI creates an action (stable UUID, account, message ref, intended state, base revision) and commits outbox + optimistic projection in one local transaction. The UI never waits.
2. Online, actions are sent in per-account order. The backend uses an idempotency key per tenant/account plus payload digest; same key with a different payload returns `409` (backend table `operation_dedupe` in [data-model.md](data-model.md#postgresql-logical-schema)).
3. API acceptance and provider confirmation are separate states. Commands that need body or attachment bytes use a provider draft pointer or a client-held payload; bodies are not spooled persistently on the backend (invariant **I-06**).
4. A reconciled provider snapshot replaces the local base and the pending overlay is recomputed. Failed actions roll back visibly with a retry option. Desired-state semantics (`set_read=true`), not toggles.
5. Two devices: server version with per-field merge; read/star = last accepted explicit intent; move/delete conflicts resolve to provider truth plus tombstone; draft conflicts keep both versions and ask. No silent body overwrite. Agent and human mutations use the same pipeline.

### Client outbox (P6.05)

[`store/outboxApply.ts`](../../apps/client/src/store/outboxApply.ts) (SQL, run by `LocalStore` in the store Worker) and [`sync/outbox.ts`](../../apps/client/src/sync/outbox.ts) (`OutboxDispatcher`) implement steps 1–5 for mailbox actions (`set_read`, `set_flagged`, `archive`, `move`, `trash` of `POST /v1/actions`).

- **One transaction:** `enqueueAction` validates the action against the request contract and the local base, writes the `pending_actions` row (sealed request payload, `seq` = end of the account's queue, idempotency key = the action UUID), the message refs with their base revision and the recomputed overlay together. A repeat of the same action ID with the same payload returns the first action; another payload is refused.
- **Projection:** `messages` / `message_locations` stay the provider base; `message_overlay` / `overlay_locations` hold the base with every active action (`CREATED`, `QUEUED`, `IN_FLIGHT`, `RETRY_WAIT`, `ACCEPTED`) applied in `seq` order, recomputed for the account after every outbox change and every sync page. Each action touches only its field (seen, flagged or the location set); archive removes inbox-role (and trash) folders and adds the archive-role folder; trash sets the trash-role folder. Reads (`listMessages`, `getMessage`, `search`) show the overlay and mark the row `pending`.
- **Order and dedupe:** `claimNextActions` gives each account only its oldest action in `QUEUED` / due `RETRY_WAIT`; while that one is `IN_FLIGHT` or waiting, later actions of the account wait; `ACCEPTED` ones do not hold back. Every send of an action carries the same key and payload; a crash leaves `IN_FLIGHT`, which the next `LocalStore.open` turns into `RETRY_WAIT` for a resend under the same key.
- **Outcomes:** 2xx → `ACCEPTED` (the overlay stays); 409 or 404 → `CONFLICT`; a transport error, 5xx, 429 or retryable error → `RETRY_WAIT` (jittered exponential backoff from 1 s up to 5 min, at least `Retry-After`), `FAILED` after 8 sends; other errors → `FAILED`. Rolled-back actions leave the projection at once; `retryAction` re-queues one at the end of its account's queue with a new key (`<uuid>.r<n>`), `dismissAction` removes it.
- **Reconcile:** an `ACCEPTED` action becomes `RECONCILED` (and is deleted) when the synced base shows its desired state for every message still there (none left = provider truth), unless an earlier active action of the account touches one of its messages; or when `poll()` reads its operation as `reconciled` (also the case the base cannot decide: another device's later intent already in the base). Operation `conflict` / `failed` / `unknown_outcome` roll it back. A move to a folder deleted at the provider shows provider truth until the backend refuses it.
- **Undo (P11.06):** `LocalStore.undoAction` decides in one serialized step: an action still on the device (`CREATED`, `QUEUED`, `RETRY_WAIT`) is cancelled (`cancelActionTx`: row deleted, overlay recomputed); a rolled-back one is dismissed; one already sent (`IN_FLIGHT`, `ACCEPTED`) or reconciled cannot be recalled, so `compensationFor` queues new desired-state actions behind it that restore what the user saw before (previous read/star value; a move back to the previous inbox folder, else the first previous folder — extra Gmail labels are not restored; messages gone at the provider are left alone). Batch splitting, partial success and the UI side: [client](client.md#client-rules).
- **Not here:** draft conflicts (keep both and ask) belong to the drafts/send chain, P8.09 / P12.01.
- **Runtime (P6.10):** [`sync/runtime.ts`](../../apps/client/src/sync/runtime.ts) (`MailRuntime`) drives one account: a run flushes the outbox, then syncs the change feed, then polls the operations of `ACCEPTED` actions; runs are single-flight and start on `start()`, every `intervalMs` (default 30 s), on the browser's `online` hint and after a local action (`archive`). A run never throws: without a connection it reports `offline` and everything stays in the local store, so a restart resumes with the same actions and keys. The UI re-reads the list on its `onChange`.
- **Shipped app (P8.33):** [`app/mailRuntimes.ts`](../../apps/client/src/app/mailRuntimes.ts) (`startMailRuntimes`), started by `App` once a product session exists: `GET /v1/me` names the organization, the session's local store opens (that organization's profile on the verified server; in memory for a "public computer" sign-in) and every active account of the store gets a `MailRuntime` with the window's `online` event as hint; each pass first seeds the store from `GET /v1/accounts` (revision-guarded upsert; P8 review r1), so a fresh profile — first sign-in on a device, any sign-in after the sign-out wipe — syncs the accounts connected elsewhere or in onboarding, and a pass without a connection goes on with the store's own accounts. The bootstrap and the account scan repeat on every `online` hint and tick (30 s), so a bootstrap that failed offline is retried and an account that reaches the store later gets its runtime; unmount and a session change stop the runtimes, remove the listeners and close the store (the next session opens it only after that); a session that ended (sign-out, a device sign-out, a refused refresh) wipes it instead — rows purged, profile keys dropped, the file deleted (ADR-0002 sign-out default; P8 review r1). Test: `apps/client/tests/app-mail-runtimes.test.tsx` (a Send queued offline leaves on the `online` event, once, through the real `App` sign-in).
- **Tests:** `apps/client/tests/outbox.test.ts`, with 30 property seeds (random actions, delivery faults, deferred provider apply, other-device changes, syncs with pruning, crash injection, restarts) checking projection = base + active intents in order, per-account order at the backend, at most one apply per key, one payload per key, and convergence to the backend.

Acceptance: E04 (offline + reconnect) in [acceptance-matrix.md](../quality/acceptance-matrix.md). P6.10 covers its "pending action survives restart, reconciles exactly once" part on web and Electron in `verify:smoke` (`apps/client/e2e/offline.spec.ts`: offline archive + queued send → restart → reconnect with a lost first response → one apply at the provider, one resend under the same key; unit layer `apps/client/tests/sync-runtime.test.ts`). The queued send is checked to survive once with its key; its server leg is the send chain (P8.09). The cached-body part needs the body stream (P8.08).

<sub>Blueprint §8.4</sub>

## Sending, scheduled send and snooze

### Drafts

- Offline compose: encrypted local draft. Online: synced to the provider's Drafts (IMAP `APPEND` or JMAP `Email/set`; adapters in [providers.md](providers.md)). The backend keeps only a draft reference and a due time.
- **Client (P6.07):** `apps/client/src/store/drafts.ts` + `LocalStore.saveDraft/queueSend/cancelSend/listDrafts`
  — a plain-text draft is sealed in `local_drafts`; Send (the user's own action, I-08) marks it `pending_send` with
  one send key (a UUID, the idempotency key of the later send request) whether or not the device is online. A repeat
  returns the same key, the queued send survives a restart, a queued draft is read-only until cancelled, and a new
  Send after a cancel is a new key. Addresses are checked locally (one address per entry, internationalized parts
  allowed, ≤ 100 recipients, 1 MiB text). The §8.5 send states are P8.09 (below); the `/v1/drafts` REST dispatch is P8.16.

### Scheduled send

- Scheduled send while devices are off is possible only after the provider draft exists; until then the UI shows `waiting_for_sync`. At the due time the backend fetches the draft transiently and submits it, or uses native scheduled submission where the provider offers it.

### Send state chain

- Send states: `local_draft → provider_draft → scheduled / pending_undo → submitting → accepted → sent_reconciled`; failures `retryable / permanent / unknown_outcome`.
- Code (P5.01): `ActionState` and `SendState` in [`backend/crates/domain/src/command.rs`](../../backend/crates/domain/src/command.rs) encode the offline-action and send chains as transition tables; `cancelled` is reachable only before `submitting`, a scheduled send whose draft changed externally returns to `provider_draft`, and nothing leaves `unknown_outcome` except `sent_reconciled` once its copy shows up in Sent (P8 review r2; never resubmitted). Non-human move/delete/send needs an approval bound to the operation (I-08); a reused idempotency key with a different command payload is `409 conflict`.
- Exactly-once delivery cannot be guaranteed for SMTP; ambiguous submissions are reconciled against Sent and never blindly retried.
- A provider draft changed externally before a scheduled send pauses the send and notifies the user.
- Cancel is an atomic claim before submission starts.
- Downgrade, credential revocation or disconnect cancels scheduled and automation jobs (automation: [automation.md](automation.md)).

### Drafts and send engine (P8.09)

[`provider_sync::send`](../../backend/crates/provider-sync/src/send.rs) (`SendEngine`, `SendStore`, `MemorySendStore`) and [`provider_sync::pg::PgSendStore`](../../backend/crates/provider-sync/src/send_pg.rs); tables in [data model — drafts and sends](data-model.md#drafts-and-sends-p809).

- **Drafts:** `ProviderAdapter::save_draft` writes the composed message to the provider's Drafts (IMAP `APPEND` with `\Draft \Seen`, JMAP upload + `Email/import` with `$draft $seen`); an edit writes the new copy first and then removes exactly the old one (IMAP `UID EXPUNGE` of that UID, or `\Deleted` without UIDPLUS, nothing across a UIDVALIDITY change; JMAP `Email/set` destroy in the same request). The backend records only the provider key and a revision (`provider_drafts`). An edit names its base revision: stale → `conflict` before the provider is touched; a draft held by a send → `draft_busy`, also before the provider is touched.
- **Send request:** a human's Send of revision *n* is one `operation_dedupe` row (action `send`) in `pending_undo` with `due_at` = now + undo window (engine default 10 s), bound to the draft's current provider copy. Same key + same digest → the first record; another digest, or a draft revision that moved → `conflict`; a draft with a send that is live or may have been delivered → `draft_busy` (also a unique index in the database). `cancelled`, `permanent` and `provider_draft` free the draft for a new Send (new key). PostgreSQL re-reads the key after taking the draft lock, so concurrent retries of one key that both missed the first lookup replay (or conflict on another digest) instead of returning `draft_busy` (P8.17).
- **Submission:** the worker's due scan claims a due `pending_undo` / `retry_wait` send with one conditional update to `submitting` (cancel uses the same claim towards `cancelled`, so exactly one wins), then submits under the operation id. Outcome: accept → `accepted`; `ambiguous_submission` → `unknown_outcome` (reconciled against Sent → `sent_reconciled`, never resubmitted); `unauthorized` or a backoff/`Retry-After` kind → `retry_wait` (engine defaults: 30 s doubling to 30 min, 5 attempts, then `permanent`); anything else → `permanent`. `operation_dedupe.state` follows: `applied` once accepted, `failed` for `permanent` / `cancelled` / `unknown_outcome`.
- **Recovery:** a worker that takes an account first turns every `submitting` send into `unknown_outcome` (its previous holder may have delivered it). Automatic submission is therefore at most once per send; `accepted` or `unknown_outcome` → `sent_reconciled` when the message is seen in Sent.
- **Proof:** [`backend/crates/provider-sync/tests/send.rs`](../../backend/crates/provider-sync/tests/send.rs) — scenario tests and a seeded property test (400 random interleavings of edits, sends, replays, cancels, provider failures, crashes before/after the provider and restarts): no operation is submitted after a possible delivery, at most one send per draft may be delivered, and a possibly delivered send is never shown as cancelled, failed or retrying; the same rules on PostgreSQL with two concurrent claims, RLS and a no-content canary scan.
- REST surface: [P8.16](#p816-draft-and-send-endpoints); the worker loop calling `submit_due` / `recover`: P8.14.

### Scheduled send engine (P8.10)

Same engine and stores ([`send.rs`](../../backend/crates/provider-sync/src/send.rs), [`send_pg.rs`](../../backend/crates/provider-sync/src/send_pg.rs)); column `scheduled_for` in [data model](data-model.md#drafts-and-sends-p809).

- **`waiting_for_sync`:** `SendEngine::schedule_send(request, send_at, now)` records a send only for a draft that already exists at the provider; otherwise `SendError::WaitingForSync` and nothing is stored — the client keeps the request and shows `waiting_for_sync` until its draft is synced. A recorded schedule is `scheduled` with `due_at` = `scheduled_for` = the chosen time (a past time is due at `now`); dedupe, conflict and one-send-per-draft are the P8.09 rules. A scheduled draft is read-only in ToWhom until cancelled.
- **At the due time:** the due scan also claims `scheduled` sends. Before the claim the engine fetches the provider copy transiently (headers, never stored), then claims (`scheduled → submitting`) and submits as in P8.09 (transient fetch path). ToWhom does **not** use a provider's native delayed submission: a message held by the provider could not be stopped by the atomic cancel claim or after a credential revocation, which §8.5 requires.
- **External edit pauses:** IMAP and JMAP messages are immutable, so a draft edited by another client is a new message and the scheduled copy is gone. `pause_changed_drafts(vanished keys)` (fed by sync) or the fetch at the due time (`not_found`) moves the send `scheduled → provider_draft` with result `draft_changed`; nothing is sent and nothing is marked failed. The paused send frees the draft and is returned so the worker can notify the user, who edits and schedules again (new key). Any other fetch failure does not pause; the submission runs its normal course. A scheduled send waiting in `retry_wait` (postponed, or failed before anything was sent) has submitted nothing: it pauses the same way, by the sync hint or by the draft check its retry runs first (P8 unpark r3). An immediate send whose draft changes while it waits in `retry_wait` fails visibly (`not_found` → `permanent`), never sent twice.
- **Cancel** is the atomic claim (also from a paused send); a cancel racing the due claim on PostgreSQL has exactly one winner.
- **Revoke cancels:** `cancel_scheduled(reason)` — `plan_downgraded`, `credentials_revoked`, `account_disconnected` — cancels every send with `scheduled_for` that has not started submitting (`scheduled`, paused `provider_draft`, `retry_wait`) and stores the reason as result code; immediate sends and submitted sends are left alone. Callers: the worker on revocation/disconnect (P8.14), the entitlement downgrade path.
- **Proof:** [`backend/crates/provider-sync/tests/scheduled_send.rs`](../../backend/crates/provider-sync/tests/scheduled_send.rs) — memory and PostgreSQL: waiting for sync, nothing before the time, one submission at it, pause by sync hint and at the due time, cancel vs. claim race, the three cancel reasons, the `scheduled_for` check and a no-content canary scan.

### Snooze

- Snooze is virtual metadata (`snoozed_until`); the provider inbox is not changed (invariant **I-07**, [ADR-0019](../adr/0019-virtual-boxes-never-mutate-provider.md)). When due, the message returns to the virtual view and a push is attempted.

<sub>Blueprint §8.5</sub>

### Snooze, follow-up and working hours

Implemented in P12.04 ([`service::reminders`](../../backend/crates/service/src/reminders.rs); tables `snoozes`, `followups`, `working_hours` in the [data model](data-model.md#remaining-schema)).

- **Reminders** are the caller's own view state (`MailboxRead` plus a live grant on the account; foreign, ungranted or unknown target → `404`). A snooze targets a message or a thread, a follow-up a message; the due time must be in the future and at most five years ahead. The `Idempotency-Key` names the reminder (same key + same request → replay, another request → `409`); a new reminder replaces the caller's live one on the same target. Cancel is an explicit state; nothing touches provider folders, labels or flags (**I-07**).
- **Due pass** (`reminders::fire_due`, run by the account worker each cycle): a pending follow-up whose message got a reply closes as `done` — a later message carrying the followed message's id in `References` / `In-Reply-To` and not in a Sent folder ([threading keys](data-model.md#threading-keys-p808)); a later message only in the same thread shows as `uncertain`, never closed. A due snooze or unreplied follow-up becomes `due`; the client shows the message again by itself at its time.
- **Push:** a due reminder is pushed once per user (claimed by `notified_at`) and only inside the user's working hours; outside them it waits for the next pass inside them. The wake-up is the opaque `mail` kind (no subject, sender or body). Without a configured push gateway nothing is claimed; the reminder still returns in the list. The worker passes the process's production gateways (P10.13: Web Push when the instance's VAPID identity is configured, `ProcessConfig::push_gateways`); APNs/FCM stay unset until M07/M08.
- **Working hours** (`GET/PUT /v1/me/working-hours`, UX-12): ISO weekdays, a daily window `[start, end)` in minutes and an IANA time zone checked against `pg_timezone_names`; computed in PostgreSQL (`AT TIME ZONE`), so daylight saving is the database's. They affect only notification timing and the suggested snooze times, never mail.
- **Scheduled view** (`GET /v1/sends/scheduled`): the caller-visible sends with a `scheduled_for` that are waiting (`scheduled`, paused `provider_draft`, `retry_wait`) or were cancelled in the last seven days, with the result code (`draft_changed`, `plan_downgraded`, …) and `can_cancel` (a live send grant on the account). Cancel is the P8.16 operation cancel.
- **Proof:** `backend/crates/service/tests/reminders.rs`, `backend/crates/server-api/tests/reminders.rs`, the reminder cases of `backend/crates/server-api/tests/http.rs`.

## Cache, search, threading and attachments

### Local full-text search

- Local full-text search over normalized subject, body text and participants with FTS5; Turkish casing and diacritics (ı/İ, ş, ğ, ç, ö, ü) and CJK tokenization are release-tested; tokenizer choice is an ADR ([ADR-0002 local store](../adr/0002-local-store.md), gate G-02 in [implementation-plan.md](../reference/implementation-plan.md)).
- Local results first. Missing date ranges or mailboxes are completed by server-side provider search. Every result set states its coverage.
- **Client implementation (P11.07):** `LocalStore.searchMail` ([`store/search.ts`](../../apps/client/src/store/search.ts)) — index columns `sender` (name + From address), `recipients` (To/Cc/Bcc), `subject`, `body` (snippet + cached body text), all keyed token hashes; free text matches any column, From/To/Subject one column; date range (half-open), unread (optimistic projection), has attachment (`messages.has_attachments`, set from the envelope), mailbox and folder are metadata filters; disabled mailboxes excluded; newest first, capped (default 50, at most 500). Coverage per mailbox: sync state (`live` / `syncing` / `not_synced` from `sync_cursors`), messages, indexed envelopes, known attachment flags, cached bodies, oldest local message. A mailbox is answered in full locally when live and every message carries what the query reads (envelopes for text filters; a known attachment flag for the attachment filter — `has_attachments` is NULL until the envelope arrives, P11.13, and stays NULL when the envelope states neither the flag nor attachment metadata, P11.17; bodies for free text; read state is message metadata, so unread alone needs neither); the others go to `POST /v1/search` ([`mailSearch.ts`](../../apps/client/src/features/mail/mailSearch.ts), production source [`sync/search.ts`](../../apps/client/src/sync/search.ts)).
- **Newest first at 100k (P11.11):** a new message's local ID is the Unix second of `received_at` × 2^20 plus a free slot (`syncApply.timeKey`), and the FTS rowid is that ID, so `searchMail` reads the hash index in descending rowid order with the filters and stops at `limit + 1` instead of sorting every hit; every hit from two days below the oldest of those (text vs. instant order across UTC offsets) plus every `key_stale` row is then sorted exactly, so the result is the same as a full sort. `key_stale` marks rows whose ID says nothing about their time (rows from before schema v8, instants without a key, a trigger on a `received_at` that moves to another second); over 64 of them the search would sort every hit, so `LocalStore.open` first gives every keyable stale row a time key (`syncApply.rekeyStaleTx`: children follow, the contentless FTS index is re-derived once through `_fts_reindex`); an upgraded cache leaves the full-sort path on its first open (P11 review r1). Coverage counts unindexed rows through a partial index; All Inbox and Important across mailboxes walk a `received_at` index. Numbers: [client perf benches](../benchmarks/client-perf.md).
- **Backend implementation (P8.21):** `service::search` ([REST — provider search](../api/rest.md#provider-search)) — the provider's server search per account (textual term) or the synced rows (metadata only), matched to synced live messages by provider key, filtered by date/unread/folder on the stored rows, then verified newest first against each hit's transiently fetched header block (from/to/subject, Turkish I folded) and, for `has_attachment`, the whole message; hits carry backend IDs plus transient sender and subject, never stored (I-06); `complete` states coverage (no server search, provider failure, unsynced hit, cut result).

### AI search

- **AI search** uses local lexical candidates + provider search + transient server-side reranking at request time. There are **no persistent server-side embeddings or vector indexes** and no client-side embeddings (invariants **I-06**, I-02). Full semantic coverage of the entire archive is not promised. (AI request handling: [ai-gateway.md](ai-gateway.md).)
- **Implementation (P13.07):** `POST /v1/ai/search` — candidates, rerank, `searched_scope` and `coverage` in [AI gateway — AI search](ai-gateway.md#ai-search).

### Threading

- Threading: provider thread ID first (Gmail `X-GM-THRID`, JMAP `threadId`), then `References` / `In-Reply-To` / `Message-ID`; normalized subject only as a low-confidence fallback. Threads are never merged across accounts. See [ADR-0006](../adr/0006-canonical-ids-threading-sync-protocol.md).

Implementation (P8.08, [`provider_sync::threading`](../../backend/crates/provider-sync/src/threading.rs) + `PgSyncStore`): adapters fill `RemoteMessage::headers` (`ThreadHeaders`: `Message-ID`, `In-Reply-To`, `References`, subject; `thread_headers` converts a `mime::parse` of a header fetch). The store keeps only tenant-keyed hashes ([threading keys](data-model.md#threading-keys-p808)) and picks the thread of a new row, every lookup scoped to the lease's account:

1. **Provider thread id** → that account's thread with the same id, else a new one (`high`). Authoritative: headers never join two provider threads.
2. **Header chain** → every live thread of the account (without a provider id) in which some message shares any id key with the new message — its own `Message-ID` or any reference against theirs. Replies find parents, parents find earlier-synced replies, siblings meet through their common root, so newest-first snapshots thread like in-order mail. Several matching threads are merged into the oldest: each moved message gets one `message.updated` with its new `thread_id`, the emptied thread is tombstoned. Confidence: `medium` (never above the merged threads' weakest).
3. **Normalized subject** (`domain::mail::normalize_subject`: `Re:`/`Fwd:`/`AW:`/`YNT:`/`İLT:`… and counters stripped) → the most recently active thread of the account with that subject hash; its confidence drops to `low` (shown as uncertain).
4. Otherwise a new thread (`medium`; it carries the subject hash).

A row that already exists keeps its thread unless its provider thread id changes; its keys are still recorded (idempotent). Tests: `backend/crates/provider-sync/tests/threading.rs` (PostgreSQL: all six arrival orders of a three-message chain, siblings before the root, merge with its events and tombstone, subject fallback incl. Turkish/German prefixes, provider-thread authority, same ids in another account of the same and of another organization, no plaintext, RLS).

### Attachments

- Attachments stream provider → backend → client through short-lived, scope-bound URLs; sanitized filenames; declared vs sniffed MIME check; size limits; sandboxed preview; no auto-open of executables; decompression-bomb limits. The backend never stores attachment bytes (invariant **I-06**).

Implementation (P8.08, [`provider_sync::stream`](../../backend/crates/provider-sync/src/stream.rs), part extraction [`mime::part_content`](../../backend/crates/mime/src/part.rs)); REST endpoints and the client sources P8.15 ([body and attachment streams](../api/rest.md#body-and-attachment-streams)):

- **Grant:** `StreamKeyring::issue` → opaque base64url token, HMAC-SHA256 (context `towhom.stream-grant.v1`, rotating key IDs like change-feed cursors) over organization, account, user, ToWhom message, target (body or one attachment section number) and expiry. Lifetime 60 s by default, at most 300 s (engineering defaults). `verify` needs the exact scope the handler derives from the authenticated request; altered, foreign, expired or retired-key grants all answer `not_found`. Not single-use: a grant can be replayed by its own user within its lifetime.
- **Limits** (`StreamLimits`, engineering defaults): raw message 64 MiB (`admit_size` before the fetch, again after it), decoded attachment 50 MiB (checked before decoding), 64 KiB chunks; archives: 10 000 entries, 1 GiB declared unpacked, ratio 100, 16 nested archives.
- **Body** (`open_body`): the top-level HTML part through the server sanitizer pass ([MIME](providers.md#server-html-pass-and-text-extraction); simplified text mode when too large or deep), else the top-level plain text; inline `cid:` parts listed as descriptors, each streamed by its own grant.
- **Attachment** (`open_attachment` → `AttachmentStream`): sanitized filename; signature sniffing (PDF, PNG, JPEG, GIF, WebP, ZIP, gzip, RAR, 7z, OLE, PE, ELF, Mach-O, `#!`, HTML, SVG) against the declared type; executables (by bytes, declared type or extension, incl. macro-enabled Office) are never previewed; HTML/SVG never previewed; ZIP central directory / gzip trailer checked against the bomb limits without inflating (ZIP64 or unreadable → no preview). Served type is the declared one only when consistent and safe, else `application/octet-stream`; headers: `Content-Disposition: attachment` with RFC 5987 name, `nosniff`, `no-store`, `CSP: default-src 'none'; sandbox`, `no-referrer`. Previews are rendered sandboxed by the client ([HTML reader](client.md#html-mail-rendering)).
- Tests: `backend/crates/provider-sync/tests/stream.rs` (grant scope/expiry/tamper/rotation, sanitized body, byte-identical PDF, disguised executable, zip bomb, HTML attachment, traversal + bidi filename, type mismatch, size limits, foreign account, Debug redaction).
- **Client (P11.08, UX-11):** attachment metadata (part ID, file name, declared type, size, inline flag) arrives with the message envelope (`MessageEnvelope.attachments`, validated by `checkAttachments`) and is indexed for the attachment explorer and the correspondents in the local store (v6 tables, [data model](data-model.md#client-sqlite-schema)); names are searched through keyed token hashes like the message index. Bytes are fetched through the stream only on preview or save (`AttachmentSource`; production `createAttachmentSource` in [`sync/streams.ts`](../../apps/client/src/sync/streams.ts), P8.15) and never cached by the explorer; the client repeats the checks that matter for display — cleaned file name, executables by name or type (never previewed, saved only after a confirmation, never opened), preview only for sniffed PNG/JPEG/GIF/WebP (≤ 10 MiB) and NUL-free plain text (≤ 1 MiB) in the sandboxed reader frame. Code: [`store/attachments.ts`](../../apps/client/src/store/attachments.ts), [`features/mail/attachmentFiles.ts`](../../apps/client/src/features/mail/attachmentFiles.ts); tests `apps/client/tests/attachments{,-ui}.test.ts(x)`, e2e `apps/client/e2e/explorer*.spec.ts` (four surfaces).

<sub>Blueprint §8.6</sub>

## P8.16 draft and send endpoints

Done (P8.16): [`service::drafts`](../../backend/crates/service/src/drafts.rs) over the P8.09/P8.10 engine (`EngineDrafts`: `SendEngine` on `PgSendStore`, through the object-safe `DraftPort`), handlers in `server-api` (`http.rs`), contract in [`openapi.yaml`](../../contracts/openapi.yaml) ([REST](../api/rest.md#drafts-and-send)).

- **Grants:** drafts (`POST /v1/drafts`, `GET`/`PATCH /v1/drafts/{id}`) need a live `draft`, `send_as`, `send_on_behalf` or `manage` grant; send and cancel need `send_as`, `send_on_behalf` or `manage`. A read-only (or, for send, draft-only) grantee gets `403 scope_required`; a draft or operation of an ungranted, foreign or unknown account answers like an unknown one (`404`; a scheduled send `409 waiting_for_sync`). Drafts belong to the account, not to their author: any member with the scope may edit or send them.
- **Composition:** the API takes plain-text `DraftContent` (`to`, `cc`, optional `bcc` (P12.01), `subject`, `body_text`; bare addresses distinct across the three lists, ≤ 100 recipients in all, ≤ 1 MiB) and composes the RFC 5322 copy itself (`compose`): `From` = the account's address (decrypted from `email_enc`), folded `To`/`Cc`/`Bcc` (the provider draft keeps `Bcc`; at submission the IMAP/SMTP adapter reads it into the envelope (`draft_envelope`) and removes the field from the message on the wire), subject as-is when short printable ASCII else RFC 2047 encoded-words (line breaks and control characters become spaces, so nothing can add a header), `Date`, a fresh `Message-ID` at the sender's domain, base64 UTF-8 `text/plain` with CRLF. The message goes to `save_draft` transiently; only the provider key and revision are stored (canary scan in the tests). The client's draft ID is the natural key: an existing ID is `409` (`getDraft` gives its revision and `held`).
- **Send:** `POST /v1/drafts/{id}/send {draft_revision, send_at?}` with `Idempotency-Key`; digest = SHA-256 of (account, draft, revision, `send_at`). No `send_at` → `pending_undo` (undo window), `send_at` (RFC 3339, any offset) → `scheduled`. Replay → the first operation; another payload, a moved revision or a draft with a live send → `409`. Callers are humans with a product token (I-08); agent sends (`mail:send` + policy + per-action approval) come with the agent API.
- **Cancel:** `POST /v1/operations/{id}/cancel` — the engine's atomic claim; a cancelled send answers again as cancelled; submitting or finished → `409`; a non-send operation → `404`.
- **Operations:** `GET /v1/operations/{id}` of a send adds `send_state`, `send_at`, `result_code`; `status` is `reconciled` (and `provider_confirmed`) only for `sent_reconciled`, `unknown_outcome` for `unknown_outcome`, `failed` for `cancelled` / `permanent`, else `accepted`.
- **Client:** `dispatchPendingSends` ([`sync/drafts.ts`](../../apps/client/src/sync/drafts.ts)) claims each `pending_send` local draft in the store (`claimSend`; a live claim, at most 10 min, refuses the local cancel, so a cancel never races a send in flight), then `createDraft` (409 → `getDraft`, then `updateDraft` from that revision unless a send holds it), pins that revision to the send key (`pinSendRevision`) and calls `sendDraft` with the draft's send key; a retry replays the pinned revision without saving again, so a lost response replays the recorded operation even after it failed for good; a 409 on a pinned revision drops the pin, and so does a definite refusal of the key's first send request. While a pin stands the local cancel is refused even without a claim (lost answer, request outlasting the claim): the backend may hold the send, so undo cancels the backend operation (P8 review r2). Accepted → the local draft is removed (`finishSend`); network and retryable failures release the claim and keep it queued under the same key. `LocalStore.open` ends the claims of an earlier session (one open store per session, so the dispatcher that held them closed or crashed); the pin stays (P6 review r1). The mail runtime ([`sync/runtime.ts`](../../apps/client/src/sync/runtime.ts)) calls it for its account on every run, after the outbox flush (tick, `online` hint, kick): a Send pressed offline leaves on the first run with a connection; `RunReport.dispatched` counts the accepted sends and `sendResults` keeps the last outcomes (P8 review r1). **Undo Send hold (P12.02):** `queueSend(draftId, now, holdMs)` stores `sendAfter` (hold ≤ 30 s); `claimSend` returns null until then, so the local cancel always wins inside the window and the next run after it dispatches ([UX](../product/ux.md)).
- **Tests:** [`server-api/tests/drafts.rs`](../../backend/crates/server-api/tests/drafts.rs) (blind recipients in the provider draft (P12.01), send chain, replay/conflict, read-only held draft, cancel, scheduled time, too late, `waiting_for_sync`, scopes, cross-tenant negatives, header injection, limits, provider failure, no content in the database), the draft cases of `tests/http.rs`, unit tests in `service::drafts`, `apps/client/tests/drafts-dispatch.test.ts`.

## P5.17 snapshot page token

Done (P5.17): `PageToken::decode` (`backend/crates/service/src/sync.rs`) accepts `received_at` only as `YYYY-MM-DDTHH:MM:SS[.f{1,6}]Z` naming a real instant (year 0001–9999, calendar day checked, hour < 24, no leap second), the form the snapshot emits. Anything else — e.g. `s1|<valid_cursor>|2026-99-99T00:00:00Z|<valid_uuid>` — is 400 `bad_request` (`malformed page_token`) before the database is touched, instead of a failed `$2::timestamptz` bind answered as 500 `internal`. Tests: `sync::tests::page_token_received_at_is_a_real_timestamp` and the forged-token case in `backend/crates/service/tests/service.rs`.

Done (P5.18): the year is 0001–9999 in four digits or, as Postgres `to_char(…, 'YYYY')` prints a later year, 10000–294276 (the largest `timestamptz` year) in five or six digits without a leading zero, so a token for a message received after 9999 is a position, not a 400. Tests: the same unit test and the far-year tokens in `tests/service.rs`.

Done (P5.20): `to_char(…, 'YYYY')` prints 2 BC as `0002`, which Postgres reads back as 2 AD, so a page ending on a BC `received_at` returned the same row and token forever. The snapshot now reads each row's era and a page token after a BC row carries ` BC` (`0002-06-01T00:00:00.000000Z BC`), the spelling Postgres' `timestamptz` input takes; AD tokens are unchanged. `PageToken::decode` accepts the suffix only with a four-digit BC year from Postgres' first instant `4714-11-24T00:00:00Z BC` up to 1 BC (proleptic Gregorian leap years: 1 BC, 5 BC, …). The message's own `received_at` field stays RFC 3339 without an era. Tests: the same unit test and `snapshot_pages_through_bc_timestamps` in `tests/service.rs` (2 AD, 1 AD, 2 BC, 3 BC paged one at a time).
