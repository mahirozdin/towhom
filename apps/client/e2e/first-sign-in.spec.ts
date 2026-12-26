// SPDX-License-Identifier: AGPL-3.0-only
// P22.19 — the first sign-in and Settings say what happened (docs/development/live-mvp/p22-walk.md). Expected, in a real
// browser, because only that has a scroll position, a page policy and widths:
//   * the reason of a refusal, and the field a form is refused for, are on screen;
//   * a screen of onboarding opens at its top;
//   * the reason of a wrong port has the width of its row, and the row stays in line;
//   * the form for a new password stands in line with its dialog; the times of the working hours are whole at every text size;
//   * a server that the page's policy does not name is not blamed for its address.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { test } from './network-change';

const box = async (page: Page, selector: string) => {
  const b = await page.locator(selector).first().boundingBox();
  if (!b) throw new Error(`no box for ${selector}`);
  return b;
};
const good = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join()}`)).toEqual([]);
};

for (const [query, width, height] of [['&locale=tr', 1440, 900], ['&locale=tr&theme=dark', 390, 844], ['&textScale=2', 360, 800]] as const) {
  test.describe(`${query} at ${width} px`, () => {
    test.beforeEach(({ page }) => page.setViewportSize({ width, height }));
    const start = async (page: Page, preset: string) => {
      await page.goto(`/e2e/harness/auth.html?state=onboarding${query}`);
      await expect(page.locator('h1')).toBeFocused({ timeout: 20_000 });
      await page.locator(`[data-preset="${preset}"]`).click();
    };

    test('Other (IMAP): a refused password and a wrong port', async ({ page }) => {
      await start(page, 'other');
      await page.locator('#other-email').fill('bilgi@kiyidernegi.example');
      await page.keyboard.press('Enter');
      await page.locator('#other-smtp-port').fill('25');
      await page.keyboard.press('Enter');
      const reason = page.locator('#other-smtp-port-error');
      await expect(reason).toBeInViewport({ ratio: 1 });
      await expect(page.locator('#other-smtp-port')).toBeFocused();
      const grid = await box(page, '.server-grid:has(#other-smtp-port)');
      expect((await box(page, '#other-smtp-port-error')).width).toBeGreaterThan(grid.width * 0.95);
      expect((await box(page, '#other-smtp-port')).y).toBeCloseTo((await box(page, '#other-smtp-security')).y, 0);
      await good(page);
      await page.locator('#other-smtp-port').fill('465');
      await page.locator('#other-secret').fill('yanlış');
      await page.keyboard.press('Enter');
      await expect(page.locator('#other-confirm')).toBeFocused();
      await page.locator('#other-confirm').check();
      await page.locator('#other-secret').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('.notice[data-tone="danger"]')).toBeInViewport({ ratio: 1 });
      await expect(page.locator('#other-secret')).toBeFocused();
      await good(page);
    });

    test('a provider low in the list opens at its top; an address alone leads to the password', async ({ page }) => {
      await page.goto(`/e2e/harness/auth.html?state=onboarding${query}`);
      await expect(page.locator('h1')).toBeFocused({ timeout: 20_000 });
      await page.locator('.onboarding-screen').evaluate((x) => { x.scrollTop = x.scrollHeight; });
      await page.locator('[data-preset="thundermail"]').click();
      await expect(page.locator('[data-action="onboarding-back"]')).toBeInViewport({ ratio: 1 });
      expect(await page.locator('.onboarding-screen').evaluate((x) => x.scrollTop)).toBe(0);
      await page.locator('#password-email').fill('deniz@thundermail.com');
      await page.keyboard.press('Enter');
      await expect(page.locator('#password-secret')).toBeFocused();
      await expect(page.locator('#password-secret')).toBeInViewport({ ratio: 1 });
    });

    test('a new password in Settings: one line with the dialog, its reason under the field', async ({ page }) => {
      await page.goto(`/e2e/harness/settings.html?page=accounts${query}`);
      if (width < 640) await page.locator('[data-settings-page="accounts"]').click();
      await page.locator('[data-action="mailbox-reconnect"]').first().click();
      const field = page.locator('.dialog .secret-field input');
      await expect(field).toBeFocused();
      const title = await box(page, '.dialog h2');
      for (const part of ['.field label', '.secret-field input', 'button[type="submit"]', 'a.btn']) {
        expect((await box(page, `.dialog .mailbox-reconnect ${part}`)).x, part).toBeCloseTo(title.x, 0);
      }
      const eye = await box(page, '.dialog .secret-field .btn-icon');
      const input = await box(page, '.dialog .secret-field input');
      expect(eye.x + eye.width).toBeLessThanOrEqual(input.x + input.width + 1);
      expect(eye.y).toBeCloseTo(input.y, 0);
      await page.keyboard.press('Enter');
      await expect(page.locator('.dialog .field-error')).toBeInViewport({ ratio: 1 });
      await expect(field).toBeFocused();
      await good(page);
    });
  });
}

for (const width of [1440, 390]) {
  test(`the times of the working hours are whole at every text size at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    for (const scale of [0.9, 1, 1.2, 1.5, 2]) {
      await page.goto(`/e2e/harness/settings.html?page=notifications&textScale=${scale}`);
      if (width < 640) await page.locator('[data-settings-page="notifications"]').click();
      const time = page.locator('#working-hours-start');
      await expect(time).toBeVisible({ timeout: 20_000 });
      const [has, needs] = await time.evaluate((x: HTMLElement) => {
        const now = x.getBoundingClientRect().width;
        x.style.inlineSize = 'max-content';
        const whole = x.getBoundingClientRect().width;
        x.style.inlineSize = '';
        return [now, whole];
      });
      expect(has, `text size ${scale}`).toBeGreaterThanOrEqual(needs as number);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    }
  });
}

test('the shipped page says that a browser needs the other server\'s own address, and asks that server nothing', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (r) => { if (r.url().includes('baska.example')) asked.push(r.url()); });
  await page.goto('/');
  await page.locator('[data-action="server-change"]').click();
  await page.locator('#signin-server-address').fill('https://posta.baska.example');
  await page.keyboard.press('Enter');
  await expect(page.locator('#signin-server-address-error')).toContainText('open its own address');
  await expect(page.locator('#signin-server-address')).toHaveValue('https://posta.baska.example');
  expect(asked).toEqual([]);
});
