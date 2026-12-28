// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P16.03 acceptance, client half of E03 (I-12, ADR-0013, docs/self-hosting/deployment.md "Official apps with a custom
// server address", docs/quality/acceptance-matrix.md E03). Expected behaviour from those documents:
//
// * egress spy: with a custom server address, the shipped app (official web build, page and official backend at
//   https://app.towhom.example) checks the server, signs in and holds a session while every network primitive of the
//   page — fetch, WebSocket, EventSource, XMLHttpRequest, sendBeacon — is replaced by a recorder: everything goes to
//   the custom server only; nothing reaches the official backend or any other host;
// * a deliberate official call fails: the network layer bound to the custom server refuses a request to the official
//   backend before it leaves (NetworkBoundaryError), and the spy itself fails on any official request, so the check
//   above cannot pass vacuously;
// * the address persists on the device across a reload; switching servers opens a separate local profile;
// * compatibility window: an official app supports a server serving its own API minor or the previous one
//   (blueprint §15.3 "current and previous minor").
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/app/App';
import { API_VERSION } from '../src/generated/api';
import { HandshakeError, apiMinor, compatibleApi, handshake, profileFor } from '../src/session/handshake';
import { SERVER_ADDRESS_KEY, ServerAddressStore, endpointFor, parseServerAddress } from '../src/session/serverAddress';
import { NetworkBoundaryError, backendFetch, createBackendClient } from '../src/sync/network';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import { profileKey } from '../src/store/profile';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = 'https://app.towhom.example';
/** The official web build's backend: the default same-origin /api prefix. */
const OFFICIAL = `${PAGE}/api`;
const SERVER = 'https://mail.selfhost.example';

class OfficialEgress extends Error {
  constructor(what: string) {
    super(`official endpoint contacted: ${what}`);
    this.name = 'OfficialEgress';
  }
}

interface Egress {
  /** Every request of any primitive: `<primitive> <url>`. */
  readonly seen: string[];
  restore(): void;
}

const caps = (supported: string[] = [apiMinor(API_VERSION) ?? '']) => ({
  instance: { name: 'Selfhost Mail', official: false },
  api: { current: API_VERSION, supported },
  features: [],
  push: { web_push: true, mobile: 'none' },
});

function urlOf(input: RequestInfo | URL | string): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

/** Replaces every network primitive of the page with a recorder; the custom server answers, anything else throws. */
function spyEgress(): Egress {
  const seen: string[] = [];
  const check = (primitive: string, raw: string) => {
    const url = new URL(raw, PAGE).href;
    seen.push(`${primitive} ${url}`);
    const ws = SERVER.replace(/^https:/, 'wss:');
    if (!url.startsWith(`${SERVER}/`) && !url.startsWith(`${ws}/`)) throw new OfficialEgress(`${primitive} ${url}`);
    return url;
  };
  const g = globalThis as Record<string, unknown>;
  const saved = {
    fetch: g['fetch'],
    WebSocket: g['WebSocket'],
    EventSource: g['EventSource'],
    XMLHttpRequest: g['XMLHttpRequest'],
    beacon: (navigator as { sendBeacon?: unknown }).sendBeacon,
  };
  g['fetch'] = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = check('fetch', urlOf(input));
    if (url === `${SERVER}/v1/capabilities`) return new Response(JSON.stringify(caps()), { status: 200 });
    if (url === `${SERVER}/health`) return new Response('{"status":"ok","provider":"fake"}', { status: 200 });
    if (url === `${SERVER}/v1/auth/token` && init?.method === 'POST') {
      return new Response(JSON.stringify({
        access_token: 'twa_access', token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_refresh', refresh_expires_in: 2_592_000,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no', retryable: false, request_id: 'r' } }), { status: 404 });
  }) as typeof fetch;
  g['WebSocket'] = class {
    readyState = 0;
    constructor(url: string) {
      check('websocket', url);
    }
    addEventListener() {}
    removeEventListener() {}
    send() {}
    close() {}
  };
  g['EventSource'] = class {
    constructor(url: string) {
      check('eventsource', url);
    }
    close() {}
  };
  g['XMLHttpRequest'] = class {
    open(_method: string, url: string) {
      check('xhr', url);
    }
    send() {}
  };
  (navigator as { sendBeacon?: unknown }).sendBeacon = (url: string) => {
    check('beacon', url);
    return true;
  };
  return {
    seen,
    restore() {
      g['fetch'] = saved.fetch;
      g['WebSocket'] = saved.WebSocket;
      g['EventSource'] = saved.EventSource;
      g['XMLHttpRequest'] = saved.XMLHttpRequest;
      (navigator as { sendBeacon?: unknown }).sendBeacon = saved.beacon;
    },
  };
}

function surface(path: string) {
  const assigned: string[] = [];
  const scope: WebScope = {
    location: { origin: PAGE, href: `${PAGE}${path}`, pathname: new URL(`${PAGE}${path}`).pathname, assign: (u) => assigned.push(u) },
    history: { replaceState: () => undefined },
  };
  return { adapter: createWebAdapter(scope), assigned };
}

let host: HTMLDivElement | undefined;
let root: Root | undefined;
let egress: Egress | undefined;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  egress = spyEgress();
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  egress?.restore();
  egress = undefined;
});

async function mount(path: string) {
  const s = surface(path);
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  // No fetch is injected: the app uses the page's own primitives, which the spy replaced.
  await act(async () => r.render(<StrictMode><App adapter={s.adapter} /></StrictMode>));
  const el = host;
  const settle = () => act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((res) => setTimeout(res, 0));
  });
  const click = (text: string) => act(async () => {
    const b = [...el.querySelectorAll('button')].find((x) => x.textContent === text);
    if (!b) throw new Error(`no button "${text}" in ${el.innerHTML}`);
    b.click();
  });
  const type = (value: string) => act(async () => {
    const input = el.querySelector('input');
    if (!input) throw new Error(`no address field in ${el.innerHTML}`);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return { el, settle, click, type, assigned: s.assigned };
}

async function unmount() {
  await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
}

describe('E03: the shipped app on a custom server address', () => {
  it('signs in and holds a session with every request going to the custom server only', async () => {
    // 1. A fresh install: before any address is chosen the app is on the official cloud (empty = official), so its
    // startup probe may ask the official backend's /health and the sign-in screen who that server is (P22.37). From the moment the user enters the custom address on,
    // nothing may go anywhere else.
    const a = await mount('/');
    await a.settle();
    const fresh = egress?.seen.splice(0) ?? [];
    const official = ['/api/health', '/api/v1/capabilities'].map((path) => `fetch ${new URL(path, globalThis.location.origin).href}`);
    expect(fresh.filter((s) => !official.includes(s))).toEqual([]);
    await a.click('Change');
    await a.type(SERVER);
    await a.click('Connect');
    await a.settle();
    expect(a.el.textContent).toContain('Selfhost Mail');
    // Remembered only after the successful handshake.
    expect(localStorage.getItem(SERVER_ADDRESS_KEY)).toBe(SERVER);
    await a.click('Continue in your browser');
    await a.settle();
    expect(a.assigned).toHaveLength(1);
    const authorize = new URL(a.assigned[0] ?? '');
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${SERVER}/v1/auth/authorize`);
    const state = authorize.searchParams.get('state') ?? '';
    await unmount();

    // 2. The browser comes back to the page: the saved address is reused (persisted), the code is redeemed there.
    const b = await mount(`/auth/callback?code=twc_one-time&state=${encodeURIComponent(state)}`);
    await b.settle();
    expect(b.el.querySelector('[data-session="signed-in"]')).not.toBeNull();
    expect(b.el.textContent).toContain('Signed in to Selfhost Mail.');

    // The spy saw real traffic, all of it to the custom server: nothing to the official backend or anywhere else.
    const seen = egress?.seen ?? [];
    expect(seen).toContain(`fetch ${SERVER}/v1/capabilities`);
    expect(seen).toContain(`fetch ${SERVER}/v1/auth/token`);
    expect(seen.filter((s) => !s.includes(` ${SERVER}/`) && !s.includes(' wss://mail.selfhost.example/'))).toEqual([]);
    expect(seen.some((s) => s.includes(PAGE) || s.includes(globalThis.location.origin))).toBe(false);
    await unmount();

    // 3. A reload with no callback: the address persisted, the startup probe asks the custom server, and not one
    // request of this run leaves for the official backend.
    seen.splice(0);
    const c = await mount('/');
    await c.settle();
    expect(c.el.querySelector('.signin-server')?.textContent).toContain(new URL(SERVER).host);
    expect(seen).toContain(`fetch ${SERVER}/health`);
    expect(seen.filter((s) => !s.startsWith(`fetch ${SERVER}/`))).toEqual([]);
  });

  it('a deliberate official call fails', async () => {
    const custom = endpointFor(parseServerAddress(SERVER), PAGE, OFFICIAL);
    expect(custom.httpBase).toBe(SERVER);
    // The network layer bound to the custom server refuses the official backend before anything leaves.
    const guarded = backendFetch(custom);
    for (const official of [`${OFFICIAL}/v1/capabilities`, `${PAGE}/v1/auth/token`, 'https://billing.towhom.example/v1/checkout']) {
      await expect(guarded(official)).rejects.toBeInstanceOf(NetworkBoundaryError);
    }
    expect(egress?.seen).toEqual([]);
    // The generated client bound to the custom server cannot be pointed elsewhere either.
    const client = createBackendClient(custom);
    await expect(client.getCapabilities()).resolves.toMatchObject({ instance: { name: 'Selfhost Mail' } });
    expect(egress?.seen).toEqual([`fetch ${SERVER}/v1/capabilities`]);
    // The spy is not vacuous: an official request through the page's own fetch fails the run.
    await expect(globalThis.fetch(`${OFFICIAL}/v1/capabilities`)).rejects.toBeInstanceOf(OfficialEgress);
    expect(() => new WebSocket(`wss://app.towhom.example/api/v1/live`)).toThrow(OfficialEgress);
  });

  it('switching the server address opens a separate local profile', async () => {
    const store = new ServerAddressStore(localStorage);
    const a = parseServerAddress(SERVER);
    const b = parseServerAddress('https://other.selfhost.example');
    store.save(a);
    expect(store.load()).toEqual(a);
    const ea = endpointFor(a, PAGE, OFFICIAL);
    const eb = endpointFor(b, PAGE, OFFICIAL);
    const fake = (async () => new Response(JSON.stringify(caps()), { status: 200 })) as typeof fetch;
    const sa = await handshake(a, ea, createBackendClient(ea, { fetch: fake }));
    const sb = await handshake(b, eb, createBackendClient(eb, { fetch: fake }));
    expect(await profileKey(profileFor(sa, 'org_1'))).not.toBe(await profileKey(profileFor(sb, 'org_1')));
    store.save(b);
    expect(store.load()).toEqual(b);
  });
});

describe('compatibility window (current and previous minor)', () => {
  it('accepts a server serving this app minor or the previous one, and nothing older or of another major', () => {
    expect(compatibleApi('1.3.0', ['1.3'])).toBe(true);
    expect(compatibleApi('1.3.0', ['1.4', '1.3'])).toBe(true);
    // The server is one minor behind the app.
    expect(compatibleApi('1.3.0', ['1.2', '1.1'])).toBe(true);
    // Two minors behind, another major, or no previous minor at x.0.
    expect(compatibleApi('1.3.0', ['1.1', '1.0'])).toBe(false);
    expect(compatibleApi('2.0.0', ['1.9'])).toBe(false);
    expect(compatibleApi('1.0.0', ['0.9'])).toBe(false);
    expect(compatibleApi('1.10.0', ['1.9'])).toBe(true);
    expect(compatibleApi('1.3.0', [])).toBe(false);
    expect(compatibleApi('garbage', ['1.3'])).toBe(false);
  });

  it('the handshake refuses a server outside the window', async () => {
    const address = parseServerAddress(SERVER);
    const ep = endpointFor(address, PAGE, OFFICIAL);
    const answer = (supported: string[]) =>
      createBackendClient(ep, { fetch: (async () => new Response(JSON.stringify(caps(supported)), { status: 200 })) as typeof fetch });
    await expect(handshake(address, ep, answer([apiMinor(API_VERSION) ?? '']))).resolves.toMatchObject({ name: 'Selfhost Mail' });
    await expect(handshake(address, ep, answer(['0.1']))).rejects.toBeInstanceOf(HandshakeError);
  });
});
