# TODO arşivi — kapanmış fazlar

> Taşıyan: `doc_budget.py --archive-phases`. İş kimlikleri burada yaşar; `next` arşivdeki işleri kapalı sayar.

## P1 — Feasibility: client (G-01…G-04)

- **ID:** P1
- **Durum:** DONE
- **Bağımlılık:** P0
- **Amaç:** G-01…G-04 answered with measured evidence; fallback applied where a gate fails.
- **Blueprint:** P0 Feasibility · docs: [client](docs/architecture/client.md), [ADR-0002](docs/adr/0002-local-store.md)

### Alt işler
- [x] **P1.01 — G-01 one-build shell spike.** `spikes/G-01/`: one Vite/React build unmodified in browser, Electron, Capacitor Android emulator; launch script per shell.
- [x] **P1.02 — G-01 mobile scroll and start-up.** 100k-row list in Android WebView: frame ≤16.7 ms, warm start ≤800 ms [TARGET]; setup + numbers in `docs/benchmarks/`.
- [x] **P1.03 — G-01/G-02 Apple run kit.** Script + checklist for iOS (WKWebView) and macOS (Electron) runs on the owner's Mac mini; add MV-01; results feed ADR-0001/0002.
- [x] **P1.04 — G-02 SQLite WASM + FTS5 + OPFS.** Worker store on Chromium, Firefox, WebKit, Electron, Android WebView: persistence, quota, eviction, 100k-row timings.
- [x] **P1.05 — G-02 tokenizer, encryption, verdict.** ı/İ ş ğ ç ö ü + CJK tests, tokenizer choice, at-rest key per surface incl. FTS index, plugin fallback; ADR-0002 verdict.
- [x] **P1.06 — G-03 reader spike and verdict.** Golden corpus seed, sandboxed iframe + DOMPurify + CSP snapshots on all engines, escape probes, fuzz smoke; ADR-0003 verdict.
- [x] **P1.07 — G-04 composer bake-off.** TipTap vs Lexical: paste hygiene, IME, RTL, CID images, typing ≤30 ms on a huge quoted thread; verdict in ADR-0004.

### Kabul kriterleri
- ADR-0001…0004 state pass, fail + fallback, or "pending MV-01" with numbers; no native code (I-01).

### Doğrulama
```bash
npm run verify:task -- spikes/G-01
npm run docs:check
```

### Artifact'ler
`spikes/G-01…G-04/`, `docs/benchmarks/*`, ADR-0001…0004.

### Riskler
Mobile WebView speed; OPFS on WKWebView.

### Handoff
Verdicts fix P4/P6 stack choices.

## Closed-task detail

Full text of closed tasks in open phases, moved from TODO.md to keep it within its size budget (P11 review r1). TODO.md keeps each task's checkbox and title.

### P0

- [x] **P0.01 — Freeze the blueprint.** Bit-identical copy + `SHA256SUMS`; prove `blueprint:check` fails on a one-byte edit (I-17).
- [x] **P0.02 — Living docs tree and traceability matrix.** Every blueprint section mapped in `docs/reference/blueprint-map.md`, loss = 0; `docs:check` green.
- [x] **P0.03 — ADR library and ARCHITECTURE.md.** ADR-0001…0019 with the five checked headings and a named Enforcement; `ARCHITECTURE.md` links them.
- [x] **P0.04 — Root contract and path rules.** `AGENTS.md`, `CLAUDE.md`, `.claude/rules/*.md`, root budget gate; prove the gate fails on an oversized root file.
- [x] **P0.05 — Gates and entry points.** `next`, `docs:check`, `blueprint:check`, `invariants:check`, `ci:guard`, `verify:*`, `gates:test`; each proven red once.
- [x] **P0.06 — TODO.md and first full verification.** This file passes `next --check-budget`/`--summary`; first `verify:batch` result in `RUNLOG.md`.
- [x] **P0.09 — Apply AGPL-3.0 license decision.** LICENSE, NOTICE, SPDX headers, INV-LICENSE gate, docs/ADR-0014 wording; prove the gate red once.

### P2

- [x] **P2.01 — Spike toolchain and Stalwart.** Rust via rustup (user-level, pinned); Stalwart in Docker (fixed tag, `t3.project=towhom`); cargo test logs in via IMAP + JMAP.
- [x] **P2.02 — G-05 crate audit and IMAP/SMTP spike.** License/upkeep of §5.4 crate candidates; Stalwart: UIDVALIDITY, QRESYNC, IDLE, MOVE, APPEND, lost `DATA` reply; cargo tests.
- [x] **P2.03 — G-05 JMAP spike and connection scale.** Discovery, `Email/changes`, `cannotCalculateChanges`, EventSource, `ifInState`; bytes per idle connection (§16.2).
- [x] **P2.05 — G-06 corpus and evaluator.** Synthetic EN+TR corpus over §10.6 strata + other-language samples, datasheet, leak-free splits, locked hold-out; §10.6 metrics tested.
- [x] **P2.06 — G-06 license audit and bake-off.** §10.2 candidates: license/provenance, zero-shot on taxonomy v1 with sample sizes; results in `docs/benchmarks/`.
- [x] **P2.07 — G-06 serving runtime.** ONNX parity, ONNX Runtime vs `gliner2` sidecar: p95 vs <50/<150/<5 ms, cold start, RSS, INT8/FP32, cost/1M; interim verdict in ADR-0008.
- [x] **P2.09 — G-07 Web Push and relay design.** VAPID push from Rust to Chromium/Firefox with opaque event ID; relay options A/B/C threat analysis + degraded mode in ADR-0013.
- [x] **P2.11 — G-06 serving bench: record ONNX export metadata on cached re-runs.** `spikes/G-06/g06/serving.py:484`: cached `bench()` skips the saved export info (`serving.json` lacks `export`); fixed, cached re-run test. Kaynak: P2 faz review.
- [x] **P2.12 — G-07 spike: strict loopback check for plaintext HTTP push endpoints.** `spikes/G-07/src/lib.rs:168`: `starts_with("http://127.0.0.1")` accepted `127.0.0.1.attacker.example`; exact host compare, negative test. Kaynak: P2 faz review.

### P3

- [x] **P3.02 — G-08 Gmail app-password flow.** Clickable guided flow (2SV, Advanced Protection, admin block, storage note) + usability script; add MV-02; verdict in ADR-0009.
- [x] **P3.03 — G-09 store review and signing dry run.** Store policy checklist; local signing scripts for five packaged targets with unsigned mode, never CI (I-18).
- [x] **P3.05 — G-10 dependency audit tool.** `tools/license-audit` (npm + cargo) per §15.1 allow/deny list; prove with a deliberate GPL dependency.
- [x] **P3.06 — G-10 contributor agreement options.** CLA vs DCO vs none under AGPL-3.0-only; consequences for separate commercial licensing; recommendation in ADR-0014 for M04.
- [x] **P3.08 — Feasibility exit.** All G-01…G-10 ADRs carry pass, fail + fallback or "pending M.."; gate table in `docs/reference/implementation-plan.md` updated.
- [x] **P3.09 — Preflight per-platform loggingBehavior.** `spikes/G-09/lib/preflight.mjs:23` read only top-level `loggingBehavior`, so `android`/`ios` debug logging skipped the exit-6 blocker; check per platform, regression test. Kaynak: P3 faz review.

### P4

- [x] **P4.01 — Toolchains.** Install pnpm (corepack) and Rust (rustup) if absent; pin Node, pnpm, Rust (`rust-toolchain.toml`); prove versions match pins in a fresh shell.
- [x] **P4.02 — Client workspace.** pnpm workspace + `apps/client` (Vite, React, strict TS) with the §18.1 `src/` folders; one vitest test; build green.
- [x] **P4.03 — Backend workspace.** Cargo workspace with the §5.5 crates + `bin/{api,worker}`; arch test: `domain` has no HTTP/DB deps; `cargo test --workspace` green.
- [x] **P4.04 — Real verify:batch.** eslint, tsc, vitest workers, clippy, parallel cargo tests, gates, build in `verify.sh`; ≤ ~10 min; prove a planted lint error fails it.
- [x] **P4.05 — Real verify:smoke.** Start backend with fake-provider stub + web client, Playwright drives start page, stop; prove it fails with backend down.
- [x] **P4.06 — OpenAPI skeleton.** `contracts/openapi.yaml`: capabilities, error shape, §13.2 headers and status map; generated TS + Rust clients. Kritik yol.
- [x] ⛓P4.06 **P4.07 — Contract drift gate (I-16).** Regenerate-and-diff in K2; prove a hand edit of generated code fails it. Kritik yol.
- [x] **P4.08 — i18n scaffolding (I-14).** EN/TR catalogues, lint against literal UI strings, key-parity gate; prove with a missing TR key and a literal JSX string.
- [x] **P4.09 — Design tokens (§3.1).** Themes, contrast, type scale, density, 8-pt spacing, one accent, semantic colours, 100–200 ms motion + reduced motion; snapshots.
- [x] **P4.10 — License and supply-chain gates (I-13).** License audit, INV-LICENSE, frozen lockfiles, secret/vuln scans, bundle budget (§16.1); each proven red once.
- [x] **P4.11 — Architecture gates (I-05, I-11).** `decision-engine` ↛ `ai-gateway`; REST/MCP only via service layer; features ↛ network/DB; each proven red once.
- [x] **P4.12 — Bootstrap and CI jobs.** extend `infra/scripts/bootstrap.sh` (deps, Postgres + Stalwart, `.env` template, idempotent) + real `ci.yml` jobs; `ci:guard` green.
- [x] **P4.13 — bootstrap.sh `tool()` fails on a missing tool.** `infra/scripts/bootstrap.sh:34` judged a tool by `head`'s exit status; check `command -v` and the tool's own status, planted-tool test. Kaynak: P4 faz review.
- [x] **P4.14 — Rust client keeps the error envelope on an unknown ErrorCode.** `decode()` in `infra/scripts/openapi_gen.py:709` dropped message/retryable/request_id for an additive code; follow the TS rule, test it. Kaynak: P4 faz review.
- [x] **P4.15 — towhom-api stub: P4.06 error envelope and X-Request-Id.** `backend/bin/api/src/lib.rs:82` answered flat error bodies without `X-Request-Id`, against `contracts/openapi.yaml`; align stub, contract test. Kaynak: P4 faz review.
- [x] **P4.16 — Rust client: reject a JSON array as an error envelope.** `infra/scripts/openapi_gen.py:880`: a 429 body `{"error":["quota_exceeded","msg",true,"req_q1"]}` is accepted positionally as `UnknownCode`; it must stay `ClientError::Unexpected`. Test in `generated_client.rs`. Kaynak: P4 faz review (P4-R1-1, minor).
- [x] **P4.17 — towhom-api stub: echo X-Request-Id past a non-UTF-8 header.** `backend/bin/api/src/lib.rs:150`: the UTF-8 line reader stops at a header with byte 0xE9, so `GET /health` returns a generated ID instead of echoing `req_123`. Read header lines as bytes; test in `contract.rs`. Kaynak: P4 faz review (P4-R1-2, minor).
- [x] **P4.18 — Rust client: an extra field must not hide a valid error envelope.** `infra/scripts/openapi_gen.py:1002`: a 429 with `Retry-After: 120` and `{"error":{...},"diagnostic":1e400}` returned `ClientError::Api` before the JSON-first decode; now the unrepresentable extra number yields `Unexpected` and drops the retry info. Decode only the `error` object strictly; test in `generated_client.rs`. Kaynak: P4 faz review (P4-R0-2, minor).
- [x] **P4.19 — Rust client: reject a duplicate `error` key.** `infra/scripts/openapi_gen.py:1002`: a 403 body `{"error":[],"error":{"code":"scope_required",...}}` is accepted as `ClientError::Api` because `serde_json::Value` keeps the last key; the direct parse rejected it as `Unexpected`. Keep duplicate-key rejection; test in `generated_client.rs`. Kaynak: P4 faz review (P4-R0-3, minor).
- [x] **P4.20 — Bring TODO.md under the 60 KB budget.** `infra/scripts/doc_budget.py:32`: TODO.md is 64 KB > 60 KB, so `docs:check` exits 5 and full K2 is red (pre-existing; archiving P4 alone leaves 61.5 KB). Archive closed phases with `--archive-phases` until under budget. Kaynak: P4 faz review (P4-R0-4, P4-K2, major).

### P5

- [x] **P5.01 — Domain model.** Canonical IDs (UUID/ULID), mail/thread model, commands, capabilities, §7.1 error taxonomy; property tests.
- [x] **P5.02 — Storage and migrations.** SQLx, migration runner, fresh + upgrade migration harness; `timestamptz`, `revision BIGINT`, tombstones. Kritik yol.
- [x] **P5.03 — Tenancy schema.** organizations, users, memberships, teams, idp_configs (incl. mail OAuth client), policies, devices; tenant FKs + RLS. Kritik yol.
- [x] **P5.04 — Authorization + cross-tenant harness (I-09).** RLS + explicit checks, personal org, role map; harness over all endpoints/tools; unchecked route fails. Kritik yol.
- [x] **P5.05 — Mailbox and metadata schema.** §9.4 mailbox and message tables (no body), `provider_secrets` with own role, field encryption + keyed hash. Kritik yol.
- [x] **P5.06 — Remaining §9.4 schema.** All other §9.4 table groups (classification to consent/deletion) + index plan; migration tests. Kritik yol.
- [x] **P5.07 — Auth.** OIDC/OAuth 2.1 + PKCE in system browser, rotating refresh tokens, step-up, session/device revoke (§14.3); CSRF/substitution tests. Kritik yol.
- [x] **P5.08 — Credential vault (I-10).** Envelope encryption, KMS/file KEK, single writer, own DB role, decrypt only in connection-manager; prove other decrypts fail. Kritik yol.
- [x] **P5.09 — Log and telemetry allowlist (I-10, I-15).** Allowlisted log schema; scan logs for secrets, body, subject, sender; deliberately logged secret fails. Kritik yol.
- [x] **P5.10 — Jobs and outbox.** §8.3 leased job states, jittered backoff, Retry-After, coalescing, priority lanes, ID-only dead letters; crash-before-ack test. Kritik yol.
- [x] **P5.11 — Change feed and live channel.** Monotonic `change_seq`, signed tenant-bound cursors, event dedupe, `WS /v1/live` with reconnect cursor. Kritik yol.
- [x] **P5.12 — Provider trait and fake provider.** `ProviderAdapter`, capabilities, typed errors; deterministic fake provider with scripted failures (§15.2). Kritik yol.
- [x] **P5.13 — API core and sync endpoints.** Shared service layer + quota; capabilities, me, snapshot, changes, idempotent `POST /v1/actions` (409), operations, health; mount `WS /v1/live` (P5.11 `events::live::LiveTransport`). Kritik yol.
- [x] **P5.14 — No-body gates (I-06, E08).** Schema scan (no body/MIME/prompt/embedding column or backend FTS) + canary leak scan of DB, jobs, logs, traces; red once. Kritik yol.
- [x] **P5.15 — Audit writer.** Immutable `audit_events` (§9.3 fields, never body/prompt), append-only test; audited least-privilege operator access.
- [x] **P5.16 — API composition root.** `bin/api` serves the `server-api` router: pool, cursor keyring, quota limits, `run_live_listener`, graceful shutdown; Postgres process smoke test. Bağımlılık: P5.13.
- [x] **P5.17 — Reject malformed snapshot `page_token` timestamps with 400.** Was 500; see [sync.md](docs/architecture/sync.md#p517-snapshot-page-token). Kaynak: P5 faz review.
- [x] **P5.18 — Accept the largest page token the server emits.** Years 10000–294276 accepted; see [sync.md](docs/architecture/sync.md#p517-snapshot-page-token). Kaynak: P5 faz review.
- [x] **P5.19 — Reap the API child on listener-wait timeout.** `backend/bin/api/tests/root.rs:363` panics before `child.kill()`, leaving the API running. Kaynak: P5 faz review.

### P6

- [x] **P6.01 — LocalStore.** SQLite WASM/FTS5 Worker (ADR-0002), §9.5 schema per instance + org, encrypted caches, purge + crypto-erase, sign-out purge; migration tests.
- [x] **P6.02 — PlatformAdapter + web adapter.** Capability flags; Service Worker, Web Push, WebCrypto, File System Access; lint: features never branch on platform.
- [x] **P6.03 — Backend-only network layer (I-03).** Generated client over HTTPS + WSS, CSP `connect-src` = backend; prove a deliberate provider-host call is refused. Kritik yol.
- [x] **P6.04 — Sync engine.** §8.3 page application in a Worker (atomic, `next_cursor`, dedupe, `reset_required` → snapshot); property tests. Kritik yol.
- [x] **P6.05 — Outbox and optimistic projection.** §8.4 `local_action` states, per-account order, desired state, two-device merge rules; property tests. Kritik yol.
- [x] **P6.06 — Sign-in and server address.** OIDC in system browser; address control (empty = official): HTTPS, cert, capability handshake, identity, cached, own profile.
- [x] **P6.07 — Basic inbox, reader, compose.** Virtualized cursor-paged list from Worker DTOs, sandboxed reader with skeleton fetch, plain compose with offline pending send.
- [x] **P6.08 — Electron shell.** contextIsolation, sandbox, no nodeIntegration, IPC allowlist, locked navigation, bundled app, `safeStorage`; INV-SHELL green. Kritik yol.
- [x] **P6.09 — Capacitor shell.** Bundled app, locked navigation, Keychain/Keystore + push plugins; Android debug build, iOS project generated; INV-SHELL green. Kritik yol.
- [x] ⛓P6.07 **P6.10 — Offline round-trip e2e (E04).** Offline archive + compose → restart → reconciled exactly once (fake provider, web + Electron) in `verify:smoke`. Kritik yol.
- [x] **P6.11 — Backend sign-in endpoints.** `GET /v1/auth/authorize`, IdP callback and token endpoint (code redemption, refresh rotation) in the contract and `server-api` over `auth`; client `TokenEndpoint`, mock-IdP e2e. Kritik yol.
- [x] **P6.12 — Ignore stale server handshake in SignInScreen.** `SignInScreen.tsx:96`: a late `connect()` for an edited-away address set `verified`; request token + regression test. Kaynak: P6 faz review.
- [x] **P6.13 — Save the server only for the latest handshake.** `apps/client/src/session/connect.ts:23`: stale handshake A still saves A after B won; persist only the latest, regression test. Kaynak: P6 faz review.
- [x] **P6.14 — Keep an in-flight sign-in valid after the shared server changes.** `apps/client/src/app/App.tsx:91`: an old pending login (no `address`) falls back to current server B and the callback is rejected; use its `instanceId`, regression test. Kaynak: P6 faz review.
- [x] **P6.15 — Do not revoke the winning session on a superseded retry pair.** `backend/migrations/20261209000014_token_retry.up.sql:157` (regression): refreshing both same-key retry pairs hits the reuse branch and revokes the session; allow one use, two-pair test. Kaynak: P6 faz review.

### P7

- [x] **P7.01 — MIME parse and canonicalize.** Decoding, nested multipart, charsets/UTF-8, attachment descriptors, bounded sizes; property tests. Kritik yol.
- [x] **P7.02 — Server sanitizer and text extraction.** HTML first pass, inert remote URLs, pixels blocked; HTML→text, quote/signature segmentation, language tag. Kritik yol.
- [x] **P7.03 — MIME/HTML fuzzing.** cargo-fuzz: malformed MIME/HTML/UTF-8, header injection, decompression bombs, time/memory bounds; short run in K2. Kritik yol.
- [x] **P7.04 — SSRF egress guard.** §14.1 deny rules, DNS rebinding, redirect guard, self-host opt-in; shared by mail hosts, webhooks, BYOK, image proxy. Kritik yol.
- [x] **P7.05 — IMAP connect and IDs.** TLS only, CAPABILITY, special-use LIST, `(account, mailbox, uidvalidity, uid)` + `X-GM-MSGID`; legacy IMAP4rev1 test. Kritik yol.
- [x] **P7.06 — IMAP delta and IDLE.** CONDSTORE/QRESYNC, expunge tombstones, UIDVALIDITY re-map + pending review, bounded IDLE + backoff, polling; IDLE-drop test. Kritik yol.
- [x] **P7.07 — IMAP mutations and search.** Flags, MOVE/UIDPLUS, safe copy+delete (no global EXPUNGE), archive map, APPEND, `SEARCH`/`X-GM-RAW`. Kritik yol.
- [x] **P7.08 — SMTP submission.** 587/465 TLS, SMTPUTF8/SIZE, stable Message-ID, BCC envelope-only; lost `DATA` reply → reconcile via Sent, never retry. Kritik yol.
- [x] **P7.09 — Hide explicit zero values in CSS hiding check.** `backend/crates/mime/src/css.rs:322`: `opacity:0.0`, `font-size:0.0px`, `.0` were not marked hidden, so hidden prompt-injection text reached AI context. Parse numerically; regression test. Kaynak: P7 faz review.
- [x] **P7.10 — De-duplicate LIST mailboxes with a hash set.** `backend/crates/provider-imap/src/session.rs:534`: `list_mailboxes` was quadratic over up to 100,000 LIST lines. Use a `HashSet`; regression test. Kaynak: P7 faz review.
- [x] **P7.11 — Let a later CSS declaration override an earlier zero.** `backend/crates/mime/src/css.rs:336`: `opacity:0.0; opacity:1` is shown by browsers but counts as hidden (first zero wins), so text or a visible image is dropped. Use the last declaration; add a regression test. Kaynak: P7 faz review.

### P8

- [x] **P8.01 — JMAP adapter.** Guarded discovery, query/get/changes, `cannotCalculateChanges` → snapshot, limits, EventSource, `ifInState`, streamed blobs. Kritik yol.
- [x] **P8.02 — Presets.** All §7.2 presets incl. Other + autodiscovery: auth method, limits, archive map, capabilities; table tests. Kritik yol.
- [x] **P8.03 — Connection manager.** Fenced leases, IDLE/poll scheduling, per-account/provider limits, backoff, circuit breakers; two-worker lease test. Kritik yol.
- [x] **P8.04 — Connect and disconnect.** `POST /v1/accounts` (credential → vault, OAuth start); `DELETE` + step-up runs the §9.2 disconnect cascade. Kritik yol.
- [x] **P8.05 — XOAUTH2 flow.** PKCE S256, state/nonce, exact redirects, single-flight refresh, reconnect; admin-consent/IMAP/SMTP-off errors; mock IdP. Kritik yol.
- [x] **P8.06 — Initial sync (E05).** §8.2 watermark, newest pages first, scoped bodies, replay of snapshot-time changes, duplicate-safe resume; race test. Kritik yol.
- [x] **P8.07 — Delta sync, backfill, batch.** §8.1–8.3 delta pipeline, atomic cursor commit, reconciliation, scoped resync; staged backfill; per-mailbox batch; PostgreSQL `SyncStore` for the P8.06 engine. Kritik yol.
- [x] **P8.08 — Threading and streaming.** §8.6 threading, never cross-account; short-lived scoped body/attachment streams with limits. Kritik yol.
- [x] **P8.09 — Drafts and send state machine.** `/v1/drafts` → APPEND/`Email/set`; §8.5 send states + `operation_dedupe`; property test: no automatic duplicate send. Kritik yol.
- [x] **P8.10 — Scheduled send.** §8.5 rules: `waiting_for_sync`, transient fetch or native scheduling, external-edit pause, atomic cancel, revoke cancels. Kritik yol.
- [x] **P8.11 — Sync chaos suite.** Random ops converge (provider = backend = client) under duplicate/reordered/lost events, crashes, stale cursor, expired lease, revoke.
- [x] **P8.13 — Mailbox OAuth endpoints.** Contract + `server-api`/`service` over `auth::mailbox_oauth`: authorize (`next=oauth_authorization` → URL; reconnect for `refresh_status=revoked`), pending authorizations kept server-side single use, provider callback (token endpoint over HTTPS with client auth, JWKS) → vault + account state; mock-IdP e2e. Kaynak: P8.05 (engine done; endpoints split out). Kritik yol.
- [x] **P8.14 — Sync worker wiring.** `bin/worker` per lease ([sync.md](docs/architecture/sync.md#sync-worker-wiring-p814)). Kritik yol.
- [x] **P8.15 — Body and attachment stream endpoints.** Contract + `server-api`/`service` over `provider_sync::stream`: grant issue for a granted `read` message (body / attachment part) → short-lived URL, stream GET verifying the grant against the caller, `admit_size` from the stored size, provider fetch through the account's adapter, the `AttachmentStream` headers; too-large errors; client production `BodySource` + attachment download; cross-tenant negative tests. Kaynak: P8.08 (engine done; endpoints split out). Kritik yol.
- [x] **P8.16 — Draft and send endpoints.** Contract + `server-api`/`service` over `provider_sync::send`: draft create/update, send with optional `send_at`, cancel, send state in `GET /v1/operations/{id}`, client dispatch of `pending_send` drafts, cross-tenant negative tests; scopes, idempotency and approval details in [sync.md](docs/architecture/sync.md#p816-draft-and-send-endpoints). Kaynak: P8.09 (engine done; endpoints split out). Kritik yol.
- [x] **P8.17 — Concurrent idempotent send retry replays.** `PgSendStore::insert_send`: a concurrent request with the same key and digest got `Busy` (409) after the draft lock instead of a replay; re-check the key after the lock, with a concurrent PG test. Kaynak: P8 faz review.
- [x] **P8.18 — Message location flags follow the message.** `set_locations` (`backend/crates/provider-sync/src/pg.rs:707`) uses `ON CONFLICT (folder_id, message_id) DO NOTHING`, so a message marked read while staying in its folder leaves `message_locations.flags` stale (0) while `messages.flags` updates (line 807); update flags on conflict, with a test. Kaynak: P8 faz review.
- [x] **P8.19 — Disconnect counts cancelled scheduled sends.** `remove_account` (`backend/crates/service/src/accounts.rs:632-640`) computes `jobs_cancelled` from `jobs` and `scheduled_actions` only; scheduled sends in `operation_dedupe` (`action = 'send'`, `scheduled_for IS NOT NULL`, `send_state = 'scheduled'`) are deleted by the cascade but not counted, so `AccountDisconnected.jobs_cancelled` reads 0 instead of 1; include them in the count, with a test. Kaynak: P8 faz review.
- [x] **P8.20 — Image proxy and unsubscribe endpoints.** Backend for the P11.04 sources (ux.md). Kaynak: P11.04. Kritik yol.
- [x] **P8.21 — Provider search endpoint.** `POST /v1/search` for the P11.07 `ServerSearchSource` (sync.md). Kaynak: P11.07. Kritik yol.
- [x] **P8.22 — IMAP/JMAP worker adapters.** Scope: sync.md. Kaynak: P8.14. Kritik yol.
- [x] **P8.23 — Backfill plan endpoint.** Scope: sync.md. Kaynak: P8.14. Kritik yol.

### P9

- [x] **P9.01 — Preprocessing, state, sender context.** Deterministic clean text, truncation, trusted header facts, decayed `sender_context`; golden tests; p95 < 5 ms. Kritik yol.
- [x] **P9.02 — Model artifact.** Checksum-pinned ADR-0008 weights + card, license, datasheet in `models/registry`; image; load fails on mismatch. Kritik yol.
- [x] **P9.03 — Serving and task registry.** Warm pool, one batched pass for taxonomy v1 + bounded custom labels; p95 latency bench recorded. Kritik yol.
- [x] **P9.04 — Calibration and commit.** Scores → important/not_important/needs_review/pending, bounded per-user shift; commit only on matching revision + model. Kritik yol.
- [x] **P9.05 — Availability and overload (E06).** Model down → visible `pending`; overload → visible delay, new mail first; flood test hides nothing. Kritik yol.
- [x] **P9.06 — No-LLM, no-rule test (I-05, E11).** Egress spy + arch test in K2; a deliberate LLM call and rule branch both fail. Kritik yol.
- [x] **P9.07 — Model regression gate.** §10.6 metrics per language on the locked hold-out on model/preprocessing change; fast subset in K2. Kritik yol.
- [x] **P9.09 — Rollout and cost.** Versioned models, shadow/canary on aggregates, instant rollback, no forced reprocessing; capacity record schema, `measure_capacity` and record gate for throughput/RSS/cost per 1M (real records: P9.10). Kritik yol.
- [x] **P9.11 — Gate enforces the baseline.** `regression.rs:653` `gate()` ignores `previous_model_version`: a wrong, empty or null baseline passes; require the replaced model's valid record. Kaynak: P9 faz review.
- [x] **P9.12 — Per-user priority survives a shared classification.** `commit.rs:161`: B's `pending` is discarded once A is `classified` at that revision and B overwrites A's confidence; two-user test. Kaynak: P9 faz review.
- [x] **P9.13 — Language bucket uses the primary tag.** `rollout.rs:380` sends `tr-TR`/`en-US` to `other`; bucket by primary subtag. Kaynak: P9 faz review.
- [x] **P9.14 — Preprocess p95 test is load-proof.** `tests/preprocess.rs:278` wall-clock p95 < 5 ms in debug fails K2 under load; use release or relax. Kaynak: P9 faz review.

### P10

- [x] **P10.01 — Importance, overrides, virtual boxes.** Reason codes, §10.5 override API (newest wins, survives upgrades), §4.1 box groups with consistent counts. Box groups split to P10.11.
- [x] **P10.02 — Provider-immutability test (I-07, E09).** Mutation spy over classification, overrides, Screener, snooze in K2; deliberate flag write fails.
- [x] **P10.03 — Custom box contract.** `contracts/box-schema`: typed allowlisted filter AST, limits, no SQL/regex/code, tenant isolation, `view_only`; fuzz tests. Kritik yol.
- [x] **P10.05 — Smart boxes UI (UX-07, E10).** Create from natural language, preview on existing mail, explanation, correction, drag reorder; e2e.
- [x] **P10.06 — Screener (UX-10).** Default off; first-time senders wait for allow/deny stored as override; nothing deleted or moved; e2e.
- [x] **P10.07 — Action views and safety net (UX-08).** Action Required / Awaiting Reply (date filter, one-action correction, uncertain shown); "possibly missed" list. One-action correction = new per-message override `task_correction` (owner decision KR38, ADR-0024).
- [x] **P10.08 — Push delivery (E07).** Web Push/APNs/FCM with opaque ID + type, opt-in previews, encrypted tokens, delta reconcile; mock gateways; devices-off test. Kritik yol.
- [x] **P10.10 — Classification to client.** Decision + reason codes in sync → `applyClassifications` (P11.01); the caller's Screener choices too → `recordScreenerChoice` (P10.06, so a choice made on another device applies here).

### P11

- [x] **P11.01 — Important + Unified Inbox (UX-01).** All active mailboxes, account filter, pending/needs-review surface, unread counter, "Why important?"; component + e2e.
- [x] **P11.02 — Folders and layouts (UX-02).** Provider folders + virtual map, mailbox identity; three/two/one-pane responsive tree; visual regression light/dark/RTL/density.
- [x] **P11.03 — Reader (UX-03).** UX-03 criteria: thread, real sender + Reply-To, DOMPurify in sandboxed iframe + CSP, headers/source, collapsed quotes. Kritik yol.
- [x] **P11.04 — Remote content, links, unsubscribe.** Images on action via backend proxy; links in system browser; RFC 8058 one-click only, never for suspected spam. Kritik yol.
- [x] **P11.05 — Reader corpus gate.** Golden-corpus visual regression on three engines + Electron and sandbox-escape tests (`tests/html-corpus`) in K2. Kritik yol.
- [x] **P11.06 — Optimistic actions.** Archive/delete/move/star/read ≤50 ms feedback, undo, batch partial success, mark-read preference, cache-first open; e2e.
- [x] **P11.07 — Search (UX-05).** Local FTS5 + filters, local-first + coverage indicator, `POST /v1/search` fallback; Turkish casing/diacritics + CJK tests (E12).
- [x] **P11.08 — Attachments and contacts (UX-11).** Attachment explorer + correspondent history from metadata; sandboxed preview, no executable auto-open.
- [x] **P11.09 — Offline scope and sync health (UX-13).** Per-mailbox scope (§6.4 defaults), quota/eviction notice; offline, last sync, pending, outage, retry.
- [x] **P11.10 — Client perf benches.** List ≤50 ms (100k), open ≤100 ms, search ≤100/300 ms, frame ≤16.7 ms with recorded setup; regression gate after baseline.
- [x] **P11.11 — Client budgets at 100k.** Bring the P11.10 bench medians and p95 within budget (simple search median over 100 ms on every surface; list/open/frame tails), re-record the baseline; numbers in `docs/benchmarks/client-perf.md`.
- [x] **P11.12 — Keep multi-selection on automatic mark-read.** `MailWorkspace.tsx:269`: quiet `act(set_read)` still runs `setSelected(new Set())`, so opening an unread row clears ticked rows; detail in ux.md. Kaynak: P11 faz review.
- [x] **P11.13 — Report incomplete coverage for has-attachment/unread-only search.** `store/search.ts:167`: with no text term `mailboxComplete` is true while envelopes are missing (`has_attachments` NULL); needs `indexed === messages`; detail in ux.md. Kaynak: P11 faz review.
- [x] **P11.14 — Open budget in a browser production build.** Browsers bench a production build (`vite preview`); `openHtml` median 67–68 ms; done in the P11.11 review fix. Kaynak: P11.11.

### P13

- [x] **P13.01 — Context builder.** §11.3 representations, spans, reported omissions, token estimate; `POST /v1/context`; ≥50 % reduction bench [TARGET]. Kritik yol.
- [x] **P13.02 — Gateway interface and registry.** §11.1 interface, dynamic model registry + `GET /v1/models`, deterministic mock provider. Kritik yol.
- [x] **P13.03 — Router and AI policy.** §11.1 auto router, no silent provider switch, org AI policy; prove mail works with AI off. Kritik yol.
- [x] **P13.04 — BYOK (E13).** Vault key with consent, never logged/echoed, revoke, SSRF-checked custom URLs, no credit use; tests. Kritik yol.
- [x] **P13.05 — Request lifecycle.** `POST /v1/ai/requests` per §11.4: checks → context → reserve → invoke → schema → settle; leak scan extended. Kritik yol.
- [x] **P13.06 — AI features and panel (UX-14).** Summary, reply draft, rewrite, translate with sources; model choice, credit indicator, preview, separately authorized apply.
- [x] **P13.07 — AI search.** Lexical candidates + provider search + transient rerank, `searched_scope` + `coverage`; test: no persistent embeddings or vector index.
- [x] **P13.08 — Injection defense and red-team gate.** §11.5 controls; `tests/injection-suite` (zero-click exfiltration) in K2, proven by weakening a guard. Kritik yol.
- [x] **P13.09 — AI eval suite.** §17.1 AI evaluation class on deterministic mocks; opt-in real-provider runs.

### P15

- [x] **P15.01 — Entitlements.** `GET /v1/entitlements` from config-driven §2.1 matrix; client claims never grant; classifier identical on every plan. Includes the custom smart box count (M11; P10.04 keeps only the 200-per-member engineering bound until then). Kritik yol.
- [x] **P15.02 — Credit ledger.** Append-only integer units, reserve → settle/release, `GET /v1/credits`, hard caps; concurrent-reservation tests; BYOK never debits. Kritik yol.
- [x] **P15.03 — Subscriptions and billing webhooks.** §2.2 state machine from verified, deduplicated events + reconciliation; fake vendor. Kritik yol.
- [x] **P15.06 — Limits, trial, plan UI (E14, E18).** §2.2 over-limit grace without data loss, 7-day AI trial, top-ups, plan/credit UI; tests on fakes. Kritik yol.
- [x] **P15.07 — Self-host entitlements and abuse controls.** All-unlocked local provider never calls official billing; §14.1 free-tier abuse controls. Kritik yol.

### P12

- [x] **P12.02 — Compose safety and Undo Send.** Sanitized paste, CID images, size limits, Reply-All preview, external-domain + BCC guards, 5–30 s undo delay; typing ≤30 ms.
- [x] **P12.03 — Palette, shortcuts, gestures (UX-06).** Command palette, remappable Cmd/Ctrl shortcuts with collision check, gestures with non-gesture alternatives.
- [x] **P12.04 — Snooze, scheduled, follow-up (UX-09).** Virtual `snoozed_until` + push, capability-aware scheduled view with cancel, follow-up states, working hours.
- [x] **P12.05 — Settings (UX-12), slice 1 ([ADR-0020](docs/adr/0020-settings-ux12-delivered-in-slices.md)).** Every UX-12 section incl. server address, notification preview opt-in, AI/BYOK, agent access, export/delete. Delivered (ADR-0020 slice 1): server address + switch, mailboxes + Disconnect, offline scope, notification preview opt-in UI behind its source, AI consent + managed/BYOK model choice, privacy, plan. Remaining slices: preview consent endpoint + source P10.13, BYOK keys + export/delete P12.11, agent access P14.06, mounting in the app P12.13.
- [x] **P12.06 — Onboarding (§3.2), without Other autodiscovery ([ADR-0021](docs/adr/0021-onboarding-other-preset-and-journeys-deferred.md)).** Delivered: steps 1–6, preset picker, guided Gmail / Workspace app password, iCloud / Yahoo / Fastmail app passwords, Microsoft sign-in in the system browser, plain-language credential note before every password field, first inbox, intro and optional AI consent; journeys as component tests against a fake API. Not in this item (ADR-0021): "Other (IMAP/JMAP)" autodiscovery and manual server settings are P12.12 (done 2026-12-17); browser/Electron journeys done in P12.09, devices MV-03.
- [x] **P12.07 — Device security ([ADR-0022](docs/adr/0022-public-computer-store-open-with-app-shell-store.md)).** Session/device list + revoke, optional app lock, "public computer" mode with no persistent cache; tests. Delivered and remaining: ADR-0022 (app-shell store open P12.13).
- [x] **P12.08 — Accessibility and Turkish.** ARIA, focus order, RTL, high contrast, reduced motion/transparency, type scaling; axe in Playwright; complete TR strings (E12 UI).
- [x] **P12.09 — Six-surface journeys (E01), machine surfaces ([ADR-0023](docs/adr/0023-e01-journeys-machine-surfaces-android-mobile-smoke-later.md)).** Three engines + Electron in `verify:smoke`, Android via optional `verify:smoke mobile`, rest MV-03; publish capability matrix. Delivered and remaining: ADR-0023 (Android P12.14, mail session P8.33, devices MV-03).

### P14

- [x] **P14.02 — Scopes, grants, limits.** Audience-bound tokens, scopes, `/v1/agent-grants` (instant revoke), per-principal limits + 429; ungranted accounts hidden. Kritik yol.
- [x] **P14.03 — Approval queue (UX-16).** Approval bound to draft hash, account, recipients, action, expiry (§12.2); first-party decide; exact-preview UI. Kritik yol.
- [x] **P14.05 — Webhooks.** Challenge, HMAC-SHA256, secret rotation, SSRF guard, retries, dead letter, log, replay, scope re-check; §13.4 event schemas. Kritik yol.
- [x] **P14.06 — Developer settings (UX-15).** Tokens and scopes, MCP instructions, webhook secret rotation, delivery log, revoke; agent access reached from Settings (UX-12 slice, ADR-0020); e2e. Delivered as a Settings section (`features/developer/`); browser e2e moves to P12.13 (Settings not mounted).
- [x] ⛓P14.03 **P14.07 — Draft-only test (I-08, E15).** No MVP send without a human; agent send needs high-risk scope + approval; injected mail can't change recipients; bypass fails. Kritik yol. Delivered as `agent-api/tests/draft_only.rs` (REST + MCP, send spy) plus a pre-send re-check of the approved payload in `send_draft`.

## Closed task detail

## P4 — Foundation: monorepo, contracts, gates

- **ID:** P4
- **Durum:** DONE
- **Bağımlılık:** P1, P2
- **Amaç:** A pinned monorepo whose K1/K2 entry points run real lint, type, test, build and gates.
- **Blueprint:** P1 Foundation · docs: [conventions](docs/development/conventions.md), [verification](docs/development/verification.md)

### Alt işler
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P4.01 — Toolchains.**
- [x] **P4.02 — Client workspace.**
- [x] **P4.03 — Backend workspace.**
- [x] **P4.04 — Real verify:batch.**
- [x] **P4.05 — Real verify:smoke.**
- [x] **P4.06 — OpenAPI skeleton.**
- [x] ⛓P4.06 **P4.07 — Contract drift gate (I-16).**
- [x] **P4.08 — i18n scaffolding (I-14).**
- [x] **P4.09 — Design tokens (§3.1).**
- [x] **P4.10 — License and supply-chain gates (I-13).**
- [x] **P4.11 — Architecture gates (I-05, I-11).**
- [x] **P4.12 — Bootstrap and CI jobs.**
- [x] **P4.13 — bootstrap.sh `tool()` fails on a missing tool.**
- [x] **P4.14 — Rust client keeps the error envelope on an unknown ErrorCode.**
- [x] **P4.15 — towhom-api stub: P4.06 error envelope and X-Request-Id.**
- [x] **P4.16 — Rust client: reject a JSON array as an error envelope.**
- [x] **P4.17 — towhom-api stub: echo X-Request-Id past a non-UTF-8 header.**
- [x] **P4.18 — Rust client: an extra field must not hide a valid error envelope.**
- [x] **P4.19 — Rust client: reject a duplicate `error` key.**
- [x] **P4.20 — Bring TODO.md under the 60 KB budget.**

### Kabul kriterleri
- Fresh checkout → bootstrap → green K2; I-05/I-11/I-13/I-14/I-16 gates each shown red once.

### Doğrulama
```bash
cargo test --workspace && pnpm --filter client test
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
Workspace manifests, `contracts/openapi.yaml`, `tools/*`.

### Riskler
K2 runtime growth → parallel runners.

### Handoff
P5/P6 build inside this skeleton.

## P5 — Foundation: backend core

- **ID:** P5
- **Durum:** DONE
- **Bağımlılık:** P4
- **Amaç:** The backend core is proven by security-boundary and cross-tenant tests.
- **Blueprint:** P1 Foundation · docs: [data model](docs/architecture/data-model.md), [ADR-0010](docs/adr/0010-tenancy-roles-policy-audit.md)

### Alt işler
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P5.01 — Domain model.**
- [x] **P5.02 — Storage and migrations.**
- [x] **P5.03 — Tenancy schema.**
- [x] **P5.04 — Authorization + cross-tenant harness (I-09).**
- [x] **P5.05 — Mailbox and metadata schema.**
- [x] **P5.06 — Remaining §9.4 schema.**
- [x] **P5.07 — Auth.**
- [x] **P5.08 — Credential vault (I-10).**
- [x] **P5.09 — Log and telemetry allowlist (I-10, I-15).**
- [x] **P5.10 — Jobs and outbox.**
- [x] **P5.11 — Change feed and live channel.**
- [x] **P5.12 — Provider trait and fake provider.**
- [x] **P5.13 — API core and sync endpoints.**
- [x] **P5.14 — No-body gates (I-06, E08).**
- [x] **P5.15 — Audit writer.**
- [x] **P5.16 — API composition root.**
- [x] **P5.17 — Reject malformed snapshot `page_token` timestamps with 400.**
- [x] **P5.18 — Accept the largest page token the server emits.**
- [x] **P5.19 — Reap the API child on listener-wait timeout.**
- [x] **P5.20 — Snapshot pagination must not repeat rows when a page ends on a BC timestamp.** `backend/crates/service/src/sync.rs:412`: with live messages dated 2 BC and 3 BC and limit 1, the first page returns the 2 BC row and `to_char(... 'YYYY-MM-DD"T"...')` encodes it without the era; PostgreSQL reads the token year 0002 as AD, both rows still sort below it, so the endpoint returns the same row and token indefinitely (the pinned base uses the same formatter and comparison; pre-existing). Encode and compare the era, or reject BC `received_at` consistently. Kaynak: P5 faz review.

### Kabul kriterleri
- Cross-tenant negatives pass for every endpoint (blueprint P1 exit gate, security part).
- I-06/I-09/I-10/I-15 gates in K2, each shown red once.

### Doğrulama
```bash
cargo test -p tenancy -p storage -p auth -p events
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`backend/crates/*`, `backend/migrations/`.

### Riskler
RLS gaps; secrets in logs.

### Handoff
P6 uses sync endpoints; P7 implements `ProviderAdapter`.

## P6 — Foundation: client core and shells

- **ID:** P6
- **Durum:** DONE
- **Bağımlılık:** P4, P5
- **Amaç:** One client core runs in all three shells and passes the offline round-trip.
- **Blueprint:** P1 Foundation · docs: [client](docs/architecture/client.md), [sync](docs/architecture/sync.md)

### Alt işler
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P6.01 — LocalStore.**
- [x] **P6.02 — PlatformAdapter + web adapter.**
- [x] **P6.03 — Backend-only network layer (I-03).**
- [x] **P6.04 — Sync engine.**
- [x] **P6.05 — Outbox and optimistic projection.**
- [x] **P6.06 — Sign-in and server address.**
- [x] **P6.07 — Basic inbox, reader, compose.**
- [x] **P6.08 — Electron shell.**
- [x] **P6.09 — Capacitor shell.**
- [x] ⛓P6.07 **P6.10 — Offline round-trip e2e (E04).**
- [x] **P6.11 — Backend sign-in endpoints.**
- [x] **P6.12 — Ignore stale server handshake in SignInScreen.**
- [x] **P6.13 — Save the server only for the latest handshake.**
- [x] **P6.14 — Keep an in-flight sign-in valid after the shared server changes.**
- [x] **P6.15 — Do not revoke the winning session on a superseded retry pair.**
- [x] **P6.16 — Do not let an older handshake overwrite the server chosen in another tab.** `apps/client/src/session/connect.ts:33` (major, preexisting): the latest-check counter is per store object, so a slow check for A in one tab still saves A over B that another tab connected on the same origin; compare against the stored address or a shared token, regression test with two stores. Kaynak: P6 faz review.
- [x] **P6.17 — Keep an explicitly entered official URL custom when a legacy callback resumes.** `apps/client/src/session/signIn.ts:147` (minor): on a build storing only instanceId, the callback maps the official REST URL to an empty address, so a session the user selected as custom shows as official when capabilities report official=true; preserve the custom selection, regression test. Kaynak: P6 faz review.
- [x] **P6.18 — Document the superseded-sibling retry exception in the token contract.** `contracts/openapi.yaml:1174` (minor): the contract calls a second presentation of a superseded sibling's token reuse, but a same-key retry within the window returns 401 again and keeps the session; describe it in the token endpoint, drift check green. Kaynak: P6 faz review.

### Kabul kriterleri
- Blueprint P1 exit gate: offline round-trip with fake provider in `verify:smoke`; boundary (I-03, CSP) and cross-tenant tests green; I-01/I-02 gates green.

### Doğrulama
```bash
pnpm exec playwright test apps/client/e2e/offline.spec.ts
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`apps/client/src/{store,platform,sync}`, `apps/shell-*`.

### Riskler
Engine-specific Worker/OPFS quirks.

### Handoff
P11/P12 build only on these interfaces.

## P11 — Product UX: inbox, reader, search

- **ID:** P11
- **Durum:** DONE
- **Bağımlılık:** P6, P8
- **Amaç:** Reading and finding mail works on every surface within the performance budget.
- **Blueprint:** P4 Product UX · docs: [ux](docs/product/ux.md), [ADR-0003](docs/adr/0003-html-reader-sandbox.md)

### Alt işler
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P11.01 — Important + Unified Inbox (UX-01).**
- [x] **P11.02 — Folders and layouts (UX-02).**
- [x] **P11.03 — Reader (UX-03).**
- [x] **P11.04 — Remote content, links, unsubscribe.**
- [x] **P11.05 — Reader corpus gate.**
- [x] **P11.06 — Optimistic actions.**
- [x] **P11.07 — Search (UX-05).**
- [x] **P11.08 — Attachments and contacts (UX-11).**
- [x] **P11.09 — Offline scope and sync health (UX-13).**
- [x] **P11.10 — Client perf benches.**
- [x] **P11.11 — Client budgets at 100k.**
- [x] **P11.12 — Keep multi-selection on automatic mark-read.**
- [x] **P11.13 — Report incomplete coverage for has-attachment/unread-only search.**
- [x] **P11.14 — Open budget in a browser production build.**
- [x] **P11.15 — Keep retained correspondent names through the v8 re-key.** `store/localStore.ts:233`: the post-upgrade rebuild deletes and recreates correspondent rows from surviving envelopes, so a name kept only by the base (address-only message still linked) is lost and a contact search for it finds nothing. Kaynak: P11 faz review.
- [x] **P11.16 — Bound the FTS candidate scan for date-filtered searches.** `store/localStore.ts:478`: the second scan drops the upper date bound and materializes every newer hit before the final query discards it; keep the bound so the pass does not scale with the whole hit set. Kaynak: P11 faz review.
- [x] **P11.17 — Report incomplete coverage when the attachment flag is unknown.** `store/search.ts:204`: a message whose envelope has neither `hasAttachments` nor attachment metadata has `has_attachments` NULL, yet counts as indexed, so attachment search shows a complete empty result and skips the provider fallback. Kaynak: P11 faz review.
- [x] **P11.18 — Run the UX-01/02/03 scenarios on all four surfaces.** `apps/client/playwright.surfaces.config.ts:11`: the inbox account-filter/explanation, provider-folder/pane-layout and full reader thread/Reply-To specs run only in Chromium; add them to the surfaces config (Firefox, WebKit, Electron). Kaynak: P11 faz review.

### Kabul kriterleri
- UX-01/02/03/05/11/13 met in e2e on three engines + Electron; reader corpus and escape tests green.

### Doğrulama
```bash
pnpm exec playwright test apps/client/e2e/inbox.spec.ts
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`apps/client/src/{features,reader}`, `tests/html-corpus/`.

### Riskler
XSS in the shared client.

### Handoff
P12 completes compose and settings.

## Closed task detail

Full text of closed tasks shortened in TODO.md for the size budget.

- [x] **P8.26 — A lost JMAP submission response can send the same email twice.** `backend/crates/provider-jmap/src/adapter.rs:711`: the provider accepts `EmailSubmission/set`, the HTTP response times out, the send engine enters `retry_wait`; on retry an existing Sent match yields NoEvidence, which still allows submission, and the adapter ignores the operation ID, so a provider that accepts repeated submissions of that Email ID delivers twice. Make the retry safe (idempotent submission or evidence check), with a test. Severity blocker. Kaynak: P8 faz review.
- [x] **P7.12 — Treat type-invalid function values as non-overriding in the CSS hiding check.** `backend/crates/mime/src/css.rs:443`: `<p style="opacity:0;opacity:calc(1px)">` is a valid non-zero last value for `is_value_function` (any calc/min/max/clamp body with a digit, any var()/env()), but browsers drop it (a length is not a number; `var()` without argument is invalid), so the zero stays and the text is hidden yet remains in AI context. Validate the result type or treat unverifiable function values as hiding; regression test. Kaynak: P7 faz review.
- [x] **P9.15 — Close the red K2 docs gate (TODO.md over 60 KB).** `TODO.md:191`: TODO.md is 68 KB > 60 KB, so `docs:check` exits 5 and P9 K2 stays red; rotating only RUNLOG.md (19d2d75) did not help. Vehicle is P4.20 (`doc_budget.py --archive-phases` on closed phases); if the red gate is deliberately accepted until then, record that in an ADR or RUNLOG. Also seen once in P9 smoke attempt 1: `e2e/explorer.spec.ts:9` failed (58 passed), full rerun result not recorded; recheck at the next K2. Kaynak: P9 faz review (P9-K2, P9-R1-1, major).
- [x] **P8.34 — Bilinen sorun: Gmail provider search drops matches for synced messages.** `backend/bin/worker/src/routing.rs:193`: a synced Gmail message whose stored provider key includes X-GM-MSGID; the API adapter loads only the folder map, its IMAP search takes X-GM-MSGID from the sync cache it never populates, the returned key lacks the Gmail suffix and the service's exact key lookup drops the match. Populate the suffix or resolve keys in the adapter, with a test. Open after 1 fix round (major). Kaynak: P8 faz review.
- [x] **P7.15 — Do not treat verifiable-by-browser later declarations as invalid in the CSS hiding check.** `backend/crates/mime/src/css.rs:429`: `--o:1;opacity:0;opacity:var(--o)`, `opacity:calc(1/0)`, `abs(1)`, `round()`, `sign(1)`, `-moz-calc` are visible in browsers but counted `Applied::Ignored` (hidden), dropping visible text from AI context; resolve same-element custom properties and support these functions, or record the deliberate direction in an ADR; regression test. Kaynak: P7 faz review.

## Moved task detail (P12)

<a id="p1218"></a>
- [x] **P12.18 — Threading headers in replies.** A Reply / Reply all / Forward draft carries `In-Reply-To` and `References` of the original: the backend does not keep RFC Message-IDs, so the draft request names the original by its canonical message ID and the backend reads the original's `Message-ID` / `References` from the provider transiently when composing (I-06: nothing stored); OpenAPI additive field, client `reply` context passes it; plus a Stalwart JMAP contract check that a submitted draft's `Bcc` reaches only the envelope (the IMAP/SMTP path already strips it, `provider_imap::smtp`). Kaynak: P12.01. Kritik yol.

<a id="p1219"></a>
- [x] **P12.19 — Composer attachments.** Attach files in the composer (size against the mailbox limit, `composer/size.ts`), carried to the provider draft as MIME parts transiently (I-06: no attachment stored by the backend; streaming upload in `contracts/openapi.yaml`), forwarded originals keep their parts on the user's choice; offline the parts stay in the sealed local draft. Kaynak: P12.01. Kritik yol.

<a id="p1220"></a>
- [x] **P12.20 — Rich text composer (ADR-0004, Lexical).** The Lexical editor (pinned version, its own chunk, NOTICE entry) behind the existing paste policy (`composer/paste.ts`), `cid:` inline images, `dir="auto"` on outgoing blocks, plain-text alternative; the draft request gains an HTML part composed as `multipart/alternative`; quoted history stays outside the editable document; typing-latency check per G-04. Kaynak: P12.01. Bağımlılık: P12.19.

<a id="p1222"></a>
- [x] **P12.22 — Ignore a stale autodiscovery response after the address changed.** `apps/client/src/features/onboarding/ConnectMailbox.tsx:324`: Continue starts discovery for a@old.example, the email field stays editable, the user changes it to b@new.example, then the first response fills the form with old.example's servers (no confirm tick) and `submit` sends the new address plus password there; drop a response whose address no longer matches (request counter or AbortController), with a test. Kaynak: P12 faz review.

<a id="p1223"></a>
- [x] **P12.23 — Revoke sessions on every repeat account-deletion request.** `backend/crates/service/src/privacy.rs:307`: the `deletion_jobs` row commits before `revoke_everywhere`, which runs only when `new == true`; if the revoke fails the call answers 500, the retry finds the open job, answers 202 with `sessions_revoked: 0` and the other sessions stay signed in; revoke on every call while a request is open, with a test (failed revoke, retry). Kaynak: P12 faz review. Kritik yol.

## Kapanmış iş ayrıntıları

TODO.md bütçesi için taşınan kapalı işlerin tam metni.

- [x] **P12.10 — Schedule send in the composer, reminders in the app shell, reminder push.** P12.04 built `/v1/reminders`, working hours, `GET /v1/sends/scheduled`, the due pass and the client panel (`features/reminders`, `reminders` prop of the workspace), but the composer has no send-time choice, the app shell does not mount the `reminders` prop, and the account worker calls `reminders::fire_due` with no push gateway. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1210).
- [x] **P8.33 — Bilinen sorun: the shipped app still leaves offline sends queued.** `apps/client/src/sync/runtime.ts:198`: the reconnect listener is attached only by `MailRuntime.start()`, which only tests and harnesses construct; the app entry point passes `session={null}` to AppShell, so a local `pending_send` draft makes no draft-create or send request after connectivity returns. Wire the runtime into the shipped app, with a test. Open after 1 fix round (major). Kaynak: P8 faz review.
- [x] **P7.13 — Tokenise quoted strings and parentheses when splitting style declarations.** `backend/crates/mime/src/css.rs:346`: `lower.split(';')` splits inside strings, so `<p style="opacity:0;font-family:'x;opacity:1;y'">` yields a fake `opacity:1` that overrides the zero while the browser sees one font-family string and hides the element. Split declarations on top-level `;` only (respect quotes, escapes, parentheses); regression test. Kaynak: P7 faz review.
- [x] **P8.30 — IMAP search silently drops matches and reports complete coverage.** `backend/crates/provider-imap/src/adapter.rs:822`: a term with 200 Inbox matches and one Archive match, Archive selected; the service sends an unscoped 200-hit query, the adapter fills it from Inbox with no next page, the service filters Inbox out and returns empty with complete=true. Scope the provider query to the filter or report incomplete, with a test. Kaynak: P8 faz review.
- [x] **P8.27 — IMAP submission can delete the only sender-side copy.** `backend/crates/provider-imap/src/adapter.rs:1039`: an account with ClientAppends and a Drafts role but a Sent folder without special-use marker; SMTP accepts and keeps no Sent copy, the adapter skips the append (no mapped Sent) and expunges the draft on UIDPLUS, leaving neither draft nor Sent copy. Never expunge the draft without a confirmed Sent copy, with a test. Kaynak: P8 faz review.
- [x] **P8.29 — New provider folders stay missing during normal sync.** `backend/bin/worker/src/account.rs:342`: a folder created in another client after the account is claimed is not in the map; the worker refreshes the folder map only after a cursor refusal or a new claim, so IMAP never enumerates the new folder and JMAP drops the unmapped location. Refresh the folder map on delta and periodic snapshots, with a test. Kaynak: P8 faz review.
- [x] **P12.16 — Guard delayed sign-out against a newer session.** A slow revoke's `.finally(() => ending?.tokens.signOut())` runs the old `onSignedOut` closure that nulls `session.current` and the signed-in state, dropping a session started after sign-out (`apps/client/src/app/App.tsx:236`, closure at 133-136); make the closure act only while its own session is current, with a test (slow revoke, sign in again). Kaynak: P12 faz review.
- [x] **P10.12 — Worker runs classification and `box.rescore` jobs.** P10.04 built the service pass (`Service::rescore_smart_box`, bounded, partial coverage) and enqueues low-priority `box.rescore` jobs, but no worker claims them and no production `BoxScorer` exists (transient body fetch → state → model pool background lane → calibration), so coverage stays partial. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1012).
- [x] **P15.10 — Writer for account_standing.** Nothing sets `verified_at` or `risk_hold_at` (`backend/migrations/20261216120000_account_standing.up.sql:9`; only the read in `service/src/abuse.rs`), so `require_verified_account=true` refuses every connect and send with `403 scope_required`; add the verification and risk-hold writer (operator tooling or verification flow) before the control can be enabled. Kaynak: P15 faz review.
- [x] **P8.28 — Consecutive IMAP flag actions reconcile the wrong final state.** `backend/crates/provider-imap/src/adapter.rs:867`: Mark read then Mark unread before the next delta; the first writes Seen without updating the cache, the second sees the cached unread value and returns already-satisfied without writing, so the provider stays read (same for flag/unflag). Update the cache on write, with a test. Kaynak: P8 faz review.
- [x] **P15.09 — Idempotent send replay skips the abuse check.** `send_draft` (`backend/crates/service/src/drafts.rs:767`) calls `abuse_check(Send)` before the send port's idempotency lookup, so a replay with the same Idempotency-Key consumes the sends/burst counters and can return `429` instead of the original operation; run the check only for a new attempt, as `connect_account` does, with a test first. Kaynak: P15 faz review.
- [x] **P12.12 — Other preset: autodiscovery + manual settings.** Backend endpoint running `provider_presets::discover` (real SRV/MX lookup, guarded JMAP probe); manual host/port/security in the connect contract, stored per account and used by the worker are done in P8.25 (`servers`); client "Other" step shows the result (confirmations) instead of the P12.06 "not available yet" note. Kaynak: P12.06, ADR-0021. Kritik yol.
- [x] **P8.35 — Sign-out wipe is skipped when the session never learned the organization.** `apps/client/src/app/mailRuntimes.ts:170`: reload offline with a restored session and an earlier persistent store on disk, `GET /v1/me` fails, then Sign out; `stop('signOut')` neither opens nor wipes the store, leaving cached mail and keys. Wipe the profile by its stored key or on next start, with a test. Kaynak: P8 faz review.
- [x] **P12.24 — Keep Bcc recipients when an agent updates a draft.** `backend/crates/agent-api/src/mcp.rs:464`: `From<Content> for DraftContent` sets `bcc: Vec::new()` and `Service::update_draft` replaces the whole provider message, so an agent update silently drops the member's blind recipients; carry the existing Bcc over (or refuse updates to drafts that have one), with a test. Kaynak: P12 faz review. Kritik yol.
- [x] **P10.19 — A model mismatch must not requeue `box.rescore` forever.** `backend/bin/worker/src/decide.rs:387`: `PoolBoxScorer` reports the pool's `model_version` but `rescore_smart_box` compares the service's `active_model`; on a mismatch every commit is Discarded, `stale > 0` counts as progress and `yield_job` loops forever; fail the job or end it on no real progress (P10-R0-4). Kaynak: P10 faz review.
- [x] **P10.15 — Clearing one sender override must not clear its opposite.** `backend/crates/decision-engine/src/overrides.rs:641`: with `screener_deny` set, `screener_allow` + `clear` deletes by family and removes the Deny; delete by kind (P10-R0-9). Kaynak: P10 faz review.
- [x] **P10.16 — Concurrent first push registrations must recover from the insert race.** `backend/crates/events/src/push.rs:496`: the losing insert violates the pair constraint and aborts the PostgreSQL transaction, so the winning-row lookup fails; use a savepoint or ON CONFLICT (P10-R0-10). Kaynak: P10 faz review.
- [x] **P10.17 — An exact threshold score must match a Smart Box.** `backend/crates/decision-engine/src/boxes.rs:113`: a score of 0.9000 stored as f32 widens to ~0.899999976 and fails `>= 0.9` (f64); compare on the stored precision (P10-R0-11). Kaynak: P10 faz review.
- [x] **P10.18 — Classification pass must not outrun the account lease.** `backend/bin/worker/src/decide.rs:500`: `run_classification` (up to 50 messages, 10s wait each, stale `now_ms` fence) can run for minutes and delay sends and actions while the 90s lease expires; bound the pass by time and renew the lease (P10-R0-3). Kaynak: P10 faz review.
- [x] **P10.20 — Do not leave deferred messages queued in the model pool.** `backend/bin/worker/src/decide.rs:675`: all candidates are submitted before answers are awaited, so messages dropped at the time budget still run in the pool for nobody and are resubmitted next cycle; submit lazily or cancel abandoned tickets (P10-R1-1, minor). Kaynak: P10 faz review.
- [x] **P16.16 — Operator private-network allow list for egress.** `TOWHOM_EGRESS_PRIVATE_ALLOW` (CIDRs) read by api and worker; `EgressPolicy::self_hosted()` today opens no private network, so the SSRF guard refuses a mail server inside the compose network; fix the worker doc comment that claims the opposite; tests (allowed CIDR reaches, others still refused). Kaynak: P16.04 split (2026-12-17). Kritik yol.
- [x] **P7.14 — Evaluate zero for mixed-unit math functions in the CSS hiding check.** `backend/crates/mime/src/css.rs:524`: `font-size:calc(0px + 0em)`, `min(0px, 1em)`, `calc(0 * (1px + 1em))`, `max-height:calc(0px + 0%)` render at zero but `combine` drops the amount across units and yields `NonZero`, so hidden text reaches AI context; track zero across units; regression test. Kaynak: P7 faz review.
- [x] **P14.14 — Enforce body/raw scopes for agent context and AI.** `POST /v1/context`, `mail.context.get`, `createAiRequest` and `aiSearch` check only one `x-scope`; require `mail:context` plus `mail:metadata`/`mail:body`/`mail:raw` per representation (and a body scope for AI), with a test per representation. Kaynak: P14 faz review (P14-R0-1, `backend/crates/tenancy/src/scopes.rs:118`). Kritik yol.
- [x] **P13.12 — Record `policy_version` in the audit row when org AI policy denies.** `backend/crates/service/src/ai_requests.rs:415` (and `ai_search.rs:233`): revision is read only from `result.as_ref().ok()`, so a denied request under `ai_models` revision 3 is audited with `policy_version = NULL`; take it from the evaluated `policy.refs()` with a test. Kaynak: P13 faz review (P13-R0-6).
- [x] **P10.14 — Bilinen sorun: Smart Boxes and Screener have no shipped entry point.** `apps/client/src/features/boxes/SmartBoxes.tsx:46`: SmartBoxes, Screener and the P10.07 action views (`actionViews`) are not wired into the app shell or navigation, so users cannot reach them in the running client; wire them with a test. Open after 1 fix round (major, P10-R1-3). Kaynak: P10 faz review.

## Closed task detail

> Full text of closed tasks shortened in TODO.md to stay within the size budget.

- [x] **P8.32 — Provider search skips newly synced IMAP folders.** `backend/bin/worker/src/routing.rs:113`: after the API adapter is warm, a newly synced IMAP folder with a match is missing from the old folder map until the five-minute cache expires, yet the search reports complete. Invalidate or refresh the map when folders change, with a test. Kaynak: P8 faz review.

- [x] **P12.11 — Settings: BYOK keys and account export/delete.** P12.05 built Settings over the existing endpoints; BYOK has only the service layer (`Service::put_byok_key` / `list_byok_keys` / `revoke_byok_key`, P13.04) and account export / deletion have no endpoint. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1211). Kritik yol.

- [x] **P12.14 — Android journey in `verify:smoke mobile` (ADR-0023).** Optional mode: debug-only WebView-debuggable Capacitor build, backend over `adb reverse`, the P12.09 journeys in the app's WebView; FAIL with the reason when no device; never a merge gate. Kaynak: P12.09. Done 2026-12-17: PASS on an API 35 emulator; found and fixed the Keystore plugin-proxy hang (`MobileKeyStore`).

- [x] **P14.15 — Gate agent trash/move behind `mail:delete` or approval.** `createAction` trash/move runs on `mail:modify` with no approval (up to 100 messages), against I-08; require the high-risk `mail:delete` scope plus approval, or drop those kinds for agents, with a test. Kaynak: P14 faz review (P14-R0-2, `backend/crates/tenancy/src/scopes.rs:141`). Kritik yol.

- [x] **P14.16 — Key the approval recipients and payload hashes.** `recipients_hash` and `payload_hash` are unkeyed SHA-256, against the keyed-hash rule in data-model.md; use a per-tenant keyed hash like `keyed_lookup_hash`, with a migration-safe test. Kaynak: P14 faz review (P14-R0-3, `backend/crates/service/src/approvals.rs:176`).

- [x] **P14.17 — Isolate webhook delivery failures per row.** `deliver_due_webhooks` aborts the claimed batch on the first `deliver_one` error, leaving the rest `delivering` with attempts spent; record the failure on that row and continue, with a corrupt-`url_enc` test. Kaynak: P14 faz review (P14-R0-4, `backend/crates/service/src/webhooks.rs:744`).

- [x] **P17.02 — Performance budget (E19).** All §16.1 metrics with recorded setup; mobile gates in MV-07; regressions block release. Delivered: every §16.1 metric registered with bench, record source and status, regressions block release (`perf:release`), unmeasured metrics listed in the report and failing `perf:release --final`. Not yet measured (gated by `--final` in P17.10): web first load, warm start, desktop memory (P17.12), change → classified (P17.13), reference devices (P17.14), mobile (MV-07), stability (P17.09).

- [x] **P17.06 — Observability, telemetry, environments (I-15).** §18.3 redacted OTel metrics, alerts, cost kill switches, runbooks; opt-in §1.6 telemetry allowlist (violation fails); env isolation, canaries. Delivered: `domain::{metrics,telemetry,cost_guard}` (closed catalogue, typed labels with hashed tenants, OpenMetrics export + leak scan; opt-in allowlist rejecting the whole event; latched cap/spike/operator switches), `infra/observability/{metrics,alerts,environments}.json` checked by `ops:check`, [runbooks](docs/operations/runbooks.md). Wiring into the binaries: P17.15.

- [x] **P17.07 — Accessibility audit.** Full axe, keyboard-only and screen-reader scripts; fixes; VoiceOver/TalkBack/NVDA in MV-04. Delivered: every exported screen part reached by an axe audit (`tests/accessibility-audit.test.tsx`), on-demand panels/dialogs axe + pointer-only check EN/TR, five more browser harnesses, keyboard-only journey and modal focus trap (`e2e/a11y.spec.ts`); fixed focus lost to `<body>` on a view switch and Tab leaving modal dialogs; screen-reader scripts in [accessibility-audit](docs/quality/accessibility-audit.md). The VoiceOver/TalkBack/NVDA pass itself is MV-04 (OPEN, manual).

## P14 — closed task detail moved from TODO.md (size budget)

- [x] **P14.21 — Revoke a removed member's grants, agent tokens and webhook endpoints.** `DELETE /v1/memberships/{id}` only sets `status='removed'` (`service/src/memberships.rs:407`), so a re-invite of the same row restores old account grants, unrevoked agent grants and webhook endpoints; revoke them at removal (or re-invite), with a test. Kaynak: P14 faz review (P14-R1-1).
- [x] **P14.22 — Stop webhook_events growth for tenants without endpoints.** `emit()` always inserts (`storage/src/webhook_outbox.rs:187`) and nothing prunes `webhook_events`/`webhook_deliveries`; skip the insert when no enabled endpoint subscribes and add a retention job, with a test. Kaynak: P14 faz review (P14-R1-2).
- [x] **P14.23 — Bound unauthenticated /oauth/authorize pending store abuse.** Anyone can fill the 10,000-entry pending store (`service/src/mcp_oauth.rs:390`) and 503 every MCP consent; add per-IP/client rate limiting or per-source caps, with a test. Kaynak: P14 faz review (P14-R1-3).
- [x] **P14.24 — Keep the MCP pending request on a recoverable grant failure.** `decide_mcp_authorization` removes the pending request (`service/src/mcp_oauth.rs:492`) before `create_agent_grant` (line 514), so a 404/400/transient error forces a full OAuth restart; validate or restore before consuming, with a test. Kaynak: P14 faz review (P14-R1-4).

- [x] **P14.15 — Gate agent trash/move behind `mail:delete` or approval.** `createAction` trash/move runs on `mail:modify` with no approval (up to 100 messages), against I-08; require the high-risk `mail:delete` scope plus approval, or drop those kinds for agents, with a test. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P14.16 — Key the approval recipients and payload hashes.** `recipients_hash` and `payload_hash` are unkeyed SHA-256, against the keyed-hash rule in data-model.md; use a per-tenant keyed hash like `keyed_lookup_hash`, with a migration-safe test. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P14.17 — Isolate webhook delivery failures per row.** `deliver_due_webhooks` aborts the claimed batch on the first `deliver_one` error, leaving the rest `delivering` with attempts spent; record the failure on that row and continue, with a corrupt-`url_enc` test. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P14.25 — REST surface: organizations, teams, mailbox grants, policies.** OpenAPI + clients, audited; scope + cross-tenant tests each. Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1425). Kaynak: P14.18. Kritik yol.
- [x] **P14.26 — Replay events that commit out of sequence order.** `mail_read.rs:415` replay returns sequence 101 and advances the cursor while sequence 100 is still uncommitted, so event 100 is skipped for good; hold the cursor behind in-flight sequences (or gap-safe visibility), with a two-transaction test. Kaynak: P14 faz review (P14-R0-3).
- [x] **P14.27 — Make a retried MCP reply recoverable.** `mcp.rs:1130` retry with the same draft ID and idempotency key stops at `create_draft` with a conflict when `request_approval` failed or the response was lost; resume at the approval step and return the same result, with a test. Kaynak: P14 faz review (P14-R0-4).
- [x] **P14.28 — Let the MCP consent screen authorize a team mailbox.** `mcpConsent.ts:102` lists accounts and decides without an organization ID, so a member with only a company mailbox sees none; list and decide for the organization of the grant, with a component test. Kaynak: P14 faz review (P14-R0-6).
- [x] **P14.29 — Let event replay return retained events without an active reader.** `GET /v1/events` with an earlier cursor omits retained events once the webhook is disabled and no events:read grant exists (`contracts/openapi.yaml:4077`), so a member must create a reader first; decide whether replay should serve retained events to an authorized member and align code and contract, with a test. Kaynak: KARAR faz review (KARAR-R1-1).

## P8 — closed task detail moved from TODO.md (size budget)

- [x] **P8.31 — Completing a backfill drops its final progress counters.** `backend/bin/worker/src/account.rs:562`: a single-message backfill finishing in one cycle increments the in-memory fetched count but job completion updates only status and lease fields, so GET reports done with fetched=0. Persist the counters on completion, with a test. Kaynak: P8 faz review.
- [x] **P8.36 — Offline sign-out leaves the cache of profiles opened before the record existed.** `apps/client/src/app/mailRuntimes.ts:207`: `profiles.organizations()` is empty for a pre-record profile, so offline sign-out wipes nothing; reconcile unrecorded profiles at start-up or wipe them on sign-out, with a test. Kaynak: P8 faz review.
- [x] **P10.13 — Push registration API, real Web Push sender, client wake-up.** P10.08 built delivery (`events::push`: opaque wake-up, previews by consent, encrypted subscriptions, mock gateways) and `Service::register_push` / `unregister_push` / `set_push_previews`, but no REST façade or client uses them. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1013).
- [x] **P12.15 — Reset the swipe flag on pointer down.** A recognised swipe leaves `swiped.current` true because touch devices fire no click after a 64 px drag, so the next tap in the list pane is swallowed (`apps/client/src/features/commands/useWorkspaceCommands.tsx:144`); reset it in `onPointerDown`, with a regression test (swipe, then tap another row). Kaynak: P12 faz review.
- [x] **P12.21 — From aliases (owner decision KR39).** JMAP identities (`Identity/get`) offered automatically, user-declared aliases for IMAP/SMTP accounts, each verified once (test submission / provider acceptance) before use; ADR (alias store, verification flow) + OpenAPI + a Settings entry + a From picker in the composer. Kaynak: P12.01, KR39. Kritik yol.
- [x] **P13.11 — Raise the body limit on `POST /v1/ai/requests` to fit `MAX_DRAFT_CHARS`.** `backend/crates/server-api/src/http.rs:2055`: the route inherits the 64 KiB `MAX_BODY`, so a contract-valid 65,536-char or ~33,000-char multi-byte Turkish draft gets 400 `bad_request` before validation; add a route-specific `DefaultBodyLimit` with a test. Kaynak: P13 faz review (P13-R0-5).
- [x] **P13.13 — Stop an unclosed `<name` in prose from widening guard false positives.** `backend/crates/ai-gateway/src/guard.rs:209`: "If x<y then set data = 5" enters `State::Tag` with no `>` and a later `data=`/`src=`/`style=`/`on*=` anywhere rejects the candidate; bound the tag state (fail-closed stays) with a test. Kaynak: P13 faz review (P13-R1-1).
- [x] **P14.11 — Audit agent calls as the agent.** P14.02 runs agent requests through the shared service methods, whose audit events still record `AuditActor::User` (the grant's member); record `AuditActor::Agent(grant)` for every audited call an agent makes (one helper from `service::agents::current_agent`), with a test per audited endpoint. Kaynak: P14.02. Kritik yol.

## P16 — closed task detail

Moved from TODO.md (size budget).

- [x] **P16.14 — Guard repeated update installs.** `updateLifecycle.cjs:89`: a second `check()` after an install re-copies the already-updated AppImage over `.previous`, so rollback restores the broken build; skip when `state.pending`/`state.previous` is set or the version is already installed, with a test. Kaynak: P16 faz review.
- [x] **P16.15 — Worker passes backend paths through.** `appShellWorker.ts:24,106` excludes only `/api/`; `/v1`, `/mcp`, `/health`, `/.well-known/` navigations get the cached `/` shell on 5xx/offline instead of the real error; exclude them too, with a test. Kaynak: P16 faz review.
- [x] **P16.17 — Operator CA files for mail and OIDC.** `TOWHOM_MAIL_CA_FILE` (api + worker, IMAP/SMTP/JMAP via `TlsTrust::with_root`) and `TOWHOM_OIDC_CA_FILE` (api, `HttpsIdentityProvider` token endpoint + JWKS); added to the public roots, never replacing them; no plaintext mode; tests. Kaynak: P16.04 split (2026-12-17). Kritik yol.
- [x] **P16.18 — Worker passes MCP OAuth routes through.** `appShellWorker.ts:25` still omits `/oauth/`, so a 502/503 on `/oauth/authorize` navigation gets the cached shell instead of the server error; exclude it too (match web.rs `is_api_path`), with a test. Kaynak: P16 faz review.
- [x] **P16.19 — CA file parser rejects encrypted private keys.** `worker/src/config.rs:146`: a bundle with a valid CA followed by an `ENCRYPTED PRIVATE KEY` block passes startup because the PEM iterator skips that label; reject any non-certificate block for both CA variables, with a test. Kaynak: P16 faz review.
- [x] **P16.20 — CA file parser rejects non-CA trust anchors.** `worker/src/config.rs:154`: a leaf certificate (CA:FALSE) is accepted by `RootCertStore::add` and fails only at the TLS handshake; refuse it at startup with the documented configuration error, with a test. Kaynak: P16 faz review.
- [x] **P16.23 — Smoke teardown never deletes an existing deployment.** `infra/compose/e2e/run.sh:71`: `SELFHOST_PROJECT` naming a live project (e.g. `towhom`) lets the exit trap run `down -v` on its containers and Postgres volume; refuse a name that is not the smoke's own, or only tear down what this run created, with a test. Kaynak: P16 faz review (P16-R0-1, blocker).
- [x] **P16.24 — Smoke overlay pins the OIDC issuer flag.** `infra/compose/e2e/compose.e2e.yaml:77`: an inherited `TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED=true` makes the fixture callback (no `iss`) fail; set it explicitly in the overlay, with a test. Kaynak: P16 faz review (P16-R0-4).
- [x] **P16.25 — Local UUIDv4 drafts migrate to UUIDv7.** `Composer.tsx:560`: drafts saved before the UUIDv7 change keep their v4 id and `POST /v1/drafts` rejects it with 400, so they never sync or send; re-key on load/dispatch, with a test. Kaynak: P16 faz review (P16-R0-5, preexisting).
- [x] **P16.26 — Resumed server check keeps the sign-in callback error.** `App.tsx:503`: after the custom-server reload the resume flag is still set, so a denied-sign-in deep link remounts the form, which re-checks the server and replaces the error with the verified state; consume the flag once, with a test. Kaynak: P16 faz review (P16-R1-3).
- [x] **P16.27 — Config checker matches the API's CORS origin normalization.** `infra/compose/check-config.py:81`: Python lowercases a Kelvin sign (`https://K.example`) to ASCII `k` and accepts it, while the API normalizes ASCII only and fails startup; compare with ASCII-only lowercasing, with a test. Kaynak: P16 faz review (P16-R1-4).
- [x] **P16.28 — Failed CSP write surfaces on server selection.** `session/connect.ts:65`: when the Electron shell cannot replace `server-origin.json` (e.g. locked file on Windows) the client still saves and shows server B as verified, so after restart the CSP admits A and blocks B; report the failure and do not save B, with a test. Kaynak: P16 faz review (P16-R2-1).

## P8, P17 — closed task detail moved from TODO.md (size budget)

- [x] **P17.11 — Message list at scale within the metadata budget.** `GET /v1/messages?folder_id=…` p95 172 ms (> 150 ms §16.1) at 100 000 messages and 32 clients on the development host, debug build ([load and chaos](docs/benchmarks/load-and-chaos.md#metadata-api-load_api)); re-measure in a release build with `TOWHOM_LOAD_MESSAGES=100000 TOWHOM_LOAD_CLIENTS=32`, then fix the list query or its index if still over; record the result. Kaynak: P17.01 measurement.
- [x] **P17.12 — Start-up and desktop memory benches.** §16.1 web cold first load to interactive (production build, broadband profile), web/desktop warm start to cached inbox (app-shell worker, packaged Electron, persisted store) and Electron idle/active memory (process tree, thread + composer): benches with recorded setup, a baseline, `record` sources in `infra/perf/budget.json` so `perf_budget.py release` gates them. Kaynak: P17.02 coverage.
- [x] **P17.15 — Observability wiring.** Record the `domain::metrics` catalogue in the API and worker (queue, sync, decision, webhook, push, DB lock, AI, error producers) with the tenant hash keyed per environment (HMAC-SHA256, `tenant_hash_key_ref`), an operator-only scrape endpoint in `contracts/openapi.yaml`; the `CostGuard` check before every managed reservation in the AI lifecycle with operator limits and kill/reset; telemetry ingestion endpoint through `domain::telemetry::accept` and the client opt-in setting (EN+TR, default off); `scan_export` over a seeded run with canaries. Kaynak: P17.06.
- [x] **P17.17 — Restore keeps deletion requests of users with zero membership rows.** `backend/crates/storage/src/backup.rs:1611`: a user in the backup without membership rows who later joins a new organization and requests deletion has the request silently dropped on restore, and verify misses it; resolve the organization without relying on a backup membership. Kaynak: P17 faz review (P17-R2-1).
- [x] **P17.19 — Account erase unmarks the user inside the same transaction as the failed jobs.** `backend/crates/service/src/privacy.rs:585`: in the KR44 branch `unmark_deleting` runs in its own transaction after the jobs are committed as `failed`, so a transient failure between the commits leaves the user locked in `deleting` with nothing to retry; do both in one per-org transaction, with a test. Kaynak: KARAR faz review (KARAR-R1-1).
- [x] **P8.37 — Bilinen sorun: SQLite still caches the rejected OPFS install.** `apps/client/src/store/worker.ts:23`: a second tab fails the OPFS pool install while the first holds it, and after the first closes a sign-in in the second tab still fails because SQLite WASM returns its cached rejection (`forceReinitIfPreviouslyFailed` defaults to false); pass it on retry, with a test. Kaynak: P8 faz review.
- [x] **P8.38 — Bilinen sorun: offline sign-out retains the current server's legacy cache when it holds a draft.** `apps/client/src/store/host.ts:133`: an unrecorded profile of the current server with unsynced drafts or a queued send is skipped whole, so its database and keys stay despite the default sign-out wipe; wipe or re-key it per the sign-out policy, with a test using the same server for the retained profile and the sign-out. Kaynak: P8 faz review.

## P17 — closed task detail moved from TODO.md (size budget, 2026-12-22)

- [x] **P17.13 — Provider change → classified bench.** §16.1 ≤ 5 s: Stalwart IMAP IDLE and JMAP push → message classified (worker + decision runtime), p95 with recorded setup; polling providers reported separately; a `record` source in `infra/perf/budget.json`. Kaynak: P17.02 coverage.
- [x] **P17.16 — Reminder dialog keeps focus against workspace shortcuts.** `apps/client/src/features/reminders/Reminders.tsx:214`: with shortcuts on, `/` in the open Snooze dialog moves focus to workspace search and the dialog trap stops receiving Tab; suppress document shortcuts while the modal is open. Kaynak: P17 faz review (P17-R0-7).
- [x] **P17.18 — Load record binds binary to its build configuration.** `tests/load/api.rs:74`: `towhom-api.d` omits `backend/Cargo.toml`, so a profile-only change leaves an older API binary labeled with the release commit; include build-config inputs in the staleness check. Kaynak: P17 faz review (P17-R2-2).
- [x] **P17.20 — Web warm-start bench requires the app-shell worker.** `apps/client/e2e/startup.spec.ts:135`: a run whose tabs are all uncontrolled by the service worker only logs it and can still emit a passing verdict; fail the run when control is missing. Kaynak: P17 faz review (P17-R0-7).
- [x] **P17.21 — Provider connection gauge never publishes an older count.** `backend/bin/worker/src/metrics.rs:113`: two concurrent connects compute 1 and 2, and the older value can be published last, leaving the scrape at 1 with two open; compute and publish under one lock or from the live count. Kaynak: P17 faz review (P17-R0-8).
- [x] **P17.22 — Warm-start gate requires app-shell cache hits.** `apps/client/e2e/startup.spec.ts:105`: a service worker with a missing or empty precache manifest still registers and controls tabs, so the gate passes without the worker serving any asset; also assert the worker served the app-shell from its cache. Kaynak: P17 faz review (P17-R0-1).
- [x] **P17.23 — A replayed save never swaps an uploaded file for a forwarded one.** Kritik yol. `apps/client/src/composer/attachments.ts:109`: in a forward, deselect original B, add local A, reselect B, add local C before autosave; the provider order is B, A, C. If C commits but its response and the retry's are lost, the next autosave matches the held list by position, gives A the part of B and replaces A with a second B. Match parts by identity, with this sequence as the test. Kaynak: P12 faz review (P12 r0, codex_2), dropped by the chain's review bug and recovered 2026-12-22.
- [x] **P17.24 — Warm-start gate proves the worker served the files.** `apps/client/e2e/startup-support.ts:214`: `appShellCacheProbe` counts a file as a hit when Cache Storage holds it, even if the worker forwarded the request to the network; assert the measured responses came from the app-shell cache (P17.22 asked for this). Kaynak: P17 faz review (P17 r0, codex), recovered 2026-12-22.
- [x] **P17.25 — Backup drill works or refuses clearly before Bash 5.** `infra/deployment/backup_drill.sh:40`: `EPOCHREALTIME` exists from Bash 5.0; on 4.4 `set -u` aborts the drill at the first `now_ms`, after the replay capture and before the restore. Add a fallback clock or check the version first. Kaynak: P14 faz review (P14 r2, codex), recovered 2026-12-22.

## P17 — closed task detail moved from TODO.md (size budget, 2026-12-23)

- [x] **P17.27 — Attachment replay test independent of the autosave timer.** `apps/client/tests/composer-attachments.test.tsx:436` uses a real 300 ms timer, so under load an autosave of A alone breaks the expected write list at line 444. Kaynak: P17 faz review.
- [x] **P17.28 — Backup drill test passes on a real Bash 4.** `tests/drill/restore_purge.rs:257` requires at least 1 ms before the old-Bash imitation, while the whole-second clock can report `rto_ms=0`. Kaynak: P17 faz review.
- [x] **P17.29 — Bash 4 drill never passes an exceeded RTO.** `infra/deployment/backup_drill.sh:44` drops fractions, so 1,800 ms measures as 1,000 ms and passes a 1 s target. Kaynak: P17 faz review.
- [x] **P17.30 — Red smoke lane shows every failure.** `infra/smoke/run.sh:101` can cut the details of a later Playwright failure from both the first 120 lines and the tail. Kaynak: P17 faz review.
- [x] **P17.31 — Selfhost smoke survives the host's Docker idle stop.** The fresh self-host e2e failed when `dockerd` stopped during an image build (BuildKit RPC EOF); it passed on the final gate's rerun (2026-12-22). A host timer stops Docker every 5 minutes while no container runs, and a build in progress does not count. Keep one labelled `--rm` container open for the whole selfhost lane in `infra/compose/e2e/run.sh`, with a test. Kaynak: P17 faz review.
- [x] **P17.32 — Old and new model fetch scripts never share a partial file.** `models/image/Dockerfile:18`: builds from 7edc80d and f237dae share `<sha256>.part`, and the second rename fails with `FileNotFoundError`. Kaynak: P17 faz review.

## P12 — Product UX: compose, settings, onboarding

- **ID:** P12
- **Durum:** DONE
- **Bağımlılık:** P11, P10
- **Amaç:** Writing, settings, accessibility and onboarding complete the six-surface journeys.
- **Blueprint:** P4 Product UX · docs: [ux](docs/product/ux.md), [ADR-0004](docs/adr/0004-composer-library.md)

### Alt işler
- [x] **P12.01 — Composer (UX-04), plain composer with To/Cc/Bcc.** Reply / Reply all / Forward, signature, provider draft autosave, offline pending send, Bcc end to end; threading headers, attachments, rich text and From aliases split into P12.18–P12.21. Record: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1201).
- [x] **P12.02 — Compose safety and Undo Send.**
- [x] **P12.03 — Palette, shortcuts, gestures (UX-06).**
- [x] **P12.04 — Snooze, scheduled, follow-up (UX-09).**
- [x] **P12.05 — Settings (UX-12), slice 1 ([ADR-0020](docs/adr/0020-settings-ux12-delivered-in-slices.md)).**
- [x] **P12.06 — Onboarding (§3.2), without Other autodiscovery ([ADR-0021](docs/adr/0021-onboarding-other-preset-and-journeys-deferred.md)).**
- [x] **P12.07 — Device security ([ADR-0022](docs/adr/0022-public-computer-store-open-with-app-shell-store.md)).**
- [x] **P12.08 — Accessibility and Turkish.**
- [x] **P12.09 — Six-surface journeys (E01), machine surfaces ([ADR-0023](docs/adr/0023-e01-journeys-machine-surfaces-android-mobile-smoke-later.md)).**
- [x] **P12.10 — Schedule send in the composer, reminders in the app shell, reminder push.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P12.11 — Settings: BYOK keys and account export/delete.** P12.05 built Settings over the existing endpoints; BYOK has only the service layer (`Service::put_byok_key` / `list_byok_keys` / `revoke_byok_key`, P13.04) and account export / deletion have no endpoint. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P12.13 — Mount Settings in the app shell (ADR-0020).** The signed-in shell opens Settings with the production sources, the local store opened per ADR-0022, and every delivered section covered by component and axe tests. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1213).
- [x] **P12.12 — Other preset: autodiscovery + manual settings.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P12.14 — Android journey in `verify:smoke mobile` (ADR-0023).** Optional mode: debug-only WebView-debuggable Capacitor build, backend over `adb reverse`, the P12.09 journeys in the app's WebView; FAIL with the reason when no device; never a merge gate. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P12.15 — Reset the swipe flag on pointer down.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget).
- [x] **P12.16 — Guard delayed sign-out against a newer session.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P12.17 — Narrow the P12.06 step text to its delivered scope.** The P12.06 step list in `TODO.md:569` still names "Other IMAP/JMAP with autodiscovery" while the box is `[x]`; reword it to the delivered steps and point the Other part at P12.12 and ADR-0021. Kaynak: P12 faz review.
- [x] **P12.18 — Threading headers in replies.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p1218).
- [x] **P12.19 — Composer attachments.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p1219).
- [x] **P12.20 — Rich text composer (ADR-0004, Lexical).** Detail: [docs/todo/archive.md](docs/todo/archive.md#p1220).
- [x] **P12.21 — From aliases (owner decision KR39).** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget).
- [x] **P12.22 — Ignore a stale autodiscovery response after the address changed.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p1222).
- [x] **P12.23 — Revoke sessions on every repeat account-deletion request.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p1223).
- [x] **P12.24 — Keep Bcc recipients when an agent updates a draft.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P12.25 — Keep the provider revision after a failed attachment upload.** Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1225).
- [x] **P12.26 — Show and allow removing kept original attachments on a reopened forward draft.** Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1226).
- [x] **P12.27 — Align the draft body cap with the inline-image limits.** Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1227).
- [x] **P12.28 — Make the draft body cap tolerate JSON escaping of in-limit content.** Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1228).
- [x] **P12.29 — Update the REST transport summary's draft body cap.** Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1229).
- [x] **P12.30 — Stop a conflict during the first attachment upload from overwriting a newer draft.** Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1230).
- [x] **P12.31 — Keep provider autosave on after a lost attachment upload response.** Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1231).
- [x] **P12.32 — Keep a lost attachment upload unresolved when the recovery read also fails.** Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1232).
- [x] **P12.33 — Include JSON escaping of inline image data in the draft body cap.** Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1233).
- [x] **P12.34 — Continue autosave from the revision a lost upload committed.** Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1234).
- [x] **P12.35 — Keep the unresolved flag when the resume retry fails with an ApiError.** `apps/client/src/composer/autosave.ts:177`: a lost upload moved the draft R1 to R2, the retry gets a 503/429/5xx, `reached` drops `unresolved`, and the next autosave updates R1 against R2 (409, provider autosave stops); keep `unresolved: true` on any non-conflict end of the pending branch, with a test. Kaynak: P12 faz review.
- [x] **P12.36 — Replay the lost upload when its file was removed before the resume.** `apps/client/src/composer/autosave.ts:164`: the upload of X committed (R1 to R2) with an unresolved answer, the user removes X, the resume finds nothing to replay and updates R1 against R2 (409 reported as another editor's conflict); settle the committed upload or adopt R2 when the draft moved because of it, with a test. Kaynak: P12 faz review.
- [x] **P12.37 — Keep a lost upload unresolved when the immediate retry gets an API error.** `apps/client/src/composer/autosave.ts`: the upload committed, its answer was lost and the same-key retry returns 503, so the recovery read is skipped, `unresolved` is lost and the next save stops on a 409. Kaynak: P12 faz review.

### Kabul kriterleri
- Blueprint P4 exit gate: six-surface journeys (machine part green, devices in MV-03) and capability matrix.
- UX-04/06/09/12 met (UX-12 per [ADR-0020](docs/adr/0020-settings-ux12-delivered-in-slices.md): also needs P10.13, P12.11, P12.13, P14.06); axe has no serious violation.

### Doğrulama
```bash
pnpm --filter client test -- src/composer
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`apps/client/src/{composer,features}`.

### Riskler
Composer latency with huge quotes.

### Handoff
P13 adds AI; P16 packages.

## P7 — Providers: MIME + IMAP/SMTP

- **ID:** P7
- **Durum:** DONE
- **Bağımlılık:** P5
- **Amaç:** RAM-only MIME and TLS-only IMAP/SMTP pass the Stalwart suite and fuzzing.
- **Blueprint:** P2 Providers · docs: [providers](docs/architecture/providers.md), [ADR-0006](docs/adr/0006-canonical-ids-threading-sync-protocol.md)

### Alt işler
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P7.01 — MIME parse and canonicalize.**
- [x] **P7.02 — Server sanitizer and text extraction.**
- [x] **P7.03 — MIME/HTML fuzzing.**
- [x] **P7.04 — SSRF egress guard.**
- [x] **P7.05 — IMAP connect and IDs.**
- [x] **P7.06 — IMAP delta and IDLE.**
- [x] **P7.07 — IMAP mutations and search.**
- [x] **P7.08 — SMTP submission.**
- [x] **P7.09 — Hide explicit zero values in CSS hiding check.**
- [x] **P7.10 — De-duplicate LIST mailboxes with a hash set.**
- [x] **P7.11 — Let a later CSS declaration override an earlier zero.**
- [x] **P7.12 — Treat type-invalid function values as non-overriding in the CSS hiding check.** Detail: [archive](docs/todo/archive.md#closed-task-detail). Kaynak: P7 faz review.
- [x] **P7.13 — Tokenise quoted strings and parentheses when splitting style declarations.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P7.14 — Evaluate zero for mixed-unit math functions in the CSS hiding check.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P7.15 — Do not treat verifiable-by-browser later declarations as invalid in the CSS hiding check.** Detail: [archive](docs/todo/archive.md#closed-task-detail). Kaynak: P7 faz review.
- [x] **P7.16 — Treat a negative literal opacity as zero in the CSS hiding check.** `backend/crates/mime/src/css.rs:653`: `opacity:-1` classifies NonZero (`is_zero_number("-1")` false) so the element is not hidden and `opacity:0;opacity:-1` wrongly overrides the zero; browsers clamp to 0 and `calc(-1)` already hides. Kaynak: P7 faz review.

### Kabul kriterleri
- Stalwart IMAP/SMTP contract suite + fuzz smoke green; no plaintext fallback; I-04 and leak scan green.

### Doğrulama
```bash
cargo test -p mime -p provider-imap
npm run verify:batch
```

### Artifact'ler
`backend/crates/{mime,provider-imap}`, `tests/provider-contracts/`.

### Riskler
Quirks beyond Stalwart → scrubbed fixtures.

### Handoff
P8 adds JMAP, presets, sync.

## P14 — Agents: REST, MCP, webhooks, approvals

- **ID:** P14
- **Durum:** DONE
- **Bağımlılık:** P13, P10
- **Amaç:** Agents reach mail only through ToWhom's own REST/MCP/webhooks, scoped and approved.
- **Blueprint:** P5 AI + agents · docs: [REST](docs/api/rest.md), [MCP](docs/api/mcp.md)

### Alt işler
- [x] **P14.01 — REST surface.** Memberships + invitations (KR40, ADR-0026) and audit trail in OpenAPI + clients; rest split to P14.18. Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1401). Kritik yol.
- [x] **P14.02 — Scopes, grants, limits.**
- [x] **P14.03 — Approval queue (UX-16).**
- [x] **P14.04 — MCP server and tools.** HTTP transport, per-call authz, read-only profile, 11 tools; rest split to P14.12. Kritik yol.
- [x] **P14.05 — Webhooks.**
- [x] **P14.06 — Developer settings (UX-15).**
- [x] **P14.07 — Draft-only test (I-08, E15).**
- [x] **P14.08 — One-gateway test (I-11, E16).** UI/REST/MCP share service layer, authz, quotas; all plans within limits; replay works; a bypassing handler fails. Kritik yol.
- [x] **P14.09 — Tenancy acceptance (E17).**
- [x] **P14.10 — Automation policies (draft-only).**
- [x] **P14.11 — Audit agent calls as the agent.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget).
- [x] **P14.12 — MCP OAuth, stdio, 2 tools.** OAuth code flow + consent REST, `mcp-stdio`, `mail.accounts.list`/`.webhooks.create`; UI → P14.19, 6 tools → P14.20. Kritik yol.
- [x] **P14.13 — Wire webhook delivery and the remaining emitters.** Composition root (webhook root key file, guarded transport, delivery loop) and `message.*`/`thread.*`/`account.*`/`box.updated` events via `webhooks::emit_event`, with tests. Kaynak: P14.05. Kritik yol.
- [x] **P14.14 — Enforce body/raw scopes for agent context and AI.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P14.15 — Gate agent trash/move behind `mail:delete` or approval.**
- [x] **P14.16 — Key the approval recipients and payload hashes.**
- [x] **P14.17 — Isolate webhook delivery failures per row.**
- [x] **P14.18 — REST surface: mail, events.** Folders, messages, threads, events; tenancy → P14.25. Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1418). Kaynak: P14.01. Kritik yol.
- [x] **P14.19 — MCP consent screen (EN+TR).** Web route at `TOWHOM_MCP_CONSENT_URL` (`request` kept across sign-in) over `getMcpAuthorization`/`decideMcpAuthorization`: client name (unverified), redirect host, scopes (high-risk marked), mailboxes, expiry, approve/deny → redirect; component tests. Kaynak: P14.12.
- [x] **P14.20 — Remaining MCP tools.** `mail.messages.list`/`.get`, `mail.threads.get`, `mail.events.list` over P14.18 REST, `mail.attachments.get`, `mail.messages.reply` (threaded reply draft + approval); cross-tenant tests. Kaynak: P14.12. Bağımlılık: P14.18. Kritik yol.
- [x] **P14.21 — Revoke a removed member's grants, agent tokens and webhook endpoints.** Kaynak: P14 faz review (P14-R1-1).
- [x] **P14.22 — Stop webhook_events growth for tenants without endpoints.** Kaynak: P14 faz review (P14-R1-2).
- [x] **P14.23 — Bound unauthenticated /oauth/authorize pending store abuse.** Kaynak: P14 faz review (P14-R1-3).
- [x] **P14.24 — Keep the MCP pending request on a recoverable grant failure.** Kaynak: P14 faz review (P14-R1-4).
- [x] **P14.25 — REST surface: organizations, teams, mailbox grants, policies.**
- [x] **P14.26 — Replay events that commit out of sequence order.**
- [x] **P14.27 — Make a retried MCP reply recoverable.**
- [x] **P14.28 — Let the MCP consent screen authorize a team mailbox.**
- [x] **P14.29 — Let event replay return retained events without an active reader.**
- [x] **P14.30 — Make a delayed grant-creation retry unable to restore revoked access.** `organizations.rs:871` only validates the idempotency key format, so a retry after another admin revoked the grant inserts a fresh grant; replay the original result or refuse, with a test. Kaynak: P14 faz review.
- [x] **P14.31 — Make push delivery honor user-scoped `notification_previews` policies.** `organizations.rs:1019` accepts a user-scoped preview ban that the push worker ignores (it reads organization-scoped ones only), so sender and subject are still sent; evaluate or refuse that scope, with a test. Kaynak: P14 faz review.
- [x] **P14.32 — Keep MCP consent usable when one organization's mailbox lookup fails.** `McpConsent.tsx:45` `Promise.all` rejects on a 404 from a revoked company membership, blocking personal grants and deny; tolerate per-organization failure, with a component test. Kaynak: P14 faz review.

### Kabul kriterleri
- Blueprint P5 exit gate (agent part): scope/security review done; E15, E16, E17 green in K2.

### Doğrulama
```bash
cargo test -p agent-api -p events
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`backend/crates/agent-api`, `contracts/{mcp,event-schemas,policy-schema}`.

### Riskler
Agent overreach.

### Handoff
P16 ships these when self-hosted.

## P10, P15, P16, P17 — closed task detail moved from TODO.md (size budget, 2026-12-24)

- [x] **P10.11 — Box groups with consistent counts (§4.1).** Focus / Smart / Library / System groups with counts from one snapshot; Smart category boxes need the categories and the user's category corrections on the client (after P10.10) and a calibrated category cut-off in the calibration record (G-06), never a guessed threshold; after P10.10.
- [x] **P10.21 — A timeout exactly at the pass deadline must still cancel its queued request.** `backend/bin/worker/src/decide.rs:691`: `wait == config.wait` skips cancellation, so a ticket that times out still queued at the deadline runs for nobody and is resubmitted next pass; cancel on every timeout (P10-R2-1, minor). Kaynak: P10 faz review.
- [x] **P10.22 — The worker budget regression test must wait for the model thread to take its first request.** `backend/bin/worker/tests/decide.rs:1088`: the closed gate does not prove the first request was dequeued, so the queue-depth-zero assertion can fail on a delayed thread; wait until it is dequeued before the deferred wait (P10-R2-2, minor). Kaynak: P10 faz review.
- [x] **P10.23 — The serving regression test must not hang after its timeout.** `backend/crates/decision-engine/tests/serving.rs:386`: on a panic with the gate closed, `ModelPool::drop` joins a worker blocked on the gate; open the gate in a drop guard (P10-R2-3, minor). Kaynak: P10 faz review.
- [x] **P15.08 — Wire the free-tier abuse controls.** `billing::abuse::AbuseGuard` in front of mailbox connect and send (official cloud only): account verification and risk-hold signals, the operator's abuse configuration variable, `429`/`403` mapping; amounts stay [TBD]. Kritik yol.
- [x] **P16.29 — Smoke teardown only removes what this run started.** `infra/compose/e2e/run.sh:94`: two runs on the default project name both pass the probes; the second's EXIT trap `down -v` deletes the first run's containers and Postgres volume; reserve the project name or tie cleanup to ownership, with a test. Kaynak: P16 faz review (P16-R3-1, blocker).
- [x] **P16.30 — Self-hosted API accepts the iOS `capacitor://localhost` origin.** `server-api/src/cors.rs:81`: `TOWHOM_CORS_ORIGINS` takes only HTTP(S) and `app://towhom`, so the shipped iOS WebView cannot pass the custom-server check; allow it in the API and the config checker, with a test. Kaynak: P16 faz review (P16-R3-3, major).
- [x] **P16.31 — Oversized JMAP header block no longer fails a header fetch.** `provider-jmap/src/blob.rs:125`: `download_blob_head` returns ResponseTooLarge past MAX_HEADER_BYTES (1 MiB), so one such message fails the whole envelope batch (and search, drafts, send header reads); degrade per message instead, with a test. Kaynak: P16 faz review (P16-R1-1, minor).
- [x] **P16.32 — JMAP header truncation no longer depends on response chunk boundaries.** `provider-jmap/src/blob.rs:147`: a header block ending just past 1 MiB is returned whole (Subject included) when its terminating blank line arrives in the chunk that crosses the bound, but truncated when it does not; apply the bound identically regardless of chunking, with a test. Kaynak: P16 faz review.
- [x] **P17.26 — Phase gate within 15 minutes.** 73 gate runs of 8–22 December: median 27 min; Rust checks and tests take about 17.5 of the 18 min batch, smoke 20–25 min. Measure the slowest Rust steps and smoke scenarios, then cut them (parallel lanes, reused builds, smoke only for touched surfaces) without dropping a test. Done when three gate runs in a row have a median ≤ 15 min. Measured 2026-12-24: 12.3, 12.3 and 12.5 min, all green: [verification.md](docs/development/verification.md#k2-time-budget).
- [x] **P17.33 — An old model build cannot remove the cache file a new build verified.** The older script's failed verification deletes the shared final file between the new script's rename and copy (`tools/model-fetch/model_fetch.py:155`). Kaynak: P17 faz review.
- [x] **P17.34 — Coloured Playwright output keeps its failure blocks in the smoke report.** With `FORCE_COLOR=1` the ANSI prefix hides the failure header from `infra/smoke/run.sh:105`. Kaynak: P17 faz review.
- [x] **P17.35 — Chromium warm start marks the cached inbox on a loaded host.** The mark did not come within 60 s at load 72–88 and made `startup-chromium` red (`apps/client/e2e/startup-support.ts:216`); cause: Chromium drops the OPFS directory of an in-memory profile after about ten minutes, and the bench waited longer for its turn. Kaynak: P17 faz review.
- [x] **P17.36 — Smoke accepts every ready Electron path that Electron accepts.** With `..` through a removed directory in `ELECTRON_OVERRIDE_DIST_PATH` the `-x` check of `infra/smoke/run.sh:100` fails and an offline smoke stops in `install-electron`. Kaynak: P17 faz review.
- [x] **P17.37 — The task gate runs the client tests once.** `infra/scripts/verify.sh`: `pnpm test -- <path>` ignored the path, so K1 ran the whole client suite once for every changed client file (38 files: about an hour). Kaynak: P22.03.
- [x] **P17.03 — Privacy lifecycle (E08).** Export, `DELETE /v1/me`, deletion jobs, consent records, §9.2 retention, disconnect cascade; full leak scan incl. backups. P12.11 records the requests (`deletion_jobs`, target `user`) and revokes sessions; the erase runner, its organization handling and sign-in while a request is pending are here.
- [x] **P10.04 — Custom box scoring and API.** (closed with P10.12; P10-R1-5; production scores still wait on the P2.08 model binding) Label as model task, versioned score cache, low-priority rescoring with partial coverage, `/v1/smart-boxes`, clarification step.
- [x] **P16.10 — Config schema and admin bootstrap credential.** §15.2 remainder after P16.01: a machine-readable schema of the production settings checked before start, and a one-time admin bootstrap credential for a fresh instance (no default password); tests.
- [x] **P20.14 — Bilinen sorun: a takeover save changes who a reviewed send goes to.** `apps/client/src/features/mail/Composer.tsx:825`: a recipient added while Send's first save runs is not in the review list, yet goes out if the send is confirmed after "Use here" saved. Kaynak: P20 faz review. Kritik yol.
- [x] **P20.16 — A withdrawn takeover keeps the first tab open.** A save that ends just before `withdrawn` arrives must not leave both tabs without the mail (`apps/client/src/platform/activeTab.ts:96`). Kaynak: P20 faz review. Kritik yol.
- [x] **P20.24 — Undo after a lost answer moves the mail back.** A `RETRY_WAIT` action already sent once is only dropped locally, yet reported as undone (`apps/client/src/store/localStore.ts:1133`). Kaynak: P20 faz review. Kritik yol.
- [x] **P20.25 — Undo of an action refused with 429 queues no move.** The client takes a refusal that recorded nothing for a lost answer; on JMAP the move back strips other folders (`apps/client/src/store/outboxApply.ts:509`). Kaynak: P20 faz review. Kritik yol.
- [x] **P22.09 — The merge gate is green on a busy machine.** Kritik yol. `wiring.rs:5374` and 16 vitest cases fail only under load. Causes: `leaveToSignIn` (`apps/client/tests/session-support.tsx`) presses before the lazy sign-in screen is there; the 1.5 s calm of the worker test runs out: prove "waits meanwhile" with a long calm, "asks again" with a short one. No product change, no longer time-outs only. Kaynak: P22 faz review.
- [x] **P22.10 — A first search that fails says "no results".** `apps/client/src/features/mail/InboxList.tsx:147` returns the empty state before the error check, so Retry is out of reach. Kaynak: P22 faz review.
- [x] **P22.11 — The smoke run deletes the Vite cache of a running dev server.** With `--bypass-lock` (`infra/smoke/run.sh:195`) the second server invalidates the shared cache, and the first can answer 504. Kaynak: P22 faz review.
- [x] **P22.12 — Undo pressed right after an action is not lost.** `Z` (or Undo) before the action is saved and the list read again does nothing (`apps/client/src/features/shell/useMailNotices.ts`, `undoable` is set in `settled`); it must take that action back once it is saved, and never the one before it.
- [x] **P22.13 — Bilinen sorun: an undo started while the notice still says it is saving can overwrite a later action.** `apps/client/src/features/shell/useMailNotices.ts:140`: 101 messages marked unread, two parts sent, Undo while the list read is late, one message marked unread again during the undo: it ends read (major). One rule for this and P22.14: a save or an undo waits for every earlier unfinished step that shares a message. Kaynak: P22 faz review.
- [x] **P22.14 — Bilinen sorun: the last action can overtake a waiting bulk action.** `apps/client/src/features/shell/useMailNotices.ts:99`: X unread, `Z` before it is saved, X and Y unread, then Y read: Y is saved first and ends unread (major). Kaynak: P22 faz review.

## Closed task details of the open phase P20

Moved from [TODO.md](../../TODO.md) for its size budget.

- P20.21: Undo of a group with one failed move still moves the others back (`apps/client/src/features/mail/mailActions.ts:159`).
- P20.22: A tab closed during the takeover save must not leave the mail closed (`apps/client/src/platform/activeTab.ts:276`).
- P20.23: An IMAP account with `\All` but no Gmail extensions gets no All membership (`apps/client/src/store/outboxApply.ts:121`).
- [x] **P20.26 — Undo gives back every folder the message had.** The move back (`compensationFor`, `apps/client/src/store/outboxApply.ts:541`) has one target, so on JMAP a message of Inbox and Work comes back in Inbox alone, also when the first request was never applied. The undo names the folders the message had; JMAP sets exactly these, IMAP takes the home folder. `network.ts` stays as it is: a first attempt there was reverted (`park/towhom-202612261633-P20`). Kaynak: P20 faz review. Kritik yol.

## P21 — closed task detail moved from TODO.md (size budget)

- [x] **P21.13 — A draft delete the provider refuses does not stay pending forever.** Without a Trash folder the copy stays and delete is retried (`backend/crates/service/src/drafts.rs:1166`). Kaynak: P21 faz review. Kritik yol.
- [x] **P21.14 — Message details show authentication results only from a trusted server.** A sender-forged header can appear as the result (`apps/client/src/features/mail/MessageReader.tsx:175`). Kaynak: P21 faz review. Kritik yol.
- [x] **P21.15 — A lost answer to a draft update leaves no copy in Drafts.** The dispatcher takes its own revision for another editor's (`apps/client/src/sync/drafts.ts:138`). Kaynak: P21 faz review. Kritik yol.

## P21 — Wiring: what is built works in the shipped app

- **ID:** P21
- **Durum:** DONE
- **Bağımlılık:** P20
- **Amaç:** Every built capability works in the real app, and a gate test keeps it so.
- **Blueprint:** — · docs: [live run](docs/quality/live-gmail-2026-12-24.md), [ADR-0030](docs/adr/0030-start-view-without-decision-model.md), [ADR-0034](docs/adr/0034-client-caches-sanitized-html.md)

### Alt işler
Full specification per task: [p21-wiring.md](docs/development/live-mvp/p21-wiring.md).
- [x] **P21.01 — Gate test over the real App.** [Spec](docs/development/live-mvp/p21-wiring.md#p2101--gate-test-over-the-real-app).
- [x] ⛓P20.09,P20.10,P20.11,P21.01 **P21.02 — Mail actions, next message, spam, visible failures.** [Spec](docs/development/live-mvp/p21-wiring.md#p2102--mail-actions-next-message-spam-visible-failures).
- [x] ⛓P21.01,P21.08 **P21.03 — Search: device first, then server, and every result opens.** [Spec](docs/development/live-mvp/p21-wiring.md#p2103--search-device-first-then-server-and-every-result-opens).
- [x] ⛓P21.01 **P21.04 — Attachments and remote images.** [Spec](docs/development/live-mvp/p21-wiring.md#p2104--attachments-and-remote-images).
- [x] ⛓P21.01 **P21.05 — Drafts: nothing typed is lost.** [Spec](docs/development/live-mvp/p21-wiring.md#p2105--drafts-nothing-typed-is-lost).
- [x] ⛓P21.02,P21.05 **P21.06 — Send outcome.** [Spec](docs/development/live-mvp/p21-wiring.md#p2106--send-outcome).
- [x] ⛓P21.05 **P21.07 — The right sender.** [Spec](docs/development/live-mvp/p21-wiring.md#p2107--the-right-sender).
- [x] ⛓P21.01 **P21.08 — HTML looks the same again; the list stays in place.** [Spec](docs/development/live-mvp/p21-wiring.md#p2108--html-looks-the-same-again-the-list-stays-in-place).
- [x] ⛓P21.02 **P21.09 — New mail arrives live and is announced.** [Spec](docs/development/live-mvp/p21-wiring.md#p2109--new-mail-arrives-live-and-is-announced).
- [x] ⛓P21.02,P21.03,P21.11 **P21.10 — Gmail-compatible shortcuts and the command palette.** [Spec](docs/development/live-mvp/p21-wiring.md#p2110--gmail-compatible-shortcuts-and-the-command-palette).
- [x] ⛓P21.01,P21.09 **P21.11 — No decision model, no AI provider.** [Spec](docs/development/live-mvp/p21-wiring.md#p2111--no-decision-model-no-ai-provider).
- [x] ⛓P21.04,P21.05,P21.07,P21.08 **P21.12 — Readable mailboxes, recipients, message details, unsubscribe.** [Spec](docs/development/live-mvp/p21-wiring.md#p2112--readable-mailboxes-recipients-message-details-unsubscribe).
- [x] **P21.13 — A draft delete the provider refuses does not stay pending forever.**
- [x] **P21.14 — Message details show authentication results only from a trusted server.**
- [x] **P21.15 — A lost answer to a draft update leaves no copy in Drafts.**
- [x] **P21.16 — A retry during a running save leaves no second draft copy.** Saves of one draft are not serialized (`backend/crates/service/src/drafts.rs:1906`). Kaynak: P21 faz review. Kritik yol.
- [x] **P21.17 — New mail is found within seconds while the app is open.** [Spec](docs/development/live-mvp/p21-wiring.md#p2117--new-mail-is-found-within-seconds-while-the-app-is-open). Live 15 s run open: P23.02 step 28. Kritik yol.
- [x] ⛓P21.17 **P21.18 — The open app asks only for what changed.** [Spec](docs/development/live-mvp/p21-wiring.md#p2118--the-open-app-asks-only-for-what-changed). Fill of 1,630 messages: 33 header + 163 preview requests; own time client 4.7 s in all, backend 14–20 ms per request (measured locally, fake provider); about 2.7 s per answer in the live run, so nearly all of it is the provider (derived). Last header after request 35 instead of 41 (about 95 s instead of 110 s, derived); far previews follow in about 7 min. Live request count open: P23.02 step 13. Kritik yol.
- [x] **P20.27 — The separate security reviews of the phase are recorded.** For P20.02a, P20.03a, P20.04 and P20.13b. The finished text is commit `77f35fc4` on `park/towhom-202612261633-P20`; bring it back and check that it still matches the code. Kaynak: P20 faz review.
- [x] ⛓P22.01 **P22.02 — App shell, one screen at a time.** Mail, Settings and onboarding each fill the screen alone; finished onboarding never returns. [Spec](docs/development/live-mvp/p22-design.md#p2202--app-shell-one-screen-at-a-time).
- [x] ⛓P22.02 **P22.07 — Settings with appearance, language, density, devices, approvals.** Also text size and default sender; choices survive a reload. [Spec](docs/development/live-mvp/p22-design.md#p2207--settings-with-appearance-language-density-devices-approvals).
- [x] ⛓P22.03,P22.04,P22.05,P22.06,P22.07 **P22.08 — Phone width and empty, loading, error, offline states.** No sideways scrolling at 360 px. [Spec](docs/development/live-mvp/p22-design.md#p2208--phone-width-and-empty-loading-error-offline-states).
- [x] **P22.15 — What is typed never acts on mail and never sends by accident.** Letters typed right after Reply act as shortcuts and can archive the message; Enter in Subject sends; a chosen send time sounds final. [Points](docs/development/live-mvp/p22-walk.md#p2215--what-is-typed-never-acts-on-mail-and-never-sends-by-accident).
- [x] ⛓P22.15 **P22.16 — A large attachment: Send says what it does, and the time to undo starts after the save.** Send looks frozen while a large file is stored, and the time to undo runs out meanwhile. [Points](docs/development/live-mvp/p22-walk.md#p2216--a-large-attachment-send-says-what-it-does-and-the-time-to-undo-starts-after-the-save). Kritik yol.
- [x] ⛓P22.14 **P22.17 — Undo and the keys always mean the last action.** After a snooze, Undo takes back an older action; Delete in Trash reports success; J and K are dead in some lists. [Points](docs/development/live-mvp/p22-walk.md#p2217--undo-and-the-keys-always-mean-the-last-action).
- [x] ⛓P22.16 **P22.18 — The composer in daily use.** Send jumps on a phone; Reply all writes to oneself; a reopened reply loses its form. [Points](docs/development/live-mvp/p22-walk.md#p2218--the-composer-in-daily-use).
- [x] **P22.19 — First sign-in and settings say what happened.** A refused password shows no visible reason in "Other (IMAP)"; typed signatures are lost. [Points](docs/development/live-mvp/p22-walk.md#p2219--first-sign-in-and-settings-say-what-happened).
- [x] **P22.22 — An answer reopened while its original loads lacks recipients, quote and forwarded files.** `apps/client/src/features/mail/Composer.tsx:1267`: the reopened draft gets no `rest`, so Send is not held back. Kaynak: P22 faz review.
- [x] **P22.25 — Another density keeps the place in a list that is still loading.** Compact before the second page is there cuts the scroll position to the end (`apps/client/src/features/mail/InboxList.tsx`). `e2e/health.spec.ts` counts 3 changes instead of 2 when it runs slower than the 3 s of mark-as-read. Kaynak: P20 hakem.
- [x] **P23.01 — Live test kit in the repository.** Parts a, b, c: one command starts and removes a live stack; scripts touch only tagged test mail. [Spec](docs/development/live-mvp/p23-live-acceptance.md#p2301--live-test-kit-in-the-repository).
- [x] ⛓P23.01 **P23.05 — The local-server part of the acceptance.** Part P23.02a of the spec: `live.sh up --local` and steps 1–8, run and recorded; needs no real account. [Spec](docs/development/live-mvp/p23-live-acceptance.md#p2302--the-acceptance-checklist-and-its-run-on-web-and-desktop).

### Kabul kriterleri
- The registry of P21.01 has no `notWired` entry except `ai`.
- EN + TR texts, keyboard use and one axe case for every new screen.

### Doğrulama
```bash
npm run i18n:check && npm run contracts:check
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`apps/client/src/{app,features,sync,store}`, `contracts/openapi.yaml`.

### Riskler
Wired actions touch real mail → live runs set mark-on-open to manual first.

### Handoff
P22 dresses behaviour that already works.

## P22 — closed task detail moved from TODO.md (size budget, 2026-12-28)

- [x] **P22.30 — Back closes what is open.** The browser's Back leaves the app with a message open; there are no history entries at all. [Points](docs/development/live-mvp/p22-walk-2.md#p2230--back-closes-what-is-open).
- [x] **P22.31 — The open message is whole at every width.** A long message loses its end when the window gets narrower; 600 px newsletters are cut on a phone; addresses in plain text are not links. [Points](docs/development/live-mvp/p22-walk-2.md#p2231--the-open-message-is-whole-at-every-width). Kritik yol.
- [x] **P22.32 — Lists tell the truth on Gmail.** Sent shows the own name instead of recipients; Delete slides under a second click on Archive; loading rows say "unknown sender". [Points](docs/development/live-mvp/p22-walk-2.md#p2232--lists-tell-the-truth-on-gmail).
- [x] ⛓P22.32 **P22.33 — Undo of a move takes the label away again.** After an undone move to a Gmail label the label stays and the notice says otherwise. [Points](docs/development/live-mvp/p22-walk-2.md#p2233--undo-of-a-move-takes-the-label-away-again). Kritik yol.
- [x] **P22.34 — What waits, what was sent, what failed.** Offline changes wait for minutes after the connection is back while the foot says "Up to date"; an archived row comes back on a slow line. [Points](docs/development/live-mvp/p22-walk-2.md#p2234--what-waits-what-was-sent-what-failed). Kritik yol.
- [x] ⛓P22.31 **P22.35 — A conversation can be read and answered in place.** Reply under an expanded middle message goes to another person; what was read there stays unread; no key scrolls a message opened with J. [Points](docs/development/live-mvp/p22-walk-2.md#p2235--a-conversation-can-be-read-and-answered-in-place).
- [x] **P22.36 — The composer says the right thing.** The sender name is never asked for; a scheduled send is confirmed with "Send". [Points](docs/development/live-mvp/p22-walk-2.md#p2236--the-composer-says-the-right-thing).
- [x] **P22.37 — Snooze, sign-in and narrow heads.** One's own server is called the official cloud; squeezed rows; two equal snooze times on a Sunday. [Points](docs/development/live-mvp/p22-walk-2.md#p2237--snooze-sign-in-and-narrow-heads).
- [x] ⛓P16.01,P16.16,P16.17 **P16.04 — Fresh self-host e2e.** Clean compose up → official web client + Electron sign in, connect Stalwart, read, send; in `verify:smoke`. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1604).
- [x] **P20.15 — A missing `auth_time` never counts as a recent authentication.** [Spec](docs/development/live-mvp/p20-trust.md#p2015--a-missing-auth_time-never-counts-as-a-recent-authentication).
- [x] **P20.17 — A late retry still learns that the user ended the session.** [Spec](docs/development/live-mvp/p20-trust.md#p2017--a-late-retry-still-learns-that-the-user-ended-the-session).
- [x] ⛓P20.16 **P20.18 — A wipe is finished, and an unreadable app lock stays locked.** [Spec](docs/development/live-mvp/p20-trust.md#p2018--a-wipe-is-finished-and-an-unreadable-app-lock-stays-locked).
- [x] ⛓P20.11 **P20.20 — A missing Sent copy is appended again after acceptance.** [Spec](docs/development/live-mvp/p20-trust.md#p2020--a-missing-sent-copy-is-appended-again-after-acceptance).
- [x] **P20.31 — A pause does not cost the first request.** A provider session that was closed while idle fails the next request with 503; the log does not say why. [Points](docs/development/live-mvp/p22-walk-2.md#p2031--a-pause-does-not-cost-the-first-request). Kritik yol.
- [x] **P22.01 — Tokens, icons, controls.** Colours, icons, buttons and fields of direction B, light and dark, with a contrast test. [Spec](docs/development/live-mvp/p22-design.md#p2201--tokens-icons-controls).
- [x] ⛓P22.02 **P22.03 — List and sidebar.** Date, attachment mark and account dot; airy rows by default, dense as an option. [Spec](docs/development/live-mvp/p22-design.md#p2203--list-and-sidebar).
- [x] ⛓P22.02 **P22.06 — Sign-in and onboarding.** No required screen after the password was accepted; Back works. [Spec](docs/development/live-mvp/p22-design.md#p2206--sign-in-and-onboarding).
- [x] **P22.20 — Phone: gestures, targets and heads.** Swipes do nothing on a touch screen; small targets; broken words. [Points](docs/development/live-mvp/p22-walk.md#p2220--phone-gestures-targets-and-heads).
- [x] **P22.21 — Texts in English and Turkish.** "1 messages", two names for Spam, a lock button that reads as unlock. [Points](docs/development/live-mvp/p22-walk.md#p2221--texts-in-english-and-turkish).
- [x] **P22.23 — The sign-out test does not prove that the question opens a second time.** `apps/client/e2e/p22-k2-repro.spec.ts:98` can pass without any retry. Kaynak: P22 faz review.
- [x] **P22.26 — The gate's own smoke test leaves no process behind.** Each run of `infra/scripts/test_smoke.py` leaves about 16 `smoke.sh` processes and a fake `towhom-api`. Kaynak: 2026-12-27.
- [x] **P22.29 — A smaller window can leave the end of a loading list empty.** `apps/client/src/features/mail/InboxList.tsx:95` does not measure the kept room again. Kaynak: P22 faz review.
- [x] ⛓P23.05 **P23.06 — Close F1 and F2 before the live run.** The app names an unreachable provider within a 1-minute outage and does not say "Up to date" once the server can know it (seconds after a stop, under a minute after a silent cut); Archive is not offered, or works, without an Archive folder. Repeat steps 5 and 7. [Findings](docs/quality/live-acceptance.md#findings).
- [x] **P23.07 — `down` must not report `removed` while the keep-alive container remains.** A failed `docker rm -f` is ignored and the leftover list omits it (`infra/compose/live/live.sh:143`). Kaynak: P23 faz review.
- [x] **P16.02 — Backup and restore CLI.** Encrypted metadata/secrets/billing backup; restore re-applies tombstones and revocations; tested drill script.
- [x] **P16.03 — Custom server address (E03, I-12).** CORS allowlist, compat window (current + previous minor), egress spy; a deliberate official call fails.
- [x] **P16.05 — Push degraded mode.** Capability flag + documented degraded notifications per surface (option C); Web Push with the instance's own VAPID keys.
- [x] **P16.07 — Web and desktop packaging.** §15.4 web and Electron targets (macOS arch decision, Flatpak evaluated); signed auto-update + rollback.
- [x] **P16.08 — Release metadata.** Hashes, SBOM, source tag, changelog, migration notes, provenance signing; minimum OS/browser pins; own-build guide.
- [x] ⛓P12.11 **P16.13 — In-app account deletion in the store builds.** P16.09 remainder (S-04). Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1613). Kritik yol.
- [x] **P17.01 — Load, capacity, chaos.** `tests/load` + `tests/chaos`: connections, inference, §16.1 backend budgets, restarts, outages; measurements replace §16.2 examples.
- [x] **P20.01 — A failed token refresh never ends the session.** [Spec](docs/development/live-mvp/p20-trust.md#p2001--a-failed-token-refresh-never-ends-the-session).
- [x] ⛓P20.01 **P20.02 — A revoked session differs from an expired one.** [Spec](docs/development/live-mvp/p20-trust.md#p2002--a-revoked-session-differs-from-an-expired-one).
- [x] ⛓P20.02 **P20.03 — The session persists sealed on the device.** [Spec](docs/development/live-mvp/p20-trust.md#p2003--the-session-persists-sealed-on-the-device).
- [x] **P20.05 — Client: user work never waits for the envelope fill.** [Spec](docs/development/live-mvp/p20-trust.md#p2005--client-user-work-never-waits-for-the-envelope-fill).
- [x] ⛓P20.05 **P20.08 — Envelopes in one batch per folder.** [Spec](docs/development/live-mvp/p20-trust.md#p2008--envelopes-in-one-batch-per-folder).
- [x] ⛓P20.06,P20.09 **P20.10 — A moved message keeps its identity.** [Spec](docs/development/live-mvp/p20-trust.md#p2010--a-moved-message-keeps-its-identity).
- [x] ⛓P20.11 **P20.12 — A temporary error never empties or drops a folder.** [Spec](docs/development/live-mvp/p20-trust.md#p2012--a-temporary-error-never-empties-or-drops-a-folder).
- [x] ⛓P20.02,P20.03,P20.05,P20.06 **P20.13 — Connection state and password renewal.** [Spec](docs/development/live-mvp/p20-trust.md#p2013--connection-state-and-password-renewal).
- [x] **P20.19 — Refused and failed credential renewals are audited.** [Spec](docs/development/live-mvp/p20-trust.md#p2019--refused-and-failed-credential-renewals-are-audited).
- [x] **P20.36 — A request given up halfway leaves nothing for the next one.** The next command read the rest of the answer and ended in 503 `imap_protocol`. Kaynak: canlı koşu 2026-12-28. Kritik yol.
- [x] ⛓P22.02 **P22.04 — Reader.** One toolbar, conversation, attachments and warnings. [Spec](docs/development/live-mvp/p22-design.md#p2204--reader). Kritik yol.
- [x] ⛓P22.02 **P22.05 — Composer.** Aligned fields; draft and send states; can be minimized. [Spec](docs/development/live-mvp/p22-design.md#p2205--composer).
- [x] **P22.24 — A long self-host lock wait can time out the performance tests.** `infra/smoke/run.sh:146`: they give up after 1,000 s without progress. Kaynak: P22 faz review.
- [x] ⛓P23.06 **P23.09 — Steps 9–32 written and tried on the local server.** Web and desktop, with the guards for tagged mail; no real account. [Spec](docs/development/live-mvp/p23-live-acceptance.md#p2309--steps-932-written-and-tried-on-the-local-server).
- [x] ⛓P23.05 **P23.04 — The owner's trial address.** Private-network address with a passphrase sign-in and closed registration. [Spec](docs/development/live-mvp/p23-live-acceptance.md#p2304--the-owners-trial-address). Kritik yol.
- [x] **P22.38 — Bilinen sorun: Continue writing can open a shorter draft instead of the open one.** `apps/client/src/features/mail/DraftsView.tsx:87`: same account, recipient and subject, a 199-character draft and a longer one with the same start; the preview cut at a word equals the short body, so the long copy opens the short draft. Kaynak: P22 faz review.
- [x] **P22.39 — A retry can skip the wait a 503 asked for.** `apps/client/src/sync/outbox.ts:74`: after `Retry-After: 120`, an `online` event sends the action again at once, because only 429 pauses are kept. Kritik yol. Kaynak: P22 faz review.
- [x] **P22.40 — A reply in a conversation can dock under the wrong message.** `apps/client/src/features/mail/MailWorkspace.tsx:366` uses the last message's id for a reply to an older one. Kaynak: P22 faz review.
- [x] **P22.41 — A confirmed snooze is lost by an offline restart.** `apps/client/src/features/reminders/Reminders.tsx:217` keeps it only in React state, so the message is back in the inbox too early. Kaynak: P22 faz review.
- [x] **P22.42 — The sender name can move to another mailbox.** `apps/client/src/features/mail/Composer.tsx:1462`: a name typed for one account stays in the field after From changes and is saved for the other. Kaynak: P22 faz review.
- [x] **P22.43 — An address with an apostrophe in plain text goes to someone else.** `apps/client/src/reader/policy.ts:170`: `o'neil@example.com` opens a message to `neil@example.com`. Kritik yol. Kaynak: P22 faz review.
- [x] **P22.44 — What is ticked, sent and answered stays what the user meant.** Ticks of snoozed mail come back and the next key acts on them; Ctrl+Enter is dropped while the original loads; Back ignores a selection; Reply starts a second, empty answer. [Points](docs/development/live-mvp/p22-walk-3.md#p2244--what-is-ticked-sent-and-answered-stays-what-the-user-meant).
- [x] **P22.45 — A sent message is in Sent at once.** The row comes about 20 s after the notice. [Points](docs/development/live-mvp/p22-walk-3.md#p2245--a-sent-message-is-in-sent-at-once). Kritik yol.
- [x] **P22.46 — Writing on a small phone and with the largest text.** With the keyboard open the notice of a send can hide the text being written. [Points](docs/development/live-mvp/p22-walk-3.md#p2246--writing-on-a-small-phone-and-with-the-largest-text).
- [x] **P22.47 — Small truths.** A signature that goes missing, a wrong warning at sign-out, lost focus in Settings. [Points](docs/development/live-mvp/p22-walk-3.md#p2247--small-truths).
- [x] **P23.10 — Bilinen sorun: a refusal during the wait for the peer stops the live run at once.** `apps/client/e2e/live-run.ts:59` checks only after the step, so step 23 can wait 20 minutes with a refused account (major, P23-R1-1). Kaynak: P23 faz review.
- [x] **P23.11 — The last comparison fails when an untagged message is lost from Trash or Spam.** `infra/compose/live/gmail_audit.py` `compare` only counts `gone` and exits 0; expected expiry must be told apart from loss (major). Kaynak: P23 faz review.
- [x] **P23.12 — The closed-registration instruction applies the new value.** `docs/self-hosting/deployment.md` says to restart `api`, which keeps the old environment of the container. Kaynak: P23 faz review.
- [x] **P23.13 — A repeated peer code never takes an old answer for a new mail.** `apps/client/e2e/live-run.ts` `confirmed` accepts a `CODE yes` left in the answers file. Kaynak: P23 faz review.
- [x] **P23.14 — The trial address passed a security review.** No blocker or major finding; five minor ones fixed. [Record](docs/security/review-trial.md). Kritik yol.
- [x] ⛓P23.09 **P23.02 — The acceptance checklist and its run on web and desktop.** Steps 9–32 on the live account, each with a recorded result; needs the ignored `.env.live`. Also closes the open live acceptance of P23.01b. [Spec](docs/development/live-mvp/p23-live-acceptance.md#p2302--the-acceptance-checklist-and-its-run-on-web-and-desktop).
- [x] **P23.19 — An open draft whose save failed reaches the mailbox without another edit.** Desktop step 25: not in Gmail's Drafts after 3 min (F7). Why the first try failed is not known yet; the walk now notes refused, lost and slow requests.
- [x] **P23.18 — A draft whose save was cut by closing the app stays one draft.** Desktop step 23 sent the mail once but left its draft in Gmail's Drafts (F6). Kritik yol.
- [x] **P23.17 — New mail never waits for the previews of other mail, and a slow provider names itself.** Step 28 took 83.8 s once (F5). Its headers are asked beside a running preview request; an IMAP command over 5 s is logged by name. Kritik yol.

## Closed titles moved from TODO.md (size budget, 2026-12-29)

The lines of closed tasks of the open phases P8, P10, P16, P17 and P22, as they stood in TODO.md.

### P8 (closed titles)

- [x] **P8.01 — JMAP adapter.**
- [x] **P8.02 — Presets.**
- [x] **P8.03 — Connection manager.**
- [x] **P8.04 — Connect and disconnect.**
- [x] **P8.05 — XOAUTH2 flow.**
- [x] **P8.06 — Initial sync (E05).**
- [x] **P8.07 — Delta sync, backfill, batch.**
- [x] **P8.08 — Threading and streaming.**
- [x] **P8.09 — Drafts and send state machine.**
- [x] **P8.10 — Scheduled send.**
- [x] **P8.11 — Sync chaos suite.**
- [x] **P8.13 — Mailbox OAuth endpoints.**
- [x] **P8.14 — Sync worker wiring.**
- [x] **P8.15 — Body and attachment stream endpoints.**
- [x] **P8.16 — Draft and send endpoints.**
- [x] **P8.17 — Concurrent idempotent send retry replays.**
- [x] **P8.18 — Message location flags follow the message.**
- [x] **P8.19 — Disconnect counts cancelled scheduled sends.**
- [x] **P8.20 — Image proxy and unsubscribe endpoints.**
- [x] **P8.21 — Provider search endpoint.**
- [x] **P8.22 — IMAP/JMAP worker adapters.**
- [x] **P8.23 — Backfill plan endpoint.**
- [x] **P8.24 — API ports over the adapters.** Production stream/search/draft/remote sources (sync.md). Kaynak: P8.22. Kritik yol.
- [x] **P8.25 — Per-server presets, worker OAuth.** Stored user-named servers + mailbox OAuth client (sync.md). Kaynak: P8.22. Kritik yol.
- [x] **P8.26 — A lost JMAP submission response can send the same email twice.** Detail: [archive](docs/todo/archive.md#closed-task-detail). Kaynak: P8 faz review.
- [x] **P8.27 — IMAP submission can delete the only sender-side copy.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.28 — Consecutive IMAP flag actions reconcile the wrong final state.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.29 — New provider folders stay missing during normal sync.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.30 — IMAP search silently drops matches and reports complete coverage.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.31 — Completing a backfill drops its final progress counters.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget). Kaynak: P8 faz review.
- [x] **P8.32 — Provider search skips newly synced IMAP folders.** `backend/bin/worker/src/routing.rs:113`: after the API adapter is warm, a newly synced IMAP folder with a match is missing from the old folder map until the five-minute cache expires, yet the search reports complete. [Detail](docs/todo/archive.md).
- [x] **P8.33 — Bilinen sorun: the shipped app still leaves offline sends queued.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.34 — Bilinen sorun: Gmail provider search drops matches for synced messages.** Detail: [archive](docs/todo/archive.md#closed-task-detail). Kaynak: P8 faz review.
- [x] **P8.35 — Sign-out wipe is skipped when the session never learned the organization.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.36 — Offline sign-out leaves the cache of profiles opened before the record existed.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget). Kaynak: P8 faz review.
- [x] **P8.37 — Bilinen sorun: SQLite still caches the rejected OPFS install.** [Detail](docs/todo/archive.md).
- [x] **P8.38 — Bilinen sorun: offline sign-out retains the current server's legacy cache when it holds a draft.** [Detail](docs/todo/archive.md).

### P10 (closed titles)

- [x] **P10.01 — Importance, overrides, virtual boxes.**
- [x] **P10.02 — Provider-immutability test (I-07, E09).**
- [x] **P10.03 — Custom box contract.**
- [x] **P10.04 — Custom box scoring and API.** [Detail](docs/todo/archive.md).
- [x] **P10.05 — Smart boxes UI (UX-07, E10).**
- [x] **P10.06 — Screener (UX-10).**
- [x] **P10.07 — Action views and safety net (UX-08).**
- [x] **P10.08 — Push delivery (E07).**
- [x] **P10.10 — Classification to client.**
- [x] **P10.11 — Box groups with consistent counts (§4.1).** [Detail](docs/todo/archive.md).
- [x] **P10.12 — Worker runs classification and `box.rescore` jobs.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.13 — Push registration API, real Web Push sender, client wake-up.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget).
- [x] **P10.14 — Bilinen sorun: Smart Boxes and Screener have no shipped entry point.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.15 — Clearing one sender override must not clear its opposite.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.16 — Concurrent first push registrations must recover from the insert race.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.17 — An exact threshold score must match a Smart Box.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.18 — Classification pass must not outrun the account lease.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.19 — A model mismatch must not requeue `box.rescore` forever.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.20 — Do not leave deferred messages queued in the model pool.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.21 — A timeout exactly at the pass deadline must still cancel its queued request.** [Detail](docs/todo/archive.md).
- [x] **P10.22 — The worker budget regression test must wait for the model thread to take its first request.** [Detail](docs/todo/archive.md).
- [x] **P10.23 — The serving regression test must not hang after its timeout.** [Detail](docs/todo/archive.md).

### P16 (closed titles)

- [x] **P16.01 — Images and production compose.** Non-root pinned images (api serves web client) + §15.2 production compose; boot test.
- [x] **P16.02 — Backup and restore CLI.** [Detail](docs/todo/archive.md).
- [x] **P16.03 — Custom server address (E03, I-12).** [Detail](docs/todo/archive.md).
- [x] ⛓P16.01,P16.16,P16.17 **P16.04 — Fresh self-host e2e.** [Detail](docs/todo/archive.md).
- [x] **P16.05 — Push degraded mode.** [Detail](docs/todo/archive.md).
- [x] **P16.07 — Web and desktop packaging.** [Detail](docs/todo/archive.md).
- [x] **P16.08 — Release metadata.** [Detail](docs/todo/archive.md).
- [x] **P16.09 — Store-ready apps.**
- [x] **P16.10 — Config schema and admin bootstrap credential.** [Detail](docs/todo/archive.md).
- [x] **P16.12 — Web app-shell service worker.** P16.07 remainder: precache the hashed build in the P16.05 worker; tests.
- [x] ⛓P12.11 **P16.13 — In-app account deletion in the store builds.** [Detail](docs/todo/archive.md).
- [x] **P16.14 — Guard repeated update installs.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.15 — Worker passes backend paths through.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.16 — Operator private-network allow list for egress.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P16.17 — Operator CA files for mail and OIDC.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.18 — Worker passes MCP OAuth routes through.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.19 — CA file parser rejects encrypted private keys.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.20 — CA file parser rejects non-CA trust anchors.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.21 — Shipped desktop/mobile builds reach a custom server.** [Detail](docs/todo/open-detail.md#p1621). Kaynak: P16.04.
- [x] **P16.22 — Production source of message envelopes.** [Detail](docs/todo/open-detail.md#p1622). Kaynak: P16.04. Kritik yol.
- [x] **P16.23 — Smoke teardown never deletes an existing deployment.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.24 — Smoke overlay pins the OIDC issuer flag.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.25 — Local UUIDv4 drafts migrate to UUIDv7.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.26 — Resumed server check keeps the sign-in callback error.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.27 — Config checker matches the API's CORS origin normalization.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.28 — Failed CSP write surfaces on server selection.** Ayrıntı: [archive](docs/todo/archive.md#p16-closed-task-detail).
- [x] **P16.29 — Smoke teardown only removes what this run started.** [Detail](docs/todo/archive.md).
- [x] **P16.30 — Self-hosted API accepts the iOS `capacitor://localhost` origin.** [Detail](docs/todo/archive.md).
- [x] **P16.31 — Oversized JMAP header block no longer fails a header fetch.** [Detail](docs/todo/archive.md).
- [x] **P16.32 — JMAP header truncation no longer depends on response chunk boundaries.** [Detail](docs/todo/archive.md).

### P17 (closed titles)

- [x] **P17.01 — Load, capacity, chaos.** [Detail](docs/todo/archive.md).
- [x] **P17.02 — Performance budget (E19).** All §16.1 metrics with recorded setup; mobile gates in MV-07; regressions block release. [Detail](docs/todo/archive.md).
- [x] **P17.03 — Privacy lifecycle (E08).** [Detail](docs/todo/archive.md).
- [x] **P17.04 — Restore-with-purge drill.** Backup → delete user → restore → purge re-applied; RPO/RTO 1 h / 4 h [PROPOSED] measured.
- [x] **P17.05 — Security suite.** §17.1 security class in `tests/security` (SAST, scans, scopes, SSRF, replay, vault, leaks); signatures verified.
- [x] **P17.06 — Observability, telemetry, environments (I-15).** §18.3 redacted OTel metrics, alerts, cost kill switches, runbooks; opt-in §1.6 telemetry allowlist (violation fails); env isolation, canaries. [Detail](docs/todo/archive.md).
- [x] **P17.07 — Accessibility audit.** Full axe, keyboard-only and screen-reader scripts; fixes; VoiceOver/TalkBack/NVDA in MV-04. [Detail](docs/todo/archive.md).
- [x] **P17.11 — Message list at scale within the metadata budget.** [Detail](docs/todo/archive.md).
- [x] **P17.12 — Start-up and desktop memory benches.** [Detail](docs/todo/archive.md).
- [x] **P17.13 — Provider change → classified bench.** [Detail](docs/todo/archive.md).
- [x] **P17.15 — Observability wiring.** [Detail](docs/todo/archive.md).
- [x] **P17.16 — Reminder dialog keeps focus against workspace shortcuts.** [Detail](docs/todo/archive.md).
- [x] **P17.17 — Restore keeps deletion requests of users with zero membership rows.** [Detail](docs/todo/archive.md).
- [x] **P17.18 — Load record binds binary to its build configuration.** [Detail](docs/todo/archive.md).
- [x] **P17.19 — Account erase unmarks the user inside the same transaction as the failed jobs.** [Detail](docs/todo/archive.md).
- [x] **P17.20 — Web warm-start bench requires the app-shell worker.** [Detail](docs/todo/archive.md).
- [x] **P17.21 — Provider connection gauge never publishes an older count.** [Detail](docs/todo/archive.md).
- [x] **P17.22 — Warm-start gate requires app-shell cache hits.** [Detail](docs/todo/archive.md).
- [x] **P17.23 — A replayed save never swaps an uploaded file for a forwarded one.** [Detail](docs/todo/archive.md).
- [x] **P17.24 — Warm-start gate proves the worker served the files.** [Detail](docs/todo/archive.md).
- [x] **P17.25 — Backup drill works or refuses clearly before Bash 5.** [Detail](docs/todo/archive.md).
- [x] **P17.26 — Phase gate within 15 minutes.** [Detail](docs/todo/archive.md).
- [x] **P17.27 — Attachment replay test independent of the autosave timer.** [Detail](docs/todo/archive.md).
- [x] **P17.28 — Backup drill test passes on a real Bash 4.** [Detail](docs/todo/archive.md).
- [x] **P17.29 — Bash 4 drill never passes an exceeded RTO.** [Detail](docs/todo/archive.md).
- [x] **P17.30 — Red smoke lane shows every failure.** [Detail](docs/todo/archive.md).
- [x] **P17.31 — Selfhost smoke survives the host's Docker idle stop.** [Detail](docs/todo/archive.md).
- [x] **P17.32 — Old and new model fetch scripts never share a partial file.** [Detail](docs/todo/archive.md).
- [x] **P17.33 — An old model build cannot remove the cache file a new build verified.** [Detail](docs/todo/archive.md).
- [x] **P17.34 — Coloured Playwright output keeps its failure blocks in the smoke report.** [Detail](docs/todo/archive.md).
- [x] **P17.35 — Chromium warm start marks the cached inbox on a loaded host.** [Detail](docs/todo/archive.md).
- [x] **P17.36 — Smoke accepts every ready Electron path that Electron accepts.** [Detail](docs/todo/archive.md).

### P22 (closed titles)

- [x] **P22.01 — Tokens, icons, controls.** [Detail](docs/todo/archive.md).
- [x] ⛓P22.01 **P22.02 — App shell, one screen at a time.** [Detail](docs/todo/archive.md).
- [x] ⛓P22.02 **P22.03 — List and sidebar.** [Detail](docs/todo/archive.md).
- [x] ⛓P22.02 **P22.04 — Reader.** [Detail](docs/todo/archive.md).
- [x] ⛓P22.02 **P22.05 — Composer.** [Detail](docs/todo/archive.md).
- [x] ⛓P22.02 **P22.06 — Sign-in and onboarding.** [Detail](docs/todo/archive.md).
- [x] ⛓P22.02 **P22.07 — Settings with appearance, language, density, devices, approvals.** [Detail](docs/todo/archive.md).
- [x] ⛓P22.03,P22.04,P22.05,P22.06,P22.07 **P22.08 — Phone width and empty, loading, error, offline states.** [Detail](docs/todo/archive.md).
- [x] **P22.09 — The merge gate is green on a busy machine.** [Detail](docs/todo/archive.md).
- [x] **P22.10 — A first search that fails says "no results".** [Detail](docs/todo/archive.md).
- [x] **P22.11 — The smoke run deletes the Vite cache of a running dev server.** [Detail](docs/todo/archive.md).
- [x] **P22.12 — Undo pressed right after an action is not lost.** [Detail](docs/todo/archive.md).
- [x] **P22.13 — Bilinen sorun: an undo started while the notice still says it is saving can overwrite a later action.** [Detail](docs/todo/archive.md).
- [x] **P22.14 — Bilinen sorun: the last action can overtake a waiting bulk action.** [Detail](docs/todo/archive.md).
- [x] **P22.15 — What is typed never acts on mail and never sends by accident.** [Detail](docs/todo/archive.md).
- [x] ⛓P22.15 **P22.16 — A large attachment: Send says what it does, and the time to undo starts after the save.** [Detail](docs/todo/archive.md).
- [x] ⛓P22.14 **P22.17 — Undo and the keys always mean the last action.** [Detail](docs/todo/archive.md).
- [x] ⛓P22.16 **P22.18 — The composer in daily use.** [Detail](docs/todo/archive.md).
- [x] **P22.19 — First sign-in and settings say what happened.** [Detail](docs/todo/archive.md).
- [x] **P22.20 — Phone: gestures, targets and heads.** [Detail](docs/todo/archive.md).
- [x] **P22.21 — Texts in English and Turkish.** [Detail](docs/todo/archive.md).
- [x] **P22.22 — An answer reopened while its original loads lacks recipients, quote and forwarded files.** [Detail](docs/todo/archive.md).
- [x] **P22.23 — The sign-out test does not prove that the question opens a second time.** [Detail](docs/todo/archive.md).
- [x] **P22.24 — A long self-host lock wait can time out the performance tests.** [Detail](docs/todo/archive.md).
- [x] **P22.25 — Another density keeps the place in a list that is still loading.** [Detail](docs/todo/archive.md).
- [x] **P22.26 — The gate's own smoke test leaves no process behind.** [Detail](docs/todo/archive.md).
- [x] **P22.29 — A smaller window can leave the end of a loading list empty.** [Detail](docs/todo/archive.md).
- [x] **P22.30 — Back closes what is open.** [Detail](docs/todo/archive.md).
- [x] **P22.31 — The open message is whole at every width.** [Detail](docs/todo/archive.md). Kritik yol.
- [x] **P22.32 — Lists tell the truth on Gmail.** [Detail](docs/todo/archive.md).
- [x] ⛓P22.32 **P22.33 — Undo of a move takes the label away again.** [Detail](docs/todo/archive.md). Kritik yol.
- [x] **P22.34 — What waits, what was sent, what failed.** [Detail](docs/todo/archive.md). Kritik yol.
- [x] ⛓P22.31 **P22.35 — A conversation can be read and answered in place.** [Detail](docs/todo/archive.md).
- [x] **P22.36 — The composer says the right thing.** [Detail](docs/todo/archive.md).
- [x] **P22.37 — Snooze, sign-in and narrow heads.** [Detail](docs/todo/archive.md).
- [x] **P22.38 — Bilinen sorun: Continue writing can open a shorter draft instead of the open one.** [Detail](docs/todo/archive.md).
- [x] **P22.39 — A retry can skip the wait a 503 asked for.** [Detail](docs/todo/archive.md).
- [x] **P22.40 — A reply in a conversation can dock under the wrong message.** [Detail](docs/todo/archive.md).
- [x] **P22.41 — A confirmed snooze is lost by an offline restart.** [Detail](docs/todo/archive.md).
- [x] **P22.42 — The sender name can move to another mailbox.** [Detail](docs/todo/archive.md).
- [x] **P22.43 — An address with an apostrophe in plain text goes to someone else.** [Detail](docs/todo/archive.md).
- [x] **P22.44 — What is ticked, sent and answered stays what the user meant.** [Detail](docs/todo/archive.md).
- [x] **P22.45 — A sent message is in Sent at once.** [Detail](docs/todo/archive.md).
- [x] **P22.46 — Writing on a small phone and with the largest text.** [Detail](docs/todo/archive.md).
- [x] **P22.47 — Small truths.** [Detail](docs/todo/archive.md).

## Closed titles moved from TODO.md (size budget, 2026-12-31)

The lines of closed tasks of the open phases P24, P25 and P26, as they stood in TODO.md. They depend on each other in this order; the links are relative to the repository root.

### P24 (closed titles)

- [x] **P24.01 — Shared Archive, Spam and Trash in the store.** Lists and unread counts over all accounts; on Gmail, Archive is All Mail without the inbox. [Spec](docs/development/folders/p24-shared-boxes.md#p2401--shared-archive-spam-and-trash-in-the-store).
- [x] **P24.02 — The path of a provider folder.** The server sends the parents of a folder: one optional contract field, one migration. [Spec](docs/development/folders/p24-shared-boxes.md#p2402--the-path-of-a-provider-folder). Kritik yol.
- [x] ⛓P24.02 **P24.03 — Merge key and merged list.** "Faturalar" and "FATURALAR" are one row, "İş/Fatura" and "Kişisel/Fatura" two. [Spec](docs/development/folders/p24-shared-boxes.md#p2403--merge-key-and-merged-list).
- [x] ⛓P24.03 **P24.04 — Move, Spam and Undo over several accounts.** Each message goes to the folder of its own account; one Undo. [Spec](docs/development/folders/p24-shared-boxes.md#p2404--move-spam-and-undo-over-several-accounts).
- [x] ⛓P24.01,P24.03,P24.04 **P24.05 — Which row leaves the list.** One rule per message; an archived IMAP message leaves Spam and its folder at once. [Spec](docs/development/folders/p24-shared-boxes.md#p2405--which-row-leaves-the-list).
- [x] ⛓P24.01,P24.05 **P24.06 — The three shared rows in the app.** Archive, Spam and Trash open the mail of every account, with empty texts. [Spec](docs/development/folders/p24-shared-boxes.md#p2406--the-three-shared-rows-in-the-app).
- [x] ⛓P24.03,P24.06 **P24.07 — The new sidebar.** Boxes, folders in your accounts, then accounts with their connection state only. [Spec](docs/development/folders/p24-shared-boxes.md#p2407--the-new-sidebar).
- [x] ⛓P24.07 **P24.08 — Boxes on the phone, baselines, live kit.** Visible way out of Boxes, 44 px targets, pictures and live steps follow the new sidebar. [Spec](docs/development/folders/p24-shared-boxes.md#p2408--boxes-on-the-phone-baselines-live-kit).

### P25 (closed titles)

- [x] **P25.01 — Contract and server-side meaning.** `folder-definition.v1`, its example file made from the scenario table, and evaluation, change and undo as pure functions. [Spec](docs/development/folders/p25-folders-and-filters.md#p2501--contract-and-server-side-meaning). Kritik yol.
- [x] ⛓P25.01 **P25.02 — The same meaning on the client.** The client passes the same example file; an unknown field is kept and turns editing off. [Spec](docs/development/folders/p25-folders-and-filters.md#p2502--the-same-meaning-on-the-client).
- [x] ⛓P25.01 **P25.03 — Folders on the server.** Encrypted per user, at most 8 pins also from two devices at once, invisible to others and agents. [Spec](docs/development/folders/p25-folders-and-filters.md#p2503--folders-on-the-server). Kritik yol.
- [x] ⛓P25.03 **P25.04 — Operations, history, undo, sync.** A permanent move is whole or absent; undo keeps what came later. Parts a, b. [Spec](docs/development/folders/p25-folders-and-filters.md#p2504--operations-history-undo-sync). Kritik yol.
- [x] ⛓P25.02,P25.04 **P25.05 — Folders in the local store.** Folders open offline; one queue sends operations and settings in order. [Spec](docs/development/folders/p25-folders-and-filters.md#p2505--folders-in-the-local-store). Kritik yol.
- [x] ⛓P25.05 **P25.06 — Membership, scan, counts.** Index walk, scan in chunks, progress and "at least"; speed and a new device are measured. Parts a, b. [Spec](docs/development/folders/p25-folders-and-filters.md#p2506--membership-scan-counts). Kritik yol.
- [x] ⛓P25.06 **P25.07 — Folders in the sidebar.** "+" makes a folder, with a suggestion from its name; rename, colour, order, delete with Undo; the open folder's list, count and "at least" on the screen (moved from P25.06). [Spec](docs/development/folders/p25-folders-and-filters.md#p2507--folders-in-the-sidebar).
- [x] ⛓P25.07 **P25.08 — Filter editor with live preview.** A readable sentence; what comes in and goes out is seen before saving. Parts a, b. [Spec](docs/development/folders/p25-folders-and-filters.md#p2508--filter-editor-with-live-preview).
- [x] ⛓P25.08 **P25.09 — The folder's page.** The filter under the title, edited in place; empty, scanning and paused states; list of changes. [Spec](docs/development/folders/p25-folders-and-filters.md#p2509--the-folders-page).

### P26 (closed titles)

- [x] **P26.01 — Primary: one condition for list and count.** The inbox without what pinned folders or a move by hand took; first page ≤ 50 ms at 100,000 messages [TARGET]. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2601--primary-one-condition-for-list-and-count).
- [x] ⛓P26.01 **P26.02 — Start view, fallback, Back and notifications.** Primary on every server; a notice comes by the place of the message. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2602--start-view-fallback-back-and-notifications).
- [x] ⛓P26.02 **P26.03 — The strip, overflow and the keys 1–9.** Primary and the pinned folders in one row at every width; `1` is Primary. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2603--the-strip-overflow-and-the-keys-19).
- [x] ⛓P26.03 **P26.04 — Pin button, ninth pin, order.** Pin beside the name and in the editor; the ninth asks which one it replaces. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2604--pin-button-ninth-pin-order).
- [x] ⛓P26.04 **P26.05 — The held move and its undo in the queue.** Move and answer leave as one operation; a refused one brings the message back. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2605--the-held-move-and-its-undo-in-the-queue). Kritik yol.
- [x] ⛓P26.05 **P26.06 — Move to a folder once, by keyboard and button.** `V`, menu, first form of the panel, one Undo. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2606--move-to-a-folder-once-by-keyboard-and-button).
- [x] ⛓P26.06 **P26.07 — Make it permanent, in the same panel.** Sender or domain, earlier mail with its number, no second window. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2607--make-it-permanent-in-the-same-panel).
- [x] ⛓P26.07 **P26.08 — Dragging rows with the mouse.** Several messages, `Esc` cancels, 50 ms to feedback; folders are sorted the same way. Parts a, b. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2608--dragging-rows-with-the-mouse).
- [x] ⛓P26.08 **P26.09 — Phone: long press, move sheet, the same question.** Everything works without dragging. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2609--phone-long-press-move-sheet-the-same-question).
