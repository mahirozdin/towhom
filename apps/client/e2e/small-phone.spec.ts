// SPDX-License-Identifier: AGPL-3.0-only
// P22.46 — writing on a small phone and with the largest text (docs/development/live-mvp/p22-walk-3.md), in the shipped app,
// because only a browser has line breaks and heights. The keyboard is a lower window, as Chrome on Android makes it; for
// Safari on iOS, which lays it over the page, the visualViewport reports it. Expected, from docs/product/ux.md "Phone":
//   * with the keyboard open the line being written is on screen, whatever notice stands below: a send, two waiting ones, a
//     scheduled message, a chosen send time; also with the phone turned and at text size 2; Undo stays in reach;
//   * the head of the composer keeps its height when the draft is saved, and Undo of a send is seen at text size 2;
//   * no word is broken into letters, no menu leaves the screen, an ordinary address stays on its line;
//   * the marked suggestion, the Search button of the filters and the search button of the sidebar are on screen;
//   * the folders of a move (P26.09): with the keyboard open, or the phone turned to 320 px, the search and one result are on screen; the question
//     after it at 360 × 640 with text size 2 has its button on screen while its middle scrolls;
//   * the settings of a mailbox end with their page; a finger leaves no tooltip behind.
import { expect, type Locator, type Page, type TestInfo } from '@playwright/test';
import { BOXES, DesignBackend, EIGHT_FOLDERS, TIME_ZONE, openDesign, row } from './design-support';
import { test } from './network-change';

const LARGEST = { v: 1, textScale: 2 };
const EN = { locale: 'en-GB', colorScheme: 'dark', timezoneId: TIME_ZONE, reducedMotion: 'reduce' } as const;
const TR = { locale: 'tr-TR', colorScheme: 'light', timezoneId: TIME_ZONE, reducedMotion: 'reduce' } as const;
const PHONE = { width: 360, height: 640 };
const KEYBOARD = { width: 360, height: 340 };

const picture = async (page: Page, info: TestInfo, name: string) => { await page.screenshot({ path: info.outputPath(`${name}.png`) }); };
/** Safari on iOS: the page keeps its height, only the visible part gets smaller. */
const overlay = (page: Page, height: number) => page.evaluate((value) => {
  const seen = visualViewport as VisualViewport;
  Object.defineProperty(seen, 'height', { configurable: true, value });
  seen.dispatchEvent(new Event('resize'));
}, height);
const compose = async (page: Page) => {
  await page.locator('.list-bar [data-action="compose"]').click();
  await expect(page.locator('#composer-body')).toBeVisible();
};
/** Writes and sends a message to somebody new. */
const send = async (page: Page, subject: string, over = false) => {
  if (!over) await compose(page);
  await page.locator('#composer-to').fill('ayse.demirtas@posta.example,');
  await page.locator('#composer-subject').fill(subject);
  await page.locator('#composer-body').fill('Merhaba');
  await page.locator('[data-action="send"]').click();
  const confirm = page.locator('[data-action="confirm-send"]');
  await expect.poll(async () => await confirm.isVisible() || await page.locator('form.composer').count() === 0).toBe(true);
  if (await confirm.isVisible()) await confirm.click();
  await expect(page.locator('form.composer')).toHaveCount(0);
};
/** How much of the last written line is on screen (px), and how high the visible part of the scrolling form is. */
const writing = (page: Page, bottom = 0) => page.evaluate((end) => {
  const box = (s: string) => (document.querySelector(s) as HTMLElement).getBoundingClientRect();
  const text = document.querySelector('#composer-body') as HTMLTextAreaElement;
  const style = getComputedStyle(text);
  const line = Number.parseFloat(style.lineHeight);
  const scroll = box('.composer-scroll');
  const low = Math.min(scroll.bottom, end || innerHeight);
  const last = text.getBoundingClientRect().top + Number.parseFloat(style.paddingTop) + line * text.value.split('\n').length;
  return { line: Math.round(100 * (Math.min(last, low) - Math.max(last - line, scroll.top)) / line), room: Math.round(low - scroll.top) };
}, bottom);
const LINES = Array.from({ length: 9 }, (_, i) => `satır ${i + 1}`).join('\n');
/** Types at the end of a longer text and expects to see it. */
const seesWhatItWrites = async (page: Page, bottom = 0) => {
  const text = page.locator('#composer-body');
  await text.fill(LINES);
  await text.press('Control+End');
  await page.keyboard.type(' x');
  await expect.poll(async () => (await writing(page, bottom)).line).toBeGreaterThanOrEqual(85); // the browser scrolls to the letters, not to the space between lines
  expect((await writing(page, bottom)).room).toBeGreaterThanOrEqual(64);
};
const fits = async (at: Locator) => { await expect(at).toBeInViewport({ ratio: 1 }); };
/** Words of a menu that take more than one line. */
const brokenWords = (page: Page) => page.locator('.menu .menu-text').evaluateAll((all) => all.flatMap((x) => {
  const node = x.firstChild as Text;
  return [...node.data.matchAll(/\S+/g)].flatMap((m) => {
    const range = document.createRange();
    range.setStart(node, m.index);
    range.setEnd(node, m.index + m[0].length);
    const tops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
    return tops.size > 1 ? [m[0]] : [];
  });
}));
const wordsWhole = (page: Page, selector: string) => page.locator(selector).evaluateAll((all) => all.flatMap((x) => {
  const out: string[] = [];
  const texts = document.createTreeWalker(x, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode() as Text | null; node; node = texts.nextNode() as Text | null) {
    for (const m of node.data.matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      if (new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1) out.push(m[0]);
    }
  }
  return out;
}));
const insideScreen = (page: Page, selector: string) => page.locator(selector).evaluate((x) => {
  const r = x.getBoundingClientRect();
  return r.left >= -1 && r.right <= innerWidth + 1 && r.top >= -1 && r.bottom <= innerHeight + 1;
});

for (const [name, look, size, low] of [['360 px, EN, dark', EN, PHONE, 340], ['390 px, TR, light', TR, { width: 390, height: 844 }, 420]] as const) {
  test.describe(name, () => {
    test.use({ ...look, viewport: size });

    test('the notice of a send leaves the text its place while the keyboard is open', async ({ page }, info) => {
      await openDesign(page, new DesignBackend());
      await send(page, 'Sergi duvarı');
      await compose(page);
      await page.setViewportSize({ width: size.width, height: low });
      await seesWhatItWrites(page);
      await picture(page, info, 'one');
      expect((await writing(page)).room).toBeGreaterThanOrEqual(120); // four lines and more, not two
      await fits(page.locator('[data-action="undo-send"]'));
      await expect(page.locator('.outgoing-state')).toBeVisible();
      // without the keyboard the whole notice is back
      await page.setViewportSize(size);
      await expect(page.locator('.outgoing-about')).toBeVisible();
      await expect(page.locator('[data-part="keep-open"]')).toBeVisible();
    });

    test('two sends that wait for the connection leave the text its place', async ({ page }, info) => {
      const fake = new DesignBackend();
      await openDesign(page, fake);
      fake.online = false;
      await page.context().setOffline(true);
      await send(page, 'Sergi duvarı');
      await send(page, 'Cuma teslimi');
      await compose(page);
      await page.setViewportSize({ width: size.width, height: low });
      await seesWhatItWrites(page);
      await picture(page, info, 'two');
      await expect(page.locator('.outgoing-list > li').filter({ visible: true })).toHaveCount(1);
      await fits(page.locator('[data-action="undo-send"]').first());
      // the list is whole again where nothing is written
      await page.locator('[data-action="composer-close"]').click();
      await expect(page.locator('.outgoing-list > li').filter({ visible: true })).toHaveCount(2);
    });

    test('the notice of a scheduled message is one line while somebody is chosen', async ({ page }, info) => {
      await openDesign(page, new DesignBackend());
      await compose(page);
      await page.locator('#composer-to').fill('ayse.demirtas@posta.example,');
      await page.locator('#composer-subject').fill('Sergi');
      await page.locator('#composer-body').fill('Merhaba');
      await page.locator('[data-action="schedule-open"]').click();
      await page.locator('[data-send-time="nextWeek"]').click();
      await page.locator('[data-action="schedule-send"]').click();
      const confirm = page.locator('[data-action="confirm-send"]');
      await expect(confirm.or(page.locator('.mail-notice'))).toBeVisible();
      if (await confirm.isVisible()) await confirm.click();
      await expect(page.locator('.mail-notice')).toBeVisible();
      await compose(page);
      await page.setViewportSize({ width: size.width, height: low });
      await page.locator('#composer-to').pressSequentially('a');
      await expect(page.locator('.recipient-suggestions > li').first()).toBeVisible();
      await picture(page, info, 'scheduled');
      await fits(page.locator('#composer-to'));
      await fits(page.locator('[data-action="show-scheduled"]'));
      const text = page.locator('.mail-notice-text');
      expect(await text.evaluate((x) => Math.round(x.clientHeight / Number.parseFloat(getComputedStyle(x).lineHeight)))).toBe(1);
      await page.keyboard.press('Escape');
      await seesWhatItWrites(page);
    });
  });
}

test.describe('a keyboard laid over the page (Safari on iOS)', () => {
  test.use({ ...TR, viewport: { width: 375, height: 667 } });
  test('the notice of a send gives way there too, and comes back', async ({ page }, info) => {
    await openDesign(page, new DesignBackend());
    await send(page, 'Sergi duvarı');
    await compose(page);
    await overlay(page, 407);
    await seesWhatItWrites(page, 407);
    await picture(page, info, 'ios');
    await expect(page.locator('.outgoing-about')).toBeHidden();
    await fits(page.locator('[data-action="undo-send"]'));
    await overlay(page, 667);
    await expect(page.locator('.outgoing-about')).toBeVisible();
  });
});

test.describe('the phone turned', () => {
  test.use({ ...EN, viewport: PHONE });
  for (const [width, height] of [[640, 170], [740, 170], [844, 190]] as const) {
    test(`the line being written is on screen at ${width} x ${height}`, async ({ page }, info) => {
      await openDesign(page, new DesignBackend());
      await compose(page);
      await page.locator('#composer-body').fill('Merhaba');
      await page.setViewportSize({ width, height });
      await seesWhatItWrites(page);
      await picture(page, info, 'turned');
      // the bar is one row, and Send can be reached
      await expect(page.locator('.composer-format')).toBeHidden();
      await expect(page.locator('[data-action="send"]')).toBeInViewport({ ratio: 0.9 });
    });
  }
  test('with a keyboard laid over the page', async ({ page }) => {
    await openDesign(page, new DesignBackend());
    await compose(page);
    await page.setViewportSize({ width: 667, height: 375 });
    await overlay(page, 180);
    await seesWhatItWrites(page, 180);
    await expect(page.locator('.composer-format')).toBeHidden();
  });
});

test.describe('text size 2 on a small phone', () => {
  test.use({ ...TR, viewport: PHONE });

  test('with a send time chosen the message can still be written', async ({ page }, info) => {
    await openDesign(page, new DesignBackend(), LARGEST);
    await compose(page);
    await page.locator('#composer-body').fill('Merhaba');
    await page.locator('[data-action="schedule-open"]').click();
    await page.locator('[data-send-time="tomorrow"]').click();
    await expect(page.locator('[data-part="schedule"]')).toBeVisible();
    await page.setViewportSize(KEYBOARD);
    await seesWhatItWrites(page);
    await picture(page, info, 'schedule');
  });

  test('the head of the composer keeps its height when the draft is saved', async ({ page }, info) => {
    await openDesign(page, new DesignBackend(), LARGEST);
    await compose(page);
    const [head, sends] = [page.locator('.composer-head'), page.locator('[data-action="send"]')];
    const before = [(await head.boundingBox())?.height, (await sends.boundingBox())?.y];
    await page.locator('#composer-body').fill('Merhaba');
    await expect(page.locator('.composer-hint')).toBeVisible({ timeout: 15_000 });
    await picture(page, info, 'head');
    expect([(await head.boundingBox())?.height, (await sends.boundingBox())?.y]).toEqual(before);
    await fits(sends);
    await expect(page.locator('#composer-title')).toHaveAttribute('title', 'Yeni ileti');
  });

  test('Undo of a send is on screen; with the keyboard open the text keeps its place', async ({ page }, info) => {
    await openDesign(page, new DesignBackend(), LARGEST);
    await send(page, 'Sergi duvarı');
    await expect(page.locator('[data-action="undo-send"]')).toBeInViewport({ ratio: 1 });
    await picture(page, info, 'undo');
    await compose(page);
    await page.setViewportSize(KEYBOARD);
    await seesWhatItWrites(page);
    await picture(page, info, 'undo-keyboard');
    await expect(page.locator('[data-action="undo-send"]')).toBeInViewport({ ratio: 0.9 });
  });

  test('the big headings of the Gmail steps and the theme cards break no word', async ({ page }, info) => {
    await page.goto('/e2e/harness/auth.html?state=onboarding&locale=tr&textScale=2');
    await expect(page.locator('.onboarding h1')).toBeVisible({ timeout: 20_000 });
    expect(await wordsWhole(page, '.onboarding h1')).toEqual([]);
    await page.locator('[data-preset="gmail"]').first().click();
    const address = page.locator('.onboarding input[type="email"]');
    if (await address.count() > 0) {
      await address.fill('deniz@gmail.example');
      await page.keyboard.press('Enter');
    }
    for (let i = 0; i < 2; i++) {
      await page.waitForTimeout(300);
      await picture(page, info, `gmail-${i}`);
      expect(await wordsWhole(page, '.onboarding h1')).toEqual([]);
      const next = page.locator('[data-action="onboarding-next"], .onboarding-form [type="submit"]').first();
      if (i === 0 && await next.isVisible()) await next.click();
    }
    await page.goto('/e2e/harness/settings.html?page=appearance&locale=tr&textScale=2');
    await page.locator('[data-settings-page="appearance"]').click();
    await expect(page.locator('.choice-cards').first()).toBeVisible();
    await picture(page, info, 'cards');
    expect(await wordsWhole(page, '.choice-card > span:last-child')).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });
});

for (const [width, height] of [[360, 640], [820, 1180]] as const) {
  test.describe(`the times at text size 2, ${width} px`, () => {
    test.use({ ...TR, viewport: { width, height } });
    test('every word is whole and the menu is on the screen: snooze and send later', async ({ page }, info) => {
      await openDesign(page, new DesignBackend(), LARGEST);
      await page.locator(width < 640 ? '.list-bar [data-action="compose"]' : '[data-action="compose"] >> visible=true').first().click();
      await page.locator('#composer-body').fill('Merhaba');
      await page.locator('[data-action="schedule-open"]').click();
      await expect(page.locator('.menu')).toBeVisible();
      await picture(page, info, 'schedule');
      expect(await brokenWords(page)).toEqual([]);
      expect(await insideScreen(page, '.menu')).toBe(true);
      await page.keyboard.press('Escape');
      await page.locator('[data-action="composer-close"]').click();
      await row(page, 'Marangoz teklifi geldi').click();
      await page.locator('.reader-bar [data-action="snooze"], .mail-detail [data-action="snooze"]').first().click();
      await expect(page.locator('.menu')).toBeVisible();
      await picture(page, info, 'snooze');
      expect(await brokenWords(page)).toEqual([]);
      expect(await insideScreen(page, '.menu')).toBe(true);
    });
  });
}

test.describe('the marked suggestion', () => {
  test.use({ ...TR, viewport: { width: 390, height: 420 } });
  test('is on screen, wherever the arrow keys go', async ({ page }, info) => {
    await openDesign(page, new DesignBackend());
    await compose(page);
    await page.locator('#composer-to').pressSequentially('a');
    const all = page.locator('.recipient-suggestions > li');
    await expect(all.first()).toBeVisible();
    const count = await all.count();
    expect(count).toBeGreaterThan(3);
    for (let i = 0; i <= count; i++) {
      await page.keyboard.press('ArrowDown');
      await fits(page.locator('.recipient-suggestions > [aria-selected="true"]'));
    }
    await picture(page, info, 'marked');
  });
});

test.describe('an ordinary address', () => {
  test.use({ ...EN, viewport: PHONE });
  const oneLine = (page: Page, selector: string) => page.locator(selector).filter({ visible: true }).evaluateAll((all) => all.map((x) => {
    const range = document.createRange();
    range.selectNodeContents(x);
    // the dot of a mailbox stands a little lower than its name
    const tops: number[] = [];
    for (const r of range.getClientRects()) if (!tops.some((y) => Math.abs(y - r.top) < 8)) tops.push(r.top);
    return [x.textContent, tops.length];
  }));
  test('stays on its line in a conversation and in the suggestions', async ({ page }, info) => {
    const boxes = BOXES();
    const work = boxes[0]?.mails ?? [];
    for (const i of [1, 3]) work[i] = { ...work[i] as (typeof work)[number], thread: 't-contract' };
    await openDesign(page, new DesignBackend(boxes));
    await row(page, 'Contract draft v3').click();
    await page.locator('.reader-collapsed').first().click();
    await expect(page.locator('.reader-head:has(.reader-own) .reader-to').first()).toBeVisible();
    await picture(page, info, 'conversation');
    for (const [text, lines] of await oneLine(page, '.reader-from .reader-address, .reader-to > span')) expect([text, lines]).toEqual([text, 1]);
    // the line lies under the buttons, and they are met by the finger
    for (const button of await page.locator('.reader-own button').all()) {
      expect(await button.evaluate((x) => {
        const r = x.getBoundingClientRect();
        return [2, r.height - 2].every((y) => x.contains(document.elementFromPoint(r.left + r.width / 2, r.top + y)));
      })).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await page.locator('[data-action="back"], [data-action="reader-back"]').first().click();
    await compose(page);
    await page.locator('#composer-to').pressSequentially('mar');
    await expect(page.locator('.recipient-suggestions > li').first()).toBeVisible();
    await picture(page, info, 'suggestions');
    for (const [text, lines] of await oneLine(page, '.recipient-address')) expect([text, lines]).toEqual([text, 1]);
  });
});

for (const [width, height] of [[390, 844], [820, 1180], [1180, 820]] as const) {
  test.describe(`the filters of the search at ${width} px`, () => {
    test.use({ ...TR, viewport: { width, height } });
    test('the Search button is whole on screen, and no field lies hidden under it', async ({ page }, info) => {
      await openDesign(page, new DesignBackend());
      await page.keyboard.press('/');
      await page.locator('[data-action="search-filters"]').click();
      const done = page.locator('.mail-search-done');
      await picture(page, info, 'filters');
      const seen = () => done.evaluate((x) => {
        const a = x.getBoundingClientRect();
        return a.bottom <= innerHeight && x.contains(document.elementFromPoint(a.left + a.width / 2, a.bottom - 4));
      });
      expect(await seen()).toBe(true);
      for (const field of await page.locator('.mail-search-filters :is(input, select):enabled').all()) {
        await field.focus();
        expect(await field.evaluate((x) => {
          const r = x.getBoundingClientRect();
          return x.contains(document.elementFromPoint(r.left + r.width / 2, r.bottom - 3)) || x.closest('label')?.contains(document.elementFromPoint(r.left + r.width / 2, r.bottom - 3));
        }), await field.evaluate((x) => x.outerHTML)).toBe(true);
        expect(await seen()).toBe(true);
      }
    });
  });
}

for (const [name, look] of [['EN', EN], ['TR', TR]] as const) {
  test.describe(`moving on a small phone, ${name} (P26.09)`, () => {
    test.use({ ...look, viewport: PHONE });
    const sheet = async (page: Page, textScale = 1) => {
      await openDesign(page, new DesignBackend(BOXES()).withFolders(EIGHT_FOLDERS()), { v: 1, textScale });
      await page.locator('.mail-list li input[type="checkbox"]').first().click({ force: true });
      await page.locator('.selection-bar [data-action="move"]').click();
      await expect(page.locator('.move-sheet')).toBeVisible();
    };
    for (const textScale of [1, 2]) {
      test(`the keyboard over the folders, the phone turned, text size ${textScale}`, async ({ page }, info) => {
        await sheet(page, textScale);
        for (const [width, height, over] of [[KEYBOARD.width, KEYBOARD.height, 0], [568, 320, 0], [360, 640, 340]] as const) {
          await page.setViewportSize({ width, height });
          if (over > 0) await overlay(page, over);
          const field = page.locator('.move-sheet input');
          await field.fill('fat');
          const bottom = over || height;
          for (const at of [field, page.locator('.move-sheet [data-folder-move="uf-2"]')]) {
            await expect.poll(async () => {
              const b = await at.boundingBox();
              return b !== null && b.y >= 0 && b.y + b.height <= bottom + 0.5;
            }, `${width} x ${height}, ${over}`).toBe(true);
            expect(await at.evaluate((x) => { const r = x.getBoundingClientRect(); return x.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); })).toBe(true);
          }
          await field.fill('');
          await picture(page, info, `folders-${width}-${height}-${over}-${textScale}`);
        }
      });
    }

    for (const [width, height] of [[360, 640], [390, 844]] as const) {
      test(`the question at text size 2, ${width} x ${height}: its button is on screen, the middle scrolls, nothing is cut off`, async ({ page }, info) => {
        await page.setViewportSize({ width, height });
        await sheet(page, 2);
        await page.locator('[data-folder-move="uf-7"]').click();
        const panel = page.locator('.move-question');
        const middle = panel.locator('.move-question-middle');
        await panel.locator('input[value="senders"]').check();
        await expect(panel.locator('.move-more')).toBeVisible();
        for (const to of [0, 10_000]) {
          await middle.evaluate((x, top) => { x.scrollTop = top; }, to);
          await fits(panel.locator('[data-action="move-apply"]'));
          for (const s of ['[data-action="move-question-close"]', '[data-action="undo-move"]']) await fits(panel.locator(s));
          await picture(page, info, `question-${width}-${to}`);
        }
        expect(await middle.evaluate((x) => x.scrollHeight - x.clientHeight)).toBeGreaterThan(0);
        expect(await panel.evaluate((x) => [x, ...x.querySelectorAll('.move-question-middle, .move-option, .btn')].filter((y) => y.scrollWidth > y.clientWidth + 1).length)).toBe(0);
        expect(await wordsWhole(page, '.move-question .btn, .move-option b')).toEqual([]);
        const [box, own] = await Promise.all([panel.boundingBox(), page.locator('.workspace').boundingBox()]);
        expect([box?.x, box?.width, Math.round((box?.y ?? 0) + (box?.height ?? 0))]).toEqual([0, width, height]);
        expect(box?.height).toBeLessThanOrEqual((own?.height ?? 0) * 0.92 + 1);
      });
    }
  });
}

test.describe('text size 2 on a tablet', () => {
  test.use({ ...TR, viewport: { width: 1180, height: 820 } });
  test('the search button stays in the head of the sidebar', async ({ page }, info) => {
    await openDesign(page, new DesignBackend(), LARGEST);
    await picture(page, info, 'sidebar');
    const met = await page.locator('.sidebar-head [data-action="search-open"]').evaluate((x) => {
      const r = x.getBoundingClientRect();
      const side = (x.closest('.workspace-sidebar') as HTMLElement).getBoundingClientRect();
      return r.right <= side.right && x.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    });
    expect(met).toBe(true);
  });
});

test.describe('Settings with a finger', () => {
  test.use({ ...TR, viewport: PHONE, hasTouch: true, isMobile: true });
  test('the settings of a mailbox end with their page; Back leaves no tooltip', async ({ page }, info) => {
    await openDesign(page, new DesignBackend());
    await page.locator('[data-action="toggle-sidebar"], .list-bar [data-action="boxes"]').first().tap();
    await page.locator('.sidebar-foot [data-action="settings"]').tap();
    await page.locator('[data-settings-page="accounts"]').tap();
    await page.locator('[data-action="mailbox-manage"], [data-action="account-manage"]').first().tap();
    await page.waitForTimeout(300);
    await picture(page, info, 'mailbox');
    expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
    await page.goBack();
    await page.goBack();
    await page.goBack();
    await expect(page.locator('.sidebar-foot [data-action="settings"]')).toBeFocused();
    await page.waitForTimeout(800); // the tooltip comes after 500 ms
    await picture(page, info, 'back');
    await expect(page.locator('.tooltip')).toHaveCount(0);
  });
});
