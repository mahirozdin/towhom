// SPDX-License-Identifier: AGPL-3.0-only
// Provider draft autosave (P12.01, UX-04 "drafts auto-saved to the provider where possible", ADR-0004, ADR-0006,
// docs/architecture/sync.md). The composer saves the sealed local draft after the user stops typing; when it is given
// the backend's draft endpoints and the device is online it then saves the same content to the provider's Drafts
// through the backend (I-03: never to the provider directly). Offline, the local draft is the only copy and the queued
// send (sync/drafts.ts) brings the provider copy up to date later.
//   * The first save creates the provider draft under the local draft ID; later saves update it from the revision this
//     device last saw, which is kept with the local draft (P21.05, `providerState`). A create that finds the draft
//     already at the backend continues only from revision 1, this device's own create whose answer was lost; a later
//     revision this device does not know is a `conflict` (P21.05). A conflict on the first attachment upload after this composer's own create is reported as
//     `conflict`, never written over (P12.30).
//   * An update refused as stale means the draft changed elsewhere (another device): autosave stops and reports
//     `conflict`, it never overwrites that copy (sync-send rule: draft conflicts keep both and ask). A draft held by a
//     send reports `held`.
//   * Network failures and retryable errors report `failed`; the open composer tries again by itself (`retrySoon`, P23.19)
//     or with the next edit. Nothing here sends (I-08).
//     A save the provider accepted whose attachment upload then fails still reports the revision the provider draft
//     reached (and where it holds the files placed so far), so the next save is not refused as stale (P12.25). An
//     upload's Idempotency-Key names the request (draft, file, base revision); one whose answer is lost is sent again
//     under the same key, and the backend answers a request that already committed from the revision it saved, so
//     autosave continues from there (P12.34). Another editor's save is a `conflict` and never written over; a held
//     draft reports `held` (P12.31). When the retry gets no answer either, the revision before the upload is kept
//     and a draft that moved, or a read that fails, leaves the result `unresolved`: the caller passes it back and
//     the next save reads the draft and retries the upload by its key before writing anything (P12.32, P12.34);
//     it stays `unresolved` while that attempt ends in anything but a save, a conflict or a held draft (P12.35).
//     A retry answered with an error other than a conflict (429, 5xx) settles the lost answer no more than one with
//     no answer, and is treated the same (P12.37).
//     The result also names the `lost` file: the next save replays exactly that upload first, so a file the user
//     removed (or put others before) meanwhile is still settled, and the save that follows drops it (P12.36). It
//     carries the parts the provider draft held before that upload (`beside`), so the answer's parts are told apart
//     whatever the user changed in the list, and nothing already there is uploaded again (P12 review r1).
//   * An update whose answer is lost (P21.15: no answer, one that is not the backend's, or an internal error) is settled by
//     its Idempotency-Key: `getDraft` with it says whether that update made the current revision. If so autosave goes on
//     from there; another editor's save is still a `conflict`. While it is not settled the result carries it in
//     `lostSaves` (also when the draft had not moved: the update may still arrive), and the next save settles it first.
//   * A page can end before the answer (P23.18: the app is closed). Before each update and upload the caller is told what
//     such an answer would settle (`note`), which it keeps with the local draft; the next save, after a new start, then
//     settles it the same way instead of taking its own revision for another editor's.
//   * Attachments (P12.19, composer/attachments.ts): a save names the parts the provider draft keeps, then the files
//     it does not hold yet are streamed in; the result says where the provider draft holds each one.
import { ApiError, type ApiClient, type Draft, type DraftContent } from '../generated/api';
import { bare, type DraftAttachment, type DraftInput, type DraftProvider, type LostSave, type LostUpload } from '../store/drafts';
import { type AttachmentApi, attachmentsField, heldCopy, keptParts, located, uploadMissing } from './attachments';
import { draftContent } from './content';

export type AutosaveApi = Pick<ApiClient, 'createDraft' | 'getDraft' | 'updateDraft'> & Partial<AttachmentApi>;

/** Idle time after the last edit before the composer autosaves. */
export const AUTOSAVE_DELAY_MS = 2000;
/** P23.19: how long an open composer waits before it tries a save again that did not get through; it doubles. */
export const AUTOSAVE_RETRY_MS = 10_000;
const MAX_AUTOSAVE_RETRY_MS = 5 * 60_000;

/** Calls `go` after the pause before try number `times` (from 0), or as soon as the device is online again. Returns the cancel. */
export function retrySoon(go: () => void, times: number, first = AUTOSAVE_RETRY_MS): () => void {
  const cancel = () => {
    clearTimeout(timer);
    window.removeEventListener('online', now);
  };
  const now = () => {
    cancel();
    go();
  };
  const timer = setTimeout(now, Math.min(first * 2 ** times, MAX_AUTOSAVE_RETRY_MS));
  window.addEventListener('online', now);
  return cancel;
}

export type AutosaveOutcome = 'saved' | 'offline' | 'conflict' | 'held' | 'failed';

export interface AutosaveResult {
  outcome: AutosaveOutcome;
  /** The provider draft revision this composer knows after the attempt (null = none yet). */
  revision: number | null;
  /** P12.19: after a save, the draft's attachments with where the provider draft holds them. */
  attachments?: DraftAttachment[];
  /**
   * P12.32, P12.34: an upload's answer was lost and could not be settled (the draft moved, or the read or the next
   * save's retry failed, P12.35). Pass it back as `AutosaveOptions.unresolved`: the next save reads the
   * draft and retries the upload by its key first.
   */
  unresolved?: true;
  /**
   * P12.36: the file whose upload is unresolved. Pass it back as `AutosaveOptions.lost`: its upload is replayed even
   * when the user removed the file from the draft meanwhile.
   */
  lost?: LostUpload;
  /** P21.15: updates from `revision` without an answer. Pass them back as `AutosaveOptions.lostSaves`. */
  lostSaves?: readonly LostSave[];
  /** P21.06: the message is too large for the mailbox: the same content is not worth another try. */
  tooLarge?: true;
}

export interface AutosaveOptions {
  organizationId?: string;
  /** Whether the device is online (default: navigator.onLine, true when unknown). */
  online?: boolean;
  /** Idempotency key source (default crypto.randomUUID). */
  newKey?: () => string;
  /** P12.32: the previous attempt left a lost upload unresolved (`AutosaveResult.unresolved`). */
  unresolved?: boolean;
  /** P12.36: the file of that upload (`AutosaveResult.lost`). */
  lost?: LostUpload | undefined;
  /** P21.15: the updates the attempts before left without an answer (`AutosaveResult.lostSaves`). */
  lostSaves?: readonly LostSave[] | undefined;
  /**
   * P23.18: told before each request that changes the provider's copy what a later save must know if this page ends before
   * the answer; the request waits for it.
   */
  note?: (r: AutosaveResult) => Promise<void>;
  /** Told the error of an attempt that ends as `failed` (the queued send decides by it whether to try again). */
  onError?: (e: unknown) => void;
}

/** P12.20: plain or rich content (composer/content.ts). */
function content(d: DraftInput): DraftContent {
  return draftContent(d);
}

/** P12.18: the original a reply or forward names (omitted for a new conversation, as older backends expect). */
function original(d: DraftInput): { original_message_id?: string } {
  return d.originalMessageId ? { original_message_id: d.originalMessageId } : {};
}

function conflict(e: unknown): boolean {
  return e instanceof ApiError && e.status === 409 && e.code === 'conflict';
}

/** Whether a refused update may have been made all the same: no answer, one that is not the backend's, or its own error. */
function maybeSaved(e: unknown): boolean {
  return !(e instanceof ApiError) || e.code === 'unexpected_response' || e.code === 'internal';
}

/** Lost updates kept at most; one is dropped only when this many got no answer since the last known revision. */
const MAX_LOST_SAVES = 8;

function isOnline(o: AutosaveOptions): boolean {
  if (typeof o.online === 'boolean') return o.online;
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

/**
 * Saves `draft` (already checked and composed) to the provider's Drafts, starting from `revision` (the last revision
 * this composer saw, null before the first provider save).
 */
export async function autosaveProviderDraft(
  api: AutosaveApi,
  draft: DraftInput,
  revision: number | null,
  o: AutosaveOptions = {},
): Promise<AutosaveResult> {
  const pending = o.unresolved === true && revision !== null;
  // What a result says while the lost upload it was given is not settled yet.
  const open = { unresolved: true as const, ...(o.lost ? { lost: o.lost } : {}) };
  let lostSaves: readonly LostSave[] = revision === null ? [] : o.lostSaves ?? [];
  const unanswered = () => (lostSaves.length ? { lostSaves } : {});
  if (!isOnline(o)) return { outcome: 'offline', revision, ...(pending ? open : {}), ...unanswered() };
  const org = o.organizationId === undefined ? {} : { organizationId: o.organizationId };
  const key = () => `autosave-${draft.draftId}-${(o.newKey ?? (() => crypto.randomUUID()))()}`;
  // P12.34: an upload's Idempotency-Key names the request (draft, file, base revision), so its retry is the same
  // request and the backend answers it from the revision it committed instead of refusing it as stale.
  const uploadKey = (a: DraftAttachment, base: number) => `autosave-${draft.draftId}-upload-${a.key}-${base}`;
  // What the provider draft has reached during this attempt, kept when a later step fails (P12.25).
  let reached: AutosaveResult = { outcome: 'failed', revision, ...unanswered() };
  const note = async (r: AutosaveResult): Promise<void> => {
    try {
      // The store has the files already: their bytes are not copied to it for every request.
      await o.note?.({
        ...r, ...(r.attachments ? { attachments: r.attachments.map(bare) } : {}),
        ...(r.lost ? { lost: { ...bare(r.lost), beside: r.lost.beside.map(bare) } } : {}),
      });
    } catch {
      // Without the note the save still goes out; only an app that ends now would not know it.
    }
  };
  // The files the new copy does not hold yet are streamed in after the save (P12.19).
  const saved = async (base: number | null, d: Draft, src: DraftInput = draft): Promise<AutosaveResult> => {
    reached = { outcome: 'failed', revision: d.revision };
    // The file whose upload has no answer yet.
    let uploading: DraftAttachment | null = null;
    // P12.37: whether a request of that upload got no answer, so it may have committed whatever its retry says.
    let unanswered = false;
    let beside: DraftAttachment[] = [];
    let parts: Awaited<ReturnType<typeof uploadMissing>>;
    try {
      parts = await uploadMissing(
        {
          addDraftAttachment: async (x) => {
            if (!api.addDraftAttachment) throw new Error('no upload');
            unanswered = false;
            const file = uploading as DraftAttachment | null;
            if (file) await note({ ...reached, unresolved: true, lost: { ...file, beside } });
            try {
              return await api.addDraftAttachment(x);
            } catch (e) {
              if (e instanceof ApiError) throw e;
              // P12.34: no answer (connection lost). The same request again (same key) is either done now or
              // answered from the revision the first one committed; a draft another editor moved stays a conflict.
              unanswered = true;
              return await api.addDraftAttachment(x);
            }
          },
        },
        src, base, d, {
          ...org,
          key: (a, at) => {
            uploading = a;
            return uploadKey(a, at);
          },
          reached: (r) => {
            uploading = null;
            const at = new Map((r.attachments ?? []).map((a) => [a.key, a] as const));
            beside = r.held.flatMap((k) => at.get(k) ?? []);
            reached = { outcome: 'failed', revision: r.revision, ...(r.attachments ? { attachments: r.attachments } : {}) };
          },
        },
      );
    } catch (e) {
      // P12.31, P12 review r1: the retry settled nothing either (no answer, or an error that is not a conflict,
      // P12.37). A committed upload and another editor's save cannot be told apart from here (getDraft carries no
      // content), so the revision before the upload is kept and a draft that moved is left `unresolved`: the next
      // save retries the upload by its key before it writes (P12.34), and only a send holding the draft is reported
      // now.
      const file = uploading as DraftAttachment | null;
      if (file && unanswered && !conflict(e)) {
        const lost: LostUpload = { ...file, beside };
        let now: Draft;
        try {
          now = await api.getDraft({ ...org, draftId: draft.draftId });
        } catch {
          // P12.32: the connection is still down; the next save reads again first.
          reached = { ...reached, unresolved: true, lost };
          throw e;
        }
        if (now.held) reached = { ...reached, outcome: 'held' };
        else if (now.revision !== reached.revision) reached = { ...reached, unresolved: true, lost };
      }
      throw e;
    }
    return { outcome: 'saved', revision: parts.revision, ...(parts.attachments ? { attachments: parts.attachments } : {}) };
  };
  // P21.15: where the draft is, and which of the lost updates from `base` made that revision.
  const settle = async (base: number): Promise<{ now: Draft; own?: LostSave }> => {
    let now: Draft | undefined;
    for (const save of [...lostSaves].reverse()) {
      now = await api.getDraft({ ...org, draftId: draft.draftId, saveKey: save.key });
      if (now.held || now.revision === base) break;
      if (now.attachments) return { now, own: save };
    }
    return { now: now ?? await api.getDraft({ ...org, draftId: draft.draftId }) };
  };
  // Goes on from the revision a lost update made: `src` with where that copy holds its files.
  const goOn = (now: Draft, own: LostSave, src: DraftInput): Promise<AutosaveResult> => {
    lostSaves = [];
    const at = src.attachments ? { ...src, attachments: located(src.attachments, own.kept ?? [], now) } : src;
    reached = { outcome: 'failed', revision: now.revision, ...(at.attachments ? { attachments: at.attachments } : {}) };
    return update(now.revision, at);
  };
  const update = async (base: number, src: DraftInput = draft): Promise<AutosaveResult> => {
    const kept = keptParts(src, base)?.keys;
    const save: LostSave = { key: key(), ...(kept ? { kept } : {}) };
    await note({ ...reached, revision: base, lostSaves: [...lostSaves, save].slice(-MAX_LOST_SAVES) });
    let updated: Draft;
    try {
      updated = await api.updateDraft({
        ...org, draftId: draft.draftId, idempotencyKey: save.key,
        body: { base_revision: base, content: content(src), ...original(src), ...attachmentsField(src, base) },
      });
    } catch (e) {
      const open = maybeSaved(e);
      if (open) {
        lostSaves = [...lostSaves, save].slice(-MAX_LOST_SAVES);
        reached = { ...reached, revision: base, lostSaves };
      }
      if (!lostSaves.length || !(open || conflict(e))) throw e;
      let found: Awaited<ReturnType<typeof settle>>;
      try {
        found = await settle(base);
      } catch (unread) {
        throw open ? e : unread; // not settled: the next save asks again first
      }
      const { now, own } = found;
      if (now.held) return { ...reached, outcome: 'held' };
      if (own && own !== save) return goOn(now, own, src); // an earlier update, with the text of then
      if (!own) {
        if (now.revision === base) throw e;
        return { outcome: 'conflict', revision: base };
      }
      updated = now;
    }
    lostSaves = [];
    return saved(base, updated, src);
  };
  // What an attempt that ended in `e` reports.
  const stopped = async (e: unknown): Promise<AutosaveResult> => {
    let error = e;
    if (conflict(e)) {
      try {
        const existing = await api.getDraft({ ...org, draftId: draft.draftId });
        return { outcome: existing.held ? 'held' : 'conflict', revision: reached.revision };
      } catch (unread) {
        error = unread;
      }
    }
    o.onError?.(error);
    if (error instanceof ApiError && error.code === 'too_large') return { ...reached, tooLarge: true };
    return reached;
  };
  // The upload that was left open made the revision the draft is at, or another editor did.
  const replayUpload = async (from: number): Promise<AutosaveResult> => {
    // P12.34: the draft moved. The uploads are retried from `revision` by their keys first: the backend answers the
    // one that committed from its own revision, so the save continues from there; another editor's save is a
    // conflict and is never written over.
    // P12.36: only the lost file is replayed, after the parts the provider draft held at `revision` (P12 review r1:
    // as they were then, forwarded originals included): the draft's list may have changed since (a file removed,
    // another put before it), and the update below brings the provider draft up to it.
    const { lost } = o;
    const replay: DraftInput = lost
      ? { ...draft, attachments: [...lost.beside.filter((a) => a.original !== undefined || a.part?.revision === from), lost] }
      : draft;
    // The draft's own files with where the provider draft holds them; a removed file is not among them.
    const own = (placed: DraftAttachment[] | undefined): { attachments?: DraftAttachment[] } => {
      if (!placed || !draft.attachments) return {};
      const at = new Map(placed.map((a) => [a.key, a] as const));
      return { attachments: draft.attachments.map((a) => at.get(a.key) ?? a) };
    };
    try {
      const resumed = await saved(from, heldCopy(replay, from), replay);
      return await update(resumed.revision ?? from, { ...draft, ...own(resumed.attachments) });
    } catch (e) {
      if (conflict(e)) {
        const again = await api.getDraft({ ...org, draftId: draft.draftId }).catch(() => null);
        return { outcome: again?.held ? 'held' : 'conflict', revision: reached.revision };
      }
      // P12.35: any other error (429, 5xx, no answer) settles nothing: the next save retries by the key again.
      // P12.36: the lost file stays named until its upload is settled (the revision moved past it).
      o.onError?.(e);
      const still = reached.revision === from ? open : { unresolved: true as const };
      return { ...(reached.outcome === 'failed' ? still : {}), ...reached, ...own(reached.attachments) };
    }
  };
  if (revision !== null && lostSaves.length) {
    try {
      const { now, own } = await settle(revision);
      if (now.held) return { ...reached, outcome: 'held' };
      if (own) return await goOn(now, own, draft);
      // An upload that is open too may have moved the draft: it is settled below.
      if (now.revision !== revision && !pending) return { outcome: 'conflict', revision };
    } catch (e) {
      const r = await stopped(e);
      return pending && r.revision === revision && r.outcome === 'failed' ? { ...r, ...open } : r;
    }
  }
  if (pending) {
    // P12.32: a lost upload left unresolved is settled by reading the draft before anything is written.
    let now: Draft;
    try {
      now = await api.getDraft({ ...org, draftId: draft.draftId });
    } catch (e) {
      o.onError?.(e);
      return { outcome: 'failed', revision, ...open, ...unanswered() };
    }
    if (now.held) return { outcome: 'held', revision, ...unanswered() };
    if (now.revision !== revision) return replayUpload(revision);
    // Still open: the backend may be working on it, and then it is recorded before the update below has its turn (P23.18).
    reached = { ...reached, ...open };
  }
  try {
    if (revision === null) {
      let created: Draft | null = null;
      try {
        created = await api.createDraft({
          ...org, idempotencyKey: key(),
          body: {
            draft_id: draft.draftId, account_id: draft.accountId, content: content(draft), ...original(draft),
            ...attachmentsField(draft, null),
          },
        });
      } catch (e) {
        if (!conflict(e)) throw e;
      }
      if (created) {
        // Only a create refused because the draft already exists continues from the backend's revision. A 409 from the
        // first attachment upload means another editor saved after this create: report it, never write over it (P12.30).
        try {
          return await saved(null, created);
        } catch (e) {
          if (!conflict(e)) throw e;
          const now = await api.getDraft({ ...org, draftId: draft.draftId });
          return { ...reached, outcome: now.held ? 'held' : 'conflict' };
        }
      }
      const existing = await api.getDraft({ ...org, draftId: draft.draftId });
      if (existing.held) return { outcome: 'held', revision: existing.revision };
      if (existing.revision !== 1) return { outcome: 'conflict', revision: null };
      return await update(existing.revision);
    }
  } catch (e) {
    o.onError?.(e);
    if (e instanceof ApiError && e.code === 'too_large') return { ...reached, tooLarge: true };
    return reached;
  }
  let last: AutosaveResult;
  try {
    last = await update(revision);
  } catch (e) {
    if (pending && conflict(e)) return replayUpload(revision);
    return stopped(e);
  }
  return pending && last.outcome === 'conflict' ? replayUpload(revision) : last;
}

/** What the local draft keeps of a save of its content number `edit` (P21.05); `before` = what it kept until now. */
export function providerState(r: AutosaveResult, edit: number, before?: DraftProvider): DraftProvider {
  return {
    revision: r.revision,
    saved: r.outcome === 'saved' ? edit : before?.saved ?? null,
    ...(r.outcome === 'conflict' ? { conflict: true as const } : {}),
    ...(r.unresolved ? { unresolved: true as const } : {}),
    ...(r.lost ? { lost: r.lost } : {}),
    ...(r.lostSaves?.length ? { lostSaves: r.lostSaves } : {}),
  };
}

/** What the save after it is told of an attempt kept as `p`: what is still open. */
export function openSaves(p: DraftProvider | undefined): Pick<AutosaveOptions, 'unresolved' | 'lost' | 'lostSaves'> {
  return { ...(p?.unresolved ? { unresolved: true, lost: p.lost } : {}), ...(p?.lostSaves ? { lostSaves: p.lostSaves } : {}) };
}
