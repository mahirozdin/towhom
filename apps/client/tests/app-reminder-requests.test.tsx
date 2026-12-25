// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.18 — the open app asks only for what changed (docs/development/live-mvp/p21-wiring.md, docs/architecture/sync.md
// "Message envelopes", docs/architecture/client.md). Reminders, scheduled sends and working hours are asked for:
//   * once when the mail area opens, however many envelope batches the first fill brings;
//   * again after the user's own change (a snooze hides its row at once), for a mailbox added later, when the connection
//     is back, and when new mail arrives while a follow-up waits for a reply;
//   * otherwise at most once per five minutes, and only when something changed.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, type Mail, type MountedApp, type Net, type Seen } from './app-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const TIMEOUT = 40_000;
const PATHS = ['/v1/reminders', '/v1/sends/scheduled', '/v1/me/working-hours'];
const mail = (n: number): Mail => ({
  id: `m-${String(n).padStart(3, '0')}`, receivedAt: new Date(Date.UTC(2026, 11, 20, 9, n)).toISOString(), folders: ['f-inbox'],
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${n}`, snippet: 'Merhaba',
});
/** New mail counts as arrived only when it is younger than the first listing. */
const fresh = (n: number): Mail => ({ ...mail(n), receivedAt: new Date(Date.now() + 1000).toISOString() });
const row = (n: number) => `.inbox-row[data-message-id="${mail(n).id}"]`;
const asked = (seen: Seen[]) => PATHS.map((p) => seen.filter((s) => s.method === 'GET' && s.path === p).length);
const reminder = (over: Record<string, unknown>) => ({
  reminder_id: 'r-1', kind: 'followup', account_id: ACC, message_id: mail(1).id, due_at: '2030-01-01T09:00:00Z', state: 'pending', reply: 'none', notified: false, ...over,
});

async function start(count: number, prepare?: (net: Net, box: ReturnType<typeof mailbox>) => void) {
  const net: Net = { online: true };
  const box = mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox')], mails: Array.from({ length: count }, (_, i) => mail(i + 1)) });
  prepare?.(net, box);
  // what the app runs every 30 s; a test calls it instead of waiting
  const periodic = new Set<() => void>();
  const every = globalThis.setInterval;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
    if (ms === 30_000) periodic.add(fn);
    return every(fn, ms);
  }) as typeof setInterval);
  const app = await openApp(net);
  await app.until(() => app.el.querySelector('[data-view="all"]') !== null);
  await app.press('.tree-item[data-view="all"]');
  await app.until(() => app.el.querySelector(row(1)) !== null && asked(app.seen).every((n) => n > 0));
  const tick = () => act(async () => periodic.forEach((fn) => fn()));
  return Object.assign(app, { net, box, tick });
}
const quiet = async (app: MountedApp) => {
  await app.settle();
  await act(() => new Promise((res) => setTimeout(res, 400)));
};

describe('requests of the open app (P21.18)', () => {
  it('ten batches of the first fill ask for reminders, scheduled sends and working hours once', async () => {
    let batches = 0;
    const app = await start(95, (net, box) => {
      // Each answer takes longer than the window in which refreshes are merged, as a real provider's does.
      net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, answer: async (s) => {
        await new Promise((res) => setTimeout(res, 300));
        batches++;
        return box.envelopes(s);
      } });
    });
    for (let i = 0; i < 5 && batches < 12; i++) await app.until(() => batches >= 12);
    await quiet(app);
    expect(batches).toBeGreaterThanOrEqual(10);
    expect(asked(app.seen)).toEqual([1, 1, 1]);
  }, TIMEOUT);

  it('a snooze made in the app hides its row at once', async () => {
    const reminders: unknown[] = [];
    const app = await start(3, (net) => net.routes?.push(
      { method: 'GET', path: '/v1/reminders', answer: () => ({ reminders }) },
      { method: 'POST', path: '/v1/reminders', answer: (s) => {
        const made = reminder({ kind: 'snooze', reply: undefined, message_id: (s.body as { message_id: string }).message_id });
        reminders.push(made);
        return made;
      } },
    ));
    await quiet(app);
    await app.press(row(2));
    await app.until(() => app.el.querySelector('[data-action="snooze"]') !== null);
    await app.press('[data-action="snooze"]');
    await app.press('[data-preset="tomorrow"]');
    await app.until(() => app.el.querySelector(row(2)) === null);
    expect(app.el.querySelector(row(2))).toBeNull();
    expect(app.el.querySelector(row(1))).not.toBeNull();
    expect(asked(app.seen)).toEqual([2, 2, 2]);
  }, TIMEOUT);

  it('a mailbox added later loads them again', async () => {
    const app = await start(2);
    await quiet(app);
    expect(asked(app.seen)).toEqual([1, 1, 1]);
    app.net.accounts = [ACC, ACC2];
    await app.tick();
    await app.until(() => app.tree().includes(ACC2) && asked(app.seen)[0] === 2);
    await quiet(app);
    expect(asked(app.seen)).toEqual([2, 2, 2]);
  }, TIMEOUT);

  it('the return of the connection loads them again', async () => {
    const app = await start(2);
    await quiet(app);
    app.net.online = false;
    await app.tick();
    await quiet(app);
    expect(asked(app.seen)).toEqual([1, 1, 1]);
    app.net.online = true;
    await act(async () => app.c.online());
    await app.until(() => asked(app.seen)[0] === 2);
    await quiet(app);
    expect(asked(app.seen)).toEqual([2, 2, 2]);
  }, TIMEOUT);

  it.each([['asks again while a follow-up waits for a reply', 'pending', 2], ['asks for nothing when none waits', 'done', 1]])('new mail %s', async (_, state, times) => {
    const app = await start(2, (net) => net.routes?.push({ method: 'GET', path: '/v1/reminders', answer: () => ({ reminders: [reminder({ state })] }) }));
    await quiet(app);
    app.box.deliver(fresh(3));
    await app.tick();
    await app.until(() => app.el.querySelector(row(3)) !== null);
    await quiet(app);
    expect(app.el.querySelector(row(3))).not.toBeNull();
    expect(asked(app.seen)).toEqual([times, times, times]);
  }, TIMEOUT);

  it('any other change loads them again only after five minutes', async () => {
    const app = await start(2);
    await quiet(app);
    const arrive = async (n: number) => {
      app.box.deliver(fresh(n));
      await app.tick();
      await app.until(() => app.el.querySelector(row(n)) !== null);
      await quiet(app);
    };
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 4 * 60_000 });
    await arrive(3);
    expect(asked(app.seen)).toEqual([1, 1, 1]);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await arrive(4);
    expect(asked(app.seen)).toEqual([2, 2, 2]);
  }, TIMEOUT);
});
