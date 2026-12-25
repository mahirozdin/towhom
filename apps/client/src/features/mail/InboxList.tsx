// SPDX-License-Identifier: AGPL-3.0-only
// Inbox list (P6.07): a virtualized, cursor-paged list of Worker DTOs (StoredMessage from MessagePager). Only the
// visible window is in the DOM; reaching the end of the loaded rows asks the pager for the next page.
// P11.01: the Unified Inbox adds the mailbox of each row, its importance state and a per-row control beside the row
// button ("Why important?"); the plain per-account list passes none of them.
// P21.08: when rows arrive or leave above, the first visible row stays where it is (virtualList.ts).
// P22.02: behind another screen the list stays in the page; its place is written back when it shows again.
// P11.06: an optional selection checkbox per row and a "Starred" marker on flagged rows.
import { type ReactNode, type UIEvent, memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import type { PagerState } from '../../store/mailbox';
import { InboxRowView, ROW_HEIGHT } from './InboxRow';
import { anchoredScrollTop, shouldLoadMore, visibleRange } from './virtualList';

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
  /** P11.06: a checkbox before each row this device holds selects it for a batch action (omitted = no selection). */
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
  const box = useRef<HTMLDivElement>(null);
  /** The rows last shown and where the list stood then. */
  const held = useRef({ items: state.items, top: 0 });
  // Shown again: a browser may have dropped the place of a list it did not show. Before the effect that reads it.
  useLayoutEffect(() => {
    if (box.current && box.current.scrollTop !== held.current.top) box.current.scrollTop = held.current.top;
  }, []);
  useLayoutEffect(() => {
    const before = held.current;
    if (before.items === state.items) return;
    const el = box.current;
    // A list that got shorter may already be cut to its new end: then the last known place counts.
    const cut = el !== null && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    const stood = el === null ? 0 : cut ? Math.max(el.scrollTop, before.top) : el.scrollTop;
    const top = anchoredScrollTop(before.items, state.items, stood, ROW_HEIGHT);
    held.current = { items: state.items, top };
    if (el !== null && el.scrollTop !== top) el.scrollTop = top;
    setScrollTop(top);
  }, [state.items]);
  // P21.10: a message opened by a key may be outside the rows on screen: the list follows it.
  const followed = useRef(selectedId);
  useLayoutEffect(() => {
    if (followed.current === selectedId) return;
    followed.current = selectedId;
    const el = box.current;
    const at = state.items.findIndex((m) => m.messageId === selectedId);
    if (el === null || at === -1 || el.clientHeight === 0) return;
    const row = at * ROW_HEIGHT;
    const top = Math.max(Math.min(el.scrollTop, row), row + ROW_HEIGHT - el.clientHeight);
    if (top === el.scrollTop) return;
    el.scrollTop = top;
    held.current.top = top;
    setScrollTop(top);
  }, [selectedId, state.items]);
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
    held.current.top = e.currentTarget.scrollTop;
    setScrollTop(e.currentTarget.scrollTop);
    setHeight(e.currentTarget.clientHeight || viewportHeight);
  };
  if (state.items.length === 0 && !state.loading && !state.hasMore) {
    return <p className="inbox-empty" data-inbox="empty">{emptyText ?? t('mail.inbox.empty')}</p>;
  }
  return (
    <div ref={box} className="inbox" data-inbox={state.loading ? 'loading' : 'ready'} aria-busy={state.loading} onScroll={onScroll}
      style={{ overflowY: 'auto', height: '100%', overflowAnchor: 'none' }}>
      <ul aria-label={t('mail.inbox.label')} style={{ position: 'relative', height: range.total, margin: 0, padding: 0, listStyle: 'none' }}>
        {rendered.map((m, i) => (
          <Row key={m.messageId} message={m} index={range.start + i} setSize={state.hasMore ? -1 : state.items.length}
            current={m.messageId === selectedId} onOpen={onOpen} showImportance={showImportance}
            {...(selection && !m.remoteOnly ? { checked: selection.selected.has(m.messageId), onToggle: selection.onToggle } : {})}
            {...(accountLabel ? { accountLabel } : {})} {...(rowAside ? { rowAside } : {})} {...(rowBadge ? { rowBadge } : {})} />
        ))}
      </ul>
      {state.loading ? <p role="status">{t('mail.inbox.loading')}</p> : null}
      {state.error ? <p role="alert">{t('mail.inbox.error')}</p> : null}
    </div>
  );
}
