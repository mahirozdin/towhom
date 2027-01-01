// SPDX-License-Identifier: AGPL-3.0-only
// Playwright for UX end-to-end tests that must hold on every surface (phase P11 acceptance: three engines + Electron;
// verify:smoke): the optimistic mail actions (P11.06), mail search (P11.07) and the attachment explorer and contacts
// (P11.08), the connection / sync health with the offline scope (P11.09) and the E01 journeys with the capability
// matrix (P12.09), and the UX-01/02/03 inbox, provider-folder/pane-layout and reader scenarios (P11.18) in Chromium,
// Firefox and WebKit (e2e/{actions,search,explorer,health,journeys,inbox,workspace,reader}.spec.ts) and in the Electron
// shell (e2e/{…}-electron.spec.ts), and the filter editor of the user's folders (P25.08, folders.spec.ts). The workspace's visual baselines stay Chromium-only (playwright.config.ts).
// The persisted session (P20.03: reload, one active tab), Back (P22.30) and the size of an open message (P22.31) run in the three engines
// (session.spec.ts, back.spec.ts, reader-fit.spec.ts); the Electron restart is in offline.spec.ts. infra/smoke/run.sh starts the Vite server and passes SMOKE_WEB_URL; nothing here starts servers. Browsers: e2e/browsers.ts.
import { defineConfig } from '@playwright/test';
import { chromePath, webkitExecutable } from './e2e/browsers';

const webkitPath = webkitExecutable();
const BROWSER_SPECS = /(actions|search|explorer|health|journeys|inbox|workspace|folders|reader|reader-fit|session|back)\.spec\.ts$/;
const ELECTRON_SPECS = /(actions|search|explorer|health|journeys|inbox|workspace|folders|reader)-electron\.spec\.ts$/;

export default defineConfig({
  testDir: 'e2e',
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
  },
  projects: [
    { name: 'chromium', testMatch: BROWSER_SPECS, use: { browserName: 'chromium', launchOptions: chromePath ? { executablePath: chromePath } : {} } },
    { name: 'firefox', testMatch: BROWSER_SPECS, use: { browserName: 'firefox' } },
    { name: 'webkit', testMatch: BROWSER_SPECS, use: { browserName: 'webkit', launchOptions: webkitPath ? { executablePath: webkitPath } : {} } },
    { name: 'electron', testMatch: ELECTRON_SPECS },
  ],
});
