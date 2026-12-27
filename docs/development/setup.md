# Development setup

> Last updated: 2026-12-27 — P23.01, P4.12
> Source: project system ([ADR-0016](../adr/0016-project-system.md)), blueprint §5.4, §18.1, §18.2 · Owner of: getting a machine or a new agent session ready, where things live, local resource and port rules

ToWhom is at the design stage: the repository holds the frozen blueprint, living docs, ADRs, the task plan and
the gate scripts. Product code starts with the pnpm workspace (`pnpm-workspace.yaml`, `apps/*`; P4.02): the client
lives in [`apps/client`](../../apps/client/README.md) (Vite, React, strict TypeScript, Vitest); the Rust backend is the
Cargo workspace in [`backend`](../../backend/README.md) (P4.03: the §5.5 crates and `bin/{api,worker}`, skeletons for now).
Setup grows with the Foundation phase.

## Prerequisites

| Needed | When | Notes |
|---|---|---|
| Python 3 | Now | Gate scripts in `infra/scripts/` (stdlib; PyYAML optional) |
| Node.js 24.21.0 (pin: `.node-version`) | Now | One user-level install per machine (here `~/.local/opt/node24`); found by `toolchain.py env` on `PATH` or in known user-level dirs, or set `TOWHOM_NODE_BIN` to its `bin`. The gates alone still run on Node ≥ 22 |
| git | Now | Read-only use is enough to run the gates |
| Rust 1.100.1 via rustup (pin: root `rust-toolchain.toml`, with rustfmt + clippy; user-level `~/.rustup`, `~/.cargo`, `--no-modify-path`) | Now (P4.01) | `npm run toolchain:install` installs rustup and the pinned toolchain if absent; spikes keep their own identical pin |
| pnpm 11.9.0 via Corepack (pin: `package.json` `packageManager`) | Now (P4.01) | `npm run toolchain:install` writes the Corepack shim to the git-ignored `.tools/bin` (no global `corepack enable`) |
| uv (user-level, `~/.local/bin/uv`) | Feasibility spikes (P2.05) | Builds the G-06 spike's own `.venv` (gitignored) with the pinned pytest from [requirements-dev.txt](../../spikes/G-06/requirements-dev.txt) on the system Python; no Python download ([spikes/G-06](../../spikes/G-06/README.md)) |
| Chromium (Playwright build in `~/.cache/ms-playwright`, or `CHROME_PATH`) + Firefox (`firefox` on `PATH`, or `FIREFOX_PATH`), Internet access | Feasibility spikes (P2.09) | Live Web Push round trips of the G-07 spike through FCM and Mozilla autopush, headless with throwaway profiles ([spikes/G-07](../../spikes/G-07/README.md)) |
| Docker + Compose | Now (P4.12) | Development stack [`infra/dev/compose.yaml`](../../infra/dev/compose.yaml) (PostgreSQL + Stalwart, started by `bootstrap.sh`); also the G-05 spike's Stalwart: [spikes/G-05](../../spikes/G-05/README.md). Fixed tags, label `t3.project=towhom`; without Docker the gates still run (`bootstrap.sh` prints `!`) |
| Playwright `@playwright/test` 1.64.1 (client devDependency) + its Chromium build 1248 | Now (P4.05) | `verify:smoke` drives the start page headless; the browser comes from `~/.cache/ms-playwright` (fresh machine: `pnpm --filter client exec playwright install chromium`) or `CHROME_PATH` |
| PostgreSQL 18.6 (image `postgres:18.6`) | Now (P4.12) | Runs only in the development stack container (no host install); `DATABASE_URL` in `.env` points at it |

Toolchains are pinned (Node, pnpm, Rust; P4.01). `npm run toolchain:check` proves in a fresh login shell that
the versions match the pins; `verify.sh` and `bootstrap.sh` put the pinned toolchains first on `PATH` themselves.
Never install a second copy of a toolchain that already exists on the machine.

## First run

```bash
npm run toolchain:install         # rustup + pinned Rust, Corepack pnpm (idempotent; Node must exist)
npm run toolchain:check           # pins proven in a fresh shell
bash infra/scripts/bootstrap.sh   # frozen deps, .env from .env.example, Postgres + Stalwart, gates (details: commands.md)
npm run docs:check                # documentation gates (K1 for any doc change)
npm run next                      # the next task slice
```

Only for a live run against a real mailbox: `.env.live` from [.env.live.example](../../.env.live.example), mode 0600 ([live test kit](../quality/testing.md#live-test-kit-real-mailbox-started-by-a-person)).

Every everyday command, with what it checks: [commands.md](commands.md). Which command runs at which layer
(K1 task, K2 phase end, K3 CI, K4 human): [verification.md](verification.md).

## New agent session

1. Read [AGENTS.md](../../AGENTS.md) (loaded automatically for Claude via `CLAUDE.md`).
2. Take the task slice from `npm run next` — do not read all of `TODO.md` or `RUNLOG.md`.
3. Open the doc/ADR the slice points to ([documentation map](../README.md)); on a critical path, the matching
   `.claude/rules/<area>.md`.
4. Work as described in [workflow.md](workflow.md); update documents per [doc-protocol.md](doc-protocol.md).

## Where things live

| Path | Contents |
|---|---|
| `docs/` | Living docs, ADRs (`docs/adr/`), frozen blueprint (`docs/blueprint/`) — map: [docs/README.md](../README.md) |
| `infra/scripts/` | Gate and helper scripts behind the `npm run` commands, with their tests |
| `.claude/rules/` | Path-scoped critical-path rules, loaded when matching files are touched |
| `spikes/<gate-id>/` | Throwaway feasibility spikes (G-01…G-10); evidence goes to `docs/benchmarks/` and the ADR |
| `apps/`, `backend/`, `models/`, `contracts/`, `tests/`, `tools/` | Created in the Foundation phase — layout in [conventions.md](conventions.md#monorepo-layout) |

## Local resources on the development machine

- **Long-lived processes** (dev servers, watchers, directly launched emulators) are started through the machine's
  resource manager, never with `nohup`/`setsid`:
  `t3-resource start --name <name> --kind server -- <command>` (`--kind emulator` for emulators); read output
  with `t3-resource logs <id>`. Short builds and tests run normally.
- **One emulator at a time** per machine; reuse an existing device rather than creating a new one. Emulator and
  device runs are development checks, not a merge gate.
- **iOS and macOS builds run only on the separate Mac build machine** and never in CI
  ([ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md)).
- Keep regenerable output (dependency installs, builds, test runs, temp folders) inside the checkout in
  git-ignored folders; never commit secrets.

## Ports

Other projects run on the same machine, so standard ports may be taken. When a service is introduced, it gets a
**project-specific port**, written in three places in the same commit: the compose file, `.env.example`, and
the table below.

| Service | Port | Introduced by |
|---|---|---|
| PostgreSQL (development stack, loopback) | 35432 → 5432 | P4.12 · [infra/dev/compose.yaml](../../infra/dev/compose.yaml) (`TOWHOM_PG_PORT`, [.env.example](../../.env.example)) |
| Stalwart IMAP (development stack, loopback) | 32143 → 143 | P4.12 · [infra/dev/compose.yaml](../../infra/dev/compose.yaml) (`TOWHOM_STALWART_IMAP_PORT`, [.env.example](../../.env.example)) |
| Stalwart HTTP/JMAP (development stack, loopback) | 39080 → 8080 | P4.12 · [infra/dev/compose.yaml](../../infra/dev/compose.yaml) (`TOWHOM_STALWART_HTTP_PORT`, [.env.example](../../.env.example)) |
| Stalwart IMAP (G-05 spike, loopback) | 31143 → 143 | P2.01 · [spikes/G-05/compose.yaml](../../spikes/G-05/compose.yaml) (`G05_IMAP_PORT`, [.env.example](../../spikes/G-05/.env.example)) |
| Stalwart HTTP/JMAP (G-05 spike, loopback) | 38080 → 8080 | P2.01 · [spikes/G-05/compose.yaml](../../spikes/G-05/compose.yaml) (`G05_HTTP_PORT`, [.env.example](../../spikes/G-05/.env.example)) |
| Stalwart SMTP submission (G-05 spike, loopback, plain) | 31587 → 587 | P2.02 · [spikes/G-05/compose.yaml](../../spikes/G-05/compose.yaml) (`G05_SMTP_PORT`, [.env.example](../../spikes/G-05/.env.example)) |
| Stalwart IMAPS (G-05 spike, loopback, self-signed) | 31993 → 993 | P2.03 · [spikes/G-05/compose.yaml](../../spikes/G-05/compose.yaml) (`G05_IMAPS_PORT`, [.env.example](../../spikes/G-05/.env.example)) |
| Stalwart HTTPS/JMAP (G-05 spike, loopback, self-signed) | 38443 → 443 | P2.03 · [spikes/G-05/compose.yaml](../../spikes/G-05/compose.yaml) (`G05_HTTPS_PORT`, [.env.example](../../spikes/G-05/.env.example)) |
