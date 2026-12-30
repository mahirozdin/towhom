// SPDX-License-Identifier: AGPL-3.0-only
// Inbox list (P6.07): a virtualized, cursor-paged list of Worker DTOs (StoredMessage from MessagePager). Only the
// visible window is in the DOM; reaching the end of the loaded rows asks the pager for the next page.
// P22.03: the height of a row follows density and text size (design rowHeight()); when it changes, the first visible row
// stays at the top. P22.25: also when the loaded rows then end above the foot of the pane: until the next page is there
// the list keeps the room below them, or the browser would cut the place to the last row.
// P11.01: the Unified Inbox adds the mailbox of each row, its importance state and a per-row control beside the row
// button ("Why important?"); the plain per-account list passes none of them.
// P21.08: when rows arrive or leave above, the first visible row stays where it is (virtualList.ts).
// P22.02: behind another screen the list stays in the page; its place is written back when it shows again.
// P22.08: without rows it says why: empty (`empty`), being read (rows without text, ListSkeleton.tsx) or not readable (ListError).
// P11.06: an optional selection checkbox per row and a "Starred" marker on flagged rows.
import { type ReactNode, type UIEvent, memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { currentAppearance, rowHeight, subscribeAppearance } from '../../design/appearance';
import { StateView } from '../../design/controls/StateView';
import { inbox } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { StoredMessage } from '../../store/localStore';
import type { PagerState } from '../../store/mailbox';
import { type FolderTag, InboxRowView } from './InboxRow';
import { ListError } from './listStates';
import { ListSkeleton } from './ListSkeleton';
import type { RowMarks } from './markMatches';
import type { RowAccount } from './rowAccount';
import { useToday } from './rowDate';
import { anchoredScrollTop, shouldLoadMore, visibleRange } from './virtualList';

/** A row renders again only when its own props change: pass stable callbacks (an action then re-renders its rows only). */
const Row = memo(InboxRowView);

export interface ListPlace {
  items: readonly StoredMessage[];
  top: number;
}

export interface InboxListProps {
  state: PagerState;
  selectedId: string | null;
  onOpen(message: StoredMessage): void;
  onLoadMore(): void;
  /** Initial viewport height (px) before the element is measured; tests render with it. */
  viewportHeight?: number;
  /** The mailbox of a row (a list over several); omitted = no mailbox shown. */
  account?(accountId: string): RowAccount | undefined;
  /** Shows the importance state of review rows (needs review / not classified yet). */
  showImportance?: boolean;
  /** A control rendered next to each row button (outside it: buttons do not nest). */
  rowAside?(message: StoredMessage): ReactNode;
  /** What stands in place of the rows when there are none (default: the plain inbox text). */
  empty?: ReactNode;
  /** P22.08: reads the list again after it could not be read. */
  onRetry?(): void;
  /** P11.06: a checkbox before each row this device holds selects it for a batch action (omitted = no selection). */
  selection?: { selected: ReadonlySet<string>; onToggle(message: StoredMessage, range: boolean): void };
  /** P11.07: a short marker of where a row came from (search results the server added); null = none. */
  rowBadge?(message: StoredMessage): string | null;
  /** P22.03: the words of the search whose results these are. */
  marks?: RowMarks;
  /** P22.32: a list of sent mail or drafts: its rows name the recipients. */
  outgoing?: boolean;
  /** P25.09: the user's other folders by ID (InboxRow.tsx); a stable map. */
  folderNames?: ReadonlyMap<string, string>;
  /** P26.01: the unpinned folders a row of Primary can name. */
  folderTags?: ReadonlyMap<string, FolderTag>;
  /** P22.03: where the list stood, and over which rows, when a search took its place. */
  start?: ListPlace | null;
  /** P20.08: told the message IDs of the rendered rows whenever they change. */
  onVisible?(messageIds: readonly string[]): void;
}

/** Room for the pane to stand at `top` while more rows are to come; none once the `total` height of the rows is enough. */
function keepRoom(pane: HTMLElement, rows: HTMLElement | null, top: number, total: number, hasMore: boolean): void {
  const need = top + pane.clientHeight;
  if (rows) rows.style.minHeight = hasMore && need > total ? `${need}px` : '';
}

/**
 * P22.29: room kept below the rows is measured again when the pane has another height. Told by the observer or by a scroll,
 * whichever comes first: a pane that grew has already cut the place, `top` is where it stood. Room lower than the rows
 * shows nothing, and stays for a pane that grows back. A pane that is not shown has no height.
 */
function followPane(pane: HTMLElement, rows: HTMLElement | null, top: number, last: { current: number }): void {
  if (pane.clientHeight === 0 || pane.clientHeight === last.current) return;
  last.current = pane.clientHeight;
  if (!rows?.style.minHeight) return;
  rows.style.minHeight = `${top + pane.clientHeight}px`;
  if (pane.scrollTop < top) pane.scrollTop = top;
}

export function InboxList({
  state, selectedId, onOpen, onLoadMore, viewportHeight = 640, account, showImportance = false, rowAside, empty: nothing, onRetry, selection, rowBadge, marks, outgoing = false, folderNames, folderTags, start = null, onVisible,
}: InboxListProps) {
  const t = useT();
  const today = useToday();
  const compact = useSyncExternalStore(subscribeAppearance, currentAppearance, currentAppearance).density === 'compact';
  const row = rowHeight();
  const [scrollTop, setScrollTop] = useState(start?.top ?? 0);
  const [height, setHeight] = useState(viewportHeight);
  const box = useRef<HTMLDivElement>(null);
  const rows = useRef<HTMLUListElement>(null);
  /** The rows last shown and where the list stood then. */
  const held = useRef<ListPlace>(start ?? { items: state.items, top: 0 });
  /** The height of the pane that `followPane` last saw. */
  const paneHeight = useRef(0);
  // Shown again: a browser may have dropped the place of a list it did not show. Before the effect that reads it.
  useLayoutEffect(() => {
    if (box.current && box.current.scrollTop !== held.current.top) box.current.scrollTop = held.current.top;
  }, []);
  // P22.10: a list that could not be read is not an empty one.
  const failed = state.items.length === 0 && state.error;
  const empty = !failed && state.items.length === 0 && !state.loading && !state.hasMore;
  // As many rows as the pane is high, also after the window grew.
  useEffect(() => {
    const el = box.current;
    if (!el) return undefined;
    const measure = () => {
      setHeight(el.clientHeight || viewportHeight);
      followPane(el, rows.current, held.current.top, paneHeight);
    };
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, [viewportHeight, empty, failed]);
  const laidOut = useRef(row);
  useLayoutEffect(() => {
    const before = laidOut.current;
    laidOut.current = row;
    if (before === row) return;
    // index × new + offset × new / old, in one step
    const top = (held.current.top * row) / before;
    held.current.top = top;
    if (box.current) {
      keepRoom(box.current, rows.current, top, state.items.length * row, state.hasMore);
      box.current.scrollTop = top;
    }
    setScrollTop(top);
  }, [row, state.items, state.hasMore]);
  useLayoutEffect(() => {
    const before = held.current;
    if (before.items === state.items) return;
    const el = box.current;
    // A list that got shorter may already be cut to its new end: then the last known place counts.
    const cut = el !== null && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    const stood = el === null ? 0 : cut ? Math.max(el.scrollTop, before.top) : el.scrollTop;
    const top = anchoredScrollTop(before.items, state.items, stood, row);
    held.current = { items: state.items, top };
    if (el !== null && rows.current?.style.minHeight) keepRoom(el, rows.current, top, state.items.length * row, state.hasMore);
    if (el !== null && el.scrollTop !== top) el.scrollTop = top;
    setScrollTop(top);
  }, [state.items, state.hasMore, row]);
  // P21.10: a message opened by a key may be outside the rows on screen: the list follows it.
  const followed = useRef(selectedId);
  useLayoutEffect(() => {
    if (followed.current === selectedId) return;
    followed.current = selectedId;
    const el = box.current;
    const at = state.items.findIndex((m) => m.messageId === selectedId);
    if (el === null || at === -1 || el.clientHeight === 0) return;
    const start = at * row;
    const top = Math.max(Math.min(el.scrollTop, start), start + row - el.clientHeight);
    if (top === el.scrollTop) return;
    el.scrollTop = top;
    held.current.top = top;
    setScrollTop(top);
  }, [selectedId, state.items, row]);
  const range = visibleRange({ count: state.items.length, rowHeight: row, viewportHeight: height, scrollTop });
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
    followPane(e.currentTarget, rows.current, held.current.top, paneHeight);
    held.current.top = e.currentTarget.scrollTop;
    setScrollTop(e.currentTarget.scrollTop);
    setHeight(e.currentTarget.clientHeight || viewportHeight);
  };
  if (failed) return <ListError onRetry={onRetry} />;
  if (empty) {
    return nothing ?? <StateView icon={inbox} title={t('mail.inbox.empty')} className="inbox-empty" data={{ 'data-inbox': 'empty' }} />;
  }
  return (
    <div ref={box} className="inbox" data-inbox={state.loading ? 'loading' : 'ready'} aria-busy={state.loading} onScroll={onScroll}
      {...(selection && selection.selected.size > 0 ? { 'data-selecting': true } : {})}>
      {state.items.length === 0 ? <ListSkeleton /> : <ul ref={rows} aria-label={t('mail.inbox.label')} style={{ height: range.total }}>
        {rendered.map((m, i) => (
          <Row key={m.messageId} message={m} index={range.start + i} height={row} compact={compact} today={today} setSize={state.hasMore ? -1 : state.items.length}
            current={m.messageId === selectedId} onOpen={onOpen} showImportance={showImportance} outgoing={outgoing}
            {...(selection && !m.remoteOnly ? { checked: selection.selected.has(m.messageId), onToggle: selection.onToggle } : {})}
            {...(account ? { account } : {})} {...(rowAside ? { rowAside } : {})} {...(rowBadge ? { rowBadge } : {})} {...(marks ? { marks } : {})} {...(folderNames ? { folderNames } : {})} {...(folderTags ? { folderTags } : {})} />
        ))}
      </ul>}
      {state.loading && state.items.length > 0 ? <p role="status">{t('mail.inbox.loading')}</p> : null}
    </div>
  );
}
