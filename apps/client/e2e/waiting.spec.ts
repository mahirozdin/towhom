// SPDX-License-Identifier: AGPL-3.0-only
// P22.34 in a real browser (docs/development/live-mvp/p22-walk-2.md), over the shipped app of design-support.ts, with the
// browser's own offline state and events. Expected:
//   * on a phone a snooze without a connection is told on the screen that shows the open message, inside it;
//   * the text that needed a connection comes by itself once it is back, and only then the message is read;
//   * an archive made offline leaves with the connection, and the foot of the sidebar says how it stands;
//   * on a slow line an archived message does not come back into the list.
import { expect, type Page } from '@playwright/test';
import { DesignBackend, openDesign, row } from './design-support';
import { test } from './network-change';

test.use({ timezoneId: 'Europe/Istanbul', locale: 'tr-TR', reducedMotion: 'reduce' });

async function open(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  const fake = new DesignBackend();
  const line = { up: true };
  await openDesign(page, fake);
  await page.route((url) => url.pathname.startsWith('/api/'), (route) => (line.up ? route.fallback() : route.abort('internetdisconnected')));
  const connection = async (up: boolean) => {
    line.up = up;
    await page.context().setOffline(!up);
  };
  const applied = () => fake.boxes.flatMap((x) => x.b.applied.map((a) => a.body.action));
  return { fake, connection, applied };
}

test('390 px: a snooze offline is told beside the open message; its text comes with the connection', async ({ page }) => {
  test.setTimeout(90_000);
  const app = await open(page, 390, 844);
  await app.connection(false);
  await row(page, 'Sergi').click();
  await expect(page.locator('[data-action="body-retry"]')).toBeVisible();
  await page.locator('.reader-bar [data-action="snooze"]').click();
  await page.locator('[data-reminder-picker="snooze"] [data-preset="tomorrow"]').click();
  const notice = page.locator('.mail-notice[data-phase="failed"]');
  await expect(notice.getByRole('alert')).toHaveText('Ertelenmedi. Bunun için bağlantı gerekiyor.');
  await expect(notice).toBeInViewport({ ratio: 1 });
  expect(app.applied()).toEqual([]);
  await app.connection(true);
  await expect(page.locator('iframe.reader-frame').first()).toBeVisible();
  await expect(page.locator('[data-action="body-retry"]')).toHaveCount(0);
  await notice.locator('[data-action="dismiss-notice"]').click();
  await expect(notice).toHaveCount(0);
});

test('1440 px: an archive made offline leaves when the connection is back', async ({ page }) => {
  test.setTimeout(90_000);
  const app = await open(page, 1440, 900);
  const foot = page.locator('[data-sync-foot]');
  await app.connection(false);
  await expect(foot).toHaveText('Çevrimdışı', { timeout: 1000 });
  await row(page, 'Sergi').click();
  await page.locator('.reader-bar [data-action="archive"]').click();
  await expect(row(page, 'Sergi')).toHaveCount(0);
  await app.connection(true);
  await expect.poll(app.applied, { timeout: 5000 }).toContain('archive');
  await expect(foot).toHaveText(/^Güncel, /);
});

test('a slow line does not bring an archived message back', async ({ page }) => {
  test.setTimeout(90_000);
  const app = await open(page, 1440, 900);
  // the change feed answers 2.5 s after the server read it
  let asked = 0;
  await page.route((url) => url.pathname.endsWith('/changes'), async (route) => {
    asked++;
    const box = app.fake.boxes.find((x) => route.request().url().includes(x.b.accountId));
    const cursor = new URL(route.request().url()).searchParams.get('cursor') ?? '';
    const read = await box?.b.getAccountChanges({ accountId: box.b.accountId, cursor });
    await new Promise((res) => setTimeout(res, 2500));
    await route.fulfill({ json: read }).catch(() => undefined);
  });
  await page.evaluate(() => globalThis.dispatchEvent(new Event('online')));
  await expect.poll(() => asked).toBeGreaterThan(0);
  await row(page, 'Sergi').click();
  await page.locator('.reader-bar [data-action="archive"]').click();
  await expect(row(page, 'Sergi')).toHaveCount(0);
  await expect.poll(app.applied).toContain('archive');
  const back = await page.evaluate(() => new Promise<number>((res) => {
    let seen = 0;
    const look = setInterval(() => { seen += [...document.querySelectorAll('.inbox-subject')].filter((x) => x.textContent?.includes('Sergi')).length; }, 20);
    setTimeout(() => { clearInterval(look); res(seen); }, 6000);
  }));
  expect(back).toBe(0);
});

// openDesign itself: the way back from the sign-in may take long, and the address of that page works only once
for (const [what, path] of [['the server\'s page', '/v1/auth/authorize'], ['the session of the page that came back', '/v1/auth/token']] as const) {
  test(`a busy machine: ${what} comes after 7 s, and the sign-in ends in the list`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const fake = new DesignBackend();
    const { handle } = fake.session;
    Object.assign(fake.session, { handle: async (route: Parameters<typeof handle>[0]) => {
      if (route.request().url().includes(path)) await new Promise((res) => setTimeout(res, 7_000));
      await handle(route).catch(() => undefined); // the page that asked may be gone
    } });
    // one picture of that page is as late: the page is there and at work before its load is over
    await page.route('**/auth/callback?*', async (route) => {
      const answer = await route.fetch();
      await route.fulfill({ response: answer, body: (await answer.text()).replace('</body>', '<img src="/late.png" alt=""></body>') });
    });
    await page.route('**/late.png', async (route) => {
      await new Promise((res) => setTimeout(res, 7_000));
      await route.abort().catch(() => undefined);
    });
    await openDesign(page, fake);
  });
}

test('a page that lost its sign-in on the way back signs in again', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  let loads = 0;
  // as when the page is loaded again after a network change: its address was used already
  await page.route('**/auth/callback?*', (route) => (++loads > 1 ? route.fallback()
    : route.fulfill({ contentType: 'text/html', body: '<script>sessionStorage.clear(); location.reload();</script>' })));
  await openDesign(page, new DesignBackend());
});
