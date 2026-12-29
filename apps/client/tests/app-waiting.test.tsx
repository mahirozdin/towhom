// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.34 — what waits, what was sent and what failed (docs/development/live-mvp/p22-walk-2.md, docs/product/ux.md): the
// real <App/> on a connection that goes and comes back. Expected values from the points of the walk.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACC, cleanUpApps, connectivity, mailbox, openApp, signedIn, unmount, type Mail, type MountedApp, type Net, type Seen } from './app-support';
import { folder } from './store-support';

cleanUpApps();

const TIMEOUT = 60_000;
const mail = (id: string, minute: number, seen = true): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['f-inbox'], seen,
  from: { name: 'Işıl Şahin', address: 'isil@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba',
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const RETRY = '[data-action="body-retry"]';
const NOTICE = '.mail-notice .mail-notice-text';
const TEXT = { kind: 'text', content: 'Merhaba', simplified: false, remote_images: 0, inline: [] };

let onLine: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

function hands<T extends Pick<MountedApp, 'el' | 'until' | 'press' | 'settle' | 'seen' | 'net' | 'c'>>(app: T) {
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    for (let i = 0; i < 4 && has(selector) !== there; i++) await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const text = (selector: string) => app.el.querySelector(selector)?.textContent ?? '';
  const says = async (selector: string, what: string) => {
    for (let i = 0; i < 4 && text(selector) !== what; i++) await app.until(() => text(selector) === what);
    expect(text(selector)).toBe(what);
  };
  const tap = async (selector: string) => {
    await shown(selector);
    await app.press(selector);
  };
  /** The connection as the browser, the requests and the runtimes see it. */
  const connection = async (there: boolean) => {
    onLine.mockReturnValue(there);
    app.net.online = there;
    await act(async () => {
      globalThis.dispatchEvent(new Event(there ? 'online' : 'offline'));
      if (there) app.c.online();
    });
    await app.settle();
  };
  const actions = () => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/actions').map((s) => (s.body as { action: string }).action);
  const wait = (ms: number) => act(() => new Promise((res) => setTimeout(res, ms)));
  return Object.assign(app, { has, shown, text, says, tap, connection, actions, wait });
}

const refused = (status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { code: status === 429 ? 'rate_limited' : 'provider_unavailable', message: 'x', retryable: true, request_id: 'r' } }), { status, headers });

async function start(o: { mails?: Mail[]; routes?: Net['routes']; language?: string } = {}) {
  const net: Net = { online: true, routes: [...(o.routes ?? [])] };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive')], mails: o.mails ?? [mail('m-a', 30), mail('m-b', 20)] });
  let made: Record<string, unknown>[] = [];
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?/, answer: () => TEXT },
    { method: 'GET', path: '/v1/reminders', answer: () => ({ reminders: made }) },
    { method: 'POST', path: '/v1/reminders', answer: (s: Seen) => {
      const r = { ...(s.body as Record<string, unknown>), reminder_id: `r-${made.length + 1}`, state: 'pending', notified: false };
      made = [...made, r];
      return r;
    } },
    { method: 'POST', path: /^\/v1\/reminders\/[^/]+\/cancel$/, answer: (s: Seen) => {
      const gone = made.find((r) => r['reminder_id'] === s.path.split('/')[3]);
      made = made.filter((r) => r !== gone);
      return { ...gone, state: 'cancelled' };
    } },
  );
  const app = hands(await openApp(net, o.language === undefined ? {} : { language: o.language }));
  await app.tap('.tree-item[data-view="all"]');
  await app.shown('.inbox-row');
  await app.settle();
  return app;
}

const snooze = async (app: Awaited<ReturnType<typeof start>>) => {
  await app.onOpen('snooze');
  await app.press('[data-reminder-picker="snooze"] [data-preset="tomorrow"]');
  await app.settle();
};

describe('changes that wait (P22.34)', () => {
  it('an archive made offline goes as soon as the connection is back', async () => {
    const app = await start();
    await app.connection(false);
    await app.tap('[data-select="m-a"]');
    await app.onTicked('archive');
    // tries while there is no connection make the pause long
    for (let i = 0; i < 6; i++) { await act(async () => app.c.online()); await app.settle(); }
    expect(app.actions()).toEqual([]);
    await app.connection(true);
    await app.until(() => app.actions().length > 0);
    expect(app.actions()).toEqual(['archive']);
    await app.says('[data-sync-foot]', 'Up to date, just now');
  }, TIMEOUT);

  it.each([429, 503])('while a change waits because the server asked for a pause (%i), the foot does not say "Up to date"', async (status) => {
    const app = await start({ routes: [{ method: 'POST', path: '/v1/actions', answer: () => refused(status, { 'Retry-After': '120' }) }] });
    await app.tap('[data-select="m-a"]');
    await app.onTicked('archive');
    await app.says('[data-sync-foot]', 'Changes waiting to be sent: 1');
    await app.connection(true);
    await app.connection(true);
    expect(app.actions()).toEqual(['archive']); // the pause stays
  }, TIMEOUT);

  it('the foot says Offline at once, and no longer than that', async () => {
    const app = await start({ language: 'tr' });
    await app.says('[data-sync-foot]', 'Güncel, az önce');
    await app.connection(false);
    expect(app.text('[data-sync-foot]')).toBe('Çevrimdışı');
    await app.connection(true);
    await app.says('[data-sync-foot]', 'Güncel, az önce');
  }, TIMEOUT);
});

describe('a snooze without a connection (P22.34)', () => {
  it('is told in the notices, not over the list, and leaves with the next action', async () => {
    const app = await start();
    await app.tap(row('m-a'));
    await app.shown('iframe.reader-frame');
    await app.connection(false);
    await snooze(app);
    await app.says(NOTICE, 'Not snoozed. This needs a connection.');
    expect(app.el.querySelector(NOTICE)?.getAttribute('role')).toBe('alert');
    expect(app.has('.mail-list .reminder-error')).toBe(false);
    await app.connection(true);
    await app.onOpen('star');
    await app.settle();
    expect(app.el.textContent).not.toContain('Not snoozed');
    await snooze(app);
    await app.until(() => app.text(NOTICE).startsWith('Snoozed until'));
    expect(app.text(NOTICE)).toMatch(/^Snoozed until .* [AP]M$/);
  }, TIMEOUT);

  it('snoozed mail stays away and in its list after a reload while the server does not answer for them', async () => {
    const app = await start();
    await app.tap(row('m-a'));
    await app.shown('iframe.reader-frame');
    await snooze(app);
    await app.shown(row('m-a'), false);
    await unmount();
    // the session of a fresh sign-in needs the server; nothing about reminders is answered
    app.net.routes?.unshift(...['/v1/reminders', '/v1/sends/scheduled', '/v1/me/working-hours'].map((path) => ({ method: 'GET', path, answer: () => { throw new TypeError('Failed to fetch'); } })));
    const c = connectivity();
    const next = hands(Object.assign(await signedIn(app.store, app.seen, app.net, c), { seen: app.seen, net: app.net, c }));
    await next.tap('.tree-item[data-view="all"]');
    await next.shown(row('m-b'));
    await next.shown(row('m-a'), false);
    await next.tap('[data-library="snoozed"]');
    await next.shown('.reminder-item');
    expect(next.text('.reminder-item .inbox-subject')).toBe('Konu m-a');
  }, TIMEOUT);
});

describe('what the server took stays over a restart without a connection, also when the lists were not read after it (P22.41)', () => {
  const LISTS = ['/v1/reminders', '/v1/sends/scheduled', '/v1/me/working-hours'].map((path) => ({ method: 'GET', path, answer: () => { throw new TypeError('Failed to fetch'); } }));
  /** The app with `m-a` open; from here on the lists get no answer, changes do. */
  const unread = async () => {
    const app = await start();
    await app.tap(row('m-a'));
    await app.shown('iframe.reader-frame');
    app.net.routes?.unshift(...LISTS);
    return app;
  };
  /** The app opened again; the session of a fresh sign-in needs the server, the lists get no answer. */
  const restart = async (app: Awaited<ReturnType<typeof start>>) => {
    await unmount();
    const c = connectivity();
    const next = hands(Object.assign(await signedIn(app.store, app.seen, app.net, c), { seen: app.seen, net: app.net, c }));
    await next.tap('.tree-item[data-view="all"]');
    await next.shown(row('m-b'));
    await next.settle();
    return next;
  };

  it('a snooze', async () => {
    const app = await unread();
    await snooze(app);
    await app.shown(row('m-a'), false);
    const next = await restart(app);
    await next.shown(row('m-a'), false);
    await next.tap('[data-library="snoozed"]');
    await next.shown('.reminder-item');
    expect(next.text('.reminder-item .inbox-subject')).toBe('Konu m-a');
  }, TIMEOUT);

  it('a snooze that Undo took back', async () => {
    const app = await unread();
    await snooze(app);
    await app.shown(row('m-a'), false);
    await app.tap('.mail-notice [data-action="undo"]');
    await app.shown(row('m-a'));
    await (await restart(app)).shown(row('m-a'));
  }, TIMEOUT);

  it('a snooze that was ended in its list', async () => {
    const app = await unread();
    await snooze(app);
    await app.tap('[data-library="snoozed"]');
    await app.tap('.reminder-item [data-action="cancel-reminder"]');
    await app.shown('.reminder-item', false);
    await (await restart(app)).shown(row('m-a'));
  }, TIMEOUT);
});

describe('a text that did not load (P22.34)', () => {
  /** The next `n` requests for a text get no answer. */
  const faulty = () => {
    const fault = { n: 0, asked: 0 };
    const route = { method: 'GET', path: /\/stream-grant\?/, answer: () => {
      fault.asked++;
      if (fault.n-- > 0) throw new TypeError('ERR_NETWORK_CHANGED');
      return { grant: 'g', expires_at: '2099-01-01T00:00:00Z' };
    } };
    return { fault, route };
  };

  it('is asked for once more by itself when the network changed under it', async () => {
    const { fault, route } = faulty();
    const app = await start({ routes: [route] });
    fault.n = 1;
    await app.tap(row('m-a'));
    const red: boolean[] = [];
    await app.until(() => { red.push(app.has(RETRY)); return app.has('iframe.reader-frame'); });
    expect(app.has('iframe.reader-frame')).toBe(true);
    expect(red).not.toContain(true);
    expect(fault.asked).toBe(2);
  }, TIMEOUT);

  it('comes by itself when the connection is back', async () => {
    const app = await start();
    await app.connection(false);
    await app.tap(row('m-a'));
    await app.shown(RETRY);
    expect(app.text('.reader-message .notice > div')).toBe('The text of this message is not on this device. Opening it needs a connection.');
    await app.connection(true);
    await app.shown('iframe.reader-frame');
    expect(app.has(RETRY)).toBe(false);
  }, TIMEOUT);

  it('"Try again" keeps the focus with the message', async () => {
    let answers = 0;
    const app = await start({ routes: [{ method: 'GET', path: /\/body\?/, answer: () => (answers++ === 0 ? new Response('{}', { status: 500 }) : TEXT) }] });
    await app.tap(row('m-a'));
    await app.shown(RETRY);
    app.el.querySelector<HTMLElement>(RETRY)?.focus();
    await app.press(RETRY);
    await app.shown('iframe.reader-frame');
    expect(document.activeElement?.id).toBe('reader-subject');
  }, TIMEOUT);

  it('is not marked as read; it is once the text is there', async () => {
    const app = await start({ mails: [mail('m-a', 30, false), mail('m-b', 20)] });
    await app.connection(false);
    await app.tap(row('m-a'));
    await app.shown(RETRY);
    await app.wait(300);
    expect(await app.store.call('getMessage' as never, 'm-a' as never)).toMatchObject({ flags: { seen: false } });
    await app.connection(true);
    await app.shown('iframe.reader-frame');
    await app.until(() => app.actions().length > 0);
    expect(app.actions()).toEqual(['set_read']);
  }, TIMEOUT);
});
