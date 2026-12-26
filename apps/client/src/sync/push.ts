// SPDX-License-Identifier: AGPL-3.0-only
// Push on this device (P10.13; ADR-0013, blueprint §6.6, docs/architecture/client.md "Push wake-up"). Everything goes
// through the backend (I-03): the browser's push subscription is registered with `PUT /v1/devices/{device_id}/push`
// and removed with `DELETE`; the preview consent is `GET`/`PUT /v1/me/notification-previews`.
//   - Subscribing happens only from a user action in context (the onboarding "Turn on notifications" button, the
//     Settings switch): the browser asks for permission then, never on page load. A refused permission or a surface
//     without Web Push (no service worker, a server without a VAPID key, a public computer) is no subscription.
//   - A push is a wake-up hint, never the truth: the payload is `{"v":1,"e":<event id>,"t":"mail"}` and, only with
//     the member's opt-in, `"p":{"f":<sender>,"s":<subject>}`. The service worker shows one notification (the
//     preview only when the payload carries one) and tells open pages; a page reconciles through the change feed
//     (a delta run of every account), once per event ID however many times it arrives.
import type { ApiClient, NotificationPreviews } from '../generated/api';
import type { NotifyOptions, PlatformAdapter } from '../platform/adapter';
import type { ServerIdentity } from '../session/handshake';
import type { NotificationPreviewSource } from '../features/settings/settings';

/** What a wake-up is about (`t`); the backend sends `mail` for new important mail and due reminders. */
export type WakeUpKind = 'mail';

/** One decoded wake-up. `preview` only when the member allowed sender and subject on the lock screen. */
export interface WakeUp {
  readonly event: string;
  readonly kind: WakeUpKind;
  readonly preview?: { readonly sender: string; readonly subject: string };
}

const EVENT_ID = /^[A-Za-z0-9_-]{22}$/;
const MAX_SENDER = 100;
const MAX_SUBJECT = 200;

/**
 * Decodes a push payload (the parsed JSON). Anything that is not exactly a version-1 wake-up is null: a push is never
 * trusted beyond its shape, and an unknown kind or version is ignored rather than guessed.
 */
export function parseWakeUp(data: unknown): WakeUp | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const o = data as Record<string, unknown>;
  if (o['v'] !== 1 || typeof o['e'] !== 'string' || !EVENT_ID.test(o['e']) || o['t'] !== 'mail') return null;
  const p = o['p'];
  if (p === undefined) return { event: o['e'], kind: 'mail' };
  if (typeof p !== 'object' || p === null) return { event: o['e'], kind: 'mail' };
  const { f, s } = p as Record<string, unknown>;
  // A malformed preview is dropped (fail closed: the opaque notification), the wake-up itself still counts.
  if (typeof f !== 'string' || typeof s !== 'string') return { event: o['e'], kind: 'mail' };
  return { event: o['e'], kind: 'mail', preview: { sender: f.slice(0, MAX_SENDER), subject: s.slice(0, MAX_SUBJECT) } };
}

/** Decodes the raw push message text; null when it is not JSON or not a wake-up. */
export function decodeWakeUp(text: string | null | undefined): WakeUp | null {
  if (!text) return null;
  try {
    return parseWakeUp(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * The notification a wake-up shows: sender as title and subject as body only when the payload has a preview,
 * otherwise the opaque "important mail" text. The tag is the event ID, so a repeat replaces instead of stacking.
 */
export function wakeUpNotification(w: WakeUp, text: (key: 'push.mail.title' | 'push.mail.body') => string): NotifyOptions {
  if (w.preview) return { title: w.preview.sender, body: w.preview.subject, tag: w.event };
  return { title: text('push.mail.title'), body: text('push.mail.body'), tag: w.event };
}

/** Where wake-ups reach the page (the platform adapter on the web: service worker messages). */
export interface WakeUpSource {
  onPushWakeUp(listener: (payload: unknown) => void): () => void;
}

/**
 * Deduplicates wake-ups by event ID (the backend sends the same ID to every device of the user and a push service may
 * deliver twice) and runs `reconcile` once per new event. Remembers the last `capacity` IDs.
 */
export function createWakeUpHandler(reconcile: (w: WakeUp) => void, capacity = 256): (w: WakeUp) => boolean {
  const seen: string[] = [];
  const known = new Set<string>();
  return (w) => {
    if (known.has(w.event)) return false;
    known.add(w.event);
    seen.push(w.event);
    if (seen.length > capacity) known.delete(seen.shift() as string);
    reconcile(w);
    return true;
  };
}

/** How turning push on ended. */
export type PushEnableOutcome = 'enabled' | 'refused' | 'unavailable' | 'failed';

export interface PushRegistrar {
  /** Whether this device can get background push from this server (Web Push surface + VAPID key + not public). */
  readonly available: boolean;
  /** Whether this browser is subscribed now (P22.07). */
  active(): Promise<boolean>;
  /** Subscribes (the browser asks for permission now) and registers the subscription. Call from a user action. */
  enable(): Promise<PushEnableOutcome>;
  /** Removes the subscription at the backend and in the browser (a missing one counts as removed). */
  disable(): Promise<void>;
}

export interface PushRegistrarOptions {
  api: Pick<ApiClient, 'registerPush' | 'unregisterPush'>;
  adapter: Pick<PlatformAdapter, 'capabilities' | 'subscribePush' | 'unsubscribePush' | 'pushSubscribed' | 'devicePlatform'>;
  server: Pick<ServerIdentity, 'webPush' | 'vapidPublicKey'>;
  /** The installation ID this device signs in with. */
  deviceId: string;
  /** A public-computer session never registers push (nothing may outlive it on a shared browser, ADR-0022). */
  publicComputer?: boolean;
  /** Organization the device is registered in (`X-Organization-Id`), or how to find it (`GET /v1/me`) at the time. */
  organizationId?: string | (() => Promise<string>);
  /** Registers the service worker that receives pushes before subscribing (web). */
  prepare?(): Promise<unknown>;
  newKey?: () => string;
}

/** The VAPID public key (base64url, uncompressed P-256 point) as the bytes `PushManager.subscribe` takes. */
export function applicationServerKey(key: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(key)) return null;
  const b64 = key.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  let bin: string;
  try {
    bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  } catch {
    return null;
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.length === 65 && out[0] === 4 ? out : null;
}

/**
 * Whether this device can get background push from this server (P12.10, the reminders panel's `pushAvailable`): a
 * Web Push surface, a server that offers Web Push with a usable VAPID key, and not a public-computer session.
 */
export function pushAvailable(
  adapter: Pick<PlatformAdapter, 'capabilities'>,
  server: Pick<ServerIdentity, 'webPush' | 'vapidPublicKey'>,
  publicComputer = false,
): boolean {
  const key = server.vapidPublicKey === undefined ? null : applicationServerKey(server.vapidPublicKey);
  return adapter.capabilities.webPush && server.webPush && key !== null && !publicComputer;
}

export function createPushRegistrar(o: PushRegistrarOptions): PushRegistrar {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  const org = async (): Promise<{ organizationId?: string }> => {
    const id = typeof o.organizationId === 'function' ? await o.organizationId() : o.organizationId;
    return id === undefined ? {} : { organizationId: id };
  };
  const key = o.server.vapidPublicKey === undefined ? null : applicationServerKey(o.server.vapidPublicKey);
  const available = pushAvailable(o.adapter, o.server, o.publicComputer);
  return {
    available,
    active: async () => available && await o.adapter.pushSubscribed?.() === true,
    async enable() {
      if (!available || !key) return 'unavailable';
      try {
        const where = await org();
        await o.prepare?.();
        const sub = await o.adapter.subscribePush(key);
        if (!sub) return 'refused';
        const { p256dh, auth } = sub.keys;
        if (!p256dh || !auth) {
          await o.adapter.unsubscribePush().catch(() => false);
          return 'failed';
        }
        try {
          await o.api.registerPush({
            deviceId: o.deviceId,
            idempotencyKey: newKey(),
            ...where,
            body: { platform: 'web', subscription: { channel: 'web_push', endpoint: sub.endpoint, p256dh, auth } },
          });
        } catch {
          // The backend did not take it: no browser subscription may stay behind that nothing can wake.
          await o.adapter.unsubscribePush().catch(() => false);
          return 'failed';
        }
        return 'enabled';
      } catch {
        return 'failed';
      }
    },
    async disable() {
      try {
        await o.api.unregisterPush({ deviceId: o.deviceId, idempotencyKey: newKey(), ...(await org()) });
      } catch (e) {
        // not_found: the backend holds none for this device (a repeat) — removed either way.
        if ((e as { code?: unknown } | null)?.code !== 'not_found') throw e;
      } finally {
        await o.adapter.unsubscribePush().catch(() => false);
      }
    },
  };
}

/** The production NotificationPreviewSource (Settings, ADR-0020 slice): the member's consent at the backend. */
export function createNotificationPreviewSource(
  api: Pick<ApiClient, 'getNotificationPreviews' | 'setNotificationPreviews'>,
  o: { organizationId?: string; newKey?: () => string } = {},
): NotificationPreviewSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  const org = o.organizationId === undefined ? {} : { organizationId: o.organizationId };
  const allowed = (p: NotificationPreviews) => p.granted;
  return {
    get: (signal) => api.getNotificationPreviews({ ...org, ...(signal ? { signal } : {}) }).then(allowed),
    set: (granted) => api.setNotificationPreviews({ idempotencyKey: newKey(), ...org, body: { granted } }).then(allowed),
  };
}
