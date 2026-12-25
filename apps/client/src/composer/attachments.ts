// SPDX-License-Identifier: AGPL-3.0-only
// Composer attachments (P12.19, UX-04, docs/architecture/sync.md "Draft attachments", I-03, I-06). A draft's
// attachments live in its provider copy; the backend never keeps one. The local draft holds each attached file's
// bytes sealed until the draft is sent or discarded (so offline drafts and queued sends carry them) and remembers
// where the provider draft holds it (`part`: its section number in a revision).
//   * A save (create or update) names the parts the composed copy keeps (`attachments` on the request): parts the
//     provider draft already holds at the revision the save is made from (`draft`) and the forward's original parts
//     the user chose (`original`). The answer describes the new copy's parts in that order.
//   * A file the provider draft does not hold yet (new, or the draft moved on another device) is then streamed to
//     `POST /v1/drafts/{id}/attachments` as `application/octet-stream`, one revision per file.
//   * A draft that never had attachments (no `attachments` field) sends none, and the backend keeps whatever the
//     provider copy has.
// Only the backend is contacted (I-03); nothing here sends mail (I-08).
import type { ApiClient, Draft, DraftAttachmentRef } from '../generated/api';
import { type DraftAttachment, type DraftInput, MAX_ATTACHMENT_BYTES, DraftError } from '../store/drafts';

export type AttachmentApi = Pick<ApiClient, 'addDraftAttachment'>;

/** Base64 of `bytes` (standard alphabet, padded). */
export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode(...bytes.subarray(i, i + step));
  return btoa(bin);
}

/** The bytes of base64 `data`. */
export function fromBase64(data: string): Uint8Array {
  const bin = atob(data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** A file the user picked, as a draft attachment (its bytes sealed with the draft); over the limit is `too_large`. */
export async function attachFile(
  file: { name: string; type: string; size: number; arrayBuffer(): Promise<ArrayBuffer> },
  key: string,
): Promise<DraftAttachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) throw new DraftError('too_large', 'attachment');
  if (file.size === 0) throw new DraftError('bad_attachment', 'empty file');
  const bytes = new Uint8Array(await file.arrayBuffer());
  return { key, name: file.name || 'attachment', type: file.type || '', size: bytes.length, data: toBase64(bytes) };
}

/** Attachment sizes for the message size estimate (`composer/size.ts`). */
export function attachmentSizes(list: readonly DraftAttachment[] | undefined): number[] {
  return (list ?? []).map((a) => a.size);
}

/** Whether the provider draft at `base` holds `a`. */
function heldAt(a: DraftAttachment, base: number | null): boolean {
  return base !== null && a.part !== undefined && a.part.revision === base;
}

/**
 * The parts a save made from `base` (null = a create) keeps, in order, and the local keys they belong to; undefined
 * when the draft has no attachment list (the backend then keeps the provider copy's parts).
 */
export function keptParts(
  d: Pick<DraftInput, 'attachments'>,
  base: number | null,
): { refs: DraftAttachmentRef[]; keys: string[] } | undefined {
  if (d.attachments === undefined) return undefined;
  const refs: DraftAttachmentRef[] = [];
  const keys: string[] = [];
  for (const a of d.attachments) {
    if (a.original !== undefined) {
      refs.push({ source: 'original', part_id: a.original });
      keys.push(a.key);
    } else if (heldAt(a, base) && a.part) {
      refs.push({ source: 'draft', part_id: a.part.id });
      keys.push(a.key);
    }
  }
  return { refs, keys };
}

/** The request field of a save made from `base`. */
export function attachmentsField(d: Pick<DraftInput, 'attachments'>, base: number | null): { attachments?: DraftAttachmentRef[] } {
  const kept = keptParts(d, base);
  return kept ? { attachments: kept.refs } : {};
}

/** `a` without a provider location. */
function unplaced(a: DraftAttachment): DraftAttachment {
  const out: DraftAttachment = { key: a.key, name: a.name, type: a.type, size: a.size };
  if (a.data !== undefined) out.data = a.data;
  if (a.original !== undefined) out.original = a.original;
  return out;
}

/** `list` with the provider parts of `saved` given to the local keys `held` (in the copy's order). */
export function located(list: readonly DraftAttachment[], held: readonly string[], saved: Draft): DraftAttachment[] {
  const parts = saved.attachments;
  if (!parts || parts.length !== held.length) return list.map(unplaced);
  const at = new Map(held.map((k, i) => [k, parts[i]?.part_id] as const));
  return list.map((a) => {
    const id = at.get(a.key);
    return id === undefined || a.original !== undefined ? unplaced(a) : { ...unplaced(a), part: { id, revision: saved.revision } };
  });
}

/**
 * P12.34: the provider draft at `base` as this device knows it (the parts its local list holds there), to stream the
 * files it lacks from `base` again after an upload whose answer was lost.
 */
export function heldCopy(d: Pick<DraftInput, 'draftId' | 'accountId' | 'attachments'>, base: number): Draft {
  const kept = keptParts(d, base);
  const byKey = new Map((d.attachments ?? []).map((a) => [a.key, a] as const));
  const attachments = kept?.keys.map((k, i) => {
    const a = byKey.get(k);
    return { part_id: kept.refs[i]?.part_id ?? '', filename: a?.name ?? '', content_type: a?.type ?? '', size: a?.size ?? 0 };
  });
  return { draft_id: d.draftId, account_id: d.accountId, revision: base, held: false, ...(attachments ? { attachments } : {}) };
}

export interface PartsResult {
  /** The provider draft's revision after the uploads. */
  revision: number;
  /** The attachments with where the provider draft now holds them. */
  attachments: DraftAttachment[] | undefined;
  /** The local keys of the parts the provider draft now holds, in its order (not always the list's). */
  held: readonly string[];
}

/**
 * After a save made from `base` answered `saved`: uploads every attached file the new copy does not hold, in order,
 * each as the next revision. `key(a, revision)` gives each upload its Idempotency-Key. `reached` (P12.25) is told the
 * revision the provider draft is at after the save and after every upload, so a caller whose later upload fails still
 * knows where the provider draft is.
 */
export async function uploadMissing(
  api: AttachmentApi,
  d: Pick<DraftInput, 'draftId' | 'attachments'>,
  base: number | null,
  saved: Draft,
  o: { organizationId?: string; key: (a: DraftAttachment, revision: number) => string; reached?: (r: PartsResult) => void },
): Promise<PartsResult> {
  const kept = keptParts(d, base);
  if (!kept || !d.attachments) return { revision: saved.revision, attachments: d.attachments, held: [] };
  const org = o.organizationId === undefined ? {} : { organizationId: o.organizationId };
  const held = [...kept.keys];
  let list = located(d.attachments, held, saved);
  let revision = saved.revision;
  o.reached?.({ revision, attachments: list, held: [...held] });
  for (const a of d.attachments) {
    if (held.includes(a.key) || a.data === undefined) continue;
    const next = await api.addDraftAttachment({
      ...org,
      draftId: d.draftId,
      baseRevision: revision,
      idempotencyKey: o.key(a, revision),
      attachmentName: encodeURIComponent(a.name),
      ...(a.type ? { attachmentType: a.type } : {}),
      body: fromBase64(a.data),
    });
    held.push(a.key);
    list = located(list, held, next);
    revision = next.revision;
    o.reached?.({ revision, attachments: list, held: [...held] });
  }
  return { revision, attachments: list, held };
}
