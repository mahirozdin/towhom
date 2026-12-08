# G-01/G-02 Apple run kit (iOS WKWebView, macOS Electron)

> Last updated: 2026-12-08 — P1.07
> Source: [ADR-0001](../adr/0001-single-client-codebase.md) (G-01), [ADR-0002](../adr/0002-local-store.md) (G-02), [performance budget](performance-budget.md), TODO P1.03 / MV-01 · Owner of: the Apple run kit (scripts, MV-01 checklist) and its first simulator/macOS numbers

**Question:** does the one-build spike run on Apple surfaces — iOS (Capacitor, WKWebView) and macOS (Electron) —
and how do start-up, scroll and OPFS storage behave there? The kit measures the same things as the Android run
([G-01 mobile scroll and start-up](g01-mobile-scroll-startup.md)) so the numbers compare. The iPhone run itself is
the manual verification **MV-01** (TODO manual verification queue); this page holds the kit, the checklist and
the first runs on the Mac mini (iOS simulator, macOS Electron).

## What the kit measures

Same spike, same single `vite build` as P1.01/P1.02 (`spikes/G-01/`): the 100k-row windowed list, the scroll
benchmark (`src/bench.ts`), and since P1.03 a **storage probe** (`src/storage.ts`, `src/opfsWorker.ts`) that
runs after the scroll so it never disturbs the frame measurement:

- `navigator.storage.persisted()` / `persist()` / `estimate()` (persistence state and quota);
- in a dedicated Worker — the path SQLite WASM's OPFS VFS uses — an OPFS `createSyncAccessHandle` write of
  1 MiB, flush, read-back and checksum compare (pattern changes per launch);
- a launch counter file in OPFS: each launch reads the previous value and writes +1, so a counter that rises by
  exactly one per run proves data written by one launch is still there at the next.

SQLite WASM + FTS5 on OPFS, eviction and 100k-row store timings are P1.04; the kit then reruns unchanged.

Per launch the kit prints one `RUN {…}` JSON line: `launchToListMs` (launch command → first list rows painted,
host clock), split into `launchToPageMs` (→ the page's navigation start: native shell + web view spin-up) and
`listReadyMs` (page work), plus the scroll and storage reports. `scripts/kit-summary.mjs` turns a log into
min/median/p95/max and verdicts against the [TARGET] budgets (iOS warm start ≤ 800 ms, desktop warm start
≤ 1 s, frame ≤ 16.7 ms; p95 = nearest rank over runs, frame p95 = worst run).

## Scripts

| Step | Where | Command |
|---|---|---|
| Generate the iOS project (`ios/`, gitignored, never committed — I-01) | any host, Node ≥ 24 (Linux works) | `bash spikes/G-01/scripts/prepare-ios.sh` |
| Copy the spike to the Mac (without `node_modules`, `android/`, `.run/`) | Ubuntu | `rsync -a --exclude node_modules --exclude android --exclude .run spikes/G-01/ <mac>:<dir>/` |
| iOS simulator: build, install, 1 discarded + N warm (+ N cold) launches | Mac, Xcode + Node ≥ 22 (npm ci only) | `G01_COLD=1 bash scripts/run-ios.sh 5 \| tee ios.log` |
| iPhone (MV-01) | Mac, iPhone attached and unlocked | `G01_DEVICE=<udid> G01_TEAM=<team id> bash scripts/run-ios.sh 5 \| tee iphone.log` |
| macOS Electron: 1 discarded + N launches | Mac, Node ≥ 22 | `bash scripts/run-macos.sh 5 \| tee macos.log` |
| Summary | anywhere with Node | `node scripts/kit-summary.mjs ios.log` |

Both run scripts refuse to start off macOS. K1 (`npm run verify:task -- spikes/G-01`) checks the kit without a
Mac: summary logic on hand-worked logs (malformed, duplicate and missing lines included), the OPFS probe in
Electron, iOS web assets byte-identical to `dist/`, `ios/` gitignored, the scripts' macOS guard.

## MV-01 checklist (owner, Mac mini + iPhone)

1. Mac awake, logged in, display on (the scripts also hold `caffeinate -d`); iPhone unlocked, Developer Mode on,
   paired with the Mac. Note the iPhone model and iOS version; it should be the oldest supported iPhone the
   budget names ("supported older iPhone").
2. On a host with Node ≥ 24: `bash spikes/G-01/scripts/prepare-ios.sh`; note `BUILD_ID` and `BUNDLE_SHA256`.
3. Copy the spike folder to the Mac (table above); on the Mac, from that folder:
   `G01_DEVICE=<udid> G01_TEAM=<team id> bash scripts/run-ios.sh 5 | tee iphone.log`
   (`xcrun devicectl list devices` gives the UDID; a signing error over SSH needs the login keychain unlocked
   in the same session). If the bundle id is taken for the team, add `G01_APP_ID=<your id>`.
4. Check the `KIT` line's `buildId` equals step 2, and every run has a `RUN` line (a `SKIP` line means the page
   reported nothing within 300 s — note it).
5. Authoritative start-up: also record 5 launches with Xcode Instruments → **App Launch** (time to first frame
   of the web view content); the kit's `launchToListMs` includes the `devicectl --console` launch path.
6. One manual pass: scroll the list by touch for ~10 s; note visible stutter (yes/no).
7. `bash scripts/run-macos.sh 5 | tee macos.log` (if the Mac changed since the run below).
   G-02 (P1.04/P1.05): `run-ios.sh` prints one `G02_STORE` line per launch (the first is the fresh install, the
   rest are relaunches). In `iphone.log`, the `G02_STORE` line of the fresh install and of a relaunch must show
   `worker.ok` and `worker.secure.ok` true; on the relaunch `secure.keyCreated` false, `secure.canaryOk` true and
   `secure.leaks` empty — record seed, first page and search times in [G-02 local store](g02-local-store.md).
   G-03 (P1.06): on the Mac, `node scripts/g03-engines.mjs --serve 0.0.0.0 iphone-safari`, open the printed
   `?g03=only&report=1` URL in Safari on the iPhone with `0.0.0.0` replaced by the Mac's LAN address (simulator:
   `--serve 127.0.0.1 ios-sim` and `xcrun simctl openurl booted <url>`); the `G03_SUMMARY` line must say `pass` —
   record it, and how a tapped link behaves, in [G-03 reader](g03-reader.md) and ADR-0003.
   G-04 (P1.07): the same with `node scripts/g04-engines.mjs --serve 0.0.0.0 iphone-safari` (`?g04=only&report=1`);
   the `G04_SUMMARY` line must say `pass` for Lexical. Then type by hand in a Lexical composer on the page with the
   Japanese and Korean keyboards and in Arabic; record numbers and IME behavior in [G-04 composer](g04-composer.md) and ADR-0004.
8. `node scripts/kit-summary.mjs iphone.log` (and `macos.log`); record device, OS, build id, numbers and
   verdicts on this page and in ADR-0001…ADR-0004; set MV-01 to DONE in TODO.md.
9. Clean up: delete the app from the iPhone, remove the copied folder, and
   `~/Library/Application Support/towhom-spike-g01` (Electron profile with OPFS data).

## Results (2026-12-08, Mac mini, simulator + macOS — not MV-01)

Environment: Apple M4 Mac mini (`Mac16,10`, mains power), macOS 27.0.1, Xcode 27.2; build of the P1.03
commit, Capacitor 9.1.1 debug, Electron 45.6.1 unpackaged; corpus 100,000 synthetic rows in memory; no
network; host load not controlled. iOS: simulator "iPhone 18 Pro", iOS 27.2 (renders on the Mac's GPU).
macOS: the Mac's display runs at 120 Hz (rAF interval 8.3 ms).

| Metric | iOS simulator, warm (5) | iOS simulator, cold (5, simulator rebooted) | macOS Electron (5) | [TARGET] |
|---|---|---|---|---|
| Launch → first list rows | 3,398–3,562 ms (median 3,507) | 9,015–9,614 ms (median 9,314) | 398–428 ms (median 406) | iOS ≤ 800 ms warm · desktop ≤ 1 s warm |
| of which launch → page navigation start | median 3,388 ms | median 8,691 ms | median 232 ms | — |
| of which page → first list rows | 108–123 ms (median 121) | 226–992 ms (median 702) | 172–177 ms (median 173) | — |
| Script fling, rAF interval | p50 17, p95 17 ms (all runs), max 18–19 ms; missed vsync 0 % | p95 19–43 ms, max 142–321 ms; missed vsync median 6.8 % | p50 8.3, p95 10.3 ms, max 10.4–18.1 ms; missed vsync 0 % | ≤ 16.7 ms at 60 Hz |
| Idle control, rAF interval | p95 17 ms; missed 0.8–2.5 % | p95 17 ms; missed 0–1.7 % | p95 10.2–10.3 ms; missed 0 % | — |
| OPFS sync access handle, 1 MiB write + read-back | 10/10 round-trips, write ≤ 1 ms | (same 10 runs) | 5/5, write 1.2–3.7 ms | — |
| OPFS data across launches (counter +1 per run) | yes, also across simulator reboots | yes | yes | — |
| `persist()` granted | **no** (`persisted()` false) | no | yes | — |
| Reported quota | 9,830 MB | 9,830 MB | ~95,550 MB | — |

**Verdicts:**

- **macOS Electron: pass** for warm start (p95 428 ms ≤ 1 s, unpackaged dev build), scroll (p95 10.3 ms at
  120 Hz, no missed vsync) and OPFS (round-trip and persistence). Packaged-app start-up is measured again in P6.
- **iOS simulator: not a device verdict.** The page itself is fast (list painted 108–123 ms after navigation
  start, warm) and OPFS with sync access handles works in WKWebView and survives relaunches and simulator
  reboots. The ~3.4 s before navigation start is native launch through `simctl launch --console-pty` (needed
  to read the app's stdout) and WebKit process start-up on the simulator; a bare `simctl launch` of the same
  app returned in 147–1,554 ms, so the tool path is part of the number. The summary's warm start and frame
  verdicts read **fail** (p95 3,562 ms; p95 17 ms), but: WebKit rounds rAF timestamps to whole
  milliseconds, so a 16.7 ms vsync reads as 16 or 17 — 0 % missed vsyncs is the meaningful scroll signal.
  The iPhone numbers come from **MV-01** with Instruments App Launch as the authoritative start-up.
- **Storage finding for G-02:** WKWebView does **not** grant `navigator.storage.persist()` in the Capacitor
  shell, so iOS storage stays "best effort" (evictable) unless the native plugin fallback is chosen — input for
  ADR-0002's verdict (P1.05) and for the "cache is rebuildable" UI statement.
- **Fallback if MV-01 fails start-up or scroll on the iPhone (blueprint):** performance work in the single
  codebase (release build, compositor-driven scrolling, lighter start path); ADR + owner decision before any
  native code (I-01).

## Findings and caveats

- **Cold iOS runs scroll worse** (p95 up to 43 ms, max 321 ms): the simulator is still settling after a reboot;
  warm runs hold the frame rate. Not a device result.
- **Frame budget at 120 Hz:** the missed-vsync count assumes a 60 Hz budget (miss = interval > 25 ms); at 120 Hz a
  dropped frame (> 12.5 ms) is not counted. 120 Hz is tracked separately by the budget; macOS max intervals
  (≤ 18.1 ms) show at most isolated drops.
- **Physical iPhone path untested here:** no iPhone was attached during P1.03; `G01_DEVICE` uses
  `xcrun devicectl` install/launch and needs signing. Device wall clocks are not the host clock: on a device,
  `launchToListMs` includes clock skew; use Instruments for start-up (checklist step 5).
- **Mac mini environment:** the Electron download cache path on the Mac mini is a dangling symlink to an
  external disk; the run set `electron_config_cache` to a folder inside the copied spike. The Mac mini has
  Node 22 (enough for `npm ci`; the Capacitor CLI needs 24, so `prepare-ios.sh` ran on Ubuntu).
- **Dependency:** `@capacitor/ios` 9.1.1 (MIT) added to the spike only; nothing ships in the product.
