# Client performance benches

> Last updated: 2026-12-10 — P11.10
> Source: [performance budget](performance-budget.md) (blueprint §16.1), TODO P11.10, E19 in the [acceptance matrix](../quality/acceptance-matrix.md) · Owner of: the client bench scenarios, their setup, the regression gate and its baseline, and the bench numbers measured on the development host

**Question:** with 100,000 messages in the local store, how fast are the warm inbox list, opening a cached and an
uncached message, a simple and a complex local search, and one scroll frame of the list, on every surface — and does a
change make them slower? The budgets are the [TARGET] p95 values of the [performance budget](performance-budget.md);
this page holds measurements, never targets.

## Setup

- Harness: [`apps/client/e2e/harness/perf.tsx`](../../apps/client/e2e/harness/perf.tsx). The real `MailWorkspace`
  (search on, actions off) over the real store Worker, in an in-memory profile so every run starts from the same
  state. Seeded through the Worker protocol: **100,000 synthetic messages** (English + Turkish words, deterministic
  generator, never real mail) in one live mailbox, inbox + archive (every tenth message archived), each with a sealed
  envelope indexed for search, half classified Important, 30 % unread, 20 % with attachments; a cached body (plain
  text) on the even messages among the newest 400. Seeding takes 2–5 minutes per surface (it is not measured); the four-surface run takes about 17 minutes.
- Bodies the device has not cached come from an in-page source that answers at once with the golden-corpus
  newsletter ([`tests/html-corpus/corpus.ts`](../../tests/html-corpus/corpus.ts)): the open measures caching, sanitizing
  and laying out realistic HTML, not the network. No backend; the server search is unavailable.
- Measured in the page with `performance.now()` (no protocol round trip inside a measurement), 1280 × 900 viewport,
  two warm-up runs per metric, then the samples below. A measurement ends in the animation frame in which the result is
  in the DOM ([`apps/client/e2e/perf-support.ts`](../../apps/client/e2e/perf-support.ts)).

| Metric | What is timed | Samples | [TARGET] p95 |
|---|---|---:|---:|
| `list` | click a view or folder (archive ↔ All Inbox / Important / provider inbox) → its newest rows in the DOM | 20 | 50 ms |
| `openCached` | click a row whose body is cached → its body frame loaded | 24 | 100 ms |
| `openHtml` | click a row without a cached body → HTML fetched (instant), cached, sanitized, laid out in the sandboxed frame | 24 | 100 ms |
| `searchSimple` | submit one word (EN/TR, with folding) over the 100k index, top 50 → results + coverage line | 20 | 100 ms |
| `searchComplex` | word + from + unread + date range + mailbox + folder → results + coverage line | 12 | 300 ms |
| `frame` | one scroll step (2 rows): scroll event → new window rendered and laid out (main-thread work of a frame) | 150 | 16.7 ms |

Not covered here: the complex-search scope of the budget is a **1M-message desktop corpus**; seeding 1M through the
Worker protocol would take over 20 minutes per surface, so `searchComplex` runs on the 100k corpus — the 1M
measurement belongs to the reference-device run (TODO P17.02). Keyboard navigation frames and the 120 Hz track are not
measured. Mobile surfaces (Android WebView, iOS) are not part of this bench: [G-01](g01-mobile-scroll-startup.md) and MV-07.

## Gate

[`apps/client/e2e/perf-gate.ts`](../../apps/client/e2e/perf-gate.ts) (unit tests: `apps/client/tests/perf-gate.test.ts`):

- **Regression:** a metric fails when its **median** is over the surface's baseline median × load factor × 2 + 5 ms
  ([`apps/client/e2e/perf-baseline.json`](../../apps/client/e2e/perf-baseline.json)). A surface or metric without a
  baseline fails. The median, not the p95: on the shared development host the tail follows the host's load (the same
  code gave a Chromium `list` p95 of 37 ms and of 248 ms in two runs), the median follows the code.
- **Load factor:** a fixed main-thread workload (build, sort and serialize 40k records) is timed three times before
  and after each scenario group; the factor is this run's calibration median over the baseline run's, never below 1.
  Without it the median gate failed unchanged code: a gated run right after the first baseline went from load average
  ~30 to 57 (Firefox) and 123 (Electron) and their open/search medians doubled. A quieter host never tightens the
  limit; a real 2× slowdown of the code under the same load still fails.
- **Budget:** every run records each p95 against its [TARGET] budget (`overBudget` in `perf-<surface>.json`); it fails
  the run only with `PERF_ENFORCE_BUDGET=1`, i.e. on a reference device (TODO P17.02). The development host is not a
  reference device ([recording rules](performance-budget.md#benchmark-recording-rules)).
- The baseline (per surface: calibration median, then median and p95 per metric) changes only by an explicit run with `PERF_RECORD_BASELINE=1` whose numbers are reviewed and recorded
  here; a baseline is never rewritten by a normal run.

## Commands

| Step | Command (from `apps/client`, with a Vite server on `SMOKE_WEB_URL`) |
|---|---|
| Gate on four surfaces (also step 4c of `verify:smoke`) | `SMOKE_WEB_URL=<url> node_modules/.bin/playwright test -c playwright.perf.config.ts` |
| Record a new baseline | `PERF_RECORD_BASELINE=1 SMOKE_WEB_URL=<url> node_modules/.bin/playwright test -c playwright.perf.config.ts` |
| Reference device: also fail on the budget | `PERF_ENFORCE_BUDGET=1 …` |
| Quick development run (smaller corpus, never gated or recorded) | `PERF_ROWS=5000 …` |

Each run writes `perf-<surface>.json` (setup + median/p95/max + verdicts) to its output directory and prints one
`perf <surface>` line.

## Environment

| Field | Value |
|---|---|
| Host | Intel Xeon W-2295 (20 logical CPUs), 40 GB RAM, Linux 7.0.0-38 (Ubuntu), mains power (no battery reported) |
| Runtimes | Chrome for Testing 156.0.8078.4 headless; Firefox 157.0 headless; WebKit 27.2 (Playwright build, headless); Electron 45.6.1 under Xvfb (`--no-sandbox`) |
| Build | P11.10 working tree on 668b91f; Vite dev server for the browsers, Vite test build for Electron |
| Corpus / cache | as in Setup; warm in-memory store |
| Network | none |
| Background work | shared host, not controlled: load average 40–65 during the baseline and gate runs |

## Results (2026-12-10, development host, not a reference device)

Baseline run (`PERF_RECORD_BASELINE=1`, the numbers in `perf-baseline.json`), median / p95 in ms. **Bold** = p95 over
the [TARGET] budget. Calibration = median of the CPU calibration workload.

| Surface | `list` (50) | `openCached` (100) | `openHtml` (100) | `searchSimple` (100) | `searchComplex` (300) | `frame` (16.7) | Calibration | Load avg | Seed |
|---|---|---|---|---|---|---|---|---|---|
| Chromium 156 | 65.6 / **210** | 111.2 / **184** | 135.4 / **285.9** | 175.9 / **263.2** | 133.8 / **332.6** | 10.5 / **61.7** | 61.2 ms | 62 | 198 s |
| Firefox 157 | 45 / **183** | 133 / **408** | 181 / **1560** | 117 / **263** | 151 / **406** | 10 / **35** | 54 ms | 50 | 284 s |
| WebKit 27.2 | 24 / **161** | 51 / **105** | 83 / **140** | 159 / **367** | 85 / 154 | 10 / **43** | 49 ms | 40 | 144 s |
| Electron 45 | 40.9 / **236.1** | 83.4 / **167.2** | 120.6 / **204.3** | 177.6 / **511.3** | 128.4 / **866.9** | 5.7 / 14.6 | 74 ms | 45 | 126 s |

An earlier run of the same scenarios at load average 25–44 (before the calibration was added) gave medians about half as
high on Chromium and Firefox for open and list (e.g. Firefox `list` 22, `openCached` 72; Electron `openCached` 17.9):
the host load moves every number here.

**Gate runs (same day).** A normal gated run of all four surfaces right after the baseline passed (16.9 min, load
average 41–65; load factors Chromium 1, Electron 1, Firefox 1.22, WebKit 2.14; e.g. Chromium `list` median 65.5 ms
against a limit of 136.2 ms). **Red proof:** 150 ms of busy work added to the store's list queries (`listMessages`,
`listInbox`; reverted) → Chromium failed `list: regression: median 176.7 ms over baseline 65.6 ms × load 1 × 2 + 5 ms`.
With the delay in `listInbox` only, the run passed: `list` alternates folder and view switches, and the four folder
switches of every six set the median, so a regression of the view queries alone shows only in the tail. Before the load
factor existed, a gated run at load average 57–123 failed unchanged code on Firefox, WebKit and Electron.

**Reading.** On this loaded host most p95 values are over budget, and the simple-search **median** is over the 100 ms
budget on every surface (117–178 ms) — that part grows with the corpus, not with the host load (a 10k-message
Chromium run: 35 ms). Not yet profiled; candidates are the FTS match feeding a newest-first sort over all hits and
the per-mailbox coverage counts that each search reads over the whole mailbox. The budget work (search query and
coverage counts, list/open tails, scroll-frame tail in the browsers) is TODO P11.11; whether the budgets hold on reference devices is TODO P17.02.
