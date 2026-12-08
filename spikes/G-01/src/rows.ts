// SPDX-License-Identifier: AGPL-3.0-only
// Synthetic inbox metadata and list windowing for the G-01 100k-row scroll benchmark (P1.02).
// Rows are generated, never real mail. Pure functions: the K1 test runs them under Node.

export const ROW_COUNT = 100_000;
export const ROW_HEIGHT = 72;

export interface InboxRow {
  id: number;
  sender: string;
  subject: string;
  snippet: string;
  date: string;
  unread: boolean;
}

const SENDERS = ['Ada Lovelace', 'Grace Hopper', 'Alan Turing', 'Şule Çağlar', 'İlkay Öztürk', 'Billing', 'GitHub', 'Team updates'];
const SUBJECTS = ['Quarterly report', 'Re: launch checklist', 'Invoice #', 'Toplantı notları', 'Your build passed', 'Weekly digest', 'Fwd: contract draft', 'Lunch?'];
const WORDS = 'the quick brown fox jumps over lazy dog mail inbox thread reply draft ağaç çiçek gün ışığı'.split(' ');

export function makeRow(i: number): InboxRow {
  let s = Math.imul(i + 1, 0x9e3779b1);
  const next = () => ((s = Math.imul(s ^ (s >>> 13), 0x4bf2d821)) >>> 0) % 1000;
  const snippet = Array.from({ length: 14 }, () => WORDS[next() % WORDS.length]).join(' ');
  const day = 1 + (i % 28);
  return {
    id: i,
    sender: SENDERS[next() % SENDERS.length],
    subject: SUBJECTS[next() % SUBJECTS.length] + (i % 3 === 0 ? ` ${i}` : ''),
    snippet,
    date: `2026-11-${String(day).padStart(2, '0')}`,
    unread: next() % 4 === 0,
  };
}

export function makeRows(count = ROW_COUNT): InboxRow[] {
  return Array.from({ length: count }, (_, i) => makeRow(i));
}

/** Half-open index range [start, end) of rows to mount for a viewport, with overscan rows on both sides. */
export function visibleRange(scrollTop: number, viewportHeight: number, total: number, rowHeight = ROW_HEIGHT, overscan = 6): { start: number; end: number } {
  if (total <= 0 || viewportHeight <= 0) return { start: 0, end: 0 };
  const maxTop = Math.max(0, total * rowHeight - viewportHeight);
  const top = Math.min(Math.max(0, scrollTop), maxTop);
  const first = Math.floor(top / rowHeight);
  const last = Math.ceil((top + viewportHeight) / rowHeight);
  return { start: Math.max(0, first - overscan), end: Math.min(total, last + overscan) };
}
