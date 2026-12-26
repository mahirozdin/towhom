# ToWhom Master TODO — P0 → P23

- **Plan sürümü:** 1.0 · **Baseline:** 2026-12-03 · **Kaynak blueprint:** v2.0 ([docs/blueprint/email-client-blueprint-v2.0.md](docs/blueprint/email-client-blueprint-v2.0.md))
- **Genel durum:** P0–P9 under way, P11 started; manual items block P0, P2, P3; P20–P23 (live MVP round) come next (status summary below).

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
| P4 | DONE | Foundation: monorepo, gates | — |
| P5 | DONE | Foundation: backend core | — |
| P6 | DONE | Foundation: client core | — |
| P7 | DONE | Providers: MIME, IMAP/SMTP | — |
| P8 | IN_PROGRESS | Providers: JMAP, sync, send | P8.12 (⏸M05,M06), P8.38 |
| P9 | IN_PROGRESS | Smart mail: decision engine | P9.08 (⏸M15), P9.10 (⏸M12,M15) |
| P10 | IN_PROGRESS | Smart mail: boxes, push | P10.09 (⏸M15) |
| P11 | DONE | Product UX: inbox, reader, search | — |
| P12 | DONE | Product UX: compose, settings | — |
| P13 | IN_PROGRESS | AI | P13.10 (⏸M13), P13.14 |
| P14 | DONE | Agents | — |
| P15 | IN_PROGRESS | Commerce | P15.04 (⏸M10), P15.05 (⏸M07) |
| P16 | IN_PROGRESS | Self-hosting, distribution | P16.06 (⏸M17) |
| P17 | BLOCKED | Hardening, beta | P17.08 (⏸M18), P17.09 (⏸M22), P17.10 (⏸M17,M18,M22,M23), P17.14 (⏸M23) |
| P18 | NOT_STARTED | GA | P18.01 |
| P19 | NOT_STARTED | Post-MVP | P19.01 |
| P20 | IN_PROGRESS | Live MVP: trust | P20.26 (faz review) |
| P21 | DONE | Live MVP: wiring | — |
| P22 | IN_PROGRESS | Live MVP: design, direction B | P22.10 (faz review) |
| P23 | NOT_STARTED | Live MVP: live acceptance | P23.01 |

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

- **Durum:** DONE · 20 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p4)

## P5 — Foundation: backend core

- **Durum:** DONE · 20 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p5)

## P6 — Foundation: client core and shells

- **Durum:** DONE · 18 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p6)

## P7 — Providers: MIME + IMAP/SMTP

- **Durum:** DONE · 16 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p7)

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
- [x] **P8.24 — API ports over the adapters.** Production stream/search/draft/remote sources (sync.md). Kaynak: P8.22. Kritik yol.
- [x] **P8.25 — Per-server presets, worker OAuth.** Stored user-named servers + mailbox OAuth client (sync.md). Kaynak: P8.22. Kritik yol.
- [x] **P8.26 — A lost JMAP submission response can send the same email twice.** Detail: [archive](docs/todo/archive.md#closed-task-detail). Kaynak: P8 faz review.
- [x] **P8.27 — IMAP submission can delete the only sender-side copy.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.28 — Consecutive IMAP flag actions reconcile the wrong final state.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.29 — New provider folders stay missing during normal sync.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.30 — IMAP search silently drops matches and reports complete coverage.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.31 — Completing a backfill drops its final progress counters.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget). Kaynak: P8 faz review.
- [x] **P8.32 — Provider search skips newly synced IMAP folders.** `backend/bin/worker/src/routing.rs:113`: after the API adapter is warm, a newly synced IMAP folder with a match is missing from the old folder map until the five-minute cache expires, yet the search reports complete. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P8.33 — Bilinen sorun: the shipped app still leaves offline sends queued.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.34 — Bilinen sorun: Gmail provider search drops matches for synced messages.** Detail: [archive](docs/todo/archive.md#closed-task-detail). Kaynak: P8 faz review.
- [x] **P8.35 — Sign-out wipe is skipped when the session never learned the organization.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P8.36 — Offline sign-out leaves the cache of profiles opened before the record existed.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget). Kaynak: P8 faz review.
- [x] **P8.37 — Bilinen sorun: SQLite still caches the rejected OPFS install.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P8.38 — Bilinen sorun: offline sign-out retains the current server's legacy cache when it holds a draft.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).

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
- [x] **P9.15 — Close the red K2 docs gate (TODO.md over 60 KB).** Detail: [archive](docs/todo/archive.md#closed-task-detail). Kaynak: P9 faz review (P9-K2, P9-R1-1, major).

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
- [x] **P10.04 — Custom box scoring and API.** (closed with P10.12; P10-R1-5; production scores still wait on the P2.08 model binding) Label as model task, versioned score cache, low-priority rescoring with partial coverage, `/v1/smart-boxes`, clarification step.
- [x] **P10.05 — Smart boxes UI (UX-07, E10).**
- [x] **P10.06 — Screener (UX-10).**
- [x] **P10.07 — Action views and safety net (UX-08).**
- [x] **P10.08 — Push delivery (E07).**
- [ ] ⏸M15 **P10.09 — EN+TR quality review.** Evaluator + latency run vs [TARGET] thresholds per language; report in `docs/benchmarks/` (E12 classification). Bilinen sorun P10-R1-4: `TODO.md:478` no evaluator/latency report in `docs/benchmarks/`, so "EN + TR quality/latency review recorded" is unmet; task failed in the phase run.
- [x] **P10.10 — Classification to client.**
- [x] **P10.11 — Box groups with consistent counts (§4.1).** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P10.12 — Worker runs classification and `box.rescore` jobs.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.13 — Push registration API, real Web Push sender, client wake-up.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget).
- [x] **P10.14 — Bilinen sorun: Smart Boxes and Screener have no shipped entry point.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.15 — Clearing one sender override must not clear its opposite.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.16 — Concurrent first push registrations must recover from the insert race.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.17 — An exact threshold score must match a Smart Box.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.18 — Classification pass must not outrun the account lease.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.19 — A model mismatch must not requeue `box.rescore` forever.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.20 — Do not leave deferred messages queued in the model pool.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.21 — A timeout exactly at the pass deadline must still cancel its queued request.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P10.22 — The worker budget regression test must wait for the model thread to take its first request.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P10.23 — The serving regression test must not hang after its timeout.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).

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

- **Durum:** DONE · 18 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p11)

## P12 — Product UX: compose, settings, onboarding

- **Durum:** DONE · 37 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p12)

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
- [x] **P13.11 — Raise the body limit on `POST /v1/ai/requests` to fit `MAX_DRAFT_CHARS`.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget).
- [x] **P13.12 — Record `policy_version` in the audit row when org AI policy denies.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P13.13 — Stop an unclosed `<name` in prose from widening guard false positives.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget).
- [ ] **P13.14 — BYOK provider adapter.** A real `ModelProvider` for a user key and its wiring in the API process (`with_ai`, `with_byok`, `with_models`); until then the `ai` flag stays off ([ADR-0030](docs/adr/0030-start-view-without-decision-model.md)). Kritik yol.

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

- **Durum:** DONE · 32 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p14)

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
- [x] **P15.08 — Wire the free-tier abuse controls.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P15.09 — Idempotent send replay skips the abuse check.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P15.10 — Writer for account_standing.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).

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
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P12, P14
- **Amaç:** A fresh self-hosted stack works with the official apps; every surface packages reproducibly.
- **Blueprint:** P6 Hosting + commerce · docs: [deployment](docs/self-hosting/deployment.md), [distribution](docs/self-hosting/distribution.md)

### Alt işler
- [x] **P16.01 — Images and production compose.** Non-root pinned images (api serves web client) + §15.2 production compose; boot test.
- [x] **P16.02 — Backup and restore CLI.** Encrypted metadata/secrets/billing backup; restore re-applies tombstones and revocations; tested drill script.
- [x] **P16.03 — Custom server address (E03, I-12).** CORS allowlist, compat window (current + previous minor), egress spy; a deliberate official call fails.
- [x] ⛓P16.01,P16.16,P16.17 **P16.04 — Fresh self-host e2e.** Clean compose up → official web client + Electron sign in, connect Stalwart, read, send; in `verify:smoke`. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1604).
- [x] **P16.05 — Push degraded mode.** Capability flag + documented degraded notifications per surface (option C); Web Push with the instance's own VAPID keys.
- [ ] ⏸M17 **P16.06 — Push relay.** Chosen relay option per ADR-0013 (A: consent, opaque wake-ups, scoped installation token, rate limits); tests.
- [x] **P16.07 — Web and desktop packaging.** §15.4 web and Electron targets (macOS arch decision, Flatpak evaluated); signed auto-update + rollback.
- [x] **P16.08 — Release metadata.** Hashes, SBOM, source tag, changelog, migration notes, provenance signing; minimum OS/browser pins; own-build guide.
- [x] **P16.09 — Store-ready apps.**
- [x] **P16.10 — Config schema and admin bootstrap credential.** §15.2 remainder after P16.01: a machine-readable schema of the production settings checked before start, and a one-time admin bootstrap credential for a fresh instance (no default password); tests.
- [ ] ⏸M07,M09,M12 **P16.11 — Desktop installers and official feed.** P16.07 remainder: AppImage/deb/NSIS/dmg, signing, macOS/Windows self-install + rollback, feed host, I-12 check call, `autoUpdate` on.
- [x] **P16.12 — Web app-shell service worker.** P16.07 remainder: precache the hashed build in the P16.05 worker; tests.
- [x] ⛓P12.11 **P16.13 — In-app account deletion in the store builds.** P16.09 remainder (S-04). Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1613). Kritik yol.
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
- [x] **P16.29 — Smoke teardown only removes what this run started.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P16.30 — Self-hosted API accepts the iOS `capacitor://localhost` origin.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P16.31 — Oversized JMAP header block no longer fails a header fetch.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P16.32 — JMAP header truncation no longer depends on response chunk boundaries.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).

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
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P15, P16
- **Amaç:** Evidence brings E01–E20 to pass or approved exception.
- **Blueprint:** P7 Hardening + beta · docs: [testing](docs/quality/testing.md), [observability](docs/operations/observability.md)

### Alt işler
- [x] **P17.01 — Load, capacity, chaos.** `tests/load` + `tests/chaos`: connections, inference, §16.1 backend budgets, restarts, outages; measurements replace §16.2 examples.
- [x] **P17.02 — Performance budget (E19).** All §16.1 metrics with recorded setup; mobile gates in MV-07; regressions block release. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.03 — Privacy lifecycle (E08).** Export, `DELETE /v1/me`, deletion jobs, consent records, §9.2 retention, disconnect cascade; full leak scan incl. backups. P12.11 records the requests (`deletion_jobs`, target `user`) and revokes sessions; the erase runner, its organization handling and sign-in while a request is pending are here.
- [x] **P17.04 — Restore-with-purge drill.** Backup → delete user → restore → purge re-applied; RPO/RTO 1 h / 4 h [PROPOSED] measured.
- [x] **P17.05 — Security suite.** §17.1 security class in `tests/security` (SAST, scans, scopes, SSRF, replay, vault, leaks); signatures verified.
- [x] **P17.06 — Observability, telemetry, environments (I-15).** §18.3 redacted OTel metrics, alerts, cost kill switches, runbooks; opt-in §1.6 telemetry allowlist (violation fails); env isolation, canaries. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.07 — Accessibility audit.** Full axe, keyboard-only and screen-reader scripts; fixes; VoiceOver/TalkBack/NVDA in MV-04. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [ ] ⏸M18 **P17.08 — Penetration test.** Scope document, external test, fixes and retest; no open critical vulnerability.
- [ ] ⏸M22 **P17.09 — Staged beta.** Cohort rollout, crash-free and override-burden metrics, findings triaged into TODO.
- [ ] ⏸M17,M18,M22,M23 ⛓P17.14 **P17.10 — E01–E20 run.** `docs/quality/acceptance-matrix.md` with pass/fail/approved exception; E19 passes only on a passing `perf:release --final` report (no unmeasured §16.1 metric); free-tier cost go/no-go data pack.
- [x] **P17.11 — Message list at scale within the metadata budget.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.12 — Start-up and desktop memory benches.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.13 — Provider change → classified bench.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [ ] ⏸M23 **P17.14 — Reference-device client run.** Client benches with `PERF_ENFORCE_BUDGET=1` on the §16.1 reference devices (Apple Silicon Mac, Windows x64, Linux x64, current Chrome/Safari/Firefox), the 1M-message complex search, keyboard-navigation frames and the 120 Hz track, action feedback and composer typing in real engines; the start-up benches (`playwright.startup.config.ts`) with Safari's warm start and the Electron idle/active memory on the Mac and Windows (the Linux development host measured 542 / 570 MB working-set sum, over the 300 / 500 MB budget: docs/benchmarks/startup-memory.md); records in docs/benchmarks/client-perf.md and startup-memory.md. Kaynak: P17.02 coverage.
- [x] **P17.15 — Observability wiring.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.16 — Reminder dialog keeps focus against workspace shortcuts.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.17 — Restore keeps deletion requests of users with zero membership rows.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.18 — Load record binds binary to its build configuration.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.19 — Account erase unmarks the user inside the same transaction as the failed jobs.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.20 — Web warm-start bench requires the app-shell worker.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.21 — Provider connection gauge never publishes an older count.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.22 — Warm-start gate requires app-shell cache hits.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.23 — A replayed save never swaps an uploaded file for a forwarded one.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.24 — Warm-start gate proves the worker served the files.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.25 — Backup drill works or refuses clearly before Bash 5.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.26 — Phase gate within 15 minutes.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.27 — Attachment replay test independent of the autosave timer.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.28 — Backup drill test passes on a real Bash 4.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.29 — Bash 4 drill never passes an exceeded RTO.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.30 — Red smoke lane shows every failure.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.31 — Selfhost smoke survives the host's Docker idle stop.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.32 — Old and new model fetch scripts never share a partial file.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.33 — An old model build cannot remove the cache file a new build verified.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.34 — Coloured Playwright output keeps its failure blocks in the smoke report.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.35 — Chromium warm start marks the cached inbox on a loaded host.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P17.36 — Smoke accepts every ready Electron path that Electron accepts.** Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).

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
- [ ] ⏸M20 **P19.08 — Conversation grouping in the message list.** One row per conversation with a message count; the live MVP keeps a flat list. Kaynak: live run 2026-12-24.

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

## P20 — Trust: nothing is lost, the screen is true

- **ID:** P20
- **Durum:** IN_PROGRESS
- **Bağımlılık:** —
- **Amaç:** No mail and no typed text is lost, and every status on the screen is true.
- **Blueprint:** — · docs: [live run](docs/quality/live-gmail-2026-12-24.md), [ADR-0029](docs/adr/0029-product-session-persists-sealed.md), [ADR-0031](docs/adr/0031-gmail-one-message-one-row.md), [ADR-0032](docs/adr/0032-envelopes-two-steps-and-user-work-first.md), [ADR-0033](docs/adr/0033-mailbox-credential-renewal.md)

### Alt işler
Full specification per task: [p20-trust.md](docs/development/live-mvp/p20-trust.md).
- [x] **P20.01 — A failed token refresh never ends the session.** [Spec](docs/development/live-mvp/p20-trust.md#p2001--a-failed-token-refresh-never-ends-the-session).
- [x] ⛓P20.01 **P20.02 — A revoked session differs from an expired one.** [Spec](docs/development/live-mvp/p20-trust.md#p2002--a-revoked-session-differs-from-an-expired-one).
- [x] ⛓P20.02 **P20.03 — The session persists sealed on the device.** [Spec](docs/development/live-mvp/p20-trust.md#p2003--the-session-persists-sealed-on-the-device).
- [x] **P20.04 — The sent mail stays in Gmail's Sent.** [Spec](docs/development/live-mvp/p20-trust.md#p2004--the-sent-mail-stays-in-gmails-sent).
- [x] **P20.05 — Client: user work never waits for the envelope fill.** [Spec](docs/development/live-mvp/p20-trust.md#p2005--client-user-work-never-waits-for-the-envelope-fill).
- [x] ⛓P20.07 **P20.06 — Worker: user work first.** [Spec](docs/development/live-mvp/p20-trust.md#p2006--worker-user-work-first).
- [x] **P20.07 — The first sync survives.** [Spec](docs/development/live-mvp/p20-trust.md#p2007--the-first-sync-survives).
- [x] ⛓P20.05 **P20.08 — Envelopes in one batch per folder.** [Spec](docs/development/live-mvp/p20-trust.md#p2008--envelopes-in-one-batch-per-folder).
- [x] **P20.09 — Gmail archive and an honest undo.** [Spec](docs/development/live-mvp/p20-trust.md#p2009--gmail-archive-and-an-honest-undo).
- [x] ⛓P20.06,P20.09 **P20.10 — A moved message keeps its identity.** [Spec](docs/development/live-mvp/p20-trust.md#p2010--a-moved-message-keeps-its-identity).
- [x] ⛓P20.10 **P20.11 — One Gmail message is one row.** [Spec](docs/development/live-mvp/p20-trust.md#p2011--one-gmail-message-is-one-row).
- [x] ⛓P20.11 **P20.12 — A temporary error never empties or drops a folder.** [Spec](docs/development/live-mvp/p20-trust.md#p2012--a-temporary-error-never-empties-or-drops-a-folder).
- [x] ⛓P20.02,P20.03,P20.05,P20.06 **P20.13 — Connection state and password renewal.** [Spec](docs/development/live-mvp/p20-trust.md#p2013--connection-state-and-password-renewal).
- [x] **P20.14 — Bilinen sorun: a takeover save changes who a reviewed send goes to.** `apps/client/src/features/mail/Composer.tsx:825`: a recipient added while Send's first save runs is not in the review list, yet goes out if the send is confirmed after "Use here" saved. Kaynak: P20 faz review. Kritik yol.
- [x] **P20.15 — A missing `auth_time` never counts as a recent authentication.** [Spec](docs/development/live-mvp/p20-trust.md#p2015--a-missing-auth_time-never-counts-as-a-recent-authentication).
- [x] **P20.16 — A withdrawn takeover keeps the first tab open.** A save that ends just before `withdrawn` arrives must not leave both tabs without the mail (`apps/client/src/platform/activeTab.ts:96`). Kaynak: P20 faz review. Kritik yol.
- [x] **P20.17 — A late retry still learns that the user ended the session.** [Spec](docs/development/live-mvp/p20-trust.md#p2017--a-late-retry-still-learns-that-the-user-ended-the-session).
- [x] ⛓P20.16 **P20.18 — A wipe is finished, and an unreadable app lock stays locked.** [Spec](docs/development/live-mvp/p20-trust.md#p2018--a-wipe-is-finished-and-an-unreadable-app-lock-stays-locked).
- [x] **P20.19 — Refused and failed credential renewals are audited.** [Spec](docs/development/live-mvp/p20-trust.md#p2019--refused-and-failed-credential-renewals-are-audited).
- [x] ⛓P20.11 **P20.20 — A missing Sent copy is appended again after acceptance.** [Spec](docs/development/live-mvp/p20-trust.md#p2020--a-missing-sent-copy-is-appended-again-after-acceptance).
- [x] **P20.21 — A partly failed delete is never shown as undone.** Kaynak: P20 faz review. Kritik yol.
- [x] **P20.22 — The first tab reopens when the asking tab is gone.** Kaynak: P20 faz review. Kritik yol.
- [x] **P20.23 — A move outside Gmail is not shown as a label change.** Kaynak: P20 faz review. Kritik yol.
- [x] **P20.24 — Undo after a lost answer moves the mail back.** A `RETRY_WAIT` action already sent once is only dropped locally, yet reported as undone (`apps/client/src/store/localStore.ts:1133`). Kaynak: P20 faz review. Kritik yol.
- [x] **P20.25 — Undo of an action refused with 429 queues no move.** The client takes a refusal that recorded nothing for a lost answer; on JMAP the move back strips other folders (`apps/client/src/store/outboxApply.ts:509`). Kaynak: P20 faz review. Kritik yol.
- [ ] **P20.26 — Undo while the first request is under way keeps the other folders.** A 429 that then answers that request leaves the queued move back, which on JMAP strips the message's other folders (`apps/client/src/store/localStore.ts:1142`). Kaynak: P20 faz review. Kritik yol.
- [ ] **P20.27 — The separate security reviews of the phase are recorded.** The acceptance criterion names P20.02a, P20.03a, P20.04 and P20.13b; the repository records no result that meets it. Kaynak: P20 faz review.

### Kabul kriterleri
- Every part is merged with its red-then-green tests; no open blocker or major finding.
- Separate security review of P20.02a, P20.03a, P20.04 and P20.13b recorded.

### Doğrulama
```bash
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`apps/client/src/{session,sync,app}`, `backend/crates/{auth,provider-imap,provider-sync,service}`, `backend/bin/worker`.

### Riskler
A send change could send twice → ambiguous-send tests stay unchanged; Gmail itself is proven only in P23.

### Handoff
P21.02 connects mail actions only after P20.09, P20.10 and P20.11.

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

## P22 — Design: direction B

- **ID:** P22
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P21
- **Amaç:** Every screen follows the owner-chosen direction B ("airy and warm"), light and dark, desktop and phone.
- **Blueprint:** — · docs: [live run](docs/quality/live-gmail-2026-12-24.md), [UX](docs/product/ux.md)

### Alt işler
Full specification per task: [p22-design.md](docs/development/live-mvp/p22-design.md).
- [x] **P22.01 — Tokens, icons, controls.** Colours, icons, buttons and fields of direction B, light and dark, with a contrast test. [Spec](docs/development/live-mvp/p22-design.md#p2201--tokens-icons-controls).
- [x] ⛓P22.01 **P22.02 — App shell, one screen at a time.** Mail, Settings and onboarding each fill the screen alone; finished onboarding never returns. [Spec](docs/development/live-mvp/p22-design.md#p2202--app-shell-one-screen-at-a-time).
- [x] ⛓P22.02 **P22.03 — List and sidebar.** Date, attachment mark and account dot; airy rows by default, dense as an option. [Spec](docs/development/live-mvp/p22-design.md#p2203--list-and-sidebar).
- [x] ⛓P22.02 **P22.04 — Reader.** One toolbar, conversation, attachments and warnings. [Spec](docs/development/live-mvp/p22-design.md#p2204--reader). Kritik yol.
- [x] ⛓P22.02 **P22.05 — Composer.** Aligned fields; draft and send states; can be minimized. [Spec](docs/development/live-mvp/p22-design.md#p2205--composer).
- [x] ⛓P22.02 **P22.06 — Sign-in and onboarding.** No required screen after the password was accepted; Back works. [Spec](docs/development/live-mvp/p22-design.md#p2206--sign-in-and-onboarding).
- [x] ⛓P22.02 **P22.07 — Settings with appearance, language, density, devices, approvals.** Also text size and default sender; choices survive a reload. [Spec](docs/development/live-mvp/p22-design.md#p2207--settings-with-appearance-language-density-devices-approvals).
- [x] ⛓P22.03,P22.04,P22.05,P22.06,P22.07 **P22.08 — Phone width and empty, loading, error, offline states.** No sideways scrolling at 360 px. [Spec](docs/development/live-mvp/p22-design.md#p2208--phone-width-and-empty-loading-error-offline-states).
- [x] **P22.09 — The merge gate is green on a busy machine.** Kritik yol. `wiring.rs:5374` and 16 vitest cases fail only under load. Causes: `leaveToSignIn` (`apps/client/tests/session-support.tsx`) presses before the lazy sign-in screen is there; the 1.5 s calm of the worker test runs out: prove "waits meanwhile" with a long calm, "asks again" with a short one. No product change, no longer time-outs only. Kaynak: P22 faz review.
- [ ] **P22.10 — A first search that fails says "no results".** `apps/client/src/features/mail/InboxList.tsx:147` returns the empty state before the error check, so Retry is out of reach. Kaynak: P22 faz review.
- [ ] **P22.11 — The smoke run deletes the Vite cache of a running dev server.** With `--bypass-lock` (`infra/smoke/run.sh:195`) the second server invalidates the shared cache, and the first can answer 504. Kaynak: P22 faz review.
- [ ] **P22.12 — Undo pressed right after an action is not lost.** `Z` (or Undo) before the action is saved and the list read again does nothing (`apps/client/src/features/shell/useMailNotices.ts`, `undoable` is set in `settled`); it must take that action back once it is saved, and never the one before it.

### Kabul kriterleri
- The specification is in the detail file before the first task starts.
- AA contrast, keyboard use and 360 px width proven; two independent design reviews of real screens without an open defect.

### Doğrulama
```bash
pnpm exec playwright test apps/client/e2e/a11y.spec.ts
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`apps/client/src/{design,features,app}`.

### Riskler
A renamed element breaks a gate test → keep the `data-*` hooks.

### Handoff
P23 runs on the finished screens.

## P23 — Live acceptance

- **ID:** P23
- **Durum:** NOT_STARTED
- **Bağımlılık:** P22
- **Amaç:** A real mailbox can be used for a day without lost mail, lost text or a wrong status.
- **Blueprint:** — · docs: [live run](docs/quality/live-gmail-2026-12-24.md), [testing](docs/quality/testing.md)

### Alt işler
Full specification per task: [p23-live-acceptance.md](docs/development/live-mvp/p23-live-acceptance.md).
- [ ] **P23.01 — Live test kit in the repository.** Parts a, b, c: one command starts and removes a live stack; scripts touch only tagged test mail. [Spec](docs/development/live-mvp/p23-live-acceptance.md#p2301--live-test-kit-in-the-repository).
- [ ] ⛓P23.01 **P23.02 — The acceptance checklist and its run on web and desktop.** 32 steps, each with a recorded result; needs the ignored `.env.live`. [Spec](docs/development/live-mvp/p23-live-acceptance.md#p2302--the-acceptance-checklist-and-its-run-on-web-and-desktop).
- [ ] ⛓P23.02 **P23.03 — Fix findings, update docs and the record.** No open blocker or major finding; the docs match the product. [Spec](docs/development/live-mvp/p23-live-acceptance.md#p2303--fix-findings-update-docs-and-the-record).
- [ ] ⛓P23.03 **P23.04 — The owner's trial address.** Private-network address with a passphrase sign-in and closed registration. [Spec](docs/development/live-mvp/p23-live-acceptance.md#p2304--the-owners-trial-address). Kritik yol.

### Kabul kriterleri
- All 32 steps recorded for one commit; every untagged message is as it was before.
- No address, name, credential or mail content in the repository.

### Doğrulama
```bash
python3 infra/scripts/test_live_kit.py
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`infra/compose/live/`, `docs/quality/live-acceptance.md`.

### Riskler
Harm to a real mailbox → tag rule, snapshot and comparison, stop at the first login or quota error.

### Handoff
The owner tries it on a private address; a permanent installation is a later round.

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
| M20 | Post-MVP go decision | Gates all of P19 | P19.01–P19.08 | OPEN |
| M21 | Support model and SLA ([TBD]) | GA support | P18.02 | OPEN |
| M22 | Recruit staged-beta cohort | Real users | P17.09 | OPEN |
| M23 | §16.1 reference devices online for benches: Windows x64 with SSH, a Linux x64 reference device, idle Mac mini | Reference-device perf, E19 | P17.14, P17.10 | OPEN |
| M24 | Rotate the Gmail app password of the live runs, because it was shared in chat: remove it at Google, create a new one, put it only into the ignored `.env.live`. After P23 | A shared credential must not stay valid | — | OPEN |

## Manuel doğrulama kuyruğu

| # | İş | Adımlar (kısa) | Platform | Durum |
|---|---|---|---|---|
| MV-01 | P1.03 | G-01/G-02 kit on a physical older iPhone via the Mac mini: start-up (+ Instruments App Launch), scroll, OPFS, G-02 store + encrypted store (`G02_STORE`, P1.05), G-03 reader in Safari (`g03-engines.mjs --serve`, P1.06), G-04 composer in Safari + on-screen IME (`g04-engines.mjs --serve`, P1.07) — checklist in docs/benchmarks/g01-apple-run-kit.md (macOS + simulator done in P1.03) | iOS | OPEN |
| MV-02 | P3.02 | Gmail app-password flow with a real person (`npm --prefix spikes/G-08 run serve`, EN + TR); script, observation sheet and results table in docs/benchmarks/g08-gmail-app-password.md; note friction | Web | OPEN |
| MV-03 | P12.09 | Six-surface journeys on real iPhone, Android, macOS, Windows, Linux | all | OPEN |
| MV-04 | P17.07 | VoiceOver, TalkBack, NVDA pass on key journeys: the nine scripts in docs/quality/accessibility-audit.md, EN + TR, result per step | iOS, Android, Windows | OPEN |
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
