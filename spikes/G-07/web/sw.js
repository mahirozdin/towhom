// SPDX-License-Identifier: AGPL-3.0-only
// G-07 live test service worker: reports the decrypted push payload to the test server and shows a generic
// notification (Chromium requires a visible notification for userVisibleOnly; the payload holds no content to show).
self.addEventListener('push', (event) => {
  const text = event.data ? event.data.text() : '';
  event.waitUntil(Promise.all([
    fetch('/received', { method: 'POST', body: text }),
    self.registration.showNotification('ToWhom', { body: 'New activity', tag: 'wake' }),
  ]));
});
