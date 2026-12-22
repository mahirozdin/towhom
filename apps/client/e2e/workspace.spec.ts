// SPDX-License-Identifier: AGPL-3.0-only
// P11.02, P11.18 — UX-02 All Inbox, provider folders and pane layouts in the browsers (Chromium, Firefox, WebKit: projects of
// playwright.surfaces.config.ts); the scenarios and their expectations: workspace-support.ts; the Electron shell:
// workspace-electron.spec.ts (the visual baselines: workspace-visual.spec.ts, Chromium).
import { HARNESS, SCENARIOS } from './workspace-support';
import { test } from './network-change';

for (const s of SCENARIOS) {
  test(s.name, async ({ page }) => {
    await s.run(page, (query) => `${HARNESS}${query}`);
  });
}
