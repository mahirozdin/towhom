// SPDX-License-Identifier: AGPL-3.0-only
// Mailbox tree (P11.02, UX-02): the workspace sidebar. Two kinds of entries, never mixed
// (docs/product/smart-boxes.md "Physical mailbox ≠ virtual box", I-07):
//   - Views: computed by ToWhom from the local store (Important, Needs review, All Inbox; Action Required, Awaiting
//     Reply and Possibly missed with P10.07), shown in their own labelled
//     section, each marked "View";
//   - Mailboxes: one section per active mailbox under its identity, listing the provider's folders under their names on
//     screen (folderNames.ts), each marked "Provider folder" — a provider folder called "Important" stays one.
// Selecting an entry only changes what the list shows; nothing here writes provider state.
// P10.11 (blueprint §4.1, docs/product/smart-boxes.md "Box groups"): the views come in groups — Focus (the views
// above), Smart (one box per taxonomy category, shown once categories are decided: owner decision KR41, ADR-0025),
// Library (Custom boxes, when the host wires it) and System (each mailbox's provider folders). Focus and Smart counts
// come from one store read (`boxCounts`).
// P20.13: a mailbox whose provider refused the sign-in offers "Reconnect" under its name (features/mailboxes).
import { useId } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { ConnectionState } from '../../generated/api';
import {
  type BoxCounts, type InboxCounts, type InboxView, type MailboxAccount, SMART_CATEGORIES, type SmartCategory, categoryView,
} from '../../store/importance';
import { type MailboxFolder, sortFolders } from '../../store/mailboxes';
import { ReconnectMailbox } from '../mailboxes/ReconnectMailbox';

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
  /** Focus group. */
  views: TreeView[];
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
      ...(classification ? [
        { view: 'important' as const, count: counts.importantUnread },
        { view: 'review' as const, count: counts.review },
      ] : []),
      ...(classification && actionViews ? [
        { view: 'action_required' as const, count: box.actionRequired ?? 0 },
        { view: 'awaiting_reply' as const, count: box.awaitingReply ?? 0 },
        { view: 'possibly_missed' as const, count: box.possiblyMissed ?? 0 },
      ] : []),
      { view: 'all', count: inboxUnread },
      // P10.06: the Screener views exist while the Screener is on (the store then counts the waiting mail)
      ...(counts.screener === undefined ? [] : [
        { view: 'screener' as const, count: counts.screener },
        { view: 'screened_out' as const, count: 0 },
      ]),
    ],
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

export interface MailboxTreeProps {
  tree: MailboxTreeModel;
  /** Null while a Library entry is open. */
  selected: MailboxSelection | null;
  /** P21.05: the Library entry shown in the list pane. */
  openEntry?: LibraryEntry | null;
  /** P21.05: unfinished drafts on this device. */
  draftCount?: number;
  onSelect(selection: MailboxSelection): void;
  /** Opens a Library entry (P10.11). */
  onLibrary?(entry: LibraryEntry): void;
}

const LIBRARY_TITLE: Record<LibraryEntry, MessageKey> = { drafts: 'mail.drafts.title', boxes: 'mail.tree.library.boxes' };

export function MailboxTree({ tree, selected, openEntry = null, draftCount = 0, onSelect, onLibrary }: MailboxTreeProps) {
  const t = useT();
  const id = useId();
  const label = (n: number, kind: string) => kind === 'review' ? t('mail.unified.reviewCount', { count: n })
    : kind === 'screener' ? t('mail.screener.waitingCount', { count: n })
      : kind === 'drafts' ? t('mail.drafts.count', { count: n }) : t('mail.unified.unread', { count: n });
  const count = (n: number, kind: string) => n > 0 ? (
    <span className="tree-count" data-count={kind} aria-label={label(n, kind)}>{n}</span>
  ) : null;
  return (
    <nav className="mailbox-tree" aria-label={t('mail.tree.label')}>
      <section className="tree-section" data-section="views" aria-labelledby={`${id}-views`}>
        <h2 id={`${id}-views`} className="tree-heading">{t('mail.tree.views')}</h2>
        <p className="tree-hint" id={`${id}-views-hint`}>{t('mail.tree.viewsHint')}</p>
        <ul className="tree-items">
          {tree.views.map((v) => {
            const current = sameSelection(selected, { kind: 'view', view: v.view });
            return (
              <li key={v.view}>
                <button type="button" className="tree-item" data-kind="view" data-view={v.view}
                  {...(current ? { 'aria-current': 'page' as const } : {})} aria-describedby={`${id}-views-hint`}
                  onClick={() => onSelect({ kind: 'view', view: v.view })}>
                  <span className="tree-name">{t(VIEW_TITLE[v.view])}</span>
                  <span className="tree-badge" data-badge="view">{t('mail.tree.viewBadge')}</span>
                  {count(v.count, v.view)}
                </button>
              </li>
            );
          })}
        </ul>
      </section>
      {tree.smart.length > 0 ? (
        <section className="tree-section" data-section="smart" aria-labelledby={`${id}-smart`}>
          <h2 id={`${id}-smart`} className="tree-heading">{t('mail.tree.smart')}</h2>
          <p className="tree-hint" id={`${id}-smart-hint`}>{t('mail.tree.smartHint')}</p>
          <ul className="tree-items">
            {tree.smart.map((v) => {
              const current = sameSelection(selected, { kind: 'view', view: v.view });
              return (
                <li key={v.view}>
                  <button type="button" className="tree-item" data-kind="view" data-view={v.view} data-group="smart"
                    {...(current ? { 'aria-current': 'page' as const } : {})} aria-describedby={`${id}-smart-hint`}
                    onClick={() => onSelect({ kind: 'view', view: v.view })}>
                    <span className="tree-name">{t(VIEW_TITLE[v.view])}</span>
                    <span className="tree-badge" data-badge="view">{t('mail.tree.viewBadge')}</span>
                    {count(v.count, 'smart')}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {tree.library.length > 0 && onLibrary ? (
        <section className="tree-section" data-section="library" aria-labelledby={`${id}-library`}>
          <h2 id={`${id}-library`} className="tree-heading">{t('mail.tree.library.title')}</h2>
          <ul className="tree-items">
            {tree.library.map((e) => (
              <li key={e}>
                <button type="button" className="tree-item" data-kind="library" data-library={e}
                  {...(openEntry === e ? { 'aria-current': 'page' as const } : {})} onClick={() => onLibrary(e)}>
                  <span className="tree-name">{t(LIBRARY_TITLE[e])}</span>
                  {e === 'drafts' ? count(draftCount, 'drafts') : null}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <h2 className="tree-heading tree-group">{t('mail.tree.mailboxes')}</h2>
      <p className="tree-hint">{t('mail.tree.mailboxesHint')}</p>
      {tree.mailboxes.map((m, i) => (
        <section key={m.accountId} className="tree-section" data-section="mailbox" data-account={m.accountId}
          aria-labelledby={`${id}-mb-${i}`} data-state={m.connectionState}>
          <h3 id={`${id}-mb-${i}`} className="tree-mailbox">
            <span className="tree-mailbox-name">{m.label}</span>
            {m.connectionState === 'connected' ? null : (
              <span className="tree-state">{t(`mail.tree.state.${m.connectionState}` as MessageKey)}</span>
            )}
          </h3>
          <ReconnectMailbox accountId={m.accountId} providerPreset={m.providerPreset} state={m.connectionState} />
          <ul className="tree-items">
            {m.folders.map((f) => {
              const current = sameSelection(selected, { kind: 'folder', accountId: f.accountId, folderId: f.folderId });
              return (
                <li key={f.folderId}>
                  <button type="button" className="tree-item" data-kind="folder" data-folder-id={f.folderId} data-role={f.role ?? 'none'}
                    {...(current ? { 'aria-current': 'page' as const } : {})}
                    onClick={() => onSelect({ kind: 'folder', accountId: f.accountId, folderId: f.folderId })}>
                    <span className="tree-name" dir="auto">{f.name}</span>
                    <span className="tree-badge" data-badge="folder">{t('mail.tree.folderBadge')}</span>
                    {count(f.unread, 'folder')}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </nav>
  );
}
