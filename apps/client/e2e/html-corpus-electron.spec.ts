// SPDX-License-Identifier: AGPL-3.0-only
// P11.05 — Reader corpus gate in the Electron shell (the fourth surface; Chromium, Firefox and WebKit:
// html-corpus.spec.ts). The real shell (apps/shell-electron/src/shell.cjs, renderer sandbox, app://towhom protocol,
// navigation lock) runs a test build of the corpus harness (e2e/harness/corpus.html). Expected, as in the browsers:
// every golden-corpus message renders as counted by hand, inert, and matches its Electron golden screenshot; the escape
// probes through the reader run nothing, load nothing and navigate nothing; unprotected, in a plain window of the same
// runtime, the required probes fire (the control).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { CORPUS, HARNESS, checkCase, checkProbesControl, checkProbesFull, startBeacon, type Beacon } from './corpus-support';
import { buildHarness, launchShell, shellEnv, virtualDisplay } from './electron-support';

const APP = 'app://towhom';
/** The test build's backend: a loopback origin nothing listens on (the corpus harness talks to no backend). */
const BACKEND = 'http://127.0.0.1:9';

let beacon: Beacon;
let work = '';
let x: Awaited<ReturnType<typeof virtualDisplay>> = null;
let app: ElectronApplication | null = null;
let win: Page;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  beacon = await startBeacon();
  work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-corpus-'));
  x = await virtualDisplay();
  const dist = join(work, 'dist');
  await buildHarness(dist, 'e2e/harness/corpus.html', BACKEND);
  app = await launchShell(shellEnv({ dist, userData: join(work, 'profile'), page: `${HARNESS}?probes=1`, work, display: x?.display ?? null }));
  win = await app.firstWindow();
  await win.waitForURL(new RegExp(`^${APP}${HARNESS}`));
  expect(await win.evaluate(() => typeof (globalThis as { towhomShell?: { kind?: string } }).towhomShell?.kind)).toBe('string');
  await win.setViewportSize({ width: 800, height: 1000 });
});

test.afterAll(async () => {
  await app?.close().catch(() => undefined);
  x?.stop();
  await beacon?.close();
  if (work) rmSync(work, { recursive: true, force: true });
});

for (const c of CORPUS) {
  test(`electron corpus ${c.id}: renders as expected, inert, matches the golden screenshot`, async () => {
    await checkCase(win, APP, c, beacon);
  });
}

test('electron: escape probes through the reader: nothing runs, loads or navigates', async () => {
  await checkProbesFull(win, APP, beacon);
});

test('electron: escape probes unprotected (control): the required probes fire in this runtime', async () => {
  const a = app as ElectronApplication;
  const opened = a.waitForEvent('window');
  await a.evaluate(({ BrowserWindow }, url) => {
    const w = new BrowserWindow({ show: false, width: 800, height: 1000, webPreferences: { sandbox: true, contextIsolation: true } });
    void w.loadURL(url);
  }, `${beacon.origin}/control`);
  const control = await opened;
  await checkProbesControl(control, beacon);
});
