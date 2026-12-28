// SPDX-License-Identifier: AGPL-3.0-only
// P12.01 acceptance (pure parts of UX-04): Reply / Reply all / Forward and the signature. Expected values from
// docs/product/ux.md (UX-04: Reply / Reply all / Forward, signature; "Compose": signature separation) and ADR-0004
// (quoted history outside the editable area); the separator is RFC 3676's "-- " line.
import { describe, expect, it } from 'vitest';
import {
  MAX_SIGNATURE_CHARS, type QuoteLabels, type ReplyContext, composeBody, forwardSubject, normalizeSignature, quotableText, quotedHistory,
  replyFieldsSubject, replyRecipients, replySubject, signatureSetting,
} from '../src/composer/reply';

const ME = 'ayse@acme.com.tr';
const original = (over: Partial<ReplyContext['original']> = {}): ReplyContext['original'] => ({
  from: ['can@partner.com'],
  to: [ME, 'deniz@acme.com.tr'],
  cc: ['ece@partner.com'],
  subject: 'Teklif',
  sender: 'Can Yılmaz',
  receivedAt: '2026-12-12T09:30:00Z',
  text: 'Merhaba,\n\nFiyat ekte.\n> önceki',
  ...over,
});
const LABELS: QuoteLabels = {
  attribution: 'On 12 Dec 2026, Can Yılmaz wrote:', forwarded: '---------- Forwarded message ----------',
  from: 'From', date: 'Date', subject: 'Subject', to: 'To', cc: 'Cc', when: '12 Dec 2026, 12:30',
};

describe('subjects', () => {
  it('a reply gets exactly one "Re: " and a forward one "Fwd: ", whatever prefixes the original carried', () => {
    expect(replySubject('Teklif')).toBe('Re: Teklif');
    expect(replySubject('Re: Teklif')).toBe('Re: Teklif');
    expect(replySubject('RE: re: Fwd: Teklif')).toBe('Re: Teklif');
    expect(replySubject('RE[2]: Teklif')).toBe('Re: Teklif');
    expect(replySubject('YNT: Teklif')).toBe('Re: Teklif');
    expect(replySubject('AW: Angebot')).toBe('Re: Angebot');
    expect(forwardSubject('İLT: Teklif')).toBe('Fwd: Teklif');
    expect(forwardSubject('Fw: Re: Teklif')).toBe('Fwd: Teklif');
    expect(forwardSubject('Rapor: Q4')).toBe('Fwd: Rapor: Q4');
    expect(replySubject('')).toBe('Re:');
    expect(replySubject('Teklif\r\nBcc: x@evil.test')).toBe('Re: Teklif Bcc: x@evil.test');
    expect(replyFieldsSubject({ mode: 'forward', original: original() })).toBe('Fwd: Teklif');
    expect(replyFieldsSubject({ mode: 'replyAll', original: original({ subject: 'Re: Teklif' }) })).toBe('Re: Teklif');
  });
});

describe('recipients', () => {
  it('Reply goes to Reply-To when set, else From; never to the user; Cc empty', () => {
    expect(replyRecipients({ mode: 'reply', original: original() }, [ME])).toEqual({ to: ['can@partner.com'], cc: [] });
    expect(replyRecipients({ mode: 'reply', original: original({ replyTo: ['Liste <Liste@Partner.com>'] }) }, [ME]))
      .toEqual({ to: ['liste@partner.com'], cc: [] });
  });

  it('a reply to a message the user sent goes back to its recipients', () => {
    const mine = original({ from: [ME], to: ['can@partner.com', ME], cc: [] });
    expect(replyRecipients({ mode: 'reply', original: mine }, [ME])).toEqual({ to: ['can@partner.com'], cc: [] });
  });

  it('Reply all keeps everyone but the user; Forward starts empty', () => {
    expect(replyRecipients({ mode: 'replyAll', original: original() }, [ME]))
      .toEqual({ to: ['can@partner.com', 'deniz@acme.com.tr'], cc: ['ece@partner.com'] });
    expect(replyRecipients({ mode: 'forward', original: original() }, [ME])).toEqual({ to: [], cc: [] });
  });
});

describe('quoted history', () => {
  it('a reply quotes every line with "> " under the attribution (nested quotes deepen, blank lines keep ">")', () => {
    expect(quotedHistory({ mode: 'reply', original: original() }, LABELS)).toBe(
      'On 12 Dec 2026, Can Yılmaz wrote:\n> Merhaba,\n>\n> Fiyat ekte.\n>> önceki',
    );
  });

  it('an HTML original keeps its quote levels: one `>` for each blockquote around a line (live4-3)', () => {
    const html = '<style>p { color: red }</style><div>Tamam.<br>Can</div><div class="gmail_quote"><div>Ece wrote:</div><blockquote class="gmail_quote"><p>İkinci</p>'
      + '<blockquote type="cite">Birinci &gt; hepsi<br><blockquote>En eski</blockquote></blockquote><p>son</p></blockquote></div>';
    expect(quotableText(html)).toBe('Tamam.\nCan\nEce wrote:\n> İkinci\n>> Birinci > hepsi\n>>> En eski\n> son');
    expect(quotedHistory({ mode: 'reply', original: original({ text: quotableText(html) }) }, LABELS)).toContain('\n> Ece wrote:\n>> İkinci\n>>> Birinci > hepsi\n>>>> En eski\n>> son');
  });

  it('lines that have their `>` get no second one from ToWhom\'s own block; broken markup and deep nesting stay bounded', () => {
    expect(quotableText('<p>Olur</p><blockquote class="towhom-quote" dir="auto">Can wrote:<br>&gt; Merhaba<br>&gt;&gt; eski</blockquote>')).toBe('Olur\nCan wrote:\n> Merhaba\n>> eski');
    expect(quotableText('<blockquote>&gt; eski</blockquote>')).toBe('>> eski');
    expect(quotableText('</blockquote>a<!-- <blockquote>gizli --><blockquote>b')).toBe('a\n> b');
    expect(quotableText(`${'<blockquote>'.repeat(5000)}x`)).toBe(`${'>'.repeat(20)} x`);
    expect(quotableText('')).toBe('');
  });

  it('a forward puts the original under a header block with From, Date, Subject, To, Cc', () => {
    expect(quotedHistory({ mode: 'forward', original: original({ subject: 'Re: Teklif', text: 'Fiyat ekte.\r\n' }) }, LABELS)).toBe([
      '---------- Forwarded message ----------',
      'From: Can Yılmaz',
      'Date: 12 Dec 2026, 12:30',
      'Subject: Teklif',
      `To: ${ME}, deniz@acme.com.tr`,
      'Cc: ece@partner.com',
      '',
      'Fiyat ekte.',
    ].join('\n'));
  });

  it('without a cached body only the attribution or header remains', () => {
    expect(quotedHistory({ mode: 'reply', original: original({ text: '' }) }, LABELS)).toBe('On 12 Dec 2026, Can Yılmaz wrote:');
    expect(quotedHistory({ mode: 'forward', original: original({ text: '', cc: [] }) }, LABELS).split('\n')).toHaveLength(5);
  });
});

describe('signature and body', () => {
  it('the body is the text, then "-- " and the signature, then the quoted history', () => {
    expect(composeBody({ text: 'Teşekkürler.\n\n', signature: 'Ayşe\nAcme', quote: '> eski' }))
      .toBe('Teşekkürler.\n\n-- \nAyşe\nAcme\n\n> eski');
    expect(composeBody({ text: 'Tamam', signature: '' })).toBe('Tamam');
    expect(composeBody({ text: '', signature: 'Ayşe' })).toBe('-- \nAyşe');
    expect(composeBody({ text: '', quote: '> eski' })).toBe('> eski');
    expect(composeBody({ text: 'Tamam', quote: '> eski' })).toBe('Tamam\n\n> eski');
  });

  it('a signature is cleaned: no control characters, no second separator, bounded, per mailbox key', () => {
    expect(normalizeSignature('-- \nAyşe\u0000\u001b\r\nAcme  ')).toBe('Ayşe\nAcme');
    expect(normalizeSignature('--\nAyşe')).toBe('Ayşe');
    expect(normalizeSignature(42)).toBe('');
    expect(normalizeSignature(null)).toBe('');
    expect([...normalizeSignature('ş'.repeat(MAX_SIGNATURE_CHARS + 10))]).toHaveLength(MAX_SIGNATURE_CHARS);
    expect(signatureSetting('acc-1')).toBe('compose.signature.acc-1');
  });
});
