// SPDX-License-Identifier: AGPL-3.0-only
// P11.03, P11.18 — UX-03 Reader (thread, real sender and Reply-To, sandboxed body, headers/source) in the Electron shell (the fourth surface; the browsers:
// reader.spec.ts). The real shell (apps/shell-electron/src/shell.cjs, renderer sandbox, app://towhom protocol,
// navigation lock) runs a test build of the harness (e2e/harness/reader.html); every scenario of reader-support.ts runs on
// a fresh load of the page with the same expectations as in the browsers.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { HARNESS, SCENARIOS } from './reader-support';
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
  work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-reader-'));
  x = await virtualDisplay();
  const dist = join(work, 'dist');
  await buildHarness(dist, 'e2e/harness/reader.html', BACKEND);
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
