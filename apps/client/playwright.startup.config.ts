// SPDX-License-Identifier: AGPL-3.0-only
// Playwright for the start-up and desktop memory benches (P17.12, E19; docs/benchmarks/startup-memory.md): web cold first
// load to interactive and warm start to the cached inbox in Chromium, Firefox and WebKit (e2e/startup.spec.ts), warm
// start (relaunch) and process-tree memory, idle and with a thread + composer, in the Electron shell
// (e2e/startup-electron.spec.ts), gated against e2e/startup-baseline.json; verify:smoke runs it after the client
// performance benches. One worker: a parallel run would measure the other surfaces' load. Every spec builds its own
// production build (browsers: served by the broadband loopback server of e2e/startup-support.ts; Electron: app://), so
// SMOKE_WEB_URL is not needed here. Browsers: e2e/browsers.ts.
import { defineConfig } from '@playwright/test';
import { chromePath, webkitExecutable } from './e2e/browsers';

const webkitPath = webkitExecutable();
const BROWSER_SPECS = /startup\.spec\.ts$/;
const ELECTRON_SPECS = /startup-electron\.spec\.ts$/;

export default defineConfig({
  testDir: 'e2e',
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 1_200_000,
  reporter: 'line',
  // Own subdirectory of test-results: Playwright clears outputDir when a run starts, and the release gate
  // (perf:release --client-results test-results) needs the perf-*.json and startup-*.json of both bench runs.
  outputDir: process.env.SMOKE_OUTPUT_DIR ?? 'test-results/startup',
  use: { headless: true, trace: 'off' },
  projects: [
    { name: 'chromium', testMatch: BROWSER_SPECS, use: { browserName: 'chromium', launchOptions: chromePath ? { executablePath: chromePath } : {} } },
    { name: 'firefox', testMatch: BROWSER_SPECS, use: { browserName: 'firefox' } },
    { name: 'webkit', testMatch: BROWSER_SPECS, use: { browserName: 'webkit', launchOptions: webkitPath ? { executablePath: webkitPath } : {} } },
    { name: 'electron', testMatch: ELECTRON_SPECS },
  ],
});
