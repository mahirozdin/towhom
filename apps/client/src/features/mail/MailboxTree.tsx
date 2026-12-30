// SPDX-License-Identifier: AGPL-3.0-only
// Mailbox tree (P11.02, UX-02): the workspace sidebar. Two kinds of entries, never mixed
// (docs/product/smart-boxes.md "Physical mailbox ≠ virtual box", I-07):
//   - Views: computed by ToWhom from the local store (Primary, All Inbox; Important, Needs review, Action Required, Awaiting
//     Reply and Possibly missed with a decision model), shown in their own labelled sections, each marked "View";
//   - Provider folders: one row for the folders of the same role or path over all mailboxes (`groupFolders`, P24.03), each
//     marked "Provider folder" — a provider folder called "Important" stays one.
// Selecting an entry only changes what the list shows; nothing here writes provider state.
// P10.11 (blueprint §4.1, docs/product/smart-boxes.md "Box groups"): the views come in groups — Focus (the views
// above), Smart (one box per taxonomy category, shown once categories are decided: owner decision KR41, ADR-0025),
// Library (Custom boxes, when the host wires it) and System (the provider folders). Focus and Smart counts
// come from one store read (`boxCounts`).
// P22.03 (docs/development/live-mvp/p22-design.md): the boxes over all mailboxes come first and without a visible heading,
// the lists that are not made of received mail among them; the views of a decision model follow as "Focus". Counts of mail are unread messages, counts of other lists their entries. What the
// eye gets from place and icon (hints, kinds, the meaning of a number) is there as text for screen readers.
// P24.06: Archive, Spam and Trash over all mailboxes stand there too, always (docs/development/folders/p24-shared-boxes.md).
// P25.07: "Folders", the user's own (features/folders/FolderList.tsx), stand before those of the accounts.
// P26.01: Primary, the inbox without what pinned folders took or the user moved away, stands first.
// P26.08: a row is its own component, because messages can be dropped on it: a drag then draws only the rows it concerns, not the tree.
// P24.07: "Folders in your accounts" folds; at the end each account is one row that says how it is connected and holds no folders.
import { type ReactNode, useId } from 'react';
import { AccountDot } from '../../design/controls/Avatar';
import { useTooltip } from '../../design/controls/tooltip';
import { Icon, type IconShape } from '../../design/Icon';
import { chevronRight, circleAlert, triangleAlert } from '../../design/icons/entry';
import { alarmClock, archive, calendarClock, chevronDown, clock, filePen, folder, inbox, mail, mailX, octagonAlert, send, shieldAlert, star, trash2 } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { ConnectionState, FolderRole } from '../../generated/api';
import { type FolderGroup, groupFolders } from '../../store/folderGroups';
import {
  type BoxCounts, type InboxCounts, type InboxView, type MailboxAccount, SMART_CATEGORIES, type SmartCategory, categoryView,
} from '../../store/importance';
import type { MailboxFolder } from '../../store/mailboxes';
import { FolderList, type TreeFolder } from '../folders/FolderList';
import type { FolderCommands } from '../folders/folderMenu';
import { dropText } from '../folders/DragCard';
import { dropProps, useDrop } from '../folders/dragStore';
import { groupTarget, viewTarget } from '../folders/dropTargets';
import { folderIcon } from './MoveMenu';
import { useSyncHealth } from './SyncHealth';
import { TreeCount } from './TreeCount';

export type MailboxSelection =
  | { kind: 'view'; view: InboxView }
  /** Provider folders that are one row (`FolderGroup.key`). */
  | { kind: 'group'; key: string }
  /** One of the user's own folders (P25.07). */
  | { kind: 'user-folder'; folderId: string };

export interface TreeView {
  view: InboxView;
  /** Unread Important, review size, unread across provider inboxes. */
  count: number;
}

export interface TreeAccount {
  accountId: string;
  label: string;
  connectionState: ConnectionState;
}

/** Library entries (P10.11) the host wires: `drafts` is a list of the workspace (P21.05), `boxes` a screen of the host. */
export const LIBRARY_ENTRIES = ['drafts', 'boxes'] as const;
export type LibraryEntry = (typeof LIBRARY_ENTRIES)[number];
/** Lists of the list pane that are not made of received mail (P22.03). */
export type ListEntry = 'unsent' | 'snoozed' | 'drafts' | 'scheduled' | 'followups';

export interface MailboxTreeModel {
  /** The boxes over all mailboxes. */
  views: TreeView[];
  /** Focus group: what only a decision model fills; empty without one. */
  focus: TreeView[];
  /** Smart group: one box per category with its unread count; empty while no categories are decided. */
  smart: TreeView[];
  /** Library group: the entries the host wired. */
  library: LibraryEntry[];
  /** The user's own folders (P25.07); null = they are not read yet, or the server keeps none. */
  own: readonly TreeFolder[] | null;
  /** System group: the provider folders that no box over all mailboxes shows. */
  groups: FolderGroup[];
  accounts: TreeAccount[];
}

/**
 * The tree of the active mailboxes; folders of mailboxes that are not active are dropped. `actionViews` (P10.07): the
 * Action Required, Awaiting Reply and Possibly missed views, shown when the workspace can correct them (UX-08).
 * Without `classification` (the server sorts no mail, ADR-0030) there is no view that only a decision model fills.
 * `roleNames`: how the rows of provider folders with a role are called. `own`: the user's own folders, in their order.
 */
export function buildMailboxTree(
  accounts: readonly MailboxAccount[], folders: readonly MailboxFolder[], counts: InboxCounts | BoxCounts, labels: ReadonlyMap<string, string>,
  classification: boolean, actionViews = false, library: readonly LibraryEntry[] = [],
  roleNames: Partial<Record<FolderRole, string>> = {}, own: readonly TreeFolder[] | null = null,
): MailboxTreeModel {
  const active = new Set(accounts.map((a) => a.accountId));
  const label = (a: MailboxAccount) => labels.get(a.accountId) ?? a.providerPreset;
  const box: Partial<BoxCounts> = counts;
  // All Inbox: from the same read as the other views when the store gave it (P10.11), else the folders' unread.
  const inboxUnread = box.allUnread
    ?? folders.filter((f) => active.has(f.accountId) && f.role === 'inbox').reduce((n, f) => n + f.unread, 0);
  const categories = classification ? box.categories ?? null : null;
  return {
    views: [
      { view: 'primary', count: box.primaryUnread ?? 0 },
      { view: 'all', count: inboxUnread },
      // P22.03: over every mailbox; they have no count
      { view: 'starred', count: 0 },
      { view: 'sent', count: 0 },
      // P24.06: over every mailbox too, there also without such a folder
      { view: 'archive', count: box.archiveUnread ?? 0 },
      { view: 'junk', count: box.junkUnread ?? 0 },
      { view: 'trash', count: box.trashUnread ?? 0 },
      // P10.06: the Screener views exist while the Screener is on (the store then counts the waiting mail)
      ...(counts.screener === undefined ? [] : [
        { view: 'screener' as const, count: counts.screener },
        { view: 'screened_out' as const, count: 0 },
      ]),
    ],
    focus: classification ? [
      { view: 'important', count: counts.importantUnread },
      { view: 'review', count: counts.review },
      ...(actionViews ? [
        { view: 'action_required' as const, count: box.actionRequired ?? 0 },
        { view: 'awaiting_reply' as const, count: box.awaitingReply ?? 0 },
        { view: 'possibly_missed' as const, count: box.possiblyMissed ?? 0 },
      ] : []),
    ] : [],
    smart: categories === null ? [] : SMART_CATEGORIES.map((c) => ({ view: categoryView(c), count: categories[c] })),
    library: LIBRARY_ENTRIES.filter((e) => library.includes(e)),
    own,
    groups: groupFolders(folders, accounts.map((a) => ({ accountId: a.accountId, address: label(a) })), roleNames),
    accounts: accounts.map((a) => ({ accountId: a.accountId, label: label(a), connectionState: a.connectionState })),
  };
}

/** The views that depend on the user or the provider; a decision model fills every other one (ADR-0030). */
const WITHOUT_MODEL: ReadonlySet<InboxView> = new Set(['primary', 'all', 'starred', 'sent', 'archive', 'junk', 'trash', 'screener', 'screened_out']);
export const needsModel = (view: InboxView): boolean => !WITHOUT_MODEL.has(view);

export const sameSelection = (a: MailboxSelection | null, b: MailboxSelection): boolean =>
  a === null ? false : a.kind === 'view' ? b.kind === 'view' && a.view === b.view
    : a.kind === 'group' ? b.kind === 'group' && a.key === b.key : b.kind === 'user-folder' && a.folderId === b.folderId;

const CATEGORY_TITLE = Object.fromEntries(
  SMART_CATEGORIES.map((c: SmartCategory) => [categoryView(c), `mail.box.category.${c}` as MessageKey]),
) as Record<`category_${SmartCategory}`, MessageKey>;

export const VIEW_TITLE: Record<InboxView, MessageKey> = {
  ...CATEGORY_TITLE,
  important: 'mail.unified.important',
  review: 'mail.unified.review',
  primary: 'mail.tree.primary',
  all: 'mail.tree.all',
  starred: 'mail.tree.starred',
  sent: 'mail.tree.sent',
  archive: 'mail.folder.role.archive',
  junk: 'mail.folder.role.junk',
  trash: 'mail.folder.role.trash',
  screener: 'mail.screener.title',
  screened_out: 'mail.screener.outTitle',
  action_required: 'mail.action.required',
  awaiting_reply: 'mail.action.awaiting',
  possibly_missed: 'mail.action.missed',
};

export const VIEW_ICON: Partial<Record<InboxView, IconShape>> = {
  primary: inbox, all: mail, starred: star, sent: send, archive, junk: octagonAlert, trash: trash2, screener: shieldAlert, screened_out: mailX,
};

export interface MailboxTreeProps {
  tree: MailboxTreeModel;
  /** Null while a Library entry is open. */
  selected: MailboxSelection | null;
  /** The list shown in the list pane. */
  openEntry?: ListEntry | null;
  /** P22.03: the lists there are, with the number of their entries. "Not sent" and Follow-ups show only while there is one. */
  entries?: Partial<Record<ListEntry, number>>;
  /** The provider folders show; else only their heading (P24.07). */
  foldersOpen?: boolean;
  onToggleFolders?(): void;
  /** P25.07: what can be done with the user's own folders; omitted = they have no section. */
  folderCommands?: FolderCommands | undefined;
  onSelect(selection: MailboxSelection): void;
  /** Opens a list or a Library entry (P10.11). */
  onEntry?(entry: ListEntry | LibraryEntry): void;
}

export const ENTRY_TITLE: Record<ListEntry | LibraryEntry, MessageKey> = {
  unsent: 'mail.tree.unsent', snoozed: 'mail.tree.snoozed', drafts: 'mail.drafts.title', scheduled: 'mail.tree.scheduled', followups: 'mail.tree.followups',
  boxes: 'mail.tree.library.boxes',
};
const ENTRY_ICON: Record<ListEntry | LibraryEntry, IconShape> = {
  unsent: circleAlert, snoozed: alarmClock, drafts: filePen, scheduled: calendarClock, followups: clock, boxes: folder,
};
const NO_ENTRIES: Partial<Record<ListEntry, number>> = {};

/** One row of provider folders. `scope` says in which mailboxes they are: in the title, and as a tooltip for the focus of the keyboard. */
function GroupRow({ group, scope, current, onOpen }: { group: FolderGroup; scope: string | null; current: boolean; onOpen(): void }) {
  const t = useT();
  const id = useId();
  const { shown, hide, onFocus } = useTooltip();
  const target = groupTarget(group.key);
  const drop = useDrop(target, 'tree');
  const only = group.members.length === 1 ? group.members[0] : undefined;
  return (
    <li className="tree-group" {...(scope === null ? {} : { onFocus, onBlur: hide })}>
      <button type="button" className="tree-item" data-kind="group" data-folder-key={group.key} data-role={group.role ?? 'none'} {...(only ? { 'data-folder-id': only.folderId } : {})} {...dropProps(target, 'tree', drop)}
        title={scope === null ? group.name : `${group.name}\n${scope}`} {...(scope === null ? {} : { 'aria-describedby': id })} {...(current ? { 'aria-current': 'page' as const } : {})}
        onClick={() => {
          hide();
          onOpen();
        }}>
        <Icon of={folderIcon(group.role)} />
        <span className="tree-name" dir="auto">{drop === 'over' ? dropText(t, group.name) : group.name}</span>
        <span className="tree-badge visually-hidden" data-badge="folder">{t('mail.tree.folderBadge')}</span>
        <TreeCount n={group.unread} kind="folder" />
      </button>
      {scope === null ? null : <span id={id} {...(shown ? { className: 'tooltip tooltip-up tree-tip', role: 'tooltip' } : { className: 'visually-hidden' })}>{scope}</span>}
    </li>
  );
}

/** One view. */
function ViewRow({ v, hint, smart, current, onOpen }: { v: TreeView; hint: string; smart: boolean; current: boolean; onOpen(): void }) {
  const t = useT();
  const target = viewTarget(v.view);
  const drop = useDrop(target, 'tree');
  const kind = smart ? 'smart' : v.view;
  const name = t(VIEW_TITLE[v.view]);
  return (
    <li>
      <button type="button" className="tree-item" data-kind="view" data-view={v.view} {...(smart ? { 'data-group': 'smart' } : {})} {...dropProps(target, 'tree', drop)}
        {...(current ? { 'aria-current': 'page' as const } : {})} aria-describedby={hint} onClick={onOpen}>
        <Icon of={VIEW_ICON[v.view] ?? inbox} />
        <span className="tree-name" title={name}>{drop === 'over' ? dropText(t, v.view === 'primary' ? null : name) : name}</span>
        <span className="tree-badge visually-hidden" data-badge="view">{t('mail.tree.viewBadge')}</span>
        <TreeCount n={v.count} kind={kind} text={kind === 'review' ? 'mail.unified.reviewCount' : kind === 'screener' ? 'mail.screener.waitingCount' : undefined} />
      </button>
    </li>
  );
}

/** One row per mailbox: its address and how it is connected. It opens the details of the sync while there are any to show. */
function AccountRows({ accounts }: { accounts: readonly TreeAccount[] }) {
  const t = useT();
  const health = useSyncHealth();
  return accounts.map((a, i) => {
    const fine = a.connectionState === 'connected';
    const row = (
      <>
        <AccountDot index={i} />
        <span className="account-text">
          <span className="tree-mailbox-name" dir="auto" title={a.label}>{a.label}</span>{' '}
          <span className={fine ? 'tree-state visually-hidden' : 'tree-state'}>
            {fine || a.connectionState === 'pending' ? null : <Icon of={triangleAlert} small />}
            <span>{t(`mail.tree.state.${a.connectionState}` as MessageKey)}</span>
          </span>
        </span>
      </>
    );
    return (
      <li key={a.accountId} data-account={a.accountId} data-state={a.connectionState}>
        {health?.view ? <button type="button" className="account-row" aria-haspopup="dialog" title={t('mail.health.showDetails')} onClick={health.openDetails}>{row}</button>
          : <div className="account-row">{row}</div>}
      </li>
    );
  });
}

export function MailboxTree({ tree, selected, openEntry = null, entries = NO_ENTRIES, foldersOpen = true, onToggleFolders, folderCommands, onSelect, onEntry }: MailboxTreeProps) {
  const t = useT();
  const id = useId();
  const view = (v: TreeView, hint: string, smart = false) => (
    <ViewRow key={v.view} v={v} hint={hint} smart={smart} current={sameSelection(selected, { kind: 'view', view: v.view })} onOpen={() => onSelect({ kind: 'view', view: v.view })} />
  );
  const entry = (e: ListEntry | LibraryEntry, n = 0) => (
    <li key={e}>
      <button type="button" className="tree-item" data-kind="library" data-library={e} {...(e === 'unsent' ? { 'data-tone': 'danger' } : {})}
        {...(openEntry === e ? { 'aria-current': 'page' as const } : {})} onClick={() => onEntry?.(e)}>
        <Icon of={ENTRY_ICON[e]} />
        <span className="tree-name" title={t(ENTRY_TITLE[e])}>{t(ENTRY_TITLE[e])}</span>
        <TreeCount n={n} kind={e} text="mail.tree.entries" />
      </button>
    </li>
  );
  const section = (name: string, title: MessageKey, hidden: boolean, hint: MessageKey | null, items: ReactNode) => (
    <section className="tree-section" data-section={name} aria-labelledby={`${id}-${name}`}>
      <h2 id={`${id}-${name}`} className={hidden ? 'tree-heading visually-hidden' : 'tree-heading'}>{t(title)}</h2>
      {hint ? <p className="visually-hidden" id={`${id}-${name}-hint`}>{t(hint)}</p> : null}
      <ul className="tree-items">{items}</ul>
    </section>
  );
  /** A list the workspace has; one that comes and goes shows while it holds something or is open. */
  const list = (e: ListEntry, passing = false) => {
    const n = entries[e];
    return onEntry === undefined || n === undefined || (passing && n === 0 && openEntry !== e) ? null : entry(e, n);
  };
  const address = new Map(tree.accounts.map((a) => [a.accountId, a.label]));
  /** With one mailbox there is nothing to tell. */
  const scope = (g: FolderGroup) => (tree.accounts.length > 1 ? t('mail.tree.folderIn', { accounts: g.members.map((m) => address.get(m.accountId)).join(', ') }) : null);
  const named = (name: InboxView) => tree.views.filter((v) => v.view === name).map((v) => view(v, `${id}-views-hint`));
  return (
    <nav className="mailbox-tree" aria-label={t('mail.tree.label')}>
      {section('views', 'mail.unified.viewsLabel', true, 'mail.tree.viewsHint', (
        <>
          {list('unsent', true)}
          {named('primary')}
          {named('all')}
          {named('starred')}
          {list('snoozed')}
          {list('drafts')}
          {named('sent')}
          {list('scheduled')}
          {list('followups', true)}
          {named('archive')}
          {named('junk')}
          {named('trash')}
          {named('screener')}
          {named('screened_out')}
        </>
      ))}
      {tree.focus.length > 0 ? section('focus', 'mail.tree.views', false, 'mail.tree.viewsHint', tree.focus.map((v) => view(v, `${id}-focus-hint`))) : null}
      {tree.smart.length > 0 ? section('smart', 'mail.tree.smart', false, 'mail.tree.smartHint', tree.smart.map((v) => view(v, `${id}-smart-hint`, true))) : null}
      {onEntry && tree.library.includes('boxes') ? section('library', 'mail.tree.library.title', false, null, entry('boxes')) : null}
      {folderCommands && tree.own ? (
        <FolderList folders={tree.own} currentId={selected?.kind === 'user-folder' ? selected.folderId : null} commands={folderCommands} onOpen={(folderId) => onSelect({ kind: 'user-folder', folderId })} />
      ) : null}
      {tree.groups.length > 0 ? (
        <section className="tree-section" data-section="provider-folders" aria-labelledby={`${id}-folders`}>
          <h2>
            <button type="button" className="tree-heading tree-fold" id={`${id}-folders`} aria-expanded={foldersOpen} aria-controls={`${id}-folders-list`} onClick={onToggleFolders}>
              <span>{t('mail.tree.providerFolders')}</span><Icon of={foldersOpen ? chevronDown : chevronRight} small />
            </button>
          </h2>
          <p className="visually-hidden">{t('mail.tree.mailboxesHint')}</p>
          <ul className="tree-items" id={`${id}-folders-list`} hidden={!foldersOpen}>
            {tree.groups.map((g) => (
              <GroupRow key={g.key} group={g} scope={scope(g)} current={sameSelection(selected, { kind: 'group', key: g.key })} onOpen={() => onSelect({ kind: 'group', key: g.key })} />
            ))}
          </ul>
        </section>
      ) : null}
      {tree.accounts.length > 0 ? section('accounts', 'mail.tree.accounts', false, null, <AccountRows accounts={tree.accounts} />) : null}
    </nav>
  );
}
