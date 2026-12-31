// SPDX-License-Identifier: AGPL-3.0-only
// Playwright for the end-to-end run test (verify:smoke, P4.05). infra/smoke/run.sh starts the backend and the
// Vite server and passes SMOKE_WEB_URL; nothing here starts servers. Chromium: CHROME_PATH, else the browser
// build pinned by @playwright/test (`pnpm --filter client exec playwright install chromium`).
import { defineConfig } from '@playwright/test';

const executablePath = process.env.CHROME_PATH;

export default defineConfig({
  testDir: 'e2e',
  // these run on four surfaces with their own configs: the reader corpus gate (playwright.corpus.config.ts, P11.05)
  // and the optimistic actions, search, attachment explorer, sync health, E01 journeys and the UX-01/02/03 inbox,
  // workspace and reader scenarios (playwright.surfaces.config.ts, P11.06–P11.09, P12.09, P11.18; Android: playwright.mobile.config.ts, P12.14); the workspace's
  // Chromium visual baselines stay here (e2e/workspace-visual.spec.ts); the fresh self-host e2e needs its own stack
  // (playwright.selfhost.config.ts, infra/compose/e2e/run.sh, P16.04); a live run is started by a person (playwright.live.config.ts, P23.01)
  testIgnore: [/html-corpus/, /selfhost\.spec\.ts$/, /live\.spec\.ts$/, /(actions|search|explorer|health|journeys|perf|startup|inbox|workspace|folders|reader|reader-fit|session|back)(-electron|-android)?\.spec\.ts$/],
  forbidOnly: true,
  retries: 0,
  workers: 1,
  // both are for a test that hangs: the lanes of verify:smoke and other projects share the processors (P24 review r2)
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: 'line',
  outputDir: process.env.SMOKE_OUTPUT_DIR ?? 'test-results',
  use: {
    baseURL: process.env.SMOKE_WEB_URL ?? 'http://127.0.0.1:5173',
    headless: true,
    trace: 'off',
    launchOptions: executablePath ? { executablePath } : {},
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
