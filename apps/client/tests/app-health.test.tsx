// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.02c — the sync health line of the shipped app (docs/product/ux.md UX-13, docs/development/live-mvp/p21-wiring.md).
// Expected:
//   * offline the line says so and counts the changes that wait; "Retry now" asks the server again;
//   * a change the server refused is listed with its reason; Try again sends it once more, Dismiss forgets it, and the
//     mail list follows both;
//   * a mailbox added after the start has its own state in the panel;
//   * looking at the details only reads the storage status, it never asks the browser for persistent storage.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, type Mail, type Net, type SignInOptions } from './app-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => void vi.restoreAllMocks());

const TIMEOUT = 30_000;
const mail = (id: string, minute: number, folders = ['f-inbox']): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders, from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' },
  subject: `Konu ${id}`, snippet: 'Merhaba', seen: true,
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
/** In the foot of the sidebar; over the list there is a notice only while something is wrong (P22.03). */
const level = (l: string) => `[data-sync-foot][data-level="${l}"]`;

async function start(o: SignInOptions = {}) {
  const net: Net = { online: true, accounts: [ACC] };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive')], mails: [mail('m-a', 30), mail('m-b', 20)] });
  const app = await openApp(net, o);
  const q = (selector: string) => app.el.querySelector<HTMLButtonElement>(selector);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const text = (selector: string) => app.el.querySelector(selector)?.textContent ?? null;
  const go = (online: boolean) => act(async () => {
    net.online = online;
    app.c.online(); // the browser's hint: a run starts, and offline it fails
  });
  const archive = async (id: string) => {
    await app.press(`[data-select="${id}"]`);
    await app.press('.mail-list .mail-actions [data-action="archive"]');
  };
  await shown('.tree-item[data-view="all"]');
  await app.press('.tree-item[data-view="all"]');
  await shown(row('m-a'));
  return Object.assign(app, { q, has, shown, text, go, archive });
}

describe('sync health in the shipped app (P21.02c)', () => {
  it('offline: the line says so with the waiting change; Retry now asks the server and the change leaves', async () => {
    const app = await start();
    await app.shown(level('ok'));
    app.net.online = false;
    await app.archive('m-b');
    await app.shown(level('offline'));
    await app.until(() => app.has('.sync-health-waiting'));
    expect(app.text('.sync-health-waiting')).toBe('Changes waiting to be sent: 1.');
    expect(app.has(row('m-b'))).toBe(false);

    await act(() => new Promise((res) => setTimeout(res, 1_100))); // the pause before the next try
    app.net.online = true;
    await app.press('[data-action="sync-retry"]');
    await app.shown(level('ok'));
    await app.shown('.sync-health-waiting', false);
    expect(app.seen.filter((s) => s.path === '/v1/actions')).toHaveLength(1);
  }, TIMEOUT);

  it('a refused change is listed with its reason; Try again and Dismiss work and the list follows', async () => {
    const app = await start();
    const refuse = { method: 'POST', path: '/v1/actions', answer: () => new Response(
      JSON.stringify({ error: { code: 'conflict', message: 'conflict', retryable: false, request_id: 'req' } }), { status: 409 }) };
    app.net.routes?.unshift(refuse);
    await app.archive('m-b');
    await app.shown(level('attention'));
    await app.shown(row('m-b')); // it did not happen, so the message is back
    await app.press('[data-action="sync-details"]');
    expect(app.text('.rolled-back-text')).toContain('the message changed on the server in the meantime');

    await app.press('[data-action="action-retry"]');
    await app.until(() => app.seen.filter((s) => s.path === '/v1/actions').length === 2);
    await app.shown('[data-action="action-dismiss"]');
    await app.press('[data-action="action-dismiss"]');
    await app.shown('.sync-health-rolled-back', false);
    await app.shown(level('ok'));
    await app.shown(row('m-b'));

    // offline nothing but the panel tells the list that the change waits again
    await app.archive('m-a');
    await app.shown('[data-action="action-retry"]');
    await app.shown(row('m-a'));
    app.net.online = false;
    await app.press('[data-action="action-retry"]');
    await app.shown(row('m-a'), false);
  }, TIMEOUT);

  it('a mailbox added after the start has its own state', async () => {
    const app = await start();
    await app.shown(level('ok'));
    await app.press('[data-action="sync-details"]');
    const second = `.sync-health-mailboxes [data-account-id="${ACC2}"]`;
    expect(app.has(second)).toBe(false);
    mailbox(app.net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox')], mails: [mail('n-a', 10, ['g-inbox'])] });
    app.net.accounts = [ACC, ACC2];
    await app.go(true);
    await app.shown(`${second}[data-issue="ok"]`);
    await app.until(() => (app.text(`${second} .mailbox-last`) ?? '').includes('just now'));
    expect(app.text(`${second} .mailbox-last`)).toBe('Last synced just now.');

    // only this mailbox fails: its runtime tells the panel, no list or store change does
    app.net.routes?.unshift({ method: 'GET', path: `/v1/accounts/${ACC2}/changes`, answer: () => new Response('{}', { status: 503 }) });
    await app.go(true);
    await app.shown(`${second}[data-issue="server_unavailable"]`);
    const before = app.seen.length;
    await app.press('[data-action="sync-retry"]');
    await app.until(() => app.seen.slice(before).some((s) => s.path.startsWith(`/v1/accounts/${ACC2}/changes`)));
    expect(app.seen.slice(before).some((s) => s.path.startsWith(`/v1/accounts/${ACC2}/changes`))).toBe(true);
  }, TIMEOUT);

  it('the details read the storage status and never ask for persistence', async () => {
    const requestPersistentStorage = vi.fn(async () => ({ persisted: true }));
    const storageStatus = vi.fn(async () => ({ persisted: false, quota: 2_000_000, usage: 1_000 }));
    const app = await start({ adapter: { requestPersistentStorage, storageStatus } });
    await app.shown('[data-action="sync-details"]');
    expect(storageStatus).not.toHaveBeenCalled();
    await app.press('[data-action="sync-details"]');
    await app.until(() => (app.text('.sync-health-storage') ?? '').includes('available'));
    expect(app.text('.sync-health-storage')).toContain('of 2 MB available');
    expect(app.has('.sync-health-eviction')).toBe(true);
    expect(requestPersistentStorage).not.toHaveBeenCalled();
  }, TIMEOUT);
});

describe('"Retry now" is the same as a connection that came back (P26.21)', () => {
  const RETRY = '[data-action="sync-retry"]';
  const LATE = { status: 503, headers: { 'Retry-After': '120' } };

  /** Two mailboxes; the access token has run out without a connection, and the pause before the next refresh is long. */
  async function cut(o: { refused?: boolean } = {}) {
    const real = Date.now.bind(Date);
    let ahead = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
    const app = await start();
    mailbox(app.net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox')], mails: [mail('n-a', 10, ['g-inbox'])] });
    app.net.accounts = [ACC, ACC2];
    await app.go(true);
    await app.shown(row('n-a'));
    await app.shown(level('ok'));
    let asked = 0;
    const wire = { up: false, get asked() { return asked; } };
    app.net.refresh = () => {
      asked++;
      if (wire.up) return new Response('{}', { status: 200 });
      return o.refused ? new Response(JSON.stringify({ error: { code: 'provider_unavailable', message: 'x', retryable: true, request_id: 'r' } }), LATE) : null;
    };
    ahead = 700_000;
    for (let i = 1; i <= (o.refused ? 1 : 7); i++) {
      await app.go(false);
      await app.until(() => asked >= i);
      await app.settle();
    }
    await app.shown(level('offline'));
    await app.until(() => app.q(RETRY)?.disabled === false);
    return { app, wire };
  }
  const changes = (paths: readonly { path: string }[], account: string) => paths.filter((s) => s.path.startsWith(`/v1/accounts/${account}/changes`)).length;

  it('8: no `online` event, one press: the session is renewed, and every mailbox, the accounts and the folders are asked', async () => {
    const { app, wire } = await cut();
    Object.assign(wire, { up: true });
    app.net.online = true;
    const before = app.seen.length;
    const refreshes = wire.asked;
    const at = performance.now();
    await app.press(RETRY);
    await app.until(() => changes(app.seen.slice(before), ACC) > 0 && changes(app.seen.slice(before), ACC2) > 0);
    expect(performance.now() - at).toBeLessThan(5000); // the pause alone is 16 s at least
    const asked = app.seen.slice(before);
    expect([changes(asked, ACC) > 0, changes(asked, ACC2) > 0, asked.some((s) => s.path === '/v1/accounts')]).toEqual([true, true, true]);
    expect(wire.asked - refreshes).toBe(1);
    await app.shown(level('ok'));
  }, TIMEOUT);

  it('9: a pause the server asked for is respected, and the notice stays', async () => {
    const { app, wire } = await cut({ refused: true });
    Object.assign(wire, { up: true });
    app.net.online = true;
    const [before, refreshes] = [app.seen.length, wire.asked];
    await app.press(RETRY);
    await app.settle();
    await app.until(() => app.q(RETRY)?.disabled === false);
    expect([app.seen.slice(before), wire.asked - refreshes, app.has(RETRY)]).toEqual([[], 0, true]);
  }, TIMEOUT);

  it('10: two quick presses are one run, and the button says that it runs', async () => {
    const { app, wire } = await cut();
    Object.assign(wire, { up: true });
    app.net.online = true;
    const before = app.seen.length;
    const refreshes = wire.asked;
    let go: () => void = () => undefined;
    const gate = new Promise<void>((res) => { go = res; });
    app.net.routes?.unshift({ method: 'GET', path: '/v1/accounts', answer: async () => {
      await gate;
      return new Response('{}', { status: 503 });
    } });
    await act(async () => {
      app.q(RETRY)?.click();
      app.q(RETRY)?.click();
    });
    expect([app.q(RETRY)?.disabled ?? true, app.text(RETRY) ?? 'Syncing…']).toEqual([true, expect.stringContaining('…')]);
    await app.until(() => changes(app.seen.slice(before), ACC) > 0);
    go();
    await app.shown(level('ok'));
    await app.settle();
    expect(changes(app.seen.slice(before), ACC)).toBeLessThanOrEqual(2);
    expect(wire.asked - refreshes).toBe(1);
  }, TIMEOUT);
});
