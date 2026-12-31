// SPDX-License-Identifier: AGPL-3.0-only
// P11.10 — the verdict of the client performance benches (e2e/perf-gate.ts): nearest-rank percentiles, the [TARGET]
// budgets of docs/benchmarks/performance-budget.md, and the regression rule (median over baseline × load factor × 2 + 5 ms
// fails; the load factor is this run's CPU calibration over the baseline's, never below 1; no baseline fails; the budget
// fails only on a reference-device run). Expected values come from those rules.
import { describe, expect, it } from 'vitest';
import { BUDGET_MS, METRICS, OverBudget, judge, loadFactor, needsSecondRun, percentile, secondOpinion, stats, withSecondOpinion } from '../e2e/perf-gate';

const GATE = { enforceBudget: false, requireBaseline: true };

describe('percentile (nearest rank)', () => {
  it('p50 and p95 of 1..20, unsorted', () => {
    const xs = [20, 3, 7, 1, 15, 2, 19, 4, 18, 5, 17, 6, 16, 8, 14, 9, 13, 10, 12, 11];
    expect(percentile(xs, 50)).toBe(10);
    expect(percentile(xs, 95)).toBe(19);
    expect(percentile(xs, 100)).toBe(20);
  });
  it('one sample, empty, non-finite samples ignored', () => {
    expect(percentile([42], 95)).toBe(42);
    expect(percentile([], 95)).toBeNaN();
    expect(percentile([Number.NaN, 5, Number.POSITIVE_INFINITY], 50)).toBe(5);
  });
  it('a single slow sample in 20 is the p95 only when it is the 19th rank or above', () => {
    expect(percentile([...Array(19).fill(10), 500], 95)).toBe(10);
    expect(percentile([...Array(18).fill(10), 400, 500], 95)).toBe(400);
  });
  it('stats rounds to 0.1 ms', () => {
    expect(stats([1.04, 2.06, 3.01])).toEqual({ n: 3, median: 2.1, p95: 3, max: 3 });
    expect(stats([]).n).toBe(0);
  });
});

describe('budgets', () => {
  it('match performance-budget.md', () => {
    expect(BUDGET_MS).toEqual({ list: 50, openCached: 100, openHtml: 100, searchSimple: 100, searchComplex: 300, frame: 16.7,
      folderMany: 50, folderFew: 50, folderNone: 50, listWhileScan: 100, primary: 50 });
    expect([...METRICS]).toEqual(Object.keys(BUDGET_MS));
  });
});

describe('judge', () => {
  const s = (median: number, p95: number) => ({ n: 20, median, p95, max: p95 });

  it('passes within the regression limit, records but does not fail an over-budget p95 on a development host', () => {
    const v = judge('list', s(19, 138), { median: 20, p95: 140 }, GATE);
    expect(v).toMatchObject({ ok: true, overBudget: true, regressionLimit: 45, budget: 50 });
  });
  it('fails a median over baseline × 2 + 5 ms, passes exactly at it', () => {
    expect(judge('searchSimple', s(45.1, 60), { median: 20, p95: 60 }, GATE)).toMatchObject({ ok: false, regressionLimit: 45 });
    expect(judge('searchSimple', s(45, 60), { median: 20, p95: 60 }, GATE).ok).toBe(true);
    expect(judge('frame', s(13.1, 15), { median: 4, p95: 9 }, GATE)).toMatchObject({ ok: false, regressionLimit: 13 });
  });
  it('fails without a baseline when one is required, passes without when not (development corpus)', () => {
    expect(judge('openCached', s(10, 20), undefined, GATE)).toMatchObject({ ok: false, reason: 'no baseline' });
    expect(judge('openCached', s(10, 20), null, { enforceBudget: false, requireBaseline: false }).ok).toBe(true);
  });
  it('fails an over-budget p95 on a reference-device run, at the budget passes', () => {
    const ref = { enforceBudget: true, requireBaseline: true };
    expect(judge('openHtml', s(50, 100.1), { median: 50, p95: 90 }, ref)).toMatchObject({ ok: false, overBudget: true });
    expect(judge('openHtml', s(50, 100), { median: 50, p95: 90 }, ref)).toMatchObject({ ok: true, overBudget: false });
    expect(judge('frame', s(5, 16.8), { median: 5, p95: 9 }, ref).ok).toBe(false);
  });
  it('a busier host widens the limit by the load factor, a quieter one never narrows it', () => {
    // baseline median 20 ms: limit 45 ms at factor 1, 20 × 3 × 2 + 5 = 125 ms at factor 3
    expect(judge('list', s(100, 200), { median: 20, p95: 60 }, { ...GATE, loadFactor: 3 })).toMatchObject({ ok: true, regressionLimit: 125, loadFactor: 3 });
    expect(judge('list', s(126, 200), { median: 20, p95: 60 }, { ...GATE, loadFactor: 3 }).ok).toBe(false);
    expect(judge('list', s(46, 60), { median: 20, p95: 60 }, { ...GATE, loadFactor: 0.5 })).toMatchObject({ ok: false, regressionLimit: 45, loadFactor: 1 });
    expect(judge('list', s(46, 60), { median: 20, p95: 60 }, { ...GATE, loadFactor: Number.NaN }).regressionLimit).toBe(45);
  });
  it('load factor: calibration now over calibration at baseline, at least 1, 1 without a baseline', () => {
    expect(loadFactor(30, 10)).toBe(3);
    expect(loadFactor(12.5, 10)).toBe(1.25);
    expect(loadFactor(5, 10)).toBe(1);
    expect(loadFactor(30, null)).toBe(1);
    expect(loadFactor(30, 0)).toBe(1);
    expect(loadFactor(Number.NaN, 10)).toBe(1);
  });
  it('fails a metric with no samples', () => {
    expect(judge('list', stats([]), { median: 1, p95: 1 }, GATE)).toMatchObject({ ok: false, reason: 'no samples' });
  });
});

// P14 review r2 — a load spike on the shared host failed unchanged code (Electron openCached median 87.9 ms over a
// limit of 78.9 ms at load average 61; Chromium searchComplex 60.3 ms over 53.4 ms; one 50 ms action feedback): every one
// passed on its rerun. Other load only adds time, so a timing failure gets one second run; it fails only when the
// second run fails too. A real regression of the code (2× under the same load) fails both runs.
describe('second opinion for timing failures', () => {
  const s = (median: number) => ({ n: 20, median, p95: median, max: median });
  const base = { median: 16.8, p95: 17.9 };
  const run = (openCached: number, list = 19) => [
    judge('list', s(list), { median: 19.1, p95: 20.3 }, { ...GATE, loadFactor: 2.2 }),
    judge('openCached', s(openCached), base, { ...GATE, loadFactor: 2.2 }),
  ];

  it('the P14 Electron spike: over the limit in the first run, within it in the second → the metric passes', () => {
    const first = run(87.9);
    expect(first[1]).toMatchObject({ ok: false, regressionLimit: 78.9 });
    expect(needsSecondRun(first)).toBe(true);
    const out = secondOpinion(first, run(16.9));
    expect(out.map((v) => v.ok)).toEqual([true, true]);
    expect(out[1]?.median).toBe(16.9);
    expect(out[1]?.reason).toContain('first run: regression: median 87.9 ms');
  });
  it('over the limit in both runs → the metric fails with both runs named', () => {
    const out = secondOpinion(run(87.9), run(90));
    expect(out[1]).toMatchObject({ ok: false, median: 90 });
    expect(out[1]?.reason).toContain('regression: median 90 ms');
    expect(out[1]?.reason).toContain('first run: regression: median 87.9 ms');
  });
  it('a metric that passed in the first run keeps its first verdict, even if the second run is slower', () => {
    const out = secondOpinion(run(87.9, 19), run(16.9, 200));
    expect(out[0]).toMatchObject({ ok: true, median: 19 });
  });
  it('no second run when every metric passed, or only non-timing failures (no samples, no baseline, enforced budget)', () => {
    expect(needsSecondRun(run(16.9))).toBe(false);
    expect(needsSecondRun([judge('list', stats([]), { median: 1, p95: 1 }, GATE)])).toBe(false);
    expect(needsSecondRun([judge('openCached', s(10), undefined, GATE)])).toBe(false);
    const ref = { enforceBudget: true, requireBaseline: true };
    expect(needsSecondRun([judge('openHtml', s(150), { median: 100, p95: 120 }, ref)])).toBe(false);
  });
  it('a non-timing failure is never replaced by the second run', () => {
    const noBaseline = judge('openCached', s(10), undefined, GATE);
    const out = secondOpinion([noBaseline], [judge('openCached', s(10), base, GATE)]);
    expect(out[0]).toEqual(noBaseline);
  });
  it('without a second run the first verdicts stand', () => {
    const first = run(87.9);
    expect(secondOpinion(first, null)).toEqual(first);
  });

  it('withSecondOpinion: over budget once → a second attempt that passes is enough', async () => {
    const attempts: number[] = [];
    const retried: string[] = [];
    await withSecondOpinion(async (n) => {
      attempts.push(n);
      if (n === 1) throw new OverBudget('archive: 61.2 ms ≥ 50 ms');
    }, (e) => retried.push(e.message));
    expect(attempts).toEqual([1, 2]);
    expect(retried).toEqual(['archive: 61.2 ms ≥ 50 ms']);
  });
  it('withSecondOpinion: over budget twice → fails with the second attempt\'s error', async () => {
    await expect(withSecondOpinion(async (n) => {
      throw new OverBudget(`attempt ${n} over`);
    }, undefined, () => false)).rejects.toThrow('attempt 2 over');
  });
  // K2 of P25: 51.2 ms (Chromium) and 104 ms (Firefox) beside two image builds, load average 40 on 24 processors
  it('withSecondOpinion: an overloaded machine measures again, five times at most and with the same budget', async () => {
    const attempts: number[] = [];
    await withSecondOpinion(async (n) => {
      attempts.push(n);
      if (n < 4) throw new OverBudget(`attempt ${n} over`);
    }, undefined, () => true);
    expect(attempts).toEqual([1, 2, 3, 4]);
    await expect(withSecondOpinion(async (n) => {
      throw new OverBudget(`attempt ${n} over`);
    }, undefined, () => true)).rejects.toThrow('attempt 5 over');
    await expect(withSecondOpinion(async (n) => {
      throw n < 3 ? new OverBudget('over') : new Error('outbox mismatch');
    }, undefined, () => true)).rejects.toThrow('outbox mismatch');
  });
  it('withSecondOpinion: any other failure fails at once, without a second attempt', async () => {
    const attempts: number[] = [];
    await expect(withSecondOpinion(async (n) => {
      attempts.push(n);
      throw new Error('outbox mismatch');
    })).rejects.toThrow('outbox mismatch');
    expect(attempts).toEqual([1]);
  });
  it('withSecondOpinion: a first attempt within budget runs once', async () => {
    const attempts: number[] = [];
    await withSecondOpinion(async (n) => {
      attempts.push(n);
    });
    expect(attempts).toEqual([1]);
  });
});
