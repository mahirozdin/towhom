// SPDX-License-Identifier: AGPL-3.0-only
// Service-worker side of push (P10.13; src/sw.ts wires it to the real worker scope, tests to a fake one). One push →
// at most one notification and one message to every open page; a click focuses a page or opens the app.
import type { NotifyOptions } from '../platform/adapter';
import type { WakeUp } from './push';

interface ExtendableEventLike {
  waitUntil(p: Promise<unknown>): void;
}
export interface PushEventLike extends ExtendableEventLike {
  readonly data: { text(): string } | null;
}
export interface NotificationClickLike extends ExtendableEventLike {
  readonly notification: { close(): void };
}
interface WindowClientLike {
  postMessage(message: unknown): void;
  focus?(): Promise<unknown>;
}

/** The subset of `ServiceWorkerGlobalScope` the push handler uses. */
export interface ServiceWorkerScopeLike {
  readonly navigator?: { languages?: readonly string[] };
  readonly registration: { showNotification(title: string, options?: { body?: string; tag?: string }): Promise<void> };
  readonly clients: {
    matchAll(o: { type: 'window'; includeUncontrolled: boolean }): Promise<readonly WindowClientLike[]>;
    openWindow?(url: string): Promise<unknown>;
  };
  addEventListener(type: 'push', fn: (e: PushEventLike) => void): void;
  addEventListener(type: 'notificationclick', fn: (e: NotificationClickLike) => void): void;
}

export interface PushHandlerOptions {
  decode(text: string | null | undefined): WakeUp | null;
  notification(w: WakeUp): NotifyOptions;
  /** The message type posted to pages. */
  message: string;
}

/** Installs the `push` and `notificationclick` handlers on `scope`. */
export function handlePush(scope: ServiceWorkerScopeLike, o: PushHandlerOptions): void {
  scope.addEventListener('push', (e: PushEventLike) => {
    let text: string | null;
    try {
      text = e.data?.text() ?? null;
    } catch {
      text = null;
    }
    const w = o.decode(text);
    if (!w) return;
    const n = o.notification(w);
    e.waitUntil(Promise.all([
      scope.registration.showNotification(n.title, {
        ...(n.body !== undefined ? { body: n.body } : {}),
        ...(n.tag !== undefined ? { tag: n.tag } : {}),
      }),
      scope.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((pages) => {
        for (const page of pages) page.postMessage({ type: o.message, payload: { v: 1, e: w.event, t: w.kind } });
      }),
    ]));
  });
  scope.addEventListener('notificationclick', (e: NotificationClickLike) => {
    e.notification.close();
    e.waitUntil(scope.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (pages) => {
      const page = pages.find((p) => typeof p.focus === 'function');
      if (page?.focus) await page.focus();
      else await scope.clients.openWindow?.('/');
    }));
  });
}
