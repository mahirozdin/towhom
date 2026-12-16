// SPDX-License-Identifier: AGPL-3.0-only
// P6.16 regression (P6 phase review): two tabs on the same origin share one localStorage but each has its own
// ServerAddressStore. The address the device remembers must be the one of the latest remembering check across both
// tabs: a slow handshake for server A in tab 1 must not overwrite server B that tab 2 connected after A's check
// started, and a re-verification in another tab (`remember: false`) must not cancel the user's check.
import { describe, expect, it } from 'vitest';
import { API_VERSION } from '../src/generated/api';
import { connectToServer } from '../src/session/connect';
import { apiMinor } from '../src/session/handshake';
import { SERVER_ADDRESS_KEY, SERVER_CHECK_KEY, ServerAddressStore, type KeyValueStorage } from '../src/session/serverAddress';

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

/** Storage that keeps the address but refuses every other key (e.g. a shell preference store with a fixed schema). */
class AddressOnlyStorage extends MemoryStorage {
  override setItem(k: string, v: string) {
    if (k !== SERVER_ADDRESS_KEY) throw new Error('quota');
    super.setItem(k, v);
  }
  override getItem(k: string) {
    if (k !== SERVER_ADDRESS_KEY) throw new Error('blocked');
    return super.getItem(k);
  }
}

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

function twoTabs(storage: MemoryStorage = new MemoryStorage()) {
  const { fetchFn, release } = gatedServer();
  const tab = (store: ServerAddressStore) => (input: string, remember?: boolean) =>
    connectToServer(input, { store, pageOrigin: PAGE, official: 'https://official.example', fetch: fetchFn, ...(remember === undefined ? {} : { remember }) });
  return {
    storage,
    tab1: tab(new ServerAddressStore(storage)),
    tab2: tab(new ServerAddressStore(storage)),
    release,
    saved: () => storage.map.get(SERVER_ADDRESS_KEY) ?? null,
  };
}

describe('connectToServer across tabs sharing one storage (P6.16)', () => {
  it('a slow check for A in tab 1 does not overwrite B connected in tab 2', async () => {
    const t = twoTabs();
    const a = t.tab1('a.example.org');
    const b = t.tab2('b.example.org');
    await t.release('b.example.org');
    await b;
    expect(t.saved()).toBe('https://b.example.org');
    await t.release('a.example.org');
    await expect(a).resolves.toMatchObject({ instanceId: 'https://a.example.org' });
    expect(t.saved()).toBe('https://b.example.org');
    expect(t.storage.map.has(SERVER_CHECK_KEY)).toBe(false);
  });

  it('A answering before the newer check in the other tab finishes is not saved; B is', async () => {
    const t = twoTabs();
    const a = t.tab1('a.example.org');
    const b = t.tab2('b.example.org');
    await t.release('a.example.org');
    await a;
    expect(t.saved()).toBeNull();
    await t.release('b.example.org');
    await b;
    expect(t.saved()).toBe('https://b.example.org');
  });

  it('a check started later in tab 1 still wins over an older one in tab 2', async () => {
    const t = twoTabs();
    const b = t.tab2('b.example.org');
    const a = t.tab1('a.example.org');
    await t.release('a.example.org');
    await a;
    expect(t.saved()).toBe('https://a.example.org');
    await t.release('b.example.org');
    await b;
    expect(t.saved()).toBe('https://a.example.org');
  });

  it('a re-verification in another tab neither saves nor cancels the user check', async () => {
    const t = twoTabs();
    const a = t.tab1('a.example.org');
    const v = t.tab2('b.example.org', false);
    await t.release('b.example.org');
    await v;
    expect(t.saved()).toBeNull();
    await t.release('a.example.org');
    await a;
    expect(t.saved()).toBe('https://a.example.org');
  });

  it('with no shared check slot the same-tab ordering still holds and a single check saves', async () => {
    const t = twoTabs(new AddressOnlyStorage());
    const a = t.tab1('a.example.org');
    const b = t.tab1('b.example.org');
    await t.release('b.example.org');
    await b;
    await t.release('a.example.org');
    await a;
    expect(t.saved()).toBe('https://b.example.org');
  });
});
