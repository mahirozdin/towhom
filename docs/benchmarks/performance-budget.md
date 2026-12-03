# Performance budget

> Last updated: 2026-12-03 — P0.02
> Source: blueprint §16.1 · Owner of: client and backend latency/memory/stability targets, reference devices, benchmark recording rules, the mobile performance gate, the regression rule

**Status: nothing on this page has been measured.** Every value below is a **[TARGET]**, all unmeasured. No
benchmark has been executed for ToWhom yet; measured results will be recorded under `docs/benchmarks/` and in
the relevant ADR once they exist.

## Targets

**[TARGET], all unmeasured.**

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

<sub>Blueprint §16.1</sub>
