// SPDX-License-Identifier: AGPL-3.0-only
// P22.20 — a phone in a real browser (docs/development/live-mvp/p22-walk.md), because only that has touch gestures, hit areas
// and line breaks. Expected, from docs/product/ux.md "Phone" and UX-06:
//   * a finger that swipes a row archives it (towards the start) or toggles read (towards the end), also from the avatar on,
//     and never opens it; a finger that goes up scrolls the list;
//   * no short word of a button, an address that fits on a line, a server name or a placeholder is broken or cut at 360 px;
//   * every control, a link too, is met by the finger on 44 px, and no two of them claim the same place;
//   * the screen of the boxes (P24.08): Search, New message and Close in one row with the name, each control at least 44 px high
//     and wide, the foot stands; also at text size 2, right to left, in English and Turkish;
//   * a finger that rests on a row for 600 ms ticks it (P26.09): it does not open, no text is selected and no menu comes; one that moves 30 px after
//     300 ms, scrolls or goes on to the strip ticks and moves nothing; the bar and head of the selection, the sheet of the folders and the question
//     have the sizes of the specification, and every control is met on 44 px;
//   * the bar under the list is one row; the tooltip of the Settings button stays on the page.
import AxeBuilder from '@axe-core/playwright';
import { type CDPSession, expect, type Page } from '@playwright/test';
import { BOXES, DesignBackend, FOLDERS, TIME_ZONE, pinned, openDesign, row } from './design-support';
import { test } from './network-change';

const SELIN = 'Sergi duvarı ölçüleri';
const LANGUAGES = [['en-GB', 'en'], ['tr-TR', 'tr']] as const;

/** How many lines the text of each element takes. */
const lines = (page: Page, selector: string) => page.locator(selector).filter({ visible: true }).evaluateAll((all) => all.map((x) => {
  const tops: number[] = [];
  const texts = document.createTreeWalker(x, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) if (r.width > 0 && !tops.some((y) => Math.abs(y - r.top) < 6)) tops.push(r.top);
  }
  return tops.length;
}));
/** Links and buttons that a finger 21 px above or below their middle misses. */
const small = (page: Page, root: string) => page.locator(root).first().evaluate((el) => [...el.querySelectorAll<HTMLElement>('button, a')].filter((x) => x.checkVisibility()).flatMap((x) => {
  x.scrollIntoView({ block: 'center' });
  const r = x.getBoundingClientRect();
  const met = [-21, 0, 21].every((y) => x.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2 + y)));
  return met ? [] : [`${x.dataset['action'] ?? ''} "${x.textContent}" ${Math.round(r.height)} px`];
}));
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
const good = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join()}`)).toEqual([]);
};

/**
 * The app with the time each event was made. The clock of openDesign gives an event the time the page first looked at it, so a
 * page that gets no turn in the middle of a swipe would see a slow one.
 */
async function openTouch(page: Page, fake = new DesignBackend()): Promise<CDPSession> {
  await page.addInitScript(() => {  // runs before the clock is there
    Object.assign(globalThis, { madeAt: Object.getOwnPropertyDescriptor(Event.prototype, 'timeStamp') });
  });
  await openDesign(page, fake);
  await page.evaluate(() => { Object.defineProperty(Event.prototype, 'timeStamp', (globalThis as unknown as { madeAt: PropertyDescriptor }).madeAt); });
  return page.context().newCDPSession(page);
}
/** How long the finger below is down. */
const SWIPE_MS = 110;
/**
 * A finger that goes from one point to another in ten steps, as the browser itself sees it. A swipe is a fast movement
 * (SWIPE_MAX_MS), so each step carries the time it was made, and all are sent at once: neither a busy page nor a test process
 * that gets no turn between two steps makes it a slow one, or a long press.
 */
async function finger(cdp: CDPSession, from: [number, number], to: [number, number]): Promise<void> {
  const start = Date.now() - SWIPE_MS;
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', ms: number, touchPoints: { x: number; y: number }[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints, timestamp: (start + ms) / 1000 });
  const steps = Array.from({ length: 10 }, (_, i) => (i + 1) / 10);
  await Promise.all([
    touch('touchStart', 0, [{ x: from[0], y: from[1] }]),
    ...steps.map((s) => touch('touchMove', s * 100, [{ x: from[0] + (to[0] - from[0]) * s, y: from[1] + (to[1] - from[1]) * s }])),
    touch('touchEnd', SWIPE_MS, []),
  ]);
}

test.describe('a finger on the list', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 360, height: 740 }, locale: 'en-GB', timezoneId: TIME_ZONE, reducedMotion: 'reduce' });
  const place = async (page: Page, subject: string) => {
    const b = await row(page, subject).boundingBox();
    if (!b) throw new Error(`no row ${subject}`);
    return { ...b, middle: b.y + b.height / 2 };
  };

  /** Where each finger came down and how long it stayed, as the page saw it. */
  const fingers = (page: Page) => page.evaluateHandle(() => {
    const seen: { on: string | null; ms: number }[] = [];
    let down = 0;
    addEventListener('pointerdown', (e) => {
      down = e.timeStamp;
      seen.push({ on: (e.target as Element).closest('.inbox-item')?.querySelector<HTMLElement>('.inbox-row')?.dataset['messageId'] ?? null, ms: -1 });
    }, true);
    addEventListener('pointerup', (e) => { (seen.at(-1) as { ms: number }).ms = Math.round(e.timeStamp - down); }, true);
    return seen;
  });
  /**
   * Swipes the row of `subject` from x to x. A request that the host's network lost puts a notice over the list, and the rows go
   * down between the look and the finger (network-change.ts): a finger that did not come down on the row swipes again where
   * the row is now. `between` runs after the first look.
   */
  const swipe = async (page: Page, cdp: CDPSession, seen: Awaited<ReturnType<typeof fingers>>, subject: string, [from, to]: [number, number], rise: number, between?: () => Promise<void>) => {
    const id = await row(page, subject).getAttribute('data-message-id');
    for (let tries = 0; tries < 5; tries++) {
      const b = await place(page, subject);
      if (tries === 0) await between?.();
      await finger(cdp, [b.x + from, b.middle], [b.x + to, b.middle + rise]);
      const last = (await seen.jsonValue()).at(-1);
      // a swipe took the time it says, not the time this machine needed to send it
      if (last?.on === id) return expect(last?.ms).toBe(SWIPE_MS);
    }
    throw new Error(`no finger came down on ${subject}: ${JSON.stringify(await seen.jsonValue())}`);
  };

  test('a swipe archives or toggles read, from the text and from the avatar, and opens nothing', async ({ page }) => {
    const cdp = await openTouch(page);
    const seen = await fingers(page);
    await expect(row(page, SELIN)).toHaveAttribute('data-unread', 'true');
    await swipe(page, cdp, seen, SELIN, [120, 290], 6);
    await expect(row(page, SELIN)).toHaveAttribute('data-unread', 'false');
    await swipe(page, cdp, seen, SELIN, [24, 194], 0);
    await expect(row(page, SELIN)).toHaveAttribute('data-unread', 'true');
    await expect(page.locator('.inbox-select:checked')).toHaveCount(0);
    await swipe(page, cdp, seen, SELIN, [280, 130], -6);
    await expect(row(page, SELIN)).toHaveCount(0);
    await expect(page.locator('.mail-notice')).toBeVisible();
    await expect(page.locator('.workspace')).toHaveAttribute('data-stage', 'list');
    // the next press is an ordinary one once the browser has ended the movement of this one: until then it only ends it
    await expect(async () => {
      if (!await page.locator('#reader-subject').isVisible()) await row(page, 'Contract draft v3').tap({ timeout: 1_000 });
      await expect(page.locator('#reader-subject')).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 10_000 });
  });

  // P22-K2: a request lost to a network change of the host, forced here between the look and the finger
  test('a notice that moves the list does not take the swipe from its row', async ({ page }) => {
    const cdp = await openTouch(page);
    const seen = await fingers(page);
    const { y } = await place(page, SELIN);
    await swipe(page, cdp, seen, SELIN, [120, 290], 6, async () => {
      // lost only from here on: a sync of the app's own would show the notice before the first look
      await page.route((url) => url.pathname.endsWith('/changes'), (route) => route.abort('failed'));
      await page.evaluate(() => void dispatchEvent(new Event('online')));
      await expect(page.locator('.sync-health')).toBeVisible();
    });
    expect((await place(page, SELIN)).y).toBeGreaterThan(y);
    await expect(row(page, SELIN)).toHaveAttribute('data-unread', 'false');
  });

  test('a finger that goes up scrolls the list and changes nothing', async ({ page }) => {
    const cdp = await openTouch(page);
    const unread = await page.locator('.inbox-row[data-unread="true"]').count();
    const b = await place(page, 'Marangoz teklifi geldi');
    await finger(cdp, [b.x + 200, b.middle], [b.x + 180, b.middle - 250]);
    await expect.poll(() => page.locator('.inbox').evaluate((x) => x.scrollTop)).toBeGreaterThan(100);
    await page.locator('.inbox').evaluate((x) => { x.scrollTop = 0; });
    await expect(page.locator('.inbox-row[data-unread="true"]')).toHaveCount(unread);
    await expect(page.locator('.mail-notice')).toHaveCount(0);
  });

  /** A finger that comes down, waits, goes on, waits and is lifted: in the time of this machine, so nothing here depends on being fast. */
  const rests = async (cdp: CDPSession, at: [number, number], ms: number, to?: [number, number], then = 0) => {
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', p?: [number, number]) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [{ x: p[0], y: p[1] }] : [] });
    await touch('touchStart', at);
    await new Promise((res) => setTimeout(res, ms));
    if (to) for (let i = 1; i <= 5; i++) await touch('touchMove', [at[0] + (to[0] - at[0]) * i / 5, at[1] + (to[1] - at[1]) * i / 5]);
    await new Promise((res) => setTimeout(res, then));
    await touch('touchEnd');
  };
  const ticks = (page: Page) => page.locator('.inbox-select:checked');

  test('a long press ticks the row; it opens nothing, selects no text and lets no menu come (P26.09)', async ({ page }) => {
    const cdp = await openTouch(page);
    await page.evaluate(() => {
      Object.assign(globalThis, { menus: [] });
      addEventListener('contextmenu', (e) => setTimeout(() => (globalThis as unknown as { menus: boolean[] }).menus.push(e.defaultPrevented)));
    });
    const b = await place(page, SELIN);
    await rests(cdp, [b.x + 180, b.middle], 800);
    await expect(ticks(page)).toHaveCount(1);
    await expect(row(page, SELIN).locator('xpath=ancestor::li').locator('.inbox-select')).toBeChecked();
    await expect(page.locator('.workspace')).toHaveAttribute('data-stage', 'list');
    expect(await page.evaluate(() => [String(getSelection()), (globalThis as unknown as { menus: boolean[] }).menus.includes(false)])).toEqual(['', false]);
    expect(await row(page, SELIN).evaluate((x) => getComputedStyle(x).userSelect)).toBe('none');
    // from now on a press ticks and unticks
    await row(page, 'Contract draft v3').tap();
    await expect(ticks(page)).toHaveCount(2);
    await row(page, SELIN).tap();
    await row(page, 'Contract draft v3').tap();
    await expect(ticks(page)).toHaveCount(0);
    await expect(page.locator('.workspace')).toHaveAttribute('data-stage', 'list');
  });

  test('a finger that moves after 300 ms, scrolls, or pulls a row to the strip ticks and moves nothing (P26.09)', async ({ page }) => {
    const cdp = await openTouch(page, new DesignBackend(BOXES()).withFolders(pinned(FOLDERS())));
    await page.locator('.list-bar [data-action="boxes"]').tap();
    await page.locator('.tree-item[data-view="all"]').tap(); // enough rows to scroll
    await expect(row(page, 'Contract draft v3')).toBeVisible();
    const all = await page.locator('.inbox-row').count();
    const b = await place(page, 'Contract draft v3');
    await rests(cdp, [b.x + 180, b.middle], 300, [b.x + 210, b.middle], 500);
    await expect(ticks(page)).toHaveCount(0);
    await rests(cdp, [b.x + 180, b.middle], 100, [b.x + 175, b.middle - 90], 600);
    await expect.poll(() => page.locator('.inbox').evaluate((x) => x.scrollTop)).toBeGreaterThan(20);
    await expect(ticks(page)).toHaveCount(0);
    await page.locator('.inbox').evaluate((x) => { x.scrollTop = 0; });
    const strip = await page.locator('[data-strip="uf-1"]').boundingBox();
    if (!strip) throw new Error('no strip');
    await rests(cdp, [b.x + 180, b.middle], 100, [strip.x + strip.width / 2, strip.y + strip.height / 2], 100);
    await expect(page.locator('.drag-card, .move-question, .mail-notice')).toHaveCount(0);
    await expect(ticks(page)).toHaveCount(0);
    expect(await page.locator('.inbox-row').count()).toBeGreaterThanOrEqual(all);
    await expect(page.locator('.workspace')).toHaveAttribute('data-stage', 'list');
  });

  test('the selection, the folders and the question by finger: their sizes, and the keyboard stays away (P26.09)', async ({ page }) => {
    await openTouch(page, new DesignBackend(BOXES()).withFolders(pinned(FOLDERS(), 3)));
    const size = async (selector: string) => {
      const x = await page.locator(selector).first().boundingBox();
      if (!x) throw new Error(`no ${selector}`);
      return [Math.round(x.width), Math.round(x.height)] as const;
    };
    const lower = async (selector: string) => page.locator(selector).evaluate((x) => Math.round(innerHeight - x.getBoundingClientRect().bottom));
    await row(page, 'Kargo').locator('xpath=ancestor::li').locator('.inbox-select-hit').tap();
    expect(await size('.selection-head')).toEqual([360, 60]);
    expect(await size('.selection-head .btn-icon')).toEqual([44, 44]);
    expect((await size('.selection-bar'))[1]).toBeGreaterThanOrEqual(60);
    expect((await size('.selection-bar'))[1]).toBeLessThanOrEqual(62);
    expect((await size('.selection-bar > .btn'))[1]).toBe(48);
    expect(await page.locator('.selection-bar .btn-icon').evaluateAll((all) => all.map((x) => `${x.getBoundingClientRect().width} x ${x.getBoundingClientRect().height}`))).toEqual(Array(4).fill('48 x 48'));
    expect(await small(page, '.selection-bar')).toEqual([]);
    await good(page);

    await page.locator('.selection-bar [data-action="move"]').tap();
    await expect(page.locator('.move-sheet')).toBeVisible();
    await expect(page.locator('.move-sheet input')).not.toBeFocused(); // else its keyboard would lie over the folders
    await expect(page.locator('.move-sheet-card')).toBeFocused();
    expect(await size('.move-sheet-close')).toEqual([44, 44]);
    expect((await size('.move-sheet input'))[1]).toBe(48);
    expect((await size('.move-sheet [data-folder-move="uf-1"]'))[1]).toBe(48);
    const three = await page.locator('.move-sheet [data-role="archive"], .move-sheet [data-role="junk"], .move-sheet [data-role="trash"]').evaluateAll((all) => all.map((x) => x.getBoundingClientRect()).map((r) => [Math.round(r.top), Math.round(r.width), Math.round(r.height)]));
    expect(three).toHaveLength(3);
    expect(new Set(three.map(([top]) => top)).size).toBe(1);
    expect(Math.max(...three.map(([, w]) => w ?? 0)) - Math.min(...three.map(([, w]) => w ?? 0))).toBeLessThanOrEqual(1);
    expect(three.map(([, , h]) => h)).toEqual([48, 48, 48]);
    expect([(await size('.move-sheet'))[0], await lower('.move-sheet')]).toEqual([360, 0]);
    expect((await size('.move-sheet'))[1]).toBeLessThanOrEqual(740 * 0.92);
    await good(page);

    await page.locator('[data-folder-move="uf-4"]').tap();
    const panel = page.locator('.move-question');
    await expect(panel).toBeVisible();
    await expect(page.locator('#workspace-list-title')).toBeFocused();
    expect([(await size('.move-question'))[0], await lower('.move-question')]).toEqual([360, 0]);
    for (const option of await page.locator('.move-option').all()) expect((await option.boundingBox())?.height).toBeGreaterThanOrEqual(60);
    // the list over it still scrolls, and a message opens
    await page.locator('.inbox').evaluate((x) => { x.scrollTop = 40; });
    await page.locator('.move-option').nth(1).tap();
    await expect(panel.locator('.move-more')).toBeVisible();
    expect(await page.locator('.move-apply > .btn').evaluate((x) => { const r = x.getBoundingClientRect(); const p = x.closest('.move-question')?.getBoundingClientRect(); return [Math.round(r.width) >= (p?.width ?? 0) - 42, r.height >= 48, Math.round((p?.bottom ?? 0) - r.bottom)]; })).toEqual([true, true, 12]);
    expect(await small(page, '.move-question')).toEqual([]);
    await good(page);
    await page.locator('[data-action="move-apply"]').scrollIntoViewIfNeeded();
  });
});

for (const [locale, name] of LANGUAGES) {
  test.describe(`360 px, ${name}`, () => {
    test.use({ viewport: { width: 360, height: 740 }, locale, timezoneId: TIME_ZONE, reducedMotion: 'reduce' });

    test('the bar is one row, the placeholder of the search is whole', async ({ page }) => {
      await openDesign(page, new DesignBackend());
      const tops = await page.locator('.list-bar > .btn').evaluateAll((all) => all.map((x) => x.getBoundingClientRect().top));
      expect(tops).toHaveLength(3);
      expect(new Set(tops).size).toBe(1);
      expect(await lines(page, '.list-bar > .btn')).toEqual([1, 1, 1]);
      await page.locator('.list-bar [data-action="search-open"]').click();
      const [room, needs] = await page.locator('#mail-search-text').evaluate((x: HTMLInputElement) => {
        const s = getComputedStyle(x);
        const pen = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D;
        pen.font = s.font;
        return [x.clientWidth - Number.parseFloat(s.paddingInlineStart) - Number.parseFloat(s.paddingInlineEnd), pen.measureText(x.placeholder).width];
      });
      expect(room).toBeGreaterThanOrEqual(needs as number);
      // the button that empties the field has its room back
      await page.locator('#mail-search-text').fill('Konu');
      const clear = await page.locator('[data-action="search-clear"]').boundingBox();
      const field = await page.locator('#mail-search-text').boundingBox();
      const end = await page.locator('#mail-search-text').evaluate((x) => Number.parseFloat(getComputedStyle(x).paddingInlineEnd));
      expect((field?.x ?? 0) + (field?.width ?? 0) - end).toBeLessThanOrEqual((clear?.x ?? 0) + 1);
    });

    test('the head of an older message: each address on one line, the date under them', async ({ page }) => {
      await openDesign(page, new DesignBackend());
      await row(page, 'Marangoz teklifi geldi').click();
      await expect(page.locator('.reader-date')).toBeVisible();
      expect(await lines(page, '.reader-from .reader-address')).toEqual([1]);
      expect(await lines(page, '.reader-to > *')).not.toContain(2);
      const [who, date] = await Promise.all(['.reader-to', '.reader-date'].map((s) => page.locator(s).boundingBox()));
      expect(date?.y).toBeGreaterThanOrEqual((who?.y ?? 0) + (who?.height ?? 0));
      expect(date?.x).toBeCloseTo(who?.x ?? 0, 0);
      expect(await sideways(page)).toBeLessThanOrEqual(0);
      await good(page);
    });

    test('the shortcuts: whole words, each with a place of its own for the finger', async ({ page }) => {
      await page.goto(`/e2e/harness/settings.html?page=reading&locale=${name}`);
      await page.locator('[data-settings-page="reading"]').click();
      await page.locator('[data-action="shortcuts"]').click();
      await expect(page.locator('.shortcut-settings-table')).toBeVisible();
      expect(new Set(await lines(page, '.shortcut-actions .btn'))).toEqual(new Set([1]));
      expect(await small(page, '.shortcut-settings-table')).toEqual([]);
      expect(await page.locator('.dialog').evaluate((x) => x.scrollWidth - x.clientWidth)).toBe(0);
      await good(page);
    });

    test('a mailbox that needs a sign-in: every button of the form is 44 px high; "Not now" gives the focus back', async ({ page }) => {
      const boxes = BOXES();
      boxes[1] = { ...boxes[1] as (typeof boxes)[number], state: 'auth_required', mails: [] };
      await openDesign(page, new DesignBackend(boxes));
      const offer = page.locator('.list-notice [data-action="mailbox-reconnect"]');
      expect(await small(page, '.list-notice[data-problem="sign-in"]')).toEqual([]);
      await offer.click();
      await expect(page.locator('.list-notice .secret-field input')).toBeFocused();
      expect(await small(page, '.list-notice[data-problem="sign-in"]')).toEqual([]);
      await good(page);
      await page.locator('.list-notice .mailbox-reconnect > .btn-quiet').click();
      await expect(offer).toBeFocused();
    });

    test('Add account: the name of the server is whole', async ({ page }) => {
      await page.goto(`/e2e/harness/auth.html?state=onboarding-add&locale=${name}`);
      await expect(page.locator('.server-id > span')).toBeVisible({ timeout: 20_000 });
      expect(await page.locator('.server-id > span').evaluate((x) => x.scrollHeight <= x.clientHeight + 1 && x.scrollWidth <= x.clientWidth)).toBe(true);
      expect(await lines(page, '.server-id > span')).toEqual([1]);
      expect(await sideways(page)).toBeLessThanOrEqual(0);
      expect(await small(page, '.auth-top')).toEqual([]);
    });
  });
}

for (const [locale, name] of LANGUAGES) {
  for (const width of [360, 390]) {
    for (const [textScale, dir] of [[1, 'ltr'], [2, 'ltr'], [1, 'rtl']] as const) {
      test.describe(`the boxes at ${width} px, ${name}, text size ${textScale}, ${dir}`, () => {
        test.use({ viewport: { width, height: 740 }, locale, timezoneId: TIME_ZONE, reducedMotion: 'reduce' });

        test('nothing is cut or overlaps, and a finger meets every control', async ({ page }) => {
          const boxes = BOXES();
          boxes[1] = { ...boxes[1] as (typeof boxes)[number], state: 'auth_required', mails: [] };
          await openDesign(page, new DesignBackend(boxes), textScale === 1 ? {} : { v: 1, textScale });
          await page.evaluate((d) => { document.documentElement.dir = d; }, dir);
          await page.locator('.list-bar [data-action="boxes"]').click();
          const sidebar = page.locator('.workspace-sidebar');
          await expect(sidebar.locator('.tree-item[aria-current="page"]')).toBeFocused();
          await expect(sidebar.locator('.sidebar-compose')).toHaveCount(0);
          const head = await sidebar.locator('.sidebar-head').evaluate((el) => [...el.querySelectorAll<HTMLElement>('.wordmark, button')].map((x) => {
            const r = x.getBoundingClientRect();
            return { what: x.dataset['action'] ?? 'name', start: document.documentElement.dir === 'rtl' ? innerWidth - r.right : r.left, end: document.documentElement.dir === 'rtl' ? innerWidth - r.left : r.right, middle: r.top + r.height / 2, top: r.top, bottom: r.bottom, cut: x.scrollWidth > x.clientWidth };
          }));
          expect(head.map((x) => x.what)).toEqual(['name', 'search-open', 'compose', 'boxes-close']);
          expect(head.filter((x) => x.cut)).toEqual([]);
          if (textScale === 1) for (const x of head) expect(x.middle, x.what).toBeCloseTo(head[0]?.middle ?? 0, 0);
          for (const [i, x] of head.entries()) {
            const next = head[i + 1];
            if (next) expect(next.start >= x.end - 0.5 || next.top >= x.bottom - 0.5, `${next.what} after ${x.what}`).toBe(true);
            expect(x.end).toBeLessThanOrEqual(width);
          }
          const controls = await sidebar.locator('button').evaluateAll((all) => all.filter((x) => x.checkVisibility()).map((x) => {
            const r = x.getBoundingClientRect();
            return [x.dataset['action'] ?? x.textContent ?? '', r.width, r.height] as const;
          }));
          expect(controls.length).toBeGreaterThan(15);
          expect(controls.filter(([, w, h]) => w < 44 || h < 44)).toEqual([]);
          expect(await small(page, '.workspace-sidebar')).toEqual([]);
          // the foot stands under the tree, whatever is scrolled, with a line above it
          const foot = sidebar.locator('.sidebar-foot');
          for (const to of [0, 100_000]) {
            await sidebar.locator('.sidebar-scroll').evaluate((el, top) => { el.scrollTop = top; }, to);
            const b = await foot.boundingBox();
            expect((b?.y ?? 0) + (b?.height ?? 0)).toBe(740);
          }
          expect(await foot.evaluate((el) => getComputedStyle(el).borderBlockStartWidth)).toBe('1px');
          await expect(sidebar.locator('[data-section="accounts"] [data-state="auth_required"] .tree-state')).toBeInViewport({ ratio: 1 });
          expect(await sideways(page)).toBeLessThanOrEqual(0);
          await good(page);
          await sidebar.locator('[data-action="boxes-close"]').click();
          await expect(page.locator('#workspace-list-title')).toBeFocused();
        });
      });
    }
  }
}

test('Escape closes the details of the sync first, then the boxes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openDesign(page, new DesignBackend());
  await page.locator('.list-bar [data-action="boxes"]').click();
  // plain text until the state of the sync was read: only then it opens something
  await page.locator('button.account-row').first().click();
  await expect(page.locator('[role="dialog"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await expect(page.locator('.workspace')).toHaveAttribute('data-stage', 'nav');
  await expect(page.locator('.account-row').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.workspace')).toHaveAttribute('data-stage', 'list');
});

for (const [width, height] of [[1440, 900], [768, 1024]] as const) {
  test(`the tooltip of Settings stays on the page at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openDesign(page, new DesignBackend());
    if (width < 1024) await page.locator('[data-action="toggle-sidebar"]').click();
    await page.locator('.sidebar-foot [data-action="settings"]').hover();
    const tip = page.locator('.sidebar-foot .tooltip');
    await expect(tip).toBeVisible();
    await expect(tip).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
    // the pointer reaches the text without losing it
    await tip.hover();
    await expect(tip).toBeVisible();
  });
}

test('a keyboard laid over the page: the bar of the composer stands on it, the text keeps its room', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openDesign(page, new DesignBackend());
  await page.locator('.list-bar [data-action="compose"]').click();
  await expect(page.locator('.composer-actions')).toBeVisible();
  // what Safari on iOS reports; Chromium has no keyboard to show here
  await page.evaluate(() => {
    const seen = visualViewport as VisualViewport;
    Object.defineProperty(seen, 'height', { configurable: true, value: 508 });
    seen.dispatchEvent(new Event('resize'));
  });
  await expect.poll(async () => {
    const b = await page.locator('.composer-actions').boundingBox();
    return Math.round((b?.y ?? 0) + (b?.height ?? 0));
  }).toBe(508);
  expect((await page.locator('.composer-head').boundingBox())?.y).toBeGreaterThanOrEqual(0);
  expect((await page.locator('.composer-scroll').boundingBox())?.height).toBeGreaterThan(200);
});

test('the page asks the browser to shrink it for the on-screen keyboard', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute('content', /interactive-widget=resizes-content/);
});

// P26.13: the editor of a filter on a phone. A refused value and its reason stand whole between the head and the foot, also over a
// keyboard that is laid over the page; an existing folder opens at its filter, on what opens no keyboard.
for (const [locale, name] of LANGUAGES) {
  for (const [width, height, textScale, keyboard] of [[390, 844, 1, 0], [390, 844, 1, 344], [390, 844, 2, 0], [390, 844, 2, 344], [360, 640, 1, 0], [360, 640, 1, 260], [360, 640, 2, 0], [360, 640, 2, 260]] as const) {
    test.describe(`the editor of a filter at ${width} × ${height} px, ${name}, text size ${textScale}, keyboard ${keyboard} px`, () => {
      test.use({ hasTouch: true, isMobile: true, viewport: { width, height }, locale, timezoneId: TIME_ZONE, reducedMotion: 'reduce' });

      test('a refused value and its reason are in view; the folder opens at its filter (P26.13)', async ({ page }) => {
        await openDesign(page, new DesignBackend(BOXES()).withFolders(FOLDERS()), textScale === 1 ? {} : { v: 1, textScale });
        const open = async (id: string) => {
          await page.locator('.list-bar [data-action="boxes"]').tap();
          await page.locator(`[data-user-folder="${id}"]`).tap();
          await page.locator('[data-action="filter-line"], [data-action="add-filter"]').first().tap();
          await expect(page.locator('.folder-editor')).toBeVisible();
        };
        /** How far each stands inside the part between head and foot; negative: cut. */
        const room = (selectors: string[]) => page.evaluate((all) => {
          const at = (s: string) => document.querySelector(`.folder-editor ${s}`)?.getBoundingClientRect() ?? new DOMRect(0, -9999);
          const [top, bottom] = [document.querySelector('.folder-editor > h2')?.getBoundingClientRect().bottom ?? 0, at('.dialog-actions').top];
          return all.map((s) => [s, Math.floor(at(s).top - top + 0.5), Math.floor(bottom - at(s).bottom + 0.5)] as const).filter(([, a, b]) => a < 0 || b < 0);
        }, selectors);
        /** Also once the numbers of the preview are there: they can make the foot higher. */
        const inView = async (when: string) => {
          await expect(page.locator('.folder-editor .preview-row').first()).toBeAttached();
          await expect.poll(() => room(['.value-input', '.filter-wrong']), { message: when }).toEqual([]);
          await page.waitForTimeout(400);
          expect(await room(['.value-input', '.filter-wrong']), when).toEqual([]);
        };
        await open('uf-4'); // without a filter
        await expect(page.locator('.value-input')).toBeFocused();
        expect(await room(['.folder-editor-heading', '.value-input'])).toEqual([]);
        await page.locator('[data-action="folder-close"]').tap();
        await open('uf-1');
        await expect(page.locator('[data-action="add-value"]')).toBeFocused();
        expect(await room(['.folder-editor-heading'])).toEqual([]);

        await page.locator('[data-action="add-value"]').tap();
        const field = page.locator('.value-input');
        await expect(field).toBeFocused();
        const lay = (px: number) => page.evaluate((left) => { // what Safari on iOS reports
          const seen = visualViewport as VisualViewport;
          Object.defineProperty(seen, 'height', { configurable: true, value: left });
          seen.dispatchEvent(new Event('resize'));
        }, height - px);
        await lay(keyboard);
        const foot = () => page.locator('.folder-editor > .dialog-actions').evaluate((x) => Math.round(x.getBoundingClientRect().bottom));
        await expect.poll(foot).toBe(height - keyboard);
        await field.fill('Dogan@ornek');
        const scroll = page.locator('.folder-editor-scroll');
        await scroll.evaluate((x) => { x.scrollTop = 0; });
        await page.keyboard.press('Enter');
        await expect(page.locator('.filter-wrong')).toBeVisible();
        await inView('Enter');
        await scroll.evaluate((x) => { x.scrollTop = x.scrollHeight; });
        await page.locator('[data-action="folder-save"]').tap();
        await expect(field).toBeFocused();
        await inView('Save');
        // the keyboard goes and comes back while the reason stands there
        await lay(0);
        await expect.poll(foot).toBe(height);
        await lay(keyboard);
        await expect.poll(foot).toBe(height - keyboard);
        await inView('the keyboard came');
        expect(await small(page, '.folder-editor .filter-cards')).toEqual([]);
        expect(await sideways(page)).toBeLessThanOrEqual(0);
        await good(page);
      });
    });
  }
}
