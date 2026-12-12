// SPDX-License-Identifier: AGPL-3.0-only
// Dispatch of queued sends (P8.16; docs/architecture/sync.md#p816-draft-and-send-endpoints, I-03, I-08). A draft the
// user queued with Send (store/drafts.ts, `pending_send`, one send key) goes to the backend only, through the
// generated client:
//   1. createDraft with the local draft ID: the backend composes the plain-text message and saves it to the
//      provider's Drafts. 409 = the backend already holds this draft (an earlier dispatch got that far): getDraft
//      gives its revision; unless a send already holds it, updateDraft from that revision makes the provider copy
//      equal to the local one (a queued draft is read-only locally, so the local copy is the truth).
//   2. sendDraft with the draft's send key as Idempotency-Key and that revision. A retry after a lost response
//      replays the first operation (same key, same revision: a held draft cannot move), so one Send is one send.
//   3. Accepted → the local draft is removed (the provider copy and the send operation take over; undo is a cancel
//      of that operation). Network failures, 429 and retryable errors keep the draft queued for the next run with
//      the same key; any other refusal keeps it queued too and is reported with its code for the UI.
// Nothing here sends without the user's Send: only `pending_send` drafts with a send key are dispatched.
import { ApiError, type ApiClient, type DraftContent, type Operation } from '../generated/api';
import type { LocalDraft } from '../store/drafts';

export type DraftApi = Pick<ApiClient, 'createDraft' | 'getDraft' | 'updateDraft' | 'sendDraft'>;

export interface DraftQueue {
  listDrafts(accountId?: string): Promise<LocalDraft[]>;
  deleteDraft(draftId: string): Promise<void>;
}

export interface DispatchOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
  /** Only this account's queued drafts. */
  accountId?: string;
}

export type DispatchResult =
  | { draftId: string; outcome: 'sent'; operation: Operation }
  | { draftId: string; outcome: 'retry'; code?: string }
  | { draftId: string; outcome: 'failed'; code: string };

function content(d: LocalDraft): DraftContent {
  return { to: d.to, cc: d.cc, subject: d.subject, body_text: d.body };
}

function conflict(e: unknown): boolean {
  return e instanceof ApiError && e.status === 409 && e.code === 'conflict';
}

/** Saves the draft at the backend (create, or bring an existing unheld copy up to date); its revision. */
async function saveDraft(api: DraftApi, d: LocalDraft, org: { organizationId?: string }): Promise<number> {
  const key = `draft-${d.draftId}-${d.sendKey ?? ''}`;
  try {
    const created = await api.createDraft({
      ...org,
      idempotencyKey: key,
      body: { draft_id: d.draftId, account_id: d.accountId, content: content(d) },
    });
    return created.revision;
  } catch (e) {
    if (!conflict(e)) throw e;
  }
  const existing = await api.getDraft({ ...org, draftId: d.draftId });
  if (existing.held) return existing.revision;
  const updated = await api.updateDraft({
    ...org,
    draftId: d.draftId,
    idempotencyKey: `${key}-r${existing.revision}`,
    body: { base_revision: existing.revision, content: content(d) },
  });
  return updated.revision;
}

function outcome(draftId: string, e: unknown): DispatchResult {
  if (!(e instanceof ApiError)) return { draftId, outcome: 'retry' };
  if (e.retryable || e.status === 429 || e.status >= 500) return { draftId, outcome: 'retry', code: e.code };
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
  for (const d of queued) {
    try {
      const revision = await saveDraft(api, d, org);
      const operation = await api.sendDraft({
        ...org,
        draftId: d.draftId,
        idempotencyKey: d.sendKey as string,
        body: { draft_revision: revision },
      });
      await store.deleteDraft(d.draftId);
      results.push({ draftId: d.draftId, outcome: 'sent', operation });
    } catch (e) {
      results.push(outcome(d.draftId, e));
    }
  }
  return results;
}
