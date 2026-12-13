# ADR-0023: E01 journeys on the four machine surfaces; Android `verify:smoke mobile` and the shipped mail session later

- **Status:** Accepted
- **Date:** 2026-12-13
- **Sources:** blueprint §15.4, §17.2 (E01), §19.2 (P4 exit gate); `TODO.md` P12.09, P12.14, P8.33, P12.13, MV-03;
  ADR-0021, ADR-0018
- **Invariants:** I-01, I-03, I-18

## Context

- `TODO.md` P12.09 asked for the six-surface journeys (E01: sign-in, connect, read, compose, send) with three
  browser engines + Electron in `verify:smoke`, Android through an optional `verify:smoke mobile`, the rest in
  MV-03, and a published capability matrix.
- The shipped app ends at onboarding: `App` passes `session={null}` to `AppShell`, so no mail screen opens after a
  mailbox is connected (known issue P8.33; the app-shell store open is P12.13). Read → compose → send cannot run in
  `index.html` yet.
- The Capacitor shell sets `webContentsDebuggingEnabled: false` and its policy check (`apps/shell-capacitor/src/policy.cjs`)
  holds the shipped configuration to that; a machine-driven Android journey needs a debug-only build that a test
  runner can attach to (Playwright `_android` WebView), a backend reachable from the device (`adb reverse`, cleartext
  only on loopback) and a booted device. None of that exists, and emulator runs are not a merge gate (ADR-0018).

## Decision

- **[DESIGN] P12.09 delivers** the machine part on four surfaces in `verify:smoke` (`playwright.surfaces.config.ts`):
  - sign-in + connect + sign-out in the **shipped app** (`index.html`) in Chromium, Firefox and WebKit and in the
    real Electron shell (`e2e/journeys*.spec.ts`); only the server side is a fake (request routing), and in Electron
    the system browser is the one stand-in (the main process records the authorize URL; the redirect arrives as the
    `towhom://auth/callback` deep link through the shell's own handler);
  - read → compose → send on the mail harness `e2e/harness/journey.html`, which mounts the real mail screen on the
    parts a mail session uses (store Worker, backend-only network layer, mail runtime, production body source);
  - the published [capability matrix](../product/capability-matrix.md), measured on those four surfaces by the
    journeys and checked for iOS / Android against the Capacitor adapter (`tests/capability-matrix.test.ts`).
- **Remaining (open TODO items):**
  - **P12.14** — Android journey in an optional `verify:smoke mobile` (debug-only WebView-debuggable build, device
    attach, backend over `adb reverse`); not a merge gate;
  - **P8.33 / P12.13** — the shipped app opens the mail session; then the read → compose → send journey moves from the
    harness to `index.html`;
  - **MV-03** — real iPhone, Android, macOS, Windows and Linux devices.
- **Acceptance.** P12.09 covers the four machine surfaces and the matrix; E01 as a whole stays open until P12.14,
  P8.33 and MV-03 are done (it is the exit gate of P17).

## Alternatives

- **Enable WebView debugging in the shipped Capacitor configuration** — rejected: it opens the production WebView to
  any USB debugger; a test-only build variant is P12.14's design work.
- **Keep P12.09 open until Android and the mail session exist** — rejected: it blocks the P12 chain on P8.33 and on a
  device, while the four machine surfaces are green and catch regressions today.
- **Run read → compose → send in a harness only and call it the shipped app** — rejected: the harness is named as
  such in the spec, the ADR and the run log.

## Consequences

- Until P8.33 / P12.13 the read → compose → send journey proves the mail parts, not the app shell's wiring of them.
- Until P12.14 Android has no machine journey; iOS, macOS and Windows are checked only in MV-03.

## Enforcement

- `apps/client/e2e/journeys.spec.ts`, `journeys-electron.spec.ts` (four surfaces in `verify:smoke`); a surface whose
  adapter reports other capabilities than the matrix fails there.
- `apps/client/tests/capability-matrix.test.ts` (every flag listed once; iOS / Android columns = the Capacitor
  adapter with the shipped plugins).
- `TODO.md` P12.14, P8.33, P12.13 and MV-03 carry the remainder.
