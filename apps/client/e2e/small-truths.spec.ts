// SPDX-License-Identifier: AGPL-3.0-only
// P22.47 — small truths that only a browser shows (docs/development/live-mvp/p22-walk-3.md), in the shipped app:
//   * an answer to forty people leaves the place to write on screen, and the suggestions are not cut (edges-6);
//   * the tooltips at the foot of the composer are whole (edges-8);
//   * the row that records a shortcut is on screen and moves no other row (edges-5);
//   * the longest choice of a setting is whole in its field (edges-12);
//   * a save in Settings leaves the focus where it was (edges-7);
//   * a wrong server address is answered in the language of the app (edges-11);
//   * J draws no frame around the pane, Tab does (live4-4).
import { expect, type Locator, type Page } from '@playwright/test';
import { BOXES, DesignBackend, TIME_ZONE, openDesign, row } from './design-support';
import tr from '../src/i18n/locales/tr.json' with { type: 'json' };
import { test } from './network-change';

test.use({ locale: 'tr-TR', colorScheme: 'light', timezoneId: TIME_ZONE, reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });

const whole = async (at: Locator) => { await expect(at).toBeInViewport({ ratio: 1 }); };
const settings = async (page: Page, name: string) => {
  await page.locator('[data-action="settings"]').click();
  await page.locator(`[data-settings-page="${name}"]`).click();
};
const people = (n: number, of: string) => Array.from({ length: n }, (_, i) => `${of}${i + 1}.gonullu@kiyidernegi.example`);

for (const [width, height, textScale] of [[1440, 900, 1], [1280, 720, 1], [390, 844, 1], [1440, 900, 2]] as const) {
  test(`Reply all to forty people at ${width}x${height}, text size ${textScale}: the place to write is on screen (edges-6)`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    const boxes = BOXES();
    Object.assign(boxes[0]?.mails[0] ?? {}, { to: people(25, 'kime'), cc: people(15, 'bilgi') });
    await openDesign(page, new DesignBackend(boxes), { v: 1, textScale });
    await row(page, 'Sergi duvarı ölçüleri').click();
    await page.locator('.reply-actions [data-action="reply-all"]').click();
    await expect(page.locator('.composer .chip')).toHaveCount(41);
    const seen = () => page.evaluate(() => {
      const r = (s: string) => (document.querySelector(s) as HTMLElement).getBoundingClientRect();
      return Math.min(r('.composer-scroll').bottom, r('#composer-body').bottom) - Math.max(r('.composer-scroll').top, r('#composer-body').top);
    });
    await expect.poll(seen).toBeGreaterThanOrEqual(48);
    // the recipients are there too: the field shows its first ones and scrolls by itself
    const to = page.locator('.chips').first();
    expect(await to.evaluate((x) => x.scrollHeight > x.clientHeight && x.scrollTop === 0)).toBe(true);
    await whole(page.locator('.composer .chip').first());
    // the field cuts what is outside of it: the frame of a focused chip is inside the chip
    await page.locator('.composer .chip-name').first().focus();
    expect(await page.locator('.composer .chip').first().evaluate((x) => {
      const style = getComputedStyle(x);
      return Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
    })).toBe(0);
    await page.screenshot({ path: info.outputPath('reply-all.png') });
    // the suggestions hang under the row, outside the part that scrolls
    await page.locator('#composer-to').fill('marcus');
    await expect(page.locator('.recipient-suggestions:not([hidden]) > li').first()).toBeVisible();
    await whole(page.locator('.recipient-suggestions:not([hidden]) > li').first());
  });
}

test('the tooltips at the foot of the composer are whole (edges-8)', async ({ page }) => {
  await openDesign(page, new DesignBackend());
  await page.locator('[data-action="compose"]').first().click();
  for (const name of ['[data-rich="bold"]', '[data-rich="italic"]', '[data-rich="bullets"]', '[data-action="format-more"]', '[data-action="attach"]', '[data-action="composer-delete"]']) {
    const button = page.locator(`.composer ${name}`);
    await page.mouse.move(700, 200);
    await button.hover();
    const tip = page.locator('.composer .tooltip');
    await expect(tip, name).toBeVisible();
    await whole(tip);
    // nothing lies over it, and no box cuts it
    expect(await tip.evaluate((x) => {
      const r = x.getBoundingClientRect();
      const middle = (r.top + r.bottom) / 2; // its corners are round
      return [[r.left + 2, middle], [r.right - 2, middle], [(r.left + r.right) / 2, r.top + 2]].every(([a = 0, b = 0]) => x.contains(document.elementFromPoint(a, b)));
    }), name).toBe(true);
  }
});

for (const textScale of [1, 1.5]) {
  test(`recording a shortcut moves no other row, and the prompt is on screen, text size ${textScale} (edges-5)`, async ({ page }, info) => {
    await openDesign(page, new DesignBackend(), { v: 1, textScale });
    await settings(page, 'reading');
    await page.locator('[data-action="shortcuts"]').click();
    const rows = page.locator('.shortcut-settings [data-shortcut]');
    const heights = () => rows.evaluateAll((all) => all.map((x) => Math.round(x.getBoundingClientRect().height)));
    await page.evaluate(() => document.fonts.ready);
    const before = await heights();
    for (const at of [0, before.length - 1]) {
      const chosen = rows.nth(at);
      await chosen.locator('[data-action="record"]').scrollIntoViewIfNeeded();
      await chosen.locator('[data-action="record"]').click();
      await whole(chosen.locator('[role="status"]'));
      const now = await heights();
      expect(now.filter((h, i) => i !== at && Math.abs(h - (before[i] ?? 0)) > 1)).toEqual([]);
      if (textScale === 1) expect((now[at] ?? 0) - (before[at] ?? 0)).toBeLessThanOrEqual(24); // one line
      if (at > 0) await page.screenshot({ path: info.outputPath('recording.png') });
      await page.keyboard.press('Escape');
    }
    expect(await page.locator('.shortcut-settings').evaluate((x) => x.scrollWidth - x.clientWidth)).toBeLessThanOrEqual(0);
  });
}

for (const [width, textScale] of [[1440, 1], [1440, 1.5], [390, 1]] as const) {
  test(`the longest choice is whole in its field at ${width} px, text size ${textScale} (edges-12)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openDesign(page, new DesignBackend(), { v: 1, textScale });
    if (width < 640) await page.locator('.list-bar [data-action="boxes"]').click();
    await settings(page, 'reading');
    const choice = page.locator('.settings-row-control > select.input').first();
    await choice.selectOption({ index: 1 });
    await expect(choice.locator('option:checked')).toHaveText('3 saniye sonra okundu olarak işaretle');
    expect(await choice.evaluate((x) => {
      const style = getComputedStyle(x);
      const pen = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D;
      pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const text = pen.measureText((x as HTMLSelectElement).selectedOptions[0]?.text ?? '').width;
      return x.clientWidth - Number.parseFloat(style.paddingInlineStart) - Number.parseFloat(style.paddingInlineEnd) - text;
    })).toBeGreaterThanOrEqual(-1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });
}

test('keyboard only: saving the signature and the app lock keep the focus (edges-7)', async ({ page }) => {
  await openDesign(page, new DesignBackend());
  await settings(page, 'signature');
  await page.locator('#settings-signature').fill('Deniz');
  const save = page.locator('[data-action="save-signature"]');
  await save.focus();
  await page.keyboard.press('Enter');
  await expect(save).toHaveAttribute('aria-disabled', 'true');
  await expect(save).toBeFocused();
  await page.locator('[data-settings-page="devices"]').click();
  const lock = page.locator('[data-security="app-lock"]');
  await lock.locator('.settings-row-control > button').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.type('2468');
  await page.keyboard.press('Tab');
  await page.keyboard.type('2468');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(lock).toHaveAttribute('data-lock', 'on');
  await expect(lock.locator('.settings-row-control > button').first()).toBeFocused();
});

test('a wrong server address is answered in the language of the app (edges-11)', async ({ page }) => {
  await openDesign(page, new DesignBackend());
  await settings(page, 'server');
  await page.locator('#settings-server-address').fill('bozuk adres');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-current-server] ~ [role="status"] [role="alert"]')).toHaveText(tr['signin.error.invalid']);
});

test('J draws no frame around the pane, Tab does (live4-4)', async ({ page }) => {
  await openDesign(page, new DesignBackend());
  await page.locator('.pane-title').focus();
  await page.keyboard.press('j');
  const pane = page.locator('.reader-scroll');
  await expect(pane).toBeFocused();
  const frame = () => pane.evaluate((x) => getComputedStyle(x).outlineStyle);
  expect(await frame()).toBe('none');
  await page.keyboard.press('Shift+Tab');
  await expect(pane).not.toBeFocused();
  await page.keyboard.press('Tab');
  await expect(pane).toBeFocused();
  expect(await frame()).not.toBe('none');
});
