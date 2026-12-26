// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.12d — one-click unsubscribe in the shipped app (docs/product/ux.md "Unsubscribe", RFC 8058, I-08). A fake server;
// expected:
// P22.04: the offer is in the More menu of the bar, the question is a dialog, the result stands in the message.
//   * a newsletter with the full header pair and a DKIM signature over it gets the offer; the click asks for confirmation,
//     the confirmation makes exactly one POST for the message, naming no URL; without it none is made;
//   * in Spam it is withheld with a reason; an ordinary message has no offer;
//   * the offer is still there when the message opens from the cache;
//   * 409: the sender offers no verified one-click unsubscribe (EN + TR), and there is no "try again".
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACC, ORG, cleanUpApps, mailbox, openApp, type Mail, type Net, type SignInOptions } from './app-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 30_000;
const LIST = [
  { name: 'DKIM-Signature', value: 'v=1; a=rsa-sha256; d=news.example; s=s1; h=from:list-unsubscribe:list-unsubscribe-post; bh=x; b=y' },
  { name: 'List-Unsubscribe', value: '<mailto:u@news.example>, <https://news.example/u?t=1>' },
  { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
];
const mail = (id: string, minute: number, box = 'in'): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders: [box], from: { name: 'Bülten', address: 'n@news.example' }, subject: `Konu ${id}`, seen: true,
});

async function start(o: SignInOptions & { refuse?: boolean } = {}) {
  const net: Net = { online: true };
  mailbox(net, ACC, {
    folders: [folder('in', 'INBOX', 'inbox'), folder('junk', 'Spam', 'junk')],
    mails: [mail('m-news', 30), mail('m-plain', 20), mail('m-junk', 10, 'junk')],
  });
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?/, answer: (s) => ({
      kind: 'text', content: 'Merhaba', simplified: false, remote_images: 0, inline: [], headers: s.path.includes('m-plain') ? LIST.slice(1) : LIST, headers_truncated: false,
    }) },
    { method: 'POST', path: /\/unsubscribe$/, answer: () => (o.refuse
      ? new Response(JSON.stringify({ error: { code: 'conflict', message: 'x', retryable: false, request_id: 'r' } }), { status: 409 })
      : { status: 'accepted', host: 'news.example' }) },
  );
  const app = await openApp(net, o);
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
  const posts = () => app.seen.filter((s) => s.method === 'POST' && s.path.endsWith('/unsubscribe'));
  return Object.assign(app, { shown, open, posts });
}

describe('one-click unsubscribe (P21.12d)', () => {
  it('is offered, confirmed, and one request names only the message', async () => {
    const app = await start();
    await app.open('m-news');
    await app.onOpen('unsubscribe');
    expect(app.el.querySelector('[role="dialog"] h2')?.textContent).toBe('Unsubscribe from Bülten?');
    expect(app.el.querySelector('[role="dialog"] [data-unsubscribe="confirm"]')?.textContent).toContain('news.example');
    expect((document.activeElement as HTMLElement).dataset['action']).toBe('unsubscribe-cancel');
    await app.press('[data-action="unsubscribe-cancel"]');
    await app.settle();
    expect(app.posts()).toEqual([]);
    expect((document.activeElement as HTMLElement).dataset['action']).toBe('more');
    await app.onOpen('unsubscribe');
    await app.press('[data-action="unsubscribe-confirm"]');
    await app.shown('[data-unsubscribe="done"]');
    expect(app.posts().map((s) => [s.path, s.org, s.body])).toEqual([[`/v1/accounts/${ACC}/messages/m-news/unsubscribe`, ORG, undefined]]);
    expect(app.posts()[0]?.headers.get('Idempotency-Key')).toMatch(/.{16}/);
  }, TIMEOUT);

  it('still offered when the message opens from the cache', async () => {
    const app = await start();
    await app.open('m-news');
    await app.open('m-plain');
    await app.press('.reader-bar [data-action="more"]');
    await app.shown('.reader-bar [data-action="headers"]');
    expect(app.el.querySelector('[data-unsubscribe], [data-action="unsubscribe"]')).toBeNull(); // its signature does not cover the list headers
    await app.press('.reader-bar [data-action="more"]');
    app.net.online = false;
    await app.open('m-news');
    await app.press('.reader-bar [data-action="more"]');
    await app.shown('[data-action="unsubscribe"]');
  }, TIMEOUT);

  it('is withheld in Spam', async () => {
    const app = await start();
    await app.shown('[data-folder-id="junk"]');
    await app.press('[data-folder-id="junk"]');
    await app.open('m-junk');
    await app.shown('[data-unsubscribe="withheld"]');
    await app.press('.reader-bar [data-action="more"]');
    await app.shown('.reader-bar [data-action="headers"]');
    expect(app.el.querySelector('[data-action="unsubscribe"]')).toBeNull();
  }, TIMEOUT);

  it.each([
    ['en', 'This sender offers no verified one-click unsubscribe.'],
    ['tr', 'Bu gönderenin doğrulanmış tek tıkla abonelikten çıkma seçeneği yok.'],
  ])('a refusal of the server is told as it is (%s)', async (language, text) => {
    const app = await start({ refuse: true, language });
    await app.open('m-news');
    await app.onOpen('unsubscribe');
    await app.press('[data-action="unsubscribe-confirm"]');
    await app.shown('[data-unsubscribe="unavailable"]');
    expect(app.el.querySelector('.reader-unsubscribe [role="alert"]')?.textContent).toBe(text);
    expect(app.el.querySelector('[data-action="unsubscribe-retry"]')).toBeNull();
    expect(app.posts()).toHaveLength(1);
  }, TIMEOUT);
});
