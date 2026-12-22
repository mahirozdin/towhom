// SPDX-License-Identifier: AGPL-3.0-only
// P11.01, P11.18 — UX-01 Important + Unified Inbox in the browsers (Chromium, Firefox, WebKit: projects of
// playwright.surfaces.config.ts); the scenarios and their expectations: inbox-support.ts; the Electron shell:
// inbox-electron.spec.ts.
import { HARNESS, SCENARIOS } from './inbox-support';
import { test } from './network-change';

for (const s of SCENARIOS) {
  test(s.name, async ({ page }) => {
    await s.run(page, (query) => `${HARNESS}${query}`);
  });
}
