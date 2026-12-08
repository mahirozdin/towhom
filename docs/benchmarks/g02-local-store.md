# G-02 local store: SQLite WASM + FTS5 + OPFS

> Last updated: 2026-12-08 — P1.04
> Source: [ADR-0002](../adr/0002-local-store.md) (pending evidence G-02), [performance budget](performance-budget.md), TODO P1.04 · Owner of: the setup, commands and numbers of the G-02 store spike (persistence, quota, eviction, 100k-row timings)

**Question (part of G-02):** does SQLite compiled to WASM, with FTS5, in a dedicated Worker, persisted to OPFS, work
in Chromium, Firefox, WebKit, Electron and Android WebView — does the data survive a relaunch, what quota do we get,
what happens after eviction, and how fast are a 100k-row list and a local search? Tokenizer, encryption and the
ADR-0002 verdict are P1.05; iOS/Safari run through the [Apple run kit](g01-apple-run-kit.md) (MV-01).

## Setup

- Spike: `spikes/G-01/` (the same single `vite build`; the store is `src/store/`). Official
  `@sqlite.org/sqlite-wasm` 3.54.1-build1 (Apache-2.0 wrapper, SQLite public domain; FTS5 compiled in), 879 KB wasm.
- VFS: **`opfs-sahpool`** in a dedicated module Worker. It needs no `SharedArrayBuffer`, so no COOP/COEP headers:
  the bundle runs unchanged from `http://127.0.0.1`, Electron `app://` and Capacitor `https://localhost`. It needs
  `FileSystemFileHandle.createSyncAccessHandle` in the Worker.
- Schema (`src/store/schema.ts`): `messages` (id, sender, subject, snippet, date, unread) + index on
  `(date DESC, id DESC)`; `fts_messages` external-content FTS5 over subject, snippet, sender with the
  **provisional** tokenizer `unicode61 remove_diacritics 2` (choice is P1.05); `meta` (launch counter, seeded rows).
  User text is quoted term by term before `MATCH`, so FTS5 syntax in a query is searched literally.
- Corpus: the 100,000 synthetic rows of P1.02 (`rows.ts`, English + Turkish words, never real mail), inserted in
  transactions of 5,000, then `fts_messages('rebuild')`. DB file 26.7 MiB.
- Each launch: `persisted()`, `persist()` (raced against 3 s — Firefox answers with a prompt that never resolves
  headless), `estimate()` before/after, then the Worker opens the store; if it does not hold 100k seeded rows it
  (re)seeds; it runs the query benchmark (5 repetitions, median and max) and increments the launch counter.
- **Three launches per surface on one profile:** *fresh* (empty profile → seed), *reuse* (relaunch → rows must be
  there, counter = 1, no re-seed), *wipe* (simulated eviction: the store is wiped — browsers `?wipe=1` →
  `wipeFiles()`; Android `pm clear` = app data cleared → the store must detect an empty DB and rebuild).
- Queries: count; unread count (no index, full scan); first list page (50 rows newest first); deep page
  (`OFFSET 50000`); FTS top 50 by bm25 joined to the list columns for `fox` (57k hits), `invoice` (12.6k),
  `çiçek` and `cicek` (56.7k each), `toplantı notları` (12.4k).

## Commands

| Step | Command |
|---|---|
| Chromium, Firefox, WebKitGTK (three launches each) | `node spikes/G-01/scripts/g02-engines.mjs [chromium firefox webkit]` (after a build) |
| Android (machine with the emulator/device; needs adb + APK) | `ADB=<adb> ANDROID_SERIAL=<serial> bash spikes/G-01/scripts/measure-android-g02.sh <app-debug.apk> > g02.log` then `node spikes/G-01/scripts/g02-engines.mjs --summarize g02.log` |
| K1 (Node store logic, Chromium + Firefox three launches, Electron two launches) | `npm run verify:task -- spikes/G-01/scripts/test.mjs` |

## Environment

| Field | Linux runs | Android run |
|---|---|---|
| Host | Intel Xeon W-2295, 40 GB RAM, Ubuntu 26.04.1, mains power, host load not controlled | Apple M4 Mac mini, macOS 27.0.1 |
| Runtime | Chrome for Testing 156.0.8078.4 headless; Firefox 161.0 (snap) headless; WebKitGTK 2.52.6 MiniBrowser under Xvfb; Electron 45.6.1 under Xvfb (`--no-sandbox`, host restricts userns) | Emulator `SDK37_PlayServices_Main_Emulator`, API 37, arm64; WebView 156.0.8078.47; Capacitor 9.1.1 debug APK |
| Build | P1.04 commit, single `vite build` | same |
| Cache | fresh / reuse / wipe as above; throwaway profiles | same, via `pm clear` |

## Results (2026-12-08)

Warm numbers are from the *reuse* launch (median of 5; max in brackets). Seed = 100k inserts + FTS rebuild.

| Surface | Verdict | Seed insert + FTS | Open (warm) | First page | Deep page | Unread count | Search `invoice` | Search `fox` | `persist()` | Quota |
|---|---|---|---|---|---|---|---|---|---|---|
| Chromium 156 (headless) | **pass** | 1,913–2,659 + 449–1,167 ms | 12 ms | 0.5 ms | 2.6 ms | 10.5 ms | 13.2–13.7 ms | 61.6–64.2 ms (max 81) | denied | ~10,270 MB |
| Firefox 161 (headless) | **pass** | 1,989–2,104 + 655–696 ms | 170 ms | 1 ms | 3 ms | 12 ms (max 52) | 15–16 ms | 77–78 ms (max 213) | timeout (prompt) | 10,240 MB |
| Electron 45 (Linux) | **pass** (2 launches: fresh, reuse) | 1,880 + 438 ms | 9 ms | 0.4 ms | — | — | 14 ms | — | granted | ~64,060 MB |
| Android WebView 156 (emulator, M4 host) | **pass** | 810–828 + 233–239 ms | 11 ms | 0.3 ms | 1.6 ms | 3.7 ms | 7.4 ms | 34.9 ms (max 51) | denied | 6,182 MB |
| WebKitGTK 2.52 MiniBrowser | **fail** | — | — | — | — | — | — | — | denied | 1,000 MB |

In every passing surface: FTS5 present, 100k rows seeded on the fresh profile, the relaunch found all 100k rows
without re-seeding (launch counter 1), the wiped/cleared store was detected as empty and rebuilt (counter 0),
row 4242 read back equal to the generator. `çiçek` and `cicek` return the same 56,670 hits (diacritics folded).

**Verdicts against the [TARGET] budget** (not reference devices):

- *Warm local inbox list ≤ 50 ms (100k rows, first visible rows):* the store query is 0.3–1 ms on every passing
  surface; open of the persisted store 9–170 ms (Firefox slowest). The budget also includes Worker start and
  render; measured end to end in P6.
- *Local simple search ≤ 100 ms (100k, top 50):* pass on every passing surface, worst case the broad term `fox`
  (57% of rows match, bm25 rank sort) at 62–78 ms median, single max 213 ms in Firefox. Selective terms 7–16 ms.
- *Persistence:* pass everywhere it runs. **Eviction:** storage is best-effort in Chromium, Android WebView
  (persist denied) and Firefox (no answer without a user prompt); only Electron grants `persist()`. After a
  wipe/app-data clear the store rebuilds — the "cache is rebuildable" rule of ADR-0002 is what makes this safe.
- *Quota:* ≥ 6 GB on every surface — about 230× the 26.7 MiB of 100k metadata rows; bodies are the real budget (P6).
- **WebKitGTK fails, and is not a product surface:** the GTK port ships the Storage API and OPFS switched off;
  with `--features=+FileSystem,+AccessHandle,+StorageAPI,+StorageAPIEstimate` the Worker still gets
  `NotSupportedError: Backend does not support this operation` from `createSyncAccessHandle`. Safari and WKWebView
  ship sync access handles (the P1.03 OPFS probe passed in the iOS 27.2 simulator and macOS); **iOS/Safari with
  SQLite: pending MV-01** (the page already runs the store after the OPFS probe and logs `G02_STORE`).

## Findings and caveats

- The Android emulator ran on an M4 host and was faster than the Linux Xeon browsers; it is **not** the reference
  mid-range Android (MV-07). Expect slower seed and search there; the seed only happens on first sync/eviction.
- Seeding 100k rows blocks only the Worker (≈ 1–3 s + FTS build); the UI thread stays free.
- The unread count is a full scan (no index, 3.7–12 ms); a partial index lands with the real schema in P6.
- Headless Firefox never resolves `persist()` (permission prompt); a real profile shows the prompt.
- `navigator.storage.estimate()` usage lags in Chromium (0 MB before open on a populated profile).
- Dependency added to the spike only: `@sqlite.org/sqlite-wasm` 3.54.1-build1 (Apache-2.0).
