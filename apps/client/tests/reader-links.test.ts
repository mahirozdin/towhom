// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.31 — web and mail addresses of a plain text are links (docs/development/live-mvp/p22-walk-2.md, thread-2). Expected:
//   * http(s) and mail addresses, without the punctuation of the sentence around them; nothing else;
//   * the text a reader sees does not change by a character, and markup in it stays text;
//   * the output goes through the sanitizer; a hostile or endless text finishes in time;
//   * only where the caller asks for it: the source and the simplified copy have none.
import { describe, expect, it } from 'vitest';
import { mailtoFields } from '../src/reader/mailto';
import { MAX_HTML_BYTES, MAX_TEXT_LINKS } from '../src/reader/policy';
import { createMailSanitizer } from '../src/reader/sanitize';

const sanitizer = createMailSanitizer(window);
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');
function links(text: string): (string | null)[] {
  const { html } = sanitizer.sanitize(text, { kind: 'text', links: true });
  const doc = parse(html);
  expect(doc.body.textContent).toBe(text);
  expect(sanitizer.audit(html)).toEqual([]);
  for (const a of doc.querySelectorAll('a')) {
    expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('href')?.replace(/^mailto:/, '')).toBe(a.textContent); // where it goes is what it says
  }
  return [...doc.querySelectorAll('a')].map((a) => a.getAttribute('href'));
}

describe('links in a plain text', () => {
  it.each<[string, string, string[]]>([
    ['the address of the walk', 'https://arikanmimarlik.example/cizimler/kuzey-duvari?surum=4', ['https://arikanmimarlik.example/cizimler/kuzey-duvari?surum=4']],
    ['a mail address', 'Bana yaz: selin@arikanmimarlik.example', ['mailto:selin@arikanmimarlik.example']],
    ['a full stop after it', 'Bak: https://a.example/x. Sonra b@c.example.', ['https://a.example/x', 'mailto:b@c.example']],
    ['several marks after it', 'https://a.example/x?!… https://b.example,', ['https://a.example/x', 'https://b.example']],
    ['round brackets around it', '(https://a.example/x) (b@c.example)', ['https://a.example/x', 'mailto:b@c.example']],
    ['round brackets in it', 'https://en.example/wiki/Bridge_(card_game)', ['https://en.example/wiki/Bridge_(card_game)']],
    ['both', '(see https://en.example/wiki/Bridge_(card_game).)', ['https://en.example/wiki/Bridge_(card_game)']],
    ['square and curly brackets', '[https://a.example/x] {https://b.example/y}', ['https://a.example/x', 'https://b.example/y']],
    ['pointed brackets', '<https://a.example/x> Selin <b@c.example>', ['https://a.example/x', 'mailto:b@c.example']],
    ['quotes', '"https://a.example/x" \'https://b.example/y\' “https://c.example/z” «https://d.example»', ['https://a.example/x', 'https://b.example/y', 'https://c.example/z', 'https://d.example']],
    ['a Turkish ending after an apostrophe', "https://a.example/x'ten, b@c.example'e, https://d.example’da", ['https://a.example/x', 'mailto:b@c.example', 'https://d.example']],
    ['an ampersand', 'https://a.example/?a=1&b=2&amp;c=3', ['https://a.example/?a=1&b=2&amp;c=3']],
    ['capital letters', 'HTTPS://A.EXAMPLE/X', ['HTTPS://A.EXAMPLE/X']],
    ['other scripts', 'https://örnek.example/şube?q=ığdır ışık@örnek.example', ['https://örnek.example/şube?q=ığdır', 'mailto:ışık@örnek.example']],
    ['a mail address in a web address', 'https://a.example/?to=b@c.example', ['https://a.example/?to=b@c.example']],
    ['a port, a fragment, an IP address', 'http://127.0.0.1:8080/a#b http://[::1]/', ['http://127.0.0.1:8080/a#b', 'http://[::1]/']],
    ['a quoted line and two lines', '> https://a.example/x\n> https://b.example/y\r\n', ['https://a.example/x', 'https://b.example/y']],
    ['a plus and a dot in the name', 'deniz.aksoy+fatura@mail.example.org', ['mailto:deniz.aksoy+fatura@mail.example.org']],
    ['an apostrophe in the name (P22.43)', "Write to o'neil@example.com, O'Neil.d'arcy@example.com's desk", ["mailto:o'neil@example.com", "mailto:O'Neil.d'arcy@example.com"]],
    ['that address in quotes and brackets', "'o'neil@example.com' <o'neil@example.com>", ["mailto:o'neil@example.com", "mailto:o'neil@example.com"]],
    ['quotes around a name without one', "'neil@example.com' ‘neil@example.com’ ''neil@example.com'' ('neil@example.com') -'neil@example.com'", Array<string>(5).fill('mailto:neil@example.com')],
    ['the longest name with an apostrophe', `o'${'n'.repeat(62)}@example.com`, [`mailto:o'${'n'.repeat(62)}@example.com`]],
  ])('%s', (_name, text, expected) => {
    // a text with a carriage return is shown with line feeds only: that is the parser, not the links
    expect(links(text.replace(/\r/g, ''))).toEqual(expected);
  });

  it.each([
    ['other schemes', 'javascript:alert(1) data:text/html,x ftp://a.example file:///etc/passwd'],
    ['a scheme without a place', 'https:// http://. https://" http:///x'],
    ['a word before the scheme', 'xhttps://a.example'],
    ['no name or no domain', '@deniz deniz@ a@b @ a@.example a@b..example a@b.c'],
    ['two at signs', 'a@b.example@c.example'],
    // never the part after the apostrophe: that is somebody else (P22.43)
    ['a typographic apostrophe in the name', 'o’neil@example.com o‘neil@example.com o´neil@example.com o`neil@example.com'],
    ['two apostrophes in the name, one at its end', "o''neil@example.com neil'@example.com"],
    ['a name that is too long, cut at its apostrophe', `o'${'n'.repeat(63)}@example.com o'${'n'.repeat(64)}@example.com`],
    ['a version', 'react@19.3.1'],
    ['nothing', ''],
  ])('%s: no link', (_name, text) => {
    expect(links(text)).toEqual([]);
  });

  it('an address with an apostrophe opens a message to that address (P22.43)', () => {
    expect(links("o'neil@example.com").map((href) => mailtoFields(href ?? '').to)).toEqual(["o'neil@example.com"]);
  });

  it('a name after an apostrophe that ended a web address is not an address of its own (P22.43)', () => {
    expect(links("https://a.example/o'neil@example.com")).toEqual(['https://a.example/o']);
  });

  it('markup around an address stays text, and an address cannot leave its attribute', () => {
    for (const text of ['<a href="https://a.example">x</a>', 'https://a.example/"onclick="alert(1)', 'https://a.example/<script>alert(1)</script>', "https://a.example/'><img src=x onerror=alert(1)>", '"><b>a@b.example"onclick=x']) {
      links(text);
      const doc = parse(sanitizer.sanitize(text, { kind: 'text', links: true }).html);
      expect([...doc.body.querySelectorAll('*')].every((e) => e.localName === 'pre' || e.localName === 'a')).toBe(true);
    }
  });

  it('a character that turns the direction around ends an address', () => {
    expect(links('https://a.example/\u202Egpj.exe')).toEqual(['https://a.example/']);
  });

  it('none in the source, none in a simplified copy', () => {
    expect(sanitizer.sanitize('https://a.example b@c.example', { kind: 'text' }).html).not.toContain('<a');
    const deep = sanitizer.sanitize(`${'<div>'.repeat(200)}https://a.example`, { links: true });
    expect(deep.mode).toBe('simplified');
    expect(deep.html).not.toContain('<a');
  });

  // the processor time of this thread: on a machine that shares its processors a clock also counts the work of the others
  it('an endless text finishes in time, and only so many addresses become links', () => {
    const spent = () => {
      const { user, system } = process.threadCpuUsage();
      return (user + system) / 1000;
    };
    const size = MAX_HTML_BYTES - 10;
    for (const piece of ['a', '@', 'a@', 'a.', ')', 'https://', 'https://a.example/)', '.@a.', 'https://a/(((', "'", "a'", "a'@", "a'b@c.example"]) {
      const text = piece.repeat(Math.floor(size / piece.length));
      const t0 = spent();
      sanitizer.sanitize(text, { kind: 'text', links: true });
      expect(spent() - t0, piece).toBeLessThan(3_000);
    }
    const many = sanitizer.sanitize('https://a.example/x '.repeat(MAX_TEXT_LINKS + 50), { kind: 'text', links: true });
    expect(parse(many.html).querySelectorAll('a')).toHaveLength(MAX_TEXT_LINKS);
  }, 60_000);
});
