// SPDX-License-Identifier: AGPL-3.0-only
// Dispatch of queued sends (P8.16; docs/architecture/sync.md#p816-draft-and-send-endpoints, I-03, I-08). A draft the
// user queued with Send (store/drafts.ts, `pending_send`, one send key) goes to the backend only, through the
// generated client:
//   0. claimSend: the dispatcher takes the queued draft from the store (null = cancelled, sent or claimed by another
//      run: skipped). A live claim refuses the user's local cancel, so a cancel can never restore an editable draft
//      while its send is on the way; the claim ends with finishSend (taken), failSend (refused) or releaseSend (kept queued). From the
//      pin on (step 1) the local cancel stays refused even without a claim (a lost answer, a request outlasting the
//      claim): the backend may hold the send, so undo is a cancel of the backend operation (P8 review r2).
//   1. createDraft with the local draft ID: the backend composes the plain-text message and saves it to the
//      provider's Drafts. 409 = the backend already holds this draft (an earlier dispatch got that far): getDraft
//      gives its revision; unless a send already holds it, updateDraft from that revision makes the provider copy
//      equal to the local one (a queued draft is read-only locally, so the local copy is the truth). The revision is
//      then pinned to the send key in the store (pinSendRevision) before the send request.
//   2. sendDraft with the draft's send key as Idempotency-Key and the pinned revision. A retry after a lost response
//      skips step 1 and replays exactly that request, so the backend returns the first operation (whatever its state
//      by now) and one Send is one send. A 409 for a pinned revision means the backend never recorded the key with it
//      (the draft moved): the pin is dropped and the next run saves again under the same key.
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
import { ApiError, type ApiClient, type DraftContent, type Operation } from '../generated/api';
import type { LocalDraft, SendAnswer, SendOutcome } from '../store/drafts';
import { type AttachmentApi, attachmentsField, uploadMissing } from '../composer/attachments';
import { draftContent } from '../composer/content';

export type DraftApi = Pick<ApiClient, 'createDraft' | 'getDraft' | 'updateDraft' | 'sendDraft'> & Partial<AttachmentApi>;

export interface DraftQueue {
  listDrafts(accountId?: string): Promise<LocalDraft[]>;
  claimSend(draftId: string, sendKey: string): Promise<LocalDraft | null>;
  pinSendRevision(draftId: string, sendKey: string, revision: number): Promise<number | null>;
  releaseSend(draftId: string, sendKey: string, unpin?: boolean): Promise<void>;
  /** Resolves to what the answer already says about the send. */
  finishSend(draftId: string, sendKey: string, answer: SendAnswer): Promise<SendOutcome | null | undefined>;
  failSend(draftId: string, sendKey: string, code: string, maybeSent?: boolean): Promise<void>;
}

/** The store Worker calls behind a {@link DraftQueue} (LocalStoreClient.call, or a test double). */
export interface DraftQueueCaller {
  call(method: 'listDrafts', accountId?: string): Promise<LocalDraft[]>;
  call(method: 'claimSend', draftId: string, sendKey: string): Promise<LocalDraft | null>;
  call(method: 'pinSendRevision', draftId: string, sendKey: string, revision: number): Promise<number | null>;
  call(method: 'releaseSend', draftId: string, sendKey: string, unpin?: boolean): Promise<void>;
  call(method: 'finishSend', draftId: string, sendKey: string, answer: SendAnswer): Promise<SendOutcome | null>;
  call(method: 'failSend', draftId: string, sendKey: string, code: string, maybeSent?: boolean): Promise<void>;
}

/** The local store's send queue over the store Worker protocol. */
export function storeClientDraftQueue(store: DraftQueueCaller): DraftQueue {
  return {
    listDrafts: (accountId) => store.call('listDrafts', accountId),
    claimSend: (draftId, sendKey) => store.call('claimSend', draftId, sendKey),
    pinSendRevision: (draftId, sendKey, revision) => store.call('pinSendRevision', draftId, sendKey, revision),
    releaseSend: (draftId, sendKey, unpin) => store.call('releaseSend', draftId, sendKey, unpin),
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

/** P12.20: plain or rich content (composer/content.ts). */
function content(d: LocalDraft): DraftContent {
  return draftContent(d);
}

/** P12.18: the original a reply or forward names (omitted for a new conversation). */
function original(d: LocalDraft): { original_message_id?: string } {
  return d.originalMessageId ? { original_message_id: d.originalMessageId } : {};
}

function conflict(e: unknown): boolean {
  return e instanceof ApiError && e.status === 409 && e.code === 'conflict';
}

/** Saves the draft at the backend (create, or bring an existing unheld copy up to date); its revision. */
async function saveDraft(api: DraftApi, d: LocalDraft, org: { organizationId?: string }): Promise<number> {
  const key = `draft-${d.draftId}-${d.sendKey ?? ''}`;
  const upload: AttachmentApi = {
    addDraftAttachment: (x) => (api.addDraftAttachment ? api.addDraftAttachment(x) : Promise.reject(new Error('no upload'))),
  };
  const parts = { ...org, key: (a: { key: string }, revision: number) => `${key}-a${a.key}-r${revision}` };
  try {
    const created = await api.createDraft({
      ...org,
      idempotencyKey: key,
      body: { draft_id: d.draftId, account_id: d.accountId, content: content(d), ...original(d), ...attachmentsField(d, null) },
    });
    return (await uploadMissing(upload, d, null, created, parts)).revision;
  } catch (e) {
    if (!conflict(e)) throw e;
  }
  const existing = await api.getDraft({ ...org, draftId: d.draftId });
  if (existing.held) return existing.revision;
  const updated = await api.updateDraft({
    ...org,
    draftId: d.draftId,
    idempotencyKey: `${key}-r${existing.revision}`,
    body: { base_revision: existing.revision, content: content(d), ...original(d), ...attachmentsField(d, existing.revision) },
  });
  return (await uploadMissing(upload, d, existing.revision, updated, parts)).revision;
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
  for (const listed of queued) {
    const sendKey = listed.sendKey as string;
    const d = await store.claimSend(listed.draftId, sendKey);
    if (!d) continue;
    const pinned = typeof d.sendRevision === 'number' ? d.sendRevision : null;
    try {
      const revision = pinned ?? (await store.pinSendRevision(d.draftId, sendKey, await saveDraft(api, d, org)));
      if (revision === null) continue;
      const operation = await api.sendDraft({
        ...org,
        draftId: d.draftId,
        idempotencyKey: sendKey,
        body: { draft_revision: revision, ...(d.sendAt ? { send_at: d.sendAt } : { undo_window_seconds: 0 }) },
      });
      if (await store.finishSend(d.draftId, sendKey, sendAnswer(operation)) === 'sent') o.onSent?.(d);
      results.push({ draftId: d.draftId, outcome: 'sent', operation });
    } catch (e) {
      const result = outcome(d.draftId, e);
      // The pin stays (and refuses a local cancel) while the backend may hold the send: it is dropped only when the
      // backend definitely did not record it: a 409 for a replayed pinned request.
      const stale = pinned !== null && conflict(e);
      const end = result.outcome === 'failed' && !stale
        ? store.failSend(d.draftId, sendKey, result.code, pinned !== null)
        : store.releaseSend(d.draftId, sendKey, stale);
      await end.catch(() => undefined);
      results.push(stale ? { draftId: d.draftId, outcome: 'retry', code: 'conflict' } : result);
    }
  }
  return results;
}
