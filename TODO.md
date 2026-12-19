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
| P4 | DONE | Foundation: monorepo, gates | — |
| P5 | DONE | Foundation: backend core | — |
| P6 | DONE | Foundation: client core | — |
| P7 | DONE | Providers: MIME, IMAP/SMTP | — |
| P8 | IN_PROGRESS | Providers: JMAP, sync, send | P8.12 (⏸M05,M06), P8.37, P8.38 |
| P9 | IN_PROGRESS | Smart mail: decision engine | P9.08 (⏸M15), P9.10 (⏸M12,M15) |
| P10 | IN_PROGRESS | Smart mail: boxes, push | P10.09 (⏸M15), P10.21–P10.23, P10.12–P10.14 bilinen sorun |
| P11 | DONE | Product UX: inbox, reader, search | — |
| P12 | IN_PROGRESS | Product UX: compose, settings | P12.25, P12.28, P12.29 |
| P13 | IN_PROGRESS | AI | P13.10 (⏸M13) |
| P14 | IN_PROGRESS | Agents | P14.25–P14.29 |
| P15 | IN_PROGRESS | Commerce | P15.04 (⏸M10), P15.05 (⏸M07) |
| P16 | IN_PROGRESS | Self-hosting, distribution | P16.06 (⏸M17), P16.18–P16.28 |
| P17 | IN_PROGRESS | Hardening, beta | P17.08–P17.10, P17.11–P17.19 (P17.08 ⏸M18, P17.09 ⏸M22, P17.10 needs P16.06) |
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

- **Durum:** DONE · 20 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p4)

## P5 — Foundation: backend core

- **Durum:** DONE · 20 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p5)

## P6 — Foundation: client core and shells

- **Durum:** DONE · 18 iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#p6)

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
- [ ] **P8.37 — Bilinen sorun: SQLite still caches the rejected OPFS install.** `apps/client/src/store/worker.ts:23`: a second tab fails the OPFS pool install while the first holds it, and after the first closes a sign-in in the second tab still fails because SQLite WASM returns its cached rejection (`forceReinitIfPreviouslyFailed` defaults to false); pass it on retry, with a test. Kaynak: P8 faz review.
- [ ] **P8.38 — Bilinen sorun: offline sign-out retains the current server's legacy cache when it holds a draft.** `apps/client/src/store/host.ts:133`: an unrecorded profile of the current server with unsynced drafts or a queued send is skipped whole, so its database and keys stay despite the default sign-out wipe; wipe or re-key it per the sign-out policy, with a test using the same server for the retained profile and the sign-out. Kaynak: P8 faz review.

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
- [x] **P10.11 — Box groups with consistent counts (§4.1).** Focus / Smart / Library / System groups with counts from one snapshot; Smart category boxes need the categories and the user's category corrections on the client (after P10.10) and a calibrated category cut-off in the calibration record (G-06), never a guessed threshold; after P10.10.
- [x] **P10.12 — Worker runs classification and `box.rescore` jobs.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.13 — Push registration API, real Web Push sender, client wake-up.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget).
- [x] **P10.14 — Bilinen sorun: Smart Boxes and Screener have no shipped entry point.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.15 — Clearing one sender override must not clear its opposite.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.16 — Concurrent first push registrations must recover from the insert race.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.17 — An exact threshold score must match a Smart Box.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.18 — Classification pass must not outrun the account lease.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.19 — A model mismatch must not requeue `box.rescore` forever.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P10.20 — Do not leave deferred messages queued in the model pool.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [ ] **P10.21 — A timeout exactly at the pass deadline must still cancel its queued request.** `backend/bin/worker/src/decide.rs:691`: `wait == config.wait` skips cancellation, so a ticket that times out still queued at the deadline runs for nobody and is resubmitted next pass; cancel on every timeout (P10-R2-1, minor). Kaynak: P10 faz review.
- [ ] **P10.22 — The worker budget regression test must wait for the model thread to take its first request.** `backend/bin/worker/tests/decide.rs:1088`: the closed gate does not prove the first request was dequeued, so the queue-depth-zero assertion can fail on a delayed thread; wait until it is dequeued before the deferred wait (P10-R2-2, minor). Kaynak: P10 faz review.
- [ ] **P10.23 — The serving regression test must not hang after its timeout.** `backend/crates/decision-engine/tests/serving.rs:386`: on a panic with the gate closed, `ModelPool::drop` joins a worker blocked on the gate; open the gate in a drop guard (P10-R2-3, minor). Kaynak: P10 faz review.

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

- **ID:** P12
- **Durum:** IN_PROGRESS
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
- [ ] **P12.25 — Keep the provider revision after a failed attachment upload.** `apps/client/src/composer/autosave.ts:117`: `updateDraft` advances the server to revision 2, then `addDraftAttachment` fails (503/network) and the catch returns revision 1, so the next autosave sends base_revision 1, gets 409 and `Composer.tsx:825` stops provider autosave with a false conflict notice; return the advanced revision, with a test. Kaynak: P12 faz review.
- [x] **P12.26 — Show and allow removing kept original attachments on a reopened forward draft.** `apps/client/src/features/mail/Composer.tsx:189`: a reopened draft (draft set, reply undefined) has no `originalFiles`, so `AttachmentControls` hides entries with `x.original` while they stay in `attachments` and are sent; list them with a remove control, with a test. Kaynak: P12 faz review.
- [x] **P12.27 — Align the draft body cap with the inline-image limits.** `backend/crates/server-api/src/http.rs:118`: `MAX_DRAFT_BODY` is 4 MiB while `service::drafts` and `store/drafts.ts` allow about 12.8-17.5 MiB of base64 inline parts, so 16 inline PNGs (~250 KiB each) get 400 and the pending send fails permanently; raise the cap for draft routes or lower the inline limits, with a test. Kaynak: P12 faz review.
- [ ] **P12.28 — Make the draft body cap tolerate JSON escaping of in-limit content.** `backend/crates/server-api/src/http.rs:122`: 50 inline images at 256 KiB plus 800 KiB of U+0001 in `body_text` fit the service's 1 MiB limit but expand to six bytes each in JSON and exceed the cap (400 malformed JSON); size the cap for worst-case escaping, with a test. Kaynak: P12 faz review.
- [ ] **P12.29 — Update the REST transport summary's draft body cap.** `docs/api/rest.md:353` still gives the old 4 MiB draft cap while the Drafts and send section admits about 20.7 MiB; align it. Kaynak: P12 faz review.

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
- [x] **P13.11 — Raise the body limit on `POST /v1/ai/requests` to fit `MAX_DRAFT_CHARS`.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget).
- [x] **P13.12 — Record `policy_version` in the audit row when org AI policy denies.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P13.13 — Stop an unclosed `<name` in prose from widening guard false positives.** Detail: [docs/todo/archive.md](docs/todo/archive.md#p8--closed-task-detail-moved-from-todomd-size-budget).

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
- [x] **P14.15 — Gate agent trash/move behind `mail:delete` or approval.** `createAction` trash/move runs on `mail:modify` with no approval (up to 100 messages), against I-08; require the high-risk `mail:delete` scope plus approval, or drop those kinds for agents, with a test. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P14.16 — Key the approval recipients and payload hashes.** `recipients_hash` and `payload_hash` are unkeyed SHA-256, against the keyed-hash rule in data-model.md; use a per-tenant keyed hash like `keyed_lookup_hash`, with a migration-safe test. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P14.17 — Isolate webhook delivery failures per row.** `deliver_due_webhooks` aborts the claimed batch on the first `deliver_one` error, leaving the rest `delivering` with attempts spent; record the failure on that row and continue, with a corrupt-`url_enc` test. Detail: [docs/todo/archive.md](docs/todo/archive.md#closed-task-detail).
- [x] **P14.18 — REST surface: mail, events.** Folders, messages, threads, events; tenancy → P14.25. Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1418). Kaynak: P14.01. Kritik yol.
- [x] **P14.19 — MCP consent screen (EN+TR).** Web route at `TOWHOM_MCP_CONSENT_URL` (`request` kept across sign-in) over `getMcpAuthorization`/`decideMcpAuthorization`: client name (unverified), redirect host, scopes (high-risk marked), mailboxes, expiry, approve/deny → redirect; component tests. Kaynak: P14.12.
- [x] **P14.20 — Remaining MCP tools.** `mail.messages.list`/`.get`, `mail.threads.get`, `mail.events.list` over P14.18 REST, `mail.attachments.get`, `mail.messages.reply` (threaded reply draft + approval); cross-tenant tests. Kaynak: P14.12. Bağımlılık: P14.18. Kritik yol.
- [x] **P14.21 — Revoke a removed member's grants, agent tokens and webhook endpoints.** Kaynak: P14 faz review (P14-R1-1).
- [x] **P14.22 — Stop webhook_events growth for tenants without endpoints.** Kaynak: P14 faz review (P14-R1-2).
- [x] **P14.23 — Bound unauthenticated /oauth/authorize pending store abuse.** Kaynak: P14 faz review (P14-R1-3).
- [x] **P14.24 — Keep the MCP pending request on a recoverable grant failure.** Kaynak: P14 faz review (P14-R1-4).
- [x] **P14.25 — REST surface: organizations, teams, mailbox grants, policies.** OpenAPI + clients, audited; scope + cross-tenant tests each. Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1425). Kaynak: P14.18. Kritik yol.
- [ ] **P14.26 — Replay events that commit out of sequence order.** `mail_read.rs:415` replay returns sequence 101 and advances the cursor while sequence 100 is still uncommitted, so event 100 is skipped for good; hold the cursor behind in-flight sequences (or gap-safe visibility), with a two-transaction test. Kaynak: P14 faz review (P14-R0-3).
- [ ] **P14.27 — Make a retried MCP reply recoverable.** `mcp.rs:1130` retry with the same draft ID and idempotency key stops at `create_draft` with a conflict when `request_approval` failed or the response was lost; resume at the approval step and return the same result, with a test. Kaynak: P14 faz review (P14-R0-4).
- [ ] **P14.28 — Let the MCP consent screen authorize a team mailbox.** `mcpConsent.ts:102` lists accounts and decides without an organization ID, so a member with only a company mailbox sees none; list and decide for the organization of the grant, with a component test. Kaynak: P14 faz review (P14-R0-6).
- [ ] **P14.29 — Let event replay return retained events without an active reader.** `GET /v1/events` with an earlier cursor omits retained events once the webhook is disabled and no events:read grant exists (`contracts/openapi.yaml:4077`), so a member must create a reader first; decide whether replay should serve retained events to an authorized member and align code and contract, with a test. Kaynak: KARAR faz review (KARAR-R1-1).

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
- [x] **P15.08 — Wire the free-tier abuse controls.** `billing::abuse::AbuseGuard` in front of mailbox connect and send (official cloud only): account verification and risk-hold signals, the operator's abuse configuration variable, `429`/`403` mapping; amounts stay [TBD]. Kritik yol.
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
- [x] **P16.14 — Guard repeated update installs.** `updateLifecycle.cjs:89`: a second `check()` after an install re-copies the already-updated AppImage over `.previous`, so rollback restores the broken build; skip when `state.pending`/`state.previous` is set or the version is already installed, with a test. Kaynak: P16 faz review.
- [x] **P16.15 — Worker passes backend paths through.** `appShellWorker.ts:24,106` excludes only `/api/`; `/v1`, `/mcp`, `/health`, `/.well-known/` navigations get the cached `/` shell on 5xx/offline instead of the real error; exclude them too, with a test. Kaynak: P16 faz review.
- [x] **P16.16 — Operator private-network allow list for egress.** Ayrıntı: [archive](docs/todo/archive.md#kapanmis-is-ayrintilari).
- [x] **P16.17 — Operator CA files for mail and OIDC.** `TOWHOM_MAIL_CA_FILE` (api + worker, IMAP/SMTP/JMAP via `TlsTrust::with_root`) and `TOWHOM_OIDC_CA_FILE` (api, `HttpsIdentityProvider` token endpoint + JWKS); added to the public roots, never replacing them; no plaintext mode; tests. Kaynak: P16.04 split (2026-12-17). Kritik yol.
- [ ] **P16.18 — Worker passes MCP OAuth routes through.** `appShellWorker.ts:25` still omits `/oauth/`, so a 502/503 on `/oauth/authorize` navigation gets the cached shell instead of the server error; exclude it too (match web.rs `is_api_path`), with a test. Kaynak: P16 faz review.
- [ ] **P16.19 — CA file parser rejects encrypted private keys.** `worker/src/config.rs:146`: a bundle with a valid CA followed by an `ENCRYPTED PRIVATE KEY` block passes startup because the PEM iterator skips that label; reject any non-certificate block for both CA variables, with a test. Kaynak: P16 faz review.
- [ ] **P16.20 — CA file parser rejects non-CA trust anchors.** `worker/src/config.rs:154`: a leaf certificate (CA:FALSE) is accepted by `RootCertStore::add` and fails only at the TLS handshake; refuse it at startup with the documented configuration error, with a test. Kaynak: P16 faz review.
- [ ] **P16.21 — Shipped desktop/mobile builds reach a custom server.** [Detail](docs/todo/open-detail.md#p1621). Kaynak: P16.04.
- [ ] **P16.22 — Production source of message envelopes.** [Detail](docs/todo/open-detail.md#p1622). Kaynak: P16.04. Kritik yol.
- [ ] **P16.23 — Smoke teardown never deletes an existing deployment.** `infra/compose/e2e/run.sh:71`: `SELFHOST_PROJECT` naming a live project (e.g. `towhom`) lets the exit trap run `down -v` on its containers and Postgres volume; refuse a name that is not the smoke's own, or only tear down what this run created, with a test. Kaynak: P16 faz review (P16-R0-1, blocker).
- [ ] **P16.24 — Smoke overlay pins the OIDC issuer flag.** `infra/compose/e2e/compose.e2e.yaml:77`: an inherited `TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED=true` makes the fixture callback (no `iss`) fail; set it explicitly in the overlay, with a test. Kaynak: P16 faz review (P16-R0-4).
- [ ] **P16.25 — Local UUIDv4 drafts migrate to UUIDv7.** `Composer.tsx:560`: drafts saved before the UUIDv7 change keep their v4 id and `POST /v1/drafts` rejects it with 400, so they never sync or send; re-key on load/dispatch, with a test. Kaynak: P16 faz review (P16-R0-5, preexisting).
- [ ] **P16.26 — Resumed server check keeps the sign-in callback error.** `App.tsx:503`: after the custom-server reload the resume flag is still set, so a denied-sign-in deep link remounts the form, which re-checks the server and replaces the error with the verified state; consume the flag once, with a test. Kaynak: P16 faz review (P16-R1-3).
- [ ] **P16.27 — Config checker matches the API's CORS origin normalization.** `infra/compose/check-config.py:81`: Python lowercases a Kelvin sign (`https://K.example`) to ASCII `k` and accepts it, while the API normalizes ASCII only and fails startup; compare with ASCII-only lowercasing, with a test. Kaynak: P16 faz review (P16-R1-4).
- [ ] **P16.28 — Failed CSP write surfaces on server selection.** `session/connect.ts:65`: when the Electron shell cannot replace `server-origin.json` (e.g. locked file on Windows) the client still saves and shows server B as verified, so after restart the CSP admits A and blocks B; report the failure and do not save B, with a test. Kaynak: P16 faz review (P16-R2-1).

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
- [ ] **P17.10 — E01–E20 run.** `docs/quality/acceptance-matrix.md` with pass/fail/approved exception; E19 passes only on a passing `perf:release --final` report (no unmeasured §16.1 metric); free-tier cost go/no-go data pack.
- [ ] **P17.11 — Message list at scale within the metadata budget.** `GET /v1/messages?folder_id=…` p95 172 ms (> 150 ms §16.1) at 100 000 messages and 32 clients on the development host, debug build ([load and chaos](docs/benchmarks/load-and-chaos.md#metadata-api-load_api)); re-measure in a release build with `TOWHOM_LOAD_MESSAGES=100000 TOWHOM_LOAD_CLIENTS=32`, then fix the list query or its index if still over; record the result. Kaynak: P17.01 measurement.
- [ ] **P17.12 — Start-up and desktop memory benches.** §16.1 web cold first load to interactive (production build, broadband profile), web/desktop warm start to cached inbox (app-shell worker, packaged Electron, persisted store) and Electron idle/active memory (process tree, thread + composer): benches with recorded setup, a baseline, `record` sources in `infra/perf/budget.json` so `perf_budget.py release` gates them. Kaynak: P17.02 coverage.
- [ ] **P17.13 — Provider change → classified bench.** §16.1 ≤ 5 s: Stalwart IMAP IDLE and JMAP push → message classified (worker + decision runtime), p95 with recorded setup; polling providers reported separately; a `record` source in `infra/perf/budget.json`. Kaynak: P17.02 coverage.
- [ ] **P17.14 — Reference-device client run.** Client benches with `PERF_ENFORCE_BUDGET=1` on the §16.1 reference devices (Apple Silicon Mac, Windows x64, Linux x64, current Chrome/Safari/Firefox), the 1M-message complex search, keyboard-navigation frames and the 120 Hz track, action feedback and composer typing in real engines; records in docs/benchmarks/client-perf.md. Kaynak: P17.02 coverage.
- [ ] **P17.15 — Observability wiring.** Record the `domain::metrics` catalogue in the API and worker (queue, sync, decision, webhook, push, DB lock, AI, error producers) with the tenant hash keyed per environment (HMAC-SHA256, `tenant_hash_key_ref`), an operator-only scrape endpoint in `contracts/openapi.yaml`; the `CostGuard` check before every managed reservation in the AI lifecycle with operator limits and kill/reset; telemetry ingestion endpoint through `domain::telemetry::accept` and the client opt-in setting (EN+TR, default off); `scan_export` over a seeded run with canaries. Kaynak: P17.06.
- [ ] **P17.16 — Reminder dialog keeps focus against workspace shortcuts.** `apps/client/src/features/reminders/Reminders.tsx:214`: with shortcuts on, `/` in the open Snooze dialog moves focus to workspace search and the dialog trap stops receiving Tab; suppress document shortcuts while the modal is open. Kaynak: P17 faz review (P17-R0-7).
- [ ] **P17.17 — Restore keeps deletion requests of users with zero membership rows.** `backend/crates/storage/src/backup.rs:1611`: a user in the backup without membership rows who later joins a new organization and requests deletion has the request silently dropped on restore, and verify misses it; resolve the organization without relying on a backup membership. Kaynak: P17 faz review (P17-R2-1).
- [ ] **P17.18 — Load record binds binary to its build configuration.** `tests/load/api.rs:74`: `towhom-api.d` omits `backend/Cargo.toml`, so a profile-only change leaves an older API binary labeled with the release commit; include build-config inputs in the staleness check. Kaynak: P17 faz review (P17-R2-2).
- [ ] **P17.19 — Account erase unmarks the user inside the same transaction as the failed jobs.** `backend/crates/service/src/privacy.rs:585`: in the KR44 branch `unmark_deleting` runs in its own transaction after the jobs are committed as `failed`, so a transient failure between the commits leaves the user locked in `deleting` with nothing to retry; do both in one per-org transaction, with a test. Kaynak: KARAR faz review (KARAR-R1-1).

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
