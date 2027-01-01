// SPDX-License-Identifier: AGPL-3.0-only
// P12.08 — accessibility and Turkish in a real browser (docs/product/ux.md: screen readers (ARIA), focus order, full
// keyboard operability, RTL, high contrast, reduced motion/transparency, type scaling; I-14 English + Turkish).
// Expected:
//   * axe-core (WCAG 2.0/2.1/2.2 A + AA rules) finds no serious or critical violation on the start page and on every
//     mail screen harness, in English and Turkish, light and dark, more contrast, right to left and at 200 % text;
//   * <html lang> names the UI language the browser asked for (tr-TR → "tr", anything unsupported → "en") and dir is
//     ltr for both shipped languages;
//   * Tab walks the three panes in reading order (sidebar → list → reader), in RTL too, and every stop shows a focus
//     ring;
//   * the OS settings apply with no app setting: prefers-reduced-motion → 0 ms motion, prefers-contrast: more → the
//     more-contrast palette (text 7:1), prefers-reduced-transparency → opaque surfaces;
//   * at text scale 2 the type is twice as large and the three-pane layout does not scroll sideways.
// P17.07 (accessibility audit) extends it:
//   * axe covers every mail harness the product mounts: also the optimistic actions, search, sync health, box groups
//     and the attachment/contacts explorer (EN and TR);
//   * a keyboard-only journey (no pointer event at all) reaches every pane: Tab to a message, Enter opens it, J/K step
//     through the list, Shift+R and the palette switch views, Mod+K opens the palette with the focus in its field, typing and
//     Enter runs a command, Escape closes it and gives the focus back; the shortcut dialog opens from the palette;
//   * a modal dialog keeps the keyboard inside: Tab and Shift+Tab never leave the open palette or shortcut dialog.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { palettes } from '../src/design/tokens';
import en from '../src/i18n/locales/en.json' with { type: 'json' };
import tr from '../src/i18n/locales/tr.json' with { type: 'json' };
import { ProductBackend } from './journeys-support';
import { ownReloadsEnded, ridesOutNetworkChange, test } from './network-change';
import { SessionBackend } from './session-support';

/** English and Turkish, each light and dark (P22.03: every list in all four). */
const LOOKS = ['', '&locale=tr', '&theme=dark', '&locale=tr&theme=dark'];
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function serious(page: Page, within?: string): Promise<string[]> {
  const axe = new AxeBuilder({ page }).withTags(WCAG);
  const r = await (within === undefined ? axe : axe.include(within)).analyze();
  return r.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

async function harness(page: Page, name: string, query = ''): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/e2e/harness/${name}.html${query}`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  return errors;
}

const SCREENS: [string, string, number][] = [
  ['workspace', '', 1280],
  ['workspace', '?locale=tr&theme=dark', 1280],
  ['workspace', '?locale=tr', 1280],
  ['workspace', '?theme=dark', 1280],
  ['workspace', '?contrast=more', 1280],
  ['workspace', '?theme=dark&contrast=more&locale=tr', 800],
  ['workspace', '?dir=rtl', 1280],
  ['workspace', '?textScale=2', 1280],
  ['workspace', '?locale=tr', 390],
  ['workspace', '?density=compact', 1280],
  ['workspace', '?density=compact&locale=tr', 1280],
  ['workspace', '?density=compact&theme=dark', 1280],
  ['workspace', '?density=compact&locale=tr&theme=dark', 1280],
  ['workspace', '?folders=1', 1280],
  ['workspace', '?folders=1&locale=tr&theme=dark', 1280],
  ['reader', '', 1280],
  ['reader', '?locale=tr', 1280],
  ['inbox', '', 1280],
  ['boxes', '', 1280],
  ['screener', '', 1280],
  ['action-views', '?locale=tr', 1280],
  // P17.07: the remaining harnesses
  ['actions', '', 1280],
  ['actions', '?locale=tr', 1280],
  ['search', '', 1280],
  ['search', '?locale=tr', 1280],
  ['health', '', 1280],
  ['health', '?locale=tr&net=offline', 1280],
  ['box-groups', '', 1280],
  ['explorer', '', 1280],
  ['explorer', '?locale=tr', 1280],
  ['reader-pane', '', 1440],
  ['reader-pane', '?locale=tr&theme=dark', 1440], // the pane without a message
  // P22.01: every control in every state
  ['controls', '', 1280],
  ['controls', '?theme=dark&locale=tr', 1280],
  ['controls', '?contrast=more', 1280],
  ['controls', '?theme=dark&contrast=more', 1280],
  ['controls', '?textScale=2', 1280],
  ['controls', '?dir=rtl', 1280],
  ['controls', '?density=compact&locale=tr', 390],
];

for (const [name, query, width] of SCREENS) {
  test(`axe: ${name}${query} at ${width}px has no serious violation`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const errors = await harness(page, name, query);
    await expect(page.locator('#app-root button').first()).toBeVisible();
    expect(await serious(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

// P25.07: the folders of the user with their menu and dialogs, English and Turkish, light and dark, beside the list and on a phone.
for (const [query, width] of [['', 1280], ['&locale=tr&theme=dark', 1280], ['&locale=tr', 390], ['&theme=dark', 390]] as const) {
  test(`axe: folders, their menu and dialogs${query} at ${width}px (P25.07)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const errors = await harness(page, 'workspace', `?folders=1${query}`);
    if (width < 640) await page.locator('[data-action="boxes"]').click();
    const row = page.locator('.folder-row').first();
    const more = row.locator('[data-action="folder-more"]');
    await more.focus();
    await page.keyboard.press('Enter');
    await expect(row.locator('[role="menuitem"]').first()).toBeFocused();
    expect(await serious(page), 'menu').toEqual([]);
    await page.keyboard.press('Escape');
    for (const item of ['filter', 'rename', 'look', 'delete']) {
      await more.click();
      await row.locator(`[data-menu-item="${item}"]`).click();
      await expect(page.locator('.dialog')).toBeVisible();
      expect(await serious(page), item).toEqual([]);
      await page.keyboard.press('Escape');
      await expect(more).toBeFocused();
    }
    await page.locator('[data-action="folder-new"]').click();
    await expect(page.locator('.folder-editor #folder-name')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('.field-error')).toBeVisible();
    expect(await serious(page), 'refused').toEqual([]);
    await page.keyboard.press('Escape');
    // the page of a folder (P25.09): the line, the editor in its place, the changes, no filter
    await row.locator('.tree-item').click();
    await expect(page.locator('.filter-line')).toBeVisible();
    expect(await serious(page), 'page').toEqual([]);
    await page.locator('[data-action="filter-line"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator(width < 640 ? '.folder-editor' : '.filter-place')).toBeVisible();
    await expect(page.locator('.preview-row').first()).toBeVisible();
    expect(await serious(page), 'in place').toEqual([]);
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-action="filter-line"]')).toBeFocused();
    await page.locator('[data-action="folder-page-more"]').click();
    await page.locator('[data-menu-item="changes"]').click();
    await expect(page.locator('.change-row')).toHaveCount(4);
    expect(await serious(page), 'changes').toEqual([]);
    await page.keyboard.press('Escape');
    if (width < 640) await page.locator('[data-action="boxes"]').click();
    await page.locator('[data-user-folder="uf-3"]').click();
    await expect(page.locator('.folder-empty')).toBeVisible();
    expect(await serious(page), 'empty').toEqual([]);
    expect(errors).toEqual([]);
  });
}

// P26.03: the strip with eight pinned folders: axe with and without the open menu, and every item once with Tab, then the list.
for (const [query, width] of [['', 1024], ['&theme=dark', 1024], ['&locale=tr', 1024], ['&locale=tr&theme=dark', 1024], ['', 390], ['&locale=tr&theme=dark', 390]] as const) {
  test(`axe and Tab: the strip of the pinned folders${query} at ${width}px (P26.03)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const errors = await harness(page, 'workspace', `?folders=pinned&commands=1${query}`);
    const shown = page.locator('.folder-strip li:not([hidden]) > button, .folder-strip .strip-more:not([hidden]) > button');
    await expect(page.locator('[data-strip="uf-1"] .strip-count')).toHaveText(/1$/); // its scan never ends here
    expect(await serious(page), 'closed').toEqual([]);
    const n = await shown.count();
    expect(n).toBeGreaterThan(3);
    await shown.first().focus();
    for (let i = 0; i < n; i++) {
      await expect(shown.nth(i)).toBeFocused();
      const ring = await shown.nth(i).evaluate((x) => [getComputedStyle(x).outlineStyle, Number.parseFloat(getComputedStyle(x).outlineWidth), Number.parseFloat(getComputedStyle(x).outlineOffset)]);
      expect(ring[0], `${i}`).not.toBe('none');
      expect(Number(ring[1]) + Number(ring[2]), `${i}: inside the item`).toBeLessThanOrEqual(0);
      await page.keyboard.press('ArrowRight'); // no tab list
      await expect(shown.nth(i)).toBeFocused();
      await page.keyboard.press('Tab');
    }
    expect(await page.evaluate(() => document.activeElement?.closest('.mail-list') !== null)).toBe(true);
    if (width >= 640) {
      await page.locator('[data-action="strip-more"]').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('.strip-more [role="menuitem"]').first()).toBeFocused();
      expect(await serious(page), 'menu').toEqual([]);
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await expect(page.locator('[data-strip="uf-8"]')).toHaveAttribute('aria-current', 'page');
      await expect(page.locator('[data-action="strip-more"]')).toBeFocused();
      expect(await serious(page), 'the hidden one, opened').toEqual([]);
    }
    expect(errors).toEqual([]);
  });
}

// P26.14, 9: a row is held over a target, over one that is off and over nothing: axe, and every text and icon measured, because axe leaves out what
// has its ground from a pseudo-element, as the targets do.
const faint = (page: Page) => page.evaluate(() => {
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!canvas) throw new Error('no canvas');
  type Rgba = [number, number, number, number];
  const read = (color: string): Rgba => {
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = canvas.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => (top[i] ?? 0) * top[3] + (under[i] ?? 0) * (1 - top[3])).concat(1) as Rgba;
  const light = (c: Rgba) => [0.2126, 0.7152, 0.0722].reduce((sum, w, i) => {
    const v = (c[i] ?? 0) / 255;
    return sum + w * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  }, 0);
  const ratio = (a: Rgba, b: Rgba) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
  /** Every ground from the page up to the element, and how much of the element is seen. */
  const ground = (el: Element) => {
    const up: Element[] = [];
    for (let x: Element | null = el; x; x = x.parentElement) up.unshift(x);
    let under: Rgba = [255, 255, 255, 1];
    let seen = 1;
    for (const x of up) {
      const style = getComputedStyle(x);
      seen *= Number(style.opacity);
      under = over(read(style.backgroundColor), under);
      for (const part of ['::before', '::after']) {
        const s = getComputedStyle(x, part);
        if (s.content !== 'none' && s.zIndex === '-1') under = over(read(s.backgroundColor), under);
      }
    }
    return { under, seen };
  };
  const out = new Set<string>();
  const test = (el: Element, color: string, least: number, what: string) => {
    const box = el.getBoundingClientRect();
    if (box.width <= 1 || box.height <= 1 || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || el.closest('.visually-hidden, :disabled, [aria-disabled="true"]')) return;
    const { under, seen } = ground(el);
    const [r, g, b, a] = read(color);
    const is = ratio(over([r, g, b, a * seen], under), under);
    if (is < least) out.add(`${is.toFixed(2)} ${what} in ${el.closest('[class]')?.className.toString() ?? el.tagName}`);
  };
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n = 0;
  while (texts.nextNode()) {
    const el = texts.currentNode.parentElement;
    if (!el || !texts.currentNode.textContent?.trim() || el.closest('script, style, noscript')) continue;
    n++;
    test(el, getComputedStyle(el).color, 4.5, `"${texts.currentNode.textContent.trim().slice(0, 30)}"`);
  }
  for (const icon of document.querySelectorAll('svg.icon')) test(icon, getComputedStyle(icon).color, 3, 'icon');
  for (const el of document.querySelectorAll('[data-drop="on"], [data-drop="over"]')) {
    const inner = ['::before', '::after'].map((part) => getComputedStyle(el, part)).find((s) => s.content !== 'none' && s.boxShadow !== 'none')?.boxShadow ?? getComputedStyle(el).boxShadow;
    const color = /^(?:rgba?|color)\([^)]*\)/.exec(inner)?.[0];
    if (el.parentElement && el.getBoundingClientRect().width > 0) test(el, color ?? 'transparent', 3, 'frame');
  }
  return { n, faint: [...out] };
});
for (const query of ['', '&theme=dark', '&contrast=more', '&theme=dark&contrast=more', '&locale=tr&density=compact'] as const) {
  test(`contrast: every text while a message is dragged${query} (P26.14)`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors = await harness(page, 'workspace', `?folders=pinned&labels=1&foot=1&actions=1&commands=1${query}`);
    const middle = async (selector: string) => {
      const box = await page.locator(selector).boundingBox();
      if (!box) throw new Error(`no ${selector}`);
      return [box.x + box.width / 2, box.y + box.height / 2] as const;
    };
    /** Holds the row over each of them. */
    const hold = async (id: string, ...targets: [string, string | null][]) => {
      await page.mouse.move(...await middle(`.inbox-row[data-message-id="${id}"]`));
      await page.mouse.down();
      for (const [target, drop] of targets) {
        await page.mouse.move(...await middle(target), { steps: 4 });
        if (drop !== null) await expect(page.locator(target)).toHaveAttribute('data-drop', drop);
        const seen = await faint(page);
        expect(seen.n, target).toBeGreaterThan(60);
        expect(seen.faint, target).toEqual([]);
        expect(await serious(page), target).toEqual([]);
      }
      await page.keyboard.press('Escape');
      await page.mouse.up();
    };
    await page.locator('.inbox-row[data-message-id="a2"]').click();
    await page.locator('[data-select="a1"]').check();
    await page.locator('[data-select="a2"]').check();
    await hold('a1', ['.folder-row > [data-user-folder="uf-4"]', 'over'], ['[data-strip="uf-2"]', 'over'], ['.reader-message', null]);
    await hold('b1', ['.tree-item[data-view="junk"]', 'off']); // unticked, and its mailbox has no Spam
    await page.locator('.tree-item[data-view="junk"]').click();
    await hold('a6', ['[data-strip="uf-2"]', 'off'], ['.folder-row > [data-user-folder="uf-1"]', 'off']);
    expect(errors).toEqual([]);
  });
}

// P26.09: the selection, the sheet of the folders and the question of a phone, by keyboard: axe in each state, and the focus stays where it belongs.
for (const query of ['', '&locale=tr&theme=dark', '&dir=rtl', '&locale=tr&textScale=2'] as const) {
  test(`axe and keyboard: moving on a phone${query} (P26.09)`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const errors = await harness(page, 'workspace', `?folders=ask&actions=1&commands=1${query}`);
    await page.locator('.inbox-row[data-message-id="f47"]').focus();
    await page.keyboard.press('x');
    await expect(page.locator('.selection-bar')).toBeVisible();
    expect(await serious(page), 'selection').toEqual([]);
    await page.keyboard.press('v');
    await expect(page.locator('.move-sheet input')).toBeFocused();
    expect(await serious(page), 'folders').toEqual([]);
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('[data-action="move-sheet-close"]')).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.type('fatura');
    await page.keyboard.press('Enter');
    await expect(page.locator('.move-question')).toBeVisible();
    await expect(page.locator('#workspace-list-title')).toBeFocused();
    expect(await serious(page), 'question').toEqual([]);
    await page.locator('.move-option input[value="senders"]').check();
    await expect(page.locator('.move-earlier li')).toHaveCount(3);
    expect(await serious(page), 'for good').toEqual([]);
    await page.locator('[data-action="move-apply"]').click();
    await expect(page.locator('[data-action="move-finish"]')).toBeVisible();
    expect(await serious(page), 'result').toEqual([]);
    expect(errors).toEqual([]);
  });
}

// P26.04: the pin of a row, the question for the ninth pin and the menu of a strip item, by keyboard: axe, sizes, and inside the window.
for (const [query, width, height] of [['', 1440, 900], ['&locale=tr&theme=dark', 1440, 900], ['&theme=dark', 700, 420], ['', 390, 844], ['&locale=tr&theme=dark', 390, 844]] as const) {
  test(`axe: the pin and the question for the ninth${query} at ${width}px (P26.04)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const errors = await harness(page, 'workspace', `?folders=ninth${query}`);
    if (width < 1024) await page.locator('[data-action="boxes"], [data-action="toggle-sidebar"]').filter({ visible: true }).first().click();
    const pin = page.locator('[data-pin="uf-9"]');
    await pin.scrollIntoViewIfNeeded();
    const box = async (of: typeof pin) => (await of.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
    const size = await box(pin);
    if (width < 640) expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(44);
    else expect([size.width, size.height]).toEqual([32, 32]);
    await pin.focus();
    await page.keyboard.press('Enter');
    const swap = page.locator('.pin-swap');
    await expect(page.locator('[data-replace="uf-1"]')).toBeFocused();
    expect(await serious(page), 'question').toEqual([]);
    await swap.evaluate((x) => Promise.all(x.getAnimations().map((a) => a.finished)));
    const [q, close] = [await box(swap), await box(page.locator('[data-action="pin-swap-close"]'))];
    expect(q.x >= 0 && q.y >= 0 && q.x + q.width <= width && q.y + q.height <= height, JSON.stringify(q)).toBe(true);
    if (width < 640) expect([q.x, q.width, q.y + q.height]).toEqual([0, width, height]); // a sheet
    else {
      expect([q.width, close.width, close.height]).toEqual([272, 32, 32]);
      expect(q.x).toBeGreaterThanOrEqual(size.x + size.width);
      expect(await page.locator('.pin-swap .menu-item').evaluateAll((all) => all.map((x) => x.getBoundingClientRect().height))).toEqual(Array(8).fill(36));
    }
    for (let i = 0; i < 9; i++) await page.keyboard.press('Tab'); // the eight and the close button, then the first again
    await expect(page.locator('[data-replace="uf-1"]')).toBeFocused();
    for (const [key, id] of [['ArrowDown', 2], ['End', 8], ['ArrowDown', 1], ['ArrowUp', 8], ['Home', 1]] as const) { // P26.19
      await page.keyboard.press(key);
      await expect(page.locator(`[data-replace="uf-${id}"]`)).toBeFocused();
    }
    await page.keyboard.press('Escape');
    await expect(swap).toHaveCount(0);
    await expect(pin).toBeFocused();
    if (width === 1440) {
      const item = page.locator('[data-strip="uf-2"]');
      await item.focus();
      await page.keyboard.press('Shift+F10');
      await expect(page.locator('.strip-menu [data-menu-item="earlier"]')).toBeFocused();
      expect(await serious(page), 'menu of the strip').toEqual([]);
      const [menu, own] = [await box(page.locator('.strip-menu .menu')), await box(item)];
      expect([Math.round(menu.x), menu.y >= own.y + own.height]).toEqual([Math.round(own.x), true]);
      await page.keyboard.press('Enter');
      await expect(page.locator('.folder-strip li').nth(1).locator('[data-strip]')).toHaveAttribute('data-strip', 'uf-2');
      await expect(item).toBeFocused();
    }
    expect(errors).toEqual([]);
  });
}

// P25.09: the other states of a folder's page. A state without its own look is still another text and another control.
for (const [query, width] of [['', 1280], ['&locale=tr&theme=dark', 1280], ['&locale=tr', 390], ['&theme=dark', 390]] as const) {
  test(`axe: every state of a folder's page${query} at ${width}px (P25.09)`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 800 });
    const errors: string[] = [];
    const open = async (state: string) => {
      if (width < 640) await page.locator('[data-action="boxes"]').click();
      await page.locator(`[data-user-folder="uf-${state}"]`).click();
      await expect(page.locator(`[data-selection="user-folder:uf-${state}"] .folder-filter`)).toBeVisible();
    };
    // what only this state draws, so that no other page is looked at by mistake
    const STATES = [
      ['paused', '.filter-line[data-tone="warning"] [data-action="folder-resume"]'],
      ['nothing', '.folder-empty[data-inbox="empty"]'],
      ['scanning', '.folder-empty[data-inbox="scanning"]'],
      ['partly', '.folder-scan'],
      ['newer', '.filter-line[data-static]'],
      ['waits', '.filter-line[data-tone="warning"] [data-action="open-filter"]'],
    ] as const;
    errors.push(...await harness(page, 'workspace', `?folders=states${query}`));
    for (const [state, own] of STATES) {
      await open(state);
      await expect(page.locator(own)).toBeVisible();
      expect(await serious(page), state).toEqual([]);
    }
    await page.locator('[data-action="folder-page-more"]').click();
    await page.locator('[data-menu-item="changes"]').click();
    await expect(page.locator('.folder-changes [data-action="changes-again"]')).toBeVisible();
    expect(await serious(page), 'changes without a connection').toEqual([]);
    // a public computer: the same scan with its reason, in the empty page and over a list
    errors.push(...await harness(page, 'workspace', `?folders=public${query}`));
    const reason = (query.includes('locale=tr') ? tr : en)['folders.temporary'];
    for (const [state, own] of [['scanning', '.folder-empty'], ['partly', '.folder-scan']] as const) {
      await open(state);
      await expect(page.locator(own)).toContainText(reason);
      expect(await serious(page), `public computer, ${state}`).toEqual([]);
    }
    expect(errors).toEqual([]);
  });
}

// P22.06: the screens before a session. Each at both widths, in both languages and themes, and once at 360 px with twice the text.
for (const state of ['default', 'remembered', 'server', 'checking', 'setup', 'refused', 'expired', 'revoked', 'deletion', 'consent-first', 'consent', 'returned', 'locked']) {
  test(`axe: ${state} before a session (P22.06)`, async ({ page }) => {
    test.setTimeout(120_000);
    for (const [query, width] of [['', 1280], ['&locale=tr&theme=dark', 1280], ['&locale=tr', 390], ['&theme=dark', 390], ['&locale=tr&textScale=2', 360], ['&dir=rtl', 360]] as const) {
      await page.setViewportSize({ width, height: 800 });
      const errors = await harness(page, 'auth', `?state=${state}${query}`);
      await expect(page.locator('h1')).toBeVisible();
      expect(await serious(page), query).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${query} at ${width}`).toBeLessThanOrEqual(0);
      expect(errors).toEqual([]);
    }
  });
}

// P22.06: every screen of onboarding, reached with the keyboard alone, with axe and no sideways scrolling on each.
for (const [query, width] of [['', 1280], ['&locale=tr&theme=dark', 1280], ['&theme=dark', 390], ['&locale=tr', 390], ['&locale=tr&textScale=2', 360]] as const) {
  test(`axe and keyboard: onboarding${query} at ${width}px (P22.06)`, async ({ page }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width, height: 800 });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const start = async (state: string) => {
      await page.goto(`/e2e/harness/auth.html?state=${state}${query}`);
      await expect(page.locator('h1')).toBeFocused({ timeout: 20_000 });
    };
    const looksGood = async (what: string) => {
      expect(await serious(page), what).toEqual([]);
      expect(await page.evaluate(() => document.querySelector('.onboarding-screen') === null ? 0
        : (document.querySelector('.onboarding-screen') as HTMLElement).scrollWidth - innerWidth), what).toBeLessThanOrEqual(0);
    };
    const press = async (selector: string) => {
      await page.locator(selector).first().focus();
      await page.keyboard.press('Enter');
    };
    const fill = async (selector: string, value: string) => {
      await page.locator(selector).fill(value);
      await page.keyboard.press('Enter');
    };
    const guide = (screen: string) => expect(page.locator(`[data-screen="${screen}"]`)).toBeVisible();

    await start('onboarding-add');
    await looksGood('providers');
    await press('[data-preset="gmail"]');
    await guide('email');
    await fill('#gmail-email', 'deniz');
    await looksGood('a wrong address');
    await fill('#gmail-email', 'deniz.aksoy@gmail.com');
    await guide('advancedProtection');
    await looksGood('question');
    await press('.onboarding-answers button:nth-child(2)');
    await press('.onboarding-answers button:nth-child(2)');
    await guide('enableTwoStep');
    await looksGood('turn on 2-Step Verification');
    await press('.page-actions button');
    await guide('createPassword');
    await looksGood('steps');
    await press('.page-actions button');
    await guide('enterPassword');
    await fill('#gmail-secret', 'abcd efgh ijkl mnop');
    await expect(page.locator('[data-action="show-steps"]')).toBeVisible();
    await expect(page.locator('#gmail-secret')).toBeFocused();
    await expect(page.locator('#gmail-secret')).toHaveValue('');
    await looksGood('refused');
    await fill('#gmail-secret', 'abcd efgh ijkl mnop');
    await expect(page.locator('[data-step="first-inbox"] [data-connection="connected"]')).toBeVisible();
    await looksGood('first sync');
    await press('[data-action="onboarding-intro"]');
    await looksGood('introduction');
    await press('[data-action="onboarding-back"]');
    await press('[data-action="onboarding-ai"]');
    await looksGood('AI');

    await start('onboarding');
    await press('[data-preset="google_workspace"]');
    await fill('#gmail-email', 'deniz@okul.example');
    await press('.onboarding-answers button:nth-child(2)');
    await press('.onboarding-answers button:nth-child(1)');
    await press('.page-actions .btn-link');
    await guide('blockedAdmin');
    await press('[data-action="copy-admin-message"]');
    await looksGood('admin');
    await start('onboarding');
    await press('[data-preset="microsoft_365"]');
    await looksGood('Microsoft');
    await start('onboarding');
    await press('[data-preset="icloud"]');
    await looksGood('app password');
    await start('onboarding');
    await press('[data-preset="other"]');
    await fill('#other-email', 'iletisim@kiyidernegi.example');
    await fill('#other-smtp-host', '');
    await expect(page.locator('#other-smtp-host-error')).toBeVisible();
    await looksGood('servers');
    expect(errors).toEqual([]);
  });
}

test('axe and keyboard: data of an ended session goes only after the question (P22.06)', async ({ page }) => {
  await harness(page, 'auth', '?state=expired&locale=tr');
  const remove = page.locator('[data-action="local-data-remove"]');
  await remove.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[role="alertdialog"] [data-autofocus]')).toBeFocused();
  expect(await serious(page)).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
});

for (const query of ['', '?locale=tr&theme=dark', '?dir=rtl&textScale=2']) {
  test(`axe and keyboard: open menu, search menu, dialog and tooltip${query} (P22.01)`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const errors = await harness(page, 'controls', query);
    const open = async (id: string, layer: string) => {
      await page.locator(id).focus();
      await page.keyboard.press('Enter');
      await expect(page.locator(layer)).toBeInViewport({ ratio: 1 });
      expect(await serious(page)).toEqual([]);
    };
    await open('#open-menu', '[role="menu"]');
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('[data-menu-item="folder"]')).toBeFocused();
    // Tab goes on from the button of the menu
    await page.keyboard.press('Tab');
    await expect(page.locator('#open-search')).toBeFocused();
    await open('#open-search', '.menu-search');
    await page.keyboard.type('ISTAN');
    await expect(page.locator('[role="option"]')).toHaveText(['İstanbul']);
    await page.keyboard.press('Enter');
    await expect(page.locator('#open-search')).toBeFocused();
    await open('#open-dialog', '[role="dialog"]');
    for (let i = 0; i < 6; i++) await page.keyboard.press(i < 3 ? 'Tab' : 'Shift+Tab');
    expect(await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.locator('#open-dialog')).toBeFocused();
    // a press on plain page closes a menu and does not drop the focus
    await page.locator('#open-menu').click();
    await page.locator('h2').first().click();
    await expect(page.locator('[role="menu"]')).toHaveCount(0);
    await expect(page.locator('#open-menu')).toBeFocused();
    // the tooltip stays while the pointer goes over to it
    const button = page.locator('#with-tooltip');
    await button.hover();
    const tooltip = page.locator('[role="tooltip"]');
    await expect(tooltip).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await tooltip.hover();
    await expect(tooltip).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(tooltip).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test('the switch thumb stays inside its track in both directions, and reduced motion stops the spinner (P22.01, K1, K4)', async ({ page }) => {
  for (const query of ['?motion=full', '?dir=rtl&motion=reduced']) {
    await harness(page, 'controls', query);
    const seen = await page.evaluate(() => {
      const on = [...document.querySelectorAll<HTMLInputElement>('.switch')].find((s) => s.checked);
      const spinner = document.querySelector('.spin');
      if (!on || !spinner) throw new Error('no switch or spinner');
      const thumb = getComputedStyle(on, '::before');
      const shift = new DOMMatrix(thumb.transform).e;
      const left = Number.parseFloat(thumb.left) + shift;
      return { left, right: left + Number.parseFloat(thumb.width), track: on.clientWidth, spins: getComputedStyle(spinner).animationName };
    });
    expect(seen.left).toBeGreaterThanOrEqual(0);
    expect(seen.right).toBeLessThanOrEqual(seen.track);
    expect(seen.spins).toBe(query.includes('reduced') ? 'none' : 'spin');
  }
});

for (const query of LOOKS.map((look) => `?drafts=1${look}`)) {
  test(`axe and keyboard: the Drafts view${query}, its composer and a deleted draft (P21.05)`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const errors = await harness(page, 'workspace', query);
    await page.locator('[data-library="drafts"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.draft-row')).toHaveCount(2);
    expect(await serious(page)).toEqual([]);
    const row = page.locator('.draft-row', { hasText: 'Teklif' });
    await row.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#composer-subject')).toHaveValue('Teklif — çğış');
    expect(await serious(page)).toEqual([]);
    await row.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(page.locator('.draft-row')).toHaveCount(1);
    await expect(page.locator('.composer')).toHaveCount(0);
    expect(await serious(page)).toEqual([]);
    await page.locator('.mail-notice [data-action="undo"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.draft-row')).toHaveCount(2);
    await expect(page.locator('body')).not.toBeFocused();
    expect(errors).toEqual([]);
  });
}

for (const query of ['', '?locale=tr', '?theme=dark', '?locale=tr&theme=dark']) {
  test(`axe and keyboard: search${query}, a result that is not on this device, Spam and Trash (P21.03)`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const errors = await harness(page, 'search', query);
    await expect(page.locator('html')).toHaveAttribute('data-theme', query.includes('theme=dark') ? 'dark' : 'light');
    await page.locator('[data-action="search-open"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#mail-search-text')).toBeFocused();
    expect(await serious(page)).toEqual([]);
    await page.keyboard.type('ışık');
    await page.keyboard.press('Enter');
    const remote = page.locator('.inbox-row[data-message-id="old-1"]');
    await expect(remote).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await remote.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-remote-only]')).toBeVisible();
    await expect(page.locator('[data-sender-address="arsiv@ornek.com.tr"]')).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await page.locator('[data-action="search-junk-trash"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-action="search-junk-trash"]')).toHaveCount(0);
    await expect(page.locator('body')).not.toBeFocused();
    // the chips, the panel and what the results cover (P22.03)
    await page.locator('[data-action="coverage-details"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.mail-search-coverage [data-part="local"]')).toBeVisible();
    await page.locator('[data-chip="date"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('input[name="after"]')).toBeFocused();
    await expect(remote.locator('mark').first()).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await page.locator('[data-action="search-filters"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#mail-search-filters')).toHaveCount(0);
    await expect(remote).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await page.locator('.reply-actions [data-action="reply"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-field="to"]')).toHaveAttribute('data-value', /arsiv@ornek\.com\.tr/);
    expect(errors).toEqual([]);
  });
}

for (const query of ['', '&density=compact'].flatMap((density) => LOOKS.map((look) => `?reminders=1&drafts=1${density}${look}`))) {
  test(`axe and keyboard: Starred, Sent, Archive, Spam, Trash, Snoozed, Scheduled and Follow-ups${query} (P22.03)`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const errors = await harness(page, 'workspace', query);
    const open = async (selector: string) => {
      await page.locator(selector).focus();
      await page.keyboard.press('Enter');
      await expect(page.locator(selector)).toHaveAttribute('aria-current', 'page');
    };
    await open('[data-view="sent"]');
    await expect(page.locator('.inbox-row[data-message-id="a8"]')).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await open('[data-view="starred"]');
    await expect(page.locator('.inbox-empty')).toBeVisible();
    expect(await serious(page)).toEqual([]);
    // the boxes over all mailboxes (P24.06): with a row, and Trash without one
    for (const [view, id] of [['archive', 'a5'], ['junk', 'a6'], ['trash', null]] as const) {
      await open(`[data-view="${view}"]`);
      await expect(page.locator(id === null ? '.inbox-empty' : `.inbox-row[data-message-id="${id}"]`)).toBeVisible();
      expect(await serious(page), view).toEqual([]);
    }
    for (const [name, rows] of [['scheduled', 2], ['followups', 1], ['snoozed', 1]] as const) {
      await open(`[data-library="${name}"]`);
      await expect(page.locator('.reminder-item')).toHaveCount(rows);
      expect(await serious(page)).toEqual([]);
    }
    // from the row to its button, and the row goes: the focus stays in the workspace
    await page.locator('.reminder-item button.inbox-row').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('[data-action="cancel-reminder"]')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('.reminder-item')).toHaveCount(0);
    await expect(page.locator('body')).not.toBeFocused();
    expect(errors).toEqual([]);
  });
}

for (const query of LOOKS) {
  test(`axe: the dense list and a selection in it${query} (P22.03)`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const errors = await harness(page, 'actions', `?density=compact${query}`);
    await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
    await expect(page.locator('html')).toHaveAttribute('data-theme', query.includes('theme=dark') ? 'dark' : 'light');
    await page.locator('.tree-item[data-view="all"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.inbox-row').first()).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await page.locator('.inbox-select').first().focus();
    await page.keyboard.press('Space');
    await expect(page.locator('.inbox-select:checked')).toHaveCount(1);
    expect(await serious(page)).toEqual([]);
    // the list Starred with a row in it
    await page.locator('.mail-actions-bulk [data-action="more"]').focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-menu-item="star"]').focus();
    await page.keyboard.press('Enter');
    await page.locator('.tree-item[data-view="starred"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.tree-item[data-view="starred"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.inbox-row')).toHaveCount(1);
    expect(await serious(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const query of ['?senders=1', '?senders=1&locale=tr&theme=dark']) {
  test(`axe and keyboard: From${query}, another mailbox (P21.07)`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const errors = await harness(page, 'workspace', query);
    await page.locator('[data-action="compose"]').first().focus();
    await page.keyboard.press('Enter');
    const from = page.locator('#composer-from');
    await expect(from.locator('option')).toHaveCount(3);
    await expect(from.locator('option:checked')).toHaveText('acc-a@example.org');
    expect(await serious(page)).toEqual([]);
    await from.focus();
    await page.keyboard.type('Ay');
    await expect(from.locator('option:checked')).toHaveText('Ayşe Yılmaz <acc-b@example.org>');
    await expect(from).toBeFocused();
    expect(await serious(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const query of LOOKS.map((look) => `?sends=1${look}`)) {
  test(`axe and keyboard: outgoing messages${query}, Dismiss, Edit and Undo (P21.06)`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const errors = await harness(page, 'workspace', query);
    await expect(page.locator('.outgoing [data-send]')).toHaveCount(1);
    expect(await serious(page)).toEqual([]);
    // what was not sent is one line that leads to its list (P22.03)
    await page.locator('.outgoing [data-action="show-unsent"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#workspace-list-title')).toBeFocused();
    await expect(page.locator('.entry-list [data-send]')).toHaveCount(2);
    expect(await serious(page)).toEqual([]);
    await page.locator('[data-send="unknown"] [data-action="dismiss-send"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-action="dismiss-send-cancel"]')).toBeFocused();
    expect(await serious(page)).toEqual([]);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-send="unknown"]')).toHaveCount(0);
    await expect(page.locator('body')).not.toBeFocused();
    await page.locator('[data-send="failed"] [data-action="edit-send"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#composer-subject')).toHaveValue('Teklif — çğış');
    await expect(page.locator('#composer-to')).toBeFocused();
    await page.locator('[data-send="held"] [data-action="undo-send"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#composer-subject')).toHaveValue('Bekleyen');
    await expect(page.locator('.outgoing')).toHaveCount(0);
    expect(await serious(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const [locale, theme] of [['en-GB', 'light'], ['tr-TR', 'dark']] as const) {
  test(`axe and keyboard: the shell with its question, notice, folder menu, drawer, sign-out question and other tab, ${locale} ${theme} (P22.02)`, async ({ browser }) => {
    test.setTimeout(120_000);
    // without the short fade-ins: axe would measure their colours half-way
    const context = await browser.newContext({ locale, colorScheme: theme, reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    // a headless browser denies notifications; here nobody was asked yet
    await context.addInitScript(() => Object.defineProperty(Notification, 'permission', { get: () => 'default' }));
    const fake = new SessionBackend();
    await context.route((url) => url.pathname.startsWith('/api/'), fake.handle);
    const page = ridesOutNetworkChange(await context.newPage());
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const names = NAMES[locale];
    await page.goto('/');
    await page.getByRole('button', { name: names.go, exact: true }).click();
    const rows = page.locator('.inbox-row');
    await expect(rows).toHaveCount(3, { timeout: 45_000 });
    expect(await serious(page)).toEqual([]);

    fake.mail.b.createMessage(Date.now() + 60_000, [fake.mail.inbox]);
    await expect.poll(async () => {
      await page.evaluate(() => void globalThis.dispatchEvent(new Event('online')));
      return page.locator('.mail-prompt').count();
    }, { timeout: 30_000 }).toBe(1);
    expect(await serious(page)).toEqual([]);
    await page.locator('[data-action="notify-later"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.mail-prompt')).toHaveCount(0);
    await expect(page.locator('#workspace-list-title')).toBeFocused();

    await page.locator('.inbox-select').first().focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('v');
    await expect(page.locator('.mail-list .menu-search input')).toBeFocused();
    await expect(page.locator('.menu-search')).toBeInViewport({ ratio: 1 });
    expect(await serious(page)).toEqual([]);
    await page.keyboard.press('Enter');
    await expect(page.locator('.mail-notice [data-action="undo"]')).toBeVisible();
    await page.locator('.mail-notice [data-action="undo"]').focus();
    expect(await serious(page)).toEqual([]);

    await page.setViewportSize({ width: 800, height: 700 });
    await page.locator('[data-action="toggle-sidebar"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.workspace[data-drawer="open"]')).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await page.locator('.workspace-sidebar [data-action="compose"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.workspace-sidebar')).toHaveCount(0);
    await page.locator('#composer-body').fill('Yarım kalan');
    await page.keyboard.press('Control+,');
    await expect(page.locator('#settings-title')).toBeFocused();
    await page.locator('[data-action="sign-out"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-action="sign-out-cancel"]')).toBeFocused();
    expect(await serious(page, '[data-question="sign-out"]')).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-action="sign-out"]')).toBeFocused();

    const other = ridesOutNetworkChange(await context.newPage());
    await other.goto('/');
    await expect(other.locator('[data-start="elsewhere"]')).toBeVisible();
    expect(await serious(other)).toEqual([]);
    expect(await ownReloadsEnded(other)).toEqual([]);
    await ownReloadsEnded(page);
    expect(errors).toEqual([]);
    await context.close();
  });
}

for (const [browserLocale, lang] of [['tr-TR', 'tr'], ['en-GB', 'en'], ['de-DE', 'en']] as const) {
  test(`start page in ${browserLocale}: <html lang="${lang}" dir="ltr">, no serious violation`, async ({ browser }) => {
    const context = await browser.newContext({ locale: browserLocale });
    const page = ridesOutNetworkChange(await context.newPage());
    await page.goto('/');
    await expect(page.locator('#app-root')).toHaveAttribute('data-backend', /^(ok|down)$/, { timeout: 15_000 });
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    expect(await serious(page)).toEqual([]);
    expect(await ownReloadsEnded(page)).toEqual([]);
    await context.close();
  });
}

const NAMES = {
  'en-GB': { go: 'Continue in your browser', open: 'Continue to your inbox', start: 'Primary', boxes: 'Custom boxes', settings: 'Settings' },
  'tr-TR': { go: 'Tarayıcıda devam et', open: 'Gelen kutunuza devam edin', start: 'Birincil', boxes: 'Özel kutular', settings: 'Ayarlar' },
} as const;
for (const locale of ['en-GB', 'tr-TR'] as const) {
  test(`axe and keyboard: the shipped app on a server without a decision model and AI, ${locale} (P21.11)`, async ({ browser }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({ locale, viewport: { width: 1280, height: 800 } });
    const page = ridesOutNetworkChange(await context.newPage());
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const fake = new ProductBackend();
    fake.features = [];
    fake.boxes = [{ id: 'b-1', name: 'Faturalar', version: 1, status: 'active',
      definition: JSON.stringify({ name: 'Faturalar', version: 1, semantic: [{ label: 'Ödenecek faturalar', min_score: 0.5 }] }) }];
    await page.route((url) => url.pathname.startsWith('/api/'), fake.handle);
    const names = NAMES[locale];
    const press = async (name: string, within = 'body') => {
      await page.locator(within).getByRole('button', { name, exact: true }).focus();
      await page.keyboard.press('Enter');
    };
    await page.goto('/');
    await press(names.go);
    await page.locator('[data-preset="icloud"]').click({ timeout: 20_000 });
    await page.locator('#password-email').fill('ayse.yilmaz@icloud.com');
    await page.locator('#password-secret').fill('abcd-efgh-ijkl-mnop');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-step="first-inbox"]')).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await press(names.open);
    await expect(page.locator('#workspace-list-title')).toHaveText(names.start, { timeout: 45_000 });
    expect(await serious(page)).toEqual([]);
    await press(names.boxes);
    await expect(page.locator('.box-item')).toHaveCount(1);
    expect(await serious(page)).toEqual([]);
    await page.locator('[data-action="boxes-back"]').focus();
    await page.keyboard.press('Enter');
    await press(names.settings);
    await expect(page.locator('#settings-title')).toBeFocused();
    // the pages themselves: settings.spec.ts
    await page.locator('[data-settings-page="server"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-classification="off"]')).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await page.locator('[data-settings-page="privacy"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-ai="unavailable"]')).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await ownReloadsEnded(page);
    expect(errors).toEqual([]);
    await context.close();
  });
}

for (const locale of ['en-GB', 'tr-TR'] as const) {
  test(`axe and keyboard: Gmail's keys, the palette and the shortcut list in the shipped app, ${locale} (P21.10)`, async ({ browser }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({ locale, viewport: { width: 1280, height: 800 } });
    const page = ridesOutNetworkChange(await context.newPage());
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const fake = new SessionBackend();
    for (const id of fake.mail.b.messages.keys()) fake.mail.bodies.set(id, `Merhaba ${id}`);
    await page.route((url) => url.pathname.startsWith('/api/'), fake.handle);
    const names = NAMES[locale];
    await page.goto('/');
    await page.getByRole('button', { name: names.go, exact: true }).click();
    const rows = page.locator('.inbox-row');
    await expect(rows).toHaveCount(3, { timeout: 45_000 });
    const openRow = () => page.locator('.inbox-row[aria-current="true"]').getAttribute('data-message-id', { timeout: 1_000 }).catch(() => null);
    const ids = await rows.evaluateAll((all) => all.map((r) => (r as HTMLElement).dataset.messageId ?? ''));

    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await expect.poll(openRow).toBe(ids[1]);
    expect(await serious(page, '.workspace-reader')).toEqual([]);
    // back to the list: the focus is on the row, with a ring
    await page.keyboard.press('u');
    await expect(page.locator('.reader-message')).toHaveCount(0);
    await expect(page.locator(`.inbox-row[data-message-id="${ids[1]}"]`)).toBeFocused();
    await page.keyboard.press('o');
    // a key pressed while the focus is in the message text
    const text = page.frameLocator('iframe.reader-frame').getByText(`Merhaba ${ids[1]}`);
    await expect(text).toBeVisible();
    await text.click();
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME');
    await page.keyboard.press('e');
    await expect(rows).toHaveCount(2);
    await expect.poll(() => fake.mail.b.messages.get(ids[1] ?? '')?.folder_ids).toEqual([fake.mail.archive]);
    // the server may know of it before the list was read again; from then on there is something to undo
    await expect(page.locator('.mail-notice [data-action="undo"]')).toBeVisible();
    await page.keyboard.press('z');
    await expect(rows).toHaveCount(3);

    // Turkish Q: "?" is Shift+* and "/" is Shift+7; Chromium sends the character with the key that typed it
    const typed = (key: string, code: string) => page.evaluate(([k, c]) => {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: k ?? '', code: c ?? '', shiftKey: true, bubbles: true, cancelable: true }));
    }, [key, code]);
    await typed('?', 'Minus');
    const list = page.locator('[role="dialog"].shortcut-settings');
    await expect(list).toBeVisible();
    expect(await serious(page, '.shortcut-settings')).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await page.keyboard.press('Control+k');
    await page.keyboard.type(locale === 'tr-TR' ? 'arsiv' : 'archive');
    await expect(page.locator('.command-palette [role="option"]')).toHaveCount(1);
    expect(await serious(page, '.command-palette')).toEqual([]);
    await page.keyboard.press('Escape');
    await typed('/', 'Digit7');
    await expect(page.locator('#mail-search-text')).toBeFocused();
    await page.keyboard.type('e?#');
    await expect(page.locator('#mail-search-text')).toHaveValue('e?#');
    await expect(list).toHaveCount(0);
    await ownReloadsEnded(page);
    expect(errors).toEqual([]);
    await context.close();
  });
}

for (const [name, query, width] of [['EN', '', 1280], ['TR dark', '&locale=tr&theme=dark', 1280], ['a phone, RTL', '&dir=rtl', 390]] as const) {
  test(`axe and keyboard: recipient suggestions, ${name} (P21.12)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await harness(page, 'workspace', `?commands=1&sends=1${query}`);
    await page.locator('[data-action="compose"]').click();
    const to = page.locator('#composer-to');
    await expect(to).toBeFocused();
    await page.keyboard.type('ay');
    const list = page.locator('#composer-to-suggestions');
    await expect(list).toBeVisible();
    await expect(list.locator('[role="option"]').first()).toBeInViewport({ ratio: 1 });
    expect(await serious(page, '.composer')).toEqual([]);
    await page.keyboard.press('ArrowDown');
    await expect(list.locator('[aria-selected="true"]')).toHaveCount(1);
    expect(await serious(page, '.composer')).toEqual([]);
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-field="to"] .chip-name')).toHaveAttribute('title', /ayse@[^ ,]+>?$/);
    await expect(to).toBeFocused();
    await expect(list).toBeHidden();
  });
}

for (const [name, query, width] of [['EN', '', 1280], ['TR on a phone', '&locale=tr', 390]] as const) {
  test(`axe and keyboard: message details and source, ${name} (P21.12)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await harness(page, 'reader', `?open=r2${query}`);
    const card = page.locator('.reader-message[data-message-id="r2"]');
    const more = card.locator('[data-action="more"]');
    const choose = async (tool: string) => {
      await more.focus();
      await page.keyboard.press('Enter');
      expect(await serious(page)).toEqual([]);
      while (await page.evaluate((t) => (document.activeElement as HTMLElement | null)?.dataset['action'] !== t, tool)) await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
    };
    await choose('headers');
    await expect(card.locator('.reader-details')).toBeVisible();
    // what opened has the focus; the next stop is the list, which scrolls
    await expect(card.locator('[data-panel="headers"]')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(card.locator('.reader-headers')).toBeFocused();
    expect(await serious(page, '.reader-panel')).toEqual([]);
    await choose('source');
    await expect(card.locator('.reader-source iframe')).toBeVisible();
    expect(await serious(page, '.reader-panel')).toEqual([]);
  });
}

for (const [name, query, width] of [
  ['EN', '', 1440], ['TR dark', '?locale=tr&theme=dark', 1024], ['TR more contrast, a phone', '?locale=tr&contrast=more', 390], ['EN dark, more contrast, dense', '?theme=dark&contrast=more&density=compact', 700],
] as const) {
  test(`axe and keyboard: the reader with each menu, dialog, warning, conversation and file, ${name} (P22.04)`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 800 });
    const errors = await harness(page, 'reader-pane', query);
    const open = async (id: string) => {
      if (width < 640 && await page.locator('.reader-bar [data-action="back"]').count() > 0) await page.locator('.reader-bar [data-action="back"]').click();
      await page.locator(`.inbox-row[data-message-id="${id}"]`).focus();
      await page.keyboard.press('Enter');
      await expect(page.locator(`.reader-message[data-message-id="${id}"]`)).toHaveAttribute('data-reader', 'ready');
      await expect(page.locator('.reader-body iframe').first()).toBeAttached();
    };
    const press = async (selector: string) => {
      await page.locator(selector).focus();
      await page.keyboard.press('Enter');
    };
    await open('text');
    expect(await serious(page)).toEqual([]);
    for (const [button, layer] of [['more', '[role="menu"]'], ['move', '.menu-search, .move-sheet'], ['snooze', '[data-reminder-picker="snooze"]']] as const) {
      await press(`.reader-bar [data-action="${button}"]`);
      await expect(page.locator(layer)).toBeInViewport({ ratio: 1 });
      expect(await serious(page), button).toEqual([]);
      if (button !== 'snooze') await page.keyboard.press('Escape');
    }
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await expect(page.locator('#reminder-custom-date')).toBeFocused();
    expect(await serious(page)).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(page.locator('.reader-bar [data-action="snooze"]')).toBeFocused();

    // the files: PDF, image, text, archive, program
    const dialog = page.locator('.file-preview');
    await press('.attachment[data-part-id="2"] [data-action="attachment-preview"]');
    await expect(dialog.locator('h2')).toBeFocused();
    for (const [part, holds] of [['2', '[data-refused]'], ['3', 'iframe[data-preview-kind="image"]'], ['4', 'iframe[data-preview-kind="text"]'], ['5', '[data-refused]'], ['6', '[data-warning]']] as const) {
      await expect(dialog).toHaveAttribute('data-file', part);
      await expect(dialog.locator(holds)).toBeVisible();
      expect(await serious(page), part).toEqual([]);
      await press('.file-preview [data-action="file-next"]');
    }
    // Tab stays inside
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => document.activeElement?.closest('.file-preview') !== null)).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(page.locator('.attachment[data-part-id="2"] [data-action="attachment-preview"]')).toBeFocused();

    await open('news');
    expect(await serious(page)).toEqual([]);
    await press('.reader-bar [data-action="more"]');
    await page.locator('[role="menu"] [data-action="unsubscribe"]').press('Enter');
    await expect(page.locator('[data-action="unsubscribe-cancel"]')).toBeFocused();
    expect(await serious(page)).toEqual([]);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-unsubscribe="done"]')).toBeVisible();
    await expect(page.locator('.reader-bar [data-action="more"]')).toBeFocused();
    expect(await serious(page)).toEqual([]);

    await open('spoof');
    await expect(page.locator('.notice[data-tone="warning"]')).toBeVisible();
    expect(await serious(page)).toEqual([]);
    await open('long');
    await press('[data-action="more-messages"]');
    await expect(page.locator('.reader-collapsed[data-message-id="c2"]')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('.reader-message[data-message-id="c2"]')).toHaveAttribute('data-reader', 'ready');
    await press('.reader-message[data-message-id="c2"] [data-action="more"]');
    expect(await serious(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test('Snooze on the day of a clock change says the time that counts (P22.04)', async ({ browser }) => {
  const context = await browser.newContext({ timezoneId: 'Europe/Berlin', locale: 'en-GB', viewport: { width: 1280, height: 800 } });
  const page = ridesOutNetworkChange(await context.newPage());
  await page.clock.setFixedTime(new Date('2027-03-20T10:00:00Z'));
  await harness(page, 'reader-pane');
  await page.locator('.inbox-row[data-message-id="text"]').click();
  await page.locator('.reader-bar [data-action="snooze"]').click();
  await page.locator('[data-action="reminder-pick"]').click();
  await page.locator('#reminder-custom-date').fill('2027-03-28');
  await page.locator('#reminder-custom-clock').fill('02:30');
  await expect(page.locator('[data-reminder-result]')).toHaveText(/Sunday, March 28, 2027 at 3:30.AM/);
  await page.locator('[data-action="reminder-custom"]').click();
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { __towhomE2E: { reminders: string[] } }).__towhomE2E.reminders)).toEqual(['snooze 2027-03-28T01:30:00.000Z']);
  expect(await ownReloadsEnded(page)).toEqual([]);
  await context.close();
});

test('J walks past the rows on screen: the list follows the open message (P21.10)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await harness(page, 'workspace', '?commands=1&long=1');
  await page.locator('.tree-item', { hasText: '2026' }).first().click();
  await expect(page.locator('.inbox-row').first()).toBeVisible();
  for (let i = 0; i < 60; i++) await page.keyboard.press('j');
  const row = page.locator('.inbox-row[aria-current="true"]');
  await expect(row).toBeInViewport({ ratio: 0.9 });
  expect(Number(await row.locator('xpath=..').getAttribute('aria-posinset'))).toBe(60);
  await page.keyboard.press('u');
  await expect(page.locator('.inbox-row:focus')).toHaveCount(1);
});

test('Ctrl+Enter sends from the rich editor and leaves no line break in it (P21.10)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await harness(page, 'workspace', '?commands=1&sends=1');
  await expect(page.locator('.inbox-row').first()).toBeVisible();
  await expect(page.locator('[data-action="compose"]')).toBeVisible(); // the key works once a mailbox to send from is known
  await page.keyboard.press('c');
  await expect(page.locator('#composer-to')).toBeFocused();
  await page.keyboard.type('can@acme.com.tr');
  await page.locator('[data-action="format-more"]').click();
  await page.locator('[data-action="format-rich"]').click();
  await page.locator('.composer-rich-root').click();
  await page.keyboard.type('Merhaba ece');
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('.composer')).toHaveCount(0);
  await expect(page.locator('.outgoing')).toContainText('can@acme.com.tr');
  await page.locator('.outgoing li', { hasText: 'can@acme.com.tr' }).locator('[data-action="undo-send"]').click();
  await expect(page.locator('.composer-rich-root p')).toHaveCount(1);
  await expect(page.locator('.composer-rich-root br')).toHaveCount(0);
});

/** The pane of each Tab stop, from the document start, until focus leaves the workspace or `max` stops. */
async function tabPanes(page: Page, max = 80): Promise<string[]> {
  const panes: string[] = [];
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const pane = el.closest('.workspace-sidebar') ? 'sidebar' : el.closest('.mail-list') ? 'list' : el.closest('.mail-detail') ? 'reader' : 'other';
      const s = getComputedStyle(el);
      const ring = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2;
      return { pane, ring };
    });
    if (!stop) break;
    if (!stop.ring) throw new Error(`Tab stop ${i} in ${stop.pane} shows no focus ring`);
    panes.push(stop.pane);
  }
  return panes;
}

const order = (panes: string[]) => panes.filter((p, i) => p !== panes[i - 1]);

for (const query of ['', '?dir=rtl']) {
  test(`keyboard: Tab walks sidebar → list → reader with a visible ring${query}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await harness(page, 'workspace', query);
    await page.locator('.inbox-row[data-message-id="a1"]').click();
    await expect(page.locator('.mail-detail #reader-subject')).toBeVisible();
    // start the sequential focus navigation at the workspace itself (its padding, before every pane)
    await page.locator('.workspace').click({ position: { x: 2, y: 2 } });
    const panes = await tabPanes(page);
    expect(order(panes.filter((p) => p !== 'other'))).toEqual(['sidebar', 'list', 'reader']);
  });
}

test('OS preferences apply without an app setting: reduced motion, more contrast, reduced transparency', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce', contrast: 'more' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await harness(page, 'workspace', '?motion=system&contrast=system&transparency=system');
  const vars = await page.evaluate(() => {
    const s = getComputedStyle(document.documentElement);
    return { motion: s.getPropertyValue('--motion-base').trim(), text: s.getPropertyValue('--color-text').trim() };
  });
  expect(vars).toEqual({ motion: '0ms', text: palettes.light.more.text });
  expect(await serious(page)).toEqual([]);

  await page.emulateMedia({ reducedMotion: 'no-preference', contrast: 'no-preference' });
  const standard = await page.evaluate(() => {
    const s = getComputedStyle(document.documentElement);
    return { motion: s.getPropertyValue('--motion-base').trim(), text: s.getPropertyValue('--color-text').trim() };
  });
  expect(standard.motion).not.toBe('0ms');
  expect(standard.text).toBe(palettes.light.standard.text);
});

test('reduced transparency from the OS makes surfaces opaque', async ({ page }) => {
  // Playwright has no emulateMedia option for prefers-reduced-transparency; Chromium takes it as a CDP media feature.
  await harness(page, 'workspace', '?transparency=system');
  const alpha = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--translucent-alpha').trim());
  expect(await alpha()).not.toBe('1');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] });
  expect(await page.evaluate(() => matchMedia('(prefers-reduced-transparency: reduce)').matches)).toBe(true);
  expect(await alpha()).toBe('1');
});

test('type scaling: text scale 2 doubles the type and three panes do not scroll sideways', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await harness(page, 'workspace');
  const base = await page.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize));
  await harness(page, 'workspace', '?textScale=2');
  await expect(page.locator('.workspace')).toHaveAttribute('data-layout', 'three');
  const scaled = await page.evaluate(() => ({
    font: parseFloat(getComputedStyle(document.body).fontSize),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }));
  expect(scaled.font).toBeCloseTo(base * 2, 1);
  expect(scaled.overflow).toBeLessThanOrEqual(0);
});

/** Where the keyboard focus is now: the focused element's description, or "body". */
async function focused(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return 'body';
    const dialog = el.closest('[role="dialog"]');
    return `${dialog ? `dialog.${dialog.className}>` : ''}${el.tagName.toLowerCase()}${el.getAttribute('role') ? `[${el.getAttribute('role')}]` : ''}`;
  });
}

test('keyboard only: a message, list steps, views, the palette and the shortcut dialog — focus never lost', async ({ page }) => {
  // any pointer event fails the journey: it must run on the keyboard alone
  await page.addInitScript(() => {
    for (const type of ['pointerdown', 'mousedown', 'click']) {
      document.addEventListener(type, (e) => {
        if ((e as MouseEvent).detail > 0 || e.type !== 'click') (globalThis as { __pointer?: number }).__pointer = ((globalThis as { __pointer?: number }).__pointer ?? 0) + 1;
      }, true);
    }
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await harness(page, 'workspace', '?commands=1');
  const subject = page.locator('.mail-detail #reader-subject');
  const listTitle = page.locator('#workspace-list-title');

  // Tab from the document start to the first message row, then open it
  let onRow = false;
  for (let i = 0; i < 80 && !onRow; i++) {
    await page.keyboard.press('Tab');
    onRow = await page.evaluate(() => document.activeElement?.matches('.inbox-row') ?? false);
  }
  expect(onRow).toBe(true);
  const firstId = await page.evaluate(() => (document.activeElement as HTMLElement).dataset.messageId);
  await page.keyboard.press('Enter');
  await expect(subject).toBeVisible();
  const first = await subject.textContent();

  // J / K step through the list
  await page.keyboard.press('j');
  await expect(subject).not.toHaveText(first ?? '');
  await page.keyboard.press('k');
  await expect(subject).toHaveText(first ?? '');
  expect(await page.locator(`.inbox-row[data-message-id="${firstId}"]`).getAttribute('aria-current')).not.toBeNull();

  // Shift+R → Needs review, the palette → Primary
  const start = await listTitle.textContent();
  await page.keyboard.press('Shift+R');
  await expect(listTitle).not.toHaveText(start ?? '');
  // the focused row left with the old list: the focus moved to the list heading, not to <body>
  expect(await focused(page)).toBe('h1');
  await page.keyboard.press('Control+k');
  await page.keyboard.type('Go to Primary');
  await page.keyboard.press('Enter');
  await expect(listTitle).toHaveText(start ?? '');

  // Mod+K: the palette opens with the focus in its field; Tab stays inside the dialog
  const before = await focused(page);
  expect(before).not.toBe('body');
  await page.keyboard.press('Control+k');
  const palette = page.locator('[role="dialog"].command-palette');
  await expect(palette).toBeVisible();
  expect(await focused(page)).toBe('dialog.command-palette>input[combobox]');
  for (const key of ['Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
    await page.keyboard.press(key);
    expect(await focused(page), `after ${key}`).toMatch(/^dialog\.command-palette>/);
  }
  // Escape closes it and the focus goes back where it was
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);
  expect(await focused(page)).toBe(before);

  // type to find a command, Enter runs it
  await page.keyboard.press('Control+k');
  await page.keyboard.type('Needs review');
  await page.keyboard.press('Enter');
  await expect(palette).toHaveCount(0);
  await expect(listTitle).not.toHaveText(start ?? '');
  expect(await focused(page)).not.toBe('body');

  // the shortcut dialog from the palette: focus inside, Tab stays inside, Escape closes it
  await page.keyboard.press('Control+k');
  await page.keyboard.type('Keyboard shortcuts');
  await page.keyboard.press('Enter');
  const dialog = page.locator('[role="dialog"].shortcut-settings');
  await expect(dialog).toBeVisible();
  expect(await focused(page)).toMatch(/^dialog\..*shortcut-settings>/);
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Tab');
    expect(await focused(page), `Tab ${i + 1}`).toMatch(/^dialog\..*shortcut-settings>/);
  }
  await page.keyboard.press('Shift+Tab');
  expect(await focused(page)).toMatch(/^dialog\..*shortcut-settings>/);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(await focused(page)).not.toBe('body');

  expect(await page.evaluate(() => (globalThis as { __pointer?: number }).__pointer ?? 0)).toBe(0);
});
