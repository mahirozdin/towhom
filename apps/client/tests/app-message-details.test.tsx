// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.12c — message details in the shipped app (docs/development/live-mvp/p21-wiring.md, docs/product/ux.md UX-03,
// ADR-0034). Expected:
//   * Details shows From, To, Cc, Reply-To, date and the Authentication-Results the backend vouches for (P21.14: never one
//     taken from the header list, which the sender can write), then every header field of the answer, as
//     text (a value with markup stays text), and says when the server cut the list;
//   * both are in the More menu of the bar over the message (P22.04); what opens takes the focus;
//   * "Show source" makes one request pair, and none was made before the click; the source stands escaped in the sandboxed
//     frame; without a connection it says so and the same button tries again;
//   * the fields survive a cached open without another request, sealed; a copy stored without them asks once, when Details
//     opens; a server that sends none: "not available".
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailStoreCaller } from '../src/store/mailbox';
import { ACC, cleanUpApps, mailbox, openApp, unmount, type Mail, type Net, type SignInOptions } from './app-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 30_000;
const HEADERS = [
  { name: 'Received', value: 'from a.example by mx.example; Sun, 20 Dec 2026 12:30:00 +0300' },
  { name: 'Authentication-Results', value: 'mx.example; dkim=pass header.d=example.com' },
  { name: 'Authentication-Results', value: 'forged.example; dkim=pass' },
  { name: 'X-Odd', value: '<img src=x onerror=alert(1)>' },
];
const SOURCE = 'From: a@example.com\r\nSubject: =?UTF-8?Q?=C5=9E?=\r\n\r\n<script>alert(1)</script> Şule';
const mail = (id: string, minute: number): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders: ['in'], from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: `Konu ${id}`, seen: true,
});

const CHECKS = 'mx.example; dkim=pass header.d=example.com';

function server(o: { headers?: typeof HEADERS | null; cut?: boolean; checks?: string | null } = {}) {
  const net: Net = { online: true };
  const state = { headers: o.headers === undefined ? HEADERS : o.headers, checks: o.checks === undefined ? CHECKS : o.checks };
  const box = mailbox(net, ACC, { folders: [folder('in', 'INBOX', 'inbox')], mails: [mail('m-1', 30), mail('m-2', 20)] });
  net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, answer: (s) => {
    const r = box.envelopes(s);
    return { ...r, envelopes: r.envelopes.map((e) => ({ ...e, cc: [{ name: 'Işık', address: 'isik@example.com' }], reply_to: [{ name: '', address: 'yanit@example.com' }] })) };
  } });
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: (s) => ({ grant: `g-${new URL(s.path, 'https://x.example').searchParams.get('target')}`, url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?grant=g-body$/, answer: () => ({
      kind: 'html', content: '<p>Merhaba</p>', simplified: false, remote_images: 0, inline: [],
      ...(state.headers ? { headers: state.headers, headers_truncated: o.cut ?? false, ...(state.checks === null ? {} : { authentication_results: state.checks }) } : {}),
    }) },
    { method: 'GET', path: /\/source\?grant=g-raw$/, answer: () => new Response(new TextEncoder().encode(SOURCE), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }) },
  );
  return { net, state };
}

async function start(net: Net, o: SignInOptions = {}) {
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
  const asked = (part: string) => app.seen.filter((s) => s.path.includes(`/messages/m-1/${part}`)).map((s) => s.path.split('/m-1/')[1]);
  const pairs = (list: string) => [...app.el.querySelectorAll(`${list} > div`)].map((d) => [d.querySelector('dt')?.textContent, d.querySelector('dd')?.textContent]);
  return Object.assign(app, { shown, open, asked, pairs });
}

describe('message details (P21.12c)', () => {
  it('shows who, when, the checks and every field as text', async () => {
    const app = await start(server().net);
    await app.open('m-1');
    expect(app.el.querySelector('.reader-headers')).toBeNull();
    expect(app.el.querySelector('[data-action="headers"]')).toBeNull();
    await app.press('.reader-bar [data-action="more"]');
    expect(app.el.querySelector('[data-action="headers"]')?.textContent).toBe('Details');
    await app.press('.reader-bar [data-action="more"]');
    await app.onOpen('headers');
    const summary = Object.fromEntries(app.pairs('.reader-details')) as Record<string, string>;
    expect(summary).toMatchObject({
      From: 'Ayşe <ayse@example.com>', To: 'me@example.org', Cc: 'Işık <isik@example.com>', 'Reply-To': 'yanit@example.com',
      'Authentication results': 'mx.example; dkim=pass header.d=example.com',
    });
    expect(summary.Date).toContain('2026');
    expect((document.activeElement as HTMLElement).dataset['panel']).toBe('headers');
    expect(app.pairs('.reader-headers')).toEqual(HEADERS.map((h) => [h.name, h.value]));
    expect(app.el.querySelector('.reader-message img')).toBeNull();
    expect(app.el.querySelector('[data-headers-cut]')).toBeNull();
    await app.onOpen('headers');
    expect(app.el.querySelector('.reader-details')).toBeNull();
  }, TIMEOUT);

  it('a result the backend does not vouch for is no result, though the header stays in the list (P21.14)', async () => {
    const { net } = server({ checks: null });
    const app = await start(net);
    const labels = () => app.pairs('.reader-details').map(([k]) => k);
    await app.open('m-1');
    await app.onOpen('headers');
    await app.settle();
    expect(labels()).toEqual(['From', 'To', 'Cc', 'Reply-To', 'Date']);
    expect(app.pairs('.reader-headers')).toEqual(HEADERS.map((h) => [h.name, h.value]));
    // the same from the device's copy, without asking again
    await app.open('m-2');
    await app.open('m-1');
    await app.onOpen('headers');
    await app.settle();
    expect(labels()).not.toContain('Authentication results');
    expect(app.asked('body')).toHaveLength(1);
  }, TIMEOUT);

  it('the trusted result survives a cached open; a copy from before asks once and shows none until then (P21.14)', async () => {
    const { net } = server();
    const app = await start(net);
    const checks = () => (Object.fromEntries(app.pairs('.reader-details')) as Record<string, string>)['Authentication results'];
    await app.open('m-1');
    await app.open('m-2');
    await app.open('m-1');
    await app.onOpen('headers');
    expect(checks()).toBe(CHECKS);
    expect(app.asked('body')).toHaveLength(1);
    // a copy as P21.12 stored it: the fields, and no word about a trusted result
    await app.open('m-2');
    await (app.store as unknown as MailStoreCaller).call('putBody', 'm-1', { kind: 'text', text: 'Merhaba', headers: { fields: HEADERS, cut: false } }, '2026-12-20T10:00:00Z');
    net.online = false;
    await app.open('m-1');
    await app.onOpen('headers');
    await app.settle();
    expect(checks()).toBeUndefined();
    expect(app.pairs('.reader-headers')).toHaveLength(HEADERS.length);
    net.online = true;
    await app.open('m-2');
    await app.open('m-1');
    await app.onOpen('headers');
    await app.until(() => checks() !== undefined);
    expect(checks()).toBe(CHECKS);
    const asked = app.asked('body').length;
    await app.open('m-2');
    await app.open('m-1');
    await app.onOpen('headers');
    await app.settle();
    expect(checks()).toBe(CHECKS);
    expect(app.asked('body')).toHaveLength(asked);
  }, TIMEOUT);

  it('Turkish; a cut list says so', async () => {
    const app = await start(server({ cut: true }).net, { language: 'tr' });
    await app.open('m-1');
    await app.press('.reader-bar [data-action="more"]');
    expect(app.el.querySelector('[data-action="headers"]')?.textContent).toBe('Ayrıntılar');
    await app.press('.reader-bar [data-action="more"]');
    await app.onOpen('headers');
    expect(app.pairs('.reader-details').map(([k]) => k)).toEqual(['Kimden', 'Kime', 'Bilgi (Cc)', 'Yanıt adresi', 'Tarih', 'Kimlik doğrulama sonuçları']);
    expect(app.el.querySelector('[data-headers-cut]')?.textContent).toBe('Bu liste kısaltıldı. Tamamı kaynakta.');
  }, TIMEOUT);

  it('the source is asked for once, on the click, and stands escaped in the sandboxed frame', async () => {
    const app = await start(server().net);
    await app.open('m-1');
    await app.onOpen('headers');
    await app.settle();
    expect(app.asked('source')).toEqual([]);
    expect(app.asked('stream-grant')).toEqual(['stream-grant?target=body']);
    await app.press('.reader-bar [data-action="more"]');
    expect(app.el.querySelector('[data-action="source"]')?.textContent).toBe('Show source');
    await app.press('.reader-bar [data-action="more"]');
    await app.onOpen('source');
    await app.shown('.reader-source iframe');
    const frame = app.el.querySelector('.reader-source iframe');
    expect(frame?.getAttribute('sandbox')).not.toContain('allow-scripts');
    expect(frame?.getAttribute('srcdoc')).toContain('&lt;script&gt;alert(1)&lt;/script&gt; Şule');
    await app.onOpen('source');
    expect(app.el.querySelector('.reader-source')).toBeNull();
    await app.onOpen('source');
    await app.shown('.reader-source iframe');
    expect(app.asked('source')).toHaveLength(1);
    expect(app.asked('stream-grant')).toEqual(['stream-grant?target=body', 'stream-grant?target=raw']);
    // it is never kept on the device
    const kept = await (app.store as unknown as MailStoreCaller).call('getBody', 'm-1');
    expect(JSON.stringify(kept)).not.toContain('alert(1)</script>');
  }, TIMEOUT);

  it('offline the fields of an opened message are there; the source needs a connection and can be tried again', async () => {
    const { net } = server();
    const app = await start(net);
    await app.open('m-1');
    await app.open('m-2');
    net.online = false;
    await app.open('m-1');
    await app.onOpen('headers');
    expect(app.pairs('.reader-headers')).toHaveLength(HEADERS.length);
    expect(app.asked('body')).toHaveLength(1);
    await app.onOpen('source');
    await app.shown('[data-source="offline"]');
    expect(app.el.querySelector('[data-source="offline"]')?.textContent).toContain('needs a connection');
    net.online = true;
    await app.press('[data-action="source-retry"]');
    await app.shown('.reader-source iframe');
  }, TIMEOUT);

  it('a copy stored without them asks once when Details opens; a server that has none says so', async () => {
    const { net, state } = server({ headers: null });
    const first = await start(net);
    await first.open('m-1');
    await first.onOpen('headers');
    await first.shown('[data-panel-empty="headers"]');
    await first.settle();
    expect(first.asked('body')).toHaveLength(1); // just fetched: the server has none
    expect(first.el.querySelector('[data-panel-empty="headers"]')?.textContent).toBe('Headers are not available for this copy of the message.');
    expect(first.pairs('.reader-details').map(([k]) => k)).toContain('From');
    await unmount();
    state.headers = HEADERS; // the server was updated
    const app = await start(net, { store: () => first.store });
    await app.open('m-1');
    expect(app.asked('body')).toHaveLength(0);
    await app.onOpen('headers');
    await app.shown('.reader-headers');
    expect(app.asked('body')).toHaveLength(1);
    await app.open('m-2');
    await app.open('m-1');
    await app.onOpen('headers');
    await app.shown('.reader-headers');
    expect(app.asked('body')).toHaveLength(1);
  }, TIMEOUT);
});
