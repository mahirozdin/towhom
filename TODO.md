# ToWhom Master TODO — P0 → P19

- **Plan sürümü:** 1.0 · **Baseline:** 2026-12-03 · **Kaynak blueprint:** v2.0 ([docs/blueprint/email-client-blueprint-v2.0.md](docs/blueprint/email-client-blueprint-v2.0.md))
- **Genel durum:** P0–P9 under way, P11 started; manual items block P0, P2, P3 (status summary below).

> Structural keywords stay Turkish because the task tooling parses them; all else is English. Phases are an order, not a schedule.

## Durum sözlüğü

`NOT_STARTED` · `IN_PROGRESS` · `BLOCKED` (only manual-blocked left) · `DONE` (all closed + K2 green). `[x]` done with K1 proof · `[~]` skipped with reason · `⏸M04` waits for M04 · `⛓P2.03` waits for P2.03 · `Kritik yol.` = critical path. K2 = `verify:batch` + `verify:smoke`.

## Durum özeti

| Faz | Durum | Tema | Sıradaki tamamlanmamış iş |
|---|---|---|---|
| P0 | IN_PROGRESS | Project system | P0.07 (⏸M01), P0.08 (⏸M02) |
| P1 | DONE | Feasibility: client | — |
| P2 | BLOCKED | Feasibility: backend, model, push | P2.08 (⏸M15), P2.10 (⏸M07,M08) |
| P3 | BLOCKED | Feasibility: external gates, exit | P3.01 (⏸M05), P3.04 (⏸M07,M08,M09), P3.07 (⏸M04) |
| P4 | IN_PROGRESS | Foundation: monorepo, gates | P4.18, P4.19, P4.20 |
| P5 | IN_PROGRESS | Foundation: backend core | P5.20 |
| P6 | IN_PROGRESS | Foundation: client core | P6.16, P6.17, P6.18 |
| P7 | IN_PROGRESS | Providers: MIME, IMAP/SMTP | P7.12, P7.13 |
| P8 | IN_PROGRESS | Providers: JMAP, sync, send | P8.12 (⏸M05,M06), P8.24–P8.34 (P8.33, P8.34 bilinen sorun) |
| P9 | IN_PROGRESS | Smart mail: decision engine | P9.08 (⏸M15), P9.10 (⏸M12,M15), P9.15 |
| P10 | NOT_STARTED | Smart mail: boxes, push | P10.01 |
| P11 | IN_PROGRESS | Product UX: inbox, reader, search | P11.13–14 |
| P12 | NOT_STARTED | Product UX: compose, settings | P12.01 |
| P13 | NOT_STARTED | AI | P13.01 |
| P14 | NOT_STARTED | Agents | P14.01 |
| P15 | NOT_STARTED | Commerce | P15.01 |
| P16 | NOT_STARTED | Self-hosting, distribution | P16.01 |
| P17 | NOT_STARTED | Hardening, beta | P17.01 |
| P18 | NOT_STARTED | GA | P18.01 |
| P19 | NOT_STARTED | Post-MVP | P19.01 |

## Sıradaki iş

`npm run next` (one task) · `npm run next -- --list` (all agent-doable) · `npm run next -- --summary` · workflow: `/isler` (chain plan), `/faz zincir`

## Blueprint phase → TODO phases

Mapping and dependencies: [implementation plan](docs/reference/implementation-plan.md#blueprint-phase--todomd-phases).

## P0 — Project system

- **ID:** P0
- **Durum:** IN_PROGRESS
- **Bağımlılık:** —
- **Amaç:** A lossless, gate-enforced project system lets agents build ToWhom one verified task at a time.
- **Blueprint:** — · docs: [workflow](docs/development/workflow.md), [ADR-0016](docs/adr/0016-project-system.md)

### Alt işler
- [x] **P0.01 — Freeze the blueprint.** Bit-identical copy + `SHA256SUMS`; prove `blueprint:check` fails on a one-byte edit (I-17).
- [x] **P0.02 — Living docs tree and traceability matrix.** Every blueprint section mapped in `docs/reference/blueprint-map.md`, loss = 0; `docs:check` green.
- [x] **P0.03 — ADR library and ARCHITECTURE.md.** ADR-0001…0019 with the five checked headings and a named Enforcement; `ARCHITECTURE.md` links them.
- [x] **P0.04 — Root contract and path rules.** `AGENTS.md`, `CLAUDE.md`, `.claude/rules/*.md`, root budget gate; prove the gate fails on an oversized root file.
- [x] **P0.05 — Gates and entry points.** `next`, `docs:check`, `blueprint:check`, `invariants:check`, `ci:guard`, `verify:*`, `gates:test`; each proven red once.
- [x] **P0.06 — TODO.md and first full verification.** This file passes `next --check-budget`/`--summary`; first `verify:batch` result in `RUNLOG.md`.
- [ ] ⏸M01 **P0.07 — First CI run on the self-hosted runner.** Dispatch `ci.yml` manually once the runner exists; record PASS/FAIL or NOT RUN + reason (I-18).
- [ ] ⏸M02 **P0.08 — Publish the repository.** Push to `github.com/mahirozdin/towhom` (ADR-0017); verify M02 settings via `gh api`, record result.
- [x] **P0.09 — Apply AGPL-3.0 license decision.** LICENSE, NOTICE, SPDX headers, INV-LICENSE gate, docs/ADR-0014 wording; prove the gate red once.

### Kabul kriterleri
- All gates green, each shown red once; traceability matrix has no unplaced line.

### Doğrulama
```bash
npm run docs:check && npm run blueprint:check && npm run invariants:check
npm run ci:guard && npm run gates:test && npm run verify:batch
```

### Artifact'ler
`docs/**`, `AGENTS.md`, `.claude/rules/*`, `infra/scripts/*`, `RUNLOG.md`.

### Riskler
Doc drift → traceability matrix, `blueprint:check`.

### Handoff
P1 and P2 can run in parallel.

## P1 — Feasibility: client (G-01…G-04)

- **Durum:** DONE · 7 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p1)

## P2 — Feasibility: backend, model, push (G-05…G-07)

- **ID:** P2
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P0
- **Amaç:** G-05…G-07 answered with evidence in their ADRs and `docs/benchmarks/`.
- **Blueprint:** P0 Feasibility · docs: [providers](docs/architecture/providers.md), [ADR-0008](docs/adr/0008-decision-model.md)

### Alt işler
- [x] **P2.01 — Spike toolchain and Stalwart.** Rust via rustup (user-level, pinned); Stalwart in Docker (fixed tag, `t3.project=towhom`); cargo test logs in via IMAP + JMAP.
- [x] **P2.02 — G-05 crate audit and IMAP/SMTP spike.** License/upkeep of §5.4 crate candidates; Stalwart: UIDVALIDITY, QRESYNC, IDLE, MOVE, APPEND, lost `DATA` reply; cargo tests.
- [x] **P2.03 — G-05 JMAP spike and connection scale.** Discovery, `Email/changes`, `cannotCalculateChanges`, EventSource, `ifInState`; bytes per idle connection (§16.2).
- [ ] ⏸M05,M06 **P2.04 — G-05 live preset probes.** Read-only probes of every G-05 preset (Gmail app password, XOAUTH2, iCloud, Yahoo, Fastmail); verdicts in ADR-0009.
- [x] **P2.05 — G-06 corpus and evaluator.** Synthetic EN+TR corpus over §10.6 strata + other-language samples, datasheet, leak-free splits, locked hold-out; §10.6 metrics tested.
- [x] **P2.06 — G-06 license audit and bake-off.** §10.2 candidates: license/provenance, zero-shot on taxonomy v1 with sample sizes; results in `docs/benchmarks/`.
- [x] **P2.07 — G-06 serving runtime.** ONNX parity, ONNX Runtime vs `gliner2` sidecar: p95 vs <50/<150/<5 ms, cold start, RSS, INT8/FP32, cost/1M; interim verdict in ADR-0008.
- [ ] ⏸M15 **P2.08 — G-06 licensed evaluation.** Two-annotator EN/TR set + adjudication, re-run bake-off, fine-tune dry run; final verdict + language proposal in ADR-0008.
- [x] **P2.09 — G-07 Web Push and relay design.** VAPID push from Rust to Chromium/Firefox with opaque event ID; relay options A/B/C threat analysis + degraded mode in ADR-0013.
- [ ] ⏸M07,M08 **P2.10 — G-07 APNs and FCM.** Opaque wake-ups from the spike backend to Android (FCM) and iPhone (APNs); delivery recorded in ADR-0013.
- [x] **P2.11 — G-06 serving bench: record ONNX export metadata on cached re-runs.** `spikes/G-06/g06/serving.py:484`: cached `bench()` skips the saved export info (`serving.json` lacks `export`); fixed, cached re-run test. Kaynak: P2 faz review.
- [x] **P2.12 — G-07 spike: strict loopback check for plaintext HTTP push endpoints.** `spikes/G-07/src/lib.rs:168`: `starts_with("http://127.0.0.1")` accepted `127.0.0.1.attacker.example`; exact host compare, negative test. Kaynak: P2 faz review.

### Kabul kriterleri
- Evidence in ADR-0006/0008/0009/0013; live parts marked pending their M row; only synthetic/licensed data (I-15).

### Doğrulama
```bash
npm run verify:task -- spikes/G-05
python3 -m pytest spikes/G-06
```

### Artifact'ler
`spikes/G-05…G-07/`, `docs/benchmarks/*`.

### Riskler
Zero-shot Turkish quality; connection memory.

### Handoff
P7–P9 use the chosen crates, model, runtime.

## P3 — Feasibility: external gates (G-08…G-10) + exit

- **ID:** P3
- **Durum:** BLOCKED
- **Bağımlılık:** P1, P2
- **Amaç:** G-08…G-10 closed or explicitly pending; every gate ADR states its outcome.
- **Blueprint:** P0 Feasibility · docs: [ADR-0009](docs/adr/0009-provider-presets-and-auth.md), [licensing](docs/self-hosting/licensing.md)

### Alt işler
- [ ] ⏸M05 **P3.01 — G-08 Microsoft sign-in live.** Entra app with the §7.3 delegated permissions, system browser + PKCE; work/school consent behaviour in ADR-0009.
- [x] **P3.02 — G-08 Gmail app-password flow.** Clickable guided flow (2SV, Advanced Protection, admin block, storage note) + usability script; add MV-02; verdict in ADR-0009.
- [x] **P3.03 — G-09 store review and signing dry run.** Store policy checklist; local signing scripts for five packaged targets with unsigned mode, never CI (I-18).
- [ ] ⏸M07,M08,M09 **P3.04 — G-09 signed builds.** Notarized macOS + iOS archive on the Mac mini, signed AAB, signed Windows installer; G-09 verdict in ADR-0001.
- [x] **P3.05 — G-10 dependency audit tool.** `tools/license-audit` (npm + cargo) per §15.1 allow/deny list; prove with a deliberate GPL dependency.
- [x] **P3.06 — G-10 contributor agreement options.** CLA vs DCO vs none under AGPL-3.0-only; consequences for separate commercial licensing; recommendation in ADR-0014 for M04.
- [ ] ⏸M04 **P3.07 — G-10 apply contributor agreement.** `CLA.md` or DCO check, CONTRIBUTING update, G-10 verdict in ADR-0014.
- [x] **P3.08 — Feasibility exit.** All G-01…G-10 ADRs carry pass, fail + fallback or "pending M.."; gate table in `docs/reference/implementation-plan.md` updated.
- [x] **P3.09 — Preflight per-platform loggingBehavior.** `spikes/G-09/lib/preflight.mjs:23` read only top-level `loggingBehavior`, so `android`/`ios` debug logging skipped the exit-6 blocker; check per platform, regression test. Kaynak: P3 faz review.

### Kabul kriterleri
- Blueprint P0 exit gate: ADRs with pass/fail evidence, no hidden blocker; each fallback is an ADR decision.

### Doğrulama
```bash
npm run verify:task -- tools/license-audit
npm run docs:check && npm run invariants:check
```

### Artifact'ler
Gate ADRs, `tools/license-audit/`, signing scripts.

### Riskler
Store rejection of WebView apps.

### Handoff
Foundation starts on the decided stack.

## P4 — Foundation: monorepo, contracts, gates

- **ID:** P4
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P1, P2
- **Amaç:** A pinned monorepo whose K1/K2 entry points run real lint, type, test, build and gates.
- **Blueprint:** P1 Foundation · docs: [conventions](docs/development/conventions.md), [verification](docs/development/verification.md)

### Alt işler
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
- [ ] **P4.18 — Rust client: an extra field must not hide a valid error envelope.** `infra/scripts/openapi_gen.py:1002`: a 429 with `Retry-After: 120` and `{"error":{...},"diagnostic":1e400}` returned `ClientError::Api` before the JSON-first decode; now the unrepresentable extra number yields `Unexpected` and drops the retry info. Decode only the `error` object strictly; test in `generated_client.rs`. Kaynak: P4 faz review (P4-R0-2, minor).
- [ ] **P4.19 — Rust client: reject a duplicate `error` key.** `infra/scripts/openapi_gen.py:1002`: a 403 body `{"error":[],"error":{"code":"scope_required",...}}` is accepted as `ClientError::Api` because `serde_json::Value` keeps the last key; the direct parse rejected it as `Unexpected`. Keep duplicate-key rejection; test in `generated_client.rs`. Kaynak: P4 faz review (P4-R0-3, minor).
- [ ] **P4.20 — Bring TODO.md under the 60 KB budget.** `infra/scripts/doc_budget.py:32`: TODO.md is 64 KB > 60 KB, so `docs:check` exits 5 and full K2 is red (pre-existing; archiving P4 alone leaves 61.5 KB). Archive closed phases with `--archive-phases` until under budget. Kaynak: P4 faz review (P4-R0-4, P4-K2, major).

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
- **Durum:** NOT_STARTED
- **Bağımlılık:** P4
- **Amaç:** The backend core is proven by security-boundary and cross-tenant tests.
- **Blueprint:** P1 Foundation · docs: [data model](docs/architecture/data-model.md), [ADR-0010](docs/adr/0010-tenancy-roles-policy-audit.md)

### Alt işler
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
- [ ] **P5.20 — Snapshot pagination must not repeat rows when a page ends on a BC timestamp.** `backend/crates/service/src/sync.rs:412`: with live messages dated 2 BC and 3 BC and limit 1, the first page returns the 2 BC row and `to_char(... 'YYYY-MM-DD"T"...')` encodes it without the era; PostgreSQL reads the token year 0002 as AD, both rows still sort below it, so the endpoint returns the same row and token indefinitely (the pinned base uses the same formatter and comparison; pre-existing). Encode and compare the era, or reject BC `received_at` consistently. Kaynak: P5 faz review.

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
- **Durum:** NOT_STARTED
- **Bağımlılık:** P4, P5
- **Amaç:** One client core runs in all three shells and passes the offline round-trip.
- **Blueprint:** P1 Foundation · docs: [client](docs/architecture/client.md), [sync](docs/architecture/sync.md)

### Alt işler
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
- [ ] **P6.16 — Do not let an older handshake overwrite the server chosen in another tab.** `apps/client/src/session/connect.ts:33` (major, preexisting): the latest-check counter is per store object, so a slow check for A in one tab still saves A over B that another tab connected on the same origin; compare against the stored address or a shared token, regression test with two stores. Kaynak: P6 faz review.
- [ ] **P6.17 — Keep an explicitly entered official URL custom when a legacy callback resumes.** `apps/client/src/session/signIn.ts:147` (minor): on a build storing only instanceId, the callback maps the official REST URL to an empty address, so a session the user selected as custom shows as official when capabilities report official=true; preserve the custom selection, regression test. Kaynak: P6 faz review.
- [ ] **P6.18 — Document the superseded-sibling retry exception in the token contract.** `contracts/openapi.yaml:1174` (minor): the contract calls a second presentation of a superseded sibling's token reuse, but a same-key retry within the window returns 401 again and keeps the session; describe it in the token endpoint, drift check green. Kaynak: P6 faz review.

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

## P7 — Providers: MIME + IMAP/SMTP

- **ID:** P7
- **Durum:** NOT_STARTED
- **Bağımlılık:** P5
- **Amaç:** RAM-only MIME and TLS-only IMAP/SMTP pass the Stalwart suite and fuzzing.
- **Blueprint:** P2 Providers · docs: [providers](docs/architecture/providers.md), [ADR-0006](docs/adr/0006-canonical-ids-threading-sync-protocol.md)

### Alt işler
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
- [ ] **P7.12 — Treat type-invalid function values as non-overriding in the CSS hiding check.** `backend/crates/mime/src/css.rs:443`: `<p style="opacity:0;opacity:calc(1px)">` is a valid non-zero last value for `is_value_function` (any calc/min/max/clamp body with a digit, any var()/env()), but browsers drop it (a length is not a number; `var()` without argument is invalid), so the zero stays and the text is hidden yet remains in AI context. Validate the result type or treat unverifiable function values as hiding; regression test. Kaynak: P7 faz review.
- [ ] **P7.13 — Tokenise quoted strings and parentheses when splitting style declarations.** `backend/crates/mime/src/css.rs:346`: `lower.split(';')` splits inside strings, so `<p style="opacity:0;font-family:'x;opacity:1;y'">` yields a fake `opacity:1` that overrides the zero while the browser sees one font-family string and hides the element. Split declarations on top-level `;` only (respect quotes, escapes, parentheses); regression test. Kaynak: P7 faz review.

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

## P8 — Providers: JMAP, presets, sync, send

- **ID:** P8
- **Durum:** NOT_STARTED
- **Bağımlılık:** P7
- **Amaç:** Multi-account IMAP/SMTP + JMAP sync with presets, leased connections, drafts and send.
- **Blueprint:** P2 Providers · docs: [sync](docs/architecture/sync.md), [ADR-0009](docs/adr/0009-provider-presets-and-auth.md)

### Alt işler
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
- [ ] ⏸M05,M06 **P8.12 — Live contract suites (E02).** Opt-in runs for every §7.2 launch preset; no unsolicited mail; limits in ADR-0009. Kritik yol.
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
- [ ] **P8.24 — API ports over the adapters.** Production stream/search/draft/remote sources (sync.md). Kaynak: P8.22. Kritik yol.
- [ ] **P8.25 — Per-server presets, worker OAuth.** Stored user-named servers + mailbox OAuth client (sync.md). Kaynak: P8.22. Kritik yol.
- [ ] **P8.26 — A lost JMAP submission response can send the same email twice.** `backend/crates/provider-jmap/src/adapter.rs:711`: the provider accepts `EmailSubmission/set`, the HTTP response times out, the send engine enters `retry_wait`; on retry an existing Sent match yields NoEvidence, which still allows submission, and the adapter ignores the operation ID, so a provider that accepts repeated submissions of that Email ID delivers twice. Make the retry safe (idempotent submission or evidence check), with a test. Severity blocker. Kaynak: P8 faz review.
- [ ] **P8.27 — IMAP submission can delete the only sender-side copy.** `backend/crates/provider-imap/src/adapter.rs:1039`: an account with ClientAppends and a Drafts role but a Sent folder without special-use marker; SMTP accepts and keeps no Sent copy, the adapter skips the append (no mapped Sent) and expunges the draft on UIDPLUS, leaving neither draft nor Sent copy. Never expunge the draft without a confirmed Sent copy, with a test. Kaynak: P8 faz review.
- [ ] **P8.28 — Consecutive IMAP flag actions reconcile the wrong final state.** `backend/crates/provider-imap/src/adapter.rs:867`: Mark read then Mark unread before the next delta; the first writes Seen without updating the cache, the second sees the cached unread value and returns already-satisfied without writing, so the provider stays read (same for flag/unflag). Update the cache on write, with a test. Kaynak: P8 faz review.
- [ ] **P8.29 — New provider folders stay missing during normal sync.** `backend/bin/worker/src/account.rs:342`: a folder created in another client after the account is claimed is not in the map; the worker refreshes the folder map only after a cursor refusal or a new claim, so IMAP never enumerates the new folder and JMAP drops the unmapped location. Refresh the folder map on delta and periodic snapshots, with a test. Kaynak: P8 faz review.
- [ ] **P8.30 — IMAP search silently drops matches and reports complete coverage.** `backend/crates/provider-imap/src/adapter.rs:822`: a term with 200 Inbox matches and one Archive match, Archive selected; the service sends an unscoped 200-hit query, the adapter fills it from Inbox with no next page, the service filters Inbox out and returns empty with complete=true. Scope the provider query to the filter or report incomplete, with a test. Kaynak: P8 faz review.
- [ ] **P8.31 — Completing a backfill drops its final progress counters.** `backend/bin/worker/src/account.rs:562`: a single-message backfill finishing in one cycle increments the in-memory fetched count but job completion updates only status and lease fields, so GET reports done with fetched=0. Persist the counters on completion, with a test. Kaynak: P8 faz review.
- [ ] **P8.32 — Provider search skips newly synced IMAP folders.** `backend/bin/worker/src/routing.rs:113`: after the API adapter is warm, a newly synced IMAP folder with a match is missing from the old folder map until the five-minute cache expires, yet the search reports complete. Invalidate or refresh the map when folders change, with a test. Kaynak: P8 faz review.
- [ ] **P8.33 — Bilinen sorun: the shipped app still leaves offline sends queued.** `apps/client/src/sync/runtime.ts:198`: the reconnect listener is attached only by `MailRuntime.start()`, which only tests and harnesses construct; the app entry point passes `session={null}` to AppShell, so a local `pending_send` draft makes no draft-create or send request after connectivity returns. Wire the runtime into the shipped app, with a test. Open after 1 fix round (major). Kaynak: P8 faz review.
- [ ] **P8.34 — Bilinen sorun: Gmail provider search drops matches for synced messages.** `backend/bin/worker/src/routing.rs:193`: a synced Gmail message whose stored provider key includes X-GM-MSGID; the API adapter loads only the folder map, its IMAP search takes X-GM-MSGID from the sync cache it never populates, the returned key lacks the Gmail suffix and the service's exact key lookup drops the match. Populate the suffix or resolve keys in the adapter, with a test. Open after 1 fix round (major). Kaynak: P8 faz review.

### Kabul kriterleri
- Blueprint P2 exit gate: live suites green for all launch presets (unusable presets removed by ADR); chaos suite green.

### Doğrulama
```bash
cargo test -p provider-jmap -p connection-manager -p provider-sync
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`backend/crates/{provider-*,connection-manager}`, `tests/chaos/`.

### Riskler
App-password/SMTP AUTH limits [RISK-ACCEPTED].

### Handoff
P9 consumes new-message events.

## P9 — Smart mail: decision engine

- **ID:** P9
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P8, P2
- **Amaç:** One calibrated open-weights model classifies every message, with no LLM and no rules.
- **Blueprint:** P3 Smart mail · docs: [decision engine](docs/architecture/decision-engine.md), [ADR-0008](docs/adr/0008-decision-model.md)

### Alt işler
- [x] **P9.01 — Preprocessing, state, sender context.** Deterministic clean text, truncation, trusted header facts, decayed `sender_context`; golden tests; p95 < 5 ms. Kritik yol.
- [x] **P9.02 — Model artifact.** Checksum-pinned ADR-0008 weights + card, license, datasheet in `models/registry`; image; load fails on mismatch. Kritik yol.
- [x] **P9.03 — Serving and task registry.** Warm pool, one batched pass for taxonomy v1 + bounded custom labels; p95 latency bench recorded. Kritik yol.
- [x] **P9.04 — Calibration and commit.** Scores → important/not_important/needs_review/pending, bounded per-user shift; commit only on matching revision + model. Kritik yol.
- [x] **P9.05 — Availability and overload (E06).** Model down → visible `pending`; overload → visible delay, new mail first; flood test hides nothing. Kritik yol.
- [x] **P9.06 — No-LLM, no-rule test (I-05, E11).** Egress spy + arch test in K2; a deliberate LLM call and rule branch both fail. Kritik yol.
- [x] **P9.07 — Model regression gate.** §10.6 metrics per language on the locked hold-out on model/preprocessing change; fast subset in K2. Kritik yol.
- [ ] ⏸M15 **P9.08 — Fine-tune if G-06 requires.** Reproducible `models/training` run on licensed/synthetic data per §10.6; hold-out untouched. Kritik yol.
- [x] **P9.09 — Rollout and cost.** Versioned models, shadow/canary on aggregates, instant rollback, no forced reprocessing; capacity record schema, `measure_capacity` and record gate for throughput/RSS/cost per 1M (real records: P9.10). Kritik yol.
- [ ] ⏸M12,M15 **P9.10 — Capacity and per-language quality record.** For the selected model: `towhom.capacity/1` records (throughput, RSS, cold start, cost per 1M from an owner-given price) per runtime class on the reference server, and hold-out/shadow quality + latency per language (EN, TR) with sample sizes. Kritik yol.
- [x] **P9.11 — Gate enforces the baseline.** `regression.rs:653` `gate()` ignores `previous_model_version`: a wrong, empty or null baseline passes; require the replaced model's valid record. Kaynak: P9 faz review.
- [x] **P9.12 — Per-user priority survives a shared classification.** `commit.rs:161`: B's `pending` is discarded once A is `classified` at that revision and B overwrites A's confidence; two-user test. Kaynak: P9 faz review.
- [x] **P9.13 — Language bucket uses the primary tag.** `rollout.rs:380` sends `tr-TR`/`en-US` to `other`; bucket by primary subtag. Kaynak: P9 faz review.
- [x] **P9.14 — Preprocess p95 test is load-proof.** `tests/preprocess.rs:278` wall-clock p95 < 5 ms in debug fails K2 under load; use release or relax. Kaynak: P9 faz review.
- [ ] **P9.15 — Close the red K2 docs gate (TODO.md over 60 KB).** `TODO.md:191`: TODO.md is 68 KB > 60 KB, so `docs:check` exits 5 and P9 K2 stays red; rotating only RUNLOG.md (19d2d75) did not help. Vehicle is P4.20 (`doc_budget.py --archive-phases` on closed phases); if the red gate is deliberately accepted until then, record that in an ADR or RUNLOG. Also seen once in P9 smoke attempt 1: `e2e/explorer.spec.ts:9` failed (58 passed), full rerun result not recorded; recheck at the next K2. Kaynak: P9 faz review (P9-K2, P9-R1-1, major).

### Kabul kriterleri
- E06 and E11 green in K2; latency and quality recorded per language with sample sizes.

### Doğrulama
```bash
cargo test -p decision-engine
npm run verify:batch
```

### Artifact'ler
`backend/crates/decision-engine`, `models/*`.

### Riskler
Turkish/importance quality.

### Handoff
P10 builds on classification events.

## P10 — Smart mail: boxes, Screener, push

- **ID:** P10
- **Durum:** NOT_STARTED
- **Bağımlılık:** P9, P6
- **Amaç:** Smart views work end to end without ever mutating the provider.
- **Blueprint:** P3 Smart mail · docs: [smart boxes](docs/product/smart-boxes.md), [ADR-0019](docs/adr/0019-virtual-boxes-never-mutate-provider.md)

### Alt işler
- [ ] **P10.01 — Importance, overrides, virtual boxes.** Reason codes, §10.5 override API (newest wins, survives upgrades), §4.1 box groups with consistent counts.
- [ ] **P10.02 — Provider-immutability test (I-07, E09).** Mutation spy over classification, overrides, Screener, snooze in K2; deliberate flag write fails.
- [ ] **P10.03 — Custom box contract.** `contracts/box-schema`: typed allowlisted filter AST, limits, no SQL/regex/code, tenant isolation, `view_only`; fuzz tests. Kritik yol.
- [ ] **P10.04 — Custom box scoring and API.** Label as model task, versioned score cache, low-priority rescoring with partial coverage, `/v1/smart-boxes`, clarification step.
- [ ] **P10.05 — Smart boxes UI (UX-07, E10).** Create from natural language, preview on existing mail, explanation, correction, drag reorder; e2e.
- [ ] **P10.06 — Screener (UX-10).** Default off; first-time senders wait for allow/deny stored as override; nothing deleted or moved; e2e.
- [ ] **P10.07 — Action views and safety net (UX-08).** Action Required / Awaiting Reply (date filter, one-action correction, uncertain shown); "possibly missed" list.
- [ ] **P10.08 — Push delivery (E07).** Web Push/APNs/FCM with opaque ID + type, opt-in previews, encrypted tokens, delta reconcile; mock gateways; devices-off test. Kritik yol.
- [ ] **P10.09 — EN+TR quality review.** Evaluator + latency run vs [TARGET] thresholds per language; report in `docs/benchmarks/` (E12 classification).
- [ ] **P10.10 — Classification to client.** Decision + reason codes in sync → `applyClassifications` (P11.01).

### Kabul kriterleri
- Blueprint P3 exit gate: EN + TR quality/latency review recorded; E09 green (boxes never mutate the provider).
- E06, E07, E10 green.

### Doğrulama
```bash
pnpm exec playwright test apps/client/e2e/boxes.spec.ts
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`contracts/box-schema/`, `apps/client/src/features/*`.

### Riskler
Important false negatives.

### Handoff
P11 surfaces Important and boxes.

## P11 — Product UX: inbox, reader, search

- **ID:** P11
- **Durum:** NOT_STARTED
- **Bağımlılık:** P6, P8
- **Amaç:** Reading and finding mail works on every surface within the performance budget.
- **Blueprint:** P4 Product UX · docs: [ux](docs/product/ux.md), [ADR-0003](docs/adr/0003-html-reader-sandbox.md)

### Alt işler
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
- [ ] **P11.14 — Open budget in a browser production build.** P11.11 baseline: `openHtml` median 113–117 ms in the three browsers (over 100), 67 ms in Electron; the browsers bench the Vite dev server (React development build). Bench a production build in the browsers and bring the open within budget; detail in `docs/benchmarks/client-perf.md`. Kaynak: P11.11.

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

## P12 — Product UX: compose, settings, onboarding

- **ID:** P12
- **Durum:** NOT_STARTED
- **Bağımlılık:** P11, P10
- **Amaç:** Writing, settings, accessibility and onboarding complete the six-surface journeys.
- **Blueprint:** P4 Product UX · docs: [ux](docs/product/ux.md), [ADR-0004](docs/adr/0004-composer-library.md)

### Alt işler
- [ ] **P12.01 — Composer (UX-04).** ADR-0004 editor: To/CC/BCC, reply/all/forward, rich + plain, signature + alias, attachments, provider draft autosave, offline pending send.
- [ ] **P12.02 — Compose safety and Undo Send.** Sanitized paste, CID images, size limits, Reply-All preview, external-domain + BCC guards, 5–30 s undo delay; typing ≤30 ms.
- [ ] **P12.03 — Palette, shortcuts, gestures (UX-06).** Command palette, remappable Cmd/Ctrl shortcuts with collision check, gestures with non-gesture alternatives.
- [ ] **P12.04 — Snooze, scheduled, follow-up (UX-09).** Virtual `snoozed_until` + push, capability-aware scheduled view with cancel, follow-up states, working hours.
- [ ] **P12.05 — Settings (UX-12).** Every UX-12 section incl. server address, notification preview opt-in, AI/BYOK, agent access, export/delete.
- [ ] **P12.06 — Onboarding (§3.2).** Steps 1–6; guided Gmail app password, Microsoft sign-in, Other IMAP/JMAP with autodiscovery, plain-language credential note; e2e.
- [ ] **P12.07 — Device security.** Session/device list + revoke, optional app lock, "public computer" mode with no persistent cache; tests.
- [ ] **P12.08 — Accessibility and Turkish.** ARIA, focus order, RTL, high contrast, reduced motion/transparency, type scaling; axe in Playwright; complete TR strings (E12 UI).
- [ ] **P12.09 — Six-surface journeys (E01).** Three engines + Electron in `verify:smoke`, Android via optional `verify:smoke mobile`, rest MV-03; publish capability matrix.

### Kabul kriterleri
- Blueprint P4 exit gate: six-surface journeys (machine part green, devices in MV-03) and capability matrix.
- UX-04/06/09/12 met; axe has no serious violation.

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

## P13 — AI: context, gateway, features, injection defense

- **ID:** P13
- **Durum:** NOT_STARTED
- **Bağımlılık:** P11
- **Amaç:** MVP AI returns drafts or read-only answers and resists prompt injection.
- **Blueprint:** P5 AI + agents · docs: [AI gateway](docs/architecture/ai-gateway.md), [threat model](docs/security/threat-model.md)

### Alt işler
- [ ] **P13.01 — Context builder.** §11.3 representations, spans, reported omissions, token estimate; `POST /v1/context`; ≥50 % reduction bench [TARGET]. Kritik yol.
- [ ] **P13.02 — Gateway interface and registry.** §11.1 interface, dynamic model registry + `GET /v1/models`, deterministic mock provider. Kritik yol.
- [ ] **P13.03 — Router and AI policy.** §11.1 auto router, no silent provider switch, org AI policy; prove mail works with AI off. Kritik yol.
- [ ] **P13.04 — BYOK (E13).** Vault key with consent, never logged/echoed, revoke, SSRF-checked custom URLs, no credit use; tests. Kritik yol.
- [ ] **P13.05 — Request lifecycle.** `POST /v1/ai/requests` per §11.4: checks → context → reserve → invoke → schema → settle; leak scan extended. Kritik yol.
- [ ] **P13.06 — AI features and panel (UX-14).** Summary, reply draft, rewrite, translate with sources; model choice, credit indicator, preview, separately authorized apply.
- [ ] **P13.07 — AI search.** Lexical candidates + provider search + transient rerank, `searched_scope` + `coverage`; test: no persistent embeddings or vector index.
- [ ] **P13.08 — Injection defense and red-team gate.** §11.5 controls; `tests/injection-suite` (zero-click exfiltration) in K2, proven by weakening a guard. Kritik yol.
- [ ] **P13.09 — AI eval suite.** §17.1 AI evaluation class on deterministic mocks; opt-in real-provider runs.
- [ ] ⏸M13 **P13.10 — Managed AI vendors.** Adapters for approved vendors with no-training terms verified per model/region; opt-in live eval recorded. Kritik yol.

### Kabul kriterleri
- Blueprint P5 exit gate (AI part): AI eval + injection suite green; nothing auto-sent (I-08); nothing persisted (I-06).

### Doğrulama
```bash
cargo test -p ai-gateway
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`backend/crates/ai-gateway`, `tests/injection-suite/`.

### Riskler
Injection via mail content.

### Handoff
P14 reuses the context builder.

## P14 — Agents: REST, MCP, webhooks, approvals

- **ID:** P14
- **Durum:** NOT_STARTED
- **Bağımlılık:** P13, P10
- **Amaç:** Agents reach mail only through ToWhom's own REST/MCP/webhooks, scoped and approved.
- **Blueprint:** P5 AI + agents · docs: [REST](docs/api/rest.md), [MCP](docs/api/mcp.md)

### Alt işler
- [ ] **P14.01 — REST surface.** Remaining §13.2 groups (tenancy, grants, policies, mail, events, audit) in OpenAPI + clients; contract tests. Kritik yol.
- [ ] **P14.02 — Scopes, grants, limits.** Audience-bound tokens, scopes, `/v1/agent-grants` (instant revoke), per-principal limits + 429; ungranted accounts hidden. Kritik yol.
- [ ] **P14.03 — Approval queue (UX-16).** Approval bound to draft hash, account, recipients, action, expiry (§12.2); first-party decide; exact-preview UI. Kritik yol.
- [ ] **P14.04 — MCP server and tools.** Streamable HTTP + OAuth (audience, no passthrough, per-call authz), consent, read-only profile, stdio bridge; §13.3 tools. Kritik yol.
- [ ] **P14.05 — Webhooks.** Challenge, HMAC-SHA256, secret rotation, SSRF guard, retries, dead letter, log, replay, scope re-check; §13.4 event schemas. Kritik yol.
- [ ] **P14.06 — Developer settings (UX-15).** Tokens and scopes, MCP instructions, webhook secret rotation, delivery log, revoke; e2e.
- [ ] ⛓P14.03 **P14.07 — Draft-only test (I-08, E15).** No MVP send without a human; agent send needs high-risk scope + approval; injected mail can't change recipients; bypass fails. Kritik yol.
- [ ] **P14.08 — One-gateway test (I-11, E16).** UI/REST/MCP share service layer, authz, quotas; all plans within limits; replay works; a bypassing handler fails. Kritik yol.
- [ ] **P14.09 — Tenancy acceptance (E17).** Personal org = team path; §9.3 grant scopes enforced; audit recorded; cross-tenant negatives for every endpoint/tool. Kritik yol.
- [ ] **P14.10 — Automation policies (draft-only).** `/v1/automations` + policy schema, dry run, version/expiry/kill switch, send modes → 422; §12.3 guardrails. Kritik yol.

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

## P15 — Commerce: entitlements, credits, billing

- **ID:** P15
- **Durum:** NOT_STARTED
- **Bağımlılık:** P5, P13
- **Amaç:** Server-side entitlements and an append-only ledger enforce plans without deleting mail.
- **Blueprint:** P6 Hosting + commerce · docs: [commercial model](docs/product/commercial-model.md), [ADR-0012](docs/adr/0012-billing-credits-entitlements.md)

### Alt işler
- [ ] **P15.01 — Entitlements.** `GET /v1/entitlements` from config-driven §2.1 matrix; client claims never grant; classifier identical on every plan. Kritik yol.
- [ ] **P15.02 — Credit ledger.** Append-only integer units, reserve → settle/release, `GET /v1/credits`, hard caps; concurrent-reservation tests; BYOK never debits. Kritik yol.
- [ ] **P15.03 — Subscriptions and billing webhooks.** §2.2 state machine from verified, deduplicated events + reconciliation; fake vendor. Kritik yol.
- [ ] ⏸M10 **P15.04 — Payment vendor.** Web/desktop checkout adapter on the chosen vendor's sandbox; reconciliation test. Kritik yol.
- [ ] ⏸M07,M08,M10 **P15.05 — Store purchases.** StoreKit + Play Billing server-side receipt validation, restore, per-region rules; device checks in MV-05. Kritik yol.
- [ ] **P15.06 — Limits, trial, plan UI (E14, E18).** §2.2 over-limit grace without data loss, 7-day AI trial, top-ups, plan/credit UI; tests on fakes. Kritik yol.
- [ ] **P15.07 — Self-host entitlements and abuse controls.** All-unlocked local provider never calls official billing; §14.1 free-tier abuse controls. Kritik yol.

### Kabul kriterleri
- Credit integrity (blueprint P5 exit gate): no double charge, no stuck reservation; billing sandbox part of the P6 exit gate green on fakes.

### Doğrulama
```bash
cargo test -p billing
npm run verify:batch
```

### Artifact'ler
`backend/crates/billing`.

### Riskler
Billing races.

### Handoff
P17 runs E13/E14/E18 fully.

## P16 — Self-hosting + distribution

- **ID:** P16
- **Durum:** NOT_STARTED
- **Bağımlılık:** P12, P14
- **Amaç:** A fresh self-hosted stack works with the official apps; every surface packages reproducibly.
- **Blueprint:** P6 Hosting + commerce · docs: [deployment](docs/self-hosting/deployment.md), [distribution](docs/self-hosting/distribution.md)

### Alt işler
- [ ] **P16.01 — Images and production compose.** Non-root pinned images (api serves web client) + §15.2 production compose; boot test.
- [ ] **P16.02 — Backup and restore CLI.** Encrypted metadata/secrets/billing backup; restore re-applies tombstones and revocations; tested drill script.
- [ ] **P16.03 — Custom server address (E03, I-12).** CORS allowlist, compat window (current + previous minor), egress spy; a deliberate official call fails.
- [ ] ⛓P16.01 **P16.04 — Fresh self-host e2e.** Clean compose up → official web client + Electron sign in, connect Stalwart, read, send; in `verify:smoke`.
- [ ] **P16.05 — Push degraded mode.** Capability flag + documented degraded notifications per surface (option C); Web Push with the instance's own VAPID keys.
- [ ] ⏸M17 **P16.06 — Push relay.** Chosen relay option per ADR-0013 (A: consent, opaque wake-ups, scoped installation token, rate limits); tests.
- [ ] **P16.07 — Web and desktop packaging.** §15.4 web and Electron targets (macOS arch decision, Flatpak evaluated); signed auto-update + rollback.
- [ ] **P16.08 — Release metadata.** Hashes, SBOM, source tag, changelog, migration notes, provenance signing; minimum OS/browser pins; own-build guide.
- [ ] **P16.09 — Store-ready apps.** In-app account deletion, privacy declarations, AAB/APK and iOS archive via P3.03 scripts; device checks in MV-03.

### Kabul kriterleri
- Blueprint P6 exit gate: fresh self-host works with official apps in `verify:smoke`; E03 green.

### Doğrulama
```bash
docker compose -f infra/compose/compose.yaml config -q
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`infra/{compose,images,deployment}`, release scripts.

### Riskler
Mobile push parity before relay A.

### Handoff
P17 hardens the packaged builds.

## P17 — Hardening + beta

- **ID:** P17
- **Durum:** NOT_STARTED
- **Bağımlılık:** P15, P16
- **Amaç:** Evidence brings E01–E20 to pass or approved exception.
- **Blueprint:** P7 Hardening + beta · docs: [testing](docs/quality/testing.md), [observability](docs/operations/observability.md)

### Alt işler
- [ ] **P17.01 — Load, capacity, chaos.** `tests/load` + `tests/chaos`: connections, inference, §16.1 backend budgets, restarts, outages; measurements replace §16.2 examples.
- [ ] **P17.02 — Performance budget (E19).** All §16.1 metrics with recorded setup; mobile gates in MV-07; regressions block release.
- [ ] **P17.03 — Privacy lifecycle (E08).** Export, `DELETE /v1/me`, deletion jobs, consent records, §9.2 retention, disconnect cascade; full leak scan incl. backups.
- [ ] **P17.04 — Restore-with-purge drill.** Backup → delete user → restore → purge re-applied; RPO/RTO 1 h / 4 h [PROPOSED] measured.
- [ ] **P17.05 — Security suite.** §17.1 security class in `tests/security` (SAST, scans, scopes, SSRF, replay, vault, leaks); signatures verified.
- [ ] **P17.06 — Observability, telemetry, environments (I-15).** §18.3 redacted OTel metrics, alerts, cost kill switches, runbooks; opt-in §1.6 telemetry allowlist (violation fails); env isolation, canaries.
- [ ] **P17.07 — Accessibility audit.** Full axe, keyboard-only and screen-reader scripts; fixes; VoiceOver/TalkBack/NVDA in MV-04.
- [ ] ⏸M18 **P17.08 — Penetration test.** Scope document, external test, fixes and retest; no open critical vulnerability.
- [ ] ⏸M22 **P17.09 — Staged beta.** Cohort rollout, crash-free and override-burden metrics, findings triaged into TODO.
- [ ] **P17.10 — E01–E20 run.** `docs/quality/acceptance-matrix.md` with pass/fail/approved exception; free-tier cost go/no-go data pack.

### Kabul kriterleri
- Blueprint P7 exit gate: E01–E20 passed or explicitly approved; no critical vulnerability; restore-with-purge drill done.

### Doğrulama
```bash
npm run verify:task -- tests/security
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`tests/{load,chaos,security}`, `infra/observability/`.

### Riskler
Credential store is the top target.

### Handoff
P18 when yayın blokajları are clear.

## P18 — GA

- **ID:** P18
- **Durum:** NOT_STARTED
- **Bağımlılık:** P17
- **Amaç:** Signed six-surface releases roll out staged and reversibly.
- **Blueprint:** P8 GA · docs: [distribution](docs/self-hosting/distribution.md), [observability](docs/operations/observability.md)

### Alt işler
- [ ] ⏸M03,M12 **P18.01 — Production deploy.** EU region, KMS/secret store, deploy job on `towhom-deploy`, migrations, rollback drill.
- [ ] ⏸M03,M21 **P18.02 — Status, docs, support.** Aggregate status page, user/self-host/API/MCP docs, disclosure policy before production, owner-approved support model; no unverified SLA.
- [ ] ⏸M07,M08,M09,M19 **P18.03 — Signed releases and store submissions (E20).** Six surfaces from one client build; disclosures, signing, notarization, approvals recorded.
- [ ] ⏸M14 **P18.04 — Legal texts.** Privacy policy and terms in app, web and store listings with consent versions.
- [ ] ⏸M11,M16 **P18.05 — GA gate.** Staged rollout per surface, monitoring live, rollback ready, all yayın blokajları clear incl. INV-LICENSE.

### Kabul kriterleri
- Blueprint P8 exit gate: store approvals, production monitoring, rollback ready.

### Doğrulama
```bash
npm run invariants:check
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
Release tags, listings, status page, runbooks.

### Riskler
Six-surface release load.

### Handoff
Post-MVP only after M20.

## P19 — Post-MVP

- **ID:** P19
- **Durum:** NOT_STARTED
- **Bağımlılık:** P18
- **Amaç:** Post-MVP items get their own plans and gates once the owner decides to go.
- **Blueprint:** Post-MVP · docs: [vision](docs/product/vision-and-scope.md), [automation](docs/architecture/automation.md)

### Alt işler
- [ ] ⏸M20 **P19.01 — Daily brief.** Morning/evening digest with links; nothing sent or changed.
- [ ] ⏸M20 **P19.02 — Calendar awareness and extraction.** §11.2 calendar features and structured extraction with user confirmation.
- [ ] ⏸M20 **P19.03 — Policy-bound auto-send.** §12.2 policy and order: fixed template, allowlisted recipients, approval tokens, kill switch.
- [ ] ⏸M20 **P19.04 — Team UI, admin console, SSO/SCIM.** Shared inbox, assignment, comments, roles/policy/audit UI; OIDC/SAML SSO + SCIM on `idp_configs`.
- [ ] ⏸M20 **P19.05 — Workspace onboarding.** Organization-owned Internal OAuth client; domain-wide-delegation spike before promising it.
- [ ] ⏸M20 **P19.06 — Team plan.** Per-seat price, pooled credits, organization limits.
- [ ] ⏸M20 **P19.07 — Verified Google OAuth track.** Only on owner opt-in: verification, CASA, policy gates.

### Kabul kriterleri
- Each item has its own plan and gates before work starts.

### Doğrulama
```bash
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
Per-item plans.

### Riskler
Scope creep into MVP.

### Handoff
—

<a id="manuel-isler"></a>
## Manuel işler — sistem dışı

| # | İş | Neden gerekli | Bloke ettiği | Durum |
|---|---|---|---|---|
| M01 | Self-hosted runner, labels `self-hosted, linux, towhom-ci` (location decided: this development machine) | K3 CI (ADR-0018) | P0.07 | OPEN |
| M02 | GitHub `mahirozdin/towhom` (public, AGPL-3.0; created 2026-12-03 with topics, private vulnerability reporting on, fork-PR approval for all external contributors). Owner-only remainder: Actions budget $0 + stop at limit, CodeQL default setup / Copilot review off, branch protection | Public repo (ADR-0017) | P0.08 | OPEN |
| M03 | Domain and trademark for "ToWhom" (D-03) | Web origin, redirects, security contact | P18.01, P18.02 | OPEN |
| M04 | Contributor agreement decision under AGPL-3.0-only (CLA / DCO / none) and wording (G-10 remainder) | External contributions | P3.07 | OPEN |
| M05 | Microsoft Entra multi-tenant app registration; publisher verification decision (G-08) | Microsoft presets | P2.04, P3.01, P8.12 | OPEN |
| M06 | Sandbox mail accounts: Gmail (app password), Workspace, Outlook.com, Microsoft 365, iCloud, Yahoo, Fastmail | Live contract tests (G-05, E02) | P2.04, P8.12 | OPEN |
| M07 | Apple Developer account, bundle IDs, APNs key, notarization credentials | iOS/macOS signing, APNs, StoreKit | P2.10, P3.04, P15.05, P18.03 | OPEN |
| M08 | Google Play Console + FCM project | Android signing, FCM, Play Billing | P2.10, P3.04, P15.05, P18.03 | OPEN |
| M09 | Windows code-signing certificate | Signed installer | P3.04, P18.03 | OPEN |
| M10 | Payment vendor, exact prices, store price tiers | Checkout, store billing | P15.04, P15.05 | OPEN |
| M11 | Confirm plan entitlements (§2.1 [PROPOSED]) | Config defaults until then | P18.05 | OPEN |
| M12 | Official cloud hosting (EU region), KMS/secret store, deploy runner `towhom-deploy` | Production, capacity record | P9.10, P18.01 | OPEN |
| M13 | Managed-AI vendor accounts, no-training terms, credit amounts | Managed AI | P13.10 | OPEN |
| M14 | Privacy policy and terms texts (owner, D-12) | Stores, GA | P18.04 | OPEN |
| M15 | Licensed/consented training + evaluation data and annotators | G-06, fine-tune, quality record | P2.08, P9.08, P9.10 | OPEN |
| M16 | Approve launch language list (G-06) | E12 release gate | P18.05 | OPEN |
| M17 | Self-hosted push relay decision A/B/C (G-07) | Relay build | P16.06 | OPEN |
| M18 | Penetration test before GA | Release blocker | P17.08 | OPEN |
| M19 | Approve store submissions | Owner-only publishing | P18.03 | OPEN |
| M20 | Post-MVP go decision | Gates all of P19 | P19.01–P19.07 | OPEN |
| M21 | Support model and SLA ([TBD]) | GA support | P18.02 | OPEN |
| M22 | Recruit staged-beta cohort | Real users | P17.09 | OPEN |

## Manuel doğrulama kuyruğu

| # | İş | Adımlar (kısa) | Platform | Durum |
|---|---|---|---|---|
| MV-01 | P1.03 | G-01/G-02 kit on a physical older iPhone via the Mac mini: start-up (+ Instruments App Launch), scroll, OPFS, G-02 store + encrypted store (`G02_STORE`, P1.05), G-03 reader in Safari (`g03-engines.mjs --serve`, P1.06), G-04 composer in Safari + on-screen IME (`g04-engines.mjs --serve`, P1.07) — checklist in docs/benchmarks/g01-apple-run-kit.md (macOS + simulator done in P1.03) | iOS | OPEN |
| MV-02 | P3.02 | Gmail app-password flow with a real person (`npm --prefix spikes/G-08 run serve`, EN + TR); script, observation sheet and results table in docs/benchmarks/g08-gmail-app-password.md; note friction | Web | OPEN |
| MV-03 | P12.09 | Six-surface journeys on real iPhone, Android, macOS, Windows, Linux | all | OPEN |
| MV-04 | P17.07 | VoiceOver, TalkBack, NVDA pass on key journeys | iOS, Android, Windows | OPEN |
| MV-05 | P15.05 | StoreKit / Play Billing sandbox purchase, restore, refund | iOS, Android | OPEN |
| MV-06 | P10.08 | Real-device push: opaque lock screen, preview opt-in, delta on open | iOS, Android | OPEN |
| MV-07 | P17.02 | Mobile scroll/start budgets on mid-range Android, older iPhone | iOS, Android | OPEN |

## Faz üstü yayın blokajları

- Any I-01…I-18 invariant gate red.
- E01–E20 not passed and not explicitly approved as exceptions.
- An open critical vulnerability, or no penetration test.
- English or Turkish quality targets not met (E12).
- Contributor agreement decision not final (G-10 remainder).
- Any open row in the Manuel doğrulama kuyruğu.
- Restore-with-purge drill not done.
- `INV-LICENSE` red (license file, SPDX headers, stale license wording).

## Run Log

Log in `RUNLOG.md` (append-only). Archive: `docs/run-log/`. Closed phases: `docs/todo/archive.md`.
