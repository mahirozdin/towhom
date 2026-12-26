// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.02a — the mail actions of the shipped app (docs/product/ux.md "Mail actions and undo", docs/development/live-mvp/
// p21-wiring.md). The real <App/> signed in against a fake mailbox that applies what it is asked (app-support.tsx).
// Expected:
//   * an action shows its result in the same interaction and leaves at once, not with the 30 s tick; offline it stays
//     on the device and leaves exactly once when the connection returns;
//   * several rows are one request per mailbox;
//   * Undo takes an unsent action back without a request, reverses a sent one with a new action, and never says
//     "Undone" for a message that is not back;
//   * "When I open a message": nothing is marked before the stored choice is known, and nothing when it cannot be read;
//     an opening marks at most once, and never after the user marked the message unread.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import { ApiError } from '../src/generated/api';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, type Mail, type MountedApp, type Net, type SignInOptions } from './app-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 30_000;
/** Longer than the 3 s delay of "Mark it as read after 3 seconds". */
const LONG = 4_000;

const mail = (id: string, minute: number, over: Partial<Mail> = {}): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['f-inbox'],
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba', seen: true, ...over,
});
const FOLDERS = [
  folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-trash', 'Çöp', 'trash'), folder('f-user', 'Projeler'),
];

const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const IN_READER = '.workspace-reader .mail-actions';
const IN_LIST = '.mail-list .mail-actions';

type Prepare = (store: MailRuntimeStore) => MailRuntimeStore;

/** The app on All Inbox with the mails a (newest), b, c, and one mail of a second mailbox when `two`. */
async function start(o: { mails?: Mail[]; two?: boolean } & SignInOptions = {}) {
  const net: Net = { online: true, accounts: o.two ? [ACC, ACC2] : [ACC] };
  const box = mailbox(net, ACC, { folders: FOLDERS, mails: o.mails ?? [mail('m-a', 30), mail('m-b', 20), mail('m-c', 10)] });
  if (o.two) mailbox(net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox')], mails: [mail('n-a', 5, { folders: ['g-inbox'] })] });
  const app = await openApp(net, o);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  await shown('.tree-item[data-view="all"]');
  await app.press('.tree-item[data-view="all"]');
  await shown(row(o.mails?.[0]?.id ?? 'm-a'));
  await app.settle();
  /** The mail actions that reached the server, without the account. */
  const asked = () => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/actions')
    .map((s) => Object.fromEntries(Object.entries(s.body as object).filter(([k]) => k !== 'account_id')));
  const requests = async (n: number) => {
    await app.until(() => asked().length >= n);
    await app.settle();
    expect(asked()).toHaveLength(n);
    return asked();
  };
  const notice = () => app.el.querySelector('.mail-notice [role="status"]')?.textContent ?? null;
  const says = async (text: string) => {
    await app.until(() => notice() === text);
    expect(notice()).toBe(text);
  };
  /** Without a network the browser says so (`navigator.onLine`); `net.online` alone is a server out of reach. */
  const go = (online: boolean) => act(async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
    net.online = online;
    if (online) app.c.online();
  });
  /** Moves through the folder menu of a bar. */
  const moveTo = async (bar: string, folderId: string) => {
    await app.press(`${bar} [data-action="move"]`);
    await app.press(`[data-folder-target="${folderId}"]`);
  };
  const wait = (ms: number) => act(() => new Promise((res) => setTimeout(res, ms)));
  return Object.assign(app, { box, has, shown, asked, requests, notice, says, go, moveTo, wait });
}

/** The store of the app with one method replaced. */
const withCall = (replace: (method: string, args: unknown[], real: () => Promise<unknown>) => Promise<unknown>): Prepare => (store) => {
  const call = store.call.bind(store) as (...a: unknown[]) => Promise<unknown>;
  return new Proxy(store, {
    get(target, key) {
      if (key === 'call') return (method: string, ...args: unknown[]) => replace(method, args, () => call(method, ...args));
      const v = Reflect.get(target, key) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
};
const preference = (answer: () => Promise<unknown>) => withCall((method, args, real) =>
  (method === 'getSetting' && args[0] === 'mail.markRead' ? answer() : real()));

const openMail = async (app: MountedApp & { shown(s: string): Promise<void> }, id: string) => {
  await app.press(row(id));
  await app.shown(`.reader-message[data-message-id="${id}"]`);
};

describe('mail actions in the shipped app (P21.02a)', () => {
  it('archive on the open message: the row is gone in the same interaction and the request leaves at once', async () => {
    const app = await start();
    await openMail(app, 'm-b');
    app.el.querySelector<HTMLElement>(`${IN_READER} [data-action="archive"]`)?.click();
    await act(async () => undefined);
    expect(app.has(row('m-b'))).toBe(false);
    expect(await app.requests(1)).toEqual([{ action: 'archive', message_ids: ['m-b'] }]);
    await app.says('Archived: 1 messages');
    expect(app.box.feed.messages.get('m-b')?.folder_ids).toEqual(['f-archive']);
  }, TIMEOUT);

  it('delete, move, star and unread each send their desired state', async () => {
    const app = await start({ mails: [mail('m-a', 40), mail('m-b', 30), mail('m-c', 20), mail('m-d', 10)] });
    await openMail(app, 'm-a');
    await app.press(`${IN_READER} [data-action="star"]`);
    await app.requests(1);
    await app.press(`${IN_READER} [data-action="unread"]`);
    await app.requests(2);
    await openMail(app, 'm-b');
    await app.moveTo(IN_READER, 'f-user');
    await app.requests(3);
    await openMail(app, 'm-c');
    await app.press(`${IN_READER} [data-action="trash"]`);
    expect(await app.requests(4)).toEqual([
      { action: 'set_flagged', message_ids: ['m-a'], value: true },
      { action: 'set_read', message_ids: ['m-a'], value: false },
      { action: 'move', message_ids: ['m-b'], target_folder_id: 'f-user' },
      { action: 'trash', message_ids: ['m-c'] },
    ]);
  }, TIMEOUT);

  it('several rows are one request per mailbox', async () => {
    const app = await start({ two: true });
    await app.shown(row('n-a'));
    await app.press('[data-select="m-a"]');
    await app.press('[data-select="m-b"]');
    const before = app.seen.length;
    await app.press(`${IN_LIST} [data-action="archive"]`);
    expect(await app.requests(1)).toEqual([{ action: 'archive', message_ids: ['m-a', 'm-b'] }]);
    await app.says('Archived: 2 messages');
    // the other mailbox is left alone (its address is asked for by itself, P21.12)
    expect(app.seen.slice(before).filter((s) => s.path.startsWith(`/v1/accounts/${ACC2}/`) && !s.path.endsWith('/sender-addresses'))).toEqual([]);

    await app.shown('[data-select="n-a"]');
    await app.press('[data-select="m-c"]');
    await app.press('[data-select="n-a"]');
    await app.onTicked('star');
    await app.requests(3);
    const starred = app.seen.filter((s) => s.path === '/v1/actions').slice(1).map((s) => s.body as Record<string, unknown>);
    expect(starred.map((b) => [b.account_id, b.message_ids]).sort()).toEqual([[ACC, ['m-c']], [ACC2, ['n-a']]]);
  }, TIMEOUT);

  it('offline: the row stays gone and one request leaves when the connection is back', async () => {
    const app = await start();
    await app.go(false);
    await openMail(app, 'm-b');
    await app.press(`${IN_READER} [data-action="archive"]`);
    await app.says('Archived: 1 messages');
    await app.wait(300);
    expect(app.has(row('m-b'))).toBe(false);
    expect(app.has(row('m-a'))).toBe(true);
    expect(app.asked()).toEqual([]);
    // the first try offline waits at most 1 s before the action is due again
    await app.wait(1_100);
    await app.go(true);
    expect(await app.requests(1)).toEqual([{ action: 'archive', message_ids: ['m-b'] }]);
    await app.wait(300);
    expect(app.asked()).toHaveLength(1);
    expect(app.has(row('m-b'))).toBe(false);
  }, TIMEOUT);

  it('Undo before sending: no request, the row is back', async () => {
    const app = await start();
    await app.go(false);
    await openMail(app, 'm-b');
    await app.press(`${IN_READER} [data-action="archive"]`);
    await app.shown('[data-action="undo"]');
    await app.press('[data-action="undo"]');
    await app.says('Undone');
    await app.shown(row('m-b'));
    await app.wait(1_100);
    await app.go(true);
    await app.settle();
    expect(app.asked()).toEqual([]);
  }, TIMEOUT);

  it('Undo after a request whose answer was lost sends the message back, and is not called "Undone" (P20.24)', async () => {
    const app = await start();
    await openMail(app, 'm-b');
    app.box.feed.actionFaults = { dropAfter: 1 };
    await app.press(`${IN_READER} [data-action="trash"]`);
    await app.until(() => app.box.feed.messages.get('m-b')?.folder_ids[0] === 'f-trash');
    app.box.feed.actionFaults = {};
    await app.shown('[data-action="undo"]');
    await app.press('[data-action="undo"]');
    await app.says('1 message is being moved back.');
    await app.until(() => app.box.feed.messages.get('m-b')?.folder_ids[0] === 'f-inbox');
    expect(app.box.feed.messages.get('m-b')?.folder_ids).toEqual(['f-inbox']);
    await app.shown(row('m-b'));
  }, TIMEOUT);

  it('Undo of an archive the server refused with 429 sends nothing more and is "Undone" (P20.25)', async () => {
    const app = await start();
    await openMail(app, 'm-b');
    const refuse = vi.spyOn(app.box.feed, 'createAction').mockRejectedValue(new ApiError({
      status: 429, code: 'rate_limited', message: 'Try again later', retryable: true, requestId: undefined, retryAfterSeconds: 1,
    }));
    await app.press(`${IN_READER} [data-action="archive"]`);
    await app.until(() => refuse.mock.calls.length > 0);
    await app.settle();
    await app.shown('[data-action="undo"]');
    await app.press('[data-action="undo"]');
    await app.says('Undone');
    await app.shown(row('m-b'));
    const tries = refuse.mock.calls.length;
    refuse.mockRestore();
    const sent = app.asked().length;
    await app.wait(1_300);
    await app.go(true);
    await app.settle();
    expect(tries).toBe(1);
    expect(app.asked()).toHaveLength(sent);
    expect(app.box.feed.messages.get('m-b')?.folder_ids).toEqual(['f-inbox']);
  }, TIMEOUT);

  it('Undo while the request is under way: a 429 that then answers it leaves the message in all its folders (P20.26)', async () => {
    const app = await start({ mails: [mail('m-a', 30), mail('m-b', 20, { folders: ['f-inbox', 'f-user'] })] });
    await openMail(app, 'm-b');
    let answer: (e: ApiError) => void = () => undefined;
    const held = vi.spyOn(app.box.feed, 'createAction').mockImplementation(() => new Promise((_ok, no) => { answer = no; }));
    await app.press(`${IN_READER} [data-action="archive"]`);
    await app.until(() => held.mock.calls.length > 0);
    await app.shown('[data-action="undo"]');
    await app.press('[data-action="undo"]');
    await app.says('1 message is being moved back.');
    held.mockRestore();
    const sent = app.asked().length;
    await act(async () => answer(new ApiError({
      status: 429, code: 'rate_limited', message: 'Try again later', retryable: true, requestId: undefined, retryAfterSeconds: 1,
    })));
    await app.wait(1_300);
    await app.go(true);
    await app.settle();
    expect(app.asked()).toHaveLength(sent);
    expect([...app.box.feed.messages.get('m-b')?.folder_ids ?? []].sort()).toEqual(['f-inbox', 'f-user']);
    await app.shown(row('m-b'));
    await app.press('.tree-item[data-folder-id="f-user"]');
    await app.shown(row('m-b'));
  }, TIMEOUT);

  it('Undo of a sent archive moves the message back to the inbox', async () => {
    const app = await start();
    await openMail(app, 'm-b');
    await app.press(`${IN_READER} [data-action="archive"]`);
    await app.requests(1);
    await app.shown('[data-action="undo"]');
    await app.press('[data-action="undo"]');
    expect((await app.requests(2))[1]).toEqual({ action: 'move', message_ids: ['m-b'], target_folder_id: 'f-inbox' });
    await app.says('1 message is being moved back.');
    await app.shown(row('m-b'));
    expect(app.box.feed.messages.get('m-b')?.folder_ids).toEqual(['f-inbox']);
  }, TIMEOUT);

  it('when the store cannot undo, the notice says where the message is, never "Undone"', async () => {
    const app = await start({ store: withCall((method, _args, real) => (method === 'undoAction' ? Promise.reject(new Error('disk full')) : real())) });
    await openMail(app, 'm-b');
    await app.press(`${IN_READER} [data-action="trash"]`);
    await app.shown('[data-action="undo"]');
    await app.press('[data-action="undo"]');
    await app.says('Could not be undone. 1 message is in Trash.');
    expect(app.has(row('m-b'))).toBe(false);
  }, TIMEOUT);

  it('Undo of a star also takes it off the open message', async () => {
    const app = await start();
    await openMail(app, 'm-b');
    await app.press(`${IN_READER} [data-action="star"]`);
    await app.shown(`${IN_READER} [data-action="unstar"]`);
    await app.shown('[data-action="undo"]');
    await app.press('[data-action="undo"]');
    await app.shown(`${IN_READER} [data-action="star"]`);
  }, TIMEOUT);
});

describe('opening a message and its read state (P21.02a)', () => {
  const UNREAD = [mail('m-a', 30, { seen: false }), mail('m-b', 20)];

  it('no stored choice: an unread message is marked read once, a read one not at all', async () => {
    const app = await start({ mails: UNREAD });
    await openMail(app, 'm-b');
    await app.wait(300);
    expect(app.asked()).toEqual([]);
    await openMail(app, 'm-a');
    expect(await app.requests(1)).toEqual([{ action: 'set_read', message_ids: ['m-a'], value: true }]);
    expect(app.has('.mail-notice')).toBe(false);
  }, TIMEOUT);

  it('"Leave it unread": opening changes nothing at the provider', async () => {
    const app = await start({ mails: UNREAD, store: preference(async () => 'manual') });
    await openMail(app, 'm-a');
    await app.wait(LONG);
    expect(app.asked()).toEqual([]);
    expect(app.has(`${row('m-a')}[data-unread="true"]`)).toBe(true);
  }, TIMEOUT);

  it('a choice that arrives after the message was opened still counts', async () => {
    let answer: (v: unknown) => void = () => undefined;
    const app = await start({ mails: UNREAD, store: preference(() => new Promise((res) => { answer = res; })) });
    await openMail(app, 'm-a');
    await app.wait(300);
    expect(app.asked()).toEqual([]);
    await act(async () => answer('manual'));
    await app.wait(LONG);
    expect(app.asked()).toEqual([]);
  }, TIMEOUT);

  it('a choice that cannot be read marks nothing', async () => {
    const app = await start({ mails: UNREAD, store: preference(() => Promise.reject(new Error('disk'))) });
    await openMail(app, 'm-a');
    await app.wait(LONG);
    expect(app.asked()).toEqual([]);
  }, TIMEOUT);

  it('"Mark as unread" on the open message stays, until it is opened again', async () => {
    const app = await start({ mails: UNREAD });
    await openMail(app, 'm-a');
    await app.requests(1);
    await app.press(`${IN_READER} [data-action="unread"]`);
    await app.wait(LONG);
    expect((await app.requests(2))[1]).toEqual({ action: 'set_read', message_ids: ['m-a'], value: false });
    expect(app.has(`${row('m-a')}[data-unread="true"]`)).toBe(true);
    // another message in between: opening it again is a new opening
    await openMail(app, 'm-b');
    await openMail(app, 'm-a');
    expect((await app.requests(3))[2]).toEqual({ action: 'set_read', message_ids: ['m-a'], value: true });
  }, TIMEOUT);
});
