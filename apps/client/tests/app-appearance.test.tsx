// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.01a — the shipped app uses the stored appearance (docs/development/live-mvp/p22-design.md). Expected: a stored
// language wins over the browser's; a language change shows at once, and neither closes the store nor starts a second
// mail runtime (the session goes on as it was).
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPEARANCE_KEY, applyAppearance, currentAppearance, saveAppearance } from '../src/design';
import { ACC, cleanUpApps, connectivity, mailbox, mount, openApp, surface, backend, type Net } from './app-support';
import { App } from '../src/app/App';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => {
  vi.restoreAllMocks();
  applyAppearance(document.documentElement, {});
});
const store = (o: Record<string, unknown>) => localStorage.setItem(APPEARANCE_KEY, JSON.stringify({ v: 1, ...o }));

describe('stored appearance in the real app (P22.01a)', () => {
  it('a stored language wins over an English browser; theme, density and text size apply', async () => {
    store({ locale: 'tr', theme: 'dark', density: 'compact', textScale: 1.2 });
    const app = await mount(<App adapter={surface('/').adapter} fetch={backend([], { online: true })} connectivity={connectivity().events} />);
    expect(app.button('Tarayıcıda devam et')).toBeDefined();
    const html = document.documentElement;
    expect([html.lang, html.dataset['theme'], html.dataset['density'], html.style.getPropertyValue('--text-scale')]).toEqual(['tr', 'dark', 'compact', '1.2']);
    expect(currentAppearance()).toMatchObject({ theme: 'dark', density: 'compact', textScale: 1.2, locale: 'tr' });
  });

  it('without a stored language the browser decides', async () => {
    vi.spyOn(globalThis.navigator, 'languages', 'get').mockReturnValue(['tr-TR']);
    store({ locale: 'de' });
    const app = await mount(<App adapter={surface('/').adapter} fetch={backend([], { online: true })} connectivity={connectivity().events} />);
    expect(app.button('Tarayıcıda devam et')).toBeDefined();
    expect(document.documentElement.lang).toBe('tr');
  });

  it('a language change shows at once and leaves the store open and the one runtime running', async () => {
    const net: Net = { online: true };
    mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox')], mails: [
      { id: 'm-1', receivedAt: '2026-12-20T09:00:00Z', folders: ['f-inbox'], from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: 'Konu', snippet: 'Merhaba' },
    ] });
    const calls: string[] = [];
    const app = await openApp(net, { store: (s) => new Proxy(s, {
      get: (target, key) => {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          calls.push(String(key));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) });
    await app.until(() => app.el.querySelector('.inbox-row') !== null);
    await app.settle();
    const lifecycle = () => calls.filter((c) => c !== 'call');
    const before = { calls: [...lifecycle()], me: app.seen.filter((s) => s.path === '/v1/me').length, snapshots: app.seen.filter((s) => s.path.includes('/snapshot')).length };
    expect(before.calls).toContain('open');
    const row = app.el.querySelector('.inbox-row');
    await act(async () => saveAppearance(localStorage, { locale: 'tr' }));
    await app.settle();
    expect(document.documentElement.lang).toBe('tr');
    expect(app.button('Yeni ileti')).toBeDefined();
    expect(app.el.querySelector('.inbox-row')).toBe(row);
    expect({ calls: lifecycle(), me: app.seen.filter((s) => s.path === '/v1/me').length, snapshots: app.seen.filter((s) => s.path.includes('/snapshot')).length }).toEqual(before);
  });
});
