// SPDX-License-Identifier: AGPL-3.0-only
// P11.06 — optimistic actions in the browsers (Chromium, Firefox, WebKit: projects of playwright.surfaces.config.ts);
// the scenarios and their expectations: actions-support.ts; the Electron shell: actions-electron.spec.ts.
import { test } from '@playwright/test';
import { HARNESS, SCENARIOS } from './actions-support';

for (const s of SCENARIOS) {
  test(s.name, async ({ page }) => {
    await s.run(page, (query) => `${HARNESS}${query}`);
  });
}
