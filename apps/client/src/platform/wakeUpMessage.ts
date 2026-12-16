// SPDX-License-Identifier: AGPL-3.0-only
// The message type the web service worker (src/sw.ts) posts to open pages for each push it received (P10.13); the
// web adapter listens for it (web.ts `onPushWakeUp`).
export const WAKE_UP_MESSAGE = 'towhom.push.wakeup';
