# Commands

> Last updated: 2026-12-09 — P6.09
> Source: project system ([ADR-0016](../adr/0016-project-system.md)) · Owner of: every `npm run` entry point, its verification layer and its flags

The root [`package.json`](../../package.json) holds the entry points; the scripts live in `infra/scripts/`
(Python stdlib + bash, no dependencies). This table must equal `package.json` `scripts` in both directions —
`docs:check` (D4) fails otherwise. Layers K1–K4: [verification.md](verification.md).

## Entry points

| Command | Layer | What it does |
|---|---|---|
| `npm run next` | — | Prints the next ready task from `TODO.md` plus its phase's acceptance/verification block (`infra/scripts/next_task.py`). |
| `npm run docs:check` | K1 (docs change), K2 | `docs_check.py` (D0–D7: required files, links, blueprint traceability, ADR set, this table, living-doc headers, root contract, feasibility gate outcomes) + `doc_budget.py` (root file size budget) + `next_task.py --check-budget` (`TODO.md` budget). |
| `npm run blueprint:check` | K1 (`docs/blueprint/**` touched), K2 | Verifies `docs/blueprint/SHA256SUMS` against every frozen blueprint file (I-17). |
| `npm run invariants:check` | K1 (always), K2 | Repository-wide scan: INV-LANG, INV-SHELL, INV-CLIENT-AI, INV-PROVIDER, INV-LICENSE (L1–L4), INV-SECRETS, INV-NO-BODY-COLS. |
| `npm run arch:check` | K1 (always), K2 | Architecture gates ([verification.md](verification.md#gate-status)): ARCH-DECISION (I-05: `decision-engine` never reaches `ai-gateway` or an LLM client crate, directly or transitively), ARCH-FACADE (I-11: `server-api`/`agent-api` hold no provider, sync, MIME, storage, database-driver or mail-protocol dependency), ARCH-FEATURE (I-11: `apps/client/src/features/**` uses no network or storage API, no HTTP/DB package and no value import of `src/sync` or `src/generated`). Proof: `infra/scripts/test_arch_check.py` (P4.11). |
| `npm run ci:guard` | K1 (`.github/**` touched), K2 | Workflows run only on `[self-hosted, linux, towhom-ci]`, no hosted labels, no foreign reusable workflows, no mobile/Apple builds (E1–E4, W1). |
| `npm run contracts:gen` | Dev | Lints `contracts/openapi.yaml` and writes the generated clients `apps/client/src/generated/api.ts` (fetch client) and `backend/crates/server-api/src/generated.rs` (serde types + sans-IO client, through the pinned rustfmt). Needs PyYAML. Never hand-edit the outputs (I-16). |
| `npm run contracts:check` | K1 (`contracts/**`, generated clients or `openapi_gen.py` touched), K2 | Contract lint (§13.2: `x-scope` on every operation, `X-Request-Id`, `Idempotency-Key` on mutations, `/v1` paths, typed error shape, status map with `Retry-After` on 429, generator subset) plus regenerate-and-compare of both clients; red on a hand edit. Runs in every K2 too (P4.07). Proof: `infra/scripts/test_openapi_gen.py` (P4.06; hand-edit CLI proof P4.07). |
| `npm run i18n:check` | K1 (`apps/client/src/i18n/locales/**` or `i18n_check.py` touched), K2 | I-14 key parity: `en.json` and `tr.json` in `apps/client/src/i18n/locales/` hold the same keys, every value is a non-empty string and each translation uses the same `{placeholder}` names as English. Literal JSX strings are caught by the client lint. Proof: `infra/scripts/test_i18n_check.py`, `apps/client/tests/i18n.test.tsx` (P4.08). |
| `npm run license:audit` | K1 (a lockfile or `tools/license-audit/**` touched), K2 (client lane, after `pnpm install`) | I-13 dependency license audit (`tools/license-audit`, ADR-0014): every package of every tracked `package-lock.json`, `pnpm-lock.yaml` (license from the installed `package.json`, else the npm registry for packages built for another OS) and Cargo project (`cargo metadata --locked --offline`) against `policy.json`; GPL/AGPL/LGPL/SSPL or an unreviewed license fails. Proof: `tools/license-audit/tests/test_license_audit.py` (deliberate GPL npm, pnpm and Cargo dependencies; P3.05, pnpm P4.10). |
| `npm run lockfiles:check` | K1 (a manifest, lockfile or `infra/supply-chain.json` touched), K2 | Frozen lockfiles (`supply_chain.py lockfiles`): `pnpm-lock.yaml` exists, is tracked and its importers equal every workspace `package.json` specifier; no npm/yarn lockfile inside the pnpm workspace; each Cargo workspace in `infra/supply-chain.json` has a tracked `Cargo.lock` that `cargo metadata --locked --offline` accepts. K2 also runs `cargo clippy`/`cargo test` with `--locked` and `pnpm install --frozen-lockfile`. Proof: `infra/scripts/test_supply_chain.py` (P4.10). |
| `npm run vulns:check` | K2 | Vulnerability scan (`supply_chain.py vulns`): every registry package in `pnpm-lock.yaml` and `backend/Cargo.lock` is checked against the OSV database (`api.osv.dev`, npm + crates.io advisories); any advisory fails unless `infra/supply-chain.json` holds a reviewed ignore entry (id, reason, `until`) that has not expired. Needs network; an unreachable OSV is exit 2 (FAIL), never a pass. Proof: `infra/scripts/test_supply_chain.py` (local OSV stand-in; P4.10). |
| `npm run bundle:check` | K2 (client lane, after `build`) | Entry bundle budget, blueprint §16.1 (`supply_chain.py bundle`): gzip size of the module script, modulepreload and stylesheet files `apps/client/dist/index.html` loads up front ≤ `bundle.maxEntryGzipBytes` in `infra/supply-chain.json` ([TARGET] ceiling 170000 bytes). Lazy chunks do not count. Proof: `infra/scripts/test_supply_chain.py` (P4.10). |
| `npm run toolchain:check` | Setup, K4 | Proves the pins in a fresh shell: a clean login shell (`env -i`) evals `toolchain.py env` and compares `node`, `pnpm`, `rustc` with `.node-version`, `package.json` `packageManager` and `rust-toolchain.toml`; red on any mismatch or missing tool. |
| `npm run toolchain:install` | Setup | Idempotent: rustup (user-level, `--no-modify-path`) and the pinned Rust toolchain if absent; Corepack pnpm shim in the git-ignored `.tools/bin` plus the pinned pnpm. Never installs Node (one install per machine); points at `TOWHOM_NODE_BIN` instead. |
| `npm run gates:test` | K1 (`infra/scripts/**` touched), K2 | Runs every `infra/scripts/test_*.py` — the proof-by-violation regression tests of the gates themselves. |
| `npm run verify:task` | K1 | Change-driven narrow check: `npm run verify:task -- <path> [<path>…]`. Picks gates from the changed files and the narrowest component test for the given paths (`backend/crates/<name>/…` and `backend/bin/<name>/…` → `cargo test -p <name>`; `apps/client/…` → that vitest file; `apps/shell-<name>/…` → that shell package's `test` script). |
| `npm run verify:batch` | K2 | Full local set in three parallel lanes: gates (`docs:check`, `blueprint:check`, `invariants:check`, `arch:check`, `ci:guard`, `gates:test`, `contracts:check`, `i18n:check`, `lockfiles:check`, `vulns:check`, the `tools/license-audit` tests) · Rust (`cargo fmt --check`, `cargo clippy --locked -D warnings`, `cargo test --locked --workspace`) · client (`pnpm install --frozen-lockfile`, `license:audit`, then `lint`, `typecheck`, `test` in worker threads, `build`, `bundle:check`). Ends with `TOTAL verify:batch <s>s`; past `VERIFY_BUDGET_S` (default 600) it prints `OVER BUDGET`. `npm run verify:batch -- rust` (or `bash infra/scripts/verify.sh batch gates client`) runs only the named lanes — the CI jobs (P4.12); an unknown lane exits 2. Proof: `infra/scripts/test_verify.py`, `apps/client/tests/lint-gate.test.ts` (P4.04). |
| `npm run verify:smoke` | K2 | Phase-end run test of the real app (start → drive → stop; flow in `infra/smoke/run.sh`): `towhom-api --fake-provider` + the Vite client on free loopback ports, Playwright (headless Chromium) checks the start page reaches the backend, then the backend is stopped and the same run must fail. `SMOKE_NO_RESOURCE_MANAGER=1` runs the servers as child processes instead of `t3-resource` units. Proof: `infra/scripts/test_smoke.py` (P4.05). |

Output contract of `verify:*`: one line per step — `PASS <name> (<s>s)`, `FAIL <name> (<s>s)` or
`SKIP <name> — <reason>` — and the last 40 log lines of a failing step. Logs go to a `mktemp -d` directory
(respects `TMPDIR`) that is kept only on failure; the path is printed. Exit status is non-zero on any `FAIL`.

## `next` flags

Arguments after `--` reach the script: `npm run next -- --list`.

| Flag | Use |
|---|---|
| *(none)* | Next ready task and its phase block. |
| `--list` | Every task an agent can do now, per phase, with critical-path marks and what each waiting task waits on. |
| `--summary` | Per-phase status: ready vs. waiting on a manual item. |
| `--phase P9 --json` | Only that phase (or `P9,P10`), machine-readable — the task slice handed to a phase agent. |
| `--only P9.03,P9.05` | Only these tasks (freezes a run's scope). |
| `--batch N` | Up to N ready tasks from the same phase. |
| `--check-budget` | `TODO.md` size budget (≤ 60 KB, line ≤ 2 KB); part of `docs:check`. |

Exit codes: `0` work available · `3` only manual/blocked work left · `4` nothing open · `5` budget exceeded · `1` error.

## Maintenance scripts (not npm entry points)

| Command | Use |
|---|---|
| `python3 infra/scripts/doc_budget.py --archive-phases` | Moves fully closed phases from `TODO.md` to `docs/todo/archive.md`, leaving a one-line link. Run when `docs:check` reports the `TODO.md` budget. |
| `python3 infra/scripts/doc_budget.py --rotate-runlog` | Keeps the newest ~30 KB of `RUNLOG.md`, moving older rows to `docs/run-log/<YYYY-MM>.md`. |
| `bash infra/scripts/bootstrap.sh [--check] [--no-services]` | Sets up a fresh checkout and says where it stands (P4.12): puts the pinned toolchains first on `PATH` (`toolchain.py env`), checks that `python3`, `node`, `npm`, `git`, `cargo`, `pnpm` run and match the pins (✗ with `npm run toolchain:install` as the hint) → installs dependencies from the frozen lockfiles (`pnpm install --frozen-lockfile`, `cargo fetch --locked`) → renders the git-ignored `.env` from `.env.example` once (`infra/scripts/dev_env.py`: `<generate>` → random secret, `${VAR}` expanded, existing lines never changed, mode 0600) → starts the development stack (`docker compose -f infra/dev/compose.yaml --env-file .env up -d --wait`: PostgreSQL + Stalwart; no Docker → `!`, not blocking) → runs the gates. `--no-services` skips Docker (CI); `--check` installs, writes and starts nothing and reports instead (missing deps/`.env`, which services run). ✓/!/✗ lines with a hint each; any ✗ → exit 1. Idempotent: a second run changes nothing. Never deletes anything and never installs a toolchain. Stop the stack: `docker compose -f infra/dev/compose.yaml --env-file .env down` (`-v` also wipes its data). Proof: `test_bootstrap.py`, `test_dev_env.py`. |
| `pnpm --filter client <dev\|build\|typecheck\|lint\|test>` | Client workspace ([`apps/client`](../../apps/client/README.md), P4.02): Vite dev server, strict `tsc` + Vite build, ESLint (`--max-warnings 0`), Vitest. `verify:task -- apps/client/<test file>` runs one test file; `verify:batch` runs `lint`, `typecheck`, `test`, `build` in every workspace package. Install with `pnpm install` (frozen by `pnpm-lock.yaml`). |
| `pnpm --filter shell-electron <start\|test>` | Electron shell ([`apps/shell-electron`](../../apps/shell-electron/README.md), P6.08): `start` opens the hardened shell on the client build (`apps/client/dist`, build it first); `test` unpacks the pinned Electron runtime (`install-electron`, shared download cache) and runs the policy, IPC allowlist and key-vault unit tests plus the live probe of the running shell under `xvfb-run`. `verify:task -- apps/shell-electron/<file>` runs it; `verify:batch` runs it with every workspace package's `test`. |
| `pnpm --filter shell-capacitor <build:android\|native:ios\|test>` | Capacitor shell ([`apps/shell-capacitor`](../../apps/shell-capacitor/README.md), P6.09): `build:android` builds the client, generates/syncs `android/` (gitignored), applies the config patches and assembles the debug APK (JDK `~/Android/jdk`, SDK `~/Android/Sdk`, Gradle 9.8.2); `native:ios` generates `ios/` on any host (build and sign on the Mac). `test` runs the config/plugin policy, native patch and client↔plugin tests; `verify:task -- apps/shell-capacitor/<file>` runs it. |
| `cargo test --manifest-path backend/Cargo.toml --workspace` | Backend workspace ([`backend`](../../backend/README.md), P4.03): every crate's tests, including the `domain` architecture test (no HTTP/DB dependency). `verify:task -- backend/crates/<name>/<file>` runs `cargo test -p <name>`; `verify:batch` runs `cargo fmt --check`, `cargo clippy -D warnings` and `cargo test --workspace`. |
| `eval "$(python3 infra/scripts/toolchain.py env)"` | Puts the pinned Node, the Corepack pnpm shim and `~/.cargo/bin` first on `PATH` in the current shell; `verify.sh` and `bootstrap.sh` do this themselves. `toolchain.py pins --json` prints the pins. |
| `python3 infra/scripts/<gate>.py --root <dir>` | Every gate accepts `--root` (default: the repository root derived from the script path), which is how the regression tests run them against temporary fixture repos. |
