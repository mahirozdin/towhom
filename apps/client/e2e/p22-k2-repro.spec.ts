// SPDX-License-Identifier: AGPL-3.0-only
// P22-K2 — what verify:smoke met by chance at the end of P22, forced here each time:
//   * the scheduled sends are a list of their own (P22.03): back from the Inbox it is opened again (selfhost.spec.ts);
//   * a network change of the host that takes a module from the page load after the sign-in (network-change.ts);
//   * a server that answers late: a picture waits for what it changes on the screen (design-support.ts `settled`);
//   * a busy machine: the store opens late after the sign-in (journeys-support.ts), and the count of the sign-out question
//     comes after its time limit (session-support.ts `asksAboutDraft`).
import { expect } from '@playwright/test';
import { BOXES, DesignBackend, openDesign, row, settled, TIME_ZONE } from './design-support';
import { ProductBackend, signInAndConnect } from './journeys-support';
import { test } from './network-change';
import { SessionBackend, asksAboutDraft, signIn } from './session-support';

test.use({ locale: 'tr-TR', timezoneId: TIME_ZONE, reducedMotion: 'reduce' });

test('a scheduled send is in its own list, also after a look at the Inbox', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  test.setTimeout(90_000);
  const fake = new DesignBackend(BOXES());
  const handle = fake.handle;
  const send = { operation_id: 'op-1', account_id: 'acc-1', draft_id: 'draft-1', send_at: '2027-01-04T06:00:00Z', send_state: 'scheduled', can_cancel: true };
  Object.assign(fake, { handle: (route: Parameters<typeof handle>[0]) => (route.request().url().endsWith('/v1/sends/scheduled') ? route.fulfill({ json: { sends: [send] } }) : handle(route)) });
  await openDesign(page, fake);
  const scheduled = page.locator('.reminder-item[data-operation-id][data-status="scheduled"]');
  await page.locator('[data-library="scheduled"]').click();
  await expect(scheduled).toHaveAttribute('data-operation-id', 'op-1', { timeout: 25_000 });
  await page.getByRole('button', { name: /^Gelen Kutusu Sağlayıcı klasörü/ }).first().click();
  await expect(page.locator('.inbox-row').first()).toBeVisible();
  await expect(scheduled).toHaveCount(0);
  await page.locator('[data-library="scheduled"]').click();
  await expect(scheduled).toHaveAttribute('data-operation-id', 'op-1');
});

test('a module lost to a network change in the page load after the sign-in is loaded again', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const fake = new DesignBackend(BOXES());
  let lost = 0;
  // Playwright cannot abort with ERR_NETWORK_CHANGED: the request is told to have failed with it
  page.on('request', (r) => {
    if (/\/src\/app\/App\.tsx/.test(r.url())) r.failure = () => ({ errorText: 'net::ERR_NETWORK_CHANGED' });
  });
  await page.route(/\/src\/app\/App\.tsx/, async (route) => {
    if (fake.session.authorize === null || lost > 0) return route.continue();
    lost += 1;
    return route.abort('failed');
  });
  await openDesign(page, fake);
  expect(lost).toBe(1);
});

test('a picture waits for a server that is late to mark the open message as read', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = new DesignBackend(BOXES());
  await openDesign(page, fake);
  await page.route((url) => url.pathname.endsWith('/v1/actions'), async (route) => {
    await new Promise((resolve) => { setTimeout(resolve, 3_000); });
    await route.fallback();
  });
  await row(page, 'Sergi').click();
  await settled(page, fake);
  await expect(page.locator('[data-view="all"] .tree-count')).toHaveText('4', { timeout: 1 });
  await expect(page.locator('[data-sync-foot]')).toHaveAttribute('data-level', 'ok', { timeout: 1 });
});

test.describe('in English', () => {
  test.use({ locale: 'en-GB' });

  test('the first screen after the sign-in may come late', async ({ page }) => {
    test.setTimeout(90_000);
    const fake = new ProductBackend();
    await page.route((url) => url.pathname.startsWith('/api/'), fake.handle);
    await page.route(/\/src\/app\/mailRuntimes\.ts/, async (route) => {
      if (fake.authorize !== null) await new Promise((resolve) => { setTimeout(resolve, 8_000); });
      await route.continue();
    });
    await signInAndConnect(page, '/', fake, { platform: 'web', redirectUri: (p) => `${new URL(p.url()).origin}/auth/callback`, completeSignIn: async () => undefined });
  });

  test('a sign-out that cannot count in time asks again', async ({ page }) => {
    test.setTimeout(120_000);
    await page.addInitScript(() => {
      const post = Worker.prototype.postMessage as (this: Worker, ...a: unknown[]) => void;
      Worker.prototype.postMessage = function (this: Worker, ...a: unknown[]) {
        const wait = Number(document.documentElement.dataset['storeLate'] ?? 0);
        if (wait > 0) setTimeout(() => post.apply(this, a), wait);
        else post.apply(this, a);
      };
    });
    const fake = new SessionBackend();
    fake.keepsDrafts = false;
    await page.route((url) => url.pathname.startsWith('/api/'), fake.handle);
    await page.goto('/');
    await signIn(page, fake);
    await page.getByRole('button', { name: 'New message', exact: true }).click();
    await page.locator('#composer-subject').fill('Yarım kalan');
    await page.evaluate(() => { document.documentElement.dataset['storeLate'] = '3500'; });
    const quick = page.getByRole('alertdialog').waitFor().then(() => page.evaluate(() => { delete document.documentElement.dataset['storeLate']; }));
    const asked = await asksAboutDraft(page);
    await quick;
    // The first question came without numbers; only one that opened again can name the draft.
    expect(asked[0]).toEqual([]);
    expect(asked.at(-1)).toEqual(['Drafts: 1']);
    expect(fake.ended).toBeNull();
  });
});
