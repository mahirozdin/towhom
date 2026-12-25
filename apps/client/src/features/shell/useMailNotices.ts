// SPDX-License-Identifier: AGPL-3.0-only
// What the last mail action and the last deleted drafts can still be told and undone (P22.02). It lives above the
// workspace, so it stays while another screen shows; a workspace that stands alone keeps one of its own. One notice at a
// time, the latest: an action takes the place of a deleted draft and the other way round.
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MailboxFolder } from '../../store/mailboxes';
import type { MailStoreCaller } from '../../store/mailbox';
import type { OpenDrafts } from '../../composer/openDrafts';
import type { DeletedDraft } from '../mail/DraftsView';
import type { ActionNotice } from '../mail/MailActions';
import { type ActionRequest, type BatchResult, undoBatch } from '../mail/mailActions';

export interface MailNotices {
  action: ActionNotice | null;
  /** Provider folders when the action began: what could not be undone is named by its folder. */
  folders: readonly MailboxFolder[];
  /** Drafts that can still be brought back; each leaves when its own time is over. */
  deleted: readonly DeletedDraft[];
  undoFailed: boolean;
  /** P21.10: what Undo takes back now, also after the notice closed. */
  undoable: BatchResult | null;
  begin(request: ActionRequest, total: number, folders: readonly MailboxFolder[]): void;
  settled(request: ActionRequest, result: BatchResult): void;
  undo(result: BatchResult): void;
  dismissAction(): void;
  draftDeleted(draft: DeletedDraft): void;
  undoDrafts(): void;
  dismissDrafts(): void;
  /** The lists that show the messages of an undone action: called with their IDs before the notice says what was done. */
  onUndone(refresh: (messageIds: readonly string[]) => Promise<void>): void;
}

export interface MailNoticesOptions {
  store: MailStoreCaller;
  openDrafts: OpenDrafts;
  /** Actions were queued for these mailboxes. */
  onQueued?: ((accountIds: readonly string[]) => void) | undefined;
}

/** The mailboxes a batch queued something for. */
export const queuedAccounts = (r: BatchResult): string[] => [...new Set(r.queued.map((c) => c.accountId))];
const NO_DRAFTS: readonly DeletedDraft[] = [];
const NO_FOLDERS: readonly MailboxFolder[] = [];

export function useMailNotices({ store, openDrafts, onQueued }: MailNoticesOptions): MailNotices {
  const [action, setAction] = useState<{ notice: ActionNotice; folders: readonly MailboxFolder[] } | null>(null);
  const [undoable, setUndoable] = useState<BatchResult | null>(null);
  const [deleted, setDeleted] = useState(NO_DRAFTS);
  const [undoFailed, setUndoFailed] = useState(false);
  const last = useRef<ActionRequest | null>(null);
  const refresh = useRef<(messageIds: readonly string[]) => Promise<void>>(async () => undefined);
  const queued = useRef(onQueued);
  useEffect(() => {
    queued.current = onQueued;
  });
  const update = useCallback((next: (n: ActionNotice) => ActionNotice) => setAction((a) => a && { ...a, notice: next(a.notice) }), []);

  const begin = useCallback((request: ActionRequest, total: number, folders: readonly MailboxFolder[]) => {
    last.current = request;
    setUndoable(null); // at once: Undo never takes back the action before this one
    startTransition(() => {
      setDeleted(NO_DRAFTS);
      setUndoFailed(false);
      setAction({ notice: { phase: 'saving', request, total }, folders });
    });
  }, []);
  const settled = useCallback((request: ActionRequest, result: BatchResult) => {
    if (last.current === request && result.queued.length > 0) setUndoable(result);
    update((n) => (n.phase === 'saving' && n.request === request ? { phase: 'done', result } : n));
  }, [update]);
  const undo = useCallback((result: BatchResult) => {
    setUndoable(null);
    setAction((a) => ({ folders: a?.folders ?? NO_FOLDERS, notice: { phase: 'undoing', result } }));
    void undoBatch(store, result).then((undone) => {
      queued.current?.(queuedAccounts(result));
      const show = () => update((n) => (n.phase === 'undoing' && n.result === result ? { phase: 'undone', result, undo: undone } : n));
      // the notice tells what the undo did, also when the list could not be read again
      return refresh.current(result.queued.flatMap((c) => c.messageIds)).then(show, show);
    });
  }, [store, update]);
  const dismissAction = useCallback(() => setAction(null), []);

  useEffect(() => {
    if (deleted.length === 0) return undefined;
    const h = setTimeout(() => setDeleted((all) => all.filter((d) => d.until > Date.now())), Math.max(Math.min(...deleted.map((d) => d.until)) - Date.now(), 0));
    return () => clearTimeout(h);
  }, [deleted]);
  const draftDeleted = useCallback((draft: DeletedDraft) => {
    last.current = null;
    setUndoable(null);
    setUndoFailed(false);
    setAction(null);
    setDeleted((all) => [...all, draft]);
  }, []);
  const undoDrafts = useCallback(() => {
    setDeleted(NO_DRAFTS);
    void Promise.all(deleted.map((d) => store.call('restoreDraft', d.draftId).catch(() => false))).then((back) => {
      if (back.includes(false)) setUndoFailed(true);
      openDrafts.changed();
    });
  }, [store, openDrafts, deleted]);
  const dismissDrafts = useCallback(() => {
    setDeleted(NO_DRAFTS);
    setUndoFailed(false);
  }, []);
  const onUndone = useCallback((fn: (messageIds: readonly string[]) => Promise<void>) => {
    refresh.current = fn;
  }, []);

  return useMemo(() => ({
    action: action?.notice ?? null, folders: action?.folders ?? NO_FOLDERS, deleted, undoFailed, undoable,
    begin, settled, undo, dismissAction, draftDeleted, undoDrafts, dismissDrafts, onUndone,
  }), [action, deleted, undoFailed, undoable, begin, settled, undo, dismissAction, draftDeleted, undoDrafts, dismissDrafts, onUndone]);
}
