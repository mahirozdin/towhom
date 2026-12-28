// SPDX-License-Identifier: AGPL-3.0-only
// P22.30 — the browser's Back closes what is open (docs/development/live-mvp/p22-walk-2.md, docs/product/ux.md "Back"): the
// shipped app in three engines, because only a browser has a history. Expected from the specification:
//   * a message, a box, the search, a menu, a dialog, Settings and its pages, the boxes of a phone and the composer: Back closes
//     the one that opened last, and the app is never left while one is open;
//   * the composer is never discarded; Forward opens a message again;
//   * the address stays "/", and an entry holds nothing but a number.
import { expect, type Page } from '@playwright/test';
import { BOXES, DesignBackend, TIME_ZONE, openDesign, row } from './design-support';
import { test } from './own-profile';

const NEWEST = 'Marangoz teklifi geldi';
/** One transparent pixel. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const SUBJECT = '#reader-subject';
const depth = (page: Page) => page.evaluate(() => (history.state as { towhomLayers?: number } | null)?.towhomLayers ?? 0);

/** Signs in and marks the page: the mark is gone when the app was left, even when Forward brought it back. */
async function start(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: width < 640 ? 844 : 900 });
  await openDesign(page, new DesignBackend(BOXES()));
  await page.evaluate(() => { Object.assign(globalThis, { stayed: true }); });
  expect(await depth(page)).toBe(0);
}
/** What the user's Back does: a step in the history of the tab, no load. */
async function back(page: Page, left: number, by = -1): Promise<void> {
  await page.evaluate((n) => { history.go(n); }, by);
  await expect.poll(() => depth(page)).toBe(left);
  await here(page);
}
async function here(page: Page): Promise<void> {
  expect(await page.evaluate(() => (globalThis as { stayed?: boolean }).stayed)).toBe(true);
  expect(new URL(page.url()).pathname + new URL(page.url()).search + new URL(page.url()).hash).toBe('/');
}
const opened = async (page: Page, entries: number) => {
  await expect.poll(() => depth(page)).toBe(entries);
  expect(Object.values(await page.evaluate(() => history.state as Record<string, unknown>))).toEqual([entries]);
};

test.use({ locale: 'en-GB', timezoneId: TIME_ZONE, reducedMotion: 'reduce' });

for (const width of [390, 1440]) {
  test.describe(`${width} px`, () => {
    test('a message: Back shows the list on its row, Forward the message', async ({ page }) => {
      await start(page, width);
      await row(page, NEWEST).click();
      await expect(page.locator(SUBJECT)).toContainText(NEWEST);
      await opened(page, 1);
      await back(page, 0);
      await expect(page.locator(SUBJECT)).toHaveCount(0);
      await expect(row(page, NEWEST)).toBeFocused();
      await back(page, 1, 1);
      await expect(page.locator(SUBJECT)).toContainText(NEWEST);
      await back(page, 0);
      await expect(page.locator(SUBJECT)).toHaveCount(0);
    });

    test('a box, a message, a menu: one after the other', async ({ page }) => {
      await start(page, width);
      if (width < 640) {
        await page.locator('[data-action="boxes"]').click();
        await opened(page, 1);
        await back(page, 0);
        await expect(page.locator('.workspace')).toHaveAttribute('data-stage', 'list');
        await page.locator('[data-action="boxes"]').click();
      }
      await page.locator('.tree-item[data-view="starred"]').click();
      await expect(page.locator('.workspace')).toHaveAttribute('data-selection', 'view:starred');
      await opened(page, 1);
      await page.locator('.inbox-row').first().click();
      await expect(page.locator(SUBJECT)).toBeVisible();
      await opened(page, 2);
      await page.locator('.workspace-reader [data-action="more"]').first().click();
      await expect(page.getByRole('menu')).toBeVisible();
      await opened(page, 3);
      await back(page, 2);
      await expect(page.getByRole('menu')).toHaveCount(0);
      await expect(page.locator(SUBJECT)).toBeVisible();
      await back(page, 1);
      await expect(page.locator(SUBJECT)).toHaveCount(0);
      await expect(page.locator('.workspace')).toHaveAttribute('data-selection', 'view:starred');
      await back(page, 0);
      await expect(page.locator('.workspace')).toHaveAttribute('data-selection', 'view:all');
    });

    test('a search and a result', async ({ page }) => {
      await start(page, width);
      await page.locator('[data-action="search-open"]').click();
      await opened(page, 1);
      await page.locator('#mail-search-text').fill('teklifi');
      await page.keyboard.press('Enter');
      await expect(page.locator('.workspace')).toHaveAttribute('data-search', 'active');
      await row(page, NEWEST).click();
      await expect(page.locator(SUBJECT)).toBeVisible();
      await opened(page, 2);
      await back(page, 1);
      await expect(page.locator('.workspace')).toHaveAttribute('data-search', 'active');
      await expect(page.locator(SUBJECT)).toHaveCount(0);
      await back(page, 0);
      await expect(page.locator('#mail-search-text')).toHaveCount(0);
      await expect(page.locator('.workspace')).toHaveAttribute('data-search', 'off');
    });

    test('the composer keeps what was written', async ({ page }) => {
      await start(page, width);
      await page.locator('[data-action="compose"]').first().click();
      await opened(page, 1);
      await page.locator('#composer-subject').fill('Yarım kalan ileti');
      await back(page, 0);
      if (width < 640) await expect(page.locator('form.composer')).toHaveCount(0);
      else {
        await expect(page.locator('form.composer')).toHaveAttribute('data-frame', 'min');
        expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
      }
      if (width < 640) await page.locator('[data-action="boxes"]').click();
      await page.locator('.tree-item[data-library="drafts"]').click();
      await expect(page.locator('.entry-list')).toContainText('Yarım kalan ileti');
      await page.locator('.entry-list .inbox-row').first().click();
      await expect(page.locator('#composer-subject')).toHaveValue('Yarım kalan ileti');
      await opened(page, 2);
    });

    test('Settings over a message with its composer, a page and a dialog', async ({ page }) => {
      await start(page, width);
      await row(page, NEWEST).click();
      await page.locator('[data-action="reply"]').click();
      await page.keyboard.type('Olur');
      await opened(page, 2);
      await page.keyboard.press('Control+,');
      await expect(page.locator('#settings-title')).toBeAttached();
      await opened(page, 3);
      let entries = 3;
      if (width < 640) {
        await page.locator('[data-settings-page="accounts"]').click();
        await opened(page, ++entries);
      }
      await page.locator('[data-action="account-manage"]').first().click();
      await opened(page, ++entries);
      await page.locator('[data-action="mailbox-disconnect"]').click();
      await expect(page.getByRole('alertdialog')).toBeVisible();
      await opened(page, ++entries);
      await back(page, --entries);
      await expect(page.getByRole('alertdialog')).toHaveCount(0);
      while (entries > 3) await back(page, --entries);
      await expect(page.locator('#settings-title')).toBeAttached();
      await back(page, 2);
      await expect(page.locator('form.composer')).toContainText('Olur');
      await back(page, 1);
      await expect(page.locator(SUBJECT)).toBeVisible();
      await back(page, 0);
      await expect(page.locator(SUBJECT)).toHaveCount(0);
    });
  });
}

test('one more mailbox: Back is the way back of each screen, then Settings, then the mail', async ({ page }) => {
  await start(page, 1440);
  await page.locator('[data-action="settings"]').click();
  await opened(page, 1);
  await page.locator('[data-action="add-account"]').click();
  await expect(page.locator('[data-connect="pick"]')).toBeVisible();
  await opened(page, 2);
  await page.locator('[data-preset="icloud"]').click();
  await expect(page.locator('#password-email')).toBeVisible();
  await opened(page, 2);
  await back(page, 2);
  await expect(page.locator('[data-connect="pick"]')).toBeVisible();
  await opened(page, 2);
  await page.waitForTimeout(100); // the entry that stays is taken again: only then is the next Back the user's
  await back(page, 1);
  await expect(page.locator('.settings')).toBeVisible();
  await expect(page.locator('.onboarding')).toHaveCount(0);
  await back(page, 0);
  await expect(page.locator('.settings')).toHaveCount(0);
  await expect(page.locator('.inbox-row').first()).toBeVisible();
});

test('the images of a message add no entry, and a reload leaves none behind', async ({ page }) => {
  await start(page, 1440);
  await page.route(/\/remote-images\/0/, (route) => route.fulfill({ contentType: 'image/png', body: PIXEL }));
  await row(page, 'Aralık faturanız hazır').click();
  await opened(page, 1);
  await page.locator('[data-action="load-remote"]').click();
  await expect(page.locator('.reader-frame').first()).not.toHaveAttribute('data-remote-loaded', '0');
  await back(page, 0);
  await expect(page.locator(SUBJECT)).toHaveCount(0);
  await row(page, NEWEST).click();
  await opened(page, 1);
  await page.reload();
  await expect.poll(() => depth(page)).toBe(0);
});
