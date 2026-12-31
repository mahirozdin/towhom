// SPDX-License-Identifier: AGPL-3.0-only
// P26.21 (docs/development/folders/p26-walkthrough-fixes.md, rows 1–6): which new rows of Primary wait for their headers. The table asks the
// rule; the second part plays the reads of a list and of the numbers in both orders, on a clock of its own. The same through the
// real app: app-primary.test.tsx.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOLD_MS, type HoldFilter, type HoldRow, type HoldState, PrimaryHold, heldRows } from '../src/features/folders/heldRows';
import { couldTake, parseDefinition } from '../src/store/folderFilter';
import type { Arrivals, BoxCounts } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import { type MailStoreCaller, MessagePager } from '../src/store/mailbox';
import { EMPTY, filterOf } from './folder-support';

const ID = '01900000-0000-7000-8000-0000000000c1';
const ACC = '01900000-0000-7000-8000-00000000acb1';
const ACC2 = '01900000-0000-7000-8000-00000000acb2';
const T = '2026-12-20T09:00:00Z';
const at = (minute: number) => `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`;
const row = (messageId: string, minute: number, over: Partial<HoldRow> = {}): HoldRow => ({ messageId, accountId: ACC, receivedAt: at(minute), size: 100, waits: true, ...over });
const A: HoldFilter = { definition: filterOf('ayse@firma.example'), pausedAt: null };
const card = (...rows: object[]) => JSON.stringify({ ...JSON.parse(EMPTY) as object, cards: [{ id: ID, rows }] });
const FROM = { field: 'from', any: [{ kind: 'address', value: 'ayse@firma.example' }] };
const LIVE = new Set([ACC]);
const was = (over: Partial<HoldState> = {}): HoldState => ({ shown: new Set(['m1']), since: new Map(), top: { receivedAt: at(10), messageId: 'm1' }, ...over });

describe('which rows wait', () => {
  it.each<[string, HoldRow, HoldState, ReadonlySet<string>, HoldFilter[], boolean]>([
    ['new, above the rows shown, a pinned filter', row('n', 20), was(), LIVE, [A], true],
    ['into an empty Primary', row('n', 20), was({ top: null }), LIVE, [A], true],
    ['its headers are there, or the user put it here', row('n', 20, { waits: false }), was(), LIVE, [A], false],
    ['no pinned filter', row('n', 20), was(), LIVE, [], false],
    ['a filter without an entry', row('n', 20), was(), LIVE, [{ definition: EMPTY, pausedAt: null }], false],
    ['a paused filter', row('n', 20), was(), LIVE, [{ ...A, pausedAt: T }], false],
    ['a paused filter beside a running one', row('n', 20), was(), LIVE, [{ ...A, pausedAt: T }, A], true],
    ['a filter that cannot be read', row('n', 20), was(), LIVE, [{ definition: '{', pausedAt: null }], false],
    ['an older page', row('n', 5), was(), LIVE, [A], false],
    ['shown before', row('m1', 20), was(), LIVE, [A], false],
    ['a mailbox that still fills', row('n', 20, { accountId: ACC2 }), was(), LIVE, [A], false],
    ['999 ms', row('n', 20), was({ since: new Map([['n', 5001]]) }), LIVE, [A], true],
    ['1000 ms', row('n', 20), was({ since: new Map([['n', 5000]]) }), LIVE, [A], false],
  ])('%s: %s', (_, m, before, live, pinned, waits) => {
    const r = heldRows([m], before, live, pinned, 5000 + HOLD_MS);
    expect([...r.held]).toEqual(waits ? ['n'] : []);
    expect(r.state.shown.has(m.messageId)).toBe(!waits);
  });

  it('6: of several at once each waits, also when a newer one is shown in the same read', () => {
    const r = heldRows([row('n3', 23, { waits: false }), row('n2', 22), row('n1', 21), row('m1', 10)], was(), LIVE, [A], 0);
    expect([...r.held]).toEqual(['n2', 'n1']);
    expect(r.state.top?.messageId).toBe('n3');
    expect([...heldRows([row('n2', 22)], r.state, LIVE, [A], HOLD_MS - 1).held]).toEqual(['n2']); // below the top by now
  });

  it.each<[string, string, boolean]>([
    ['a card with a sender and a subject', card(FROM, { field: 'subject', any: ['fatura'] }), true],
    ['a card for another account', card(FROM, { field: 'account', any: [ACC2] }), false],
    ['a card for this account', card(FROM, { field: 'account', any: [ACC] }), true],
    ['a card for larger mail', card(FROM, { field: 'size', larger_than: 1000 }), false],
    ['a card that also waits for the attachments', card(FROM, { field: 'has_attachment', is: true }), false],
    ['a sender that counts only later', JSON.stringify({ ...JSON.parse(EMPTY) as object, senders: [{ kind: 'address', value: 'ayse@firma.example', after: '2026-12-21T00:00:00Z' }] }), false],
    ['an exception that waits for the attachments', JSON.stringify({ ...JSON.parse(filterOf('ayse@firma.example')) as object, except: { senders: [], rows: [{ id: ID, field: 'has_attachment', is: true }] } }), false],
    ['an exception for this account', JSON.stringify({ ...JSON.parse(filterOf('ayse@firma.example')) as object, except: { senders: [], rows: [{ id: ID, field: 'account', any: [ACC] }] } }), false],
    ['an exception for a sender', JSON.stringify({ ...JSON.parse(filterOf('ayse@firma.example')) as object, except: { senders: [{ kind: 'address', value: 'can@firma.example' }], rows: [] } }), true],
  ])('a filter can still take it: %s', (_, text, takes) => {
    expect(couldTake(parseDefinition(text).definition, { accountId: ACC, receivedAt: T, size: 100 })).toBe(takes);
  });
});

describe('the list and the number of Primary together', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const stored = (messageId: string, minute: number, headers = false) =>
    ({ messageId, accountId: ACC, receivedAt: at(minute), size: 100, envelope: headers ? { sender: 's' } : null, flags: { seen: false } }) as unknown as StoredMessage;
  const counts = (n: number, ...waiting: StoredMessage[]) => ({ primaryUnread: n, arrivals: {
    waiting: waiting.map((m) => ({ messageId: m.messageId, accountId: ACC, receivedAt: m.receivedAt, size: 100, unread: true })), live: [ACC],
  } satisfies Arrivals }) as unknown as BoxCounts & { arrivals: Arrivals };

  async function primary(first: StoredMessage[], live = true) {
    let mail = first;
    const store = { call: async () => mail } as unknown as MailStoreCaller;
    const pager = new MessagePager(store, { inbox: { view: 'primary' } });
    const hold = new PrimaryHold(pager);
    hold.pins([A]);
    const frames: string[] = [];
    const draw = () => {
      const { state, unread } = hold.snapshot();
      const now = `${state.items.map((m) => m.messageId).join()} ${unread}`;
      if (frames.at(-1) !== now) frames.push(now);
    };
    const end = hold.subscribe(draw);
    const p = {
      hold, frames, end,
      async list(...now: StoredMessage[]) {
        mail = now;
        await pager.refresh();
      },
      count(n: number, ...waiting: StoredMessage[]) {
        hold.counted(counts(n, ...waiting));
        draw();
      },
      wait: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    };
    await pager.loadMore();
    if (live) p.count(first.length);
    draw();
    frames.splice(0, frames.length - 1);
    return p;
  }
  const M = stored('m1', 10, true);

  it.each([['the list', true], ['the number', false]])('1: %s is read first, and the headers come after 400 ms: no frame has it', async (_, listFirst) => {
    const p = await primary([M]);
    const n = stored('n', 20);
    const reads = [() => p.list(n, M), async () => p.count(2, n)];
    for (const read of listFirst ? reads : reads.reverse()) await read();
    await p.wait(400);
    const after = [() => p.list(M), async () => p.count(1)];
    for (const read of listFirst ? after : after.reverse()) await read();
    await p.wait(5000);
    expect(p.frames).toEqual(['m1 1']);
  });

  it('1: the last count is late: the number waits for it, not for longer than a second', async () => {
    const p = await primary([M]);
    const n = stored('n', 20);
    p.count(2, n);
    await p.list(n, M);
    await p.wait(990);
    await p.list(M);
    await p.wait(500);
    p.count(1);
    await p.wait(5000);
    expect(p.frames).toEqual(['m1 1']);
  });

  it.each([['the last count had it', true], ['no count had it', false]])('2: its headers came and no filter takes it, the number is read before the list (%s): row and number come together', async (_, counted) => {
    const p = await primary([M]);
    const n = stored('n', 20);
    await p.list(n, M);
    if (counted) p.count(2, n);
    await p.wait(300);
    p.count(2);
    await p.wait(100);
    expect(p.frames).toEqual(['m1 1']);
    await p.list(stored('n', 20, true), M);
    expect(p.frames).toEqual(['m1 1', 'n,m1 2']);
  });

  it('2: the same, and the list is not read again: after 1 s both are there', async () => {
    const p = await primary([M]);
    await p.list(stored('n', 20), M);
    p.count(2);
    await p.wait(999);
    expect(p.frames).toEqual(['m1 1']);
    await p.wait(1);
    expect(p.frames).toEqual(['m1 1', 'n,m1 2']);
  });

  it('1: the number is read before the list, and a folder took it: the number stays', async () => {
    const p = await primary([M]);
    const n = stored('n', 20);
    await p.list(n, M);
    p.count(2, n);
    p.count(1);
    await p.list(M);
    await p.wait(5000);
    expect(p.frames).toEqual(['m1 1']);
  });

  it('3: without a further read it is there after 1 s, with its number', async () => {
    const p = await primary([M]);
    const n = stored('n', 20);
    await p.list(n, M);
    p.count(2, n);
    await p.wait(999);
    expect(p.frames).toEqual(['m1 1']);
    await p.wait(1);
    expect(p.frames).toEqual(['m1 1', 'n,m1 2']);
    await p.list(n, M);
    expect(p.frames).toHaveLength(2);
  });

  it('3: the screen was away meanwhile (Settings): it is there on the way back', async () => {
    const p = await primary([M]);
    await p.list(stored('n', 20), M);
    p.end();
    await p.wait(3000);
    p.hold.subscribe(() => undefined);
    await p.wait(1);
    expect(p.hold.snapshot().state.items.map((m) => m.messageId)).toEqual(['n', 'm1']);
  });

  it('5: the first page and a device that fills hold nothing, whichever read ends the first sync', async () => {
    const [a, b] = [stored('a', 1), stored('b', 2)];
    expect((await primary([b, a])).frames).toEqual(['b,a 2']);
    const p = await primary([], false);
    p.count(2, b, a); // the mailbox is known whole since this read
    await p.list(b, a);
    expect(p.hold.snapshot().held.size).toBe(0);
    await p.list(stored('n', 20), b, a);
    expect([...p.hold.snapshot().held]).toEqual(['n']);
  });

  it('an unchanged list is the same object, so that it is not drawn again', async () => {
    const p = await primary([M]);
    const n = stored('n', 20);
    await p.list(n, M);
    const before = p.hold.snapshot().state.items;
    await p.list(n, M);
    expect(p.hold.snapshot().state.items).toBe(before);
  });
});
