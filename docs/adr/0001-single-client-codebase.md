# ADR-0001: Single client codebase: React/TypeScript, Electron and Capacitor shells

- **Status:** Accepted (decision) — G-01 pass on browser, Electron, Capacitor Android, macOS; iOS pending MV-01, device scroll budget pending MV-07; G-09 signing dry run pass, signed builds pending M07–M09
- **Date:** 2026-12-03
- **Sources:** blueprint §6, §1.1, §1.3, §5.4, §0.3, §19.1, §20.2, §20.3; owner decisions D-06, D-07, D-09, D-10
- **Invariants:** I-01, I-02

## Context

ToWhom ships six surfaces (Web, iOS, Android, macOS, Windows, Linux) launched together ([vision and scope](../product/vision-and-scope.md)).
v1.0 planned a Flutter UI on top of a Rust client core via FFI, with the web client out of scope. v2.0 replaced this
([decision log, v1.0 → v2.0](../reference/decisions.md)): one TypeScript/React codebase for web, desktop and mobile, no Rust
on the client, and the web client in MVP as the first-priority surface.

Forces:

- Every commercially successful cross-platform client in the December 2026 research (Superhuman, Shortwave, Missive, Front,
  Spark desktop) uses web technology for the UI because an email client must render HTML anyway.
- The owner requires no AI or model workload on client devices (D-10) and no per-platform native feature code (D-06).
- Browsers cannot open IMAP/SMTP sockets, so the client is a server-synced cache ([ADR-0005](0005-server-side-sync-and-credential-vault.md)).
- One web codebase must still feel native on phones — a High risk in the [risk register](../reference/risks.md).

## Decision

- **[DECISION]** There is exactly one client codebase (`apps/client`): every feature, screen, state machine and test is
  written once in TypeScript (strict) + React with one adaptive component tree (D-06). No Swift, Kotlin, Java, C#, C++ or Dart
  feature code; no Rust on the client. Any hand-written native code requires an owner-approved ADR; the default answer is no.
- **[DECISION]** Shells: browser (installable PWA); **Electron** for macOS/Windows/Linux (D-07; bundled Chromium gives identical
  rendering; bundled, not remote-loaded). **[DESIGN], feasibility gate G-01 (blueprint P0):** **Capacitor** for iOS/Android (system WebView + maintained
  plugins). The three shells contain configuration, packaging and thin adapters only (`apps/shell-electron`: packaging +
  main/preload; `apps/shell-capacitor`: config + generated `ios/` `android/` projects).
- **[DESIGN]** `LocalStore` ([ADR-0002](0002-local-store.md)) and `PlatformAdapter` are the only places where surface differences
  may exist; feature code branches on platform only through capability flags those interfaces expose. Adapters per surface:
  see [surface matrix](../architecture/client.md#surface-matrix).
- **[DECISION]** No inference on the client (D-10): no embeddings, classifiers, local LLM or WASM models. No provider
  connections from the client ([ADR-0005](0005-server-side-sync-and-credential-vault.md)).
- **[DESIGN]** Vite build, code-split per route; the UI thread never parses MIME, scans the database or decodes large JSON
  (Workers do). Shell hardening (Electron `contextIsolation`/`sandbox` on, `nodeIntegration` off, IPC allowlist; Capacitor
  bundle shipped in the binary, navigation locked) is specified in [client rules](../architecture/client.md#client-rules).
- **[DECISION]** All six surfaces launch together; build/QA priority when effort must be sequenced: Web → iOS → Android →
  macOS → Windows → Linux (D-09).

Detail: [client architecture](../architecture/client.md#principle), [technology selection](../architecture/overview.md#technology-selection).

### Pending evidence (G-01)

- **Question:** Does one build of the client run in browser, Electron and Capacitor (iOS + Android) and meet the mobile
  list-scroll and start-up budgets ([performance budget](../benchmarks/performance-budget.md))?
- **Evidence required:** the same client build running on all three shells, with reproducible mobile scroll/start-up
  measurements recorded in `docs/benchmarks/` and in this ADR.
- **Fallback (blueprint):** performance work within the single codebase; ADR + owner decision before any native code.
- **Related gate:** the Capacitor choice is also tied to G-09 (Capacitor apps acceptable to stores; fallback: additional
  native-capability integration via existing plugins) — see [implementation plan](../reference/implementation-plan.md).
- **Result (2026-12-08, P1.01): one-build part — pass** for browser, Electron and Capacitor Android: the same
  `vite build` output rendered unmodified on all three (same build id; Android web assets byte-identical to `dist/`;
  Electron hardened, no native source committed). Pending: iOS and macOS runs (P1.03, MV-01) and the Android
  scroll/start-up budgets (P1.02). Setup and numbers: [G-01 shell spike](../benchmarks/g01-shell-spike.md).
- **Result (2026-12-08, P1.02): Android budgets, 100k-row windowed list, Android API 37 emulator (Mac mini,
  WebView 156, software GPU), debug APK.** Warm start to first list rows **pass**: 351–464 ms (median 444,
  5 runs; [TARGET] ≤ 800 ms). Scroll frame budget **fail on the emulator**: script-driven fling p95 33.4 ms,
  21–24 % of frames miss a vsync, gfxinfo frame p50 40 ms also for a touch fling, while the idle control holds
  60 Hz — the emulator renders through SwiftShader, so this is not a device verdict. Frame budget **pending
  MV-07** (physical mid-range Android, same script); fallback if it also fails: performance work in the single
  codebase (compositor-driven scrolling, cheaper rows, release build), ADR + owner decision before any native
  code. Setup and numbers: [G-01 mobile scroll and start-up](../benchmarks/g01-mobile-scroll-startup.md).
- **Result (2026-12-08, P1.03): Apple run kit.** Kit (scripts + MV-01 checklist) for iOS WKWebView and macOS
  Electron on the Mac mini. **macOS Electron (M4, 120 Hz, unpackaged): pass** — warm start to first list rows
  398–428 ms (p95 428; [TARGET] ≤ 1 s), script fling p95 10.3 ms, no missed vsync. **iOS: pending MV-01**
  (physical older iPhone). On the iOS 27.2 simulator the same build renders (`capacitor-ios`); page work to first
  rows 108–123 ms warm, fling p95 17 ms with 0 % missed vsync (WebKit rounds rAF to 1 ms), but launch → page
  navigation start ~3.4 s through `simctl --console-pty` — a simulator/tool number, not a device verdict
  (summary: warm p95 3,562 ms vs 800 ms). Fallback if MV-01 fails: performance work in the single codebase, ADR +
  owner decision before any native code. Setup and numbers: [G-01/G-02 Apple run kit](../benchmarks/g01-apple-run-kit.md).
- **Result (2026-12-09, P3.03): G-09 dry run — pass.** Local signing scripts for macOS, Windows, Linux, iOS and
  Android (unsigned by default, refused under any CI marker, credentials only from outside the repository) and a
  store-policy checklist. Preflight of the G-01 spike: Electron hardening passes; the Capacitor config is still
  debuggable (2 blockers, fixed in the release config, P16.09). Store acceptance and signed builds: **pending
  P3.04** (M07–M09). Detail: [G-09 store review and signing dry run](../benchmarks/g09-store-signing.md).

## Alternatives

- **Flutter UI + Rust client core via FFI (v1.0).** Superseded; "Flutter client" and "Rust client core" are on the
  removed-from-product list ([vision and scope](../product/vision-and-scope.md)) and must not be reintroduced without an owner decision.
- **Per-platform native feature code (Swift/Kotlin/…).** Rejected by D-06. Even if G-01 fails, the blueprint fallback is
  performance work inside the single codebase first.
- **On-device inference of any kind.** Removed from product (D-10); see [ADR-0008](0008-decision-model.md).

## Consequences

- One codebase and one test suite on all surfaces (mitigation for the Medium risk "simultaneous six-surface launch
  multiplies QA and release work").
- Accepted High risk: one web codebase must feel native on phones — gates G-01, G-02; performance budgets are release blockers.
- Accepted High risk: XSS in the shared client affects every surface — CSP, sandboxed reader ([ADR-0003](0003-html-reader-sandbox.md)), Electron hardening.
- Accepted Medium risk: store rejection of web-view-based mobile apps — gate G-09.
- A capability matrix is published where a surface differs (e.g. background behavior) ([distribution](../self-hosting/distribution.md)).

## Enforcement

- `invariants:check` **INV-LANG** (no hand-written Swift/Kotlin/Java/C#/C++/Dart, no client Rust) and **INV-SHELL** (no feature
  code in `apps/shell-*`) enforce I-01; **INV-CLIENT-AI** (dependency denylist) enforces I-02. Path rule: `.claude/rules/shells.md`.
- Acceptance tests ([acceptance matrix](../quality/acceptance-matrix.md)): **E01** six-surface fresh start from the same client
  build; **E19** performance budgets incl. mobile scroll/start gate.
- Phase wiring (TODO): G-01 spike in P1; the three shells are built in P6; E01/E19 run in P17.
