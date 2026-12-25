// SPDX-License-Identifier: AGPL-3.0-only
// One-click unsubscribe (P11.04; docs/product/ux.md "Unsubscribe"; RFC 8058). Offered only when the message carries the
// RFC 8058 pair — exactly one `List-Unsubscribe` with an HTTPS URI and exactly one
// `List-Unsubscribe-Post: List-Unsubscribe=One-Click` — and a DKIM-Signature whose signed headers cover both (RFC 8058
// §3); the target must be a safe HTTPS URL (no credentials, no IP literal or local name). Never offered for suspected
// spam or phishing: mail in a junk/spam folder, mail the decision model flagged `phishing_suspected`, or mail whose
// display name shows another address. Nothing else is offered: no mailto: unsubscribe (that would send mail, I-08) and
// no opening of the unsubscribe page. The request itself is made by the backend (UnsubscribeSource) from the headers it
// reads from the provider; the client sends only the message ID, never the URL (I-03).

export interface HeaderField {
  name: string;
  value: string;
}

export interface UnsubscribeRisk {
  /** The message is in a junk/spam folder of its account. */
  inJunk: boolean;
  /** Decision-model reason codes of the message. */
  reasons: readonly string[];
  /** The display name shows an address other than the sender's (reader/sender.ts). */
  spoofedName: boolean;
}

export type UnsubscribeOffer =
  | { readonly kind: 'one-click'; readonly host: string }
  | { readonly kind: 'withheld' }
  | { readonly kind: 'none' };

export const MAX_UNSUBSCRIBE_URL = 2048;
const ONE_CLICK = 'list-unsubscribe=one-click';

const fields = (headers: readonly HeaderField[], name: string) => headers.filter((h) => h.name.trim().toLowerCase() === name);
const unfold = (v: string) => v.replace(/\r?\n[ \t]+/g, ' ').trim();

/** The first HTTPS URI inside `<…>` in a List-Unsubscribe value, if it is a safe target. */
export function oneClickTarget(listUnsubscribe: string): URL | null {
  for (const m of unfold(listUnsubscribe).matchAll(/<([^<>]*)>/g)) {
    const raw = (m[1] ?? '').trim();
    if (!/^https:\/\//i.test(raw)) continue;
    return safeHttps(raw);
  }
  return null;
}

function safeHttps(raw: string): URL | null {
  // eslint-disable-next-line no-control-regex -- control characters and spaces make a URL unsafe to hand on
  if (raw.length > MAX_UNSUBSCRIBE_URL || /[\u0000- \u007f\\]/.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return null;
  const host = u.hostname.toLowerCase();
  if (host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host) || !host.includes('.') || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal')) return null;
  return u;
}

/** A DKIM-Signature whose `h=` tag covers both List-Unsubscribe and List-Unsubscribe-Post (RFC 8058 §3). */
function dkimCoversListHeaders(headers: readonly HeaderField[]): boolean {
  return fields(headers, 'dkim-signature').some((f) => {
    const h = /(?:^|;)\s*h\s*=\s*([^;]*)/i.exec(unfold(f.value))?.[1] ?? '';
    const signed = new Set(h.split(':').map((s) => s.replace(/\s+/g, '').toLowerCase()));
    return signed.has('list-unsubscribe') && signed.has('list-unsubscribe-post');
  });
}

/** Suspected spam or phishing: never offered an unsubscribe. */
export function suspectedSpam(risk: UnsubscribeRisk): boolean {
  return risk.inJunk || risk.spoofedName || risk.reasons.includes('phishing_suspected');
}

/** What the reader offers for this message: one-click unsubscribe, a withheld notice (suspected spam), or nothing. */
export function unsubscribeOffer(headers: readonly HeaderField[] | undefined, risk: UnsubscribeRisk): UnsubscribeOffer {
  if (!headers) return { kind: 'none' };
  const list = fields(headers, 'list-unsubscribe');
  const post = fields(headers, 'list-unsubscribe-post');
  if (list.length !== 1 || post.length !== 1) return { kind: 'none' };
  if (unfold(post[0]?.value ?? '').replace(/\s+/g, '').toLowerCase() !== ONE_CLICK) return { kind: 'none' };
  const target = oneClickTarget(list[0]?.value ?? '');
  if (!target || !dkimCoversListHeaders(headers)) return { kind: 'none' };
  if (suspectedSpam(risk)) return { kind: 'withheld' };
  return { kind: 'one-click', host: target.hostname };
}

/**
 * Asks the backend to make the RFC 8058 one-click POST for a message. The backend re-reads and re-checks the headers
 * from the provider and sends through the SSRF egress guard. Production: the endpoint of TODO P8.20.
 */
export type UnsubscribeSource = (accountId: string, messageId: string, signal?: AbortSignal) => Promise<void>;

/** The server checked the message and refused: no verified one-click unsubscribe. */
export class UnsubscribeUnavailableError extends Error {
  constructor() {
    super('unsubscribe: not offered for this message');
    this.name = 'UnsubscribeUnavailableError';
  }
}

/** Source used until the backend serves one-click unsubscribe (TODO P8.20). */
export const unavailableUnsubscribeSource: UnsubscribeSource = () => Promise.reject(new UnsubscribeUnavailableError());
