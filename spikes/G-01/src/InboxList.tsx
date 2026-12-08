// SPDX-License-Identifier: AGPL-3.0-only
// Windowed inbox list for the G-01 scroll benchmark (P1.02): all 100k rows live in memory, only the
// rows in (and just around) the viewport are mounted. Plain DOM + React state; no list library.
import { forwardRef, memo, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ROW_HEIGHT, visibleRange, type InboxRow } from './rows';

const Row = memo(function Row({ row }: { row: InboxRow }) {
  return (
    <div
      data-row={row.id}
      style={{
        position: 'absolute', left: 0, right: 0, top: 0, height: ROW_HEIGHT, boxSizing: 'border-box',
        transform: `translateY(${row.id * ROW_HEIGHT}px)`, padding: '8px 16px', borderBottom: '1px solid #e5e5e5',
        fontWeight: row.unread ? 600 : 400, overflow: 'hidden', whiteSpace: 'nowrap',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 15 }}>
        <span>{row.sender}</span>
        <span style={{ fontSize: 12, color: '#666' }}>{row.date}</span>
      </div>
      <div style={{ fontSize: 14, textOverflow: 'ellipsis', overflow: 'hidden' }}>{row.subject}</div>
      <div style={{ fontSize: 13, color: '#666', textOverflow: 'ellipsis', overflow: 'hidden' }}>{row.snippet}</div>
    </div>
  );
});

export const InboxList = forwardRef<HTMLDivElement, { rows: InboxRow[] }>(
  function InboxList({ rows }, ref) {
    const local = useRef<HTMLDivElement | null>(null);
    const [range, setRange] = useState({ start: 0, end: 0 });
    const update = useCallback(() => {
      const el = local.current;
      if (!el) return;
      const r = visibleRange(el.scrollTop, el.clientHeight, rows.length);
      setRange((prev) => (prev.start === r.start && prev.end === r.end ? prev : r));
    }, [rows.length]);
    useLayoutEffect(update, [update]);
    const setRefs = (el: HTMLDivElement | null) => {
      local.current = el;
      if (typeof ref === 'function') ref(el);
      else if (ref) ref.current = el;
    };
    const mounted = [];
    for (let i = range.start; i < range.end; i++) mounted.push(<Row key={i} row={rows[i]} />);
    return (
      <div
        ref={setRefs}
        id="inbox"
        data-rows-total={rows.length}
        onScroll={update}
        style={{ flex: 1, minHeight: 0, overflowY: 'auto', position: 'relative', WebkitOverflowScrolling: 'touch' }}
      >
        <div style={{ height: rows.length * ROW_HEIGHT, position: 'relative' }}>{mounted}</div>
      </div>
    );
  },
);
