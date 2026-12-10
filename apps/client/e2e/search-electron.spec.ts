// SPDX-License-Identifier: AGPL-3.0-only
// P11.07 — mail search in the Electron shell (the fourth surface; the browsers: search.spec.ts). The real shell
// (apps/shell-electron/src/shell.cjs, renderer sandbox, app://towhom protocol, navigation lock) runs a test build of the
// search harness (e2e/harness/search.html); every scenario of search-support.ts runs on a fresh load of the page, with
// the same expectations as in the browsers (Turkish/CJK folding in the shell's SQLite build, local first, coverage,
// server completion, filters).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { HARNESS, SCENARIOS } from './search-support';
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
  work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-search-'));
  x = await virtualDisplay();
  const dist = join(work, 'dist');
  await buildHarness(dist, 'e2e/harness/search.html', BACKEND);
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
