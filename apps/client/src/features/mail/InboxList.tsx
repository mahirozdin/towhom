// SPDX-License-Identifier: AGPL-3.0-only
// Inbox list (P6.07): a virtualized, cursor-paged list of Worker DTOs (StoredMessage from MessagePager). Only the
// visible window is in the DOM; reaching the end of the loaded rows asks the pager for the next page.
// P11.01: the Unified Inbox adds the mailbox of each row, its importance state and a per-row control beside the row
// button ("Why important?"); the plain per-account list passes none of them.
// P11.06: an optional selection checkbox per row and a "Starred" marker on flagged rows.
import { type ReactNode, type UIEvent, useEffect, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import type { PagerState } from '../../store/mailbox';
import { shouldLoadMore, visibleRange } from './virtualList';

export const ROW_HEIGHT = 64;

export interface InboxListProps {
  state: PagerState;
  selectedId: string | null;
  onOpen(message: StoredMessage): void;
  onLoadMore(): void;
  /** Initial viewport height (px) before the element is measured; tests render with it. */
  viewportHeight?: number;
  /** Mailbox label of a row (Unified Inbox); omitted = no mailbox shown. */
  accountLabel?(accountId: string): string;
  /** Shows the importance state of review rows (needs review / not classified yet). */
  showImportance?: boolean;
  /** A control rendered next to each row button (outside it: buttons do not nest). */
  rowAside?(message: StoredMessage): ReactNode;
  /** Text when the list is empty (default: the plain inbox text). */
  emptyText?: string;
  /** P11.06: a checkbox before each row selects it for a batch action (omitted = no selection). */
  selection?: { selected: ReadonlySet<string>; onToggle(message: StoredMessage): void };
  /** P11.07: a short marker of where a row came from (search results the server added); null = none. */
  rowBadge?(message: StoredMessage): string | null;
}

export function InboxList({
  state, selectedId, onOpen, onLoadMore, viewportHeight = 640, accountLabel, showImportance = false, rowAside, emptyText, selection, rowBadge,
}: InboxListProps) {
  const t = useT();
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(viewportHeight);
  const range = visibleRange({ count: state.items.length, rowHeight: ROW_HEIGHT, viewportHeight: height, scrollTop });
  const wantMore = shouldLoadMore(range, state.items.length, state.hasMore, state.loading || state.error);
  useEffect(() => {
    if (wantMore) onLoadMore();
  }, [wantMore, onLoadMore]);
  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
    setHeight(e.currentTarget.clientHeight || viewportHeight);
  };
  if (state.items.length === 0 && !state.loading && !state.hasMore) {
    return <p className="inbox-empty" data-inbox="empty">{emptyText ?? t('mail.inbox.empty')}</p>;
  }
  return (
    <div className="inbox" data-inbox={state.loading ? 'loading' : 'ready'} aria-busy={state.loading} onScroll={onScroll}
      style={{ overflowY: 'auto', height: '100%' }}>
      <ul aria-label={t('mail.inbox.label')} style={{ position: 'relative', height: range.total, margin: 0, padding: 0, listStyle: 'none' }}>
        {state.items.slice(range.start, range.end).map((m, i) => {
          const index = range.start + i;
          const sender = m.envelope?.sender || t('mail.message.noSender');
          const subject = m.envelope?.subject || t('mail.message.noSubject');
          const badge = rowBadge ? rowBadge(m) : null;
          return (
            <li key={m.messageId} aria-setsize={state.hasMore ? -1 : state.items.length} aria-posinset={index + 1}
              style={{ position: 'absolute', top: index * ROW_HEIGHT, height: ROW_HEIGHT, left: 0, right: 0, display: 'flex', alignItems: 'center' }}>
              {selection ? (
                <input type="checkbox" className="inbox-select" data-select={m.messageId} checked={selection.selected.has(m.messageId)}
                  aria-label={t('mail.actions.select', { subject })} onChange={() => selection.onToggle(m)} />
              ) : null}
              <button type="button" className="inbox-row" style={{ flex: '1 1 auto', minWidth: 0 }} data-message-id={m.messageId} data-unread={!m.flags.seen}
                data-pending={m.pending} data-flagged={m.flags.flagged} data-account={m.accountId} data-importance={m.importance.decision}
                aria-current={m.messageId === selectedId} onClick={() => onOpen(m)}>
                {accountLabel ? <span className="inbox-account">{accountLabel(m.accountId)}</span> : null}
                {badge ? <span className="inbox-source" data-source="server">{badge}</span> : null}
                <span className="inbox-sender">{sender}</span>
                <span className="inbox-subject">{subject}</span>
                {m.envelope?.snippet ? <span className="inbox-snippet">{m.envelope.snippet}</span> : null}
                {m.flags.flagged ? <span className="inbox-star">{t('mail.message.starred')}</span> : null}
                {m.pending ? <span className="inbox-pending">{t('mail.message.pending')}</span> : null}
                {showImportance && (m.importance.decision === 'needs_review' || m.importance.decision === 'pending') ? (
                  <span className="inbox-importance">{t(`mail.importance.${m.importance.decision}`)}</span>
                ) : null}
              </button>
              {rowAside ? rowAside(m) : null}
            </li>
          );
        })}
      </ul>
      {state.loading ? <p role="status">{t('mail.inbox.loading')}</p> : null}
      {state.error ? <p role="alert">{t('mail.inbox.error')}</p> : null}
    </div>
  );
}
