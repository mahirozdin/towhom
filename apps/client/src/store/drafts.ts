// SPDX-License-Identifier: AGPL-3.0-only
// Local drafts and the offline pending send (P6.07, blueprint §8.4/§8.5, docs/architecture/sync.md). A plain-text
// draft lives sealed in `local_drafts`; pressing Send (a human action, I-08) marks it `pending_send` with one stable
// send key (the idempotency key of the later send request), whether or not the device is online. Nothing here talks
// to the network: the dispatch to `/v1/drafts` + send is `sync/drafts.ts` (P8.16; send state machine P8.09).

export type DraftStatus = 'draft' | 'pending_send';

export interface DraftInput {
  /** Stable draft ID (UUID); the composer keeps it across saves. */
  draftId: string;
  accountId: string;
  to: string[];
  cc: string[];
  /**
   * Blind recipients (P12.01): sent to the backend's draft as `bcc`, never shown to the other recipients. Absent in
   * drafts saved before P12.01 = none.
   */
  bcc?: string[];
  subject: string;
  /** Plain text body. */
  body: string;
  /**
   * P12.18: the canonical message ID of the message this draft replies to or forwards; sent to the backend's draft as
   * `original_message_id` (threading headers). Absent = a new conversation.
   */
  originalMessageId?: string;
}

export interface LocalDraft extends DraftInput {
  status: DraftStatus;
  /** Idempotency key of the send; set once when the draft is queued and never changed by a repeat. */
  sendKey: string | null;
  queuedAt: string | null;
  updatedAt: string;
  /** When a dispatcher claimed this queued send (`claimSend`); a live claim refuses a cancel. */
  claimedAt?: string | null;
  /**
   * The backend draft revision this send key was first submitted with (`pinSendRevision`, set before the send
   * request): a retry replays exactly that request, so a lost response never turns into a different payload.
   */
  sendRevision?: number | null;
  /**
   * Undo Send (P12.02, docs/product/ux.md "Mail actions and undo"): the send is held on the device until this moment;
   * no dispatcher claims it before, so the user's cancel always succeeds within the hold. Absent = no hold.
   */
  sendAfter?: string | null;
  /**
   * Schedule send (P12.10, docs/architecture/sync.md "Scheduled send"): the time the user chose (ISO 8601 UTC), sent to
   * the backend as `send_at`; the backend holds the send until then. Absent = send after the Undo Send hold.
   */
  sendAt?: string | null;
}

/** Longest Undo Send hold the store accepts (the configurable window is 5–30 s). */
export const MAX_SEND_HOLD_MS = 30_000;

/** Whether the Undo Send hold of `d` is still running at `now`. */
export function holdRunning(d: Pick<LocalDraft, 'sendAfter'>, now: string): boolean {
  if (!d.sendAfter) return false;
  const left = Date.parse(d.sendAfter) - Date.parse(now);
  return Number.isFinite(left) && left > 0;
}

/** How long a dispatcher's claim on a queued send lasts; a dispatcher that died is superseded after it. */
export const SEND_CLAIM_MS = 10 * 60 * 1000;

/** Whether `d` is held by a live dispatcher claim at `now`. */
export function claimLive(d: LocalDraft, now: string): boolean {
  if (!d.claimedAt) return false;
  const age = Date.parse(now) - Date.parse(d.claimedAt);
  return Number.isFinite(age) && age < SEND_CLAIM_MS;
}

export type DraftProblem = 'no_recipient' | 'bad_address' | 'too_many_recipients' | 'too_large' | 'not_editable' | 'unknown_draft' | 'bad_send_time';

export class DraftError extends Error {
  constructor(readonly problem: DraftProblem, readonly detail?: string) {
    super(`draft: ${problem}`);
    this.name = 'DraftError';
  }
}

export const MAX_RECIPIENTS = 100;
/** Plain-text body limit for a local draft (UTF-8 bytes); attachments are P12.19. */
export const MAX_DRAFT_BYTES = 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// One address, no display name: local part and domain, no whitespace, angle brackets, commas or control characters.
// Internationalized local parts and domains (ş, ı, 東京) are allowed; the provider enforces its own limits.
// eslint-disable-next-line no-control-regex
const ADDRESS = /^[^\s<>()[\]\\,;:"@\u0000-\u001f\u007f]+@[^\s<>()[\]\\,;:"@\u0000-\u001f\u007f.]+(\.[^\s<>()[\]\\,;:"@\u0000-\u001f\u007f.]+)+$/u;

/** Splits a recipients field ("a@x.org, b@y.org; c@z.org") into trimmed, de-duplicated addresses (case-insensitive). */
export function parseRecipients(field: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of field.split(/[,;\n]/)) {
    const a = raw.trim();
    if (!a) continue;
    const key = a.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out;
}

export function isAddress(a: string): boolean {
  return a.length <= 320 && ADDRESS.test(a);
}

/** Normalizes and checks a draft for saving: addresses well-formed, bounded size. Recipients may still be empty. */
export function checkDraft(d: DraftInput): DraftInput {
  if (!UUID.test(d.draftId)) throw new DraftError('unknown_draft', 'draftId must be a UUID');
  const to = parseRecipients(d.to.join(','));
  const cc = parseRecipients(d.cc.join(',')).filter((a) => !to.some((t) => t.toLowerCase() === a.toLowerCase()));
  // An address already visible in To or Cc is not also a blind recipient (the backend wants distinct addresses).
  const visible = new Set([...to, ...cc].map((a) => a.toLowerCase()));
  const bcc = parseRecipients((d.bcc ?? []).join(',')).filter((a) => !visible.has(a.toLowerCase()));
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw new DraftError('too_many_recipients');
  const bad = [...to, ...cc, ...bcc].find((a) => !isAddress(a));
  if (bad !== undefined) throw new DraftError('bad_address', bad);
  const subject = d.subject.replace(/[\r\n]+/g, ' ');
  if (new TextEncoder().encode(subject + d.body).length > MAX_DRAFT_BYTES) throw new DraftError('too_large');
  if (d.originalMessageId && !UUID.test(d.originalMessageId)) {
    throw new DraftError('unknown_draft', 'originalMessageId must be a UUID');
  }
  return {
    draftId: d.draftId, accountId: d.accountId, to, cc, ...(bcc.length ? { bcc } : {}), subject, body: d.body,
    ...(d.originalMessageId ? { originalMessageId: d.originalMessageId } : {}),
  };
}

/** A draft can be queued only with at least one recipient. */
export function checkSendable(d: DraftInput): void {
  if (d.to.length + d.cc.length + (d.bcc?.length ?? 0) === 0) throw new DraftError('no_recipient');
}
