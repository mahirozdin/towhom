// SPDX-License-Identifier: AGPL-3.0-only
// Reply, Reply all, Forward and the signature (P12.01, UX-04, ADR-0004, ADR-0025). Pure functions; the composer
// (features/mail/Composer.tsx) calls them when it opens and when it saves, never per keystroke.
//   * Subjects: a reply gets one "Re: ", a forward one "Fwd: "; an existing reply or forward prefix (Re, RE, Fwd, Fw,
//     AW, WG, YNT, İLT, any case, with an optional "[n]" counter) is not stacked again.
//   * Recipients: Reply goes to the original's Reply-To, else its From; Reply all is `replyAllRecipients` (guards.ts,
//     previewed before sending); Forward starts empty. The user's own addresses are never prefilled.
//   * Quoted history stays outside the editable area (ADR-0004): the composer shows it read-only and appends it to the
//     plain-text body only when it saves the draft. A reply quotes with "> " lines under an attribution line, a
//     forward puts the original under a header block. The labels come from the caller (localized, I-14).
//   * Signature: one per mailbox, a device setting (sealed in the local store); in the sent text it follows the
//     RFC 3676 signature separator "-- " on its own line, above the quoted history.
import { simplifyText } from '../reader/policy';
import { type OriginalAddresses, bareAddress, replyAllRecipients } from './guards';

export type ReplyMode = 'reply' | 'replyAll' | 'forward';

/** The original message a reply or forward starts from (bare addresses, as the local store keeps them). */
export interface ReplyOriginal extends OriginalAddresses {
  readonly subject: string;
  /** Display sender (name or address) for the attribution line. */
  readonly sender: string;
  /** RFC 3339 received time. */
  readonly receivedAt: string;
  /** Plain text of the original body ('' when it is not available offline). */
  readonly text: string;
  /**
   * The original's canonical message ID (P12.18): the draft names it as `original_message_id`, so the backend writes
   * `In-Reply-To` / `References` from the original's headers. Absent = no threading headers.
   */
  readonly messageId?: string;
  /**
   * P12.19: the original's attachments (not inline parts), by section number. A forward offers to keep them (the
   * user's choice, all chosen at first); the backend copies the chosen parts from the original. Absent = none known.
   */
  readonly attachments?: readonly { readonly partId: string; readonly filename: string; readonly mimeType: string; readonly size: number }[];
  /** Whether the original has attachments could not be found out (offline, a failed request): a forward says so. */
  readonly attachmentsUnknown?: boolean;
}

export interface ReplyContext {
  readonly mode: ReplyMode;
  readonly original: ReplyOriginal;
}

/** Localized pieces of the quoted history, filled in by the composer. */
export interface QuoteLabels {
  /** "On {date}, {sender} wrote:" with the values already inserted. */
  readonly attribution: string;
  /** "---------- Forwarded message ----------". */
  readonly forwarded: string;
  readonly from: string;
  readonly date: string;
  readonly subject: string;
  readonly to: string;
  readonly cc: string;
  /** When the original arrived, as a reader sees it: this text goes out (P22.18). */
  readonly when: string;
}

// A leading run of reply/forward prefixes, e.g. "Re: Fwd: ", "RE[2]: ", "YNT: ", "İLT: ".
const PREFIX = /^(?:\s*(?:re|fwd?|aw|wg|ynt|[iİ]\u0307?lt)\s*(?:\[\d+\])?\s*:\s*)+/iu;

function bareSubject(subject: string): string {
  return String(subject ?? '').replace(/[\r\n]+/g, ' ').replace(PREFIX, '').trim();
}

export function replySubject(subject: string): string {
  return `Re: ${bareSubject(subject)}`.trimEnd();
}

export function forwardSubject(subject: string): string {
  return `Fwd: ${bareSubject(subject)}`.trimEnd();
}

function uniqueWithout(xs: readonly string[], own: readonly string[]): string[] {
  const drop = new Set(own.map(bareAddress).filter(Boolean));
  const out: string[] = [];
  for (const x of xs) {
    const a = bareAddress(x);
    if (!a || drop.has(a)) continue;
    drop.add(a);
    out.push(a);
  }
  return out;
}

/** The prefilled recipients of a reply, reply all or forward. */
export function replyRecipients(ctx: ReplyContext, own: readonly string[]): { to: string[]; cc: string[] } {
  const o = ctx.original;
  if (ctx.mode === 'forward') return { to: [], cc: [] };
  if (ctx.mode === 'replyAll') {
    const r = replyAllRecipients(o, own);
    return { to: [...r.to], cc: [...r.cc] };
  }
  const primary = o.replyTo?.length ? o.replyTo : o.from;
  const to = uniqueWithout(primary, own);
  // Replying to a message you sent yourself goes back to its recipients.
  return { to: to.length ? to : uniqueWithout(o.to, own), cc: [] };
}

export function replyFieldsSubject(ctx: ReplyContext): string {
  return ctx.mode === 'forward' ? forwardSubject(ctx.original.subject) : replySubject(ctx.original.subject);
}

function lines(text: string): string[] {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
}

/** One quoted block more, one less: private characters nobody writes. */
const DEEPER = '\uE000';
const LESS_DEEP = '\uE001';
/** More levels than this look like this many: an original with thousands of them stays small. */
const MAX_LEVELS = 20;

/**
 * The text of an HTML original with the levels it quotes (P22.47): one `>` before a line for each `blockquote` around it, as a
 * plain-text original has them. ToWhom's own quote block holds lines with their `>` already. No DOM: the input has any size.
 */
export function quotableText(html: string): string {
  const blocks: boolean[] = [];
  const marked = html.replace(/[\uE000\uE001]/g, '').replace(/<(\/?)blockquote\b([^<>]*)>/gi, (_tag, end: string, attributes: string) => {
    if (!end) blocks.push(/\btowhom-quote\b/.test(attributes));
    const own = end ? blocks.pop() ?? true : blocks.at(-1);
    return own ? '<br>' : `<br>${end ? LESS_DEEP : DEEPER}<br>`;
  });
  let depth = 0;
  const out: string[] = [];
  for (const line of simplifyText(marked).split('\n')) {
    if (line === DEEPER) depth++;
    else if (line === LESS_DEEP) depth = Math.max(0, depth - 1);
    else out.push(depth === 0 ? line : `${'>'.repeat(Math.min(depth, MAX_LEVELS))}${line.startsWith('>') ? '' : ' '}${line}`);
  }
  return out.join('\n');
}

/** The quoted history of a reply or forward as plain text (not editable; appended on save). */
export function quotedHistory(ctx: ReplyContext, labels: QuoteLabels): string {
  const o = ctx.original;
  if (ctx.mode === 'forward') {
    const head = [
      labels.forwarded,
      `${labels.from}: ${o.sender}`,
      `${labels.date}: ${labels.when}`,
      `${labels.subject}: ${bareSubject(o.subject) || o.subject}`,
      ...(o.to.length ? [`${labels.to}: ${o.to.join(', ')}`] : []),
      ...(o.cc.length ? [`${labels.cc}: ${o.cc.join(', ')}`] : []),
    ];
    return [...head, '', ...(o.text ? lines(o.text) : [])].join('\n').replace(/\n+$/, '');
  }
  const quoted = o.text ? lines(o.text).map((l) => (l.startsWith('>') ? `>${l}` : l ? `> ${l}` : '>')) : [];
  return [labels.attribution, ...quoted].join('\n');
}

/** RFC 3676 signature separator line. */
export const SIGNATURE_SEPARATOR = '-- ';
/** Longest signature kept (characters). */
export const MAX_SIGNATURE_CHARS = 2000;

/** Device setting key holding a mailbox's signature. */
export function signatureSetting(accountId: string): string {
  return `compose.signature.${accountId}`;
}

/** A stored or typed signature, cleaned: text only, no control characters but newlines and tabs, bounded, trimmed. */
export function normalizeSignature(v: unknown): string {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const clean = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
  // A typed separator line is dropped: the composer writes exactly one.
  const body = clean.split('\n').filter((l, i) => !(i === 0 && (l === SIGNATURE_SEPARATOR || l === '--'))).join('\n');
  return [...body.trim()].slice(0, MAX_SIGNATURE_CHARS).join('').trim();
}

/** The plain-text body saved and sent: the user's text, the signature after its separator, then the quoted history. */
export function composeBody(parts: { text: string; signature?: string; quote?: string }): string {
  const text = parts.text.replace(/\s+$/, '');
  const signature = normalizeSignature(parts.signature ?? '');
  const out: string[] = [text];
  if (signature) out.push(`${text ? '\n\n' : ''}${SIGNATURE_SEPARATOR}\n${signature}`);
  if (parts.quote) out.push(`${text || signature ? '\n\n' : ''}${parts.quote}`);
  return out.join('');
}
