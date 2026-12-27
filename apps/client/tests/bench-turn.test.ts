// SPDX-License-Identifier: AGPL-3.0-only
// P17.26 — turn-taking of the benches in verify:smoke (e2e/bench-turn.ts): the surfaces seed side by side, but each one
// measures alone — after `open` (the functional e2e and the image build are over), after every surface has seeded, and
// after every surface before it in the list has ended.
import { appendFileSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { benchTurn } from '../e2e/bench-turn';

let dir = '';
const mark = (name: string) => writeFileSync(join(dir, name), '');
const turn = (id: string, timeoutMs = 5_000) => benchTurn({ dir, id, timeoutMs, pollMs: 5 });
const settled = async (p: Promise<void>) => {
  const pending = Symbol('pending');
  return (await Promise.race([p, new Promise((r) => setTimeout(() => r(pending), 60))])) !== pending;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bench-turn-'));
  writeFileSync(join(dir, 'order'), 'a\nb\nc\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('benchTurn', () => {
  it('is no wait at all outside verify:smoke', async () => {
    await benchTurn({ dir: undefined, id: undefined });
  });

  it('waits for the gate and for every other surface to finish seeding', async () => {
    const a = turn('a');
    expect(await settled(a)).toBe(false);
    expect(existsSync(join(dir, 'ready-a'))).toBe(true);
    mark('ready-b');
    mark('ready-c');
    expect(await settled(a)).toBe(false); // the functional e2e still run
    mark('open');
    await a;
  });

  it('measures one surface at a time, in the listed order', async () => {
    mark('open');
    const c = turn('c');
    const b = turn('b');
    await turn('a');
    expect(await settled(b)).toBe(false);
    mark('done-a');
    await b;
    expect(await settled(c)).toBe(false);
    mark('done-b');
    await c;
  });

  it('does not wait for the seeding of a surface that ended without it (a crashed bench)', async () => {
    mark('open');
    mark('done-b');
    mark('ready-c');
    await turn('a');
  });

  it('fails instead of measuring beside another surface when its turn never comes', async () => {
    mark('open');
    await expect(turn('b', 40)).rejects.toThrow(/bench turn of b.*a/);
  });

  it('keeps waiting while the run moves on, however long the surfaces before it take together (P17 review r1)', async () => {
    const limit = 1_000;
    const c = turn('c', limit);
    for (const step of ['open', 'ready-a', 'ready-b', 'done-a', 'done-b']) {
      await new Promise((r) => setTimeout(r, limit / 4));
      mark(step);
    }
    await c;
  });

  it('counts the end of the image builds as a step: the timed UX scenarios run between it and `open` (P17.26)', async () => {
    const limit = 1_000;
    for (const m of ['ready-b', 'ready-c']) mark(m);
    const a = turn('a', limit);
    for (const step of ['quiet', 'open']) {
      await new Promise((r) => setTimeout(r, limit * 0.7));
      mark(step);
    }
    await a;
  });

  it('counts the seeding of a surface before it as a step, though that surface still has to measure (P17 review r2)', async () => {
    const limit = 1_000;
    mark('open');
    const c = turn('c', limit);
    for (const step of ['ready-a', 'ready-b']) {
      await new Promise((r) => setTimeout(r, limit * 0.6));
      mark(step);
    }
    mark('done-a');
    mark('done-b');
    await c;
  });

  it('counts what a functional lane reports as a step: one lane may run longer than the limit (P20 review r2)', async () => {
    const limit = 1_000;
    for (const m of ['ready-b', 'ready-c']) mark(m);
    symlinkSync(join(dir, 'lane-app.log'), join(dir, 'progress-app')); // made before the lane writes its log
    const a = turn('a', limit);
    for (let i = 1; i <= 4; i++) {
      await new Promise((r) => setTimeout(r, limit * 0.4));
      appendFileSync(join(dir, 'lane-app.log'), `[${i}/4] a test\n`);
    }
    mark('open');
    await a;
  });

  it('fails when the functional lane reports nothing more', async () => {
    writeFileSync(join(dir, 'progress-app'), '[1/4] a test\n');
    await expect(turn('a', 40)).rejects.toThrow(/no step for 40 ms.*the functional e2e/);
  });

  it('tells the caller how long the wait may last, so its own time limit does not count it (P20 review r2)', async () => {
    const limits: number[] = [];
    for (const m of ['ready-b', 'ready-c']) mark(m);
    const a = benchTurn({ dir, id: 'a', timeoutMs: 1_000, pollMs: 5 }, (ms) => limits.push(ms));
    await new Promise((r) => setTimeout(r, 200));
    mark('quiet');
    await new Promise((r) => setTimeout(r, 200));
    mark('open');
    await a;
    expect(limits[0]).toBeGreaterThanOrEqual(1_000);
    expect(limits.at(-1)).toBeGreaterThanOrEqual(1_150);
  });

  it('refuses a surface the run does not know', async () => {
    await expect(turn('x')).rejects.toThrow(/not in/);
  });
});
