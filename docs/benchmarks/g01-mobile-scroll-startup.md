# G-01 mobile scroll and start-up (Android WebView)

> Last updated: 2026-12-08 — P1.02
> Source: [ADR-0001](../adr/0001-single-client-codebase.md) (pending evidence G-01), [performance budget](performance-budget.md), TODO P1.02 · Owner of: the setup, commands and numbers of the G-01 Android scroll and start-up measurement

**Question (part of G-01):** does a 100k-row inbox list in the one-build client hold the frame budget
(≤ 16.7 ms at 60 Hz) and the mobile warm-start budget (≤ 800 ms to cached inbox) in Android WebView?
Both budgets are **[TARGET]** values from the [performance budget](performance-budget.md). The one-build part
of G-01 is in the [shell spike](g01-shell-spike.md); iOS is P1.03 (MV-01).

## Setup

- Spike: `spikes/G-01/` (throwaway). The same single `vite build` as P1.01, now with a windowed inbox list:
  100,000 synthetic metadata rows (sender, subject, 14-word snippet, date, unread flag; English + Turkish
  text; never real mail) generated in memory at start-up, rows 72 px high, only the viewport rows plus 6
  overscan rows on each side mounted (22–25 row nodes). Plain React state, no list library
  (`spikes/G-01/src/InboxList.tsx`, `rows.ts`).
- **Start-up:** from the `ActivityTaskManager: START u0 … app.towhom.spike.g01` logcat line to the page's
  `G01_START` line (first list rows painted), both on the device clock. Warm = process alive, activity
  destroyed and recreated (`am start --activity-clear-task`, Android reports `LaunchState: WARM`; the WebView
  reloads the page). Cold = `am force-stop` first. The first run after install is discarded. `am` TotalTime
  (first native frame, before web content) is recorded alongside.
- **Scroll:** after `G01_START` the page records 120 idle frames (control: list mounted, nothing changes),
  jumps to row 50,000, then scrolls from script by 64 px every animation frame for 600 frames (≈ 3,840 px/s,
  a fast fling) and records `requestAnimationFrame` intervals (`spikes/G-01/src/bench.ts`). Script-driven
  scrolling re-renders on the main thread every frame, so it is harsher than a compositor-driven touch fling.
  Reported: p50/p95/p99/max interval; frames over 16.7 ms; frames that **missed a vsync** (interval
  > 1.5 × 16.7 ms — an interval of 16.8 ms is vsync jitter, not a drop) (`frameStats.ts`). One extra run
  captures `dumpsys gfxinfo` (HWUI render pipeline) over the scroll; a manual touch-fling run (12 swipes,
  agent-device) captured gfxinfo too.

## Commands

| Step | Command |
|---|---|
| Build APK (no device needed) | `npm --prefix spikes/G-01 run launch:android` |
| Measure (on the machine the emulator/device is attached to; needs only `adb` + the APK) | `ADB=<adb> ANDROID_SERIAL=<serial> bash spikes/G-01/scripts/measure-android.sh <app-debug.apk> 5` |
| K1 (logic + list + benchmark run in Chromium/Electron; no device gate) | `npm run verify:task -- spikes/G-01` |

## Environment (benchmark recording rules)

| Field | Value |
|---|---|
| CPU / host | Apple M4 Mac mini (mains power), macOS 27.0.1; Android emulator `SDK37_PlayServices_Main_Emulator` |
| OS | Android API 37, `sdk_gphone64_arm64`, arm64-v8a, 1080×2400, 60 Hz |
| WebView | `com.google.android.webview` 156.0.8078.47 |
| GPU | **SwiftShader** (ANGLE on Vulkan, software rasteriser) — the emulator has no hardware GPU path here |
| Build | Capacitor 9.1.1 **debug** APK (4.5 MB), spike commit of P1.02, single `vite build` |
| Corpus | 100,000 synthetic rows in memory (no LocalStore yet — G-02 is P1.04) |
| Cache | cold and warm as defined above; 5 runs each |
| Network | none (bundled assets, no requests) |
| Background work | stock emulator image with Play Services; host load not controlled |

## Results (2026-12-08)

| Metric | Runs | Result | [TARGET] |
|---|---|---|---|
| Warm start → first list rows | 5 | 351, 354, 444, 450, 464 ms (median 444) | ≤ 800 ms |
| Warm start, `am` TotalTime (native first frame) | 5 | 69–108 ms | — |
| Cold start → first list rows | 5 | 1,183, 1,207, 1,232, 1,296, 1,370 ms (median 1,232) | none set |
| Idle control, rAF interval | 10 | p95 16.7–16.8 ms; missed vsync 0–2.5 % | — |
| Script fling 64 px/frame, rAF interval | 10 | p50 16.7 ms, **p95 33.4 ms**, p99 33.4 ms, max 33.4–50 ms; over 16.7 ms 44–49 %; **missed vsync 21–24 %** | ≤ 16.7 ms |
| Script fling, gfxinfo (HWUI) | 1 (600 frames) | janky 25.2 %; frame p50 40 ms, p90 53 ms, p95 53 ms, p99 61 ms | ≤ 16.7 ms |
| Touch fling ×12, gfxinfo (HWUI) | 1 (487 frames) | janky 26.9 %; frame p50 42 ms, p95 57 ms, p99 61 ms | ≤ 16.7 ms |

Raw run lines are printed by `measure-android.sh` (`RUN kind=… listReadyMs=… scroll={…}`).

**Verdict on this emulator:**

- **Warm start: pass** — every warm run painted the 100k-row list in ≤ 464 ms (budget 800 ms).
- **Scroll: fail** — about one frame in five misses a vsync while scrolling (p95 33.4 ms), while the idle
  control holds 60 Hz. The HWUI render pipeline itself takes ~40 ms per frame even for a compositor-driven
  touch fling, so on this emulator the limit is the **software GPU** (SwiftShader), not list work alone. An
  emulator with a software rasteriser is not the reference "mid-range Android" device, so this is **not a
  device verdict**: the frame budget stays open until the physical-device run, **MV-07** (mid-range Android,
  TODO manual verification queue), reuses `measure-android.sh`.
- **Fallback if a physical device also fails (blueprint):** performance work inside the single codebase —
  compositor-driven native scrolling instead of script-driven re-render, cheaper row DOM/CSS
  (`contain`, fewer text nodes), release instead of debug WebView build — and an ADR + owner decision before
  any native code (I-01).

## Findings and caveats

- **Local emulators** still cannot boot on the Ubuntu host (no `/dev/kvm` access for the user); the run used
  the Mac mini emulator, as in P1.01.
- **Debug build:** the APK is a debug build with WebView debugging enabled; release numbers can differ.
- **Edge-to-edge:** on Android 17 the page header draws under the status bar (no safe-area padding in the
  spike); cosmetic, handled by the real shell (P6.09).
- **Electron/Chromium in K1:** the same benchmark runs in the K1 test under Xvfb (Ubuntu x86_64, software
  rendering) as a functional check only (600 frames, ≤ 25 rows mounted); its numbers are not a desktop
  budget measurement.
