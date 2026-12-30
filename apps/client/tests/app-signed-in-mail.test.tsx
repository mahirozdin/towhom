// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P10.14 (P10 review r1, P10-R1-3): Smart Boxes, the Screener and the P10.07 action views have a shipped entry point.
// Expected behaviour (TODO P10.14, docs/product/ux.md UX-07/UX-08/UX-10): after a product sign-in, once the session's
// local store is open (the mail runtimes, P8.33), the signed-in app shows the mail screen (P22.02):
//   * the mail workspace with the Screener switch and the Action Required / Awaiting Reply / Possibly missed
//     views in the sidebar;
//   * Custom boxes, opened from the mail tree: the smart boxes screen, whose requests go to the session's server in the organization the store
//     was opened for (`X-Organization-Id` from `GET /v1/me`);
//   * before the store is open (no connection yet) there is no mail area, and sign-out removes it;
//   * P12.10: the mail workspace has the reminders panel over the session's server (same organization), and says
//     whether this device can be notified (here: the server offers no Web Push).
// P20.05b (ADR-0032): the mail tree follows the server's account list by itself: a mailbox connected in onboarding is
// there after one account request, one that vanishes from the list goes while the others stay, one disconnected in
// Settings goes, and a failed list changes nothing until the next pass. Pressing Send reaches the runtime at once.
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { ACC, ACC2, ORG, connectivity, openApp, signedIn, storeDevice, cleanUpApps, type Seen } from './app-support';
import type { MailStoreCaller } from '../src/store/mailbox';

cleanUpApps();

describe('the signed-in app reaches Smart Boxes, the Screener and the action views (P10.14)', () => {
  it('shows the mail area once the store is open; custom boxes act in the store organization; sign-out removes it', async () => {
    const store = await storeDevice();
    const seen: Seen[] = [];
    const net = { online: false, features: ['classification'] };
    const c = connectivity();
    const b = await signedIn(store, seen, net, c);
    await b.settle();
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    // No connection yet: the store is not open, so there is no mail area.
    expect(b.el.querySelector('[data-screen="mail"] .workspace')).toBeNull();

    net.online = true;
    await act(async () => c.online());
    await b.settle();
    await b.settle();
    // The mail area is its own chunk: wait for it to load (bounded).
    await b.until(() => b.el.querySelector('[data-screen="mail"] .workspace') !== null && (b.el.textContent ?? '').includes('Action Required'));
    expect(b.el.querySelector('[data-screen="mail"] .workspace')).not.toBeNull();

    // Mail: the workspace with the action views in the sidebar; the Screener switch is in Settings (P22.03).
    const text = b.el.textContent ?? '';
    expect(text).toContain('Action Required');
    expect(text).toContain('Awaiting Reply');
    expect(text).toContain('Possibly missed');

    // P12.10: the reminders come from the production source in the store's organization; this server offers no Web Push, so
    // the list Snoozed (P22.03) says that items only reappear in the list.
    await b.press('[data-library="snoozed"]');
    await b.until(() => b.el.querySelector('section.reminders[data-reminders="ready"]') !== null);
    expect(b.el.querySelector('section.reminders')?.getAttribute('data-reminders')).toBe('ready');
    for (const p of ['/v1/reminders', '/v1/sends/scheduled', '/v1/me/working-hours']) {
      const hits = seen.filter((s) => s.path === p && s.method === 'GET');
      expect(hits.length, p).toBeGreaterThan(0);
      expect(hits.every((s) => s.org === ORG), p).toBe(true);
    }
    expect(b.el.querySelector('[data-capability="push"]')?.textContent).toContain('This server cannot notify this device');

    // Custom boxes: the smart boxes screen, asking the session's server in the store's organization.
    expect(seen.some((s) => s.path === '/v1/smart-boxes')).toBe(false);
    await b.press('[data-section="library"] [data-library="boxes"]');
    await b.until(() => (b.el.textContent ?? '').includes('You have no custom boxes yet.'));
    expect(b.el.querySelector('.signed-in-mail')?.getAttribute('data-mail-section')).toBe('boxes');
    expect(b.el.querySelector('#smart-boxes-title')).not.toBeNull();
    expect(b.el.textContent).toContain('You have no custom boxes yet.');
    const lists = seen.filter((s) => s.path === '/v1/smart-boxes' && s.method === 'GET');
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.every((s) => s.org === ORG)).toBe(true);

    // Back to the mail, then sign-out: the mail area goes away with the session.
    await b.press('[data-action="boxes-back"]');
    await b.settle();
    expect(b.el.querySelector('.signed-in-mail')?.getAttribute('data-mail-section')).toBe('mail');
    expect(b.el.querySelector('#smart-boxes-title')).toBeNull();
    await b.openSettings('reading');
    await b.until(() => b.el.querySelector('#screener-enabled') !== null);
    expect(b.el.textContent).toContain('Screener: first-time senders wait for my decision');
    await b.signOut();
    await b.settle();
    expect(b.el.querySelector('[data-screen="mail"] .workspace')).toBeNull();
  });
});

describe('the mail tree follows the account list by itself (P20.05b)', () => {
  // No test here waits for the 30 s tick, and none opens another screen before it looks at the tree.
  const open = (accounts: string[]) => openApp({ online: true, accounts });

  it('a mailbox connected in onboarding is there when the mail opens, without a tick', async () => {
    const b = await open([]);
    expect(b.el.querySelector('[data-screen="onboarding"]')).not.toBeNull();
    // Without a mailbox these answer 404 (L17): nothing asks for them before there is one, then each is read once.
    const asked = () => ['/v1/reminders', '/v1/sends/scheduled', '/v1/me/working-hours'].map((p) => b.seen.filter((s) => s.path.split('?')[0] === p).length);
    await b.settle();
    expect(asked()).toEqual([0, 0, 0]);
    await b.click('Gmail');
    await b.type('#gmail-email', 'ayse@gmail.com');
    await b.submit('#gmail-email');
    await b.click('No');
    await b.click('Yes, it is on');
    await b.click('I copied the app password');
    await b.type('#gmail-secret', 'abcd efgh ijkl mnop');
    const before = b.seen.filter((s) => s.path === '/v1/accounts' && s.method === 'GET').length;
    await b.submit('#gmail-secret');
    await b.until(() => (b.el.textContent ?? '').includes('Step 4 of 4'));
    await b.settle();
    expect(b.seen.filter((s) => s.path === '/v1/accounts' && s.method === 'GET').length).toBe(before + 1);
    expect(asked()).toEqual([0, 0, 0]);
    await b.click('Continue to your inbox');
    await b.until(() => b.tree().includes(ACC2));
    expect(b.tree()).toEqual([ACC2]);
    await b.until(() => asked().every((n) => n > 0));
    await b.settle();
    expect(asked()).toEqual([1, 1, 1]);
    expect(b.seen.filter((s) => s.path === '/v1/accounts' && s.method === 'GET').length).toBe(before + 1);
  });

  it('an account that vanishes from the list goes, the others stay; a failed list changes nothing and is repaired', async () => {
    const b = await open([ACC, ACC2]);
    await b.until(() => b.tree().length === 2);
    expect(b.tree()).toEqual([ACC, ACC2]);

    b.net.accounts = null;
    await act(async () => b.c.online());
    await b.settle();
    expect(b.tree()).toEqual([ACC, ACC2]);

    b.net.accounts = [ACC2];
    await act(async () => b.c.online());
    await b.until(() => b.tree().length === 1);
    expect(b.tree()).toEqual([ACC2]);
    // Its runtime stopped: nothing asks the server for that account any more.
    b.seen.length = 0;
    await act(async () => b.c.online());
    await b.settle();
    expect(b.seen.some((s) => s.path.startsWith(`/v1/accounts/${ACC2}/`))).toBe(true);
    expect(b.seen.some((s) => s.path.startsWith(`/v1/accounts/${ACC}/`))).toBe(false);

    // Listed again (the same revision): it is back.
    b.net.accounts = [ACC, ACC2];
    await act(async () => b.c.online());
    await b.until(() => b.tree().length === 2);
    expect(b.tree()).toEqual([ACC, ACC2]);
  });

  it('a mailbox disconnected in Settings asks for the account list at once', async () => {
    const b = await open([ACC, ACC2]);
    await b.until(() => b.tree().length === 2);
    await b.manageAccount(ACC);
    await b.press(`[data-account-id="${ACC}"] [data-action="mailbox-disconnect"]`);
    b.seen.length = 0;
    await b.press(`[data-account-id="${ACC}"] [data-action="mailbox-disconnect-confirm"]`);
    await b.until(() => b.seen.some((s) => s.path === '/v1/accounts' && s.method === 'GET'));
    expect(b.seen.some((s) => s.path === '/v1/accounts' && s.method === 'GET')).toBe(true);
    await b.settle();
    await b.backToMail();
    await b.until(() => b.tree().length === 1);
    expect(b.tree()).toEqual([ACC2]);
  });

  it('pressing Send starts a run of the mailbox at once, so the undo delay ends without the composer', async () => {
    const b = await open([ACC]);
    await b.until(() => b.tree().length === 1);
    await b.settle();
    await b.press('[data-action="compose"]');
    await b.type('#composer-to', 'can@acme.com.tr');
    await b.type('#composer-body', 'Toplantı 15:00');
    await b.settle();
    b.seen.length = 0;
    await b.press('.composer button[type="submit"]');
    await b.until(() => b.el.querySelector('.outgoing [data-send="held"]') !== null);
    await b.until(() => b.seen.some((s) => s.path.startsWith(`/v1/accounts/${ACC}/`)));
    expect(b.el.querySelector('.outgoing [data-send="held"]')).not.toBeNull();
    expect(b.el.querySelector('.composer')).toBeNull();
    expect(b.seen.some((s) => s.path.startsWith(`/v1/accounts/${ACC}/`))).toBe(true);
  });
});

describe('the user\'s own folders (P25.05)', () => {
  const folders = { folders: [{ folder_id: 'F', name: 'Faturalar', icon: 'folder', color: 0, definition: '{}', position: 1, notify: false, revision: 1 }], limits: {}, history_days: 90, fields: [], changes: [] };
  const route = { method: 'GET', path: '/v1/user-folders', answer: () => folders };
  const stored = (b: { store: unknown }) => (b.store as MailStoreCaller).call('listUserFolders');

  it('a server that keeps them is asked at the start, and what waited is sent when the connection is back', async () => {
    const b = await openApp({ online: true, accounts: [ACC], features: ['user_folders'], routes: [route, { method: 'DELETE', path: '/v1/user-folders/F', answer: () => ({ folder_id: 'F', operation_id: 'op' }) }] });
    await b.until(() => b.seen.some((s) => s.path === '/v1/user-folders'));
    await b.settle();
    expect(await stored(b)).toMatchObject([{ name: 'Faturalar' }]);
    await (b.store as unknown as MailStoreCaller).call('enqueueFolderOp', { kind: 'delete', folder: 'F' });
    folders.folders = [];
    await act(async () => b.c.online());
    await b.until(() => b.seen.some((s) => s.method === 'DELETE'));
    await b.settle();
    expect(b.seen.filter((s) => s.path.startsWith('/v1/user-folders')).every((s) => s.org === ORG)).toBe(true);
    expect(await stored(b)).toEqual([]);
  });

  it('a server that does not name them gets no request', async () => {
    const b = await openApp({ online: true, accounts: [ACC], routes: [route] });
    await act(async () => b.c.online());
    await b.settle();
    expect(b.seen.some((s) => s.path.includes('folder'))).toBe(false);
  });
});
