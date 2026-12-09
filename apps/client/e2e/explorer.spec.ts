// SPDX-License-Identifier: AGPL-3.0-only
// P11.08 — attachment explorer and contacts in the browsers (Chromium, Firefox, WebKit: projects of
// playwright.surfaces.config.ts); the scenarios and their expectations: explorer-support.ts; the Electron shell:
// explorer-electron.spec.ts.
import { test } from '@playwright/test';
import { HARNESS, SCENARIOS } from './explorer-support';

for (const s of SCENARIOS) {
  test(s.name, async ({ page }) => {
    await s.run(page, (query) => `${HARNESS}${query}`);
  });
}
