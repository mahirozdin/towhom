// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.08a — the shipped app on a phone, 390 px wide (docs/development/live-mvp/p22-design.md, docs/product/ux.md "Phone").
// Expected values from the specification:
//   * boxes → list → message; Back returns to the same place of the list, with the focus on the row that was opened, also in
//     a search, in a list of drafts, and from Settings;
//   * the bar under the list leads to the boxes, the search and a new message;
//   * the composer has Close and Send in its head and can be neither minimized nor enlarged; Close keeps the draft and goes
//     back to where it was opened; a minimized draft of a wider window is saved and closed;
//   * Settings is its list of pages first; a page leads back to it;
//   * the boxes have a visible way out (P24.08, docs/development/folders/p24-shared-boxes.md): Close, Back and Escape lead to
//     the list at the same place; the drawer of a wider window gets no such button.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBack } from '../src/design/back';
import type { LocalDraft } from '../src/store/drafts';
import { ACC, cleanUpApps, mailbox, openApp, threeMailboxes, type Mail, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();

const TIMEOUT = 40_000;
const ROW = 76;
/** The number of the first message in Spam. */
const SPAM = 100;
const id = (i: number) => `01900000-0000-7000-8000-${String(i).padStart(12, '0')}`;
const mail = (i: number): Mail => ({
  id: id(i), receivedAt: new Date(Date.parse('2026-12-20T09:00:00Z') - i * 60_000).toISOString(), folders: ['f-inbox', 'f-user'], seen: true,
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${i}`, snippet: 'Merhaba',
});
const row = (i: number) => `.inbox-row[data-message-id="${id(i)}"]`;

function resize(width: number) {
  vi.stubGlobal('innerWidth', width);
  globalThis.dispatchEvent(new Event('resize'));
}

async function start(o: { width?: number; mails?: number; spam?: number } = {}) {
  resize(o.width ?? 390);
  const net: Net = { online: true };
  mailbox(net, ACC, {
    folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-drafts', 'Taslaklar', 'drafts'), folder('f-junk', 'İstenmeyen', 'junk'), folder('f-user', 'Projeler')],
    mails: [...Array.from({ length: o.mails ?? 4 }, (_, i) => mail(i)), ...Array.from({ length: o.spam ?? 0 }, (_, i) => ({ ...mail(SPAM + i), folders: ['f-junk'] }))],
  });
  net.routes?.push({ method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'text', content: 'Merhaba', simplified: false, remote_images: 0, inline: [] }) });
  const app = await openApp(net);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const tap = async (selector: string) => {
    await shown(selector);
    await act(async () => app.el.querySelector<HTMLElement>(selector)?.focus()); // a click in a browser does
    await app.press(selector);
    await app.settle();
  };
  const stage = () => app.el.querySelector('.workspace')?.getAttribute('data-stage');
  const list = () => app.el.querySelector<HTMLElement>('.inbox') as HTMLElement;
  const scroll = (top: number) => act(async () => {
    list().scrollTop = top;
    list().dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  const drafts = () => app.store.call('listDrafts') as Promise<LocalDraft[]>;
  const at = () => document.activeElement as HTMLElement;
  await shown('.inbox-row');
  await app.settle();
  return { ...app, has, shown, tap, stage, list, scroll, drafts, at };
}

beforeEach(() => {
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Back returns to the same row and place (P22.08a)', () => {
  it('the 40th row: same scroll position, focus on the row; another box starts at its top', async () => {
    const app = await start({ mails: 60 });
    const top = 36 * ROW + 11;
    await app.scroll(top);
    await app.tap(row(39));
    expect(app.stage()).toBe('reader');
    expect(app.has('.mail-list')).toBe(false);
    await app.tap('.reader-bar [data-action="back"]');
    expect(app.stage()).toBe('list');
    expect(app.list().scrollTop).toBe(top);
    expect(app.at().dataset['messageId']).toBe(id(39));
    // another box starts at its top
    await app.tap('.list-bar [data-action="boxes"]');
    expect(app.stage()).toBe('nav');
    await app.tap('.tree-item[data-folder-id="f-user"]');
    expect(app.list().scrollTop).toBe(0);
  }, TIMEOUT);

  it('from Settings to the list, at the same place', async () => {
    const app = await start({ mails: 60 });
    await app.scroll(1000);
    await app.tap('.list-bar [data-action="boxes"]');
    await app.tap('[data-action="settings"]');
    await app.shown('.settings');
    await app.tap('[data-action="settings-back"]');
    expect(app.stage()).toBe('nav');
    expect(app.at().getAttribute('data-action')).toBe('settings');
    await app.tap('.tree-item[aria-current="page"]');
    expect(app.stage()).toBe('list');
    expect(app.list().scrollTop).toBe(1000);
  }, TIMEOUT);

  it('a result of a search', async () => {
    const app = await start({ mails: 60 });
    await app.tap('.list-bar [data-action="search-open"]');
    expect(app.at().id).toBe('mail-search-text');
    await app.type('#mail-search-text', 'Konu');
    await app.submit('#mail-search-text');
    await app.shown(row(0));
    await app.settle();
    await app.scroll(1500);
    await app.tap(row(21));
    await app.tap('.reader-bar [data-action="back"]');
    expect(app.has('.mail-search')).toBe(true);
    expect(app.el.querySelector<HTMLInputElement>('#mail-search-text')?.value).toBe('Konu');
    expect(app.list().scrollTop).toBe(1500);
    expect(app.at().dataset['messageId']).toBe(id(21));
  }, TIMEOUT);

  it('a draft from the list of drafts', async () => {
    const app = await start();
    for (const subject of ['Bir', 'İki']) {
      await app.tap('.list-bar [data-action="compose"]');
      await app.type('#composer-subject', subject);
      await app.tap('[data-action="composer-close"]');
    }
    await app.tap('.list-bar [data-action="boxes"]');
    await app.tap('[data-library="drafts"]');
    const second = '.draft-list > li:nth-child(2)';
    await app.tap(`${second} .inbox-row`);
    await app.shown('form.composer');
    await app.tap('[data-action="composer-close"]');
    await app.shown('.draft-list');
    await app.settle();
    expect(app.at()).toBe(app.el.querySelector(`${second} .inbox-row`));
  }, TIMEOUT);
});

describe('the bar under the list (P22.08a)', () => {
  it('Boxes, Search and New message, once each, on every list', async () => {
    const app = await start();
    const bar = () => [...app.el.querySelectorAll('.list-bar button')].map((b) => [b.getAttribute('data-action'), b.textContent]);
    const all = [['boxes', 'Boxes'], ['search-open', 'Search'], ['compose', 'New message']];
    expect(bar()).toEqual(all);
    expect(app.el.querySelector('.list-bar')?.getAttribute('aria-label')).toBe('Bottom bar');
    expect(app.has('.pane-header [data-action="compose"], .pane-header [data-action="back"]')).toBe(false);
    await app.tap('.inbox-select'); // P26.09: the actions of the ticked rows stand there until the selection ends
    expect([bar(), app.has('.selection-bar')]).toEqual([[], true]);
    await app.tap('[data-action="clear-selection"]');
    expect([bar(), app.has('.selection-bar')]).toEqual([all, false]);
    await app.tap('.list-bar [data-action="boxes"]');
    expect(app.has('.list-bar')).toBe(false);
    await app.tap('[data-library="drafts"]');
    expect(bar()).toEqual(all);
    await act(async () => resize(800));
    expect(app.has('.list-bar')).toBe(false);
    expect(app.has('.pane-header [data-action="compose"]')).toBe(true);
  }, TIMEOUT);
});

describe('the boxes on a phone (P24.08)', () => {
  const CLOSE = '[data-action="boxes-close"]';
  let endBack: () => void = () => undefined;
  beforeEach(() => {
    history.replaceState(null, '');
    endBack = startBack();
  });
  afterEach(() => endBack());
  const pressBack = () => act(async () => {
    history.back();
    await new Promise((res) => setTimeout(res, 50));
  });
  const escape = () => act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });

  it('the head has Search, New message and, last, Close; there is no second New message', async () => {
    const app = await start();
    await app.tap('.list-bar [data-action="boxes"]');
    const head = [...app.el.querySelectorAll('.sidebar-head button')].map((b) => [b.getAttribute('data-action'), b.getAttribute('aria-label')]);
    expect(head).toEqual([['search-open', 'Search mail'], ['compose', 'New message'], ['boxes-close', 'Close boxes']]);
    expect(app.el.querySelectorAll('[data-action="compose"]')).toHaveLength(1);
    await app.tap('.sidebar-head [data-action="compose"]');
    await app.shown('form.composer');
    await app.tap('[data-action="composer-close"]');
    expect(app.stage()).toBe('nav');
  }, TIMEOUT);

  it.each([
    ['Close', (app: Awaited<ReturnType<typeof start>>) => app.tap(CLOSE)],
    ['Back', pressBack],
    ['Escape', escape],
  ] as const)('%s leads to the list at the same place, with the focus on its heading', async (_, leave) => {
    const app = await start({ mails: 60 });
    const selection = app.el.querySelector<HTMLElement>('.workspace')?.dataset['selection'];
    await app.scroll(1000);
    await app.tap('.list-bar [data-action="boxes"]');
    expect(app.stage()).toBe('nav');
    await leave(app);
    await app.shown('.mail-list');
    await app.settle();
    expect(app.stage()).toBe('list');
    expect(app.el.querySelector<HTMLElement>('.workspace')?.dataset['selection']).toBe(selection);
    expect(app.list().scrollTop).toBe(1000);
    expect(app.at().id).toBe('workspace-list-title');
  }, TIMEOUT);

  it('Escape works too when the box that is shown stands in the folded list', async () => {
    const app = await start();
    await app.tap('.list-bar [data-action="boxes"]');
    await app.tap('.tree-item[data-folder-id="f-user"]');
    await app.tap('.list-bar [data-action="boxes"]');
    await app.tap('.tree-fold');
    await app.tap(CLOSE);
    await app.tap('.list-bar [data-action="boxes"]');
    expect(app.at().closest('.workspace-sidebar')).not.toBeNull();
    await escape();
    expect(app.stage()).toBe('list');
  }, TIMEOUT);

  it('Spam, a message, Back, Back: the message, Spam at the same place, the list of the start', async () => {
    const app = await start({ spam: 40 });
    const selection = () => app.el.querySelector<HTMLElement>('.workspace')?.dataset['selection'];
    const back = async () => {
      await pressBack();
      await app.until(() => app.has('.mail-list'));
      await app.settle();
    };
    const first = selection();
    await app.tap('.list-bar [data-action="boxes"]');
    await app.tap('.tree-item[data-view="junk"]');
    await app.shown(row(SPAM));
    await app.scroll(1500);
    await app.tap(row(SPAM + 21));
    expect(app.stage()).toBe('reader');
    await back();
    expect([app.stage(), selection(), app.list().scrollTop, app.at().dataset['messageId']]).toEqual(['list', 'view:junk', 1500, id(SPAM + 21)]);
    await app.until(() => history.state?.towhomLayers === 1);
    await back();
    await app.until(() => selection() === first);
    expect([app.stage(), selection()]).toEqual(['list', first]);
  }, TIMEOUT);

  // guard: the drawer has its own ways out
  it('the drawer at 800 px has no Close; the scrim, Escape and a box close it', async () => {
    const app = await start({ width: 800 });
    for (const leave of [() => app.press('.drawer-scrim'), escape, () => app.press('.tree-item[data-view="starred"]')]) {
      await app.tap('[data-action="toggle-sidebar"]');
      await app.shown('.drawer-scrim');
      expect(app.has(CLOSE)).toBe(false);
      expect(app.has('.sidebar-compose [data-action="compose"]')).toBe(true);
      await leave();
      await app.shown('.drawer-scrim', false);
    }
  }, TIMEOUT);

  // guard (P24.04): the sheet has the same list of folders
  it('ticked rows of two mailboxes: Move has its own button (P26.09); a folder that one of them lacks is off', async () => {
    resize(390);
    const net: Net = { online: true };
    threeMailboxes(net);
    const app = await openApp(net);
    await app.until(() => app.el.querySelectorAll('.inbox-row').length === 3);
    await app.settle();
    for (const x of ['a1', 'g1']) await app.press(`[data-select="${x}"]`);
    await app.press('.mail-actions-bulk [data-action="move"]');
    const off = [...app.el.querySelectorAll('.move-sheet [role="option"][aria-disabled="true"]')].map((x) => x.textContent);
    expect(off).toContain('VergiNot in deniz.aksoy@posta.example');
    expect(app.el.querySelector(`.move-sheet [data-folder-target='path:["faturalar"]']:not([aria-disabled="true"])`)).not.toBeNull();
  }, TIMEOUT);
});

describe('the composer on a phone (P22.08a)', () => {
  it('Close and Send in the head, neither smaller nor larger; Close leaves the draft in Drafts and shows the list again', async () => {
    const app = await start();
    await app.tap(row(1));
    await app.tap('.reader-bar [data-action="back"]');
    await app.tap('.list-bar [data-action="compose"]');
    expect(app.el.querySelector('form.composer')?.getAttribute('data-frame')).toBe('full');
    expect([...app.el.querySelectorAll('.composer-head button')].map((b) => b.getAttribute('data-action'))).toEqual(['composer-close', 'send']);
    expect(app.el.querySelectorAll('[data-action="send"]')).toHaveLength(1);
    expect(app.has('.composer-actions [data-action="schedule-open"]')).toBe(true);
    await app.type('#composer-body', 'Telefonda yazıldı');
    await app.tap('[data-action="composer-close"]');
    // the message that was open before is not what the user came from
    expect(app.stage()).toBe('list');
    expect(await app.drafts()).toMatchObject([{ body: 'Telefonda yazıldı' }]);
    await app.tap('.list-bar [data-action="boxes"]');
    await app.tap('[data-library="drafts"]');
    expect(app.el.querySelectorAll('.draft-row')).toHaveLength(1);
  }, TIMEOUT);

  it('Close under an answer goes back to its message', async () => {
    const app = await start();
    await app.tap(row(1));
    await app.tap('.reply-actions [data-action="reply"]');
    await app.shown('form.composer');
    await app.tap('[data-action="composer-close"]');
    expect(app.stage()).toBe('reader');
    expect(app.has(`.reader-message[data-message-id="${id(1)}"]`)).toBe(true);
  }, TIMEOUT);

  it('a window that shrinks: a minimized draft is in Drafts with its text, an open composer fills the screen', async () => {
    const app = await start({ width: 800 });
    await app.tap('.pane-header [data-action="compose"]');
    await app.type('#composer-body', 'Yarım');
    await app.tap('[data-action="composer-minimize"]');
    await act(async () => resize(390));
    await app.settle();
    expect(app.has('form.composer, .composer-min')).toBe(false);
    expect(await app.drafts()).toMatchObject([{ status: 'draft', body: 'Yarım' }]);
    await act(async () => resize(800));
    await app.tap('.pane-header [data-action="compose"]');
    await app.type('#composer-body', 'Açık');
    await act(async () => resize(390));
    await app.settle();
    expect(app.stage()).toBe('reader');
    expect(app.el.querySelector('form.composer')?.getAttribute('data-frame')).toBe('full');
    expect(app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toBe('Açık');
  }, TIMEOUT);
});

describe('one more mailbox from Settings (P22.19)', () => {
  it.each([390, 800])('"Continue to your inbox" shows the inbox, not the boxes, at %i px', async (width) => {
    const app = await start({ width });
    const selection = () => app.el.querySelector<HTMLElement>('.workspace')?.dataset['selection'];
    const inbox = selection();
    const boxes = width === 390 ? '.list-bar [data-action="boxes"]' : '[data-action="toggle-sidebar"]';
    await app.tap(boxes);
    await app.tap('[data-library="drafts"]');
    await app.tap(boxes);
    await app.tap('[data-action="settings"]');
    if (width === 390) await app.tap('[data-settings-page="accounts"]');
    await app.tap('[data-action="add-account"]');
    await app.tap('[data-preset="icloud"]');
    await app.type('#password-email', 'ali@icloud.com');
    await app.type('#password-secret', 'abcd-efgh');
    await app.submit('#password-secret');
    await app.tap('[data-action="open-inbox"]');
    await app.shown('[data-screen="mail"]');
    await app.shown('.mail-list');
    await app.settle();
    expect(app.has('.drawer-scrim')).toBe(false);
    if (width === 390) expect(app.stage()).toBe('list');
    expect(selection()).toBe(inbox);
    expect(app.at().id).toBe('workspace-list-title');
  }, TIMEOUT);
});

describe('Settings on a phone (P22.08a)', () => {
  it('the pages first, then one of them, and back to where it was in the list', async () => {
    const app = await start();
    const settings = () => app.el.querySelector('.settings');
    await app.tap('.list-bar [data-action="boxes"]');
    await app.tap('[data-action="settings"]');
    await app.shown('.settings');
    expect(settings()?.getAttribute('data-stage')).toBe('nav');
    expect(app.has('.settings-content')).toBe(false);
    expect(app.at().closest('.settings')).not.toBeNull();
    await app.tap('[data-settings-page="appearance"]');
    expect(settings()?.getAttribute('data-stage')).toBe('section');
    expect(app.has('.settings-nav')).toBe(false);
    expect(app.at().id).toBe('settings-title');
    expect(app.at().textContent).toBe('Appearance and language');
    await app.tap('[data-action="settings-pages"]');
    expect(settings()?.getAttribute('data-stage')).toBe('nav');
    expect(app.at().getAttribute('data-settings-page')).toBe('appearance');
    await act(async () => resize(1024));
    expect(app.has('.settings-nav') && app.has('.settings-content')).toBe(true);
    expect(app.has('[data-action="settings-pages"]')).toBe(false);
  }, TIMEOUT);
});
