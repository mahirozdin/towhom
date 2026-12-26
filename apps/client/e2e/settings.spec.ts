// SPDX-License-Identifier: AGPL-3.0-only
// P22.07 — Settings in a real browser (docs/development/live-mvp/p22-design.md). Expected:
//   * axe (WCAG 2.0 to 2.2, A and AA) finds nothing serious on the nine pages, one account and every dialog, EN and TR, light
//     and dark; all of it is reached with the keyboard;
//   * no page scrolls sideways or lets a control out of its column at 1440, 1024 and 800 px, also at text size 2 and right to left;
//   * a theme chosen in the shipped app is there before the first paint of the next load.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { palettes } from '../src/design/tokens';
import { test } from './network-change';
import { SessionBackend, signIn } from './session-support';

const PAGES = ['accounts', 'appearance', 'reading', 'signature', 'notifications', 'privacy', 'devices', 'agents', 'server'];

async function serious(page: Page): Promise<string[]> {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  return r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

/** What sticks out of the page or of the column. */
const outside = (page: Page) => page.evaluate(() => {
  const content = document.querySelector('.settings-content') as HTMLElement;
  const edge = content.getBoundingClientRect();
  const out = document.documentElement.scrollWidth > innerWidth ? ['the page'] : [];
  if (content.scrollWidth > content.clientWidth) out.push('the content');
  for (const x of document.querySelectorAll<HTMLElement>('.settings :is(button, input, select, textarea, p, h1, h2, h3, .badge)')) {
    const r = x.getBoundingClientRect();
    if (r.width === 0 || x.closest('.visually-hidden, .deliveries, .switch')) continue;
    const within = x.closest('.settings-nav')?.getBoundingClientRect() ?? x.closest('.dialog')?.getBoundingClientRect() ?? edge;
    if (r.left < within.left - 1 || r.right > within.right + 1) out.push(`${x.tagName} ${x.className} ${x.textContent?.slice(0, 40)}`);
  }
  return out;
});

const press = async (page: Page, selector: string) => {
  await page.locator(selector).first().focus();
  await page.keyboard.press('Enter');
};

async function open(page: Page, query: string): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/e2e/harness/settings.html?${query}`);
  await expect(page.locator('.settings-mailboxes li')).toHaveCount(3, { timeout: 20_000 });
  return errors;
}

for (const locale of ['en', 'tr']) {
  for (const theme of ['light', 'dark']) {
    test(`axe: nine pages, one account, every dialog (${locale}, ${theme})`, async ({ page }) => {
      test.setTimeout(150_000);
      const errors = await open(page, `locale=${locale}&theme=${theme}`);
      const good = async (what: string) => expect(await serious(page), what).toEqual([]);
      /** Opens a dialog, checks it and closes it; the focus is back on what opened it. */
      const dialog = async (opener: string) => {
        await press(page, opener);
        await expect(page.locator('.dialog')).toBeVisible();
        await good(opener);
        await page.keyboard.press('Escape');
        await expect(page.locator('.dialog')).toHaveCount(0);
        await expect(page.locator(opener).first()).toBeFocused();
      };
      for (const name of PAGES) {
        await press(page, `[data-settings-page="${name}"]`);
        await expect(page.locator('#settings-title')).toBeFocused();
        await expect(page.locator('.settings-content .settings-row, .settings-content textarea').first()).toBeVisible();
        await good(name);
      }
      await press(page, '[data-settings-page="accounts"]');
      await dialog('[data-action="mailbox-reconnect"]');
      await press(page, '[data-account-id="a-2"] [data-action="account-manage"]');
      await expect(page.locator('[data-sender-status="unverified"]')).toBeVisible();
      await good('one account');
      // the shorter offline window asks in the page itself, not in a .dialog
      await page.locator('select[name="offline-scope"]').focus();
      await page.keyboard.press('Home');
      const narrowing = page.getByRole('alertdialog');
      await expect(narrowing).toContainText('812');
      await expect(narrowing).toHaveAccessibleName(/\S/); // axe asks for the name only outside the WCAG tags
      await good('a shorter offline window');
      await press(page, '[data-action="scope-cancel"]');
      await expect(narrowing).toHaveCount(0);
      await expect(page.locator('select[name="offline-scope"]')).toHaveValue('90');
      await dialog('[data-action="mailbox-disconnect"]');
      await press(page, '[data-settings-page="reading"]');
      await dialog('[data-action="shortcuts"]');
      await press(page, '[data-settings-page="privacy"]');
      await dialog('[data-action="data-delete"]');
      await press(page, '[data-settings-page="agents"]');
      await press(page, '[data-approval-id="ap-1"] button');
      await expect(page.locator('[data-approvals="preview"]')).toBeVisible();
      await press(page, '[data-action="webhook-log"]');
      await expect(page.locator('[data-delivery-id]')).toBeVisible();
      await good('a request and a delivery log');
      for (const opener of ['grant-revoke', 'webhook-rotate', 'webhook-delete', 'webhook-new', 'grant-new']) await dialog(`[data-action="${opener}"]`);
      await press(page, '[data-action="grant-new"]');
      await page.locator('#developer-grant-name').fill('Takvim ajanı');
      await page.locator('[data-scope="mail:search"] input').check();
      await page.locator('input[name="grant-account"][value="a-2"]').check();
      await press(page, '[data-action="grant-create"]');
      await expect(page.locator('[data-developer="token"] input')).toHaveValue('tw_agent_example_only');
      await good('a token shown once');
      await press(page, '[data-action="token-done"]');
      await expect(page.locator('[data-action="grant-new"]')).toBeFocused();
      expect(errors).toEqual([]);
    });
  }
}

for (const [what, query] of [['EN', 'locale=en'], ['TR', 'locale=tr'], ['TR, text size 2', 'locale=tr&textScale=2'], ['EN, right to left', 'locale=en&dir=rtl']] as const) {
  test(`nothing sticks out at 1440, 1024 and 800 px (${what})`, async ({ page }) => {
    test.setTimeout(90_000);
    const errors = await open(page, query);
    for (const width of [1440, 1024, 800]) {
      await page.setViewportSize({ width, height: 900 });
      for (const name of PAGES) {
        await page.locator(`[data-settings-page="${name}"]`).click();
        await expect(page.locator('.settings-content .settings-row, .settings-content textarea').first()).toBeVisible();
        expect(await outside(page), `${name} at ${width}`).toEqual([]);
      }
      await page.locator('[data-settings-page="accounts"]').click();
      await page.locator('[data-account-id="a-3"] [data-action="account-manage"]').click();
      await expect(page.locator('[data-sender-status="unverified"]')).toBeVisible();
      expect(await outside(page), `one account at ${width}`).toEqual([]);
      await page.locator('[data-settings-page="agents"]').click();
      await page.locator('[data-action="grant-new"]').click();
      expect(await outside(page), `the token dialog at ${width}`).toEqual([]);
      await page.keyboard.press('Escape');
    }
    expect(errors).toEqual([]);
  });
}

test('a theme chosen in Settings is on the page before the app runs at the next load', async ({ page, context }) => {
  test.setTimeout(90_000);
  await page.emulateMedia({ colorScheme: 'light' });
  const fake = new SessionBackend();
  await context.route((url) => url.pathname.startsWith('/api/'), fake.handle);
  await page.goto('/');
  await signIn(page, fake);
  const ground = () => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
  const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
  expect(await ground()).toBe(rgb(palettes.light.standard.app));
  await press(page, '[data-action="settings"]');
  await press(page, '[data-settings-page="appearance"]');
  await page.locator('input[name="theme"][value="dark"]').focus();
  await page.keyboard.press('Space');
  expect(await ground()).toBe(rgb(palettes.dark.standard.app));
  // hold the app back: only the page itself has run
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => { release = r; });
  await context.route(/\/src\/main\.tsx/, async (route) => {
    await held;
    await route.fallback();
  });
  await page.reload({ waitUntil: 'commit' });
  await expect(page.locator('#root')).toBeAttached();
  await expect(page.locator('#app-root')).toHaveCount(0);
  expect(await ground()).toBe(rgb(palettes.dark.standard.app));
  release();
  await expect(page.locator('#app-root')).toBeVisible();
  expect(await ground()).toBe(rgb(palettes.dark.standard.app));
});
