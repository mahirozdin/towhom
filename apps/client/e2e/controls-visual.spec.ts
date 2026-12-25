// SPDX-License-Identifier: AGPL-3.0-only
// P22.01b — the look of every control in every state (e2e/harness/controls.tsx): light, dark, more contrast. Chromium on
// Linux; update deliberately with `playwright test e2e/controls-visual.spec.ts --update-snapshots` and look at the images.
import { expect } from '@playwright/test';
import { test } from './network-change';

for (const [name, query] of [['light', ''], ['dark', '?theme=dark'], ['light-more', '?contrast=more'], ['dark-more', '?theme=dark&contrast=more']] as const) {
  test(`visual: controls ${name}`, async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.goto(`/e2e/harness/controls.html${query}`);
    await expect(page.locator('.skeleton-line')).toHaveCount(3);
    await expect(page).toHaveScreenshot(`controls-${name}.png`, { fullPage: true, animations: 'disabled', caret: 'hide' });
  });
}
