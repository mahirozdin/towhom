// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.08a — an HTML message looks the same on every opening in the shipped app (ADR-0034, docs/development/live-mvp/
// p21-wiring.md). Expected:
//   * the second opening shows the table and the links again without another body request, also offline and in a new
//     App on the same store;
//   * a remote image is blocked again after reopening; nothing is asked for by itself;
//   * a `cid:` image is asked for again online; offline it is missing while the rest stands, and its bytes are never kept;
//   * a body stored before the kind was kept opens as text and is fetched once more; offline the text stays;
//   * HTML over the cache limit is fetched again online; offline its text opens and the reader says so (EN + TR).
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MessageReaderView } from '../src/features/mail/MessageReader';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { MAX_CACHED_HTML_BYTES } from '../src/store/bodyCache';
import { pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { ACC, cleanUpApps, mailbox, openApp, unmount, type Mail, type Net, type SignInOptions } from './app-support';
import { folder } from './store-support';

cleanUpApps();

const TIMEOUT = 30_000;
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const DATA_URL = `data:image/png;base64,${btoa(String.fromCharCode(...PNG))}`;
const TABLE = '<table><tbody><tr><td>Fatura</td><td>₺120</td></tr></tbody></table><p><a href="https://ornek.example/fatura">Faturayı aç</a></p>';
const mail = (id: string, minute: number): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders: ['f-inbox'], from: { name: 'Bülten', address: 'bulten@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba', seen: true,
});
const NOTE = 'This is a simplified version of the message. The original layout is shown when the server can be reached.';

interface Body { content: string; inline?: unknown[]; remote?: number }

function server(body: Body): Net {
  const net: Net = { online: true };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox')], mails: [mail('m-news', 30), mail('m-other', 20)] });
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/messages\/m-news\/body\?/, answer: () => ({ kind: 'html', content: body.content, simplified: false, remote_images: body.remote ?? 0, inline: body.inline ?? [] }) },
    { method: 'GET', path: /\/messages\/m-other\/body\?/, answer: () => ({ kind: 'text', content: 'Düz metin', simplified: false, remote_images: 0, inline: [] }) },
    { method: 'GET', path: /\/attachments\/2\?/, answer: () => new Response(PNG.slice(), { status: 200, headers: { 'Content-Type': 'image/png' } }) },
  );
  return net;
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
  await shown('.tree-item[data-view="all"]');
  await app.press('.tree-item[data-view="all"]');
  const asked = (part: string) => app.seen.filter((s) => s.path.includes(`/messages/m-news/${part}`)).length;
  const doc = () => app.el.querySelector('.reader-message iframe')?.getAttribute('srcdoc') ?? '';
  const note = () => app.el.querySelector('[data-simplified]')?.textContent ?? null;
  return Object.assign(app, { open, asked, doc, note, shown });
}

describe('HTML mail looks the same again (P21.08a)', () => {
  it('the table and the link stand again without a second body request: at once, offline and in a new App', async () => {
    const net = server({ content: TABLE });
    const app = await start(net);
    await app.open('m-news');
    const first = app.doc();
    expect(first).toContain('<td>Fatura</td>');
    expect(first).toContain('href="https://ornek.example/fatura"');
    expect(app.asked('body')).toBe(1);
    await app.open('m-other');
    expect(app.doc()).toContain('Düz metin');
    await app.open('m-news');
    expect(app.doc()).toBe(first);
    net.online = false;
    await app.open('m-other');
    await app.open('m-news');
    expect(app.doc()).toBe(first);
    expect(app.note()).toBeNull();
    expect(app.asked('body')).toBe(1);
    // the app goes away and comes back on the same device
    await unmount();
    net.online = true;
    const again = await start(net, { store: () => app.store });
    await again.open('m-news');
    expect(again.doc()).toBe(first);
    expect(again.asked('body')).toBe(0);
  }, TIMEOUT);

  it('a remote image is blocked again after reopening', async () => {
    const app = await start(server({ content: `${TABLE}<img data-towhom-remote="0" alt="">`, remote: 1 }));
    await app.open('m-news');
    await app.open('m-other');
    await app.open('m-news');
    expect(app.el.querySelector('.reader-remote')?.getAttribute('data-remote')).toBe('blocked');
    expect(app.asked('remote-images')).toBe(0);
    expect(app.doc()).not.toContain('data:image');
  }, TIMEOUT);

  it('a cid: image is asked for again online and is missing offline while the rest stands', async () => {
    const net = server({
      content: `${TABLE}<img src="cid:logo@ornek" alt="Logo">`,
      inline: [{ content_id: 'logo@ornek', part_id: '2', content_type: 'image/png', size: PNG.length }],
    });
    const app = await start(net);
    await app.open('m-news');
    expect(app.doc()).toContain(DATA_URL);
    expect(app.asked('attachments/2')).toBe(1);
    expect(JSON.stringify(await (app.store as MailStoreCaller).call('getBody', 'm-news'))).not.toContain('data:image');
    await app.open('m-other');
    await app.open('m-news');
    await app.until(() => app.doc().includes(DATA_URL));
    expect(app.doc()).toContain(DATA_URL);
    expect(app.asked('attachments/2')).toBe(2);
    net.online = false;
    await app.open('m-other');
    await app.open('m-news');
    expect(app.doc()).toContain('<td>Fatura</td>');
    expect(app.doc()).not.toContain('data:image');
    expect(app.asked('body')).toBe(1);
  }, TIMEOUT);

  it('a body stored before the kind was kept opens as text offline and is replaced once online', async () => {
    const net = server({ content: TABLE });
    const app = await start(net);
    const store = app.store;
    // a row of the previous schema version: its text, and no kind
    let old = true;
    const call = store.call.bind(store);
    store.call = (async (method: never, ...args: never[]) => {
      if (method === 'putBody') old = false;
      if (method === 'getBody' && old) return { kind: null, text: 'Fatura ₺120' };
      return (call as (...a: never[]) => Promise<unknown>)(method, ...args);
    }) as typeof store.call;
    net.online = false;
    await app.open('m-news');
    expect(app.doc()).toContain('Fatura ₺120');
    expect(app.note()).toBeNull();
    net.online = true;
    await app.press('.inbox-row[data-message-id="m-other"]');
    await app.settle();
    await app.press('.inbox-row[data-message-id="m-news"]');
    await app.until(() => app.doc().includes('<td>Fatura</td>'));
    expect(app.doc()).toContain('<td>Fatura</td>');
    expect(app.asked('body')).toBe(1);
  }, TIMEOUT);

  it('over the cache limit the message is fetched again online; offline its text opens with a note', async () => {
    const net = server({ content: `${TABLE}<p>${'a'.repeat(MAX_CACHED_HTML_BYTES)}</p>` });
    const app = await start(net);
    await app.open('m-news');
    expect(app.doc()).toContain('<td>Fatura</td>');
    await app.open('m-other');
    await app.open('m-news');
    await app.until(() => app.asked('body') === 2 && app.doc().includes('<td>Fatura</td>'));
    expect(app.doc()).toContain('<td>Fatura</td>');
    expect(app.asked('body')).toBe(2);
    expect(app.note()).toBeNull();
    net.online = false;
    await app.open('m-other');
    await app.open('m-news');
    await app.until(() => app.note() !== null);
    expect(app.note()).toBe(NOTE);
    expect(app.doc()).toContain('Fatura');
    expect(app.doc()).not.toContain('<td>');
  }, TIMEOUT);

  it('the note is Turkish in Turkish', () => {
    const message: StoredMessage = {
      messageId: 'm', accountId: ACC, threadId: 't', receivedAt: '2026-12-20T09:00:00Z', size: 1, revision: 1, folderIds: [], pending: false,
      importance: pendingImportance(), flags: { seen: true, flagged: false, answered: false, draft: false }, envelope: null,
    };
    expect(renderToStaticMarkup(<I18nProvider locale="tr"><MessageReaderView message={message} state={{ step: 'ready', body: { kind: 'text', content: 'x' }, simplified: true }} /></I18nProvider>))
      .toContain('Bu, iletinin sadeleştirilmiş sürümü.');
  });
});
