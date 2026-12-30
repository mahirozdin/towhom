// SPDX-License-Identifier: AGPL-3.0-only
// The user's own folders on the mail screen (P25.07): what the store says of them, what the sidebar can do with them, and their
// dialogs. The list is read again right after a change, the numbers with all the others of the sidebar (`CountReads`). Every
// change is shown at once and sent later (P25.05); what the server refuses then is told by `useFolderRefusals`.
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { newDraftId } from '../../composer/draftId';
import type { FolderScanProgress, HiddenMail } from '../../store/folderMembers';
import type { MailStoreCaller } from '../../store/mailbox';
import type { EnqueuedFolderOp, FolderOp, UserFolderView } from '../../store/userFolders';
import type { UserFolderSource } from '../../sync/userFolders';
import type { FolderCommands, TreeFolder } from './FolderList';
import { DeleteFolder, type FolderFields, FolderNameForm } from './FolderNameForm';
import type { FolderNotice } from './refusals';

export interface OwnFoldersOptions {
  /** Omitted = the server keeps no folders: there is no list, no command and no request. */
  source: UserFolderSource | undefined;
  store: MailStoreCaller;
  tell(notice: FolderNotice): void;
  /** The open folder. */
  currentId: string | null;
  /** Opens a folder that was just made; null: the open one was deleted here. */
  onOpen(folderId: string | null): void;
  /** Something changed that the numbers of the sidebar follow. */
  onChanged(): void;
}

export interface OwnFolders {
  /** In the user's order; null until they were read, or without a source. */
  list: readonly UserFolderView[] | null;
  /** The same with their numbers, for the sidebar. */
  items: readonly TreeFolder[] | null;
  /** How much of the mail the filter has seen; null = everything. */
  scanning(folder: UserFolderView): { done: number; total: number } | null;
  commands: FolderCommands;
  /** Reads list and numbers, without what the snoozes hide; what it answers shows them, together with other numbers. Never rejects. */
  read(hidden: HiddenMail): Promise<() => void>;
  dialog: ReactNode;
}

type Asking =
  | { kind: 'create' }
  | { kind: 'rename' | 'look'; folder: UserFolderView }
  | { kind: 'delete'; folder: UserFolderView; count: number | null; partial: boolean };

interface Numbers {
  unread: Readonly<Record<string, number>>;
  progress: ReadonlyMap<string, FolderScanProgress>;
}
const NO_NUMBERS: Numbers = { unread: {}, progress: new Map() };
const NEW_FOLDER: FolderFields = { name: '', icon: 'folder', color: 0 };
const nothing = () => undefined;

export function useOwnFolders(o: OwnFoldersOptions): OwnFolders {
  const { source, store } = o;
  const [stored, setList] = useState<readonly UserFolderView[] | null>(null);
  const [numbers, setNumbers] = useState(NO_NUMBERS);
  const [asking, setAsking] = useState<Asking | null>(null);
  const list = source ? stored : null;
  /** An older answer never takes the place of a newer list. */
  const turns = useRef({ asked: 0, shown: 0 });
  const readList = useCallback(async (from: UserFolderSource): Promise<() => void> => {
    const turn = ++turns.current.asked;
    const all = await from.list();
    return () => {
      if (turn < turns.current.shown) return;
      turns.current.shown = turn;
      setList(all);
    };
  }, []);
  const read = useCallback((hidden: HiddenMail): Promise<() => void> => (source
    ? Promise.all([readList(source), store.call('userFolderCounts', hidden), store.call('folderScanProgress')]).then(([show, unread, progress]) => () => {
      show();
      setNumbers({ unread, progress: new Map(progress.map((p) => [p.folderId, p])) });
    }, () => nothing)
    : Promise.resolve(nothing)), [source, store, readList]);

  const scanning = useCallback((folder: UserFolderView) => {
    const p = numbers.progress.get(folder.folderId);
    if (p) return p.complete ? null : { done: p.done, total: p.total };
    return folder.filtered ? { done: 0, total: 0 } : null; // not asked yet
  }, [numbers]);
  const items = useMemo(() => list?.map((folder) => ({ folder, unread: numbers.unread[folder.folderId] ?? 0, partial: scanning(folder) !== null })) ?? null, [list, numbers, scanning]);

  /** Shows a change at once; the numbers follow. */
  const change = async (op: FolderOp): Promise<EnqueuedFolderOp> => {
    if (!source) return { refused: 'unavailable' };
    const done = await source.change(op);
    (await readList(source).catch(() => nothing))();
    o.onChanged();
    return done;
  };
  const create = async ({ name, icon, color }: FolderFields) => {
    const folder = newDraftId(); // a UUIDv7, as every ID the client makes
    const { refused } = await change({ kind: 'create', folder, name, icon, color });
    if (refused !== undefined) return refused;
    setAsking(null);
    o.onOpen(folder);
    return null;
  };
  const set = async (folder: UserFolderView, fields: Extract<FolderOp, { kind: 'setting' }>['set']) => {
    const { refused } = await change({ kind: 'setting', folder: folder.folderId, set: fields });
    if (refused === undefined) setAsking(null);
    return refused ?? null;
  };
  const remove = async ({ folderId, name }: UserFolderView) => {
    const wasOpen = o.currentId === folderId;
    setAsking(null); // first: the row gives the focus on when it goes
    const done = await change({ kind: 'delete', folder: folderId });
    if (done.refused !== undefined) return; // another device was faster
    if (wasOpen) o.onOpen(null);
    const { undo } = done;
    if (undo) o.tell({ phase: 'deleted', name, undo: () => {
      void change(undo).then(({ refused }) => {
        if (refused !== undefined) o.tell({ phase: 'failed', wish: 'undelete', name, code: refused });
      }, nothing);
    } });
  };
  const askDelete = async (folder: UserFolderView) => {
    const count = await store.call('countUserFolder', folder.folderId).catch(() => null);
    setAsking({ kind: 'delete', folder, count, partial: scanning(folder) !== null });
  };

  const now = useRef({ set, askDelete });
  useEffect(() => {
    now.current = { set, askDelete };
  });
  const commands = useMemo<FolderCommands>(() => ({
    add: () => setAsking({ kind: 'create' }),
    rename: (folder) => setAsking({ kind: 'rename', folder }),
    look: (folder) => setAsking({ kind: 'look', folder }),
    move: (folder, position) => void now.current.set(folder, { position }).catch(nothing),
    remove: (folder) => void now.current.askDelete(folder),
  }), []);

  const close = () => setAsking(null);
  const dialog = asking === null || !source ? null
    : asking.kind === 'create' ? <FolderNameForm mode="create" initial={NEW_FOLDER} onSave={create} onClose={close} />
      : asking.kind === 'delete' ? (
        <DeleteFolder name={asking.folder.name} count={asking.count} partial={asking.partial} onDelete={() => void remove(asking.folder).catch(nothing)} onClose={close} />
      ) : (
        <FolderNameForm mode={asking.kind} initial={asking.folder} onClose={close}
          onSave={({ name, icon, color }) => set(asking.folder, asking.kind === 'rename' ? { name } : { icon, color })} />
      );
  return { list, items, scanning, commands, read, dialog };
}
