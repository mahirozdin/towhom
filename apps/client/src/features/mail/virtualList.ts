// SPDX-License-Identifier: AGPL-3.0-only
// List virtualization (P6.07, docs/architecture/client.md): only the rows in the viewport plus a small overscan are
// rendered, whatever the length of the list, so scrolling cost does not grow with the mailbox.

export interface VirtualInput {
  count: number;
  rowHeight: number;
  viewportHeight: number;
  scrollTop: number;
  overscan?: number;
}

export interface VirtualRange {
  /** First rendered index (inclusive). */
  start: number;
  /** Last rendered index (exclusive). */
  end: number;
  /** Top offset of row `start`. */
  offset: number;
  /** Height of the whole list. */
  total: number;
}

export const DEFAULT_OVERSCAN = 5;

export function visibleRange({ count, rowHeight, viewportHeight, scrollTop, overscan = DEFAULT_OVERSCAN }: VirtualInput): VirtualRange {
  const n = Math.max(0, Math.floor(count));
  const h = rowHeight > 0 ? rowHeight : 1;
  const total = n * h;
  if (n === 0) return { start: 0, end: 0, offset: 0, total: 0 };
  const top = Math.min(Math.max(0, scrollTop), Math.max(0, total - Math.max(0, viewportHeight)));
  const first = Math.floor(top / h);
  const visible = Math.ceil(Math.max(0, viewportHeight) / h) + 1;
  const start = Math.max(0, first - overscan);
  const end = Math.min(n, first + visible + overscan);
  return { start, end, offset: start * h, total };
}

/**
 * Where a list stands after its rows changed, so that the first visible row stays at its place (P21.08): the row itself,
 * else the next one below that is still there, else the one above. A list at the very top stays there and shows new
 * rows; with none of the old rows left it is another list, which starts at the top.
 */
export function anchoredScrollTop(before: readonly { messageId: string }[], after: readonly { messageId: string }[], scrollTop: number, rowHeight: number): number {
  if (scrollTop <= 0 || before.length === 0) return 0;
  const first = Math.min(Math.floor(scrollTop / rowHeight), before.length - 1);
  const offset = scrollTop - first * rowHeight;
  const at = new Map(after.map((m, i) => [m.messageId, i]));
  for (const row of [...before.slice(first), ...before.slice(0, first).reverse()]) {
    const i = at.get(row.messageId);
    if (i !== undefined) return i * rowHeight + offset;
  }
  return 0;
}

/** Load the next page when the rendered window comes within `threshold` rows of the end of the loaded rows. */
export function shouldLoadMore(range: VirtualRange, count: number, hasMore: boolean, loading: boolean, threshold = 10): boolean {
  return hasMore && !loading && range.end >= count - threshold;
}
