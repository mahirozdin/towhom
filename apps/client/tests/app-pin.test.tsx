// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P26.04 through the real <App/> (docs/development/folders/p26-primary-strip-drag.md, rows 1–12): the pin beside a folder, the question
// for the ninth pin, the order in the strip and the box in the editor, over a fake server that keeps the pins of two devices.
// Expected values come from the rows and from docs/product/folders.md. axe and Back: e2e/a11y.spec.ts and e2e/back.spec.ts.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { FolderOp } from '../src/store/userFolders';
import { startBack } from '../src/design/back';
import { ACC, type Mail, type Net, type SignInOptions, cleanUpApps, mailbox, openApp } from './app-support';
import { FakeFolderServer, apiError, filterOf, folderRoutes, operation, place } from './folder-support';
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
const make = (id: string, name = id, definition?: string, pinned = false): FolderOp =>
  ({ kind: 'create', folder: id, name, ...(pinned ? { pinned } : {}), ...(definition === undefined ? {} : { definition }) });
const pinned = (id: string, name = id, definition?: string) => make(id, name, definition, true);
const EIGHT = Array.from({ length: 8 }, (_, i) => pinned(`P${i + 1}`, `Klasör ${i + 1}`));
const IDS = EIGHT.map((_, i) => `P${i + 1}`);

async function start(o: SignInOptions & { has?: FolderOp[]; mails?: Mail[]; width?: number } = {}) {
  vi.stubGlobal('innerWidth', o.width ?? 1440);
  const net: Net = { online: true, accounts: [ACC], features: ['user_folders'] };
  const server = new FakeFolderServer();
  for (const op of o.has ?? []) server.other(op);
  folderRoutes(net, server);
  mailbox(net, ACC, { folders: [folder('in', 'INBOX', 'inbox'), folder('ju', 'Spam', 'junk')], mails: o.mails ?? [mail('m1', 1, 'can@baska.example')] });
  const b = await openApp(net, o);
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => b.el.querySelector<T>(selector);
  const app = {
    ...b, net, server, q,
    call: (b.store as unknown as MailStoreCaller).call.bind(b.store) as MailStoreCaller['call'],
    async sees(what: string, done: () => boolean) {
      await b.until(done);
      if (!done()) throw new Error(`${what}\n${b.el.textContent}`);
    },
    shown: (s: string) => app.sees(`no ${s}`, () => q(s) !== null),
    gone: (s: string) => app.sees(`still ${s}`, () => q(s) === null),
    pin: (id: string) => q<HTMLButtonElement>(`[data-action="pin"][data-pin="${id}"]`),
    /** A press of the mouse: the browser gives the button the focus. */
    async toggle(id: string) {
      app.pin(id)?.focus();
      await b.press(`[data-pin="${id}"]`);
    },
    says: (id: string) => [app.pin(id)?.getAttribute('aria-label'), app.pin(id)?.getAttribute('aria-pressed')],
    strip: () => [...b.el.querySelectorAll<HTMLElement>('.folder-strip li > [data-strip]')].map((x) => x.dataset['strip']).slice(1),
    async strips(...ids: string[]) {
      await b.until(() => app.strip().join() === ids.join());
      expect(app.strip()).toEqual(ids);
    },
    /** The question, and which folders it offers. */
    choices: () => [...b.el.querySelectorAll<HTMLElement>('.pin-swap [data-replace]')].map((x) => x.dataset['replace']),
    rows: () => [...b.el.querySelectorAll<HTMLElement>('.mail-list .inbox-row')].map((x) => x.dataset['messageId']),
    async lists(...ids: string[]) {
      await b.until(() => app.rows().join() === ids.join());
      expect(app.rows()).toEqual(ids);
    },
    async notice(text: string) {
      const now = () => q('[data-notice="folder"] .mail-notice-text')?.textContent;
      await b.until(() => now() === text);
      expect(now()).toBe(text);
    },
    async key(key: string, init: KeyboardEventInit = {}) {
      await act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })));
      await b.settle();
    },
    async online(on = true) {
      net.online = on;
      if (on) await act(async () => b.c.online());
    },
    /** The filters have seen all mail. */
    async scanned() {
      await app.sees('still scanning', () => true);
      await vi.waitFor(async () => {
        await b.settle();
        expect((await app.call('folderScanProgress')).every((p) => p.complete)).toBe(true);
      }, 10_000);
    },
    asked: () => server.requests.map((r) => [r.what, r.body]),
  };
  await app.shown(o.width === undefined ? '[data-section="folders"]' : '.mail-list');
  return app;
}

describe('the pin (P26.04)', () => {
  it('1, 11: a press pins: the strip appears with the folder last, the button says what it does next and keeps the focus, the list stays', async () => {
    const a = await start({ has: [make('A', 'Aile'), make('B', 'Banka')] });
    await a.lists('m1');
    const list = a.q('.mail-list');
    const row = a.q('.inbox-row[data-message-id="m1"]');
    expect(a.q('.folder-strip')).toBeNull();
    expect(a.says('A')).toEqual(['Pin Aile', 'false']);
    expect(a.pin('A')?.closest('.tree-item')).toBeNull(); // beside the button of the row
    await a.toggle('B');
    await a.strips('B');
    expect([a.says('B'), document.activeElement === a.pin('B')]).toEqual([['Unpin Banka', 'true'], true]);
    expect([a.q('.mail-list') === list, a.q('.inbox-row[data-message-id="m1"]') === row, a.q('.workspace')?.dataset['selection']]).toEqual([true, true, 'view:primary']);
    await a.toggle('A');
    await a.strips('B', 'A');
    await a.until(() => a.server.state.pins.length === 2);
    expect(a.server.state.pins).toEqual(['B', 'A']);
    expect(a.asked()).toEqual([['update B', { pinned: true }], ['update A', { pinned: true }]]);
    expect(a.q('[data-notice]')).toBeNull();
  }, TIMEOUT);

  it.each([
    ['en', 'Firma is no longer pinned. 3 messages show in Primary again.'],
    ['tr', 'Firma artık sabit değil. 3 ileti yeniden Birincil\'de görünüyor.'],
  ])('2: unpinning brings the mail of the filter back and counts only that (%s)', async (language, text) => {
    const a = await start({
      language, has: [pinned('F', 'Firma', filterOf(S)), pinned('G', 'Diğer', filterOf('can@baska.example'))],
      mails: [mail('f1', 1), mail('f2', 2), mail('f3', 3, S, { seen: true }), mail('h', 4), mail('g', 5, 'can@baska.example')],
    });
    await a.call('enqueueFolderOp', operation(place('F', 'h')));
    await a.online();
    await a.scanned();
    await a.lists();
    await a.toggle('F');
    await a.notice(text);
    await a.lists('f3', 'f2', 'f1');
    expect(a.q('[data-notice="folder"] [data-action="undo"]')).toBeNull();
    // pinned again it is not true any more
    await a.toggle('F');
    await a.gone('[data-notice="folder"]');
    await a.lists();
  }, TIMEOUT);

  it('2: mail that another pinned folder holds too does not come back and is not counted; one message has its own form', async () => {
    const a = await start({
      has: [pinned('F', 'Firma', filterOf(S, 'can@baska.example')), pinned('G', 'Diğer', filterOf(S))],
      mails: [mail('f1', 1), mail('f2', 2), mail('g', 5, 'can@baska.example')],
    });
    await a.scanned();
    await a.toggle('F');
    await a.notice('Firma is no longer pinned. 1 message shows in Primary again.');
    await a.lists('g');
  }, TIMEOUT);

  it('3: an empty folder has no number in the notice', async () => {
    const a = await start({ has: [pinned('F', 'Firma')] });
    await a.toggle('F');
    await a.notice('Firma is no longer pinned.');
    await a.strips();
    expect(a.q('.folder-strip')).toBeNull();
  }, TIMEOUT);

  it('7: two quick presses end as the screen shows, without an error', async () => {
    const a = await start({ has: [make('F', 'Firma')] });
    await act(async () => { a.pin('F')?.click(); a.pin('F')?.click(); });
    await a.settle();
    await a.until(() => a.says('F')[1] === 'false');
    expect([a.says('F'), a.server.state.pins, a.q('[role="alert"]')]).toEqual([['Pin Firma', 'false'], [], null]);
    await act(async () => { a.pin('F')?.click(); a.pin('F')?.click(); a.pin('F')?.click(); });
    await a.strips('F');
    await a.until(() => a.server.state.pins.length === 1);
    await a.settle();
    expect([a.says('F')[1], a.server.state.pins, a.q('[data-notice]')]).toEqual(['true', ['F'], null]);
  }, TIMEOUT);

  it('8: without a connection the last wish of each folder counts', async () => {
    const a = await start({ has: [make('A'), make('B')] });
    await a.online(false);
    await a.toggle('A');
    await a.strips('A');
    await a.toggle('A');
    await a.strips();
    await a.toggle('B');
    await a.strips('B');
    expect(a.asked()).toEqual([]);
    await a.online();
    await a.until(() => a.server.state.pins.length > 0);
    await a.settle();
    expect(a.server.state.pins).toEqual(['B']);
    expect(a.asked()).toEqual([['update A', { pinned: false }], ['update B', { pinned: true }]]);
  }, TIMEOUT);

  it.each([
    ['en', 'Firma was deleted on another device.'], ['tr', 'Firma klasörü başka bir cihazda silinmiş.'],
  ])('9: a folder that another device deleted leaves the sidebar, and a notice says so (%s)', async (language, text) => {
    const a = await start({ language, has: [make('F', 'Firma'), make('G')] });
    await a.shown('[data-pin="F"]');
    a.server.other({ kind: 'delete', folder: 'F' });
    await a.toggle('F');
    await a.gone('[data-user-folder="F"]');
    await a.notice(text);
    expect(a.strip()).toEqual([]);
  }, TIMEOUT);

  it('what the server refuses for another reason goes back with a notice', async () => {
    const a = await start({ has: [make('F', 'Firma')] });
    await a.shown('[data-pin="F"]');
    a.server.failWith = [apiError(403, 'scope_required')];
    await a.toggle('F');
    await a.notice('The change to the folder Firma was not saved. The server did not accept it.');
    await a.until(() => a.says('F')[1] === 'false');
    expect(a.says('F')).toEqual(['Pin Firma', 'false']);
  }, TIMEOUT);
});

describe('the ninth pin', () => {
  it('4: the second one gives its place, the others keep theirs, and the notice tells of its mail', async () => {
    const a = await start({ has: [EIGHT[0] as FolderOp, pinned('P2', 'Klasör 2', filterOf(S)), ...EIGHT.slice(2), make('N', 'Yeni')], mails: [mail('f1', 1)] });
    await a.scanned();
    await a.toggle('N');
    await a.shown('.pin-swap');
    const question = a.q('.pin-swap');
    expect([question?.getAttribute('role'), question?.querySelector('h2')?.textContent]).toEqual(['dialog', 'You can pin up to 8 folders. Which one should make room for Yeni?']);
    expect(a.choices()).toEqual(IDS);
    expect((document.activeElement as HTMLElement).dataset['replace']).toBe('P1');
    expect(a.server.requests).toEqual([]);
    await a.press('[data-replace="P2"]');
    await a.strips('P1', 'N', ...IDS.slice(2));
    expect([a.q('.pin-swap'), document.activeElement === a.pin('N'), a.says('P2')]).toEqual([null, true, ['Pin Klasör 2', 'false']]);
    await a.notice('Klasör 2 is no longer pinned. 1 message shows in Primary again.');
    await a.until(() => a.server.requests.length > 0);
    await a.settle();
    expect(a.asked()).toEqual([['update N', { pinned: true, replaces: 'P2' }]]);
    expect(a.server.state.pins).toEqual(['P1', 'N', ...IDS.slice(2)]);
  }, TIMEOUT);

  it('5: the close button, Escape, Back and a press outside change nothing, and the pin has the focus', async () => {
    const end = startBack();
    try {
      const a = await start({ has: [...EIGHT, make('N', 'Yeni')] });
      for (const way of ['close', 'Escape', 'Back', 'outside']) {
        await a.toggle('N');
        await a.shown('.pin-swap');
        const close = a.q('.pin-swap [data-action="pin-swap-close"]');
        expect(close?.getAttribute('aria-label')).toBe('Close');
        if (way === 'close') await a.press('[data-action="pin-swap-close"]');
        else if (way === 'Escape') await a.key('Escape');
        else if (way === 'Back') await act(async () => { await new Promise((res) => { setTimeout(res, 20); }); history.back(); });
        else await act(async () => void a.q('.dialog-backdrop')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })));
        await a.gone('.pin-swap');
        expect([way, document.activeElement === a.pin('N'), a.says('N')[1]]).toEqual([way, true, 'false']);
      }
      await a.settle();
      expect([a.strip(), a.server.requests, a.q('[data-notice]')]).toEqual([IDS, [], null]);
    } finally {
      end();
    }
  }, TIMEOUT);

  it('6: another device took the eighth place: the pin goes back and the question has the eight of now', async () => {
    // the numbers of the sidebar come late, and the list with them: the question never shows an older one
    const a = await start({ has: [...EIGHT.slice(0, 7), make('X', 'Uzak'), make('N', 'Yeni')], store: (s) => {
      const call = s.call.bind(s) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(Object.create(s) as typeof s, { call: async (...args: unknown[]) => {
        if (args[0] === 'userFolderCounts') await new Promise((res) => { setTimeout(res, 800); });
        return call(...args);
      } });
    } });
    await a.strips(...IDS.slice(0, 7));
    a.server.other({ kind: 'setting', folder: 'X', set: { pinned: true } });
    const answer = a.server.listUserFolders;
    a.server.listUserFolders = async (r) => {
      await new Promise((res) => { setTimeout(res, 200); });
      return answer(r);
    };
    await a.toggle('N');
    await a.shown('.pin-swap');
    expect([a.choices(), a.says('N')[1], a.q('[data-notice]')]).toEqual([[...IDS.slice(0, 7), 'X'], 'false', null]);
    await a.press('[data-replace="X"]');
    await a.strips(...IDS.slice(0, 7), 'N');
    await a.until(() => a.server.state.pins.includes('N'));
    expect(a.server.state.pins).toEqual([...IDS.slice(0, 7), 'N']);
  }, TIMEOUT);

  it('the one to replace was deleted on another device: its place is free, and the folder takes a place', async () => {
    const a = await start({ has: [...EIGHT, make('N', 'Yeni')] });
    await a.strips(...IDS);
    a.server.other({ kind: 'delete', folder: 'P2' });
    await a.toggle('N');
    await a.shown('.pin-swap');
    await a.press('[data-replace="P2"]');
    await a.until(() => a.server.state.pins.includes('N'));
    expect(a.server.state.pins).toEqual(['P1', ...IDS.slice(2), 'N']);
    await a.strips('P1', ...IDS.slice(2), 'N');
    expect(a.q('.pin-swap')).toBeNull();
  }, TIMEOUT);
});

describe('the order of the pins', () => {
  const open = async (a: Awaited<ReturnType<typeof start>>, id: string) => {
    await act(async () => void a.q(`[data-strip="${id}"]`)?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    await a.shown('.strip-menu .menu');
    return [...a.el.querySelectorAll<HTMLElement>('.strip-menu [data-menu-item]')].map((x) => x.dataset['label']);
  };
  it('P26.20, 8: in Turkish a pin goes along the strip, which lies on its side', async () => {
    const a = await start({ has: [pinned('A'), pinned('B'), pinned('C')], language: 'tr-TR' });
    await a.strips('A', 'B', 'C');
    expect(await open(a, 'B')).toEqual(['Başa doğru taşı', 'Sona doğru taşı', 'B klasörünün sabitlemesini kaldır']);
  }, TIMEOUT);
  it('10: "Move earlier" and "Move later" where there is somewhere to go; the order stays', async () => {
    const a = await start({ has: [pinned('A'), pinned('B'), pinned('C')] });
    await a.strips('A', 'B', 'C');
    expect(await open(a, 'A')).toEqual(['Move later', 'Unpin A']);
    await a.key('Escape');
    expect(await open(a, 'C')).toEqual(['Move earlier', 'Unpin C']);
    await a.key('Escape');
    a.q('[data-strip="B"]')?.focus();
    await a.key('F10', { shiftKey: true }); // the keyboard has the same menu
    await a.shown('.strip-menu .menu');
    await a.press('.strip-menu [data-menu-item="earlier"]');
    await a.strips('B', 'A', 'C');
    expect(document.activeElement).toBe(a.q('[data-strip="B"]'));
    await open(a, 'A');
    await a.press('.strip-menu [data-menu-item="later"]');
    await a.strips('B', 'C', 'A');
    await a.until(() => a.server.requests.length === 2);
    await a.settle();
    expect(a.server.state.pins).toEqual(['B', 'C', 'A']);
    expect(a.server.state.list.map((f) => f.folder_id)).toEqual(['A', 'B', 'C']); // the sidebar has its own order
    await a.online(); // the server's list is read again
    await a.strips('B', 'C', 'A');
    expect(await open(a, 'C')).toEqual(['Move earlier', 'Move later', 'Unpin C']);
    await a.press('.strip-menu [data-menu-item="unpin"]');
    await a.strips('B', 'A');
    await a.notice('C is no longer pinned.');
    expect(document.activeElement).not.toBe(document.body);
  }, TIMEOUT);

  it('Primary has no such menu', async () => {
    const a = await start({ has: [pinned('A')] });
    await a.strips('A');
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => void a.q('[data-strip="primary"]')?.dispatchEvent(e));
    expect([e.defaultPrevented, a.q('.strip-menu .menu')]).toEqual([false, null]);
  }, TIMEOUT);

  it('a finger that rests on an item opens it, and lifting it does not open the folder', async () => {
    const a = await start({ has: [pinned('A'), pinned('B')], width: 390 });
    await a.strips('A', 'B');
    const touch = (type: string, x = 10) => act(async () => {
      a.q('[data-strip="A"]')?.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x }), { pointerType: 'touch' }));
    });
    const rest = () => act(async () => { await new Promise((res) => { setTimeout(res, 600); }); });
    await touch('pointerdown');
    await touch('pointermove', 60); // it scrolls the strip
    await rest();
    expect(a.q('.strip-menu .menu')).toBeNull();
    await touch('pointerdown');
    await rest();
    await a.shown('.strip-menu .menu');
    await touch('pointerup');
    await a.press('[data-strip="A"]');
    expect([a.q('.strip-menu .menu') !== null, a.q('.workspace')?.dataset['selection']]).toEqual([true, 'view:primary']);
  }, TIMEOUT);
});

describe('the box in the editor', () => {
  const box = (a: Awaited<ReturnType<typeof start>>) => a.q<HTMLInputElement>('[data-action="pin-box"]');
  const text = (a: Awaited<ReturnType<typeof start>>) => box(a)?.closest('label')?.textContent;
  const add = async (a: Awaited<ReturnType<typeof start>>, name: string) => {
    await a.press('[data-action="folder-new"]');
    await a.shown('.folder-editor #folder-name');
    await a.type('#folder-name', name);
  };
  const edit = async (a: Awaited<ReturnType<typeof start>>, id: string) => {
    await a.press(`li:has([data-user-folder="${id}"]) [data-action="folder-more"]`);
    await a.press('[data-menu-item="filter"]');
    await a.shown('.folder-editor');
  };

  it('12: a new folder is not pinned unless the box is ticked; with 3 pins it is created on place 4, with one save', async () => {
    const a = await start({ has: EIGHT.slice(0, 3) });
    await add(a, 'Yeni');
    expect([box(a)?.checked, text(a)]).toEqual([false, 'Pin above Primary3 of 8 used']);
    await a.press('[data-action="pin-box"]');
    expect(box(a)?.checked).toBe(true);
    await a.press('[data-action="folder-save"]');
    await a.until(() => a.server.state.pins.length === 4);
    await a.settle();
    expect(a.server.requests.map((r) => [r.what, (r.body as { pinned?: boolean }).pinned])).toEqual([['create', true]]);
    expect(a.server.folder(a.server.state.pins[3] ?? '')?.name).toBe('Yeni');
    await add(a, 'Öteki');
    await a.press('[data-action="folder-save"]');
    await a.until(() => a.server.requests.length === 2);
    expect(a.server.state.pins.length).toBe(4);
  }, TIMEOUT);

  it('12: with 8 the box asks; without an answer the folder is created unpinned, with one it takes the place', async () => {
    const a = await start({ has: EIGHT });
    await add(a, 'Bir');
    await a.press('[data-action="pin-box"]');
    await a.shown('.pin-swap');
    expect(a.choices()).toEqual(IDS);
    await a.key('Escape');
    await a.gone('.pin-swap');
    expect([box(a)?.checked, a.q('.folder-editor') !== null, document.activeElement === box(a)]).toEqual([false, true, true]);
    await a.press('[data-action="folder-save"]');
    await a.until(() => a.server.requests.length === 1);
    await a.settle();
    expect([a.server.state.pins, a.q('.pin-swap')]).toEqual([IDS, null]);
    await add(a, 'İki');
    await a.press('[data-action="pin-box"]');
    await a.press('[data-replace="P3"]');
    expect(box(a)?.checked).toBe(true);
    expect(a.server.requests.length).toBe(1); // nothing is written before Create
    await a.press('[data-action="folder-save"]');
    await a.until(() => a.server.requests.length === 3);
    await a.settle();
    const made = a.server.state.list.find((f) => f.name === 'İki')?.folder_id ?? '';
    expect(a.server.state.pins).toEqual(['P1', 'P2', made, ...IDS.slice(3)]);
  }, TIMEOUT);

  it('on an edit the box says how it is, and its change goes with Save, which asks before it is thrown away', async () => {
    const a = await start({ has: [pinned('A', 'Aile'), make('B', 'Banka')], language: 'tr' });
    await a.strips('A');
    await edit(a, 'A');
    expect([box(a)?.checked, text(a)]).toEqual([true, 'Birincil\'in üstüne sabitle8 yerin 1 tanesi dolu']);
    await a.press('[data-action="pin-box"]');
    await a.press('.folder-editor [data-action="folder-cancel"]');
    await a.shown('[data-action="folder-keep"]');
    await a.press('[data-action="folder-keep"]');
    expect(a.server.requests).toEqual([]);
    await a.press('[data-action="folder-save"]');
    await a.gone('.folder-editor');
    await a.strips();
    await a.notice('Aile artık sabit değil.');
    await edit(a, 'B');
    await a.press('[data-action="pin-box"]');
    await a.press('[data-action="pin-box"]');
    await a.press('.folder-editor [data-action="folder-cancel"]'); // as it was: no question
    await a.gone('.folder-editor');
    await edit(a, 'B');
    await a.press('[data-action="pin-box"]');
    await a.press('[data-action="folder-save"]');
    await a.strips('B');
    await a.until(() => a.server.requests.length === 2);
    expect(a.asked()).toEqual([['update A', { pinned: false }], ['update B', { pinned: true }]]);
  }, TIMEOUT);
});

describe('a deleted folder comes back to its place (P26.19)', () => {
  const FOUR = ['A', 'B', 'C', 'D'];
  const four = (over: Record<string, string> = {}) => FOUR.map((id) => pinned(id, over[id] ?? id));
  type App = Awaited<ReturnType<typeof start>>;
  const remove = async (a: App, id: string) => {
    await a.press(`li:has([data-user-folder="${id}"]) [data-action="folder-more"]`);
    await a.press('[data-menu-item="delete"]');
    await a.shown('[data-action="folder-delete"]');
    await a.press('[data-action="folder-delete"]');
    await a.gone(`[data-user-folder="${id}"]`);
  };
  const undo = (a: App) => a.press('[data-notice="folder"] [data-action="undo"]');
  const what = (a: App) => a.server.requests.map((r) => r.what.replace(/^undo .*/, 'undo'));

  it.each([['en', 'B is back.'], ['tr', 'B klasörü geri geldi.']])('1: the strip is as before here, on the server and after the list is read again; the key means the same; it is said (%s)', async (language, text) => {
    const a = await start({ language, has: four() });
    await a.strips(...FOUR);
    await remove(a, 'B');
    await a.strips('A', 'C', 'D');
    await a.until(() => what(a).length === 1);
    const orders = new Set<string>();
    const watch = new MutationObserver(() => orders.add(a.strip().join('')));
    watch.observe(a.el, { subtree: true, childList: true, attributes: true });
    await undo(a);
    await a.strips(...FOUR);
    await a.notice(text);
    expect(a.q('[data-notice="folder"] [data-action="undo"]')).toBeNull();
    await a.until(() => what(a).length === 3);
    await a.settle();
    expect(what(a)).toEqual(['delete B', 'undo', 'update B']);
    expect(a.server.state.pins).toEqual(FOUR);
    await a.online();
    await a.settle();
    watch.disconnect();
    expect([...orders].filter((x) => x.length === 4)).toEqual(['ABCD']); // no jump
    await a.strips(...FOUR);
    await a.key('3');
    await a.sees('B is not open', () => a.q('.workspace')?.dataset['selection'] === 'user-folder:B');
  }, TIMEOUT);

  it('2: without a connection it is the same; the requests go in their order', async () => {
    const a = await start({ has: four() });
    await a.strips(...FOUR);
    await a.online(false);
    await remove(a, 'B');
    await undo(a);
    await a.strips(...FOUR);
    await a.notice('B is back.');
    await a.online();
    await a.until(() => what(a).length === 3);
    await a.settle();
    expect([what(a), a.server.state.pins]).toEqual([['delete B', 'undo', 'update B'], FOUR]);
    await a.strips(...FOUR);
  }, TIMEOUT);

  it.each([
    ['en', 'Klasör 2 is back, but not pinned: 8 folders are pinned already.'], ['tr', 'Klasör 2 klasörü geri geldi ama sabitlenemedi: 8 yerin hepsi dolu.'],
  ])('5: all places are taken meanwhile, here or on another device: back without a pin, and no question (%s)', async (language, text) => {
    const a = await start({ language, has: [...EIGHT, make('N', 'Yeni')] });
    await a.strips(...IDS);
    await remove(a, 'P2');
    await a.until(() => what(a).length === 1);
    if (language === 'en') {
      await a.toggle('N');
      await a.strips('P1', ...IDS.slice(2), 'N');
      await a.until(() => what(a).length === 2);
    } else a.server.other({ kind: 'setting', folder: 'N', set: { pinned: true } }); // this device does not know it yet
    await a.settle();
    await undo(a);
    await a.shown('[data-user-folder="P2"]');
    await a.notice(text);
    await a.settle();
    expect([a.q('.pin-swap'), a.says('P2')[1], a.server.state.pins]).toEqual([null, 'false', ['P1', ...IDS.slice(2), 'N']]);
    expect(what(a).at(-1)).toBe('undo');
    // pinned after all: "not pinned" is not true any more
    await a.toggle('N');
    await a.until(() => a.server.state.pins.length === 7);
    await a.settle();
    await a.toggle('P2');
    await a.until(() => a.server.state.pins.includes('P2'));
    await a.settle();
    expect(a.q('[data-phase="back"]')).toBeNull();
  }, TIMEOUT);

  it('6, 7, 12: a folder without a pin; the notice has the name it has now, as plain text and whole', async () => {
    const name = `<b>x</b> ${'ş'.repeat(71)}`;
    const a = await start({ has: [make('F', 'Firma'), make('G', name)] });
    await remove(a, 'F');
    await undo(a);
    await a.notice('Firma is back.');
    expect([...a.el.querySelectorAll<HTMLElement>('[data-user-folder]')].map((x) => x.dataset['userFolder'])).toEqual(['F', 'G']);
    await remove(a, 'G');
    await undo(a);
    await a.notice(`${name} is back.`);
    expect(a.q('[data-notice] b')).toBeNull();
    await remove(a, 'F');
    await a.until(() => what(a).length === 5);
    a.server.other(make('H', 'Firma')); // known only to the server
    await undo(a);
    await a.notice('Firma (2) is back.');
  }, TIMEOUT);

  it('8: the server refuses the undo: that is said, not that it is back', async () => {
    const a = await start({ has: four() });
    await remove(a, 'B');
    await a.until(() => what(a).length === 1);
    a.server.failWith = [apiError(403, 'scope_required')];
    await undo(a);
    await a.notice('The folder B could not be brought back. The server did not accept it.');
    await a.settle();
    expect([a.q('[data-phase="back"]'), a.strip(), what(a)]).toEqual([null, ['A', 'C', 'D'], ['delete B', 'undo']]);
  }, TIMEOUT);
});

describe('the question names the folder (P26.19)', () => {
  const title = (a: Awaited<ReturnType<typeof start>>) => a.q('.pin-swap h2')?.textContent;
  const RTL = 'תיקייה (א) Bir 2';
  it.each([
    ['en', 'Kişisel', 'You can pin up to 8 folders. Which one should make room for Kişisel?'],
    ['tr', 'Kişisel', 'En çok 8 klasör sabitlenir. Kişisel hangisinin yerine geçsin?'],
    ['en', '<b>x</b>', 'You can pin up to 8 folders. Which one should make room for <b>x</b>?'],
    ['en', 'x'.repeat(80), `You can pin up to 8 folders. Which one should make room for ${'x'.repeat(80)}?`],
    ['en', RTL, `You can pin up to 8 folders. Which one should make room for ${RTL}?`],
  ])('9, 12: (%s) %s', async (language, name, text) => {
    const a = await start({ language, has: [...EIGHT, make('N', name)] });
    await a.toggle('N');
    await a.shown('.pin-swap');
    expect([title(a), a.q('.pin-swap h2 b'), a.q('.pin-swap h2 bdi')?.textContent]).toEqual([text, null, name]);
  }, TIMEOUT);

  it('10: the arrow keys, Home and End move between the folders, and the one with the focus gives its place', async () => {
    const a = await start({ has: [...EIGHT, make('N', 'Yeni')] });
    await a.toggle('N');
    await a.shown('.pin-swap');
    const at: (string | undefined)[] = [];
    for (const key of ['ArrowDown', 'End', 'ArrowDown', 'ArrowUp', 'Home']) {
      await a.key(key);
      at.push((document.activeElement as HTMLElement).dataset['replace']);
    }
    expect(at).toEqual(['P2', 'P8', 'P1', 'P8', 'P1']);
    await act(async () => (document.activeElement as HTMLElement).click());
    await a.strips('N', ...IDS.slice(1));
  }, TIMEOUT);

  it('11: the box in the editor: without a name the text has none, with one it has', async () => {
    const a = await start({ has: EIGHT });
    await a.press('[data-action="folder-new"]');
    await a.shown('.folder-editor #folder-name');
    await a.type('#folder-name', '  ');
    await a.press('[data-action="pin-box"]');
    expect(title(a)).toBe('You can pin up to 8 folders. Which one should it replace?');
    await a.key('Escape');
    await a.type('#folder-name', ' Kişisel ');
    await a.press('[data-action="pin-box"]');
    expect(title(a)).toBe('You can pin up to 8 folders. Which one should make room for Kişisel?');
  }, TIMEOUT);
});
