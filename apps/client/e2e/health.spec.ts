// SPDX-License-Identifier: AGPL-3.0-only
// P11.09 — connection / sync health and offline scope in the browsers (Chromium, Firefox, WebKit: projects of
// playwright.surfaces.config.ts); the scenarios and their expectations: health-support.ts; the Electron shell:
// health-electron.spec.ts.
import { HARNESS, SCENARIOS } from './health-support';
import { test } from './network-change';

for (const s of SCENARIOS) {
  test(s.name, async ({ page }) => {
    await s.run(page, (query) => `${HARNESS}${query}`);
  });
}
