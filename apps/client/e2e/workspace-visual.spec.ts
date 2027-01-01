// SPDX-License-Identifier: AGPL-3.0-only
// P11.02, P11.18 — UX-02 visual regression of the mail workspace: light, dark, compact density, right-to-left
// (mirrored), two and one pane. The baselines are Chromium on Linux (playwright.config.ts); the behaviour runs on four
// surfaces (workspace.spec.ts, workspace-electron.spec.ts, workspace-support.ts).
// The clock of the page stands at NOW: a row of another year shows its year, and the mail of the harness is of December 2026 (P26.22).
import { expect } from '@playwright/test';
import { NOW, TIME_ZONE } from './design-support';
import { HARNESS, open } from './workspace-support';
import { test } from './network-change';

// Visual regression baselines (Chromium on Linux, e2e/workspace-visual.spec.ts-snapshots/). Update deliberately with
// `playwright test e2e/workspace-visual.spec.ts --update-snapshots` and review the images.
test.use({ timezoneId: TIME_ZONE });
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
    await page.clock.setFixedTime(NOW);
    await open(page, `${HARNESS}${query}`);
    await expect(page.locator('.workspace')).toHaveAttribute('data-layout', name.split('-')[0] ?? '');
    if (name.startsWith('three')) await expect(page.locator('[data-section="accounts"] [data-account]')).toHaveCount(2);
    await expect(page.locator('.tree-item[data-view="important"] [data-count], .pane-kind').first()).toBeVisible();
    await expect(page).toHaveScreenshot(`${name}.png`, { animations: 'disabled', caret: 'hide' });
  });
}
