// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P20.03a: the product session persists sealed on the device. Expected behaviour (ADR-0029; task spec
// docs/development/live-mvp/p20-trust.md): a reload opens the mail without a sign-in, also with no connection; the
// refresh token is stored only sealed, with a non-extractable key of its own, the access token never; a public computer
// or a surface without secure key storage stores nothing; a record goes only to the server it names (I-12); anything
// unreadable ends at the sign-in form and leaves the mail store alone; a failed sign-in callback keeps the session; a
// restored session starts behind the app lock and the wrong codes are counted across reloads.
import { act } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLockStore } from '../src/features/security/deviceSecurity';
import { MCP_CONSENT_STORAGE_KEY } from '../src/features/mcp/mcpConsent';
import { startMailRuntimes } from '../src/app/mailRuntimes';
import { createBackendClient } from '../src/sync/network';
import type { ServerIdentity } from '../src/session/handshake';
import { ServerAddressStore, endpointFor, parseServerAddress } from '../src/session/serverAddress';
import { knownProfiles } from '../src/store/knownProfiles';
import { ACC, Backend, Device, ORG, PAGE, PROFILE, SERVER, SUBJECT, loadChunks, refusal, settle } from './session-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RECORDS = 'towhom-session';
const KEYS = 'towhom-local-keys';
const OTHER = 'https://other.example.net';
const FORM = 'section.signin';
const SIGNED_IN = '[data-session="signed-in"]';
const LOCKED = '[data-app-lock="locked"]';

let device: Device;

beforeAll(loadChunks);

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
  device = new Device();
  device.install();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await device.dispose();
});

/** The name of the session's key: not a mail profile's. */
async function sessionKey(instanceId: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`session|${instanceId.length}:${instanceId}`)));
  return `p-${[...d.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** Signs in on a device with cached mail and closes the page. */
async function signedInBefore(backend: Backend): Promise<void> {
  await device.seedMail();
  const tab = await device.signIn(backend);
  expect(tab.has(SIGNED_IN)).toBe(true);
  await tab.unmount();
  backend.calls.length = 0;
}

describe('a reload keeps the session (P20.03a)', () => {
  it('opens the mail list without a sign-in form', async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    const tab = await device.open(backend);
    expect(tab.has(FORM)).toBe(false);
    expect(tab.text()).toContain(SUBJECT);
    expect(tab.log).toEqual([`open ${ORG}`]);
    expect(backend.refreshes).toEqual([{ token: 'twr_1', key: expect.any(String) }]);
    // The rotated token is the one the next start uses.
    await tab.unmount();
    await device.open(backend);
    expect(backend.refreshes.map((r) => r.token)).toEqual(['twr_1', 'twr_2']);
  });

  it('never shows the sign-in form while the start is undecided', async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    const tab = await device.open(backend, { settle: false });
    expect(tab.has(FORM)).toBe(false);
    expect(tab.has('[data-start="starting"]')).toBe(true);
    await settle();
    expect(tab.has(SIGNED_IN)).toBe(true);
  });

  it('opens the cached mail with every request failing, and knows it is offline', async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    backend.online = false;
    const tab = await device.open(backend);
    expect(tab.text()).toContain(SUBJECT);
    expect(tab.el.querySelector('#app-root')?.getAttribute('data-backend')).toBe('down');
    expect(await tab.client.call('listSyncHealth')).toMatchObject([{ accountId: ACC, problem: 'offline' }]);
    // The connection returns: the same session goes on.
    backend.online = true;
    await tab.online();
    await settle();
    expect(backend.calls.some((c) => c.url === `${SERVER}/v1/accounts` && c.auth === 'Bearer twa_2')).toBe(true);
    expect(tab.has(SIGNED_IN)).toBe(true);
  });

  it('retries a refresh whose answer a crash lost with the stored key', async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    backend.refresh = () => null; // rotated at the server, the answer never arrives
    const tab = await device.open(backend);
    await tab.unmount();
    const first = backend.refreshes[0];
    expect(first).toEqual({ token: 'twr_1', key: expect.stringMatching(/.{16,}/) });
    backend.refresh = null;
    const next = await device.open(backend);
    expect(new Set(backend.refreshes.map((r) => `${r.token} ${r.key}`))).toEqual(new Set([`${first?.token} ${first?.key}`]));
    expect(next.has(SIGNED_IN)).toBe(true);
    // The replayed pair is stored: the start after it presents the new token with a new key.
    await next.unmount();
    await device.open(backend);
    expect(backend.refreshes.at(-1)?.token).toBe('twr_2');
    expect(backend.refreshes.at(-1)?.key).not.toBe(first?.key);
  });

  it('a storage that refuses every write keeps the session in memory', async () => {
    const backend = new Backend();
    device.idb.broken.add(RECORDS);
    const tab = await device.signIn(backend);
    expect(tab.has(SIGNED_IN)).toBe(true);
    await tab.unmount();
    expect((await device.open(backend)).has(FORM)).toBe(true);
  });
});

describe('what is stored (P20.03a)', () => {
  it('no plaintext token anywhere; the key has its own name and cannot be exported', async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    const web = JSON.stringify([{ ...localStorage }, { ...sessionStorage }]);
    for (const text of [device.idb.text(), web]) expect(text).not.toMatch(/tw[ar]_/);
    expect([...device.idb.rows(RECORDS).keys()]).toEqual([SERVER]);
    const keys = device.idb.rows(KEYS).get(await sessionKey(SERVER)) as { enc: CryptoKey; mac: CryptoKey };
    expect(keys.enc.extractable).toBe(false);
    expect(keys.mac.extractable).toBe(false);
  });

  it('a public computer leaves neither record nor key; a reload ends at the sign-in form', async () => {
    const backend = new Backend();
    const tab = await device.signIn(backend, { publicComputer: true });
    await tab.openSettings('devices');
    expect(tab.has('[data-security="public-computer"]')).toBe(true);
    await tab.unmount();
    expect(device.idb.rows(RECORDS).size).toBe(0);
    expect(device.idb.rows(KEYS).size).toBe(0);
    expect((await device.open(backend)).has(FORM)).toBe(true);
  });

  it('a public computer sign-in also removes the record of the session before it', async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    backend.refresh = () => refusal(503, 'provider_unavailable');
    // Another sign-in, started on the form of a tab without the record.
    const rows = device.idb.dbs.get(RECORDS);
    device.idb.dbs.delete(RECORDS);
    const start = await device.open(backend);
    const state = await device.leaveToSignIn(start, true);
    if (rows) device.idb.dbs.set(RECORDS, rows);
    const tab = await device.open(backend, { path: `/auth/callback?code=twc_2&state=${encodeURIComponent(state)}` });
    await tab.openSettings('devices');
    expect(tab.has('[data-security="public-computer"]')).toBe(true);
    expect(device.idb.rows(RECORDS).size).toBe(0);
  });

  it('a surface that cannot keep keys stores nothing', async () => {
    const backend = new Backend();
    const tab = await device.signIn(backend, { secure: false });
    expect(tab.has(SIGNED_IN)).toBe(true);
    await tab.unmount();
    expect(device.idb.dbs.has(RECORDS)).toBe(false);
  });
});

describe('a record that does not apply or cannot be read (P20.03a)', () => {
  it("never sends server A's token to server B (E03, I-12)", async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    new ServerAddressStore(localStorage).save(parseServerAddress(OTHER));
    const other = new Backend(OTHER);
    const tab = await device.open(other);
    expect(tab.has(FORM)).toBe(true);
    expect(other.calls.length).toBeGreaterThan(0);
    for (const c of other.calls) {
      expect(c.url.startsWith(OTHER)).toBe(true);
      expect(`${c.auth} ${c.body}`).not.toMatch(/tw[ar]_/);
    }
    // Back at A the record still works.
    await tab.unmount();
    new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
    expect((await device.open(backend)).has(SIGNED_IN)).toBe(true);
  });

  it("a record moved to another server's row does not open there", async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    const rows = [...(device.idb.dbs.get(RECORDS)?.values() ?? [])][0];
    rows?.set(OTHER, rows.get(SERVER));
    const keys = [...(device.idb.dbs.get(KEYS)?.values() ?? [])][0];
    keys?.set(await sessionKey(OTHER), keys.get(await sessionKey(SERVER)));
    new ServerAddressStore(localStorage).save(parseServerAddress(OTHER));
    const other = new Backend(OTHER);
    expect((await device.open(other)).has(FORM)).toBe(true);
    expect(other.refreshes).toEqual([]);
  });

  const damage: [string, () => Promise<void> | void][] = [
    ['a damaged record', () => {
      const rows = [...(device.idb.dbs.get(RECORDS)?.values() ?? [])][0];
      const blob = rows?.get(SERVER) as Uint8Array;
      rows?.set(SERVER, blob.map((b, i) => (i === blob.length - 1 ? b ^ 1 : b)));
    }],
    ['a record that is not bytes', () => void [...(device.idb.dbs.get(RECORDS)?.values() ?? [])][0]?.set(SERVER, { twr: 1 })],
    ['a missing key', async () => void [...(device.idb.dbs.get(KEYS)?.values() ?? [])][0]?.delete(await sessionKey(SERVER))],
    ['blocked IndexedDB', () => void device.idb.broken.add(RECORDS)],
  ];
  it.each(damage)('%s ends at the sign-in form; the mail store opens after the sign-in', async (_name, break_) => {
    const backend = new Backend();
    await signedInBefore(backend);
    await break_();
    const tab = await device.open(backend);
    expect(tab.has(FORM)).toBe(true);
    expect(tab.log).toEqual([]);
    expect(knownProfiles(localStorage).all()).toEqual([PROFILE]);
    const state = await device.leaveToSignIn(tab);
    const back = await device.open(backend, { path: `/auth/callback?code=twc_2&state=${encodeURIComponent(state)}` });
    expect(back.text()).toContain(SUBJECT);
  });

  it('a key store that fails for now offers "Try again" and keeps the record', async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    device.idb.broken.add(KEYS);
    const tab = await device.open(backend);
    expect(tab.has('[data-start="retry"]')).toBe(true);
    expect(tab.has(FORM)).toBe(false);
    expect(device.idb.rows(RECORDS).size).toBe(1);
    device.idb.broken.clear();
    await tab.click('Try again');
    await settle();
    expect(tab.text()).toContain(SUBJECT);
  });

  it.each([
    ['denied', 'error=access_denied', true, 'Sign-in was cancelled'],
    ['without a pending login', 'code=twc_9', false, 'could not be completed'],
  ])('a callback that gives no session (%s) keeps the stored one and says why', async (_name, query, started, message) => {
    const backend = new Backend();
    await signedInBefore(backend);
    let state = 'none';
    if (started) {
      const rows = device.idb.dbs.get(RECORDS);
      device.idb.dbs.delete(RECORDS);
      state = await device.leaveToSignIn(await device.open(backend));
      if (rows) device.idb.dbs.set(RECORDS, rows);
    }
    const tab = await device.open(backend, { path: `/auth/callback?${query}&state=${encodeURIComponent(state)}` });
    expect(tab.has(FORM)).toBe(false);
    expect(tab.text()).toContain(SUBJECT);
    expect(tab.el.querySelector('[data-signin-notice]')?.textContent).toContain(message);
    await tab.click('Dismiss');
    expect(tab.has('[data-signin-notice]')).toBe(false);
  });
});

describe('the record ends with the session (P20.03a)', () => {
  const gone = async (backend: Backend) => {
    expect(device.idb.rows(RECORDS).size).toBe(0);
    expect(device.idb.rows(KEYS).has(await sessionKey(SERVER))).toBe(false);
    expect((await device.open(backend)).has(FORM)).toBe(true);
  };

  it('a sign-out deletes it', async () => {
    const backend = new Backend();
    const tab = await device.signIn(backend);
    await tab.signOut();
    await settle();
    expect(tab.has(FORM)).toBe(true);
    expect(tab.log).toContain('wipe');
    await tab.unmount();
    await gone(backend);
  });

  it.each([['unauthorized', false], ['session_revoked', true]])('a refresh refused with 401 %s deletes it', async (code, wiped) => {
    const backend = new Backend();
    await signedInBefore(backend);
    backend.refresh = () => refusal(401, code);
    const tab = await device.open(backend);
    expect(tab.has(FORM)).toBe(true);
    expect(tab.log.includes('wipe')).toBe(wiped);
    await tab.unmount();
    await gone(backend);
  });

  it('a refresh that fails for now keeps it', async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    backend.refresh = () => refusal(503, 'provider_unavailable');
    const tab = await device.open(backend);
    expect(tab.has(SIGNED_IN)).toBe(true);
    expect(device.idb.rows(RECORDS).size).toBe(1);
  });
});

describe('the organization of the record (P20.03a)', () => {
  it("opens that organization's profile at once and moves when the server names another one", async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    const ORG2 = '01900000-0000-7000-8000-00000000a002';
    backend.org = ORG2;
    const tab = await device.open(backend);
    expect(tab.log).toEqual([`open ${ORG}`, 'close', `open ${ORG2}`]);
    expect(tab.has(SIGNED_IN)).toBe(true);
    expect(tab.text()).not.toContain(SUBJECT);
    // The record follows: the next start opens the new one directly.
    await tab.unmount();
    expect((await device.open(backend)).log).toEqual([`open ${ORG2}`]);
  });

  it('without a connection the runtimes start from the stored accounts and `ready` settles', async () => {
    await device.seedMail();
    const backend = new Backend();
    backend.online = false;
    const address = parseServerAddress(SERVER);
    const server = { instanceId: SERVER, address, endpoint: endpointFor(address, PAGE), features: [] } as unknown as ServerIdentity;
    const running = startMailRuntimes({
      api: createBackendClient(server.endpoint, { fetch: backend.fetch }), store: device.storeClient() as never,
      server, publicComputer: false, organizationId: ORG, timers: { setInterval: () => 1, clearInterval: () => undefined },
    });
    expect((await running.ready).map((r) => r.health.accountId)).toEqual([ACC]);
    await vi.waitFor(() => expect(running.runtimes[0]?.health).toMatchObject({ status: 'offline', problem: 'offline' }));
    running.stop();
    await running.closed;
  });
});

describe('the app lock of a restored session (P20.03a)', () => {
  const ITER = 1000;
  const lock = () => new AppLockStore(localStorage, SERVER, ITER);
  const enter = async (tab: Awaited<ReturnType<Device['open']>>, code: string) => {
    await tab.type('.app-lock input', code);
    await tab.submit('.app-lock form');
    await settle();
  };

  it('a sign-in just completed starts unlocked; a reload starts locked with no mail in the DOM', async () => {
    await device.seedMail();
    await lock().enable('2468');
    const backend = new Backend();
    const tab = await device.signIn(backend);
    expect(tab.has(LOCKED)).toBe(false);
    expect(tab.text()).toContain(SUBJECT);
    await tab.unmount();
    const again = await device.open(backend);
    expect(again.has(LOCKED)).toBe(true);
    expect(again.text()).not.toContain(SUBJECT);
    expect(again.has(SIGNED_IN)).toBe(false);
    await enter(again, '2468');
    expect(again.has(LOCKED)).toBe(false);
    expect(again.text()).toContain(SUBJECT);
  });

  it('a reload on the lock screen stays locked', async () => {
    await device.seedMail();
    await lock().enable('2468', 1);
    const backend = new Backend();
    const real = Date.now.bind(Date);
    let ahead = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead); // before the gate takes the clock
    const tab = await device.signIn(backend);
    ahead = 61_000;
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    expect(tab.has(LOCKED)).toBe(true);
    vi.restoreAllMocks();
    await tab.unmount();
    const again = await device.open(backend);
    expect(again.has(LOCKED)).toBe(true);
    expect(again.text()).not.toContain(SUBJECT);
  });

  it('a lock record that cannot be read stays locked: only a sign-out, the mail is kept, Settings replaces it (P20.18)', async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    await lock().enable('2468');
    localStorage.setItem(`towhom.appLock.${SERVER}`, '{not json');
    const tab = await device.open(backend);
    expect(tab.has(LOCKED)).toBe(true);
    expect(tab.has('.app-lock input')).toBe(false);
    expect(tab.has('.inbox-row')).toBe(false);
    expect(tab.text()).not.toContain(SUBJECT);
    await tab.click('Sign out');
    await settle();
    expect(tab.has(FORM)).toBe(true);
    expect(tab.log).not.toContain('wipe');
    expect(knownProfiles(localStorage).all()).toEqual([PROFILE]);
    expect(knownProfiles(localStorage).marked()).toEqual([]);
    // A new sign-in opens the kept mail; the broken record is still there until it is replaced.
    const state = await device.leaveToSignIn(tab);
    const back = await device.open(backend, { path: `/auth/callback?code=twc_2&state=${encodeURIComponent(state)}` });
    expect(back.text()).toContain(SUBJECT);
    expect(lock().state()).toBe('unreadable');
  });

  it('an agent access request is not shown before the passcode either', async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    await lock().enable('2468');
    sessionStorage.setItem(MCP_CONSENT_STORAGE_KEY, '01900000-0000-7000-8000-00000000c0de');
    const asked = () => backend.calls.some((c) => c.url.includes('00000000c0de'));
    const tab = await device.open(backend);
    expect(tab.has(LOCKED)).toBe(true);
    expect(asked()).toBe(false);
    await enter(tab, '2468');
    expect(tab.has(LOCKED)).toBe(false);
    while (!asked()) await settle(); // as long as it takes: the time-out of the test is the limit
  });

  it('three wrong codes, a reload, two more: signed out, the mail stays closed on the device', async () => {
    const backend = new Backend();
    await signedInBefore(backend);
    await lock().enable('2468');
    const tab = await device.open(backend);
    for (const code of ['0000', '1111', '2222']) await enter(tab, code);
    expect(tab.has(LOCKED)).toBe(true);
    await tab.unmount();
    const again = await device.open(backend);
    expect(again.el.querySelector('[role="alert"]')?.textContent).toContain('2 tries left');
    await enter(again, '3333');
    expect(again.has(LOCKED)).toBe(true);
    await enter(again, '4444');
    expect(again.has(FORM)).toBe(true);
    expect(again.log).not.toContain('wipe');
    expect(device.idb.rows(RECORDS).size).toBe(0);
    // A new sign-in starts with five tries again.
    const state = await device.leaveToSignIn(again);
    await device.open(backend, { path: `/auth/callback?code=twc_2&state=${encodeURIComponent(state)}` });
    expect(lock().wrongCodes()).toBe(0);
  });

  it('the right code clears the count; a page closed during the check has used up its try', async () => {
    await lock().enable('2468');
    expect(lock().countWrong()).toBe(1);
    expect(lock().countWrong()).toBe(2);
    expect(lock().wrongCodes()).toBe(2);
    lock().clearWrong();
    expect(lock().wrongCodes()).toBe(0);
    lock().countWrong();
    await lock().enable('1357');
    expect(lock().wrongCodes()).toBe(0);
  });
});
