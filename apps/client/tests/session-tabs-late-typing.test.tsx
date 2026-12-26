// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P20-R2-1: what is changed in the first tab after a takeover's save began and before that tab closes is not lost: it is
// in the other tab's draft, or still in the first tab's editor. A save is a snapshot; the composer stays writable during it.
import { act } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerIdentity } from '../src/session/handshake';
import { ServerAddressStore, endpointFor, parseServerAddress } from '../src/session/serverAddress';
import { beginSignIn } from '../src/session/signIn';
import * as web from '../src/platform/web';
import { Backend, Device, PAGE, SERVER, type Tab, loadChunks, settle, turns } from './session-support';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let live: ((u: string) => void) | null = null;
let inject = false;
vi.mock('../src/platform/web', async (orig) => {
  const m = await orig<typeof web>();
  return { ...m, createWebAdapter: (s: never) => {
    const a = m.createWebAdapter(s);
    if (!inject) return a;
    inject = false;
    // What a shell does: callbacks are delivered to the running page.
    return { ...a, onAuthCallback: (fn: (u: string) => void) => { live = fn; return a.onAuthCallback(fn); } };
  } };
});
const past = async (ms: number) => {
  for (let i = 0; i < 20; i++) await act(async () => { await vi.advanceTimersByTimeAsync(ms / 20); await turns(2); });
  await settle();
};
let device: Device; let backend: Backend;
beforeAll(loadChunks);
beforeEach(async () => {
  localStorage.clear(); sessionStorage.clear();
  new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
  device = new Device(); device.install(); backend = new Backend();
  await device.seedMail();
  await (await device.signIn(backend)).unmount();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(async () => { vi.useRealTimers(); await device.dispose(); });
const open = async (path = '/') => { const t = await device.open(backend, { path, settle: false }); await past(1000); return t; };
const callback = async () => {
  const address = parseServerAddress(SERVER);
  const server = { instanceId: SERVER, address, endpoint: endpointFor(address, PAGE) } as unknown as ServerIdentity;
  let url = '';
  await beginSignIn(server, { pending: sessionStorage, openSystemBrowser: async (u) => void (url = u), redirectUri: `${PAGE}/auth/callback`, device: { id: 'dev-1', platform: 'web' } });
  return `/auth/callback?code=twc_2&state=${encodeURIComponent(new URL(url).searchParams.get('state') ?? '')}`;
};
/** Delays the code exchange and fails it. */
const slowExchange = (ms: number) => {
  const real = backend.fetch;
  (backend as { fetch: typeof fetch }).fetch = (async (i: RequestInfo | URL, o?: RequestInit) => {
    if (typeof o?.body === 'string' && o.body.includes('twc_2')) {
      await new Promise((r) => { setTimeout(r, ms); });
      throw new TypeError('Failed to fetch');
    }
    return real(i, o);
  }) as typeof fetch;
};
/** Types more, unless the first tab no longer takes text (closed or locked: nothing can be lost then). */
const typeMore = async (a: Tab): Promise<string> => {
  const box = a.el.querySelector<HTMLTextAreaElement>('#composer-body');
  if (!box || box.readOnly || box.disabled || box.closest('[inert]')) return 'ilk';
  await a.type('#composer-body', 'ilk ve sonra');
  return 'ilk ve sonra';
};
/** The text is in the other tab's draft, or still in the first tab's editor. */
const expectKept = async (a: Tab, b: Tab, text: string) => {
  const editor = a.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value;
  if (editor !== undefined) expect(editor).toContain(text);
  else expect((await b.client.call('listDrafts'))[0]?.body).toContain(text);
};
describe('P20-R2-1', () => {
  it('web surface (passes): a page waiting for the code exchange shows no composer', async () => {
    const path = await callback();
    slowExchange(20_000);
    const a = await open(path);
    expect(a.has('[data-start="starting"]')).toBe(true);
    expect(a.has('[data-session="signed-in"]')).toBe(false);
    expect(a.el.querySelectorAll('button, textarea, input')).toHaveLength(0);
  });
  it('synthetic surface (live callback AND a second tab; no shipped surface has both): text typed during the code exchange is not lost', async () => {
    slowExchange(1500);
    inject = true;
    const a = await open();
    const b = await open();
    await a.click('New message');
    await a.type('#composer-body', 'ilk');
    const path = await callback();
    await act(async () => live?.(`${PAGE}${path}`));
    await b.click('Use here');
    await past(200);
    const text = await typeMore(a);
    await past(5000);
    await expectKept(a, b, text);
  });
  it('web surface (reachable): text typed while the takeover save is on its way is not lost', async () => {
    const a = await open();
    const b = await open();
    await a.click('New message');
    await a.type('#composer-body', 'ilk');
    const real = a.client.call.bind(a.client) as (...x: unknown[]) => Promise<unknown>;
    vi.spyOn(a.client, 'call').mockImplementation(((m: string, ...x: unknown[]) => (m === 'saveDraft'
      ? new Promise((res) => { setTimeout(() => res(real(m, ...x)), 1500); }) : real(m, ...x))) as never);
    await b.click('Use here');
    await past(200);
    const text = await typeMore(a);
    await past(6000);
    await expectKept(a, b, text);
  });
  /** Every draft save of the tab takes `ms`. */
  const slowSaves = (a: Tab, ms: number) => {
    const real = a.client.call.bind(a.client) as (...x: unknown[]) => Promise<unknown>;
    return vi.spyOn(a.client, 'call').mockImplementation(((m: string, ...x: unknown[]) => (m === 'saveDraft'
      ? new Promise((res) => { setTimeout(() => res(real(m, ...x)), ms); }) : real(m, ...x))) as never);
  };
  it('text typed during the save, and again during the save after it, is all in the other tab', async () => {
    const a = await open();
    const b = await open();
    await a.click('New message');
    await a.type('#composer-body', 'bir');
    slowSaves(a, 1500);
    await b.click('Use here');
    await past(1400);
    await a.type('#composer-body', 'bir iki');
    await past(1500);
    expect(a.has('#composer-body')).toBe(true);
    await a.type('#composer-body', 'bir iki üç');
    await a.type('#composer-subject', 'Çğış 東京');
    await past(4000);
    expect(b.has('[data-session="signed-in"]')).toBe(true);
    expect(await b.client.call('listDrafts')).toMatchObject([{ subject: 'Çğış 東京', body: expect.stringContaining('bir iki üç') }]);
  });
  it('rich text the editor has not reported yet is in the other tab, also when written during the save', async () => {
    const a = await open();
    const b = await open();
    await a.click('New message');
    await act(async () => a.el.querySelector<HTMLElement>('[data-action="format-more"]')?.click());
    await act(async () => a.el.querySelector<HTMLElement>('[data-action="format-rich"]')?.click());
    await vi.waitFor(async () => {
      await settle();
      expect(a.has('[data-editor="ready"]')).toBe(true);
    });
    const write = (text: string) => act(async () => {
      const ev = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: { getData: (t: string) => (t === 'text/plain' ? text : ''), files: [] } });
      a.el.querySelector('#composer-body')?.dispatchEvent(ev);
    });
    await write('zengin');
    slowSaves(a, 1500);
    await b.click('Use here');
    await past(1450);
    await write(' ve sonra');
    await past(5000);
    expect(b.has('[data-session="signed-in"]')).toBe(true);
    expect((await b.client.call('listDrafts'))[0]?.html).toContain('zengin ve sonra');
  });
  it('a file still being read when the text is saved is attached in the other tab', async () => {
    const a = await open();
    const b = await open();
    await a.click('New message');
    await a.type('#composer-body', 'Ek geliyor');
    slowSaves(a, 1000);
    await b.click('Use here');
    await past(200);
    const file = { name: 'rapor.pdf', type: 'application/pdf', size: 3, arrayBuffer: () => new Promise((res) => {
      setTimeout(() => res(new Uint8Array([1, 2, 3]).buffer), 2000);
    }) };
    await act(async () => {
      const input = a.el.querySelector<HTMLInputElement>('#composer-attach');
      Object.defineProperty(input, 'files', { value: [file], configurable: true });
      input?.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await past(6000);
    expect(b.has('[data-session="signed-in"]')).toBe(true);
    expect((await b.client.call('listDrafts'))[0]?.attachments).toMatchObject([{ name: 'rapor.pdf', size: 3 }]);
  });
});
