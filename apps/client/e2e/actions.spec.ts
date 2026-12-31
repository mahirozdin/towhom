// SPDX-License-Identifier: AGPL-3.0-only
// P11.06 — optimistic actions in the browsers (Chromium, Firefox, WebKit: projects of playwright.surfaces.config.ts);
// the scenarios and their expectations (and the second run of an over-budget action): actions-support.ts; the Electron
// shell: actions-electron.spec.ts.
import { HARNESS, SCENARIOS, details } from './actions-support';
import { withSecondOpinion } from './perf-gate';
import { test } from './network-change';

for (const s of SCENARIOS) {
  test(s.name, details(s), async ({ page }) => {
    // an action over its feedback budget gets one fresh second run of the scenario, up to five on an overloaded machine (s.run reloads the harness)
    if (s.timed) test.setTimeout(120_000);
    await withSecondOpinion(() => s.run(page, (query) => `${HARNESS}${query}`),
      (e) => test.info().annotations.push({ type: 'second-run', description: e.message }));
  });
}
