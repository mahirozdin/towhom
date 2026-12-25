// SPDX-License-Identifier: AGPL-3.0-only
// What became of the sends the backend took (P21.06, docs/architecture/sync.md "Send state chain", I-03): every run reads
// the operation of each local draft that is `sending` and the store takes the outcome over (store/drafts.ts
// `sendOutcome`). A send scheduled for later is asked for only from its time on. An uncertain send is asked for too, as
// its copy may still turn up in Sent; nothing here sends anything again.
import { ApiError, type ApiClient } from '../generated/api';
import { type LocalDraft, scheduledLater, type SendAnswer, type SendOutcome } from '../store/drafts';
import { sendAnswer } from './drafts';

export interface SendOutcomeCaller {
  call(method: 'listDrafts', accountId?: string): Promise<LocalDraft[]>;
  call(method: 'settleSend', draftId: string, answer: SendAnswer): Promise<SendOutcome | null>;
}

export interface SendOutcomeOptions {
  accountId: string;
  organizationId?: string;
  /** Drafts whose send the backend answered just now: not asked again at once. */
  except?: ReadonlySet<string>;
  /** The provider accepted this send; its local copy is gone. */
  onSent?(draft: LocalDraft): void;
}

/** Asks for every open send of the account; resolves to how many changed. */
export async function followSends(store: SendOutcomeCaller, api: Pick<ApiClient, 'getOperation'>, o: SendOutcomeOptions): Promise<number> {
  const org = o.organizationId === undefined ? {} : { organizationId: o.organizationId };
  let changed = 0;
  for (const d of await store.call('listDrafts', o.accountId)) {
    if ((d.status !== 'sending' && d.status !== 'unknown') || !d.operationId || o.except?.has(d.draftId) || scheduledLater(d, Date.now())) continue;
    const { operationId } = d;
    let answer: SendAnswer;
    try {
      answer = sendAnswer(await api.getOperation({ operationId, ...org }));
    } catch (e) {
      // No record any more: nobody can say whether it went out. Anything else is asked again by the next run.
      if (!(e instanceof ApiError) || e.status !== 404) continue;
      answer = { operationId, state: 'unknown_outcome', resultCode: 'not_found' };
    }
    const outcome = await store.call('settleSend', d.draftId, answer);
    if (outcome === null || outcome === d.status) continue;
    changed++;
    if (outcome === 'sent') o.onSent?.(d);
  }
  return changed;
}
