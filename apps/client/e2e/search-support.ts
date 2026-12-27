// SPDX-License-Identifier: AGPL-3.0-only
// P11.07 — UX-05 search on every surface (docs/product/ux.md UX-05; docs/architecture/sync.md "Local full-text
// search"; E12): the real MailWorkspace with search on, over the real store Worker and its SQLite WASM FTS5 index
// (e2e/harness/search.tsx). The scenarios run in Chromium, Firefox and WebKit (search.spec.ts) and in the Electron
// shell (search-electron.spec.ts), all four in verify:smoke (playwright.surfaces.config.ts).
// Expected:
//   * Turkish casing and diacritics fold (isik = IŞIK = Işık, ÇAĞRI = çağrı, İstanbul = istanbul) and CJK words are
//     found inside unsegmented runs, in this engine's SQLite build;
//   * local results come first under a coverage line; the server search is asked only for mailboxes the device cannot
//     fully answer (bodies not cached), its new hits are added and marked, a hit the device has is not repeated;
//   * filters narrow as named (from, to, attachment, mailbox + folder, local date range, unread) and need no server
//     when every mailbox is live; a disabled mailbox is never searched;
//   * an unavailable server is stated (Turkish UI); invalid input is explained and nothing is searched.
import { expect, type Page } from '@playwright/test';

export const HARNESS = '/e2e/harness/search.html';
/** The harness URL with a query string on the surface under test (a path on the web, app://towhom in Electron). */
export type HarnessUrl = (query: string) => string;

type Harness = { holdServer(): void; releaseServer(): void; serverCalls(): { account_ids: string[]; text?: string }[] };
const h = <T,>(page: Page, fn: (x: Harness) => T | Promise<T>) =>
  page.evaluate(`(${fn.toString()})(globalThis.__towhomE2E)`) as Promise<T>;
const rowIds = (page: Page) => page.locator('.inbox-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-message-id')));
const coverage = (page: Page) => page.locator('.mail-search-coverage');

async function open(page: Page, url: string): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  await page.locator('[data-action="search-open"]').click(); // P22.03: it opens in place of the list head
  await expect(page.locator('.mail-search')).toBeVisible();
  await expect(page.locator('#mail-search-text')).toBeFocused();
  return errors;
}

async function search(page: Page, text: string): Promise<void> {
  await page.locator('#mail-search-text').fill(text);
  await page.locator('[data-action="search"]').click();
  await expect(page.locator('.workspace')).toHaveAttribute('data-search', 'active');
}

/** Waits until the server step of the current search is settled (anything but "searching"). */
const serverSettled = (page: Page) => expect(coverage(page)).not.toHaveAttribute('data-server', 'searching', { timeout: 10_000 });

export const SCENARIOS: { name: string; run: (page: Page, url: HarnessUrl) => Promise<void> }[] = [
  {
    name: 'Turkish casing/diacritics and CJK; local results first, then the server completes and is marked',
    run: async (page, url) => {
      const errors = await open(page, url(''));
      await h(page, (x) => x.holdServer());
      await search(page, 'isik');
      // local first: t2 (snippet "Işık"), t1 (subject "IŞIK"); x1 is in a disabled mailbox
      await expect.poll(() => rowIds(page)).toEqual(['t2', 't1']);
      await expect(page.locator('#workspace-list-title')).toHaveText('Search results');
      await expect(coverage(page).locator('[data-part="local"]'))
        .toHaveText('2 found on this device, in 2 mailboxes with 5 messages. Full text is on this device for 2 of 5 messages.');
      await h(page, (x) => x.releaseServer());
      await serverSettled(page);
      await expect.poll(() => rowIds(page)).toEqual(['t2', 't1', 'old-1']);
      await expect(page.locator('.inbox-row[data-message-id="old-1"] .inbox-source')).toHaveText('From the server');
      await expect(page.locator('.inbox-source')).toHaveCount(1);
      await expect(page.locator('.inbox-row[data-message-id="t1"] .inbox-subject mark')).toHaveText('IŞIK');
      await expect(coverage(page).locator('[data-part="server"]')).toHaveText('The server added 1 more. The search is complete.');
      expect(await h(page, (x) => x.serverCalls())).toEqual([{ account_ids: ['acc-jp', 'acc-tr'], text: 'isik', limit: 50, exclude_junk_trash: true }]);

      for (const [q, want] of [['IŞIK', ['t2', 't1']], ['ÇAĞRI', ['t1']], ['cagri', ['t1']], ['İstanbul', ['t3', 't1']],
        ['gozluk', ['t3']], ['会議', ['j1']], ['議事録', ['j1']], ['확인', ['j1']], ['会京', []]] as const) {
        await search(page, q);
        await serverSettled(page);
        await expect.poll(() => rowIds(page), { message: q }).toEqual(q === 'IŞIK' ? [...want, 'old-1'] : [...want]);
      }
      await page.locator('[data-action="search-clear"]').click();
      await expect(page.locator('.workspace')).toHaveAttribute('data-search', 'off');
      await expect(coverage(page)).toHaveCount(0);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'filters: from, to, attachment, mailbox + folder, local date range, unread; no server when the device has it all',
    run: async (page, url) => {
      const errors = await open(page, url(''));
      const filters = page.locator('#mail-search-filters');
      await page.locator('[data-action="search-filters"]').click();
      await expect(filters).toBeVisible();
      const run = async () => {
        await page.locator('[data-action="search"]').click();
        await expect(page.locator('.workspace')).toHaveAttribute('data-search', 'active');
        await serverSettled(page);
      };
      await filters.locator('input[name="from"]').fill('AYSE@ornek.com.tr');
      await run();
      await expect.poll(() => rowIds(page)).toEqual(['t1']);
      await expect(coverage(page)).toHaveAttribute('data-server', 'not_needed');
      await filters.locator('input[name="from"]').fill('');
      await filters.locator('input[name="to"]').fill('ayse@ornek.com.tr');
      await run();
      await expect.poll(() => rowIds(page)).toEqual(['j2', 't2']);
      await filters.locator('input[name="to"]').fill('');
      await filters.locator('input[name="hasAttachment"]').check();
      await run();
      await expect.poll(() => rowIds(page)).toEqual(['j2', 't1']);
      await filters.locator('input[name="hasAttachment"]').uncheck();
      await filters.locator('input[name="after"]').fill('2026-11-15');
      await filters.locator('input[name="before"]').fill('2026-11-30');
      await run();
      await expect.poll(() => rowIds(page)).toEqual(['t3', 'j2']);
      await filters.locator('input[name="after"]').fill('');
      await filters.locator('input[name="before"]').fill('');
      await filters.locator('input[name="from"]').fill('şükrü');
      await filters.locator('select[name="accountId"]').selectOption('acc-tr');
      await filters.locator('select[name="folderId"]').selectOption('tr-ar');
      await run();
      await expect.poll(() => rowIds(page)).toEqual(['t3']);
      await filters.locator('input[name="from"]').fill('');
      await filters.locator('select[name="folderId"]').selectOption('');
      await filters.locator('input[name="unread"]').check();
      await run();
      await expect.poll(() => rowIds(page)).toEqual(['t3', 't1']);
      expect(await h(page, (x) => x.serverCalls())).toEqual([]);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'an unavailable server is stated (Turkish UI); invalid input is explained and nothing is searched',
    run: async (page, url) => {
      const errors = await open(page, url('?server=none&locale=tr'));
      await page.locator('[data-action="search"]').click();
      await expect(page.locator('.mail-search-error')).toHaveText('Bir arama terimi girin ya da bir filtre seçin.');
      await expect(page.locator('.workspace')).toHaveAttribute('data-search', 'off');
      await page.locator('[data-action="search-filters"]').click();
      await page.locator('input[name="after"]').fill('2026-12-05');
      await page.locator('input[name="before"]').fill('2026-12-01');
      await page.locator('[data-action="search"]').click();
      await expect(page.locator('.mail-search-error')).toHaveAttribute('data-error', 'bad_range');
      await expect(page.locator('.workspace')).toHaveAttribute('data-search', 'off');
      await page.locator('input[name="after"]').fill('');
      await page.locator('input[name="before"]').fill('');
      await search(page, 'FATURASI');
      await serverSettled(page);
      await expect.poll(() => rowIds(page)).toEqual(['t1']);
      await expect(page.locator('#workspace-list-title')).toHaveText('Arama sonuçları');
      await expect(coverage(page)).toHaveAttribute('data-server', 'unavailable');
      await expect(coverage(page).locator('[data-part="server"]'))
        .toHaveText('Sunucuda arama kullanılamıyor: bunlar yalnızca bu cihazdaki sonuçlar.');
      expect(errors).toEqual([]);
    },
  },
];
