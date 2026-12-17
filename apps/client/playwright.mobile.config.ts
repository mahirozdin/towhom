// SPDX-License-Identifier: AGPL-3.0-only
// Playwright for `npm run verify:smoke -- mobile` (P12.14, ADR-0023): the E01 journeys in the WebView of the debug-only
// Capacitor build on one Android device (e2e/journeys-android.spec.ts). infra/smoke/mobile.sh checks the device first
// and passes SMOKE_ANDROID_SERIAL; the spec builds, installs and removes the app and serves the fake backend itself.
// Optional and never a merge gate (ADR-0018): no other config runs *-android specs.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 120_000,
  reporter: 'line',
  outputDir: process.env.SMOKE_OUTPUT_DIR ?? 'test-results',
  use: { trace: 'off' },
  projects: [{ name: 'android', testMatch: /-android\.spec\.ts$/ }],
});
