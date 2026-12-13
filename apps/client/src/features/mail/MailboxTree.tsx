// SPDX-License-Identifier: AGPL-3.0-only
// Mailbox tree (P11.02, UX-02): the workspace sidebar. Two kinds of entries, never mixed
// (docs/product/smart-boxes.md "Physical mailbox ≠ virtual box", I-07):
//   - Views: computed by ToWhom from the local store (Important, Needs review, All Inbox; Action Required, Awaiting
//     Reply and Possibly missed with P10.07), shown in their own labelled
//     section, each marked "View";
//   - Mailboxes: one section per active mailbox under its identity, listing the provider's folders with the provider's
//     own names, each marked "Provider folder" — a provider folder called "Important" stays a provider folder.
// Selecting an entry only changes what the list shows; nothing here writes provider state.
import { useId } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { ConnectionState } from '../../generated/api';
import type { InboxCounts, InboxView, MailboxAccount } from '../../store/importance';
import { type MailboxFolder, sortFolders } from '../../store/mailboxes';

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
  connectionState: ConnectionState;
  folders: MailboxFolder[];
}

export interface MailboxTreeModel {
  views: TreeView[];
  mailboxes: TreeMailbox[];
}

/**
 * The tree of the active mailboxes; folders of mailboxes that are not active are dropped. `actionViews` (P10.07): the
 * Action Required, Awaiting Reply and Possibly missed views, shown when the workspace can correct them (UX-08).
 */
export function buildMailboxTree(
  accounts: readonly MailboxAccount[], folders: readonly MailboxFolder[], counts: InboxCounts, labels: ReadonlyMap<string, string>,
  actionViews = false,
): MailboxTreeModel {
  const active = new Set(accounts.map((a) => a.accountId));
  const inboxUnread = folders.filter((f) => active.has(f.accountId) && f.role === 'inbox').reduce((n, f) => n + f.unread, 0);
  return {
    views: [
      { view: 'important', count: counts.importantUnread },
      { view: 'review', count: counts.review },
      ...(actionViews ? [
        { view: 'action_required' as const, count: 0 },
        { view: 'awaiting_reply' as const, count: 0 },
        { view: 'possibly_missed' as const, count: 0 },
      ] : []),
      { view: 'all', count: inboxUnread },
      // P10.06: the Screener views exist while the Screener is on (the store then counts the waiting mail)
      ...(counts.screener === undefined ? [] : [
        { view: 'screener' as const, count: counts.screener },
        { view: 'screened_out' as const, count: 0 },
      ]),
    ],
    mailboxes: accounts.map((a) => ({
      accountId: a.accountId,
      label: labels.get(a.accountId) ?? a.providerPreset,
      connectionState: a.connectionState,
      folders: sortFolders(folders.filter((f) => f.accountId === a.accountId)),
    })),
  };
}

export const sameSelection = (a: MailboxSelection, b: MailboxSelection): boolean =>
  a.kind === 'view' ? b.kind === 'view' && a.view === b.view
    : b.kind === 'folder' && a.accountId === b.accountId && a.folderId === b.folderId;

export const VIEW_TITLE: Record<InboxView, MessageKey> = {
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
  selected: MailboxSelection;
  onSelect(selection: MailboxSelection): void;
}

export function MailboxTree({ tree, selected, onSelect }: MailboxTreeProps) {
  const t = useT();
  const id = useId();
  const label = (n: number, kind: string) => kind === 'review' ? t('mail.unified.reviewCount', { count: n })
    : kind === 'screener' ? t('mail.screener.waitingCount', { count: n }) : t('mail.unified.unread', { count: n });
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
