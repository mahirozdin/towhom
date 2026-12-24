// SPDX-License-Identifier: AGPL-3.0-only
// Inbox list (P6.07): a virtualized, cursor-paged list of Worker DTOs (StoredMessage from MessagePager). Only the
// visible window is in the DOM; reaching the end of the loaded rows asks the pager for the next page.
// P11.01: the Unified Inbox adds the mailbox of each row, its importance state and a per-row control beside the row
// button ("Why important?"); the plain per-account list passes none of them.
// P11.06: an optional selection checkbox per row and a "Starred" marker on flagged rows.
import { type ReactNode, type UIEvent, memo, useEffect, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import type { PagerState } from '../../store/mailbox';
import { InboxRowView, ROW_HEIGHT } from './InboxRow';
import { shouldLoadMore, visibleRange } from './virtualList';

export { ROW_HEIGHT };
/** A row renders again only when its own props change: pass stable callbacks (an action then re-renders its rows only). */
const Row = memo(InboxRowView);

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
  /** P20.08: told the message IDs of the rendered rows whenever they change. */
  onVisible?(messageIds: readonly string[]): void;
}

export function InboxList({
  state, selectedId, onOpen, onLoadMore, viewportHeight = 640, accountLabel, showImportance = false, rowAside, emptyText, selection, rowBadge, onVisible,
}: InboxListProps) {
  const t = useT();
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(viewportHeight);
  const range = visibleRange({ count: state.items.length, rowHeight: ROW_HEIGHT, viewportHeight: height, scrollTop });
  const wantMore = shouldLoadMore(range, state.items.length, state.hasMore, state.loading || state.error);
  useEffect(() => {
    if (wantMore) onLoadMore();
  }, [wantMore, onLoadMore]);
  const rendered = state.items.slice(range.start, range.end);
  const renderedIds = rendered.map((m) => m.messageId).join('\n');
  useEffect(() => {
    if (renderedIds !== '') onVisible?.(renderedIds.split('\n'));
  }, [renderedIds, onVisible]);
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
        {rendered.map((m, i) => (
          <Row key={m.messageId} message={m} index={range.start + i} setSize={state.hasMore ? -1 : state.items.length}
            current={m.messageId === selectedId} onOpen={onOpen} showImportance={showImportance}
            {...(selection ? { checked: selection.selected.has(m.messageId), onToggle: selection.onToggle } : {})}
            {...(accountLabel ? { accountLabel } : {})} {...(rowAside ? { rowAside } : {})} {...(rowBadge ? { rowBadge } : {})} />
        ))}
      </ul>
      {state.loading ? <p role="status">{t('mail.inbox.loading')}</p> : null}
      {state.error ? <p role="alert">{t('mail.inbox.error')}</p> : null}
    </div>
  );
}
