# Start-up and desktop memory benches

> Last updated: 2026-12-26 — P22.06, P20.03, P17.35, P17.26, P17.24 (reference-device run is TODO P17.14)
> Source: [performance budget](performance-budget.md) (blueprint §16.1), TODO P17.12, E19 in the [acceptance matrix](../quality/acceptance-matrix.md) · Owner of: the web cold-load, web/desktop warm-start and Electron memory benches, their setup, their regression gate and baseline, and the numbers measured on the development host

**Question:** how long does the web app take from a cold first load to being usable, how long does the web app or the
desktop app take from opening again to showing the cached inbox, and how much memory does the Electron process tree
hold idle and with a thread and the composer open — and does a change make any of them worse? The budgets are the
[TARGET] values of the [performance budget](performance-budget.md); this page holds measurements, never targets.

## Setup

- **Build.** Every spec builds its own Vite production build. The browsers
  ([`startup.spec.ts`](../../apps/client/e2e/startup.spec.ts)) build the shipped `index.html` beside the start-up harness
  as the web build ships it (no build-time backend: the same-origin `/api` prefix, the app-shell service worker
  `/sw.js` with its precache manifest); Electron ([`startup-electron.spec.ts`](../../apps/client/e2e/startup-electron.spec.ts))
  builds the harness for `app://towhom` and runs it in the shell's test entry, which starts the same `shell.cjs` (renderer
  sandbox, `app://` protocol, safeStorage key vault) the package starts — not the installer artifact (TODO P16.11).
- **Broadband profile** (browsers): a loopback server in
  [`startup-support.ts`](../../apps/client/e2e/startup-support.ts) serves the build with gzip and plays Lighthouse's
  desktop throttling: every request waits one 40 ms round trip, a new connection one more (its handshake), and every
  response body shares one 10 Mbit/s downlink. `index.html`, the harness page and `/sw.js` are `no-cache`, the hashed
  files immutable (the warm start's own server sends them `no-store`, see [Gate](#gate)); `/api` answers 503 (the start page's backend check is not part of being interactive). Electron loads
  from disk (`app://`), no network.
- **Harness** ([`e2e/harness/startup.tsx`](../../apps/client/e2e/harness/startup.tsx)): it starts the way the
  signed-in app starts — the store Worker with the surface's key store opening a **persisted** profile (OPFS), the
  app-shell worker registered through the surface adapter (web; Electron has none), the real `MailWorkspace` (search
  on). The first load of a profile seeds **5,000 synthetic messages** (English + Turkish words, deterministic, never
  real mail; threads of three, half Important, inbox + archive) through the Worker protocol: 1–3 minutes on OPFS, not
  measured, and before the cold loads since P17.26 (`verify:smoke` seeds all surfaces at once, then measures one at a time). Every body comes at once from the golden-corpus newsletter, so an open thread and a reply's quoted history
  hold realistic HTML.
- **Chromium's warm profile is on disk** (P17.35, [`warm-profile.ts`](../../apps/client/e2e/warm-profile.ts)). Chromium
  drops the OPFS directory of an in-memory profile (`browser.newContext`) after about ten minutes, while `localStorage` and
  the store key stay: a bench that waited longer for its turn opened an empty store, and the inbox mark never came. The wait
  causes it, not the load (a loaded host only waits longer). The context is therefore a persistent one on a new directory per
  run, and a store that is not on disk after seeding fails the run at once (`warmProfileGap`). Firefox stays in its own context.
- **Why a harness for the warm start.** The shipped app starts at a cached inbox only from the session record a real sign-in left
  (P20.03, [`sessionRecord.ts`](../../apps/client/src/session/sessionRecord.ts)), and the bench has no backend to sign in to; the harness is the
  signed-in start over the same store, worker and workspace. The cold load measures the shipped `index.html` itself.

| Metric | Surfaces | What is timed | Samples | [TARGET] p95 |
|---|---|---|---:|---:|
| `coldLoad` | Chromium, Firefox, WebKit | a new browser context per sample (no HTTP cache, worker or storage) loads `/` → the sign-in button "Continue in your browser" is in the DOM and enabled (until P22.06: the address field and its button), a frame painted it and the first task after that frame ran; from navigation start | 15 | 2.5 s |
| `warmStart` | Chromium, Firefox | the context that holds the worker and the store: close the tab, wait 1 s, open the harness in a new tab → the cached inbox's newest rows painted (same frame + task rule); from navigation start | 15 | 1 s |
| `warmStart` | Electron | relaunch the shell on the same profile → the cached inbox's newest rows painted; from just before the process is spawned (wall clock) | 10 | 1 s |
| `memoryIdle` | Electron | sum of the working sets of every process `app.getAppMetrics()` reports (browser, GPU, renderer, utility), inbox shown, 3 s with nothing happening; median of three readings 500 ms apart | 10 | 300 MB |
| `memoryActive` | Electron | the same after opening a message of a three-message thread (newsletter HTML in the sandboxed reader frame), Reply, expanding the quoted history and typing in the composer | 10 | 500 MB |

Two warm-up runs (launches) per metric are not kept. **Not covered here:** WebKit on Linux is WebKitGTK, which ships OPFS
switched off ([G-02](g02-local-store.md)): no persisted store, so no cached inbox to start into — the store fails to
open there (`UnknownError`), and Safari's warm start is the Apple Silicon Mac run (TODO P17.14). Mobile warm start is
MV-07 / MV-01. On Linux a process's working set counts the pages it shares with the other processes of the tree, so the
sum over-counts; the budget verdict belongs to the Apple Silicon Mac and Windows reference devices (TODO P17.14).

## Gate

The verdict is `judgeStartup` in [`apps/client/e2e/perf-gate.ts`](../../apps/client/e2e/perf-gate.ts) (unit tests:
`apps/client/tests/startup-gate.test.ts`), beside the list/open/search gate of the
[client performance benches](client-perf.md#gate):

- **Times** (`coldLoad`, `warmStart`): fail when the median is over the surface's baseline median × load factor × 2 + 5 ms
  ([`apps/client/e2e/startup-baseline.json`](../../apps/client/e2e/startup-baseline.json)); the load factor is the
  same in-page CPU calibration (timed before, between and after the scenarios) over the baseline run's, never below 1;
  a time over its limit gets one fresh second run, whose verdict stands.
- **Web warm start needs the app-shell worker** (P17.20, `warmStartWorkerGap`): a browser run whose worker did not
  register, or in which any measured warm start was not controlled by it, fails before any verdict (it timed another start).
- **…and its app-shell cache** (P17.22, `warmStartCacheGap`): a worker with a missing or empty precache manifest still
  registers and controls tabs but serves nothing, so each measured warm start must also get every build file it loaded
  from the `towhom-shell-*` cache (`appShellCacheProbe`; the report notes the hits, e.g. `90/90`); otherwise the run fails.
  A hit is answered from the cache, not only held by it (P17.24, `warmStartCacheProbe`): the warm start's server sends the
  build files `no-store`, so no HTTP cache keeps one, and notes each one it is asked for; a file the worker forwarded
  reaches that server and is a miss.
  Build files are what the page itself loaded (`warmStartBuildFiles`): Firefox's own `/favicon.ico` request for a page
  without an icon link is not one (the build ships no favicon; P17 review r1).
- **Memory** does not follow the host's CPU load: it fails over baseline × 1.25 + 25 MB, without a load factor and
  without a second run.
- A metric without a baseline fails. The p95 against the budget is recorded (`overBudget`) and fails the run only with
  `PERF_ENFORCE_BUDGET=1` (a reference device, TODO P17.14).
- Each run writes `startup-<surface>.json` (setup with the eight recording fields, raw samples, median/p95, verdicts,
  per-process-type memory) to its output directory and prints one `startup <surface>` line;
  `npm run perf:release` requires these records of the release commit for every surface of each metric
  ([release gate](performance-budget.md#e19-coverage-and-release-gate)).

## Commands

| Step | Command (from `apps/client`) |
|---|---|
| Gate on four surfaces (also step 4d of `verify:smoke`) | `node_modules/.bin/playwright test -c playwright.startup.config.ts` |
| Record a new baseline (reviewed change, numbers recorded here) | `PERF_RECORD_BASELINE=1 node_modules/.bin/playwright test -c playwright.startup.config.ts` |
| Reference device: also fail on the budget | `PERF_ENFORCE_BUDGET=1 …` |

## Environment

| Field | Value |
|---|---|
| Host | Intel Xeon W-2295 (24 logical CPUs), 40 GB RAM, Linux 7.0.0-48 (Ubuntu), mains power (no battery reported) |
| Runtimes | Chrome for Testing 156.0.8078.4 headless; Firefox 157.0 headless; WebKit 27.2 (Playwright build, WebKitGTK) headless; Electron 45.6.1 under Xvfb (`--no-sandbox`) |
| Build | P17.12 working tree on 7820a13 (Vite production build) |
| Corpus / cache | as in Setup |
| Network | browsers: broadband profile on loopback; Electron: none |
| Background work | shared host, not controlled; load average per run in the table |

## Results

### 2026-12-23, P17.35 Chromium with the turn 11 minutes after seeding (development host)

The same spec, its turn held back for 11 minutes (`BENCH_TURN_DIR`). In-memory profile: FAIL at load average about 1, no inbox
mark within 60 s. Profile on disk: PASS, `warmStart` 248.4 / 259.6 ms, `coldLoad` 325.2 / 330.4 ms (calibration 28.1 ms, load
average 6.6), seeded in 20 s. The baseline below was recorded in the in-memory profile and is kept: the median is within it.

### 2026-12-19, P17.12 baseline (development host, not a reference device)

Baseline run (`PERF_RECORD_BASELINE=1`, all four surfaces in one run of 6.7 min, now in `startup-baseline.json`),
median / p95, **bold** = over the [TARGET] budget. The app-shell worker registered and controlled all 15 warm starts in
Chromium and Firefox.

| Surface | `coldLoad` (2500 ms) | `warmStart` (1000 ms) | `memoryIdle` (300 MB) | `memoryActive` (500 MB) | Calibration | Load avg (1-min) | Seed |
|---|---|---|---|---|---|---|---|
| Chromium 156 | 324.8 / 328.2 ms | 272.8 / 288.3 ms | — | — | 27.4 ms | 1.9 | 129 s |
| Firefox 157 | 340 / 367 ms | 299 / 476 ms | — | — | 37 ms | 1.5 | 61 s |
| WebKit 27.2 (GTK) | 348 / 356 ms | not measurable (no OPFS) | — | — | 28 ms | 1.9 | — |
| Electron 45 | — | 465.7 / 476.3 ms (from spawn) | **542.1 / 542.9 MB** | **569.6 / 571 MB** | 29.3 ms | 1.0 | — |

Electron memory by process type (one launch, MB, idle → active): browser 168 → 170, GPU 143 → 145, utility 79 → 79,
renderer (`Tab`) 153 → 177.

**Red proof.** The first Chromium and Firefox runs, before a baseline existed, failed with `coldLoad: no baseline` and
`warmStart: no baseline`; the first WebKit run waited out the store open and the first Electron run could not find its
row, which made the spec fail fast on a store that does not open (`data-failed`) and pick the second row of the view
it shows.

**Gated run** right after (normal run against this baseline, load average 0.9–1.8, 6.7 min): PASS on all four
surfaces — `coldLoad` 325.3 / 329.6 ms (Chromium), 341 / 373 (Firefox), 347 / 352 (WebKit); `warmStart` 272.5 / 300.1
(Chromium), 301 / 449 (Firefox), 471.8 / 493.1 (Electron); memory 540.9 / 543.3 MB idle and 567.9 / 569.9 MB active
(limits 702.6 / 737 MB). `perf:release` read the four `startup-<surface>.json` and failed them only on the working
tree's local changes, as it must.

**Reading.** On this host the start-up times are far inside their budgets: the cold load is ~0.33 s, of which most is the
broadband profile's round trips (index.html, the entry module and its imports, each a round trip plus the shared
10 Mbit/s link); the warm start is ~0.27–0.30 s in the browsers (the worker answers the build, the store opens from
OPFS) and ~0.47 s for an Electron relaunch from process spawn. A Firefox run under load (load average 6.8) gave a
warm-start median of 542 ms and p95 1145 ms: the tail follows the host's load, as in the client benches. The
**Electron memory is over the [TARGET] budget** on this host: 542 MB idle and 570 MB with a thread and the composer.
The Linux working-set sum counts shared pages (the Chromium framework, fonts, the GPU process's mappings) once per
process, so it over-states the tree; whether the budget holds on the reference devices is the Apple Silicon Mac and
Windows run of TODO P17.14. Opening the thread and the composer adds ~28 MB, almost all in the renderer.
