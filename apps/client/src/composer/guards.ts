// SPDX-License-Identifier: AGPL-3.0-only
// Compose safety guards (P12.02, docs/product/ux.md "Compose": Reply-All preview, external-domain warning, BCC leak
// prevention). Pure functions over addresses; the composer runs them once when the user presses Send, never per
// keystroke (typing budget, docs/benchmarks/performance-budget.md). Nothing here blocks a send on its own: a warning
// is shown in the send review and the user decides (I-08: the send stays the user's own action).
//   * External recipients: only for a mailbox on an organization domain (own address not at a public mail service);
//     a recipient at none of the mailbox's own domains is external. A personal mailbox has no organization boundary.
//   * BCC leak: many visible (To/Cc) recipients across several outside domains would see each other's addresses; the
//     review suggests Bcc.
//   * Reply all: the recipients are derived from the original (Reply-To or From, then To; Cc), the user's own
//     addresses removed; the review always lists them before sending. Results are bare, lower-cased addresses
//     (the draft holds addresses without display names, store/drafts.ts). When the user got the original only as Bcc
//     (none of their addresses in its To/Cc), replying to all would reveal that copy: the review warns.

export interface Recipients {
  readonly to: readonly string[];
  readonly cc: readonly string[];
  readonly bcc?: readonly string[];
}

export interface OriginalAddresses {
  readonly from: readonly string[];
  readonly replyTo?: readonly string[];
  readonly to: readonly string[];
  readonly cc: readonly string[];
}

/** Public mail services: a mailbox there is personal, so recipients elsewhere are not "external" to an organization. */
export const PUBLIC_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com',
  'yahoo.com', 'ymail.com', 'aol.com', 'proton.me', 'protonmail.com', 'pm.me', 'fastmail.com', 'gmx.com', 'gmx.net',
  'gmx.de', 'web.de', 'mail.com', 'yandex.com', 'yandex.ru', 'yandex.com.tr', 'mail.ru', 'zoho.com', 'tutanota.com',
  'tuta.io', 'hotmail.co.uk', 'yahoo.co.uk', 'outlook.com.tr', 'hotmail.com.tr', 'windowslive.com',
]);

/** Visible recipients from this many different outside domains trigger the BCC suggestion … */
export const BCC_SUGGEST_DOMAINS = 3;
/** … once the visible list is at least this long. */
export const BCC_SUGGEST_RECIPIENTS = 10;

/** Bare, lower-cased address (a "Name <a@b>" form gives a@b); '' when it is not an address. */
export function bareAddress(raw: string): string {
  const s = String(raw ?? '').normalize('NFC').trim();
  const lt = s.lastIndexOf('<');
  const gt = s.lastIndexOf('>');
  const a = (lt >= 0 && gt > lt ? s.slice(lt + 1, gt) : s).trim().toLocaleLowerCase('en-US');
  return /^[^\s@<>]+@[^\s@<>]+$/u.test(a) ? a : '';
}

export function domainOf(address: string): string {
  const a = bareAddress(address);
  return a ? a.slice(a.lastIndexOf('@') + 1).replace(/\.$/, '') : '';
}

function uniq(xs: readonly string[], drop: ReadonlySet<string> = new Set()): string[] {
  const seen = new Set<string>(drop);
  const out: string[] = [];
  for (const x of xs) {
    const k = bareAddress(x);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

/** The mailbox's organization domains: the domains of its own addresses that are not public mail services. */
export function organizationDomains(own: readonly string[]): Set<string> {
  return new Set(own.map(domainOf).filter((d) => d && !PUBLIC_MAIL_DOMAINS.has(d)));
}

/** Recipients outside the mailbox's organization; [] for a personal mailbox or unknown own addresses. */
export function externalRecipients(r: Recipients, own: readonly string[]): string[] {
  const org = organizationDomains(own);
  if (org.size === 0) return [];
  const ownDomains = new Set(own.map(domainOf).filter(Boolean));
  return uniq([...r.to, ...r.cc, ...(r.bcc ?? [])]).filter((a) => !ownDomains.has(domainOf(a)));
}

/** Whether the visible recipients expose many outside addresses to each other (suggest Bcc). */
export function bccLeak(r: Recipients, own: readonly string[]): boolean {
  const ownDomains = new Set(own.map(domainOf).filter(Boolean));
  const visible = uniq([...r.to, ...r.cc]);
  const outside = new Set(visible.map(domainOf).filter((d) => d && !ownDomains.has(d)));
  return visible.length >= BCC_SUGGEST_RECIPIENTS && outside.size >= BCC_SUGGEST_DOMAINS;
}

/** Reply-all recipients of `original` for a mailbox with addresses `own` (own addresses never included). */
export function replyAllRecipients(original: OriginalAddresses, own: readonly string[]): { to: string[]; cc: string[] } {
  const mine = new Set(own.map(bareAddress).filter(Boolean));
  const fromMe = original.from.some((a) => mine.has(bareAddress(a)));
  // A reply to one's own message goes to its recipients again; otherwise to Reply-To (when set) or the sender.
  const head = fromMe ? original.to : (original.replyTo?.length ? original.replyTo : original.from);
  const to = uniq([...head, ...original.to], mine);
  const cc = uniq(original.cc, new Set([...mine, ...to.map(bareAddress)]));
  return { to, cc };
}

/** Whether the user received `original` only as Bcc (own addresses known, none in its From/To/Cc). */
export function receivedAsBcc(original: OriginalAddresses, own: readonly string[]): boolean {
  const mine = new Set(own.map(bareAddress).filter(Boolean));
  if (mine.size === 0) return false;
  return ![...original.from, ...original.to, ...original.cc].some((a) => mine.has(bareAddress(a)));
}

export interface SendReview {
  readonly external: readonly string[];
  readonly bccLeak: boolean;
  /** Reply all: who receives it (always previewed). */
  readonly replyAll: Recipients | null;
  /** Reply all to a message the user got as Bcc. */
  readonly revealsBcc: boolean;
  /** The files of the forwarded message are not in it, and Send was pressed before that was known (P22 review r1). */
  readonly missingFiles?: true;
}

export interface ReviewContext {
  readonly own: readonly string[];
  /** The original when the draft is a Reply all. */
  readonly replyAllOf?: OriginalAddresses;
  readonly missingFiles?: boolean;
}

/** The send review of a draft; null when nothing needs the user's confirmation. */
export function sendReview(r: Recipients, ctx: ReviewContext): SendReview | null {
  const review: SendReview = {
    external: externalRecipients(r, ctx.own),
    bccLeak: bccLeak(r, ctx.own),
    replyAll: ctx.replyAllOf ? { to: uniq(r.to), cc: uniq(r.cc), ...(r.bcc ? { bcc: uniq(r.bcc) } : {}) } : null,
    revealsBcc: ctx.replyAllOf ? receivedAsBcc(ctx.replyAllOf, ctx.own) : false,
    ...(ctx.missingFiles ? { missingFiles: true as const } : {}),
  };
  return review.external.length || review.bccLeak || review.replyAll || review.revealsBcc || review.missingFiles ? review : null;
}
