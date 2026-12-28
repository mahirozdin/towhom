# shell-electron — ToWhom desktop shell

> Last updated: 2026-12-27 — P22.30, P16.07
> Source: [ADR-0001](../../docs/adr/0001-single-client-codebase.md), [ADR-0002](../../docs/adr/0002-local-store.md), [shell rules](../../.claude/rules/shells.md) · Owner of: the Electron shell's files, hardening contract and how to run and test it

The desktop surface (macOS / Windows / Linux) packages the **one client build** of [`apps/client`](../client/README.md)
(I-01). This package holds configuration and thin glue only — no UI, no feature code (`invariants:check` INV-SHELL).
What the hardening rules are and why: [client architecture → client rules](../../docs/architecture/client.md#client-rules).

| File | Role |
|---|---|
| `src/main.cjs` | Entry point; `TOWHOM_CLIENT_DIST` points a development run at another client build directory (never a URL). |
| `src/shell.cjs` | Main-process wiring: `app://towhom` protocol over the build directory, window, navigation/window/webview locks, permission handlers, IPC registration, single-instance + `towhom://` sign-in deep link, Back / Forward keys and mouse buttons over the page's history (P22.30). |
| `src/policy.cjs` | The hardening rules as pure functions (window flags, app origin, file resolution, external links, permissions, deep link). |
| `src/serverOrigin.cjs` | The server origin the user chose (IPC `server:admit`): validated (exact https origin, http only on loopback), kept per profile, added to `connect-src` of the served `index.html` (one reload). |
| `src/ipc.cjs` | The IPC allowlist: invoke channels, argument validators, trusted-sender check. |
| `src/preload.cjs` | `window.towhomShell` for the sandboxed page; mirrors the allowlist as named functions. |
| `src/keyVault.cjs` | `safeStorage` key wrap of the local store's profile keys (ADR-0002). |
| `src/updater.cjs` | Signed update metadata: Ed25519 feed verification, selection (channel, staged rollout, no downgrade), artifact SHA-256, install mode, I-12 feed gate. |
| `src/rollback.cjs` | Trial launches after an update, rollback decision, AppImage install/rollback with a kept backup. |
| `src/updateLifecycle.cjs` | Glue the shell runs in a packaged build with `update-config.json`: launch step, `ready()`, `check()`. |
| `packaging/targets.cjs` | Desktop target matrix and the macOS-arch / Flatpak decisions. |
| `packaging/stage.cjs` | Stages the runnable unpacked app (Electron runtime + `resources/app` with the client build) and `SHA256SUMS`. |
| `tests/*.test.cjs` | Unit tests of the four modules and the live probe (`tests/fixtures/probe-main.cjs`) of the running shell. |
| `tests/fixtures/e2e-main.cjs` | Entry of the client's offline e2e (`apps/client/e2e/offline.spec.ts`, P6.10): the real shell on a test build and a profile directory that survives a relaunch. |

## Run and test

```bash
pnpm --filter client build            # the build the shell serves (apps/client/dist)
pnpm --filter shell-electron start    # opens the shell
pnpm --filter shell-electron test     # K1: npm run verify:task -- apps/shell-electron/<file>
node apps/shell-electron/packaging/stage.cjs --client-dist apps/client/dist --out DIR --version X.Y.Z \
  --electron-dist "$(node -p "require('path').dirname(require('electron'))")"   # (from apps/shell-electron)
```

`electron` is a pinned dev dependency; its runtime binary is unpacked by `install-electron` (in both scripts) from
the shared Electron download cache. The live probe runs under `xvfb-run` with `--no-sandbox` because this Linux host
blocks unprivileged user namespaces; that only affects the OS process sandbox of the test host (see the test header).
Targets, staging, signed auto-update and rollback: [distribution](../../docs/self-hosting/distribution.md#desktop-targets)
(P16.07). Installer wrappers, signing and the official feed are TODO P16.11; until then `tray` and `autoUpdate` are false.
