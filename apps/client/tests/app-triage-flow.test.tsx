// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.02b — the triage flow of the shipped app (docs/product/ux.md "Mail actions and undo", docs/development/live-mvp/
// p21-wiring.md). Expected:
//   * when the open message leaves the list (archive, delete, move, spam, snooze) the next older row of that list opens,
//     else the newer one, else none; the one-pane layout goes back to the list; the focus stays in the workspace;
//   * a message opened this way was not chosen by the user: under "Mark it as read" it is marked only after 3 s;
//   * "Report spam" moves to the mailbox's Spam folder and "Not spam" to its inbox; without a Spam folder, or for
//     messages of two mailboxes, there is no such button;
//   * P24.05 (docs/development/folders/p24-shared-boxes.md, cases 15-17): a message archived from Spam or from its own folder leaves that
//     list at once, stays away after the sync, and Undo puts it back at its place; the same without a connection.
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, type Mail, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();

const TIMEOUT = 30_000;
const WIDTH = window.innerWidth;
afterEach(() => {
  window.innerWidth = WIDTH;
});

const mail = (id: string, minute: number, over: Partial<Mail> = {}): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['f-inbox'],
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba', seen: true, ...over,
});
const JUNK = folder('f-junk', 'İstenmeyen', 'junk');
const FOLDERS = [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-trash', 'Çöp', 'trash'), folder('f-user', 'Projeler')];
const ABC = [mail('m-a', 30), mail('m-b', 20), mail('m-c', 10)];

const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const IN_READER = '.workspace-reader .mail-actions';
const IN_LIST = '.mail-list .mail-actions';
const ALL = '.tree-item[data-view="all"]';

/** The app on All Inbox. */
async function start(o: { mails?: Mail[]; junk?: boolean; two?: boolean; width?: number } = {}) {
  if (o.width !== undefined) window.innerWidth = o.width;
  const net: Net = { online: true, accounts: o.two ? [ACC, ACC2] : [ACC] };
  mailbox(net, ACC, { folders: o.junk === false ? FOLDERS : [...FOLDERS, JUNK], mails: o.mails ?? ABC });
  if (o.two) mailbox(net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox'), folder('g-junk', 'Spam', 'junk')], mails: [mail('n-a', 5, { folders: ['g-inbox'] })] });
  // the text of every message: only one that is on the screen is marked as read (P22.34)
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'text', content: 'Merhaba', simplified: false, remote_images: 0, inline: [] }) },
  );
  const app = await openApp(net);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const show = async (selector: string) => {
    if (o.width !== undefined) {
      await shown('[data-action="boxes"]');
      await app.press('[data-action="boxes"]');
    }
    await shown(selector);
    await app.press(selector);
    await app.settle();
  };
  await show(ALL);
  const open = async (id: string) => {
    await shown(row(id));
    await app.press(row(id));
    await reads(id);
  };
  const reading = () => app.el.querySelector('.reader-message')?.getAttribute('data-message-id') ?? null;
  const reads = async (id: string | null) => {
    await app.until(() => reading() === id);
    await app.settle();
    expect(reading()).toBe(id);
  };
  const asked = () => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/actions')
    .map((s) => Object.fromEntries(Object.entries(s.body as object).filter(([k]) => k !== 'account_id')));
  const requests = async (n: number) => {
    await app.until(() => asked().length >= n);
    await app.settle();
    expect(asked()).toHaveLength(n);
    return asked();
  };
  const notice = async (text: string) => {
    const now = () => app.el.querySelector('.mail-notice [role="status"]')?.textContent ?? null;
    await app.until(() => now() === text);
    expect(now()).toBe(text);
  };
  const wait = (ms: number) => act(() => new Promise((res) => setTimeout(res, ms)));
  /** Moves through the folder menu of a bar. */
  const moveTo = async (bar: string, folderId: string) => {
    await app.press(`${bar} [data-action="move"]`);
    await app.press(`[data-folder-target="${folderId}"]`);
  };
  return Object.assign(app, { has, shown, show, open, reads, asked, requests, notice, wait, moveTo });
}

describe('the next message after one leaves (P21.02b)', () => {
  it('archive opens the next older one, at the end the newer one, and an only one leaves an empty reader', async () => {
    const app = await start();
    await app.open('m-b');
    app.el.querySelector<HTMLElement>(`${IN_READER} [data-action="archive"]`)?.focus();
    await app.press(`${IN_READER} [data-action="archive"]`);
    await app.reads('m-c');
    expect(app.el.querySelector('.workspace')?.contains(document.activeElement)).toBe(true);
    await app.press(`${IN_READER} [data-action="archive"]`);
    await app.reads('m-a');
    await app.press(`${IN_READER} [data-action="archive"]`);
    await app.reads(null);
    expect((await app.requests(3)).map((r) => r.message_ids)).toEqual([['m-b'], ['m-c'], ['m-a']]);
    expect(app.el.querySelector('.workspace')?.contains(document.activeElement)).toBe(true);
  }, TIMEOUT);

  it('holds for delete, move and snooze', async () => {
    const app = await start({ mails: [mail('m-a', 40), mail('m-b', 30), mail('m-c', 20), mail('m-d', 10)] });
    const reminders: object[] = [];
    app.net.routes?.push(
      { method: 'GET', path: '/v1/reminders', answer: () => ({ reminders }) },
      { method: 'POST', path: '/v1/reminders', answer: (s) => {
        const created = { ...(s.body as object), reminder_id: 'r-1', state: 'pending', notified: false, revision: 1 };
        reminders.push(created);
        return created;
      } },
    );
    await app.open('m-a');
    await app.press(`${IN_READER} [data-action="trash"]`);
    await app.reads('m-b');
    await app.moveTo(IN_READER, 'f-user');
    await app.reads('m-c');
    await app.press('.workspace-reader [data-action="snooze"]');
    await app.shown('[data-reminder-picker="snooze"] [data-preset]');
    await app.press('[data-reminder-picker="snooze"] [data-preset]');
    await app.reads('m-d');
    await app.shown(row('m-c'), false);
    expect(app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/reminders')).toHaveLength(1);
  }, TIMEOUT);

  it('a selection with the open message skips its other rows; one without it leaves the reader alone', async () => {
    const app = await start();
    await app.open('m-a');
    await app.press('[data-select="m-a"]');
    await app.press('[data-select="m-b"]');
    await app.press(`${IN_LIST} [data-action="archive"]`);
    await app.reads('m-c');

    const other = await start();
    await other.open('m-a');
    await other.press('[data-select="m-b"]');
    await other.press(`${IN_LIST} [data-action="archive"]`);
    await other.requests(1);
    await other.reads('m-a');
  }, TIMEOUT);

  it.each([['Spam', 'f-junk', '[data-view="junk"]', true], ['Spam, offline', 'f-junk', '[data-view="junk"]', false], ['its folder', 'f-user', '[data-folder-id="f-user"]', true], ['its folder, offline', 'f-user', '[data-folder-id="f-user"]', false]] as const)(
    'archived from %s it leaves at once and for good, and Undo puts it back (P24.05)', async (_n, folderId, entry, online) => {
      const app = await start({ mails: ABC.map((m) => ({ ...m, folders: [folderId] })) });
      const rows = () => [...app.el.querySelectorAll('.inbox-row')].map((x) => x.getAttribute('data-message-id'));
      await app.show(entry);
      expect(rows()).toEqual(['m-a', 'm-b', 'm-c']);
      await app.open('m-b');
      app.net.online = online;
      await app.press(`${IN_READER} [data-action="archive"]`);
      expect(rows()).toEqual(['m-a', 'm-c']);
      await app.reads('m-c');
      if (online) await app.until(() => app.net.feeds?.get(ACC)?.messages.get('m-b')?.folder_ids[0] === 'f-archive');
      await app.settle();
      expect(rows()).toEqual(['m-a', 'm-c']);
      await app.press('.mail-notice [data-action="undo"]');
      await app.until(() => rows().length === 3);
      await app.settle();
      expect(rows()).toEqual(['m-a', 'm-b', 'm-c']);
    }, TIMEOUT);

  it('two archives in quick succession are two messages, never one twice', async () => {
    const app = await start();
    await app.open('m-a');
    // as a browser delivers it: the second click comes after the row left and before the next message is there
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    env.IS_REACT_ACT_ENVIRONMENT = false;
    const button = app.el.querySelector<HTMLElement>(`${IN_READER} [data-action="archive"]`);
    button?.click();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect([app.has(row('m-a')), app.has('.reader-message[data-message-id="m-a"]')]).toEqual([false, true]);
    button?.click();
    env.IS_REACT_ACT_ENVIRONMENT = true;
    await app.reads('m-b');
    // while the list is still being read again
    await app.press(`${IN_READER} [data-action="archive"]`);
    await app.reads('m-c');
    expect((await app.requests(2)).map((r) => r.message_ids)).toEqual([['m-a'], ['m-b']]);
  }, TIMEOUT);

  it('one pane: back to the list', async () => {
    const app = await start({ width: 390 });
    await app.open('m-b');
    await app.press(`${IN_READER} [data-action="archive"]`);
    await app.shown(row('m-a'));
    await app.settle();
    expect(app.el.querySelector('.workspace')?.getAttribute('data-stage')).toBe('list');
    expect(app.has(row('m-b'))).toBe(false);
    expect(app.el.querySelector('.workspace')?.contains(document.activeElement)).toBe(true);
  }, TIMEOUT);

  it('a message that opened by itself is marked read only after 3 s', async () => {
    const app = await start({ mails: [mail('m-a', 30), mail('m-b', 20, { seen: false })] });
    await app.open('m-a');
    await app.press(`${IN_READER} [data-action="archive"]`);
    await app.reads('m-b');
    await app.wait(1_500);
    expect(app.asked()).toHaveLength(1);
    await app.wait(2_500);
    expect((await app.requests(2))[1]).toEqual({ action: 'set_read', message_ids: ['m-b'], value: true });
  }, TIMEOUT);
});

describe('spam (P21.02b)', () => {
  it('"Report spam" moves to the Spam folder, "Not spam" back to the inbox', async () => {
    const app = await start();
    await app.open('m-b');
    await app.onOpen('spam');
    await app.notice('Moved to Spam: 1 message');
    await app.reads('m-c');
    await app.show('.tree-item[data-view="junk"]');
    await app.open('m-b');
    await app.press(`${IN_READER} [data-action="more"]`);
    await app.shown(`${IN_READER} [data-action="not-spam"]`);
    expect(app.has(`${IN_READER} [data-action="spam"]`)).toBe(false);
    await app.press(`${IN_READER} [data-action="more"]`);
    await app.onOpen('not-spam');
    await app.notice('Moved to Inbox: 1 message');
    expect(await app.requests(2)).toEqual([
      { action: 'move', message_ids: ['m-b'], target_folder_id: 'f-junk' },
      { action: 'move', message_ids: ['m-b'], target_folder_id: 'f-inbox' },
    ]);
  }, TIMEOUT);

  it('no button without a Spam folder; over two mailboxes it is there (P24.04)', async () => {
    const none = await start({ junk: false });
    await none.open('m-b');
    await none.shown(`${IN_READER} [data-action="archive"]`);
    await none.press(`${IN_READER} [data-action="more"]`);
    await none.shown(`${IN_READER} [data-action="close-reader"]`);
    expect(none.has('[data-action="spam"], [data-action="not-spam"]')).toBe(false);

    const two = await start({ two: true });
    await two.shown('[data-select="n-a"]');
    await two.press('[data-select="m-a"]');
    await two.press(`${IN_LIST} [data-action="more"]`);
    await two.shown(`${IN_LIST} [data-action="spam"]`);
    await two.press('[data-select="n-a"]');
    await two.shown(`${IN_LIST} [data-action="snooze"]`);
    expect(two.el.querySelector<HTMLButtonElement>(`${IN_LIST} [data-action="spam"]`)?.disabled).toBe(false);
  }, TIMEOUT);
});
