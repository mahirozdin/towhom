// SPDX-License-Identifier: AGPL-3.0-only
// P22.37 in a real browser (docs/development/live-mvp/p22-walk-2.md), for what jsdom, which has no layout, cannot show:
//   * the page of one's own server is never called the official cloud, however slow the server is;
//   * the time of a snooze and of a follow-up is not broken, the button stands under it;
//   * the Turkish list heading is whole below 1280 px with the sidebar closed, and at the largest text size with it open;
//   * an ordinary address in the head of a message is not broken where list and reader share 640 px;
//   * the steps to a new app password stand under each other; the field of a refused password is on screen;
//   * the page with the boxes has one scroller.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { BOXES, DesignBackend, TIME_ZONE, openDesign, row } from './design-support';
import { API_VERSION } from '../src/generated/api';
import { ownReloadsEnded, ridesOutNetworkChange, test } from './network-change';

const good = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join()}`)).toEqual([]);
};
/** How many lines the text of each element takes. */
const lines = (page: Page, selector: string) => page.locator(selector).filter({ visible: true }).evaluateAll((all) => all.map((x) => {
  const range = document.createRange();
  range.selectNodeContents(x);
  const tops: number[] = [];
  for (const r of range.getClientRects()) if (r.width > 0 && !tops.some((y) => Math.abs(y - r.top) < 6)) tops.push(r.top);
  return tops.length;
}));
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

test.use({ timezoneId: TIME_ZONE, reducedMotion: 'reduce' });

for (const [locale, name, official] of [['en-GB', 'Self-hosted server: Kuzey Atölye', /official/i], ['tr-TR', 'Kuzey Atölye', /resm[iî]/i]] as const) {
  test(`the page of one's own server: its host, then its name, never the cloud (live-1, ${locale})`, async ({ browser }) => {
    const context = await browser.newContext({ locale, viewport: { width: 360, height: 740 } });
    const page = ridesOutNetworkChange(await context.newPage());
    let answer = (): void => undefined;
    const asked = new Promise((done) => { answer = () => done(null); });
    await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
      if (!route.request().url().endsWith('/v1/capabilities')) return route.fulfill({ status: 200, json: { status: 'ok' } });
      await asked;
      return route.fulfill({ status: 200, json: {
        instance: { name: 'Kuzey Atölye', official: false }, api: { current: API_VERSION, supported: [API_VERSION.split('.').slice(0, 2).join('.')] }, features: [], push: { web_push: false, mobile: 'none' },
      } });
    });
    await page.goto('/');
    const server = page.locator('.signin-server');
    await expect(server).toContainText(new URL(page.url()).host, { timeout: 20_000 });
    await expect(page.locator('.signin')).not.toContainText(official);
    await good(page);
    answer();
    await expect(server).toContainText(name);
    await expect(page.locator('#signin-setup-code')).toBeVisible();
    await expect(page.locator('.signin')).not.toContainText(official);
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    await good(page);
    expect(await ownReloadsEnded(page)).toEqual([]);
    await context.close();
  });
}

for (const [width, height, locale] of [[390, 844, 'tr'], [360, 740, 'tr'], [360, 740, 'en'], [1440, 900, 'en'], [1440, 900, 'tr']] as const) {
  test(`Snoozed and Follow-ups at ${width} px: the time is whole, the button under it (recheck-2, ${locale})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto(`/e2e/harness/workspace.html?reminders=1&locale=${locale}`);
    const list = async (name: string) => {
      if (width < 640) await page.locator('.list-bar [data-action="boxes"]').click();
      await page.locator(`[data-library="${name}"]`).click();
      await expect(page.locator('.reminder-item')).toHaveCount(1);
      // the sentence of a follow-up is longer than a phone is wide; its time is whole
      expect((await lines(page, '.reminder-state'))[0], name).toBeLessThanOrEqual(name === 'followups' && width < 640 ? 2 : 1);
      const time = await page.locator('.reminder-state').evaluate((x) => {
        const text = x.firstChild as Text;
        const [run = ''] = /[^ ]*2030[^ ]*/.exec(text.data) ?? [];
        const range = document.createRange();
        range.setStart(text, text.data.indexOf(run));
        range.setEnd(text, text.data.indexOf(run) + run.length);
        return { clock: /\d\d:00|\d:00/.test(run), lines: range.getClientRects().length };
      });
      expect(time, name).toEqual({ clock: true, lines: 1 });
      const [state, button] = await Promise.all(['.reminder-state', '.reminder-item [data-action="cancel-reminder"]'].map((s) => page.locator(s).boundingBox()));
      expect(button?.y).toBeGreaterThanOrEqual((state?.y ?? 0) + (state?.height ?? 0) - 1);
      expect(await sideways(page)).toBeLessThanOrEqual(0);
      await good(page);
    };
    await expect(page.locator('.inbox-row').first()).toBeVisible({ timeout: 45_000 });
    await list('snoozed');
    await list('followups');
  });
}

test.describe('the Turkish list heading (recheck-10)', () => {
  test.use({ locale: 'tr-TR' });
  for (const [width, height, closed, textScale] of [[1100, 800, true, 1], [1024, 768, true, 1], [1279, 800, true, 1], [1440, 900, false, 1.2], [1440, 900, false, 1.5]] as const) {
    test(`is whole at ${width} px, text size ${textScale}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openDesign(page, new DesignBackend(), { v: 1, textScale });
      expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--text-scale'))).toBe(String(textScale));
      if (closed) await page.locator('[data-action="toggle-sidebar"]').click();
      await expect(page.locator('.workspace')).toHaveAttribute('data-sidebar', closed ? 'closed' : 'open');
      await page.evaluate(() => document.fonts.ready);
      // the text itself: scrollWidth is a whole number and hid a cut of less than a pixel (recheck-w3-2)
      expect(await page.locator('.pane-title').evaluate((x) => {
        const text = document.createRange();
        text.selectNodeContents(x);
        return text.getBoundingClientRect().width - x.getBoundingClientRect().width;
      })).toBeLessThanOrEqual(0.05);
      await expect(page.locator('.unified-filter .icon')).toBeVisible();
      await expect(page.getByRole('combobox', { name: 'Posta kutusu' })).toBeVisible();
      expect(await sideways(page)).toBeLessThanOrEqual(0);
    });
  }
});

for (const [locale, width] of [['en-GB', 640], ['tr-TR', 640], ['en-GB', 767]] as const) {
  test(`the head of an older message at ${width} px: each address on one line, the date under them (recheck-11, ${locale})`, async ({ browser }) => {
    const context = await browser.newContext({ locale, timezoneId: TIME_ZONE, reducedMotion: 'reduce', viewport: { width, height: 900 } });
    const page = ridesOutNetworkChange(await context.newPage());
    const boxes = BOXES();
    const selin = boxes[0]?.mails.find((m) => m.subject.startsWith('Sergi'));
    if (!selin) throw new Error('no message');
    selin.ago = 3000; // not today: the date is long
    await openDesign(page, new DesignBackend(boxes));
    await row(page, 'Sergi duvarı ölçüleri').click();
    await expect(page.locator('.reader-date')).toBeVisible();
    await expect(page.locator('.workspace')).toHaveAttribute('data-layout', 'two');
    expect(await lines(page, '.reader-from .reader-address')).toEqual([1]);
    expect(await lines(page, '.reader-to > *')).not.toContain(2);
    const [who, date] = await Promise.all(['.reader-to', '.reader-date'].map((s) => page.locator(s).boundingBox()));
    expect(date?.y).toBeGreaterThanOrEqual((who?.y ?? 0) + (who?.height ?? 0));
    expect(date?.x).toBeCloseTo(who?.x ?? 0, 0);
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    expect(await ownReloadsEnded(page)).toEqual([]);
    await context.close();
  });
}

test.describe('Turkish, on a phone', () => {
  test.use({ locale: 'tr-TR' });

  for (const [width, height] of [[390, 844], [360, 740]] as const) {
    test(`a new Gmail app password at ${width} px: three steps under each other (recheck-13)`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: 'dark' });
      const boxes = BOXES();
      boxes[1] = { ...boxes[1] as (typeof boxes)[number], preset: 'gmail', state: 'auth_required', mails: [] };
      await openDesign(page, new DesignBackend(boxes));
      await page.locator('.list-notice [data-action="mailbox-reconnect"]').first().click();
      const steps = page.locator('.list-notice .steps > li');
      await expect(steps).toHaveCount(3);
      const at = await steps.evaluateAll((all) => all.map((x) => x.getBoundingClientRect()).map((r) => [r.left, r.top, r.bottom]));
      for (const [i, [left, top]] of at.entries()) {
        expect(left).toBeCloseTo(at[0]?.[0] ?? 0, 0);
        if (i > 0) expect(top).toBeGreaterThanOrEqual((at[i - 1]?.[2] ?? 0) - 1);
      }
      // the number of a step stands beside its text
      expect(await steps.first().evaluate((x) => getComputedStyle(x, '::before').content)).toContain('counter');
      expect(await sideways(page)).toBeLessThanOrEqual(0);
      await good(page);
    });
  }

  test('a refused Gmail app password at 360 px: the notice and the field are on screen (recheck-14)', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto('/e2e/harness/auth.html?state=onboarding&locale=tr');
    await expect(page.locator('h1')).toBeFocused({ timeout: 20_000 });
    await page.locator('[data-preset="gmail"]').click();
    await page.locator('#gmail-email').fill('deniz.aksoy@gmail.com');
    await page.keyboard.press('Enter');
    await page.locator('.onboarding-answers button').nth(1).click();
    await page.locator('.onboarding-answers button').nth(0).click();
    await expect(page.locator('[data-screen="createPassword"]')).toBeVisible();
    await page.locator('.page-actions button').first().click();
    await page.locator('#gmail-secret').fill('abcd efgh ijkl mnop');
    await page.keyboard.press('Enter');
    await expect(page.locator('.notice[data-tone="danger"]')).toBeVisible();
    await expect(page.locator('#gmail-secret')).toBeFocused();
    await expect(page.locator('#gmail-secret')).toBeInViewport({ ratio: 0.99 }); // whole, but for a fraction of a pixel
    await expect(page.locator('.notice[data-tone="danger"]')).toBeInViewport({ ratio: 1 });
  });
});

for (const [width, height] of [[390, 844], [360, 500], [800, 500], [1440, 500]] as const) {
  test(`the boxes at ${width}x${height}: the tree scrolls, the page does not (live-12)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/e2e/harness/workspace.html?reminders=1&drafts=1&locale=tr&textScale=1.5');
    await expect(page.locator('.inbox-row').first()).toBeVisible({ timeout: 45_000 });
    if (width < 640) await page.locator('.list-bar [data-action="boxes"]').click();
    else if (width < 1024) await page.locator('[data-action="toggle-sidebar"]').click();
    const tree = page.locator('.sidebar-scroll');
    await expect(tree).toBeVisible();
    expect(await tree.evaluate((x) => x.scrollHeight - x.clientHeight)).toBeGreaterThan(0);
    const page_ = () => page.evaluate(() => {
      const x = document.scrollingElement as Element;
      x.scrollTop = 500;
      return [x.scrollHeight - innerHeight, x.scrollTop];
    });
    expect(await page_()).toEqual([0, 0]);
    // the last entry is reached in the tree
    await tree.evaluate((x) => { x.scrollTop = x.scrollHeight; });
    await expect(page.locator('.sidebar-scroll .tree-item').filter({ visible: true }).last()).toBeInViewport({ ratio: 1 });
  });
}
