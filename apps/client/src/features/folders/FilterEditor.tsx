// SPDX-License-Identifier: AGPL-3.0-only
// The editor of a folder and its filter (P25.08; docs/product/folders.md, states `editor-1` and `phone#filtre` of the specification):
// a new folder with suggestions from its name, or one that is there. Left the name and the filter, right what saving would do; on a
// phone one column over a foot that stays. Nothing is written before Save. Then the name and the look go as settings, the filter as
// one saved filter with what the user started from; where another device changed the same condition, both stand here until the user
// chooses. Its own chunk of the mail area.
// P25.09: on the folder's page it stands in the place of the filter line and the list (`frame` 'place'), without the name. "Widen" takes
// the same unsaved state into the dialog, "Shrink" brings it back. When the user goes to another list, unsaved changes ask first.
import { type FocusEvent, type FormEvent, type KeyboardEvent, type MouseEvent, type RefObject, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { newDraftId } from '../../composer/draftId';
import { currentAppearance, rowHeight, subscribeAppearance } from '../../design/appearance';
import { useBack } from '../../design/back';
import { Dialog } from '../../design/controls/Dialog';
import { Field, FieldError } from '../../design/controls/Field';
import { IconButton } from '../../design/controls/IconButton';
import { Notice } from '../../design/controls/Notice';
import { foldersCss } from '../../design/css/folders';
import { Icon } from '../../design/Icon';
import { check, x as cross } from '../../design/icons/entry';
import { atSign, chevronDown, circlePause, folder as folderIcon, funnel, maximize2, minimize2, trash2, type as letters } from '../../design/icons/mail';
import { installStyles } from '../../design/install';
import { useT } from '../../i18n/I18nProvider';
import { type FolderDefinition, type Sender, EMPTY_DEFINITION, FILTER_FIELDS, FOLDER_LIMITS, definitionText } from '../../store/folderFilter';
import { type MergeConflict, edit, mergeDefinition } from '../../store/folderOperations';
import type { MailStoreCaller } from '../../store/mailbox';
import { type FolderOp, type FolderRefusal, type QueuedFolderOp, type UserFolderView, mergedFilter, readFilter } from '../../store/userFolders';
import type { FolderOffer, SavedFilter, UserFolderSource } from '../../sync/userFolders';
import { FilterCards, type FilterAccount, sizeKey } from './FilterCards';
import { FilterSentence } from './FilterSentence';
import { type DraftProblem, type FilterDraft, NO_FILTER, changeDraft, definitionOf, draftOf, isBlank, isChanged, previewable, problemOf, redraft, typedWord } from './filterDraft';
import { folderShape } from './folderLook';
import { type FolderFields, LookChoices } from './FolderNameForm';
import { useFolderPreview } from './folderPreview';
import { amount, counted } from './counts';
import { PinSwap } from './PinSwap';
import { PreviewCount, PreviewPane } from './PreviewPane';
import type { Caret } from './lazyPart';
import { nameProblem, refusalText } from './refusals';
import { suggestDomain } from './suggest';
import type { PinWish } from './usePins';
import { TypedContext, type TypedFields, showRefusal } from './ValueInput';

// Before the editor renders: this module is loaded right before it (P22.01).
installStyles('folders', foldersCss);

export interface FilterEditorProps {
  store: MailStoreCaller;
  source: UserFolderSource;
  /** The folder as it is now; null: a new one, or one that another device deleted meanwhile (`opened`). */
  folder: UserFolderView | null;
  /** The folder it was opened for; null: a new one. */
  opened: UserFolderView | null;
  /** What was typed as the name of a new folder before the editor was there, and where the caret was (P26.12). */
  typed?: { readonly name: string; readonly caret: RefObject<Caret | null> } | undefined;
  /** The saved filters of this folder that wait for the user's answer. */
  kept: readonly QueuedFolderOp[];
  /** The pinned folders in the order of their pins. */
  pins: readonly UserFolderView[];
  /** Pins the folder or takes its pin off, and tells or asks what follows (`usePins`). */
  onPin(folder: Pick<UserFolderView, 'folderId' | 'name'>, wish: PinWish): void;
  /** The mailboxes of the user, in their order. */
  accounts: readonly FilterAccount[];
  /** A new value whenever the mail or the folders changed. */
  version: unknown;
  /** Does it at once and shows it (`useOwnFolders`). */
  change(op: FolderOp): Promise<{ refused?: FolderRefusal | undefined }>;
  /** Something about the folder was saved: the list is read again. */
  onSaved(): void;
  onRemove(folder: UserFolderView): void;
  /** Closes; a folder that was just made opens. */
  onClose(made?: string): void;
  /** Where it stands: over the page, in it, or nowhere because the user went on (then it asks, or closes). */
  frame?: 'dialog' | 'place' | 'away';
  /** The place in the page; null while that is not on the screen. */
  slot?: HTMLElement | null;
  /** Omitted: it has the one frame. `wide`: the dialog. */
  onFrame?: ((wide: boolean) => void) | undefined;
  /** The user keeps editing: back to the folder. */
  onReturn?(): void;
  /** Opens a message of the preview in the reader. */
  onMessage?(messageId: string): void;
}

const NEW_FOLDER: FolderFields = { name: '', icon: 'folder', color: 0 };
const NOW = () => new Date().toISOString();
const PHONE = '(max-width: 39.9375rem)';
const media = () => (typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia(PHONE) : null);
const usePhone = () => useSyncExternalStore((fn) => {
  const m = media();
  m?.addEventListener('change', fn);
  return () => m?.removeEventListener('change', fn);
}, () => media()?.matches === true);

interface Started {
  readonly draft: FilterDraft;
  readonly conflicts: readonly MergeConflict[];
}
const parsed = (text: string | undefined): FolderDefinition => (text === undefined ? EMPTY_DEFINITION : readFilter(text)?.definition ?? EMPTY_DEFINITION);

/** What the folder has now with the user's own edits on top; where both changed one condition it has that of the folder, and a question. */
function start(now: string | undefined, edits: readonly { readonly base: string; readonly definition: string }[]): Started {
  const base = parsed(now);
  let definition = base;
  const conflicts = new Map<string, MergeConflict>();
  for (const e of edits) {
    const m = mergeDefinition(parsed(e.base), parsed(e.definition), definition);
    definition = m.definition;
    for (const c of m.conflicts) conflicts.set(c.key, c);
  }
  return { draft: draftOf(definition, base), conflicts: [...conflicts.values()] };
}

/** The rows with a field for values in their order, and the text that still stands in each. A size is its text, unless that is none. */
const textsOf = (d: FilterDraft, typed: TypedFields) => [...d.cards.flatMap((c) => c.rows), ...d.except].map((r) => ({
  key: r.key, isSize: r.field === 'size',
  text: (r.field === 'size' ? (r.bytes === null ? typed.get(sizeKey(r.key)) : undefined) : r.field === 'has_attachment' || r.field === 'account' ? undefined : typed.get(r.key))?.typed.trim() ?? '',
})).filter((x) => x.text !== '');

/** Where the filter of a folder begins: at a question, else in an empty field, else at the first "+ or", which opens no keyboard. */
function entryOf(root: ParentNode): HTMLElement | null {
  const empty = [...root.querySelectorAll<HTMLInputElement>('.value-input')].find((x) => x.value === '');
  return root.querySelector<HTMLElement>('.filter-question button') ?? empty ?? root.querySelector<HTMLElement>('[data-action="add-value"], [data-action="add-account-value"]') ?? root.querySelector<HTMLElement>('.filter-add');
}

const fieldOf = (root: ParentNode, row: string | null) => (row === null ? null : root.querySelector<HTMLElement>(`[data-value-input="${row}"]`));
/** The heading of the filter is in view, also over a long one, and what asks for an answer or a value. */
function showStart(root: ParentNode | null): void {
  root?.querySelector('.folder-editor-heading')?.scrollIntoView?.({ block: 'nearest' });
  const entry = root && entryOf(root);
  if (entry?.matches('.value-input, .filter-question button')) showRefusal(entry);
}

type Failure = { readonly kind: 'refused'; readonly code: FolderRefusal } | { readonly kind: 'busy'; readonly id: string } | { readonly kind: 'conflict' | 'full' | 'big' };

export function FilterEditor({ store, source, folder, opened, typed: early, kept, pins, onPin, accounts, version, change, onSaved, onRemove, onClose, frame = 'dialog', slot = null, onFrame, onReturn, onMessage }: FilterEditorProps) {
  const t = useT();
  const id = useId();
  const phone = usePhone();
  const isNew = opened === null;
  /** Another device deleted it while the editor is open. */
  const gone = opened !== null && folder === null;
  const editable = opened === null || (folder ?? opened).editable;
  const [first] = useState(() => {
    const edits = kept.flatMap((q) => (q.op.kind === 'filter' ? [q.op] : []));
    return start(opened?.definition, editable ? edits : []);
  });
  /** The filter the user's changes start from. */
  const [baseText, setBaseText] = useState(opened?.definition ?? NO_FILTER);
  const [answers, setAnswers] = useState<readonly string[]>(() => kept.map((q) => q.id));
  const [draft, dispatch] = useReducer(changeDraft, first.draft);
  const [conflicts, setConflicts] = useState(first.conflicts);
  const [fields, setFields] = useState<FolderFields>(() => (opened ? { name: opened.name, icon: opened.icon, color: opened.color } : { ...NEW_FOLDER, name: early?.name ?? '' }));
  const [look, setLook] = useState(false);
  const [wrongName, setWrongName] = useState<string | null>(null);
  const [problem, setProblem] = useState<DraftProblem | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  /** The pin as Save is to leave it (P26.04); null: as it is. */
  const [pin, setPin] = useState<PinWish | null>(null);
  const [swapping, setSwapping] = useState(false);
  const isPinned = folder !== null && folder.pinPosition !== null;
  const [saving, setSaving] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [offer, setOffer] = useState<FolderOffer | null>(null);
  const [senders, setSenders] = useState<readonly { address: string; messages: number }[]>([]);
  const panel = useRef<HTMLFormElement>(null);
  const closer = useRef<HTMLButtonElement>(null);
  const busy = useRef(false);
  const nameField = useRef<HTMLInputElement>(null);
  const earlyCaret = early?.caret;
  useLayoutEffect(() => { // after the dialog gave the field the focus
    if (earlyCaret?.current) nameField.current?.setSelectionRange(...earlyCaret.current);
  }, [earlyCaret]);
  useEffect(() => {
    let live = true;
    void source.offer().then((o) => { if (live) setOffer(o); }, () => undefined);
    return () => { live = false; };
  }, [source]);
  useEffect(() => {
    if (!isNew) return undefined;
    let live = true;
    void store.call('listSenders').then((s) => { if (live) setSenders(s); }, () => undefined);
    return () => { live = false; };
  }, [store, isNew, version]);
  // the first version of folders has these six; the server's own list came with its folders
  const offered = offer?.fields ?? FILTER_FIELDS;
  const canPause = offer?.changes.some((c) => c === 'pause') === true && offer.changes.some((c) => c === 'resume');

  /** When "only new mail" was chosen. Save takes this moment too: what the preview showed is what comes in and goes out. */
  const [since, setSince] = useState(NOW);
  const definition = useMemo(() => (editable ? definitionOf(draft, since) : parsed(opened?.definition)), [draft, since, editable, opened]);
  const text = editable ? definitionText(definition) : opened?.definition ?? NO_FILTER;
  const nowText = folder?.definition;
  // another device can change the folder meanwhile: the numbers are those of what Save would leave there
  const asked = useMemo(() => {
    if (!editable) return text;
    const wanted = definitionText(previewable(definition));
    return nowText === undefined ? wanted : mergedFilter({ base: baseText, definition: wanted }, nowText) ?? wanted;
  }, [text, definition, nowText, baseText, editable]);
  const preview = useFolderPreview(store, { definition: asked, folder: folder?.folderId ?? null }, version);
  const shown = useMemo(() => parsed(asked), [asked]);

  const name = fields.name.trim();
  const options = useMemo(() => {
    if (!isNew || name === '' || !offered.includes('from') || !offered.includes('subject')) return [];
    const domain = suggestDomain(name, senders);
    const words: FilterDraft = { ...draftOf(EMPTY_DEFINITION), cards: [{ key: 'word', id: newDraftId(), window: {}, rows: [{ key: 'word/0', field: 'subject', senders: [], texts: [name], attachment: true, bytes: null, id: 'word', window: {} }] }] };
    const from = domain && { ...EMPTY_DEFINITION, senders: [{ kind: 'domain' as const, value: domain.domain }] };
    return [
      ...(domain && from ? [{ key: 'domain', icon: atSign, title: t('folders.suggest.from', { domain: domain.domain }), hint: t('folders.hint.subdomains'), count: domain.count, draft: draftOf(from, EMPTY_DEFINITION) }] : []),
      ...(typedWord(name) === null ? [] : [{ key: 'subject', icon: letters, title: t('folders.suggest.subject', { word: name }), hint: null, count: null, draft: words }]),
      { key: 'none', icon: folderIcon, title: t('folders.suggest.none'), hint: t('folders.suggest.noneHint'), count: null, draft: draftOf(EMPTY_DEFINITION) },
    ];
  }, [isNew, name, offered, senders, t]);
  const word = options.find((o) => o.key === 'subject')?.draft;
  const wordPreview = useFolderPreview(store, word ? { definition: definitionText(definitionOf(word, since)), folder: null } : null, version);
  /** Filters are compared without the IDs of their cards, which are made anew. */
  const bare = (d: FilterDraft) => definitionText(definitionOf({ ...d, earlier: true }, since)).replace(/"id":"[^"]*",?/g, '');
  const chosen = options.length === 0 ? undefined : options.find((o) => bare(o.draft) === bare(draft) && (o.key !== 'none' || (isBlank(draft) && draft.except.length === 0)));

  const words = (key: string) => accounts.find((a) => a.accountId === key)?.address;
  const changed = editable && (isChanged(draft, since) || conflicts.length > 0);
  const [typed] = useState<TypedFields>(() => new Map());
  const textsIn = (d: FilterDraft) => (editable ? textsOf(d, typed) : []); // the rows of a newer filter are not known here
  const edited = changed || pin !== null || (opened ? fields.name !== opened.name || fields.icon !== opened.icon || fields.color !== opened.color : fields.name !== '');
  // what is typed draws only its field: `leave` looks again
  const dirty = edited || textsIn(draft).length > 0;
  const change1 = (a: Parameters<typeof dispatch>[0]) => {
    setProblem(null);
    setFailure(null);
    if (a.type === 'earlier') setSince(NOW());
    dispatch(a);
  };
  const leave = () => {
    if (!edited && textsIn(draft).length === 0) return onClose();
    // the field goes when it loses the focus, and the question gives the focus back to what had it
    if (document.activeElement?.matches('.value-input')) closer.current?.focus();
    setLeaving(true);
  };
  // a folder that went away with unsaved changes has no page any more: the dialog says so
  const at = frame !== 'dialog' && gone && dirty ? 'dialog' : frame;
  const leftClean = at === 'away' && !dirty;
  const closed = useRef(onClose);
  useEffect(() => {
    closed.current = onClose;
  });
  useEffect(() => {
    if (leftClean) closed.current();
  }, [leftClean]);
  useBack(at === 'place' && slot !== null, leave);
  /** The field that had the focus last, by its row. */
  const lastField = useRef<string | null>(null);
  const here = at === 'dialog' || (at === 'place' && slot !== null);
  const stood = useRef(here ? at : null);
  const started = useRef(false);
  useEffect(() => {
    if (!here) {
      stood.current = null;
      return;
    }
    const before = stood.current;
    stood.current = at;
    if (at === 'dialog' && (before === 'dialog' || before === null)) { // a dialog takes its focus itself (`startIn`)
      if (before !== null && !isNew && editable) showStart(panel.current);
      return;
    }
    if (before === at && started.current) return;
    started.current = true;
    // after the dialog put the focus on its first field
    queueMicrotask(() => {
      const root = panel.current;
      if (!root) return;
      const field = fieldOf(root, lastField.current);
      if (field instanceof HTMLInputElement) field.setSelectionRange(field.value.length, field.value.length);
      const entry = field === null && (before === null || before === at) ? entryOf(root) : null;
      (field ?? entry ?? root.querySelector<HTMLElement>('[data-action="filter-frame"]'))?.focus({ preventScroll: entry !== null });
      if (entry) showStart(root);
    });
  }, [at, here, isNew, editable]);
  /** An existing folder opens at its filter, not at its name (P26.13); one whose filter cannot be edited here at the title. */
  const startIn = (dialog: HTMLElement) => (!editable || stood.current === 'place' ? null : fieldOf(dialog, lastField.current) ?? entryOf(dialog));
  const appearance = useSyncExternalStore(subscribeAppearance, currentAppearance, currentAppearance);
  const row = useMemo(() => (appearance ? rowHeight() : 0), [appearance]);
  const stay = () => {
    setLeaving(false);
    if (at === 'away') onReturn?.();
  };
  const refuse = (say: () => void) => {
    busy.current = false;
    flushSync(() => {
      setSaving(false);
      say();
    });
    const find = (s: string) => panel.current?.querySelector<HTMLElement>(s);
    // a condition on accounts has no field: its button, or what else its row has
    const row = find('.filter-wrong')?.closest('.filter-row');
    const wrong = find('[aria-invalid="true"], .filter-question button') ?? row?.querySelector<HTMLElement>('[data-value-input], .value-remove');
    (wrong ?? find('.filter-failure button'))?.focus();
    if (wrong) showRefusal(wrong);
  };
  useEffect(() => { // the keyboard comes after the refusal, and the foot grows with its numbers: both take room from what is read
    const root = panel.current;
    if (!root || typeof ResizeObserver !== 'function') return undefined;
    const watch = new ResizeObserver(() => {
      const at = document.activeElement;
      if (at?.matches('[aria-invalid="true"]') && root.contains(at)) showRefusal(at);
    });
    watch.observe(root);
    return () => watch.disconnect();
  }, [at, here]);
  /** Both sides changed a condition: what the folder has now, with the questions. */
  const ask = async (mine: { readonly base: string; readonly definition: string }, waiting: readonly string[]) => {
    const now = (await source.list()).find((f) => f.folderId === opened?.folderId);
    const next = start(now?.definition, [mine]);
    refuse(() => {
      dispatch({ type: 'replace', draft: next.draft });
      setBaseText(now?.definition ?? NO_FILTER);
      setConflicts(next.conflicts);
      setAnswers(waiting);
      setFailure(null);
    });
  };
  const ended = async (r: SavedFilter, mine: string) => {
    onSaved();
    if (r.type === 'done' || r.type === 'later') onClose();
    else if (r.type === 'conflict') {
      const op = (await store.call('listFolderOps')).find((q) => q.id === r.id)?.op;
      await ask(op?.kind === 'filter' ? op : { base: baseText, definition: mine }, [r.id]);
    } else if (r.type === 'busy') refuse(() => { // it is kept: what follows is a change of it
      setBaseText(mine);
      setAnswers([]);
      dispatch({ type: 'replace', draft: draftOf(parsed(mine)) });
      setFailure({ kind: 'busy', id: r.id });
    });
    else if (r.code === 'conflict') await ask({ base: baseText, definition: mine }, answers);
    else refuse(() => setFailure({ kind: 'refused', code: r.code }));
  };
  const create = async (filter: string) => {
    const made = newDraftId(); // a UUIDv7, as every ID the client makes
    // with a free place the pin goes along; a change of places is a setting of the folder that is there
    const along = pin?.on === true && pin.replaces === undefined && pins.length < FOLDER_LIMITS.max_pinned;
    const { refused } = await change({ kind: 'create', folder: made, name, icon: fields.icon, color: fields.color, ...(along ? { pinned: true } : {}), ...(filter === NO_FILTER ? {} : { definition: filter }) });
    if (refused === undefined) {
      if (pin?.on && !along) onPin({ folderId: made, name }, pin);
      onClose(made);
    } else refuse(() => setWrongName(nameProblem(t, refused, fields.name)));
  };
  const save = async (now: FilterDraft) => {
    const wanted = editable ? definitionOf(now, since) : definition;
    const mine = editable ? definitionText(wanted) : text;
    if (conflicts.length > 0) return refuse(() => setFailure({ kind: 'conflict' }));
    const wrong = editable ? problemOf(now, wanted, new Set(accounts.map((a) => a.accountId))) : null;
    if (wrong) return refuse(() => {
      setProblem(wrong);
      if (wrong.kind === 'senders' || wrong.kind === 'size') setFailure({ kind: wrong.kind === 'senders' ? 'full' : 'big' });
    });
    if (opened === null || gone) return create(mine);
    const set = async (of: Extract<FolderOp, { kind: 'setting' }>['set']) => (await change({ kind: 'setting', folder: opened.folderId, set: of })).refused;
    const was = folder ?? opened;
    if (name !== was.name && name !== opened.name) {
      const refused = await set({ name });
      if (refused !== undefined) return refuse(() => setWrongName(nameProblem(t, refused, fields.name)));
    }
    if (fields.icon !== opened.icon || fields.color !== opened.color) await set({ icon: fields.icon, color: fields.color });
    if (pin !== null) {
      onPin({ folderId: opened.folderId, name }, pin);
      setPin(null);
    }
    if (!editable || (mine === baseText && answers.length === 0)) return onClose();
    await ended(await source.save({ kind: 'filter', folder: opened.folderId, base: baseText, definition: mine }, answers), mine);
  };
  const latest = useRef(draft);
  useLayoutEffect(() => {
    latest.current = draft;
  });
  /** Turns what the open fields still hold into values. False: one of them cannot be one; each has its reason, the first has the focus. */
  const takeTyped = (): boolean => {
    for (const { key, isSize } of textsIn(latest.current)) if (!isSize) flushSync(() => void typed.get(key)?.take());
    const left = textsIn(latest.current).find((x) => !x.isSize);
    const field = left && panel.current && fieldOf(panel.current, left.key);
    if (!field) return true;
    flushSync(() => setFailure(null));
    field.focus();
    showRefusal(field);
    return false;
  };
  const guarded = (run: () => Promise<unknown>) => {
    if (busy.current) return; // a second press of Enter saves nothing twice
    busy.current = true;
    setSaving(true);
    setFailure(null);
    run().catch(() => refuse(() => setFailure({ kind: 'refused', code: 'unavailable' })));
  };
  const saveAll = () => {
    if (!busy.current && takeTyped()) guarded(() => save(latest.current));
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    saveAll();
  };
  /** A press on a button leaves the focus in the field until the click: what is typed must not move the button away. */
  const holdFocus = (e: MouseEvent) => {
    if (document.activeElement instanceof HTMLElement && document.activeElement.matches('.value-input') && e.target instanceof Element && e.target.closest('button') !== null) e.preventDefault();
  };
  const answer = (c: MergeConflict, mine: boolean): boolean => {
    if (mine && !takeTyped()) return false; // the conditions are made anew: a text that is no value would go
    setFailure(null);
    setConflicts((all) => all.filter((o) => o !== c));
    if (mine) dispatch({ type: 'replace', draft: redraft(latest.current, edit(definitionOf({ ...latest.current, earlier: true }, since), c.theirs, c.mine)) });
    return true;
  };
  const pause = () => {
    if (!folder) return;
    const at = NOW();
    void change({ kind: 'operation', changes: [folder.pausedAt === null ? { pause: { folder: folder.folderId, at } } : { resume: { folder: folder.folderId } }] })
      .then(({ refused }) => { if (refused !== undefined) setFailure({ kind: 'refused', code: refused }); }, () => undefined);
  };

  const { numbers, partial } = preview;
  const button = saving ? t('folders.form.save')
    : gone ? t('folders.gone.create')
    : isNew ? (numbers === null || numbers.in === 0 ? t('folders.form.create') : counted(t, 'folders.save.createWith', numbers.in, partial))
      : changed && numbers !== null && numbers.in + numbers.out > 0 ? t('folders.save.changes', { in: amount(t, numbers.in, partial), out: amount(t, numbers.out, partial) }) : t('folders.form.save');
  const said = failure === null ? null
    : failure.kind === 'refused' ? refusalText(t, failure.code) : failure.kind === 'busy' ? t('folders.wrong.busy') : failure.kind === 'conflict' ? t('folders.wrong.conflict')
      : failure.kind === 'full' ? t('folders.wrong.full', { limit: FOLDER_LIMITS.max_senders }) : t('folders.wrong.tooBig');
  const more = folder && !gone ? (
    <span className="folder-editor-more">
      {canPause && folder.filtered ? <button type="button" className="btn btn-quiet" data-action="folder-pause" onClick={pause}><Icon of={circlePause} small />{t(folder.pausedAt === null ? 'folders.filter.pause' : 'folders.filter.resume')}</button> : null}
      <button type="button" className="btn btn-quiet folder-editor-delete" data-action="folder-remove" onClick={() => onRemove(folder)}><Icon of={trash2} small />{t('folders.delete')}</button>
    </span>
  ) : null;
  const count = <PreviewCount preview={preview} isNew={folder === null} className="preview-count" />;
  const conditions = (
    <section className="folder-editor-section" aria-labelledby={`${id}-filter`}>
      <div className="folder-editor-heading">
        <h3 id={`${id}-filter`}><Icon of={funnel} small />{t('folders.filter.title')}</h3>
        {onFrame && !gone && !phone ? (
          <button type="button" className="btn btn-quiet" data-action="filter-frame" onClick={() => onFrame(at === 'place')}><Icon of={at === 'place' ? maximize2 : minimize2} small />{t(at === 'place' ? 'folders.frame.widen' : 'folders.frame.shrink')}</button>
        ) : null}
      </div>
      <FilterSentence definition={definition} accountName={words} />
      {!editable ? <Notice>{t('folders.newer')}</Notice> : offered.length === 0 ? null : (
        <FilterCards draft={draft} change={change1} fields={offered} accounts={accounts} problem={problem} conflicts={conflicts} onAnswer={answer} />
      )}
      <div className="folder-editor-checks">
        {editable && offered.length > 0 ? (
          <label className="check-row folder-editor-past">
            <input type="checkbox" className="checkbox" data-action="earlier-mail" checked={draft.earlier} disabled={isBlank(draft) && draft.except.length === 0 && !changed} onChange={(e) => change1({ type: 'earlier', on: e.currentTarget.checked })} />
            <span>{t('folders.past')}<small className="muted">{t('folders.past.hint')}</small></span>
          </label>
        ) : null}
        <label className="check-row folder-editor-past">
          <input type="checkbox" className="checkbox" id={`${id}-pin`} data-action="pin-box" checked={pin?.on ?? isPinned} onChange={(e) => {
            const on = e.currentTarget.checked;
            if (on === isPinned) setPin(null);
            else if (on && pins.length >= FOLDER_LIMITS.max_pinned) {
              e.currentTarget.focus(); // the question gives the focus back to what has it
              setSwapping(true);
            } else setPin({ on });
          }} />
          <span>{t('folders.pin.box')}<small className="muted">{t('folders.pin.used', { used: pins.length, limit: FOLDER_LIMITS.max_pinned })}</small></span>
        </label>
      </div>
    </section>
  );
  const trouble = said === null || failure === null ? null : (
    <div className="filter-failure">
      <FieldError id={`${id}-failure`}>{said}</FieldError>
      {failure.kind === 'busy' ? <button type="button" className="btn btn-secondary" data-action="folder-again" onClick={() => (textsIn(draft).length > 0 ? saveAll() : guarded(async () => ended(await source.retry(failure.id), text)))}>{t('folders.wrong.again')}</button> : null}
    </div>
  );
  const refuseSender = editable && offered.includes('from') ? (sender: Sender, listed: boolean) => change1({ type: 'refuse', sender, listed, id: newDraftId() }) : null;
  const noteField = (e: FocusEvent<HTMLElement>) => {
    lastField.current = e.target.dataset['valueInput'] ?? lastField.current;
  };
  const place = (
    <section className="filter-place" aria-label={t('folders.filter.title')} onKeyDown={(e: KeyboardEvent<HTMLElement>) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      leave();
    }}>
      <form ref={panel} id={`${id}-form`} className="filter-place-form" onSubmit={submit} onMouseDown={holdFocus} onFocus={noteField} noValidate>
        {conditions}
        {trouble}
        <div className="filter-place-foot">
          {canPause && folder?.filtered ? <button type="button" className="btn btn-quiet" data-action="folder-pause" onClick={pause}><Icon of={circlePause} small />{t(folder.pausedAt === null ? 'folders.filter.pause' : 'folders.filter.resume')}</button> : null}
          <span className="spacer" />
          <button type="button" className="btn btn-secondary" data-action="folder-cancel" disabled={saving} onClick={leave}>{t('folders.form.cancel')}</button>
          <button type="submit" className="btn btn-primary" data-action="folder-save" aria-busy={saving}>{button}</button>
        </div>
      </form>
      <div className="filter-place-list">
        {count}
        <PreviewPane preview={preview} definition={shown} isNew={false} accounts={accounts} onRefuse={refuseSender} inPlace={{ height: row, open: (messageId) => onMessage?.(messageId) }} />
      </div>
    </section>
  );
  return (
    <TypedContext value={typed}>
      {at === 'place' && slot !== null ? createPortal(place, slot) : at !== 'dialog' ? null : <Dialog title={t(isNew ? 'folders.new' : 'folders.edit')} className="folder-editor" described={false} busy={saving} onClose={leave} start={isNew ? undefined : startIn} actions={(
        <>
          {phone ? count : more ?? <p className="filter-hint folder-editor-lives">{t('folders.lives')}</p>}
          {phone ? null : <button type="button" className="btn btn-secondary" data-action="folder-cancel" disabled={saving} onClick={leave}>{t('folders.form.cancel')}</button>}
          <button type="submit" form={`${id}-form`} className="btn btn-primary" data-action="folder-save" aria-busy={saving}>{button}</button>
        </>
      )}>
        <IconButton ref={closer} icon={cross} className="folder-editor-close" data-action="folder-close" label={t('folders.close')} tooltip={phone ? 'start' : 'end'} onClick={leave} />
        <form ref={panel} id={`${id}-form`} className="folder-editor-scroll" onSubmit={submit} onMouseDown={holdFocus} onFocus={noteField} noValidate>
          <div className="folder-editor-filter">
            {gone ? <Notice tone="warning">{t('folders.gone')}</Notice> : null}
            <div className="folder-editor-name">
              <button type="button" className="folder-editor-look" data-action="folder-look" aria-label={t('folders.look')} aria-expanded={look} onClick={() => setLook((o) => !o)}>
                <span className="folder-ink" data-ink={fields.color}><Icon of={folderShape(fields.icon)} /></span><Icon of={chevronDown} small />
              </button>
              <Field label={t('folders.form.name')} id="folder-name" error={wrongName}>
                {(input) => (
                  <input {...input} ref={nameField} className="input" type="text" dir="auto" autoComplete="off" {...(isNew ? { 'data-autofocus': '' } : {})} value={fields.name} onChange={(e) => {
                    setFields({ ...fields, name: e.currentTarget.value });
                    setWrongName(null);
                  }} />
                )}
              </Field>
            </div>
            {look ? <div className="folder-fields"><LookChoices icon={fields.icon} color={fields.color} focus={false} onChange={(l) => setFields({ ...fields, ...l })} /></div> : null}
            {chosen ? (
              <div className="folder-suggestions" role="radiogroup" aria-label={t('folders.suggest.title')} onKeyDown={(e) => {
                // not every browser goes round from the last choice to the first
                const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
                const all = [...e.currentTarget.querySelectorAll('input')];
                const next = all.at((all.indexOf(e.target as HTMLInputElement) + step) % all.length);
                if (step === 0 || !next) return;
                e.preventDefault();
                next.focus();
                next.click();
              }}>
                {options.map((o) => {
                  const numbersOf = o.key === 'subject' ? wordPreview.numbers : null;
                  const n = o.count ?? numbersOf?.in ?? null;
                  return (
                    <label key={o.key} className="folder-suggestion">
                      <input type="radio" className="visually-hidden" name={`${id}-suggestion`} data-suggestion={o.key} checked={o === chosen} onChange={() => change1({ type: 'replace', draft: o.draft })} />
                      <Icon of={o.icon} />
                      <span className="menu-text"><span dir="auto">{o.title}</span>{o.hint ? <small>{o.hint}</small> : null}</span>
                      {n === null || o.key === 'none' ? null : <span className="folder-suggestion-count">{counted(t, 'folders.suggest.count', n, wordPreview.partial)}</span>}
                      {o === chosen ? <Icon of={check} /> : null}
                    </label>
                  );
                })}
              </div>
            ) : null}
            {conditions}
            {phone ? more : null}
          </div>
          <section className="folder-editor-preview" aria-label={t('folders.preview')}>
            {phone ? <h3>{t('folders.preview')}</h3> : count}
            <PreviewPane preview={preview} definition={shown} isNew={folder === null} accounts={accounts} onRefuse={refuseSender} />
          </section>
          {trouble}
        </form>
      </Dialog>}
      {swapping && here ? (
        <PinSwap pins={pins} beside={`[id="${id}-pin"]`} onClose={() => setSwapping(false)} onChoose={(replaces) => {
          setSwapping(false);
          setPin({ on: true, replaces });
        }} />
      ) : null}
      {leaving || (at === 'away' && dirty) ? (
        <Dialog title={t('folders.unsaved')} role="alertdialog" onClose={stay} actions={(
          <>
            <button type="button" className="btn btn-secondary" data-autofocus="" data-action="folder-keep" onClick={stay}>{t('folders.unsaved.keep')}</button>
            <button type="button" className="btn btn-danger" data-action="folder-discard" onClick={() => {
              flushSync(() => setLeaving(false)); // the focus goes back into the editor first, and from there to what opened it
              onClose();
            }}>{t('folders.close')}</button>
          </>
        )} />
      ) : null}
    </TypedContext>
  );
}
