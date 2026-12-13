// SPDX-License-Identifier: AGPL-3.0-only
// P12.09 — E01 six-surface journeys in the Electron shell (the fourth machine surface; the browsers: journeys.spec.ts).
// The real shell (apps/shell-electron/src/shell.cjs: renderer sandbox, app://towhom protocol, navigation lock, IPC
// allowlist) runs one test build holding the shipped index.html and the mail harness. The system browser is the only
// stand-in: the main process's shell.openExternal records the authorize URL instead of opening a browser, and the
// sign-in redirect arrives as the towhom://auth/callback deep link through the shell's own open-url handler.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { buildHarness, launchShell, shellEnv, virtualDisplay } from './electron-support';
import { MAIL_HARNESS, ProductBackend, mailBackend, publishedMatrix, readComposeSend, reportedCapabilities, signInAndConnect } from './journeys-support';

const APP = 'app://towhom';
/** The test build's backend: a loopback origin nothing listens on; its requests are routed to the fakes. */
const BACKEND = 'http://127.0.0.1:9';

let work = '';
let x: Awaited<ReturnType<typeof virtualDisplay>> = null;
let app: ElectronApplication | null = null;
let win: Page;
let route: (r: Parameters<ProductBackend['handle']>[0]) => Promise<void> = async (r) => r.abort();

test.beforeAll(async () => {
  test.setTimeout(180_000);
  work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-journeys-'));
  x = await virtualDisplay();
  const dist = join(work, 'dist');
  await buildHarness(dist, ['index.html', MAIL_HARNESS.slice(1)], BACKEND);
  app = await launchShell(shellEnv({ dist, userData: join(work, 'profile'), page: '/index.html', work, display: x?.display ?? null }));
  await app.context().route(`${BACKEND}/api/**`, (r) => route(r));
  // the system browser: record what the app asks the OS to open
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as { __opened?: string[] }).__opened = opened;
    shell.openExternal = async (url: string) => {
      opened.push(url);
    };
  });
  win = await app.firstWindow();
  await win.waitForURL(`${APP}/index.html`);
  expect(await win.evaluate(() => typeof (globalThis as { towhomShell?: { kind?: string } }).towhomShell?.kind)).toBe('string');
});

test.afterAll(async () => {
  await app?.close().catch(() => undefined);
  x?.stop();
  if (work) rmSync(work, { recursive: true, force: true });
});

test('electron: journey: sign in, connect a mailbox, sign out — shipped app', async () => {
  test.setTimeout(90_000);
  const fake = new ProductBackend();
  route = fake.handle;
  const shell = app as ElectronApplication;
  await signInAndConnect(win, `${APP}/index.html`, fake, {
    platform: 'linux',
    redirectUri: () => 'towhom://auth/callback',
    completeSignIn: async (f) => {
      // the shell opened the authorize URL in the system browser; the user signs in there and the OS hands the
      // redirect back to the app as a deep link
      const opened = () => shell.evaluate(() => (globalThis as { __opened?: string[] }).__opened ?? []);
      await expect.poll(async () => (await opened()).length, { timeout: 15_000 }).toBe(1);
      f.authorize = new URL((await opened())[0] as string);
      await shell.evaluate(({ app: a }, url) => a.emit('open-url', { preventDefault: () => undefined }, url), f.callback());
    },
  });
});

test('electron: journey: read, compose, send — and the capability matrix', async () => {
  test.setTimeout(90_000);
  const fake = mailBackend();
  route = fake.handle;
  await readComposeSend(win, `${APP}${MAIL_HARNESS}`, fake);
  expect(await reportedCapabilities(win)).toEqual(publishedMatrix().electron);
});
