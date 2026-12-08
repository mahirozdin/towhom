// SPDX-License-Identifier: AGPL-3.0-only
// Pure frame-time statistics for the G-01 scroll benchmark (P1.02). No DOM access, so the K1 test
// can run it directly under Node. Budget: 16.7 ms per frame at 60 Hz (performance budget, [TARGET]).

export const FRAME_BUDGET_MS = 16.7;

export interface FrameStats {
  frames: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  overBudget: number;
  overBudgetPct: number;
  /** Frames that missed at least one vsync (interval > 1.5 × budget); 16.8 ms vsync jitter is not a miss. */
  missed: number;
  missedPct: number;
  budgetMs: number;
}

/** Nearest-rank percentile (p in 0..100) of an already sorted, non-empty array. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new Error('percentile of an empty sample');
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/** Frame intervals (ms) from consecutive requestAnimationFrame timestamps; non-finite or non-increasing stamps are dropped. */
export function frameIntervals(timestamps: readonly number[]): number[] {
  const out: number[] = [];
  let prev: number | undefined;
  for (const t of timestamps) {
    if (!Number.isFinite(t)) continue;
    if (prev !== undefined && t > prev) out.push(t - prev);
    if (prev === undefined || t > prev) prev = t;
  }
  return out;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export function frameStats(intervals: readonly number[], budgetMs = FRAME_BUDGET_MS): FrameStats {
  if (intervals.length === 0) throw new Error('no frames recorded');
  const sorted = [...intervals].sort((a, b) => a - b);
  const overBudget = intervals.filter((d) => d > budgetMs).length;
  const missed = intervals.filter((d) => d > budgetMs * 1.5).length;
  return {
    frames: intervals.length,
    p50: round1(percentile(sorted, 50)),
    p95: round1(percentile(sorted, 95)),
    p99: round1(percentile(sorted, 99)),
    max: round1(sorted[sorted.length - 1]),
    overBudget,
    overBudgetPct: round1((overBudget / intervals.length) * 100),
    missed,
    missedPct: round1((missed / intervals.length) * 100),
    budgetMs,
  };
}
