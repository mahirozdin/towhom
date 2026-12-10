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

/** Load the next page when the rendered window comes within `threshold` rows of the end of the loaded rows. */
export function shouldLoadMore(range: VirtualRange, count: number, hasMore: boolean, loading: boolean, threshold = 10): boolean {
  return hasMore && !loading && range.end >= count - threshold;
}
