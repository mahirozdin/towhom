// SPDX-License-Identifier: AGPL-3.0-only
// A mail address in a message starts a message here (P22.35, RFC 6068). The link is the sender's text: only what the user sees
// in the composer is taken from it (to, cc, subject, body), as plain text and bounded. A hidden recipient, a file or any
// other header is not. Nothing is sent.

/** Bounds of what a link may put into a message [PROPOSED]. */
export const MAX_MAILTO_BODY = 16 * 1024;
const MAX_LINE = 998;
const MAX_RECIPIENTS = 4096;

export interface MailtoFields {
  to: string;
  cc: string;
  subject: string;
  body: string;
}

const line = (text: string, max: number) => text.replace(/\s+/gu, ' ').replace(/\p{Cc}/gu, '').trim().slice(0, max);

export function mailtoFields(url: string): MailtoFields {
  const [address = '', ...query] = url.trim().replace(/^mailto:/i, '').split('?');
  // a plus is a plus here, not a space
  const all = [...new URLSearchParams(`to=${address.replaceAll('&', '%26')}&${query.join('?')}`.replaceAll('+', '%2B'))];
  const of = (name: string) => all.filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
  const people = (name: string) => line(of(name).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean).join(', '), MAX_RECIPIENTS);
  return {
    to: people('to'),
    cc: people('cc'),
    subject: line(of('subject')[0] ?? '', MAX_LINE),
    body: (of('body')[0] ?? '').replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '').slice(0, MAX_MAILTO_BODY),
  };
}
