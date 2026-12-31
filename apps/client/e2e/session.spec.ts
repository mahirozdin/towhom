// SPDX-License-Identifier: AGPL-3.0-only
// P20.03 — the session outlives the page, in Chromium, Firefox and WebKit (projects of playwright.surfaces.config.ts;
// Electron: offline.spec.ts). The shipped app over the real sign-in (session-support.ts), with the browser's own
// IndexedDB, OPFS, Web Locks and BroadcastChannel. Expected (ADR-0029): after a reload the mail is there without a
// sign-in, also with no connection; a second tab offers "Use here", and taking over moves the store and the text being
// written to it, back and forth, without ending the session.
import { expect } from '@playwright/test';
import { ownReloadsEnded, ridesOutNetworkChange } from './network-change';
import { test } from './own-profile';
import { SessionBackend, asksAboutDraft, expectMail, signIn } from './session-support';

test('session: sign in, reload, reload offline: the mail is there', async ({ page }) => {
  test.setTimeout(90_000);
  const fake = new SessionBackend();
  await page.route((url) => url.pathname.startsWith('/api/'), fake.handle);
  await page.goto('/');
  await signIn(page, fake);
  await page.reload();
  await expectMail(page);
  await expect.poll(() => fake.refreshes.map((r) => r.token)).toEqual(['twr_1']);
  fake.online = false;
  await page.reload();
  await expectMail(page);
  expect(fake.ended).toBeNull();
});

test('session: a second tab takes the mail and the unsaved text over, and gives them back', async ({ page, context }) => {
  test.setTimeout(120_000);
  const fake = new SessionBackend();
  fake.keepsDrafts = false;
  await context.route((url) => url.pathname.startsWith('/api/'), fake.handle);
  await page.goto('/');
  await signIn(page, fake);
  const second = ridesOutNetworkChange(await context.newPage());
  await second.goto('/');
  await expect(second.getByRole('heading', { name: 'ToWhom is open in another tab' })).toBeVisible();
  await page.getByRole('button', { name: 'New message', exact: true }).click();
  await page.locator('#composer-subject').fill('Yarım kalan');
  await page.locator('#composer-body').fill('Yarın görüşelim: çğıöşü');
  await second.getByRole('button', { name: 'Use here', exact: true }).click();
  await expectMail(second);
  await expect(page.getByRole('heading', { name: 'ToWhom is open in another tab' })).toBeVisible();
  // The text came along: signing out here would lose exactly this draft.
  await asksAboutDraft(second);
  // Back to the first tab.
  await page.getByRole('button', { name: 'Use here', exact: true }).click();
  await expectMail(page);
  expect(await ownReloadsEnded(second)).toEqual([]);
  await second.close();
  await page.reload();
  await expectMail(page);
  expect(fake.ended).toBeNull();
});
