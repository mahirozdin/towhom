// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P26.02 through the real <App/> (docs/development/folders/p26-primary-strip-drag.md, rows 1–4 and 13; owner decision KR46): the app
// opens in Primary on every server, and whatever takes a list away leads there: Back, a deleted folder, also behind the app lock.
// While mail is still being tested against the folders, Primary says how far that is.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBack } from '../src/design/back';
import { LocalStore } from '../src/store/localStore';
import type { FolderOp } from '../src/store/userFolders';
import { ACC, type Mail, type Net, type SignInOptions, cleanUpApps, mailbox, openApp, signedIn, unmount } from './app-support';
import { FakeFolderServer, filterOf, folderRoutes } from './folder-support';
import { folder, message } from './store-support';
import { FakeBackend } from './sync-support';

cleanUpApps();
let endBack: () => void = () => undefined;
afterEach(() => {
  endBack();
  endBack = () => undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const TIMEOUT = 40_000;
const S = 'ayse@firma.example';
const mail = (id: string, minute: number, address = S): Mail =>
  ({ id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['in'], from: { name: '', address }, subject: `Konu ${id}` });
const create = (id: string, name: string, definition?: string): FolderOp => ({ kind: 'create', folder: id, name, ...(definition === undefined ? {} : { definition }) });

async function start(o: SignInOptions & { features?: string[]; has?: FolderOp[]; mails?: Mail[] } = {}) {
  vi.stubGlobal('innerWidth', 1440);
  const net: Net = { online: true, accounts: [ACC], features: ['user_folders', ...(o.features ?? [])] };
  const server = new FakeFolderServer();
  for (const op of o.has ?? []) server.other(op);
  folderRoutes(net, server);
  mailbox(net, ACC, { folders: [folder('in', 'INBOX', 'inbox'), folder('ju', 'Spam', 'junk'), folder('ar', 'Arşiv', 'archive')], mails: o.mails ?? [mail('m1', 1)] });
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
    rows: () => [...b.el.querySelectorAll<HTMLElement>('.mail-list .inbox-row')].map((x) => x.dataset['messageId']),
  };
  await app.shown('[data-view="all"]');
  return app;
}

/** The browser's Back. */
const back = () => act(async () => {
  history.back();
  await new Promise((res) => setTimeout(res, 50));
});
/** How many things Back would close. */
const steps = () => (history.state as { towhomLayers?: number } | null)?.towhomLayers ?? 0;

describe('the start view (P26.02)', () => {
  it.each([['without', []], ['with', ['classification']]])('1: Primary on a server %s a decision model; All Inbox is in the sidebar', async (_name, features) => {
    const a = await start({ features });
    expect(a.selection()).toBe('view:primary');
    expect(a.q('#workspace-list-title')?.textContent).toBe('Primary');
    expect(a.q('.tree-item[data-view="primary"]')?.getAttribute('aria-current')).toBe('page');
    expect(a.q('.tree-item[data-view="all"]')).not.toBeNull();
    expect(a.q('.tree-item[data-view="important"]') !== null).toBe(features.length > 0);
    await a.shown('.inbox-row[data-message-id="m1"]');
  }, TIMEOUT);

  it('2: Back in Spam leads to Primary, with the focus on its heading; Primary adds no step to go back to', async () => {
    endBack = startBack();
    const a = await start();
    expect(steps()).toBe(0);
    await a.press('.tree-item[data-view="junk"]');
    await a.at('view:junk');
    await a.settle();
    expect(steps()).toBe(1);
    await back();
    await a.at('view:primary');
    expect(document.activeElement?.id).toBe('workspace-list-title');
    expect(document.activeElement?.textContent).toBe('Primary');
    expect(steps()).toBe(0); // the next Back is the browser's
  }, TIMEOUT);

  it('3: the open folder is deleted on another device: Primary', async () => {
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.shown('[data-user-folder="F"]');
    await a.press('[data-user-folder="F"]');
    await a.at('user-folder:F');
    a.server.other({ kind: 'delete', folder: 'F' });
    await a.online();
    await a.at('view:primary');
  }, TIMEOUT);

  it('4: the app lock comes and goes over an open folder: the same folder; Primary when it is gone meanwhile', async () => {
    const real = Date.now.bind(Date);
    let ahead = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
    const a = await start({ has: [create('F', 'Firma', filterOf(S))] });
    await a.openSettings('devices');
    await a.shown('[data-security="app-lock"][data-lock="off"] button');
    await a.press('[data-security="app-lock"] .settings-row-control > button');
    const [code = '', again = ''] = [...a.el.querySelectorAll('[data-security="app-lock"] input[type="password"]')].map((x) => `#${CSS.escape(x.id)}`);
    await a.type(code, '2468');
    await a.type(again, '2468');
    await a.submit(code);
    await a.shown('[data-security="app-lock"][data-lock="on"]');
    await a.backToMail();
    await a.shown('[data-user-folder="F"]');
    await a.press('[data-user-folder="F"]');
    await a.at('user-folder:F');
    const lock = async () => {
      ahead += 3_600_000;
      await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
      await a.shown('[data-app-lock="locked"]');
      expect(a.q('.workspace')).toBeNull();
    };
    const unlock = async () => {
      await a.type('.app-lock input', '2468');
      await a.submit('.app-lock input');
      await a.shown('.workspace');
      await a.settle();
    };
    await lock();
    await unlock();
    await a.at('user-folder:F');
    await a.shown('.inbox-row[data-message-id="m1"]');
    await lock();
    a.server.other({ kind: 'delete', folder: 'F' });
    await a.online();
    await a.settle();
    await unlock();
    await a.at('view:primary');
  }, TIMEOUT);

  it('the server keeps no folders any more: what a pinned folder held is in Primary again, in the list and in its number', async () => {
    const a = await start({ has: [{ kind: 'create', folder: 'F', name: 'Firma', definition: filterOf(S), pinned: true }], mails: [mail('m1', 1), mail('m2', 2, 'can@baska.example')] });
    await a.shown('.folder-strip [data-strip="F"]');
    await a.until(() => a.rows().join() === 'm2');
    expect(a.rows()).toEqual(['m2']);
    await unmount();
    a.net.features = [];
    const b = await signedIn(a.store, [], a.net, a.c);
    const rows = () => [...b.el.querySelectorAll<HTMLElement>('.mail-list .inbox-row')].map((x) => x.dataset['messageId']);
    await b.until(() => rows().join() === 'm2,m1');
    expect(rows()).toEqual(['m2', 'm1']);
    const number = () => b.el.querySelector('.tree-item[data-view="primary"] .tree-count')?.textContent;
    await b.until(() => number() === '2');
    expect([number(), b.el.querySelector('.folder-strip'), b.el.querySelector('[data-user-folder]')]).toEqual(['2', null, null]);
  }, TIMEOUT);

  it('13: every account waits for a sign-in: the empty Primary says so', async () => {
    const a = await start({ mails: [] });
    a.net.feeds?.get(ACC)?.emit('account.updated', ACC, 2, [{ key: 'connection_state', type: 'code', value: 'auth_required' }]);
    await a.online();
    await a.shown('[data-problem="sign-in"]');
    expect(a.selection()).toBe('view:primary');
    expect(a.q('.mail-list .inbox-empty')?.textContent).toBe('No inbox messages on this deviceNew mail comes once the mailbox is signed in again.');
  }, TIMEOUT);

  it('"Go to Primary" is a command with the key 1', async () => {
    const a = await start();
    await a.press('.tree-item[data-view="junk"]');
    await a.at('view:junk');
    await act(async () => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', bubbles: true, cancelable: true })));
    await a.at('view:primary');
  }, TIMEOUT);
});

describe('Primary while mail is still being tested (P26.02)', () => {
  it('says how far the slowest folder is, not for the moment new mail takes, and its number is plain', async () => {
    let progress = [{ folderId: 'F', done: 6400, total: 20_000, complete: false }, { folderId: 'G', done: 9000, total: 20_000, complete: false }];
    /** What the app was told last. */
    let told: unknown = null;
    const a = await start({ has: [create('F', 'Firma', filterOf('x@y.example')), create('G', 'Banka', filterOf('z@y.example'))], store: (s) => {
      const call = s.call.bind(s) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(Object.create(s) as typeof s, { call: (...args: unknown[]) => (args[0] === 'folderScanProgress' ? Promise.resolve(told = progress) : call(...args)) });
    } });
    await a.shown('.mail-list .folder-scan');
    expect(a.q('.mail-list .folder-scan')?.textContent).toBe('Still scanning: 6,400 of 20,000 messages');
    expect(a.q('.tree-item[data-view="primary"]')?.textContent).not.toContain('at least');
    await a.press('.tree-item[data-view="all"]');
    expect(a.q('.mail-list .folder-scan')).toBeNull();
    await a.press('.tree-item[data-view="primary"]');
    await a.shown('.mail-list .folder-scan');
    progress = progress.map((p) => ({ ...p, done: p.total, complete: true }));
    await a.online();
    a.net.feeds?.get(ACC)?.setFlags('m1', { flagged: true });
    await a.online();
    await a.shown('.mail-list .folder-scan', false);
    // new mail: the folder's number is open for a moment, and the list does not jump for it
    progress = progress.map((p) => ({ ...p, done: p.total - 1, complete: false }));
    a.net.feeds?.get(ACC)?.setFlags('m1', { flagged: false });
    await a.online();
    await a.until(() => told === progress);
    expect(a.q('.mail-list .folder-scan')).toBeNull();
    await a.shown('.mail-list .folder-scan');
  }, TIMEOUT);
});

describe('new mail that a pinned folder can still take (P26.21)', () => {
  const NEW = 'kampanya@baska.example';
  const PIN: FolderOp = { kind: 'create', folder: 'A', name: 'Aile', definition: filterOf(S), pinned: true };
  const gate = () => {
    let open: () => void = () => undefined;
    return { opened: new Promise<void>((res) => { open = res; }), open: () => open() };
  };

  /** The app in Primary with three unread messages; headers of what comes in later wait for `headers`, by the message they are of. */
  async function primary(o: Parameters<typeof start>[0] = {}) {
    const a = await start({ has: [PIN], mails: [mail('m1', 1, NEW), mail('m2', 2, NEW), mail('m3', 3, NEW)], ...o });
    await a.until(() => a.rows().join() === 'm3,m2,m1');
    if (o.has?.length !== 0) await a.shown('.tree-item[data-user-folder="A"]');
    const number = () => a.q('.tree-item[data-view="primary"] .tree-count')?.textContent ?? '0';
    const pinned = () => a.q('.folder-strip [data-strip="primary"]')?.textContent ?? null;
    await a.until(() => number() === '3');
    await a.settle();
    const headers = gate();
    const box = a.net.feeds?.get(ACC);
    const asked: string[][] = [];
    const known = new Map<string, Mail>();
    a.net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, answer: async (s) => {
      const { message_ids: ids, parts } = s.body as { message_ids: string[]; parts: string };
      asked.push(ids);
      if (ids.some((id) => known.has(id))) await headers.opened;
      return { missing: [], envelopes: ids.map((id) => known.get(id) ?? mail(id, 1, NEW)).map((m) => ({
        message_id: m.id, subject: m.subject, sent_at: m.receivedAt, from: [m.from], sender: [], to: [], cc: [], bcc: [], reply_to: [], ...(parts === 'headers' ? {} : { snippet: '', attachments: [] }),
      })) };
    } });
    /** Every state of the page: the rows of the list, and the number of Primary. */
    const states: { rows: string; number: string; at: number }[] = [];
    const look = () => {
      const now = { rows: a.rows().join(), number: `${number()}|${pinned()}` };
      const last = states.at(-1);
      if (last?.rows !== now.rows || last.number !== now.number) states.push({ ...now, at: performance.now() });
    };
    look();
    const watch = new MutationObserver(look);
    watch.observe(a.el, { subtree: true, childList: true, characterData: true, attributes: true });
    return Object.assign(a, {
      number, headers, asked, states, stop: () => watch.disconnect(),
      lists: () => [...new Set(states.map((x) => x.rows))],
      numbers: () => [...new Set(states.map((x) => x.number.split('|')[0]))],
      async arrive(...mails: Mail[]) {
        for (const m of mails) {
          known.set(m.id, m);
          const meta = message(m.id, m.receivedAt, m.folders);
          box?.messages.set(m.id, meta);
          box?.emit('message.created', m.id, 1, FakeBackend.fullFields(meta));
        }
        await a.online();
      },
      wait: (ms: number) => act(() => new Promise((res) => setTimeout(res, ms))),
    });
  }

  it('1: it goes to its folder without having been in the list or in a number of Primary', async () => {
    const a = await primary();
    await a.arrive(mail('n1', 30));
    await a.wait(400);
    a.headers.open();
    await a.until(() => a.q('.tree-item[data-user-folder="A"] .tree-count')?.textContent === '1');
    await a.wait(1200);
    a.stop();
    expect(a.q('.tree-item[data-user-folder="A"] .tree-count')?.textContent).toBe('1');
    expect([a.lists(), a.numbers()]).toEqual([['m3,m2,m1'], ['3']]);
    expect(new Set(a.states.map((x) => x.number)).size).toBe(1); // the strip too
  }, TIMEOUT);

  it('2: no filter takes it: it is there once its headers are, and its number with it', async () => {
    const a = await primary();
    await a.arrive(mail('n1', 30, NEW));
    await a.wait(300);
    expect(a.rows()).toEqual(['m3', 'm2', 'm1']);
    a.headers.open();
    await a.until(() => a.rows().length === 4 && a.number() === '4');
    a.stop();
    expect([a.rows(), a.number()]).toEqual([['n1', 'm3', 'm2', 'm1'], '4']);
    expect(a.q('.inbox-row[data-message-id="n1"]')?.textContent).toContain('Konu n1');
    expect(a.numbers()).toEqual(['3', '4']);
  }, TIMEOUT);

  it('3: its headers never come: after a second it is there in any case, still loading, and counted', async () => {
    const a = await primary();
    const from = performance.now();
    await a.arrive(mail('n1', 30));
    await a.until(() => a.rows().length === 4 && a.number() === '4');
    a.stop();
    expect([a.rows(), a.number()]).toEqual([['n1', 'm3', 'm2', 'm1'], '4']);
    expect((a.states.find((x) => x.rows.startsWith('n1'))?.at ?? 0) - from).toBeGreaterThan(900);
    // later it still goes where it belongs
    a.headers.open();
    await a.until(() => a.rows().length === 3 && a.number() === '3');
    expect([a.rows(), a.number()]).toEqual([['m3', 'm2', 'm1'], '3']);
  }, TIMEOUT);

  it.each([
    ['no pinned folder', [{ ...PIN, pinned: false }] as FolderOp[]],
    ['its filter is paused', [PIN, { kind: 'operation', changes: [{ pause: { folder: 'A', at: '2026-12-20T00:00:00Z' } }] }] as FolderOp[]],
  ])('4: %s: the row is there at once', async (_, has) => {
    const a = await primary({ has });
    const from = performance.now();
    await a.arrive(mail('n1', 30));
    await a.until(() => a.rows().length === 4);
    a.stop();
    expect(a.rows()).toEqual(['n1', 'm3', 'm2', 'm1']);
    expect((a.states.find((x) => x.rows.startsWith('n1'))?.at ?? Infinity) - from).toBeLessThan(900);
  }, TIMEOUT);

  it('5: All Inbox has it at once', async () => {
    const a = await primary();
    await a.press('.tree-item[data-view="all"]');
    await a.at('view:all');
    await a.until(() => a.rows().length === 3);
    const from = performance.now();
    await a.arrive(mail('n1', 30));
    await a.until(() => a.rows().length === 4);
    a.stop();
    expect(a.rows()).toEqual(['n1', 'm3', 'm2', 'm1']);
    expect((a.states.find((x) => x.rows.startsWith('n1'))?.at ?? Infinity) - from).toBeLessThan(900);
  }, TIMEOUT);

  it('6: 30 at once, 10 of them for the folder: 20 rows come, and the number never goes down', async () => {
    const a = await primary();
    await a.arrive(...Array.from({ length: 30 }, (_, i) => mail(`n${i}`, 20 + i, i % 3 === 0 ? S : NEW)));
    await a.wait(200);
    a.headers.open();
    await a.until(() => a.number() === '23');
    await a.wait(1200);
    a.stop();
    expect(a.number()).toBe('23');
    const numbers = a.states.map((x) => Number(x.number.split('|')[0]));
    expect(numbers).toEqual([...numbers].sort((x, y) => x - y));
    expect(a.states.some((x) => x.rows.split(',').some((id) => id.startsWith('n') && Number(id.slice(1)) % 3 === 0))).toBe(false);
  }, TIMEOUT);

  it('P26.23: 300 at once, 100 of them for the folder: the number never has more than the rows that came, and never goes down', async () => {
    const a = await primary();
    await a.arrive(...Array.from({ length: 300 }, (_, i) => ({ ...mail(`n${i}`, 30, i % 3 === 0 ? S : NEW), receivedAt: new Date(Date.UTC(2026, 11, 20, 10, 0, i)).toISOString().replace('.000Z', 'Z') })));
    expect([a.lists(), a.numbers()]).toEqual([['m3,m2,m1'], ['3']]);
    a.headers.open();
    await a.until(() => a.number() === '99+');
    await a.wait(1200);
    a.stop();
    const numbers = a.states.map((x) => parseInt(x.number, 10));
    expect(numbers.at(-1)).toBe(99); // "99+"
    expect(numbers).toEqual([...numbers].sort((x, y) => x - y));
  }, TIMEOUT);

  it('P26 close review: a thousand newer messages outside Primary: a held row is not in the number', async () => {
    const junk = Array.from({ length: 1001 }, (_, i) => ({ ...mail(`j${i}`, 1, NEW), folders: ['ju'], receivedAt: new Date(Date.UTC(2026, 11, 21, 10, 0, i)).toISOString().replace('.000Z', 'Z') }));
    const a = await primary({ mails: [mail('m1', 1, NEW), mail('m2', 2, NEW), mail('m3', 3, NEW), ...junk] });
    await a.arrive(mail('n1', 30));
    await a.wait(400);
    a.headers.open();
    await a.until(() => a.q('.tree-item[data-user-folder="A"] .tree-count')?.textContent === '1');
    await a.wait(1200);
    a.stop();
    expect([a.lists(), a.numbers()]).toEqual([['m3,m2,m1'], ['3']]);
  }, TIMEOUT);

  it('P26.25: the count sees new mail before the list does: the number waits for the row', async () => {
    const a = await primary({ has: [{ ...PIN, pinned: false }] });
    const list = LocalStore.prototype.listInbox;
    vi.spyOn(LocalStore.prototype, 'listInbox').mockImplementation(async function (this: LocalStore, q) {
      await new Promise((res) => setTimeout(res, 150));
      return list.call(this, q);
    });
    await a.arrive(mail('n1', 30, NEW));
    await a.until(() => a.rows().length === 4 && a.number() === '4');
    a.stop();
    expect(a.states.filter((x) => x.rows.split(',').length !== Number(x.number.split('|')[0]))).toEqual([]);
    expect(a.numbers()).toEqual(['3', '4']);
  }, TIMEOUT);

  it('7: K at the first row and the open message do not see a held row; its headers are asked for first', async () => {
    const a = await primary();
    await a.press('.inbox-row[data-message-id="m3"]');
    await a.shown('.reader-message[data-message-id="m3"]');
    await a.arrive(mail('n1', 30));
    await a.until(() => a.asked.some((ids) => ids.includes('n1')));
    await act(async () => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', bubbles: true, cancelable: true })));
    expect([a.q('.reader-message[data-message-id="m3"]') !== null, a.rows()]).toEqual([true, ['m3', 'm2', 'm1']]);
    expect(a.asked.find((ids) => ids.includes('n1'))?.[0]).toBe('n1');
    a.headers.open();
    await a.wait(300);
    a.stop();
    expect(a.lists()).toEqual(['m3,m2,m1']);
  }, TIMEOUT);

  // P26 close review: the count is read at once after an action, the list may answer much later
  it.each([['archive', 'm3,m1'], ['read', 'm3,m2,m1']])('the number follows what the user did with the rows, not the next answer of the list: %s', async (action, rows) => {
    const a = await primary({ has: [] });
    await a.press('.inbox-select[data-select="m2"]');
    await a.shown('.mail-list .mail-actions [data-action="archive"]:not([aria-disabled])');
    const wait = gate();
    const list = LocalStore.prototype.listInbox;
    vi.spyOn(LocalStore.prototype, 'listInbox').mockImplementation(async function (this: LocalStore, q) {
      await wait.opened;
      return list.call(this, q);
    });
    await a.press(`.mail-list .mail-actions [data-action="${action}"]`);
    await a.until(() => a.number() === '2');
    expect([a.rows().join(), a.number()]).toEqual([rows, '2']);
    a.states.length = 0;
    await act(async () => wait.open());
    await a.wait(300);
    a.stop();
    expect([a.rows().join(), a.number(), a.states.filter((x) => !x.number.startsWith('2'))]).toEqual([rows, '2', []]);
  }, TIMEOUT);
});
