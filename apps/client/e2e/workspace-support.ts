// SPDX-License-Identifier: AGPL-3.0-only
// P11.02 — UX-02 All Inbox and provider folders + responsive layouts on every surface (docs/product/ux.md,
// docs/product/smart-boxes.md): the real MailWorkspace over the real store Worker (e2e/harness/workspace.tsx).
// The scenarios run in Chromium, Firefox and WebKit (workspace.spec.ts) and in the Electron shell
// (workspace-electron.spec.ts), all four in verify:smoke (playwright.surfaces.config.ts, P11.18).
// Expected:
//   * the sidebar keeps Views (computed, marked "View") apart from the provider folders and has one row per mailbox (P24.07);
//     a Gmail folder called "Important" is a provider folder, not the Important view;
//   * with many folders the whole tree scrolls as one, a shade says that more is below, and no name is cut in height;
//   * All Inbox = every provider-inbox message of the active mailboxes; a folder lists what the provider holds there;
//   * the list header says what kind of list it is and, for a folder, which mailbox;
//   * ≥ 1024 px three panes (sidebar collapsible), 640–1023 px two panes with the sidebar as a drawer (P22.02), < 640 px a one-pane stack with
//     Back buttons; resizing switches layout live;
//   * new mail above a scrolled list moves nothing on screen; at the top it is visible (P21.08);
//   * another density keeps the first message at the top, also before the next page is there (P22.25);
//   * another window height before that page is there leaves no needless empty space below the rows and keeps the place (P22.29);
//   * visual regression (Chromium baselines): workspace-visual.spec.ts;
//   * nothing here writes a provider action (I-07).
import { expect, type Page } from '@playwright/test';

export const HARNESS = '/e2e/harness/workspace.html';

const rowIds = (page: Page) => page.locator('.inbox-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-message-id')));
const actions = (page: Page) => page.evaluate(async () => {
  const h = (globalThis as unknown as { __towhomE2E: { actions(): Promise<unknown[]> } }).__towhomE2E;
  return h.actions();
});

/** The `folders` of the harness with a pinned folder: they have the strip (seedFolders in e2e/harness/workspace.tsx). */
const PINNED: ReadonlySet<string> = new Set(['pinned', 'ninth', 'ask']);

/** Opens the harness at `url` and waits for the seeded list, and for the folders when it has them; returns the page errors seen from then on. */
export async function open(page: Page, url: string): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 20_000 });
  // the first rows take under half a second; a machine out of memory once stood still for more than 15 s here (P25 review r2)
  await expect(page.locator('.inbox-row').first()).toBeVisible({ timeout: 45_000 });
  // The app reads the folders beside the list and may have them later (P24.13): before that V moves nothing, and the places of the
  // sidebar and the strip are not the ones a drag meets. Accounts, folders and numbers are drawn together.
  const folders = new URL(page.url()).searchParams.get('folders');
  if (folders !== null && await page.locator('.workspace').getAttribute('data-layout') === 'three') {
    await expect(page.locator('.folder-row').first()).toBeVisible({ timeout: 45_000 });
  }
  if (folders !== null && PINNED.has(folders)) await expect(page.locator('.strip-items > li').nth(1)).toBeAttached({ timeout: 45_000 });
  return errors;
}

/** The harness URL with a query string on the surface under test (a path on the web, app://towhom in Electron). */
export type HarnessUrl = (query: string) => string;

export interface Scenario {
  name: string;
  run: (page: Page, url: HarnessUrl) => Promise<void>;
}

export const SCENARIOS: Scenario[] = [
  {
    name: 'three panes: views vs provider folders, mailbox identity, All Inbox and folders match the provider',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const errors = await open(page, url(''));
      const ws = page.locator('.workspace');
      await expect(ws).toHaveAttribute('data-layout', 'three');
      await expect(page.locator('.workspace-sidebar')).toBeVisible();
      await expect(page.locator('.mail-list')).toBeVisible();
      await expect(page.locator('.mail-detail')).toBeVisible();

      // the tree: views, provider folders without those a view shows, one row per mailbox; the disabled one absent
      await expect(page.locator('[data-section="views"] .tree-name')).toHaveText(['Primary', 'All Inbox', 'Starred', 'Sent', 'Archive', 'Spam', 'Trash']);
      await expect(page.locator('[data-section="focus"] .tree-name')).toHaveText(['Important', 'Needs review']);
      await expect(page.locator('[data-section="focus"] [data-badge="view"]')).toHaveText(['View', 'View']);
      await expect(page.locator('[data-section="accounts"] .tree-mailbox-name')).toHaveText(['gmail', 'fastmail']);
      await expect(page.locator('[data-section="accounts"] [data-account="acc-a"] .tree-state')).toHaveText('Connected');
      await expect(page.locator('[data-section="accounts"] [data-account="acc-b"] .tree-state')).toHaveText('Needs sign-in');
      await expect(page.locator('[data-section="provider-folders"] .tree-name')).toHaveText(['Important', 'Projeler/2026']);
      await expect(page.locator('[data-section="provider-folders"] .tree-item').first()).toHaveAttribute('data-kind', 'group');
      await expect(page.locator('[data-account="acc-c"]')).toHaveCount(0);
      await expect(page.locator('.tree-item[data-view="important"] [data-count]')).toHaveText('2');
      await expect(page.locator('.tree-item[data-view="all"] [data-count]')).toHaveText('4');

      // Primary (the start view on every server, P26.02), then Important and All Inbox: every inbox message of the active mailboxes, any decision
      await expect(ws).toHaveAttribute('data-selection', 'view:primary');
      expect(await rowIds(page)).toEqual(['b1', 'a1', 'a2', 'a3', 'a4', 'b2']);
      await page.locator('.tree-item[data-view="important"]').click();
      await expect(ws).toHaveAttribute('data-selection', 'view:important');
      await expect.poll(() => rowIds(page)).toEqual(['b1', 'a1']);
      await expect(page.locator('.pane-kind')).toHaveText('View · computed by ToWhom');
      await page.locator('.tree-item[data-view="all"]').click();
      await expect(ws).toHaveAttribute('data-selection', 'view:all');
      await expect.poll(() => rowIds(page)).toEqual(['b1', 'a1', 'a2', 'a3', 'a4', 'b2']);
      await expect(page.locator('.inbox-row[data-message-id="b1"] .inbox-account')).toHaveText('fastmail');
      await expect(page.locator('#workspace-list-title')).toHaveText('All Inbox');
      await page.locator('#workspace-account-filter').selectOption('acc-b');
      await expect.poll(() => rowIds(page)).toEqual(['b1', 'b2']);
      await page.locator('#workspace-account-filter').selectOption('');

      // provider folders: what the provider holds, with the mailbox in the header
      await page.locator('.tree-item[data-folder-id="a-imp"]').click();
      await expect(ws).toHaveAttribute('data-selection', 'group:role:important');
      await expect.poll(() => rowIds(page)).toEqual(['a1']);
      await expect(page.locator('#workspace-list-title')).toHaveText('Important');
      await expect(page.locator('.pane-kind')).toHaveText('Provider folder · gmail');
      await expect(page.locator('.pane-kind')).toHaveAttribute('data-kind', 'group');
      await expect(page.locator('.tree-item[data-folder-id="a-imp"]')).toHaveAttribute('aria-current', 'page');
      await expect(page.locator('.tree-item[data-view="important"]')).not.toHaveAttribute('aria-current', 'page');
      await page.locator('.tree-item[data-view="archive"]').click();
      await expect.poll(() => rowIds(page)).toEqual(['a5']);
      await page.locator('.tree-item[data-view="junk"]').click();
      await expect.poll(() => rowIds(page)).toEqual(['a6']);
      await page.locator('.tree-item[data-view="trash"]').click();
      await expect(page.locator('.inbox-empty h2')).toHaveText('Trash is empty.');

      // collapse: list + reader only
      await page.locator('[data-action="toggle-sidebar"]').click();
      await expect(ws).toHaveAttribute('data-sidebar', 'closed');
      await expect(page.locator('.workspace-sidebar')).toHaveCount(0);
      await expect(page.locator('[data-action="toggle-sidebar"]')).toHaveAttribute('aria-expanded', 'false');
      await page.locator('[data-action="toggle-sidebar"]').click();
      await expect(page.locator('.workspace-sidebar')).toBeVisible();

      expect(await actions(page)).toEqual([]);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'the user\'s own folders: before those of the accounts, a menu on the row, made and deleted; a finger meets all of it (P25.07)',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = await open(page, url('?folders=1'));
      const sections = () => page.locator('.mailbox-tree [data-section]').evaluateAll((all) => all.map((x) => (x as HTMLElement).dataset['section']));
      expect(await sections()).toEqual(['views', 'focus', 'folders', 'provider-folders', 'accounts']);
      const names = page.locator('[data-section="folders"] .tree-name');
      await expect(names).toHaveText(['Faturalar', 'Projeler/2026', 'Sonra']);
      const row = page.locator('.folder-row').first();
      const more = row.locator('[data-action="folder-more"]');
      await expect(row.locator('.tree-count')).toHaveText('1');
      await expect(more).toHaveCSS('opacity', '0');
      await row.hover();
      await expect(more).toHaveCSS('opacity', '1');
      const size = async (of: typeof more) => { const b = await of.boundingBox(); return [Math.round(b?.width ?? 0), Math.round(b?.height ?? 0)]; };
      expect([await size(more), await size(page.locator('[data-action="folder-new"]'))]).toEqual([[32, 34], [32, 32]]);
      // the pin is in view at rest, and the menu button beside it covers neither it nor the count (P26.04)
      const [p, m, c] = await Promise.all([row.locator('[data-action="pin"]'), more, row.locator('.tree-count')].map((x) => x.boundingBox()));
      expect([(c?.x ?? 0) + (c?.width ?? 0) <= (m?.x ?? 0), (m?.x ?? 0) + (m?.width ?? 0) <= (p?.x ?? 0)]).toEqual([true, true]);
      const tops = await page.locator('[data-section="folders"] .tree-item').evaluateAll((all) => all.map((x) => Math.round(x.getBoundingClientRect().top)));
      expect([(tops[1] ?? 0) - (tops[0] ?? 0), (tops[2] ?? 0) - (tops[1] ?? 0)]).toEqual([34, 34]); // the hidden button takes no line of its own
      const ground = () => row.locator('.tree-item').evaluate((el) => getComputedStyle(el).backgroundColor);
      const under = await ground();
      await more.hover();
      expect(await ground()).toBe(under); // one ground under the name, the count and the button
      await row.locator('.tree-item').click();
      await expect.poll(() => rowIds(page)).toEqual(['a2', 'a3']);
      await expect(page.locator('.pane-kind')).toHaveText('Folder');
      const colour = (of: string) => page.locator(of).evaluate((el) => getComputedStyle(el).color);
      expect(await colour('[data-user-folder="uf-1"] .folder-ink')).toBe('rgb(138, 106, 18)'); // also while it is open

      await page.locator('[data-action="folder-new"]').click();
      await expect(page.locator('.folder-editor #folder-name')).toBeFocused(); // the editor is a chunk of its own
      await page.keyboard.type('Vergi');
      await page.keyboard.press('Enter');
      await expect(names).toHaveText(['Faturalar', 'Projeler/2026', 'Sonra', 'Vergi']);
      await expect(page.locator('#workspace-list-title')).toHaveText('Vergi');
      await expect(page.locator('#workspace-list-title')).toBeFocused();
      const last = page.locator('.folder-row').last();
      await last.hover();
      await last.locator('[data-action="folder-more"]').click();
      const box = await last.locator('.menu').boundingBox();
      const side = await page.locator('.sidebar-scroll').boundingBox();
      expect((box?.x ?? 0) >= (side?.x ?? 0) && (box?.x ?? 0) + (box?.width ?? 0) <= (side?.x ?? 0) + (side?.width ?? 0)).toBe(true);
      await last.locator('[data-menu-item="delete"]').click();
      await expect(page.locator('[data-action="folder-cancel"]')).toBeFocused();
      await page.locator('[data-action="folder-delete"]').click();
      await expect(names).toHaveText(['Faturalar', 'Projeler/2026', 'Sonra']);
      await expect(page.locator('#workspace-list-title')).toHaveText('Primary'); // the start view
      await page.locator('[data-notice="folder"] [data-action="undo"]').click();
      await expect(names).toHaveText(['Faturalar', 'Projeler/2026', 'Sonra', 'Vergi']);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('[data-action="boxes"]').click();
      await expect(more).toHaveCSS('opacity', '1');
      for (const target of [more, row.locator('[data-action="pin"]'), page.locator('[data-action="folder-new"]'), row.locator('.tree-item')]) for (const n of await size(target)) expect(n).toBeGreaterThanOrEqual(44);
      await more.click();
      await expect.poll(async () => { const b = await row.locator('.menu').boundingBox(); return [b?.x, b?.width, Math.round((b?.y ?? 0) + (b?.height ?? 0))]; }).toEqual([0, 390, 844]); // a sheet
      expect(await actions(page)).toEqual([]);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'many folders: one scroll with a shade while more is below; names are one line at text size 2 (P24.07)',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = await open(page, url('?labels=1'));
      const scroll = page.locator('.sidebar-scroll');
      await expect(page.locator('[data-section="provider-folders"] .tree-item')).toHaveCount(45);
      await expect(page.locator('[data-section="accounts"] .account-row')).toHaveCount(3);
      const scrollers = () => page.locator('.workspace-sidebar').evaluate((el) => [el, ...el.querySelectorAll('*')]
        .filter((x) => x.scrollHeight > x.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(x).overflowY)).map((x) => x.className));
      expect(await scrollers()).toEqual(['sidebar-scroll']);
      /** The colours of the lower edge, beside the rows: its last line, then upwards. */
      const edge = async () => {
        const box = await scroll.boundingBox();
        const shot = (await page.screenshot({ clip: { x: (box?.x ?? 0) + 3, y: (box?.y ?? 0) + (box?.height ?? 0) - 20, width: 1, height: 20 } })).toString('base64');
        return page.evaluate(async (data) => {
          const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'image/png' }));
          const c = new OffscreenCanvas(1, 20).getContext('2d') as OffscreenCanvasRenderingContext2D;
          c.drawImage(image, 0, 0);
          return [19, 17, 2].map((y) => [...c.getImageData(0, y, 1, 1).data.slice(0, 3)].join());
        }, shot);
      };
      const ground = '239,239,236'; // --color-app
      const [line, shade, above] = await edge();
      expect(line).not.toBe(ground);
      expect(shade).not.toBe(ground);
      expect(above).toBe(ground);
      await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await expect(page.locator('.account-row').last()).toBeInViewport({ ratio: 1 });
      expect(await edge()).toEqual([ground, ground, ground]);

      // plain text on one line, cut at the end and not in height, whatever the size of the text
      await page.evaluate(() => (globalThis as unknown as { __towhomE2E: { textScale(n: number): void } }).__towhomE2E.textScale(2));
      const cut = await page.locator('.mailbox-tree').evaluate((tree) => [...tree.querySelectorAll<HTMLElement>('.tree-name, .tree-mailbox-name, .tree-fold > span')]
        .filter((x) => x.closest('button, .account-row') !== null)
        .filter((x) => {
          const own = x.getBoundingClientRect();
          const row = (x.closest('button, .account-row') as HTMLElement).getBoundingClientRect();
          return (x.scrollHeight > x.clientHeight + 1 && getComputedStyle(x).overflowY !== 'visible') || own.top < row.top - 0.5 || own.bottom > row.bottom + 0.5;
        }).map((x) => x.textContent.slice(0, 20)));
      expect(cut).toEqual([]);
      const long = page.locator('.tree-item[data-folder-id="a-long"]');
      expect((await long.locator('.tree-name').evaluate((x) => x.getClientRects().length))).toBe(1);
      expect(await long.getAttribute('title')).toContain('Uzun'.repeat(75));
      await expect(page.locator('.tree-item[data-folder-id="a-tag"] .tree-name')).toHaveText('<b>kalın</b>');
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'two panes: the sidebar is a drawer over list and reader',
    run: async (page, url) => {
      await page.setViewportSize({ width: 800, height: 700 });
      const errors = await open(page, url(''));
      const ws = page.locator('.workspace');
      await expect(ws).toHaveAttribute('data-layout', 'two');
      await expect(page.locator('.workspace-sidebar')).toHaveCount(0);
      await expect(page.locator('.mail-detail')).toBeVisible();
      await page.locator('[data-action="toggle-sidebar"]').click();
      await expect(ws).toHaveAttribute('data-drawer', 'open');
      await expect(page.locator('.workspace-sidebar')).toBeVisible();
      await expect(page.locator('.mail-list')).toHaveAttribute('inert', '');
      await expect(page.locator('.mail-detail')).toHaveAttribute('inert', '');
      await expect(page.locator('.tree-item[data-view="primary"]')).toBeFocused();
      await page.locator('.tree-item[data-folder-id="a-user"]').click();
      await expect(page.locator('.workspace-sidebar')).toHaveCount(0);
      await expect(page.locator('[data-action="toggle-sidebar"]')).toBeFocused();
      await expect.poll(() => rowIds(page)).toEqual(['a7']);
      await page.locator('.inbox-row[data-message-id="a7"]').click();
      await expect(page.locator('#reader-subject')).toHaveText('Sprint planı');
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'one pane: boxes, list and message one after the other with a button for each way, no gesture needed; Turkish',
    run: async (page, url) => {
      await page.setViewportSize({ width: 390, height: 780 });
      const errors = await open(page, url('?locale=tr'));
      const ws = page.locator('.workspace');
      await expect(ws).toHaveAttribute('data-layout', 'one');
      await expect(page.locator('.workspace-pane')).toHaveCount(1);
      await expect(page.locator('#workspace-list-title')).toHaveText('Birincil');
      await page.locator('.inbox-row[data-message-id="a1"]').click();
      await expect(ws).toHaveAttribute('data-stage', 'reader');
      await expect(page.locator('.workspace-pane')).toHaveCount(1);
      await expect(page.locator('#reader-subject')).toHaveText('Fatura: son ödeme çarşamba');
      await expect(page.locator('#workspace-reader-back')).toBeFocused();
      await page.locator('[data-action="back"]').click();
      await expect(ws).toHaveAttribute('data-stage', 'list');
      // Back leads to the row that was opened (P22.08); the bar under the list to the boxes
      await expect(page.locator('.inbox-row[data-message-id="a1"]')).toBeFocused();
      await page.locator('.list-bar [data-action="boxes"]').click();
      await expect(ws).toHaveAttribute('data-stage', 'nav');
      await expect(page.locator('.workspace-sidebar')).toBeVisible();
      await expect(page.locator('[data-section="focus"] .tree-heading')).toHaveText('Odak');
      await expect(page.locator('.tree-item[data-view="all"] .tree-name')).toHaveText('Tüm Gelen Kutusu');
      await expect(page.locator('.tree-item[aria-current="page"]')).toBeFocused();
      await page.locator('.tree-item[data-folder-id="a-user"]').click();
      await expect(ws).toHaveAttribute('data-stage', 'list');
      await expect.poll(() => rowIds(page)).toEqual(['a7']);
      await expect(page.locator('.pane-kind')).toHaveText('Sağlayıcı klasörü · gmail');
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'resizing the window switches the layout live',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await open(page, url(''));
      const ws = page.locator('.workspace');
      await expect(ws).toHaveAttribute('data-layout', 'three');
      await page.setViewportSize({ width: 700, height: 800 });
      await expect(ws).toHaveAttribute('data-layout', 'two');
      await page.setViewportSize({ width: 390, height: 800 });
      await expect(ws).toHaveAttribute('data-layout', 'one');
      await page.setViewportSize({ width: 1100, height: 800 });
      await expect(ws).toHaveAttribute('data-layout', 'three');
    },
  },
  {
    name: 'new mail above a scrolled list moves nothing on screen; at the top it is visible',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const errors = await open(page, url('?long=1'));
      await page.locator('.tree-item[data-folder-id="a-user"]').click();
      await expect(page.locator('.inbox-row[data-message-id="l1199"]')).toBeVisible();
      const list = page.locator('.inbox');
      const ROW = await list.evaluate((el) => el.querySelector('li')?.getBoundingClientRect().height ?? 0);
      const deliver = (n: number) => page.evaluate((k) => (globalThis as unknown as { __towhomE2E: { deliver(n: number): Promise<void> } }).__towhomE2E.deliver(k), n);
      /** The rows inside the list's viewport with their distance from its top edge. */
      const seen = () => list.evaluate((el) => {
        const top = el.getBoundingClientRect().top;
        return [...el.querySelectorAll('.inbox-row')].map((r) => ({ id: r.getAttribute('data-message-id'), y: Math.round(r.getBoundingClientRect().top - top) }))
          .filter((r) => r.y > -100 && r.y < el.clientHeight);
      });
      await list.evaluate((el, top) => { el.scrollTop = top; }, 30 * ROW + 20);
      await expect(page.locator('.inbox-row[data-message-id="l1169"]')).toBeVisible();
      const before = await seen();
      expect(before.length).toBeGreaterThan(5);
      // every frame from here on: the row being read is where it was
      await page.evaluate(() => {
        const g = globalThis as unknown as { __moved: number[] };
        const el = document.querySelector('.inbox') as HTMLElement;
        const y = () => (el.querySelector('.inbox-row[data-message-id="l1165"]')?.getBoundingClientRect().top ?? NaN);
        const start = y();
        g.__moved = [];
        const look = () => {
          const d = Math.round(y() - start);
          if (d !== 0) g.__moved.push(d);
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      });
      await deliver(3);
      await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(33 * ROW + 20);
      await expect(list).toHaveAttribute('data-inbox', 'ready');
      expect(await seen()).toEqual(before);
      expect(await page.evaluate(() => (globalThis as unknown as { __moved: number[] }).__moved)).toEqual([]);
      await list.evaluate((el) => { el.scrollTop = 0; });
      await expect(page.locator('.inbox-row[data-message-id="l1202"]')).toBeVisible();
      await deliver(1);
      await expect(page.locator('.inbox-row[data-message-id="l1203"]')).toBeInViewport();
      expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'enough whole rows fit, and another density keeps the first message at the top',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, url('?long=1'));
      await page.locator('.tree-item[data-folder-id="a-user"]').click();
      await expect(page.locator('.inbox-row[data-message-id="l1199"]')).toBeVisible();
      const list = page.locator('.inbox');
      /** The rows that are whole inside the list, from the top. */
      const whole = () => list.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return [...el.querySelectorAll('.inbox-row')].map((r) => ({ id: r.getAttribute('data-message-id'), at: r.getBoundingClientRect() }))
          .filter((r) => r.at.top >= box.top - 0.5 && r.at.bottom <= box.bottom + 0.5).map((r) => r.id);
      });
      const density = (name: 'compact' | 'comfortable') => page.evaluate((d) => (globalThis as unknown as { __towhomE2E: { density(d: string): void } }).__towhomE2E.density(d), name);
      await expect.poll(async () => (await whole()).length).toBeGreaterThanOrEqual(10);
      await list.evaluate((el) => { el.scrollTop = 40 * (el.querySelector('li')?.getBoundingClientRect().height ?? 0); });
      await expect.poll(async () => (await whole())[0]).toBe('l1159');
      await density('compact');
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect.poll(async () => (await whole()).length).toBeGreaterThanOrEqual(14);
      expect((await whole())[0]).toBe('l1159');
      await density('comfortable');
      await expect.poll(async () => (await whole())[0]).toBe('l1159');
    },
  },
  {
    name: 'another density before the next page is there keeps the first message at the top (P22.25)',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = await open(page, url('?long=1'));
      await page.locator('.tree-item[data-folder-id="a-user"]').click();
      await expect(page.locator('.inbox-row[data-message-id="l1199"]')).toBeVisible();
      const list = page.locator('.inbox');
      // in one step: the next page comes from the store Worker, so it cannot be there yet
      const loaded = await list.evaluate((el) => {
        const row = el.querySelector('li')?.getBoundingClientRect().height ?? 0;
        el.scrollTop = 38 * row;
        el.dispatchEvent(new Event('scroll'));
        (globalThis as unknown as { __towhomE2E: { density(d: string): void } }).__towhomE2E.density('compact');
        return Math.round((el.querySelector('ul')?.getBoundingClientRect().height ?? 0) / row);
      });
      expect(loaded).toBe(50);
      const first = () => list.evaluate((el) => {
        const top = el.getBoundingClientRect().top;
        return [...el.querySelectorAll('.inbox-row')].find((r) => r.getBoundingClientRect().top >= top - 0.5)?.getAttribute('data-message-id');
      });
      // the second page: 100 rows of 48 px
      await expect.poll(() => list.evaluate((el) => el.querySelector('ul')?.getBoundingClientRect().height)).toBeGreaterThanOrEqual(100 * 48);
      expect(await first()).toBe('l1161');
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'another window height before the next page is there keeps the place and no needless empty space (P22.29)',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = await open(page, url('?long=1'));
      await page.locator('.tree-item[data-folder-id="a-user"]').click();
      await expect(page.locator('.inbox-row[data-message-id="l1199"]')).toBeVisible();
      const list = page.locator('.inbox');
      // what the page asks of the store Worker waits until `release`: the next page stays on its way
      await list.evaluate((el) => {
        const held: (() => void)[] = [];
        const undo = [Worker.prototype, MessagePort.prototype].map((proto: { postMessage: (...a: never[]) => void }) => {
          const real = proto.postMessage;
          proto.postMessage = function (this: unknown, ...a: never[]) { held.push(() => real.apply(this, a)); };
          return () => { proto.postMessage = real; };
        });
        (globalThis as unknown as { release(): void }).release = () => { undo.forEach((f) => f()); held.forEach((f) => f()); };
        el.scrollTop = 38 * (el.querySelector('li')?.getBoundingClientRect().height ?? 0);
        el.dispatchEvent(new Event('scroll'));
        (globalThis as unknown as { __towhomE2E: { density(d: string): void } }).__towhomE2E.density('compact');
      });
      const TOP = 38 * 48;
      const at = () => list.evaluate((el) => ({ top: el.scrollTop, pane: el.clientHeight, rows: el.querySelector('ul')?.getBoundingClientRect().height ?? 0 }));
      for (const height of [900, 760, 500, 900, 1100]) {
        await page.setViewportSize({ width: 1440, height });
        // the 50 loaded rows, or as far as the pane reaches
        await expect.poll(async () => {
          const x = await at();
          return { top: x.top, spare: x.rows - Math.max(50 * 48, TOP + x.pane) };
        }, { message: `window ${height} px high` }).toEqual({ top: TOP, spare: 0 });
      }
      await page.evaluate(() => (globalThis as unknown as { release(): void }).release());
      await expect.poll(async () => (await at()).rows).toBeGreaterThanOrEqual(100 * 48);
      expect((await at()).top).toBe(TOP);
      expect(errors).toEqual([]);
    },
  },
  {
    name: 'right-to-left mirrors the panes',
    run: async (page, url) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await open(page, url('?dir=rtl'));
      const sidebar = await page.locator('.workspace-sidebar').boundingBox();
      const list = await page.locator('.mail-list').boundingBox();
      const reader = await page.locator('.mail-detail').boundingBox();
      expect(sidebar && list && reader).toBeTruthy();
      expect(sidebar?.x ?? 0).toBeGreaterThan(list?.x ?? 0);
      expect(list?.x ?? 0).toBeGreaterThan(reader?.x ?? 0);
    },
  },
];
