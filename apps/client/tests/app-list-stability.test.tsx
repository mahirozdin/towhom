// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.08b — the list stays in place (docs/product/ux.md "Mail actions and undo", docs/development/live-mvp/
// p21-wiring.md). Expected:
//   * a refresh never publishes fewer rows than were loaded, reads at most 500 at once, keeps the last loaded row when new
//     mail arrives, keeps the rows on an error, and answers with the newest read when another refresh overtakes it;
//   * the first visible row stays at its place when rows arrive or leave above it; at the very top new mail is visible;
//   * another selection starts at the top.
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { rowHeight } from '../src/design/appearance';
import { anchoredScrollTop } from '../src/features/mail/virtualList';
import { MessagePager, type MailStoreCaller } from '../src/store/mailbox';
import { ACC, cleanUpApps, mailbox, openApp, storeDevice, type Mail, type Net } from './app-support';
import { account, folder, message } from './store-support';

cleanUpApps();
const ROW_HEIGHT = rowHeight();

const TIMEOUT = 60_000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
const at = (i: number) => new Date(T0 + i * 60_000).toISOString().replace('.000Z', 'Z');
const id = (i: number) => `m-${String(i).padStart(4, '0')}`;
const row = (messageId: string) => ({ messageId });

/** A device whose store holds messages 0…n-1 (the higher, the newer). */
async function filled(n: number) {
  const device = await storeDevice();
  const store = device as MailStoreCaller;
  await device.open({ instanceId: 'https://mail.example.org', organizationId: 'o' }, { persistent: false });
  await store.call('upsertAccount', account(ACC));
  await store.call('upsertFolders', ACC, [folder('f-inbox', 'INBOX', 'inbox')]);
  const add = (from: number, count: number) => store.call('upsertMessages', ACC, Array.from({ length: count }, (_, i) => message(id(from + i), at(from + i), ['f-inbox'])));
  await add(0, n);
  const reads: number[] = [];
  let broken = false;
  const caller: MailStoreCaller = { call: ((method: never, ...args: never[]) => {
    if (method === 'listMessages') {
      reads.push((args[0] as unknown as { limit: number }).limit);
      if (broken) return Promise.reject(new Error('worker gone'));
    }
    return (store.call as (...a: never[]) => Promise<unknown>)(method, ...args);
  }) as MailStoreCaller['call'] };
  const pager = new MessagePager(caller, { accountId: ACC });
  const load = async (count: number) => {
    while (pager.current.items.length < count && pager.current.hasMore) await pager.loadMore();
    reads.length = 0;
  };
  return { store, add, pager, reads, load, fail: (v: boolean) => { broken = v; } };
}

describe('MessagePager.refresh (P21.08b)', () => {
  it('keeps the 300 loaded rows until it replaces them in one step, and none falls off the end', async () => {
    const d = await filled(400);
    await d.load(300);
    const counts: number[] = [];
    d.pager.subscribe(() => counts.push(d.pager.current.items.length));
    await d.add(400, 2);
    const s = await d.pager.refresh();
    expect(Math.min(...counts)).toBeGreaterThanOrEqual(300);
    const ids = s.items.map((m) => m.messageId);
    expect(ids[0]).toBe(id(401));
    expect(ids).toContain(id(100)); // the last row of before
    expect(new Set(ids).size).toBe(ids.length);
    expect(s).toMatchObject({ hasMore: true, loading: false, error: false });
    while (d.pager.current.hasMore) await d.pager.loadMore();
    expect(d.pager.current.items.map((m) => m.messageId)).toEqual(Array.from({ length: 402 }, (_, i) => id(401 - i)));
  }, TIMEOUT);

  it('asks for at most 500 rows at once', async () => {
    const d = await filled(700);
    await d.load(700);
    const s = await d.pager.refresh();
    expect(s.items).toHaveLength(700);
    expect(Math.max(...d.reads)).toBe(500);
  }, TIMEOUT);

  it('an error keeps the rows and says so; the next refresh recovers', async () => {
    const d = await filled(60);
    await d.load(50);
    d.fail(true);
    const s = await d.pager.refresh();
    expect(s.items).toHaveLength(50);
    expect(s).toMatchObject({ error: true, loading: false });
    d.fail(false);
    expect(await d.pager.refresh()).toMatchObject({ error: false, loading: false });
  }, TIMEOUT);

  it('a refresh that another one overtakes answers with what the newer one read', async () => {
    const d = await filled(60);
    await d.load(50);
    const first = d.pager.refresh();
    // the first read is already asked for; the message goes and the second read comes before it answers
    const gone = d.store.call('removeMessages', [id(59)]);
    const second = d.pager.refresh();
    await gone;
    for (const s of await Promise.all([first, second])) expect(s.items.map((m) => m.messageId)).not.toContain(id(59));
  }, TIMEOUT);
});

describe('where the list stands (P21.08b)', () => {
  const rows = ['a', 'b', 'c', 'd'].map(row);
  it('follows the first visible row, else its nearest neighbour', () => {
    expect(anchoredScrollTop(rows, [row('x'), row('y'), ...rows], 2 * 64 + 10, 64)).toBe(4 * 64 + 10);
    expect(anchoredScrollTop(rows, rows.slice(1), 2 * 64, 64)).toBe(64);
    // the first visible row itself left: the next one takes its place
    expect(anchoredScrollTop(rows, ['a', 'b', 'd'].map(row), 2 * 64 + 10, 64)).toBe(2 * 64 + 10);
    expect(anchoredScrollTop(rows, ['a', 'b'].map(row), 3 * 64, 64)).toBe(64);
  });
  it('stays at the very top, and starts there with another list', () => {
    expect(anchoredScrollTop(rows, [row('x'), ...rows], 0, 64)).toBe(0);
    expect(anchoredScrollTop(rows, [row('x')], 128, 64)).toBe(0);
    expect(anchoredScrollTop(rows, [], 128, 64)).toBe(0);
    expect(anchoredScrollTop([], rows, 128, 64)).toBe(0);
  });
});

describe('the list of the shipped app (P21.08b)', () => {
  const mail = (i: number): Mail => ({
    id: id(i), receivedAt: at(i), folders: ['f-inbox', 'f-user'], from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: `Konu ${i}`, snippet: '', seen: true,
  });
  async function start(n: number) {
    const net: Net = { online: true };
    const box = mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-user', 'Projeler')], mails: Array.from({ length: n }, (_, i) => mail(i)) });
    const app = await openApp(net);
    await app.until(() => app.el.querySelector('.tree-item[data-view="all"]') !== null);
    await app.press('.tree-item[data-view="all"]');
    await app.until(() => app.el.querySelector(`.inbox-row[data-message-id="${id(n - 1)}"]`) !== null);
    const list = () => app.el.querySelector<HTMLElement>('.inbox') as HTMLElement;
    const scroll = async (top: number) => {
      await act(async () => {
        list().scrollTop = top;
        list().dispatchEvent(new Event('scroll'));
      });
      await app.settle();
    };
    /** Offset of a row from the top edge of the list, or null when it is not rendered. */
    const place = (messageId: string) => {
      const el = app.el.querySelector(`.inbox-row[data-message-id="${messageId}"]`)?.closest<HTMLElement>('li');
      return el ? parseFloat(el.style.top) - list().scrollTop : null;
    };
    const deliver = async (...mails: Mail[]) => {
      box.deliver(...mails);
      await act(async () => app.c.online());
      await app.until(() => app.el.querySelector('.inbox')?.getAttribute('data-inbox') === 'ready');
      await app.settle();
    };
    return Object.assign(app, { list, scroll, place, deliver });
  }

  it('new mail moves neither the first visible row nor the open message; at the top it is visible', async () => {
    const app = await start(120);
    await app.scroll(30 * ROW_HEIGHT + 12);
    const first = id(119 - 30);
    expect(app.place(first)).toBe(-12);
    await app.press(`.inbox-row[data-message-id="${id(87)}"]`);
    await app.settle();
    await app.deliver(mail(120), mail(121));
    await app.until(() => app.list().scrollTop !== 30 * ROW_HEIGHT + 12);
    expect(app.place(first)).toBe(-12);
    expect(app.list().scrollTop).toBe(32 * ROW_HEIGHT + 12);
    expect(app.el.querySelector('.reader-message')?.getAttribute('data-message-id')).toBe(id(87));
    await app.scroll(0);
    await app.deliver(mail(122));
    await app.until(() => app.place(id(122)) !== null);
    expect(app.place(id(122))).toBe(0);
    expect(app.list().scrollTop).toBe(0);
  }, TIMEOUT);

  it('another selection starts at the top', async () => {
    const app = await start(60);
    await app.scroll(20 * ROW_HEIGHT);
    await app.press('[data-folder-id="f-user"]');
    await app.until(() => app.place(id(59)) !== null);
    expect(app.list().scrollTop).toBe(0);
    expect(app.place(id(59))).toBe(0);
  }, TIMEOUT);
});
