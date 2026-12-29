// SPDX-License-Identifier: AGPL-3.0-only
// P11.02, P11.18 — UX-02 visual regression of the mail workspace: light, dark, compact density, right-to-left
// (mirrored), two and one pane. The baselines are Chromium on Linux (playwright.config.ts); the behaviour runs on four
// surfaces (workspace.spec.ts, workspace-electron.spec.ts, workspace-support.ts).
import { expect } from '@playwright/test';
import { HARNESS, open } from './workspace-support';
import { test } from './network-change';

// Visual regression baselines (Chromium on Linux, e2e/workspace-visual.spec.ts-snapshots/). Update deliberately with
// `playwright test e2e/workspace-visual.spec.ts --update-snapshots` and review the images.
const VISUAL: [string, number, number, string][] = [
  ['three-light-comfortable', 1280, 800, ''],
  ['three-dark-comfortable', 1280, 800, '?theme=dark'],
  ['three-light-compact', 1280, 800, '?density=compact'],
  ['three-light-rtl', 1280, 800, '?dir=rtl'],
  ['two-dark-compact', 800, 700, '?theme=dark&density=compact'],
  ['one-light-comfortable', 390, 780, ''],
];

for (const [name, width, height, query] of VISUAL) {
  test(`visual: ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, `${HARNESS}${query}`);
    await expect(page.locator('.workspace')).toHaveAttribute('data-layout', name.split('-')[0] ?? '');
    if (name.startsWith('three')) await expect(page.locator('[data-section="accounts"] [data-account]')).toHaveCount(2);
    await expect(page.locator('.tree-item[data-view="important"] [data-count], .pane-kind').first()).toBeVisible();
    await expect(page).toHaveScreenshot(`${name}.png`, { animations: 'disabled', caret: 'hide' });
  });
}
