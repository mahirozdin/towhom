// SPDX-License-Identifier: AGPL-3.0-only
// verify:smoke (P4.05): a real browser opens the start page served by Vite and waits for the backend check.
// SMOKE_EXPECT_BACKEND (default ok) is the state the run expects; infra/smoke/run.sh also runs it with the
// backend stopped and requires the default run to FAIL there, so the smoke cannot pass without a backend.
import { expect } from '@playwright/test';
import { test } from './network-change';

const expected = process.env.SMOKE_EXPECT_BACKEND ?? 'ok';

test('start page reaches the backend', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  const root = page.locator('#app-root');
  await expect(root).toHaveAttribute('data-backend', /^(ok|down)$/, { timeout: 15_000 });
  await expect(root).toHaveAttribute('data-backend', expected);
  expect(errors).toEqual([]);
});
