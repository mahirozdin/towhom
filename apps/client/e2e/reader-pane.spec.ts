// SPDX-License-Identifier: AGPL-3.0-only
// P22.04 — the look of the reader in a real browser (docs/development/live-mvp/p22-design.md), over e2e/harness/reader-pane.tsx.
// Expected:
//   * at 1440, 1280, 1024, 768, 640 and 360 px with a coarse pointer (controls of 48 px) and in RTL the bar, its menus and the
//     answers stay inside the reader, and nothing scrolls sideways, also with a 1200 px wide newsletter and with text at 200 %;
//   * in the dark theme an HTML message stands on white and a text message on the ground of the app, and both change nothing
//     else in the frame: same sandbox, same policy; another theme reaches an open text message;
//   * the answers are always on screen and cover nothing; a warning comes before the text.
import { expect, type Page } from '@playwright/test';
import { palettes } from '../src/design/tokens';
import { test } from './network-change';

async function start(page: Page, query: string, width: number, height = 800): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto(`/e2e/harness/reader-pane.html${query}`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
}
async function open(page: Page, id: string): Promise<void> {
  await page.locator(`.inbox-row[data-message-id="${id}"]`).click();
  await expect(page.locator(`.reader-message[data-message-id="${id}"]`)).toHaveAttribute('data-reader', 'ready');
}
const ground = (page: Page) => page.frameLocator('.reader-body iframe').locator('html').evaluate((el) => {
  const body = getComputedStyle(el.ownerDocument.body);
  return { ground: getComputedStyle(el).backgroundColor, text: body.color, size: body.fontSize };
});
const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;

/** What sticks out of the reader, and by how much the page, the reader and the message scroll sideways. */
const outside = (page: Page) => page.evaluate(() => {
  const pane = document.querySelector('.workspace-reader') as HTMLElement;
  const box = pane.getBoundingClientRect();
  const out = [...pane.querySelectorAll<HTMLElement>('.reader-bar button, .menu, .reply-actions button, .reader-message, .reader-message .notice, .attachment, .reader-date')]
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.left < box.left - 0.5 || r.right > box.right + 0.5); }).map((el) => el.className);
  const scroll = pane.querySelector('.reader-scroll') as HTMLElement;
  return { out, sideways: [document.documentElement, pane, scroll].map((el) => el.scrollWidth - el.clientWidth) };
});

test.describe('with a coarse pointer', () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const [width, query] of [[1440, ''], [1280, '?locale=tr'], [1024, '?locale=tr'], [768, '?locale=tr'], [640, '?locale=tr'], [360, '?locale=tr'], [360, ''], [768, '?dir=rtl'], [360, '?dir=rtl&locale=tr']] as const) {
    test(`nothing leaves the reader at ${width} px${query}`, async ({ page }) => {
      await start(page, query, width);
      await open(page, 'news');
      expect(await page.locator('.reader-bar [data-action="archive"]').boundingBox()).toMatchObject({ width: 48, height: 48 });
      expect(await outside(page)).toEqual({ out: [], sideways: [0, 0, 0] });
      for (const button of ['more', 'move', 'snooze']) {
        await page.locator(`.reader-bar [data-action="${button}"]`).click();
        await expect(page.locator('.reader-bar .menu, .move-sheet')).toBeInViewport({ ratio: 1 });
        expect((await outside(page)).out, button).toEqual([]);
        await page.keyboard.press('Escape');
      }
    });
  }
});

for (const width of [1024, 640, 360]) {
  test(`text at 200 % at ${width} px: no sideways scrolling, every control in reach`, async ({ page }) => {
    await start(page, '?textScale=2&locale=tr', width);
    await open(page, 'text');
    expect(await outside(page)).toEqual({ out: [], sideways: [0, 0, 0] });
  });
}

test('dark: HTML mail on white, text on the ground of the app, in the same sandbox', async ({ page }) => {
  await start(page, '?theme=dark&textScale=1.2', 1280);
  await open(page, 'news');
  const frame = page.locator('.reader-body iframe');
  expect(await frame.evaluate((el) => { const s = getComputedStyle(el); return [s.backgroundColor, s.colorScheme]; })).toEqual(['rgb(255, 255, 255)', 'light']);
  expect((await ground(page)).text).toBe('rgb(0, 0, 0)');
  const html = await frame.evaluate((el) => [el.getAttribute('sandbox'), /content="([^"]*)"/.exec(el.getAttribute('srcdoc') ?? '')?.[1]]);
  // what the eye gets: the corner of the message is white in the middle of a dark page
  const shot = await page.locator('.reader-body').screenshot();
  const pixel = await page.evaluate(async (b64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${b64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const c = canvas.getContext('2d') as CanvasRenderingContext2D;
    c.drawImage(image, 0, 0);
    return [...c.getImageData(image.width / 2, image.height - 4, 1, 1).data];
  }, shot.toString('base64'));
  expect(pixel).toEqual([255, 255, 255, 255]);

  await open(page, 'text');
  const { bg, text } = palettes.dark.standard;
  expect(await ground(page)).toEqual({ ground: rgb(bg), text: rgb(text), size: '19.2px' });
  expect(await frame.evaluate((el) => [el.getAttribute('sandbox'), /content="([^"]*)"/.exec(el.getAttribute('srcdoc') ?? '')?.[1]])).toEqual(html);
});

test('the operating system changes the theme: an open text message follows', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await start(page, '?theme=system', 1280);
  await open(page, 'text');
  expect((await ground(page)).ground).toBe(rgb(palettes.light.standard.bg));
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(async () => (await ground(page)).ground).toBe(rgb(palettes.dark.standard.bg));
});

test('a short text takes no more room than it needs', async ({ page }) => {
  await start(page, '', 1280);
  await open(page, 'long');
  await expect.poll(async () => (await page.locator('.reader-body').boundingBox())?.height ?? 0).toBeLessThan(100);
  expect((await page.locator('.reader-body').boundingBox())?.height ?? 0).toBeGreaterThan(60);
});

test('the answers stay on screen below the text, and the warning stands before it', async ({ page }) => {
  await start(page, '', 1280, 600);
  await open(page, 'text');
  // the frame of the text takes its height a moment after the message is ready: the end is where the scrolling ends then
  await expect(async () => {
    await page.locator('.reader-scroll').evaluate((scroll) => { scroll.scrollTop = scroll.scrollHeight; });
    await expect(page.locator('.attachment').last()).toBeInViewport({ ratio: 1, timeout: 250 });
  }).toPass({ timeout: 10_000 });
  const edges = await page.evaluate(() => {
    const scroll = document.querySelector('.reader-scroll') as HTMLElement;
    return { textEnds: scroll.getBoundingClientRect().bottom, answers: (document.querySelector('.reply-actions') as HTMLElement).getBoundingClientRect().top };
  });
  expect(edges.answers).toBeGreaterThanOrEqual(edges.textEnds);
  await expect(page.locator('.reply-actions')).toBeInViewport({ ratio: 1 });
  await open(page, 'spoof');
  const y = async (selector: string) => (await page.locator(selector).first().boundingBox())?.y ?? NaN;
  expect(await y('.reader-message .notice[data-tone="warning"]')).toBeLessThan(await y('.reader-body'));
  expect(await y('.reader-head')).toBeLessThan(await y('.reader-message .notice[data-tone="warning"]'));
});
