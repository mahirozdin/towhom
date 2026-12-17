// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P6 review r1: the shipped app completes product sign-in. Expected behaviour (docs/api/rest.md "Product sign-in",
// contracts/openapi.yaml `authorizeSignIn` / `requestToken`, threat model "Product login implementation"):
//
// * Continue opens the verified server's authorize URL with a platform the backend accepts (`web`, `windows`,
//   `macos`, `linux`, `ios`, `android` — never `client`), this installation's stable device ID, PKCE S256 and the
//   surface's exact redirect URI;
// * the redirect back (here: the web page reloaded on /auth/callback) is consumed once — the code leaves the address
//   bar at once —, the saved server is verified again and the code is redeemed with the verifier at
//   `POST /v1/auth/token`; the app then shows the signed-in session instead of the sign-in screen;
// * a refused login comes back to the sign-in screen with a localized message; sign-out returns there too.
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/app/App';
import { API_VERSION } from '../src/generated/api';
import { apiMinor } from '../src/session/handshake';
import { DEVICE_ID_KEY } from '../src/session/productSession';
import { ServerAddressStore, addressText, parseServerAddress } from '../src/session/serverAddress';
import { PENDING_KEY, pendingServerAddress, pkceChallenge } from '../src/session/signIn';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import { desktopPlatform } from '../src/platform/electron';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = 'https://app.towhom.example';
const SERVER = 'https://mail.example.org';
const PLATFORMS = ['web', 'windows', 'macos', 'linux', 'ios', 'android'];

interface Seen {
  url: string;
  method: string;
  body: string | undefined;
}

/** The saved server: capabilities for the handshake, /health, and the token endpoint. */
function backend(seen: Seen[], tokenStatus = 200): typeof fetch {
  const caps = {
    instance: { name: 'Example Mail', official: false },
    api: { current: API_VERSION, supported: [apiMinor(API_VERSION)] },
    features: [],
    push: { web_push: false, mobile: 'none' },
  };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
    if (url === `${SERVER}/v1/capabilities`) return new Response(JSON.stringify(caps), { status: 200 });
    if (url === `${SERVER}/health`) return new Response('{"status":"ok","provider":"fake"}', { status: 200 });
    if (url === `${SERVER}/v1/auth/token`) {
      if (tokenStatus !== 200) {
        return new Response(JSON.stringify({ error: { code: 'bad_request', message: 'invalid grant', retryable: false, request_id: 'r' } }), { status: tokenStatus });
      }
      return new Response(JSON.stringify({
        access_token: 'twa_access', token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_refresh', refresh_expires_in: 2_592_000,
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

/** A web surface at `path` (the page the browser loaded). */
function surface(path: string) {
  const assigned: string[] = [];
  const replaced: string[] = [];
  const scope: WebScope = {
    location: { origin: PAGE, href: `${PAGE}${path}`, pathname: new URL(`${PAGE}${path}`).pathname, assign: (u) => assigned.push(u) },
    history: { replaceState: (_d, _u, url) => replaced.push(String(url)) },
  };
  return { adapter: createWebAdapter(scope), assigned, replaced };
}

let host: HTMLDivElement | undefined;
let root: Root | undefined;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

async function mount(app: React.ReactElement) {
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  await act(async () => r.render(<StrictMode>{app}</StrictMode>));
  const el = host;
  const settle = () => act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((res) => setTimeout(res, 0));
  });
  const button = (text: string) => [...el.querySelectorAll('button')].find((b) => b.textContent === text);
  const click = (text: string) => act(async () => {
    const b = button(text);
    if (!b) throw new Error(`no button "${text}" in ${el.innerHTML}`);
    b.click();
  });
  return { el, settle, button, click };
}

describe('product sign-in in the shipped app (P6 review r1)', () => {
  it('starts with an accepted platform and a stable device, then completes on the callback', async () => {
    // 1. Continue: the authorize URL of the verified server.
    const seen: Seen[] = [];
    const start = surface('/');
    const a = await mount(<App adapter={start.adapter} fetch={backend(seen)} />);
    await a.click('Connect');
    await a.settle();
    await a.click('Continue in your browser');
    await a.settle();
    expect(start.assigned).toHaveLength(1);
    const authorize = new URL(start.assigned[0] ?? '');
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${SERVER}/v1/auth/authorize`);
    const q = authorize.searchParams;
    expect(PLATFORMS).toContain(q.get('platform'));
    expect(q.get('platform')).toBe('web');
    expect(q.get('device_id')).toBe(localStorage.getItem(DEVICE_ID_KEY));
    expect(q.get('device_id')?.length).toBeGreaterThan(0);
    expect(q.get('redirect_uri')).toBe(`${PAGE}/auth/callback`);
    expect(q.get('code_challenge_method')).toBe('S256');
    const state = q.get('state') ?? '';
    const challenge = q.get('code_challenge') ?? '';
    await act(async () => root?.unmount());
    root = undefined;

    // 2. The browser comes back: the page loads on /auth/callback with the code and the client's state.
    const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
    expect(back.replaced).toEqual(['/']);
    const b = await mount(<App adapter={back.adapter} fetch={backend(seen)} />);
    await b.settle();
    const tokenCalls = seen.filter((s) => s.url === `${SERVER}/v1/auth/token`);
    expect(tokenCalls).toHaveLength(1);
    const body = JSON.parse(tokenCalls[0]?.body ?? '{}') as Record<string, string>;
    expect(body['grant_type']).toBe('authorization_code');
    expect(body['code']).toBe('twc_one-time');
    expect(body['redirect_uri']).toBe(`${PAGE}/auth/callback`);
    expect(await pkceChallenge(body['code_verifier'] ?? '')).toBe(challenge);
    expect(seen.every((s) => s.url.startsWith(`${SERVER}/`))).toBe(true);
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(b.el.textContent).toContain('Signed in to Example Mail.');
    expect(b.el.querySelector('section.signin')).toBeNull();

    // Sign-out returns to the sign-in screen.
    await b.click('Sign out');
    expect(b.el.querySelector('section.signin')).not.toBeNull();
    expect(b.el.querySelector('[data-session="signed-in"]')).toBeNull();
  });

  it('sign-out drops this browser\'s push subscription, so a signed-out device gets no wake-ups (P10 review r1)', async () => {
    const seen: Seen[] = [];
    const start = surface('/');
    const a = await mount(<App adapter={start.adapter} fetch={backend(seen)} />);
    await a.click('Connect');
    await a.settle();
    await a.click('Continue in your browser');
    await a.settle();
    const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;

    const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
    let unsubscribed = 0;
    Object.assign(back.adapter, { unsubscribePush: async () => { unsubscribed += 1; return true; } });
    const b = await mount(<App adapter={back.adapter} fetch={backend(seen)} />);
    await b.settle();
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(unsubscribed).toBe(0);

    await b.click('Sign out');
    await b.settle();
    expect(b.el.querySelector('section.signin')).not.toBeNull();
    expect(unsubscribed).toBe(1);
  });

  it('a slow revoke settling after a new sign-in leaves the newer session signed in (P12.16)', async () => {
    // Expected: sign-out ends only the session it was started for. The old session's tokens leave memory when its
    // revoke settles, and that must not sign out a session the user started in the meantime.
    const seen: Seen[] = [];
    const base = backend(seen);
    let finishRevoke: () => void = () => undefined;
    let revokes = 0;
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === `${SERVER}/v1/sessions/current` && init?.method === 'DELETE') {
        revokes += 1;
        return new Promise<Response>((res) => {
          finishRevoke = () => res(new Response(JSON.stringify({ session_id: 's1', current: true }), { status: 200 }));
        });
      }
      return base(input, init);
    }) as typeof fetch;
    const page = surface('/');
    // The redirect back arrives while the app stays open (desktop/mobile deep link): the live listener gets it.
    const listeners = new Set<(url: string) => void>();
    Object.assign(page.adapter, {
      onAuthCallback: (listener: (url: string) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const deliver = (url: string) => act(async () => { for (const l of listeners) l(url); });
    const a = await mount(<App adapter={page.adapter} fetch={fetchFn} />);
    const signInOnce = async (code: string) => {
      if (a.button('Connect')) {
        await a.click('Connect');
        await a.settle();
      }
      const before = page.assigned.length;
      await a.click('Continue in your browser');
      await a.settle();
      expect(page.assigned).toHaveLength(before + 1);
      const state = new URL(page.assigned[before] ?? '').searchParams.get('state') ?? '';
      await deliver(`${PAGE}/auth/callback?code=${code}&state=${encodeURIComponent(state)}`);
      await a.settle();
    };

    await signInOnce('twc_first');
    expect(a.el.querySelector('[data-session="signed-in"]')).not.toBeNull();

    // Sign out: the view leaves at once, the revoke stays on the wire.
    await a.click('Sign out');
    await a.settle();
    expect(revokes).toBe(1);
    expect(a.el.querySelector('section.signin')).not.toBeNull();

    // Sign in again before the old revoke settles.
    await signInOnce('twc_second');
    expect(a.el.querySelector('[data-session="signed-in"]')).not.toBeNull();

    // The old revoke settles: its tokens leave memory, the new session stays.
    await act(async () => finishRevoke());
    await a.settle();
    expect(a.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(a.el.querySelector('section.signin')).toBeNull();

    // The newer session still signs out normally.
    await a.click('Sign out');
    await a.settle();
    expect(revokes).toBe(2);
    expect(a.el.querySelector('section.signin')).not.toBeNull();
  });

  it('a refused login or a refused code comes back to the sign-in screen with a message', async () => {
    const seen: Seen[] = [];
    const start = surface('/');
    const a = await mount(<App adapter={start.adapter} fetch={backend(seen)} />);
    await a.click('Connect');
    await a.settle();
    await a.click('Continue in your browser');
    await a.settle();
    const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;

    const denied = surface(`/auth/callback?error=access_denied&state=${encodeURIComponent(state)}`);
    const d = await mount(<App adapter={denied.adapter} fetch={backend(seen)} />);
    await d.settle();
    expect(d.el.querySelector('[role="alert"]')?.textContent).toBe("Sign-in was cancelled or refused on your server's page. Try again.");
    expect(seen.some((s) => s.url.endsWith('/v1/auth/token'))).toBe(false);
    // The pending login was consumed: the same callback again is not accepted a second time.
    await act(async () => root?.unmount());
    root = undefined;
    const again = surface(`/auth/callback?code=twc_x&state=${encodeURIComponent(state)}`);
    const g = await mount(<App adapter={again.adapter} fetch={backend(seen, 400)} />);
    await g.settle();
    expect(g.el.querySelector('[role="alert"]')?.textContent).toBe('This sign-in could not be completed. Start it again from this app.');
    expect(seen.some((s) => s.url.endsWith('/v1/auth/token'))).toBe(false);
  });

  it('completes against the server the sign-in started with, even if another tab switched servers', async () => {
    // P6 review r2: the server address setting is shared by every tab of the origin; the pending login is not.
    const OTHER = 'https://other.example.net';
    const seen: Seen[] = [];
    const main = backend(seen);
    const both = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(`${OTHER}/`)) {
        seen.push({ url, method: init?.method ?? 'GET', body: undefined });
        return main(url.replace(OTHER, SERVER), init);
      }
      return main(input, init);
    }) as typeof fetch;
    const start = surface('/');
    const a = await mount(<App adapter={start.adapter} fetch={both} />);
    await a.click('Connect');
    await a.settle();
    await a.click('Continue in your browser');
    await a.settle();
    const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;

    // Meanwhile another tab connects to another server.
    new ServerAddressStore(localStorage).save(parseServerAddress(OTHER));

    const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
    const b = await mount(<App adapter={back.adapter} fetch={both} />);
    await b.settle();
    expect(seen.filter((s) => s.url === `${SERVER}/v1/auth/token`)).toHaveLength(1);
    expect(seen.some((s) => s.url.startsWith(`${OTHER}/v1/auth/`))).toBe(false);
    expect(b.el.querySelector('[role="alert"]')).toBeNull();
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    // The other tab's choice is left as it was.
    expect(new ServerAddressStore(localStorage).load()).toEqual(parseServerAddress(OTHER));
  });

  it('an in-flight sign-in started before the address was recorded still completes after another tab switched servers', async () => {
    // P6.14 regression: a pending login written before P6 review r2 carries only `instanceId` (the server's canonical
    // REST base). It must complete against that server, not the address setting another tab changed meanwhile.
    const OTHER = 'https://other.example.net';
    const seen: Seen[] = [];
    const main = backend(seen);
    const both = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(`${OTHER}/`)) {
        seen.push({ url, method: init?.method ?? 'GET', body: undefined });
        // Server B is a different instance: it never knows this login's code.
        return new Response('{}', { status: 404 });
      }
      return main(input, init);
    }) as typeof fetch;
    const start = surface('/');
    const a = await mount(<App adapter={start.adapter} fetch={both} />);
    await a.click('Connect');
    await a.settle();
    await a.click('Continue in your browser');
    await a.settle();
    const state = new URL(start.assigned[0] ?? '').searchParams.get('state') ?? '';
    await act(async () => root?.unmount());
    root = undefined;

    // The pending login as an older build stored it: no `address`.
    const raw = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? '{}') as Record<string, unknown>;
    expect(raw['instanceId']).toBe(SERVER);
    delete raw['address'];
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(raw));
    // Meanwhile another tab connects to another server.
    new ServerAddressStore(localStorage).save(parseServerAddress(OTHER));

    const back = surface(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
    const b = await mount(<App adapter={back.adapter} fetch={both} />);
    await b.settle();
    expect(seen.filter((s) => s.url === `${SERVER}/v1/auth/token`)).toHaveLength(1);
    expect(seen.some((s) => s.url.startsWith(`${OTHER}/v1/auth/`))).toBe(false);
    expect(b.el.querySelector('[role="alert"]')).toBeNull();
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(b.el.textContent).toContain('Signed in to Example Mail.');
    expect(new ServerAddressStore(localStorage).load()).toEqual(parseServerAddress(OTHER));
  });

  it('a pending login without an address names its server by instanceId; the official one stays official', () => {
    const OFFICIAL = `${PAGE}/api`;
    const store = (value: Record<string, unknown> | string | null) => {
      sessionStorage.clear();
      if (value !== null) sessionStorage.setItem(PENDING_KEY, typeof value === 'string' ? value : JSON.stringify(value));
      return sessionStorage;
    };
    expect(pendingServerAddress(store({ instanceId: SERVER, address: SERVER }), OFFICIAL)).toBe(SERVER);
    expect(pendingServerAddress(store({ instanceId: OFFICIAL, address: '' }), OFFICIAL)).toBe('');
    expect(pendingServerAddress(store({ instanceId: SERVER }), OFFICIAL)).toBe(SERVER);
    expect(pendingServerAddress(store({ instanceId: OFFICIAL }), OFFICIAL)).toBe('');
    expect(parseServerAddress(pendingServerAddress(store({ instanceId: SERVER }), OFFICIAL) ?? 'x')).toEqual(parseServerAddress(SERVER));
    // Nothing usable: the caller falls back to the saved address.
    expect(pendingServerAddress(store(null), OFFICIAL)).toBeUndefined();
    expect(pendingServerAddress(store({ instanceId: '  ' }), OFFICIAL)).toBeUndefined();
    expect(pendingServerAddress(store({ instanceId: 7 }), OFFICIAL)).toBeUndefined();
    expect(pendingServerAddress(store('{not json'), OFFICIAL)).toBeUndefined();
  });

  it('a legacy pending login for the official URL stays custom when the user entered that URL explicitly (P6.17)', () => {
    const OFFICIAL = `${PAGE}/api`;
    sessionStorage.clear();
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ instanceId: OFFICIAL }));
    // The saved address is the explicitly entered official URL: the login was started against a custom selection.
    const typed = addressText(parseServerAddress(`${PAGE}/api/`));
    expect(typed).toBe(OFFICIAL);
    expect(pendingServerAddress(sessionStorage, OFFICIAL, typed)).toBe(OFFICIAL);
    expect(parseServerAddress(pendingServerAddress(sessionStorage, OFFICIAL, typed) ?? '')).toEqual({ kind: 'custom', address: OFFICIAL });
    // Official selection (empty saved address) or a saved address naming another server keeps official-only behaviour.
    expect(pendingServerAddress(sessionStorage, OFFICIAL, '')).toBe('');
    expect(pendingServerAddress(sessionStorage, OFFICIAL, 'https://other.example.net')).toBe('');
    expect(pendingServerAddress(sessionStorage, OFFICIAL)).toBe('');
    // A pending login that records its address is never second-guessed by the saved one.
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ instanceId: OFFICIAL, address: '' }));
    expect(pendingServerAddress(sessionStorage, OFFICIAL, typed)).toBe('');
  });

  it('every surface reports a platform the backend accepts', () => {
    expect(createWebAdapter({}).devicePlatform()).toBe('web');
    expect(desktopPlatform({ navigator: { platform: 'Win32' } } as WebScope)).toBe('windows');
    expect(desktopPlatform({ navigator: { platform: 'MacIntel' } } as WebScope)).toBe('macos');
    expect(desktopPlatform({ navigator: { platform: 'Linux x86_64' } } as WebScope)).toBe('linux');
    expect(desktopPlatform({} as WebScope)).toBe('linux');
  });
});
