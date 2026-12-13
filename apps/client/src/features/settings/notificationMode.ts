// SPDX-License-Identifier: AGPL-3.0-only
// How notifications reach this device (P16.05; ADR-0013 "Degraded mode per surface", docs/self-hosting/
// deployment.md "Push on a self-hosted instance"). Derived only from the server's push capability and the surface's
// capability flags (never a user agent or shell global, platform-lint):
//   - push: the server can wake this surface in the background — Web Push with the instance's own VAPID key on a
//     browser that supports it, or APNs/FCM on a native shell when the server has a mobile path (relay or operator);
//   - tray: a desktop shell whose tray process keeps the live connection — notifications while it runs, none after
//     quit;
//   - mobileDegraded: a native shell with push support on a server without a mobile path (option C) — live in the
//     foreground; in the background the OS schedules sync, so notifications arrive late or when the app opens;
//   - openOnly: no background channel at all (a browser without push support, or a server without Web Push) —
//     notifications only while ToWhom is open.
// A push is always a wake-up hint: delivery is never guaranteed, the app reconciles on open either way.
import type { PlatformCapabilities } from '../../platform/adapter';
import type { ServerIdentity } from '../../session/handshake';

export type NotificationMode = 'push' | 'tray' | 'mobileDegraded' | 'openOnly';

export function notificationMode(
  server: Pick<ServerIdentity, 'webPush' | 'mobilePush' | 'vapidPublicKey'>,
  surface: Pick<PlatformCapabilities, 'webPush' | 'nativePush' | 'tray'>,
): NotificationMode {
  if (surface.nativePush) return server.mobilePush === 'none' ? 'mobileDegraded' : 'push';
  if (surface.webPush && server.webPush && server.vapidPublicKey !== undefined) return 'push';
  if (surface.tray) return 'tray';
  return 'openOnly';
}

/** Whether the mode is a degraded one (shown with the explanation, never hidden). */
export function isDegraded(mode: NotificationMode): boolean {
  return mode !== 'push';
}
