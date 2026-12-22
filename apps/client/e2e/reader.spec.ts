// SPDX-License-Identifier: AGPL-3.0-only
// P11.03, P11.18 — UX-03 Reader (thread, real sender and Reply-To, sandboxed body, headers/source) in the browsers (Chromium, Firefox, WebKit: projects of
// playwright.surfaces.config.ts); the scenarios and their expectations: reader-support.ts; the Electron shell:
// reader-electron.spec.ts.
import { HARNESS, SCENARIOS } from './reader-support';
import { test } from './network-change';

for (const s of SCENARIOS) {
  test(s.name, async ({ page }) => {
    await s.run(page, (query) => `${HARNESS}${query}`);
  });
}
