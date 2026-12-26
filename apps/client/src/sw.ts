// SPDX-License-Identifier: AGPL-3.0-only
// The web service worker (P10.13; ADR-0013, docs/architecture/client.md "Push wake-up"). It receives Web Push
// messages from the browser's push service (encrypted by the backend with the instance's own VAPID key) and:
//   1. decodes the wake-up (`src/sync/push.ts`); anything else is ignored;
//   2. shows one notification — sender and subject only when the payload carries a preview (the member opted in),
//      otherwise the opaque "important mail" text, in the browser's language; the event ID is the tag, so a repeat
//      replaces rather than stacks (`userVisibleOnly` requires a notification for every push);
//   3. posts the wake-up to every open ToWhom page, which reconciles through the change feed (delta) once per event.
// A click focuses an open page or opens the app. The worker never calls the backend and stores nothing but the app
// shell: the page owns the local store and the session (I-03, ADR-0002).
// P16.12: the same worker is the web app-shell cache (`src/sync/appShellWorker.ts`): a production build defines
// `__TOWHOM_APP_SHELL__` (the hashed build files, vite.config.ts); the dev server's worker has none and caches nothing.
import { resolveLocale, translate } from './i18n';
// A service worker cannot load a chunk later, and it is a file of its own: every language is in it.
import './i18n/all';
import { decodeWakeUp, wakeUpNotification } from './sync/push';
import { WAKE_UP_MESSAGE } from './platform/wakeUpMessage';
import { handlePush, type ServiceWorkerScopeLike } from './sync/pushWorker';
import { type AppShellManifest, type AppShellScopeLike, handleAppShell } from './sync/appShellWorker';

declare const self: ServiceWorkerScopeLike & AppShellScopeLike;
declare const __TOWHOM_APP_SHELL__: AppShellManifest | null | undefined;

handleAppShell(self, typeof __TOWHOM_APP_SHELL__ === 'undefined' ? null : __TOWHOM_APP_SHELL__);

const locale = resolveLocale(self.navigator?.languages ?? []);
handlePush(self, {
  decode: decodeWakeUp,
  notification: (w) => wakeUpNotification(w, (key) => translate(locale, key)),
  message: WAKE_UP_MESSAGE,
});
