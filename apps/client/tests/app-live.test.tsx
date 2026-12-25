// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.09a — the live channel of the shipped app (docs/architecture/sync.md "Live channel", docs/development/live-mvp/
// p21-wiring.md). Expected:
//   * a `changed` frame makes the app read that mailbox's change feed at once; the new row shows without a reload;
//   * without the socket mail still arrives by polling, and no error shows; the reconnect subscribes with the newest cursor;
//   * `reset_required` takes a snapshot and subscribes again with its cursor;
//   * two `changed` frames during one run give one follow-up run;
//   * the token travels only as a subprotocol; signing out closes the socket for good.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACC, ORG, SERVER, cleanUpApps, mailbox, openApp, unmount, type Mail, type Net } from './app-support';
import { FakeLive } from './live-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 30_000;
const mail = (id: string, receivedAt = '2026-12-20T09:00:00Z'): Mail => ({
  id, receivedAt, folders: ['f-inbox'], from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba',
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;

async function start(o: { live?: FakeLive } = {}) {
  const net: Net = { online: true };
  const box = mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox')], mails: [mail('m-1')] });
  const live = o.live ?? new FakeLive();
  live.head = () => box.feed.head;
  // what the app runs every 30 s; a test calls it instead of waiting
  const periodic = new Set<() => void>();
  const every = globalThis.setInterval;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
    if (ms === 30_000) periodic.add(fn);
    return every(fn, ms);
  }) as typeof setInterval);
  const app = await openApp(net, { webSocket: live.ctor });
  await app.until(() => app.el.querySelector('[data-view="all"]') !== null);
  await app.press('.tree-item[data-view="all"]');
  await app.until(() => app.el.querySelector(row('m-1')) !== null && live.sockets.some((s) => s.sent.length > 0));
  await app.settle();
  const shows = async (id: string) => {
    await app.until(() => app.el.querySelector(row(id)) !== null);
    expect(app.el.querySelector(row(id)), id).not.toBeNull();
  };
  const reads = () => app.seen.filter((s) => s.path.startsWith(`/v1/accounts/${ACC}/changes`)).length;
  const snapshots = () => app.seen.filter((s) => s.path.startsWith(`/v1/accounts/${ACC}/snapshot`)).length;
  const tick = () => act(async () => periodic.forEach((fn) => fn()));
  return Object.assign(app, { box, live, shows, reads, snapshots, tick });
}
const changed = { type: 'changed', account_id: ACC };

describe('live channel in the real app (P21.09a)', () => {
  it('a changed frame reads the feed at once and the new row shows', async () => {
    const app = await start();
    app.box.deliver(mail('m-2', '2026-12-21T09:00:00Z'));
    const before = app.reads();
    await act(async () => app.live.last.push(changed));
    await app.shows('m-2');
    expect(app.reads()).toBe(before + 1);
  }, TIMEOUT);

  it('goes to the backend with the organization in the URL and the token only as a subprotocol', async () => {
    const app = await start();
    expect(app.live.last.url).toBe(`${SERVER.replace('https:', 'wss:')}/v1/live?organization_id=${ORG}`);
    expect(app.live.last.protocols).toEqual(['towhom.v1', 'towhom.bearer.twa_access']);
    expect(app.live.sockets.filter((s) => s.state !== 'closed')).toHaveLength(1);
    expect(app.live.last.subscribed(ACC)).toEqual([`cur.${app.box.feed.head}.sig`]);
  }, TIMEOUT);

  it('without the socket polling delivers and no error shows; the reconnect subscribes with the newest cursor', async () => {
    const app = await start();
    app.live.accept = false;
    await act(async () => app.live.last.drop());
    app.box.deliver(mail('m-2', '2026-12-21T09:00:00Z'));
    await app.tick();
    await app.shows('m-2');
    expect(app.el.querySelector('.sync-health')?.getAttribute('data-level')).toBe('ok');
    expect(app.el.querySelector('[role="alert"]')).toBeNull();
    await app.until(() => app.live.sockets.length > 1 && app.live.last.state === 'connecting');
    await act(async () => app.live.last.open());
    await app.settle();
    expect(app.live.last.subscribed(ACC)).toEqual([`cur.${app.box.feed.head}.sig`]);
  }, TIMEOUT);

  it('what was committed while the channel was down arrives with the reconnect', async () => {
    const app = await start();
    await act(async () => app.live.last.drop());
    app.box.deliver(mail('m-2', '2026-12-21T09:00:00Z'));
    await act(async () => app.c.online());
    await app.shows('m-2');
    expect(app.live.last.state).toBe('open');
  }, TIMEOUT);

  it('reset_required takes a snapshot, then subscribes again with its cursor', async () => {
    const app = await start();
    app.box.deliver(mail('m-2', '2026-12-21T09:00:00Z'));
    const before = app.snapshots();
    await act(async () => app.live.last.push({ type: 'reset_required', account_id: ACC }));
    await app.shows('m-2');
    await app.until(() => app.live.last.subscribed(ACC).length === 2);
    expect(app.snapshots()).toBe(before + 1);
    expect(app.live.last.subscribed(ACC)[1]).toBe(`cur.${app.box.feed.head}.sig`);
  }, TIMEOUT);

  it('two changed frames during one run give one follow-up run', async () => {
    const app = await start();
    const before = app.reads();
    let release: () => void = () => undefined;
    const held = new Promise<void>((res) => { release = res; });
    let first = true;
    app.net.routes?.unshift({ method: 'GET', path: `/v1/accounts/${ACC}/changes`, async answer(s) {
      if (first) {
        first = false;
        await held;
      }
      return app.box.feed.getAccountChanges({ accountId: ACC, cursor: new URL(s.path, SERVER).searchParams.get('cursor') ?? '' });
    } });
    await act(async () => app.live.last.push(changed));
    await app.until(() => app.reads() === before + 1);
    app.box.deliver(mail('m-2', '2026-12-21T09:00:00Z'));
    await act(async () => {
      app.live.last.push(changed);
      app.live.last.push(changed);
      release();
    });
    await app.shows('m-2');
    await app.settle();
    expect(app.reads()).toBe(before + 2);
  }, TIMEOUT);

  it('signing out closes the socket and nothing connects again', async () => {
    const app = await start();
    await app.click('Sign out');
    await app.settle();
    expect(app.live.last.state).toBe('closed');
    const n = app.live.sockets.length;
    await act(async () => app.c.online());
    await act(() => new Promise((res) => setTimeout(res, 1500)));
    expect(app.live.sockets).toHaveLength(n);
  }, TIMEOUT);

  it('closing the app closes the socket', async () => {
    const app = await start();
    await unmount();
    await app.settle();
    expect(app.live.sockets.map((s) => s.state)).toEqual(app.live.sockets.map(() => 'closed'));
    expect(app.live.sockets.length).toBeGreaterThan(0);
  }, TIMEOUT);
});
