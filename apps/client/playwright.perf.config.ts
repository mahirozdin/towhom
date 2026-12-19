// SPDX-License-Identifier: AGPL-3.0-only
// Playwright for the client performance benches (P11.10, E19; docs/benchmarks/client-perf.md): 100k-message list, open,
// search and scroll-frame budgets with the regression gate of e2e/perf-baseline.json, in Chromium, Firefox and WebKit
// (e2e/perf.spec.ts) and in the Electron shell (e2e/perf-electron.spec.ts); verify:smoke runs it after the UX e2e.
// One worker: a parallel run would measure the other surfaces' load. Every surface runs a Vite production build of the
// harness that its spec builds itself (browsers: vite preview on a free port; Electron: app://), so SMOKE_WEB_URL is
// not needed here. Browsers: e2e/browsers.ts.
import { defineConfig } from '@playwright/test';
import { chromePath, webkitExecutable } from './e2e/browsers';

const webkitPath = webkitExecutable();
const BROWSER_SPECS = /perf\.spec\.ts$/;
const ELECTRON_SPECS = /perf-electron\.spec\.ts$/;

export default defineConfig({
  testDir: 'e2e',
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 1_500_000,
  reporter: 'line',
  // Own subdirectory of test-results: Playwright clears outputDir when a run starts, and the release gate
  // (perf:release --client-results test-results) needs the perf-*.json and startup-*.json of both bench runs.
  outputDir: process.env.SMOKE_OUTPUT_DIR ?? 'test-results/perf',
  use: {
    baseURL: process.env.SMOKE_WEB_URL ?? 'http://127.0.0.1:5173',
    headless: true,
    trace: 'off',
  },
  projects: [
    { name: 'chromium', testMatch: BROWSER_SPECS, use: { browserName: 'chromium', launchOptions: chromePath ? { executablePath: chromePath } : {} } },
    { name: 'firefox', testMatch: BROWSER_SPECS, use: { browserName: 'firefox' } },
    { name: 'webkit', testMatch: BROWSER_SPECS, use: { browserName: 'webkit', launchOptions: webkitPath ? { executablePath: webkitPath } : {} } },
    { name: 'electron', testMatch: ELECTRON_SPECS },
  ],
});
