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
// Drafts among them; the views of a decision model follow as "Focus". A mailbox is a button that opens its folders, which
// stay in the page while they are closed. Counts of mail are unread messages, counts of other lists their entries. What the
// eye gets from place and icon (hints, kinds, the meaning of a number) is there as text for screen readers.
import { type ReactNode, useId } from 'react';
import { AccountDot } from '../../design/controls/Avatar';
import { Icon, type IconShape } from '../../design/Icon';
import { chevronRight, triangleAlert } from '../../design/icons/entry';
import { chevronDown, filePen, folder, inbox, mailX, shieldAlert } from '../../design/icons/mail';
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

/** Library entries (P10.11): places beside the mail lists, opened by the host; `drafts` (P21.05) by the workspace. */
export const LIBRARY_ENTRIES = ['drafts', 'boxes'] as const;
export type LibraryEntry = (typeof LIBRARY_ENTRIES)[number];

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
const WITHOUT_MODEL: ReadonlySet<InboxView> = new Set(['all', 'screener', 'screened_out']);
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
  screener: 'mail.screener.title',
  screened_out: 'mail.screener.outTitle',
  action_required: 'mail.action.required',
  awaiting_reply: 'mail.action.awaiting',
  possibly_missed: 'mail.action.missed',
};

const VIEW_ICON: Partial<Record<InboxView, IconShape>> = { screener: shieldAlert, screened_out: mailX };

export interface MailboxTreeProps {
  tree: MailboxTreeModel;
  /** Null while a Library entry is open. */
  selected: MailboxSelection | null;
  /** P21.05: the Library entry shown in the list pane. */
  openEntry?: LibraryEntry | null;
  /** P21.05: unfinished drafts on this device. */
  draftCount?: number;
  /** P22.03: the mailboxes whose folders show; omitted = the first one. */
  openAccounts?: ReadonlySet<string>;
  onToggleAccount?(accountId: string): void;
  onSelect(selection: MailboxSelection): void;
  /** Opens a Library entry (P10.11). */
  onLibrary?(entry: LibraryEntry): void;
}

const LIBRARY_TITLE: Record<LibraryEntry, MessageKey> = { drafts: 'mail.drafts.title', boxes: 'mail.tree.library.boxes' };
const LIBRARY_ICON: Record<LibraryEntry, IconShape> = { drafts: filePen, boxes: folder };
const NONE: ReadonlySet<string> = new Set();

export function MailboxTree({ tree, selected, openEntry = null, draftCount = 0, openAccounts, onToggleAccount, onSelect, onLibrary }: MailboxTreeProps) {
  const t = useT();
  const id = useId();
  const opened = openAccounts ?? (tree.mailboxes[0] ? new Set([tree.mailboxes[0].accountId]) : NONE);
  const count = (n: number, kind: string, text: MessageKey = 'mail.unified.unread') => (n > 0 ? (
    <>
      <span className="tree-count" data-count={kind} aria-hidden="true">{n}</span>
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
          <span className="tree-name">{t(VIEW_TITLE[v.view])}</span>
          <span className="tree-badge visually-hidden" data-badge="view">{t('mail.tree.viewBadge')}</span>
          {count(v.count, kind, kind === 'review' ? 'mail.unified.reviewCount' : kind === 'screener' ? 'mail.screener.waitingCount' : undefined)}
        </button>
      </li>
    );
  };
  const entry = (e: LibraryEntry, n = 0) => (
    <li key={e}>
      <button type="button" className="tree-item" data-kind="library" data-library={e}
        {...(openEntry === e ? { 'aria-current': 'page' as const } : {})} onClick={() => onLibrary?.(e)}>
        <Icon of={LIBRARY_ICON[e]} />
        <span className="tree-name">{t(LIBRARY_TITLE[e])}</span>
        {count(n, e, 'mail.tree.entries')}
      </button>
    </li>
  );
  const section = (name: string, title: MessageKey, hidden: boolean, hint: MessageKey | null, items: ReactNode) => (
    <section className="tree-section" data-section={name} aria-labelledby={`${id}-${name}`}>
      <h2 id={`${id}-${name}`} className={hidden ? 'tree-heading visually-hidden' : 'tree-heading'}>{t(title)}</h2>
      {hint ? <p className="tree-hint visually-hidden" id={`${id}-${name}-hint`}>{t(hint)}</p> : null}
      <ul className="tree-items">{items}</ul>
    </section>
  );
  const library = onLibrary ? tree.library : [];
  const [all, ...rest] = tree.views;
  return (
    <nav className="mailbox-tree" aria-label={t('mail.tree.label')}>
      {section('views', 'mail.unified.viewsLabel', true, 'mail.tree.viewsHint', (
        <>
          {all ? view(all, `${id}-views-hint`) : null}
          {library.includes('drafts') ? entry('drafts', draftCount) : null}
          {rest.map((v) => view(v, `${id}-views-hint`))}
        </>
      ))}
      {tree.focus.length > 0 ? section('focus', 'mail.tree.views', false, 'mail.tree.viewsHint', tree.focus.map((v) => view(v, `${id}-focus-hint`))) : null}
      {tree.smart.length > 0 ? section('smart', 'mail.tree.smart', false, 'mail.tree.smartHint', tree.smart.map((v) => view(v, `${id}-smart-hint`, 'smart'))) : null}
      {library.includes('boxes') ? section('library', 'mail.tree.library.title', false, null, entry('boxes')) : null}
      <h2 className="tree-heading">{t('mail.tree.accounts')}</h2>
      <p className="tree-hint visually-hidden">{t('mail.tree.mailboxesHint')}</p>
      {tree.mailboxes.map((m, i) => {
        const open = opened.has(m.accountId);
        const unread = m.folders.find((f) => f.role === 'inbox')?.unread ?? 0;
        return (
          <section key={m.accountId} className="tree-section" data-section="mailbox" data-account={m.accountId}
            aria-labelledby={`${id}-mb-${i}`} data-state={m.connectionState}>
            <h3>
              <button type="button" className="tree-mailbox" title={m.label} aria-expanded={open} aria-controls={`${id}-folders-${i}`} onClick={() => onToggleAccount?.(m.accountId)}>
                <AccountDot index={i} />
                <span id={`${id}-mb-${i}`} className="tree-mailbox-name">{m.label}</span>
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
                    <span className="tree-name" dir="auto">{f.name}</span>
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
