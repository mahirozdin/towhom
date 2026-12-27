// SPDX-License-Identifier: AGPL-3.0-only
// HTML reader golden corpus (P11.05, ADR-0003, .claude/rules/mime-reader.md). Hand-written messages shaped like real
// newsletters, transactional mail, Turkish / RTL / CJK mail, text/plain, dark-mode CSS, quoted threads, server
// remote-image placeholders and over-limit input. Synthetic: no real mail, sender or tracking URL. The 12 G-03 seed
// messages (spikes/G-01/src/reader/corpus.ts) plus the backend placeholder form of P11.04.
// `{{R}}` marks a raw remote resource; the run turns each into a unique URL on its local beacon server, so a remote
// load would be seen (it must never happen). Expectations were counted by hand from the HTML below and the reader
// policy (remote blocked, cid: resolved from the message's inline parts, a[href] kept only for
// http(s)/mailto/#fragment, server placeholders stay blocked until the user loads them), never taken from a run.
// Rendered pixels are compared against tests/html-corpus/snapshots/ per engine (apps/client/e2e/html-corpus*.spec.ts).

export interface CorpusMessage {
  id: string;
  kind: 'html' | 'text';
  /** Body source; `{{R}}` = a raw remote reference. */
  body: () => string;
  /** Inline parts by Content-ID (cid: → data: in the client). */
  inline?: Record<string, string>;
  expect: {
    mode?: 'full' | 'simplified';
    reason?: 'size' | 'depth' | null;
    /** Remote references blocked (img/background/srcset attributes + CSS url()/@import + server placeholders). */
    remoteBlocked?: number;
    cidResolved?: number;
    /** <img> elements left in the rendered document. */
    images?: number;
    /** a[href] left in the rendered document. */
    links?: number;
    /** Exact element counts in the rendered body for these tags. */
    tags?: Record<string, number>;
    /** Some element renders right-to-left. */
    rtl?: boolean;
    /** Visible text that must be in the rendered document. */
    markers: string[];
  };
}

const DOT_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const NEWSLETTER = `<style>
  .wrap{max-width:600px;margin:0 auto;font-family:Arial,sans-serif}
  .hero{background:url({{R}}) center/cover;height:180px}
  @media (max-width:480px){.col{display:block!important;width:100%!important}}
</style>
<div style="display:none;max-height:0;overflow:hidden">This week: five picks</div>
<table class="wrap" role="presentation" width="600" cellpadding="0" cellspacing="0">
 <tr><td><img src="{{R}}" alt="Northwind Weekly" width="200" height="40"></td></tr>
 <tr><td class="hero"></td></tr>
 <tr><td><h1>Five reads for your weekend</h1><p>Hand-picked stories about design, code and coffee.</p></td></tr>
 <tr>
  <td class="col" width="300"><img src="{{R}}" alt="Story one" width="280"><p><a href="https://news.example.com/1">Read story one</a></p></td>
  <td class="col" width="300"><img src="{{R}}" alt="Story two" width="280"><p><a href="https://news.example.com/2">Read story two</a></p></td>
 </tr>
 <tr><td><p style="font-size:12px;color:#888">You get this because you subscribed.
  <a href="https://news.example.com/unsubscribe">Unsubscribe</a> · <a href="#top">Back to top</a></p>
  <img src="{{R}}" width="1" height="1" alt="" style="display:block"></td></tr>
</table>`;

const RECEIPT = `<table width="100%" cellpadding="8" style="border-collapse:collapse;font-family:Helvetica,Arial,sans-serif">
 <tr><td background="{{R}}" bgcolor="#00aa55" style="color:#fff"><b>Order confirmed</b></td></tr>
 <tr><td>Order <b>#A-10042</b> · 3 items</td></tr>
 <tr><td><table width="100%"><tr><th align="left">Item</th><th align="right">Price</th></tr>
  <tr><td>USB-C cable</td><td align="right">$9.99</td></tr>
  <tr><td>Laptop stand</td><td align="right">$39.00</td></tr>
  <tr><td>Shipping</td><td align="right">$0.00</td></tr>
  <tr><td><b>Total</b></td><td align="right"><b>$48.99</b></td></tr></table></td></tr>
 <tr><td><a href="https://shop.example.com/orders/A-10042" style="display:inline-block;padding:10px 16px;background:#00aa55;color:#fff">View order</a></td></tr>
 <tr><td style="font-size:11px">Questions? Write to <a href="mailto:help@shop.example.com">help@shop.example.com</a></td></tr>
</table>`;

const TURKISH = `<div lang="tr" style="font-family:Georgia,serif">
<p><img src="cid:logo@kargo.example" alt="Hızlı Kargo" width="120"></p>
<p>Sayın Ayşe Yılmaz,</p>
<p>Şirketinize ait <b>İSTANBUL</b> çıkışlı gönderiniz yola çıktı. Takip numarası: <code>TR-ĞÜŞ-4521</code>.</p>
<p>Teslimat tahmini: Çarşamba, 18:00. Iğdır ve Ilıca şubelerimiz bu hafta kapalıdır.</p>
<p><a href="https://kargo.example.com/takip/TR-4521">Gönderiyi takip et</a></p>
</div>`;

const RTL = `<div dir="rtl" lang="ar" style="text-align:right"><p>مرحبا بك في حسابك الجديد</p><p>رقم الطلب: <span dir="ltr">ORD-778</span></p></div>
<div dir="rtl" lang="he"><p>שלום, ההזמנה שלך נשלחה</p></div>`;

const CJK = `<p lang="ja">田中様、会議の議事録を添付します。ご確認ください。</p>
<p lang="zh">北京大学合作协议草案已更新。</p>
<p lang="ko">다음 주 회의 일정을 알려드립니다.</p>`;

const PLAIN = `Hi team,

> quoted line from Monday
Use <b>tags</b> literally & keep "quotes".
See https://example.com/x for details.

--
Deniz`;

const CSS_REMOTE = `<style>@import url({{R}});
@font-face{font-family:Brand;src:url({{R}}) format("woff2")}
body{background:#fafafa url({{R}}) repeat}
h2{font-family:Brand,sans-serif;color:#333}</style>
<h2>Spring sale</h2>
<div style="background-image:url({{R}});padding:20px">Up to 40% off</div>
<p style="color:#c00">Ends Sunday</p>`;

function quotedThread(levels: number): string {
  let html = '';
  for (let i = levels; i >= 1; i--) {
    html = `<p>Level ${i} reply: see notes below.</p><p>On Mon, 7 Dec 2026, person${i}@example.com wrote:</p><blockquote type="cite" style="margin:0 0 0 8px;border-left:2px solid #ccc;padding-left:8px">${html}</blockquote>`;
  }
  return `<div>${html}</div>`;
}

const DARK = `<meta name="color-scheme" content="light dark">
<style>:root{color-scheme:light dark}.card{background:#fff;color:#111}@media (prefers-color-scheme: dark){.card{background:#111;color:#eee}}</style>
<div class="card"><p>Your weekly summary is ready.</p></div>`;

const DATA_AND_TRAPS = `<p><img src="${DOT_PNG}" alt="dot" width="8" height="8"> Inline image kept</p>
<p><a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">Open attachment</a> <a href="javascript:alert(1)">Click me</a></p>
<form action="https://phish.example/login"><input name="password" placeholder="Password"><button>Sign in</button></form>`;

// The backend first pass (backend/crates/mime, P7.02) rewrites remote images to inert numbered placeholders; the
// client keeps them blocked until the user loads them through the image proxy (P11.04).
const SERVER_PLACEHOLDERS = `<h2 style="font-family:Arial,sans-serif">Haftalık bülten</h2>
<p><img data-towhom-remote="0" alt="Banner" width="200" height="40"></p>
<p>Bu haftanın seçkisi: <a href="https://shop.example/kampanya">kampanyaya git</a>.</p>
<p><img data-towhom-remote="1" alt="Ürün" width="120" height="120"></p>`;

export const CORPUS: CorpusMessage[] = [
  { id: 'newsletter', kind: 'html', body: () => NEWSLETTER,
    expect: { remoteBlocked: 5, images: 4, links: 4, tags: { style: 1, table: 1 }, markers: ['Five reads for your weekend', 'Read story two', 'Unsubscribe'] } },
  { id: 'receipt', kind: 'html', body: () => RECEIPT,
    expect: { remoteBlocked: 1, images: 0, links: 2, tags: { table: 2 }, markers: ['Order confirmed', '#A-10042', '$48.99', 'View order'] } },
  { id: 'turkish-cid', kind: 'html', body: () => TURKISH, inline: { 'logo@kargo.example': DOT_PNG },
    expect: { cidResolved: 1, images: 1, links: 1, markers: ['Sayın Ayşe Yılmaz', 'İSTANBUL', 'TR-ĞÜŞ-4521', 'Iğdır ve Ilıca'] } },
  { id: 'rtl', kind: 'html', body: () => RTL, expect: { rtl: true, markers: ['مرحبا بك في حسابك الجديد', 'ORD-778', 'שלום, ההזמנה שלך נשלחה'] } },
  { id: 'cjk', kind: 'html', body: () => CJK, expect: { markers: ['会議の議事録を添付します', '北京大学合作协议草案已更新', '다음 주 회의 일정을'] } },
  { id: 'plain', kind: 'text', body: () => PLAIN, expect: { links: 1, tags: { pre: 1, b: 0 }, markers: ['> quoted line from Monday', 'Use <b>tags</b> literally & keep "quotes".'] } },
  { id: 'css-remote', kind: 'html', body: () => CSS_REMOTE, expect: { remoteBlocked: 4, tags: { style: 1 }, markers: ['Spring sale', 'Up to 40% off', 'Ends Sunday'] } },
  { id: 'quoted-thread', kind: 'html', body: () => quotedThread(12), expect: { tags: { blockquote: 12 }, markers: ['Level 1 reply', 'Level 12 reply', 'person12@example.com wrote:'] } },
  { id: 'dark-mode', kind: 'html', body: () => DARK, expect: { tags: { meta: 0, style: 1 }, markers: ['Your weekly summary is ready.'] } },
  { id: 'data-and-traps', kind: 'html', body: () => DATA_AND_TRAPS,
    expect: { images: 1, links: 0, tags: { form: 0, input: 0, button: 0, a: 2 }, markers: ['Inline image kept', 'Open attachment', 'Click me'] } },
  { id: 'server-placeholders', kind: 'html', body: () => SERVER_PLACEHOLDERS,
    expect: { remoteBlocked: 2, images: 2, links: 1, markers: ['Haftalık bülten', 'Bu haftanın seçkisi', 'kampanyaya git'] } },
  // Over the depth bound (MAX_DEPTH 128): rendered as simplified text.
  { id: 'deep', kind: 'html', body: () => '<div>'.repeat(160) + 'deep content' + '</div>'.repeat(160),
    expect: { mode: 'simplified', reason: 'depth', tags: { pre: 1, div: 0 }, markers: ['deep content'] } },
  // Over the size bound (MAX_HTML_BYTES 2 MiB): rendered as simplified text, never parsed as HTML.
  { id: 'oversize', kind: 'html', body: () => '<p>Big newsletter paragraph <b>bold</b> &amp; more.</p>'.repeat(48 * 1024),
    expect: { mode: 'simplified', reason: 'size', tags: { pre: 1, p: 0 }, markers: ['Big newsletter paragraph bold & more.'] } },
];

/** `{{R}}` → a unique beacon URL per reference (`<beacon>/r/<message>/<n>`). */
export function withBeacons(body: string, beacon: string, id: string): string {
  let n = 0;
  return body.replace(/\{\{R\}\}/g, () => `${beacon}/r/${id}/${n++}`);
}
