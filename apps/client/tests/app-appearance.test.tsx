// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.01a — the shipped app uses the stored appearance (docs/development/live-mvp/p22-design.md). Expected: a stored
// language wins over the browser's; a language change shows at once, and neither closes the store nor starts a second
// mail runtime (the session goes on as it was).
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPEARANCE_KEY, applyAppearance, currentAppearance, saveAppearance } from '../src/design';
import { ACC, cleanUpApps, connectivity, mailbox, mount, openApp, surface, backend, unmount, type Net } from './app-support';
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

describe('the appearance page of Settings (P22.07b)', () => {
  const INBOX = 'f-inbox';
  const start = async (o: Parameters<typeof openApp>[1] = {}) => {
    const net: Net = { online: true };
    mailbox(net, ACC, { folders: [folder(INBOX, 'INBOX', 'inbox')], mails: Array.from({ length: 50 }, (_, i) => ({
      id: `m-${i}`, receivedAt: new Date(Date.parse('2026-12-01T00:00:00Z') - i * 60_000).toISOString(), folders: [INBOX], from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: `Konu ${i}`, snippet: 'Merhaba',
    })) });
    const app = await openApp(net, o);
    await app.until(() => app.el.querySelector('.inbox-row[data-message-id="m-0"]') !== null);
    await app.settle();
    return app;
  };
  const pick = (el: HTMLElement, sel: string, value: string) => act(async () => {
    const x = el.querySelector<HTMLSelectElement>(sel) as HTMLSelectElement;
    x.value = value;
    x.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const html = document.documentElement;
  const now = () => [html.lang, html.dataset['theme'], html.dataset['density'], html.style.getPropertyValue('--text-scale')];

  it('dark, compact, large and Türkçe apply at once, stay after a reload and after a sign-out', async () => {
    const app = await start();
    await app.openSettings('appearance');
    await app.press('input[name="theme"][value="dark"]');
    expect(html.dataset['theme']).toBe('dark');
    await app.press('input[name="density"][value="compact"]');
    expect(html.dataset['density']).toBe('compact');
    await pick(app.el, '#settings-text-size', '1.2');
    expect(html.style.getPropertyValue('--text-scale')).toBe('1.2');
    expect(app.el.querySelector('#settings-language')?.textContent).toContain('System language (English)');
    await pick(app.el, '#settings-language', 'tr');
    await app.settle();
    expect(app.el.querySelector('#settings-title')?.textContent).toBe('Görünüm ve dil');
    expect(now()).toEqual(['tr', 'dark', 'compact', '1.2']);
    await app.signOut();
    await app.until(() => app.button('Tarayıcıda devam et') !== undefined);
    await unmount();
    applyAppearance(html, {});
    const again = await mount(<App adapter={surface('/').adapter} fetch={backend([], { online: true })} connectivity={connectivity().events} />);
    expect(again.button('Tarayıcıda devam et')).toBeDefined();
    expect(now()).toEqual(['tr', 'dark', 'compact', '1.2']);
  }, 30_000);

  it('System gives theme and language back; the choices show what is in use', async () => {
    const app = await start();
    await act(async () => saveAppearance(localStorage, { locale: 'tr', theme: 'dark', textScale: 2 }));
    await app.settle();
    await app.openSettings('appearance');
    const checked = (name: string) => app.el.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value;
    expect([checked('theme'), checked('density')]).toEqual(['dark', 'comfortable']);
    expect(app.el.querySelector<HTMLSelectElement>('#settings-text-size')?.value).toBe('2');
    await app.press('input[name="theme"][value="system"]');
    await pick(app.el, '#settings-language', 'system');
    await app.settle();
    expect(html.dataset['theme']).toBeUndefined();
    expect(html.lang).toBe('en');
    expect(JSON.parse(localStorage.getItem(APPEARANCE_KEY) ?? '')).toEqual({ v: 1, textScale: 2 });
  }, 30_000);

  it('on a public computer it applies and nothing is written', async () => {
    const app = await start({ publicComputer: true });
    await app.openSettings('appearance');
    await app.press('input[name="theme"][value="dark"]');
    expect(html.dataset['theme']).toBe('dark');
    expect(localStorage.getItem(APPEARANCE_KEY)).toBeNull();
  }, 30_000);

  it('a density change keeps the open message and the first row of the list', async () => {
    const app = await start();
    await app.press('.inbox-row[data-message-id="m-0"]');
    const list = () => app.el.querySelector('.inbox') as HTMLElement;
    await act(async () => {
      list().scrollTop = 20 * 76;
      list().dispatchEvent(new Event('scroll'));
    });
    const first = () => [...app.el.querySelectorAll<HTMLElement>('.inbox li')].find((li) => parseFloat(li.style.top) >= list().scrollTop)?.querySelector('.inbox-row')?.getAttribute('data-message-id');
    const before = first();
    await app.openSettings('appearance');
    await app.press('input[name="density"][value="compact"]');
    await app.backToMail();
    await app.settle();
    expect(app.el.querySelector<HTMLElement>('.inbox li')?.style.height).toBe('48px');
    expect(before).toBe('m-20');
    expect(first()).toBe(before);
    expect(app.el.querySelector('.reader-message')?.getAttribute('data-message-id')).toBe('m-0');
  }, 30_000);
});
