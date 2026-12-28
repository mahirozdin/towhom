// SPDX-License-Identifier: AGPL-3.0-only
// P22.35 — a mail address in a message starts a message here (docs/development/live-mvp/p22-walk-2.md thread-7; RFC 6068).
// The link is the sender's text: only to, cc, subject and body are taken, as plain text and bounded. Expected values from
// the RFC and from that rule, not from the code.
import { describe, expect, it } from 'vitest';
import { MAX_MAILTO_BODY, mailtoFields } from '../src/reader/mailto';

const none = { to: '', cc: '', subject: '', body: '' };

describe('mailtoFields', () => {
  it.each([
    ['an address', 'mailto:office@halelegal.example', { to: 'office@halelegal.example' }],
    ['a subject', 'mailto:office@halelegal.example?subject=North%20hall', { to: 'office@halelegal.example', subject: 'North hall' }],
    ['two addresses and more in to', 'mailto:a@x.example,b@x.example?to=c@x.example', { to: 'a@x.example, b@x.example, c@x.example' }],
    ['upper case names', 'MAILTO:a@x.example?Subject=S&CC=b@x.example&Body=B', { to: 'a@x.example', cc: 'b@x.example', subject: 'S', body: 'B' }],
    ['a plus is a plus', 'mailto:deniz+fatura@x.example?subject=1+1&cc=e+f@x.example', { to: 'deniz+fatura@x.example', subject: '1+1', cc: 'e+f@x.example' }],
    ['Turkish letters', 'mailto:i%C5%9F%C4%B1k@%C3%B6rnek.example?subject=Ta%C5%9F%C4%B1nma%20g%C3%BCn%C3%BC', { to: 'işık@örnek.example', subject: 'Taşınma günü' }],
    ['lines in the body', 'mailto:a@x.example?body=one%0D%0Atwo%0Athree', { to: 'a@x.example', body: 'one\ntwo\nthree' }],
    ['no address', 'mailto:?subject=S', { subject: 'S' }],
    ['nothing', 'mailto:', {}],
    ['a broken escape', 'mailto:a@x.example?subject=100%', { to: 'a@x.example', subject: '100%' }],
    ['an ampersand in the address', 'mailto:r%26d@x.example', { to: 'r&d@x.example' }],
  ])('%s', (_name, url, want) => {
    expect(mailtoFields(url)).toEqual({ ...none, ...want });
  });

  it('takes nothing else: no hidden recipient, no file, no header', () => {
    expect(mailtoFields('mailto:a@x.example?bcc=spy@evil.example&attach=/etc/passwd&attachment=x&from=me@x.example&in-reply-to=%3Cx%3E&html=%3Cb%3E')).toEqual({ ...none, to: 'a@x.example' });
  });

  it('a line break makes no second header, and what is no text is left out', () => {
    expect(mailtoFields('mailto:a@x.example%0D%0ABcc:spy@evil.example?subject=S%0D%0ABcc:%20spy@evil.example&body=a%00b')).toEqual({
      ...none, to: 'a@x.example Bcc:spy@evil.example', subject: 'S Bcc: spy@evil.example', body: 'ab',
    });
  });

  it('is bounded', () => {
    const f = mailtoFields(`mailto:a@x.example?subject=${'s'.repeat(5000)}&body=${'b'.repeat(MAX_MAILTO_BODY + 10)}`);
    expect(f.subject.length).toBeLessThanOrEqual(998);
    expect(f.body).toHaveLength(MAX_MAILTO_BODY);
  });
});
