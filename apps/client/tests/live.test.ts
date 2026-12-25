// SPDX-License-Identifier: AGPL-3.0-only
// P21.09a — the live channel client by itself (docs/architecture/sync.md "Live channel"): reconnect 1 s doubling to
// 60 s with jitter, at once on `online` or when the page is visible again; a ping every 30 s, a missing answer closes
// the socket; frames are hints from outside, so one that does not parse is ignored; a server that keeps refusing the
// cursor costs one snapshot, not a loop.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveChannel, type LiveOptions } from '../src/sync/live';
import { resolveBackend } from '../src/sync/network';
import { FakeLive } from './live-support';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function hints<T extends string>() {
  const fns = new Set<() => void>();
  return {
    addEventListener: (_t: T, fn: () => void) => void fns.add(fn),
    removeEventListener: (_t: T, fn: () => void) => void fns.delete(fn),
    fire: () => [...fns].forEach((f) => f()),
    size: () => fns.size,
  };
}

function channel(over: Partial<LiveOptions> = {}) {
  const live = new FakeLive();
  const connectivity = hints<'online'>();
  const page = Object.assign(hints<'visibilitychange'>(), { visibilityState: 'visible' });
  const log: string[] = [];
  const c = new LiveChannel({
    endpoint: resolveBackend('https://mail.example.org', 'https://app.towhom.example'),
    organizationId: 'org-1',
    token: async () => 'tok',
    webSocket: live.ctor,
    cursor: async (a) => `cur-${a}`,
    changed: (a) => void log.push(`changed ${a}`),
    reset: async (a) => void log.push(`reset ${a}`),
    connectivity,
    page,
    random: () => 1, // the longest pause of each step
    ...over,
  });
  return { live, connectivity, page, log, c };
}
const flush = () => vi.advanceTimersByTimeAsync(0);

describe('LiveChannel (P21.09a)', () => {
  it('one socket for every mailbox; it closes with the last one', async () => {
    const t = channel();
    t.c.watch(['a', 'b']);
    await flush();
    expect(t.live.sockets).toHaveLength(1);
    expect(t.live.last.sent).toEqual([{ type: 'subscribe', account_id: 'a', cursor: 'cur-a' }, { type: 'subscribe', account_id: 'b', cursor: 'cur-b' }]);
    t.c.watch(['b']);
    expect(t.live.last.sent.at(-1)).toEqual({ type: 'unsubscribe', account_id: 'a' });
    t.c.watch([]);
    expect(t.live.last.state).toBe('closed');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.live.sockets).toHaveLength(1);
  });

  it('no mailbox, no connection; a mailbox without a finished snapshot is subscribed after its next run', async () => {
    let cursor: string | null = null;
    const t = channel({ cursor: async () => cursor });
    t.c.watch([]);
    await flush();
    expect(t.live.sockets).toHaveLength(0);
    t.c.watch(['a']);
    await flush();
    expect(t.live.last.sent).toEqual([]);
    cursor = 'cur.7';
    t.c.ready('a');
    t.c.ready('a');
    await flush();
    expect(t.live.last.subscribed('a')).toEqual(['cur.7']);
  });

  it('reconnects after 1 s, doubling to 60 s, and jitter only shortens a pause', async () => {
    const pauses = async (random: () => number) => {
      const token = vi.fn(async () => undefined);
      const t = channel({ random, token });
      t.c.watch(['a']);
      await flush();
      const out: number[] = [];
      for (let i = 0; i < 8; i++) {
        const n = token.mock.calls.length;
        let ms = 0;
        while (token.mock.calls.length === n && ms < 100_000) {
          await vi.advanceTimersByTimeAsync(250);
          ms += 250;
        }
        out.push(ms);
      }
      t.c.stop();
      return out;
    };
    expect(await pauses(() => 1)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    expect(await pauses(() => 0)).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it('a connection that breaks at once is no success: the pause keeps growing until a ping was answered', async () => {
    const t = channel();
    t.c.watch(['a']);
    await flush();
    t.live.last.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.live.sockets).toHaveLength(2);
    t.live.last.drop();
    await vi.advanceTimersByTimeAsync(1999);
    expect(t.live.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.live.sockets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(30_000); // ping, pong
    t.live.last.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.live.sockets).toHaveLength(4);
  });

  it('online and a page that is visible again reconnect at once; a hidden page does not', async () => {
    const t = channel();
    t.c.watch(['a']);
    await flush();
    t.live.last.drop();
    t.connectivity.fire();
    await flush();
    expect(t.live.sockets).toHaveLength(2);
    t.live.last.drop();
    t.page.visibilityState = 'hidden';
    t.page.fire();
    await flush();
    expect(t.live.sockets).toHaveLength(2);
    t.page.visibilityState = 'visible';
    t.page.fire();
    await flush();
    expect(t.live.sockets).toHaveLength(3);
  });

  it('pings every 30 s; a missing pong closes the socket and connects again', async () => {
    const t = channel();
    t.c.watch(['a']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.live.last.sent.filter((f) => f.type === 'ping')).toHaveLength(2);
    expect(t.live.sockets).toHaveLength(1);
    t.live.pongs = false;
    const first = t.live.last;
    await vi.advanceTimersByTimeAsync(45_000);
    expect(first.state).toBe('closed');
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.live.sockets).toHaveLength(2);
  });

  it('a connection that never opens is given up', async () => {
    const t = channel();
    t.live.accept = false;
    t.c.watch(['a']);
    await vi.advanceTimersByTimeAsync(16_500);
    expect(t.live.sockets.length).toBeGreaterThan(1);
    expect(t.live.sockets[0]?.state).toBe('closed');
  });

  it('ignores frames that do not parse, have no known type or name another mailbox', async () => {
    const t = channel();
    t.c.watch(['a']);
    await flush();
    for (const raw of ['', '{', 'null', '[]', '42', '{"type":7}', '{"type":"changed"}', '{"type":"changed","account_id":5}',
      '{"type":"changed","account_id":"zz"}', '{"type":"later","account_id":"a"}', '{"type":"error"}', '{"type":"error","code":"bad_frame"}']) t.live.last.push(raw);
    expect(t.log).toEqual([]);
    t.live.last.push({ type: 'changed', account_id: 'a' });
    expect(t.log).toEqual(['changed a']);
  });

  it('not_found drops that mailbox only; a later connection asks again', async () => {
    const t = channel();
    t.live.onSubscribe = (f) => ({ type: f.account_id === 'a' ? 'error' : 'subscribed', code: 'not_found', account_id: f.account_id ?? '' });
    t.c.watch(['a', 'b']);
    await flush();
    t.c.ready('a');
    await flush();
    expect(t.live.last.subscribed('a')).toHaveLength(1);
    expect(t.log).toEqual([]);
    t.live.last.push({ type: 'changed', account_id: 'b' });
    expect(t.log).toEqual(['changed b']);
    t.live.last.drop();
    t.connectivity.fire();
    await flush();
    expect(t.live.last.subscribed('a')).toHaveLength(1);
  });

  it('cursor_expired resets once; a server that refuses every cursor is not asked for snapshots in a loop', async () => {
    const t = channel();
    t.live.onSubscribe = (f) => ({ type: 'error', code: 'cursor_expired', account_id: f.account_id ?? '' });
    t.c.watch(['a']);
    await flush();
    t.c.ready('a');
    await flush();
    expect(t.log).toEqual(['reset a']);
    expect(t.live.last.subscribed('a')).toHaveLength(2);
    // once the server took a cursor, a later refusal is a new one
    t.live.onSubscribe = null;
    t.live.last.drop();
    t.connectivity.fire();
    await flush();
    t.live.last.push({ type: 'reset_required', account_id: 'a' });
    await flush();
    expect(t.log).toEqual(['reset a', 'reset a']);
  });

  it('a run that ends while the reset is on its way does not subscribe with the old cursor', async () => {
    let done: () => void = () => undefined;
    const t = channel({ reset: () => new Promise((res) => { done = () => res(undefined); }) });
    t.c.watch(['a']);
    await flush();
    t.live.last.push({ type: 'reset_required', account_id: 'a' });
    t.c.ready('a');
    await flush();
    expect(t.live.last.subscribed('a')).toHaveLength(1);
    done();
    await flush();
    expect(t.live.last.subscribed('a')).toHaveLength(2);
  });

  it('after stop nothing connects: not a token that arrives late, not a hint', async () => {
    let give: (t: string) => void = () => undefined;
    const t = channel({ token: () => new Promise((res) => { give = res; }) });
    t.c.watch(['a']);
    await flush();
    t.c.stop();
    give('late');
    t.connectivity.fire();
    t.page.fire();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.live.sockets).toHaveLength(0);
    expect(t.connectivity.size() + t.page.size()).toBe(0);
  });
});
