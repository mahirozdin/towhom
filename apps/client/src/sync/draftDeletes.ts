// SPDX-License-Identifier: AGPL-3.0-only
// Drafts the user deleted (P21.05, docs/architecture/sync.md "Drafts"): once the 10 s of Undo are over the backend is
// asked, once, to move the provider's copy to Trash, and the local draft goes. Without an answer (offline, 429, 5xx) the
// deletion waits in the store for a later run. "Not found" means that no copy is left. Any other refusal makes it a
// draft again. One that was changed on another device goes only from here: the other version is not this one's copy.
import { ApiError, type ApiClient } from '../generated/api';
import type { OpenDrafts } from '../composer/openDrafts';
import type { LocalDraft } from '../store/drafts';

export interface DraftDeleteCaller {
  call(method: 'listDrafts', accountId?: string): Promise<LocalDraft[]>;
  call(method: 'claimDelete', draftId: string): Promise<LocalDraft | null>;
  call(method: 'settleDelete', draftId: string, outcome: 'done' | 'retry' | 'refused'): Promise<void>;
}

function outcomeOf(e: unknown): 'done' | 'retry' | 'refused' {
  if (!(e instanceof ApiError)) return 'retry';
  if (e.status === 404) return 'done';
  return e.retryable || e.status === 0 || e.status === 401 || e.status === 429 || e.status >= 500 ? 'retry' : 'refused';
}

/** Runs every deletion of the account that is due. */
export async function dispatchDraftDeletes(
  store: DraftDeleteCaller,
  api: Pick<ApiClient, 'deleteDraft'>,
  o: { accountId: string; organizationId?: string; open?: OpenDrafts },
): Promise<void> {
  const settle = async (listed: LocalDraft) => {
    const d = await store.call('claimDelete', listed.draftId);
    if (!d) return;
    const outcome = d.provider?.conflict ? 'done' as const : await api.deleteDraft({
      ...(o.organizationId === undefined ? {} : { organizationId: o.organizationId }),
      draftId: d.draftId,
      idempotencyKey: `delete-${d.draftId}`,
    }).then(() => 'done' as const, outcomeOf);
    await store.call('settleDelete', d.draftId, outcome);
    o.open?.changed();
  };
  for (const d of await store.call('listDrafts', o.accountId)) {
    if (d.status !== 'deleted') continue;
    // after a save of it that is still on its way: its copy goes too
    await (o.open ? o.open.exclusive(d.draftId, () => settle(d)) : settle(d));
  }
}
