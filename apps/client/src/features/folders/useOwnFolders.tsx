// SPDX-License-Identifier: AGPL-3.0-only
// The user's own folders on the mail screen (P25.07): what the store says of them, what the sidebar can do with them, and their
// dialogs. The list is read again right after a change, the numbers with all the others of the sidebar (`CountReads`). Every
// change is shown at once and sent later (P25.05); what the server refuses then is told by `useFolderRefusals`.
// P25.09: one editor at a time. On the folder's page it stands in the list pane (`slot`), or as a dialog after "Widen" and where one
// pane is all there is; what the user asks for next waits until its unsaved changes were answered. The list of changes takes
// operations back, and says what that did; when it is closed by then, a notice does.
// P26.12: from the press that opens one of the two until it has the focus, a letter is no command (`opening`).
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { FolderHistoryItem } from '../../generated/api';
import { useT } from '../../i18n/I18nProvider';
import type { FolderScanProgress, HiddenMail } from '../../store/folderMembers';
import type { MailStoreCaller } from '../../store/mailbox';
import type { EnqueuedFolderOp, FolderOp, QueuedFolderOp, UserFolderView } from '../../store/userFolders';
import type { FolderOffer, UserFolderSource } from '../../sync/userFolders';
import { changesFilter } from './changeText';
import type { TreeFolder } from './FolderList';
import type { FolderCommands } from './folderMenu';
import type { FilterAccount } from './FilterCards';
import { DeleteFolder, FolderNameForm } from './FolderNameForm';
import { type Caret, OpeningPart, lazyPart, useLazyPart } from './lazyPart';
import { pinnedOf, usePins } from './usePins';
import { type FolderNotice, failureText, undoneText } from './refusals';

/** The filter editor (P25.08) and the list of changes: their own chunks, fetched once the folders are on screen. */
const editorPart = lazyPart(() => import('./FilterEditor').then((m) => m.FilterEditor));
const changesPart = lazyPart(() => import('./FolderChanges').then((m) => m.FolderChanges));
/** Where one of them has the focus. */
const PARTS = '.folder-editor, .filter-place, .folder-changes';

export interface OwnFoldersOptions {
  /** Omitted = the server keeps no folders: there is no list, no command and no request. */
  source: UserFolderSource | undefined;
  store: MailStoreCaller;
  tell(notice: FolderNotice): void;
  /** A folder is pinned: "no longer pinned" is over. */
  onPinned(folderId: string): void;
  /** A folder that came back has this name on the server: "is back" says it. */
  onNamed(folderId: string, name: string): void;
  /** The mailboxes of the user, in their order. */
  accounts: readonly FilterAccount[];
  /** The open folder. */
  currentId: string | null;
  /** Opens a folder that was just made; null: the open one was deleted here. */
  onOpen(folderId: string | null): void;
  /** Something changed that the numbers of the sidebar follow. */
  onChanged(): void;
  /** The list has a pane beside the others: the editor can stand in it. */
  inPlace: boolean;
  /** The page of the open folder says how many messages it has. */
  counted: boolean;
  /** Opens a message in the reader. */
  onMessage(messageId: string): void;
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
  /** The editor or the list of changes was asked for and does not have the focus yet: a single key is no command. */
  opening(): boolean;
  /** All messages of the open folder, while `counted`. */
  count: number | null;
  /** This session forgets what was scanned (a public computer). */
  temporary: boolean;
  /** Opens the filter of the open folder on its page. */
  editHere(folder: UserFolderView): void;
  /** The editor stands in the list pane, in the element given to `slot`. */
  editing: boolean;
  slot(el: HTMLElement | null): void;
  /** Another number: the editor of the page closed. */
  turn: number;
  /** The server takes moves by hand. */
  movable: boolean;
  /** It changes filters with such a move (P26.07). */
  lasting: boolean;
}

/** `folder` null: a new one, `name` as typed before the editor was there (`composing`: in the middle of a letter). `kept`: its saved filters that wait for the user's answer. */
interface Editor { turn: number; name: string; composing: boolean; folder: UserFolderView | null; kept: readonly QueuedFolderOp[]; place: boolean; wide: boolean }
interface Asking { kind: 'rename' | 'look'; folder: UserFolderView }
/** The question before a folder is deleted; it can stand over the editor. */
interface Deleting { folder: UserFolderView; count: number | null; partial: boolean }

interface Numbers {
  unread: Readonly<Record<string, number>>;
  progress: ReadonlyMap<string, FolderScanProgress>;
  /** Of the open folder. */
  count: { folder: string; n: number } | null;
}
const NO_NUMBERS: Numbers = { unread: {}, progress: new Map(), count: null };
const nothing = () => undefined;

export function useOwnFolders(o: OwnFoldersOptions): OwnFolders {
  const { source, store, tell } = o;
  const t = useT();
  const [stored, setList] = useState<readonly UserFolderView[] | null>(null);
  const [numbers, setNumbers] = useState(NO_NUMBERS);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  /** What the user asked for while an editor was open: it asks about its unsaved changes first. */
  const [next, setNext] = useState<Editor | null>(null);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [turn, setTurn] = useState(0);
  const [offer, setOffer] = useState<FolderOffer | null>(null);
  const [changesOf, setChangesOf] = useState<UserFolderView | null>(null);
  const [said, setSaid] = useState<{ text: string; failed: boolean } | null>(null);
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
  const counting = o.counted ? o.currentId : null;
  const hiddenNow = useRef<HiddenMail | undefined>(undefined);
  const read = useCallback((hidden: HiddenMail): Promise<() => void> => (source
    ? Promise.all([readList(source), store.call('userFolderCounts', hidden), store.call('folderScanProgress'), source.offer(), counting === null ? null : store.call('countUserFolder', counting)]).then(([show, unread, progress, offered, n]) => () => {
      hiddenNow.current = hidden;
      show();
      setNumbers({ unread, progress: new Map(progress.map((p) => [p.folderId, p])), count: counting === null || n === null ? null : { folder: counting, n } });
      setOffer((was) => (JSON.stringify(was) === JSON.stringify(offered) ? was : offered));
    }, () => nothing)
    : Promise.resolve(nothing)), [source, store, readList, counting]);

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
  const pins = usePins({
    source, store, list, change, tell, onPinned: o.onPinned, reread: async () => { if (source) (await readList(source))(); }, hidden: () => hiddenNow.current,
    partial: (folderId) => list?.some((f) => f.folderId === folderId && scanning(f) !== null) === true,
  });
  const set = async (folder: UserFolderView, fields: Extract<FolderOp, { kind: 'setting' }>['set']) => {
    const { refused } = await change({ kind: 'setting', folder: folder.folderId, set: fields });
    if (refused === undefined) setAsking(null);
    return refused ?? null;
  };
  /** Folders whose return was told as "not pinned" already. */
  const toldUnpinned = useRef(new Set<string>());
  const bringBack = async (undo: FolderOp, name: string) => {
    const { refused } = await change(undo);
    if (refused !== undefined) return tell({ phase: 'failed', wish: 'undelete', name, code: refused });
    if (undo.kind !== 'undelete') return;
    const now = (await source?.list())?.find((f) => f.folderId === undo.folder);
    if (!now) return; // refused by the server already, which `useFolderRefusals` tells
    const pinned = undo.was.pin_position === undefined || now.pinPosition !== null;
    if (pinned) toldUnpinned.current.delete(now.folderId);
    else toldUnpinned.current.add(now.folderId);
    tell({ phase: 'back', folderId: now.folderId, name: now.name, pinned });
  };
  const remove = async ({ folderId, name }: UserFolderView) => {
    const wasOpen = o.currentId === folderId;
    flushSync(() => setDeleting(null)); // first: the row gives the focus on when it goes, and the editor under the question does
    setAsking(null);
    setChangesOf(null);
    if (editor?.folder?.folderId === folderId) setEditor(null);
    const done = await change({ kind: 'delete', folder: folderId });
    if (done.refused !== undefined) return; // another device was faster
    if (wasOpen) o.onOpen(null);
    const { undo } = done;
    if (undo) o.tell({ phase: 'deleted', name, undo: () => void bringBack(undo, name).catch(nothing) });
  };
  const askDelete = async (folder: UserFolderView) => {
    const count = await store.call('countUserFolder', folder.folderId).catch(() => null);
    setDeleting({ folder, count, partial: scanning(folder) !== null });
  };
  const editors = useRef(0);
  const caret = useRef<Caret | null>(null);
  /** Since the press: `asked` until a part has the focus, `reading` while what it opens with is read. */
  const press = useRef({ asked: false, reading: 0 });
  useEffect(() => {
    const onFocus = (e: FocusEvent) => {
      if (e.target instanceof Element && e.target.closest(PARTS)) press.current.asked = false;
    };
    document.addEventListener('focusin', onFocus);
    return () => document.removeEventListener('focusin', onFocus);
  }, []);
  const open = (e: Pick<Editor, 'folder' | 'kept' | 'place'>) => {
    press.current.asked = true;
    caret.current = null;
    const made = { ...e, turn: ++editors.current, wide: false, name: '', composing: false };
    if (editor === null) setEditor(made);
    else if (editor.folder !== null && editor.folder.folderId === e.folder?.folderId) setEditor({ ...editor, wide: !e.place }); // the same filter: in the other frame
    else setNext(made);
  };
  const openFilter = async (folder: UserFolderView, place: boolean) => {
    press.current.asked = true;
    press.current.reading += 1;
    const kept = folder.conflicts.length === 0 ? [] : (await store.call('listFolderOps').catch(() => [])).filter((q) => folder.conflicts.includes(q.id));
    press.current.reading -= 1;
    open({ folder, kept, place });
  };
  const closeEditor = () => {
    if (editor?.place) setTurn((n) => n + 1);
    setEditor(next);
    setNext(null);
  };
  const pause = async (folder: UserFolderView) => {
    const { refused } = await change({ kind: 'operation', changes: [folder.pausedAt === null ? { pause: { folder: folder.folderId, at: new Date().toISOString() } } : { resume: { folder: folder.folderId } }] });
    if (refused !== undefined) tell({ phase: 'failed', wish: 'change', name: folder.name, code: refused });
  };

  /** The undos whose end the list of changes waits for; any other one is told when it comes. */
  const awaited = useRef(new Set<string>());
  const showing = useRef(false);
  useEffect(() => {
    showing.current = changesOf !== null;
  }, [changesOf]);
  const say = useCallback((notice: Extract<FolderNotice, { phase: 'undone' | 'failed' }>) => {
    if (showing.current) setSaid(notice.phase === 'undone' ? { text: undoneText(t, notice), failed: false } : { text: failureText(t, notice), failed: true });
    else tell(notice);
  }, [t, tell]);
  useEffect(() => source?.onResult((r) => {
    if (r.op.kind !== 'undo' || awaited.current.has(r.op.operationId)) return;
    const { folder, filter } = r.op;
    if (r.type === 'done') say({ phase: 'undone', filter, back: 0, stayed: 0, ...r.undone });
    else void source.list().then((all) => say({ phase: 'failed', wish: 'undo', name: all.find((f) => f.folderId === folder)?.name ?? null, code: r.code }), nothing);
  }), [source, say]);
  // What only the server knew of a folder that came back: its name was taken there, or all places for pins were (P26.19).
  const { onNamed } = o;
  useEffect(() => source?.onResult((r) => {
    if (r.type !== 'done' || r.op.kind !== 'undelete') return;
    const { folder, was } = r.op;
    void (async () => {
      const now = (await source.list()).find((f) => f.folderId === folder);
      if (!now) return;
      const told = toldUnpinned.current.delete(folder);
      const lost = was.pin_position !== undefined && now.pinPosition === null && !told
        && !(await store.call('listFolderOps')).some((q) => q.op.kind === 'setting' && q.op.folder === folder && q.op.set.pinned !== undefined); // the user took the pin off
      if (lost) tell({ phase: 'back', folderId: folder, name: now.name, pinned: false });
      else onNamed(folder, now.name);
    })().catch(nothing);
  }), [source, store, tell, onNamed]);
  const undoChange = async (folder: UserFolderView, item: FolderHistoryItem): Promise<boolean> => {
    if (!source) return false;
    if (item.kind === 'create') { // the folder goes: the same question, and the same way back, as for any deletion
      await askDelete(folder);
      return false;
    }
    const filter = changesFilter(item);
    setSaid(null);
    awaited.current.add(item.operation_id);
    try {
      const r = await source.undo({ kind: 'undo', folder: folder.folderId, operationId: item.operation_id, filter });
      if (r.type === 'done') say({ phase: 'undone', filter, back: 0, stayed: 0, ...r.undone });
      else if (r.type === 'refused') say({ phase: 'failed', wish: 'undo', name: folder.name, code: r.code });
      else setSaid({ text: t('folders.changes.later'), failed: false });
      (await readList(source).catch(() => nothing))();
      o.onChanged();
      return r.type === 'done';
    } finally {
      awaited.current.delete(item.operation_id);
    }
  };

  const now = useRef({ set, askDelete, openFilter, open, pause, pins });
  useEffect(() => {
    now.current = { set, askDelete, openFilter, open, pause, pins };
  });
  const pausable = offer !== null && ['pause', 'resume'].every((c) => (offer.changes as readonly string[]).includes(c));
  const history = source?.history;
  const commands = useMemo<FolderCommands>(() => ({
    add: () => now.current.open({ folder: null, kept: [], place: false }),
    filter: (folder) => void now.current.openFilter(folder, false),
    rename: (folder) => setAsking({ kind: 'rename', folder }),
    look: (folder) => setAsking({ kind: 'look', folder }),
    move: (folder, position) => void now.current.set(folder, { position }).catch(nothing),
    remove: (folder) => void now.current.askDelete(folder),
    pin: (folder) => now.current.pins.toggle(folder),
    movePin: (folder, place) => now.current.pins.move(folder, place),
    ...(pausable ? { pause: (folder: UserFolderView) => void now.current.pause(folder).catch(nothing) } : {}),
    ...(history ? { changes: (folder: UserFolderView) => {
      press.current.asked = true;
      setSaid(null);
      setChangesOf(folder);
    } } : {}),
  }), [pausable, history]);

  const close = () => setAsking(null);
  const hasList = list !== null;
  useEffect(() => {
    if (hasList) for (const part of [editorPart, changesPart]) part.load(); // they open at once, and without a connection
  }, [hasList]);
  const folderOf = (f: UserFolderView | null | undefined) => list?.find((x) => x.folderId === f?.folderId) ?? null;
  const edited = folderOf(editor?.folder);
  const here = editor !== null && editor.folder?.folderId === o.currentId;
  const frame = next !== null ? 'away' : !editor?.place || editor.wide || !o.inPlace ? 'dialog' : here && edited !== null ? 'place' : 'away';
  const shownChanges = folderOf(changesOf);
  const loadedEditor = useLazyPart(editorPart, editor !== null);
  const loadedChanges = useLazyPart(changesPart, shownChanges !== null);
  const FilterEditor = editor?.composing ? null : loadedEditor.part;
  const FolderChanges = loadedChanges.part;
  const opening = () => press.current.asked && (press.current.reading > 0 || editor !== null || shownChanges !== null);
  const dialog = !source ? null : (
    <>
      {editor === null ? null : FilterEditor === null ? (
        <OpeningPart key={editor.turn} title={t(editor.folder === null ? 'folders.new' : 'folders.edit')} failed={loadedEditor.failed} onRetry={editorPart.load} onClose={closeEditor} frame={frame} slot={slot}
          {...(editor.folder === null ? { name: {
            value: editor.name, caret, onChange: (name) => setEditor((e) => e && { ...e, name }), onComposing: (composing, name) => setEditor((e) => e && { ...e, name, composing }),
          } } : {})} />
      ) : (
        <FilterEditor key={editor.turn} typed={{ name: editor.name, caret }} store={store} source={source} opened={editor.folder} folder={edited} kept={editor.kept} pins={pinnedOf(list ?? [])} onPin={pins.set} accounts={o.accounts}
          version={numbers} change={change} onSaved={() => {
            void readList(source).then((show) => show(), nothing);
            o.onChanged();
          }} onRemove={(folder) => void askDelete(folder)} onClose={(made) => {
            closeEditor();
            if (made !== undefined) o.onOpen(made);
          }} frame={frame} slot={slot} onFrame={editor.place && o.inPlace ? (wide) => setEditor({ ...editor, wide }) : undefined}
          onReturn={() => {
            setNext(null);
            if (editor.folder && !here) o.onOpen(editor.folder.folderId);
          }} onMessage={o.onMessage} />
      )}
      {asking === null ? null : (
        <FolderNameForm mode={asking.kind} initial={asking.folder} onClose={close}
          onSave={({ name, icon, color }) => set(asking.folder, asking.kind === 'rename' ? { name } : { icon, color })} />
      )}
      {shownChanges === null || !history ? null : FolderChanges === null ? (
        <OpeningPart title={t('folders.changes.title', { folder: shownChanges.name })} failed={loadedChanges.failed} onRetry={changesPart.load} onClose={() => setChangesOf(null)} />
      ) : (
        <FolderChanges folder={shownChanges} history={history} days={offer?.history_days ?? null} said={said} onUndo={(item) => undoChange(shownChanges, item)} onClose={() => setChangesOf(null)} />
      )}
      {deleting === null ? null : (
        <DeleteFolder name={deleting.folder.name} count={deleting.count} partial={deleting.partial} onDelete={() => void remove(deleting.folder).catch(nothing)} onClose={() => setDeleting(null)} />
      )}
      {pins.question}
    </>
  );
  return {
    list, items, scanning, commands, read, dialog, opening, turn, movable: offer?.changes.includes('place') === true, lasting: (['add', 'close', 'pin'] as const).every((c) => offer?.changes.includes(c) === true), slot: setSlot, editing: frame === 'place', temporary: source?.temporary ?? false,
    count: numbers.count !== null && numbers.count.folder === o.currentId ? numbers.count.n : null, editHere: (folder) => void openFilter(folder, true),
  };
}
