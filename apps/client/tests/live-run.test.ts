// SPDX-License-Identifier: AGPL-3.0-only
// P23.09 — what ends or holds up a live run (e2e/live-run.ts), as on the live account: a refusal of the provider stops both
// surfaces for good, and a step that sent mail is over only when a person has confirmed what the peer got. Expected values:
// docs/development/live-mvp/p23-live-acceptance.md, "Stop at once" and steps 23, 24 and 26 of the checklist.
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { audit, blocked, goOn, peer, stop, stopWhenRefused } from '../e2e/live-run';
import type { LivePage } from '../e2e/live-support';

let state = '';
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), 'towhom-live-run-'));
  vi.stubEnv('LIVE_STATE_DIR', state);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(state, { recursive: true, force: true });
});

describe('the stop rule', () => {
  const showing = (refused: boolean) => () => ({ evaluate: async () => refused }) as unknown as LivePage;
  const both = (step: number) => ['web', 'desktop'].map((s) => blocked(step, s));

  it('a refusal stops every step that would sign in again, also when the step itself failed first', async () => {
    const failed = async () => { throw new Error('timeout: no inbox'); };
    await expect(stopWhenRefused(showing(true), failed)).rejects.toThrow('the provider refused the sign-in');
    for (const step of [9, 10, 11, 12, 31, 32]) expect(both(step), `step ${step}`).toEqual([true, true]);
    for (const step of [0, 1, 8]) expect(both(step), `step ${step}`).toEqual([false, false]);
    goOn('web'); // only `live.sh down` ends it
    expect(blocked(9, 'web')).toBe(true);
    expect(() => audit('list'), 'no login of the audit either').toThrow(/refused/);
  });

  it('a refusal after a step that passed is one too', async () => {
    await expect(stopWhenRefused(showing(true), async () => undefined)).rejects.toThrow('the provider refused the sign-in');
    expect(both(9)).toEqual([true, true]);
  });

  it('another failure stays what it is and can be repeated, also when the page is gone', async () => {
    const failed = async () => { throw new Error('timeout: no inbox'); };
    await expect(stopWhenRefused(showing(false), failed)).rejects.toThrow('timeout: no inbox');
    await expect(stopWhenRefused(() => { throw new Error('the surface is not open'); }, failed)).rejects.toThrow('timeout: no inbox');
    await stopWhenRefused(showing(false), async () => undefined);
    expect(both(9)).toEqual([false, false]);
  });

  it('step 11 stops the later steps of its surface, and can be repeated itself', () => {
    stop('web', 'step 11 has not passed');
    expect([11, 12, 31, 32, 33].map((n) => blocked(n, 'web'))).toEqual([false, true, true, false, true]);
    expect(blocked(12, 'desktop')).toBe(false);
    goOn('web');
    expect(blocked(12, 'web')).toBe(false);
  });
});

describe('what the peer got', () => {
  /** Asks as a step does; `said`: the sentences for the terminal. */
  function ask(what: string) {
    const said: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => said.push(String(s)) > 0);
    let end: unknown = 'waiting';
    void peer.received('[ToWhom test] x', what).then((got) => { end = got; }, (e: unknown) => { end = e; });
    const code = () => /^the peer confirms now: web 23 ([a-z0-9]+)\n$/.exec(said[0] ?? '')?.[1] ?? '';
    return { said, code, end: () => end };
  }
  const answer = (line: string) => appendFileSync(join(state, 'peer-says.txt'), `${line}\n`);

  it('a step waits for the person, and only a yes to this question lets it pass', async () => {
    vi.useFakeTimers();
    answer('0000 yes'); // of an earlier mail
    const q = ask('web 23: one mail "Yazılan web"');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(q.said).toHaveLength(1);
    expect(q.code()).toMatch(/^[0-9a-f]{4}$/);
    const asked = readFileSync(join(state, 'ask-the-peer.txt'), 'utf8');
    expect(asked).toContain(q.code());
    expect(asked).toContain('one mail "Yazılan web"');
    expect(q.end()).toBe('waiting');
    answer(`${q.code()} maybe`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(q.end()).toBe('waiting');
    answer(`${q.code()} yes`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(q.end()).toBeNull();
  });

  it('a new question never gets a code that was asked or answered before', async () => {
    vi.useFakeTimers();
    const all = Array.from({ length: 65_536 }, (_, n) => n.toString(16).padStart(4, '0'));
    const used = all.filter((code) => code !== '0a1b');
    writeFileSync(join(state, 'peer-says.txt'), used.slice(0, 40_000).map((code) => ` ${code} yes\r\n`).join(''));
    writeFileSync(join(state, 'ask-the-peer.txt'), used.slice(40_000).map((code) => `${code} web 23: an earlier mail\n`).join('')); // its answer can still come
    const q = ask('web 23: one mail');
    await vi.advanceTimersByTimeAsync(10_000);
    expect([q.code(), q.end()]).toEqual(['0a1b', 'waiting']);
    answer('0a1b yes');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(q.end()).toBeNull();
    const none = ask('web 23: one more mail');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(String(none.end())).toContain('every code has been used');
    expect(none.said).toEqual([]);
  });

  it('a refusal the app shows during the wait ends the step and the run within seconds', async () => {
    vi.useFakeTimers();
    let refused = false;
    let hangs = false;
    const page = { evaluate: () => (hangs ? new Promise(() => undefined) : Promise.resolve(refused)) } as unknown as LivePage;
    const said = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    let end: unknown = 'waiting';
    void stopWhenRefused(() => page, async () => { await peer.received('[ToWhom test] x', 'web 23: one mail'); })
      .then(() => { end = 'passed'; }, (e: unknown) => { end = e; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(said).toHaveBeenCalledTimes(1);
    hangs = true; // a page that does not answer is no refusal, and does not hold up the wait
    await vi.advanceTimersByTimeAsync(60_000);
    expect([end, blocked(24, 'web')]).toEqual(['waiting', false]);
    [hangs, refused] = [false, true];
    await vi.advanceTimersByTimeAsync(10_000);
    expect(String(end)).toContain('the provider refused the sign-in');
    expect(['web', 'desktop'].map((s) => blocked(24, s))).toEqual([true, true]);
  });

  it('a page that is gone does not end the wait', async () => {
    vi.useFakeTimers();
    const evaluate = vi.fn(async () => { throw new Error('closed'); });
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    let end: unknown = 'waiting';
    void stopWhenRefused(() => ({ evaluate }) as unknown as LivePage, async () => { await peer.received('x', 'web 23: one mail'); })
      .then(() => { end = 'passed'; }, (e: unknown) => { end = e; });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(evaluate).toHaveBeenCalled();
    expect(end).toBe('waiting');
  });

  it('the page of a step that has ended is not asked again', async () => {
    vi.useFakeTimers();
    const evaluate = vi.fn(async () => false);
    await stopWhenRefused(() => ({ evaluate }) as unknown as LivePage, async () => undefined);
    evaluate.mockClear();
    const q = ask('web 23: one mail');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(q.end()).toBe('waiting');
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('a no fails the step at once, and so does no answer in the end', async () => {
    vi.useFakeTimers();
    const no = ask('web 23: one mail');
    answer(`${no.code()} no`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(String(no.end())).toContain('the peer did not get');
    vi.restoreAllMocks();
    const silent = ask('web 23: one mail');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(String(silent.end())).toContain('nobody confirmed');
    expect(existsSync(join(state, 'peer-says.txt'))).toBe(true);
  });
});
