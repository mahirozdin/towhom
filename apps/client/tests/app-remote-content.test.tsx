// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.04 — remote images in the shipped app (docs/product/ux.md "Remote content and links", mime-reader rule). Expected:
//   * opening a message, also in the junk folder, asks for no image; every message starts blocked;
//   * "Load images" makes exactly one request per placeholder, by index, to the session's server and to nothing else;
//     the picture then stands in the sandboxed frame as a data: URL;
//   * without a connection it says it needs one, the text stays, and the same button loads the images later.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACC, ORG, cleanUpApps, mailbox, openApp, type Mail, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => vi.unstubAllGlobals());

const TIMEOUT = 30_000;
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const DATA_URL = `data:image/png;base64,${btoa(String.fromCharCode(...PNG))}`;
const mail = (id: string, minute: number, folders: string[]): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders, from: { name: 'Bülten', address: 'bulten@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba', seen: true,
});

async function start(images = 1) {
  // nothing but the session's own fetch may be used
  const other = vi.fn(() => Promise.reject(new Error('another way out')));
  vi.stubGlobal('fetch', other);
  const net: Net = { online: true };
  mailbox(net, ACC, {
    folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-junk', 'İstenmeyen', 'junk')],
    mails: [mail('m-news', 30, ['f-inbox']), mail('m-other', 20, ['f-inbox']), mail('m-junk', 10, ['f-junk'])],
  });
  const content = `<p>Merhaba İpek</p>${Array.from({ length: images }, (_, i) => `<img data-towhom-remote="${i}" alt="">`).join('')}`;
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'html', content, simplified: false, remote_images: images, inline: [] }) },
    { method: 'GET', path: /\/remote-images\//, answer: () => new Response(PNG.slice(), { status: 200, headers: { 'Content-Type': 'image/png' } }) },
  );
  const app = await openApp(net);
  const shown = async (selector: string) => {
    await app.until(() => app.el.querySelector(selector) !== null);
    expect(app.el.querySelector(selector), selector).not.toBeNull();
  };
  const open = async (id: string) => {
    await shown(`.inbox-row[data-message-id="${id}"]`);
    await app.press(`.inbox-row[data-message-id="${id}"]`);
    await shown(`.reader-message[data-message-id="${id}"][data-reader="ready"]`);
    await app.settle();
  };
  await shown('.tree-item[data-view="all"]');
  await app.press('.tree-item[data-view="all"]');
  const requests = () => app.seen.filter((s) => s.path.includes('/remote-images/'));
  const doc = () => app.el.querySelector('.reader-message iframe')?.getAttribute('srcdoc') ?? '';
  const remote = () => app.el.querySelector('.reader-remote');
  return Object.assign(app, { shown, open, requests, doc, remote, other });
}

describe('remote images in the shipped app (P21.04)', () => {
  it('nothing loads on open; a click asks the session\'s server for that one image', async () => {
    const app = await start();
    await app.open('m-news');
    expect(app.remote()?.getAttribute('data-remote')).toBe('blocked');
    expect(app.requests()).toEqual([]);
    expect(app.doc()).not.toContain('data:image/png');
    const before = app.seen.length;
    await app.press('[data-action="load-remote"]');
    await app.shown('.reader-remote[data-remote="loaded"]');
    expect(app.requests().map((s) => [s.path, s.org])).toEqual([[`/v1/accounts/${ACC}/messages/m-news/remote-images/0`, ORG]]);
    expect(app.seen.slice(before).every((s) => s.path.startsWith('/v1/'))).toBe(true);
    expect(app.other).not.toHaveBeenCalled();
    expect(app.doc()).toContain(DATA_URL);
    expect(document.activeElement).toBe(app.remote());
    // another message, and this one again, start blocked
    await app.open('m-other');
    expect(app.remote()?.getAttribute('data-remote')).toBe('blocked');
    await app.open('m-news');
    expect(app.doc()).not.toContain('data:image/png');
    expect(app.requests()).toHaveLength(1);
  }, TIMEOUT);

  it('holds in the junk folder', async () => {
    const app = await start();
    await app.shown('[data-folder-id="f-junk"]');
    await app.press('[data-folder-id="f-junk"]');
    await app.open('m-junk');
    expect(app.remote()?.getAttribute('data-remote')).toBe('blocked');
    expect(app.requests()).toEqual([]);
    await app.press('[data-action="load-remote"]');
    await app.shown('.reader-remote[data-remote="loaded"]');
    expect(app.requests()).toHaveLength(1);
  }, TIMEOUT);

  it('without a connection it says so, keeps the text, and the button works later', async () => {
    const app = await start(2);
    await app.open('m-news');
    app.net.online = false;
    await app.press('[data-action="load-remote"]');
    await app.shown('.reader-remote[data-remote="offline"]');
    expect(app.remote()?.querySelector('[role="alert"] > div')?.textContent).toBe('Loading images needs a connection. Try again when you are online.');
    expect(app.doc()).toContain('Merhaba İpek');
    app.net.online = true;
    await app.press('[data-action="load-remote"]');
    await app.shown('.reader-remote[data-remote="loaded"]');
    expect(app.requests().map((s) => s.path.split('/').pop())).toEqual(['0', '1']);
  }, TIMEOUT);

  it('a connection lost half-way keeps the images that came', async () => {
    const app = await start(2);
    let lost = true;
    app.net.routes?.unshift({ method: 'GET', path: /\/remote-images\/1$/, answer: () => {
      if (lost) throw new TypeError('Failed to fetch');
      return new Response(PNG.slice(), { status: 200, headers: { 'Content-Type': 'image/png' } });
    } });
    await app.open('m-news');
    await app.press('[data-action="load-remote"]');
    await app.shown('.reader-remote[data-remote="offline"]');
    expect(app.doc().split(DATA_URL)).toHaveLength(2);
    lost = false;
    await app.press('[data-action="load-remote"]');
    await app.shown('.reader-remote[data-remote="loaded"]');
    expect(app.doc().split(DATA_URL)).toHaveLength(3);
  }, TIMEOUT);
});
