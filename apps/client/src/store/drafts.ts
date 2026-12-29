// SPDX-License-Identifier: AGPL-3.0-only
// Local drafts and the offline pending send (P6.07, blueprint §8.4/§8.5, docs/architecture/sync.md). A plain-text
// draft lives sealed in `local_drafts`; pressing Send (a human action, I-08) marks it `pending_send` with one stable
// send key (the idempotency key of the later send request), whether or not the device is online. Nothing here talks
// to the network: the dispatch to `/v1/drafts` + send is `sync/drafts.ts` (P8.16; send state machine P8.09).

import type { SendState } from '../generated/api';

/**
 * `deleted` (P21.05): the user deleted it; it waits for the end of Undo and for the provider's copy to go. P21.06: a
 * send the backend took is `sending` until its outcome is known: accepted → the row goes; `failed` = not sent; `unknown`
 * = it may have been sent, and is never sent again by itself. The text stays here until the provider accepted it.
 */
export type DraftStatus = 'draft' | 'pending_send' | 'sending' | 'failed' | 'unknown' | 'deleted';

/** What the backend says about a send (P21.06). */
export interface SendAnswer {
  operationId: string;
  state: SendState;
  resultCode: string | null;
}

/** What an answer means for the local draft: `sent` removes it, `draft` makes it editable again. */
export type SendOutcome = 'sending' | 'sent' | 'failed' | 'unknown' | 'draft';

/** A send the server cancelled by itself; with any other code, or none, the user did. */
const SERVER_CANCELS: readonly (string | null)[] = ['plan_downgraded', 'credentials_revoked', 'account_disconnected'];

export function sendOutcome(a: Pick<SendAnswer, 'state' | 'resultCode'>): SendOutcome {
  switch (a.state) {
    case 'accepted':
    case 'sent_reconciled': return 'sent';
    case 'permanent':
    case 'provider_draft': return 'failed';
    case 'unknown_outcome': return 'unknown';
    case 'cancelled': return SERVER_CANCELS.includes(a.resultCode) ? 'failed' : 'draft';
    default: return 'sending';
  }
}

/**
 * One attachment of a local draft (P12.19, docs/architecture/sync.md "Draft attachments"). A file the user attached
 * keeps its bytes (`data`, base64) sealed in the local draft until the draft is sent or discarded, so an offline draft
 * and its queued send carry it; `part` says where the backend's provider draft holds it (its section number in that
 * revision), so a later save keeps it there instead of uploading it again. A part of a forward's original the user
 * chose to keep has `original` (its section number there) and no bytes: the backend copies it from the original.
 */
export interface DraftAttachment {
  /** Local key (stable while the draft is edited). */
  key: string;
  /** File name (untrusted when it comes from an original). */
  name: string;
  /** Declared media type ('' = not known). */
  type: string;
  /** Size in bytes. */
  size: number;
  /** The file's bytes, base64 (an attached file). */
  data?: string;
  /** Section number of the part in the forwarded original. */
  original?: string;
  /** Section number in the provider draft at `revision`. */
  part?: { id: string; revision: number };
}

export interface DraftInput {
  /** Stable draft ID (UUID); the composer keeps it across saves. */
  draftId: string;
  accountId: string;
  /**
   * P12.21 (ADR-0027): the From address the user picked, one of the account's usable sender addresses (its own, a
   * JMAP identity or a verified IMAP/SMTP alias); sent to the backend's draft as `from`. Absent = the account's own
   * address.
   */
  from?: string;
  to: string[];
  cc: string[];
  /**
   * Blind recipients (P12.01): sent to the backend's draft as `bcc`, never shown to the other recipients. Absent in
   * drafts saved before P12.01 = none.
   */
  bcc?: string[];
  subject: string;
  /** Plain text body; with `html` it is the plain-text alternative of the rich body (P12.20). */
  body: string;
  /**
   * P12.20 rich text: the composed HTML (the editable document, then the signature and the quoted history in their own
   * blocks, src/composer/richText.ts); sent as `body_html`. Absent = a plain-text draft.
   */
  html?: string;
  /** P12.20: the inline images `html` shows by `cid:` (Content-ID → data: URL), sent as `inline_parts`. */
  inline?: Record<string, string>;
  /**
   * P12.18: the canonical message ID of the message this draft replies to or forwards; sent to the backend's draft as
   * `original_message_id` (threading headers). Absent = a new conversation.
   */
  originalMessageId?: string;
  /** P22.18: how it answers that message, so that the composer opens it again in the same form. Stays on this device. */
  answers?: 'reply' | 'replyAll' | 'forward';
  /**
   * P12.19: the draft's attachments in order. Absent = the draft never had any (an older draft, or none attached): its
   * saves leave the provider copy's parts as they are; present (also empty) = exactly these.
   */
  attachments?: DraftAttachment[];
  /**
   * P21.05: the recipient fields as typed, kept while they hold something that cannot be sent yet (an unfinished
   * address, too many). `to`, `cc` and `bcc` then hold only what is an address. Such a draft stays on this device and
   * cannot be queued.
   */
  raw?: RawRecipients;
}

export interface RawRecipients {
  to: string;
  cc: string;
  bcc: string;
}

/** P12.36: a file whose upload has no answer yet, with what the provider draft held before it. */
export interface LostUpload extends DraftAttachment {
  /** P12 review r1: the parts (forwarded originals too) at the known revision, in the provider draft's order. */
  beside: DraftAttachment[];
}

/** P21.15: an update of the provider draft, made from the known revision, that got no answer. */
export interface LostSave {
  /** Its Idempotency-Key: the backend says by it whether that update made the revision it is at. */
  key: string;
  /** The local keys of the parts it kept, in the provider draft's order. */
  kept?: string[];
}

/** P21.05: what this device knows about the provider's copy of a draft (docs/architecture/sync.md "Drafts"). */
export interface DraftProvider {
  /** The revision this device saved last (null = none yet): an edit is made from it, so a draft that moved is refused. */
  revision: number | null;
  /** The `edit` that revision holds; null = none. Another `edit` in the draft means it still has to be saved. */
  saved: number | null;
  /** The provider's copy was changed elsewhere: it is never written over, and this text stays on this device. */
  conflict?: true;
  /** A file upload without an answer, settled before the next save (composer/autosave.ts, P12.32, P12.36). */
  unresolved?: true;
  lost?: LostUpload;
  /** P21.15: updates made from `revision` whose answers were lost, newest last. */
  lostSaves?: readonly LostSave[];
}

type Placed = Pick<DraftAttachment, 'key' | 'part'>;

/** P23.18: a save on its way to the provider, as `DraftProvider` tells it, without the bytes of any file. */
export interface DraftSaveNote {
  provider: DraftProvider;
  /** Where the provider's copy holds the files. */
  placed: Placed[];
}

/** `a` without its bytes. */
export function bare(a: DraftAttachment): DraftAttachment {
  const { data: _data, ...rest } = a;
  void _data;
  return rest;
}

export function saveNote(provider: DraftProvider, placed: readonly Placed[]): DraftSaveNote {
  const { lost, ...rest } = provider;
  return {
    provider: { ...rest, ...(lost ? { lost: { ...bare(lost), beside: lost.beside.map(bare) } } : {}) },
    placed: placed.map(({ key, part }) => ({ key, ...(part ? { part } : {}) })),
  };
}

/** `list` with where the provider's copy holds its files. */
export function placedAt(list: readonly DraftAttachment[] | undefined, placed: readonly Placed[]): DraftAttachment[] | undefined {
  const at = new Map(placed.map((a) => [a.key, a.part] as const));
  return list?.map((a) => {
    const part = at.get(a.key);
    return part ? { ...a, part } : a;
  });
}

/** `d` with the note of the save that was on its way when the app ended. */
export function withSaveNote(d: LocalDraft, note: DraftSaveNote): LocalDraft {
  const { lost, unresolved, ...rest } = note.provider;
  const attachments = placedAt(d.attachments, note.placed);
  const file = lost && (d.attachments?.find((a) => a.key === lost.key) ?? (d.provider?.lost?.key === lost.key ? d.provider.lost : undefined));
  return {
    ...d, ...(attachments ? { attachments } : {}),
    // The upload is asked for again with its bytes; without them it cannot be settled.
    provider: { ...rest, ...(unresolved && lost && file?.data !== undefined ? { unresolved, lost: { ...lost, data: file.data } } : {}) },
  };
}

export interface LocalDraft extends DraftInput {
  status: DraftStatus;
  /** P21.05: number of the content; grows with every save that changes it. */
  edit?: number;
  /** P21.05: the provider's copy as this device knows it; absent = never saved there. */
  provider?: DraftProvider;
  /** Idempotency key of the send; set once when the draft is queued and never changed by a repeat. */
  sendKey: string | null;
  queuedAt: string | null;
  updatedAt: string;
  /** P21.05: a deleted draft's Undo ends then; no request goes out before. */
  deleteAfter?: string | null;
  /** When a dispatcher claimed this queued send (`claimSend`) or deletion (`claimDelete`); a live claim refuses a cancel. */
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
   * P22.16: the length of that hold, stored with the queued send. `sendAfter` is set once the message is stored; a queued
   * send that has only this was interrupted in between, and its hold still has to start.
   */
  holdMs?: number | null;
  /**
   * Schedule send (P12.10, docs/architecture/sync.md "Scheduled send"): the time the user chose (ISO 8601 UTC), sent to
   * the backend as `send_at`; the backend holds the send until then. Absent = send after the Undo Send hold.
   */
  sendAt?: string | null;
  /** P21.06: the last try to hand this queued send over did not get through; it waits for the connection. */
  waiting?: boolean;
  /** P23.06: with `waiting`: the code the last try was answered with; null = there was no answer. */
  waitCode?: string | null;
  /** P21.06: the backend's operation of a send it took. */
  operationId?: string | null;
  /** P21.06: why a send failed or is uncertain (a code of the backend). */
  resultCode?: string | null;
}

/** The fields of a send, cleared: the draft is editable again. */
export const NO_SEND = {
  sendKey: null, queuedAt: null, claimedAt: null, sendRevision: null, sendAfter: null, holdMs: null, sendAt: null, waiting: false, waitCode: null, operationId: null, resultCode: null,
} as const satisfies Partial<LocalDraft>;

/** A send whose text may exist only on this device: queued, on its way, not sent, or uncertain (P21.06). */
export function isUnsent(d: Pick<LocalDraft, 'status'>): boolean {
  return d.status === 'pending_send' || d.status === 'sending' || d.status === 'failed' || d.status === 'unknown';
}

/** The server answered that it could not reach the provider: this queued send waits for the provider (P23.06). */
export function waitsForProvider(d: Pick<LocalDraft, 'status' | 'waiting' | 'waitCode'>): boolean {
  return d.status === 'pending_send' && d.waiting === true && d.waitCode === 'provider_unavailable';
}

/** An open send scheduled for later: the Scheduled view shows it, and nobody asks for its outcome before its time. */
export function scheduledLater(d: Pick<LocalDraft, 'status' | 'sendAt'>, now: number): boolean {
  return (d.status === 'pending_send' || d.status === 'sending') && Boolean(d.sendAt) && Date.parse(d.sendAt as string) > now;
}

/**
 * Whether this text would be lost with this device (P22.47): a draft the provider's Drafts lack as it is now, or a mail that has not
 * left. Not a scheduled one the backend took: it holds the text and sends it. A deletion (`deleted`) loses no text.
 */
export function onlyOnThisDevice(d: LocalDraft, now: number): boolean {
  if (d.status === 'draft') return d.raw !== undefined || d.provider?.conflict === true || providerSaveDue(d);
  return isUnsent(d) && !(d.status === 'sending' && Boolean(d.operationId) && scheduledLater(d, now));
}

/** Longest Undo Send hold the store accepts (the configurable window is 5–30 s). */
export const MAX_SEND_HOLD_MS = 30_000;

/** How long the deletion of a draft can be undone (P21.05). */
export const DELETE_UNDO_MS = 10_000;

/** Whether the Undo Send hold of `d` is still running at `now`. */
export function holdRunning(d: Pick<LocalDraft, 'sendAfter'>, now: string): boolean {
  if (!d.sendAfter) return false;
  const left = Date.parse(d.sendAfter) - Date.parse(now);
  return Number.isFinite(left) && left > 0;
}

/** Whether the Undo Send hold of `d` still has to start (P22.16). */
export function holdUnstarted(d: Pick<LocalDraft, 'status' | 'sendAfter' | 'holdMs'>): boolean {
  return d.status === 'pending_send' && !d.sendAfter && (d.holdMs ?? 0) > 0;
}

/** How long a dispatcher's claim on a queued send lasts; a dispatcher that died is superseded after it. */
export const SEND_CLAIM_MS = 10 * 60 * 1000;

/** Whether `d` is held by a live dispatcher claim at `now`. */
export function claimLive(d: LocalDraft, now: string): boolean {
  if (!d.claimedAt) return false;
  const age = Date.parse(now) - Date.parse(d.claimedAt);
  return Number.isFinite(age) && age < SEND_CLAIM_MS;
}

export type DraftProblem = 'no_recipient' | 'bad_address' | 'too_many_recipients' | 'too_large' | 'not_editable' | 'unknown_draft' | 'bad_send_time' | 'bad_attachment';

export class DraftError extends Error {
  constructor(readonly problem: DraftProblem, readonly detail?: string) {
    super(`draft: ${problem}`);
    this.name = 'DraftError';
  }
}

export const MAX_RECIPIENTS = 100;
/** Plain-text body limit for a local draft (UTF-8 bytes); attachments are bounded on their own (P12.19). */
export const MAX_DRAFT_BYTES = 1024 * 1024;
/** Largest attached file (bytes): the backend's upload limit (`service::draft_parts::MAX_FILE_BYTES`). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Most attachments of one draft (the backend's limit). */
export const MAX_ATTACHMENTS = 100;
/** All attached files of one draft together (bytes): below the backend's composed-draft limit (48 MiB encoded). */
export const MAX_ATTACHMENTS_TOTAL = 35 * 1024 * 1024;
/** Most inline images of one rich draft (the backend's limit). */
export const MAX_INLINE_PARTS = 50;
/** Longest inline image data: URL (characters; composer/paste.ts MAX_INLINE_IMAGE_BYTES). */
export const MAX_INLINE_URL_CHARS = 256 * 1024;

// A Content-ID the backend accepts: printable ASCII without spaces, angle brackets, quotes or backslashes.
const CONTENT_ID = /^[\x21-\x7e]{1,250}$/;
const INLINE_URL = /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/i;

/** Checks a rich draft's inline images: bounded count, well-formed Content-IDs, raster data: URLs within the limit. */
export function checkInline(inline: Readonly<Record<string, string>>): Record<string, string> {
  const entries = Object.entries(inline);
  if (entries.length > MAX_INLINE_PARTS) throw new DraftError('too_large', 'too many inline images');
  const out: Record<string, string> = {};
  for (const [cid, url] of entries) {
    if (!CONTENT_ID.test(cid) || /[<>"\\]/.test(cid)) throw new DraftError('bad_attachment', 'inline content id');
    if (typeof url !== 'string' || url.length > MAX_INLINE_URL_CHARS || !INLINE_URL.test(url)) {
      throw new DraftError('bad_attachment', 'inline image');
    }
    out[cid] = url;
  }
  return out;
}

const PART_ID = /^\d+(\.\d+)*$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Checks a draft's attachments: bounded count and sizes, bytes or an original part each, well-formed IDs. */
export function checkAttachments(list: readonly DraftAttachment[]): DraftAttachment[] {
  if (list.length > MAX_ATTACHMENTS) throw new DraftError('too_large', 'too many attachments');
  let total = 0;
  const keys = new Set<string>();
  const out: DraftAttachment[] = [];
  for (const a of list) {
    if (!a.key || keys.has(a.key)) throw new DraftError('bad_attachment', 'attachment keys must be distinct');
    keys.add(a.key);
    if (!Number.isSafeInteger(a.size) || a.size < 0) throw new DraftError('bad_attachment', 'size');
    // eslint-disable-next-line no-control-regex
    const name = String(a.name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim() || 'attachment';
    if (a.original !== undefined) {
      if (!PART_ID.test(a.original) || a.original.length > 64) throw new DraftError('bad_attachment', 'original part');
      out.push({ key: a.key, name, type: a.type ?? '', size: a.size, original: a.original });
      continue;
    }
    if (typeof a.data !== 'string' || !BASE64.test(a.data) || a.data.length % 4 !== 0) {
      throw new DraftError('bad_attachment', 'data');
    }
    const decoded = (a.data.length / 4) * 3 - (a.data.endsWith('==') ? 2 : a.data.endsWith('=') ? 1 : 0);
    if (decoded !== a.size) throw new DraftError('bad_attachment', 'size does not match the bytes');
    if (a.size === 0) throw new DraftError('bad_attachment', 'empty file');
    if (a.size > MAX_ATTACHMENT_BYTES) throw new DraftError('too_large', 'attachment');
    total += a.size;
    if (total > MAX_ATTACHMENTS_TOTAL) throw new DraftError('too_large', 'attachments');
    const part = a.part && PART_ID.test(a.part.id) && Number.isSafeInteger(a.part.revision) ? { part: a.part } : {};
    out.push({ key: a.key, name, type: a.type ?? '', size: a.size, data: a.data, ...part });
  }
  return out;
}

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

/**
 * The recipients of the three fields as typed (P21.05): the addresses when all are whole, else the whole ones and the
 * fields' text (`raw`), so that a draft can be kept at any moment of typing.
 */
export function typedRecipients(raw: RawRecipients): Pick<DraftInput, 'to' | 'cc' | 'bcc' | 'raw'> {
  const all = { to: parseRecipients(raw.to), cc: parseRecipients(raw.cc), bcc: parseRecipients(raw.bcc) };
  if (recipientProblem(all) === null) return all;
  let left = MAX_RECIPIENTS;
  const whole = (list: string[]) => {
    const kept = list.filter(isAddress).slice(0, left);
    left -= kept.length;
    return kept;
  };
  return { to: whole(all.to), cc: whole(all.cc), bcc: whole(all.bcc), raw: { to: raw.to, cc: raw.cc, bcc: raw.bcc } };
}

/** Why these recipients cannot be sent to: too many, or one that is not an address. */
function recipientProblem(d: { to: readonly string[]; cc: readonly string[]; bcc?: readonly string[] | undefined }): DraftError | null {
  const all = [...d.to, ...d.cc, ...(d.bcc ?? [])];
  if (new Set(all.map((a) => a.toLowerCase())).size > MAX_RECIPIENTS) return new DraftError('too_many_recipients');
  const bad = all.find((a) => !isAddress(a));
  return bad === undefined ? null : new DraftError('bad_address', bad);
}

/** Normalizes and checks a draft for saving: addresses well-formed, bounded size. Recipients may still be empty. */
export function checkDraft(d: DraftInput): DraftInput {
  if (!UUID.test(d.draftId)) throw new DraftError('unknown_draft', 'draftId must be a UUID');
  const to = parseRecipients(d.to.join(','));
  const cc = parseRecipients(d.cc.join(',')).filter((a) => !to.some((t) => t.toLowerCase() === a.toLowerCase()));
  // An address already visible in To or Cc is not also a blind recipient (the backend wants distinct addresses).
  const visible = new Set([...to, ...cc].map((a) => a.toLowerCase()));
  const bcc = parseRecipients((d.bcc ?? []).join(',')).filter((a) => !visible.has(a.toLowerCase()));
  const problem = recipientProblem({ to, cc, bcc });
  if (problem) throw problem;
  const subject = d.subject.replace(/[\r\n]+/g, ' ');
  const html = typeof d.html === 'string' ? d.html : undefined;
  if (new TextEncoder().encode(subject + d.body + (html ?? '') + (d.raw ? d.raw.to + d.raw.cc + d.raw.bcc : '')).length > MAX_DRAFT_BYTES) throw new DraftError('too_large');
  if (html === undefined && d.inline && Object.keys(d.inline).length) throw new DraftError('bad_attachment', 'inline images need html');
  const inline = html !== undefined && d.inline ? checkInline(d.inline) : {};
  const from = d.from?.trim();
  if (from && !isAddress(from)) throw new DraftError('bad_address', from);
  if (d.originalMessageId && !UUID.test(d.originalMessageId)) {
    throw new DraftError('unknown_draft', 'originalMessageId must be a UUID');
  }
  if (!d.originalMessageId && d.attachments?.some((a) => a.original !== undefined)) {
    throw new DraftError('bad_attachment', 'original attachments need the original');
  }
  return {
    draftId: d.draftId, accountId: d.accountId, ...(from ? { from } : {}), to, cc, ...(bcc.length ? { bcc } : {}), subject, body: d.body,
    ...(html !== undefined ? { html, ...(Object.keys(inline).length ? { inline } : {}) } : {}),
    ...(d.originalMessageId ? { originalMessageId: d.originalMessageId } : {}), ...(d.answers ? { answers: d.answers } : {}),
    ...(d.attachments !== undefined ? { attachments: checkAttachments(d.attachments) } : {}),
    ...(d.raw ? { raw: { to: d.raw.to, cc: d.raw.cc, bcc: d.raw.bcc } } : {}),
  };
}

/** Whether two saves of one draft hold the same content (an attachment's key stands for its bytes). */
export function sameContent(a: DraftInput, b: DraftInput): boolean {
  const text = (d: DraftInput) => JSON.stringify([
    d.from ?? '', d.to, d.cc, d.bcc ?? [], d.subject, d.body, d.html ?? null, Object.entries(d.inline ?? {}).sort(([x], [y]) => (x < y ? -1 : 1)),
    d.originalMessageId ?? '', d.attachments?.map((x) => [x.key, x.name, x.type, x.size, x.original ?? '']) ?? null, d.raw ?? null,
  ]);
  return text(a) === text(b);
}

/** Whether the provider's Drafts still lack this content (P21.05): an editable draft, whole recipients, no conflict. */
export function providerSaveDue(d: LocalDraft): boolean {
  return d.status === 'draft' && !d.raw && !d.provider?.conflict && d.provider?.saved !== (d.edit ?? 0);
}

/** A draft can be queued only with at least one recipient, and only once every address is whole (P21.05). */
export function checkSendable(d: DraftInput): void {
  if (d.raw) {
    const problem = recipientProblem({ to: parseRecipients(d.raw.to), cc: parseRecipients(d.raw.cc), bcc: parseRecipients(d.raw.bcc) });
    if (problem) throw problem;
  }
  if (d.to.length + d.cc.length + (d.bcc?.length ?? 0) === 0) throw new DraftError('no_recipient');
}
