// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P25.07 through the real <App/> (docs/development/folders/p25-folders-and-filters.md "Folders in the sidebar"): the user makes, names,
// orders, deletes and opens folders in the sidebar, over a fake server that keeps them, with and without a connection.
// P26.12: from the press on "+" until the editor is there every letter goes into the name; its chunk comes late or not at all here.
// What the built app does at this moment is in e2e/new-folder-built.spec.ts.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as LazyPartModule from '../src/features/folders/lazyPart';
import type { LazyPart } from '../src/features/folders/lazyPart';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { FolderOp } from '../src/store/userFolders';
import { ACC, ORG, type Mail, type Net, type SignInOptions, cleanUpApps, connectivity, mailbox, openApp, signedIn, unmount } from './app-support';
import { FakeFolderServer, add, apiError, filterOf, folderRoutes, operation, place } from './folder-support';
import { folder } from './store-support';

/** The chunks of the editor and of the changes: each `load` waits for `chunks.before`. `renew`: neither was ever loaded. */
const chunks = vi.hoisted(() => ({ before: (): Promise<unknown> => Promise.resolve(), renew: [] as (() => void)[] }));
vi.mock('../src/features/folders/lazyPart', async (importOriginal) => {
  const real = await importOriginal<typeof LazyPartModule>();
  return {
    ...real,
    lazyPart: <P,>(bring: Parameters<typeof real.lazyPart<P>>[0]): LazyPart<P> => {
      const make = () => real.lazyPart<P>(() => chunks.before().then(bring));
      let part = make();
      chunks.renew.push(() => { part = make(); });
      return { load: () => part.load(), state: () => part.state(), subscribe: (changed) => part.subscribe(changed) };
    },
  };
});

cleanUpApps();
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const TIMEOUT = 40_000;
const S = 'ayse@firma.example';
const mail = (id: string, minute: number, address = S, over: Partial<Mail> = {}): Mail =>
  ({ id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['in'], from: { name: '', address }, subject: `Konu ${id}`, ...over });
const create = (id: string, name = id, definition?: string): FolderOp => ({ kind: 'create', folder: id, name, ...(definition === undefined ? {} : { definition }) });

async function start(o: SignInOptions & { has?: FolderOp[]; mails?: Mail[]; prepare?(net: Net): void } = {}) {
  const net: Net = { online: true, accounts: [ACC], features: ['user_folders'] };
  const server = new FakeFolderServer();
  for (const op of o.has ?? []) server.other(op);
  o.prepare?.(net);
  folderRoutes(net, server);
  const box = mailbox(net, ACC, {
    folders: [folder('in', 'INBOX', 'inbox'), folder('ar', 'Arşiv', 'archive'), folder('ju', 'Spam', 'junk'), folder('tr', 'Çöp', 'trash'), folder('p1', 'Projeler')],
    mails: o.mails ?? [],
  });
  const b = await openApp(net, o);
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => b.el.querySelector<T>(selector);
  const app = {
    ...b, box, server, q,
    call: (b.store as unknown as MailStoreCaller).call.bind(b.store) as MailStoreCaller['call'],
    async shown(selector: string) {
      await b.until(() => q(selector) !== null);
      if (!q(selector)) throw new Error(`no ${selector} in ${q('[data-section="folders"]')?.outerHTML ?? b.el.innerHTML.slice(0, 500)}`);
    },
    async gone(selector: string) {
      await b.until(() => q(selector) === null);
      expect(q(selector), selector).toBeNull();
    },
    names: () => [...b.el.querySelectorAll('[data-section="folders"] .tree-name')].map((x) => x.textContent),
    async named(...names: string[]) {
      await b.until(() => app.names().join() === names.join());
      expect(app.names()).toEqual(names);
    },
    rows: () => [...b.el.querySelectorAll<HTMLElement>('.mail-list .inbox-row')].map((x) => x.dataset['messageId']),
    async lists(...ids: string[]) {
      await b.until(() => app.rows().join() === ids.join());
      expect(app.rows()).toEqual(ids);
    },
    selection: () => q('.workspace')?.dataset['selection'],
    async online() { await act(async () => b.c.online()); },
    async menu(id: string, item: string) {
      await b.press(`li:has([data-user-folder="${id}"]) [data-action="folder-more"]`);
      await b.press(`[data-menu-item="${item}"]`);
    },
    /** "+": the editor of a new folder, which is a chunk of its own. */
    async add() {
      await b.press('[data-action="folder-new"]');
      await app.shown('.folder-editor #folder-name');
    },
    async remove(id: string) {
      await app.menu(id, 'delete');
      await app.shown('[data-action="folder-delete"]');
      await b.press('[data-action="folder-delete"]');
    },
    async open(id: string) {
      await app.shown(`[data-user-folder="${id}"]`);
      await b.press(`[data-user-folder="${id}"]`);
      expect(app.selection()).toBe(`user-folder:${id}`);
    },
    async notice(text: string) {
      await b.until(() => q('[data-notice="folder"]') !== null);
      expect(q('[data-notice="folder"] .mail-notice-text')?.textContent).toBe(text);
    },
    count: (id: string) => q(`[data-user-folder="${id}"] .tree-count`)?.textContent ?? null,
    said: (id: string) => [...b.el.querySelectorAll(`[data-user-folder="${id}"] .visually-hidden`)].map((x) => x.textContent).join(' '),
    /** What the server was asked to change. */
    asked: () => server.requests.map((r) => r.what),
  };
  await app.shown('[data-section="folders"]');
  return app;
}

describe('the sidebar', () => {
  it('without folders on the server there is no section and no request', async () => {
    const net: Net = { online: true, accounts: [ACC] };
    mailbox(net, ACC, { folders: [folder('in', 'INBOX', 'inbox')], mails: [mail('m1', 1)] });
    const b = await openApp(net);
    await b.until(() => b.el.querySelector('.inbox-row') !== null);
    await b.settle();
    expect(b.el.querySelector('[data-section="folders"]')).toBeNull();
    expect(b.seen.some((s) => s.path.includes('folders') || s.path.includes('folder-operations'))).toBe(false);
  }, TIMEOUT);

  it('1: "+", a name, Create: one request, the row is there and open, the focus is on the list heading', async () => {
    const a = await start({ mails: [mail('m1', 1)] });
    await a.add();
    expect(document.activeElement?.id).toBe('folder-name');
    await a.type('#folder-name', 'Faturalar');
    await a.press('[data-action="folder-look"]');
    await a.press('.folder-choice:has(input[value="calendar"]) input');
    await a.press('[data-choice="color"] input[value="4"]');
    const form = () => a.q<HTMLInputElement>('#folder-name')?.form;
    await act(async () => { form()?.requestSubmit(); form()?.requestSubmit(); });
    await a.named('Faturalar');
    const row = a.q('[data-kind="user-folder"]');
    expect([row?.getAttribute('aria-current'), row?.querySelector('.folder-ink')?.getAttribute('data-ink')]).toEqual(['page', '4']);
    expect([a.selection(), a.q('#workspace-list-title')?.textContent]).toEqual([`user-folder:${row?.dataset['userFolder']}`, 'Faturalar']);
    expect(document.activeElement?.id).toBe('workspace-list-title');
    expect(a.q('[role="dialog"]')).toBeNull();
    await a.until(() => a.server.requests.length > 0);
    await a.settle();
    expect(a.seen.filter((s) => s.method === 'POST' && s.path === '/v1/user-folders').map((s) => s.body))
      .toEqual([{ folder_id: expect.stringMatching(/^[0-9a-f-]{14}7/) as string, name: 'Faturalar', icon: 'calendar', color: 4 }]);
    await a.until(() => a.q('.inbox-empty h2') !== null); // the list was read
    expect(a.q('.inbox-empty h2')?.textContent).toBe('Faturalar is empty.');
  }, TIMEOUT);

  it('2: a name that cannot be one is refused in the form, and what was typed stays', async () => {
    const a = await start({ has: [create('F', 'Faturalar')] });
    await a.add();
    for (const [typed, why] of [
      ['', 'Enter a name for the folder.'], ['   ', 'Enter a name for the folder.'], [' faturalar', 'You already have a folder with this name.'],
      ['ğ'.repeat(81), 'A folder name can have up to 80 characters.'], ['a\u0007b', "This name can't be used."],
    ] as const) {
      await a.type('#folder-name', typed);
      await a.submit('#folder-name');
      await a.until(() => a.q('.field-error') !== null);
      const input = a.q<HTMLInputElement>('#folder-name');
      expect([a.q('.field-error')?.textContent, input?.value, input?.getAttribute('aria-invalid'), document.activeElement === input]).toEqual([why, typed, 'true', true]);
    }
    await a.type('#folder-name', 'ğ'.repeat(80));
    expect(a.q('.field-error')).toBeNull();
    await a.submit('#folder-name');
    await a.named('Faturalar', 'ğ'.repeat(80));
    expect(a.asked().filter((w) => w === 'create').length).toBeLessThanOrEqual(1);
    await a.menu('F', 'rename');
    await a.type('#folder-name', 'ğ'.repeat(80));
    await a.submit('#folder-name');
    await a.until(() => a.q('.field-error') !== null);
    expect(a.q('.field-error')?.textContent).toBe('You already have a folder with this name.');
  }, TIMEOUT);

  it('3: without a connection all of it shows at once and is sent later', async () => {
    const a = await start({ has: [create('A'), create('B')] });
    await a.named('A', 'B');
    a.net.online = false;
    await a.add();
    await a.type('#folder-name', 'Yeni');
    await a.submit('#folder-name');
    await a.named('A', 'B', 'Yeni');
    await a.menu('A', 'rename');
    expect(a.q<HTMLInputElement>('#folder-name')?.value).toBe('A');
    await a.type('#folder-name', 'Aile');
    await a.submit('#folder-name');
    await a.named('Aile', 'B', 'Yeni');
    await a.menu('A', 'look');
    await a.press('[data-choice="color"] input[value="2"]');
    await a.press('[data-action="folder-save"]');
    await a.until(() => a.q('[data-user-folder="A"] .folder-ink')?.getAttribute('data-ink') === '2');
    await a.remove('B');
    await a.named('Aile', 'Yeni');
    expect(a.asked()).toEqual([]);
    a.net.online = true;
    await a.online();
    await a.until(() => a.asked().length === 4);
    expect(a.asked()).toEqual(['create', 'update A', 'update A', 'delete B']);
    await a.settle();
    await a.named('Aile', 'Yeni');
    expect(a.server.folder('A')).toMatchObject({ name: 'Aile', color: 2 });
  }, TIMEOUT);

  it('3: what the server refuses comes back, and a notice says why', async () => {
    const a = await start({ has: [create('A'), create('B')] });
    await a.named('A', 'B');
    const refused = async (what: () => Promise<void>, other: () => void) => {
      a.net.online = false;
      await what();
      other();
      a.net.online = true;
      await a.online();
    };
    await refused(async () => {
      await a.add();
      await a.type('#folder-name', 'Yeni');
      await a.submit('#folder-name');
      await a.named('A', 'B', 'Yeni');
    }, () => a.server.other(create('X', 'yeni')));
    await a.notice('The folder Yeni was not created. You already have a folder with this name.');
    await a.named('A', 'B', 'yeni');
    await a.until(() => a.selection() === 'view:primary'); // it was open
    expect(a.selection()).toBe('view:primary');
    expect(a.q('[data-notice="folder"] [role="alert"]')).not.toBeNull();
    await a.press('[data-notice="folder"] [data-action="dismiss-notice"]');
    await refused(async () => {
      await a.menu('A', 'rename');
      await a.type('#folder-name', 'Aile');
      await a.submit('#folder-name');
      await a.named('Aile', 'B', 'yeni');
    }, () => a.server.other({ kind: 'setting', folder: 'B', set: { name: 'Aile' } }));
    await a.notice('The folder A was not renamed. You already have a folder with this name.');
    await a.named('A', 'Aile', 'yeni');
    await a.press('[data-notice="folder"] [data-action="dismiss-notice"]');
    await refused(async () => {
      await a.remove('A');
      await a.named('Aile', 'yeni');
    }, () => { a.server.failWith = [apiError(403, 'scope_required')]; });
    await a.until(() => a.q('[data-phase="failed"]') !== null);
    await a.notice('The folder A was not deleted. The server did not accept it.');
    await a.named('A', 'Aile', 'yeni');
  }, TIMEOUT);

  it('4: another device makes, renames and deletes folders, the open one too: the sidebar follows, the start view opens', async () => {
    const a = await start({ has: [create('A')], mails: [mail('m1', 1)] });
    a.server.other(create('B', 'Banka'));
    a.server.other({ kind: 'setting', folder: 'A', set: { name: 'Aile' } });
    await a.online();
    await a.named('Aile', 'Banka');
    await a.open('B');
    a.server.other({ kind: 'delete', folder: 'B' });
    await a.online();
    await a.named('Aile');
    expect([a.selection(), a.q('#workspace-list-title')?.textContent]).toEqual(['view:primary', 'Primary']);
    await a.lists('m1');
    expect(a.q('[role="alert"], [data-notice]')).toBeNull();
    // it comes back there: this screen stays where it is
    a.server.other(create('B', 'Banka'));
    await a.online();
    await a.named('Aile', 'Banka');
    expect(a.selection()).toBe('view:primary');
  }, TIMEOUT);

  it('8: delete asks with the number of messages; Undo brings folder, filter, place and messages back; no message request', async () => {
    const mails = Array.from({ length: 128 }, (_, i) => mail(`m${i}`, i % 60, i < 3 ? 'can@baska.example' : S, { seen: i % 2 === 0 }));
    const a = await start({ has: [create('F', 'Firma', filterOf(S)), create('B')], mails });
    await vi.waitFor(async () => {
      await a.settle();
      expect(await a.call('userFolderCounts')).toMatchObject({ F: 63 });
    }, 10_000);
    await a.call('enqueueFolderOp', operation(place('F', 'm0', 'm1', 'm2')));
    await a.online();
    await a.until(() => a.server.state.placements.size === 3);
    await a.open('F');
    a.server.requests.length = 0;
    const before = (await a.call('listUserFolders')).map(({ revision: _r, ...f }) => { void _r; return f; });
    await a.menu('F', 'delete');
    await a.shown('[role="alertdialog"]');
    expect(a.q('[role="alertdialog"] h2')?.textContent).toBe('Delete the folder Firma?');
    expect(a.q('[role="alertdialog"] .dialog-body')?.textContent).toBe('The folder and its filter are deleted. 128 messages are not deleted; they go back where they were.');
    expect(document.activeElement?.getAttribute('data-action')).toBe('folder-cancel');
    await a.press('[data-action="folder-cancel"]');
    expect(a.names()).toEqual(['Firma', 'B']);
    await a.remove('F');
    await a.named('B');
    await a.notice('Firma deleted');
    expect(a.selection()).toBe('view:primary');
    expect(document.activeElement).not.toBe(document.body);
    await a.until(() => a.asked().length === 1);
    await a.press('[data-notice="folder"] [data-action="undo"]');
    await a.named('Firma', 'B');
    expect(a.q('[data-notice="folder"]')).toBeNull();
    await a.until(() => a.asked().length === 2);
    await a.settle();
    expect(a.asked()).toEqual(['delete F', expect.stringMatching(/^undo /)]);
    expect((await a.call('listUserFolders')).map(({ revision: _r, ...f }) => { void _r; return f; })).toEqual(before);
    await vi.waitFor(async () => {
      await a.settle();
      expect(await a.call('countUserFolder', 'F')).toBe(128);
    }, 5000);
    expect(a.selection()).toBe('view:primary');
    expect(a.seen.some((s) => s.path === '/v1/actions')).toBe(false); // I-07
  }, TIMEOUT);

  it('8: Z brings the folder back too, not the mail action before it', async () => {
    const a = await start({ has: [create('F', 'Firma'), create('B')], mails: [mail('m1', 1), mail('m2', 2)] });
    await a.shown('.inbox-row');
    await a.press('[data-select="m1"]');
    await a.onTicked('archive');
    await a.until(() => a.seen.some((s) => s.path === '/v1/actions'));
    await a.remove('F');
    await a.named('B');
    await a.notice('Firma deleted');
    await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true, cancelable: true })); });
    await a.named('Firma', 'B');
    await a.settle();
    expect(a.box.feed.messages.get('m1')?.folder_ids).toEqual(['ar']);
  }, TIMEOUT);

  it('8: an Undo that comes too late says so', async () => {
    const a = await start({ has: [create('F', 'Firma'), create('B')] });
    await a.menu('F', 'delete');
    await a.shown('[data-action="folder-delete"]');
    expect(a.q('[role="alertdialog"] .dialog-body')?.textContent).toBe('The folder and its filter are deleted.');
    a.net.online = false;
    await a.press('[data-action="folder-delete"]');
    await a.notice('Firma deleted');
    a.server.other({ kind: 'delete', folder: 'F' });
    a.net.online = true;
    await a.online();
    await a.until(() => a.asked().length === 1);
    await a.settle();
    await a.press('[data-notice="folder"] [data-action="undo"]');
    await a.until(() => a.q('[data-phase="failed"]') !== null);
    await a.notice('The folder Firma could not be brought back. It was deleted on another device.');
    expect(a.names()).toEqual(['B']);
  }, TIMEOUT);

  it('13: a provider folder of the same name is another row, told apart by its section and by the text for screen readers', async () => {
    const a = await start({ has: [create('F', 'Projeler')] });
    await a.shown('[data-folder-id="p1"]');
    const text = (s: string) => a.q(`${s} .tree-badge`)?.textContent;
    expect([a.q('[data-user-folder="F"] .tree-name')?.textContent, a.q('[data-folder-id="p1"] .tree-name')?.textContent]).toEqual(['Projeler', 'Projeler']);
    expect([text('[data-user-folder="F"]'), text('[data-folder-id="p1"]')]).toEqual(['Folder', 'Provider folder']);
    await a.open('F');
    expect(a.q('[data-folder-id="p1"]')?.hasAttribute('aria-current')).toBe(false);
    expect(a.q('.pane-kind')?.textContent).toBe('Folder');
  }, TIMEOUT);

  it('Turkish: the texts of the section, the menu and the question', async () => {
    const a = await start({ has: [create('F', 'Firma'), create('B')], language: 'tr-TR' });
    await a.until(() => a.q('[data-section="folders"] h2')?.textContent === 'Klasörler');
    expect(a.q('[data-section="folders"] h2')?.textContent).toBe('Klasörler');
    await a.press('li:has([data-user-folder="F"]) [data-action="folder-more"]');
    expect([...a.el.querySelectorAll('.menu-item')].map((x) => x.textContent)).toEqual(['Filtre ekle', 'Yeniden adlandır', 'Simge ve renk', 'DeğişikliklerYapılanları görün ve geri alın', 'Geriye al', 'Klasörü silİletileriniz silinmez']);
    await a.press('[data-menu-item="delete"]');
    await a.shown('[role="alertdialog"]');
    expect(a.q('[role="alertdialog"] h2')?.textContent).toBe('Firma klasörü silinsin mi?');
  }, TIMEOUT);
});

describe('the second lines of the menu (P26.18)', () => {
  it.each([
    ['en-US', 'New messages stop coming, the ones here stay', 'Also takes in what came meanwhile', 'See what was changed and undo it'],
    ['tr-TR', 'Yeni iletiler gelmez, buradakiler kalır', 'Arada gelenler de alınır', 'Yapılanları görün ve geri alın'],
  ])('"Pause filter", "Resume" and "Changes" say what they do, %s', async (language, pause, resume, changes) => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], language });
    const line = (item: string) => a.q(`[data-menu-item="${item}"] small`)?.textContent;
    const more = 'li:has([data-user-folder="F"]) [data-action="folder-more"]';
    await a.shown(more);
    await a.settle(); // what the server offers is known a moment after the folders
    await a.press(more);
    expect([line('pause'), line('changes')]).toEqual([pause, changes]);
    await a.press('[data-menu-item="pause"]');
    await a.until(() => a.server.requests.length > 0);
    await a.settle();
    await a.press(more);
    expect([line('pause'), line('changes')]).toEqual([resume, changes]);
  }, TIMEOUT);
});

describe('the list and the numbers of a folder', () => {
  /** Every answer of the headers takes a second. */
  const slowly = (a: Awaited<ReturnType<typeof start>>) => a.net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, async answer(s) {
    await new Promise((r) => { setTimeout(r, 1000); });
    return a.box.envelopes(s);
  } });

  it('14: while headers arrive its number grows and says "at least", read in turns; at the end it is exact and says so no more', async () => {
    let reads = 0;
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], store: (s) => {
      const call = s.call.bind(s) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(Object.create(s) as typeof s, { call: (...args: unknown[]) => {
        if (args[0] === 'userFolderCounts') reads++;
        return call(...args);
      } });
    } });
    slowly(a);
    a.box.deliver(...Array.from({ length: 400 }, (_, i) => mail(`m${i}`, i % 60, i % 4 ? S : 'can@baska.example')));
    await a.online();
    await a.until(() => a.seen.some((s) => s.path.endsWith('/envelopes')));
    const [from, before] = [Date.now(), reads];
    const seen = new Set<string>();
    await vi.waitFor(async () => {
      await a.settle();
      const n = a.count('F');
      if (n !== null && a.said('F').includes('at least')) {
        seen.add(n);
        expect(a.q('[data-user-folder="F"]')?.title).toMatch(/^Firma\nat least \d+ unread$/);
      }
      expect(a.said('F')).toBe('Folder 300 unread');
    }, 25_000);
    expect(seen.size).toBeGreaterThan(1);
    expect(a.count('F')).toBe('99+');
    expect(a.q('[data-user-folder="F"]')?.title).toBe('Firma');
    expect(reads - before).toBeLessThanOrEqual(Math.ceil((Date.now() - from) / 2000) + 3);
  }, TIMEOUT);

  it('15: open with no match yet: never "empty" while the fill runs; then the empty text', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.open('F');
    slowly(a);
    a.box.deliver(...Array.from({ length: 100 }, (_, i) => mail(`m${i}`, i % 60, 'can@baska.example')));
    await a.online();
    const said: string[] = [];
    let running = true;
    await vi.waitFor(async () => {
      await a.settle();
      const now = running;
      running = !(await a.call('folderScanProgress')).every((p) => p.complete && p.total === 100);
      if (now && running) said.push(a.q('.inbox-empty h2')?.textContent ?? '');
      expect(running).toBe(false);
    }, 20_000);
    expect(said.some((x) => /^Still scanning: \d+ of 100 messages$/.test(x))).toBe(true);
    expect(said.filter((x) => x === 'No message matches this filter yet.' && said.indexOf(x) > said.findIndex((y) => y.startsWith('Still')))).toEqual([]);
    await a.until(() => a.q('.inbox-empty h2')?.textContent === 'No message matches this filter yet.');
    expect([a.q('.inbox-empty h2')?.textContent, a.q('[data-inbox]')?.dataset['inbox']]).toEqual(['No message matches this filter yet.', 'empty']);
  }, TIMEOUT);

  it('16: archive and a move to a provider folder keep the row, delete and Spam take it out', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: [mail('m1', 1), mail('m2', 2), mail('m3', 3), mail('m4', 4), mail('x', 5, 'can@baska.example')] });
    await a.open('F');
    await a.lists('m4', 'm3', 'm2', 'm1');
    const does = async (id: string, action: string) => {
      const n = a.seen.filter((s) => s.path === '/v1/actions').length;
      await a.press(`[data-select="${id}"]`);
      await a.onTicked(action);
      const at = () => a.rows();
      const at0 = at();
      await a.until(() => a.seen.filter((s) => s.path === '/v1/actions').length > n);
      await a.settle();
      return [at0, at()];
    };
    expect(await does('m1', 'archive')).toEqual([['m4', 'm3', 'm2', 'm1'], ['m4', 'm3', 'm2', 'm1']]);
    expect(await does('m2', 'trash')).toEqual([['m4', 'm3', 'm1'], ['m4', 'm3', 'm1']]);
    expect(await does('m3', 'spam')).toEqual([['m4', 'm1'], ['m4', 'm1']]);
    await a.press('[data-select="m4"]');
    if (!a.q('.mail-list .mail-actions [data-action="move"]')) await a.press('.mail-list .mail-actions [data-action="more"]');
    await a.press('.mail-list .mail-actions [data-action="move"]');
    await a.press('[data-folder-target="p1"]');
    await a.settle();
    expect(a.rows()).toEqual(['m4', 'm1']);
    expect(a.box.feed.messages.get('m4')?.folder_ids).toEqual(['p1']);
    await a.until(() => a.count('F') === '2');
    expect(a.count('F')).toBe('2');
  }, TIMEOUT);

  describe('17: snoozed mail', () => {
    /** 60 messages of one sender, newest first `m59`; `m58` and `m57` are one conversation. */
    const mails = () => Array.from({ length: 60 }, (_, i) => mail(`m${String(i).padStart(2, '0')}`, i, S, i === 57 || i === 58 ? { thread: 't-both' } : {}));
    function reminders(net: Net, start: Record<string, unknown>[] = []) {
      const all = [...start];
      (net.routes ??= []).push(
        { method: 'GET', path: '/v1/reminders', answer: () => ({ reminders: all.filter((r) => r['state'] === 'pending') }) },
        { method: 'POST', path: '/v1/reminders', answer: (s) => {
          const made = reminder({ ...(s.body as object), reminder_id: `r-${all.length + 1}` });
          all.push(made);
          return made;
        } },
        { method: 'POST', path: /^\/v1\/reminders\/[^/]+\/cancel$/, answer: (s) => {
          const r = all.find((x) => s.path.split('/')[3] === x['reminder_id']);
          return Object.assign(r ?? {}, { state: 'cancelled' });
        } },
      );
      return all;
    }
    const reminder = (over: Record<string, unknown>) => ({ reminder_id: 'r-1', kind: 'snooze', account_id: ACC, due_at: '2030-01-01T09:00:00Z', state: 'pending', notified: false, ...over });
    const has = (a: Awaited<ReturnType<typeof start>>, id: string) => a.rows().includes(id);

    it('leaves the list and the number, a page stays full; Undo brings it back without a reload', async () => {
      const lists: { rows: number; snoozed: unknown }[] = [];
      const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: mails(), prepare: (net) => void reminders(net), store: (s) => {
        const call = s.call.bind(s) as (...args: unknown[]) => Promise<unknown>;
        return Object.assign(Object.create(s) as typeof s, { call: async (...args: unknown[]) => {
          const r = await call(...args);
          const asked = args[1] as { before?: unknown; snoozed?: unknown };
          if (args[0] === 'listUserFolder' && asked.before === undefined) lists.push({ rows: (r as unknown[]).length, snoozed: asked.snoozed });
          return r;
        } });
      } });
      await a.until(() => a.count('F') === '60');
      await a.open('F');
      await a.until(() => has(a, 'm59'));
      await a.press('[data-select="m59"]');
      await a.onTicked('snooze');
      await a.press('[data-preset="tomorrow"]');
      await a.until(() => !has(a, 'm59') && a.count('F') === '59');
      expect([has(a, 'm59'), has(a, 'm58'), a.count('F')]).toEqual([false, true, '59']);
      await a.settle();
      expect(lists.at(-1)).toEqual({ rows: 50, snoozed: { messages: ['m59'], threads: [] } }); // the store filled the page up
      await a.press('[data-notice="snooze"] [data-action="undo"]');
      await a.until(() => has(a, 'm59') && a.count('F') === '60');
      expect([has(a, 'm59'), a.count('F')]).toEqual([true, '60']);
    }, TIMEOUT);

    it('of Primary too: a full page and the number without it, Undo brings it back (P26.01)', async () => {
      const lists: { rows: number; snoozed: unknown }[] = [];
      const a = await start({ mails: mails(), prepare: (net) => void reminders(net), store: (s) => {
        const call = s.call.bind(s) as (...args: unknown[]) => Promise<unknown>;
        return Object.assign(Object.create(s) as typeof s, { call: async (...args: unknown[]) => {
          const r = await call(...args);
          const asked = args[1] as { view?: string; before?: unknown; snoozed?: unknown };
          if (args[0] === 'listInbox' && asked.view === 'primary' && asked.before === undefined) lists.push({ rows: (r as unknown[]).length, snoozed: asked.snoozed });
          return r;
        } });
      } });
      const count = () => a.q('[data-view="primary"] .tree-count')?.textContent;
      await a.until(() => count() === '60');
      await a.press('[data-view="primary"]');
      await a.until(() => has(a, 'm59'));
      await a.press('[data-select="m59"]');
      await a.onTicked('snooze');
      await a.press('[data-preset="tomorrow"]');
      await a.until(() => !has(a, 'm59') && count() === '59');
      expect([has(a, 'm59'), has(a, 'm58'), count()]).toEqual([false, true, '59']);
      await a.settle();
      expect(lists.at(-1)).toEqual({ rows: 50, snoozed: { messages: ['m59'], threads: [] } });
      await a.press('[data-notice="snooze"] [data-action="undo"]');
      await a.until(() => has(a, 'm59') && count() === '60');
      expect([has(a, 'm59'), count()]).toEqual([true, '60']);
    }, TIMEOUT);

    it('a whole conversation, then the end of its time: gone from both, back in both', async () => {
      let all: Record<string, unknown>[] = [];
      const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: mails(), prepare: (net) => { all = reminders(net); } });
      await a.until(() => a.count('F') === '60');
      await a.open('F');
      await a.until(() => has(a, 'm58') && has(a, 'm57'));
      all.push(reminder({ thread_id: 't-both', due_at: new Date(Date.now() + 4000).toISOString() }));
      a.net.online = false; // the return of the connection asks for them
      await a.online();
      await a.settle();
      a.net.online = true;
      await a.online();
      await a.until(() => a.count('F') === '58');
      expect([has(a, 'm58'), has(a, 'm57'), has(a, 'm59'), a.count('F')]).toEqual([false, false, true, '58']);
      await vi.waitFor(async () => {
        await a.settle();
        expect([has(a, 'm58'), has(a, 'm57'), a.count('F')]).toEqual([true, true, '60']);
      }, 10_000);
    }, TIMEOUT);

    it('the app starts without a connection while it runs: hidden from the start', async () => {
      const a = await start({ has: [create('F', 'Firma', filterOf(S))], mails: mails(), prepare: (net) => void reminders(net, [reminder({ message_id: 'm59' })]) });
      await a.until(() => a.count('F') === '59');
      await a.settle();
      await unmount();
      // the sign-in still goes through, then nothing answers any more
      a.net.routes?.unshift({ method: 'GET', path: '/v1/me', answer: () => {
        a.net.online = false;
        return { user_id: 'u-1', locale: 'en', organization_id: ORG, organizations: [] };
      } });
      const b = await signedIn(a.store, a.seen, a.net, connectivity());
      await b.until(() => b.el.querySelector('[data-user-folder="F"] .tree-count') !== null);
      await b.settle();
      expect(b.el.querySelector('[data-user-folder="F"] .tree-count')?.textContent).toBe('59');
      await b.press('[data-user-folder="F"]');
      await b.until(() => b.el.querySelector('.inbox-row') !== null);
      expect([...b.el.querySelectorAll<HTMLElement>('.inbox-row')][0]?.dataset['messageId']).toBe('m58');
    }, TIMEOUT);
  });

  it('18: a folder of another device that is opened asks once to keep the storage; never on a public computer', async () => {
    const requestPersistentStorage = vi.fn(async () => ({ persisted: false }));
    const a = await start({ has: [create('F')], adapter: { requestPersistentStorage } });
    await a.settle();
    expect(requestPersistentStorage).not.toHaveBeenCalled();
    await a.open('F');
    await a.settle();
    expect(requestPersistentStorage).toHaveBeenCalledTimes(1);
    await a.press('[data-view="all"]');
    await a.open('F');
    await a.settle();
    expect(requestPersistentStorage).toHaveBeenCalledTimes(1);
    await unmount();
    const shared = await start({ has: [create('F')], adapter: { requestPersistentStorage }, publicComputer: true });
    await shared.open('F');
    await shared.settle();
    expect(requestPersistentStorage).toHaveBeenCalledTimes(1);
  }, TIMEOUT);

  it('a message that another device put here by hand shows; the account filter and the keys of a list work as elsewhere', async () => {
    const a = await start({ has: [create('F', 'Firma')], mails: [mail('m1', 1), mail('m2', 2)] });
    await a.open('F');
    await a.until(() => a.q('.inbox-empty') !== null);
    await a.call('enqueueFolderOp', operation(place('F', 'm1'), add('F', 'x@y.example')));
    await a.online();
    await a.lists('m1');
    await a.press('.inbox-row[data-message-id="m1"]');
    await a.shown('.reader-message[data-message-id="m1"]');
    expect(a.selection()).toBe('user-folder:F');
  }, TIMEOUT);

  describe('P26.05: a move the server refused later', () => {
    /** Moves offline what `messages` names, then another device does `other` first. */
    async function refused(messages: string[], other: (server: FakeFolderServer) => void, language?: string) {
      const a = await start({ has: [create('F', 'Firma'), create('B')], mails: [mail('m1', 1), mail('m2', 2)], ...(language === undefined ? {} : { language }) });
      await a.lists('m2', 'm1');
      a.net.online = false;
      await a.call('enqueueFolderOp', operation(place('F', ...messages), add('F', S)));
      other(a.server);
      a.net.online = true;
      await a.online();
      await a.until(() => a.q('[data-notice="folder"]') !== null);
      return a;
    }

    it('10d: names the folder that is gone and says that the message is back; it stays until it was seen', async () => {
      const a = await refused(['m1'], (server) => server.other({ kind: 'delete', folder: 'F' }));
      await a.notice('Firma was deleted on another device. The message is back where it was.');
      expect(a.q('[data-notice="folder"] [role="alert"]')).not.toBeNull();
      expect(a.q('[data-notice="folder"] .mail-notice-time')).toBeNull();
      await a.lists('m2', 'm1');
    }, TIMEOUT);

    it('the same for two messages, in Turkish', async () => {
      const a = await refused(['m1', 'm2'], (server) => server.other({ kind: 'delete', folder: 'F' }), 'tr-TR');
      await a.notice('Firma klasörü başka bir cihazda silinmiş. 2 ileti yerine döndü.');
    }, TIMEOUT);

    it('a full filter', async () => {
      const a = await refused(['m1'], (server) => server.other({
        kind: 'filter', folder: 'F', base: filterOf(), definition: filterOf(...Array.from({ length: 500 }, (_, i) => `s${i}@viele.example`)),
      }));
      await a.notice('This filter is full (500 senders). One domain can stand for all its addresses. The message is back where it was.');
    }, TIMEOUT);

    it('messages that are gone need no notice; a pin that came too late has one', async () => {
      const a = await start({ has: [create('F', 'Firma'), create('Q'), ...Array.from({ length: 7 }, (_, i): FolderOp => ({ kind: 'create', folder: `P${i}`, name: `P${i}`, pinned: true }))], mails: [mail('m1', 1), mail('m2', 2)] });
      await a.shown('[data-user-folder="F"]');
      a.server.gone.add('m1');
      await a.call('enqueueFolderOp', operation(place('F', 'm1')));
      await a.online();
      await a.until(() => a.server.requests.length === 1);
      await a.settle();
      expect(a.q('[data-notice="folder"]')).toBeNull();
      a.server.before = () => {
        a.server.before = null;
        a.server.other({ kind: 'setting', folder: 'Q', set: { pinned: true } });
      };
      await a.call('enqueueFolderOp', operation(place('F', 'm2'), add('F', S), { pin: { folder: 'F' } }));
      await a.online();
      await a.notice("Firma wasn't pinned: 8 folders are pinned already. Its mail also shows in Primary.");
      expect(a.q('[data-notice="folder"] [role="status"]')).not.toBeNull();
    }, TIMEOUT);
  });
});

describe('the editor and the changes before their chunk is there (P26.12)', () => {
  let arrive: () => void;
  let fail: () => void;
  /** The next chunk waits until `arrive` or `fail`. */
  const hold = () => {
    const wait = new Promise<void>((resolve, reject) => {
      arrive = resolve;
      fail = () => reject(new TypeError('Failed to fetch dynamically imported module'));
    });
    chunks.before = () => wait;
  };
  beforeEach(() => {
    for (const renew of chunks.renew) renew();
    hold();
  });
  afterEach(() => { chunks.before = () => Promise.resolve(); });

  const begin = async (o: Parameters<typeof start>[0] = {}) => {
    const a = await start({ mails: [mail('m1', 1), mail('m2', 2)], ...o });
    await a.lists('m2', 'm1');
    return Object.assign(a, {
      async key(key: string) {
        const code = /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : '';
        await act(async () => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true })); });
        await a.settle();
      },
      name: () => a.q<HTMLInputElement>('#folder-name'),
      dialogs: () => [...a.el.querySelectorAll('[role="dialog"] h2')].map((x) => x.textContent),
      later: (what: () => void) => act(async () => what()),
      acted: () => a.seen.filter((s) => s.path === '/v1/actions').length,
    });
  };

  it('3: a late chunk: the dialog stands at once with the focus in the name, which goes on in the editor with its caret', async () => {
    const a = await begin();
    await a.press('[data-action="folder-new"]');
    expect([a.dialogs(), document.activeElement === a.name(), a.q('.folder-editor')]).toEqual([['New folder'], true, null]);
    expect(a.q('.part-opening')?.textContent).toBe('Opening…');
    await a.type('#folder-name', 'Eski');
    a.name()?.setSelectionRange(1, 3);
    await a.later(arrive);
    await a.shown('.folder-editor');
    const field = a.name();
    expect([a.dialogs(), field?.value, field?.selectionStart, field?.selectionEnd, document.activeElement === field]).toEqual([['New folder'], 'Eski', 1, 3, true]);
    await a.type('#folder-name', 'Eskiler');
    expect(a.name()?.value).toBe('Eskiler');
    await a.submit('#folder-name');
    await a.named('Eskiler');
    expect(a.acted()).toBe(0);
  }, TIMEOUT);

  it('3: a letter an input method is still making is finished before the editor comes', async () => {
    const a = await begin();
    await a.press('[data-action="folder-new"]');
    const compose = (type: string) => act(async () => { a.name()?.dispatchEvent(new CompositionEvent(type, { bubbles: true })); });
    await compose('compositionstart');
    await a.type('#folder-name', 'か');
    const field = a.name();
    await a.later(arrive);
    await a.settle();
    expect([a.q('.folder-editor'), a.name() === field]).toEqual([null, true]);
    await a.type('#folder-name', '家');
    await compose('compositionend');
    await a.shown('.folder-editor');
    expect([a.name()?.value, document.activeElement === a.name()]).toEqual(['家', true]);
  }, TIMEOUT);

  it('4: a chunk that cannot be loaded says so and keeps the name; "Try again" goes on with it', async () => {
    const a = await begin();
    await a.press('[data-action="folder-new"]');
    await a.type('#folder-name', 'Eski');
    await a.later(fail);
    await a.shown('.part-opening [role="alert"]');
    expect(a.q('.part-opening [role="alert"]')?.textContent).toContain('This part could not be loaded. Check the connection and try again.');
    expect([a.dialogs(), a.name()?.value]).toEqual([['New folder'], 'Eski']);
    hold();
    await a.press('[data-action="part-again"]');
    expect([a.q('.part-opening')?.textContent, document.activeElement === a.name()]).toEqual(['Opening…', true]);
    await a.later(arrive);
    await a.shown('.folder-editor');
    expect([a.dialogs(), a.name()?.value]).toEqual([['New folder'], 'Eski']);
  }, TIMEOUT);

  it('4: a chunk that failed while nobody waited for it is fetched again by the press', async () => {
    const a = await begin();
    await a.later(fail);
    hold();
    await a.press('[data-action="folder-new"]');
    expect(a.q('.part-opening')?.textContent).toBe('Opening…');
    await a.later(arrive);
    await a.shown('.folder-editor');
  }, TIMEOUT);

  it('5: Escape before the chunk is there: closed, the focus on "+", nothing opens later, and keys are commands again', async () => {
    const a = await begin();
    await a.press('.inbox-row[data-message-id="m1"]');
    await act(async () => a.q('[data-action="folder-new"]')?.focus());
    await a.press('[data-action="folder-new"]');
    await a.type('#folder-name', 'Eski');
    await a.key('Escape');
    expect([a.dialogs(), document.activeElement?.getAttribute('data-action')]).toEqual([[], 'folder-new']);
    await a.later(arrive);
    await a.settle();
    expect([a.dialogs(), a.q('.folder-editor')]).toEqual([[], null]);
    await a.key('e');
    await a.until(() => a.acted() === 1);
    expect(a.acted()).toBe(1);
    await a.add();
    expect(a.name()?.value).toBe('');
  }, TIMEOUT);

  it.each([['filter', 'Edit folder', '.folder-editor'], ['changes', 'Changes in Firma', '.folder-changes']])('6: "%s" with a late chunk: its title, "Opening…", and no key does anything', async (item, title, part) => {
    const a = await begin({ has: [create('F', 'Firma', filterOf(S))] });
    await a.shown('[data-user-folder="F"]');
    await a.press('.inbox-row[data-message-id="m1"]');
    await a.menu('F', item);
    expect([a.dialogs(), a.q('.part-opening')?.textContent, a.q('[role="dialog"]')?.contains(document.activeElement)]).toEqual([[title], 'Opening…', true]);
    const [rows, at] = [a.rows(), a.selection()];
    for (const k of ['e', '#', '1', 'Enter']) await a.key(k);
    expect([a.acted(), a.rows(), a.selection(), a.dialogs()]).toEqual([0, rows, at, [title]]);
    await a.later(arrive);
    await a.shown(part);
    expect([a.dialogs(), a.q('[role="dialog"]')?.contains(document.activeElement)]).toEqual([[title], true]);
    await a.key('Escape');
    expect(a.dialogs()).toEqual([]);
  }, TIMEOUT);

  it('7: the editor in place with a late chunk: the line stands there, E archives nothing, the editor takes the focus', async () => {
    const a = await begin({ has: [create('F', 'Firma', filterOf(S))] });
    await a.open('F');
    await a.lists('m2', 'm1');
    await a.press('.inbox-row[data-message-id="m1"]');
    await a.press('[data-action="filter-line"]');
    expect([a.dialogs(), a.q('.filter-slot .part-opening')?.textContent, document.activeElement === a.q('.part-opening')]).toEqual([[], 'Opening…', true]);
    await a.key('e');
    await act(async () => (document.activeElement as HTMLElement).blur()); // wherever the focus is
    await a.key('e');
    await a.later(arrive);
    await a.shown('.filter-place');
    await a.settle();
    expect(a.q('.filter-place')?.contains(document.activeElement)).toBe(true);
    expect(a.acted()).toBe(0);
  }, TIMEOUT);

  it('7: in place Escape closes it, another list too; a late chunk opens nothing', async () => {
    const a = await begin({ has: [create('F', 'Firma', filterOf(S))] });
    await a.open('F');
    await a.press('[data-action="filter-line"]');
    await a.key('Escape');
    expect([a.q('.part-opening'), document.activeElement?.getAttribute('data-action')]).toEqual([null, 'filter-line']);
    await a.press('[data-action="filter-line"]');
    await a.press('[data-view="all"]');
    expect(a.q('.part-opening')).toBeNull();
    await a.later(arrive);
    await a.settle();
    expect([a.q('.filter-place'), a.q('.folder-editor'), a.selection()]).toEqual([null, null, 'view:all']);
  }, TIMEOUT);

  it('Turkish: what stands there until the chunk is there, and when it cannot be loaded', async () => {
    const a = await begin({ language: 'tr-TR' });
    await a.press('[data-action="folder-new"]');
    expect([a.dialogs(), a.q('.part-opening')?.textContent]).toEqual([['Yeni klasör'], 'Açılıyor…']);
    await a.later(fail);
    await a.shown('[data-action="part-again"]');
    expect(a.q('.part-opening')?.textContent).toBe('Bu bölüm yüklenemedi. Bağlantıyı kontrol edip yeniden deneyin.Yeniden dene');
  }, TIMEOUT);
});
