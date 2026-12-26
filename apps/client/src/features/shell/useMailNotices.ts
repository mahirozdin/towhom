// SPDX-License-Identifier: AGPL-3.0-only
// What the last mail action and the last deleted drafts can still be told and undone (P22.02). It lives above the
// workspace, so it stays while another screen shows; a workspace that stands alone keeps one of its own. One notice at a
// time, the latest: an action, a deleted draft and a scheduled message (P22.15) take each other's place. Undo is there from the moment the
// action begins (P22.12): before it is saved it is kept, and takes that action back once it is saved. Saves and undos that
// share a message run in the order they were asked for (P22.13).
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MailboxFolder } from '../../store/mailboxes';
import type { MailStoreCaller } from '../../store/mailbox';
import type { OpenDrafts } from '../../composer/openDrafts';
import type { DeletedDraft } from '../mail/DraftsView';
import type { ActionNotice } from '../mail/MailActions';
import { type ActionRequest, type BatchResult, type UndoResult, undoBatch } from '../mail/mailActions';

export interface MailNotices {
  action: ActionNotice | null;
  /** Provider folders when the action began: what could not be undone is named by its folder. */
  folders: readonly MailboxFolder[];
  /** Drafts that can still be brought back; each leaves when its own time is over. */
  deleted: readonly DeletedDraft[];
  undoFailed: boolean;
  /** When the message scheduled last will be sent (ms), while its notice stands (P22.15). */
  scheduled: number | null;
  /** P21.10: the last action can be taken back, also before it is saved and after its notice closed. */
  canUndo: boolean;
  begin(request: ActionRequest, total: number, folders: readonly MailboxFolder[]): void;
  /**
   * Saves an action with `run`. One taken back meanwhile is taken back before this answers, so before it is sent if it can
   * be. It waits for every earlier save or undo that shares a message, so the last action is the last word (P22.13).
   */
  save(request: ActionRequest, messageIds: readonly string[], run: () => Promise<BatchResult>): Promise<SavedAction>;
  settled(request: ActionRequest, saved: SavedAction): void;
  /** Takes an action back, once: the one a notice names, which may be older than the last one (P22-R0-1); else the last one. */
  undo(request?: ActionRequest): void;
  dismissAction(): void;
  draftDeleted(draft: DeletedDraft): void;
  undoDrafts(): void;
  dismissDrafts(): void;
  sendScheduled(at: number): void;
  dismissScheduled(): void;
  /** The lists that show the messages of an undone action: called with their IDs before the notice says what was done. */
  onUndone(refresh: (messageIds: readonly string[]) => Promise<void>): void;
}

/** What became of an action; `undone` when it was taken back before it was saved. */
export interface SavedAction {
  result: BatchResult;
  undone: UndoResult | null;
}

/** A save or an undo that has not ended. */
interface Turn {
  messageIds: ReadonlySet<string>;
  /** Ends with it, also when it failed. */
  over: Promise<void>;
}

interface Step {
  /** Its save, with the undo that is part of it. */
  turn: Turn;
  /** Null until it is saved. */
  result: BatchResult | null;
  /** Taken back before it was saved, and nothing later waits for it: its save takes it back. */
  dropped: boolean;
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
  const [canUndo, setCanUndo] = useState(false);
  const [deleted, setDeleted] = useState(NO_DRAFTS);
  const [undoFailed, setUndoFailed] = useState(false);
  const [scheduled, setScheduled] = useState<number | null>(null);
  /** What `Z` takes back. */
  const last = useRef<ActionRequest | null>(null);
  /** An action by its request, as long as a notice or `last` holds it. */
  const steps = useRef(new WeakMap<ActionRequest, Step>());
  const takenBack = useRef(new WeakSet<ActionRequest>());
  /** The saves and undos that have not ended, in the order they were asked for. */
  const turns = useRef(new Set<Turn>());
  const refresh = useRef<(messageIds: readonly string[]) => Promise<void>>(async () => undefined);
  const queued = useRef(onQueued);
  useEffect(() => {
    queued.current = onQueued;
  });
  const update = useCallback((next: (n: ActionNotice) => ActionNotice) => setAction((a) => a && { ...a, notice: next(a.notice) }), []);

  const begin = useCallback((request: ActionRequest, total: number, folders: readonly MailboxFolder[]) => {
    last.current = request; // at once: Undo never takes back the action before this one
    setCanUndo(true);
    startTransition(() => {
      setDeleted(NO_DRAFTS);
      setUndoFailed(false);
      setScheduled(null);
      setAction({ notice: { phase: 'saving', request, total }, folders });
    });
  }, []);
  const report = useCallback((result: BatchResult, undone: UndoResult) => {
    const show = () => update((n) => (n.phase === 'undoing' && n.request === result.request ? { phase: 'undone', result, undo: undone } : n));
    // the notice tells what the undo did, also when the list could not be read again
    void refresh.current(result.queued.flatMap((c) => c.messageIds)).then(show, show);
  }, [update]);
  /** The unfinished saves and undos that share a message with these, oldest first. */
  const sharing = useCallback((messageIds: Iterable<string>) => {
    const ids = [...messageIds];
    return [...turns.current].filter((turn) => ids.some((id) => turn.messageIds.has(id)));
  }, []);
  /** Runs `work` once every earlier save or undo that shares a message has ended; at once when there is none. */
  const inTurn = useCallback(<T,>(messageIds: ReadonlySet<string>, work: () => Promise<T>): { turn: Turn; done: Promise<T> } => {
    const before = sharing(messageIds).map((turn) => turn.over);
    const done = before.length > 0 ? Promise.all(before).then(work) : work();
    const end = () => void turns.current.delete(turn);
    const turn: Turn = { messageIds, over: done.then(end, end) };
    turns.current.add(turn);
    return { turn, done };
  }, [sharing]);
  const save = useCallback((request: ActionRequest, messageIds: readonly string[], run: () => Promise<BatchResult>): Promise<SavedAction> => {
    const { turn, done } = inTurn(new Set(messageIds), async (): Promise<SavedAction> => {
      const result = await run();
      step.result = result;
      const saved = result.queued.length > 0;
      if (!saved && last.current === request) {
        last.current = null;
        setCanUndo(false);
      }
      return { result, undone: step.dropped && saved ? await undoBatch(store, result) : null };
    });
    const step: Step = { turn, result: null, dropped: false };
    steps.current.set(request, step);
    return done;
  }, [store, inTurn]);
  const settled = useCallback((request: ActionRequest, { result, undone }: SavedAction) => {
    if (undone) {
      report(result, undone);
      return;
    }
    // an action taken back of which nothing was saved says so too
    const nothing = result.queued.length === 0;
    update((n) => ((n.phase === 'saving' || (n.phase === 'undoing' && nothing)) && n.request === request ? { phase: 'done', result } : n));
  }, [update, report]);
  const undo = useCallback((asked?: ActionRequest) => {
    const request = asked ?? last.current;
    const step = request && steps.current.get(request);
    if (!step || takenBack.current.has(request) || step.result?.queued.length === 0) return;
    takenBack.current.add(request);
    if (last.current === request) {
      last.current = null;
      setCanUndo(false);
    }
    setScheduled(null);
    setAction((a) => ({ folders: a?.folders ?? NO_FOLDERS, notice: { phase: 'undoing', request } }));
    if (!step.result && sharing(step.turn.messageIds).at(-1) === step.turn) {
      step.dropped = true;
      return;
    }
    void inTurn(step.turn.messageIds, async () => {
      const { result } = step;
      if (!result || result.queued.length === 0) return; // nothing was saved: `settled` says so
      const undone = await undoBatch(store, result);
      queued.current?.(queuedAccounts(result));
      report(result, undone);
    });
  }, [store, report, sharing, inTurn]);
  const dismissAction = useCallback(() => setAction(null), []);

  useEffect(() => {
    if (deleted.length === 0) return undefined;
    const h = setTimeout(() => setDeleted((all) => all.filter((d) => d.until > Date.now())), Math.max(Math.min(...deleted.map((d) => d.until)) - Date.now(), 0));
    return () => clearTimeout(h);
  }, [deleted]);
  const draftDeleted = useCallback((draft: DeletedDraft) => {
    last.current = null;
    setCanUndo(false);
    setUndoFailed(false);
    setAction(null);
    setScheduled(null);
    setDeleted((all) => [...all, draft]);
  }, []);
  /** Takes the place of the others; `Z` still takes back the last action. */
  const sendScheduled = useCallback((at: number) => {
    setAction(null);
    setDeleted(NO_DRAFTS);
    setUndoFailed(false);
    setScheduled(at);
  }, []);
  const dismissScheduled = useCallback(() => setScheduled(null), []);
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
    action: action?.notice ?? null, folders: action?.folders ?? NO_FOLDERS, deleted, undoFailed, scheduled, canUndo,
    begin, save, settled, undo, dismissAction, draftDeleted, undoDrafts, dismissDrafts, sendScheduled, dismissScheduled, onUndone,
  }), [action, deleted, undoFailed, scheduled, canUndo, begin, save, settled, undo, dismissAction, draftDeleted, undoDrafts, dismissDrafts, sendScheduled, dismissScheduled, onUndone]);
}
