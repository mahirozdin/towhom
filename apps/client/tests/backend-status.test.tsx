// SPDX-License-Identifier: AGPL-3.0-only
// P4.05: the start page asks the backend's /health (through the same-origin /api prefix, I-03) and exposes
// the answer as data-backend on the app root; verify:smoke drives it in a real browser.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from '../src/app/App';
import { HEALTH_PATH, checkBackend } from '../src/app/backendStatus';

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
    await checkBackend(f);
    expect(asked).toBe('/api/health');
    expect(HEALTH_PATH).toBe('/api/health');
  });

  it('is ok on 200 with status ok', async () => {
    expect(await checkBackend(respond(200, { status: 'ok', provider: 'fake' }))).toBe('ok');
  });

  it.each([
    ['a 502 from the dev proxy (backend down)', respond(502, '')],
    ['a 503', respond(503, { status: 'ok' })],
    ['a 200 that is not ok', respond(200, { status: 'starting' })],
    ['a 200 with a non-JSON body (SPA fallback page)', respond(200, '<!doctype html><html></html>')],
    ['a 200 with JSON null', respond(200, 'null')],
    ['a network error', (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch],
  ])('is down on %s', async (_label, f) => {
    expect(await checkBackend(f)).toBe('down');
  });
});

describe('App start page (P4.05)', () => {
  it('starts in the checking state, without any user-facing string (I-14)', () => {
    expect(renderToStaticMarkup(<App />)).toBe('<main id="app-root" data-backend="checking"></main>');
  });
});
