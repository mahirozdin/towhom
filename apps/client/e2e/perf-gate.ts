// SPDX-License-Identifier: AGPL-3.0-only
// P11.10 — the verdict of the client performance benches (docs/benchmarks/client-perf.md), kept free of Playwright so
// the unit tests (tests/perf-gate.test.ts) prove it.
//   * Budget: the [TARGET] p95 of docs/benchmarks/performance-budget.md. Every run records whether a metric's p95 is
//     over it; it fails the run only with `enforceBudget` (PERF_ENFORCE_BUDGET=1: a run on a reference device, TODO
//     P17.02), because a shared development host is not a reference device.
//   * Regression (performance-budget.md "Regression rule"): once the baseline holds a metric, the run fails when the
//     metric's median is over baseline median × load factor × 2 + 5 ms. The median, not the p95: on a shared host the
//     tail follows the host's load, the median follows the code. The load factor scales for a busier host: this run's
//     CPU calibration (a fixed in-page workload timed between the scenarios) over the baseline run's, never below 1, so
//     a quiet host never tightens the limit and a loaded one does not fail unchanged code. Without a baseline the gate
//     fails (`requireBaseline`), so a new surface or metric is never silently ungated.
//   * Second opinion (P14 review r2): the calibration follows the host's CPU share, not every spike of a shared host
//     (load average 61: Electron openCached 87.9 ms over a limit of 78.9 ms; the same code gave 16.9 ms on its rerun).
//     Other load only adds time, so a timing failure (a regression verdict; the 50 ms action feedback of
//     e2e/actions-support.ts) gets one second, fresh run and fails only when that run fails too. A real regression of
//     the code is in both runs. Other failures (no samples, no baseline, an enforced budget, a functional assertion)
//     never get a second run.

export const METRICS = ['list', 'openCached', 'openHtml', 'searchSimple', 'searchComplex', 'frame'] as const;
export type Metric = (typeof METRICS)[number];

/** [TARGET] p95 budgets (blueprint §16.1). */
export const BUDGET_MS: Record<Metric, number> = {
  list: 50, openCached: 100, openHtml: 100, searchSimple: 100, searchComplex: 300, frame: 16.7,
};
export const REGRESSION_FACTOR = 2;
export const REGRESSION_SLACK_MS = 5;

export interface Stats { n: number; median: number; p95: number; max: number }
export interface BaselineEntry { median: number; p95: number }
export interface SurfaceBaseline {
  /** Median of the CPU calibration workload in the baseline run. */
  calibrationMs: number;
  metrics: Partial<Record<Metric, BaselineEntry>>;
}
export type Baselines = Record<string, SurfaceBaseline>;

export interface Verdict {
  metric: Metric;
  median: number;
  p95: number;
  budget: number;
  overBudget: boolean;
  baselineMedian: number | null;
  loadFactor: number;
  regressionLimit: number | null;
  ok: boolean;
  reason: string;
}

/** Nearest-rank percentile (p in 0..100) of the samples; NaN for none. */
export function percentile(values: readonly number[], p: number): number {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return Number.NaN;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1] as number;
}

const round = (n: number) => Math.round(n * 10) / 10;

export function stats(values: readonly number[]): Stats {
  const ok = values.filter((v) => Number.isFinite(v));
  return { n: ok.length, median: round(percentile(ok, 50)), p95: round(percentile(ok, 95)), max: ok.length ? round(Math.max(...ok)) : Number.NaN };
}

export interface JudgeOptions {
  /** Fail when the p95 is over the budget (reference device run). */
  enforceBudget: boolean;
  /** Fail when the metric has no baseline (the gate corpus). */
  requireBaseline: boolean;
  /** This run's calibration median over the baseline's; values below 1 (or not finite) count as 1. */
  loadFactor?: number;
}

/** The load factor of a run: calibration now over calibration in the baseline run, at least 1. */
export function loadFactor(calibrationMs: number, baselineCalibrationMs: number | null | undefined): number {
  if (!baselineCalibrationMs || !(baselineCalibrationMs > 0) || !Number.isFinite(calibrationMs)) return 1;
  return Math.max(1, Math.round((calibrationMs / baselineCalibrationMs) * 100) / 100);
}

export function judge(metric: Metric, s: Stats, baseline: BaselineEntry | null | undefined, o: JudgeOptions): Verdict {
  const budget = BUDGET_MS[metric];
  const overBudget = !(s.p95 <= budget);
  const baselineMedian = baseline ? baseline.median : null;
  const factor = o.loadFactor !== undefined && Number.isFinite(o.loadFactor) && o.loadFactor > 1 ? o.loadFactor : 1;
  const regressionLimit = baselineMedian === null ? null : round(baselineMedian * factor * REGRESSION_FACTOR + REGRESSION_SLACK_MS);
  const base = { metric, median: s.median, p95: s.p95, budget, overBudget, baselineMedian, loadFactor: factor, regressionLimit };
  if (s.n === 0 || !Number.isFinite(s.median)) return { ...base, ok: false, reason: 'no samples' };
  if (regressionLimit !== null && s.median > regressionLimit) {
    return { ...base, ok: false, reason: `regression: median ${s.median} ms over baseline ${baselineMedian} ms × load ${factor} × ${REGRESSION_FACTOR} + ${REGRESSION_SLACK_MS} ms` };
  }
  if (regressionLimit === null && o.requireBaseline) return { ...base, ok: false, reason: 'no baseline' };
  if (overBudget && o.enforceBudget) return { ...base, ok: false, reason: `p95 ${s.p95} ms over the ${budget} ms budget` };
  return { ...base, ok: true, reason: overBudget ? `ok (p95 over the ${budget} ms budget: not a reference device)` : 'ok' };
}

/** A failure the host's load can cause: the median over the load-scaled regression limit. */
const timingFailure = (v: Verdict) => !v.ok && v.reason.startsWith('regression:');

/** Whether a run needs a second, fresh run: at least one metric failed on time. */
export function needsSecondRun(first: readonly Verdict[]): boolean {
  return first.some(timingFailure);
}

/**
 * The verdicts after a second run: a metric that failed on time in the first run takes its second-run verdict (and
 * names the first run's reason); every other verdict of the first run stands. Without a second run nothing changes.
 */
export function secondOpinion(first: readonly Verdict[], second: readonly Verdict[] | null): Verdict[] {
  return first.map((v) => {
    const again = second && timingFailure(v) ? second.find((w) => w.metric === v.metric) : undefined;
    return again ? { ...again, reason: `${again.reason} (second run; first run: ${v.reason})` } : v;
  });
}

/** A measured user-visible time over its budget (e2e/actions-support.ts): the one failure a second attempt may clear. */
export class OverBudget extends Error {
  override name = 'OverBudget';
}

/**
 * Runs `attempt(1)`; when it throws OverBudget, reports it to `onRetry` and runs `attempt(2)` (which must start from a
 * fresh state), whose outcome stands. Any other error fails at once.
 */
export async function withSecondOpinion(attempt: (n: 1 | 2) => Promise<void>, onRetry?: (e: OverBudget) => void): Promise<void> {
  try {
    await attempt(1);
  } catch (e) {
    if (!(e instanceof OverBudget)) throw e;
    onRetry?.(e);
    await attempt(2);
  }
}
