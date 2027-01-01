// SPDX-License-Identifier: AGPL-3.0-only
// P22.08 — nothing scrolls sideways and nothing sticks out (docs/development/live-mvp/p22-design.md, docs/product/ux.md "Phone").
// jsdom has no layout, so this is proven in a browser: the shipped app over design-support.ts with what breaks a layout (a
// word without a place to break, a 64-character address part, more than a hundred ticked rows), and the harnesses of Settings
// and the screens before a session. On every screen, at every width where the layout or a measure changes:
//   * the page and its panes are no wider than they are given;
//   * no text or control leaves its pane, bar, menu or dialog, no two controls of a bar lie on each other;
//   * text that is cut has its whole text in `title`, or is a line of a list row;
//   * below 640 px a finger meets every control, a link too, on at least 44 px of height.
// Also at text size 2, which is what a zoom of 200 % does to the text; 200 % zoom itself is half the width (640 and 195 px).
import { expect, type Page } from '@playwright/test';
import { BOXES, DesignBackend, EIGHT_FOLDERS, LONG_BOXES, LONG_FOLDERS, TIME_ZONE, openDesign } from './design-support';
import { walk } from './design-walk';
import { ownReloadsEnded, ridesOutNetworkChange, test } from './network-change';

const WIDTHS = [360, 390, 639, 640, 800, 1023, 1024, 1279, 1280, 1440];

/** What is wrong with the page as it stands. */
const faults = (page: Page) => page.evaluate(() => {
  const out: string[] = [];
  const name = (x: Element) => `${x.tagName.toLowerCase()}${x.id ? `#${x.id}` : ''}.${[...x.classList].join('.')}[${(x as HTMLElement).dataset['action'] ?? ''}] "${(x.textContent ?? '').trim().slice(0, 30)}"`;
  // a sheet, dialog or palette lies over the rest
  const top = [...document.querySelectorAll('.dialog, .file-preview, .command-palette, .menu, .workspace[data-drawer="open"] > .workspace-sidebar')].at(-1);
  const root = top ?? document.body;
  if (document.documentElement.scrollWidth > innerWidth) out.push(`the page is ${document.documentElement.scrollWidth} px wide`);
  const seen = (x: Element) => {
    const r = x.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && getComputedStyle(x).visibility === 'visible' && !x.closest('.visually-hidden, [hidden], [inert]') && x.checkVisibility();
  };
  const BOXES = '.workspace-pane, .folder-filter, .filter-place, .filter-place-list, .change-list, .folder-editor-scroll, .folder-editor-filter, .folder-editor-preview, .sidebar-scroll, .reader-scroll, .composer, .composer-scroll, .composer-notices, .settings-nav, .settings-content, .dialog, .file-preview, .file-preview-body, .command-palette, .command-palette-list, .menu, .menu-search > ul, .move-sheet > .dialog-body > ul, .mail-search, .mail-search-filters, .move-question, .move-question-middle, .inbox, .entry-list, .shell-notices, .onboarding-screen, .signin, .onboarding';
  for (const x of [root, ...root.querySelectorAll(BOXES)]) if (x !== document.body && seen(x) && x.scrollWidth > x.clientWidth + 1) out.push(`${name(x).slice(0, 60)} holds ${x.scrollWidth} px in ${x.clientWidth}`);
  const BARS = '.folder-strip:not([data-phone]), .reader-bar, .mail-actions-bulk, .selection-head, .composer-head, .composer-actions, .list-bar, .pane-header, .reply-actions, .move-question-head, .move-question-after, .move-apply, .dialog-actions, .mail-search-row, .auth-top, .sidebar-head, .sidebar-foot';
  for (const x of root.querySelectorAll<HTMLElement>('button, input, select, textarea, summary, a, p, h1, h2, h3, h4, b, label, time, .tree-count, .badge, .notice, .chip, .attachment, .avatar')) {
    if (!seen(x) || x.closest('.deliveries, .folder-strip[data-phone]')) continue; // the strip of a phone scrolls
    const r = x.getBoundingClientRect();
    const box = x.parentElement?.closest(`${BARS}, ${BOXES}, .notice, .chip, .attachment, .panel, .settings-row`) ?? document.body;
    const b = box === document.body ? new DOMRect(0, 0, innerWidth, innerHeight) : box.getBoundingClientRect();
    if (r.left < b.left - 1 || r.right > b.right + 1) out.push(`${name(x)} leaves ${name(box).slice(0, 40)}`);
    const s = getComputedStyle(x);
    if (x.matches('button, a, .badge') && s.overflow === 'visible' && x.scrollWidth > x.clientWidth + 1 && s.display !== 'inline' && !x.matches('.btn-link')) out.push(`${name(x)} is too small for its text`);
  }
  for (const x of root.querySelectorAll<HTMLElement>('*')) {
    if (x.childElementCount > 0 || !x.textContent?.trim() || !seen(x)) continue;
    const s = getComputedStyle(x);
    const cut = (s.overflowX !== 'visible' && x.scrollWidth > x.clientWidth + 1) || (s.overflowY === 'hidden' && x.scrollHeight > x.clientHeight + 2);
    if (cut && !x.closest('[title], .inbox-row, .sidebar-foot, .scroll, pre, select, .unified-filter') && !x.matches('textarea')) out.push(`${name(x)} is cut without a title`);
  }
  for (const bar of root.querySelectorAll(BARS)) {
    const all = [...bar.querySelectorAll('button')].filter((x) => seen(x) && !x.closest('.menu')).map((x) => [x, x.getBoundingClientRect()] as const);
    for (const [i, [x, a]] of all.entries()) for (const [y, b] of all.slice(i + 1)) if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) out.push(`${name(x)} lies on ${name(y)}`);
  }
  if (innerWidth < 640) {
    // a control is met by the finger where it, its label or what is in it lies under it
    for (const x of root.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled, [type="file"]), select:not(:disabled), summary')) {
      if (!seen(x)) continue;
      const row = x.closest('label') ?? x;
      const r = row.getBoundingClientRect();
      if (r.height >= 44 || r.width < 2) continue;
      const at = r.top + r.height / 2;
      if (at < 24 || at > innerHeight - 24) continue;
      const hit = [-21, 21].every((y) => {
        const el = document.elementFromPoint(r.left + r.width / 2, at + y);
        return el !== null && (row.contains(el) || el.closest('.inbox-select-hit') !== null);
      });
      const covered = !row.contains(document.elementFromPoint(r.left + r.width / 2, at));
      if (!hit && !covered) out.push(`${name(x)} is ${Math.round(r.height)} px high`);
    }
  }
  return [...new Set(out)].slice(0, 12);
});

const LOOKS: [string, string, 'ltr' | 'rtl', number, number[]][] = [
  ['EN', 'en-GB', 'ltr', 1, WIDTHS], ['TR', 'tr-TR', 'ltr', 1, WIDTHS], ['EN, right to left', 'en-GB', 'rtl', 1, WIDTHS],
  // 1280 and 390 px, and what is left of 1280 at a zoom of 200 %
  ['TR, text size 2', 'tr-TR', 'ltr', 2, [1280, 640, 390]],
];
for (const [what, locale, dir, textScale, widths] of LOOKS) {
  for (const half of [0, 1]) {
    const mine = widths.filter((_, i) => i % 2 === half);
    test.describe(`${what}, ${mine.join(', ')} px`, () => {
      test.use({ actionTimeout: 10_000, locale, timezoneId: TIME_ZONE, reducedMotion: 'reduce', viewport: { width: mine[0] as number, height: 900 } });
      test('the mail: nothing sticks out', async ({ page }) => {
        test.setTimeout(300_000);
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await openDesign(page, new DesignBackend(LONG_BOXES(), true).withFolders(LONG_FOLDERS()), textScale === 1 ? {} : { v: 1, textScale });
        const wrong: Record<string, string[]> = {};
        for (const width of mine) {
          await page.setViewportSize({ width, height: 900 });
          await expect(page.locator('.workspace')).toHaveAttribute('data-layout', width < 640 ? 'one' : width < 1024 ? 'two' : 'three');
          await page.evaluate((d) => { document.documentElement.dir = d; }, dir);
          await walk(page, width, async (name) => {
            await page.waitForTimeout(30);
            const found = await faults(page);
            if (found.length > 0) wrong[`${name} at ${width}`] = found;
          });
        }
        expect(wrong).toEqual({});
        expect(errors).toEqual([]);
      });
    });
  }
}

// P26.07: the panel after a move, longer by a lasting choice, and with its result; the longest name of a folder and of a sender.
for (const [what, locale, dir] of [['EN', 'en-GB', 'ltr'], ['TR', 'tr-TR', 'ltr'], ['TR, right to left', 'tr-TR', 'rtl']] as const) {
  test(`the question after a move, text size 2, ${what}`, async ({ browser }) => {
    test.setTimeout(120_000);
    const page = ridesOutNetworkChange(await browser.newPage({ locale, timezoneId: TIME_ZONE, reducedMotion: 'reduce', viewport: { width: 1024, height: 900 } }));
    const fake = new DesignBackend(LONG_BOXES(), true).withFolders(LONG_FOLDERS().map((f) => (f.folder_id === 'uf-long' ? { ...f, definition: JSON.stringify({ version: 1, senders: [], cards: [], except: { senders: [], rows: [] } }), pin_position: undefined } : f)) as ReturnType<typeof LONG_FOLDERS>);
    await openDesign(page, fake, { v: 1, textScale: 2 });
    await page.evaluate((d) => { document.documentElement.dir = d; }, dir);
    // the heading of the provider folders and "New message" are too wide for the sidebar at this size, with and without the panel
    const wrong = async () => (await faults(page)).filter((x) => !x.includes('.tree-fold') && !x.includes('[compose]'));
    for (const width of [1024, 640, 390]) { // at 390 px the sheets (P26.09, row 6)
      await page.setViewportSize({ width, height: 900 });
      if (width < 640) await page.locator('.reader-bar [data-action="back"]').click(); // the message stands there alone
      await page.locator('.mail-list .inbox-row').first().click();
      await page.locator('.reader-bar [data-action="move"]').click();
      await expect(page.locator('[data-folder-move="uf-long"]')).toBeVisible();
      expect(await wrong(), `${width}, the folders`).toEqual([]);
      await page.locator('[data-folder-move="uf-long"]').click();
      await page.locator('.move-option input[value="domain"]').check();
      await expect(page.locator('.move-more')).toBeVisible();
      for (const s of ['[data-action="move-question-close"]', '[data-action="undo-move"]']) await expect(page.locator(s), `${width} ${s}`).toBeInViewport({ ratio: 1 });
      expect(await wrong(), `${width}`).toEqual([]);
      const button = page.locator('[data-action="move-apply"]');
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport({ ratio: 0.98 }); // it scrolls by whole pixels, and its edge lies between two
      expect(await wrong(), `${width}, the button`).toEqual([]);
      fake.online = false; // this server keeps no operation: it waits on the device
      await button.click();
      await expect(page.locator('.move-question-after')).toBeVisible();
      expect(await wrong(), `${width}, the result`).toEqual([]);
      await page.locator('[data-action="undo-move"]').click();
      await expect(page.locator('.move-question')).toHaveCount(0);
      fake.online = true;
    }
    expect(await ownReloadsEnded(page)).toEqual([]);
    await page.close();
  });
}

// P26.03, rows 2, 3, 4 and 7: the strip with eight pinned folders. What is shown and what is in the menu are together all of them, each once.
for (const [what, locale, dir, textScale] of [['EN', 'en-GB', 'ltr', 1], ['TR', 'tr-TR', 'ltr', 1], ['EN, right to left', 'en-GB', 'rtl', 1], ['TR, text size 2', 'tr-TR', 'ltr', 2], ['TR, right to left, text size 2', 'tr-TR', 'rtl', 2]] as const) {
  test(`the strip with eight pinned folders, ${what}`, async ({ browser }) => {
    test.setTimeout(90_000);
    const page = ridesOutNetworkChange(await browser.newPage({ locale, timezoneId: TIME_ZONE, reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } }));
    await openDesign(page, new DesignBackend(BOXES()).withFolders(EIGHT_FOLDERS()), textScale === 1 ? {} : { v: 1, textScale });
    await page.evaluate((d) => { document.documentElement.dir = d; }, dir);
    // the heading of the provider folders is too wide for the sidebar at 1024 px with text size 2, with and without a strip
    const wrong = async () => (await faults(page)).filter((x) => textScale === 1 || !x.includes('.tree-fold'));
    const all = ['primary', ...EIGHT_FOLDERS().map((f) => f.folder_id)];
    const shown = () => page.locator('.strip-items > li:not([hidden]) > button').evaluateAll((x) => x.map((b) => (b as HTMLElement).dataset['strip'] ?? ''));
    // the strip measures its items a moment after a resize or a new number: read before, the row is the one of the last width
    // on a phone the same observer scrolls the open item into view, before the frame is drawn
    const laidOut = () => page.evaluate(async () => {
      const row = () => [...document.querySelectorAll<HTMLElement>('.strip-items > li')].map((x) => (x.hidden ? '-' : '+')).join('') + String(document.querySelector('.strip-items')?.scrollLeft);
      for (let was = '', same = 0; same < 5;) {
        await new Promise((done) => { requestAnimationFrame(() => setTimeout(done)); });
        const now = row();
        same = now === was ? same + 1 : 0;
        was = now;
      }
    });
    for (const [id, n] of [['uf-1', '3'], ['uf-4', '1'], ['uf-8', '1']]) await expect(page.locator(`[data-strip="${id}"] .strip-count`)).toHaveText(n as string); // all mail was tested
    const last = page.locator('[data-strip="uf-8"]');
    for (const width of [1440, 1280, 1024, 800, 640]) {
      await page.setViewportSize({ width, height: 900 });
      await page.locator('.folder-strip [data-strip="primary"]').click();
      await expect(page.locator('.workspace')).toHaveAttribute('data-selection', 'view:primary');
      await laidOut();
      expect(await wrong(), `${width}`).toEqual([]);
      const row = await shown();
      expect(row, `${width}`).toEqual(all.slice(0, row.length));
      const more = page.locator('[data-action="strip-more"]');
      if (row.length < all.length) {
        await more.click();
        const menu = await page.locator('.strip-more [data-menu-item]').evaluateAll((x) => x.map((b) => (b as HTMLElement).dataset['menuItem'] ?? ''));
        expect([...row, ...menu], `${width}`).toEqual(all);
        expect(await wrong(), `${width}, menu`).toEqual([]);
        await page.keyboard.press('Escape');
        await expect(more).toBeFocused();
      } else await expect(more).toBeHidden();
      // the eighth by its key: last in the row while it is open, and nothing is lost
      await page.keyboard.press('9');
      await expect(last).toBeVisible();
      await expect(last).toHaveAttribute('aria-current', 'page');
      await laidOut();
      const open = await shown();
      expect(open.at(-1), `${width}`).toBe('uf-8');
      expect(open.slice(0, -1), `${width}`).toEqual(all.slice(0, open.length - 1));
      expect(await wrong(), `${width}, the eighth`).toEqual([]);
      // the line of the open item lies on the lower edge of the strip
      const [strip, item] = await Promise.all([page.locator('.folder-strip').boundingBox(), last.boundingBox()]);
      expect(strip?.height, `${width}`).toBeGreaterThanOrEqual(44);
      expect(item?.height, `${width}`).toBeGreaterThanOrEqual(32);
    }
    // an item with the focus that no longer fits hands it to the button it went behind
    await page.keyboard.press('1');
    await expect(page.locator('[data-strip="primary"]')).toHaveAttribute('aria-current', 'page');
    await page.setViewportSize({ width: 1440, height: 900 });
    await laidOut();
    const wide = await shown();
    await page.locator(`[data-strip="${wide.at(-1) ?? ''}"]`).focus();
    await page.setViewportSize({ width: 640, height: 900 });
    await expect(page.locator('[data-action="strip-more"]')).toBeFocused();
    await page.keyboard.press('9');
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(page.locator('.folder-strip[data-phone]')).toBeVisible();
      await laidOut();
      expect(await shown(), `${width}`).toEqual(all);
      await expect(page.locator('[data-action="strip-more"]')).toHaveCount(0);
      const within = async (id: string) => {
        const [box, first] = await Promise.all([page.locator(`[data-strip="${id}"]`).boundingBox(), page.locator('.strip-items > [data-item="primary"]').boundingBox()]); // with the room and the line around it, which cover the row too
        if (!box || !first) throw new Error('no box');
        expect(box.height).toBeGreaterThanOrEqual(44);
        // of one that is wider than the room beside Primary, the start
        const wide = box.width > (dir === 'rtl' ? first.x : width - first.x - first.width);
        if (dir !== 'rtl' || !wide) expect(box.x, id).toBeGreaterThanOrEqual(dir === 'rtl' ? -1 : first.x + first.width - 1);
        if (dir === 'rtl' || !wide) expect(box.x + box.width, id).toBeLessThanOrEqual(dir === 'rtl' ? first.x + 1 : width + 1);
        return first.x;
      };
      const still = await within('uf-8'); // the open one was scrolled into view, Primary stands where it was
      expect(dir === 'rtl' ? still : width - still).toBeGreaterThan(20);
      expect(await wrong(), `${width}`).toEqual([]);
      await page.locator('[data-strip="uf-7"]').focus();
      await within('uf-7');
      await page.locator('[data-strip="primary"]').click();
      expect(await page.locator('.strip-items').evaluate((x) => x.scrollWidth > x.clientWidth), `${width}`).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${width}`).toBeLessThanOrEqual(0);
      await page.locator('[data-strip="uf-8"]').click();
      await within('uf-8');
    }
    expect(await ownReloadsEnded(page)).toEqual([]);
    await page.close();
  });
}

test('the strip: no other item moves when a folder is opened, or when its number goes under the mouse (P26.03)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = new DesignBackend(BOXES()).withFolders(EIGHT_FOLDERS().slice(0, 4));
  await openDesign(page, fake);
  const count = page.locator('[data-strip="uf-1"] .strip-count');
  await expect(count).toHaveText('3');
  const places = () => page.locator('.strip-items > li').evaluateAll((all) => all.map((x) => Math.round(x.getBoundingClientRect().left)));
  await page.locator('[data-strip="uf-2"]').hover();
  const before = await places();
  await page.locator('[data-strip="uf-2"]').click();
  await expect(page.locator('[data-strip="uf-2"]')).toHaveAttribute('aria-current', 'page');
  expect(await places()).toEqual(before);
  await page.keyboard.press('2');
  await expect(page.locator('[data-strip="uf-1"]')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.mail-list .inbox-row').first()).toBeVisible();
  for (const left of ['2', '1', null]) {
    // not with the mouse, which stays over the strip
    await page.locator('.inbox-row[data-unread="true"]').first().evaluate((x) => (x as HTMLElement).click());
    if (left === null) await expect(count).toHaveCount(0);
    else await expect(count).toHaveText(left);
  }
  expect(await places()).toEqual(before);
  await page.mouse.move(700, 600);
  await expect.poll(async () => (await places())[2] ?? 0).toBeLessThan(before[2] ?? 0);
});

for (const n of [4, 8]) {
  test(`the strip with ${n} folders: equal gaps whatever is open, no item changes its place, and frames of neighbours are 4 px apart during a drag (P26.14, 10)`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openDesign(page, new DesignBackend(BOXES()).withFolders(EIGHT_FOLDERS().slice(0, n)));
    await expect(page.locator('[data-strip="uf-1"] .strip-count')).toHaveText('3');
    const shown = page.locator('.strip-items > li:not([hidden]) > .strip-item');
    /** From the end of what is written in an item to the icon of the next one. */
    const gaps = () => shown.evaluateAll((all) => all.map((item) => {
      const texts = document.createRange();
      texts.selectNodeContents(item.querySelector('.strip-count') ?? item.querySelector('.strip-name') ?? item);
      return { start: item.querySelector('.icon')?.getBoundingClientRect().left ?? 0, end: Math.max(...[...texts.getClientRects()].map((r) => r.right)) };
    }).flatMap((x, i, items) => (i === 0 ? [] : [Math.round((x.start - (items[i - 1]?.end ?? 0)) * 2) / 2])));
    const places = () => shown.evaluateAll((all) => all.map((x) => [x.getBoundingClientRect().left, x.getBoundingClientRect().width].map(Math.round).join(' ')));
    const before = await places();
    expect(before.length).toBeGreaterThan(4);
    for (const id of await shown.evaluateAll((all) => all.map((x) => (x as HTMLElement).dataset['strip'] ?? ''))) {
      await page.locator(`[data-strip="${id}"]`).evaluate((x) => (x as HTMLElement).click()); // without the mouse, under which every item keeps its width
      await expect(page.locator(`[data-strip="${id}"]`)).toHaveAttribute('aria-current', 'page');
      expect(await places(), id).toEqual(before);
      const all = await gaps();
      expect(Math.max(...all) - Math.min(...all), `${id}: ${all.join(' ')}`).toBeLessThanOrEqual(1);
    }
    await page.locator('[data-strip="primary"]').evaluate((x) => (x as HTMLElement).click());
    const box = await page.locator('.mail-list .inbox-row').first().boundingBox();
    if (!box) throw new Error('no row');
    await page.mouse.move(box.x + 100, box.y + 20);
    await page.mouse.down();
    const to = await page.locator('[data-strip="uf-2"]').boundingBox();
    if (!to) throw new Error('no item');
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 5 });
    await expect(page.locator('[data-strip="uf-2"]')).toHaveAttribute('data-drop', 'over');
    expect(await places()).toEqual(before);
    // a frame is drawn by the item itself or by what lies in it
    const frames = await page.locator('.strip-item:is([data-drop="on"], [data-drop="over"])').evaluateAll((all) => all.filter((x) => x.getBoundingClientRect().width > 0).map((x) => {
      const r = x.getBoundingClientRect();
      const inner = getComputedStyle(x, '::after');
      const px = (v: string) => (inner.content === 'none' ? 0 : Number.parseFloat(v) || 0);
      return [r.left + px(inner.left), r.right - px(inner.right)] as const;
    }));
    expect(frames.length).toBeGreaterThan(3);
    for (const [i, f] of frames.entries()) if (i > 0) expect(f[0] - (frames[i - 1]?.[1] ?? 0), `${i}`).toBeGreaterThanOrEqual(3.99);
    await page.keyboard.press('Escape');
    await page.mouse.up();
  });
}

test('the times of Send later stand on one line beside their dates, English and Turkish', async ({ browser }) => {
  for (const [locale, width] of [['en-GB', 1440], ['tr-TR', 1440], ['tr-TR', 800]] as const) {
    const page = ridesOutNetworkChange(await browser.newPage({ locale, timezoneId: TIME_ZONE, reducedMotion: 'reduce', viewport: { width, height: 900 } }));
    await openDesign(page, new DesignBackend());
    await page.locator('[data-action="compose"]').filter({ visible: true }).first().click();
    await page.locator('[data-action="schedule-open"]').click();
    const lines = await page.locator('.composer .menu-text').evaluateAll((all) => all.map((x) => x.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(x).lineHeight)));
    expect(lines.length, locale).toBeGreaterThan(2);
    for (const n of lines) expect(n, `${locale} at ${width}`).toBeLessThan(1.5);
    expect(await faults(page)).toEqual([]);
    expect(await ownReloadsEnded(page)).toEqual([]);
    await page.close();
  }
});

const PAGES = ['accounts', 'appearance', 'reading', 'signature', 'notifications', 'privacy', 'devices', 'agents', 'server'];
for (const [what, query, widths] of [
  ['EN', 'locale=en', WIDTHS], ['TR', 'locale=tr', WIDTHS], ['EN, right to left', 'locale=en&dir=rtl', WIDTHS], ['TR, text size 2', 'locale=tr&textScale=2', [1280, 640, 390]],
] as const) {
  test(`Settings, ${what}: nothing sticks out`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.goto(`/e2e/harness/settings.html?${query}`);
    await expect(page.locator('.settings')).toBeVisible({ timeout: 20_000 });
    const wrong: Record<string, string[]> = {};
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      const check = async (name: string) => {
        const found = await faults(page);
        if (found.length > 0) wrong[`${name} at ${width}`] = found;
      };
      await expect(page.locator('.settings > *')).toHaveCount(width < 640 ? 1 : 2);
      const back = async () => {
        if (width < 640 && await page.locator('[data-action="settings-pages"]').count() > 0) await page.locator('[data-action="settings-pages"]').click();
      };
      await back();
      await check('the pages');
      for (const name of PAGES) {
        await page.locator(`[data-settings-page="${name}"]`).click();
        await expect(page.locator('.settings-content .settings-row, .settings-content textarea').first()).toBeVisible();
        await check(name);
        if (name === 'accounts') {
          await page.locator('[data-account-id="a-3"] [data-action="account-manage"]').click();
          await expect(page.locator('[data-sender-status="unverified"]')).toBeVisible();
          await check('one account');
          await page.locator('[data-action="mailbox-disconnect"]').click();
          await check('disconnect');
          await page.keyboard.press('Escape');
        }
        if (name === 'agents') {
          await page.locator('[data-action="grant-new"]').click();
          await check('a token');
          await page.keyboard.press('Escape');
        }
        await back();
      }
    }
    expect(wrong).toEqual({});
  });

  test(`before a session, ${what}: nothing sticks out`, async ({ page }) => {
    test.setTimeout(120_000);
    const wrong: Record<string, string[]> = {};
    for (const state of ['default', 'server', 'setup', 'expired', 'consent', 'locked', 'onboarding', 'onboarding-add']) {
      await page.goto(`/e2e/harness/auth.html?state=${state}&${query}`);
      await expect(page.locator('h1')).toBeVisible({ timeout: 20_000 });
      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 });
        const found = await faults(page);
        if (found.length > 0) wrong[`${state} at ${width}`] = found;
      }
    }
    expect(wrong).toEqual({});
  });
}

test('360 px: the message field of the composer is at least 320 px wide', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openDesign(page, new DesignBackend());
  await page.locator('.list-bar [data-action="compose"]').click();
  expect((await page.locator('#composer-body').boundingBox())?.width).toBeGreaterThanOrEqual(320);
});
