// SPDX-License-Identifier: AGPL-3.0-only
// Saves drafts that no composer holds to the provider's Drafts (P21.05, docs/architecture/sync.md "Drafts"): one left
// before its autosave, or written offline and closed. The same save as the composer's (composer/autosave.ts), made from
// the revision kept with the local draft, so one that was changed elsewhere stops as a conflict and is never written
// over. A draft with an unfinished address stays on this device. Nothing here sends (I-08).
import { type AutosaveApi, autosaveProviderDraft, openSaves, providerState } from '../composer/autosave';
import type { OpenDrafts } from '../composer/openDrafts';
import { type DraftAttachment, type DraftProvider, type LocalDraft, providerSaveDue } from '../store/drafts';

/** The store calls behind it. */
export interface DraftSaveCaller {
  call(method: 'listDrafts', accountId?: string): Promise<LocalDraft[]>;
  call(method: 'getDraft', draftId: string): Promise<LocalDraft | null>;
  call(method: 'recordDraftProvider' | 'noteDraftSave', draftId: string, provider: DraftProvider, placed?: readonly DraftAttachment[]): Promise<void>;
}

/** First pause after a save that failed; it doubles up to an hour, or until the draft changes. */
const RETRY_MS = 60_000;
const MAX_RETRY_MS = 60 * 60_000;

export class DraftSaver {
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  private readonly failed = new Map<string, { edit: number; times: number; notBefore: number }>();

  constructor(private readonly o: {
    api: AutosaveApi;
    store: DraftSaveCaller;
    open: OpenDrafts;
    accountId: string;
    organizationId?: string;
    now(): Date;
  }) {}

  /** Starts saving every draft of the account that is due, beside the runs; a call meanwhile adds one more pass. */
  start(): void {
    this.again = true;
    this.running ??= (async () => {
      try {
        while (this.again && !this.stopped) {
          this.again = false;
          await this.pass();
        }
      } catch {
        // The store closed or a row could not be read: a later run tries again.
      } finally {
        this.running = null;
      }
    })();
  }

  /** Starts no further save. */
  stop(): void {
    this.stopped = true;
  }

  private async pass(): Promise<void> {
    const { store, open, accountId } = this.o;
    for (const d of await store.call('listDrafts', accountId)) {
      if (this.stopped) return;
      if (!this.due(d)) continue;
      await open.exclusive(d.draftId, async () => {
        // It may have been opened, edited or queued while the drafts before it were saved.
        const now = await store.call('getDraft', d.draftId);
        if (now && !this.stopped && this.due(now)) await this.save(now);
      });
    }
  }

  private due(d: LocalDraft): boolean {
    if (!providerSaveDue(d) || this.o.open.owned(d.draftId)) return false;
    const failed = this.failed.get(d.draftId);
    return !failed || failed.edit !== (d.edit ?? 0) || failed.notBefore <= this.o.now().getTime();
  }

  private async save(d: LocalDraft): Promise<void> {
    const edit = d.edit ?? 0;
    const r = await autosaveProviderDraft(this.o.api, d, d.provider?.revision ?? null, {
      ...(this.o.organizationId === undefined ? {} : { organizationId: this.o.organizationId }),
      online: true, // the run just reached the server
      ...openSaves(d.provider),
      note: (n) => this.o.store.call('noteDraftSave', d.draftId, providerState(n, edit, d.provider), n.attachments ?? []),
    });
    if (r.outcome === 'failed' || r.outcome === 'held') {
      const before = this.failed.get(d.draftId);
      const times = before?.edit === edit ? before.times + 1 : 1;
      this.failed.set(d.draftId, { edit, times, notBefore: r.tooLarge ? Infinity : this.o.now().getTime() + Math.min(RETRY_MS * 2 ** (times - 1), MAX_RETRY_MS) });
    } else this.failed.delete(d.draftId);
    await this.o.store.call('recordDraftProvider', d.draftId, providerState(r, edit, d.provider), r.attachments ?? []);
    this.o.open.changed();
  }
}
