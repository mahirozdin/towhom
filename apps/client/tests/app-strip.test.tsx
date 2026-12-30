// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P26.03 through the real <App/> (docs/development/folders/p26-primary-strip-drag.md, rows 1 and 4–10): Primary and the pinned folders in
// one strip over the lists, what does not fit behind "{n} more", and the keys 1 to 9. jsdom has no widths: rows 2, 3 and 11 are in
// e2e/overflow.spec.ts and e2e/a11y.spec.ts, and the widths of row 4 are given here.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FolderOp } from '../src/store/userFolders';
import { ACC, type Mail, type Net, type SignInOptions, cleanUpApps, mailbox, openApp } from './app-support';
import { FakeFolderServer, filterOf, folderRoutes } from './folder-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const TIMEOUT = 40_000;
const S = 'ayse@firma.example';
const mail = (id: string, minute: number, address = S, over: Partial<Mail> = {}): Mail =>
  ({ id, receivedAt: new Date(Date.parse('2026-12-20T09:00:00Z') + minute * 60_000).toISOString(), folders: ['in'], from: { name: '', address }, subject: `Konu ${id}`, ...over });
const pinned = (id: string, name = id, definition?: string): FolderOp => ({ kind: 'create', folder: id, name, pinned: true, ...(definition === undefined ? {} : { definition }) });
const EIGHT = Array.from({ length: 8 }, (_, i) => pinned(`P${i + 1}`, `Klasör ${i + 1}`));

async function start(o: SignInOptions & { has?: FolderOp[]; mails?: Mail[]; width?: number } = {}) {
  vi.stubGlobal('innerWidth', o.width ?? 1440);
  const net: Net = { online: true, accounts: [ACC], features: ['user_folders'] };
  const server = new FakeFolderServer();
  for (const op of o.has ?? []) server.other(op);
  folderRoutes(net, server);
  mailbox(net, ACC, { folders: [folder('in', 'INBOX', 'inbox'), folder('ju', 'Spam', 'junk')], mails: o.mails ?? [mail('m1', 1)] });
  const b = await openApp(net, o);
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => b.el.querySelector<T>(selector);
  const app = {
    ...b, server, q,
    selection: () => q('.workspace')?.dataset['selection'],
    async at(selection: string) {
      await b.until(() => app.selection() === selection);
      expect(app.selection()).toBe(selection);
    },
    async shown(selector: string, there = true) {
      await b.until(() => (q(selector) !== null) === there);
      expect(q(selector) !== null, selector).toBe(there);
    },
    async online() { await act(async () => b.c.online()); },
    async key(digit: number, on: HTMLElement = document.body) {
      await act(async () => void on.dispatchEvent(new KeyboardEvent('keydown', { key: String(digit), code: `Digit${digit}`, bubbles: true, cancelable: true })));
      await b.settle();
    },
    /** The items the user sees, in their order. */
    strip: () => [...b.el.querySelectorAll<HTMLElement>('.folder-strip li:not([hidden]) > [data-strip]')].map((x) => x.dataset['strip']),
    async strips(...ids: string[]) {
      await b.until(() => app.strip().join() === ids.join());
      expect(app.strip()).toEqual(ids);
    },
    current: () => [...b.el.querySelectorAll<HTMLElement>('.folder-strip [aria-current="page"]')].map((x) => x.dataset['strip']),
    item: (id: string) => q<HTMLButtonElement>(`.folder-strip [data-strip="${id}"]`),
    count: (id: string) => app.item(id)?.querySelector('.strip-count')?.textContent ?? null,
    async counts(id: string, text: string | null) {
      await b.until(() => app.count(id) === text);
      expect(app.count(id)).toBe(text);
    },
  };
  await app.shown(o.width === undefined ? '[data-view="all"]' : '.mail-list');
  return app;
}

/** What a screen reader says of a control: its text without what is only for the eye. */
function said(x: Element | null): string | undefined {
  const copy = x?.cloneNode(true) as Element | undefined;
  copy?.querySelectorAll('[aria-hidden="true"]').forEach((y) => y.remove());
  return x?.getAttribute('aria-label') ?? copy?.textContent.trim();
}

/** Every item of the strip is 100 px wide, "{n} more" 90 and the strip as wide as `room`. */
function widths(room: number) {
  const real = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const w = this.matches('.strip-items > li') ? 100 : this.matches('.strip-more') ? 90 : this.matches('.folder-strip') ? room : null;
    return w === null ? real.call(this) : new DOMRect(0, 0, this.hasAttribute('hidden') ? 0 : w, 44);
  });
}

describe('the strip (P26.03)', () => {
  it('1: without a pinned folder there is no strip; 1 opens Primary, 2 does nothing', async () => {
    const a = await start({ has: [{ kind: 'create', folder: 'F', name: 'Firma' }] });
    await a.shown('[data-user-folder="F"]');
    await a.settle();
    expect(a.q('nav.folder-strip')).toBeNull();
    await a.press('.tree-item[data-view="junk"]');
    await a.at('view:junk');
    await a.key(2);
    expect(a.selection()).toBe('view:junk');
    await a.key(1);
    await a.at('view:primary');
  }, TIMEOUT);

  it('stands before the list, over every list, with Primary first; it is a list of buttons and names itself', async () => {
    const a = await start({ has: [pinned('B', 'Banka'), { kind: 'create', folder: 'U', name: 'Ucuz' }, pinned('A', 'Aile')] });
    await a.strips('primary', 'B', 'A');
    const strip = a.q('nav.folder-strip');
    expect(strip?.getAttribute('aria-label')).toBe('Primary and pinned folders');
    expect(strip?.querySelector('[role="tablist"], [role="tab"]')).toBeNull();
    expect(strip?.compareDocumentPosition(a.q('.mail-list') as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(a.current()).toEqual(['primary']);
    await a.press('.folder-strip [data-strip="A"]');
    await a.at('user-folder:A');
    expect(a.current()).toEqual(['A']);
    await a.press('.tree-item[data-view="all"]');
    await a.at('view:all');
    expect([a.strip(), a.current()]).toEqual([['primary', 'B', 'A'], []]);
    await a.press('.folder-strip [data-strip="primary"]');
    await a.at('view:primary');
  }, TIMEOUT);

  it('4: the hidden eighth folder, opened with 9, stands last in the strip while it is open; the stored order stays', async () => {
    widths(630);
    const a = await start({ has: EIGHT });
    await a.strips('primary', 'P1', 'P2', 'P3', 'P4');
    const more = () => a.q<HTMLButtonElement>('[data-action="strip-more"]');
    expect(more()?.textContent).toBe('4 more');
    await a.press('[data-action="strip-more"]');
    expect([...a.el.querySelectorAll<HTMLElement>('.folder-strip [data-menu-item]')].map((x) => x.dataset['menuItem'])).toEqual(['P5', 'P6', 'P7', 'P8']);
    await a.key(3); // the menu has the keys
    expect(a.selection()).toBe('view:primary');
    await a.press('[data-action="strip-more"]');
    await a.key(9);
    await a.at('user-folder:P8');
    await a.strips('primary', 'P1', 'P2', 'P3', 'P8');
    expect([a.current(), more()?.textContent]).toEqual([['P8'], '4 more']);
    await a.key(1);
    await a.at('view:primary');
    await a.strips('primary', 'P1', 'P2', 'P3', 'P4');
    expect(a.server.state.pins).toEqual(EIGHT.map((_, i) => `P${i + 1}`));
    expect(a.server.requests).toEqual([]);
    // chosen in the menu it is the same
    await a.press('[data-action="strip-more"]');
    await a.press('.folder-strip [data-menu-item="P6"]');
    await a.at('user-folder:P6');
    await a.strips('primary', 'P1', 'P2', 'P3', 'P6');
    expect(document.activeElement).toBe(more());
  }, TIMEOUT);

  it('"{n} more" says when a hidden folder has unread mail', async () => {
    widths(630);
    const a = await start({ has: [...EIGHT.slice(0, 7), pinned('P8', 'Klasör 8', filterOf(S))] });
    await a.strips('primary', 'P1', 'P2', 'P3', 'P4');
    const more = () => a.q('[data-action="strip-more"]');
    await a.until(() => more()?.hasAttribute('data-unread') === true);
    expect([more()?.textContent, more()?.getAttribute('aria-label')]).toEqual(['4 more', '4 more, with unread messages']);
    await a.press('[data-action="strip-more"]');
    expect(said(a.q('[data-menu-item="P8"]'))).toBe('Klasör 8 unread messages: 1');
    expect(a.q('[data-menu-item="P8"] .menu-detail')?.textContent?.trim()).toBe('1');
  }, TIMEOUT);

  it('5, 9: a long name is cut after 16 characters, an emoji and markup are text; title and accessible name have all of it', async () => {
    const long = 'Çok uzun bir müşteri klasörü adı';
    const a = await start({ has: [pinned('L', long), pinned('E', '👩‍👩‍👧‍👦'), pinned('H', 'a <b>x</b>'), pinned('M', 'Çok uzun bir müşteri ödemeleri')] });
    await a.strips('primary', 'L', 'E', 'H', 'M');
    const seen = (id: string) => [a.item(id)?.querySelector('.strip-name')?.textContent, a.item(id)?.title, said(a.item(id))];
    expect(seen('L')).toEqual(['Çok uzun bir müş…', long, long]);
    expect(seen('M')).toEqual(['Çok uzun bir müş…', 'Çok uzun bir müşteri ödemeleri', 'Çok uzun bir müşteri ödemeleri']);
    expect(seen('E')[0]).toBe('👩‍👩‍👧‍👦');
    expect(seen('H')[0]).toBe('a <b>x</b>');
    expect(a.q('.folder-strip b')).toBeNull();
  }, TIMEOUT);

  it.each([['en', 'unread messages: '], ['tr', 'okunmamış ileti: ']])('6, 7: 0, 7 and 100 unread, and the last one that is read (%s)', async (locale, says) => {
    const a = await start({
      language: locale,
      has: [pinned('N', 'Boş', filterOf('x@y.example')), pinned('S', 'Yedi', filterOf('b@y.example')), pinned('H', 'Yüz', filterOf('c@y.example')), pinned('O', 'Bir', filterOf('d@y.example'))],
      mails: [...Array.from({ length: 7 }, (_, i) => mail(`b${i}`, i, 'b@y.example')), ...Array.from({ length: 100 }, (_, i) => mail(`c${i}`, 10 + i, 'c@y.example')), mail('d', 200, 'd@y.example')],
    });
    await a.counts('H', '99+');
    await a.counts('S', '7');
    expect(a.count('N')).toBeNull();
    const name = (id: string) => said(a.item(id));
    await a.until(() => name('H') === `Yüz ${says}100`);
    expect([name('N'), name('S'), name('H')]).toEqual(['Boş', `Yedi ${says}7`, `Yüz ${says}100`]);
    expect(a.count('primary')).toBeNull(); // all of it is in a pinned folder
    await a.press('.folder-strip [data-strip="O"]');
    await a.shown('.inbox-row[data-message-id="d"]');
    a.net.feeds?.get(ACC)?.setFlags('d', { seen: true });
    await a.online();
    await a.counts('O', null);
    expect(name('O')).toBe('Bir');
  }, TIMEOUT);

  it('while a scan runs a number is "at least", by eye and for a screen reader', async () => {
    const a = await start({ has: [pinned('F', 'Firma', filterOf(S))], store: (s) => {
      const call = s.call.bind(s) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(Object.create(s) as typeof s, { call: (...args: unknown[]) => (args[0] === 'folderScanProgress' ? Promise.resolve([{ folderId: 'F', done: 1, total: 20, complete: false }]) : call(...args)) });
    } });
    await a.counts('F', 'at least 1');
    expect(said(a.item('F'))).toBe('Firma unread messages: at least 1');
  }, TIMEOUT);

  it('8: a digit is text in the search and in the composer', async () => {
    const a = await start({ has: [pinned('F', 'Firma')] });
    await a.strips('primary', 'F');
    await a.press('[data-action="search-open"]');
    await a.key(2, a.q('#mail-search-text') as HTMLElement);
    expect(a.selection()).toBe('view:primary');
    expect(a.strip()).toEqual(['primary', 'F']); // also over the search
    await a.press('[data-action="compose"]');
    await a.shown('#composer-to');
    await a.key(2, a.q('#composer-to') as HTMLElement);
    expect(a.selection()).toBe('view:primary');
    await a.key(2);
    await a.at('user-folder:F');
  }, TIMEOUT);

  it('10: the open folder is unpinned, then deleted, on another device: it stays open, then Primary; the focus is never lost', async () => {
    const a = await start({ has: [pinned('F', 'Firma'), pinned('G', 'Banka')] });
    await a.strips('primary', 'F', 'G');
    a.item('F')?.focus();
    await a.press('.folder-strip [data-strip="F"]');
    await a.at('user-folder:F');
    a.server.other({ kind: 'setting', folder: 'F', set: { pinned: false } });
    await a.online();
    await a.strips('primary', 'G');
    expect([a.selection(), a.current()]).toEqual(['user-folder:F', []]);
    expect(document.activeElement?.id).toBe('workspace-list-title');
    a.server.other({ kind: 'setting', folder: 'F', set: { pinned: true } });
    await a.online();
    await a.strips('primary', 'G', 'F');
    a.item('F')?.focus();
    a.server.other({ kind: 'delete', folder: 'F' });
    await a.online();
    await a.at('view:primary');
    await a.strips('primary', 'G');
    expect([a.current(), document.activeElement?.id]).toEqual([['primary'], 'workspace-list-title']);
  }, TIMEOUT);

  it('on a phone it stands with the list only, not in the search or beside a message, and nothing goes behind "more"', async () => {
    widths(300);
    const a = await start({ has: EIGHT, width: 390 });
    await a.strips('primary', ...EIGHT.map((_, i) => `P${i + 1}`));
    expect(a.q('[data-action="strip-more"]')).toBeNull();
    await a.press('.list-bar [data-action="search-open"]');
    expect(a.q('.folder-strip')).toBeNull();
    await a.press('[data-action="search-close"]');
    await a.shown('.folder-strip');
    await a.press('.inbox-row[data-message-id="m1"]');
    await a.shown('.mail-list', false);
    expect(a.q('.folder-strip')).toBeNull();
  }, TIMEOUT);
});

describe('the pinned folders as commands (P26.03)', () => {
  const palette = async (a: Awaited<ReturnType<typeof start>>) => {
    await act(async () => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true })));
    await a.shown('.command-palette');
  };
  it('the palette has "Go to {folder}" for every folder, with the key of a pinned one', async () => {
    const a = await start({ has: [{ kind: 'create', folder: 'U', name: 'Ucuz' }, pinned('F', 'Firma')] });
    await a.strips('primary', 'F');
    await palette(a);
    const of = [...a.el.querySelectorAll<HTMLElement>('[data-command^="folder:"]')].map((x) => [x.querySelector('.command-palette-label')?.textContent, x.querySelector('kbd')?.textContent ?? null]);
    expect(of).toEqual([['Go to Ucuz', null], ['Go to Firma', '2']]);
    expect(a.q('.command-palette')?.textContent).not.toContain('Pinned folder');
    await a.press('[data-command="folder:U"]');
    await a.at('user-folder:U');
  }, TIMEOUT);

  it('the shortcut list has "Pinned folder 1" to "8"; without folders on the server it has none', async () => {
    const a = await start({ has: [pinned('F', 'Firma')] });
    await palette(a);
    await a.press('[data-command="shortcuts.open"]');
    const rows = [...a.el.querySelectorAll<HTMLElement>('[data-shortcut^="nav.pinned"]')].map((x) => [x.querySelector('th')?.textContent, x.dataset['keys']]);
    expect(rows).toEqual(Array.from({ length: 8 }, (_, i) => [`Pinned folder ${i + 1}`, String(i + 2)]));
  }, TIMEOUT);
});
