// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P16.05 acceptance — push degraded mode on the client. Expected behaviour from ADR-0013 ("Degraded mode per
// surface": the backend advertises push support in GET /v1/capabilities and the client shows the surface's mode in
// notification settings) and docs/self-hosting/deployment.md "Push on a self-hosted instance":
//   * a browser with Web Push on a server with its own VAPID key is not degraded; a server without Web Push (or one
//     that names no usable key) leaves the browser with notifications only while the app is open;
//   * a native shell on a server without a mobile path (option C, mobile: none) is degraded: live in the
//     foreground, late or on open in the background; with a relay or operator push it is not degraded;
//   * a desktop shell with a tray gets notifications while the tray runs, nothing after quit;
//   * the handshake keeps the server's VAPID key only when Web Push is on and the key is a well-formed P-256 point;
//   * Settings shows the mode in English and Turkish; without surface flags it shows no mode.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Settings } from '../src/features/settings/Settings';
import { isDegraded, notificationMode } from '../src/features/settings/notificationMode';
import type { MobilePushMode } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type Locale, catalogues } from '../src/i18n';
import { handshake, type ServerIdentity } from '../src/session/handshake';
import type { MailStoreCaller } from '../src/store/mailbox';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KEY = 'BAq5EgKYnFoYlYKFbJCeSiwFRhmjtzBnQT6s5F8batQr0yMFHsC6y4DdM6Y-hVdZ3a1qXaDjEldpl9f8t0ccFGA';
const browser = { webPush: true, nativePush: false, tray: false };
const oldBrowser = { webPush: false, nativePush: false, tray: false };
const phone = { webPush: false, nativePush: true, tray: false };
const desktop = { webPush: false, nativePush: false, tray: true };

const srv = (webPush: boolean, mobilePush: MobilePushMode, vapidPublicKey?: string) =>
  ({ webPush, mobilePush, ...(vapidPublicKey ? { vapidPublicKey } : {}) });

describe('notificationMode', () => {
  it.each([
    ['browser, server with its own VAPID key', srv(true, 'none', KEY), browser, 'push'],
    ['browser, server without Web Push', srv(false, 'none'), browser, 'openOnly'],
    ['browser, server says web_push but names no key', srv(true, 'none'), browser, 'openOnly'],
    ['browser without push support', srv(true, 'none', KEY), oldBrowser, 'openOnly'],
    ['phone, self-hosted without relay (option C)', srv(true, 'none', KEY), phone, 'mobileDegraded'],
    ['phone, official relay', srv(false, 'official_relay'), phone, 'push'],
    ['phone, operator push (self-built app)', srv(false, 'operator_push'), phone, 'push'],
    ['desktop with tray', srv(true, 'none', KEY), desktop, 'tray'],
    ['desktop with tray, relay server', srv(false, 'official_relay'), desktop, 'tray'],
  ] as const)('%s', (_name, server, surface, want) => {
    expect(notificationMode(server, surface)).toBe(want);
    expect(isDegraded(notificationMode(server, surface))).toBe(want !== 'push');
  });
});

describe('handshake keeps the instance VAPID key', () => {
  const address = { kind: 'custom', address: 'https://mail.example.org' } as ServerIdentity['address'];
  const endpoint = { httpBase: 'https://mail.example.org/v1', wsBase: 'wss://mail.example.org/v1' } as ServerIdentity['endpoint'];
  const caps = (push: Record<string, unknown>) => ({
    getCapabilities: () => Promise.resolve({
      instance: { name: 'Örnek Posta', official: false },
      api: { current: '1.0.0', supported: ['1.0'] },
      features: [], push,
    }),
  }) as never;

  it.each([
    ['web push with a key', { web_push: true, mobile: 'none', vapid_public_key: KEY }, KEY],
    ['web push without a key (older server)', { web_push: true, mobile: 'none' }, undefined],
    ['a key without web push', { web_push: false, mobile: 'none', vapid_public_key: KEY }, undefined],
    ['a malformed key', { web_push: true, mobile: 'none', vapid_public_key: 'not-a-key' }, undefined],
    ['a key of the wrong length', { web_push: true, mobile: 'none', vapid_public_key: KEY.slice(0, 86) }, undefined],
    ['a compressed point', { web_push: true, mobile: 'none', vapid_public_key: `A${KEY.slice(1)}` }, undefined],
    ['a key that is not a string', { web_push: true, mobile: 'none', vapid_public_key: 42 }, undefined],
  ])('%s', async (_name, push, want) => {
    const id = await handshake(address, endpoint, caps(push));
    expect(id.vapidPublicKey).toBe(want);
  });
});

let host: HTMLElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
});

const store = { call: () => Promise.resolve([]) } as unknown as MailStoreCaller;
const identity = (over: Partial<ServerIdentity>): ServerIdentity => ({
  address: { kind: 'custom', address: 'https://mail.example.org' },
  endpoint: { httpBase: 'https://mail.example.org/v1', wsBase: 'wss://mail.example.org/v1' } as ServerIdentity['endpoint'],
  instanceId: 'https://mail.example.org/v1', name: 'Örnek Posta', official: false, apiVersion: '1.0.0',
  features: [], webPush: false, mobilePush: 'none', ...over,
});

async function render(server: ServerIdentity, surface: typeof browser | undefined, locale: Locale) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(
    <I18nProvider locale={locale}>
      <Settings page="notifications" store={store} server={server} checkServer={() => Promise.resolve(server)} onSwitchServer={() => {}}
        {...(surface ? { surface } : {})} />
    </I18nProvider>,
  ));
  return host;
}

describe('Settings shows how notifications reach this device', () => {
  it.each([
    [identity({ webPush: true, vapidPublicKey: KEY }), browser, 'push'],
    [identity({}), browser, 'openOnly'],
    [identity({ webPush: true, vapidPublicKey: KEY }), phone, 'mobileDegraded'],
    [identity({}), desktop, 'tray'],
  ] as const)('%#: %s', async (server, surface, mode) => {
    for (const locale of ['en', 'tr'] as const) {
      const el = await render(server, surface, locale);
      const note = el.querySelector('#settings-notifications [data-push-mode]');
      expect(note?.getAttribute('data-push-mode')).toBe(mode);
      const key = `settings.notifications.mode.${mode}` as const;
      expect(note?.textContent).toBe(catalogues[locale][key]);
      expect(catalogues[locale][key]?.length ?? 0).toBeGreaterThan(20);
      act(() => root?.unmount());
      host?.remove();
      root = null;
      host = null;
    }
  });

  it('shows no mode without surface flags', async () => {
    const el = await render(identity({}), undefined, 'en');
    expect(el.querySelector('[data-push-mode]')).toBeNull();
  });

  it('the degraded texts differ between English and Turkish', () => {
    for (const mode of ['push', 'tray', 'mobileDegraded', 'openOnly'] as const) {
      const key = `settings.notifications.mode.${mode}` as const;
      expect(catalogues.tr[key]).not.toBe(catalogues.en[key]);
    }
  });
});
