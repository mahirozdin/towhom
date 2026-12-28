// SPDX-License-Identifier: AGPL-3.0-only
// Playwright for a live acceptance run against a real mailbox (P23.01c), and for its local part (P23.05), started by infra/compose/live/live.sh walk only.
// Nothing is recorded: a trace, a video or an automatic screenshot would hold somebody's mail. Playwright's own notes on a
// failed test (error-context.md, the text of the page) go into infra/compose/live/.state, which `live.sh down` deletes.
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

const state = process.env.LIVE_STATE_DIR;
if (!state) throw new Error('LIVE_STATE_DIR is missing: start it with infra/compose/live/live.sh walk');

export default defineConfig({
  testDir: 'e2e',
  testMatch: /live\.spec\.ts$/,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 120_000,
  reporter: [['./e2e/live-reporter.ts', { state }]],
  outputDir: join(state, 'playwright'),
  use: { actionTimeout: 60_000, trace: 'off', video: 'off', screenshot: 'off' },
  // the title of a step names its surfaces, `5 [W D] …`, as the checklist does
  // and step 32, which has none, comes after both: `32 [ ] …`
  projects: [{ name: 'web', grep: /\[[^\]]*W/ }, { name: 'desktop', grep: /\[[^\]]*D/ }, { name: 'end', grep: /\[ \]/ }],
});
