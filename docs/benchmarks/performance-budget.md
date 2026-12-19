# Performance budget

> Last updated: 2026-12-19 — P17.13, P17.12
> Source: blueprint §16.1, E19 · Owner of: client and backend latency/memory/stability targets, reference devices, benchmark recording rules, the mobile performance gate, the regression rule, the E19 coverage registry and the release gate

**Status: every value on this page is a [TARGET].** No target has been measured on a reference device yet; which
metric is measured where: [E19 coverage](#e19-coverage-and-release-gate).
The first spike measurements (Android emulator, not a reference device) are in
[G-01 mobile scroll and start-up](g01-mobile-scroll-startup.md) and, for the iOS simulator and macOS
Electron, the [G-01/G-02 Apple run kit](g01-apple-run-kit.md); the client list, open, search and frame metrics on
the development host (not a reference device) in [client performance benches](client-perf.md); the backend metadata
API and decision-runtime load runs on the development host in [load and chaos](load-and-chaos.md); web cold load, web/desktop
warm start and Electron memory on the development host in [start-up and desktop memory](startup-memory.md); measured results are
recorded under `docs/benchmarks/` and in the relevant ADR, never on this page.

## Targets

**[TARGET]**, none measured on a reference device.

| Metric | Proposed p95 target | Measurement scope |
|---|---:|---|
| Warm local inbox list | ≤ 50 ms | 100k cached metadata rows, first visible rows |
| Open locally cached message | ≤ 100 ms | realistic sanitized HTML including layout |
| Local simple search | ≤ 100 ms | 100k indexed messages, top 50 |
| Local complex search | ≤ 300 ms | 1M indexed corpus (desktop), filters, pagination |
| Web first load to interactive (cold, no cache) | ≤ 2.5 s | broadband, mid-range laptop; code-split entry bundle budget enforced in CI |
| Web/desktop warm start to cached inbox | ≤ 1 s | service worker / packaged app |
| Mobile warm start to cached inbox | ≤ 800 ms | mid-tier Android and supported older iPhone |
| UI frame time | ≤ 16.7 ms at 60 Hz | scroll, select, keyboard navigation; 120 Hz tracked separately |
| Optimistic action feedback | ≤ 50 ms | excludes provider confirmation |
| Typing latency in composer | ≤ 30 ms | reply to a thread with very large quoted history |
| Backend metadata API | ≤ 150 ms | same region, excludes provider calls |
| Decision model end-to-end after body available | ≤ 250 ms | normal load including queue and DB |
| Provider change → classified | ≤ 5 s | IDLE/EventSource-capable provider; polling providers reported separately |
| Desktop idle / active memory | ≤ 300 MB / ≤ 500 MB | Electron process tree, realistic thread + composer |
| Stability | ≥ 99.9% crash-free sessions | opt-in aggregate |

These are engineering targets, not warranties.

"Enforced in CI": in this project such checks run in the local K2 gate (`verify:batch`) and manually
dispatched self-hosted CI — see [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md) (I-18).

**Entry bundle budget (P4.10).** `npm run bundle:check` (K2, after the client build) fails when the gzip size
of what `apps/client/dist/index.html` loads up front (module script, modulepreload, stylesheet) exceeds
`bundle.maxEntryGzipBytes` in `infra/supply-chain.json`: **[TARGET] 170000 bytes**, the commonly used critical-path
budget for a mid-range phone. It is a ceiling, not a measurement; first value 67658 bytes (2026-12-09, empty
start page with React).

<sub>Blueprint §16.1</sub>

## Reference devices

- Apple Silicon Mac
- Typical Windows x64 8/16 GB
- Typical Linux x64 8/16 GB
- Mid-range Android
- Supported older iPhone
- Current Chrome, Safari and Firefox

<sub>Blueprint §16.1</sub>

## Benchmark recording rules

Every benchmark records:

- CPU;
- OS;
- build;
- power mode;
- corpus;
- cold/warm cache;
- network;
- background work.

<sub>Blueprint §16.1</sub>

## Mobile performance gate

Because one web codebase must feel native on phones, the mobile list-scroll and start-up budgets are a
Feasibility-phase (blueprint P0) gate — gate G-01 in the
[implementation plan](../reference/implementation-plan.md). The related risk is in the
[risk register](../reference/risks.md).

<sub>Blueprint §16.1</sub>

## Regression rule

Regressions block release once a baseline exists. Until a baseline is measured there is nothing to regress
against.

Client baseline (P11.10): the warm list, open, search and scroll-frame metrics have a development-host baseline in
`apps/client/e2e/perf-baseline.json`; `verify:smoke` fails when a metric's median exceeds it × 2 + 5 ms (scaled by a CPU-calibration load factor), and fails on
the budgets above only on a reference-device run (`PERF_ENFORCE_BUDGET=1`, TODO P17.14) —
[client performance benches](client-perf.md#gate).

<sub>Blueprint §16.1</sub>

## E19 coverage and release gate

[`infra/perf/budget.json`](../../infra/perf/budget.json) (P17.02) lists every target above with its bench, its record
source and the open follow-ups; `npm run perf:check` (`infra/scripts/perf_budget.py check`, proof
`infra/scripts/test_perf_budget.py`, run by `gates:test`) fails when a target row here has no entry or a different
target or scope, a bench file is missing, a client budget differs from `apps/client/e2e/perf-gate.ts`, or a follow-up
is not an open task or manual row. Status per metric:

| Status | Meaning | Metrics |
|---|---|---|
| gated | a bench records it with the recording-rule setup; the release gate requires a passing record | warm list, open cached message (`openCached`, `openHtml`), simple and complex search, frame time — client benches on four surfaces; web first load (`coldLoad`, three browsers), web/desktop warm start (`warmStart`, Chromium, Firefox, Electron) and desktop idle/active memory (`memoryIdle`, `memoryActive` in MB, Electron) — start-up benches (P17.12); backend metadata API — `load_api.metadata`; provider change → classified (Stalwart IMAP IDLE and JMAP push through the worker and the decision runtime; polling reported separately, not judged) — `load_classified.change` (P17.13) |
| asserted | a K2 or smoke test fails over the budget; no release record, so `--final` does not accept it | optimistic action feedback (UX e2e), composer typing (jsdom), decision end-to-end (runtime with a test double) |
| pending | not measured yet | mobile warm start (MV-07, MV-01); stability (P17.09 staged beta) |

Gated client metrics still owe the reference-device run (P17.14: budgets enforced, Safari's warm start, memory on the
Apple Silicon Mac and Windows) and the mobile part (MV-07). A metric measured in another unit names its budget per
measurement (`budgets`, e.g. `{"memoryIdle": 300, "memoryActive": 500}` with `unit` MB); `perf:check` compares them
and each start-up metric's surfaces with `STARTUP_BUDGET` / `STARTUP_SURFACES` of `perf-gate.ts`.

**Release gate.** On the tagged commit, after the client benches and the backend load suite ran:

```bash
npm run -s perf:release -- --client-results apps/client/test-results --load-log load.log --out perf-report.json
```

`apps/client/test-results` then holds `perf-<surface>.json` of the client benches (under `perf/`) and
`startup-<surface>.json` of the start-up benches (under `startup/`; P17.12; both commands are in the registry). Each
config writes to its own subdirectory because Playwright clears a run's output directory when it starts. `load.log` is the output of the load command in the
registry (`LOAD_RECORD` lines): both `load.commands` (`load_api` and, P17.13, `load_classified`) into one log or one `--load-log` each. The gate fails on any client
verdict that failed (regression, or budget with `PERF_ENFORCE_BUDGET=1`), a missing surface (a start-up record is required for every surface the registry's `startup.surfaces` names, and a
verdict of each start-up metric on each of its surfaces), a corpus other than
100 000 rows (start-up: a cached inbox other than the registry's `startup.messages`), a record without one of the eight recording fields, a client or backend record of another commit or with local
changes (the backend `LOAD_RECORD` carries `setup.build`: the checkout read before the API process starts, `unknown (…)` when the checkout changed during the run or `towhom-api` is older than one of its sources), a backend record of another metric (each `LOAD_RECORD` names the registry `id` it measures in `metric`; `perf:check` also refuses one load suite or client metric as the record of two metrics), a backend p95 over its budget or a missing backend record. It writes `perf-report.json` either way;
`release.py assemble --perf-report` refuses a release without a passing report of the same commit and ships it in the
release directory ([release contents](../self-hosting/distribution.md#release-contents)).

**Unmeasured is not passed.** The report lists every pending metric under `unmeasured` (and the PASS line names
them): a beta release may ship with pending metrics, the E19 verdict may not. `perf:release -- … --final` fails while
any metric is pending or only asserted (an asserted metric has no release record of the commit, so it is no E19
evidence until it is gated); P17.10 judges E19 with `--final`, so E19 passes only once P17.14, MV-07, P9.10
and P17.09 have measured every §16.1 metric with recorded setup (P17.12 gated the start-up and memory metrics, P17.13 provider
change → classified).
