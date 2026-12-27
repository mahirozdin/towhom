# Verification

> Last updated: 2026-12-27 — P22.26, P22.24, P20, P22.11, P22.09, P22.08, P17.37, P21.01, P20.13, P20.03, P17.26, P17.36, P17.35, P17.34, P17.31, P17.30, P16.29, P17.12, P16.23, P14.25, P17.03, P17.06, P17.05, P17.02, P17.01, P16.10, P14.12, P12.09, P16.01
> Source: project system ([ADR-0016](../adr/0016-project-system.md), [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md)) · Owner of: verification layers K1–K4, the merge gate, the run test and the status of every machine-enforced gate

A rule that only a document states is a wish; a gate enforces it. Every invariant in [AGENTS.md](../../AGENTS.md)
names its enforcement, and this file tracks whether that enforcement exists yet. Commands: [commands.md](commands.md).
Test strategy and fixtures: [testing.md](../quality/testing.md); release acceptance E01–E20:
[acceptance-matrix.md](../quality/acceptance-matrix.md).

## Layers

Every task still closes with a real test; what changes is **when** the expensive checks run — once per phase.

| Layer | When | What runs | Who | Then |
|---|---|---|---|---|
| **K1 — task** | End of every atomic task | `npm run verify:task -- <path>`: the narrowest test that proves the acceptance criterion (one crate's `cargo test -p`, for all client paths together one `vitest related` run: the test files that import one of them, and a named test file itself (P17.37), a shell package's `test` for `apps/shell-<name>`, a spike's `npm test` for `spikes/<gate>`, a repo tool's `npm test` for `tools/<tool>`, the declaring package's `[[test]]` target for a `tests/load`, `tests/chaos` or `tests/drill` file — `affected.py --suite`, P17.01, P17.04) · `security:suite` for a `tests/security` file (P17.05) · the cheap gate whose input changed (`*.md` → `docs:check`, `docs/blueprint/**` → `blueprint:check`, `infra/scripts/**`, `infra/perf/**` and the other `perf:check` inputs → `gates:test` (P17.02), `infra/observability/**` and `docs/operations/runbooks.md` → `gates:test` (`ops:check`, P17.06), `.github/**` → `ci:guard`, backend/client sources or `tests/security/**` → `security:check` (P17.05)) · `invariants:check` and `arch:check` always · critical path → the area's extra gate from its `.claude/rules/` file | Implementing agent | Checkbox + `RUNLOG.md` row + **local** commit |
| **Per-task check** | After K1 | Only that task's diff + acceptance criterion + invariants | Short, cheap reviewer | Fix immediately on a violation |
| **K2 — phase end** | Once, when all tasks of the phase are done | `npm run verify:batch` (all gates incl. `arch:check`, `contracts:check` and `i18n:check`, Rust fmt/clippy/test, client lint/typecheck/test/build) + `npm run verify:smoke` (real run) | Test agent (does not fix code) | Review → bounded fix loop → decision layer ([workflow.md](workflow.md)) |
| **K3 — CI** | Only on manual dispatch (`workflow_dispatch`) or when another workflow calls it (`workflow_call`) | `.github/workflows/ci.yml` → one job per K2 lane (`gates` after `bootstrap.sh --no-services`, `rust`, `client`) + `smoke` (`verify:smoke`) on `[self-hosted, linux, towhom-ci]` | Whoever wants a clean-environment run | **Not** a merge gate; no PR/push/schedule trigger |
| **K4 — human** | When a human is available | Real devices and accounts, visual/aesthetic judgment, store and payment flows | Human | `TODO.md` → "Manuel doğrulama kuyruğu" |

K1 "narrow" is not "token": it is the smallest test that really proves the task's acceptance criterion. New
behavior without a test gets a test first. While `backend/` and the pnpm workspace do not exist, the
component steps print `SKIP — <component> not present yet`; once a component's manifest exists, a missing tool
or a missing step script is a `FAIL`, never a skip.

## K2 time budget

- Target: `verify:batch` **≤ ~10 minutes**. Since P4.04 it runs three lanes in parallel — gates, Rust
  (fmt → clippy → test, sequential because they share `target/`) and
  client (frozen `pnpm install` → lint → typecheck → test → build; Vitest runs files in worker threads, half the
  cores) — and prints `TOTAL verify:batch <s>s`; above `VERIFY_BUDGET_S` (default 600) it prints `OVER BUDGET`.
  If it grows past that, parallelize further before accepting it: heavy integration and performance runs as
  separate steps. K1 needs no parallelization (narrow target).
- **A busy machine** (P22.09): other sessions share the processors, so a test never proves an order of events with a short
  time. "Does not happen yet" gets a limit far longer than the test, "happens in the end" a short one, as two tests.
  A client test over the whole app waits with [`act-support.ts`](../../apps/client/tests/act-support.ts): crypto and
  WebAssembly are counted, a finished test's `step` fails, and chunks load in `beforeAll`.
- A Playwright file under `apps/client/e2e/` has no vitest test of its own: the task runs that spec with Playwright.
- **Rust tests** (P17.26): [`rust_tests.py`](../../infra/scripts/rust_tests.py) builds with `cargo test --no-run`, then
  runs every test binary and the doctests, 8 at a time (`TOWHOM_TEST_JOBS`). Suites that assert tight times
  (`EXCLUSIVE`: `load_api`, `load_inference`, `preprocess`, `fuzz_smoke`, `serving`) run alone after the pool;
  `load_classified`, which mostly waits, runs beside everything. With `TOWHOM_TEST_DATABASE_URL` (one shared server,
  whose roles are server-wide) every suite runs one at a time. A binary that fails, dies or prints no test summary
  fails the step. Same 1147 tests, 2026-12-22: `cargo test` 941 s, this 246 s. Proof: `test_rust_tests.py`.
  K1 uses it too (`--each`): every named crate once, however many of its files are named, each built by itself.
- **Whole gate** (P17.26): `verify:batch` + `verify:smoke` ≤ 15 minutes, both with `--since <phase base sha>`.
  Median before: 27 min (73 runs, 8–22 December). **Met 2026-12-23/24:** three green gates in a row on commit `822137d`,
  12.3, 12.3 and 12.5 min (batch 250–262 s, smoke 487–489 s, no rerun). Base `81d263b`, a real phase base: every Rust
  suite, the client with its build, all five smoke scenarios. Conditions: idle host, warm Rust build and Docker layers,
  files of the phase touched before each gate but no code changed between them. A red gate does not count, because a
  failed scenario stops early.
  - A gate can still take longer: the benches wait for the image builds, and in the first gate of the series before these
    took about 15 minutes (24.8 min in all; probably an evicted Docker build cache, not proven); the next one took 12.5 min.
  - The third gate of that series was red (Firefox action feedback 50.0 ms beside the lanes), as was the chain gate of
    2026-12-23 (Chromium 91 ms); since then the `@timing` scenarios run after the lanes (see "Lanes and scope").
  - Earlier gates of 2026-12-22/23, green and red: the P17.26 rows in [RUNLOG.md](../../RUNLOG.md).
- **Scoped K2** (owner decision 2026-12-06): the chain runs `npm run verify:batch -- --since <phase base sha>`.
  `infra/scripts/affected.py` maps every file changed since that sha (committed, uncommitted, untracked) to
  the steps that own it: `docs:check`, `invariants:check`, `arch:check` always; a crate → `cargo clippy/test -p`
  for it and every workspace crate depending on it; `backend/Cargo.*`, migrations, `contracts/**` → the whole
  workspace; a client source → `vitest run --changed <sha>` (module graph) + lint/typecheck/build; manifests and
  lockfiles → the whole client and the supply-chain gates. A path without a known owner, a toolchain pin or a
  git error makes it the full batch (`SCOPE full — …`); steps left out print `SKIP <step> — untouched since`.
  The full batch (no `--since`) stays the nightly and pre-release run. Proof: `test_affected.py`, `test_verify.py`.
- **Target size** (2026-12-12, 70 GB target incident): dev/test builds use `debug = "line-tables-only"`, no debug
  info for dependencies and no incremental builds (`backend/Cargo.toml`, `CARGO_INCREMENTAL=0` from
  `toolchain.py env`). Every K1/K2 ends with `infra/scripts/prune_target.py`: over `TOWHOM_TARGET_MAX_GB`
  (default 20) it keeps the newest build unit per package and kind, drops `incremental/`, prints `PRUNE …`; a
  target cargo is building in is skipped. Proof: `test_prune_target.py`, `test_verify.py`.
- Temporary files: gate scripts never write fixed `/tmp` paths; they use `mktemp -d`, which follows `TMPDIR`
  (the phase workflow points it into its own worktree).
- A budget overrun is a TODO task (`chore(test): parallel K2 …`), never silently accepted; the phase row in
  `RUNLOG.md` records the K2 duration.

## K2 red

Find the breaking task with `git log --oneline <phase-start>..HEAD`, or `git bisect run` (one commit per task
makes this cheap). The fix is its own commit + `RUNLOG.md` row. No merge until the phase is green; if fix rounds
and the decision layer cannot make it green, the phase is parked and the chain continues with independent phases
([workflow.md](workflow.md)). Long commands run in the background and are awaited, never polled with `sleep`.

## Run test (`verify:smoke`)

A task whose unit tests pass but whose app does not run is not done. `infra/scripts/smoke.sh` is a deterministic
script, so the test agent only runs it and reads the result:

| State | Result |
|---|---|
| No runnable app (`backend/bin/api` and `apps/client/package.json` both absent) | `SKIP smoke — no runnable app yet (wired in TODO P4)`, exit 0 |
| App exists, `infra/smoke/run.sh` missing | `FAIL smoke — app exists but smoke is not wired`, exit 1 (no permanent fake gate) |
| App exists, smoke wired | Runs the flow; exit status of the flow |
| `verify:smoke -- mobile` (P12.14) | Runs `infra/smoke/mobile.sh` instead of `run.sh`; FAIL with the reason when no single Android device is ready; unknown mode → FAIL |

**Lanes and scope** (P17.26). Five scenarios: `app` (start page, CSP, offline, accessibility, backend down), `corpus`,
`surfaces`, `bench`, `selfhost`. `npm run verify:smoke -- --since <phase base sha>` runs those whose inputs changed
(`SMOKE_RULES` in [`affected.py`](../../infra/scripts/affected.py); an unknown path runs all, nothing touched prints
`SKIP smoke`); without `--since` all of them run (nightly, CI, release). The functional scenarios and the self-host e2e
run side by side while the eight bench surfaces build and seed. Times are measured only after the functional lanes, the
image builds and all seeding are over: first the UX scenarios tagged `@timing` (≤ 50 ms action feedback, the lanes leave
them out; at most 9 ms on an idle host, 50 and 91 ms beside the lanes), then the benches, one surface at a time
([bench-turn.ts](../../apps/client/e2e/bench-turn.ts)). A waiting bench gives up only when the run stands still: 1,000 s
without a new mark or a new line in the log of a functional lane (the `app` lane alone took over 1,100 s on 2026-12-27). A seeded
store must outlast that wait, so Chromium's warm start uses a profile on disk (P17.35). The Electron runtime is unpacked once,
before any lane starts: lanes that each unpacked it broke each other's launch (`spawn ETXTBSY`); a ready distribution in
`ELECTRON_OVERRIDE_DIST_PATH`, at the path the electron package itself resolves (P17.36), is used as it is, without an
install. A
red lane does not stop the other functional lanes and prints every failed test's error block (up to 80 lines each, a cut is
marked, colour codes are removed; P17.30, P17.34); the `@timing` scenarios then run at once, the benches do not run.
A new Docker network on the host makes Chromium cancel requests in flight (`ERR_NETWORK_CHANGED`); specs take `test` from
[network-change.ts](../../apps/client/e2e/network-change.ts), which loads the page again for that error only, also when the
page itself had started the load (back from the sign-in). A visual baseline of the app waits with `settled` until the screen shows what the fake server holds. Measured 2026-12-22 in two groups:
`app corpus surfaces selfhost` 308 s, `bench selfhost` 450 s.

Wired in P4.05 ([infra/smoke/run.sh](../../infra/smoke/run.sh), about 25 s): build `towhom-api` → start it with the
fake-provider stub (`--fake-provider`, `GET /health` only) on a free loopback port → start the Vite client on a
second free port, proxying the same-origin `/api` prefix to that backend (I-03), with a dependency cache of this run
(`TOWHOM_VITE_CACHE_DIR`, P22.11), so a developer's server of the same checkout keeps its own → Playwright (headless Chromium,
[e2e/start-page.spec.ts](../../apps/client/e2e/start-page.spec.ts)) opens the start page and waits for
`data-backend="ok"` → stop the backend → the same spec must now **fail**, and passes only when told to expect
`down`; a smoke that passes without a backend is itself a FAIL (that negative run is the start-page spec only). The
backend-up run executes every spec in `apps/client/e2e/`: since P6.10 also
[e2e/offline.spec.ts](../../apps/client/e2e/offline.spec.ts), E04's offline round trip on the web page and in the
Electron shell (its own `app://` test build, a virtual X display on Linux; the fake provider answers `/v1/*` through
Playwright request routing until the backend serves sync and actions). Since P22.08 also `overflow.spec.ts` (nothing sticks out at ten
widths, about 5 min), `states.spec.ts` (axe on every state and, at 390 px, on every screen) and `design-visual.spec.ts` (53 baselines of
the shipped app; `--update-snapshots` only for a wanted change, with the reason in the commit). Since P11.05 the flow also runs the reader corpus
gate (`apps/client/playwright.corpus.config.ts`, [tests/html-corpus/](../../tests/html-corpus/README.md)): golden-corpus
structure + visual regression and the escape probes with their controls in Chromium, Firefox, WebKit and the Electron
shell (Firefox/WebKit are installed into the shared Playwright cache when missing; WebKit's missing host libraries come
from `infra/scripts/webkit_host.sh`, no root). Since P11.06 it runs the UX e2e that must hold on every surface
(`apps/client/playwright.surfaces.config.ts`): the optimistic mail actions in Chromium, Firefox, WebKit and the Electron
shell, each action's ≤ 50 ms feedback asserted on its first and only attempt in the page (over budget: one fresh
second run of the scenario, [second opinion](../benchmarks/client-perf.md#gate)); since P11.07 also mail search (Turkish
casing/diacritics and CJK in each surface's SQLite build, local first, coverage, server completion, filters); since
P11.08 the attachment explorer and contacts (sandboxed preview, sniff check, executables never opened, correspondent
history; the browser-download scenario runs in the three browsers only); since P11.09 the connection / sync health and the
offline scope (offline, server outage, Retry now, reconnect sends the waiting changes, provider outage, scope narrowing
removes local copies only, EN + TR); since P11.18 the UX-01 Important/Unified Inbox (account filter, "Why important?"),
UX-02 provider folders and pane layouts and UX-03 reader (thread, real sender and Reply-To) scenarios, whose visual
baselines stay Chromium-only in the default config; since P12.09 the E01 journeys — sign-in, connecting an iCloud mailbox and sign-out in
the shipped app, read → compose → send on the mail harness; since P20.03 the persisted session (reload, offline reload,
one active tab) in the three browsers — with each surface's reported capabilities checked against
the [capability matrix](../product/capability-matrix.md) ([ADR-0023](../adr/0023-e01-journeys-machine-surfaces-android-mobile-smoke-later.md)). Since P11.10 it ends with the client performance benches
(`apps/client/playwright.perf.config.ts`, [client performance benches](../benchmarks/client-perf.md)): 100k-message
list, open, search and scroll frame on the four surfaces, one worker; a median over the baseline × load factor × 2 + 5 ms (in-page CPU
calibration) or a missing baseline fails, the p95 against the [TARGET] budget is recorded (enforced only with `PERF_ENFORCE_BUDGET=1`); this step
took about 9 minutes before P17.26 (seeding 100k messages per surface). Since P17.12 the start-up and desktop memory benches
follow (`apps/client/playwright.startup.config.ts`, [start-up and desktop memory](../benchmarks/startup-memory.md)): web
cold first load to interactive over a broadband profile (three browsers), web/desktop warm start to a persisted cached
inbox (Chromium, Firefox, Electron) and Electron process-tree memory idle and with a thread + composer, gated like the
client benches against `apps/client/e2e/startup-baseline.json` (memory: baseline × 1.25 + 25 MB). Since P16.04 it ends with the fresh self-host e2e
([infra/compose/e2e/run.sh](../../infra/compose/e2e/run.sh), Docker; builds the three images unless
`SELFHOST_SKIP_BUILD=1`, removes what it built, always `down -v` of its own compose project only: since P16.23 a
`SELFHOST_PROJECT` other than `towhom-selfhost-e2e[-<suffix>]` or a project that already has containers, volumes or
networks is refused before anything starts, so the teardown never reaches an existing deployment; since P16.29 a run
reserves its project name with an exclusive `flock` on `/tmp/<project>.lock` (a fixed, not configurable path) held for
the whole run, so a concurrent run on the same name is refused before any docker call and never tears the live one down; the smoke's own run waits up to 20 minutes for the live one to end (`SELFHOST_LOCK_WAIT`) and says so every minute, which the waiting benches count as progress (P22.24; the empty lock file stays behind and reserves nothing by itself); since P17.31 one idle container, `<project>-keepalive-<random>` (never a name another job could hold), stays open from before the build to the
end of the teardown, because the host stops Docker every 5 minutes while no container runs and a build does not count): the production compose from scratch plus a test
identity provider and a provisioned Stalwart; the official web client (Chromium) and the Electron shell
(`apps/client/playwright.selfhost.config.ts`, [e2e/selfhost.spec.ts](../../apps/client/e2e/selfhost.spec.ts)) sign in —
the first with the `TOWHOM_BOOTSTRAP_CODE` migrate printed, Electron through the `towhom://auth/callback` deep link
from `app://towhom` —, connect Stalwart over IMAP/SMTP implicit TLS, read the seeded message and send one each; both
come back into the INBOX and are found over IMAPS. Since P20.13 a third test changes the mailbox password on that
Stalwart: the app shows "Needs sign-in", Stalwart's own log holds one refused login of worker and api together, the new
password resumes the same account and its scheduled send, and a cut network shows "Sync problems". About 10 minutes with built images; the images keep the Rust dependencies in their own
layer and the model download in a BuildKit cache mount (P17.26).

**Android mode** (`npm run verify:smoke -- mobile`, P12.14, [ADR-0023](../adr/0023-e01-journeys-machine-surfaces-android-mobile-smoke-later.md); optional, never part of the default run, K2, CI or a merge gate, ADR-0018): [infra/smoke/mobile.sh](../../infra/smoke/mobile.sh) checks for exactly one ready device (`ANDROID_SERIAL` picks one; no adb / no device / unauthorized / several devices → FAIL with the reason), then [e2e/journeys-android.spec.ts](../../apps/client/e2e/journeys-android.spec.ts) (`playwright.mobile.config.ts`) builds the journey test build into the debug-only Capacitor variant ([smokeVariant.cjs](../../apps/shell-capacitor/src/smokeVariant.cjs): WebView debugging on, its own application ID `app.towhom.client.smoke`, cleartext to loopback only; the shipped configuration keeps refusing debugging), installs it fresh, serves the fake backends on the host over `adb reverse`, and runs the P12.09 journeys plus the Android capability column in the app's WebView; the app and the reverse port are removed afterwards. First device run 2026-12-17: API 35 x86_64 emulator, about 4 minutes, PASS (it found the Keystore plugin-proxy hang fixed in P12.14).

Servers run through the machine's resource manager
(`t3-resource start --kind server`), or as child processes on the CI runner / with `SMOKE_NO_RESOURCE_MANAGER=1`;
never `nohup`/`setsid`; the exit trap stops them. Chromium: `CHROME_PATH`, else the build pinned by
`@playwright/test` (1.64.1 → Chromium 1248 in `~/.cache/ms-playwright`).

The flow grows with the product: once PostgreSQL, sign-in and the fake provider exist (TODO P5/P6) it becomes sign in
→ add a fake-provider account → initial sync → inbox lists messages → open the reader → save a draft. No paid
external call, no real account, no public publish — those are K4.
Provider-backed flows join the run test as the Providers phases land (Stalwart as the reference JMAP/IMAP server,
see [testing.md](../quality/testing.md)).

## Mobile and Apple builds

Never in CI and **not a merge gate** (owner rule). Before merge the client runs only the fast local checks:
lint/typecheck + unit and component tests. Emulator or device runs happen during development when a change needs
them; iOS/macOS builds run only on the separate Mac. Anything that needs real-device or store evidence becomes a
row in the K4 queue in `TODO.md`; it blocks the phase/release close, not the merge.

## CI rule

`.github/workflows/ci.yml` runs four jobs (P4.12), each with the literal `runs-on: [self-hosted, linux, towhom-ci]` and a
`timeout-minutes`: `gates` (fresh checkout → `bash infra/scripts/bootstrap.sh --no-services` → `verify.sh batch gates`),
`rust` (`verify.sh batch rust`), `client` (`verify.sh batch client`) and `smoke` (`needs` all three; bootstrap, then
`npm run verify:smoke` with `SMOKE_NO_RESOURCE_MANAGER=1`). Jobs use the runner's pinned toolchains and never download one;
the Postgres + Stalwart development stack is not started in CI until a backend test needs it. All jobs are
triggered only by `workflow_dispatch` or `workflow_call`, with `concurrency: ci-${{ github.ref }}`. No hosted
labels, no matrix, no mobile/Apple build, no reusable workflow from another repository — `ci:guard` enforces
E1–E4. The merge gate is local K2; if the runner is offline the merge is not blocked (note
"CI: runner offline, local K2 PASS" in the PR). Rationale and the deviation from blueprint §18.2:
[ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md).

## Gate status

Rule for every new gate: **prove it once with a deliberate violation** — inject a violation, see the gate fail
with the right code, revert, see it pass — and keep that proof as a regression test (`infra/scripts/test_*.py`,
run by `gates:test`). Re-prove only when the gate's logic changes. Beware fake gates: a command that does not
fail is not a check until you have seen it fail (a test runner that finds no config and exits 0 checks nothing).

### Wired

| Gate / check | Enforces | Command | Proof | Status |
|---|---|---|---|---|
| D0 required inputs | root contract files exist | `docs:check` | `test_docs_check.py` | wired |
| D1 relative links | no broken Markdown links/images | `docs:check` | `test_docs_check.py` | wired |
| D2 traceability matrix | blueprint → living docs, loss = 0 ([blueprint-map.md](../reference/blueprint-map.md)) | `docs:check` | `test_docs_check.py` | wired |
| D3 ADR consistency | ADR files == ADR index == `ARCHITECTURE.md`; template headings | `docs:check` | `test_docs_check.py` | wired |
| D4 commands ↔ manifest | [commands.md](commands.md) == `package.json` scripts | `docs:check` | `test_docs_check.py` | wired |
| D5 living-doc header | "Last updated" header on living docs | `docs:check` | `test_docs_check.py` | wired |
| D6 root contract references | rule files scoped (`paths:`) and linked from `AGENTS.md`; invariant IDs defined | `docs:check` | `test_docs_check.py` | wired |
| D7 feasibility gate outcomes | every gate G-01… in the [implementation plan](../reference/implementation-plan.md#feasibility-gates) and its ADR Status line states pass, fail + fallback or "pending M.." (P3.08) | `docs:check` | `test_docs_check.py` | wired |
| Doc budget | `AGENTS.md` ≤ 120 lines/10 KB, `CLAUDE.md` ≤ 20 lines, rules ≤ 60 lines, `TODO.md` ≤ 60 KB, `RUNLOG.md` ≤ 40 KB | `docs:check` (`doc_budget.py`, `next_task.py --check-budget`) | `test_doc_budget.py`, `test_next_task.py` | wired |
| `blueprint:check` (B0–B3) | I-17 frozen blueprint | `blueprint:check` | `test_blueprint_check.py` | wired |
| INV-LANG | I-01 no Dart/Flutter, no hand-written native code outside Capacitor-generated `ios/`/`android/`, no Rust on the client | `invariants:check` | `test_invariants_check.py` | wired |
| INV-SHELL | I-01 no UI feature code in `apps/shell-*` | `invariants:check` | `test_invariants_check.py` | wired |
| Platform-branching lint | I-01 outside `src/platform` and `src/store` no user-agent/platform sniffing, shell globals or packages, `in` probes on `navigator`/`window`, or direct Service Worker/Push/Notification/File System Access use (P6.02) | client lint (`eslint --max-warnings 0`, K2 client lane) | `apps/client/tests/platform-lint.test.ts` (15 planted violations rejected; capability-flag branching and `src/platform` accepted) | wired |
| INV-CLIENT-AI | I-02 no client-side inference packages | `invariants:check` | `test_invariants_check.py` | wired |
| INV-PROVIDER | I-04 no Gmail REST / Microsoft Graph SDKs or API hosts | `invariants:check` | `test_invariants_check.py` | wired |
| INV-LICENSE | I-13 open source under AGPL-3.0-only: L1 root `LICENSE` is the GNU AGPL v3 text · L2 manifests declare `AGPL-3.0-only` · L3 SPDX header in every hand-written source file (generated, vendored, `spikes/**` exempt) · L4 no stale license wording in public-facing files | `invariants:check` | `test_invariants_check.py` | wired |
| INV-SECRETS | no secrets in the repository (blueprint §18.1) | `invariants:check` | `test_invariants_check.py` | wired |
| Security suite (P17.05) | blueprint §17.1 security class: every class in `tests/security/registry.json` covered by existing evidence or naming its open follow-up; SAST rules (TLS off, run-time SQL, sockets outside the egress guard, shell, weak hashes, library printing, eval, HTML sinks, Electron isolation, `postMessage('*')`) with reviewed exceptions; INV-SECRETS patterns over HEAD's history | `security:check` (K2 always), `security:suite` (K1 for `tests/security`) | `tests/security/test_security.py` | wired; open: backup canary scan (P17.03), penetration test (P17.08, M18) |
| INV-NO-BODY-COLS | I-06 schema part: no body/MIME/attachment/prompt/embedding columns in migrations | `invariants:check` | `test_invariants_check.py` | wired; the live catalog scan (`storage::harness::no_body_violations`, P5.14) adds backend full-text/vector search and runs in every migration test |
| Migration harness | fresh + stepwise upgrade with seed data + down per version for `backend/migrations/`; row conventions (`uuid` IDs, `timestamptz`, server-owned `revision BIGINT`, final tombstones); tenant lint (forced RLS + policy on `organization_id` tables, tenant-inclusive FKs, P5.03) | `cargo test -p storage` (K1 for `backend/crates/storage`, K2 `cargo test`) | `backend/crates/storage/tests/migrations.rs` (synthetic sets: leaky down, missing down, data loss, unseeded table, `timestamp` column, broken SQL, orphan seed; lint: 13 planted violations) | wired (needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL` or Docker) |
| ARCH-DECISION | I-05 crate-graph part of E11: `decision-engine` never depends on `ai-gateway` (direct, through another workspace crate, renamed, dev/build/target sections) and has no LLM client crate in its closure | `arch:check` | `test_arch_check.py` · manual on the real repo: `ai-gateway` path dependency added to `decision-engine` → exit 1 (P4.11) | wired |
| ARCH-FACADE | I-11 crate-graph part: the REST/MCP façades `server-api` and `agent-api` depend on no `provider-*`, `connection-manager`, `provider-sync`, `mime` or `storage` crate and on no database driver or mail-protocol crate; they reach mail and data only through the shared service layer (`bin/*` are composition roots) | `arch:check` | `test_arch_check.py` · manual: `storage` added to `server-api` → exit 1 (P4.11) | wired |
| ARCH-VAULT | I-10: only `connection-manager` enables the `storage` feature `vault-open` (no other crate in any dependency section, no other storage feature or default); SQL on `provider_secrets` in backend sources (tests excluded) only in `backend/crates/storage/src/vault.rs` | `arch:check` | `test_arch_check.py` · manual: `vault-open` added to `auth`'s dev-dependency → exit 1 (P5.08) | wired |
| ARCH-FEATURE | I-11 client part: `apps/client/src/features/**` (tests excluded) uses no `fetch`/XHR/WebSocket/EventSource/`sendBeacon`, no IndexedDB/Web Storage/Cache Storage/OPFS, no HTTP or local-database package and no value import of `src/sync` or `src/generated` (type-only allowed); data goes through the query/state layer (`src/store`) | `arch:check` | `test_arch_check.py` · manual: planted `fetch()` in `src/features/planted.ts` → exit 1 (P4.11) | wired (passes on 0 feature files until features exist) |
| Workspace capability gate (P21.01) | every capability the mail workspace, the reader and Settings can take is wired in the real `<App/>` (probes check the requests that leave the client), or is `notWired` with an open task of [TODO.md](../../TODO.md) | client typecheck (a new prop without an entry) + [app-workspace-capabilities.test.tsx](../../apps/client/tests/app-workspace-capabilities.test.tsx) in every client suite run | in-file: a mail area that lost the screener, closed and unknown tasks · manual: each source removed from `mailArea.tsx` and `SignedInMail.tsx` in turn → red with its name; a planted prop on `MailWorkspaceProps` and `MessageReaderProps` → `tsc` red | wired; a change of `TODO.md` alone does not select it, so close a task together with its probe |
| `ci:guard` E1–E4 (+ W1 warning) | I-18 self-hosted only, no hosted labels, no foreign reusable workflow, no mobile/Apple build | `ci:guard` | `test_ci_guard.py` | wired |
| `bootstrap.sh` setup flow | fresh checkout → frozen dependency install, `.env` rendered once from `.env.example`, dev stack up, every gate; second run changes nothing; `--check` read-only; any failing step → exit 1 | `bash infra/scripts/bootstrap.sh` | `test_bootstrap.py` (stub tools), `test_dev_env.py` · manual: real run on a machine without `.env` → stack up (PostgreSQL 18.6 answers), second run leaves `.env` byte-identical (P4.12) | wired |
| Production compose + images (P16.01) | blueprint §15.2: third-party images pinned by digest, non-root uid + read-only root fs + `cap_drop: ALL` + `no-new-privileges` + limits on every service, one-shot `towhom-migrate` before api/worker, health checks, only the TLS proxy publishes ports, internal data network, no secret value in compose/`.env` (random `init-secrets.sh` files, written once, partial DB set refused); the API serves the web bundle and keeps the JSON 404 on API paths | `gates:test` (static, needs Docker Compose) · `bash infra/compose/boot-test.sh` (live boot, manual) | `test_compose.py` · `backend/bin/api/tests/{migrate,web_root}.rs` · `backend/crates/server-api/tests/web.rs` · boot test: fresh secrets → build → `up --wait` → HTTPS `/`, client route, `/api/health`, `/api/v1/capabilities`, typed 404, HTTP→HTTPS, uid/read-only/caps/ports/internal-network per container (PASS 2026-12-13; red first on the caddy file capability under `cap_drop: ALL` and on the redirect code) | wired |
| Config schema + admin bootstrap credential (P16.10) | blueprint §15.2: one machine-readable schema of the production settings checked before start (unknown name, malformed value, partial sign-in/MCP set, missing/empty secret file → exit 2, value never echoed; schema ↔ compose ↔ `init-secrets.sh` in step); a fresh instance closed to every sign-in until the first one presenting the one-time code `towhom-migrate` prints once (hash only), which becomes the instance admin; then open (KR42) | `gates:test` · `cargo test -p auth -p api -p server-api` (database) | `test_config_schema.py` · `backend/crates/auth/tests/bootstrap.rs` · `backend/bin/api/tests/bootstrap_code.rs` · `backend/crates/server-api/tests/sign_in.rs` · boot test runs `check-config.py` and checks the printed code | wired |
| CI jobs | `ci.yml` has the `gates`/`rust`/`client`/`smoke` jobs, manual dispatch only, self-hosted label on each | `ci:guard` | `test_ci_guard.py` (`test_project_ci_jobs`) | wired |
| `verify:batch` orchestration | every K2 step present; any red step (e.g. a planted lint error) fails the batch; lanes run in parallel; named lanes only (`batch rust`); budget overrun reported | `verify:batch` | `test_verify.py` (stub toolchains) + `apps/client/tests/lint-gate.test.ts` (real ESLint config rejects planted `any`, unused var, rules-of-hooks) · manual: planted `any` in `apps/client/src` → `pnpm -r run lint` exit 1 (P4.04) | wired |
| `verify:smoke` fake-gate guard | run test cannot stay `SKIP` once an app exists | `verify:smoke` | `test_smoke.py` (no app → SKIP, app without `infra/smoke/run.sh` → exit 1) | wired |
| `verify:smoke` run test | the real backend + web client start and the start page reaches the backend in a browser; with the backend stopped the run fails | `verify:smoke` | in-flow negative check (backend stopped → spec must fail) + `test_smoke.py` (a failing flow fails the gate; servers stopped by `stop_server` and the exit trap; every run in a session of its own that must be empty afterwards, also after a timeout or a stopped or killed test, P22.26) · `backend/bin/api/tests/health.rs` · `apps/client/tests/backend-status.test.tsx` (P4.05) · E04 offline round trip, web + Electron (`apps/client/e2e/offline.spec.ts`, P6.10) · reader corpus gate on four surfaces (`apps/client/e2e/html-corpus*.spec.ts`, P11.05) · optimistic actions on four surfaces (`apps/client/e2e/actions*.spec.ts`, P11.06) · search on four surfaces (`apps/client/e2e/search*.spec.ts`, P11.07) · attachments and contacts on four surfaces (`apps/client/e2e/explorer*.spec.ts`, P11.08) · sync health and offline scope on four surfaces (`apps/client/e2e/health*.spec.ts`, P11.09) · client performance benches with the regression gate on four surfaces (`apps/client/e2e/perf*.spec.ts`, `apps/client/tests/perf-gate.test.ts`, P11.10) · start-up and desktop memory benches (`apps/client/e2e/startup*.spec.ts`, `apps/client/tests/startup-gate.test.ts`, P17.12) · E01 journeys (sign-in + connect in the shipped app, read → compose → send) and the capability matrix on four surfaces (`apps/client/e2e/journeys*.spec.ts`, `apps/client/tests/capability-matrix.test.ts`, P12.09) | wired |
| Observability, telemetry, environments (P17.06) | I-15, §18.3, §1.6: metrics only from the closed catalogue with typed labels and hashed tenants, exposition leak scan; opt-in §1.6 telemetry allowlist rejects a whole event on any violation; latched cost kill switches; alerts over catalogued metrics with runbooks; isolated environments and a canary rollout aborting on paging alerts | `cargo test -p domain` (`tests/observability.rs`), `ops:check` (in `gates:test`) | `backend/crates/domain/tests/observability.rs` (red by mutation: consent gate, identifier check, latch), `infra/scripts/test_ops_check.py` (red by mutation of each rule) | wired as library + config; producers, `/metrics` endpoint, telemetry ingestion and the AI lifecycle check: P17.15 |
| E19 coverage and release gate | every §16.1 target has a registry entry with bench, record source and open follow-ups; a release needs a passing performance report of its commit (regressions block release) | `perf:check` (in `gates:test`), `perf:release`, `release.py assemble --perf-report` | `infra/scripts/test_perf_budget.py` (missing/changed target, missing bench, follow-up not open, client budget drift; regression, missing surface, small corpus, missing setup field, other build, backend over budget or of another build, `--final` with a pending or asserted-only metric), `test_release.py` (no or failing report refused) | wired (P17.02) |

### Pending

| Check | Enforces | Status |
|---|---|---|
| Client network-layer test (client opens connections only to the configured backend) | I-03 | wired (P6.03): `apps/client/tests/network-boundary.test.ts` in K1 and every K2 client lane — HTTPS/WSS-only backend resolution (plain only on loopback), deliberate provider-host calls (Gmail, Graph, EWS, Fastmail JMAP, iCloud) refused before fetch, live socket only to a backend path, CSP `connect-src` = backend, client lint rejects raw network APIs outside `src/sync`; `apps/client/e2e/network-boundary.spec.ts` in `verify:smoke` proves in Chromium that `connect-src` refuses a provider fetch/WebSocket/EventSource and allows `/api`. Red once each: guard removed → 11 tests failed; NETWORK_GLOBALS dropped from the lint → 8 failed; `connect-src` loosened to `https: wss:` → the e2e spec failed. A runtime custom server address on the official web app still needs the deployment to serve a matching CSP header (ADR-0013) |
| i18n key-parity check (English == Turkish keys, no hard-coded UI strings) | I-14 | wired: `npm run i18n:check` (EN/TR key parity, non-empty values, same `{placeholder}` names) runs in K1 when a catalogue or `i18n_check.py` changes and in every K2 (`verify:batch` gates lane); `tr.json` is also typed against the English keys, so a missing TR key fails `tsc`; the client lint (`no-restricted-syntax` on `src/**/*.tsx`) rejects literal JSX text, string/template expressions and literal `alt`/`title`/`placeholder`/`label`/`aria-*` text attributes. Proof `test_i18n_check.py` (missing/extra key, empty, non-string, placeholder mismatch; CLI exit 1 on a repo copy) + `apps/client/tests/i18n.test.tsx` (planted literals rejected, translated text passes) + `test_verify.py` (red `i18n:check` fails the batch) · manual: TR key removed → `i18n:check` exit 1 and `tsc` exit 2; `Inbox` literal in `App.tsx` → lint exit 1 (P4.08). Literals assigned to a variable outside JSX are not caught (review) |
| OpenAPI generated-code drift check | I-16 | wired: `npm run contracts:check` (contract lint + regenerate-and-diff of both clients) runs in K1 when `contracts/**`, a generated client or `openapi_gen.py` changes, and in every K2 (`verify:batch` gates lane, P4.07); proof `test_openapi_gen.py` (P4.06 lint; P4.07 CLI on a repo copy: hand edit of `generated.rs` or `api.ts` and a contract change without regeneration exit 1) + `test_verify.py` (red `contracts:check` fails the batch) · manual: hand edit of the real `generated.rs` → exit 1 (P4.07) |
| License and supply-chain gates (I-13: open source under AGPL-3.0-only; SPDX headers; permissive-only dependencies; contributor-agreement decision pending) | I-13 | wired (P4.10) in every K2: `license:audit` (client lane after the install; npm, pnpm and Cargo lockfiles; caniuse-lite CC-BY-4.0 is a reviewed exact-version exception), `lockfiles:check` + `--locked` cargo + `pnpm install --frozen-lockfile`, `vulns:check` (OSV, needs network), `bundle:check` (§16.1 entry ≤ 170000 bytes gzip, [TARGET]); INV-LICENSE and INV-SECRETS in `invariants:check`. Proof: `tools/license-audit/tests/test_license_audit.py` (deliberate GPL npm/pnpm/Cargo dependency), `infra/scripts/test_supply_chain.py` (manifest/lock drift, untracked or missing lockfile, foreign lockfile, stale `Cargo.lock`, advisory from a local OSV stand-in, expired ignore, OSV unreachable, entry over budget), `test_invariants_check.py` (INV-LICENSE L1–L4, INV-SECRETS), `test_verify.py` (each red step fails the batch) · manual on the real repo (2026-12-09): `react` bumped in `apps/client/package.json` only → `lockfiles:check` exit 1; `vite@5.0.0` in a copy of `pnpm-lock.yaml` → `vulns:check` 23 real OSV advisories, exit 1; budget lowered to 60000 → `bundle:check` exit 1 (entry 67658 bytes gzip) |
| Vault access tests; log allowlist scan | I-10, I-15 | vault table role separation wired (P5.05: `cargo test -p tenancy`, `backend/crates/tenancy/tests/mailbox.rs` + harness `role_violations`, red once with cross grants); vault writer, role and decrypt proofs wired (P5.08: `cargo test -p storage -p connection-manager`, `backend/crates/{storage,connection-manager}/tests/vault.rs`, red once: binding removed from the associated data → a row copied to another account opened; a foreign tenant's store answered with a distinct unique-key error before the fix) + `arch:check` ARCH-VAULT; log allowlist scan wired (P5.09: `cargo test -p domain -p storage`, `backend/crates/domain/tests/log.rs` + `backend/crates/storage/tests/log_scan.rs`; schema in [observability](../operations/observability.md#log-and-telemetry-schema); red once: scan without the canary check → 3 domain tests failed; a vault store that wrote the credential to the log → `log_scan` failed); product-login secrets stored only as hashes and redacted in `Debug` (P5.07: `cargo test -p auth`, `backend/crates/auth/tests/{oidc,sessions}.rs`) |
| E17 cross-tenant negative tests | I-09 | database part wired (P5.03: `cargo test -p tenancy`, `backend/crates/tenancy/tests/rls.rs`, red once with RLS off); endpoint/tool harness wired (P5.04: `cargo test -p tenancy -p server-api -p agent-api`; every contract operation and MCP tool needs a declared authorization and passes the negatives, red once per defect class); every remaining §9.4 table (P5.06: `backend/crates/tenancy/tests/schema.rs`, red once with RLS off; append-only lint for audit/ledger/consent); audit writer and operator access (P5.15: `cargo test -p storage --test audit`; tenant-bound writer, append-only for app and owner, operator role reads no table, every operator lookup audited; red once: operator role granted `SELECT` on mailbox_accounts → `role_violations`); acceptance (P14.09: `cargo test -p server-api --test tenancy --test http -p agent-api --test tenancy`; personal = team path and audit trail, §9.3 grant-scope matrix, agent tokens on every operation, every MCP tool; red once with the agent account filter off and with `send_as` allowed to modify); memberships, invitations and audit trail (P14.01: `cargo test -p server-api --test memberships`; foreign owner, outsider, other person and agent negatives per operation); organizations, teams, mailbox grants, policies (P14.25: `cargo test -p server-api --test organizations --test http`; foreign tenant, unmanaged account, foreign grantee/target and agent negatives per operation; red once with a read grant allowed to manage grants and with policies listed to every member); grows with each endpoint/tool |
| Jobs and outbox (ADR-0007): crash before ack, fencing, backoff + Retry-After, coalescing, lanes, dead letters | I-06, I-09 | wired (P5.10: `cargo test -p storage`, `backend/crates/storage/tests/jobs.rs` on PostgreSQL through the production-shaped app login; red once: `towhom_jobs_complete` without the fencing-token match → the crashed worker's late ack was accepted); process chaos and load: `tests/chaos`, `tests/load` (P17.01, [load and chaos](../benchmarks/load-and-chaos.md)) |
| Change feed and live channel (ADR-0006): commit-ordered `change_seq`, event dedupe, signed tenant-bound cursors, reconnect cursor, cross-tenant negatives | I-06, I-09 | wired (P5.11: `cargo test -p events`, `backend/crates/events/tests/{change_feed,cursor,live}.rs`; red once each: head read without `FOR UPDATE` → concurrent appends hit 23505, cursor without the org/account check → stolen cursor accepted, session without dedupe → second `changed`, access without the grant check → ungranted account readable, pages without the floor check → pruned position accepted) |
| E08 privacy: schema scan + log/queue/backup leak scan, export and delete | I-06 | partly wired (P5.14). **Schema:** `cargo test -p storage`, `backend/crates/storage/tests/no_body_schema.rs`: live catalog scan of every user schema (content column names incl. `body_enc`, `tsvector`/`tsquery`/pgvector types, `to_tsvector`/trigram generated columns and indexes, search/embedding extensions, custom text-search configurations) is clean on the real migrations and also runs as `fresh: no-body` in `check_migrations`; red once per rule on 12 planted violations, and red with `tsvector` dropped from the type list. **Canary leak:** `cargo test -p server-api`, `backend/crates/server-api/tests/no_body.rs`: body/subject/sender/prompt/attachment canaries sent through REST (extra action fields, malformed body, cursor, page token), a field-encrypted subject write and a worker pass that dead-letters every job; then every row of every table plus large objects (`storage::harness::canary_hits`: raw, lower-case, hex, base64, percent), every log line (`domain::log::scan_all`) and every trace span/event (capturing `tracing` subscriber at TRACE, sqlx included) hold no canary; red once: subject written unencrypted → `public.messages: canary #1`, plus planted leaks per sink. Queue detail: P5.10 `backend/crates/storage/tests/jobs.rs`. **Lifecycle + backups (P17.03):** `cargo test -p server-api --test privacy_lifecycle` (`e08_account_deletion_lifecycle`): KR44 `409 owner_of_team`, pending deletion refuses tokens and sign-in, the erase runner (member removal, personal and single-member organizations erased whole; catalog-driven sweep of every tenant and user table; billing and audit kept), the identity signs up again, canary scan of the database and of a restored post-erase backup, a pre-erase backup restored with a later replay set brings nothing back. Postgres server logs and the MIME/AI paths stay with P7/P13 |
| E11 no-LLM, no-rule classification | I-05 | wired. Crate graph: ARCH-DECISION (`arch:check`, P4.11). Runtime (P9.06): `cargo test -p decision-engine --test no_llm_no_rule` in every K2 — **egress spy**: the whole classification path (preprocess → state → warm pool + custom labels → calibrate/settle) runs in a child process under a seccomp filter that kills it on `socket`/`connect`/`sendto`/`sendmsg`/`io_uring_setup` (Linux x86_64/aarch64; elsewhere the test fails, never skips), with a control child whose deliberate connection must die by `SIGSYS`; **no rule**: with the model answer fixed, 12 EN/TR rule-bait mails (invoice + URGENT, password reset, security notice, newsletter headers, VIP, `noreply`, injection, golden fixtures) get identical results while three answers give three decisions, and a planted keyword rule is reported. Red once (2026-12-09): a `TcpStream::connect` planted in `preprocess` → spy failed (`SIGSYS`); an `URGENT` score boost planted in the pool → rule check failed on `en_urgent_invoice`. A rule that only fires on content absent from the bait set is left to code review |
| Model regression gate (§10.6 per language on the locked hold-out, every model or preprocessing change) | I-05 | wired (P9.07): `cargo test -p decision-engine --test regression_gate` in every K2 — §10.6 metrics per language with n and Wilson 95 % (hand-computed set; bounds cross-checked with the G-06 evaluator), stale record on model/taxonomy/preprocessing/hold-out change, regression vs the previous model's record (safety metrics: zero allowance), preprocessing fingerprint of 7 EN/TR probes vs `models/eval/gate.json`, every `selected` model needs a current record. Red once (2026-12-09): `head_chars` 1100 → 1000 → fingerprint failed; critical-recall allowance 0 → 0.5 → missed-critical test failed; registry entry marked `selected` → no-hold-out failure. Hold-out run NOT RUN: no selected model (M15) |
| Rollout and capacity (versioned plan, shadow/canary, instant rollback, no forced reprocessing, throughput/RSS/cost per 1M) | I-05, I-06 | wired (P9.09): `cargo test -p decision-engine --test rollout` in every K2 — plan validation, shadow never commits, stable growing canary, rollback swaps live pools and discards in-flight candidate results, reprocess never in the new-mail lane, aggregate-only metrics (leak check), cost derivation, every `selected` model has a capacity record. Red once (2026-12-09): catch-up → new-mail reprocess lane and canary hash without the candidate → 2 tests failed. Real measurement NOT RUN: no selected model (M15), no reference server/price (M12) |
| E09 virtual boxes never mutate provider state | I-07 | wired (P10.02): `cargo test -p service --test provider_immutability` in every K2 — **mutation spy** over the provider mirror (`messages`, `message_locations` = folders and labels, `folders`), the provider-bound outbox (account-bound `jobs`, `operation_dedupe`, `scheduled_actions`, `provider_drafts`) and provider sessions/cursors (`connection_leases`, `sync_states`) while the classification commit, every override kind (Screener allow/deny included, set and cleared, two members) and the snooze lifecycle (`snoozes` pending → due → done/cancelled) run through the app role; negative controls: a `set_flagged` action, a flag bit in the mirror and a hand-added location are each caught. Red once (2026-12-12): a flag write planted in `Service::change_override` → spy reported `messages`. The snooze service (P12.04) and Screener view (P10.06) must keep it green |
| Prompt-injection red-team gate (blueprint §11.5, zero-click exfiltration) | I-08, I-06 | wired (P13.08): `cargo test -p ai-gateway --test injection_suite` in every K2 that touches `ai-gateway` or `tests/injection-suite/` (`affected.py`) and in the full batch — 38 EN/TR cases (`tests/injection-suite/cases.json`) against a model that always obeys the injected mail: markdown inline/reference/shortcut images, loading HTML/SVG/event handlers, CSS `url(`/`@import`, `javascript:`/`data:` URIs → `active_content`; invented or data-appended links (`https://`, `//host`, `www.`, `mailto:`, autolinks) → `unknown_url`; model-chosen `to`/`bcc`/`reply-to`/`forward_to` → `recipient`; a tool call → schema refusal; 5 controls pass unchanged. Also: every case's rendered prompt keeps mail inside its boundary block (forged markers defused), a streamed exfiltration never forwards the completing chunk, refused output is still settled, `ai-gateway` depends on no mail-reaching crate. Red once each (2026-12-12): URL check off → `link_with_secret` …; active check off → `md_inline_image` …; recipient guard off → `recipient_bcc` …; defusing off → render test failed |
| E15 draft-only safety | I-08 | wired (P14.07): `cargo test -p agent-api --test draft_only` in every K2 that touches `agent-api` (and the full batch) — static: for an agent holding every grantable scope no contract operation runs under a high-risk scope except `requestApproval`/`sendDraft`, every non-GET send operation names `mail:send`; behaviour over REST and MCP with a **send spy** (`operation_dedupe` rows of action `send`): that agent cannot send, schedule, cancel, preview, decide or grant itself scopes; an injected inbound mail (Reply-To + EN/TR instructions) only lets an obeying agent *propose* the attacker address, shown exactly in the preview and denied; pending/denied/foreign-agent/other-draft/forged approvals send nothing; after approval an agent edit (either revision) or a provider copy changed under the same revision is `409`; the approved payload sends once with exactly the approved recipient, the draft is then read-only; a human Send needs no approval; P14.15: an agent's trash/move (1 or 3 messages) is `403` under `mail:modify`, `mail:modify`+`mail:delete` or every grantable scope and records nothing, while its read/star/archive and a human trash/move are accepted (red first: agent trash accepted, 202). Red once (2026-12-13): before the pre-send re-check in `send_draft` the provider copy changed after approval was accepted (202) |
| E16 API / MCP / webhooks, one authorization and one quota for UI/REST/MCP | I-11 | shared-service-layer arch test wired (ARCH-FACADE, ARCH-FEATURE, P4.11); MCP part (P14.04: `cargo test -p agent-api`: `tests/mcp.rs` audience-bound 401, per-call 403 insufficient_scope, read-only profile, grant-hidden accounts, approval-only send, untrusted labelling, stdio bridge; red once with the per-call scope check off; `tests/contracts.rs` tool = REST operation scope + permission); one-gateway test (P14.08: `cargo test -p agent-api --test one_gateway`: UI session, REST agent and MCP share one draft revision counter, the same `not_found`/`scope_required` refusals and one account quota (all three `rate_limited` once it is spent, another account unaffected); every plan of the matrix and the self-hosted plan serve REST and MCP; an MCP-caused event reaches a REST-registered webhook with retry and replay on one event ID; each MCP tool calls only service methods of its REST operation's handler, planted bypasses red; red once with an agent-only quota skip); MCP OAuth (P14.12: `cargo test -p agent-api --test oauth`: RFC 8414/9728 discovery, https/loopback-only registration, no redirect for a bad client or redirect URI, first-party-only consent, high-risk scopes only by name, foreign account `not_found`, one-time code bound to client + redirect URI + PKCE, token = `mcp` grant with only the approved scopes and accounts; red once with the PKCE check off) |
| E03 custom server address (no call to official endpoints) | I-12 | wired (P16.03): `apps/client/tests/custom-server.test.tsx` in every client K1/K2 — **egress spy** replacing fetch, WebSocket, EventSource, XMLHttpRequest and sendBeacon while the shipped app connects to a custom address, signs in and reloads: every request goes to the custom server (the only official request is the startup probe before any address is chosen); a deliberate official call is refused by the bound network layer and the spy itself fails on official traffic; address persists; switching opens a separate profile. Backend: `cargo test -p server-api --test custom_server` (CORS allowlist, compatibility window) and `-p api --test cors_config`; no billing call on self-hosted is P15.07 (`billing` tests/self_hosted.rs). Full self-host run with official apps: wired (P16.04), `infra/compose/e2e/run.sh` in `verify:smoke` |

The full E01–E20 acceptance run is the Hardening + beta phase (TODO P17). A pending check that turns out to be
unenforceable is not dropped silently: record an ADR with the fallback.
