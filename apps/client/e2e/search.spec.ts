// SPDX-License-Identifier: AGPL-3.0-only
// P11.07 — mail search in the browsers (Chromium, Firefox, WebKit: projects of playwright.surfaces.config.ts); the
// scenarios and their expectations: search-support.ts; the Electron shell: search-electron.spec.ts.
import { test } from '@playwright/test';
import { HARNESS, SCENARIOS } from './search-support';

for (const s of SCENARIOS) {
  test(s.name, async ({ page }) => {
    await s.run(page, (query) => `${HARNESS}${query}`);
  });
}
