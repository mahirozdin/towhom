// SPDX-License-Identifier: AGPL-3.0-only
// The user's own folders on the mail screen (P25.07): what the store says of them, what the sidebar can do with them, and their
// dialogs. The list is read again right after a change, the numbers with all the others of the sidebar (`CountReads`). Every
// change is shown at once and sent later (P25.05); what the server refuses then is told by `useFolderRefusals`.
import { type ReactNode, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { FolderScanProgress, HiddenMail } from '../../store/folderMembers';
import type { MailStoreCaller } from '../../store/mailbox';
import type { EnqueuedFolderOp, FolderOp, QueuedFolderOp, UserFolderView } from '../../store/userFolders';
import type { UserFolderSource } from '../../sync/userFolders';
import type { FolderCommands, TreeFolder } from './FolderList';
import type { FilterAccount } from './FilterCards';
import { DeleteFolder, FolderNameForm } from './FolderNameForm';
import type { FolderNotice } from './refusals';

const loadEditor = () => import('./FilterEditor');
/** The filter editor (P25.08): its own chunk, fetched once the folders are on screen. */
const FilterEditor = lazy(() => loadEditor().then((m) => ({ default: m.FilterEditor })));

export interface OwnFoldersOptions {
  /** Omitted = the server keeps no folders: there is no list, no command and no request. */
  source: UserFolderSource | undefined;
  store: MailStoreCaller;
  tell(notice: FolderNotice): void;
  /** The mailboxes of the user, in their order. */
  accounts: readonly FilterAccount[];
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
  /** `folder` null: a new one. `kept`: its saved filters that wait for the user's answer. */
  | { kind: 'editor'; folder: UserFolderView | null; kept: readonly QueuedFolderOp[] }
  | { kind: 'rename' | 'look'; folder: UserFolderView };
/** The question before a folder is deleted; it can stand over the editor. */
interface Deleting { folder: UserFolderView; count: number | null; partial: boolean }

interface Numbers {
  unread: Readonly<Record<string, number>>;
  progress: ReadonlyMap<string, FolderScanProgress>;
}
const NO_NUMBERS: Numbers = { unread: {}, progress: new Map() };
const nothing = () => undefined;

export function useOwnFolders(o: OwnFoldersOptions): OwnFolders {
  const { source, store } = o;
  const [stored, setList] = useState<readonly UserFolderView[] | null>(null);
  const [numbers, setNumbers] = useState(NO_NUMBERS);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [deleting, setDeleting] = useState<Deleting | null>(null);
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
  const set = async (folder: UserFolderView, fields: Extract<FolderOp, { kind: 'setting' }>['set']) => {
    const { refused } = await change({ kind: 'setting', folder: folder.folderId, set: fields });
    if (refused === undefined) setAsking(null);
    return refused ?? null;
  };
  const remove = async ({ folderId, name }: UserFolderView) => {
    const wasOpen = o.currentId === folderId;
    flushSync(() => setDeleting(null)); // first: the row gives the focus on when it goes, and the editor under the question does
    setAsking(null);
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
    setDeleting({ folder, count, partial: scanning(folder) !== null });
  };
  const openFilter = async (folder: UserFolderView) => {
    const kept = folder.conflicts.length === 0 ? [] : (await store.call('listFolderOps').catch(() => [])).filter((q) => folder.conflicts.includes(q.id));
    setAsking({ kind: 'editor', folder, kept });
  };

  const now = useRef({ set, askDelete, openFilter });
  useEffect(() => {
    now.current = { set, askDelete, openFilter };
  });
  const commands = useMemo<FolderCommands>(() => ({
    add: () => setAsking({ kind: 'editor', folder: null, kept: [] }),
    filter: (folder) => void now.current.openFilter(folder),
    rename: (folder) => setAsking({ kind: 'rename', folder }),
    look: (folder) => setAsking({ kind: 'look', folder }),
    move: (folder, position) => void now.current.set(folder, { position }).catch(nothing),
    remove: (folder) => void now.current.askDelete(folder),
  }), []);

  const close = () => setAsking(null);
  const hasList = list !== null;
  useEffect(() => {
    if (hasList) void loadEditor().catch(nothing); // it opens at once, and without a connection
  }, [hasList]);
  const dialog = !source ? null : (
    <>
      {asking === null ? null : asking.kind === 'editor' ? (
        <Suspense>
          <FilterEditor store={store} source={source} opened={asking.folder} folder={list?.find((f) => f.folderId === asking.folder?.folderId) ?? null} kept={asking.kept} accounts={o.accounts}
            version={numbers} change={change} onSaved={() => {
              void readList(source).then((show) => show(), nothing);
              o.onChanged();
            }} onRemove={(folder) => void askDelete(folder)} onClose={(made) => {
              close();
              if (made !== undefined) o.onOpen(made);
            }} />
        </Suspense>
      ) : (
        <FolderNameForm mode={asking.kind} initial={asking.folder} onClose={close}
          onSave={({ name, icon, color }) => set(asking.folder, asking.kind === 'rename' ? { name } : { icon, color })} />
      )}
      {deleting === null ? null : (
        <DeleteFolder name={deleting.folder.name} count={deleting.count} partial={deleting.partial} onDelete={() => void remove(deleting.folder).catch(nothing)} onClose={() => setDeleting(null)} />
      )}
    </>
  );
  return { list, items, scanning, commands, read, dialog };
}
