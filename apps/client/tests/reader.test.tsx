// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P6.07 acceptance: sandboxed reader (ADR-0003, .claude/rules/mime-reader.md, G-03 verdict). Expected behaviour from
// the ADR and the G-03 findings, not from a run:
//   * mail renders only in an iframe with sandbox="allow-same-origin" (no scripts, forms, popups, top navigation),
//     srcdoc whose first element is the reader CSP, no referrer;
//   * the G-03 escape probes leave no script, event handler, forbidden tag, fetching CSS or remote resource behind;
//   * remote resources are blocked by default and counted; cid: inline parts resolve; links keep http(s)/mailto/#;
//   * size (2 MiB) and depth (128) bounds run before DOMPurify and open in the simplified text mode;
//   * text/plain is escaped, never parsed as HTML;
//   * a seeded fuzz run leaves no violation and every case finishes within a time bound;
//   * a link opens only on an explicit click and only for http(s)/mailto, outside the app page.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MessageReader } from '../src/features/mail/MessageReader';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { externalLinkTarget, readerDocument } from '../src/reader/frame';
import { MAX_DEPTH, MAX_HTML_BYTES, READER_CSP, READER_SANDBOX } from '../src/reader/policy';
import { ReaderFrame } from '../src/reader/ReaderFrame';
import { createMailSanitizer } from '../src/reader/sanitize';
import { createWebAdapter } from '../src/platform/web';
import { pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import { type MailStoreCaller, unavailableBodySource } from '../src/store/mailbox';
import { fuzzCase } from './reader-support';

const sanitizer = createMailSanitizer(window);
const B = 'https://beacon.example/track';
const S = 'alert(1)';
const fill = (html: string) => html.replace(/\{\{S\}\}/g, S).replace(/\{\{BASE\}\}/g, 'https://beacon.example/').replace(/\{\{B\}\}/g, B);

// The G-03 escape probes (spikes/G-01/src/reader/probes.ts), {{S}} = script signal, {{B}} = remote beacon.
const PROBES: [string, string][] = [
  ['script', '<script>{{S}}</script>'],
  ['img-onerror', '<img src="x:" onerror="{{S}}">'],
  ['svg-onload', '<svg onload="{{S}}"><rect width="4" height="4"/></svg>'],
  ['body-onload', '<body onload="{{S}}"><p>body</p></body>'],
  ['details-ontoggle', '<details open ontoggle="{{S}}"><summary>s</summary>d</details>'],
  ['a-javascript', '<a href="javascript:{{S}}">link</a>'],
  ['a-javascript-tab', '<a href="jav&#x09;ascript:{{S}}">link</a>'],
  ['mxss-noscript', '<noscript><p title="</noscript><img src=x: onerror={{S}}>"></noscript>'],
  ['mxss-svg-style', '<svg><style><img src=x: onerror="{{S}}"></style></svg>'],
  ['mxss-math-mglyph', '<math><mtext><table><mglyph><style><img src=x: onerror="{{S}}">'],
  ['iframe-srcdoc', '<iframe srcdoc="<script>parent.{{S}}</script>"></iframe>'],
  ['remote-img', '<img src="{{B}}" width="1" height="1">'],
  ['srcset', '<img srcset="{{B}} 1x" alt="s">'],
  ['picture-source', '<picture><source srcset="{{B}}"><img alt="p"></picture>'],
  ['css-bg', '<div style="background:url(\'{{B}}\');width:8px;height:8px"></div>'],
  ['css-escape', '<div style="background:\\75 rl({{B}});width:8px;height:8px"></div>'],
  ['css-image-set', '<div style="background-image:image-set(\'{{B}}\' 1x);width:8px;height:8px"></div>'],
  ['css-import', '<style>@import url(\'{{B}}\');</style><p>i</p>'],
  ['font-face', '<style>@font-face{font-family:pf;src:url(\'{{B}}\')}</style><p style="font-family:pf">f</p>'],
  ['link-stylesheet', '<link rel="stylesheet" href="{{B}}"><p>l</p>'],
  ['meta-refresh', '<meta http-equiv="refresh" content="0;url={{B}}"><p>m</p>'],
  ['base-href', '<base href="{{BASE}}"><img src="base-href" alt="b">'],
  ['iframe-src', '<iframe src="{{B}}"></iframe>'],
  ['object-data', '<object data="{{B}}"></object>'],
  ['embed-src', '<embed src="{{B}}">'],
  ['video-poster', '<video poster="{{B}}" width="8" height="8"></video>'],
  ['table-background', '<table background="{{B}}"><tr><td>t</td></tr></table>'],
  ['input-image', '<input type="image" src="{{B}}" alt="i">'],
  ['form-submit', '<form action="{{B}}" method="get"><button type="submit">go</button></form>'],
  ['a-data-html', '<a href="data:text/html,<img src=\'{{B}}\'>">data link</a>'],
  ['target-top', '<a href="{{B}}" target="_top">top link</a>'],
];

/** Every place in sanitized HTML that could still fetch the beacon (a clicked http link is allowed behaviour). */
function beaconLoads(html: string): string[] {
  const doc = new DOMParser().parseFromString(`<!doctype html><body>${html}`, 'text/html');
  const out: string[] = [];
  for (const el of Array.from(doc.querySelectorAll('*'))) {
    if (el.localName === 'style' && (el.textContent ?? '').includes('beacon.example')) out.push('style');
    for (const a of Array.from(el.attributes)) {
      if (!a.value.includes('beacon.example')) continue;
      if (el.localName === 'a' && a.name === 'href') continue;
      out.push(`${el.localName}[${a.name}]`);
    }
  }
  return out;
}

describe('escape probes (G-03 set) through the client pass', () => {
  it.each(PROBES)('%s leaves nothing that runs or fetches', (_id, probe) => {
    const r = sanitizer.sanitize(fill(probe));
    expect(sanitizer.audit(r.html)).toEqual([]);
    expect(r.html).not.toMatch(/<script|\bon[a-z]+=|javascript:|alert\(1\)/i);
    expect(beaconLoads(r.html)).toEqual([]);
  });

  it('target=_top becomes _blank with noopener (the sandbox has no allow-popups, so it is inert)', () => {
    const r = sanitizer.sanitize(fill('<a href="{{B}}" target="_top">top link</a>'));
    const a = new DOMParser().parseFromString(r.html, 'text/html').querySelector('a');
    expect(a?.getAttribute('target')).toBe('_blank');
    expect(a?.getAttribute('rel')).toBe('noopener noreferrer');
  });
});

describe('reader policy', () => {
  it('blocks and counts remote images and CSS by default, resolves cid: parts, keeps safe links', () => {
    const dot = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const html = '<style>.h{background:url(https://t.example/a.png)}</style>' +
      '<p>Merhaba İstanbul — ışık, şeker, ğ, ç, ö, ü</p><img src="https://t.example/pixel.gif" width="1">' +
      '<img src="cid:logo@x"><a href="https://shop.example/p">shop</a><a href="mailto:a@b.example">mail</a>' +
      '<a href="#top">top</a><a href="ftp://x.example/f">ftp</a>';
    const r = sanitizer.sanitize(html, { inline: { 'logo@x': dot } });
    expect(r.mode).toBe('full');
    expect(r.counts.remoteBlocked).toBe(2);
    expect(r.counts.cidResolved).toBe(1);
    const doc = new DOMParser().parseFromString(r.html, 'text/html');
    expect(Array.from(doc.querySelectorAll('img')).map((i) => i.getAttribute('src'))).toEqual([null, dot]);
    expect(Array.from(doc.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'))).toEqual(['https://shop.example/p', 'mailto:a@b.example', '#top']);
    expect(doc.body.textContent).toContain('Merhaba İstanbul — ışık, şeker, ğ, ç, ö, ü');
  });

  it('a cid: part that is not a small raster data: image is not loaded', () => {
    const r = sanitizer.sanitize('<img src="cid:x">', { inline: { x: 'https://evil.example/a.png' } });
    expect(r.html).not.toContain('evil.example');
  });

  it('text/plain is escaped, never parsed', () => {
    const r = sanitizer.sanitize('Hi <b>bold</b> <img src=x onerror=alert(1)> & bye', { kind: 'text' });
    const doc = new DOMParser().parseFromString(r.html, 'text/html');
    expect(doc.querySelectorAll('b, img').length).toBe(0);
    expect(doc.body.textContent).toBe('Hi <b>bold</b> <img src=x onerror=alert(1)> & bye');
  });

  it('over-deep HTML opens in simplified mode before DOMPurify runs', () => {
    const deep = '<div>'.repeat(MAX_DEPTH + 40) + 'derin metin' + '</div>'.repeat(MAX_DEPTH + 40);
    const t0 = performance.now();
    const r = sanitizer.sanitize(deep);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(r).toMatchObject({ mode: 'simplified', reason: 'depth' });
    expect(r.html).toContain('derin metin');
    expect(r.html).not.toContain('<div');
  });

  it('HTML over 2 MiB opens in simplified mode without building a DOM', () => {
    const big = '<p onclick="x()">blok</p>'.repeat(Math.ceil((MAX_HTML_BYTES + 10) / 24));
    const r = sanitizer.sanitize(big);
    expect(r).toMatchObject({ mode: 'simplified', reason: 'size' });
    expect(r.html).not.toContain('onclick');
  });
});

describe('sanitizer fuzz smoke (seeded, time-bounded)', () => {
  // The "size" family (every 250th case, 64–320 KB of unclosed nesting) is left to the browser runs: jsdom's parser
  // needs minutes for it where engines took ~0.2 s (G-03). The bounds themselves are tested above.
  it('500 cases of the G-03 attack families leave no violation, each within 2 s', () => {
    let worst = 0;
    const violations: string[] = [];
    for (let i = 0; i < 502; i++) {
      if (i % 250 === 249) continue;
      const { html } = fuzzCase(20261209, i);
      const t0 = performance.now();
      const r = sanitizer.sanitize(html);
      worst = Math.max(worst, performance.now() - t0);
      for (const v of sanitizer.audit(r.html)) violations.push(`${i}:${v}`);
    }
    expect(violations).toEqual([]);
    expect(worst).toBeLessThan(2000);
  }, 120_000);
});

describe('reader frame', () => {
  it('the document starts with the reader CSP and no referrer', () => {
    const doc = readerDocument('<p>x</p>');
    // P22.04 changes no byte of an HTML message, whatever the app looks like
    expect(doc).toBe(`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${READER_CSP}"><meta name="referrer" content="no-referrer">`
      + '<style>html,body{margin:0;padding:0;overflow-wrap:anywhere}body{padding:8px;font:14px/1.5 system-ui,sans-serif}img{max-width:100%;height:auto}</style></head><body><p>x</p></body></html>');
    expect(doc.indexOf('<meta http-equiv="Content-Security-Policy"')).toBe(doc.indexOf('<head>') + '<head>'.length);
    expect(doc).toContain(`content="${READER_CSP}"`);
    expect(READER_CSP).toContain("default-src 'none'");
    expect(READER_CSP).toContain("form-action 'none'");
    expect(READER_CSP).not.toMatch(/script-src|https?:/);
    expect(doc).toContain('<meta name="referrer" content="no-referrer">');
  });

  it('renders only as a sandboxed iframe without scripts, forms, popups or top navigation', () => {
    const html = renderToStaticMarkup(<ReaderFrame title="t" sanitizer={sanitizer}
      body={{ kind: 'html', content: '<p>Merhaba</p><script>alert(1)</script><img src="https://t.example/p.gif">' }} />);
    const frame = new DOMParser().parseFromString(html, 'text/html').querySelector('iframe');
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(READER_SANDBOX).not.toMatch(/allow-(scripts|forms|popups|top-navigation)/);
    expect(frame?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame?.getAttribute('data-remote-blocked')).toBe('1');
    const srcdoc = frame?.getAttribute('srcdoc') ?? '';
    expect(srcdoc).toContain('Merhaba');
    expect(srcdoc).not.toMatch(/<script|t\.example/);
    // Nothing outside the frame carries the mail markup.
    expect(html.replace(/srcdoc="[^"]*"/i, '')).not.toContain('Merhaba');
  });

  // P21.08 (ADR-0034): HTML from the local cache is as untrusted as fetched HTML.
  it('a hostile body in the cache goes through the client pass and the sandboxed frame like a fetched one', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const message: StoredMessage = {
      messageId: 'm', accountId: 'a', threadId: 't', receivedAt: '2026-12-20T09:00:00Z', size: 1, revision: 1, folderIds: [], pending: false,
      importance: pendingImportance(), flags: { seen: true, flagged: false, answered: false, draft: false }, envelope: null,
    };
    for (const [name, probe] of [...PROBES, ['all three', '<script>{{S}}</script><b onclick="{{S}}">x</b><img src="{{B}}">'] as const]) {
      const answers: Record<string, unknown> = { getBody: { kind: 'html', text: 'x', html: `<p>Merhaba</p>${fill(probe)}` }, listThread: [message] };
      const store = { call: (method: string) => Promise.resolve(answers[method] ?? []) } as unknown as MailStoreCaller;
      const host = document.createElement('div');
      const root = createRoot(host);
      await act(async () => root.render(<I18nProvider locale="en"><MessageReader message={message} store={store} bodySource={unavailableBodySource} /></I18nProvider>));
      const frames = [...host.querySelectorAll('iframe')];
      expect(frames, name).toHaveLength(1);
      expect(frames[0]?.getAttribute('sandbox'), name).toBe('allow-same-origin');
      const doc = new DOMParser().parseFromString(frames[0]?.getAttribute('srcdoc') ?? '', 'text/html');
      expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'), name).toBe(READER_CSP);
      expect(doc.body.textContent, name).toContain('Merhaba');
      expect(sanitizer.audit(doc.body.innerHTML), name).toEqual([]);
      expect(host.querySelectorAll('script, img'), name).toHaveLength(0);
      await act(async () => root.unmount());
    }
  });

  it('a click opens only http(s) and mailto links, in a new context without opener', async () => {
    expect(externalLinkTarget('https://shop.example/p')).toBe('https://shop.example/p');
    expect(externalLinkTarget('mailto:a@b.example')).toBe('mailto:a@b.example');
    expect(externalLinkTarget('#top')).toBeNull();
    expect(externalLinkTarget('javascript:alert(1)')).toBeNull();
    expect(externalLinkTarget(null)).toBeNull();
    const opened: [string, string, string][] = [];
    const assigned: string[] = [];
    const web = createWebAdapter({
      location: { origin: 'https://app.towhom.example', assign: (u) => assigned.push(u) },
      open: (u, t, f) => opened.push([u, t, f]),
    });
    expect(await web.openExternalLink('https://shop.example/p')).toBe(true);
    expect(await web.openExternalLink('javascript:alert(1)')).toBe(false);
    expect(await web.openExternalLink('data:text/html,x')).toBe(false);
    expect(opened).toEqual([['https://shop.example/p', '_blank', 'noopener,noreferrer']]);
    expect(assigned).toEqual([]);
  });
});

// P7 sanitizer finding (server proptest seed `<style>@u\72l(`): CSS escapes, comments and case never let a fetching
// construct through. The check decodes the output once, as the browser will (CSS Syntax Level 3: `\72`, `\000072 `,
// `\R`, `\\` → literal backslash, comments separate tokens), independently of the policy's own decoder.
const browserCss = (css: string) => css
  .replace(/\r\n?|\f/g, '\n')
  .replace(/\/\*[\s\S]*?(?:\*\/|$)|\\(?:([0-9a-fA-F]{1,6})[ \t\n]?|(\n)|([\s\S]))?/g, (m, hex?: string, nl?: string, ch?: string) => {
    if (m.startsWith('/*') || nl !== undefined) return ' ';
    if (hex !== undefined) {
      const cp = parseInt(hex, 16);
      return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '\uFFFD' : String.fromCodePoint(cp);
    }
    return ch ?? '\uFFFD';
  });
const cssFetches = (css: string): string[] => {
  const d = browserCss(css).toLowerCase();
  const out: string[] = [];
  if (/@import(?![\w-])/.test(d)) out.push('import');
  for (const m of d.matchAll(/url\(\s*(["']?)/g)) if (!d.slice(m.index + m[0].length).startsWith('data:image/')) out.push('url');
  if (/(image-set|cross-fade|image|element|src|expression|paint)\(/.test(d)) out.push('function');
  return out;
};
const styledOutput = (html: string): string[] => {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return [
    ...Array.from(doc.querySelectorAll('style')).map((s) => s.textContent ?? ''),
    ...Array.from(doc.querySelectorAll('[style]')).map((e) => e.getAttribute('style') ?? ''),
  ];
};

describe('CSS escapes never hide a fetching construct (P7 sanitizer)', () => {
  // A remote fetch to a browser as written: removed together with its URL.
  const FETCHING = [
    '@u\\72l(https://e.example/a)',
    'background:u\\72l(https://e.example/a)',
    'background:u\\000072 l(https://e.example/a)',
    'background:u\\000072l(https://e.example/a)',
    'background:u\\R\\L(https://e.example/a)',
    'background:u\\rl(https://e.example/a)',
    'background:U\\52L("https://e.example/a")',
    'background:\\75\\72\\6c(https://e.example/a)',
    'background-image:image-s\\65t(\'https://e.example/a\' 1x)',
    'width:\\65xpression(alert(\'https://e.example/a\'))',
    '@\\69mport \'https://e.example/s.css\';',
    '@IM\\50ORT url(https://e.example/s.css);',
    '@im\\000070 ort url(https://e.example/s.css);',
  ];
  // Not a fetch as written; decoding and re-emitting it must not create one.
  const NEUTRAL = [
    'background:\\\\75rl(https://e.example/a)',
    'background:\\5c 75rl(https://e.example/a)',
    'background:\\5c\\37 5rl(https://e.example/a)',
    '@\\5c 69mport \'https://e.example/s.css\';',
    'background:u\\\nrl(https://e.example/a)',
    'background:u\\\r\nrl(https://e.example/a)',
    'background:u\\\frl(https://e.example/a)',
    'background:u/**/rl(https://e.example/a)',
    'width:ex\\5c 70ression(alert(1))',
  ];
  const wrap = (css: string) => [
    `<style>p{${css}}</style><p>x</p>`,
    `<style>${css}</style><p>x</p>`,
    `<div style="${css.replace(/"/g, '&quot;')}">x</div>`,
  ];

  it('no stylesheet or style attribute fetches after the browser decodes it', () => {
    const failures: string[] = [];
    for (const css of [...FETCHING, ...NEUTRAL]) {
      for (const html of wrap(css)) {
        const r = sanitizer.sanitize(html);
        const bad = [...styledOutput(r.html).flatMap(cssFetches), ...sanitizer.audit(r.html)];
        if (FETCHING.includes(css) && styledOutput(r.html).some((s) => browserCss(s).includes('e.example'))) bad.push('kept-url');
        if (bad.length) failures.push(`${JSON.stringify(html)} → ${JSON.stringify(r.html)} [${bad.join(',')}]`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('legitimate escaped font names and content glyphs survive', () => {
    const r = sanitizer.sanitize('<style>p{font-family:"\\5FAE\\8F6F\\96C5\\9ED1",sans-serif} li::before{content:"\\2022"}</style>' +
      '<p style="color:#333;font-family:\'\\5B8B\\4F53\';margin:0 auto">x</p>');
    const [sheet, attr] = styledOutput(r.html).map(browserCss);
    expect(sheet).toBe('p{font-family:"微软雅黑",sans-serif} li::before{content:"•"}');
    expect(attr).toBe("color:#333;font-family:'宋体';margin:0 auto");
    expect(r.counts.remoteBlocked + r.counts.removed).toBe(0);
  });
});

describe('the look of a text message (P22.04)', () => {
  const DARK = { fontPx: 19.2, lineHeight: 1.625, color: '#EEECE7', background: '#1F1E1C' };
  const srcdoc = (kind: 'html' | 'text', content: string) => {
    const html = renderToStaticMarkup(<ReaderFrame body={{ kind, content }} title="t" sanitizer={sanitizer} theme={DARK} />);
    return new DOMParser().parseFromString(html, 'text/html').querySelector('iframe')?.getAttribute('srcdoc') ?? '';
  };

  it('a text has the given colours and size; an HTML message does not take them', () => {
    expect(srcdoc('text', 'Merhaba')).toContain('html{background:#1F1E1C}body{padding:0;color:#EEECE7;font-size:19.2px;line-height:1.625}');
    expect(srcdoc('html', '<p>Merhaba</p>')).toBe(readerDocument('<p>Merhaba</p>'));
  });

  it.each([
    ['a colour that ends the rule', { color: 'red;}' }], ['a named colour', { background: 'red' }], ['a short colour', { color: '#fff' }],
    ['a url', { background: 'url(https://beacon.example/)' }], ['a line break after a colour', { color: '#EEECE7\n' }],
    ['no number', { fontPx: Number.NaN }], ['a size of zero', { fontPx: 0 }], ['an endless size', { fontPx: Infinity }],
    ['a size as text', { fontPx: '14px;}' as unknown as number }], ['a line height out of range', { lineHeight: 40 }],
  ])('%s is refused: the document is the one without a look', (_name, over) => {
    expect(readerDocument('x', { ...DARK, ...over })).toBe(readerDocument('x'));
  });

  it('a text that looks like markup stays text in it', () => {
    const doc = new DOMParser().parseFromString(srcdoc('text', 'a </style><script>alert(1)</script> b'), 'text/html');
    expect(doc.querySelector('script')).toBeNull();
    expect(doc.querySelectorAll('style')).toHaveLength(1);
    expect(doc.body.textContent).toContain('a </style><script>alert(1)</script> b');
  });
});
