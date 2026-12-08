# G-01 shell spike: one build in browser, Electron and Capacitor Android

> Last updated: 2026-12-08 — P1.03
> Source: [ADR-0001](../adr/0001-single-client-codebase.md) (pending evidence G-01), TODO P1.01 · Owner of: the setup, commands and results of the G-01 one-build shell spike

**Question (part of G-01):** does one Vite/React build of the client run **unmodified** in a browser, in the
Electron shell and in the Capacitor Android shell? Mobile scroll and start-up budgets are P1.02; iOS and macOS
runs are P1.03 (Mac mini, MV-01). This page records only the one-build part.

## Setup

- Spike: `spikes/G-01/` (throwaway, not product code). One React screen renders the detected surface, a build
  id baked in at build time (`__BUILD_ID__`, a UUID per `vite build`) and a JSON report.
- One build: `vite build` with `base: './'` → `dist/`. No per-shell build, flag or file change.
- Browser: `dist/` served from `127.0.0.1` (`scripts/serve.mjs`).
- Electron 45.6.1: `dist/` served through a privileged `app://towhom` protocol (bundled, not remote);
  `contextIsolation` on, `sandbox` on, `nodeIntegration` off, navigation and new windows locked; the preload
  exposes only the shell kind and versions.
- Capacitor 9.1.1 Android: `cap add android` generates the native project **at run time** (gitignored, never
  committed, so no native source exists in the repository — I-01); `cap copy/sync` copies `dist/` into
  `android/app/src/main/assets/public/`. The generated Gradle wrapper is pointed at the machine's single Gradle
  9.8.2 (`-bin`); AGP 9.4.1 from the Capacitor template, compile/target SDK 37.
- Tooling: Node ≥ 24 (required by `@capacitor/cli` 9), JDK 21, Android SDK; Chromium for the headless browser
  check; `xvfb-run` for the Electron check.

## Commands

| Shell | Launch | Automated check |
|---|---|---|
| Browser | `npm --prefix spikes/G-01 run launch:browser` | headless Chromium `--dump-dom` |
| Electron | `npm --prefix spikes/G-01 run launch:electron` | Electron in report mode under `xvfb-run` |
| Capacitor Android | `npm --prefix spikes/G-01 run launch:android` (builds APK; installs and starts it if a device is attached) | byte-identity of `dist/` vs. the Android project's web assets |

K1 acceptance test: `npm run verify:task -- spikes/G-01` runs `spikes/G-01/scripts/test.sh` (12 assertions: one
build; browser and Electron render the same build id; Electron hardening flags; no Node globals in the page;
Android web assets byte-identical to `dist/`; Capacitor adds only its bridge files; no native source committed).
Proven red once: `nodeIntegration: true` in the Electron shell → `FAIL electron hardening …`, exit 1.

## Results (2026-12-08)

| Surface | Runtime | Same build id rendered | Notes |
|---|---|---|---|
| Browser | Chromium (Playwright build 1248), headless, Ubuntu x86_64 | yes | — |
| Electron | Electron 45.6.1 under Xvfb, Ubuntu x86_64 | yes | origin `app://towhom`; contextIsolation/sandbox on, nodeIntegration off; page sees no Node globals |
| Capacitor Android | APK 4.5 MB (debug), emulator "SDK37_PlayServices_Main_Emulator" (Android SDK 37) on the Mac mini, Android System WebView Chrome/156 | yes (build `b0fc0e3d…`, bundle sha256 identical to `dist/`) | origin `https://localhost`; surface `capacitor-android`; page-reported first render 317 ms (one cold run, informational only — not the P1.02 start-up measurement) |

**Verdict (one-build part of G-01): pass** for browser, Electron and Capacitor Android. The same `dist/` runs on
all three without modification; the shells hold only configuration and thin glue.

iOS (WKWebView) and macOS Electron: [G-01/G-02 Apple run kit](g01-apple-run-kit.md) (P1.03) — the same build
renders on the iOS simulator and in macOS Electron; the iPhone run is MV-01. Since P1.03 the K1 test also checks
that the generated iOS project's web assets are byte-identical to `dist/`. Android scroll and warm start:
[G-01 mobile scroll and start-up](g01-mobile-scroll-startup.md) (P1.02).

## Findings and caveats

- **Host sandbox:** this Ubuntu host restricts unprivileged user namespaces (AppArmor) and Electron's
  `chrome-sandbox` is not setuid root inside `node_modules`, so the automated Electron and headless-Chromium
  checks run with `--no-sandbox` (the test prints a `NOTE`). This disables the OS-level process sandbox on the
  test host only; the renderer settings checked are what the shell configures. Packaged Electron builds (P6)
  must ship a working OS sandbox per platform.
- **Local emulator:** the local Android emulators could not boot (no `/dev/kvm` permission for the user); the
  Android run used the Mac mini emulator. The APK has no native libraries, so the x86_64-built APK runs on arm64.
- **CSP:** the spike sets no Content-Security-Policy. Capacitor injects its bridge into the page; the per-shell
  CSP is defined with the reader and shell hardening work (G-03, P6), not here.
- **Dependencies (spike only, not shipped):** react, react-dom, vite, @vitejs/plugin-react, electron,
  @capacitor/core, @capacitor/cli, @capacitor/android — all MIT. `npm audit --omit=dev`: 0 vulnerabilities;
  dev-only `tar` (via `@capacitor/cli`) has a high advisory. Nothing is bundled into the product, so `NOTICE`
  is unchanged; the client's own dependencies are reviewed when `apps/client` is created (P4).
