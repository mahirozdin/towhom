// SPDX-License-Identifier: AGPL-3.0-only
// Playwright for the fresh self-host e2e (P16.04): the official web client in Chromium and the Electron shell against
// a freshly started production compose. infra/compose/e2e/run.sh starts the stack and passes SELFHOST_*; nothing here
// starts servers. Chromium: CHROME_PATH, else the build pinned by @playwright/test (e2e/browsers.ts).
import { defineConfig } from '@playwright/test';
import { chromePath } from './e2e/browsers';

export default defineConfig({
  testDir: 'e2e',
  testMatch: /selfhost\.spec\.ts$/,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  // both are for a test that hangs: the lanes of verify:smoke and other projects share the processors (P24 review r2)
  timeout: 480_000,
  expect: { timeout: 15_000 },
  reporter: 'line',
  outputDir: process.env.SELFHOST_OUTPUT_DIR ?? 'test-results',
  use: {
    headless: true,
    trace: 'off',
    browserName: 'chromium',
    launchOptions: chromePath ? { executablePath: chromePath } : {},
  },
});
