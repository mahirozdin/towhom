// SPDX-License-Identifier: AGPL-3.0-only
// P22.30 — the browser's Back closes what is open (docs/development/live-mvp/p22-walk-2.md, docs/product/ux.md "Back"): the
// shipped app in three engines, because only a browser has a history. Expected from the specification:
//   * a message, a box, the search, a menu, a dialog, Settings and its pages, the boxes of a phone and the composer: Back closes
//     the one that opened last, and the app is never left while one is open;
//   * the composer is never discarded; Forward opens a message again;
//   * Back ends a selection and closes the reconnect form, and closing an answer leaves its message where it was read (P22.44);
//   * on a phone the sheet of the folders, the question after a move and the selection close one by one, the last one opened first (P26.09);
//   * the address stays "/", and an entry holds nothing but a number.
import { expect, type Page } from '@playwright/test';
import { BOXES, DesignBackend, NINE_FOLDERS, TIME_ZONE, openDesign, row } from './design-support';
import { test } from './own-profile';

const NEWEST = 'Marangoz teklifi geldi';
/** One transparent pixel. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const SUBJECT = '#reader-subject';
const depth = (page: Page) => page.evaluate(() => (history.state as { towhomLayers?: number } | null)?.towhomLayers ?? 0);

/** Signs in and marks the page: the mark is gone when the app was left, even when Forward brought it back. */
async function start(page: Page, width: number, boxes = BOXES()): Promise<void> {
  await page.setViewportSize({ width, height: width < 640 ? 844 : 900 });
  await openDesign(page, new DesignBackend(boxes));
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
      await expect(page.locator('.workspace')).toHaveAttribute('data-selection', 'view:primary');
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

    test('ticked messages: Back ends the selection (P22.44)', async ({ page }) => {
      await start(page, width);
      const ticks = page.locator('.mail-list li input[type="checkbox"]');
      for (const n of [0, 1, 2]) {
        await page.locator('.mail-list li').nth(n).hover();
        await ticks.nth(n).click({ force: true });
      }
      await expect(page.locator('.mail-list [data-action="clear-selection"]')).toBeVisible();
      await opened(page, 1);
      await back(page, 0);
      await expect(page.locator('.mail-list [data-action="clear-selection"]')).toHaveCount(0);
      expect(await ticks.evaluateAll((all) => all.filter((x) => (x as HTMLInputElement).checked).length)).toBe(0);
      await expect(row(page, NEWEST)).toBeVisible();
    });

    test('the form that renews a password: Back closes it (P22.44)', async ({ page }) => {
      const boxes = BOXES();
      boxes[1] = { ...boxes[1] as (typeof boxes)[number], state: 'auth_required', mails: [] };
      await start(page, width, boxes);
      const offer = page.locator('.list-notice [data-action="mailbox-reconnect"]');
      await offer.click();
      await page.locator('.list-notice .secret-field input').fill('abcdefghijklmnop');
      await opened(page, 1);
      await back(page, 0);
      await expect(page.locator('.list-notice .secret-field')).toHaveCount(0);
      await expect(offer).toBeFocused();
    });

    for (const way of ['Close', 'Escape', 'Back']) {
      test(`a long message stays where it was read when its answer closes: ${way} (P22.44)`, async ({ page }) => {
        const boxes = BOXES();
        const long = boxes[0]?.mails.find((m) => m.subject.includes(NEWEST));
        if (!long) throw new Error('no such message');
        delete long.html;
        long.text = Array.from({ length: 200 }, (_, i) => `Satır ${i + 1}`).join('\n');
        await start(page, width, boxes);
        await row(page, NEWEST).click();
        const text = page.locator('.reader-scroll');
        await expect.poll(() => text.evaluate((x) => x.scrollHeight - x.clientHeight)).toBeGreaterThan(1500);
        await text.evaluate((x) => { x.scrollTop = 1500; });
        await page.locator('.reply-actions [data-action="reply"]').click();
        await expect(page.locator('#composer-body')).toBeFocused();
        if (way === 'Back') await page.keyboard.type('a');
        if (way === 'Close') await page.locator('form.composer [data-action="composer-close"]').click();
        else if (way === 'Escape') await page.keyboard.press('Escape');
        else await back(page, 1);
        await expect(page.locator('form.composer:not([data-frame="min"])')).toHaveCount(0);
        await expect(page.locator(SUBJECT)).toBeFocused();
        await page.waitForTimeout(400); // WebKit scrolls to what has the focus a moment later
        expect(await text.evaluate((x) => x.scrollTop)).toBe(1500);
      });
    }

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
      // the sender addresses come from the server and push the button down: a press while they arrive is lost
      await expect(page.locator('.settings-senders-list')).toBeVisible();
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

for (const width of [390, 1440]) {
  test(`the question for the ninth pin: Back closes it and nothing changes, ${width} px (P26.04)`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 640 ? 844 : 900 });
    await openDesign(page, new DesignBackend(BOXES()).withFolders(NINE_FOLDERS()));
    await page.evaluate(() => { Object.assign(globalThis, { stayed: true }); });
    const under = width < 640 ? 1 : 0;
    if (under === 1) await page.locator('[data-action="boxes"]').click();
    const pin = page.locator('[data-pin="uf-9"]');
    await pin.click();
    await expect(page.locator('.pin-swap')).toBeVisible();
    await opened(page, under + 1);
    await back(page, under);
    await expect(page.locator('.pin-swap')).toHaveCount(0);
    await expect(pin).toBeFocused();
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    // by keyboard alone, Enter chooses the one with the focus (P26.19)
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-replace="uf-1"]')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page.locator('.pin-swap')).toHaveCount(0);
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-pin="uf-2"]')).toHaveAttribute('aria-pressed', 'false');
  });
}

test('a phone: the sheet of the folders, the question after a move and the selection, each alone (P26.09)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openDesign(page, new DesignBackend(BOXES()).withFolders(NINE_FOLDERS()));
  await page.evaluate(() => { Object.assign(globalThis, { stayed: true }); });
  const [sheet, question, clear] = ['.move-sheet', '.move-question', '[data-action="clear-selection"]'].map((s) => page.locator(s)) as [ReturnType<Page['locator']>, ReturnType<Page['locator']>, ReturnType<Page['locator']>];
  const tick = (n: number) => page.locator('.mail-list li input[type="checkbox"]').nth(n).click({ force: true });
  await tick(0);
  await opened(page, 1);
  await page.locator('.selection-bar [data-action="move"]').click();
  await expect(sheet).toBeVisible();
  await opened(page, 2);
  await back(page, 1);
  await expect(sheet).toHaveCount(0);
  await expect(clear).toBeVisible();
  await page.locator('.selection-bar [data-action="move"]').click();
  await page.locator('[data-folder-move="uf-9"]').click();
  await expect(question).toBeVisible();
  await question.locator('input[value="senders"]').check(); // now it waits for its answer
  await opened(page, 1);
  await tick(1);
  await opened(page, 2);
  await back(page, 1);
  await expect(clear).toHaveCount(0);
  await expect(question).toBeVisible();
  await page.locator('.inbox-row').first().click({ position: { x: 150, y: 20 } });
  await expect(page.locator(SUBJECT)).toBeVisible();
  await opened(page, 2);
  await back(page, 1);
  await expect(page.locator(SUBJECT)).toHaveCount(0);
  await expect(question.locator('input[value="senders"]')).toBeChecked();
  await back(page, 0);
  await expect(question).toHaveCount(0);
  await expect(page.locator('.workspace')).toHaveAttribute('data-stage', 'list');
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
