// SPDX-License-Identifier: AGPL-3.0-only
// Mailbox tree (P11.02, UX-02): the workspace sidebar. Two kinds of entries, never mixed
// (docs/product/smart-boxes.md "Physical mailbox ≠ virtual box", I-07):
//   - Views: computed by ToWhom from the local store (All Inbox; Important, Needs review, Action Required, Awaiting
//     Reply and Possibly missed with a decision model), shown in their own labelled sections, each marked "View";
//   - Mailboxes: one section per active mailbox under its identity, listing the provider's folders under their names on
//     screen (folderNames.ts), each marked "Provider folder" — a provider folder called "Important" stays one.
// Selecting an entry only changes what the list shows; nothing here writes provider state.
// P10.11 (blueprint §4.1, docs/product/smart-boxes.md "Box groups"): the views come in groups — Focus (the views
// above), Smart (one box per taxonomy category, shown once categories are decided: owner decision KR41, ADR-0025),
// Library (Custom boxes, when the host wires it) and System (each mailbox's provider folders). Focus and Smart counts
// come from one store read (`boxCounts`).
// P22.03 (docs/development/live-mvp/p22-design.md): the boxes over all mailboxes come first and without a visible heading,
// the lists that are not made of received mail among them; the views of a decision model follow as "Focus". A mailbox is a button that opens its folders, which
// stay in the page while they are closed. Counts of mail are unread messages, counts of other lists their entries. What the
// eye gets from place and icon (hints, kinds, the meaning of a number) is there as text for screen readers.
// P24.06: Archive, Spam and Trash over all mailboxes stand there too, always (docs/development/folders/p24-shared-boxes.md).
import { type ReactNode, useId } from 'react';
import { AccountDot } from '../../design/controls/Avatar';
import { Icon, type IconShape } from '../../design/Icon';
import { chevronRight, circleAlert, triangleAlert } from '../../design/icons/entry';
import { alarmClock, archive, calendarClock, chevronDown, clock, filePen, folder, inbox, mailX, octagonAlert, send, shieldAlert, star, trash2 } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { ConnectionState } from '../../generated/api';
import {
  type BoxCounts, type InboxCounts, type InboxView, type MailboxAccount, SMART_CATEGORIES, type SmartCategory, categoryView,
} from '../../store/importance';
import { type MailboxFolder, sortFolders } from '../../store/mailboxes';
import { folderIcon } from './MoveMenu';

export type MailboxSelection =
  | { kind: 'view'; view: InboxView }
  | { kind: 'folder'; accountId: string; folderId: string };

export interface TreeView {
  view: InboxView;
  /** Unread Important, review size, unread across provider inboxes. */
  count: number;
}

export interface TreeMailbox {
  accountId: string;
  label: string;
  providerPreset: string;
  connectionState: ConnectionState;
  folders: MailboxFolder[];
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
  /** System group: each mailbox's provider folders. */
  mailboxes: TreeMailbox[];
}

/**
 * The tree of the active mailboxes; folders of mailboxes that are not active are dropped. `actionViews` (P10.07): the
 * Action Required, Awaiting Reply and Possibly missed views, shown when the workspace can correct them (UX-08).
 * Without `classification` (the server sorts no mail, ADR-0030) there is no view that only a decision model fills.
 */
export function buildMailboxTree(
  accounts: readonly MailboxAccount[], folders: readonly MailboxFolder[], counts: InboxCounts | BoxCounts, labels: ReadonlyMap<string, string>,
  classification: boolean, actionViews = false, library: readonly LibraryEntry[] = [],
): MailboxTreeModel {
  const active = new Set(accounts.map((a) => a.accountId));
  const box: Partial<BoxCounts> = counts;
  // All Inbox: from the same read as the other views when the store gave it (P10.11), else the folders' unread.
  const inboxUnread = box.allUnread
    ?? folders.filter((f) => active.has(f.accountId) && f.role === 'inbox').reduce((n, f) => n + f.unread, 0);
  const categories = classification ? box.categories ?? null : null;
  return {
    views: [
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
    mailboxes: accounts.map((a) => ({
      accountId: a.accountId,
      label: labels.get(a.accountId) ?? a.providerPreset,
      providerPreset: a.providerPreset,
      connectionState: a.connectionState,
      folders: sortFolders(folders.filter((f) => f.accountId === a.accountId)),
    })),
  };
}

/** The views that depend on the user or the provider; a decision model fills every other one (ADR-0030). */
const WITHOUT_MODEL: ReadonlySet<InboxView> = new Set(['all', 'starred', 'sent', 'archive', 'junk', 'trash', 'screener', 'screened_out']);
export const needsModel = (view: InboxView): boolean => !WITHOUT_MODEL.has(view);

export const sameSelection = (a: MailboxSelection | null, b: MailboxSelection): boolean =>
  a === null ? false : a.kind === 'view' ? b.kind === 'view' && a.view === b.view
    : b.kind === 'folder' && a.accountId === b.accountId && a.folderId === b.folderId;

const CATEGORY_TITLE = Object.fromEntries(
  SMART_CATEGORIES.map((c: SmartCategory) => [categoryView(c), `mail.box.category.${c}` as MessageKey]),
) as Record<`category_${SmartCategory}`, MessageKey>;

export const VIEW_TITLE: Record<InboxView, MessageKey> = {
  ...CATEGORY_TITLE,
  important: 'mail.unified.important',
  review: 'mail.unified.review',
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
  starred: star, sent: send, archive, junk: octagonAlert, trash: trash2, screener: shieldAlert, screened_out: mailX,
};
/** Above it a count is "99+"; its text for screen readers keeps the number. */
const MOST_SHOWN = 99;

export interface MailboxTreeProps {
  tree: MailboxTreeModel;
  /** Null while a Library entry is open. */
  selected: MailboxSelection | null;
  /** The list shown in the list pane. */
  openEntry?: ListEntry | null;
  /** P22.03: the lists there are, with the number of their entries. "Not sent" and Follow-ups show only while there is one. */
  entries?: Partial<Record<ListEntry, number>>;
  /** P22.03: the mailboxes whose folders show; omitted = the first one. */
  openAccounts?: ReadonlySet<string>;
  onToggleAccount?(accountId: string): void;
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
const NONE: ReadonlySet<string> = new Set();

export function MailboxTree({ tree, selected, openEntry = null, entries = NO_ENTRIES, openAccounts, onToggleAccount, onSelect, onEntry }: MailboxTreeProps) {
  const t = useT();
  const id = useId();
  const opened = openAccounts ?? (tree.mailboxes[0] ? new Set([tree.mailboxes[0].accountId]) : NONE);
  const count = (n: number, kind: string, text: MessageKey = 'mail.unified.unread') => (n > 0 ? (
    <>
      <span className="tree-count" data-count={kind} aria-hidden="true">{n > MOST_SHOWN ? `${MOST_SHOWN}+` : n}</span>
      <span className="visually-hidden">{t(text, { count: n })}</span>
    </>
  ) : null);
  const view = (v: TreeView, hint: string, group?: 'smart') => {
    const kind = group ?? v.view;
    return (
      <li key={v.view}>
        <button type="button" className="tree-item" data-kind="view" data-view={v.view} {...(group ? { 'data-group': group } : {})}
          {...(sameSelection(selected, { kind: 'view', view: v.view }) ? { 'aria-current': 'page' as const } : {})} aria-describedby={hint}
          onClick={() => onSelect({ kind: 'view', view: v.view })}>
          <Icon of={VIEW_ICON[v.view] ?? inbox} />
          <span className="tree-name" title={t(VIEW_TITLE[v.view])}>{t(VIEW_TITLE[v.view])}</span>
          <span className="tree-badge visually-hidden" data-badge="view">{t('mail.tree.viewBadge')}</span>
          {count(v.count, kind, kind === 'review' ? 'mail.unified.reviewCount' : kind === 'screener' ? 'mail.screener.waitingCount' : undefined)}
        </button>
      </li>
    );
  };
  const entry = (e: ListEntry | LibraryEntry, n = 0) => (
    <li key={e}>
      <button type="button" className="tree-item" data-kind="library" data-library={e} {...(e === 'unsent' ? { 'data-tone': 'danger' } : {})}
        {...(openEntry === e ? { 'aria-current': 'page' as const } : {})} onClick={() => onEntry?.(e)}>
        <Icon of={ENTRY_ICON[e]} />
        <span className="tree-name" title={t(ENTRY_TITLE[e])}>{t(ENTRY_TITLE[e])}</span>
        {count(n, e, 'mail.tree.entries')}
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
  const named = (name: InboxView) => tree.views.filter((v) => v.view === name).map((v) => view(v, `${id}-views-hint`));
  return (
    <nav className="mailbox-tree" aria-label={t('mail.tree.label')}>
      {section('views', 'mail.unified.viewsLabel', true, 'mail.tree.viewsHint', (
        <>
          {list('unsent', true)}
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
      {tree.smart.length > 0 ? section('smart', 'mail.tree.smart', false, 'mail.tree.smartHint', tree.smart.map((v) => view(v, `${id}-smart-hint`, 'smart'))) : null}
      {onEntry && tree.library.includes('boxes') ? section('library', 'mail.tree.library.title', false, null, entry('boxes')) : null}
      <h2 className="tree-heading">{t('mail.tree.accounts')}</h2>
      <p className="visually-hidden">{t('mail.tree.mailboxesHint')}</p>
      {tree.mailboxes.map((m, i) => {
        const open = opened.has(m.accountId);
        const unread = m.folders.find((f) => f.role === 'inbox')?.unread ?? 0;
        return (
          <section key={m.accountId} className="tree-section" data-section="mailbox" data-account={m.accountId}
            aria-labelledby={`${id}-mb-${i}`} data-state={m.connectionState}>
            <h3>
              <button type="button" className="tree-mailbox" title={m.label} aria-expanded={open} aria-controls={`${id}-folders-${i}`} onClick={() => onToggleAccount?.(m.accountId)}>
                <AccountDot index={i} />
                <span id={`${id}-mb-${i}`} className="tree-mailbox-name" title={m.label}>{m.label}</span>
                {m.connectionState === 'connected' ? null : (
                  <span className="tree-state"><Icon of={triangleAlert} small /><span className="visually-hidden">{t(`mail.tree.state.${m.connectionState}` as MessageKey)}</span></span>
                )}
                {open ? null : count(unread, 'mailbox')}
                <Icon of={open ? chevronDown : chevronRight} />
              </button>
            </h3>
            <ul className="tree-items" data-level="2" id={`${id}-folders-${i}`} hidden={!open}>
              {m.folders.map((f) => (
                <li key={f.folderId}>
                  <button type="button" className="tree-item" data-kind="folder" data-folder-id={f.folderId} data-role={f.role ?? 'none'} title={f.name}
                    {...(sameSelection(selected, { kind: 'folder', accountId: f.accountId, folderId: f.folderId }) ? { 'aria-current': 'page' as const } : {})}
                    onClick={() => onSelect({ kind: 'folder', accountId: f.accountId, folderId: f.folderId })}>
                    <Icon of={folderIcon(f.role)} />
                    <span className="tree-name" dir="auto" title={f.name}>{f.name}</span>
                    <span className="tree-badge visually-hidden" data-badge="folder">{t('mail.tree.folderBadge')}</span>
                    {count(f.unread, 'folder')}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </nav>
  );
}
