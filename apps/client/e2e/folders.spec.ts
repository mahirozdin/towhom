// SPDX-License-Identifier: AGPL-3.0-only
// P25.08 — the filter editor in Chromium, Firefox and WebKit (projects of playwright.surfaces.config.ts); the scenarios and their
// expectations: folders-support.ts; the Electron shell: folders-electron.spec.ts. Row 20 (a phone, by touch) is here, because the
// shell has no touch screen.
import { expect } from '@playwright/test';
import { SCENARIOS, openEditor } from './folders-support';
import { test } from './network-change';
import { HARNESS, open } from './workspace-support';

for (const s of SCENARIOS) {
  test(s.name, async ({ page }) => {
    test.setTimeout(120_000);
    await s.run(page, (query) => `${HARNESS}${query}`);
  });
}

test.describe('390 px, by touch', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('20: one condition of a card goes, then a whole group; each has a named button of 44 px, and the saved filter follows', async ({ page }) => {
    const errors = await open(page, `${HARNESS}?folders=1`);
    await openEditor(page);
    const tap = async (selector: string) => {
      const at = page.locator(selector).last();
      await at.scrollIntoViewIfNeeded();
      const box = await at.boundingBox();
      expect([selector, (box?.width ?? 0) >= 44, (box?.height ?? 0) >= 44]).toEqual([selector, true, true]);
      await at.tap();
    };
    const typed = async (text: string) => {
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
    };
    await tap('[data-action="add-condition"]');
    await page.locator('[data-menu-item="subject"]').tap();
    await typed('fatura');
    await tap('[data-action="add-card"]');
    await page.locator('[data-menu-item="from"]').tap();
    await typed('zeynep@firma.example');
    await expect(page.locator('.filter-sentence')).toHaveText('From can@example.org or mehmet@example.com.tr and subject contains "fatura"; or else from zeynep@firma.example.');
    await expect(page.locator('[data-field="subject"] [data-action="remove-row"]')).toHaveAccessibleName('Remove the condition Subject');
    await tap('[data-field="subject"] [data-action="remove-row"]');
    await expect(page.locator('.filter-sentence')).toHaveText('From can@example.org, mehmet@example.com.tr or zeynep@firma.example.');
    await tap('.filter-cards > .filter-part:nth-child(2) [data-action="add-condition"]');
    await page.locator('[data-menu-item="subject"]').tap();
    await typed('rapor');
    await expect(page.locator('[data-action="remove-card"]')).toHaveAccessibleName('Remove this group');
    await tap('[data-action="remove-card"]');
    await expect(page.locator('.filter-card')).toHaveCount(1);
    await expect(page.locator('.filter-sentence')).toHaveText('From can@example.org or mehmet@example.com.tr.');
    await tap('[aria-label="Remove mehmet@example.com.tr"]');
    await expect(page.locator('.preview-row [data-action="refuse-sender"]').first()).toHaveCSS('opacity', '1');
    await expect(page.locator('[data-action="folder-save"]')).toHaveText('Save: at least 0 in, at least 1 out'); // no mailbox of the harness ever finished its first sync
    await tap('[data-action="folder-save"]');
    await expect(page.locator('.folder-editor')).toHaveCount(0);
    await openEditor(page);
    await expect(page.locator('.filter-sentence')).toHaveText('From can@example.org.');
    expect(errors).toEqual([]);
  });
});
