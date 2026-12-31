// SPDX-License-Identifier: AGPL-3.0-only
// Pinning (P26.04, docs/development/folders/p26-primary-strip-drag.md): the pin of a row, the box in the editor and the order in the
// strip. A pin is a plain setting: it shows at once, the last wish counts, and there is no undo. Where all places are taken, here or on the
// server, the user is asked which folder gives its own; what else the server refuses is told by `useFolderRefusals`.
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { FOLDER_LIMITS } from '../../store/folderFilter';
import type { HiddenMail } from '../../store/folderMembers';
import type { MailStoreCaller } from '../../store/mailbox';
import type { EnqueuedFolderOp, FolderOp, UserFolderView } from '../../store/userFolders';
import type { UserFolderSource } from '../../sync/userFolders';
import { PinSwap } from './PinSwap';
import { type FolderNotice, pinAsksAgain } from './refusals';

type Named = Pick<UserFolderView, 'folderId' | 'name'>;
/** `replaces`: the pinned folder that gives its place. */
export interface PinWish { readonly on: boolean; readonly replaces?: string }

/** The pinned folders in the order of their pins. */
export const pinnedOf = (list: readonly UserFolderView[]): UserFolderView[] =>
  list.filter((f) => f.pinPosition !== null).sort((a, b) => (a.pinPosition ?? 0) - (b.pinPosition ?? 0));

/** How long the list of the server may take to say what this device did not know, and how often it is looked at. */
const LATE_MS = 5000;
const LOOK_MS = 100;

export interface PinsOptions {
  source: UserFolderSource | undefined;
  store: MailStoreCaller;
  /** Null until they were read. */
  list: readonly UserFolderView[] | null;
  /** Some mail was not tested yet: a count is "at least". */
  partial(folderId: string): boolean;
  /** Shows a change at once (`useOwnFolders`). */
  change(op: FolderOp): Promise<EnqueuedFolderOp>;
  /** Reads the list again and shows it. */
  reread(): Promise<void>;
  /** What the snoozes hide now. */
  hidden(): HiddenMail | undefined;
  tell(notice: FolderNotice): void;
  /** The folder is pinned again: what was told of it is not true any more. */
  onPinned(folderId: string): void;
}

export interface Pins {
  /** A press of the pin. */
  toggle(folder: UserFolderView): void;
  set(folder: Named, wish: PinWish): void;
  /** To this place in the strip; 1 is the first. */
  move(folder: UserFolderView, place: number): void;
  question: ReactNode;
}

const pinOf = (folderId: string) => `[data-pin="${folderId}"]`;

export function usePins(o: PinsOptions): Pins {
  const { source, list } = o;
  const latest = useRef(o);
  useEffect(() => {
    latest.current = o;
  });
  /** The folder that wants a place while all are taken. */
  const [asking, setAsking] = useState<string | null>(null);
  const wanting = asking === null ? null : list?.find((f) => f.folderId === asking) ?? null;
  // it was pinned or deleted meanwhile: a question that is over never comes back
  if (asking !== null && list !== null && wanting?.pinPosition !== null) setAsking(null);

  /** What the last press on a folder wants while the screen does not show it yet: quick presses are answered in turn. */
  const wishes = useRef(new Map<string, { on: boolean }>());
  const turn = useRef<Promise<unknown>>(Promise.resolve());

  const told = useCallback(async ({ folderId, name }: Named) => {
    const { store, hidden, partial, tell } = latest.current;
    const count = await store.call('countFolderInPrimary', folderId, hidden()).catch(() => 0);
    if (wishes.current.get(folderId)?.on !== true) tell({ phase: 'unpinned', folderId, name, count, partial: partial(folderId) });
  }, []);
  const apply = useCallback(async (folder: Named, { on, replaces }: PinWish): Promise<void> => {
    const { source, change, tell, onPinned, list: before } = latest.current;
    const { folderId, name } = folder;
    const wish = async (by?: string) => (await change({ kind: 'setting', folder: folderId, set: { pinned: on, ...(by === undefined ? {} : { replaces: by }) } })).refused;
    let refused = await wish(replaces);
    // the other one is gone: its place is free
    if (refused === 'folder_not_found' && replaces !== undefined && (await source?.list())?.some((f) => f.folderId === folderId)) refused = await wish();
    if (refused === 'too_many_pins') return setAsking(folderId);
    if (refused === 'folder_not_found') return tell({ phase: 'gone', name });
    if (refused !== undefined) return tell({ phase: 'failed', wish: 'change', name, code: refused });
    if (on) onPinned(folderId);
    const gave = on ? before?.find((f) => f.folderId === replaces && f.pinPosition !== null) : folder;
    if (gave) await told(gave);
  }, [told]);
  const set = useCallback((folder: Named, wish: PinWish) => {
    const mine = { on: wish.on };
    wishes.current.set(folder.folderId, mine);
    turn.current = turn.current.then(() => apply(folder, wish)).catch(() => undefined).then(() => {
      if (wishes.current.get(folder.folderId) === mine) wishes.current.delete(folder.folderId);
    });
  }, [apply]);

  // What only the server knew: another device took the last place, or deleted the folder that was to give its own.
  useEffect(() => {
    if (!source) return undefined;
    let live = true;
    const late = async (folder: Named, replaces?: string) => {
      await turn.current; // the presses that are not answered yet
      for (let waited = 0; live && waited < LATE_MS; waited += LOOK_MS) {
        const all = await source.list();
        const now = all.find((f) => f.folderId === folder.folderId);
        if (!live || wishes.current.has(folder.folderId) || (now && now.pinPosition !== null)) return;
        if (!now) return latest.current.tell({ phase: 'gone', name: folder.name });
        if (replaces !== undefined && !all.some((f) => f.folderId === replaces)) return set(folder, { on: true });
        if (pinnedOf(all).length >= FOLDER_LIMITS.max_pinned) {
          await latest.current.reread(); // the question has the eight of now, not those the screen still shows
          if (live) setAsking(folder.folderId);
          return;
        }
        await new Promise((res) => { setTimeout(res, LOOK_MS); });
      }
      if (live) latest.current.tell({ phase: 'failed', wish: 'change', name: folder.name, code: 'too_many_pins' });
    };
    const stop = source.onResult((r) => {
      const { op } = r;
      if (r.type === 'done') {
        if (op.kind === 'create' && r.notPinned.length > 0) void late({ folderId: op.folder, name: op.name }).catch(() => undefined);
      } else if (op.kind === 'setting' && pinAsksAgain(op, r.code)) {
        const name = latest.current.list?.find((f) => f.folderId === op.folder)?.name;
        if (name !== undefined) void late({ folderId: op.folder, name }, op.set.replaces).catch(() => undefined);
      }
    });
    return () => {
      live = false;
      stop();
    };
  }, [source, set]);

  const toggle = (folder: UserFolderView) => {
    // not every browser gives a pressed button the focus: the question gives it back to what has it
    document.querySelector<HTMLElement>(pinOf(folder.folderId))?.focus();
    set(folder, { on: !(wishes.current.get(folder.folderId)?.on ?? folder.pinPosition !== null) });
  };
  const move = ({ folderId, name }: UserFolderView, place: number) => {
    void o.change({ kind: 'setting', folder: folderId, set: { pin_position: place } }).then(({ refused }) => {
      if (refused !== undefined) o.tell({ phase: 'failed', wish: 'change', name, code: refused });
    }, () => undefined);
  };
  return {
    toggle, set, move,
    question: wanting === null || list === null || wanting.pinPosition !== null ? null : (
      <PinSwap name={wanting.name} pins={pinnedOf(list)} beside={pinOf(wanting.folderId)} onClose={() => setAsking(null)} onChoose={(replaces) => {
        setAsking(null);
        set(wanting, { on: true, replaces });
      }} />
    ),
  };
}
