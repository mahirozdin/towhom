// SPDX-License-Identifier: AGPL-3.0-only
// Running an e2e harness in the real Electron shell (P6.10 offline.spec.ts, P11.05 html-corpus-electron.spec.ts): a
// virtual X display, a Vite test build of one harness page, the pinned Electron runtime and the shell's test entry
// (apps/shell-electron/tests/fixtures/e2e-main.cjs, which opens app://towhom<E2E_PAGE>).
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, expect, type ElectronApplication } from '@playwright/test';

export const CLIENT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SHELL = join(CLIENT, '..', 'shell-electron');

/** A virtual X display for the shell on Linux (the host may have DISPLAY set without a running X server). */
export async function virtualDisplay(): Promise<{ display: string; stop(): void } | null> {
  if (process.platform !== 'linux') return null;
  const x: ChildProcess = spawn('Xvfb', ['-displayfd', '3', '-nolisten', 'tcp', '-screen', '0', '1280x800x24'], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  });
  const n = await new Promise<string>((resolve, reject) => {
    let out = '';
    x.stdio[3]?.on('data', (d: Buffer) => {
      out += d.toString();
      if (out.includes('\n')) resolve(out.trim());
    });
    x.on('error', reject);
    x.on('exit', (code) => reject(new Error(`Xvfb exited (${code})`)));
  });
  return { display: `:${n}`, stop: () => void x.kill() };
}

/**
 * Builds one harness page (e.g. `e2e/harness/offline.html`), or several pages into one build (P12.09: the shipped
 * `index.html` beside a harness), into `outDir` against `backend` (an origin, `/api` added).
 */
export async function buildHarness(outDir: string, page: string | string[], backend: string): Promise<void> {
  const prev = { b: process.env['VITE_TOWHOM_BACKEND'], o: process.env['TOWHOM_BACKEND_ORIGIN'] };
  process.env['VITE_TOWHOM_BACKEND'] = `${backend}/api`;
  process.env['TOWHOM_BACKEND_ORIGIN'] = backend;
  try {
    const { build } = await import('vite');
    await build({
      configFile: join(CLIENT, 'vite.config.ts'),
      root: CLIENT,
      logLevel: 'warn',
      build: { outDir, emptyOutDir: true, sourcemap: false, rollupOptions: { input: (Array.isArray(page) ? page : [page]).map((p) => join(CLIENT, p)) } },
    });
  } finally {
    if (prev.b === undefined) delete process.env['VITE_TOWHOM_BACKEND'];
    else process.env['VITE_TOWHOM_BACKEND'] = prev.b;
    if (prev.o === undefined) delete process.env['TOWHOM_BACKEND_ORIGIN'];
    else process.env['TOWHOM_BACKEND_ORIGIN'] = prev.o;
  }
}

/** The pinned Electron runtime; on a fresh install it is unpacked from the shared cache, as the shell's scripts do. */
export function electronBinary(): string {
  const bin = createRequire(join(SHELL, 'package.json'))('electron') as unknown as string;
  if (!existsSync(bin)) {
    const r = spawnSync(join(SHELL, 'node_modules', '.bin', 'install-electron'), { cwd: SHELL, stdio: 'inherit' });
    expect(r.status, 'install-electron').toBe(0);
  }
  return bin;
}

/**
 * Environment of the shell's test entry: the client build, a profile directory and the first page; plus the virtual
 * display and a session bus nobody listens on (a locked host keyring would otherwise hang safeStorage, and the main
 * process, on an unlock prompt no one can answer; see apps/shell-electron/tests/electron.test.cjs).
 */
export function shellEnv(o: { dist: string; userData: string; page: string; work: string; display: string | null }): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'WAYLAND_DISPLAY') env[k] = v;
  Object.assign(env, {
    E2E_CLIENT_DIST: o.dist, E2E_USER_DATA: o.userData, E2E_PAGE: o.page,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(o.work, 'no-session-bus')}`,
    ...(o.display ? { DISPLAY: o.display, XDG_SESSION_TYPE: 'x11', ELECTRON_OZONE_PLATFORM_HINT: 'x11' } : {}),
  });
  return env;
}

/** Launches the shell's test entry. --no-sandbox: this Linux host blocks unprivileged user namespaces. */
export function launchShell(env: Record<string, string>): Promise<ElectronApplication> {
  return _electron.launch({ executablePath: electronBinary(), args: ['--no-sandbox', join(SHELL, 'tests', 'fixtures', 'e2e-main.cjs')], env });
}
