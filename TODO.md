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
| P10 | IN_PROGRESS | Smart mail: boxes, push | P10.07, P10.09 (⏸M15), P10.11–P10.17 (P10.09, P10.12–P10.14 bilinen sorun) |
| P11 | IN_PROGRESS | Product UX: inbox, reader, search | P11.15–P11.18 |
| P12 | NOT_STARTED | Product UX: compose, settings | P12.01 |
| P13 | IN_PROGRESS | AI | P13.10 (⏸M13), P13.11–P13.13 |
| P14 | NOT_STARTED | Agents | P14.01 |
| P15 | IN_PROGRESS | Commerce | P15.04 (⏸M10), P15.05 (⏸M07), P15.08 |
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
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P0.01 — Freeze the blueprint.**
- [x] **P0.02 — Living docs tree and traceability matrix.**
- [x] **P0.03 — ADR library and ARCHITECTURE.md.**
- [x] **P0.04 — Root contract and path rules.**
- [x] **P0.05 — Gates and entry points.**
- [x] **P0.06 — TODO.md and first full verification.**
- [ ] ⏸M01 **P0.07 — First CI run on the self-hosted runner.** Dispatch `ci.yml` manually once the runner exists; record PASS/FAIL or NOT RUN + reason (I-18).
- [ ] ⏸M02 **P0.08 — Publish the repository.** Push to `github.com/mahirozdin/towhom` (ADR-0017); verify M02 settings via `gh api`, record result.
- [x] **P0.09 — Apply AGPL-3.0 license decision.**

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
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P2.01 — Spike toolchain and Stalwart.**
- [x] **P2.02 — G-05 crate audit and IMAP/SMTP spike.**
- [x] **P2.03 — G-05 JMAP spike and connection scale.**
- [ ] ⏸M05,M06 **P2.04 — G-05 live preset probes.** Read-only probes of every G-05 preset (Gmail app password, XOAUTH2, iCloud, Yahoo, Fastmail); verdicts in ADR-0009.
- [x] **P2.05 — G-06 corpus and evaluator.**
- [x] **P2.06 — G-06 license audit and bake-off.**
- [x] **P2.07 — G-06 serving runtime.**
- [ ] ⏸M15 **P2.08 — G-06 licensed evaluation.** Two-annotator EN/TR set + adjudication, re-run bake-off, fine-tune dry run; final verdict + language proposal in ADR-0008.
- [x] **P2.09 — G-07 Web Push and relay design.**
- [ ] ⏸M07,M08 **P2.10 — G-07 APNs and FCM.** Opaque wake-ups from the spike backend to Android (FCM) and iPhone (APNs); delivery recorded in ADR-0013.
- [x] **P2.11 — G-06 serving bench: record ONNX export metadata on cached re-runs.**
- [x] **P2.12 — G-07 spike: strict loopback check for plaintext HTTP push endpoints.**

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
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [ ] ⏸M05 **P3.01 — G-08 Microsoft sign-in live.** Entra app with the §7.3 delegated permissions, system browser + PKCE; work/school consent behaviour in ADR-0009.
- [x] **P3.02 — G-08 Gmail app-password flow.**
- [x] **P3.03 — G-09 store review and signing dry run.**
- [ ] ⏸M07,M08,M09 **P3.04 — G-09 signed builds.** Notarized macOS + iOS archive on the Mac mini, signed AAB, signed Windows installer; G-09 verdict in ADR-0001.
- [x] **P3.05 — G-10 dependency audit tool.**
- [x] **P3.06 — G-10 contributor agreement options.**
- [ ] ⏸M04 **P3.07 — G-10 apply contributor agreement.** `CLA.md` or DCO check, CONTRIBUTING update, G-10 verdict in ADR-0014.
- [x] **P3.08 — Feasibility exit.**
- [x] **P3.09 — Preflight per-platform loggingBehavior.**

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
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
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
- [ ] ⏸M05,M06 **P8.12 — Live contract suites (E02).** Opt-in runs for every §7.2 launch preset; no unsolicited mail; limits in ADR-0009. Kritik yol.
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
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P9.01 — Preprocessing, state, sender context.**
- [x] **P9.02 — Model artifact.**
- [x] **P9.03 — Serving and task registry.**
- [x] **P9.04 — Calibration and commit.**
- [x] **P9.05 — Availability and overload (E06).**
- [x] **P9.06 — No-LLM, no-rule test (I-05, E11).**
- [x] **P9.07 — Model regression gate.**
- [ ] ⏸M15 **P9.08 — Fine-tune if G-06 requires.** Reproducible `models/training` run on licensed/synthetic data per §10.6; hold-out untouched. Kritik yol.
- [x] **P9.09 — Rollout and cost.**
- [ ] ⏸M12,M15 **P9.10 — Capacity and per-language quality record.** For the selected model: `towhom.capacity/1` records (throughput, RSS, cold start, cost per 1M from an owner-given price) per runtime class on the reference server, and hold-out/shadow quality + latency per language (EN, TR) with sample sizes. Kritik yol.
- [x] **P9.11 — Gate enforces the baseline.**
- [x] **P9.12 — Per-user priority survives a shared classification.**
- [x] **P9.13 — Language bucket uses the primary tag.**
- [x] **P9.14 — Preprocess p95 test is load-proof.**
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
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P10.01 — Importance, overrides, virtual boxes.**
- [x] **P10.02 — Provider-immutability test (I-07, E09).**
- [x] **P10.03 — Custom box contract.**
- [ ] **P10.04 — Custom box scoring and API.** (partial until P10.12; P10-R1-5) Label as model task, versioned score cache, low-priority rescoring with partial coverage, `/v1/smart-boxes`, clarification step.
- [x] **P10.05 — Smart boxes UI (UX-07, E10).**
- [x] **P10.06 — Screener (UX-10).**
- [ ] **P10.07 — Action views and safety net (UX-08).** Action Required / Awaiting Reply (date filter, one-action correction, uncertain shown); "possibly missed" list.
- [x] **P10.08 — Push delivery (E07).**
- [ ] ⏸M15 **P10.09 — EN+TR quality review.** Evaluator + latency run vs [TARGET] thresholds per language; report in `docs/benchmarks/` (E12 classification). Bilinen sorun P10-R1-4: `TODO.md:478` no evaluator/latency report in `docs/benchmarks/`, so "EN + TR quality/latency review recorded" is unmet; task failed in the phase run.
- [x] **P10.10 — Classification to client.**
- [ ] **P10.11 — Box groups with consistent counts (§4.1).** Focus / Smart / Library / System groups with counts from one snapshot; Smart category boxes need the categories and the user's category corrections on the client (after P10.10) and a calibrated category cut-off in the calibration record (G-06), never a guessed threshold; after P10.10.
- [ ] **P10.12 — Worker runs classification and `box.rescore` jobs.** P10.04 built the service pass (`Service::rescore_smart_box`, bounded, partial coverage) and enqueues low-priority `box.rescore` jobs, but no worker claims them and no production `BoxScorer` exists (transient body fetch → state → model pool background lane → calibration), so coverage stays partial. Wire it with the classification worker: bounded passes re-queued at low priority until coverage is complete, new mail first; after each committed new-mail classification call `Service::dispatch_push` (P10.08); test the worker drains a box to full coverage. Kaynak: P10.04 review. Kritik yol. Bilinen sorun P10-R1-2: `backend/crates/service/src/smart_boxes.rs:417` no worker claims `box.rescore`, so production previews stay unscored/partial. Open after 1 fix round (major).
- [ ] **P10.13 — Push registration API, real Web Push sender, client wake-up.** P10.08 built delivery (`events::push`: opaque wake-up, previews by consent, encrypted subscriptions, mock gateways) and `Service::register_push` / `unregister_push` / `set_push_previews`, but no REST façade or client uses them. Add `PUT`/`DELETE /v1/devices/{device_id}/push` and the previews consent endpoint to `contracts/openapi.yaml` (generated clients, scope + cross-tenant negative tests), port the G-07 Web Push sender (VAPID + RFC 8291) as the `web_push` gateway and set `capabilities.push.web_push` from it, and in the client subscribe after permission in context, handle the service-worker push by a change-feed delta reconcile (dedupe by event ID) and show the preview only when the payload has one; pass the production `NotificationPreviewSource` to Settings (ADR-0020 slice); APNs/FCM gateways stay ⏸M07/M08. Kaynak: P10.08. Kritik yol. Bilinen sorun P10-R1-1: `TODO.md:482` no REST/Web Push/client wake-up, so a shipped client cannot complete the E07 push flow. Open after 1 fix round (major).
- [ ] **P10.14 — Bilinen sorun: Smart Boxes and Screener have no shipped entry point.** `apps/client/src/features/boxes/SmartBoxes.tsx:46`: SmartBoxes and Screener are not wired into the app shell or navigation, so users cannot reach them in the running client; wire both with a test. Open after 1 fix round (major, P10-R1-3). Kaynak: P10 faz review.
- [ ] **P10.15 — Clearing one sender override must not clear its opposite.** `backend/crates/decision-engine/src/overrides.rs:641`: with `screener_deny` set, `screener_allow` + `clear` deletes by family and removes the Deny; delete by kind (P10-R0-9). Kaynak: P10 faz review.
- [ ] **P10.16 — Concurrent first push registrations must recover from the insert race.** `backend/crates/events/src/push.rs:496`: the losing insert violates the pair constraint and aborts the PostgreSQL transaction, so the winning-row lookup fails; use a savepoint or ON CONFLICT (P10-R0-10). Kaynak: P10 faz review.
- [ ] **P10.17 — An exact threshold score must match a Smart Box.** `backend/crates/decision-engine/src/boxes.rs:113`: a score of 0.9000 stored as f32 widens to ~0.899999976 and fails `>= 0.9` (f64); compare on the stored precision (P10-R0-11). Kaynak: P10 faz review.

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
- [ ] **P11.15 — Keep retained correspondent names through the v8 re-key.** `store/localStore.ts:233`: the post-upgrade rebuild deletes and recreates correspondent rows from surviving envelopes, so a name kept only by the base (address-only message still linked) is lost and a contact search for it finds nothing. Kaynak: P11 faz review.
- [ ] **P11.16 — Bound the FTS candidate scan for date-filtered searches.** `store/localStore.ts:478`: the second scan drops the upper date bound and materializes every newer hit before the final query discards it; keep the bound so the pass does not scale with the whole hit set. Kaynak: P11 faz review.
- [ ] **P11.17 — Report incomplete coverage when the attachment flag is unknown.** `store/search.ts:204`: a message whose envelope has neither `hasAttachments` nor attachment metadata has `has_attachments` NULL, yet counts as indexed, so attachment search shows a complete empty result and skips the provider fallback. Kaynak: P11 faz review.
- [ ] **P11.18 — Run the UX-01/02/03 scenarios on all four surfaces.** `apps/client/playwright.surfaces.config.ts:11`: the inbox account-filter/explanation, provider-folder/pane-layout and full reader thread/Reply-To specs run only in Chromium; add them to the surfaces config (Firefox, WebKit, Electron). Kaynak: P11 faz review.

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
- [x] **P12.02 — Compose safety and Undo Send.** Sanitized paste, CID images, size limits, Reply-All preview, external-domain + BCC guards, 5–30 s undo delay; typing ≤30 ms.
- [x] **P12.03 — Palette, shortcuts, gestures (UX-06).** Command palette, remappable Cmd/Ctrl shortcuts with collision check, gestures with non-gesture alternatives.
- [x] **P12.04 — Snooze, scheduled, follow-up (UX-09).** Virtual `snoozed_until` + push, capability-aware scheduled view with cancel, follow-up states, working hours.
- [x] **P12.05 — Settings (UX-12), slice 1 ([ADR-0020](docs/adr/0020-settings-ux12-delivered-in-slices.md)).** Every UX-12 section incl. server address, notification preview opt-in, AI/BYOK, agent access, export/delete. Delivered (ADR-0020 slice 1): server address + switch, mailboxes + Disconnect, offline scope, notification preview opt-in UI behind its source, AI consent + managed/BYOK model choice, privacy, plan. Remaining slices: preview consent endpoint + source P10.13, BYOK keys + export/delete P12.11, agent access P14.06, mounting in the app P12.13.
- [x] **P12.06 — Onboarding (§3.2), without Other autodiscovery ([ADR-0021](docs/adr/0021-onboarding-other-preset-and-journeys-deferred.md)).** Steps 1–6; guided Gmail app password, Microsoft sign-in, Other IMAP/JMAP with autodiscovery, plain-language credential note; e2e. Delivered and remaining: ADR-0021 (Other autodiscovery P12.12; browser/Electron journeys done in P12.09, devices MV-03).
- [x] **P12.07 — Device security ([ADR-0022](docs/adr/0022-public-computer-store-open-with-app-shell-store.md)).** Session/device list + revoke, optional app lock, "public computer" mode with no persistent cache; tests. Delivered and remaining: ADR-0022 (app-shell store open P12.13).
- [x] **P12.08 — Accessibility and Turkish.** ARIA, focus order, RTL, high contrast, reduced motion/transparency, type scaling; axe in Playwright; complete TR strings (E12 UI).
- [x] **P12.09 — Six-surface journeys (E01), machine surfaces ([ADR-0023](docs/adr/0023-e01-journeys-machine-surfaces-android-mobile-smoke-later.md)).** Three engines + Electron in `verify:smoke`, Android via optional `verify:smoke mobile`, rest MV-03; publish capability matrix. Delivered and remaining: ADR-0023 (Android P12.14, mail session P8.33, devices MV-03).
- [ ] **P12.10 — Schedule send in the composer, reminders in the app shell, reminder push.** P12.04 built `/v1/reminders`, working hours, `GET /v1/sends/scheduled`, the due pass and the client panel (`features/reminders`, `reminders` prop of the workspace), but the composer has no send-time choice, the app shell does not mount the `reminders` prop, and the account worker calls `reminders::fire_due` with no push gateway. Add a send-time picker to the composer (P12.01) that calls `sendDraft` with `send_at` (default suggestions from working hours) and shows `waiting_for_sync`; mount `createRemindersSource` with `pushAvailable` from capabilities; pass the production `PushGateways` to the worker's due pass once P10.13 lands; tests for each. Kaynak: P12.04. Bağımlılık: P12.01, P10.13.
- [ ] **P12.11 — Settings: BYOK keys and account export/delete.** P12.05 built Settings over the existing endpoints; BYOK has only the service layer (`Service::put_byok_key` / `list_byok_keys` / `revoke_byok_key`, P13.04) and account export / deletion have no endpoint. Add the BYOK REST façade and the export / deletion endpoints to `contracts/openapi.yaml` (generated clients, scope + cross-tenant negative tests, step-up for deletion) and their Settings sections (key added with consent, never shown again; export download; deletion confirmed, with the retention rule of ADR-0015). Agent access in Settings follows P14.06. Kaynak: P12.05. Kritik yol.
- [ ] **P12.13 — Mount Settings in the app shell (ADR-0020).** The signed-in shell opens Settings (`features/settings/Settings.tsx`) with the production sources: `checkServer` / `onSwitchServer` from the session, `createAccountDisconnector`, `createAiSource`, `createPlanSource`, the local store opened via `openSessionStore(…, { publicComputer })` (ADR-0022; test: public computer → `persistent: false`), `onChanged`; the notification source once P10.13 supplies it; a component test that the signed-in app reaches every delivered section; Settings added to the axe audit of `tests/accessibility.test.tsx` (P12.08). Kaynak: P12.05, ADR-0020, P12.07, ADR-0022. Bağımlılık: P12.06.
- [ ] **P12.12 — Other preset: autodiscovery + manual settings.** Backend endpoint running `provider_presets::discover` (real SRV/MX lookup, guarded JMAP probe), manual host/port/security in the connect contract and stored per account for the connection manager; client "Other" step shows the result (confirmations) instead of the P12.06 "not available yet" note. Kaynak: P12.06, ADR-0021. Kritik yol.
- [ ] **P12.14 — Android journey in `verify:smoke mobile` (ADR-0023).** Optional mode: debug-only WebView-debuggable Capacitor build, backend over `adb reverse`, the P12.09 journeys in the app's WebView; FAIL with the reason when no device; never a merge gate. Kaynak: P12.09.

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

## P13 — AI: context, gateway, features, injection defense

- **ID:** P13
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P11
- **Amaç:** MVP AI returns drafts or read-only answers and resists prompt injection.
- **Blueprint:** P5 AI + agents · docs: [AI gateway](docs/architecture/ai-gateway.md), [threat model](docs/security/threat-model.md)

### Alt işler
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P13.01 — Context builder.**
- [x] **P13.02 — Gateway interface and registry.**
- [x] **P13.03 — Router and AI policy.**
- [x] **P13.04 — BYOK (E13).**
- [x] **P13.05 — Request lifecycle.**
- [x] **P13.06 — AI features and panel (UX-14).**
- [x] **P13.07 — AI search.**
- [x] **P13.08 — Injection defense and red-team gate.**
- [x] **P13.09 — AI eval suite.**
- [ ] ⏸M13 **P13.10 — Managed AI vendors.** Adapters for approved vendors with no-training terms verified per model/region; opt-in live eval recorded. Kritik yol.
- [ ] **P13.11 — Raise the body limit on `POST /v1/ai/requests` to fit `MAX_DRAFT_CHARS`.** `backend/crates/server-api/src/http.rs:2055`: the route inherits the 64 KiB `MAX_BODY`, so a contract-valid 65,536-char or ~33,000-char multi-byte Turkish draft gets 400 `bad_request` before validation; add a route-specific `DefaultBodyLimit` with a test. Kaynak: P13 faz review (P13-R0-5).
- [ ] **P13.12 — Record `policy_version` in the audit row when org AI policy denies.** `backend/crates/service/src/ai_requests.rs:415` (and `ai_search.rs:233`): revision is read only from `result.as_ref().ok()`, so a denied request under `ai_models` revision 3 is audited with `policy_version = NULL`; take it from the evaluated `policy.refs()` with a test. Kaynak: P13 faz review (P13-R0-6).
- [ ] **P13.13 — Stop an unclosed `<name` in prose from widening guard false positives.** `backend/crates/ai-gateway/src/guard.rs:209`: "If x<y then set data = 5" enters `State::Tag` with no `>` and a later `data=`/`src=`/`style=`/`on*=` anywhere rejects the candidate; bound the tag state (fail-closed stays) with a test. Kaynak: P13 faz review (P13-R1-1).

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
- [ ] **P14.06 — Developer settings (UX-15).** Tokens and scopes, MCP instructions, webhook secret rotation, delivery log, revoke; agent access reached from Settings (UX-12 slice, ADR-0020); e2e.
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
Closed tasks keep their title here; full text: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P15.01 — Entitlements.**
- [x] **P15.02 — Credit ledger.**
- [x] **P15.03 — Subscriptions and billing webhooks.**
- [ ] ⏸M10 **P15.04 — Payment vendor.** Web/desktop checkout adapter on the chosen vendor's sandbox, implementing `billing::subscription::BillingVendor`; webhook endpoint plus the PostgreSQL subscription store (unique event ID, per-organization rows) behind the P15.03 interface; reconciliation test; REST to start the AI trial, buy a top-up and save the over-limit mailbox pick over `billing::limits` (P15.06), with the trial table in that store. Kritik yol.
- [ ] ⏸M07,M08,M10 **P15.05 — Store purchases.** StoreKit + Play Billing server-side receipt validation, restore, per-region rules; device checks in MV-05. Kritik yol.
- [x] **P15.06 — Limits, trial, plan UI (E14, E18).**
- [x] **P15.07 — Self-host entitlements and abuse controls.**
- [ ] **P15.08 — Wire the free-tier abuse controls.** `billing::abuse::AbuseGuard` in front of mailbox connect and send (official cloud only): account verification and risk-hold signals, the operator's abuse configuration variable, `429`/`403` mapping; amounts stay [TBD]. Kritik yol.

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
| M15 | Licensed/consented training + evaluation data and annotators | G-06, fine-tune, quality record | P2.08, P9.08, P9.10, P10.09 | OPEN |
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
