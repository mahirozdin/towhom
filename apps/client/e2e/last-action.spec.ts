// SPDX-License-Identifier: AGPL-3.0-only
// P22.17 in a real browser (docs/development/live-mvp/p22-walk.md): what jsdom, which has no layout, cannot show:
//   * with the sidebar collapsed at 1440 px the Turkish list heading is whole and the account filter shows its icon only,
//     with its name for a screen reader; with the sidebar open the filter says which mailboxes;
//   * the focus frame around the subject, after Escape closed the composer, lies inside the box that would cut it;
//   * Shift with a second checkbox takes the rows between and marks no text; J walks Snoozed with a visible frame.
import { expect, type Page } from '@playwright/test';
import { test } from './network-change';
import { SessionBackend } from './session-support';

const HARNESS = '/e2e/harness/workspace.html';

async function openApp(page: Page, width: number): Promise<void> {
  const fake = new SessionBackend();
  for (const id of fake.mail.b.messages.keys()) fake.mail.bodies.set(id, `Merhaba ${id}`);
  await page.route((url) => url.pathname.startsWith('/api/'), fake.handle);
  await page.setViewportSize({ width, height: 800 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue in your browser', exact: true }).click();
  await expect(page.locator('.inbox-row').first()).toBeVisible({ timeout: 45_000 });
}

test('collapsed sidebar at 1440 px: the heading is whole, the filter is an icon with a name', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${HARNESS}?locale=tr`);
  await expect(page.locator('.inbox-row').first()).toBeVisible({ timeout: 45_000 });
  const text = page.locator('.unified-filter-text');
  await expect(text).toBeVisible();
  await page.locator('[data-action="toggle-sidebar"]').click();
  await expect(page.locator('.workspace')).toHaveAttribute('data-sidebar', 'closed');
  await expect(text).toBeHidden();
  await expect(page.locator('.unified-filter .icon')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Posta kutusu' })).toBeVisible();
  expect(await page.locator('.pane-title').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('the frame around the subject is not cut after Escape', async ({ page }) => {
  test.setTimeout(90_000);
  await openApp(page, 1100);
  await page.locator('[data-action="toggle-sidebar"]').click();
  await page.locator('.inbox-row').first().click();
  await expect(page.locator('#reader-subject')).toBeVisible();
  await page.keyboard.press('c');
  await expect(page.locator('#composer-to')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#reader-subject')).toBeFocused();
  const cut = await page.locator('#reader-subject').evaluate((el) => {
    const style = getComputedStyle(el);
    const out = Number.parseFloat(style.outlineOffset) + Number.parseFloat(style.outlineWidth);
    const [a, b] = [el.getBoundingClientRect(), (el.closest('.reader-scroll') as HTMLElement).getBoundingClientRect()];
    return { frame: style.outlineStyle, sides: [a.top - out >= b.top, a.left - out >= b.left, a.right + out <= b.right] };
  });
  expect(cut).toEqual({ frame: 'solid', sides: [true, true, true] });
});

test('Shift with a second checkbox takes the rows between', async ({ page }) => {
  test.setTimeout(90_000);
  await openApp(page, 1440);
  const boxes = page.locator('.inbox-select');
  await expect(boxes).toHaveCount(3);
  await boxes.nth(0).click();
  await boxes.nth(2).click({ modifiers: ['Shift'] });
  for (const i of [0, 1, 2]) await expect(boxes.nth(i)).toBeChecked();
  expect(await page.evaluate(() => getSelection()?.toString() ?? '')).toBe('');
});

test('J and K in Scheduled show which row is the current one', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${HARNESS}?reminders=1&commands=1`);
  await page.locator('[data-library="scheduled"]').click({ timeout: 45_000 });
  const rows = page.locator('.reminder-item .inbox-row');
  await expect(rows).toHaveCount(2);
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await expect(rows.nth(1)).toBeFocused();
  expect(await rows.nth(1).evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
  await page.keyboard.press('k');
  await expect(rows.nth(0)).toBeFocused();
});
