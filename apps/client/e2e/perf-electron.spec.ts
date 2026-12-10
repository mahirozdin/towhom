// SPDX-License-Identifier: AGPL-3.0-only
// P11.10 — client performance benches in the Electron shell (the fourth surface; the browsers: perf.spec.ts). The real
// shell (apps/shell-electron/src/shell.cjs, renderer sandbox, app://towhom protocol) runs a Vite test build of the
// bench harness (e2e/harness/perf.html); the same scenarios, budgets and regression gate as in the browsers.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { HARNESS, ROWS, runBench } from './perf-support';
import { buildHarness, launchShell, shellEnv, virtualDisplay } from './electron-support';

const APP = 'app://towhom';
/** The test build's backend: a loopback origin nothing listens on (the harness never reaches a backend). */
const BACKEND = 'http://127.0.0.1:9';

let work = '';
let x: Awaited<ReturnType<typeof virtualDisplay>> = null;
let app: ElectronApplication | null = null;

test.afterAll(async () => {
  await app?.close().catch(() => undefined);
  x?.stop();
  if (work) rmSync(work, { recursive: true, force: true });
});

test('electron: list, open, search and scroll frame within budget and baseline (100k messages)', async () => {
  const info = test.info();
  test.setTimeout(1_500_000);
  work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-perf-'));
  x = await virtualDisplay();
  const dist = join(work, 'dist');
  await buildHarness(dist, 'e2e/harness/perf.html', BACKEND);
  const page = `${HARNESS}?rows=${ROWS}`;
  app = await launchShell(shellEnv({ dist, userData: join(work, 'profile'), page, work, display: x?.display ?? null }));
  const win = await app.firstWindow();
  await win.waitForURL(new RegExp(`^${APP}${HARNESS}`));
  const electron = await app.evaluate(() => process.versions.electron);
  expect(typeof electron).toBe('string');
  await runBench(win, 'electron', `electron ${electron}`, `${APP}${page}`, info);
});
