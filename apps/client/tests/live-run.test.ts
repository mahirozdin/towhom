// SPDX-License-Identifier: AGPL-3.0-only
// P23.09 — what ends or holds up a live run (e2e/live-run.ts), as on the live account: a refusal of the provider stops both
// surfaces for good, and a step that sent mail is over only when a person has confirmed what the peer got. Expected values:
// docs/development/live-mvp/p23-live-acceptance.md, "Stop at once" and steps 23, 24 and 26 of the checklist.
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
    expect([11, 12, 31, 32].map((n) => blocked(n, 'web'))).toEqual([false, true, true, false]);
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
