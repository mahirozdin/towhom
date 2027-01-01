# Client performance benches

> Last updated: 2027-01-01 — P26.23, P24.14, P26.08, P26.01, P25.08, P25.06, P24.03, P24.01, P22.03, P17.26, P17.02 (reference-device run is TODO P17.14)
> Source: [performance budget](performance-budget.md) (blueprint §16.1), TODO P11.10/P11.11, E19 in the [acceptance matrix](../quality/acceptance-matrix.md) · Owner of: the client bench scenarios, their setup, the regression gate and its baseline, and the bench numbers measured on the development host

**Question:** with 100,000 messages in the local store, how fast are the warm inbox list, opening a cached and an
uncached message, a simple and a complex local search, and one scroll frame of the list, on every surface — and does a
change make them slower? The budgets are the [TARGET] p95 values of the [performance budget](performance-budget.md);
this page holds measurements, never targets.

## Setup

- Build: every surface runs a **Vite production build** of the harness page that its spec builds itself — the browsers
  load it from `vite preview` on a free loopback port ([`perf.spec.ts`](../../apps/client/e2e/perf.spec.ts)), Electron
  from `app://towhom` ([`perf-electron.spec.ts`](../../apps/client/e2e/perf-electron.spec.ts)). Until the P11.11 review
  the browsers ran the Vite dev server (React development build), which added ~50 ms to every open.
- Harness: [`apps/client/e2e/harness/perf.tsx`](../../apps/client/e2e/harness/perf.tsx). The real `MailWorkspace`
  (search on, actions off) over the real store Worker, in an in-memory profile so every run starts from the same
  state. Seeded through the Worker protocol: **100,000 synthetic messages** (English + Turkish words, deterministic
  generator, never real mail) in one live mailbox, inbox + archive (every tenth message archived), each with a sealed
  envelope indexed for search, half classified Important, 30 % unread, 20 % with attachments; a cached body (plain
  text) on the even messages among the newest 400. Seeding takes 1.5–5 minutes per surface (it is not measured). `verify:smoke` seeds the
  surfaces side by side and measures them one after the other ([bench-turn.ts](../../apps/client/e2e/bench-turn.ts), P17.26).
- Bodies the device has not cached come from an in-page source that answers at once with the golden-corpus
  newsletter ([`tests/html-corpus/corpus.ts`](../../tests/html-corpus/corpus.ts)): the open measures caching, sanitizing
  and laying out realistic HTML, not the network. No backend; the server search is unavailable.
- Measured in the page with `performance.now()` (no protocol round trip inside a measurement), 1280 × 900 viewport,
  two warm-up runs per metric, then the samples below. A measurement ends in the animation frame in which the result is
  in the DOM ([`apps/client/e2e/perf-support.ts`](../../apps/client/e2e/perf-support.ts)).

| Metric | What is timed | Samples | [TARGET] p95 |
|---|---|---:|---:|
| `list` | click a view (Archive ↔ All Inbox / Important; until P24.07 the archive and inbox folders of the mailbox) → its newest rows in the DOM | 20 | 50 ms |
| `primary` | click Primary, coming from Archive, with 70 % of the mail in eight pinned folders (P26.01) → its newest rows in the DOM | 20 | 50 ms |
| `openCached` | click a row whose body is cached → its body frame loaded | 24 | 100 ms |
| `openHtml` | click a row without a cached body → HTML fetched (instant), cached, sanitized, laid out in the sandboxed frame | 24 | 100 ms |
| `searchSimple` | submit one word (EN/TR, with folding) over the 100k index, top 50 → results + coverage line | 20 | 100 ms |
| `searchComplex` | word + from + unread + date range + mailbox + folder → results + coverage line | 12 | 300 ms |
| `frame` | one scroll step (2 rows): scroll event → new window rendered and laid out (main-thread work of a frame) | 150 | 16.7 ms |

Since P22.03 the rows are 76 px high instead of 64 and follow density and text size, so the bench reads the height from the
page. It also records **`starred`** (20 samples, no verdict and no baseline): the view Starred with 100 starred messages among
the 100,000, one in every thousand, so its first page reads half the store. Chromium, 2026-12-26, development host, load
average 19 to 52, load factor 1.32: median 30.6 ms, p95 32 ms, inside the 50 ms of `list`. Before the ids of starred mail were
read as a set first: 50.7 / 51.1 ms at load factor 1.06. No index was added.

Since P24.01 it also records the shared Archive, without a verdict and without a baseline, in two stores of its own of 100,000 messages, one in
every thousand archived and 30 % unread: **`archive`** (a mailbox with an archive folder) and **`gmailArchive`** (labels: all in All Mail, all but the archived
ones in the inbox too). Timed is **the store's answer**, from the call to the first page of 50 rows, not the frame in which they show: no
row of the sidebar opens the list before P24.06. `boxCounts` is timed on the same stores. [TARGET] of the first page: p95 ≤ 50 ms.
Chromium, 2026-12-29, development host, 20 samples, median / p95 in ms:

| Run | `archive` | `gmailArchive` | `boxCounts`, archive folder | `boxCounts`, Gmail | Load factor, load average |
|---|---|---|---|---|---|
| `boxCounts` as before P24.01 (the second statement taken out) | 17.1 / 17.9 | 36.8 / 39.9 | 172.9 / 176.3 | 184.4 / 190.5 | 1, 4.7 |
| P24.01 | 18.9 / 23.6 | 40.1 / 43.6 | 263.9 / 280.8 | 309 / 331.1 | 1, 8.9 |
| P24.01, busier host | 18.7 / 21.5 | 41.1 / 48.9 | 255 / 272.7 | 325 / 344.2 | 1.12, 9.7 |

The first page is within the target, so no index was added; on a busy host Gmail's worst case has little room. The counts of Archive, Spam and Trash add 80 to 140 ms to
`boxCounts` with 30,000 unread messages. Firefox, WebKit and Electron: NOT RUN for this change.

Since P24.03 it also records one folder row over three mailboxes that share 100,000 messages, in the same way (the store's answer, no verdict, no baseline):
**`groupFew`** (one message in every thousand is in the row) and **`groupMost`** (nine of ten). Chromium, 2026-12-29, development host, 20 samples, median / p95 in ms:

| Run | `groupFew` | `groupMost` | `list` (median limit) | Load factor, load average |
|---|---|---|---|---|
| Each mailbox walked from its newest message | 99.7 / 118.6 | 6.1 / 13.2 | 17.9 / 27.4 (52.8) | 1.3, 17.9 |
| P24.03: small folders read as a set | 21.3 / 26.3 | 5.3 / 11 | 26.3 / 51.4 (84.5) | 2.16, 22.1 |

The statement behind `list` is the one from before; its p95 of the second run is over 50 ms on a host at more than twice the calibration time, and the gate passed.
Firefox, WebKit and Electron: NOT RUN for this change.

Not covered here: the complex-search scope of the budget is a **1M-message desktop corpus**; seeding 1M through the
Worker protocol would take over 20 minutes per surface, so `searchComplex` runs on the 100k corpus — the 1M
measurement belongs to the reference-device run (TODO P17.14). Keyboard navigation frames and the 120 Hz track are not
measured. Mobile surfaces (Android WebView, iOS) are not part of this bench: [G-01](g01-mobile-scroll-startup.md) and MV-07.

### Dragging a row (P26.08)

`dragFrame`: a row of All Inbox is dragged back and forth over the strip, the sidebar and the list, 150 moves of the pointer over 100,000 messages with eight pinned folders. Timed is the
work of one frame: the move itself, the search for the target, what it draws and the layout. [TARGET] 16.7 ms, recorded without a verdict. 2026-12-30, development host (load average 42), Chromium 156,
production build, warm in-memory store, `playwright test -c playwright.perf.config.ts --project chromium`: median 2.1 ms, p95 3.2 ms, highest 4.3 ms. The events are made in the page, not by a real mouse. Firefox, WebKit and
Electron: NOT RUN; they run with the bench of the phase.

### The user's own folders (P25.06)

Measured in the store of the gate when its other measurements are over, so the 100,000 messages all have their envelope: `folderMany` holds 50,000 of them (everybody at one domain), `folderFew` 50 (their
numbers in the subject, spread over the older half), `folderNone` none. Timed is **the store's answer**; no screen shows a folder before P25.07. `listWhileScan` asks for a page every 50 ms, in turn of All Inbox and of the
folder, while the scanner of the app runs one filter over all mail. The four are metrics of the gate, with a baseline since this run; the goals are those of
[P25.06](../development/folders/p25-folders-and-filters.md#p2506--membership-scan-counts). 2026-12-30, development host, median / p95 in ms, 20 samples (50 to 100 lists during a scan); the store is in memory, as in the whole bench (on OPFS: the trial in [ADR-0037](../adr/0037-user-folders-and-filters.md#where-membership-is-computed)):

| Surface | `folderMany`, goal 50 | `folderFew`, goal 50 | `folderNone`, goal 50 | `listWhileScan`, goal 100 | One filter with the lists / two more together | Numbers of the folders and their progress | All numbers of the sidebar | Load factor, load average |
|---|---|---|---|---|---|---|---|---|
| Chromium | 4.6 / 5.1 | 4.7 / 5 | 0.9 / 1 | 14.7 / 34.5 | 3.8 s / 3.0 s | 145.6 / 150.1 | 704.7 / 715.1 | 1, 6.4 |
| Firefox | 8 / 11 | 8 / 9 | 1 / 2 | 13 / 20 | 6.6 s / 5.0 s | 167 / 185 | 798 / 887 | 1.12, 17.1 |
| WebKit | 5 / 6 | 5 / 9 | 1 / 1 | 11 / 21 | 3.1 s / 2.4 s | 149 / 152 | 701 / 710 | 1, 3.8 |
| Electron | 4.9 / 5.2 | 5.3 / 5.7 | 1 / 1.1 | 14.8 / 33.6 | 3.7 s / 3.1 s | 150.7 / 161.1 | 734.6 / 761 | 1, 2.5 |

- **Every goal with a verdict is met.** One filter over all mail has a goal of 20 s.
- **All numbers of the sidebar are over their goal of 300 ms** (recorded, no verdict). The folders are about 150 ms of it; the rest is `listMailboxFolders` and `boxCounts`, which were there before. During a fill or a scan they are read
  every 2 s at most.
- **A hidden tab** gets one turn of `setTimeout(0)` a second (Chromium 156 with a window, measured over 20 s with a bare timer loop): a scan of 100,000 messages takes about 200 s there instead of 4. Longer than five minutes hidden,
  the browser may allow one turn a minute: NOT RUN.
- **NOT RUN:** a new device on a live mailbox (end of the phase, `live.sh` is started by a person), a phone and Safari (MV-09, MV-10).

### Primary (P26.01)

**The corpus changed:** eight pinned folders, one per sender, hold 70 % of the mail from the start (three of ten messages of each sender come from a second address at the same domain, which no folder takes), so the first page of Primary walks past
them. They are gone before the folders of P25.06 are measured. `primary` is a metric of the gate: click Primary, coming from Archive → its newest rows in the DOM, 20 samples, [TARGET] p95 ≤ 50 ms. For that reason the whole
baseline was recorded again. 2026-12-30, development host, all four surfaces in one run, store in memory, median / p95 in ms:

| Surface | `primary`, goal 50 | `list` | `listWhileScan` | `boxCounts`, archive folder / Gmail (median) | All numbers of the sidebar | Calibration | Load average |
|---|---|---|---|---|---|---|---|
| Chromium | 17.2 / 17.4 | 17.1 / 17.3 | 13.4 / 33.1 | 292.3 / 363.1 | 827.8 / 877.1 | 26.9 | 2.4 |
| Firefox | 17 / 20 | 20 / 25 | 12 / 34 | 316 / 399 | 855 / 898 | 29 | 3.1 |
| WebKit | 20 / 24 | 21 / 32 | 13 / 21 | 296 / 357 | 782 / 807 | 36 | 3.1 |
| Electron | 17.5 / 18.4 | 17.5 / 18.4 | 15.5 / 27.1 | 334.7 / 372.5 | 812.8 / 837.5 | 28 | 11.6 |

- **The goal is met on all four;** no index was added.
- **`boxCounts` is recorded without a verdict.** The number of Primary is one more pass over the unread mail: compared with the tables above, about 30 to 55 ms on Chromium. All numbers of the sidebar were over their goal of 300 ms before and are about
  80 to 125 ms further from it now, by the same comparison of two runs.
- **The names of the newest mail in the count (P26.23) cost nothing that can be measured:** Chromium, the same corpus, 2027-01-01, load average 3.5 to 16: `boxCounts` 535 ms without and 527 ms with them (median of 20 in turn, measured by hand); `primary` 17.2 / 19.4 ms, and the gate is green.
  Since the names go as far down as 1,000 of Primary itself (P26 close review, same day): a store of 100,000 messages in Node, 30 % in Primary, median of 12: 218 ms with and 191 ms without them when 5 are unread, 366 and 354 ms when all are; the gate on Chromium is green, `primary` 17.2 / 19.7 ms.
- **NOT RUN:** a phone and Safari (MV-09, MV-10), OPFS, and 99 % of the mail in pinned folders (the trial in [ADR-0037](../adr/0037-user-folders-and-filters.md#where-membership-is-computed)).

### The preview of a filter (P25.08)

Measured once by hand on the development host on 2026-12-30 (load average about 3), not by the gate: Chromium 1248, the mail screen of `apps/client/e2e/harness/workspace.tsx` with 100,000 messages that all have an envelope, half of them a match, the store in
memory. Six values were typed one after the other into the open filter editor, faster than the pause of 150 ms.

| What | Result | Goal |
|---|---|---|
| First number after the last key, the pause included | 215 ms | — |
| Whole preview over 100,000 messages | 3.6 s | one finished run |
| Slowest key event / longest gap between two frames | 32 ms / 50 ms | typing never waits over 50 ms |

NOT RUN: Firefox, WebKit, Electron, a phone and OPFS (MV-09, MV-10).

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
- **Second opinion** (P14 review r2): the calibration follows the host's CPU share, not every spike. At load average
  61 the Electron `openCached` median was 87.9 ms against a limit of 78.9 ms (load factor 2.2), and a Chromium run at
  factor 1.07 gave `searchComplex` 60.3 ms against 53.4 ms; the same code gave 16.9 ms and 35.9 ms on its reruns.
  Other load only adds time, so when a metric is over its regression limit the surface reloads and reseeds a fresh
  page, runs the whole bench once more and the metric fails only if it is over the limit in that run too
  (`needsSecondRun` / `secondOpinion`; both runs are in `perf-<surface>.json`, `secondRun`). Other failures (no samples,
  no baseline, an enforced budget) never get a second run. The 50 ms action feedback of the UX e2e
  (`e2e/actions-support.ts`) follows the same rule: an action over budget fails its scenario only when a fresh second
  run of the scenario is over budget too (`withSecondOpinion`); functional assertions fail at once. A spike can outlast both
  runs (50.0 and 91 ms beside the parallel lanes, at most 9 ms idle), so `verify:smoke` runs the scenario, tagged `@timing`,
  after its lanes, just before these benches (P17.26). The first timed scenario of a run also waits before it measures until the
  one-minute load average is at or below the number of processors, ten minutes at most and with a line per minute; after
  that it measures anyway. Nothing is measured more often, and the run prints the load it measured at (`untilQuiet`, P24.14).
- **Budget:** every run records each p95 against its [TARGET] budget (`overBudget` in `perf-<surface>.json`); it fails
  the run only with `PERF_ENFORCE_BUDGET=1`, i.e. on a reference device (TODO P17.14). The development host is not a
  reference device ([recording rules](performance-budget.md#benchmark-recording-rules)).
- The baseline (per surface: calibration median, then median and p95 per metric) changes only by an explicit run with `PERF_RECORD_BASELINE=1` whose numbers are reviewed and recorded
  here; a baseline is never rewritten by a normal run.

## Commands

| Step | Command (from `apps/client`; each spec builds and serves its own production harness) |
|---|---|
| Gate on four surfaces (also step 4c of `verify:smoke`) | `node_modules/.bin/playwright test -c playwright.perf.config.ts` |
| Record a new baseline | `PERF_RECORD_BASELINE=1 node_modules/.bin/playwright test -c playwright.perf.config.ts` |
| Reference device: also fail on the budget | `PERF_ENFORCE_BUDGET=1 …` |
| Quick development run (smaller corpus, never gated or recorded) | `PERF_ROWS=5000 …` |

Each run writes `perf-<surface>.json` (setup + median/p95/max + verdicts) to its output directory and prints one
`perf <surface>` line.

## Environment

| Field | Value |
|---|---|
| Host | Intel Xeon W-2295 (20 logical CPUs), 40 GB RAM, Linux 7.0.0-38 (Ubuntu), mains power (no battery reported) |
| Runtimes | Chrome for Testing 156.0.8078.4 headless; Firefox 157.0 headless; WebKit 27.2 (Playwright build, headless); Electron 45.6.1 under Xvfb (`--no-sandbox`) |
| Build | Browsers: P11.11 review working tree on 349187f, Vite production build via `vite preview`; Electron: P11.11 working tree on 0efb70d, Vite production build via `app://` (P11.10 baseline: 668b91f, browsers on the dev server) |
| Corpus / cache | as in Setup; warm in-memory store |
| Network | none |
| Background work | shared host, not controlled: load average 40–65 during the P11.10 runs, 5–9 (1-min) during the P11.11 baseline |

## Results (2026-12-12, P11.11 review baseline: browsers on a production build)

The P11.11 baseline below measured the browsers on the Vite dev server; its `openHtml` median (113–117 ms) was over the
100 ms budget there and 67 ms in Electron's production build. A 5,000-row Chromium run of the same code showed the
cause: `openHtml` median 17.7 ms on a production build against 33.7 ms on the dev server. The browsers now bench a
production build (Setup) and their baseline was re-recorded (`PERF_RECORD_BASELINE=1`, one surface per run, started
only once the host's 1-min load average was under 15, except Firefox); Electron's row is unchanged. Median / p95 in ms,
**bold** = over the [TARGET] budget.

| Surface | `list` (50) | `openCached` (100) | `openHtml` (100) | `searchSimple` (100) | `searchComplex` (300) | `frame` (16.7) | Calibration | Load avg (1-min) |
|---|---|---|---|---|---|---|---|---|
| Chromium 156 | 18.4 / 19.5 | 16.8 / 17.1 | 66.9 / 67.1 | 18.5 / 19.3 | 22.6 / 52.2 | 1.7 / 2.1 | 29.9 ms | 6.0 |
| Firefox 157 | 17 / 35 | 17 / 33 | 68 / 84 | 33 / 38 | 33 / 54 | 4 / 8 | 33 ms | 23.9 |
| WebKit 27.2 | 16 / 18 | 27 / 55 | 67 / **125** | 32 / 64 | 48 / 101 | 4 / 5 | 40 ms | 10.6 |
| Electron 45 (unchanged) | 19.1 / 20.3 | 16.8 / 17.9 | 66.9 / 68.7 | 19.1 / 20.4 | 25.9 / 53.3 | 2.7 / 3.7 | 30.2 ms | 8.3 |

**Red proof (before the change).** A Chromium 100k run of the dev-server setup with `PERF_ENFORCE_BUDGET=1` (load
average 22.7) failed: `openCached` 83.6 / **149**, `openHtml` 133.7 / **317**.

**Gated run** right after (normal run against this baseline, load average 6–12, 7.2 min): PASS on all three browsers
with **every median and p95 within budget** — `openHtml` Chromium 66.9 / 69.8, Firefox 67 / 83, WebKit 65 / 69;
`openCached` 16.8–20 / 17–32; `list` 16–18.4 / 16–19.4; `searchSimple` 18.5–33 / 19.8–34; `frame` ≤ 4 ms p95.

**Reading.** Every median is within budget on all four surfaces, and Chromium's every p95 too. The open is now ~67 ms
everywhere — the same as Electron, so the earlier browser overrun was the React development build. The WebKit
`openHtml` p95 (125 ms at load 10.6) and the loaded runs (at load 53–83 the same code gave Chromium `openHtml`
176 / 257 and WebKit 172–196 / 268–299) are tail-with-load on this shared host, as in the earlier tables; whether the
p95 budgets hold on reference devices is TODO P17.14.

## Results (2026-12-12, P11.11 baseline, development host, not a reference device)

What changed (P11.11, [local full-text search](../architecture/sync.md#local-full-text-search)): message IDs are
time-keyed, so the search reads the FTS index newest first and stops at the page instead of sorting every hit (a
one-word query matches ~36k of the 100k messages); the coverage counts unindexed rows through a partial index and
body rows from `body_cache`; All Inbox and Important across mailboxes walk a new `received_at` index instead of
sorting every inbox row. Profiled first in Node (same SQLite WASM, synthetic 100k rows, host load ~56): search query
48 → 0.6 ms for the keyed read, coverage 40 → ~10 ms, unified All Inbox page 123 → 2 ms.

Baseline run (`PERF_RECORD_BASELINE=1`, now in `perf-baseline.json`), median / p95 in ms, **bold** = over the [TARGET]
budget. Electron was recorded in a second run (the first failed to launch: Chromium's singleton socket path under the
slot's long `TMPDIR` exceeded the Unix socket limit; re-run with a short `TMPDIR`).

| Surface | `list` (50) | `openCached` (100) | `openHtml` (100) | `searchSimple` (100) | `searchComplex` (300) | `frame` (16.7) | Calibration | Load avg (1-min) | Seed |
|---|---|---|---|---|---|---|---|---|---|
| Chromium 156 | 18.5 / 20.7 | 66.8 / 67 | **116.9 / 119.5** | 23.6 / 25.6 | 30 / 56.7 | 2.9 / 3.5 | 27.7 ms | 4.6 | 99 s |
| Firefox 157 | 17 / 22 | 83 / 84 | **117 / 134** | 33 / 36 | 38 / 65 | 5 / 7 | 34 ms | 4.8 | 135 s |
| WebKit 27.2 | 16 / 32 | 64 / 65 | **113 / 113** | 32 / 33 | 34 / 65 | 4 / 5 | 35 ms | 9.4 | 102 s |
| Electron 45 | 19.1 / 20.3 | 16.8 / 17.9 | 66.9 / 68.7 | 19.1 / 20.4 | 25.9 / 53.3 | 2.7 / 3.7 | 30.2 ms | 8.3 | 98 s |

A gated Chromium run of the same code earlier, at load average 19–60, gave `searchSimple` 25.7 / 31.3, `searchComplex`
33.7 / 62, `list` 20.7 / **206** (the tail still follows the host load), `frame` 3.1 / 3.6.

**Reading.** The simple-search median is now 19–33 ms on every surface (was 117–178 ms) and every search, list and
frame number is within budget on this host at low load. Over budget: `openHtml` in the three browsers (113–117 ms
median); `openCached` is 64–83 ms there but 17 ms in Electron, and `openHtml` 67 ms in Electron. Electron runs a
Vite production build, the browsers the Vite dev server with React's development build, so the browser open numbers
carry development-mode overhead; measured on a production build in the P11.11 review (table above). Earlier load-driven tails (P11.10 below) were not reproduced at low load; on a loaded host the tails still
grow, which is why the gate compares medians. Reference devices: TODO P17.14.

## Results (2026-12-10, development host, not a reference device)

P11.10 baseline run (replaced by the P11.11 baseline above), median / p95 in ms. **Bold** = p95 over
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
Chromium run: 35 ms). Profiled in P11.11: it was the FTS match feeding a newest-first sort over all hits and
the per-mailbox coverage counts that each search read over the whole mailbox. The budget work (search query and
coverage counts, list/open tails, scroll-frame tail in the browsers) was TODO P11.11 (results above); whether the budgets hold on reference devices is TODO P17.14.
