// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P11.03 acceptance — UX-03 Reader. Expected behaviour from docs/product/ux.md (UX-03: "Thread view; real sender and
// Reply-To; sandboxed HTML and plain text; attachments; headers/source view; remote images blocked by default"),
// ADR-0003 (quoted history collapsed and rendered separately; mail only in the sandboxed frame) and
// .claude/rules/mime-reader.md ("Headers can be spoofed: show the real sender and Reply-To"; threads never span
// accounts; segmentation never alters sentences):
//   * the sender's real address shows next to its display name; a display name holding another address is flagged;
//     Reply-To shows whenever replies would not go to the sender (case-insensitive, de-duplicated);
//   * quoted history (Gmail, Outlook, Apple/Thunderbird cite, text "On … wrote:" / "… yazdı:" + `>` lines, "Original
//     message" banners) is split off, collapsed behind a toggle and rendered in its own sandboxed frame; together the
//     two parts hold the whole message; a message that is only a quote, or has no quote, is not split;
//   * headers show as escaped text, bounded; the source shows escaped in the sandboxed frame; both say when missing;
//   * the thread view lists the thread's messages of the same account oldest first, the opened one expanded, the rest
//     collapsed with sender and snippet; EN + TR (the store query: tests/reader-thread.test.ts).
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MAX_HEADER_VALUE, MAX_SHOWN_HEADERS, MessageReaderView, type MessageReaderViewProps, shownHeaders } from '../src/features/mail/MessageReader';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { MAX_HTML_BYTES } from '../src/reader/policy';
import { splitQuoted, textQuoteStart } from '../src/reader/quotes';
import { createMailSanitizer } from '../src/reader/sanitize';
import { parseMailbox, senderFacts } from '../src/reader/sender';
import type { StoredMessage } from '../src/store/localStore';

const sanitizer = createMailSanitizer(window);
const parser = new DOMParser();
const doc = (html: string) => new DOMParser().parseFromString(html, 'text/html');
const text = (html: string) => (doc(html).body.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('real sender and Reply-To', () => {
  it('parses display names, quoted names with commas, bare and internationalized addresses', () => {
    expect(parseMailbox('Ayşe Yılmaz <ayse@örnek.com.tr>')).toEqual({ name: 'Ayşe Yılmaz', address: 'ayse@örnek.com.tr' });
    expect(parseMailbox('"Yılmaz, Ayşe" <ayse@example.com>')).toEqual({ name: 'Yılmaz, Ayşe', address: 'ayse@example.com' });
    expect(parseMailbox('田中@例え.jp')).toEqual({ name: '', address: '田中@例え.jp' });
    expect(parseMailbox('')).toEqual({ name: '', address: '' });
    expect(parseMailbox('Only A Name')).toEqual({ name: 'Only A Name', address: '' });
    // A name that itself contains "<…>" does not hide the real (last) address.
    expect(parseMailbox('"Bank <support@bank.example>" <x@evil.example>').address).toBe('x@evil.example');
  });

  it('flags a display name that shows a different address, not one that repeats the real address', () => {
    expect(senderFacts('"support@bank.example" <x@evil.example>')).toMatchObject({ address: 'x@evil.example', nameLooksLikeOtherAddress: true });
    expect(senderFacts('"AYSE@example.com" <ayse@example.com>').nameLooksLikeOtherAddress).toBe(false);
    expect(senderFacts('Ayşe <ayse@example.com>').nameLooksLikeOtherAddress).toBe(false);
  });

  it('lists Reply-To only when it differs from the sender, de-duplicated and case-insensitive', () => {
    const from = 'Ayşe <ayse@example.com>';
    expect(senderFacts(from, [{ role: 'from', address: 'ayse@example.com' }, { role: 'reply_to', address: 'AYSE@example.com' }]).replyTo).toEqual([]);
    expect(senderFacts(from, [
      { role: 'reply_to', address: 'Collector <pay@evil.example>' }, { role: 'reply_to', address: 'PAY@evil.example' },
      { role: 'to', address: 'me@example.com' }, { role: 'reply_to', address: '' },
    ]).replyTo).toEqual(['pay@evil.example']);
    // No address in the envelope: the from participant supplies it.
    expect(senderFacts('', [{ role: 'from', address: 'ayse@example.com' }]).address).toBe('ayse@example.com');
  });
});

describe('quoted history split', () => {
  const html = (content: string) => ({ kind: 'html' as const, content });
  const both = (s: { main: { content: string }; quoted: { content: string } | null }) => text(s.main.content + (s.quoted?.content ?? ''));

  it.each([
    ['Gmail', '<div dir="ltr">Yarın uygun.</div><div class="gmail_quote"><div class="gmail_attr">On Mon, Ayşe wrote:</div><blockquote>Toplantı?</blockquote></div>'],
    ['Apple/Thunderbird cite', '<p>Tamam, geliyorum.</p><div class="moz-cite-prefix">Ayşe yazdı:</div><blockquote type="cite"><p>Toplantı?</p></blockquote>'],
    ['Outlook', '<div><p>Thanks!</p></div><div id="appendonsend"></div><hr><div id="divRplyFwdMsg"><b>From:</b> Ayşe</div><div>Toplantı?</div>'],
    ['Yahoo', '<div>Sounds good.</div><div class="yahoo_quoted"><div>On Monday Ayşe wrote:</div><div>Toplantı?</div></div>'],
  ])('%s: the new part stays, the quote is split off, nothing is lost', (_kind, content) => {
    const s = splitQuoted(html(content), parser);
    expect(s.quoted).not.toBeNull();
    expect(text(s.main.content)).not.toContain('Toplantı?');
    expect(text(s.quoted?.content ?? '')).toContain('Toplantı?');
    expect(both(s)).toBe(text(content));
  });

  it('a quote nested inside wrappers takes everything after it at every level', () => {
    const content = '<div><div><p>Yeni metin</p><blockquote type="cite">eski 1</blockquote><p>eski 2</p></div><p>eski 3</p></div><p>eski 4</p>';
    const s = splitQuoted(html(content), parser);
    expect(text(s.main.content)).toBe('Yeni metin');
    expect(text(s.quoted?.content ?? '')).toBe('eski 1eski 2eski 3eski 4');
  });

  it('no quote, a quote-only forward and over-limit HTML are not split', () => {
    expect(splitQuoted(html('<p>Merhaba</p>'), parser).quoted).toBeNull();
    expect(splitQuoted(html('<div class="gmail_quote"><blockquote>Sadece alıntı</blockquote></div>'), parser).quoted).toBeNull();
    const big = '<p>x</p>'.repeat(Math.ceil(MAX_HTML_BYTES / 8) + 1) + '<blockquote type="cite">q</blockquote>';
    expect(splitQuoted(html(big), parser).quoted).toBeNull();
  });

  it('text: attribution (EN, TR, two-line) plus trailing ">" lines is quoted; inline replies and banners are handled', () => {
    const en = 'Sounds good.\n\nOn Mon, Dec 8, 2026 at 10:00 Ayşe <a@x.example> wrote:\n> Toplantı?\n>\n> İyi çalışmalar\n';
    expect(textQuoteStart(en.split('\n'))).toBe(2);
    const tr = 'Olur.\n8 Ara 2026 Pzt 10:00 tarihinde Ayşe <a@x.example> şunu yazdı:\n> Toplantı?';
    expect(splitQuoted({ kind: 'text', content: tr }, parser)).toEqual({
      main: { kind: 'text', content: 'Olur.' },
      quoted: { kind: 'text', content: '8 Ara 2026 Pzt 10:00 tarihinde Ayşe <a@x.example> şunu yazdı:\n> Toplantı?' },
    });
    expect(textQuoteStart(['Ok.', 'On Mon, Dec 8, 2026,', 'Ayşe <a@x.example> wrote:', '> q'])).toBe(1);
    expect(textQuoteStart(['Ok.', '-----Original Message-----', 'From: Ayşe', 'Toplantı?'])).toBe(1);
    expect(textQuoteStart(['Ok.', '-------- Orijinal İleti --------', 'Toplantı?'])).toBe(1);
    // Interleaved replies (a reply after the quote) are not collapsed; a message that is only a quote is not split.
    expect(textQuoteStart(['> q1', 'answer 1', '> q2', 'answer 2'])).toBe(-1);
    expect(splitQuoted({ kind: 'text', content: '> only\n> quote' }, parser).quoted).toBeNull();
    expect(splitQuoted({ kind: 'text', content: '' }, parser).quoted).toBeNull();
  });
});

describe('headers view bounds', () => {
  it('unfolds, neutralizes control characters and bounds count and length', () => {
    expect(shownHeaders([{ name: 'Subject', value: 'a\r\n b\u0000c' }])).toEqual([{ name: 'Subject', value: 'a b c' }]);
    const many = Array.from({ length: MAX_SHOWN_HEADERS + 50 }, (_, i) => ({ name: `X-${i}`, value: 'v'.repeat(MAX_HEADER_VALUE + 10) }));
    const shown = shownHeaders(many);
    expect(shown).toHaveLength(MAX_SHOWN_HEADERS);
    expect(shown[0]?.value).toHaveLength(MAX_HEADER_VALUE);
  });
});

const T0 = Date.parse('2026-12-01T08:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const stored = (id: string, min: number, sender: string, snippet = ''): StoredMessage => ({
  messageId: id, accountId: 'acc-1', threadId: 't-1', receivedAt: at(min), size: 1, revision: 1, folderIds: [], pending: false,
  importance: { decision: 'pending', reasons: [] }, flags: { seen: false, flagged: false, answered: false, draft: false },
  envelope: { sender, subject: 'Fatura', snippet },
});
const opened = stored('m2', 10, '"support@bank.example" <x@evil.example>');

function view(props: Partial<MessageReaderViewProps>, locale: Locale = 'en'): Document {
  const html = renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <MessageReaderView message={opened} state={{ step: 'skeleton' }} sanitizer={sanitizer} parser={parser} {...props} />
    </I18nProvider>,
  );
  return doc(html);
}

describe('reader view', () => {
  const ready = (content: string, extra: object = {}) => ({ step: 'ready' as const, body: { kind: 'html' as const, content, ...extra } });

  it('shows the real address, the spoofing notice and Reply-To, in English and Turkish', () => {
    const participants = [{ role: 'reply_to' as const, address: 'pay@evil.example' }];
    const en = view({ participants });
    expect(en.querySelector('.reader-from')?.textContent).toBe('support@bank.example x@evil.example');
    const [warning, ...others] = en.querySelectorAll('.reader-message .notice');
    expect([warning?.getAttribute('data-tone'), others.length]).toEqual(['warning', 0]);
    expect(warning?.textContent).toContain('The sender may not be who they appear to be.');
    expect(warning?.previousElementSibling?.className).toBe('reader-head'); // before everything the sender wrote
    expect(en.querySelector('[data-sender-address]')?.textContent).toBe('x@evil.example');
    expect(en.querySelector('[data-warning="name-address"]')?.textContent).toContain('This message came from x@evil.example');
    expect(en.querySelector('[data-warning="reply-to"]')?.textContent).toBe('Replies go to pay@evil.example, not to the sender.');
    const tr = view({ participants }, 'tr');
    expect(tr.querySelector('[data-warning="reply-to"]')?.textContent).toBe('Yanıtlar gönderene değil, pay@evil.example adresine gider.');
    expect(tr.querySelector('[data-warning="name-address"]')?.textContent).toContain('x@evil.example adresinden geldi');
    const plain = view({ message: stored('m9', 1, 'Ayşe <ayse@example.com>') });
    expect(plain.querySelectorAll('[data-warning]')).toHaveLength(0);
    // replies to another address alone (a newsletter): said, but nobody is called an impostor
    const letter = view({ message: stored('m9', 1, 'Ayşe <ayse@example.com>'), participants });
    expect(letter.querySelector('[data-warning="reply-to"]')?.closest('.notice')?.getAttribute('data-tone')).toBe('neutral');
    expect(letter.body.textContent).not.toContain('may not be who');
  });

  it('renders the new part in the sandboxed frame and keeps the quote collapsed in its own frame', () => {
    const content = '<p>Yeni yanıt</p><div class="gmail_quote"><blockquote>Eski <script>alert(1)</script>metin</blockquote></div>';
    const closed = view({ state: ready(content) });
    const frames = closed.querySelectorAll('iframe');
    expect(frames).toHaveLength(1);
    expect(frames[0]?.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frames[0]?.getAttribute('srcdoc')).toContain('Yeni yanıt');
    expect(frames[0]?.getAttribute('srcdoc')).not.toContain('Eski');
    const toggle = closed.querySelector('[data-action="quoted"]');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.textContent).toBe('Show quoted text');
    const open = view({ state: ready(content), quotedOpen: true }, 'tr');
    const both = open.querySelectorAll('iframe');
    expect(both).toHaveLength(2);
    expect(both[1]?.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(both[1]?.getAttribute('title')).toBe('Alıntılanan metin');
    expect(both[1]?.getAttribute('srcdoc')).toContain('Eski');
    expect(both[1]?.getAttribute('srcdoc')).not.toMatch(/<script|alert\(1\)/);
    expect(open.querySelector('[data-action="quoted"]')?.textContent).toBe('Alıntılanan metni gizle');
    // No mail markup outside the frames.
    for (const f of Array.from(open.querySelectorAll('iframe'))) f.remove();
    expect(open.body.textContent).not.toContain('Eski');
  });

  it('headers show as escaped text; the source shows escaped in the sandboxed frame; missing ones say so', () => {
    const headers = [{ name: 'From', value: '"support@bank.example" <x@evil.example>' }, { name: 'X-Evil', value: '<img src=x onerror=alert(1)>' }];
    const source = 'From: x@evil.example\r\nSubject: Fatura\r\n\r\n<script>alert(1)</script>';
    const h = view({ state: ready('<p>gövde</p>', { headers, source }), panel: 'headers' });
    expect(h.querySelector('[data-panel="headers"]')?.getAttribute('aria-label')).toBe('Details');
    expect(Array.from(h.querySelectorAll('.reader-headers dt')).map((e) => e.textContent)).toEqual(['From', 'X-Evil']);
    expect(h.querySelector('.reader-headers')?.querySelector('img')).toBeNull();
    expect(Array.from(h.querySelectorAll('.reader-headers dd')).map((e) => e.textContent)).toEqual(headers.map((x) => x.value));
    const s = view({ state: ready('<p>gövde</p>', { headers, source }), panel: 'source' });
    const frame = s.querySelector('.reader-source iframe');
    expect(frame?.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame?.getAttribute('title')).toBe('Message source');
    const inner = doc(frame?.getAttribute('srcdoc') ?? '');
    expect(inner.querySelector('script')).toBeNull();
    expect(inner.body.textContent).toContain('<script>alert(1)</script>');
    expect(view({ state: ready('<p>x</p>'), panel: 'headers' }).querySelector('[data-panel-empty="headers"]')?.textContent)
      .toBe('Headers are not available for this copy of the message.');
    expect(view({ state: ready('<p>x</p>'), panel: 'source' }, 'tr').querySelector('[data-panel-empty="source"]')?.textContent)
      .toBe('Bu ileti kopyası için ileti kaynağı mevcut değil.');
    expect(view({ state: ready('<p>x</p>') }).querySelector('.reader-headers, .reader-source')).toBeNull();
  });

  it('thread: oldest first, the opened message expanded, the others collapsed with sender and snippet', () => {
    const thread = [stored('m1', 0, 'Ayşe <ayse@example.com>', 'Toplantı?'), opened, stored('m3', 20, 'Can <can@example.com>', 'Ben de')];
    const d = view({ thread, expanded: new Set(), state: ready('<p>gövde</p>') });
    const items = Array.from(d.querySelectorAll('.reader-thread > li'));
    expect(items.map((li) => [li.getAttribute('data-message-id'), li.getAttribute('data-expanded')]))
      .toEqual([['m1', 'false'], ['m2', 'true'], ['m3', 'false']]);
    expect(d.querySelector('.reader-thread')?.getAttribute('aria-label')).toBe('3 messages in this conversation');
    const c = d.querySelector('[data-action="expand"][data-message-id="m1"]');
    // P12.08 (WCAG 2.5.3): the name is the visible text; the action is the description, not an aria-label over it.
    expect(c?.hasAttribute('aria-label')).toBe(false);
    expect(d.getElementById(c?.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Show the message from Ayşe');
    expect(c?.querySelector('.reader-collapsed-snippet')?.textContent).toBe('Toplantı?');
    expect(d.querySelectorAll('iframe')).toHaveLength(1);
    // An expanded other message renders through renderExpanded.
    const e = view({ thread, expanded: new Set(['m3']), renderExpanded: (m) => <p className="probe">{m.messageId}</p> }, 'tr');
    expect(e.querySelector('li[data-message-id="m3"]')?.getAttribute('data-expanded')).toBe('true');
    expect(e.querySelector('.probe')?.textContent).toBe('m3');
    expect(e.querySelector('.reader-thread')?.getAttribute('aria-label')).toBe('Bu konuşmada 3 ileti');
    // A single message shows no thread list.
    expect(view({ thread: [opened] }).querySelector('.reader-thread')).toBeNull();
  });
});
