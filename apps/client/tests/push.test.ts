// SPDX-License-Identifier: AGPL-3.0-only
// P10.13 — push on this device: registration through the backend, the service worker's handling and the preview
// consent source. Expected behaviour comes from ADR-0013, blueprint §6.6, the P10.08 payload rules
// (`{"v":1,"e":<22-char event id>,"t":"mail"}`, `"p":{"f","s"}` only with the member's opt-in) and
// contracts/openapi.yaml (registerPush / unregisterPush / getNotificationPreviews / setNotificationPreviews):
//   * a wake-up is decoded only when it is exactly that shape; a malformed preview falls back to the opaque one;
//   * the notification shows sender and subject only when the payload has a preview, else the opaque EN/TR text;
//   * a repeated event ID is handled once;
//   * subscribing needs a Web Push surface, a server with a valid VAPID key and a session that is not a public
//     computer; the subscription goes to `PUT /v1/devices/{id}/push` with the web_push fields in the session's
//     organization; a refused permission registers nothing; a backend refusal leaves no browser subscription;
//   * turning off removes it at the backend (a missing one counts as removed) and in the browser;
//   * the service worker shows one notification per push and tells every open page (without the preview), ignores
//     anything else, and a click focuses an open page or opens the app;
//   * the web adapter hands the service worker's wake-up messages to the page.
import { describe, expect, it, vi } from 'vitest';
import { translate } from '../src/i18n';
import { createWebAdapter, type WebScope } from '../src/platform/web';
import { WAKE_UP_MESSAGE } from '../src/platform/wakeUpMessage';
import type { RegisterPushOptions, UnregisterPushOptions } from '../src/generated/api';
import {
  applicationServerKey, createNotificationPreviewSource, createPushRegistrar, createWakeUpHandler, decodeWakeUp,
  parseWakeUp, wakeUpNotification,
} from '../src/sync/push';
import { handlePush, type NotificationClickLike, type PushEventLike, type ServiceWorkerScopeLike } from '../src/sync/pushWorker';

const E1 = 'AbCdEfGhIjKlMnOpQrSt-_';
const E2 = 'zzzzzzzzzzzzzzzzzzzzzz';
// An uncompressed P-256 point: 0x04 followed by 64 bytes, base64url without padding (87 characters).
const VAPID = 'B' + 'A'.repeat(85) + 'Q';

describe('wake-up payload', () => {
  it('decodes exactly the version-1 shape', () => {
    expect(parseWakeUp({ v: 1, e: E1, t: 'mail' })).toEqual({ event: E1, kind: 'mail' });
    expect(parseWakeUp({ v: 1, e: E1, t: 'mail', p: { f: 'Ayşe Yılmaz', s: 'Toplantı 日本' } }))
      .toEqual({ event: E1, kind: 'mail', preview: { sender: 'Ayşe Yılmaz', subject: 'Toplantı 日本' } });
    for (const bad of [
      null, undefined, 'x', 1, [], {}, { v: 2, e: E1, t: 'mail' }, { v: '1', e: E1, t: 'mail' },
      { v: 1, e: 'short', t: 'mail' }, { v: 1, e: `${E1}x`, t: 'mail' }, { v: 1, e: 'a b c d e f g h i j k l', t: 'mail' },
      { v: 1, e: E1, t: 'calendar' }, { v: 1, e: E1 }, { v: 1, t: 'mail' },
    ]) expect(parseWakeUp(bad)).toBeNull();
  });

  it('drops a malformed preview (opaque) and cuts an overlong one', () => {
    expect(parseWakeUp({ v: 1, e: E1, t: 'mail', p: { f: 'Ayşe' } })).toEqual({ event: E1, kind: 'mail' });
    expect(parseWakeUp({ v: 1, e: E1, t: 'mail', p: 'Ayşe' })).toEqual({ event: E1, kind: 'mail' });
    expect(parseWakeUp({ v: 1, e: E1, t: 'mail', p: null })).toEqual({ event: E1, kind: 'mail' });
    const long = parseWakeUp({ v: 1, e: E1, t: 'mail', p: { f: 'f'.repeat(300), s: 's'.repeat(300) } });
    expect(long?.preview?.sender).toHaveLength(100);
    expect(long?.preview?.subject).toHaveLength(200);
  });

  it('decodes the raw message text', () => {
    expect(decodeWakeUp(JSON.stringify({ v: 1, e: E1, t: 'mail' }))?.event).toBe(E1);
    expect(decodeWakeUp('{not json')).toBeNull();
    expect(decodeWakeUp('')).toBeNull();
    expect(decodeWakeUp(null)).toBeNull();
  });

  it('shows the preview only when the payload has one, else the opaque text in the user language', () => {
    const en = (k: 'push.mail.title' | 'push.mail.body') => translate('en', k);
    const tr = (k: 'push.mail.title' | 'push.mail.body') => translate('tr', k);
    expect(wakeUpNotification({ event: E1, kind: 'mail' }, en)).toEqual({ title: 'Important mail', body: 'Open ToWhom to read it.', tag: E1 });
    expect(wakeUpNotification({ event: E1, kind: 'mail' }, tr)).toEqual({ title: 'Önemli e-posta', body: "Okumak için ToWhom'u açın.", tag: E1 });
    expect(wakeUpNotification({ event: E2, kind: 'mail', preview: { sender: 'Ayşe', subject: 'Toplantı' } }, en))
      .toEqual({ title: 'Ayşe', body: 'Toplantı', tag: E2 });
  });

  it('handles each event ID once', () => {
    const seen: string[] = [];
    const handle = createWakeUpHandler((w) => seen.push(w.event), 2);
    expect(handle({ event: E1, kind: 'mail' })).toBe(true);
    expect(handle({ event: E1, kind: 'mail' })).toBe(false);
    expect(handle({ event: E2, kind: 'mail' })).toBe(true);
    expect(seen).toEqual([E1, E2]);
    // Beyond the capacity the oldest ID is forgotten (bounded memory); the newest ones still dedupe.
    handle({ event: 'c'.repeat(22), kind: 'mail' });
    expect(handle({ event: E2, kind: 'mail' })).toBe(false);
    expect(handle({ event: E1, kind: 'mail' })).toBe(true);
  });
});

function registrarEnv(o: { webPush?: boolean; serverPush?: boolean; key?: string | undefined; sub?: unknown; publicComputer?: boolean } = {}) {
  const registered: RegisterPushOptions[] = [];
  const removed: UnregisterPushOptions[] = [];
  const calls: string[] = [];
  const api = {
    registerPush: vi.fn(async (r: RegisterPushOptions) => {
      registered.push(r);
      return { device_id: r.deviceId, channel: 'web_push' as const };
    }),
    unregisterPush: vi.fn(async (r: UnregisterPushOptions) => {
      removed.push(r);
      return { device_id: r.deviceId };
    }),
  };
  const adapter = {
    capabilities: { webPush: o.webPush ?? true } as never,
    subscribePush: vi.fn(async (key: Uint8Array) => {
      calls.push(`subscribe ${key.length}`);
      return (o.sub === undefined
        ? { endpoint: 'https://push.example.test/send/ü-1', keys: { p256dh: 'BPk', auth: 'au' } }
        : o.sub) as never;
    }),
    unsubscribePush: vi.fn(async () => {
      calls.push('unsubscribe');
      return true;
    }),
    devicePlatform: () => 'web' as const,
  };
  const server = { webPush: o.serverPush ?? true, ...('key' in o ? (o.key === undefined ? {} : { vapidPublicKey: o.key }) : { vapidPublicKey: VAPID }) };
  const registrar = createPushRegistrar({
    api,
    adapter,
    server,
    deviceId: 'device-7',
    ...(o.publicComputer ? { publicComputer: true } : {}),
    organizationId: async () => 'org-a',
    prepare: async () => calls.push('prepare'),
    newKey: () => 'k',
  });
  return { api, adapter, registrar, registered, removed, calls };
}

describe('push registration', () => {
  it('the VAPID key must be an uncompressed P-256 point', () => {
    expect(applicationServerKey(VAPID)?.[0]).toBe(4);
    expect(applicationServerKey(VAPID)).toHaveLength(65);
    expect(applicationServerKey('BAAA')).toBeNull();
    expect(applicationServerKey('not base64!')).toBeNull();
    expect(applicationServerKey('A'.repeat(87))).toBeNull(); // 65 bytes, first byte not 0x04
  });

  it('is unavailable without Web Push, a server key or on a public computer: nothing is asked or sent', async () => {
    for (const env of [
      registrarEnv({ webPush: false }),
      registrarEnv({ serverPush: false }),
      registrarEnv({ key: undefined }),
      registrarEnv({ key: 'BAAA' }),
      registrarEnv({ publicComputer: true }),
    ]) {
      expect(env.registrar.available).toBe(false);
      expect(await env.registrar.enable()).toBe('unavailable');
      expect(env.adapter.subscribePush).not.toHaveBeenCalled();
      expect(env.registered).toEqual([]);
    }
  });

  it('subscribes on the user action and registers the subscription in the session organization', async () => {
    const env = registrarEnv();
    expect(env.registrar.available).toBe(true);
    expect(env.adapter.subscribePush).not.toHaveBeenCalled(); // never before the user acts
    expect(await env.registrar.enable()).toBe('enabled');
    expect(env.calls).toEqual(['prepare', 'subscribe 65']);
    expect(env.registered).toEqual([{
      deviceId: 'device-7',
      idempotencyKey: 'k',
      organizationId: 'org-a',
      body: { platform: 'web', subscription: { channel: 'web_push', endpoint: 'https://push.example.test/send/ü-1', p256dh: 'BPk', auth: 'au' } },
    }]);
  });

  it('a refused permission registers nothing; a subscription without keys or a backend refusal is undone', async () => {
    const refused = registrarEnv({ sub: null });
    expect(await refused.registrar.enable()).toBe('refused');
    expect(refused.registered).toEqual([]);

    const keyless = registrarEnv({ sub: { endpoint: 'https://push.example.test/x', keys: {} } });
    expect(await keyless.registrar.enable()).toBe('failed');
    expect(keyless.registered).toEqual([]);
    expect(keyless.calls).toContain('unsubscribe');

    const down = registrarEnv();
    down.api.registerPush.mockRejectedValueOnce(Object.assign(new Error('bad'), { code: 'bad_request' }));
    expect(await down.registrar.enable()).toBe('failed');
    expect(down.calls.at(-1)).toBe('unsubscribe');
  });

  it('turning off removes it at the backend and in the browser; a missing one counts as removed', async () => {
    const env = registrarEnv();
    await env.registrar.disable();
    expect(env.removed).toEqual([{ deviceId: 'device-7', idempotencyKey: 'k', organizationId: 'org-a' }]);
    expect(env.calls).toEqual(['unsubscribe']);

    env.api.unregisterPush.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'not_found' }));
    await expect(env.registrar.disable()).resolves.toBeUndefined();
    env.api.unregisterPush.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'provider_unavailable' }));
    await expect(env.registrar.disable()).rejects.toThrow('down');
    expect(env.calls.filter((c) => c === 'unsubscribe')).toHaveLength(3);
  });

  it('the preview source reads and records the member choice', async () => {
    const api = {
      getNotificationPreviews: vi.fn(async () => ({ granted: false, allowed_by_policy: true, version: 'notification-previews/1' })),
      setNotificationPreviews: vi.fn(async (o: { body: { granted: boolean } }) => ({ granted: o.body.granted, allowed_by_policy: true, version: 'notification-previews/1' })),
    };
    const source = createNotificationPreviewSource(api, { organizationId: 'org-a', newKey: () => 'p1' });
    expect(await source.get()).toBe(false);
    expect(await source.set(true)).toBe(true);
    expect(api.setNotificationPreviews).toHaveBeenCalledWith({ idempotencyKey: 'p1', organizationId: 'org-a', body: { granted: true } });
    expect(api.getNotificationPreviews).toHaveBeenCalledWith({ organizationId: 'org-a' });
  });
});

function workerScope(pages: { postMessage: ReturnType<typeof vi.fn>; focus?: ReturnType<typeof vi.fn> }[]) {
  const handlers: { push?: (e: PushEventLike) => void; click?: (e: NotificationClickLike) => void } = {};
  const shown: { title: string; options?: { body?: string; tag?: string } }[] = [];
  const opened: string[] = [];
  const scope = {
    registration: { showNotification: async (title: string, options?: { body?: string; tag?: string }) => void shown.push({ title, ...(options ? { options } : {}) }) },
    clients: {
      matchAll: async () => pages,
      openWindow: async (url: string) => void opened.push(url),
    },
    addEventListener: (type: string, fn: never) => {
      if (type === 'push') handlers.push = fn;
      else handlers.click = fn;
    },
  } as unknown as ServiceWorkerScopeLike;
  handlePush(scope, {
    decode: decodeWakeUp,
    notification: (w) => wakeUpNotification(w, (k) => translate('en', k)),
    message: WAKE_UP_MESSAGE,
  });
  const push = async (text: string | null) => {
    const waits: Promise<unknown>[] = [];
    handlers.push?.({ data: text === null ? null : { text: () => text }, waitUntil: (p) => void waits.push(p) });
    await Promise.all(waits);
    return waits.length;
  };
  const click = async () => {
    const waits: Promise<unknown>[] = [];
    const close = vi.fn();
    handlers.click?.({ notification: { close }, waitUntil: (p) => void waits.push(p) });
    await Promise.all(waits);
    return close;
  };
  return { shown, opened, push, click };
}

describe('service worker', () => {
  it('one notification per push, the preview only when present, and every open page is told (without it)', async () => {
    const page = { postMessage: vi.fn() };
    const other = { postMessage: vi.fn() };
    const sw = workerScope([page, other]);
    await sw.push(JSON.stringify({ v: 1, e: E1, t: 'mail' }));
    await sw.push(JSON.stringify({ v: 1, e: E2, t: 'mail', p: { f: 'Ayşe', s: 'Toplantı' } }));
    expect(sw.shown).toEqual([
      { title: 'Important mail', options: { body: 'Open ToWhom to read it.', tag: E1 } },
      { title: 'Ayşe', options: { body: 'Toplantı', tag: E2 } },
    ]);
    for (const p of [page, other]) {
      expect(p.postMessage.mock.calls.map((c) => c[0])).toEqual([
        { type: WAKE_UP_MESSAGE, payload: { v: 1, e: E1, t: 'mail' } },
        { type: WAKE_UP_MESSAGE, payload: { v: 1, e: E2, t: 'mail' } },
      ]);
    }
  });

  it('ignores anything that is not a wake-up', async () => {
    const page = { postMessage: vi.fn() };
    const sw = workerScope([page]);
    for (const text of [null, '', 'hello', JSON.stringify({ v: 1, e: 'x', t: 'mail' })]) expect(await sw.push(text)).toBe(0);
    expect(sw.shown).toEqual([]);
    expect(page.postMessage).not.toHaveBeenCalled();
  });

  it('a click focuses an open page, or opens the app when none is open', async () => {
    const focus = vi.fn(async () => undefined);
    const withPage = workerScope([{ postMessage: vi.fn(), focus }]);
    expect(await withPage.click()).toHaveBeenCalled();
    expect(focus).toHaveBeenCalled();
    expect(withPage.opened).toEqual([]);
    const none = workerScope([]);
    await none.click();
    expect(none.opened).toEqual(['/']);
  });
});

describe('web adapter', () => {
  it('hands the service worker wake-up messages to the page and stops on unsubscribe', () => {
    const fns = new Set<(e: { data: unknown }) => void>();
    const scope = {
      navigator: {
        serviceWorker: {
          register: async () => undefined,
          getRegistration: async () => undefined,
          addEventListener: (_t: 'message', fn: (e: { data: unknown }) => void) => void fns.add(fn),
          removeEventListener: (_t: 'message', fn: (e: { data: unknown }) => void) => void fns.delete(fn),
        },
      },
      PushManager: {},
    } as WebScope;
    const got: unknown[] = [];
    const stop = createWebAdapter(scope).onPushWakeUp((p) => got.push(p));
    const post = (data: unknown) => [...fns].forEach((f) => f({ data }));
    post({ type: WAKE_UP_MESSAGE, payload: { v: 1, e: E1, t: 'mail' } });
    post({ type: 'other', payload: 1 });
    post('noise');
    expect(got).toEqual([{ v: 1, e: E1, t: 'mail' }]);
    stop();
    expect(fns.size).toBe(0);
    // Without Web Push nothing is listened to.
    const none = createWebAdapter({ navigator: {} }).onPushWakeUp(() => undefined);
    expect(typeof none).toBe('function');
  });
});
