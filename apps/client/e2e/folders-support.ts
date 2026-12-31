// SPDX-License-Identifier: AGPL-3.0-only
// P25.08 — the editor of a folder's filter on every surface (docs/development/folders/p25-folders-and-filters.md, rows 1, 14 and 19): the real
// MailWorkspace over the real store Worker (e2e/harness/workspace.tsx, `folders=1`). Chromium, Firefox and WebKit: folders.spec.ts; the
// Electron shell: folders-electron.spec.ts; all in verify:smoke (playwright.surfaces.config.ts). Expected:
//   * a folder with the first suggestion takes at most four actions of the keyboard after "+";
//   * at four widths, in both languages, light and dark, and with text at 150 %: nothing is wider than its box, the foot is in view, axe finds
//     nothing serious, and the focus stays in the dialog and goes back to what opened it;
//   * the page of a folder (P25.09, row 13): the filter is edited in place, widened and brought back with the focus on the same field, and the
//     changes are read, all by keyboard; a low window scrolls to the foot;
//   * a move to a folder (P26.06, rows 1, 15 and 19) by keyboard: the next row has the focus, the panel stands above the reply bar inside its pane,
//     also at 1024 × 600 with text at 200 %, axe is clean with the menu and the panel, and J, E and / go on;
//     with more text than the pane has room for, at 390 px as a sheet (P26.09), only the middle of the panel scrolls: title, close button and Undo stay where they are;
//   * the question after the move (P26.07, rows 1, 20 and 24) by keyboard alone: palette, arrows, Enter; the parts have their measures, axe is clean
//     with the question, the longer panel and the result, a line of an example is only text, and the row of a sender is a control;
//   * its main button (P26.15, row 14) is whole and in view at every scroll at 1024 × 768 and 1440 × 600, with text at 200 % too; faces that lie over each other hide no letter;
//   * dragging with the real mouse (P26.08, rows 7, 8, 13, 15, 18): over the frame of the reader and on to the strip, out of a list that grows and
//     scrolls, onto a folder far below in the sidebar, which scrolls near its edge and beyond it, but never under a pointer that is over a whole target (P26.14, rows 7 and 8); no target changes its place while messages are dragged, the
//     card stands beside the pointer on the right side and whole on the screen, also from right to left and with text at 200 %; a folder and a pin
//     get another place in their own list;
//   * the line of a filter (P26.16, rows 1 to 9) has at most three lines at 1440, 1024 and 390 px and at 360 px with text at 200 %, whole values, and a further group
//     and an exception always in some form, also paused or waiting; it is measured again before a frame is drawn. A row (rows 10 and 11) names one other folder, and the
//     text of the message stands beside it with at least 6rem or not at all;
//   * the editor in place has room (P26.17): a value stands on one line or is broken after "@", "." or "-", and "or" is on the line of the value after it; the foot has one row
//     and three matches are whole at 900 px; many conditions scroll by themselves, and in a low window all of it together. A menu opens where there is room, whole or scrolling in
//     itself, and the dialog itself never scrolls;
//   * the Move menu (P26.18) is as high as the room under its button, at most 32rem: nine entries are in view at 1440 × 900; 200 folders in a low window with text at 200 % scroll
//     in it with a scroll bar that is always there, and the arrows bring each into view. The second lines of a folder's menu are whole at 1440 and 390 px;
//   * "Don't let in" is reached by keyboard and seen when its row has the focus.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { type Scenario, open } from './workspace-support';

// the shell opens no second page, which the other mode of axe asks for
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
export const serious = async (page: Page) => (await new AxeBuilder({ page }).setLegacyMode().withTags(WCAG).analyze()).violations
  .filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);

/** The menu of the first folder, and its filter. */
export async function openEditor(page: Page): Promise<void> {
  if (!(await page.locator('.workspace-sidebar').isVisible())) await page.locator('[data-action="boxes"], [data-action="toggle-sidebar"]').filter({ visible: true }).first().click();
  const more = page.locator('.folder-row').first().locator('[data-action="folder-more"]');
  await more.focus();
  await page.keyboard.press('Enter');
  await page.locator('[data-menu-item="filter"]').click();
  await expect(page.locator('.folder-editor')).toBeVisible();
}

/** What is wrong with the dialog as it stands. */
const faults = (page: Page) => page.evaluate(() => {
  const out: string[] = [];
  const dialog = document.querySelector<HTMLElement>('.folder-editor');
  if (!dialog) return ['no dialog'];
  if (document.documentElement.scrollWidth > innerWidth) out.push(`the page is ${document.documentElement.scrollWidth} px wide`);
  for (const s of ['.folder-editor', '.folder-editor-scroll', '.folder-editor-filter', '.folder-editor-preview', '.filter-card', '.preview-list', '.dialog-actions']) {
    for (const el of document.querySelectorAll<HTMLElement>(`.folder-editor ${s}, ${s}.folder-editor`)) if (el.scrollWidth > el.clientWidth + 1) out.push(`${s} holds ${el.scrollWidth} px in ${el.clientWidth}`);
  }
  const foot = dialog.querySelector<HTMLElement>('.dialog-actions [data-action="folder-save"]')?.getBoundingClientRect();
  if (!foot || foot.top < 0 || foot.bottom > innerHeight + 1 || foot.right > innerWidth + 1) out.push('the foot is not in view');
  return out;
});

/** What is wrong with the page of a folder in the list pane as it stands. */
const pageFaults = (page: Page) => page.evaluate(() => {
  const out: string[] = [];
  if (document.documentElement.scrollWidth > innerWidth) out.push(`the page is ${document.documentElement.scrollWidth} px wide`);
  for (const s of ['.mail-list', '.folder-filter', '.filter-line', '.filter-place', '.filter-place-conditions', '.filter-place-foot', '.filter-card', '.filter-place-list', '.inbox', '.change-list', '.dialog']) {
    for (const el of document.querySelectorAll<HTMLElement>(s)) if (el.scrollWidth > el.clientWidth + 1) out.push(`${s} holds ${el.scrollWidth} px in ${el.clientWidth}`);
  }
  return out;
});
const isIn = (page: Page, selector: string) => page.evaluate((s) => document.activeElement?.closest(s) !== null, selector);

/** The middle of an element, moved by a part of its size. */
async function spot(page: Page, selector: string, [dx, dy]: readonly [number, number] = [0, 0]) {
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error(`no ${selector} on screen`);
  return { x: Math.round(box.x + box.width * (0.5 + dx)), y: Math.round(box.y + box.height * (0.5 + dy)) };
}
/** Presses the main button on it and pulls it until something is dragged. */
async function pull(page: Page, selector: string) {
  const { x, y } = await spot(page, selector);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 10, y + 4, { steps: 3 });
  await expect(page.locator('html')).toHaveAttribute('data-dragging', /mail|sort/);
}
const over = async (page: Page, selector: string, part?: readonly [number, number]) => {
  const at = await spot(page, selector, part);
  await page.mouse.move(at.x, at.y, { steps: 6 });
  return at;
};
const placesOf = (page: Page) => page.locator('.mailbox-tree .tree-item, .folder-strip li:not([hidden]) > .strip-item').evaluateAll((all) => all.map((el) => {
  const r = el.getBoundingClientRect();
  return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)].join(' ');
}));
const cardOf = (page: Page) => page.evaluate(() => {
  const r = document.querySelector('.drag-card')?.getBoundingClientRect() ?? new DOMRect();
  return { left: r.left, right: r.right, top: r.top, height: r.height, whole: r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight };
});

/** Opens a folder from the sidebar, or from the boxes of a phone. */
async function openFolder(page: Page, id: string): Promise<void> {
  if (!(await page.locator('.workspace-sidebar').isVisible())) await page.locator('[data-action="boxes"], [data-action="toggle-sidebar"], [data-action="back"]').filter({ visible: true }).first().click();
  await page.locator(`[data-user-folder="${id}"]`).click();
  await expect(page.locator(`[data-selection="user-folder:${id}"] .filter-line`)).toBeVisible();
}
/** The line of the filter as it is drawn. `whole`: nothing of it is cut away; `cut`: its values with an ellipsis. */
const lineOf = (page: Page) => page.evaluate(() => {
  const el = document.querySelector<HTMLElement>('.filter-line-sentence:not(.filter-line-measure)');
  if (!el) throw new Error('no line');
  const values = [...el.querySelectorAll<HTMLElement>('b')];
  const own = el.getBoundingClientRect();
  return {
    text: el.textContent, title: el.title, lines: Math.round(el.clientHeight / Number.parseFloat(getComputedStyle(el).lineHeight)),
    whole: el.scrollHeight <= el.clientHeight + 1 && [...el.children].every((x) => { const r = x.getBoundingClientRect(); return r.left >= own.left - 1 && r.right <= own.right + 1 && r.bottom <= own.bottom + 1; }),
    cut: values.filter((x) => x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).display === 'inline-block').map((x) => x.textContent),
    // a value stands on one line
    broken: values.filter((x) => new Set([...x.getClientRects()].map((r) => Math.round(r.top))).size > 1).map((x) => x.textContent), tags: el.querySelectorAll('b b, script').length,
  };
});

/** Values that are broken inside a word although the word fits on a line, and an "or" that is not beside its value. */
const breaksOf = (page: Page) => page.evaluate(() => {
  const out: string[] = [];
  const top = (node: Node, i: number) => {
    const r = document.createRange();
    r.setStart(node, i);
    r.setEnd(node, i + 1);
    return r.getBoundingClientRect();
  };
  for (const el of document.querySelectorAll<HTMLElement>('.value-text > span, .filter-sentence:not(.visually-hidden) b')) {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const letters: { c: string; r: DOMRect }[] = [];
    for (let n = walk.nextNode(); n; n = walk.nextNode()) for (let i = 0; i < (n.nodeValue?.length ?? 0); i++) letters.push({ c: n.nodeValue?.[i] ?? '', r: top(n, i) });
    const text = letters.map((x) => x.c).join('');
    const room = el.closest('.value-text, .filter-sentence')?.getBoundingClientRect() ?? new DOMRect();
    letters.forEach(({ r }, i) => {
      const before = letters[i - 1];
      if (r.right > room.right + 1 || r.left < room.left - 1) out.push(`${text} sticks out at ${i}`);
      if (!before || Math.abs(before.r.top - r.top) < 4 || /[@.\s-]/.test(before.c)) return;
      const label = [...(/[^@.\s-]*$/.exec(text.slice(0, i))?.[0] ?? ''), ...(/^[^@.\s-]*/.exec(text.slice(i))?.[0] ?? '')].length;
      if (label < 40) out.push(`${text} is broken before letter ${i}`);
    });
  }
  for (const or of document.querySelectorAll<HTMLElement>('.filter-values .filter-word')) {
    const chip = or.nextElementSibling?.matches('.value-chip') ? or.nextElementSibling.getBoundingClientRect() : null;
    const r = or.getBoundingClientRect();
    if (/^(or|ya da|veya)$/.test(or.textContent) && !(chip && r.top >= chip.top - 1 && r.bottom <= chip.bottom + 1)) out.push(`"${or.textContent}" stands alone`);
  }
  return [...new Set(out)];
});
/** The editor in place: the foot, the matches that are whole in view, and what scrolls. */
const placeOf = (page: Page) => page.evaluate(() => {
  const of = (s: string) => document.querySelector<HTMLElement>(s);
  const pane = of('.filter-place')?.getBoundingClientRect() ?? new DOMRect();
  const list = of('.filter-place-list')?.getBoundingClientRect() ?? new DOMRect();
  const scrolls = (s: string) => { const el = of(s); return el !== null && /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1; };
  const buttons = [...document.querySelectorAll('.filter-place-foot button')].map((x) => x.getBoundingClientRect());
  const foot = of('.filter-place-foot')?.getBoundingClientRect() ?? new DOMRect();
  const bottom = Math.min(pane.bottom, list.bottom, innerHeight);
  return {
    buttons: buttons.length, oneRow: buttons.every((b) => b.top < (buttons[0]?.bottom ?? 0) && b.bottom > (buttons[0]?.top ?? 0)), foot: foot.height > 0 && foot.top >= pane.top - 1 && foot.bottom <= Math.min(pane.bottom, innerHeight) + 1,
    matches: [...document.querySelectorAll('.filter-place .preview-row')].filter((x) => { const r = x.getBoundingClientRect(); return r.top >= Math.max(list.top, foot.bottom) - 1 && r.bottom <= bottom + 1; }).length,
    inner: scrolls('.filter-place-conditions'), pane: scrolls('.filter-place'), share: (of('.filter-place-conditions')?.getBoundingClientRect().height ?? 0) / pane.height,
  };
});
/** The open menu: on which side of its button, whether it is whole inside its bounds, and whether it scrolls in itself. */
const menuOf = (page: Page, bounds: string) => page.evaluate((s) => {
  const [menu, box] = [document.querySelector<HTMLElement>('.menu'), document.querySelector(s)?.getBoundingClientRect() ?? new DOMRect()];
  const button = document.querySelector('[aria-haspopup="menu"][aria-expanded="true"]')?.getBoundingClientRect() ?? new DOMRect();
  if (!menu) throw new Error('no menu');
  const r = menu.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.bottom - 12);
  return {
    side: r.bottom <= button.top ? 'above' : r.top >= button.bottom ? 'below' : 'over', scrolls: menu.scrollHeight > menu.clientHeight + 1, height: r.height, above: button.top - Math.max(0, box.top), below: Math.min(innerHeight, box.bottom) - button.bottom,
    whole: r.top >= Math.max(0, box.top) - 1 && r.bottom <= Math.min(innerHeight, box.bottom) + 1 && r.left >= -1 && r.right <= innerWidth + 1 && menu.contains(hit),
  };
}, bounds);
/** Every entry of the open menu by the arrow key: those that are not whole in view while they have the focus. */
async function unseenEntries(page: Page): Promise<string[]> {
  const out: string[] = [];
  const n = await page.locator('.menu [role^="menuitem"]:not(:disabled)').count();
  for (let i = 0; i < n; i++) {
    const bad = await page.evaluate(() => {
      const [at, menu] = [document.activeElement as HTMLElement, document.querySelector('.menu')?.getBoundingClientRect() ?? new DOMRect()];
      const r = at.getBoundingClientRect();
      return at.closest('.menu') && r.top >= menu.top - 1 && r.bottom <= menu.bottom + 1 && at.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) ? null : at.dataset['menuItem'] ?? at.tagName;
    });
    if (bad !== null) out.push(bad);
    await page.keyboard.press('ArrowDown');
  }
  return out;
}

export const SCENARIOS: Scenario[] = [
  ...(['en', 'tr'] as const).map((locale): Scenario => ({
    name: `the editor in place has room, in ${locale}: values whole, the foot in one row, three matches at 900 px, a low window scrolls as one (P26.17, 1 to 6)`,
    run: async (page, url) => {
      for (const [width, height, scale] of [[1440, 900, 1], [1024, 900, 1], [1440, 900, 1.5], [1024, 768, 1], [1024, 768, 1.5], [1440, 600, 1]] as const) {
        await page.setViewportSize({ width, height });
        const errors = await open(page, url(`?folders=room&locale=${locale}&textScale=${scale}`));
        for (const id of ['four', 'label', 'groups']) {
          await openFolder(page, `uf-${id}`);
          await page.locator('.filter-line').click();
          await expect(page.locator('.filter-place .preview-row').nth(2)).toBeAttached();
          const at = `${width} × ${height} × ${scale} ${id}`;
          expect(await breaksOf(page), at).toEqual([]);
          expect(await pageFaults(page), at).toEqual([]);
          const has = await placeOf(page);
          expect(has, at).toMatchObject({ buttons: 2, oneRow: true, foot: true });
          if (height >= 700) {
            expect(has.share, at).toBeLessThanOrEqual(0.551);
            expect(has.pane, at).toBe(false);
            if (id === 'groups') expect(has.inner, at).toBe(true);
          } else if (id === 'groups') expect([has.inner, has.pane], at).toEqual([false, true]);
          if (height === 900 && scale === 1) expect(has.matches, at).toBeGreaterThanOrEqual(3);
          // values stand under their field, over the whole width of the card
          const under = await page.locator('.filter-place .filter-row').first().evaluate((el) => {
            const [field, values] = [el.querySelector('.filter-field')?.getBoundingClientRect() ?? new DOMRect(), el.querySelector('.filter-values')?.getBoundingClientRect() ?? new DOMRect()];
            return [values.top >= field.bottom - 1, Math.round(el.getBoundingClientRect().width - values.width)];
          });
          expect(under, at).toEqual([true, 0]);
          const bins = await page.locator('.filter-place .filter-remove').evaluateAll((all) => [...new Set(all.map((x) => Math.round(x.getBoundingClientRect().left)))]);
          expect(bins, at).toHaveLength(1);
          if (id === 'four') { // a change with numbers in the button: the text wraps, not the row
            await page.locator('.filter-place [data-action="remove-value"]').first().click();
            await expect(page.locator('.filter-place [data-action="folder-save"]')).toHaveText(/6/);
            expect(await placeOf(page), at).toMatchObject({ oneRow: true, foot: true });
            expect(await pageFaults(page), at).toEqual([]);
          }
          if (scale === 1) expect(await serious(page), at).toEqual([]);
          await page.locator('.filter-place [data-action="folder-cancel"]').click();
          if (id === 'four') await page.locator('[data-action="folder-discard"]').click();
          await expect(page.locator('.filter-place')).toHaveCount(0);
        }
        // the large form keeps words whole too
        await openFolder(page, 'uf-four');
        await page.locator('.filter-line').click();
        await page.locator('[data-action="filter-frame"]').click();
        await expect(page.locator('.folder-editor .value-text')).toHaveCount(4);
        expect(await breaksOf(page), `${width} × ${scale}, large`).toEqual([]);
        expect(errors).toEqual([]);
      }
    },
  })),
  ...(['ltr', 'rtl'] as const).map((dir): Scenario => ({
    name: `menus open where there is room, ${dir}: above at the lower end of the editor, scrolling in itself in a low window, whole in place and in the sidebar; the dialog stands still (P26.17, 8 to 11)`,
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = await open(page, url(`?folders=room&dir=${dir}`));
      const large = async (id: string) => {
        await openFolder(page, `uf-${id}`);
        await page.locator('.filter-line').click();
        await page.locator('[data-action="filter-frame"]').click();
        await expect(page.locator('.folder-editor')).toBeVisible();
      };
      await large('groups');
      const except = page.locator('.folder-editor [data-action="add-except"]');
      await page.locator('.folder-editor-filter').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await except.click();
      const low = await menuOf(page, '.folder-editor-filter');
      expect(low, JSON.stringify(low)).toMatchObject({ side: 'above', whole: true, scrolls: false });
      expect(await unseenEntries(page)).toEqual([]);
      await page.keyboard.press('Escape');
      await expect(except).toBeFocused();
      // with room below it opens below
      await page.locator('.folder-editor-filter').evaluate((el) => { el.scrollTop = 0; });
      await page.locator('.folder-editor .filter-field').first().click();
      expect(await menuOf(page, '.folder-editor-filter')).toMatchObject({ side: 'below', whole: true, scrolls: false });
      await page.keyboard.press('Escape');
      // nothing moves the dialog itself
      expect(await page.locator('.folder-editor').evaluate((el) => { el.scrollTo(0, 500); return el.scrollTop; })).toBe(0);
      await page.locator('.folder-editor-filter').evaluate((el) => { el.scrollTop = 0; });
      await page.locator('.folder-editor [data-action="pin-box"]').focus();
      expect(await page.evaluate(() => [document.querySelector('.folder-editor')?.scrollTop, (document.querySelector('.folder-editor-filter')?.scrollTop ?? 0) > 0])).toEqual([0, true]);
      // neither side fits
      await page.setViewportSize({ width: 1440, height: 500 });
      await except.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await except.click();
      const tight = await menuOf(page, '.folder-editor-filter');
      expect(tight, JSON.stringify(tight)).toMatchObject({ side: tight.above > tight.below ? 'above' : 'below', whole: true, scrolls: true });
      expect(await unseenEntries(page)).toEqual([]);
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await expect(page.locator('.folder-editor')).toHaveCount(0);
      // in place the conditions scroll in themselves, but a menu has the whole pane
      for (const [width, height] of [[1440, 900], [1024, 768]] as const) {
        await page.setViewportSize({ width, height });
        for (const id of ['pair', 'groups']) {
          await openFolder(page, `uf-${id}`);
          await page.locator('.filter-line').click();
          for (const action of ['filter-field', 'add-except']) {
            await page.locator(`.filter-place [data-action="${action}"]`).last().click();
            const menu = await menuOf(page, '.filter-place');
            expect(menu, `${width} ${id} ${action} ${JSON.stringify(menu)}`).toMatchObject({ whole: true, scrolls: false });
            expect(await unseenEntries(page), `${width} ${id} ${action}`).toEqual([]);
            await page.keyboard.press('Escape');
          }
          await page.locator('.filter-place [data-action="folder-cancel"]').click();
          await expect(page.locator('.filter-place')).toHaveCount(0);
        }
      }
      // the last folder of the sidebar
      for (const [width, height] of [[1440, 600], [1440, 900], [390, 700]] as const) {
        await page.setViewportSize({ width, height });
        if (width < 640) await page.locator('[data-action="back"], [data-action="boxes"]').filter({ visible: true }).first().click();
        const more = page.locator('.folder-row').last().locator('[data-action="folder-more"]');
        await more.focus();
        await page.keyboard.press('Enter');
        const menu = await page.locator('.folder-row .menu').evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { inWindow: r.top >= -1 && r.bottom <= innerHeight + 1, foot: Math.round(innerHeight - r.bottom), scrolls: el.scrollHeight > el.clientHeight + 1 };
        });
        expect([width, menu.inWindow, menu.scrolls && height > 600], JSON.stringify(menu)).toEqual([width, true, false]); // at 600 px neither side holds it whole
        if (width < 640) expect(menu.foot).toBe(0); // a sheet
        expect(await unseenEntries(page)).toEqual([]);
        await page.keyboard.press('Escape');
      }
      expect(errors).toEqual([]);
    },
  })),
  ...(['en', 'tr'] as const).map((locale): Scenario => ({
    name: `the line of a filter has three lines at most and says what is left out, in ${locale} (P26.16)`,
    run: async (page, url) => {
      const en = locale === 'en';
      for (const [width, scale] of [[1440, 1], [1024, 1], [390, 1], [360, 2]] as const) {
        await page.setViewportSize({ width, height: 800 });
        const errors = await open(page, url(`?folders=line&locale=${locale}&textScale=${scale}`));
        const texts: Record<string, string> = {};
        for (const id of ['four', 'many', 'two', 'paused', 'waits', 'most', 'long', 'plain']) {
          await openFolder(page, `uf-${id}`);
          const at = `${width} ${id}`;
          const line = await lineOf(page);
          texts[id] = line.text;
          // only a value wider than the whole line is cut
          expect({ at, ...line, lines: line.lines <= 3 }).toEqual({ at, ...line, lines: true, whole: true, broken: [], tags: 0, cut: id === 'long' || scale === 2 ? line.cut : [] });
          expect(line.cut.length, at).toBeLessThanOrEqual(1);
          expect(await pageFaults(page), at).toEqual([]);
          expect(await serious(page), at).toEqual([]);
        }
        const at = `${width}: ${JSON.stringify(texts, null, 1)}`;
        expect(texts['four'], at).toMatch(en ? /^From: can@example\.org/ : /^Gönderen: can@example\.org/);
        expect(texts['many'], at).toMatch(en ? / or 4\d\d more$/ : / veya 4\d\d tane daha$/);
        // the second group and the exception are always there in some form
        for (const id of ['two', 'paused', 'waits']) {
          // with text at 200 % in 360 px there is room for the numbers only
          expect(texts[id], at).toMatch(scale === 2 ? /^2 (groups|grup) · / : en ? /^From: bilgi@.*(or else From|and 1 more group)/ : /^Gönderen: bilgi@.*(ya da Gönderen|ve 1 grup daha)/);
          expect(texts[id], at).toMatch(en ? / · Except: ("reklam"|1 condition)$/ : / · Hariç: ("reklam"|1 koşul)$/);
        }
        expect(texts['most'], at).toMatch(en ? /(and 15 more|^16) groups · Except: 8 conditions$/ : /(ve 15 grup daha|^16 grup) · Hariç: 8 koşul$/);
        expect(texts['plain'], at).toContain('"<b>x</b> {count}"');
        // the whole sentence is the tooltip
        await openFolder(page, 'uf-long');
        expect((await lineOf(page)).title).toContain(`bilgi@${'uzun-bir-ad.'.repeat(6)}example`);
        for (const [id, action] of [['paused', 'folder-resume'], ['waits', 'open-filter']] as const) {
          await openFolder(page, `uf-${id}`);
          const button = page.locator(`.filter-line [data-action="${action}"]`);
          await expect(button).toBeInViewport({ ratio: 1 });
          expect(await button.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${width} ${id}`).toBe(true);
        }
        expect(errors).toEqual([]);
      }
    },
  })),
  {
    name: 'the line of a filter shortens and grows with the window and the text size, and no frame shows a cut one (P26.16, 8)',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 800 });
      const errors = await open(page, url('?folders=line'));
      await openFolder(page, 'uf-many');
      const wide = (await lineOf(page)).text;
      // looks after every frame was drawn; a width that changed since the frame began belongs to the next one
      await page.evaluate(() => {
        const cut: string[] = [];
        Object.assign(globalThis, { cutFrames: cut });
        const line = () => document.querySelector<HTMLElement>('.filter-line-sentence:not(.filter-line-measure)');
        const after = new MessageChannel();
        let began: number | undefined;
        after.port1.onmessage = () => {
          const el = line();
          if (el && el.clientWidth > 0 && el.clientWidth === began && el.scrollHeight > el.clientHeight + 1) cut.push(`${innerWidth}, ${began}: ${el.textContent}`);
          requestAnimationFrame(frame);
        };
        const frame = () => {
          began = line()?.clientWidth;
          after.port2.postMessage(null);
        };
        requestAnimationFrame(frame);
      });
      const seen: string[] = [];
      for (const width of [1024, 390, 1024, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        await page.waitForFunction((w) => innerWidth === w, width);
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        await expect.poll(async () => { const l = await lineOf(page); return [l.lines <= 3, l.whole]; }, { message: `${width}` }).toEqual([true, true]);
        seen.push((await lineOf(page)).text);
      }
      expect(seen[1]?.length).toBeLessThan(wide.length);
      expect([seen[2], seen[3]]).toEqual([seen[0], wide]);
      await page.evaluate(() => (globalThis as unknown as { __towhomE2E: { textScale(n: number): void } }).__towhomE2E.textScale(2));
      await expect.poll(async () => { const l = await lineOf(page); return [l.text.length < wide.length, l.lines <= 3, l.whole]; }).toEqual([true, true, true]);
      expect(await page.evaluate(() => (globalThis as unknown as { cutFrames: string[] }).cutFrames)).toEqual([]);
      expect(errors).toEqual([]);
    },
  },
  ...(['en', 'tr'] as const).map((locale): Scenario => ({
    name: `a row names one other folder and counts the rest; the text of the message has 6rem or is absent, in ${locale} (P26.16, 10 and 11)`,
    run: async (page, url) => {
      for (const [width, scale] of [[1440, 1], [1024, 1], [390, 1], [360, 1], [390, 2]] as const) {
        await page.setViewportSize({ width, height: 800 });
        const errors = await open(page, url(`?folders=line&locale=${locale}&textScale=${scale}`));
        await openFolder(page, 'uf-four');
        await expect(page.locator('.inbox-folders').first()).toBeVisible();
        const rows = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.inbox-third')].map((third) => {
          const own = third.getBoundingClientRect();
          const inside = (el: Element | null) => { const r = el?.getBoundingClientRect(); return r !== undefined && r.top < own.bottom - 1 && r.left >= own.left - 1 && r.right <= own.right + 1; };
          const folders = third.querySelector<HTMLElement>('.inbox-folders');
          const text = third.querySelector<HTMLElement>('.inbox-snippet');
          const parts = [...folders?.children ?? []].filter((x) => !x.classList.contains('visually-hidden'));
          return {
            says: parts.map((x) => x.textContent).join(''), whole: parts.every(inside),
            // px of the text of the message in the line; 0: it is not there
            text: text && inside(text) ? text.getBoundingClientRect().width : 0,
          };
        }));
        const at = `${width} × ${scale}: ${JSON.stringify(rows)}`;
        const [more, one] = locale === 'en' ? [/^Also in Müşteri sözleşme… and 2 more$/, /^Also in Vergi$/] : [/^Müşteri sözleşme… ve 2 klasörde daha var$/, /^Vergi klasöründe de var$/];
        expect(rows.some((r) => more.test(r.says)) && rows.some((r) => one.test(r.says)), at).toBe(true);
        expect(rows.every((r) => r.whole && (r.text === 0 || r.text >= 96)), at).toBe(true);
        if (width === 1440) expect(rows.some((r) => one.test(r.says) && r.text >= 96), at).toBe(true);
        expect(await serious(page), at).toEqual([]);
        expect(errors).toEqual([]);
      }
    },
  })),
  ...([['ltr', 1, 'full'], ['rtl', 2, 'reduced']] as const).map(([dir, scale, motion]): Scenario => ({
    name: `a message is dragged over the frame of the reader onto the strip, ${dir}, text size ${scale}: nothing moves, the card is beside the pointer (P26.08)`,
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = await open(page, url(`?folders=pinned&actions=1&commands=1&dir=${dir}&textScale=${scale}&motion=${motion}`));
      await page.locator('.inbox-row[data-message-id="a2"]').click();
      const frame = '.reader-message[data-message-id="a2"] iframe.reader-frame';
      await expect(page.locator(frame)).toBeVisible();
      await page.locator('.inbox-row[data-message-id="a1"]').hover();
      const before = await placesOf(page);
      await pull(page, '.inbox-row[data-message-id="a1"]');
      expect(await placesOf(page)).toEqual(before);
      const beside = async (x: number, y: number) => {
        await expect.poll(async () => {
          const card = await cardOf(page);
          return [Math.round(dir === 'rtl' ? x - card.right : card.left - x), Math.round(card.top - y), card.whole];
        }).toEqual([12, 12, true]);
      };
      const inFrame = await over(page, frame);
      await beside(inFrame.x, inFrame.y);
      expect((await cardOf(page)).height).toBeGreaterThanOrEqual(44);
      await page.mouse.move(dir === 'rtl' ? 3 : 1437, 897, { steps: 3 }); // in the corner it stays whole
      await expect.poll(async () => (await cardOf(page)).whole).toBe(true);
      await over(page, '[data-strip="uf-2"]');
      await expect(page.locator('[data-strip="uf-2"]')).toHaveAttribute('data-drop', 'over');
      await expect(page.locator('.drag-card-note')).toHaveText('Drop in Projeler/2026');
      expect(await placesOf(page)).toEqual(before);
      await over(page, '.folder-row > [data-user-folder="uf-3"]');
      await expect(page.locator('.folder-row > [data-user-folder="uf-3"] .tree-name')).toHaveText('Uzun adlı bir müşteri klasörü');
      await expect(page.locator('.drag-card-note')).toHaveText('Drop in Uzun adlı bir müşteri klasörü');
      expect(await placesOf(page)).toEqual(before);
      // P26.14, row 11: also with the longest sentence the card is whole, and nothing in it is cut
      const mine = '[data-kind="group"][data-folder-id="a-user"]';
      await page.locator(mine).evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await over(page, mine);
      await expect(page.locator('.drag-card-note')).toHaveText('Drop in Projeler/2026 in your account');
      await expect.poll(async () => (await cardOf(page)).whole).toBe(true);
      expect(await page.locator('.drag-card-note').evaluate((el) => [el.scrollWidth <= el.clientWidth, el.scrollHeight <= el.clientHeight])).toEqual([true, true]);
      await over(page, '[data-strip="uf-2"]');
      await page.mouse.up();
      await expect(page.locator('.move-question-title')).toHaveText('Moved to Projeler/2026');
      await expect(page.locator('.inbox-row[data-message-id="a1"]')).toHaveCount(0);
      await expect(page.locator('.drag-card')).toHaveCount(0);
      await expect(page.locator('html')).not.toHaveAttribute('data-dragging');
      await expect(page.locator('.reader-message[data-message-id="a2"]')).toBeVisible(); // the drop opened nothing
      expect(await page.evaluate(() => document.activeElement?.closest('.mail-list') !== null)).toBe(true);
      expect(errors).toEqual([]);
    },
  })),
  {
    name: 'a row dragged out of a list that grows and scrolls away: the same message is moved, and what is let go over a row opens nothing (P26.08)',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = await open(page, url('?folders=pinned&long=1&actions=1&commands=1'));
      await page.locator('[data-folder-id="a-user"]').click();
      const row = '.inbox-row[data-message-id="l1198"]';
      await expect(page.locator(row)).toBeVisible();
      await pull(page, row);
      await page.evaluate(() => (globalThis as unknown as { __towhomE2E: { deliver(n: number): Promise<void> } }).__towhomE2E.deliver(3));
      await over(page, '.inbox');
      await page.locator('.inbox').evaluate((el) => { el.scrollTop = 6000; });
      await expect(page.locator(row)).toHaveCount(0);
      await over(page, '[data-strip="uf-2"]');
      await expect(page.locator('[data-strip="uf-2"]')).toHaveAttribute('data-drop', 'over');
      await page.mouse.up();
      await expect(page.locator('.move-question-title')).toHaveText('Moved to Projeler/2026');
      await page.locator('[data-strip="uf-2"]').click();
      await expect(page.locator('.mail-list .inbox-row')).toHaveCount(1);
      await expect(page.locator(row)).toBeVisible();
      await pull(page, row);
      await over(page, '.mail-list', [0, 0.3]);
      await page.mouse.up();
      await expect(page.locator('.drag-card')).toHaveCount(0);
      await expect(page.locator('.reader-message')).toHaveCount(0);
      await page.locator(row).click();
      await expect(page.locator('.reader-message[data-message-id="l1198"]')).toBeVisible();
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'a target far below: the sidebar scrolls while the pointer is under its edge and stops when it leaves (P26.08)',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 600 });
      const errors = await open(page, url('?folders=pinned&labels=1&foot=1&actions=1&commands=1'));
      const top = () => page.locator('.sidebar-scroll').evaluate((el) => Math.round(el.scrollTop));
      await pull(page, '.inbox-row[data-message-id="a1"]');
      const box = await page.locator('.sidebar-scroll').boundingBox();
      if (!box) throw new Error('no sidebar');
      const [x, middle, low] = [box.x + 80, box.y + box.height / 2, box.y + box.height + 12]; // over the foot: within the edge a whole row stops it (P26.14)
      await page.mouse.move(x, middle, { steps: 4 });
      await page.waitForTimeout(200);
      expect(await top()).toBe(0);
      await page.mouse.move(x, low);
      await expect.poll(top).toBeGreaterThan(150);
      await page.mouse.move(box.x + box.width + 200, low);
      await page.waitForTimeout(100);
      const stopped = await top();
      await page.waitForTimeout(300);
      expect(await top()).toBe(stopped);
      const target = page.locator('[data-folder-id="a-l30"]');
      const seen = async () => {
        const r = await target.boundingBox();
        return r !== null && r.y > box.y + 45 && r.y + r.height < box.y + box.height - 45;
      };
      await page.mouse.move(x, low);
      await expect.poll(seen, { intervals: [30] }).toBe(true);
      await page.mouse.move(x, middle);
      await over(page, '[data-folder-id="a-l30"]');
      await expect(target).toHaveAttribute('data-drop', 'over');
      await page.mouse.up();
      await expect(page.locator('.mail-notice [role="status"]')).toHaveText('Moved: 1 message');
      await expect(page.locator('.move-question')).toHaveCount(0);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'the sidebar stands still under a pointer that is over a whole row, and 200 folders scroll by from a cut row, the foot and the head (P26.14, 7 and 8)',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 600 });
      const top = () => page.locator('.sidebar-scroll').evaluate((el) => Math.round(el.scrollTop));
      const most = () => page.locator('.sidebar-scroll').evaluate((el) => Math.round(el.scrollHeight - el.clientHeight));
      const rowOf = (n: number) => `[data-folder-id="a-l${n}"]`;
      /** Scrolls so that the middle of the row is so many px over the lower edge; with the pointer beside the sidebar. */
      const put = async (n: number, px: number) => {
        await page.mouse.move(900, 300);
        await page.locator(rowOf(n)).evaluate((el, over) => {
          const scroll = el.closest('.sidebar-scroll') as HTMLElement;
          const [r, box] = [el.getBoundingClientRect(), scroll.getBoundingClientRect()];
          scroll.scrollTop += Math.round(r.top + r.height / 2 - (box.bottom - over));
        }, px);
        const box = await page.locator('.sidebar-scroll').boundingBox();
        if (!box) throw new Error('no sidebar');
        return { x: box.x + 80, first: box.y, edge: box.y + box.height };
      };
      for (const foot of [true, false]) {
        const errors = await open(page, url(`?folders=pinned&labels=200${foot ? '&foot=1' : ''}&actions=1&commands=1`));
        await expect(page.locator(rowOf(199))).toBeAttached();
        // without a foot the list goes down to the edge of the window here
        if (!foot) await page.locator('.signed-in-mail').evaluate((el) => (el as HTMLElement).style.setProperty('padding-block-end', '0', 'important'));
        await pull(page, '.inbox-row[data-message-id="a1"]');
        // 7: whole, 20 px over the edge
        const { x, first, edge } = await put(20, 20);
        await page.mouse.move(x, edge - 20);
        await expect(page.locator(rowOf(20))).toHaveAttribute('data-drop', 'over');
        const still = await top();
        await page.waitForTimeout(2000);
        expect(await top()).toBe(still);
        await expect(page.locator(rowOf(20))).toHaveAttribute('data-drop', 'over');
        // 8: the last row is cut: it comes whole into view, or the next one does, and then it rests
        await put(20, 6);
        const cut = await top();
        await page.mouse.move(x, edge - 8);
        await expect.poll(top).toBeGreaterThan(cut);
        // over the foot, or in the last 4 px of the window when there is none: on to the end, and every folder is there
        if (!foot) expect(edge).toBe(600);
        await page.mouse.move(x, foot ? edge + 15 : 598);
        await expect.poll(top, { timeout: 30_000 }).toBe(await most());
        await page.mouse.move(x, first + 100);
        await over(page, rowOf(199));
        await expect(page.locator(rowOf(199))).toHaveAttribute('data-drop', 'over');
        // over what stands above the list: back to its start
        await page.mouse.move(x, first - 15);
        await expect.poll(top, { timeout: 30_000 }).toBe(0);
        const { edge: low } = await put(20, 20);
        await page.mouse.move(x, low - 20);
        await expect(page.locator(rowOf(20))).toHaveAttribute('data-drop', 'over');
        await page.mouse.up();
        await expect(page.locator('.mail-notice [role="status"]')).toHaveText('Moved: 1 message');
        expect(errors).toEqual([]);
      }
    },
  },
  {
    name: 'a folder is dragged to another place in the sidebar and a pin in the strip; "{n} more" opens for a message that rests on it (P26.08)',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      const errors = await open(page, url('?folders=pinned&actions=1&commands=1'));
      const tree = () => page.locator('.folder-row').evaluateAll((all) => all.map((x) => (x as HTMLElement).dataset['sortId']?.slice(3)).join(' '));
      const strip = () => page.locator('.strip-items > li').evaluateAll((all) => all.map((x) => (x as HTMLElement).dataset['item']?.replace('uf-', '')).join(' '));
      const before = await placesOf(page);
      await pull(page, '[data-user-folder="uf-3"]');
      await over(page, '[data-user-folder="uf-1"]', [0, -0.3]);
      await expect(page.locator('.folder-row[data-sort-id="uf-1"]')).toHaveAttribute('data-line', 'before');
      expect(await placesOf(page)).toEqual(before);
      await page.mouse.up();
      await expect.poll(tree).toBe('3 1 2 4 5 6 7 8');
      expect(await strip()).toBe('primary 1 2 3 4 5 6 7 8');
      await pull(page, '[data-strip="uf-1"]');
      await over(page, '[data-strip="uf-2"]', [0.3, 0]);
      await expect(page.locator('li[data-sort-id="uf-2"].folder-row')).not.toHaveAttribute('data-line');
      await expect(page.locator('.strip-items > [data-line="after"]')).toHaveAttribute('data-item', 'uf-2');
      await page.mouse.up();
      await expect.poll(strip).toBe('primary 2 1 3 4 5 6 7 8');
      expect(await tree()).toBe('3 1 2 4 5 6 7 8');
      await expect(page.locator('.workspace')).toHaveAttribute('data-selection', 'view:primary');
      await pull(page, '.inbox-row[data-message-id="a1"]');
      await over(page, '[data-action="strip-more"]');
      await over(page, '.drop-menu [data-drop-target="own:uf-8"]');
      await expect(page.locator('.drop-menu [data-drop-target="own:uf-8"]')).toHaveAttribute('data-drop', 'over');
      await page.mouse.up();
      await expect(page.locator('.move-question-title')).toHaveText('Moved to Servisler');
      await expect(page.locator('.drop-menu')).toHaveCount(0);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'the Move menu is as high as the room under its button: nine entries without scrolling, 200 with a scroll bar inside a low window (P26.18, 1 and 2)',
    run: async (page, url) => {
      const measure = () => page.evaluate(() => {
        const [menu, list] = [document.querySelector<HTMLElement>('.menu-search'), document.querySelector<HTMLElement>('.menu-search > [role="listbox"]')];
        const button = document.querySelector('[data-action="move"][aria-expanded="true"]')?.getBoundingClientRect();
        if (!menu || !list || !button) throw new Error('no menu');
        const [m, l] = [menu.getBoundingClientRect(), list.getBoundingClientRect()];
        const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
        const options = [...list.querySelectorAll('[role="option"]')];
        return {
          options: options.length, inView: options.filter((o) => { const r = o.getBoundingClientRect(); return r.top >= l.top - 1 && r.bottom <= l.bottom + 1; }).length,
          scrolls: list.scrollHeight > list.clientHeight + 1, menuScrolls: menu.scrollHeight > menu.clientHeight + 1, inside: m.left >= -1 && m.right <= innerWidth + 1 && m.top >= button.bottom && m.bottom <= innerHeight + 1,
          most: m.height <= 32 * rem + 1, height: m.height, room: innerHeight - button.bottom,
          // Firefox has no other way to show one; there Playwright hides every scroll bar ("none")
          bar: CSS.supports('selector(::-webkit-scrollbar)') ? getComputedStyle(list, '::-webkit-scrollbar').width : getComputedStyle(list).scrollbarWidth,
        };
      });
      const show = async (query: string, height: number) => {
        await page.setViewportSize({ width: 1440, height });
        const errors = await open(page, url(`?folders=1&actions=1&commands=1${query}`));
        await page.locator('.inbox-row[data-message-id="a3"]').click();
        await expect(page.locator('.reader-message[data-message-id="a3"]')).toBeVisible();
        await page.locator('.reader-bar [data-action="move"]').click();
        await expect(page.locator('.menu-search input')).toBeFocused();
        return errors;
      };
      const errors = await show('', 900);
      const nine = await measure();
      expect(nine, JSON.stringify(nine)).toMatchObject({ options: 9, inView: 9, scrolls: false, menuScrolls: false, inside: true, most: true });

      for (const [query, height] of [['&labels=200&textScale=2', 600], ['&labels=200', 900]] as const) {
        errors.push(...await show(query, height));
        const many = await measure();
        expect(many, JSON.stringify(many)).toMatchObject({ scrolls: true, menuScrolls: false, inside: true, most: true });
        expect(many.options).toBeGreaterThan(200);
        expect(many.bar).toMatch(/^(10px|20px|thin|none)$/);
        const unseen: string[] = [];
        for (let i = 0; i <= many.options; i++) {
          const bad = await page.evaluate(() => {
            const list = document.querySelector('.menu-search > [role="listbox"]')?.getBoundingClientRect() ?? new DOMRect();
            const at = document.getElementById(document.querySelector('.menu-search input')?.getAttribute('aria-activedescendant') ?? '');
            const r = at?.getBoundingClientRect() ?? new DOMRect();
            // one that is higher than the list, a name of 300 letters, fills it
            return at && (r.height > list.height ? r.top < list.bottom && r.bottom > list.top : r.top >= list.top - 1 && r.bottom <= list.bottom + 1) ? null : at?.textContent ?? 'none';
          });
          if (bad !== null) unseen.push(bad);
          await page.keyboard.press('ArrowDown');
        }
        expect(unseen).toEqual([]);
        // narrowed and widened again it still ends in the window
        await page.keyboard.type('etiket 20');
        await expect(page.locator('.menu-search [data-folder-target="a-l199"]')).toBeInViewport();
        await page.locator('.menu-search input').fill('etiket');
        await expect(page.locator('.menu-search [role="option"]')).toHaveCount(200);
        expect(await measure()).toMatchObject({ options: 200, scrolls: true, menuScrolls: false, inside: true, most: true });
        await page.keyboard.press('Escape');
      }
      expect(errors).toEqual([]);
    },
  },
  ...(['en', 'tr'] as const).map((locale): Scenario => ({
    name: `the second lines of a folder's menu are whole at 1440 and 390 px, running and paused, in ${locale} (P26.18, 7)`,
    run: async (page, url) => {
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 844 });
        const errors = await open(page, url(`?folders=1&locale=${locale}`));
        for (const pause of [locale === 'en' ? /^Pause filterNew/ : /^Filtreyi durdurYeni/, locale === 'en' ? /^ResumeAlso/ : /^Yeniden başlatArada/]) {
          if (width < 640 && !(await page.locator('.workspace-sidebar').isVisible())) await page.locator('[data-action="boxes"], [data-action="back"]').filter({ visible: true }).first().click();
          await page.locator('.folder-row').first().locator('[data-action="folder-more"]').click();
          await expect(page.locator('[data-menu-item="pause"]')).toHaveText(pause);
          await expect(page.locator('.menu .menu-item small')).toHaveCount(3);
          expect(await page.locator('.menu').evaluate((menu) => {
            const box = menu.getBoundingClientRect();
            return [menu, ...menu.querySelectorAll<HTMLElement>('.menu-text, small')].filter((el) => {
              const r = el.getBoundingClientRect();
              return el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline' || r.left < box.left - 1 || r.right > box.right + 1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1;
            }).map((el) => el.textContent);
          }), `${width}`).toEqual([]);
          await page.locator('[data-menu-item="pause"]').click();
          await expect(page.locator('.menu')).toHaveCount(0);
        }
        expect(errors).toEqual([]);
      }
    },
  })),
  {
    name: 'a new folder by keyboard alone: name, first suggestion, Create, in four actions after "+"',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = await open(page, url('?folders=1'));
      await page.locator('[data-action="folder-new"]').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('.folder-editor #folder-name')).toBeFocused();
      await page.keyboard.type('Example'); // 1
      await expect(page.locator('[data-suggestion="domain"]')).toBeAttached();
      await page.keyboard.press('Tab'); // 2
      await expect(page.locator('[data-suggestion="none"]')).toBeFocused();
      await page.keyboard.press('ArrowDown'); // 3: round to the first
      await expect(page.locator('[data-suggestion="domain"]')).toBeChecked();
      await expect(page.locator('[data-action="folder-save"]')).toHaveText(/^Create and take in (at least )?\d+ messages?$/);
      await page.keyboard.press('Enter'); // 4
      await expect(page.locator('.folder-editor')).toHaveCount(0);
      await expect(page.locator('#workspace-list-title')).toHaveText('Example');
      await expect(page.locator('#workspace-list-title')).toBeFocused();
      await expect(page.locator('.inbox-row').first()).toBeVisible();
      expect(errors).toEqual([]);
    },
  },
  {
    name: '"Don\'t let in" by Tab and Enter: hidden until its row has the focus; the row then goes out and keeps it',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = await open(page, url('?folders=1'));
      await openEditor(page);
      const row = page.locator('.preview-row').first();
      const refuse = row.locator('[data-action="refuse-sender"]');
      await page.mouse.move(0, 0);
      await expect(refuse).toHaveCSS('opacity', '0');
      await refuse.focus();
      await expect(refuse).toHaveCSS('opacity', '1');
      await page.keyboard.press('Enter');
      await expect(row).toHaveAttribute('data-change', 'out');
      await expect(row).toBeFocused();
      await expect(row.locator('.preview-mark')).toBeVisible();
      await page.keyboard.press('Tab');
      await expect(page.locator('.preview-row').nth(1).locator('[data-action="refuse-sender"]')).toBeFocused();
      expect(errors).toEqual([]);
    },
  },
  ...(['en', 'tr'] as const).map((locale): Scenario => ({
    name: `a move to a folder by keyboard in ${locale}: menu, panel, J, E and /, at 1440 and at 1024 × 600 with large text (P26.06)`,
    run: async (page, url) => {
      for (const [width, height, scale] of [[1440, 900, 1], [1024, 600, 2]] as const) {
        await page.setViewportSize({ width, height });
        const errors = await open(page, url(`?folders=1&actions=1&commands=1&locale=${locale}&textScale=${scale}${scale === 2 ? '&theme=dark' : ''}`));
        const at = `${width} ${locale}`;
        await page.locator('.inbox-row[data-message-id="a1"]').click();
        await page.keyboard.press('v');
        await expect(page.locator('.menu-search input')).toBeFocused();
        await expect(page.locator('[data-folder-move="uf-2"]')).toBeVisible();
        expect(await serious(page), `${at}, menu`).toEqual([]);
        if (scale === 1) {
          const menu = await page.locator('.menu-search').boundingBox();
          expect([menu?.width, await page.locator('[data-folder-move]').evaluateAll((all) => all.map((x) => x.getBoundingClientRect().height))], at).toEqual([320, [34, 34, 34]]);
        }
        await page.keyboard.type('projeler');
        await page.keyboard.press('Enter');
        await expect(page.locator('.inbox-row[data-message-id="a1"]')).toHaveCount(0);
        await expect(page.locator('.move-question-title')).toHaveText(locale === 'en' ? 'Moved to Projeler/2026 and out of Primary' : "Projeler/2026 klasörüne taşındı, Birincil'den çıktı");
        await expect(page.locator('.inbox-row[data-message-id="a2"]')).toBeFocused();
        await expect(page.locator('.reader-message[data-message-id="a2"]')).toBeAttached();
        expect(await serious(page), `${at}, panel`).toEqual([]);
        for (const s of ['.move-question-title', '[data-action="undo-move"]', '[data-action="move-question-close"]']) await expect(page.locator(s), `${at} ${s}`).toBeInViewport({ ratio: 1 });
        const box = await page.evaluate(() => {
          const of = (s: string) => document.querySelector(s)?.getBoundingClientRect() ?? new DOMRect();
          const [panel, pane, bar] = [of('.move-question'), of('.mail-detail'), of('.reply-actions')];
          const el = document.querySelector('.move-question');
          return { width: Math.round(panel.width), end: Math.round(pane.right - panel.right), above: Math.round(bar.top - panel.bottom), inside: panel.top >= pane.top && panel.left >= pane.left, sideways: (el?.scrollWidth ?? 0) - (el?.clientWidth ?? 0) };
        });
        expect(box, at).toEqual({ width: scale === 1 ? 400 : box.width, end: 16, above: 16, inside: true, sideways: 0 });
        await page.keyboard.press('j');
        await expect(page.locator('.reader-message[data-message-id="a3"]')).toBeAttached();
        await page.keyboard.press('e');
        await expect(page.locator('.inbox-row[data-message-id="a3"]')).toHaveCount(0);
        await page.keyboard.press('/');
        await expect(page.locator('#mail-search-text')).toBeFocused();
        await expect(page.locator('.move-question')).toHaveCount(1);
        expect(errors).toEqual([]);
      }
    },
  })),
  ...(['en', 'tr'] as const).map((locale): Scenario => ({
    name: `the question after a move in ${locale}: 47 messages for good by keyboard alone, its measures, and what looks like a control is one (P26.07, rows 1, 20 and 24)`,
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 1000 });
      const errors = await open(page, url(`?folders=ask&actions=1&commands=1&locale=${locale}${locale === 'tr' ? '&theme=dark' : ''}`));
      const words = locale === 'en'
        ? { command: 'permanent', line: 'fatura@posta.limanenerji.example · 47 messages, this one included', domain: 'limanenerji.example and its subdomains · 47 messages', add: 'Add to filter and move 47 messages', done: '47 messages moved. Mail from fatura@posta.limanenerji.example now goes to Faturalar.', two: 'Add to filter and move 3 messages' }
        : { command: 'kalıcı', line: 'fatura@posta.limanenerji.example · bu ileti dahil 47 ileti', domain: 'limanenerji.example ve alt alan adları · 47 ileti', add: 'Filtreye ekle ve 47 iletiyi taşı', done: '47 ileti taşındı. fatura@posta.limanenerji.example adresinden gelenler artık Faturalar klasörüne düşer.', two: 'Filtreye ekle ve 3 iletiyi taşı' };
      const button = page.locator('[data-action="move-apply"]');
      const radio = (value: string) => page.locator(`.move-option input[value="${value}"]`);
      const look = (selector: string) => page.locator(selector).first().evaluate((el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el).cursor]);
      await page.locator('.inbox-row[data-message-id="f47"]').click();
      await expect(page.locator('.reader-bar [data-action="move"]')).toBeVisible();
      await page.keyboard.press('v');
      await expect(page.locator('.menu-search input')).toBeFocused();
      await page.keyboard.type('faturalar');
      await expect(page.locator('[data-folder-move="uf-1"]')).toBeVisible();
      await page.keyboard.press('Enter');
      await expect(radio('once')).toBeChecked();
      await expect(page.locator('.move-option:has([value="senders"]) small')).toHaveText(words.line);
      await expect(page.locator('.move-option:has([value="domain"]) small')).toHaveText(words.domain);
      expect(await serious(page), 'the question').toEqual([]);
      // the palette is the way to it; the arrows choose
      await page.keyboard.press('Control+k');
      await expect(page.locator('.command-palette input')).toBeFocused();
      await page.keyboard.type(words.command);
      await page.keyboard.press('Enter');
      await expect(radio('once')).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(radio('senders')).toBeChecked();
      await expect(button).toHaveText(words.add);
      await expect(page.locator('.move-earlier li > span')).toHaveText(['Fatura 46', 'Fatura 45', 'Fatura 44']);
      expect(await serious(page), 'the longer panel').toEqual([]);
      const size = await page.evaluate(() => {
        const of = (s: string) => document.querySelector(s)?.getBoundingClientRect() ?? new DOMRect();
        return { panel: of('.move-question').width, option: Math.min(...[...document.querySelectorAll('.move-option')].map((x) => x.getBoundingClientRect().height)), radio: of('.move-option .radio').width, box: of('.move-earlier .checkbox').width, line: of('.move-earlier li').height, button: of('[data-action="move-apply"]').height };
      });
      expect(size).toMatchObject({ panel: 400, radio: 20, box: 20, button: 40 });
      expect(size.option).toBeGreaterThanOrEqual(50);
      expect(size.line).toBeGreaterThanOrEqual(22);
      const line = await look('.move-earlier li');
      await page.locator('.move-earlier li').first().hover();
      expect(await look('.move-earlier li')).toEqual(line);
      expect(line[1]).not.toBe('pointer');
      // Space takes the earlier mail away and brings it back; Enter answers
      await page.keyboard.press('Tab');
      await expect(page.locator('[data-action="move-earlier"]')).toBeFocused();
      await page.keyboard.press('Space');
      await expect(page.locator('.move-earlier li')).toHaveCount(0);
      await page.keyboard.press('Space');
      await page.keyboard.press('Enter');
      await expect(page.locator('.move-question-result')).toHaveText(words.done);
      expect(await page.evaluate(() => document.activeElement?.closest('.mail-list') !== null)).toBe(true);
      expect(await serious(page), 'the result').toEqual([]);
      await expect(page.locator('.inbox-row[data-message-id^="f"]')).toHaveCount(0);
      await page.keyboard.press('z');
      await expect(page.locator('.inbox-row[data-message-id="f47"]')).toBeVisible();
      // several senders, one of them at a public service: rows that are controls, and no whole domain
      for (const id of ['g1', 'g2']) await page.locator(`[data-select="${id}"]`).check();
      await page.keyboard.press('v');
      await expect(page.locator('.menu-search input')).toBeFocused();
      await page.keyboard.type('faturalar');
      await expect(page.locator('[data-folder-move="uf-1"]')).toBeVisible();
      await page.keyboard.press('Enter');
      await radio('senders').check();
      await expect(button).toHaveText(words.two);
      await expect(radio('domain')).toHaveCount(0);
      // P26.15: faces of 28 px, 8 px over each other with a ring of 2 px, and no letter under the next one; a line over the earlier mail
      const faces = await page.evaluate(() => [...document.querySelectorAll('.move-question-faces > .avatar')].map((x) => {
        const letters = document.createRange();
        letters.selectNodeContents(x);
        const [r, l] = [x.getBoundingClientRect(), letters.getBoundingClientRect()];
        return { width: r.width, height: r.height, left: r.left, right: r.right, from: l.left, to: l.right, ring: getComputedStyle(x).boxShadow };
      }));
      expect(faces.length).toBe(2);
      for (const [n, f] of faces.entries()) {
        expect([f.width, f.height, f.from >= f.left, f.ring.includes('0px 0px 0px 2px')]).toEqual([28, 28, true, true]);
        const next = faces[n + 1];
        if (next) expect([Math.round(f.right - next.left), f.to <= next.left - 2]).toEqual([8, true]);
      }
      expect(await page.locator('.move-earlier').evaluate((x) => getComputedStyle(x).borderTopWidth)).toBe('1px');
      await page.mouse.move(0, 0);
      const row = await look('.move-sender');
      await page.locator('.move-sender').first().hover();
      const over = await look('.move-sender');
      expect([over[0] === row[0], over[1]]).toEqual([false, 'pointer']);
      expect((await page.locator('.move-sender').first().boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await page.locator('.move-sender b').first().click(); // the whole row is the label
      await expect(page.locator('.move-sender .checkbox').first()).not.toBeChecked();
      await page.locator('.move-sender b').last().click();
      await expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(await serious(page), 'several senders').toEqual([]);
      expect(errors).toEqual([]);
    },
  })),
  ...(['en', 'tr'] as const).map((locale): Scenario => ({
    name: `the panel after a move with more text than fits in ${locale}: title, close and Undo stay in view, the middle scrolls to its end by keyboard (P26.06, row 19)`,
    run: async (page, url) => {
      for (const [width, height, scale] of [[1024, 600, 2], [1024, 600, 1.5], [390, 844, 2]] as const) {
        await page.setViewportSize({ width, height });
        const errors = await open(page, url(`?folders=long&actions=1&commands=1&locale=${locale}&textScale=${scale}`));
        const at = `${width} ${scale} ${locale}`;
        if (width < 640) await page.locator('[data-action="boxes"]').click();
        await page.locator('[data-user-folder="uf-1"]').first().click();
        await page.locator('.inbox-row[data-message-id="a2"]').click();
        await page.keyboard.press('v');
        await page.keyboard.type('projeler');
        await expect(page.locator('[data-folder-move="uf-2"]')).toBeVisible();
        await page.keyboard.press('Enter');
        await expect(page.locator('.move-question-also')).toContainText('Arşiv 8');
        await expect(page.locator('.move-option:has([value="senders"]) small')).toContainText(' · '); // the numbers came, and with them another line
        const look = () => page.evaluate(() => {
          const panel = document.querySelector<HTMLElement>('.move-question');
          const middle = document.querySelector<HTMLElement>('.move-question-middle');
          const pane = document.querySelector('.move-question-place')?.parentElement;
          if (!panel || !pane) throw new Error('no panel');
          const p = panel.getBoundingClientRect();
          const parts = ['.move-question-title', '[data-action="move-question-close"]', '[data-action="undo-move"]'].map((s) => {
            const el = document.querySelector<HTMLElement>(s);
            const r = el?.getBoundingClientRect() ?? new DOMRect();
            // seen: inside the panel, and the point in its middle belongs to it
            return { s, top: Math.round(r.top), seen: r.height > 0 && r.top >= p.top && r.bottom <= p.bottom && el?.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) === true };
          });
          const title = document.querySelector('.move-question-title');
          return { parts, titleOver: (title?.scrollHeight ?? 0) - (title?.clientHeight ?? 0), // a sheet (P26.09) takes at most 92 % of the screen
            low: p.height <= (panel.matches('[data-sheet]') ? (document.querySelector('.workspace')?.getBoundingClientRect().height ?? 0) * 0.92 : pane.getBoundingClientRect().height - 96) + 1, inWindow: p.top >= 0 && p.bottom <= innerHeight, panelScrolls: panel.scrollHeight - panel.clientHeight, sideways: panel.scrollWidth - panel.clientWidth,
            middle: middle ? { over: middle.scrollHeight - middle.clientHeight, height: middle.clientHeight, top: Math.round(middle.scrollTop) } : null };
        });
        const before = await look();
        expect(before, at).toMatchObject({ parts: before.parts.map(({ s, top }) => ({ s, top, seen: true })), low: true, inWindow: true, panelScrolls: 0, sideways: 0 });
        expect(before.middle?.over, `${at}: there is something to scroll`).toBeGreaterThan(0);
        expect(before.middle?.height, `${at}: some lines of it are seen`).toBeGreaterThanOrEqual(50);
        // a name of 80 characters at 200 % in the lowest window is the one case in which the title scrolls too
        if (scale < 2) expect(before.titleOver, at).toBeLessThanOrEqual(1);
        expect(await serious(page), at).toEqual([]);
        await page.locator('.move-question-middle').focus();
        await expect(page.locator('.move-question-middle')).toBeFocused();
        await page.keyboard.press('End');
        await expect.poll(async () => (await look()).middle, { message: at }).toMatchObject({ top: before.middle?.over });
        expect((await look()).parts, `${at}, at the end`).toEqual(before.parts);
        expect(errors).toEqual([]);
      }
    },
  })),
  ...(['en', 'tr'] as const).map((locale): Scenario => ({
    name: `the main button of the panel after a move in ${locale} is whole and in view at every scroll, with other folders under "also goes to" (P26.15, row 14)`,
    run: async (page, url) => {
      for (const [width, height, scale] of [[1024, 768, 1], [1440, 600, 1], [1024, 768, 2], [1440, 600, 2]] as const) {
        await page.setViewportSize({ width, height });
        const errors = await open(page, url(`?folders=long&actions=1&commands=1&locale=${locale}&textScale=${scale}`));
        const at = `${width} x ${height}, ${scale}, ${locale}`;
        await page.locator('.inbox-row[data-message-id="a2"]').click();
        await page.keyboard.press('v');
        await page.keyboard.type('projeler');
        await expect(page.locator('[data-folder-move="uf-2"]')).toBeVisible();
        await page.keyboard.press('Enter');
        await page.locator('.move-option input[value="senders"]').check();
        expect(await page.locator('.move-also').count(), at).toBeGreaterThanOrEqual(2);
        await expect(page.locator('.move-option:has([value="senders"]) small')).toContainText(' · ');
        const look = () => page.evaluate(() => {
          const of = (s: string) => document.querySelector<HTMLElement>(s) as HTMLElement;
          const [button, middle, panel] = [of('[data-action="move-apply"]'), of('.move-question-middle'), of('.move-question')];
          const [b, m, p] = [button, middle, panel].map((x) => x.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
          // its corners belong to it: nothing cuts it or lies over it
          const own = [[b.left + 8, b.top + 2], [b.right - 8, b.top + 2], [b.left + 8, b.bottom - 2], [b.right - 8, b.bottom - 2]].every(([x = 0, y = 0]) => button.contains(document.elementFromPoint(x, y)));
          return { whole: own && b.top >= m.top && b.bottom <= m.bottom + 1 && b.bottom <= p.bottom && b.bottom <= innerHeight, words: button.scrollHeight <= button.clientHeight + 1 && button.scrollWidth <= button.clientWidth + 1,
            over: middle.scrollHeight - middle.clientHeight, top: Math.round(middle.scrollTop), sideways: panel.scrollWidth - panel.clientWidth, free: Math.round(b.top - m.top) };
        });
        const before = await look();
        expect(before, at).toMatchObject({ whole: true, words: true, sideways: 0 });
        expect(before.over, `${at}: there is something to scroll`).toBeGreaterThan(0);
        expect(before.free, `${at}: a line over the button is seen`).toBeGreaterThanOrEqual(20);
        await page.locator('.move-question-middle').focus();
        await page.keyboard.press('PageDown');
        await expect.poll(async () => (await look()).top, { message: at }).toBeGreaterThan(0);
        expect((await look()).whole, `${at}, on the way`).toBe(true);
        await page.keyboard.press('End');
        await expect.poll(async () => { const { top, over } = await look(); return Math.abs(top - over) <= 1; }, { message: at }).toBe(true);
        expect(await look(), `${at}, at the end`).toMatchObject({ whole: true, words: true });
        expect(await serious(page), at).toEqual([]);
        expect(errors).toEqual([]);
      }
    },
  })),
  ...(['en', 'tr'] as const).map((locale, i): Scenario => ({
    name: `the page of a folder by keyboard in ${locale}: the filter in place, widened and back, the changes, at 1440, 1024 and 390 px (P25.09)`,
    run: async (page, url) => {
      for (const [n, [width, height]] of ([[1440, 900], [1024, 768], [390, 844]] as const).entries()) {
        await page.setViewportSize({ width, height });
        const errors = await open(page, url(`?folders=1&locale=${locale}&textScale=${n % 2 === i ? '1.5' : '1'}${n === 1 ? '&density=compact' : ''}${n === 2 ? '&theme=dark' : ''}`));
        const at = `${width} ${locale}`;
        const enter = async (selector: string) => {
          await page.locator(selector).focus();
          await page.keyboard.press('Enter');
        };
        if (width < 640) await enter('[data-action="boxes"]');
        await enter('[data-user-folder="uf-1"]');
        await expect(page.locator('button.filter-line')).toBeVisible();
        expect(await pageFaults(page), at).toEqual([]);
        expect(await serious(page), at).toEqual([]);
        await enter('.filter-line');
        const own = width < 640 ? '.folder-editor' : '.filter-place';
        await expect(page.locator(`${own} .preview-row`).first()).toBeVisible();
        expect(await isIn(page, own), at).toBe(true);
        if (width >= 640) {
          await expect(page.locator('.preview-row').first()).toHaveCSS('height', `${await page.locator('.preview-row').first().evaluate((el) => (el as HTMLElement).style.height)}`);
          await enter('.filter-place [data-action="add-value"]');
          await page.keyboard.type('ayse@firma.example');
          await page.keyboard.press('Enter');
          await page.keyboard.type('zeyn');
          expect(await pageFaults(page), `${at}, in place`).toEqual([]);
          expect(await serious(page), `${at}, in place`).toEqual([]);
          const field = page.locator('.value-input:focus');
          await enter('[data-action="filter-frame"]');
          await expect(page.locator('.folder-editor')).toBeVisible();
          await expect(field).toHaveValue('zeyn');
          await enter('[data-action="filter-frame"]');
          await expect(page.locator('.filter-place')).toBeVisible();
          await expect(field).toHaveValue('zeyn');
          // the foot can be reached and seen, however little height is left
          await page.locator('.filter-place [data-action="folder-save"]').focus();
          await expect(page.locator('.filter-place [data-action="folder-save"]')).toBeInViewport({ ratio: 1 });
          await page.keyboard.press('Escape');
          await expect(page.locator('[data-action="folder-keep"]')).toBeFocused();
          await enter('[data-action="folder-discard"]');
        } else await page.keyboard.press('Escape');
        await expect(page.locator('button.filter-line')).toBeFocused();
        await enter('[data-action="folder-page-more"]');
        await page.keyboard.press('End');
        for (let k = 0; k < 8 && !(await page.evaluate(() => (document.activeElement as HTMLElement).dataset['menuItem'] === 'changes')); k++) await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Enter');
        await expect(page.locator('.change-row')).toHaveCount(4);
        await expect(page.locator('[data-action="changes-close"]')).toBeFocused();
        expect(await pageFaults(page), `${at}, changes`).toEqual([]);
        await page.keyboard.press('Escape');
        await expect(page.locator('[data-action="folder-page-more"]')).toBeFocused();
        expect(errors).toEqual([]);
      }
    },
  })),
  ...(['en', 'tr'] as const).map((locale, i): Scenario => ({
    name: `1440, 1024, 800 and 390 px in ${locale}: no overflow, the foot in view, axe clean, the focus inside and back`,
    run: async (page, url) => {
      for (const [n, [width, height]] of ([[1440, 900], [1024, 768], [800, 700], [390, 844]] as const).entries()) {
        await page.setViewportSize({ width, height });
        const errors = await open(page, url(`?folders=1&locale=${locale}&textScale=${n % 2 === i ? '1.5' : '1'}${n > 1 ? '&theme=dark' : ''}`));
        await openEditor(page);
        await expect(page.locator('.preview-row').first()).toBeAttached();
        const at = `${width} ${locale}`;
        expect(await faults(page), at).toEqual([]);
        for (const [add, field] of [['add-condition', 'subject'], ['add-except', 'subject'], ['add-card', 'from']] as const) {
          await page.locator(`.folder-editor [data-action="${add}"]`).last().click();
          const menu = await page.locator('.folder-editor .menu').boundingBox();
          expect((menu?.x ?? -1) >= 0 && (menu?.x ?? 0) + (menu?.width ?? 0) <= width, `${at} ${add}`).toBe(true);
          // by the keyboard: the preview of the last condition may still move the menu between press and release of a mouse
          await page.locator(`.folder-editor [data-menu-item="${field}"]`).press('Enter');
          await expect(page.locator('.folder-editor .value-input:focus')).toBeVisible();
          await page.keyboard.type(field === 'subject' ? 'Donaudampfschifffahrtsgesellschaftskapitän' : `${'uzun-bir-ad'.repeat(5)}@firma.example`);
          await page.keyboard.press('Enter');
        }
        expect(await faults(page), `${at}, many conditions`).toEqual([]);
        expect(await serious(page), at).toEqual([]);
        for (let k = 0; k < 40; k++) await page.keyboard.press('Tab');
        expect(await page.evaluate(() => document.querySelector('.folder-editor')?.contains(document.activeElement)), at).toBe(true);
        await page.keyboard.press('Escape');
        await expect(page.locator('[data-action="folder-keep"]')).toBeFocused();
        await page.locator('[data-action="folder-discard"]').click();
        await expect(page.locator('.folder-editor')).toHaveCount(0);
        await expect(page.locator('.folder-row').first().locator('[data-action="folder-more"]')).toBeFocused();
        expect(errors).toEqual([]);
      }
    },
  })),
];
