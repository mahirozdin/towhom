// SPDX-License-Identifier: AGPL-3.0-only
// P25.08 — the filter editor of a folder in the Electron shell (the fourth surface; the browsers:
// folders.spec.ts). The real shell (apps/shell-electron/src/shell.cjs, renderer sandbox, app://towhom protocol,
// navigation lock) runs a test build of the harness (e2e/harness/workspace.html); every scenario of folders-support.ts runs on
// a fresh load of the page with the same expectations as in the browsers.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { SCENARIOS } from './folders-support';
import { HARNESS } from './workspace-support';
import { buildHarness, launchShell, shellEnv, virtualDisplay } from './electron-support';

const APP = 'app://towhom';
/** The test build's backend: a loopback origin nothing listens on (the harness never reaches a backend). */
const BACKEND = 'http://127.0.0.1:9';

let work = '';
let x: Awaited<ReturnType<typeof virtualDisplay>> = null;
let app: ElectronApplication | null = null;
let win: Page;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-folders-'));
  x = await virtualDisplay();
  const dist = join(work, 'dist');
  await buildHarness(dist, 'e2e/harness/workspace.html', BACKEND);
  app = await launchShell(shellEnv({ dist, userData: join(work, 'profile'), page: HARNESS, work, display: x?.display ?? null }));
  win = await app.firstWindow();
  await win.waitForURL(new RegExp(`^${APP}${HARNESS}`));
  expect(await win.evaluate(() => typeof (globalThis as { towhomShell?: { kind?: string } }).towhomShell?.kind)).toBe('string');
});

test.afterAll(async () => {
  await app?.close().catch(() => undefined);
  x?.stop();
  if (work) rmSync(work, { recursive: true, force: true });
});

for (const s of SCENARIOS) {
  test(`electron: ${s.name}`, async () => {
    await s.run(win, (query) => `${APP}${HARNESS}${query}`);
    await expect(win).toHaveURL(new RegExp(`^${APP}${HARNESS}`));
  });
}
