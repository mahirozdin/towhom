// SPDX-License-Identifier: AGPL-3.0-only
// The live acceptance run (P23.01c; the numbered steps 1–32 come with P23.05 and P23.02). Started by a person with
// infra/compose/live/live.sh walk, on the projects `web` and `desktop` of playwright.live.config.ts; never by verify:smoke.
// Each test is one step and its title starts with the step's number: the reporter shows nothing else.
import { test } from '@playwright/test';
import { openDesktop, openWeb, shot } from './live-support';

test('0 signs in on this surface', async () => {
  test.setTimeout(300_000);
  const surface = test.info().project.name;
  const { page, close } = surface === 'desktop' ? await openDesktop() : await openWeb();
  try {
    await page.locator('.onboarding, .workspace').waitFor({ timeout: 60_000 });
    await shot(page, `0-sign-in-${surface}`);
  } finally {
    await close();
  }
});
