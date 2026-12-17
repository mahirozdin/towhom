// SPDX-License-Identifier: AGPL-3.0-only
// P12.14 — the E01 journeys of P12.09 on Android, in the app's own WebView (`npm run verify:smoke -- mobile`,
// playwright.mobile.config.ts; ADR-0023). Optional and never a merge gate: it needs a booted emulator or a phone.
// One journey test build (the shipped index.html + the mail harness, backend http://127.0.0.1:<port>) is packaged in
// the debug-only Capacitor variant (apps/shell-capacitor/src/smokeVariant.cjs: WebView debugging on, its own
// application ID, cleartext to loopback only) and installed fresh; Playwright attaches to its WebView. The fake backends
// run on the host and the device reaches them over `adb reverse`. The system browser view is the one stand-in (as in
// the Electron journey): the Browser plugin call is recorded instead of opening Custom Tabs, and the sign-in redirect
// arrives as a real Android VIEW intent for towhom://auth/callback through the app's intent filter and the App plugin.
// Expectations: journeys-support.ts (the same scenarios as on the four machine surfaces) and the Android column of
// docs/product/capability-matrix.md.
import { mkdirSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { _android, expect, test, type AndroidDevice, type Page, type Route } from '@playwright/test';
import { APP_ORIGIN, SMOKE_PKG, adb, buildSmokeApk, deviceSerial, freePort, serveFakes } from './android-support';
import { buildHarness } from './electron-support';
import { MAIL_HARNESS, ProductBackend, mailBackend, publishedMatrix, readComposeSend, reportedCapabilities, signInAndConnect } from './journeys-support';

const WORK = join(process.env['TMPDIR'] ?? '/tmp', 'towhom-android-smoke');

let serial = '';
let port = 0;
let server: Server | null = null;
let device: AndroidDevice | null = null;
let page: Page;
let handler: (r: Route) => Promise<void> = async (r) => r.abort();

test.beforeAll(async () => {
  test.setTimeout(900_000);
  serial = deviceSerial();
  port = await freePort();
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  const dist = join(WORK, 'dist');
  await buildHarness(dist, ['index.html', MAIL_HARNESS.slice(1)], `http://127.0.0.1:${port}`);
  const apk = buildSmokeApk(dist, join(WORK, 'project'));

  // a fresh install: no profile, session or store from an earlier run
  adb(serial, ['uninstall', SMOKE_PKG], true);
  adb(serial, ['install', '-r', '-t', apk]);
  server = await serveFakes(port, () => handler);
  adb(serial, ['reverse', `tcp:${port}`, `tcp:${port}`]);

  const found = (await _android.devices()).find((d) => d.serial() === serial);
  if (!found) throw new Error(`Playwright does not see device ${serial}`);
  device = found;
  await device.shell(`am start -W -n ${SMOKE_PKG}/.MainActivity`);
  const webView = await device.webView({ pkg: SMOKE_PKG }, { timeout: 60_000 });
  page = await webView.page();
  await page.waitForURL(`${APP_ORIGIN}/**`, { timeout: 30_000 });
  // the shipped Capacitor adapter runs here, not the web one
  expect(await page.evaluate(() => (globalThis as { Capacitor?: { getPlatform(): string } }).Capacitor?.getPlatform())).toBe('android');
});

test.afterAll(async () => {
  if (serial) {
    if (port) adb(serial, ['reverse', '--remove', `tcp:${port}`], true);
    adb(serial, ['uninstall', SMOKE_PKG], true);
  }
  await device?.close().catch(() => undefined);
  await new Promise<void>((ok) => (server ? server.close(() => ok()) : ok()));
  rmSync(WORK, { recursive: true, force: true });
});

test('android: journey: sign in, connect a mailbox, sign out — shipped app', async () => {
  test.setTimeout(120_000);
  const fake = new ProductBackend();
  handler = fake.handle;
  await signInAndConnect(page, `${APP_ORIGIN}/index.html`, fake, {
    platform: 'android',
    redirectUri: () => 'towhom://auth/callback',
    beforeSignIn: async (p) => {
      // the system browser view: record what the app asks the Browser plugin to open (Capacitor's plugin proxies call
      // window.Capacitor.nativePromise at call time)
      await p.evaluate(() => {
        const g = globalThis as unknown as { __opened: string[]; Capacitor: { nativePromise(p: string, m: string, o: unknown): Promise<unknown> } };
        g.__opened = [];
        const native = g.Capacitor.nativePromise.bind(g.Capacitor);
        g.Capacitor.nativePromise = (plugin, method, options) => {
          if (plugin !== 'Browser') return native(plugin, method, options);
          if (method === 'open') g.__opened.push((options as { url: string }).url);
          return Promise.resolve(undefined);
        };
      });
    },
    completeSignIn: async (f) => {
      const opened = () => page.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened);
      await expect.poll(async () => (await opened()).length, { timeout: 15_000 }).toBe(1);
      f.authorize = new URL((await opened())[0] as string);
      // the user signed in there; Android hands the redirect back to the app as a VIEW intent
      adb(serial, ['shell', `am start -W -a android.intent.action.VIEW -d '${f.callback()}' ${SMOKE_PKG}`]);
    },
  });
});

test('android: journey: read, compose, send — and the capability matrix', async () => {
  test.setTimeout(120_000);
  const fake = mailBackend();
  handler = fake.handle;
  await readComposeSend(page, `${APP_ORIGIN}${MAIL_HARNESS}`, fake);
  expect(await reportedCapabilities(page)).toEqual(publishedMatrix().android);
});
