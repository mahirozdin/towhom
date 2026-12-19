// SPDX-License-Identifier: AGPL-3.0-only
// P6.13 regression (P6 phase review): two server checks on the sign-in screen overlap. The address the device remembers
// must be the one of the latest check: a stale handshake for server A that answers after the check for server B
// started (or finished) must not overwrite B with A, and must not save A when B was refused. Re-verification
// (`remember: false`) never saves and never supersedes the user's check.
import { describe, expect, it } from 'vitest';
import { API_VERSION } from '../src/generated/api';
import { ServerNotRemembered, connectToServer } from '../src/session/connect';
import { HandshakeError, apiMinor } from '../src/session/handshake';
import { SERVER_ADDRESS_KEY, ServerAddressStore, type KeyValueStorage } from '../src/session/serverAddress';

const PAGE = 'https://app.towhom.example';
const MINOR = apiMinor(API_VERSION) ?? 'x';
const caps = { instance: { name: 'Acme Mail', official: false }, api: { current: API_VERSION, supported: [MINOR] }, features: [], push: { web_push: false, mobile: 'none' } };

class MemoryStorage implements KeyValueStorage {
  readonly map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

/** A fetch whose answers are released by hand, per requested host. */
function gatedServer() {
  const gates = new Map<string, (ok: boolean) => void>();
  const fetchFn = ((input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return new Promise<Response>((resolve) => {
      gates.set(url.host, (ok) =>
        resolve(ok ? new Response(JSON.stringify(caps), { status: 200 }) : new Response('<!doctype html><title>Hi</title>', { status: 200 })),
      );
    });
  }) as typeof fetch;
  const release = async (host: string, ok = true) => {
    for (let i = 0; i < 20 && !gates.has(host); i++) await Promise.resolve();
    const g = gates.get(host);
    if (!g) throw new Error(`no request for ${host}`);
    g(ok);
  };
  return { fetchFn, release };
}

function setup() {
  const storage = new MemoryStorage();
  const store = new ServerAddressStore(storage);
  const { fetchFn, release } = gatedServer();
  const connect = (input: string, remember?: boolean) =>
    connectToServer(input, { store, pageOrigin: PAGE, official: 'https://official.example', fetch: fetchFn, ...(remember === undefined ? {} : { remember }) });
  return { storage, store, connect, release, fetchFn, saved: () => storage.getItem(SERVER_ADDRESS_KEY) };
}

describe('connectToServer remembers only the latest handshake (P6.13)', () => {
  it('A answering after B succeeded does not overwrite B', async () => {
    const t = setup();
    const a = t.connect('a.example.org');
    const b = t.connect('b.example.org');
    await t.release('b.example.org');
    await expect(b).resolves.toMatchObject({ instanceId: 'https://b.example.org' });
    expect(t.saved()).toBe('https://b.example.org');
    await t.release('a.example.org');
    await expect(a).resolves.toMatchObject({ instanceId: 'https://a.example.org' });
    expect(t.saved()).toBe('https://b.example.org');
  });

  it('A answering before B finishes is not saved; B is', async () => {
    const t = setup();
    const a = t.connect('a.example.org');
    const b = t.connect('b.example.org');
    await t.release('a.example.org');
    await a;
    expect(t.saved()).toBeNull();
    await t.release('b.example.org');
    await b;
    expect(t.saved()).toBe('https://b.example.org');
  });

  it('A is not saved when the newer check for B is refused', async () => {
    const t = setup();
    t.storage.setItem(SERVER_ADDRESS_KEY, 'https://old.example.org');
    const a = t.connect('a.example.org');
    const b = t.connect('b.example.org');
    await t.release('b.example.org', false);
    await expect(b).rejects.toBeInstanceOf(HandshakeError);
    await t.release('a.example.org');
    await a;
    expect(t.saved()).toBe('https://old.example.org');
  });

  it('a stale handshake for the official backend does not forget the newer custom server', async () => {
    const t = setup();
    const o = t.connect('');
    const c = t.connect('custom.example.org');
    await t.release('custom.example.org');
    await c;
    expect(t.saved()).toBe('https://custom.example.org');
    await t.release('official.example');
    await expect(o).resolves.toMatchObject({ official: false, instanceId: 'https://official.example' });
    expect(t.saved()).toBe('https://custom.example.org');
  });

  it('a re-verification (remember: false) neither saves nor cancels the user check', async () => {
    const t = setup();
    const a = t.connect('a.example.org');
    const v = t.connect('b.example.org', false);
    await t.release('b.example.org');
    await v;
    expect(t.saved()).toBeNull();
    await t.release('a.example.org');
    await a;
    expect(t.saved()).toBe('https://a.example.org');
  });

  it('a single check still remembers its address', async () => {
    const t = setup();
    const a = t.connect('a.example.org');
    await t.release('a.example.org');
    await a;
    expect(t.saved()).toBe('https://a.example.org');
  });
});

/**
 * P16 review r1 (P16-R3-2): the surface keeps the origin (Electron: the page CSP file) before the address is saved.
 * Whatever the surface kept last must be the saved address, also when a newer check starts while that commit is
 * pending: otherwise a restart loads one server while the shell admits another.
 */
describe('the saved address follows the server the surface kept last (P16 review r1)', () => {
  function shellSetup() {
    const t = setup();
    const kept: (string | null)[] = [];
    const pending: { origin: string | null; finish: (ok: boolean) => void }[] = [];
    const remembered = (origin: string | null) =>
      new Promise<void>((resolve, reject) => {
        pending.push({
          origin,
          finish: (ok) => {
            if (ok) {
              kept.push(origin);
              resolve();
            } else reject(new Error('locked'));
          },
        });
      });
    const connect = (input: string) =>
      connectToServer(input, { store: t.store, pageOrigin: PAGE, official: 'https://official.example', fetch: t.fetchFn, remembered });
    const settle = async (origin: string, ok = true) => {
      for (let i = 0; i < 50 && !pending.some((p) => p.origin === origin); i++) await Promise.resolve();
      const i = pending.findIndex((p) => p.origin === origin);
      if (i < 0) throw new Error(`no commit for ${origin}`);
      pending.splice(i, 1).forEach((p) => p.finish(ok));
    };
    return { ...t, connect, kept, pending, settle };
  }

  it('a newer check that fails while the shell commit of B is pending: B is saved, as the shell kept it', async () => {
    const t = shellSetup();
    t.storage.setItem(SERVER_ADDRESS_KEY, 'https://a.example.org');
    const b = t.connect('b.example.org');
    await t.release('b.example.org');
    for (let i = 0; i < 50 && t.pending.length === 0; i++) await Promise.resolve();
    expect(t.pending.map((p) => p.origin)).toEqual(['https://b.example.org']);
    const c = t.connect('c.example.org');
    await t.release('c.example.org', false);
    await expect(c).rejects.toBeInstanceOf(HandshakeError);
    await t.settle('https://b.example.org');
    await b;
    expect(t.kept).toEqual(['https://b.example.org']);
    expect(t.saved()).toBe('https://b.example.org');
  });

  it('a newer check that passes while B is being kept: the shell keeps C after B and C is saved', async () => {
    const t = shellSetup();
    const b = t.connect('b.example.org');
    await t.release('b.example.org');
    for (let i = 0; i < 50 && t.pending.length === 0; i++) await Promise.resolve();
    const c = t.connect('c.example.org');
    await t.release('c.example.org');
    await t.settle('https://b.example.org');
    await b;
    await t.settle('https://c.example.org');
    await c;
    expect(t.kept.at(-1)).toBe('https://c.example.org');
    expect(t.saved()).toBe('https://c.example.org');
  });

  it('a shell that cannot keep the newer server: the saved address stays the one the shell kept', async () => {
    const t = shellSetup();
    const b = t.connect('b.example.org');
    await t.release('b.example.org');
    for (let i = 0; i < 50 && t.pending.length === 0; i++) await Promise.resolve();
    const c = t.connect('c.example.org');
    await t.release('c.example.org');
    await t.settle('https://b.example.org');
    await b;
    await t.settle('https://c.example.org', false);
    await expect(c).rejects.toBeInstanceOf(ServerNotRemembered);
    expect(t.kept).toEqual(['https://b.example.org']);
    expect(t.saved()).toBe('https://b.example.org');
  });
});
