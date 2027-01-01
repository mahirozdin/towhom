// SPDX-License-Identifier: AGPL-3.0-only
// P22.08 — accessibility of what the mail shows when there is nothing, not yet anything, or nothing that could be read, and of
// every screen once on a phone (docs/development/live-mvp/p22-design.md "Accessibility cases"). Expected:
//   * axe (WCAG 2.0 to 2.2, A and AA) finds nothing serious in each state, in EN and TR, light and dark, at 1280 and 390 px;
//   * a state fits its pane, also at text size 2 and right to left, and its action is reached with the keyboard;
//   * rows without text are as high as rows, and the bar of a phone stands at the lower edge in every state;
//   * a mailbox that needs a sign-in is named over the list of a phone, with the way to sign in, and in the boxes (P24.08);
//   * a press beside a sheet closes it and reaches nothing under it.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { BOXES, DesignBackend, LONG_BOXES, LONG_FOLDERS, TIME_ZONE, openDesign, row } from './design-support';
import { walk } from './design-walk';
import { ownReloadsEnded, ridesOutNetworkChange, test } from './network-change';

async function serious(page: Page): Promise<string[]> {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  return r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

/** The state, what must be seen of it. */
const STATES: [string, string][] = [
  ['empty', '.pane-empty.inbox-empty'], ['loading', '.inbox-skeleton'], ['error', '.pane-empty [data-action="list-retry"]'],
  ['nobody', '[data-unified="no-accounts"]'], ['offline', '.sync-health-waiting'], ['reauth', '[data-problem="sign-in"] button'],
];
for (const [query, width] of [
  ['locale=en', 1280], ['locale=tr&theme=dark', 1280], ['locale=tr', 390], ['locale=en&theme=dark', 390], ['locale=tr&textScale=2', 360], ['locale=en&dir=rtl', 360],
] as const) {
  test(`axe: every state of the list, ${query} at ${width} px`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 800 });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    for (const [state, seen] of STATES) {
      await page.goto(`/e2e/harness/states.html?state=${state}&${query}`);
      await expect(page.locator(seen).first(), state).toBeVisible({ timeout: 20_000 });
      expect(await serious(page), state).toEqual([]);
      const wide = await page.locator('.mail-list').evaluate((el) => [el, ...el.querySelectorAll('.pane-empty, .notice')].filter((x) => x.scrollWidth > x.clientWidth + 1).length);
      expect(wide, state).toBe(0);
      if (state === 'loading') expect(await page.locator('.inbox-skeleton').first().evaluate((el) => el.getBoundingClientRect().height)).toBe(query.includes('textScale=2') ? 152 : 76);
      if (width < 640) {
        const bar = await page.locator('.list-bar').boundingBox();
        expect((bar?.y ?? 0) + (bar?.height ?? 0), state).toBe(800);
      }
    }
    await page.goto(`/e2e/harness/states.html?state=error&${query}`);
    await page.locator('[data-action="list-retry"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#workspace-list-title')).toBeFocused();
    expect(errors).toEqual([]);
  });
}

for (const [locale, colorScheme] of [['en-GB', 'dark'], ['tr-TR', 'light']] as const) {
  test.describe(`390 px, ${locale}, ${colorScheme}`, () => {
    test.use({ locale, colorScheme, timezoneId: TIME_ZONE, reducedMotion: 'reduce', viewport: { width: 390, height: 844 }, actionTimeout: 10_000 });
    test('axe: every screen of the mail', async ({ page }) => {
      test.setTimeout(180_000);
      await openDesign(page, new DesignBackend(LONG_BOXES(), true).withFolders(LONG_FOLDERS()));
      const wrong: Record<string, string[]> = {};
      await walk(page, 390, async (name) => {
        const found = await serious(page);
        if (found.length > 0) wrong[name] = found;
      });
      expect(wrong).toEqual({});
    });
    test('axe: a text, a file and a search that are not there', async ({ page }) => {
      test.setTimeout(90_000);
      const fake = new DesignBackend();
      fake.bodyStatus = 503;
      await openDesign(page, fake);
      await row(page, 'Sergi').click();
      await expect(page.locator('[data-action="body-retry"]')).toBeVisible();
      expect(await serious(page)).toEqual([]);
      await page.locator('.attachment-open').last().click();
      await expect(page.locator('[data-preview-error] [data-action="attachment-retry"]')).toBeVisible();
      await expect(page.locator('.file-preview header [data-action="attachment-save"]')).toBeVisible();
      expect(await serious(page)).toEqual([]);
    });
  });
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`a phone says over the list which mailbox needs a sign-in, and in the boxes too, ${colorScheme}`, async ({ browser }) => {
    const context = await browser.newContext({ locale: 'tr-TR', colorScheme, timezoneId: TIME_ZONE, reducedMotion: 'reduce', viewport: { width: 390, height: 844 } });
    const page = ridesOutNetworkChange(await context.newPage());
    const boxes = BOXES();
    boxes[1] = { ...boxes[1] as (typeof boxes)[number], state: 'auth_required', mails: [] };
    await openDesign(page, new DesignBackend(boxes));
    const notice = page.locator('.mail-list .list-notice[data-problem="sign-in"]');
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(notice).toContainText('deniz.aksoy@posta.example');
    await expect(notice.locator('[data-action="mailbox-reconnect"]')).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await page.locator('.list-bar [data-action="boxes"]').click();
    const account = page.locator('[data-section="accounts"] [data-state="auth_required"]');
    await expect(account).toContainText('deniz.aksoy@posta.example');
    await expect(account.locator('.tree-state')).toHaveText('Oturum açılması gerekiyor');
    expect(await serious(page)).toEqual([]);
    expect(await ownReloadsEnded(page)).toEqual([]);
    await context.close();
  });
}

test('axe: Settings on a phone, its list of pages and each page', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/e2e/harness/settings.html?locale=tr');
  await expect(page.locator('.settings-nav')).toBeVisible({ timeout: 20_000 });
  expect(await serious(page)).toEqual([]);
  const pages = await page.locator('[data-settings-page]').evaluateAll((all) => all.map((x) => (x as HTMLElement).dataset['settingsPage'] ?? ''));
  expect(pages).toHaveLength(9);
  for (const name of pages) {
    await page.locator(`[data-settings-page="${name}"]`).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#settings-title')).toBeFocused();
    await expect(page.locator('.settings-content .settings-row, .settings-content textarea').first()).toBeVisible();
    expect(await serious(page), name).toEqual([]);
    await page.locator('[data-action="settings-pages"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator(`[data-settings-page="${name}"]`)).toBeFocused();
  }
});

test('a press beside a sheet closes it and opens nothing', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await openDesign(page, new DesignBackend());
  await page.locator('.inbox-select').nth(1).click();
  await page.locator('.mail-actions-bulk [data-action="more"]').click();
  const sheet = page.locator('.menu');
  const box = await sheet.boundingBox();
  expect(box).toMatchObject({ x: 0, width: 390 });
  expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(844);
  await page.mouse.click(200, 300); // over a row
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('.workspace')).toHaveAttribute('data-stage', 'list');
  await expect(page.locator('[data-count="selected"]')).toContainText('1');
  await expect(page.locator('.mail-actions-bulk [data-action="more"]')).toBeFocused();
});
