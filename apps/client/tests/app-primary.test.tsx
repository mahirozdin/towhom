// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P26.02 through the real <App/> (docs/development/folders/p26-primary-strip-drag.md, rows 1–4 and 13; owner decision KR46): the app
// opens in Primary on every server, and whatever takes a list away leads there: Back, a deleted folder, also behind the app lock.
// While mail is still being tested against the folders, Primary says how far that is.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBack } from '../src/design/back';
import type { FolderOp } from '../src/store/userFolders';
import { ACC, type Mail, type Net, type SignInOptions, cleanUpApps, mailbox, openApp, signedIn, unmount } from './app-support';
import { FakeFolderServer, filterOf, folderRoutes } from './folder-support';
import { folder } from './store-support';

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
