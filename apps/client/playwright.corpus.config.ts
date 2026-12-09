// SPDX-License-Identifier: AGPL-3.0-only
// Playwright for the reader corpus gate (P11.05, verify:smoke): the golden corpus and escape probes of
// tests/html-corpus/ in Chromium, Firefox and WebKit (e2e/html-corpus.spec.ts) and in the Electron shell
// (e2e/html-corpus-electron.spec.ts). infra/smoke/run.sh starts the Vite server and passes SMOKE_WEB_URL; nothing here
// starts servers. Golden screenshots: tests/html-corpus/snapshots/<case>-<surface>-<platform>.png (refresh after a
// reviewed rendering change with `--update-snapshots`). Browsers: the builds pinned by @playwright/test
// (`playwright install chromium firefox webkit`; Chromium may be CHROME_PATH). WebKit runs through
// infra/scripts/webkit_host.sh, which supplies the host libraries it lacks without root.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
const chromePath = process.env.CHROME_PATH;

function webkitExecutable(): string | undefined {
  if (process.env.TOWHOM_WEBKIT_EXECUTABLE) return process.env.TOWHOM_WEBKIT_EXECUTABLE;
  if (process.platform !== 'linux') return undefined;
  try {
    return execFileSync('bash', [join(here, '..', '..', 'infra', 'scripts', 'webkit_host.sh')], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined; // Playwright then reports the missing host dependencies itself
  }
}
const webkitPath = webkitExecutable();

export default defineConfig({
  testDir: 'e2e',
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 60_000,
  reporter: 'line',
  outputDir: process.env.SMOKE_OUTPUT_DIR ?? 'test-results',
  snapshotPathTemplate: '{testDir}/../../../tests/html-corpus/snapshots/{arg}-{projectName}-{platform}{ext}',
  expect: { toHaveScreenshot: { maxDiffPixels: 0 } },
  use: {
    baseURL: process.env.SMOKE_WEB_URL ?? 'http://127.0.0.1:5173',
    headless: true,
    trace: 'off',
    viewport: { width: 800, height: 1000 },
    deviceScaleFactor: 1,
    colorScheme: 'light',
  },
  projects: [
    { name: 'chromium', testMatch: /html-corpus\.spec\.ts$/, use: { browserName: 'chromium', launchOptions: chromePath ? { executablePath: chromePath } : {} } },
    { name: 'firefox', testMatch: /html-corpus\.spec\.ts$/, use: { browserName: 'firefox' } },
    { name: 'webkit', testMatch: /html-corpus\.spec\.ts$/, use: { browserName: 'webkit', launchOptions: webkitPath ? { executablePath: webkitPath } : {} } },
    { name: 'electron', testMatch: /html-corpus-electron\.spec\.ts$/ },
  ],
});
