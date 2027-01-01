// SPDX-License-Identifier: AGPL-3.0-only
// What the last mail action and the last deleted drafts can still be told and undone (P22.02). It lives above the
// workspace, so it stays while another screen shows; a workspace that stands alone keeps one of its own. One notice at a
// time, the latest: an action, a deleted draft and a scheduled message (P22.15) take each other's place. Undo is there from the moment the
// action begins (P22.12): before it is saved it is kept, and takes that action back once it is saved. Saves and undos that
// share a message run in the order they were asked for (P22.13). A snooze and a follow-up are such actions too (P22.17): the
// server keeps them, so they are told once it took them, and Undo ends them there (Reminders.tsx). What it did not take is told here
// too (P22.34): a phone shows no list beside the open message. So is a message that waited for its last check when its composer
// closed (P22.44): it is a draft again, and stays told until the user has seen it. A deleted folder of the user (P25.07) can be
// brought back like a deleted draft; a change of a folder that the server refused later is told here too. A move to a folder (P26.06) is
// taken back like any other action, but it is told by its own panel (features/folders/MoveQuestion.tsx).
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MailboxFolder } from '../../store/mailboxes';
import type { MailStoreCaller } from '../../store/mailbox';
import type { OpenDrafts } from '../../composer/openDrafts';
import type { FolderNotice } from '../folders/refusals';
import type { DeletedDraft } from '../mail/DraftsView';
import type { ActionNotice } from '../mail/MailActions';
import type { ReminderKind } from '../../sync/reminders';
import { type ActionRequest, type BatchResult, type UndoResult, undoBatch } from '../mail/mailActions';

/** A snooze or a follow-up the user asked for (P22.17). */
export interface ReminderRequest {
  kind: ReminderKind;
  at: Date;
  /** Ends it, for how many messages, and brings back what was there before; it waits until the server took it. Never rejects. */
  takeBack(): Promise<{ undone: number; notUndone: number }>;
}

/** What did not happen to a snooze, a follow-up or a scheduled message (P22.34). */
export interface ReminderFailure {
  what: ReminderKind | 'unsnooze' | 'stop' | 'cancelSend';
  /** For so many of `total` messages. */
  count: number;
  total: number;
  /** Nothing answered. */
  offline: boolean;
}

export type ReminderNotice =
  | { phase: 'done'; request: ReminderRequest; missed: ReminderFailure | null }
  | { phase: 'undoing'; request: ReminderRequest }
  | { phase: 'failed'; failure: ReminderFailure }
  | { phase: 'undone'; request: ReminderRequest; undone: number; notUndone: number };

/** A move to one of the user's folders or to Primary (P26.06). It has a panel of its own, so no notice tells it. */
export interface FolderMove {
  /** The folder's ID, or Primary. */
  readonly target: string;
  readonly messageIds: readonly string[];
  /** Takes the move back, whether it was sent or not: how many messages are back, and how many were moved again since; `filter`: say that a filter is back too. Null: nothing was done. */
  takeBack(): Promise<{ back: number; stayed: number; filter?: boolean } | null>;
  /** Its panel stands and says itself that a pin came too late (P26.07). */
  tellsPin?(): boolean;
}

/** What Undo can take back. */
export type Undoable = ActionRequest | ReminderRequest | FolderMove;
const isReminder = (r: Undoable): r is ReminderRequest => 'at' in r;
const isFolderMove = (r: Undoable): r is FolderMove => 'target' in r;

export interface MailNotices {
  action: ActionNotice | null;
  /** Provider folders when the action began: what could not be undone is named by its folder. */
  folders: readonly MailboxFolder[];
  /** Drafts that can still be brought back; each leaves when its own time is over. */
  deleted: readonly DeletedDraft[];
  undoFailed: boolean;
  /** When the message scheduled last will be sent (ms), while its notice stands (P22.15). */
  scheduled: number | null;
  /** The draft whose Send did not go through because its composer closed, while its notice stands (P22.44). */
  notSent: string | null;
  /** The snooze or follow-up made last, while its notice stands (P22.17). */
  reminded: ReminderNotice | null;
  /** What became of one of the user's folders, while its notice stands (P25.07). */
  folder: FolderNotice | null;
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
  undo(request?: Undoable): void;
  /**
   * A snooze or a follow-up was asked for: from now on it is the last action. `made`: for how many messages the server took
   * it, and what it did not take. Never rejects.
   */
  remind(request: ReminderRequest, made: Promise<{ count: number; failure: ReminderFailure | null }>): void;
  /** A message was moved to a folder of the user: from now on it is the last action. */
  moveBegan(move: FolderMove): void;
  /** Something in the lists of reminders did not go through (P22.34); null: the next try begins. */
  reminderFailed(failure: ReminderFailure | null): void;
  /** Something without an Undo came last (a snooze ended in its list): `undo` has nothing older to take back. `request`: that one came to nothing. */
  forget(request?: Undoable): void;
  dismissAction(): void;
  draftDeleted(draft: DeletedDraft): void;
  undoDrafts(): void;
  dismissDrafts(): void;
  sendScheduled(at: number): void;
  dismissScheduled(): void;
  draftNotSent(draftId: string): void;
  /** `draftId`: only when the notice is about that one. */
  dismissNotSent(draftId?: string): void;
  dismissReminded(): void;
  folderTold(notice: FolderNotice): void;
  /** The folder is pinned again: "no longer pinned" is over (P26.04). */
  folderPinned(folderId: string): void;
  /** The server gave the folder that came back this name. */
  folderNamed(folderId: string, name: string): void;
  /** Brings the folder back that was deleted last. */
  undoFolder(): void;
  dismissFolder(): void;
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
  const [notSent, setNotSent] = useState<string | null>(null);
  const [reminded, setReminded] = useState<ReminderNotice | null>(null);
  const [folder, setFolder] = useState<FolderNotice | null>(null);
  /** What `Z` takes back. */
  const last = useRef<Undoable | null>(null);
  /** An action by its request, as long as a notice or `last` holds it. */
  const steps = useRef(new WeakMap<ActionRequest, Step>());
  const takenBack = useRef(new WeakSet<Undoable>());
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
      setNotSent(null);
      setFolder(null);
      setReminded(null);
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
  const endReminder = useCallback((request: ReminderRequest) => {
    if (takenBack.current.has(request)) return;
    takenBack.current.add(request);
    if (last.current === request) {
      last.current = null;
      setCanUndo(false);
    }
    setAction(null);
    setDeleted(NO_DRAFTS);
    setUndoFailed(false);
    setScheduled(null);
    setNotSent(null);
    setFolder(null);
    setReminded({ phase: 'undoing', request });
    void request.takeBack().then((r) => setReminded((n) => (n === null || n.phase === 'failed' || n.request !== request ? n
      : r.undone + r.notUndone === 0 ? null : { phase: 'undone', request, ...r }))); // the server took nothing: `remind` says so
  }, []);
  /** No notice stands; those of the drafts that were deleted go too. */
  const clear = useCallback(() => {
    setAction(null);
    setDeleted(NO_DRAFTS);
    setUndoFailed(false);
    setScheduled(null);
    setNotSent(null);
    setFolder(null);
    setReminded(null);
  }, []);
  const moveBegan = useCallback((move: FolderMove) => {
    last.current = move; // at once, as `begin`
    setCanUndo(true);
    startTransition(clear);
  }, [clear]);
  const endMove = useCallback((move: FolderMove) => {
    if (takenBack.current.has(move)) return;
    takenBack.current.add(move);
    if (last.current === move) {
      last.current = null;
      setCanUndo(false);
    }
    clear();
    const then = last.current;
    void move.takeBack().catch(() => null).then(async (r) => {
      await refresh.current(move.messageIds).catch(() => undefined);
      // what the user did meanwhile has the place of the notice
      if (r !== null && last.current === then) setFolder({ phase: 'undone', filter: false, ...r });
    });
  }, [clear]);
  const undo = useCallback((asked?: Undoable) => {
    const request = asked ?? last.current;
    if (request && isReminder(request)) {
      endReminder(request);
      return;
    }
    if (request && isFolderMove(request)) {
      endMove(request);
      return;
    }
    const step = request && steps.current.get(request);
    if (!step || takenBack.current.has(request) || step.result?.queued.length === 0) return;
    takenBack.current.add(request);
    if (last.current === request) {
      last.current = null;
      setCanUndo(false);
    }
    setScheduled(null);
    setNotSent(null);
    setFolder(null);
    setReminded(null);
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
  }, [store, report, sharing, inTurn, endReminder, endMove]);
  const remind = useCallback((request: ReminderRequest, made: Promise<{ count: number; failure: ReminderFailure | null }>) => {
    last.current = request; // at once, as `begin`; it is told once the server took it, because the row waits for that too
    setCanUndo(true);
    setReminded((n) => (n?.phase === 'failed' ? null : n));
    void made.then(({ count, failure }) => {
      const newest = last.current === request;
      if (count === 0 && failure) {
        // a later action has its own notice; this one is told after it
        setReminded((n) => (n === null || newest || (n.phase === 'undoing' && n.request === request) ? { phase: 'failed', failure } : n));
      }
      if (!newest) return;
      if (count === 0) {
        last.current = null;
        setCanUndo(false);
        setAction(null);
        setDeleted(NO_DRAFTS);
        setUndoFailed(false);
        setScheduled(null);
        setNotSent(null);
        setFolder(null);
        return;
      }
      setAction(null);
      setDeleted(NO_DRAFTS);
      setUndoFailed(false);
      setScheduled(null);
      setNotSent(null);
      setFolder(null);
      setReminded({ phase: 'done', request, missed: failure });
    });
  }, []);
  const reminderFailed = useCallback((failure: ReminderFailure | null) => {
    if (failure === null) {
      setReminded((n) => (n?.phase === 'failed' ? null : n));
      return;
    }
    setAction(null);
    setDeleted(NO_DRAFTS);
    setUndoFailed(false);
    setScheduled(null);
    setNotSent(null);
    setFolder(null);
    setReminded({ phase: 'failed', failure });
  }, []);
  const forget = useCallback((request?: Undoable) => {
    if (request && last.current !== request) return;
    last.current = null;
    setCanUndo(false);
    setReminded(null);
  }, []);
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
    setNotSent(null);
    setFolder(null);
    setReminded(null);
    setDeleted((all) => [...all, draft]);
  }, []);
  /** Takes the place of the others; `Z` still takes back the last action. */
  const sendScheduled = useCallback((at: number) => {
    setAction(null);
    setDeleted(NO_DRAFTS);
    setUndoFailed(false);
    setReminded(null);
    setNotSent(null);
    setFolder(null);
    setScheduled(at);
  }, []);
  const dismissScheduled = useCallback(() => setScheduled(null), []);
  /** Takes the place of the others; `Z` still takes back the last action. */
  const draftNotSent = useCallback((draftId: string) => {
    setAction(null);
    setDeleted(NO_DRAFTS);
    setUndoFailed(false);
    setReminded(null);
    setScheduled(null);
    setNotSent(draftId);
    setFolder(null);
  }, []);
  const dismissNotSent = useCallback((draftId?: string) => setNotSent((n) => (draftId === undefined || n === draftId ? null : n)), []);
  const dismissReminded = useCallback(() => setReminded(null), []);
  const folderTold = useCallback((notice: FolderNotice) => {
    if (notice.phase === 'pinLate' && last.current !== null && isFolderMove(last.current) && last.current.tellsPin?.()) return;
    if (notice.phase === 'deleted') { // the last thing done, as a deleted draft: `Z` takes nothing older back
      last.current = null;
      setCanUndo(false);
    }
    setAction(null);
    setDeleted(NO_DRAFTS);
    setUndoFailed(false);
    setReminded(null);
    setScheduled(null);
    setNotSent(null);
    setFolder(notice);
  }, []);
  const undoFolder = useCallback(() => {
    setFolder(null);
    if (folder?.phase === 'deleted') folder.undo();
  }, [folder]);
  const folderPinned = useCallback((folderId: string) => setFolder((n) => ((n?.phase === 'unpinned' || (n?.phase === 'back' && !n.pinned)) && n.folderId === folderId ? null : n)), []);
  const folderNamed = useCallback((folderId: string, name: string) => setFolder((n) => (n?.phase === 'back' && n.folderId === folderId && n.name !== name ? { ...n, name } : n)), []);
  const dismissFolder = useCallback(() => setFolder(null), []);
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
    action: action?.notice ?? null, folders: action?.folders ?? NO_FOLDERS, deleted, undoFailed, scheduled, notSent, reminded, folder, canUndo,
    begin, save, settled, undo, remind, moveBegan, reminderFailed, forget, dismissAction, draftDeleted, undoDrafts, dismissDrafts, sendScheduled, dismissScheduled, draftNotSent, dismissNotSent, dismissReminded, folderTold, folderPinned, folderNamed, undoFolder, dismissFolder, onUndone,
  }), [action, deleted, undoFailed, scheduled, notSent, reminded, folder, canUndo, begin, save, settled, undo, remind, moveBegan, reminderFailed, forget, dismissAction, draftDeleted, undoDrafts, dismissDrafts, sendScheduled, dismissScheduled, draftNotSent, dismissNotSent, dismissReminded, folderTold, folderPinned, folderNamed, undoFolder, dismissFolder, onUndone]);
}
