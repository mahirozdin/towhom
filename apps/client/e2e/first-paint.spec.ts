// SPDX-License-Identifier: AGPL-3.0-only
// P22.01a — a page loaded with a stored theme never shows the other one (docs/development/live-mvp/p22-design.md). The
// built app is served as a deployment does. The module script is held back and the page is photographed before it runs:
//   * online, the operating system light and the stored theme dark (and the other way round): the ground is the stored one;
//   * offline, from the app-shell cache of the service worker: the same.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { APPEARANCE_KEY } from '../src/design/appearance';
import { palettes } from '../src/design/tokens';
import { APP_SHELL_CACHE_PREFIX } from '../src/sync/appShellWorker';
import { test } from './network-change';
import { buildWeb, startBroadbandServer } from './startup-support';

type Theme = 'light' | 'dark';
const CASES: [os: Theme, stored: Theme][] = [['light', 'dark'], ['dark', 'light']];
const ground = (theme: Theme) => palettes[theme].standard.app.toLowerCase();

let dist = '';
test.beforeAll(async () => {
  test.setTimeout(180_000);
  dist = mkdtempSync(join(tmpdir(), 'towhom-first-paint-'));
  await buildWeb(dist);
});
test.afterAll(() => rmSync(dist, { recursive: true, force: true }));

/** The colours of the four corners and the middle of what the page shows now. */
async function colours(page: Page): Promise<string[]> {
  const shot = (await page.screenshot({ animations: 'allow' })).toString('base64');
  const reader = await page.context().newPage();
  try {
    return await reader.evaluate(async (data) => {
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(image.width, image.height);
      const g = canvas.getContext('2d');
      if (!g) throw new Error('no canvas');
      g.drawImage(image, 0, 0);
      const [w, h] = [image.width - 1, image.height - 1];
      const at: [number, number][] = [[0, 0], [w, 0], [0, h], [w, h], [w >> 1, h >> 1]];
      return [...new Set(at.map(([x, y]) => `#${[...g.getImageData(x, y, 1, 1).data.slice(0, 3)].map((v) => v.toString(16).padStart(2, '0')).join('')}`))];
    }, shot);
  } finally {
    await reader.close();
  }
}

const store = (page: Page, theme: Theme) =>
  page.evaluate(([key, value]) => localStorage.setItem(key ?? '', value ?? ''), [APPEARANCE_KEY, JSON.stringify({ v: 1, theme })]);

for (const [os, stored] of CASES) {
  test(`${os} system, stored ${stored}: the page is ${stored} before the module script runs`, async ({ page }) => {
    const server = await startBroadbandServer(dist, { buildFiles: 'no-store' });
    try {
      await page.emulateMedia({ colorScheme: os });
      await page.goto(server.origin);
      await expect(page.locator('#app-root')).toBeVisible();
      expect(await colours(page)).toEqual([ground(os)]); // nothing is stored: the system decides
      await store(page, stored);

      let release: () => void = () => undefined;
      const held = new Promise<void>((r) => { release = r; });
      await page.context().route(/\/assets\/index-[^/]+\.js$/, async (route) => {
        await held;
        await route.fallback();
      });
      await page.reload({ waitUntil: 'commit' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', stored);
      await expect(page.locator('#root')).toBeAttached();
      expect(await colours(page)).toEqual([ground(stored)]);
      await expect(page.locator('#app-root')).toHaveCount(0); // the app had not run yet
      release();
      await expect(page.locator('#app-root')).toBeVisible();
      expect(await colours(page)).toEqual([ground(stored)]);
    } finally {
      await server.close();
    }
  });

  test(`offline, ${os} system, stored ${stored}: the cached page is ${stored} before the module script runs`, async ({ page }) => {
    const server = await startBroadbandServer(dist, { buildFiles: 'no-store' });
    let open = true;
    try {
      await page.emulateMedia({ colorScheme: os });
      await page.goto(server.origin);
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 20_000 });
      await store(page, stored);
      // The worker's answers cannot be held back from here, so the cached entry is replaced by one that never ends.
      const replaced = await page.evaluate(async (prefix) => {
        let n = 0;
        for (const name of (await caches.keys()).filter((k) => k.startsWith(prefix))) {
          const cache = await caches.open(name);
          for (const { url } of await cache.keys()) {
            if (!/\/assets\/index-[^/]+\.js$/.test(url)) continue;
            await cache.put(url, new Response('await new Promise(() => {});', { headers: { 'Content-Type': 'text/javascript' } }));
            n++;
          }
        }
        return n;
      }, APP_SHELL_CACHE_PREFIX);
      expect(replaced).toBe(1);
      await server.close();
      open = false;
      await page.reload({ waitUntil: 'commit' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', stored);
      await expect(page.locator('#root')).toBeAttached();
      expect(await colours(page)).toEqual([ground(stored)]);
      await expect(page.locator('#app-root')).toHaveCount(0);
    } finally {
      if (open) await server.close();
    }
  });
}
