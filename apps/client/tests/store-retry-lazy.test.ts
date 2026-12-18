// SPDX-License-Identifier: AGPL-3.0-only
// P8 review r1: the store Worker installs the OPFS pool lazily (worker.ts). Another same-origin tab can hold the pool's
// lock, so one install attempt fails; a failed attempt must not be cached, or every later persistent open reuses the
// rejection until the page reloads. `retryingLazy` shares one attempt while it runs, keeps a success and forgets a
// failure.
import { describe, expect, it } from 'vitest';
import { retryingLazy } from '../src/store/lazy';

describe('retryingLazy (P8 review r1)', () => {
  it('retries after a failed attempt (the pool lock was released) and then keeps the success', async () => {
    let calls = 0;
    let locked = true;
    const pool = retryingLazy(async () => {
      calls += 1;
      if (locked) throw new Error('NoModificationAllowedError: access handle is held by another tab');
      return { name: 'towhom-local' };
    });
    await expect(pool()).rejects.toThrow(/another tab/);
    locked = false;
    await expect(pool()).resolves.toEqual({ name: 'towhom-local' });
    const first = pool();
    expect(pool()).toBe(first);
    await first;
    expect(calls).toBe(2);
  });

  it('shares one attempt between concurrent callers, including its failure', async () => {
    let calls = 0;
    let fail!: (e: Error) => void;
    const pool = retryingLazy(() => {
      calls += 1;
      return new Promise<string>((_ok, ko) => { fail = ko; });
    });
    const [a, b] = [pool(), pool()];
    expect(a).toBe(b);
    fail(new Error('locked'));
    await expect(a).rejects.toThrow('locked');
    expect(calls).toBe(1);
    void pool().catch(() => undefined);
    expect(calls).toBe(2);
  });

  it('a synchronous throw is a failed attempt too, retried on the next call', async () => {
    let n = 0;
    const pool = retryingLazy(() => {
      n += 1;
      if (n === 1) throw new Error('sync');
      return Promise.resolve(n);
    });
    await expect(pool()).rejects.toThrow('sync');
    await expect(pool()).resolves.toBe(2);
  });
});
