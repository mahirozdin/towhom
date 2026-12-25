// SPDX-License-Identifier: AGPL-3.0-only
// P22.02 — the shell in a real browser (docs/development/live-mvp/p22-design.md): the shipped app over the fake backend of
// session-support.ts. jsdom has no layout, so these are proven here:
//   * 640–1023 px: the drawer keeps Tab inside, Escape and its scrim close it, and the focus comes back to its button;
//   * Settings and back: the list stands at the same row, although the browser did not show it meanwhile.
import { expect, type Page } from '@playwright/test';
import { test } from './network-change';
import { SessionBackend } from './session-support';

const T0 = Date.parse('2026-12-08T10:00:00Z');

/** The app signed in, with `extra` more messages than the three of the fake mailbox. */
async function open(page: Page, width: number, extra = 0): Promise<SessionBackend> {
  const fake = new SessionBackend();
  for (let i = 0; i < extra; i++) fake.mail.b.createMessage(T0 + i * 60_000, [fake.mail.inbox]);
  for (const id of fake.mail.b.messages.keys()) fake.mail.bodies.set(id, `Merhaba ${id}`);
  await page.route((url) => url.pathname.startsWith('/api/'), fake.handle);
  await page.setViewportSize({ width, height: 800 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('button', { name: 'Continue in your browser', exact: true }).click();
  await expect(page.locator('.inbox-row').first()).toBeVisible({ timeout: 45_000 });
  return fake;
}

test('the drawer at 800 px keeps the focus, and Escape, the scrim and a box give it back', async ({ page }) => {
  test.setTimeout(90_000);
  await open(page, 800);
  const toggle = page.locator('[data-action="toggle-sidebar"]');
  const drawer = page.locator('.workspace-sidebar');
  const inside = () => page.evaluate(() => document.activeElement?.closest('.workspace-sidebar') !== null);
  const show = async () => {
    await toggle.click();
    await expect(drawer).toBeVisible();
    await expect(page.locator('.tree-item[aria-current="page"]')).toBeFocused();
  };
  await show();
  const stops = await drawer.locator('button, select, input, summary, a[href]').count();
  for (let i = 0; i < stops + 3; i++) {
    await page.keyboard.press('Tab');
    expect(await inside()).toBe(true);
  }
  await page.keyboard.press('Shift+Tab');
  expect(await inside()).toBe(true);
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await show();
  await page.mouse.click(700, 400); // the scrim beside the drawer
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await show();
  await drawer.locator('.tree-item[data-role="archive"]').click();
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

test('Settings and back: the list is at the same row, the same message is open', async ({ page }) => {
  test.setTimeout(90_000);
  await open(page, 1280, 60);
  const list = page.locator('.inbox');
  await expect.poll(() => list.evaluate((el) => el.scrollHeight)).toBeGreaterThan(3000);
  await list.evaluate((el) => { el.scrollTop = 1500; });
  const seen = () => list.evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    return [...el.querySelectorAll<HTMLElement>('.inbox-row')].map((r) => [r.dataset['messageId'], Math.round(r.getBoundingClientRect().top - top)] as const)
      .filter(([, y]) => y >= 0 && y < el.clientHeight);
  });
  await expect.poll(async () => (await seen()).length).toBeGreaterThan(5);
  const third = (await seen())[2]?.[0] ?? '';
  await page.locator(`.inbox-row[data-message-id="${third}"]`).click();
  await expect(page.locator(`.reader-message[data-message-id="${third}"]`)).toBeVisible();
  const before = await seen();
  await page.locator('[data-action="settings"]').click();
  await expect(page.locator('.settings')).toBeVisible();
  await expect(page.locator('.workspace')).toBeHidden();
  await page.locator('[data-action="settings-back"]').click();
  await expect(page.locator('.settings')).toHaveCount(0);
  expect(await seen()).toEqual(before);
  await expect(page.locator(`.reader-message[data-message-id="${third}"]`)).toBeVisible();
  await expect(page.locator('[data-action="settings"]')).toBeFocused();
});
