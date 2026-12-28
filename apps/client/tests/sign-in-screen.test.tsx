// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.06a — the sign-in screen in use (docs/development/live-mvp/p22-design.md, ADR-0035). Expected values from the
// specification:
//   * the official cloud and a server this device verified before: one click runs the handshake, then the browser opens;
//   * the build's own server, self-hosted and new to this device: it is shown first with the field for its setup code;
//   * a failed check opens the address form with the error and the typed address; a changed address opens no browser;
//   * the setup code of a remembered server is behind a button, and the official cloud never has one;
//   * P22.37: the server a web page comes from is asked when the screen opens: nothing about the cloud before it said so, its
//     name and the setup code after, its host when it does not answer;
//   * an expired session says that the mail is locked, without a number; data goes only after a question.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignInScreen, type SignInScreenProps } from '../src/features/signin/SignInScreen';
import { API_VERSION } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { connectToServer } from '../src/session/connect';
import { HandshakeError, type ServerIdentity, apiMinor } from '../src/session/handshake';
import { DEFAULT_SERVER_KEY, SERVER_ADDRESS_KEY, ServerAddressStore } from '../src/session/serverAddress';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const identity = (address: string, name: string, official = false): Promise<ServerIdentity> => connectToServer(address, {
  store: new ServerAddressStore(undefined), pageOrigin: 'https://app.towhom.example',
  fetch: () => Promise.resolve(new Response(JSON.stringify({
    instance: { name, official }, api: { current: API_VERSION, supported: [apiMinor(API_VERSION)] }, features: [], push: { web_push: false, mobile: 'none' },
  }))),
});

let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

async function mount(over: Partial<SignInScreenProps> = {}) {
  const calls: { input: string; resolve(s: ServerIdentity): void; reject(e: unknown): void }[] = [];
  const signIn = vi.fn();
  const el = document.createElement('div');
  host = el;
  document.body.append(el);
  root = createRoot(el);
  const connect = (input: string) => new Promise<ServerIdentity>((resolve, reject) => { calls.push({ input, resolve, reject }); });
  const draw = (more: Partial<SignInScreenProps> = {}) => act(async () => root?.render(
    <I18nProvider locale="en"><SignInScreen initialAddress="" connect={connect} signIn={signIn} {...over} {...more} /></I18nProvider>));
  await draw();
  const find = <T extends HTMLElement>(selector: string) => el.querySelector<T>(selector);
  const press = (selector: string) => act(async () => {
    const x = find(selector);
    if (!x) throw new Error(`no ${selector} in ${el.innerHTML}`);
    x.click();
  });
  const type = (selector: string, value: string) => act(async () => {
    const i = find<HTMLInputElement>(selector);
    if (!i) throw new Error(`no ${selector}`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(i, value);
    i.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const settle = (f: () => void) => act(async () => { f(); await Promise.resolve(); });
  return { el, calls, signIn, find, press, type, settle, draw, step: () => find('.signin')?.dataset['signin'] };
}

const GO = '[data-action="signin-continue"]';
const FIELD = '#signin-server-address';
const CODE = '#signin-setup-code';

describe('one click to the browser (P22.06)', () => {
  it('the official cloud: the handshake, then the sign-in with its answer', async () => {
    const s = await mount();
    expect(s.el.textContent).toContain('Official ToWhom cloud');
    expect(s.find(FIELD)).toBeNull();
    await s.press('[data-signin="public-computer"]');
    await s.press(GO);
    expect(s.calls.map((c) => c.input)).toEqual(['']);
    expect(s.signIn).not.toHaveBeenCalled();
    await s.press(GO); // a second press while it checks starts nothing
    expect(s.calls).toHaveLength(1);
    const official = await identity('', 'ToWhom', true);
    await s.settle(() => s.calls[0]?.resolve(official));
    expect(s.signIn.mock.calls).toEqual([[official, { publicComputer: true }]]);
    expect(s.find(CODE)).toBeNull();
    expect(s.find('[data-action="setup-code"]')).toBeNull();
  });

  it('a server verified on this device before', async () => {
    const s = await mount({ initialAddress: 'https://mail.example.org' });
    expect(s.find('.signin-server')?.textContent).toContain('mail.example.org');
    expect(s.el.textContent).not.toContain('Official');
    await s.press(GO);
    const server = await identity('https://mail.example.org', 'Kuzey Atölye');
    await s.settle(() => s.calls[0]?.resolve(server));
    expect(s.signIn.mock.calls).toEqual([[server, { publicComputer: false }]]);
  });

  it('the build\'s own server, self-hosted and new here, is shown first with its setup code; the next time it is one click', async () => {
    const s = await mount();
    await s.press(GO);
    const server = await identity('', 'Kuzey Atölye');
    await s.settle(() => s.calls[0]?.resolve(server));
    expect(s.signIn).not.toHaveBeenCalled();
    expect(s.el.textContent).toContain('Self-hosted server: Kuzey Atölye');
    await s.type(CODE, ' twb_1 ');
    await s.press(GO);
    expect(s.signIn.mock.calls).toEqual([[server, { publicComputer: false, bootstrapCode: 'twb_1' }]]);
    await act(async () => root?.unmount());
    host?.remove();

    const t = await mount({ defaultServer: 'Kuzey Atölye' });
    expect(t.el.textContent).toContain('Self-hosted server: Kuzey Atölye');
    expect(t.el.textContent).not.toContain('Official');
    await t.press(GO);
    await t.settle(() => t.calls[0]?.resolve(server));
    expect(t.signIn).toHaveBeenCalledTimes(1);
  });

  it('"I have a setup code" on a remembered server sends the code', async () => {
    const s = await mount({ initialAddress: 'https://mail.example.org' });
    expect(s.find(CODE)).toBeNull();
    await s.press('[data-action="setup-code"]');
    await s.type(CODE, 'twb_2');
    await s.press(GO);
    const server = await identity('https://mail.example.org', 'Posta');
    await s.settle(() => s.calls[0]?.resolve(server));
    expect(s.signIn.mock.calls).toEqual([[server, { publicComputer: false, bootstrapCode: 'twb_2' }]]);
  });

  it('a failed check opens the form with the error under the field and the address kept', async () => {
    const s = await mount({ initialAddress: 'https://mail.example.org' });
    await s.press(GO);
    await s.settle(() => s.calls[0]?.reject(new HandshakeError('incompatible', 'x')));
    const field = s.find<HTMLInputElement>(FIELD);
    expect(field?.value).toBe('https://mail.example.org');
    expect(document.getElementById(field?.getAttribute('aria-describedby') ?? '')?.textContent).toContain('API version');
    expect(document.activeElement).toBe(field);
    expect(s.signIn).not.toHaveBeenCalled();
    expect(s.find(GO)).toBeNull();
  });

  it('a server changed while it is checked opens no browser', async () => {
    const s = await mount();
    await s.press(GO);
    await s.press('[data-action="server-change"]');
    expect(document.activeElement).toBe(s.find(FIELD));
    const official = await identity('', 'ToWhom', true);
    await s.settle(() => s.calls[0]?.resolve(official));
    expect(s.signIn).not.toHaveBeenCalled();
    expect(s.step()).toBe('idle');
    await s.type(FIELD, 'https://new.example.org');
    await s.press('form.signin-server button');
    const own = await identity('https://new.example.org', 'Yeni');
    await s.settle(() => s.calls[1]?.resolve(own));
    expect(s.signIn).not.toHaveBeenCalled();
    expect(s.find(CODE)).not.toBeNull();
    expect(document.activeElement).toBe(s.find(GO));
  });

  it('a sign-in refused in the browser says so above an active button', async () => {
    const s = await mount({ initialError: 'signin.error.denied' });
    expect(s.find('[role="alert"]')?.textContent).toContain('cancelled or refused');
    expect(s.find(FIELD)).toBeNull();
    await s.press(GO);
    expect(s.calls).toHaveLength(1);
  });
});

describe('the server a web page comes from (P22.37, live-1)', () => {
  const own = (over: Partial<SignInScreenProps> = {}) => {
    const answer: { resolve(s: ServerIdentity): void; reject(e: unknown): void }[] = [];
    const ask = vi.fn<(signal: AbortSignal) => Promise<ServerIdentity>>(() => new Promise((resolve, reject) => { answer.push({ resolve, reject }); }));
    return { answer, ask, props: { own: { host: 'app.towhom.example', ask }, ...over } satisfies Partial<SignInScreenProps> };
  };
  const server = (s: Awaited<ReturnType<typeof mount>>) => s.find('.signin-server')?.textContent ?? '';

  it('is not called the official cloud before it answered; then it has its name, its host and the field for the setup code', async () => {
    const o = own();
    const s = await mount(o.props);
    expect(server(s)).toContain('app.towhom.example');
    expect(s.el.innerHTML).not.toMatch(/official/i);
    expect(s.find(CODE)).toBeNull();
    const kuzey = await identity('', 'Kuzey Atölye');
    await s.settle(() => o.answer[0]?.resolve(kuzey));
    expect(server(s)).toContain('Self-hosted server: Kuzey Atölye');
    expect(server(s)).toContain('app.towhom.example');
    expect(s.el.innerHTML).not.toMatch(/official/i);
    // it was shown first (ADR-0035), so Continue checks it once more and goes on
    await s.type(CODE, 'twb_3');
    await s.press(GO);
    expect(s.calls.map((c) => c.input)).toEqual(['']);
    await s.settle(() => s.calls[0]?.resolve(kuzey));
    expect(s.signIn.mock.calls).toEqual([[kuzey, { publicComputer: false, bootstrapCode: 'twb_3' }]]);
  });

  it('the official cloud says so once it answered', async () => {
    const o = own();
    const s = await mount(o.props);
    const cloud = await identity('', 'ToWhom', true);
    await s.settle(() => o.answer[0]?.resolve(cloud));
    expect(server(s)).toContain('Official ToWhom cloud');
    expect(s.find(CODE)).toBeNull();
  });

  it('without an answer it is called by its host, and Continue still checks it', async () => {
    const o = own();
    const s = await mount(o.props);
    await s.settle(() => o.answer[0]?.reject(new HandshakeError('unreachable', 'x')));
    expect(server(s)).toBe('app.towhom.exampleChange');
    expect(s.el.innerHTML).not.toMatch(/official/i);
    expect(s.find('[role="alert"]')).toBeNull();
    await s.press(GO);
    expect(s.calls).toHaveLength(1);
  });

  it('another name than the one shown is shown first', async () => {
    const o = own();
    const s = await mount(o.props);
    const kuzey = await identity('', 'Kuzey Atölye');
    await s.settle(() => o.answer[0]?.resolve(kuzey));
    await s.press(GO);
    const other = await identity('', 'Güney');
    await s.settle(() => s.calls[0]?.resolve(other));
    expect(s.signIn).not.toHaveBeenCalled();
    expect(server(s)).toContain('Güney');
  });

  it('the address form says what an empty address means here', async () => {
    const o = own();
    const s = await mount(o.props);
    const kuzey = await identity('', 'Kuzey Atölye');
    await s.settle(() => o.answer[0]?.resolve(kuzey));
    await s.press('[data-action="server-change"]');
    expect(s.find<HTMLInputElement>(FIELD)?.placeholder).toBe('Self-hosted server: Kuzey Atölye');
    expect(s.find('form.signin-server')?.textContent).toContain('Leave empty for Kuzey Atölye');
    expect(s.el.innerHTML).not.toMatch(/official/i);
  });

  it('nothing is asked where another server or a known one is chosen (I-12), and the question ends with the screen', async () => {
    const a = own({ initialAddress: 'https://mail.example.org' });
    await mount(a.props);
    expect(a.ask).not.toHaveBeenCalled();
    await act(async () => root?.unmount());
    host?.remove();
    const b = own({ defaultServer: 'Kuzey Atölye' });
    await mount(b.props);
    expect(b.ask).not.toHaveBeenCalled();
    await act(async () => root?.unmount());
    host?.remove();
    const c = own();
    await mount(c.props);
    expect(c.ask).toHaveBeenCalledTimes(1);
    const signal = c.ask.mock.calls[0]?.[0] as AbortSignal;
    expect(signal.aborted).toBe(false);
    await act(async () => root?.unmount());
    expect(signal.aborted).toBe(true);
  });
});

describe('the build\'s own server on this device', () => {
  it('is kept by name, apart from the address, and forgotten when it becomes the official cloud', () => {
    localStorage.clear();
    const store = new ServerAddressStore(localStorage);
    expect(store.defaultServer()).toBeNull();
    store.saveDefaultServer('Kuzey Atölye');
    expect(store.defaultServer()).toBe('Kuzey Atölye');
    expect(localStorage.getItem(SERVER_ADDRESS_KEY)).toBeNull();
    store.saveDefaultServer(null);
    expect(localStorage.getItem(DEFAULT_SERVER_KEY)).toBeNull();
    const blocked = new ServerAddressStore({ getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); }, removeItem: () => { throw new Error('x'); } });
    blocked.saveDefaultServer('a');
    expect(blocked.defaultServer()).toBeNull();
  });
});

describe('after a session (P22.06)', () => {
  it('an expired one: the mail is locked, not deleted, and no number is given', async () => {
    const s = await mount({ notice: 'signin.expired.body', leftBehind: true, removeLocalData: async () => true });
    expect(s.find('h1')?.textContent).toBe('Sign in again');
    expect(s.el.textContent).toContain('locked on this device');
    expect(s.el.textContent).not.toMatch(/\d|deleted/);
  });

  it('after an expired session a public computer can still be chosen, and the choice is sent (P12.07)', async () => {
    const s = await mount({ notice: 'signin.expired.body', leftBehind: true, removeLocalData: async () => true });
    expect(s.find<HTMLInputElement>('[data-signin="public-computer"]')?.checked).toBe(false);
    await s.press('[data-signin="public-computer"]');
    await s.press(GO);
    const official = await identity('', 'ToWhom', true);
    await s.settle(() => s.calls[0]?.resolve(official));
    expect(s.signIn.mock.calls).toEqual([[official, { publicComputer: true }]]);
  });

  it('data is removed only after the question: the focus starts on "Keep it", Escape keeps it', async () => {
    const remove = vi.fn(async () => true);
    const s = await mount({ notice: 'signin.expired.body', leftBehind: true, removeLocalData: remove });
    const open = '[data-action="local-data-remove"]';
    s.find(open)?.focus();
    await s.press(open);
    expect(s.find('[role="alertdialog"]')?.textContent).toContain('drafts and mail not sent yet');
    expect(document.activeElement?.textContent).toBe('Keep it');
    await act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(s.find('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(s.find(open));
    expect(remove).not.toHaveBeenCalled();
    await s.press(open);
    await s.press('[data-action="local-data-remove-confirm"]');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(s.find('[data-left-behind="done"]')?.textContent).toContain('was removed');
    expect(document.activeElement).not.toBe(document.body);
  });
});
