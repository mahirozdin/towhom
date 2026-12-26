// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P6.12 regression (P6 phase review): a capability handshake still in flight when the server address is edited, or
// when a newer check is started, must not decide the screen. Its late answer (identity or refusal) belongs to an
// address the user has already left, so Verified + Continue (or an error) for server A must never be shown while the
// input says server B; only the answer for the current address counts.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignInScreen } from '../src/features/signin/SignInScreen';
import { API_VERSION } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { connectToServer } from '../src/session/connect';
import { HandshakeError, type ServerIdentity, apiMinor } from '../src/session/handshake';
import { ServerAddressStore } from '../src/session/serverAddress';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = 'https://app.towhom.example';
const MINOR = apiMinor(API_VERSION) ?? 'x';

/** A real verified identity for `host`, reporting `name` (through the same handshake the app uses). */
function identity(host: string, name: string): Promise<ServerIdentity> {
  const body = { instance: { name, official: false }, api: { current: API_VERSION, supported: [MINOR] }, features: [], push: { web_push: false, mobile: 'none' } };
  return connectToServer(host, {
    store: new ServerAddressStore(undefined),
    pageOrigin: PAGE,
    fetch: () => Promise.resolve(new Response(JSON.stringify(body), { status: 200 })),
  });
}

interface Call {
  input: string;
  resolve(s: ServerIdentity): void;
  reject(e: unknown): void;
}

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

async function mount() {
  const calls: Call[] = [];
  const connect = (input: string) =>
    new Promise<ServerIdentity>((resolve, reject) => {
      calls.push({ input, resolve, reject });
    });
  const signIn = vi.fn();
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  await act(async () => {
    r.render(
      <I18nProvider locale="en">
        <SignInScreen initialAddress="" connect={connect} signIn={signIn} />
      </I18nProvider>,
    );
  });
  const el = host;
  const field = () => el.querySelector<HTMLInputElement>('#signin-server-address');
  const type = async (value: string) => {
    await act(async () => el.querySelector<HTMLElement>('[data-action="server-change"]')?.click());
    await act(async () => {
      const i = field();
      if (!i) throw new Error('missing address input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(i, value);
      i.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const check = () =>
    act(async () => {
      const b = el.querySelector<HTMLButtonElement>('form.signin-server button[type="submit"]');
      if (!b) throw new Error('missing check button');
      b.click();
    });
  const answer = (c: Call | undefined, outcome: ServerIdentity | Error) =>
    act(async () => {
      if (!c) throw new Error('no such connect call');
      if (outcome instanceof Error) c.reject(outcome);
      else c.resolve(outcome);
      await Promise.resolve();
    });
  const step = () => el.querySelector('section.signin')?.getAttribute('data-signin');
  const continueButton = () => [...el.querySelectorAll('button')].find((b) => b.textContent === 'Continue in your browser');
  return { el, calls, signIn, field, type, check, answer, step, continueButton };
}

describe('sign-in screen ignores a stale server handshake (P6.12)', () => {
  it('an answer for server A arriving after the address was edited to server B shows nothing for A', async () => {
    const s = await mount();
    const a = await identity('https://a.example.org', 'Server A');
    await s.type('https://a.example.org');
    await s.check();
    expect(s.calls.map((c) => c.input)).toEqual(['https://a.example.org']);
    expect(s.step()).toBe('checking');
    await s.type('https://b.example.org');
    expect(s.step()).toBe('idle');
    await s.answer(s.calls[0], a);
    expect(s.step()).toBe('idle');
    expect(s.field()?.value).toBe('https://b.example.org');
    expect(s.el.textContent).not.toContain('Server A');
    expect(s.continueButton()).toBeUndefined();
  });

  it('a refusal for server A arriving after the edit does not mark server B as failed', async () => {
    const s = await mount();
    await s.type('https://a.example.org');
    await s.check();
    await s.type('https://b.example.org');
    await s.answer(s.calls[0], new HandshakeError('not_towhom', 'x'));
    expect(s.step()).toBe('idle');
    expect(s.el.querySelector('[role="alert"]')).toBeNull();
    expect(s.field()?.hasAttribute('aria-invalid')).toBe(false);
  });

  it('when A answers after B was checked, only B decides — whichever finishes first', async () => {
    const [a, b] = await Promise.all([identity('https://a.example.org', 'Server A'), identity('https://b.example.org', 'Server B')]);

    // A late after B verified: B stays.
    const s = await mount();
    await s.type('https://a.example.org');
    await s.check();
    await s.type('https://b.example.org');
    await s.check();
    expect(s.calls.map((c) => c.input)).toEqual(['https://a.example.org', 'https://b.example.org']);
    await s.answer(s.calls[1], b);
    await s.answer(s.calls[0], a);
    expect(s.step()).toBe('verified');
    expect(s.el.textContent).toContain('Server B');
    expect(s.el.textContent).not.toContain('Server A');
    await act(async () => s.continueButton()?.click());
    expect(s.signIn).toHaveBeenCalledTimes(1);
    expect(s.signIn).toHaveBeenCalledWith(b, { publicComputer: false });
    await act(async () => root?.unmount());
    root = undefined;
    host?.remove();

    // A first while B is still checking: still checking, then B.
    const t = await mount();
    await t.type('https://a.example.org');
    await t.check();
    await t.type('https://b.example.org');
    await t.check();
    await t.answer(t.calls[0], a);
    expect(t.step()).toBe('checking');
    expect(t.continueButton()).toBeUndefined();
    await t.answer(t.calls[1], b);
    expect(t.step()).toBe('verified');
    expect(t.el.textContent).toContain('Server B');
  });

  it('the current check still shows its identity or its refusal', async () => {
    const s = await mount();
    await s.type('https://b.example.org');
    await s.check();
    await s.answer(s.calls[0], await identity('https://b.example.org', 'Server B'));
    expect(s.step()).toBe('verified');
    expect(s.el.textContent).toContain('Self-hosted server: Server B');
    await s.type('https://c.example.org');
    await s.check();
    await s.answer(s.calls[1], new HandshakeError('incompatible', 'x'));
    expect(s.step()).toBe('error');
    expect(s.el.querySelector('[role="alert"]')).not.toBeNull();
  });
});
