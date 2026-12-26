// SPDX-License-Identifier: AGPL-3.0-only
// P22.08 — a list that stands at its end asks for the next page the moment a read is over; that question is not lost.
import { expect, it, vi } from 'vitest';
import type { StoredMessage } from '../src/store/localStore';
import { type MailStoreCaller, MessagePager } from '../src/store/mailbox';

const rows = Array.from({ length: 120 }, (_, i) => ({ messageId: `m-${1000 - i}`, receivedAt: new Date(Date.UTC(2026, 11, 24) - i * 60_000).toISOString() }) as StoredMessage);
const store = {
  call: (_: string, q: { limit: number; before?: { messageId: string } }) => {
    const from = q.before ? rows.findIndex((r) => r.messageId === q.before?.messageId) + 1 : 0;
    return Promise.resolve(rows.slice(from, from + q.limit));
  },
} as unknown as MailStoreCaller;

it.each(['a refresh', 'the page before'])('the next page asked for at the end of %s is loaded', async (after) => {
  const pager = new MessagePager(store, { accountId: 'a-1' });
  if (after === 'a refresh') await pager.loadMore();
  // as InboxList does: once, when loading ends with more to come
  let was = true;
  pager.subscribe(() => {
    const { loading, hasMore } = pager.current;
    const ended = was && !loading;
    was = loading;
    if (ended && hasMore) void pager.loadMore();
  });
  void (after === 'a refresh' ? pager.refresh() : pager.loadMore());
  await vi.waitFor(() => expect(pager.current).toMatchObject({ hasMore: false, loading: false }));
  expect(pager.current.items.map((m) => m.messageId)).toEqual(rows.map((m) => m.messageId));
});
