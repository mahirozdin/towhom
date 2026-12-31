// SPDX-License-Identifier: AGPL-3.0-only
// P26.12 — what is typed right after "+" beside "Folders" is the name of the folder and never acts on mail. On the BUILT app
// (index.html, minified, its chunks as files): on the development server and in jsdom the chunk of the editor comes and is shown
// at other moments. The mail is that of the design backend, on the origin that serves the build.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, type Page, expect } from '@playwright/test';
import type { PreviewServer } from 'vite';
import { freePort } from './android-support';
import { DesignBackend, FOLDERS, TIME_ZONE, openDesign, row, settled } from './design-support';
import { CLIENT, buildHarness } from './electron-support';
import { ridesOutNetworkChange, test } from './network-change';

const EDITOR = /\/assets\/FilterEditor-[^/]*\.js$/;
const NAME = '#folder-name';
let work = '';
let origin = '';
let server: PreviewServer | null = null;

test.beforeAll(async () => {
  test.setTimeout(300_000);
  work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-new-folder-'));
  const dist = join(work, 'dist');
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  await buildHarness(dist, 'index.html', origin);
  const { preview } = await import('vite');
  server = await preview({
    configFile: join(CLIENT, 'vite.config.ts'), root: CLIENT, logLevel: 'warn', build: { outDir: dist },
    preview: { host: '127.0.0.1', port, strictPort: true, open: false },
  });
});

test.afterAll(async () => {
  await server?.close().catch(() => undefined);
  if (work) rmSync(work, { recursive: true, force: true });
});

/** The app with a message open. `chunk` answers the request for the editor. */
async function opened(browser: Browser, chunk?: (page: Page) => Promise<unknown>) {
  // without the service worker: it would answer the chunk before `chunk` sees it
  const context = await browser.newContext({ baseURL: origin, locale: 'tr-TR', timezoneId: TIME_ZONE, reducedMotion: 'reduce', viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const page = ridesOutNetworkChange(await context.newPage());
  const fake = new DesignBackend().withFolders(FOLDERS());
  const fetched = chunk ? null : page.waitForResponse((r) => EDITOR.test(r.url()), { timeout: 120_000 });
  await chunk?.(page);
  await openDesign(page, fake);
  await (await fetched)?.finished();
  await row(page, 'Sergi duvarı').click();
  await expect(page.locator('.reader-message')).toBeVisible();
  await settled(page, fake);
  const flags = () => JSON.stringify(fake.boxes.map(({ b }) => [...b.messages.values()].map((m) => [m.message_id, m.folder_ids, m.flags])));
  const before = flags();
  const actions: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/v1/actions')) actions.push(r.postData() ?? '');
  });
  return {
    page, context,
    /** No message was archived, moved or marked. */
    async untouched() {
      await page.waitForTimeout(300); // an action would have left by now
      expect(actions).toEqual([]);
      expect(flags()).toBe(before);
      await expect(page.locator('.mail-notice')).toHaveCount(0);
      await expect(page.locator('.reader-message')).toBeVisible();
    },
  };
}

for (const slow of [1, 6]) {
  for (const wait of [0, 50, 150]) {
    test(`"Eski" typed ${wait} ms after the first "+" is the name${slow > 1 ? `, on a processor ${slow} times slower` : ''}`, async ({ browser }) => {
      test.setTimeout(180_000);
      const { page, context, untouched } = await opened(browser);
      if (slow > 1) await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: slow });
      await page.locator('[data-action="folder-new"]').click();
      if (wait > 0) await page.waitForTimeout(wait);
      await page.keyboard.type('Eski');
      await expect(page.locator('.folder-editor')).toBeVisible();
      await expect(page.locator(NAME)).toHaveValue('Eski');
      await expect(page.locator(NAME)).toBeFocused();
      await untouched();
      await context.close();
    });
  }
}

test('a chunk that comes late, or first not at all: the name goes on in the editor', async ({ browser }) => {
  test.setTimeout(180_000);
  let there = false;
  let asked = 0;
  const { page, context, untouched } = await opened(browser, (p) => p.route(EDITOR, async (route) => {
    asked += 1;
    if (!there) return route.abort('internetdisconnected');
    await new Promise((go) => setTimeout(go, 2_000));
    return route.continue();
  }));
  await page.locator('[data-action="folder-new"]').click();
  await page.keyboard.type('Eski');
  const dialog = page.locator('[role="dialog"]');
  await expect(dialog.getByText('Bu bölüm yüklenemedi. Bağlantıyı kontrol edip yeniden deneyin.')).toBeVisible();
  await expect(page.locator(NAME)).toHaveValue('Eski');
  there = true;
  const before = asked;
  await dialog.getByRole('button', { name: 'Yeniden dene' }).click();
  await page.keyboard.type('ler');
  await expect(dialog.getByText('Açılıyor…')).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('.folder-editor')).toBeVisible();
  expect(asked).toBeGreaterThan(before);
  await expect(dialog).toHaveCount(1);
  await page.keyboard.type('i'); // where the caret was
  await expect(page.locator(NAME)).toHaveValue('Eskileir');
  await untouched();
  await context.close();
});
