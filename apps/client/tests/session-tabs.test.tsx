// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P20.03b: one active tab per origin (ADR-0029). Expected behaviour (docs/development/live-mvp/p20-trust.md): the first
// tab holds a Web Lock for its life and is the only one that reads the session record, refreshes and opens the store; a
// second tab says so and offers "Use here"; the first then saves the open composer, closes the store and lets go; one
// that does not answer within 3 s loses the lock; one that cannot save what is being written keeps the session, and the
// asking tab says so, also when the save is only slow (P20 review r1, r2); when the asking tab gives up just as that save
// ends, one of the two tabs still has the mail (P20.16); the same when the asking tab is closed or crashes (no word)
// or its app unmounts (`withdrawn`) meanwhile (P20.22); a mailbox-connect redirect never takes over; without Web Locks the
// app runs as a single window.
import { act } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerIdentity } from '../src/session/handshake';
import { ServerAddressStore, endpointFor, parseServerAddress } from '../src/session/serverAddress';
import { beginSignIn } from '../src/session/signIn';
import { Backend, Device, ORG, PAGE, SERVER, SUBJECT, type Tab, loadChunks, settle, turns } from './session-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ELSEWHERE = '[data-start="elsewhere"]';
const SIGNED_IN = '[data-session="signed-in"]';
/** Moves the clock, letting the work it starts finish. */
const past = async (ms: number) => {
  for (let i = 0; i < 20; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms / 20);
      await turns(2);
    });
  }
  await settle();
};

let device: Device;
let backend: Backend;

beforeAll(loadChunks);

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
  device = new Device();
  device.install();
  backend = new Backend();
  await device.seedMail();
  await (await device.signIn(backend)).unmount();
  backend.calls.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  vi.useRealTimers();
  await device.dispose();
});

const open = async (path = '/', locks = true) => {
  const tab = await device.open(backend, { path, locks, settle: false });
  await past(1000);
  return tab;
};

describe('one active tab (P20.03b)', () => {
  it('two tabs refresh once in total; the second offers "Use here" and reads nothing', async () => {
    const a = await open();
    const b = await open();
    expect(a.text()).toContain(SUBJECT);
    expect(b.has(ELSEWHERE)).toBe(true);
    expect(b.has('section.signin')).toBe(false);
    expect(b.text()).toContain('ToWhom is open in another tab');
    expect(b.log).toEqual([]);
    expect(backend.refreshes).toHaveLength(1);
  });

  it('"Use here": the first tab closes the store, then the second opens it', async () => {
    const a = await open();
    const b = await open();
    await b.click('Use here');
    await past(1000);
    expect(a.log.slice(0, 2)).toEqual([`open ${ORG}`, 'close']);
    expect(a.has(ELSEWHERE)).toBe(true);
    expect(a.text()).not.toContain(SUBJECT);
    expect(b.log).toEqual([`open ${ORG}`]);
    expect(b.text()).toContain(SUBJECT);
    // The second presents the token the first one stored, and the first is quiet from now on.
    expect(backend.refreshes.map((r) => r.token)).toEqual(['twr_1', 'twr_2']);
    backend.calls.length = 0;
    await a.online();
    await past(120_000);
    expect(backend.refreshes).toEqual([]);
    // And back again.
    await a.click('Use here');
    await past(1000);
    expect(a.text()).toContain(SUBJECT);
    expect(b.has(ELSEWHERE)).toBe(true);
  });

  it.each([
    ['a finished address', 'mehmet@example.com', ['mehmet@example.com']],
    ['an address still being typed', 'zeynep@example.com, mehm', ['zeynep@example.com']],
  ])('text typed just before the takeover is a draft in the other tab (%s)', async (_name, to, saved) => {
    const a = await open();
    const b = await open();
    await a.click('New message');
    const body = 'Yarın 10:00’da görüşelim; çğıöşü 東京';
    await a.type('#composer-to', to);
    await a.type('#composer-subject', 'Yarım kalan');
    await a.type('#composer-body', body);
    await b.click('Use here');
    await past(1000);
    expect(b.has(SIGNED_IN)).toBe(true);
    const drafts = await b.client.call('listDrafts');
    expect(drafts).toMatchObject([{ subject: 'Yarım kalan', to: saved, status: 'draft' }]);
    expect(drafts[0]?.body).toContain(body);
  });

  it.each(['typed', 'sent'])('a draft the first tab cannot save keeps it open, however long the other tab waits (%s)', async (when) => {
    const a = await open();
    const b = await open();
    await a.click('New message');
    await a.type('#composer-to', 'mehmet@example.com');
    await a.type('#composer-body', 'Kaydedilemeyen metin');
    const real = a.client.call.bind(a.client) as (...x: unknown[]) => Promise<unknown>;
    let refuse = (): void => undefined;
    const spy = vi.spyOn(a.client, 'call').mockImplementation(((method: string, ...args: unknown[]) => (method === 'saveDraft'
      ? new Promise((_, reject) => {
        refuse = () => reject(new Error('QuotaExceededError'));
        setTimeout(refuse, 500);
      }) : real(method, ...args))) as never);
    // A Send whose save is still on its way counts as well.
    if (when === 'sent') await a.click('Send');
    await b.click('Use here');
    await past(3000);
    expect(b.has('[data-start="unsaved"]')).toBe(true);
    expect(b.text()).toContain('could not save');
    await past(30_000);
    expect(b.has(SIGNED_IN)).toBe(false);
    expect(b.log).toEqual([]);
    expect(a.has(SIGNED_IN)).toBe(true);
    expect(a.log).not.toContain('close');
    expect(a.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toContain('Kaydedilemeyen metin');
    expect(a.text()).toContain('The draft could not be saved on this device.');
    // Once the device takes it again, the other tab gets the whole text.
    spy.mockRestore();
    await b.click('Use here');
    await past(1000);
    expect(b.has(SIGNED_IN)).toBe(true);
    expect((await b.client.call('listDrafts'))[0]?.body).toContain('Kaydedilemeyen metin');
  });

  it.each(['fails', 'succeeds'])('a save slower than the other tab waits never costs the text (it %s in the end)', async (end) => {
    const a = await open();
    const b = await open();
    await a.click('New message');
    await a.type('#composer-body', 'Ağır ağır kaydedilen metin');
    const real = a.client.call.bind(a.client) as (...x: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(a.client, 'call').mockImplementation(((method: string, ...args: unknown[]) => (method === 'saveDraft'
      ? new Promise((resolve, reject) => {
        setTimeout(() => (end === 'fails' ? reject(new Error('QuotaExceededError')) : resolve(real(method, ...args))), 15_000);
      }) : real(method, ...args))) as never);
    await b.click('Use here');
    await past(12_000);
    // Not saved yet: the first tab keeps the lock and its composer, and the other one stops waiting.
    expect(a.has(SIGNED_IN)).toBe(true);
    expect(a.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toContain('Ağır ağır kaydedilen metin');
    expect(b.has('[data-start="unsaved"]')).toBe(true);
    await past(30_000);
    // Nobody waits any more when the save settles: the first tab goes on.
    expect(a.has(SIGNED_IN)).toBe(true);
    expect(a.log).not.toContain('close');
    expect(a.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toContain('Ağır ağır kaydedilen metin');
    expect(b.log).toEqual([]);
    spy.mockRestore();
    await b.click('Use here');
    await past(1000);
    expect(b.has(SIGNED_IN)).toBe(true);
    expect((await b.client.call('listDrafts'))[0]?.body).toContain('Ağır ağır kaydedilen metin');
  });

  /** The first tab's save ends while the second one's `withdrawn` is on its way: the first closes for nobody. */
  const crossed = async (whileClosing: boolean, tabs?: { a: Tab; b: Tab }) => {
    const a = tabs?.a ?? await open();
    const b = tabs?.b ?? await open();
    await a.click('New message');
    await a.type('#composer-body', 'Tam o anda kaydedilen metin');
    const real = a.client.call.bind(a.client) as (...x: unknown[]) => Promise<unknown>;
    // P21.05: the composer also autosaves meanwhile, so more than one save can be on its way.
    const saves: (() => void)[] = [];
    const spy = vi.spyOn(a.client, 'call').mockImplementation(((method: string, ...args: unknown[]) => (method === 'saveDraft'
      ? new Promise((resolve) => { saves.push(() => resolve(real(method, ...args))); }) : real(method, ...args))) as never);
    let close = (): void => undefined;
    if (whileClosing) {
      const realClose = a.client.close.bind(a.client);
      vi.spyOn(a.client, 'close').mockImplementationOnce(() => new Promise((resolve) => { close = () => resolve(realClose()); }));
    }
    await b.click('Use here');
    await past(5000);
    device.channels.hold();
    await past(6000);
    expect(b.has('[data-start="unsaved"]')).toBe(true);
    spy.mockRestore();
    await act(async () => saves.forEach((save) => save()));
    await past(200);
    if (!tabs) expect(a.log).toContain('close');
    expect(a.has(ELSEWHERE)).toBe(true);
    expect(device.locks.holding).toBe(whileClosing);
    return { a, b, close: () => act(async () => close()) };
  };

  it.each([
    ['after the first tab let go', false],
    ['while the first tab closes its store', true],
  ])('a takeover withdrawn just as the save ends leaves the mail open in the first tab (%s)', async (_name, whileClosing) => {
    const { a, b, close } = await crossed(whileClosing);
    device.channels.flow();
    await past(200);
    await close();
    await past(1000);
    expect(a.has(SIGNED_IN)).toBe(true);
    expect(a.text()).toContain(SUBJECT);
    expect((await a.client.call('listDrafts'))[0]?.body).toContain('Tam o anda kaydedilen metin');
    expect(b.has('[data-start="unsaved"]')).toBe(true);
    expect(b.log).toEqual([]);
    // It is the active tab again: the other one can still ask for the mail.
    await b.click('Use here');
    await past(1000);
    expect(b.has(SIGNED_IN)).toBe(true);
    expect(a.has(ELSEWHERE)).toBe(true);
    expect((await b.client.call('listDrafts'))[0]?.body).toContain('Tam o anda kaydedilen metin');
  });

  it.each([
    ['after the first tab let go', false],
    ['while the first tab closes its store', true],
  ])('a second "Use here" right after the withdrawn one gets the mail, and only that tab (%s)', async (_name, whileClosing) => {
    const { a, b, close } = await crossed(whileClosing);
    await b.click('Use here');
    device.channels.flow();
    await past(200);
    await close();
    await past(2000);
    expect(b.has(SIGNED_IN)).toBe(true);
    expect(b.text()).toContain(SUBJECT);
    expect(a.has(ELSEWHERE)).toBe(true);
    expect(a.has(SIGNED_IN)).toBe(false);
  });

  /** A first tab whose session has no record on the device, and a second tab beside it. */
  const unrecorded = async (o: { publicComputer?: boolean; secure?: boolean }) => {
    vi.useRealTimers();
    await device.dispose();
    device = new Device();
    device.install();
    const a = await device.signIn(backend, o);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    expect(a.has(SIGNED_IN)).toBe(true);
    const b = await device.open(backend, { ...(o.secure === undefined ? {} : { secure: o.secure }), settle: false });
    await past(1000);
    expect(b.has(ELSEWHERE)).toBe(true);
    return { a, b };
  };
  const UNRECORDED: [string, { publicComputer?: boolean; secure?: boolean }][] = [
    ['a public computer', { publicComputer: true }],
    ['a surface that cannot keep keys', { secure: false }],
  ];

  it.each(UNRECORDED)('a takeover withdrawn just as the save ends keeps a session that is only in the first tab (%s)', async (_name, o) => {
    const { a, b } = await crossed(false, await unrecorded(o));
    device.channels.flow();
    await past(1000);
    expect(a.has(SIGNED_IN)).toBe(true);
    expect(a.has('[data-start]')).toBe(false);
    expect((await a.client.call('listDrafts'))[0]?.body).toContain('Tam o anda kaydedilen metin');
    expect(b.has('[data-start="unsaved"]')).toBe(true);
    // The session still works: it reaches the backend with its token.
    backend.calls.length = 0;
    await a.online();
    await past(1000);
    const asked = backend.calls.filter((c) => c.url.endsWith('/v1/accounts'));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((c) => c.auth?.startsWith('Bearer twa_'))).toBe(true);
  });

  it.each(UNRECORDED)('"Use here" in the first tab opens it as well when the other one never says that it gave up (%s)', async (_name, o) => {
    const { a, b } = await crossed(false, await unrecorded(o));
    await b.unmount();
    await a.click('Use here');
    device.channels.flow();
    await past(2000);
    expect(a.has(SIGNED_IN)).toBe(true);
    expect((await a.client.call('listDrafts'))[0]?.body).toContain('Tam o anda kaydedilen metin');
  });

  /** The asking tab goes away during the first tab's save: its app unmounts and says so, or the page is
   * closed or crashes, which says nothing. */
  const askerGone = async (how: 'unmounted' | 'vanished', tabs?: { a: Tab; b: Tab }) => {
    const a = tabs?.a ?? await open();
    const b = tabs?.b ?? await open();
    await a.click('New message');
    await a.type('#composer-body', 'Soran sekme gitti; çğış');
    const real = a.client.call.bind(a.client) as (...x: unknown[]) => Promise<unknown>;
    const saves: (() => void)[] = [];
    const spy = vi.spyOn(a.client, 'call').mockImplementation(((method: string, ...args: unknown[]) => (method === 'saveDraft'
      ? new Promise((resolve) => { saves.push(() => resolve(real(method, ...args))); }) : real(method, ...args))) as never);
    await b.click('Use here');
    await past(1000);
    if (how === 'vanished') b.mute();
    await b.unmount();
    expect(a.has(SIGNED_IN)).toBe(true);
    spy.mockRestore();
    await act(async () => saves.forEach((save) => save()));
    return a;
  };

  it('an asking app that unmounts while the first tab saves for it leaves the mail and the composer open there', async () => {
    const a = await askerGone('unmounted');
    await past(5000);
    expect(a.has(SIGNED_IN)).toBe(true);
    expect(a.log).not.toContain('close');
    expect(a.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toContain('Soran sekme gitti; çğış');
  });

  it('a tab that vanishes (closed or crashed) while the first one saves for it: the mail opens again in the first, which is active', async () => {
    const a = await askerGone('vanished');
    await past(5000);
    expect(a.log).toContain('close');
    expect(a.has(SIGNED_IN)).toBe(true);
    expect(a.text()).toContain(SUBJECT);
    expect((await a.client.call('listDrafts'))[0]?.body).toContain('Soran sekme gitti; çğış');
    // It holds the lock again: a new tab has to ask, and gets the mail.
    const c = await open();
    expect(c.has(ELSEWHERE)).toBe(true);
    await c.click('Use here');
    await past(3000);
    expect(c.has(SIGNED_IN)).toBe(true);
    expect(a.has(ELSEWHERE)).toBe(true);
  });

  it.each(UNRECORDED)('a tab that vanishes does not cost a session that is only in the first tab (%s)', async (_name, o) => {
    const a = await askerGone('vanished', await unrecorded(o));
    await past(5000);
    expect(a.has(SIGNED_IN)).toBe(true);
    expect((await a.client.call('listDrafts'))[0]?.body).toContain('Soran sekme gitti; çğış');
  });

  it('a tab that got the mail but whose word of it is lost keeps it', async () => {
    const a = await open();
    const b = await open();
    await b.click('Use here');
    b.mute();
    await past(5000);
    expect(b.has(SIGNED_IN)).toBe(true);
    expect(a.has(ELSEWHERE)).toBe(true);
    expect(a.has(SIGNED_IN)).toBe(false);
  });

  it('a third tab that starts in between gets the lock, and the first one drops what it kept', async () => {
    const { a } = await crossed(false, await unrecorded({ publicComputer: true }));
    const c = await device.open(backend, { settle: false });
    device.channels.flow();
    await past(2000);
    expect(c.has('section.signin')).toBe(true);
    expect(a.has(ELSEWHERE)).toBe(true);
    expect(a.has(SIGNED_IN)).toBe(false);
    expect(a.log.at(-1)).toBe('close');
  });

  it.each(UNRECORDED)('a session that is only in the first tab ends there once the other tab took over (%s)', async (_name, o) => {
    const { a, b } = await unrecorded(o);
    await b.click('Use here');
    await past(1000);
    expect(b.has('section.signin')).toBe(true);
    expect(a.has(ELSEWHERE)).toBe(true);
    expect(a.log.at(-1)).toBe('close');
    backend.calls.length = 0;
    await a.online();
    await past(700_000);
    expect(backend.calls).toEqual([]);
    await a.click('Use here');
    await past(1000);
    expect(a.has(SIGNED_IN)).toBe(false);
    expect(a.has('section.signin')).toBe(true);
  });

  it('a first tab that saved the text but cannot close its store loses the lock after 10 s', async () => {
    const a = await open();
    const b = await open();
    await a.click('New message');
    await a.type('#composer-body', 'Kaydedilen metin');
    vi.spyOn(a.client, 'close').mockImplementation(() => new Promise(() => undefined));
    await b.click('Use here');
    await past(8000);
    expect(b.has('[data-start="starting"]')).toBe(true);
    await past(4000);
    expect(b.has('[data-start]')).toBe(false);
    expect(a.has(ELSEWHERE)).toBe(true);
  });

  it('a first tab that does not answer loses the lock after 3 s', async () => {
    const a = await open();
    const b = await open();
    a.mute();
    await b.click('Use here');
    await past(2900);
    expect(b.has(SIGNED_IN)).toBe(false);
    expect(b.has('[data-start="starting"]')).toBe(true);
    await past(1000);
    expect(b.has(SIGNED_IN)).toBe(true);
    // The tab that lost it stops when it wakes up.
    expect(a.has(SIGNED_IN)).toBe(false);
    expect(a.has(ELSEWHERE)).toBe(true);
    expect(a.log).toContain('close');
  });

  it('a mailbox-connect redirect in a second tab leaves the first one alone and says it can be closed', async () => {
    const a = await open();
    const b = await open('/auth/callback?account_id=01900000-0000-7000-8000-00000000acc9&state=s&result=authorized');
    expect(b.has('[data-mailbox-callback="returned"]')).toBe(true);
    expect(b.log).toEqual([]);
    expect(a.has(SIGNED_IN)).toBe(true);
    expect(a.text()).toContain(SUBJECT);
    expect(backend.refreshes).toHaveLength(1);
  });

  it('a sign-in coming back in a second tab waits for "Use here", then replaces the session', async () => {
    const a = await open();
    const address = parseServerAddress(SERVER);
    const server = { instanceId: SERVER, address, endpoint: endpointFor(address, PAGE) } as unknown as ServerIdentity;
    let authorize = '';
    await beginSignIn(server, {
      pending: sessionStorage, openSystemBrowser: async (u) => void (authorize = u),
      redirectUri: `${PAGE}/auth/callback`, device: { id: 'dev-1', platform: 'web' },
    });
    const state = new URL(authorize).searchParams.get('state') ?? '';
    const b = await open(`/auth/callback?code=twc_2&state=${encodeURIComponent(state)}`);
    expect(b.has(ELSEWHERE)).toBe(true);
    expect(backend.calls.some((c) => c.body.includes('twc_2'))).toBe(false);
    await b.click('Use here');
    await past(1000);
    expect(b.text()).toContain(SUBJECT);
    expect(backend.calls.filter((c) => c.body.includes('twc_2'))).toHaveLength(1);
    expect(a.has(ELSEWHERE)).toBe(true);
  });

  it('closing the first tab frees the lock; a reload does not see itself as another tab', async () => {
    const a = await open();
    await a.unmount();
    await past(1000);
    expect(device.locks.holding).toBe(false);
    const b = await open();
    expect(b.has(SIGNED_IN)).toBe(true);
  });

  it('without Web Locks the app runs as a single window', async () => {
    expect((await open('/', false)).has(SIGNED_IN)).toBe(true);
  });
});
