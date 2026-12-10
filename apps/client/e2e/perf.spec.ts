// SPDX-License-Identifier: AGPL-3.0-only
// P11.10 — client performance benches in the browsers (Chromium, Firefox, WebKit: projects of playwright.perf.config.ts);
// scenarios, budgets and the regression gate: perf-support.ts; the Electron shell: perf-electron.spec.ts.
import { test } from '@playwright/test';
import { HARNESS, ROWS, runBench } from './perf-support';

test('list, open, search and scroll frame within budget and baseline (100k messages)', async ({ page, browser }, info) => {
  test.setTimeout(1_500_000);
  const surface = info.project.name;
  await runBench(page, surface, `${surface} ${browser.version()}`, `${HARNESS}?rows=${ROWS}`, info);
});
