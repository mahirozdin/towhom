# Performance budget

> Last updated: 2026-12-18 — P17.01
> Source: blueprint §16.1 · Owner of: client and backend latency/memory/stability targets, reference devices, benchmark recording rules, the mobile performance gate, the regression rule

**Status: every value on this page is a [TARGET].** No target has been measured on a reference device yet.
The first spike measurements (Android emulator, not a reference device) are in
[G-01 mobile scroll and start-up](g01-mobile-scroll-startup.md) and, for the iOS simulator and macOS
Electron, the [G-01/G-02 Apple run kit](g01-apple-run-kit.md); the client list, open, search and frame metrics on
the development host (not a reference device) in [client performance benches](client-perf.md); the backend metadata
API and decision-runtime load runs on the development host in [load and chaos](load-and-chaos.md); measured results are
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
the budgets above only on a reference-device run (`PERF_ENFORCE_BUDGET=1`, TODO P17.02) —
[client performance benches](client-perf.md#gate).

<sub>Blueprint §16.1</sub>
