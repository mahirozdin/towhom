# ToWhom Master TODO — P0 → P27

- **Plan sürümü:** 1.0 · **Baseline:** 2026-12-03 · **Kaynak blueprint:** v2.0 ([docs/blueprint/email-client-blueprint-v2.0.md](docs/blueprint/email-client-blueprint-v2.0.md))
- **Genel durum:** P0–P9 under way, P11 started; manual items block P0, P2, P3; P20–P23 (live MVP round), P24 and P25 have open tasks; P26 (Primary) has two review findings open, P27 comes next (status summary below).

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
| P20 | IN_PROGRESS | Live MVP: trust | P20.28 |
| P21 | DONE | Live MVP: wiring | — |
| P22 | IN_PROGRESS | Live MVP: design, direction B | P22.27 |
| P23 | IN_PROGRESS | Live MVP: live acceptance | P23.08 |
| P24 | IN_PROGRESS | Folders: shared boxes, sidebar | P24.09 |
| P25 | IN_PROGRESS | Folders: folders and filters | P25.10 |
| P26 | IN_PROGRESS | Folders: Primary, strip, moving | P26.10, P26.11 |
| P27 | NOT_STARTED | Folders: extras, Gmail tabs | P27.01 (⏸M25) |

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
- Closed (37): P8.01–.11, .13–.38 — [archive](docs/todo/archive.md#closed-titles-moved-from-todomd-size-budget-2026-12-29).
- [ ] ⏸M05,M06 **P8.12 — Live contract suites (E02).** Opt-in runs for every §7.2 launch preset; no unsolicited mail; limits in ADR-0009. Kritik yol.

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
- Closed (22): P10.01–.08, .10–.23 — [archive](docs/todo/archive.md#closed-titles-moved-from-todomd-size-budget-2026-12-29).
- [ ] ⏸M15 **P10.09 — EN+TR quality review.** Evaluator + latency run vs [TARGET] thresholds per language; report in `docs/benchmarks/` (E12 classification). Bilinen sorun P10-R1-4: `TODO.md:478` no evaluator/latency report in `docs/benchmarks/`, so "EN + TR quality/latency review recorded" is unmet; task failed in the phase run.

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
- [x] **P15.08 — Wire the free-tier abuse controls.** [Detail](docs/todo/archive.md).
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
- Closed (30): P16.01–.05, .07–.10, .12–.32 — [archive](docs/todo/archive.md#closed-titles-moved-from-todomd-size-budget-2026-12-29).
- [ ] ⏸M17 **P16.06 — Push relay.** Chosen relay option per ADR-0013 (A: consent, opaque wake-ups, scoped installation token, rate limits); tests.
- [ ] ⏸M07,M09,M12 **P16.11 — Desktop installers and official feed.** P16.07 remainder: AppImage/deb/NSIS/dmg, signing, macOS/Windows self-install + rollback, feed host, I-12 check call, `autoUpdate` on.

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
- Closed (32): P17.01–.07, .11–.13, .15–.36 — [archive](docs/todo/archive.md#closed-titles-moved-from-todomd-size-budget-2026-12-29).
- [ ] ⏸M18 **P17.08 — Penetration test.** Scope document, external test, fixes and retest; no open critical vulnerability.
- [ ] ⏸M22 **P17.09 — Staged beta.** Cohort rollout, crash-free and override-burden metrics, findings triaged into TODO.
- [ ] ⏸M17,M18,M22,M23 ⛓P17.14 **P17.10 — E01–E20 run.** `docs/quality/acceptance-matrix.md` with pass/fail/approved exception; E19 passes only on a passing `perf:release --final` report (no unmeasured §16.1 metric); free-tier cost go/no-go data pack.
- [ ] ⏸M23 **P17.14 — Reference-device client run.** Client benches with `PERF_ENFORCE_BUDGET=1` on the §16.1 reference devices (Apple Silicon Mac, Windows x64, Linux x64, current Chrome/Safari/Firefox), the 1M-message complex search, keyboard-navigation frames and the 120 Hz track, action feedback and composer typing in real engines; the start-up benches (`playwright.startup.config.ts`) with Safari's warm start and the Electron idle/active memory on the Mac and Windows (the Linux development host measured 542 / 570 MB working-set sum, over the 300 / 500 MB budget: docs/benchmarks/startup-memory.md); records in docs/benchmarks/client-perf.md and startup-memory.md. Kaynak: P17.02 coverage.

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
- [x] **P20.01 — A failed token refresh never ends the session.** [Detail](docs/todo/archive.md).
- [x] ⛓P20.01 **P20.02 — A revoked session differs from an expired one.** [Detail](docs/todo/archive.md).
- [x] ⛓P20.02 **P20.03 — The session persists sealed on the device.** [Detail](docs/todo/archive.md).
- [x] **P20.04 — The sent mail stays in Gmail's Sent.** [Spec](docs/development/live-mvp/p20-trust.md#p2004--the-sent-mail-stays-in-gmails-sent).
- [x] **P20.05 — Client: user work never waits for the envelope fill.** [Detail](docs/todo/archive.md).
- [x] ⛓P20.07 **P20.06 — Worker: user work first.** [Spec](docs/development/live-mvp/p20-trust.md#p2006--worker-user-work-first).
- [x] **P20.07 — The first sync survives.** [Spec](docs/development/live-mvp/p20-trust.md#p2007--the-first-sync-survives).
- [x] ⛓P20.05 **P20.08 — Envelopes in one batch per folder.** [Detail](docs/todo/archive.md).
- [x] **P20.09 — Gmail archive and an honest undo.** [Spec](docs/development/live-mvp/p20-trust.md#p2009--gmail-archive-and-an-honest-undo).
- [x] ⛓P20.06,P20.09 **P20.10 — A moved message keeps its identity.** [Detail](docs/todo/archive.md).
- [x] ⛓P20.10 **P20.11 — One Gmail message is one row.** [Spec](docs/development/live-mvp/p20-trust.md#p2011--one-gmail-message-is-one-row).
- [x] ⛓P20.11 **P20.12 — A temporary error never empties or drops a folder.** [Detail](docs/todo/archive.md).
- [x] ⛓P20.02,P20.03,P20.05,P20.06 **P20.13 — Connection state and password renewal.** [Detail](docs/todo/archive.md).
- [x] **P20.14 — Bilinen sorun: a takeover save changes who a reviewed send goes to.** [Detail](docs/todo/archive.md).
- [x] **P20.15 — A missing `auth_time` never counts as a recent authentication.** [Detail](docs/todo/archive.md).
- [x] **P20.16 — A withdrawn takeover keeps the first tab open.** [Detail](docs/todo/archive.md).
- [x] **P20.17 — A late retry still learns that the user ended the session.** [Detail](docs/todo/archive.md).
- [x] ⛓P20.16 **P20.18 — A wipe is finished, and an unreadable app lock stays locked.** [Detail](docs/todo/archive.md).
- [x] **P20.19 — Refused and failed credential renewals are audited.** [Detail](docs/todo/archive.md).
- [x] ⛓P20.11 **P20.20 — A missing Sent copy is appended again after acceptance.** [Detail](docs/todo/archive.md).
- [x] **P20.21 — A partly failed delete is never shown as undone.** Kaynak: P20 faz review. Kritik yol.
- [x] **P20.22 — The first tab reopens when the asking tab is gone.** Kaynak: P20 faz review. Kritik yol.
- [x] **P20.23 — A move outside Gmail is not shown as a label change.** Kaynak: P20 faz review. Kritik yol.
- [x] **P20.24 — Undo after a lost answer moves the mail back.** [Detail](docs/todo/archive.md).
- [x] **P20.25 — Undo of an action refused with 429 queues no move.** [Detail](docs/todo/archive.md).
- [x] **P20.26 — Undo gives back every folder the message had.** [Detail](docs/todo/archive.md#closed-task-details-of-the-open-phase-p20). Kaynak: P20 faz review. Kritik yol.
- [x] **P20.27 — The separate security reviews of the phase are recorded.** [Detail](docs/todo/archive.md).
- [ ] **P20.28 — A deleted main target does not block the undo to the other folders.** An undo names folder A as target and B as a further one: with A deleted it answers 404 and the mail stays in Archive (`backend/crates/service/src/actions.rs:404`). Kaynak: P20 faz review.
- [ ] **P20.29 — An undo does not cut folders beyond 101 without saying so.** The client sends the target and 100 further folders and drops the rest (`apps/client/src/store/outboxApply.ts:588`). Kaynak: P20 faz review.
- [ ] **P20.30 — A firm refusal of a move stays firm when the folder lookup fails.** After `forbidden`, a 429 from `Mailbox/get` turns it into a temporary error that is retried (`backend/crates/provider-jmap/src/adapter.rs:676`). Kaynak: P20 faz review. Kritik yol.
- [x] **P20.31 — A pause does not cost the first request.** [Detail](docs/todo/archive.md).
- [ ] **P20.32 — Two smoke cases that failed once are stable.** The tr-TR shortcut dialog contrast (`apps/client/e2e/a11y.spec.ts:589`) and the web sign-in journey (`apps/client/e2e/journeys.spec.ts:12`) each failed one smoke run and passed a later one. Kaynak: P20 faz review.
- [ ] **P20.33 — A repeated delete or move of a large message makes no second copy.** Without `MOVE`, a lost answer to `UID COPY` still copies twice above the read limit or past the newest 20 candidates (`backend/crates/provider-imap/src/unfinished.rs`). Kaynak: P20 faz review. Kritik yol.
- [ ] **P20.34 — A read mark on the copy does not cause a second copy.** A retry rejects the `COPYUID` copy whose flags changed and copies again (`backend/crates/provider-imap/src/unfinished.rs:210`). Kaynak: P20 faz review. Kritik yol.
- [ ] **P20.35 — A restart does not make a half-done move copy twice.** The note of the copy lives in memory only (`backend/crates/provider-imap/src/unfinished.rs:162`). Kaynak: P20 faz review. Kritik yol.
- [x] **P20.36 — A request given up halfway leaves nothing for the next one.** [Detail](docs/todo/archive.md).
- [ ] **P20.37 — The server never writes the sender rows that Screener allow/deny and VIP read (`participants`); such a choice is refused on a real installation.** `change_override` answers `NoSender` (`backend/crates/decision-engine/src/overrides.rs:757`, read at `:548`); the only `INSERT` outside tests is the test harness (`backend/crates/service/src/harness.rs:551`). Sender filters of boxes and automations read the same rows. ADR-0028 forbids storing senders, so first an ADR says where the keyed hash comes from. Seen in code, not live. Kaynak: 2026-12-29. Kritik yol.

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

- **Durum:** DONE · 18 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p21)

## P22 — Design: direction B

- **ID:** P22
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P21
- **Amaç:** Every screen follows the owner-chosen direction B ("airy and warm"), light and dark, desktop and phone.
- **Blueprint:** — · docs: [live run](docs/quality/live-gmail-2026-12-24.md), [UX](docs/product/ux.md)

### Alt işler
Full specification per task: [p22-design.md](docs/development/live-mvp/p22-design.md).
- Closed (45): P22.01–.26, .29–.47 — [archive](docs/todo/archive.md#closed-titles-moved-from-todomd-size-budget-2026-12-29).
- [ ] **P22.27 — Bilinen sorun: a SIGKILL while a smoke test starts can leave its processes running.** `infra/scripts/test_smoke.py:111`: the run starts before the watchdog has a session of its own. Kaynak: P22 faz review.
- [ ] **P22.28 — A lock wait with a leading zero is refused.** `SELFHOST_LOCK_WAIT=060` exits 2 in `infra/compose/e2e/run.sh:57`; it waited 60 s before. Kaynak: P22 faz review.
- [ ] **P22.48 — A quoted HTML original loses characters.** U+E000 and U+E001 in its text are removed (`composer/reply.ts`). Kaynak: P22 faz review.
- [ ] **P22.49 — Sent is late when SMTP ignores `QUIT`.** The sync waits for the send call to time out. Kaynak: P22 faz review.
- [ ] **P22.50 — Another mail action removes the "not sent" notice.** It does not come back (`useMailNotices.ts`). Kaynak: P22 faz review.
- [ ] **P22.51 — Continue writing can open the draft without the mobile signature.** `draftCopies.ts` looks only for `--`. Kaynak: P22 faz review.
- [ ] **P22.52 — Sign-out can drop a draft that differs from its server copy.** A preview equal to the whole local text skips reading the body (`draftCopies.ts`). Kaynak: P22 faz review.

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
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P22
- **Amaç:** A real mailbox can be used for a day without lost mail, lost text or a wrong status.
- **Blueprint:** — · docs: [live run](docs/quality/live-gmail-2026-12-24.md), [testing](docs/quality/testing.md)

### Alt işler
Full specification per task: [p23-live-acceptance.md](docs/development/live-mvp/p23-live-acceptance.md).
- [x] **P23.01 — Live test kit in the repository.** [Detail](docs/todo/archive.md).
- [x] ⛓P23.01 **P23.05 — The local-server part of the acceptance.** [Detail](docs/todo/archive.md).
- [x] ⛓P23.05 **P23.06 — Close F1 and F2 before the live run.** [Detail](docs/todo/archive.md).
- [x] ⛓P23.06 **P23.09 — Steps 9–32 written and tried on the local server.** [Detail](docs/todo/archive.md).
- [x] ⛓P23.09 **P23.02 — The acceptance checklist and its run on web and desktop.** [Detail](docs/todo/archive.md).
- [x] ⛓P23.02 **P23.03 — Fix findings, update docs and the record.** No open blocker or major finding; the docs match the product. [Spec](docs/development/live-mvp/p23-live-acceptance.md#p2303--fix-findings-update-docs-and-the-record).
- [x] ⛓P23.05 **P23.04 — The owner's trial address.** [Detail](docs/todo/archive.md).
- [x] **P23.07 — `down` must not report `removed` while the keep-alive container remains.** [Detail](docs/todo/archive.md).
- [ ] **P23.08 — A silently cut provider network is named within a minute.** When packets vanish without an error, two connection attempts of 30 s pass before the account is `degraded`. Only the check after a failure may get a shorter limit; no race between addresses: that way was tried and brought new faults (`park/towhom-202612271501-P23`). Kaynak: P23 faz review.
- [x] **P23.10 — Bilinen sorun: a refusal during the wait for the peer stops the live run at once.** [Detail](docs/todo/archive.md).
- [x] **P23.11 — The last comparison fails when an untagged message is lost from Trash or Spam.** [Detail](docs/todo/archive.md).
- [x] **P23.12 — The closed-registration instruction applies the new value.** [Detail](docs/todo/archive.md).
- [x] **P23.13 — A repeated peer code never takes an old answer for a new mail.** [Detail](docs/todo/archive.md).
- [ ] **P23.16 — Step 32 fails when an old message just moved to Trash is lost.** `compare` counts it as possibly expired by its received date and exits 0 (major). Kaynak: P23 faz review.
- [ ] **P23.15 — Web and desktop walks running at once never get the same peer code.** Two processes can read the question file before either appends, so one `CODE yes` confirms both (minor). Kaynak: P23 faz review.
- [x] **P23.14 — The trial address passed a security review.** [Detail](docs/todo/archive.md).
- [x] **P23.20 — A first draft save whose caller is gone leaves one copy.** Seen red: two copies in Drafts, one that no record names. Kritik yol.
- [ ] **P23.23 — Settings, Privacy asks a server without AI keys once and gets 503.** `GET /v1/ai/byok-keys`; the page itself works (L17, minor). Kaynak: P23.03.
- [ ] **P23.22 — Find why the outgoing card missed a sent mail once.** `app-send-outcome.test.tsx` "offline it waits": one failure in a full run on 2026-12-29, none in 80 repeats, also under load. The test now says what the card and the store held (minor, suspected: a runtime replaced during the send gives no hint).
- [ ] **P23.21 — Two quiet spots of the draft autosave.** A local save the store refuses says nothing until the next edit (`Composer.tsx`); with `navigator.onLine` false an open draft is not saved at a server on the same device (minor). Kaynak: P23 review.
- [x] **P23.19 — An open draft whose save failed reaches the mailbox without another edit.** [Detail](docs/todo/archive.md).
- [x] **P23.18 — A draft whose save was cut by closing the app stays one draft.** [Detail](docs/todo/archive.md).
- [x] **P23.17 — New mail never waits for the previews of other mail, and a slow provider names itself.** [Detail](docs/todo/archive.md).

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

## P24 — Folders: shared boxes and the sidebar

- **ID:** P24
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P21
- **Amaç:** Archive, Spam, Trash and folders of the same name are one row over all accounts; an account only shows its state.
- **Blueprint:** — · docs: [folders](docs/product/folders.md)

### Alt işler
Full specification per task: [p24-shared-boxes.md](docs/development/folders/p24-shared-boxes.md).
- [x] **P24.01 — Shared Archive, Spam and Trash in the store.** Lists and unread counts over all accounts; on Gmail, Archive is All Mail without the inbox. [Spec](docs/development/folders/p24-shared-boxes.md#p2401--shared-archive-spam-and-trash-in-the-store).
- [x] **P24.02 — The path of a provider folder.** The server sends the parents of a folder: one optional contract field, one migration. [Spec](docs/development/folders/p24-shared-boxes.md#p2402--the-path-of-a-provider-folder). Kritik yol.
- [x] ⛓P24.02 **P24.03 — Merge key and merged list.** "Faturalar" and "FATURALAR" are one row, "İş/Fatura" and "Kişisel/Fatura" two. [Spec](docs/development/folders/p24-shared-boxes.md#p2403--merge-key-and-merged-list).
- [x] ⛓P24.03 **P24.04 — Move, Spam and Undo over several accounts.** Each message goes to the folder of its own account; one Undo. [Spec](docs/development/folders/p24-shared-boxes.md#p2404--move-spam-and-undo-over-several-accounts).
- [x] ⛓P24.01,P24.03,P24.04 **P24.05 — Which row leaves the list.** One rule per message; an archived IMAP message leaves Spam and its folder at once. [Spec](docs/development/folders/p24-shared-boxes.md#p2405--which-row-leaves-the-list).
- [x] ⛓P24.01,P24.05 **P24.06 — The three shared rows in the app.** Archive, Spam and Trash open the mail of every account, with empty texts. [Spec](docs/development/folders/p24-shared-boxes.md#p2406--the-three-shared-rows-in-the-app).
- [x] ⛓P24.03,P24.06 **P24.07 — The new sidebar.** Boxes, folders in your accounts, then accounts with their connection state only. [Spec](docs/development/folders/p24-shared-boxes.md#p2407--the-new-sidebar).
- [x] ⛓P24.07 **P24.08 — Boxes on the phone, baselines, live kit.** Visible way out of Boxes, 44 px targets, pictures and live steps follow the new sidebar. [Spec](docs/development/folders/p24-shared-boxes.md#p2408--boxes-on-the-phone-baselines-live-kit).
- [ ] **P24.09 — Gmail-only move keeps the Archive target.** With only Gmail accounts selected in All Mail, "Move to" still offers Archive. Kaynak: P24 faz review.
- [ ] **P24.10 — A second JMAP listing never mixes a new name with an old path.** A folder renamed between the two listings keeps name and path from one answer. Kaynak: P24 faz review.
- [ ] **P24.11 — A browser test sees the errors of an automatically reloaded page.** After a network-change reload, the error check waits until the reload has ended. Kaynak: P24 faz review.

### Kabul kriterleri
- A selection over three accounts can be archived, deleted, moved, reported and undone, each message in its own account.
- No command that did not exist before goes to a provider (E09); `list` stays within its gate at 100,000 messages.

### Doğrulama
```bash
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`apps/client/src/{store,features/mail,design}`, `backend/crates/{provider-imap,provider-jmap,provider-sync,service}`, `contracts/openapi.yaml`.

### Riskler
A wrong merge hides where mail is → an unknown path never merges.

### Handoff
P25 puts the user's folders into the room left in the sidebar.

## P25 — Folders: folders and filters

- **ID:** P25
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P24
- **Amaç:** A user makes a folder, writes its filter with "and", "or" and "except", and changes it from the folder itself, without a model.
- **Blueprint:** — · docs: [folders](docs/product/folders.md), [ADR-0037](docs/adr/0037-user-folders-and-filters.md)

### Alt işler
Full specification per task: [p25-folders-and-filters.md](docs/development/folders/p25-folders-and-filters.md).
- [x] **P25.01 — Contract and server-side meaning.** `folder-definition.v1`, its example file made from the scenario table, and evaluation, change and undo as pure functions. [Spec](docs/development/folders/p25-folders-and-filters.md#p2501--contract-and-server-side-meaning). Kritik yol.
- [x] ⛓P25.01 **P25.02 — The same meaning on the client.** The client passes the same example file; an unknown field is kept and turns editing off. [Spec](docs/development/folders/p25-folders-and-filters.md#p2502--the-same-meaning-on-the-client).
- [x] ⛓P25.01 **P25.03 — Folders on the server.** Encrypted per user, at most 8 pins also from two devices at once, invisible to others and agents. [Spec](docs/development/folders/p25-folders-and-filters.md#p2503--folders-on-the-server). Kritik yol.
- [x] ⛓P25.03 **P25.04 — Operations, history, undo, sync.** A permanent move is whole or absent; undo keeps what came later. Parts a, b. [Spec](docs/development/folders/p25-folders-and-filters.md#p2504--operations-history-undo-sync). Kritik yol.
- [x] ⛓P25.02,P25.04 **P25.05 — Folders in the local store.** Folders open offline; one queue sends operations and settings in order. [Spec](docs/development/folders/p25-folders-and-filters.md#p2505--folders-in-the-local-store). Kritik yol.
- [x] ⛓P25.05 **P25.06 — Membership, scan, counts.** Index walk, scan in chunks, progress and "at least"; speed and a new device are measured. Parts a, b. [Spec](docs/development/folders/p25-folders-and-filters.md#p2506--membership-scan-counts). Kritik yol.
- [x] ⛓P25.06 **P25.07 — Folders in the sidebar.** "+" makes a folder, with a suggestion from its name; rename, colour, order, delete with Undo; the open folder's list, count and "at least" on the screen (moved from P25.06). [Spec](docs/development/folders/p25-folders-and-filters.md#p2507--folders-in-the-sidebar).
- [x] ⛓P25.07 **P25.08 — Filter editor with live preview.** A readable sentence; what comes in and goes out is seen before saving. Parts a, b. [Spec](docs/development/folders/p25-folders-and-filters.md#p2508--filter-editor-with-live-preview).
- [x] ⛓P25.08 **P25.09 — The folder's page.** The filter under the title, edited in place; empty, scanning and paused states; list of changes. [Spec](docs/development/folders/p25-folders-and-filters.md#p2509--the-folders-page).
- [ ] **P25.10 — An ended sender survives a change of its field.** Changing From to Subject for new mail only keeps the earlier members (major). Kaynak: P25 faz review.
- [ ] **P25.11 — A removed sender is not taken as moved.** The same address on a new card does not keep the removed entry's mail. Kaynak: P25 faz review.
- [ ] **P25.12 — Provider folder names merge as before P25.** Names that differ by U+0085 stay two rows. Kaynak: P25 faz review.
- [ ] **P25.13 — A refreshed history skips no change.** Older pages stay reachable after many new changes from another device. Kaynak: P25 faz review.

### Kabul kriterleri
- All 12 scenarios give the same result on server and client; another user or tenant gets `404` (E17).
- No folder operation sends a provider command or writes a decision (E09, I-05, I-07).
- First page ≤ 50 ms and a list request during a scan ≤ 100 ms (p95, bench), or the owner accepted the number. The owner is asked for MV-09 and MV-10 now; a value in the right column of ADR-0037 is a question to the owner.

### Doğrulama
```bash
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`contracts/folder-schema/`, `backend/crates/{domain,service,server-api,storage}`, `apps/client/src/{store,sync,features/folders}`.

### Riskler
A new device fills slowly → the screen says what was scanned; a folder is never shown as empty too early.

### Handoff
Released to users only together with P26: moving into a folder is built there.

## P26 — Folders: Primary, pinned strip, moving mail

- **ID:** P26
- **Durum:** IN_PROGRESS
- **Bağımlılık:** P25
- **Amaç:** The app opens in Primary with up to 8 pinned folders above it; a move into a folder can become permanent in one gesture.
- **Blueprint:** — · docs: [folders](docs/product/folders.md), [ADR-0037](docs/adr/0037-user-folders-and-filters.md)

### Alt işler
Full specification per task: [p26-primary-strip-drag.md](docs/development/folders/p26-primary-strip-drag.md).
- [x] **P26.01 — Primary: one condition for list and count.** The inbox without what pinned folders or a move by hand took; first page ≤ 50 ms at 100,000 messages [TARGET]. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2601--primary-one-condition-for-list-and-count).
- [x] ⛓P26.01 **P26.02 — Start view, fallback, Back and notifications.** Primary on every server; a notice comes by the place of the message. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2602--start-view-fallback-back-and-notifications).
- [x] ⛓P26.02 **P26.03 — The strip, overflow and the keys 1–9.** Primary and the pinned folders in one row at every width; `1` is Primary. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2603--the-strip-overflow-and-the-keys-19).
- [x] ⛓P26.03 **P26.04 — Pin button, ninth pin, order.** Pin beside the name and in the editor; the ninth asks which one it replaces. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2604--pin-button-ninth-pin-order).
- [x] ⛓P26.04 **P26.05 — The held move and its undo in the queue.** Move and answer leave as one operation; a refused one brings the message back. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2605--the-held-move-and-its-undo-in-the-queue). Kritik yol.
- [x] ⛓P26.05 **P26.06 — Move to a folder once, by keyboard and button.** `V`, menu, first form of the panel, one Undo. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2606--move-to-a-folder-once-by-keyboard-and-button).
- [x] ⛓P26.06 **P26.07 — Make it permanent, in the same panel.** Sender or domain, earlier mail with its number, no second window. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2607--make-it-permanent-in-the-same-panel).
- [x] ⛓P26.07 **P26.08 — Dragging rows with the mouse.** Several messages, `Esc` cancels, 50 ms to feedback; folders are sorted the same way. Parts a, b. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2608--dragging-rows-with-the-mouse).
- [x] ⛓P26.08 **P26.09 — Phone: long press, move sheet, the same question.** Everything works without dragging. [Spec](docs/development/folders/p26-primary-strip-drag.md#p2609--phone-long-press-move-sheet-the-same-question).
- [ ] **P26.10 — Bilinen sorun: a message of two chosen senders counts twice against the move limit.** `apps/client/src/store/senderMail.ts:107`: A and B with 997 hand-moved messages and one from both make 999 removals, refused as `too_many_messages`. Kaynak: P26 faz review.
- [ ] **P26.11 — A late folder list must not hide mail from Primary after support is off.** `apps/client/src/store/localStore.ts:1266`: with an empty table the off state is not saved, so a late pinned folder takes mail nobody can open. Kaynak: P26 faz review.

### Kabul kriterleri
- Primary and its count agree in every scenario; removing a pin brings filtered mail back.
- Move, question and Undo work by mouse, keyboard and finger, in English and Turkish.
- P26.09 hands the pictures of the new screens to the owner; P27 waits for M25.

### Doğrulama
```bash
npm run verify:batch && npm run verify:smoke
```

### Artifact'ler
`apps/client/src/{features/folders,features/mail,features/commands,store,sync}`.

### Riskler
A wrong permanent choice moves much mail → number and examples first, one Undo, list of changes.

### Handoff
P27 adds the extras to the Move menu, the panel and the folder head.

## P27 — Folders: extras and Gmail tabs

- **ID:** P27
- **Durum:** NOT_STARTED
- **Bağımlılık:** P26
- **Amaç:** Five short ways to use folders, two more filter fields and ready folders for Gmail.
- **Blueprint:** — · docs: [folders](docs/product/folders.md), [ADR-0038](docs/adr/0038-gmail-tabs-as-provider-facts.md)

### Alt işler
Full specification per task: [p27-extras-gmail-tabs.md](docs/development/folders/p27-extras-gmail-tabs.md).
- [ ] ⏸M25 **P27.01 — Move menu: last used folders and new folder.** The last three folders first; a missing folder is made on the way. [Spec](docs/development/folders/p27-extras-gmail-tabs.md#p2701--move-menu-last-used-folders-and-new-folder).
- [ ] ⛓P27.01 **P27.02 — Sender menu.** All mail of a sender, "Always put in…", copy, unsubscribe behind the name. [Spec](docs/development/folders/p27-extras-gmail-tabs.md#p2702--sender-menu).
- [ ] ⏸M25 **P27.03 — Why here?.** The value that matched, and "Don't put this sender here anymore". [Spec](docs/development/folders/p27-extras-gmail-tabs.md#p2703--why-here).
- [ ] ⛓P27.01 **P27.04 — Select all in view.** Shown rows, then the whole list with number, question, Stop and Undo. Parts a, b. [Spec](docs/development/folders/p27-extras-gmail-tabs.md#p2704--select-all-in-view).
- [ ] ⏸M25 **P27.05 — Notifications per folder.** A bell in the folder; a message that may still go to a silent folder waits up to 5 s. [Spec](docs/development/folders/p27-extras-gmail-tabs.md#p2705--notifications-per-folder).
- [ ] ⏸M25 **P27.06 — Newsletter condition.** Two more headers in the envelope, nothing stored on the server. [Spec](docs/development/folders/p27-extras-gmail-tabs.md#p2706--newsletter-condition). Kritik yol.
- [ ] ⏸M25 **P27.07 — Gmail tabs on the server.** Five read-only searches per round, every 15 min while the app is open; whole or absent. Parts a, b. [Spec](docs/development/folders/p27-extras-gmail-tabs.md#p2707--gmail-tabs-on-the-server). Kritik yol.
- [ ] ⛓P27.05,P27.07 **P27.08 — Gmail tab condition and the offer.** Ready folders for Promotions, Social, Updates; else the senders who write most. Parts a, b. [Spec](docs/development/folders/p27-extras-gmail-tabs.md#p2708--gmail-tab-condition-and-the-offer). Kritik yol.
- [ ] ⛓P27.02,P27.03,P27.04,P27.08 **P27.09 — Measurement at 100,000 messages and on phones.** Benches with folders and a live fill against the thresholds of ADR-0037. [Spec](docs/development/folders/p27-extras-gmail-tabs.md#p2709--measurement-at-100000-messages-and-on-phones).

### Kabul kriterleri
- A Gmail round sends only `EXAMINE` and `UID SEARCH`; no category or importance changes with a tab (E09, E11).
- Every number is measured or `NOT RUN` with its reason; the rows MV-09 to MV-14 say what is open.

### Doğrulama
```bash
npm run verify:batch && npm run verify:smoke
npm run perf:check
```

### Artifact'ler
`apps/client/src/features/{folders,mail}`, `backend/crates/provider-imap`, `backend/bin/worker`, `docs/benchmarks/client-perf.md`.

### Riskler
Gmail does not answer or throttles → no offer of tabs, the other tasks do not need them.

### Handoff
The trial address moves to the new version only with the owner's word. What comes after P27, in order: [next round](docs/product/folders.md#next-round), first "turn a search into a folder".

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
| M25 | Look at the pictures of Primary, strip, panel, dragging and phone that P26.09 hands over, and approve them ([list](docs/development/folders/p26-primary-strip-drag.md#end-of-the-phase)) | Owner's approval point after P26 | P27.01, P27.03, P27.05, P27.06, P27.07 | OPEN |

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
| MV-08 | P23.04 | Handover of the trial after P23.03: first real `trial.sh up`, valid certificate and live updates on a second device, desktop app, no answer from outside the private network | Web, desktop | OPEN |
| MV-09 | P25.06 | Mid-range Android phone, test mailbox of 20,000 messages, empty device: fill time, first page of a folder, lock 10 min and return; ask the owner at the end of P25. Ready since P25.06; desktop numbers: [bench](docs/benchmarks/client-perf.md#the-users-own-folders-p2506) ([steps](docs/development/folders/p27-extras-gmail-tabs.md#p2709--measurement-at-100000-messages-and-on-phones)) | Android | OPEN |
| MV-10 | P25.06 | Older iPhone, the same in Safari and as installed web app, plus a return after more than 7 days. Ready since P25.06; desktop numbers: [bench](docs/benchmarks/client-perf.md#the-users-own-folders-p2506) ([steps](docs/development/folders/p27-extras-gmail-tabs.md#p2709--measurement-at-100000-messages-and-on-phones)) | iOS | OPEN |
| MV-11 | P26.09 | Long press, move sheet and question on real phones: no text loupe or link preview, the list still scrolls and swipes, the keyboard hides nothing | iOS, Android | OPEN |
| MV-12 | P27.07 | Move a read message to another tab in Gmail: time until the app shows it, and whether `MODSEQ` reported it (ADR-0038) | Web, phone | OPEN |
| MV-13 | P24.08 | Step 33 of the live kit: Archive on a real Gmail account: ToWhom's number equals All Mail without inbox, Sent, Drafts, Spam and Trash; read-only, counts only | Web | OPEN |
| MV-14 | P27.09 | Both phones: first page of Primary and a pinned folder; Move sheet, sender menu, Why here, Select all, bell, Gmail offer by touch only | iOS, Android | OPEN |
| MV-15 | P25.06 | Filling order of [ADR-0032](docs/adr/0032-envelopes-two-steps-and-user-work-first.md#envelopes-in-two-steps), once folders can be pinned (P26.04): a person starts `live.sh` with a real mailbox and an empty device; time until the first page of each pinned folder, without and with a trial that fetches the senders of pinned folders first. Gain → a task that builds it; no gain → strike the row in the ADR | Web | OPEN |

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
