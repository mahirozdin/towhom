// SPDX-License-Identifier: AGPL-3.0-only
// Dispatch of queued sends (P8.16; docs/architecture/sync.md#p816-draft-and-send-endpoints, I-03, I-08). A draft the
// user queued with Send (store/drafts.ts, `pending_send`, one send key) goes to the backend only, through the
// generated client:
// Each draft waits for this device's own provider save of it (OpenDrafts.exclusive, P21 review r1), then:
//   0. claimSend: the dispatcher takes the queued draft from the store (null = cancelled, sent or claimed by another
//      run: skipped). A live claim refuses the user's local cancel, so a cancel can never restore an editable draft
//      while its send is on the way; the claim ends with finishSend (taken), failSend (refused) or releaseSend (kept queued). From the
//      pin on (step 1) the local cancel stays refused even without a claim (a lost answer, a request outlasting the
//      claim): the backend may hold the send, so undo is a cancel of the backend operation (P8 review r2).
//   1. The draft is saved to the provider's Drafts like an autosave (composer/autosave.ts): created under the local draft
//      ID, or updated from the revision this device saved last (`provider`), and what the save reached is kept with the
//      local draft, so a run that stopped half way goes on from there. A copy that holds another version (another device,
//      an agent) or is gone is left alone: the send moves to a new draft ID (moveSend) and is saved there. An update of
//      this device whose answer was lost is told from such a version by its key (P21.15). The revision is then pinned to the send key in the store (pinSendRevision) before the send request.
//   2. sendDraft with the draft's send key as Idempotency-Key and the pinned revision. A retry after a lost response
//      skips step 1 and replays exactly that request, so the backend returns the first operation (whatever its state
//      by now) and one Send is one send. A 409 for a pinned revision means the backend never recorded the key with it
//      (the draft moved): the pin is dropped and the next run saves again under the same key; so does a 409 for the
//      first request, unless a send already held the draft.
//      The Undo Send hold on the device is over by then, so the request asks for no second one at the backend
//      (`undo_window_seconds: 0`, P20.06).
//   3. Taken → the local draft stays as `sending` with its operation until the outcome is known (P21.06,
//      sync/sendOutcomes.ts; undo is a cancel of that operation). Network failures, 401, 429 and retryable errors keep
//      the draft queued for the next run with the same key; any other refusal makes it `failed` with its code, and no
//      run tries it again. A refusal of a replayed request proves nothing about the request before it: `unknown`.
//   4. Schedule send (P12.10): a queued draft with `sendAt` carries it as `send_at`; the backend holds the send until
//      then. `409 waiting_for_sync` (the provider draft is not there yet) records nothing at the backend: the draft
//      stays queued with its pin and key and the next run replays the same request, so the UI shows the send as
//      waiting for sync until the backend takes it (docs/architecture/sync.md "Scheduled send").
//   5. Attachments (P12.19, composer/attachments.ts): step 1 names the parts the provider copy keeps and then streams
//      in the queued draft's files it does not hold (their bytes are sealed in the local draft), one revision each;
//      the pin is the revision after the last file, so the send is of the copy with every attachment.
// Nothing here sends without the user's Send: only `pending_send` drafts with a send key are dispatched.
// The production caller is the mail runtime (src/sync/runtime.ts): every run dispatches its account's queued sends
// after the outbox flush, so a Send pressed offline leaves when the runtime runs again (tick, `online`, kick).
import { ApiError, type ApiClient, type Operation } from '../generated/api';
import type { DraftAttachment, DraftProvider, LocalDraft, SendAnswer, SendOutcome } from '../store/drafts';
import type { AttachmentApi } from '../composer/attachments';
import { type AutosaveResult, autosaveProviderDraft, openSaves, providerState } from '../composer/autosave';
import type { OpenDrafts } from '../composer/openDrafts';

export type DraftApi = Pick<ApiClient, 'createDraft' | 'getDraft' | 'updateDraft' | 'sendDraft'> & Partial<AttachmentApi>;

export interface DraftQueue {
  listDrafts(accountId?: string): Promise<LocalDraft[]>;
  claimSend(draftId: string, sendKey: string): Promise<LocalDraft | null>;
  /** The send goes on under a new draft ID; null = it is not queued any more. */
  moveSend(draftId: string, sendKey: string): Promise<LocalDraft | null>;
  recordDraftProvider(draftId: string, provider: DraftProvider, placed?: readonly DraftAttachment[]): Promise<void>;
  /** The same before a request goes out (P23.18). */
  noteDraftSave?(draftId: string, provider: DraftProvider, placed?: readonly DraftAttachment[]): Promise<void>;
  pinSendRevision(draftId: string, sendKey: string, revision: number): Promise<number | null>;
  releaseSend(draftId: string, sendKey: string, unpin?: boolean, code?: string | null): Promise<void>;
  /** Resolves to what the answer already says about the send. */
  finishSend(draftId: string, sendKey: string, answer: SendAnswer): Promise<SendOutcome | null | undefined>;
  failSend(draftId: string, sendKey: string, code: string, maybeSent?: boolean): Promise<void>;
}

/** The store Worker calls behind a {@link DraftQueue} (LocalStoreClient.call, or a test double). */
export interface DraftQueueCaller {
  call(method: 'listDrafts', accountId?: string): Promise<LocalDraft[]>;
  call(method: 'claimSend' | 'moveSend', draftId: string, sendKey: string): Promise<LocalDraft | null>;
  call(method: 'recordDraftProvider' | 'noteDraftSave', draftId: string, provider: DraftProvider, placed?: readonly DraftAttachment[]): Promise<void>;
  call(method: 'pinSendRevision', draftId: string, sendKey: string, revision: number): Promise<number | null>;
  call(method: 'releaseSend', draftId: string, sendKey: string, unpin?: boolean, code?: string | null): Promise<void>;
  call(method: 'finishSend', draftId: string, sendKey: string, answer: SendAnswer): Promise<SendOutcome | null>;
  call(method: 'failSend', draftId: string, sendKey: string, code: string, maybeSent?: boolean): Promise<void>;
}

/** The local store's send queue over the store Worker protocol. */
export function storeClientDraftQueue(store: DraftQueueCaller): DraftQueue {
  return {
    listDrafts: (accountId) => store.call('listDrafts', accountId),
    claimSend: (draftId, sendKey) => store.call('claimSend', draftId, sendKey),
    moveSend: (draftId, sendKey) => store.call('moveSend', draftId, sendKey),
    recordDraftProvider: (draftId, provider, placed) => store.call('recordDraftProvider', draftId, provider, placed),
    noteDraftSave: (draftId, provider, placed) => store.call('noteDraftSave', draftId, provider, placed),
    pinSendRevision: (draftId, sendKey, revision) => store.call('pinSendRevision', draftId, sendKey, revision),
    releaseSend: (draftId, sendKey, unpin, code) => store.call('releaseSend', draftId, sendKey, unpin, code),
    finishSend: (draftId, sendKey, answer) => store.call('finishSend', draftId, sendKey, answer),
    failSend: (draftId, sendKey, code, maybeSent) => store.call('failSend', draftId, sendKey, code, maybeSent),
  };
}

export interface DispatchOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
  /** Only this account's queued drafts. */
  accountId?: string;
  /** P21.06: a send the provider had accepted by the time the backend answered (a replayed request). */
  onSent?(draft: LocalDraft): void;
  /** The page's drafts: a send waits until this device's own provider save of its draft ended. */
  open?: OpenDrafts;
}

const STATE_OF: Record<Operation['status'], SendAnswer['state']> = {
  accepted: 'pending_undo', reconciled: 'sent_reconciled', conflict: 'permanent', failed: 'permanent', unknown_outcome: 'unknown_outcome',
};

/** The send an operation stands for (P21.06). `accepted` as a status means only that the backend took the request. */
export function sendAnswer(o: Operation): SendAnswer {
  return { operationId: o.operation_id, state: o.send_state ?? STATE_OF[o.status] ?? 'pending_undo', resultCode: o.result_code ?? null };
}

export type DispatchResult =
  | { draftId: string; outcome: 'sent'; operation: Operation }
  | { draftId: string; outcome: 'retry'; code?: string }
  | { draftId: string; outcome: 'failed'; code: string };

function conflict(e: unknown): boolean {
  return e instanceof ApiError && e.status === 409 && e.code === 'conflict';
}

interface SavedSend {
  revision: number;
  /** A send holds the draft already. */
  held: boolean;
}

/**
 * Saves a claimed draft at the backend; null = it is not queued any more. Throws what stopped the save. `onMoved` is told
 * the draft it goes on with when the provider's copy was not this device's.
 */
async function saveDraft(
  store: DraftQueue, api: DraftApi, claimed: LocalDraft, sendKey: string, org: { organizationId?: string }, onMoved: (d: LocalDraft) => void,
): Promise<SavedSend | null> {
  let d = claimed;
  const note = (at: LocalDraft) => (n: AutosaveResult) =>
    store.noteDraftSave?.(at.draftId, providerState(n, at.edit ?? 0, at.provider), n.attachments ?? []) ?? Promise.resolve();
  for (let moved = false; ; moved = true) {
    let error: unknown;
    if (!d.provider?.conflict) {
      const r = await autosaveProviderDraft(api, d, d.provider?.revision ?? null, {
        ...org,
        online: true, // the run just reached the server
        ...openSaves(d.provider),
        note: note(d),
        onError: (e) => { error = e; },
      });
      if (r.outcome === 'held' && r.revision !== null) return { revision: r.revision, held: true };
      if (r.outcome !== 'conflict') await store.recordDraftProvider(d.draftId, providerState(r, d.edit ?? 0, d.provider), r.attachments ?? []);
      if (r.outcome === 'saved' && r.revision !== null) return { revision: r.revision, held: false };
      const gone = error instanceof ApiError && error.status === 404 && typeof d.provider?.revision === 'number';
      if (r.outcome !== 'conflict' && !gone) throw error;
    }
    if (moved) throw error ?? new Error('draft: a new draft is in conflict'); // stays queued
    const next = await store.moveSend(d.draftId, sendKey);
    if (!next) return null;
    d = next;
    onMoved(next);
  }
}

function waitingForSync(e: unknown): boolean {
  return e instanceof ApiError && e.status === 409 && e.code === 'waiting_for_sync';
}

function outcome(draftId: string, e: unknown): DispatchResult {
  if (!(e instanceof ApiError)) return { draftId, outcome: 'retry' };
  if (waitingForSync(e)) return { draftId, outcome: 'retry', code: 'waiting_for_sync' };
  // 401: the session is over or renewing, which says nothing about this mail.
  if (e.retryable || e.status === 401 || e.status === 429 || e.status >= 500) return { draftId, outcome: 'retry', code: e.code };
  return { draftId, outcome: 'failed', code: e.code };
}

/** Sends every queued draft once (oldest change last is fine: each draft is independent). */
export async function dispatchPendingSends(
  store: DraftQueue,
  api: DraftApi,
  o: DispatchOptions = {},
): Promise<DispatchResult[]> {
  const org = o.organizationId === undefined ? {} : { organizationId: o.organizationId };
  const queued = (await store.listDrafts(o.accountId)).filter((d) => d.status === 'pending_send' && d.sendKey);
  const results: DispatchResult[] = [];
  const dispatch = async (listed: LocalDraft): Promise<DispatchResult | null> => {
    const sendKey = listed.sendKey as string;
    let d = await store.claimSend(listed.draftId, sendKey);
    if (!d) return null;
    const pinned = typeof d.sendRevision === 'number' ? d.sendRevision : null;
    // Whether a 409 can only mean that the draft moved: a replayed request, or a draft no send held.
    let free = pinned !== null;
    try {
      let revision = pinned;
      if (revision === null) {
        const saved = await saveDraft(store, api, d, sendKey, org, (next) => { d = next; });
        if (!saved) return null;
        revision = await store.pinSendRevision(d.draftId, sendKey, saved.revision);
        if (revision === null) return null;
        free = !saved.held;
      }
      const operation = await api.sendDraft({
        ...org,
        draftId: d.draftId,
        idempotencyKey: sendKey,
        body: { draft_revision: revision, ...(d.sendAt ? { send_at: d.sendAt } : { undo_window_seconds: 0 }) },
      });
      if (await store.finishSend(d.draftId, sendKey, sendAnswer(operation)) === 'sent') o.onSent?.(d);
      return { draftId: d.draftId, outcome: 'sent', operation };
    } catch (e) {
      const result = outcome(d.draftId, e);
      // The pin stays (and refuses a local cancel) while the backend may hold the send: it is dropped only when the
      // backend definitely did not record it: a 409 for the pinned revision.
      const stale = free && conflict(e);
      const end = result.outcome === 'failed' && !stale
        ? store.failSend(d.draftId, sendKey, result.code, pinned !== null)
        : store.releaseSend(d.draftId, sendKey, stale, e instanceof ApiError ? e.code : null);
      await end.catch(() => undefined);
      return stale ? { draftId: d.draftId, outcome: 'retry', code: 'conflict' } : result;
    }
  };
  for (const listed of queued) {
    const result = await (o.open ? o.open.exclusive(listed.draftId, () => dispatch(listed)) : dispatch(listed));
    if (result) results.push(result);
  }
  return results;
}
