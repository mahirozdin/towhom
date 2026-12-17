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
| P7 | IN_PROGRESS | Providers: MIME, IMAP/SMTP | P7.16 |
| P8 | IN_PROGRESS | Providers: JMAP, sync, send | P8.12 (⏸M05,M06), P8.36 |
| P9 | IN_PROGRESS | Smart mail: decision engine | P9.08 (⏸M15), P9.10 (⏸M12,M15) |
| P10 | IN_PROGRESS | Smart mail: boxes, push | P10.09 (⏸M15), P10.20 (P10.09, P10.12–P10.14 bilinen sorun) |
| P11 | DONE | Product UX: inbox, reader, search | — |
| P12 | IN_PROGRESS | Product UX: compose, settings | P12.25–P12.27 |
| P13 | IN_PROGRESS | AI | P13.10 (⏸M13) |
| P14 | IN_PROGRESS | Agents | P14.19–P14.25 |
| P15 | IN_PROGRESS | Commerce | P15.04 (⏸M10), P15.05 (⏸M07) |
| P16 | IN_PROGRESS | Self-hosting, distribution | P16.04, P16.06 (⏸M17), P16.15–P16.17 |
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
- [x] **P7.13 — Tokenise quoted strings and parentheses when splitting style declarations.** `backend/crates/mime/src/css.rs:346`: `lower.split(';')` splits inside strings, so `<p style="opacity:0;font-family:'x;opacity:1;y'">` yields a fake `opacity:1` that overrides the zero while the browser sees one font-family string and hides the element. Split declarations on top-level `;` only (respect quotes, escapes, parentheses); regression test. Kaynak: P7 faz review.
- [x] **P7.14 — Evaluate zero for mixed-unit math functions in the CSS hiding check.** `backend/crates/mime/src/css.rs:524`: `font-size:calc(0px + 0em)`, `min(0px, 1em)`, `calc(0 * (1px + 1em))`, `max-height:calc(0px + 0%)` render at zero but `combine` drops the amount across units and yields `NonZero`, so hidden text reaches AI context; track zero across units; regression test. Kaynak: P7 faz review.
- [x] **P7.15 — Do not treat verifiable-by-browser later declarations as invalid in the CSS hiding check.** Detail: [archive](docs/todo/archive.md#closed-task-detail). Kaynak: P7 faz review.
- [ ] **P7.16 — Treat a negative literal opacity as zero in the CSS hiding check.** `backend/crates/mime/src/css.rs:653`: `opacity:-1` classifies NonZero (`is_zero_number("-1")` false) so the element is not hidden and `opacity:0;opacity:-1` wrongly overrides the zero; browsers clamp to 0 and `calc(-1)` already hides. Kaynak: P7 faz review.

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
- [x] **P8.27 — IMAP submission can delete the only sender-side copy.** `backend/crates/provider-imap/src/adapter.rs:1039`: an account with ClientAppends and a Drafts role but a Sent folder without special-use marker; SMTP accepts and keeps no Sent copy, the adapter skips the append (no mapped Sent) and expunges the draft on UIDPLUS, leaving neither draft nor Sent copy. Never expunge the draft without a confirmed Sent copy, with a test. Kaynak: P8 faz review.
- [x] **P8.28 — Consecutive IMAP flag actions reconcile the wrong final state.** `backend/crates/provider-imap/src/adapter.rs:867`: Mark read then Mark unread before the next delta; the first writes Seen without updating the cache, the second sees the cached unread value and returns already-satisfied without writing, so the provider stays read (same for flag/unflag). Update the cache on write, with a test. Kaynak: P8 faz review.
- [x] **P8.29 — New provider folders stay missing during normal sync.** `backend/bin/worker/src/account.rs:342`: a folder created in another client after the account is claimed is not in the map; the worker refreshes the folder map only after a cursor refusal or a new claim, so IMAP never enumerates the new folder and JMAP drops the unmapped location. Refresh the folder map on delta and periodic snapshots, with a test. Kaynak: P8 faz review.
- [x] **P8.30 — IMAP search silently drops matches and reports complete coverage.** `backend/crates/provider-imap/src/adapter.rs:822`: a term with 200 Inbox matches and one Archive match, Archive selected; the service sends an unscoped 200-hit query, the adapter fills it from Inbox with no next page, the service filters Inbox out and returns empty with complete=true. Scope the provider query to the filter or report incomplete, with a test. Kaynak: P8 faz review.
- [x] **P8.31 — Completing a backfill drops its final progress counters.** `backend/bin/worker/src/account.rs:562`: a single-message backfill finishing in one cycle increments the in-memory fetched count but job completion updates only status and lease fields, so GET reports done with fetched=0. Persist the counters on completion, with a test. Kaynak: P8 faz review.
- [x] **P8.32 — Provider search skips newly synced IMAP folders.** `backend/bin/worker/src/routing.rs:113`: after the API adapter is warm, a newly synced IMAP folder with a match is missing from the old folder map until the five-minute cache expires, yet the search reports complete. Invalidate or refresh the map when folders change, with a test. Kaynak: P8 faz review.
- [x] **P8.33 — Bilinen sorun: the shipped app still leaves offline sends queued.** `apps/client/src/sync/runtime.ts:198`: the reconnect listener is attached only by `MailRuntime.start()`, which only tests and harnesses construct; the app entry point passes `session={null}` to AppShell, so a local `pending_send` draft makes no draft-create or send request after connectivity returns. Wire the runtime into the shipped app, with a test. Open after 1 fix round (major). Kaynak: P8 faz review.
- [x] **P8.34 — Bilinen sorun: Gmail provider search drops matches for synced messages.** Detail: [archive](docs/todo/archive.md#closed-task-detail). Kaynak: P8 faz review.
- [x] **P8.35 — Sign-out wipe is skipped when the session never learned the organization.** `apps/client/src/app/mailRuntimes.ts:170`: reload offline with a restored session and an earlier persistent store on disk, `GET /v1/me` fails, then Sign out; `stop('signOut')` neither opens nor wipes the store, leaving cached mail and keys. Wipe the profile by its stored key or on next start, with a test. Kaynak: P8 faz review.
- [ ] **P8.36 — Offline sign-out leaves the cache of profiles opened before the record existed.** `apps/client/src/app/mailRuntimes.ts:207`: `profiles.organizations()` is empty for a pre-record profile, so offline sign-out wipes nothing; reconcile unrecorded profiles at start-up or wipe them on sign-out, with a test. Kaynak: P8 faz review.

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
- [x] **P10.12 — Worker runs classification and `box.rescore` jobs.** P10.04 built the service pass (`Service::rescore_smart_box`, bounded, partial coverage) and enqueues low-priority `box.rescore` jobs, but no worker claims them and no production `BoxScorer` exists (transient body fetch → state → model pool background lane → calibration), so coverage stays partial. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1012).
- [x] **P10.13 — Push registration API, real Web Push sender, client wake-up.** P10.08 built delivery (`events::push`: opaque wake-up, previews by consent, encrypted subscriptions, mock gateways) and `Service::register_push` / `unregister_push` / `set_push_previews`, but no REST façade or client uses them. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1013).
- [x] **P10.14 — Bilinen sorun: Smart Boxes and Screener have no shipped entry point.** `apps/client/src/features/boxes/SmartBoxes.tsx:46`: SmartBoxes, Screener and the P10.07 action views (`actionViews`) are not wired into the app shell or navigation, so users cannot reach them in the running client; wire them with a test. Open after 1 fix round (major, P10-R1-3). Kaynak: P10 faz review.
- [x] **P10.15 — Clearing one sender override must not clear its opposite.** `backend/crates/decision-engine/src/overrides.rs:641`: with `screener_deny` set, `screener_allow` + `clear` deletes by family and removes the Deny; delete by kind (P10-R0-9). Kaynak: P10 faz review.
- [x] **P10.16 — Concurrent first push registrations must recover from the insert race.** `backend/crates/events/src/push.rs:496`: the losing insert violates the pair constraint and aborts the PostgreSQL transaction, so the winning-row lookup fails; use a savepoint or ON CONFLICT (P10-R0-10). Kaynak: P10 faz review.
- [x] **P10.17 — An exact threshold score must match a Smart Box.** `backend/crates/decision-engine/src/boxes.rs:113`: a score of 0.9000 stored as f32 widens to ~0.899999976 and fails `>= 0.9` (f64); compare on the stored precision (P10-R0-11). Kaynak: P10 faz review.
- [x] **P10.18 — Classification pass must not outrun the account lease.** `backend/bin/worker/src/decide.rs:500`: `run_classification` (up to 50 messages, 10s wait each, stale `now_ms` fence) can run for minutes and delay sends and actions while the 90s lease expires; bound the pass by time and renew the lease (P10-R0-3). Kaynak: P10 faz review.
- [x] **P10.19 — A model mismatch must not requeue `box.rescore` forever.** `backend/bin/worker/src/decide.rs:387`: `PoolBoxScorer` reports the pool's `model_version` but `rescore_smart_box` compares the service's `active_model`; on a mismatch every commit is Discarded, `stale > 0` counts as progress and `yield_job` loops forever; fail the job or end it on no real progress (P10-R0-4). Kaynak: P10 faz review.
- [ ] **P10.20 — Do not leave deferred messages queued in the model pool.** `backend/bin/worker/src/decide.rs:675`: all candidates are submitted before answers are awaited, so messages dropped at the time budget still run in the pool for nobody and are resubmitted next cycle; submit lazily or cancel abandoned tickets (P10-R1-1, minor). Kaynak: P10 faz review.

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
- [x] **P12.10 — Schedule send in the composer, reminders in the app shell, reminder push.** P12.04 built `/v1/reminders`, working hours, `GET /v1/sends/scheduled`, the due pass and the client panel (`features/reminders`, `reminders` prop of the workspace), but the composer has no send-time choice, the app shell does not mount the `reminders` prop, and the account worker calls `reminders::fire_due` with no push gateway. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1210).
- [x] **P12.11 — Settings: BYOK keys and account export/delete.** P12.05 built Settings over the existing endpoints; BYOK has only the service layer (`Service::put_byok_key` / `list_byok_keys` / `revoke_byok_key`, P13.04) and account export / deletion have no endpoint. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1211). Kritik yol.
- [x] **P12.13 — Mount Settings in the app shell (ADR-0020).** The signed-in shell opens Settings with the production sources, the local store opened per ADR-0022, and every delivered section covered by component and axe tests. Full text: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1213).
- [x] **P12.12 — Other preset: autodiscovery + manual settings.** Backend endpoint running `provider_presets::discover` (real SRV/MX lookup, guarded JMAP probe); manual host/port/security in the connect contract, stored per account and used by the worker are done in P8.25 (`servers`); client "Other" step shows the result (confirmations) instead of the P12.06 "not available yet" note. Kaynak: P12.06, ADR-0021. Kritik yol.
- [x] **P12.14 — Android journey in `verify:smoke mobile` (ADR-0023).** Optional mode: debug-only WebView-debuggable Capacitor build, backend over `adb reverse`, the P12.09 journeys in the app's WebView; FAIL with the reason when no device; never a merge gate. Kaynak: P12.09. Done 2026-12-17: PASS on an API 35 emulator; found and fixed the Keystore plugin-proxy hang (`MobileKeyStore`).
- [x] **P12.15 — Reset the swipe flag on pointer down.** A recognised swipe leaves `swiped.current` true because touch devices fire no click after a 64 px drag, so the next tap in the list pane is swallowed (`apps/client/src/features/commands/useWorkspaceCommands.tsx:144`); reset it in `onPointerDown`, with a regression test (swipe, then tap another row). Kaynak: P12 faz review.
- [x] **P12.16 — Guard delayed sign-out against a newer session.** A slow revoke's `.finally(() => ending?.tokens.signOut())` runs the old `onSignedOut` closure that nulls `session.current` and the signed-in state, dropping a session started after sign-out (`apps/client/src/app/App.tsx:236`, closure at 133-136); make the closure act only while its own session is current, with a test (slow revoke, sign in again). Kaynak: P12 faz review.
- [x] **P12.17 — Narrow the P12.06 step text to its delivered scope.** The P12.06 step list in `TODO.md:569` still names "Other IMAP/JMAP with autodiscovery" while the box is `[x]`; reword it to the delivered steps and point the Other part at P12.12 and ADR-0021. Kaynak: P12 faz review.
- [x] **P12.18 — Threading headers in replies.** A Reply / Reply all / Forward draft carries `In-Reply-To` and `References` of the original: the backend does not keep RFC Message-IDs, so the draft request names the original by its canonical message ID and the backend reads the original's `Message-ID` / `References` from the provider transiently when composing (I-06: nothing stored); OpenAPI additive field, client `reply` context passes it; plus a Stalwart JMAP contract check that a submitted draft's `Bcc` reaches only the envelope (the IMAP/SMTP path already strips it, `provider_imap::smtp`). Kaynak: P12.01. Kritik yol.
- [x] **P12.19 — Composer attachments.** Attach files in the composer (size against the mailbox limit, `composer/size.ts`), carried to the provider draft as MIME parts transiently (I-06: no attachment stored by the backend; streaming upload in `contracts/openapi.yaml`), forwarded originals keep their parts on the user's choice; offline the parts stay in the sealed local draft. Kaynak: P12.01. Kritik yol.
- [x] **P12.20 — Rich text composer (ADR-0004, Lexical).** The Lexical editor (pinned version, its own chunk, NOTICE entry) behind the existing paste policy (`composer/paste.ts`), `cid:` inline images, `dir="auto"` on outgoing blocks, plain-text alternative; the draft request gains an HTML part composed as `multipart/alternative`; quoted history stays outside the editable document; typing-latency check per G-04. Kaynak: P12.01. Bağımlılık: P12.19.
- [x] **P12.21 — From aliases (owner decision KR39).** JMAP identities (`Identity/get`) offered automatically, user-declared aliases for IMAP/SMTP accounts, each verified once (test submission / provider acceptance) before use; ADR (alias store, verification flow) + OpenAPI + a Settings entry + a From picker in the composer. Kaynak: P12.01, KR39. Kritik yol.
- [x] **P12.22 — Ignore a stale autodiscovery response after the address changed.** `apps/client/src/features/onboarding/ConnectMailbox.tsx:324`: Continue starts discovery for a@old.example, the email field stays editable, the user changes it to b@new.example, then the first response fills the form with old.example's servers (no confirm tick) and `submit` sends the new address plus password there; drop a response whose address no longer matches (request counter or AbortController), with a test. Kaynak: P12 faz review.
- [x] **P12.23 — Revoke sessions on every repeat account-deletion request.** `backend/crates/service/src/privacy.rs:307`: the `deletion_jobs` row commits before `revoke_everywhere`, which runs only when `new == true`; if the revoke fails the call answers 500, the retry finds the open job, answers 202 with `sessions_revoked: 0` and the other sessions stay signed in; revoke on every call while a request is open, with a test (failed revoke, retry). Kaynak: P12 faz review. Kritik yol.
- [x] **P12.24 — Keep Bcc recipients when an agent updates a draft.** `backend/crates/agent-api/src/mcp.rs:464`: `From<Content> for DraftContent` sets `bcc: Vec::new()` and `Service::update_draft` replaces the whole provider message, so an agent update silently drops the member's blind recipients; carry the existing Bcc over (or refuse updates to drafts that have one), with a test. Kaynak: P12 faz review. Kritik yol.
- [ ] **P12.25 — Keep the provider revision after a failed attachment upload.** `apps/client/src/composer/autosave.ts:117`: `updateDraft` advances the server to revision 2, then `addDraftAttachment` fails (503/network) and the catch returns revision 1, so the next autosave sends base_revision 1, gets 409 and `Composer.tsx:825` stops provider autosave with a false conflict notice; return the advanced revision, with a test. Kaynak: P12 faz review.
- [ ] **P12.26 — Show and allow removing kept original attachments on a reopened forward draft.** `apps/client/src/features/mail/Composer.tsx:189`: a reopened draft (draft set, reply undefined) has no `originalFiles`, so `AttachmentControls` hides entries with `x.original` while they stay in `attachments` and are sent; list them with a remove control, with a test. Kaynak: P12 faz review.
- [ ] **P12.27 — Align the draft body cap with the inline-image limits.** `backend/crates/server-api/src/http.rs:118`: `MAX_DRAFT_BODY` is 4 MiB while `service::drafts` and `store/drafts.ts` allow about 12.8-17.5 MiB of base64 inline parts, so 16 inline PNGs (~250 KiB each) get 400 and the pending send fails permanently; raise the cap for draft routes or lower the inline limits, with a test. Kaynak: P12 faz review.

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
- [x] **P13.11 — Raise the body limit on `POST /v1/ai/requests` to fit `MAX_DRAFT_CHARS`.** `backend/crates/server-api/src/http.rs:2055`: the route inherits the 64 KiB `MAX_BODY`, so a contract-valid 65,536-char or ~33,000-char multi-byte Turkish draft gets 400 `bad_request` before validation; add a route-specific `DefaultBodyLimit` with a test. Kaynak: P13 faz review (P13-R0-5).
- [x] **P13.12 — Record `policy_version` in the audit row when org AI policy denies.** `backend/crates/service/src/ai_requests.rs:415` (and `ai_search.rs:233`): revision is read only from `result.as_ref().ok()`, so a denied request under `ai_models` revision 3 is audited with `policy_version = NULL`; take it from the evaluated `policy.refs()` with a test. Kaynak: P13 faz review (P13-R0-6).
- [x] **P13.13 — Stop an unclosed `<name` in prose from widening guard false positives.** `backend/crates/ai-gateway/src/guard.rs:209`: "If x<y then set data = 5" enters `State::Tag` with no `>` and a later `data=`/`src=`/`style=`/`on*=` anywhere rejects the candidate; bound the tag state (fail-closed stays) with a test. Kaynak: P13 faz review (P13-R1-1).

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
- [x] **P14.11 — Audit agent calls as the agent.** P14.02 runs agent requests through the shared service methods, whose audit events still record `AuditActor::User` (the grant's member); record `AuditActor::Agent(grant)` for every audited call an agent makes (one helper from `service::agents::current_agent`), with a test per audited endpoint. Kaynak: P14.02. Kritik yol.
- [x] **P14.12 — MCP OAuth, stdio, 2 tools.** OAuth code flow + consent REST, `mcp-stdio`, `mail.accounts.list`/`.webhooks.create`; UI → P14.19, 6 tools → P14.20. Kritik yol.
- [x] **P14.13 — Wire webhook delivery and the remaining emitters.** Composition root (webhook root key file, guarded transport, delivery loop) and `message.*`/`thread.*`/`account.*`/`box.updated` events via `webhooks::emit_event`, with tests. Kaynak: P14.05. Kritik yol.
- [x] **P14.14 — Enforce body/raw scopes for agent context and AI.** `POST /v1/context`, `mail.context.get`, `createAiRequest` and `aiSearch` check only one `x-scope`; require `mail:context` plus `mail:metadata`/`mail:body`/`mail:raw` per representation (and a body scope for AI), with a test per representation. Kaynak: P14 faz review (P14-R0-1, `backend/crates/tenancy/src/scopes.rs:118`). Kritik yol.
- [x] **P14.15 — Gate agent trash/move behind `mail:delete` or approval.** `createAction` trash/move runs on `mail:modify` with no approval (up to 100 messages), against I-08; require the high-risk `mail:delete` scope plus approval, or drop those kinds for agents, with a test. Kaynak: P14 faz review (P14-R0-2, `backend/crates/tenancy/src/scopes.rs:141`). Kritik yol.
- [x] **P14.16 — Key the approval recipients and payload hashes.** `recipients_hash` and `payload_hash` are unkeyed SHA-256, against the keyed-hash rule in data-model.md; use a per-tenant keyed hash like `keyed_lookup_hash`, with a migration-safe test. Kaynak: P14 faz review (P14-R0-3, `backend/crates/service/src/approvals.rs:176`).
- [x] **P14.17 — Isolate webhook delivery failures per row.** `deliver_due_webhooks` aborts the claimed batch on the first `deliver_one` error, leaving the rest `delivering` with attempts spent; record the failure on that row and continue, with a corrupt-`url_enc` test. Kaynak: P14 faz review (P14-R0-4, `backend/crates/service/src/webhooks.rs:744`).
- [x] **P14.18 — REST surface: mail, events.** Folders, messages, threads, events; tenancy → P14.25. Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1418). Kaynak: P14.01. Kritik yol.
- [ ] **P14.19 — MCP consent screen (EN+TR).** Web route at `TOWHOM_MCP_CONSENT_URL` (`request` kept across sign-in) over `getMcpAuthorization`/`decideMcpAuthorization`: client name (unverified), redirect host, scopes (high-risk marked), mailboxes, expiry, approve/deny → redirect; component tests. Kaynak: P14.12.
- [ ] **P14.20 — Remaining MCP tools.** `mail.messages.list`/`.get`, `mail.threads.get`, `mail.events.list` over P14.18 REST, `mail.attachments.get`, `mail.messages.reply` (threaded reply draft + approval); cross-tenant tests. Kaynak: P14.12. Bağımlılık: P14.18. Kritik yol.
- [ ] **P14.21 — Revoke a removed member's grants, agent tokens and webhook endpoints.** `DELETE /v1/memberships/{id}` only sets `status='removed'` (`service/src/memberships.rs:407`), so a re-invite of the same row restores old account grants, unrevoked agent grants and webhook endpoints; revoke them at removal (or re-invite), with a test. Kaynak: P14 faz review (P14-R1-1).
- [ ] **P14.22 — Stop webhook_events growth for tenants without endpoints.** `emit()` always inserts (`storage/src/webhook_outbox.rs:187`) and nothing prunes `webhook_events`/`webhook_deliveries`; skip the insert when no enabled endpoint subscribes and add a retention job, with a test. Kaynak: P14 faz review (P14-R1-2).
- [ ] **P14.23 — Bound unauthenticated /oauth/authorize pending store abuse.** Anyone can fill the 10,000-entry pending store (`service/src/mcp_oauth.rs:390`) and 503 every MCP consent; add per-IP/client rate limiting or per-source caps, with a test. Kaynak: P14 faz review (P14-R1-3).
- [ ] **P14.24 — Keep the MCP pending request on a recoverable grant failure.** `decide_mcp_authorization` removes the pending request (`service/src/mcp_oauth.rs:492`) before `create_agent_grant` (line 514), so a 404/400/transient error forces a full OAuth restart; validate or restore before consuming, with a test. Kaynak: P14 faz review (P14-R1-4).
- [ ] **P14.25 — REST surface: organizations, teams, mailbox grants, policies.** OpenAPI + clients, audited; scope + cross-tenant tests each. Detail: [docs/todo/open-detail.md](docs/todo/open-detail.md#p1425). Kaynak: P14.18. Kritik yol.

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
- [x] **P15.09 — Idempotent send replay skips the abuse check.** `send_draft` (`backend/crates/service/src/drafts.rs:767`) calls `abuse_check(Send)` before the send port's idempotency lookup, so a replay with the same Idempotency-Key consumes the sends/burst counters and can return `429` instead of the original operation; run the check only for a new attempt, as `connect_account` does, with a test first. Kaynak: P15 faz review.
- [x] **P15.10 — Writer for account_standing.** Nothing sets `verified_at` or `risk_hold_at` (`backend/migrations/20261216120000_account_standing.up.sql:9`; only the read in `service/src/abuse.rs`), so `require_verified_account=true` refuses every connect and send with `403 scope_required`; add the verification and risk-hold writer (operator tooling or verification flow) before the control can be enabled. Kaynak: P15 faz review.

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
- [ ] ⛓P16.01,P16.16,P16.17 **P16.04 — Fresh self-host e2e.** Clean compose up → official web client + Electron sign in, connect Stalwart, read, send; in `verify:smoke`. On top of P16.16/P16.17: compose overlay (test identity provider, Stalwart with a test-CA certificate, provisioning, a seeded message), web + Electron spec (towhom:// deep link, `app://towhom` CORS origin), `infra/smoke/run.sh` step. Since P16.10 the first sign-in of the fresh stack must present the `TOWHOM_BOOTSTRAP_CODE` that `migrate` prints (Setup code field / `bootstrap_code`).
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
- [ ] **P16.15 — Worker passes backend paths through.** `appShellWorker.ts:24,106` excludes only `/api/`; `/v1`, `/mcp`, `/health`, `/.well-known/` navigations get the cached `/` shell on 5xx/offline instead of the real error; exclude them too, with a test. Kaynak: P16 faz review.
- [ ] **P16.16 — Operator private-network allow list for egress.** `TOWHOM_EGRESS_PRIVATE_ALLOW` (CIDRs) read by api and worker; `EgressPolicy::self_hosted()` today opens no private network, so the SSRF guard refuses a mail server inside the compose network; fix the worker doc comment that claims the opposite; tests (allowed CIDR reaches, others still refused). Kaynak: P16.04 split (2026-12-17). Kritik yol.
- [ ] **P16.17 — Operator CA files for mail and OIDC.** `TOWHOM_MAIL_CA_FILE` (api + worker, IMAP/SMTP/JMAP via `TlsTrust::with_root`) and `TOWHOM_OIDC_CA_FILE` (api, `HttpsIdentityProvider` token endpoint + JWKS); added to the public roots, never replacing them; no plaintext mode; tests. Kaynak: P16.04 split (2026-12-17). Kritik yol.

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
- [ ] **P17.03 — Privacy lifecycle (E08).** Export, `DELETE /v1/me`, deletion jobs, consent records, §9.2 retention, disconnect cascade; full leak scan incl. backups. P12.11 records the requests (`deletion_jobs`, target `user`) and revokes sessions; the erase runner, its organization handling and sign-in while a request is pending are here.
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
