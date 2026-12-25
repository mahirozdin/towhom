// SPDX-License-Identifier: AGPL-3.0-only
// P4.05: the start page asks the backend's /health (through the same-origin /api prefix, I-03) and exposes
// the answer as data-backend on the app root; verify:smoke drives it in a real browser. P6.03: the call goes
// through the generated client bound to the backend by the network layer (src/sync/network.ts).
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from '../src/app/App';
import { createWebAdapter } from '../src/platform/web';
import { checkBackend, checkConfiguredBackend } from '../src/app/backendStatus';
import { createBackendClient, resolveBackend } from '../src/sync/network';

const endpoint = resolveBackend('/api', 'http://127.0.0.1:5173');
const via = (f: typeof fetch) => createBackendClient(endpoint, { fetch: f });

function respond(status: number, body: unknown): typeof fetch {
  return () => Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
}

describe('checkBackend (P4.05)', () => {
  it('asks the backend through the same-origin /api prefix', async () => {
    let asked = '';
    const f: typeof fetch = (input) => {
      asked = String(input);
      return Promise.resolve(new Response('{"status":"ok","provider":"fake"}', { status: 200 }));
    };
    await checkBackend(via(f));
    expect(asked).toBe('http://127.0.0.1:5173/api/health');
  });

  it('is ok on 200 with status ok', async () => {
    expect(await checkBackend(via(respond(200, { status: 'ok', provider: 'fake' })))).toBe('ok');
  });

  it.each([
    ['a 502 from the dev proxy (backend down)', respond(502, '')],
    ['a 503', respond(503, { status: 'ok' })],
    ['a 200 that is not ok', respond(200, { status: 'starting' })],
    ['a 200 with a non-JSON body (SPA fallback page)', respond(200, '<!doctype html><html></html>')],
    ['a 200 with JSON null', respond(200, 'null')],
    ['a network error', (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch],
  ])('is down on %s', async (_label, f) => {
    expect(await checkBackend(via(f))).toBe('down');
  });
});

describe('App start page (P4.05)', () => {
  // P6.07: the root now mounts the app shell; without a session that is the sign-in screen, whose text comes from
  // the EN/TR catalogues (I-14). The backend check state stays on #app-root for verify:smoke.
  it('starts in the checking state and mounts the sign-in screen without a session', () => {
    // A surface with nowhere to keep a session (P20.03: others start neutral until the stored one was looked for).
    const html = renderToStaticMarkup(<App adapter={createWebAdapter({})} />);
    expect(html).toMatch(/^<main id="app-root" data-backend="checking">/);
    expect(html).toContain('data-signin="idle"');
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain('data-mail=');
  });
});

describe('startup backend check follows the configured server (P6 review r1, I-12)', () => {
  const ok = (asked: string[]): typeof fetch => (input) => {
    asked.push(input instanceof Request ? input.url : String(input));
    return Promise.resolve(new Response('{"status":"ok"}', { status: 200 }));
  };

  it('asks the custom server, never the official backend, when a custom address is saved', async () => {
    const asked: string[] = [];
    const s = await checkConfiguredBackend(
      { kind: 'custom', address: 'https://mail.example.org' },
      { pageOrigin: 'http://127.0.0.1:5173', official: 'https://official.towhom.example', fetch: ok(asked) },
    );
    expect(s).toBe('ok');
    expect(asked).toEqual(['https://mail.example.org/health']);
  });

  it('asks the official backend when no custom address is saved', async () => {
    const asked: string[] = [];
    await checkConfiguredBackend({ kind: 'official' }, { pageOrigin: 'http://127.0.0.1:5173', official: '/api', fetch: ok(asked) });
    expect(asked).toEqual(['http://127.0.0.1:5173/api/health']);
  });

  it('is down without any request when the official address cannot resolve (bundled app:// shell)', async () => {
    const asked: string[] = [];
    const s = await checkConfiguredBackend({ kind: 'official' }, { pageOrigin: 'app://towhom', official: '/api', fetch: ok(asked) });
    expect(s).toBe('down');
    expect(asked).toEqual([]);
  });

  it('uses the custom server inside a bundled app:// shell', async () => {
    const asked: string[] = [];
    const s = await checkConfiguredBackend(
      { kind: 'custom', address: 'https://mail.example.org/towhom' },
      { pageOrigin: 'app://towhom', official: '/api', fetch: ok(asked) },
    );
    expect(s).toBe('ok');
    expect(asked).toEqual(['https://mail.example.org/towhom/health']);
  });
});
