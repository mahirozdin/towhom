// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P11.04 acceptance — remote content, links, unsubscribe. Expected behaviour from docs/product/ux.md ("Remote content
// loads only on user action and then through the backend image proxy"; "External links open in the system browser
// after an explicit action"; "One-click unsubscribe is offered only when RFC 8058 headers and a safe HTTPS POST target
// exist; never for suspected spam/phishing"), ADR-0003 step 3 and .claude/rules/mime-reader.md:
//   * remote images (server placeholders `data-towhom-remote="n"`) stay blocked and counted until the user loads them;
//     loading asks the proxy for indices only (never a URL), a few at a time; one failure never stops the others;
//   * only real PNG/GIF/JPEG/WebP bytes (sniffed, the declared type is ignored) within the size bound become data:
//     URLs; SVG, HTML or oversized replies and anything not produced that way never reach an <img>;
//   * RFC 8058: exactly one List-Unsubscribe with an HTTPS URI + exactly one "List-Unsubscribe=One-Click" + a DKIM
//     signature covering both; credentials, IP literals, local names and http/mailto targets are not offered;
//     junk-folder, phishing-flagged and spoofed-name mail never get it (a notice says why); a confirm step comes first;
//   * EN + TR strings.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageCard, type MessageCardProps } from '../src/features/mail/MessageReader';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { externalLinkTarget } from '../src/reader/frame';
import {
  MAX_PROXIED_IMAGE_BYTES, MAX_REMOTE_IMAGES, REMOTE_CONCURRENCY, RemoteContentUnavailableError, type RemoteImageSource,
  isProxiedImageUrl, loadRemoteImages, proxiedImageDataUrl, remoteImageIndices, sniffImage,
} from '../src/reader/remote';
import { createMailSanitizer } from '../src/reader/sanitize';
import {
  type HeaderField, type UnsubscribeRisk, type UnsubscribeSource, UnsubscribeUnavailableError, oneClickTarget, unsubscribeOffer,
} from '../src/reader/unsubscribe';
import type { StoredMessage } from '../src/store/localStore';

const sanitizer = createMailSanitizer(window);
const parser = new DOMParser();
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const GIF = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);
const blob = (b: Uint8Array, type = 'image/png') => new Blob([b as BlobPart], { type });
const PNG_URL = `data:image/png;base64,${btoa(String.fromCharCode(...PNG))}`;
const enc = (s: string) => new TextEncoder().encode(s);

describe('remote images stay blocked until loaded through the proxy', () => {
  const body = '<p>Merhaba</p><img data-towhom-remote="0" alt="logo"><p><img data-towhom-remote="1" width="600"></p>';
  const imgs = (html: string) => Array.from(parser.parseFromString(html, 'text/html').querySelectorAll('img'));

  it('by default every placeholder is an empty img, counted as blocked, and the attribute is gone', () => {
    const r = sanitizer.sanitize(body);
    expect(r.counts.remoteBlocked).toBe(2);
    expect(r.counts.remoteLoaded).toBe(0);
    expect(imgs(r.html).map((i) => i.getAttribute('src'))).toEqual([null, null]);
    expect(r.html).not.toContain('data-towhom-remote');
    expect(sanitizer.audit(r.html)).toEqual([]);
  });

  it('a loaded image fills exactly its placeholder; the others stay blocked', () => {
    const r = sanitizer.sanitize(body, { remote: { 1: PNG_URL } });
    expect(imgs(r.html).map((i) => i.getAttribute('src'))).toEqual([null, PNG_URL]);
    expect(r.counts).toMatchObject({ remoteLoaded: 1, remoteBlocked: 1 });
    expect(sanitizer.audit(r.html)).toEqual([]);
  });

  it.each([
    ['svg', `data:image/svg+xml;base64,${btoa('<svg onload="x()"/>')}`],
    ['html', 'data:text/html;base64,PHNjcmlwdD4='],
    ['remote url', 'https://tracker.example/p.gif'],
    ['javascript', 'javascript:alert(1)'],
    ['not base64', 'data:image/png,<svg>'],
    ['too large', `data:image/png;base64,${'A'.repeat(MAX_PROXIED_IMAGE_BYTES * 2)}`],
  ])('a %s value is never placed on a placeholder', (_k, url) => {
    const r = sanitizer.sanitize(body, { remote: { 0: url, 1: url } });
    expect(imgs(r.html).map((i) => i.getAttribute('src'))).toEqual([null, null]);
    expect(r.counts.remoteLoaded).toBe(0);
  });

  it('a placeholder on another element, a bad index or an img that keeps its own src is never filled', () => {
    const r = sanitizer.sanitize('<div data-towhom-remote="0">x</div><img data-towhom-remote="1e3"><img data-towhom-remote="0" src="cid:a">',
      { remote: { 0: PNG_URL, 1000: PNG_URL }, inline: { a: PNG_URL } });
    expect(r.html).not.toContain('data-towhom-remote');
    expect(imgs(r.html).map((i) => i.getAttribute('src'))).toEqual([null, PNG_URL]);
    expect(r.counts.remoteLoaded).toBe(0);
  });

  it('a raw remote src (not a server placeholder) stays blocked even when images were loaded', () => {
    const r = sanitizer.sanitize('<img src="https://tracker.example/p.gif">', { remote: { 0: PNG_URL } });
    expect(imgs(r.html)[0]?.getAttribute('src')).toBeNull();
    expect(r.counts.remoteBlocked).toBe(1);
  });

  it('finds placeholder indices (unique, sorted), none in text or oversized bodies', () => {
    expect(remoteImageIndices({ kind: 'html', content: '<img data-towhom-remote="2"><img data-towhom-remote="0"><img data-towhom-remote="2"><img data-towhom-remote="x">' }, parser))
      .toEqual([0, 2]);
    expect(remoteImageIndices({ kind: 'text', content: '<img data-towhom-remote="0">' }, parser)).toEqual([]);
    expect(remoteImageIndices({ kind: 'html', content: '<p>no images</p>' }, parser)).toEqual([]);
  });
});

describe('proxied bytes', () => {
  it('sniffs PNG, GIF, JPEG and WebP and nothing else', () => {
    expect([PNG, GIF, JPEG, WEBP].map(sniffImage)).toEqual(['image/png', 'image/gif', 'image/jpeg', 'image/webp']);
    expect(sniffImage(enc('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffImage(enc('<html><script>'))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });

  it('turns real image bytes into a data: URL of the sniffed type, whatever type was declared', async () => {
    expect(await proxiedImageDataUrl(blob(PNG, 'text/html'))).toBe(PNG_URL);
    expect(await proxiedImageDataUrl(blob(GIF, 'image/png'))).toMatch(/^data:image\/gif;base64,/);
    expect(isProxiedImageUrl(PNG_URL)).toBe(true);
  });

  it('refuses SVG or HTML labelled as an image, empty and oversized replies', async () => {
    expect(await proxiedImageDataUrl(blob(enc('<svg onload="x()"/>'), 'image/png'))).toBeNull();
    expect(await proxiedImageDataUrl(blob(new Uint8Array()))).toBeNull();
    const big = new Uint8Array(MAX_PROXIED_IMAGE_BYTES + 1);
    big.set(PNG);
    expect(await proxiedImageDataUrl(blob(big))).toBeNull();
  });
});

describe('loading through the proxy', () => {
  it('asks for indices only, at most a few at a time, and keeps going after a failure', async () => {
    let inFlight = 0;
    let peak = 0;
    const calls: unknown[][] = [];
    const source: RemoteImageSource = async (...args) => {
      calls.push(args.slice(0, 3));
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      if (args[2] === 1) throw new Error('proxy 502');
      if (args[2] === 2) return blob(enc('<svg/>'));
      return blob(PNG);
    };
    const r = await loadRemoteImages(source, 'acc-1', 'm-1', [0, 1, 2, 3, 4, 5, 6, 7]);
    expect(calls).toHaveLength(8);
    expect(calls.every((c) => c[0] === 'acc-1' && c[1] === 'm-1' && typeof c[2] === 'number')).toBe(true);
    expect(peak).toBeLessThanOrEqual(REMOTE_CONCURRENCY);
    expect(Object.keys(r.images).map(Number).sort((a, b) => a - b)).toEqual([0, 3, 4, 5, 6, 7]);
    expect(r).toMatchObject({ failed: 2, unavailable: false });
  });

  it('stops when the server has no proxy, and never asks for more than the bound', async () => {
    const off = vi.fn<RemoteImageSource>(() => Promise.reject(new RemoteContentUnavailableError()));
    expect(await loadRemoteImages(off, 'a', 'm', [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])).toMatchObject({ unavailable: true, images: {} });
    expect(off.mock.calls.length).toBeLessThanOrEqual(REMOTE_CONCURRENCY);
    const many = vi.fn<RemoteImageSource>(() => Promise.resolve(blob(PNG)));
    await loadRemoteImages(many, 'a', 'm', Array.from({ length: MAX_REMOTE_IMAGES + 20 }, (_, i) => i));
    expect(many).toHaveBeenCalledTimes(MAX_REMOTE_IMAGES);
  });
});

describe('links open only as http(s)/mailto, on click, outside the app', () => {
  it('keeps the link target inert in the frame and hands only safe schemes to the system browser', () => {
    const r = sanitizer.sanitize('<a href="https://example.com/a">a</a><a href="javascript:alert(1)">b</a><a href="mailto:x@example.com">c</a><a href="#top">d</a>');
    const links = Array.from(parser.parseFromString(r.html, 'text/html').querySelectorAll('a'));
    expect(links.map((a) => [a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('rel')])).toEqual([
      ['https://example.com/a', '_blank', 'noopener noreferrer'],
      [null, null, null],
      ['mailto:x@example.com', '_blank', 'noopener noreferrer'],
      ['#top', null, 'noopener noreferrer'],
    ]);
    expect(links.map((a) => externalLinkTarget(a.getAttribute('href')))).toEqual(['https://example.com/a', null, 'mailto:x@example.com', null]);
  });
});

const DKIM: HeaderField = { name: 'DKIM-Signature', value: 'v=1; a=rsa-sha256; d=news.example; s=s1;\r\n h=From:To:Subject:List-Unsubscribe:List-Unsubscribe-Post; bh=x; b=y' };
const rfc8058 = (target = 'https://news.example/u/opaque-token', extra: HeaderField[] = []): HeaderField[] => [
  { name: 'From', value: 'News <news@news.example>' },
  { name: 'List-Unsubscribe', value: `<mailto:u@news.example?subject=unsub>, <${target}>` },
  { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
  DKIM, ...extra,
];
const clean: UnsubscribeRisk = { inJunk: false, reasons: [], spoofedName: false };

describe('RFC 8058 one-click unsubscribe', () => {
  it('is offered for the full header pair with a DKIM signature covering both, naming the target host', () => {
    expect(unsubscribeOffer(rfc8058(), clean)).toEqual({ kind: 'one-click', host: 'news.example' });
    // folded and differently cased fields are the same fields
    expect(unsubscribeOffer([
      { name: 'list-unsubscribe', value: '\r\n <https://news.example/u?id=%C3%A7>' },
      { name: 'LIST-UNSUBSCRIBE-POST', value: ' List-Unsubscribe=One-Click ' }, DKIM,
    ], clean)).toEqual({ kind: 'one-click', host: 'news.example' });
  });

  it.each<[string, HeaderField[]]>([
    ['no headers', []],
    ['no List-Unsubscribe-Post', rfc8058().filter((h) => h.name !== 'List-Unsubscribe-Post')],
    ['a different Post value', rfc8058().map((h) => (h.name === 'List-Unsubscribe-Post' ? { ...h, value: 'List-Unsubscribe=Maybe' } : h))],
    ['mailto only', rfc8058().map((h) => (h.name === 'List-Unsubscribe' ? { ...h, value: '<mailto:u@news.example>' } : h))],
    ['an http target', rfc8058('http://news.example/u')],
    ['credentials in the URL', rfc8058('https://user:pw@news.example/u')],
    ['an IPv4 literal', rfc8058('https://10.0.0.5/u')],
    ['an IPv6 literal', rfc8058('https://[::1]/u')],
    ['a local name', rfc8058('https://intranet/u')],
    ['a .localhost name', rfc8058('https://a.localhost/u')],
    ['a space in the URL', rfc8058('https://news.example/u x')],
    ['two List-Unsubscribe fields', rfc8058(undefined, [{ name: 'List-Unsubscribe', value: '<https://other.example/u>' }])],
    ['two Post fields', rfc8058(undefined, [{ name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' }])],
    ['no DKIM signature', rfc8058().filter((h) => h.name !== 'DKIM-Signature')],
    ['DKIM not covering the Post field', rfc8058().map((h) => (h.name === 'DKIM-Signature' ? { ...h, value: 'v=1; d=news.example; h=From:List-Unsubscribe; b=y' } : h))],
    ['a URI outside angle brackets', rfc8058().map((h) => (h.name === 'List-Unsubscribe' ? { ...h, value: 'https://news.example/u' } : h))],
  ])('is not offered with %s', (_k, headers) => {
    expect(unsubscribeOffer(headers, clean)).toEqual({ kind: 'none' });
  });

  it('is not offered when the body stream delivered no headers', () => {
    expect(unsubscribeOffer(undefined, clean)).toEqual({ kind: 'none' });
    expect(oneClickTarget('<https://news.example/u>')?.hostname).toBe('news.example');
  });

  it.each<[string, UnsubscribeRisk]>([
    ['mail in a junk folder', { ...clean, inJunk: true }],
    ['mail flagged phishing_suspected', { ...clean, reasons: ['phishing_suspected'] }],
    ['a display name showing another address', { ...clean, spoofedName: true }],
  ])('is withheld for suspected spam: %s', (_k, risk) => {
    expect(unsubscribeOffer(rfc8058(), risk)).toEqual({ kind: 'withheld' });
  });
});

const T0 = Date.parse('2026-12-01T08:00:00Z');
const message = (over: Partial<StoredMessage> = {}): StoredMessage => ({
  messageId: 'm-1', accountId: 'acc-1', threadId: 't-1', receivedAt: new Date(T0).toISOString(), size: 1, revision: 1,
  folderIds: ['in'], pending: false, importance: { decision: 'pending', reasons: [] },
  flags: { seen: false, flagged: false, answered: false, draft: false }, envelope: { sender: 'News <news@news.example>', subject: 'Bülten', snippet: '' },
  ...over,
});
const ready = (content: string, headers?: HeaderField[]) =>
  ({ step: 'ready' as const, body: { kind: 'html' as const, content, ...(headers ? { headers } : {}) } });
const BODY = '<p>Haftalık bülten</p><img data-towhom-remote="0"><img data-towhom-remote="3">';

function staticCard(props: Partial<MessageCardProps>, locale: Locale = 'en'): Document {
  const html = renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <MessageCard message={message()} state={ready(BODY, rfc8058())} sanitizer={sanitizer} parser={parser} {...props} />
    </I18nProvider>,
  );
  return parser.parseFromString(html, 'text/html');
}

describe('reader card (static)', () => {
  it('shows the blocked notice with a Load images action and the Unsubscribe action, EN and TR', () => {
    const en = staticCard({});
    expect(en.querySelector('.reader-remote')?.getAttribute('data-remote')).toBe('blocked');
    expect(en.querySelector('.reader-remote')?.getAttribute('data-remote-count')).toBe('2');
    expect(en.querySelector('[data-action="load-remote"]')?.textContent).toBe('Load images');
    expect(en.querySelector('[data-action="unsubscribe"]')?.textContent).toBe('Unsubscribe');
    expect(en.querySelector('iframe.reader-frame')?.getAttribute('data-remote-blocked')).toBe('2');
    const tr = staticCard({}, 'tr');
    expect(tr.querySelector('[data-action="load-remote"]')?.textContent).toBe('Görselleri yükle');
    expect(tr.querySelector('[data-action="unsubscribe"]')?.textContent).toBe('Abonelikten çık');
    expect(tr.querySelector('.reader-remote [role="note"]')?.textContent).toBe('Gizliliğinizi korumak için bu iletideki uzak görseller engellendi.');
  });

  it('shows no remote notice without placeholders and no unsubscribe without the headers', () => {
    const d = staticCard({ state: ready('<p>düz</p>') });
    expect(d.querySelector('.reader-remote')).toBeNull();
    expect(d.querySelector('[data-unsubscribe]')).toBeNull();
  });

  it('offers nothing while the account folders (junk) are still unknown', () => {
    const d = staticCard({ riskKnown: false });
    expect(d.querySelector('[data-unsubscribe]')).toBeNull();
  });

  it('withholds unsubscribe for junk, phishing-flagged and spoofed mail with a notice', () => {
    for (const props of [
      { inJunk: true },
      { message: message({ importance: { decision: 'important', reasons: ['phishing_suspected'] } }) },
      { message: message({ envelope: { sender: '"news@bank.example" <x@evil.example>', subject: 'x', snippet: '' } }) },
    ]) {
      const d = staticCard(props);
      expect(d.querySelector('[data-action="unsubscribe"]')).toBeNull();
      expect(d.querySelector('[data-unsubscribe="withheld"]')?.textContent).toBe('Unsubscribe is not offered because this message looks like spam or phishing.');
    }
  });
});

describe('reader card (interactive)', () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let host: HTMLElement | null = null;
  afterEach(() => {
    host?.remove();
    host = null;
  });

  async function mount(props: Partial<MessageCardProps>) {
    host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <MessageCard message={message()} state={ready(BODY, rfc8058())} sanitizer={sanitizer} parser={parser} {...props} />
        </I18nProvider>,
      );
    });
    const el = host;
    const click = async (sel: string) => {
      const b = el.querySelector<HTMLButtonElement>(sel);
      if (!b) throw new Error(`missing ${sel}`);
      await act(async () => {
        b.click();
        await new Promise((r) => setTimeout(r, 5));
      });
    };
    return { el, click, unmount: () => act(() => root.unmount()) };
  }
  const srcdoc = (el: HTMLElement) => el.querySelector('iframe.reader-frame')?.getAttribute('srcdoc') ?? '';

  it('nothing is fetched until Load images; then only the placeholders are asked for and filled', async () => {
    const images = vi.fn<RemoteImageSource>((_a, _m, i) => (i === 3 ? Promise.reject(new Error('502')) : Promise.resolve(blob(PNG))));
    const unsubscribe = vi.fn(() => Promise.resolve());
    const { el, click, unmount } = await mount({ remoteContent: { images, unsubscribe } });
    expect(images).not.toHaveBeenCalled();
    expect(srcdoc(el)).not.toContain('data:image/png');
    await click('[data-action="load-remote"]');
    expect(images.mock.calls.map((c) => c.slice(0, 3))).toEqual([['acc-1', 'm-1', 0], ['acc-1', 'm-1', 3]]);
    expect(el.querySelector('.reader-remote')?.getAttribute('data-remote')).toBe('loaded');
    expect(el.querySelector('.reader-remote [role="status"]')?.textContent).toBe('Some images could not be loaded.');
    expect(srcdoc(el)).toContain(PNG_URL);
    expect(el.querySelector('iframe.reader-frame')?.getAttribute('data-remote-loaded')).toBe('1');
    expect(srcdoc(el)).toContain("img-src data:");
    expect(unsubscribe).not.toHaveBeenCalled();
    await unmount();
  });

  it('says so when the server has no image proxy', async () => {
    const images = vi.fn<RemoteImageSource>(() => Promise.reject(new RemoteContentUnavailableError()));
    const { el, click, unmount } = await mount({ remoteContent: { images, unsubscribe: vi.fn() } });
    await click('[data-action="load-remote"]');
    expect(el.querySelector('.reader-remote [role="alert"]')?.textContent).toBe('This server cannot load remote images yet.');
    await unmount();
  });

  it('unsubscribe asks first, cancel sends nothing, confirm sends the message ID only', async () => {
    const unsubscribe = vi.fn<UnsubscribeSource>(() => Promise.resolve());
    const { el, click, unmount } = await mount({ remoteContent: { images: vi.fn(), unsubscribe } });
    await click('[data-action="unsubscribe"]');
    expect(el.querySelector('[data-unsubscribe="confirm"] p')?.textContent)
      .toBe('Unsubscribe from this mailing list? The ToWhom server will send a one-click unsubscribe request to news.example.');
    await click('[data-action="unsubscribe-cancel"]');
    expect(unsubscribe).not.toHaveBeenCalled();
    await click('[data-action="unsubscribe"]');
    await click('[data-action="unsubscribe-confirm"]');
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(unsubscribe.mock.calls[0]?.slice(0, 2)).toEqual(['acc-1', 'm-1']);
    expect(el.querySelector('[data-unsubscribe]')?.getAttribute('data-unsubscribe')).toBe('done');
    await unmount();
  });

  it('reports an unavailable server and a failed request (with retry)', async () => {
    const off = await mount({ remoteContent: { images: vi.fn(), unsubscribe: () => Promise.reject(new UnsubscribeUnavailableError()) } });
    await off.click('[data-action="unsubscribe"]');
    await off.click('[data-action="unsubscribe-confirm"]');
    expect(off.el.querySelector('[data-unsubscribe] [role="alert"]')?.textContent).toBe('This sender offers no verified one-click unsubscribe.');
    await off.unmount();
    off.el.remove();
    const fail = vi.fn(() => Promise.reject(new Error('500')));
    const f = await mount({ remoteContent: { images: vi.fn(), unsubscribe: fail } });
    await f.click('[data-action="unsubscribe"]');
    await f.click('[data-action="unsubscribe-confirm"]');
    expect(f.el.querySelector('[data-unsubscribe]')?.getAttribute('data-unsubscribe')).toBe('failed');
    await f.click('[data-action="unsubscribe-retry"]');
    expect(fail).toHaveBeenCalledTimes(2);
    await f.unmount();
  });
});
