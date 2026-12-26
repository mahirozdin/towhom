// SPDX-License-Identifier: AGPL-3.0-only
// P11.04 — remote content, links, unsubscribe in a real browser (docs/product/ux.md "Remote content and links",
// "Unsubscribe"; ADR-0003; .claude/rules/mime-reader.md). The real MessageReader over the real store Worker
// (e2e/harness/reader.tsx, `?open=n1` newsletter, `?open=s1` the same newsletter in Spam). Expected:
//   * remote images blocked by default (empty placeholders, nothing asked of the proxy); "Load images" asks the proxy
//     for the placeholder indices only and the images appear in the sandboxed frame as data: URLs under the same CSP;
//   * a web link opens only on click, through the platform's system-browser path; a javascript: link opens nothing;
//   * one-click unsubscribe asks first, cancel sends nothing, confirm sends the message ID once; never offered in Spam;
//   * no script runs in a frame, no request leaves for a mail-supplied host, no provider action is written (I-08).
import { expect, type Page } from '@playwright/test';
import { test } from './network-change';

const HARNESS = '/e2e/harness/reader.html';

interface HarnessState { signals: number; proxied: unknown[]; unsubscribed: unknown[]; opened: string[]; actions: unknown[] }

async function open(page: Page, query: string): Promise<{ errors: string[]; remote: string[] }> {
  const errors: string[] = [];
  const remote: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => {
    if (r.url().includes('shop.example')) remote.push(r.url());
  });
  await page.goto(`${HARNESS}${query}`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  return { errors, remote };
}

const hostState = (page: Page): Promise<HarnessState> => page.evaluate(async () => {
  const h = (globalThis as unknown as {
    __towhomE2E: { signals: unknown[]; proxied: unknown[]; unsubscribed: unknown[]; opened: string[]; actions(): Promise<unknown[]> };
  }).__towhomE2E;
  return { signals: h.signals.length, proxied: [...h.proxied], unsubscribed: [...h.unsubscribed], opened: [...h.opened], actions: await h.actions() };
});

const FRAME = '.reader-message[data-message-id="n1"] > .reader-body > iframe.reader-frame';

test('web: remote images on action through the proxy, links in the system browser, one-click unsubscribe', async ({ page }) => {
  const { errors, remote } = await open(page, '?open=n1');
  const card = page.locator('.reader-message[data-message-id="n1"]');
  await expect(card).toHaveAttribute('data-reader', 'ready');

  // blocked by default
  const bar = card.locator('.reader-remote');
  await expect(bar).toHaveAttribute('data-remote', 'blocked');
  await expect(bar).toHaveAttribute('data-remote-count', '2');
  await expect(bar.locator('[role="note"] > div')).toHaveText('Remote images in this message are blocked to protect your privacy.');
  const frame = page.frameLocator(FRAME);
  await expect(frame.locator('img')).toHaveCount(2);
  expect(await frame.locator('img').evaluateAll((els) => els.map((e) => e.getAttribute('src')))).toEqual([null, null]);
  expect((await hostState(page)).proxied).toEqual([]);

  // on action: through the proxy, by index
  await bar.locator('[data-action="load-remote"]').click();
  await expect(bar).toHaveAttribute('data-remote', 'loaded');
  await expect(bar.locator('[role="status"]')).toHaveText('Images were loaded through the ToWhom server, which hides your IP address from the sender.');
  await expect(card.locator(':scope > .reader-body > iframe.reader-frame')).toHaveAttribute('data-remote-loaded', '2');
  await expect(frame.locator('img').first()).toHaveAttribute('src', /^data:image\/png;base64,/);
  expect(await frame.locator('img').evaluateAll((els) => els.map((e) => (e as HTMLImageElement).naturalWidth))).toEqual([1, 1]);
  await expect(page.locator(FRAME)).toHaveAttribute('srcdoc', /img-src data:/);
  expect((await hostState(page)).proxied).toEqual([['acc-a', 'n1', 0], ['acc-a', 'n1', 1]]);

  // links: only on click, only http(s), through the system-browser path
  expect((await hostState(page)).opened).toEqual([]);
  await frame.locator('a', { hasText: 'Kampanyaya git' }).click();
  await frame.locator('a', { hasText: 'x' }).click();
  await expect.poll(async () => (await hostState(page)).opened).toEqual(['https://shop.example/kampanya']);
  await expect(page).toHaveURL(new RegExp(`${HARNESS}\\?open=n1$`));

  // one-click unsubscribe: confirm first
  const unsubscribe = async () => {
    await card.locator('[data-action="more"]').click();
    await card.locator('[data-action="unsubscribe"]').click();
  };
  await unsubscribe();
  const dialog = page.locator('[role="dialog"]');
  await expect(dialog.locator('[data-unsubscribe="confirm"]')).toHaveText('Unsubscribe from this mailing list? The ToWhom server will send a one-click unsubscribe request to shop.example.');
  await dialog.locator('[data-action="unsubscribe-cancel"]').click();
  expect((await hostState(page)).unsubscribed).toEqual([]);
  await unsubscribe();
  await dialog.locator('[data-action="unsubscribe-confirm"]').click();
  await expect(dialog).toHaveCount(0);
  await expect(card.locator('[data-unsubscribe="done"]')).toHaveText('Unsubscribe request sent. Mail already on its way may still arrive.');

  const state = await hostState(page);
  expect(state.unsubscribed).toEqual([['acc-a', 'n1']]);
  expect(state.signals).toBe(0);
  expect(state.actions).toEqual([]);
  expect(remote).toEqual([]);
  expect(errors).toEqual([]);
});

test('web: no unsubscribe for mail in Spam, images still blocked', async ({ page }) => {
  const { errors } = await open(page, '?open=s1');
  const card = page.locator('.reader-message[data-message-id="s1"]');
  await expect(card).toHaveAttribute('data-reader', 'ready');
  await expect(card.locator('[data-unsubscribe="withheld"]')).toHaveText('Unsubscribe is not offered because this message looks like spam or phishing.');
  await card.locator('[data-action="more"]').click();
  await expect(card.locator('[data-action="headers"]')).toBeVisible();
  await expect(card.locator('[data-action="unsubscribe"]')).toHaveCount(0);
  await expect(card.locator('.reader-remote')).toHaveAttribute('data-remote', 'blocked');
  expect((await hostState(page)).proxied).toEqual([]);
  expect(errors).toEqual([]);
});

test('web: Turkish remote content and unsubscribe', async ({ page }) => {
  const { errors } = await open(page, '?open=n1&locale=tr');
  const card = page.locator('.reader-message[data-message-id="n1"]');
  await expect(card.locator('[data-action="load-remote"]')).toHaveText('Görselleri yükle');
  await card.locator('[data-action="more"]').click();
  await expect(card.locator('[data-action="unsubscribe"]')).toHaveText('Abonelikten çık');
  expect(errors).toEqual([]);
});
