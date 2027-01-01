// SPDX-License-Identifier: AGPL-3.0-only
// P22.31 — the open message is whole at every width (docs/development/live-mvp/p22-walk-2.md), over
// e2e/harness/reader-pane.tsx?bodies=wide in three engines, because only a browser lays a message out. Expected:
//   * the frame is as high as its message after every change of its width, narrower or wider, and keeps the place;
//   * a mail of a fixed width is made smaller until it fits, to half its size at most; below that it scrolls sideways;
//   * no second vertical scrollbar in a message, also where scrollbars take room; a short reply gets no empty room;
//   * text and boxes sized by the height of the window (vh) are not made tiny by a frame that is as high as its message;
//   * in plain text a web or mail address opens on a click, the source has no links, and each paragraph has its own direction;
//   * sandbox, policy and document stay the same.
import { expect, type Page } from '@playwright/test';
import { chromePath } from './browsers';
import { ownReloadsEnded, ridesOutNetworkChange, test } from './network-change';

const FRAME = '.reader-body iframe.reader-frame';

async function start(page: Page, width: number, height: number, query = ''): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto(`/e2e/harness/reader-pane.html?bodies=wide${query}`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
}
async function open(page: Page, id: string): Promise<void> {
  await page.locator(`.inbox-row[data-message-id="${id}"]`).click();
  await expect(page.locator(`.reader-message[data-message-id="${id}"]`)).toHaveAttribute('data-reader', 'ready');
}

/** How the message lies in its frame, in pixels of the page. */
const measure = (page: Page) => page.locator(FRAME).evaluate((el) => {
  const frame = el as HTMLIFrameElement;
  const root = (frame.contentDocument as Document).documentElement;
  const last = (frame.contentDocument as Document).body.lastElementChild as HTMLElement;
  return {
    /** Room below the last line; below 0 it is cut. */
    below: Math.round(frame.offsetHeight - last.getBoundingClientRect().bottom),
    sideways: root.scrollWidth - root.clientWidth,
    /** The room a vertical scrollbar inside the message takes. */
    bar: frame.offsetWidth - root.clientWidth,
    down: root.scrollHeight - root.clientHeight,
    zoom: Number(root.style.zoom || '1'),
    height: frame.offsetHeight,
  };
});
/** Whole: nothing cut, nothing to scroll inside, and no more room below than the edge of the page (8 px) and a margin. */
async function whole(page: Page, room = 24): Promise<void> {
  await expect(async () => {
    const m = await measure(page);
    expect(m, JSON.stringify(m)).toMatchObject({ sideways: 0, bar: 0, down: 0 });
    expect(m.below, JSON.stringify(m)).toBeGreaterThanOrEqual(0);
    expect(m.below, JSON.stringify(m)).toBeLessThanOrEqual(room);
  }).toPass({ timeout: 5_000 });
}
async function scrollToEnd(page: Page): Promise<void> {
  await page.locator('.reader-scroll').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(page.frameLocator(FRAME).getByText('the last line')).toBeInViewport();
}

for (const id of ['letter', 'prose']) {
  test(`${id}: the end stays when the window or the pane gets narrower, and no empty room when it gets wider`, async ({ page }) => {
    await start(page, 1440, 900);
    await open(page, id);
    await whole(page);
    await page.setViewportSize({ width: 700, height: 900 });
    await whole(page);
    await scrollToEnd(page);
    const narrow = (await measure(page)).height;
    await page.setViewportSize({ width: 1440, height: 900 });
    await whole(page);
    expect((await measure(page)).height).toBeLessThan(narrow);
  });

  test(`${id}: a phone that turns`, async ({ page }) => {
    await start(page, 844, 390);
    await open(page, id);
    await whole(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await whole(page);
    await scrollToEnd(page);
    await page.setViewportSize({ width: 844, height: 390 });
    await whole(page);
  });
}

test('the sidebar comes back beside an open message', async ({ page }) => {
  await start(page, 1100, 900);
  await page.locator('[data-action="toggle-sidebar"]').click();
  await open(page, 'letter');
  await whole(page);
  const wide = (await measure(page)).height;
  await page.locator('[data-action="toggle-sidebar"]').click();
  await whole(page);
  expect((await measure(page)).height).toBeGreaterThan(wide);
  await scrollToEnd(page);
});

test('another width keeps the place in the message', async ({ page }) => {
  await start(page, 1100, 500);
  await open(page, 'letter');
  await whole(page);
  const scroll = page.locator('.reader-scroll');
  await scroll.evaluate((el) => { el.scrollTop = 200; });
  for (const width of [1440, 1040, 700, 1100]) {
    const before = (await page.locator(FRAME).boundingBox())?.width;
    await page.setViewportSize({ width, height: 500 });
    await expect.poll(async () => (await page.locator(FRAME).boundingBox())?.width).not.toBe(before);
    await whole(page);
    expect(await scroll.evaluate((el) => el.scrollTop), `${width}`).toBe(200);
  }
});

for (const [width, height] of [[390, 844], [360, 780], [768, 1024]] as const) {
  test(`a 600 px newsletter is not cut at ${width} px`, async ({ page }) => {
    await start(page, width, height);
    await open(page, 'shop');
    await whole(page);
    const { edge, frame, zoom } = await page.locator(FRAME).evaluate((el) => {
      const doc = (el as HTMLIFrameElement).contentDocument as Document;
      return { edge: (doc.getElementById('right') as HTMLElement).getBoundingClientRect().right, frame: (el as HTMLElement).offsetWidth, zoom: Number(doc.documentElement.style.zoom) };
    });
    expect(edge).toBeLessThanOrEqual(frame + 0.5);
    expect(zoom).toBeGreaterThanOrEqual(0.5);
    expect(zoom).toBeLessThan(1);
    await scrollToEnd(page);
  });
}

test('a newsletter has its own size again when there is room', async ({ page }) => {
  await start(page, 390, 844);
  await open(page, 'shop');
  await expect.poll(async () => (await measure(page)).zoom).toBeLessThan(1);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(async () => (await measure(page)).zoom).toBe(1);
  await whole(page);
});

test('a very long line gets no smaller than half and scrolls sideways', async ({ page }) => {
  await start(page, 390, 844);
  await open(page, 'line');
  await expect.poll(async () => (await measure(page)).zoom).toBe(0.5);
  const m = await measure(page);
  expect(m.sideways).toBeGreaterThan(0);
  expect(m).toMatchObject({ bar: 0, down: 0 });
});

test('a short HTML reply takes no more room than it needs', async ({ page }) => {
  await start(page, 1440, 900);
  await open(page, 'short');
  await whole(page);
  expect((await measure(page)).height).toBeLessThan(60);
});

/** The size of the text of an element in the message, in pixels. */
const fontOf = (page: Page, selector: string) => page.frameLocator(FRAME).locator(selector).first().evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));

test('text sized by the height of the window can be read, at every width', async ({ page }) => {
  await start(page, 1440, 900);
  await open(page, 'tall');
  // 10 % of the 150 px that a frame has by itself
  await expect.poll(() => fontOf(page, 'div')).toBeGreaterThanOrEqual(14);
  for (const width of [390, 1100]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(async () => { const m = await measure(page); return [m.sideways, m.down, m.below >= 0]; }).toEqual([0, 0, true]);
    expect(await fontOf(page, 'div'), `${width}`).toBeGreaterThanOrEqual(14);
    expect((await measure(page)).height, `${width}`).toBeLessThanOrEqual(200);
  }
});

test('a heading that grows with the frame leaves the message whole', async ({ page }) => {
  await start(page, 390, 844);
  await open(page, 'banner');
  await whole(page);
  expect(await fontOf(page, 'h1')).toBeGreaterThanOrEqual(15);
  await scrollToEnd(page);
});

test('a box as high as the window does not grow without end', async ({ page }) => {
  await start(page, 1440, 900);
  await open(page, 'cover');
  const first = (await measure(page)).height;
  expect(first).toBeGreaterThanOrEqual(150);
  expect(first).toBeLessThan(400);
  await page.setViewportSize({ width: 700, height: 900 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(async () => (await measure(page)).height).toBe(first);
});

test('a share of the page, and the letters vh in a text, take no more room than they need', async ({ page }) => {
  await start(page, 1440, 900);
  await open(page, 'full');
  await whole(page);
  expect((await measure(page)).height).toBeLessThan(60);
});

test('where scrollbars take room a message has none of its own, except the one for a very long line', async ({ playwright, browserName, baseURL }) => {
  test.skip(browserName !== 'chromium', 'only Chromium has a switch for scrollbars that take room');
  const browser = await playwright.chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'], ...(chromePath ? { executablePath: chromePath } : {}) });
  try {
    const page = ridesOutNetworkChange(await browser.newPage({ ...(baseURL ? { baseURL } : {}) }));
    await start(page, 1100, 900, '&theme=dark&locale=tr');
    await open(page, 'line');
    // the horizontal scrollbar takes room below the text, not from it
    await expect.poll(async () => { const m = await measure(page); return [m.bar, m.down, m.sideways > 0]; }).toEqual([0, 0, true]);
    for (const id of ['shop', 'prose', 'letter', 'short']) {
      await open(page, id);
      await whole(page);
    }
    // the scrollbar of the pane comes and goes with the height of a mail, and that height follows the width: it comes to rest
    await open(page, 'shop');
    await page.setViewportSize({ width: 700, height: 900 });
    for (let height = 500; height <= 900; height += 10) {
      await page.setViewportSize({ width: 700, height });
      const seen = await page.locator(FRAME).evaluate(async (el) => {
        const heights: number[] = [];
        for (let i = 0; i < 8; i++) {
          await new Promise((r) => { requestAnimationFrame(r); });
          heights.push((el as HTMLElement).offsetHeight);
        }
        return heights.slice(3);
      });
      expect(new Set(seen).size, `${height}: ${seen.join()}`).toBe(1);
    }
    expect(await ownReloadsEnded(page)).toEqual([]);
  } finally {
    await browser.close();
  }
});

test('an address in a text opens on a click, and the source has none', async ({ page, browserName }) => {
  await start(page, 1440, 900);
  await open(page, 'links');
  const links = page.frameLocator(FRAME).locator('a[href]');
  expect(await links.evaluateAll((all) => all.map((a) => a.getAttribute('href')))).toEqual([
    'https://arikanmimarlik.example/cizimler/kuzey-duvari?surum=4', 'mailto:selin@arikanmimarlik.example']);
  if (browserName !== 'webkit') { // WebKit runs no listener of the host in a frame without scripts (ADR-0003, MV-01)
    await links.first().click();
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened)).toEqual(['https://arikanmimarlik.example/cizimler/kuzey-duvari?surum=4']);
  }
  await page.locator('.reader-bar [data-action="more"]').click();
  await page.locator('[data-action="source"]').click();
  const source = page.frameLocator('.reader-source iframe.reader-frame').locator('pre');
  await expect(source).toContainText('https://arikanmimarlik.example/');
  await expect(source.locator('a')).toHaveCount(0);
});

test('each paragraph of a text has its own direction', async ({ page }) => {
  await start(page, 1440, 900);
  await open(page, 'arabic');
  const at = await page.frameLocator(FRAME).locator('pre').evaluate((pre) => {
    const text = pre.firstChild as Text;
    const box = (from: number, to: number) => { const r = document.createRange(); r.setStart(text, from); r.setEnd(text, to); return r.getBoundingClientRect(); };
    const end = text.data.indexOf('\n');
    const frame = pre.getBoundingClientRect();
    return { gapRight: frame.right - box(0, end).right, mark: box(end - 1, end).left - box(0, end).left, latin: box(end + 2, text.data.length).left - frame.left };
  });
  expect(at.gapRight).toBeLessThan(2); // the Arabic line starts at the right
  expect(at.mark).toBeLessThan(2); // and its closing mark stands at the left
  expect(at.latin).toBeLessThan(2); // the English line starts at the left
});

test('the size is the host\'s work: the document, the sandbox and the policy are the same at every width', async ({ page }) => {
  await start(page, 1440, 900);
  await open(page, 'shop');
  const parts = () => page.locator(FRAME).evaluate((el) => [el.getAttribute('srcdoc'), el.getAttribute('sandbox')]);
  const before = await parts();
  await page.setViewportSize({ width: 700, height: 900 });
  await whole(page);
  expect(await parts()).toEqual(before);
  expect(before[0]).toContain("default-src 'none'; img-src data:");
  expect(before[1]).toBe('allow-same-origin');
});
