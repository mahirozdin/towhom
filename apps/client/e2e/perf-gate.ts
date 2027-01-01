// SPDX-License-Identifier: AGPL-3.0-only
// P11.10 — the verdict of the client performance benches (docs/benchmarks/client-perf.md), kept free of Playwright so
// the unit tests (tests/perf-gate.test.ts) prove it.
//   * Budget: the [TARGET] p95 of docs/benchmarks/performance-budget.md. Every run records whether a metric's p95 is
//     over it; it fails the run only with `enforceBudget` (PERF_ENFORCE_BUDGET=1: a run on a reference device, TODO
//     P17.14), because a shared development host is not a reference device.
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
//   * Quiet machine (P24.14): on a busy machine a measured time is also the time of the other work, and more runs would only let
//     a slow action pass. So `untilQuiet` waits before the first timed window of the action feedback until the one-minute load
//     average is at or below the number of processors, ten minutes at most. Then the budget decides, quiet or not;
//     tests/load/api.rs has the same rule for the metadata API.

import { availableParallelism, loadavg } from 'node:os';

export const METRICS = ['list', 'openCached', 'openHtml', 'searchSimple', 'searchComplex', 'frame',
  // the user's own folders (P25.06): the first page of a folder of half the mail, of 50 messages and of none, and any list while a scan runs
  'folderMany', 'folderFew', 'folderNone', 'listWhileScan',
  // Primary with 70 % of the mail in eight pinned folders (P26.01)
  'primary'] as const;
export type Metric = (typeof METRICS)[number];

/** [TARGET] p95 budgets (blueprint §16.1). */
export const BUDGET_MS: Record<Metric, number> = {
  list: 50, openCached: 100, openHtml: 100, searchSimple: 100, searchComplex: 300, frame: 16.7,
  folderMany: 50, folderFew: 50, folderNone: 50, listWhileScan: 100, primary: 50,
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

/** The part of a verdict the second opinion reads (the list/open/search verdicts and the start-up ones). */
interface Judged { metric: string; ok: boolean; reason: string }

/** A failure the host's load can cause: the median over the load-scaled regression limit. */
const timingFailure = (v: Judged) => !v.ok && v.reason.startsWith('regression:');

/** Whether a run needs a second, fresh run: at least one metric failed on time. */
export function needsSecondRun(first: readonly Judged[]): boolean {
  return first.some(timingFailure);
}

/**
 * The verdicts after a second run: a metric that failed on time in the first run takes its second-run verdict (and
 * names the first run's reason); every other verdict of the first run stands. Without a second run nothing changes.
 */
export function secondOpinion<V extends Judged>(first: readonly V[], second: readonly V[] | null): V[] {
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

/** How long a run waits for a quiet machine before its first timed window, in all. */
export const QUIET_WAIT_MS = 600_000;
const QUIET_POLL_MS = 5_000;

export interface Quiet { quiet: boolean; load: number; cpus: number; waitedMs: number }
export interface QuietMachine { load: () => number; cpus: number; now: () => number; sleep: (ms: number) => Promise<unknown>; say: (line: string) => void }

/**
 * Waits until the one-minute load average is at or below the number of processors, at most QUIET_WAIT_MS, with a line per
 * minute. It never fails and never measures: the caller measures once after it, and the budget decides. A system without a
 * load average (Windows) reads 0 and does not wait.
 */
export async function untilQuiet(o: Partial<QuietMachine> = {}): Promise<Quiet> {
  const { load = () => loadavg()[0] ?? 0, cpus = availableParallelism(), now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), say = console.log } = o;
  const start = now();
  for (let said = 0; ;) {
    const at = load();
    const waitedMs = now() - start;
    if (at <= cpus || waitedMs >= QUIET_WAIT_MS) return { quiet: at <= cpus, load: at, cpus, waitedMs };
    if (waitedMs >= said * 60_000) {
      say(`waiting for a quiet machine: load ${at.toFixed(1)} on ${cpus} processors, ${Math.floor(waitedMs / 60_000)} of ${QUIET_WAIT_MS / 60_000} minutes`);
      said = Math.floor(waitedMs / 60_000) + 1;
    }
    await sleep(QUIET_POLL_MS);
  }
}

// ── P17.12: start-up and desktop memory (docs/benchmarks/startup-memory.md) ────────────────────────────────────────
//   coldLoad     web first load to interactive: a fresh browser profile (no HTTP cache, no service worker) loads the
//                production build of the shipped index.html over the broadband profile → the sign-in form's address
//                field and button are in the DOM, a frame was painted and a task ran after it          ≤ 2.5 s
//   warmStart    web (Chromium, Firefox): a new load of the start-up harness in the profile that holds the app-shell worker and
//                the persisted store (OPFS); Electron: a relaunch of the shell on the same profile → the newest rows
//                of the cached inbox in the frame (web from navigation start, Electron from process launch) ≤ 1 s
//   memoryIdle   Electron process tree (every process of app.getAppMetrics(), working set) with the cached inbox
//                shown and nothing happening                                                              ≤ 300 MB
//   memoryActive the same with a thread open (large HTML message) and the reply composer holding its quoted history ≤ 500 MB
// Times follow the regression rule above (median over baseline × load factor × 2 + 5 ms fails). Memory does not
// follow the host's CPU load: it fails over baseline × 1.25 + 25 MB, without a load factor. Budgets fail only with
// `enforceBudget` (reference device, P17.14), as for every client metric.

export const STARTUP_METRICS = ['coldLoad', 'warmStart', 'memoryIdle', 'memoryActive'] as const;
export type StartupMetric = (typeof STARTUP_METRICS)[number];

/** [TARGET] p95 budgets (blueprint §16.1): milliseconds for the start-up times, MB for the Electron process tree. */
export const STARTUP_BUDGET: Record<StartupMetric, number> = {
  coldLoad: 2500, warmStart: 1000, memoryIdle: 300, memoryActive: 500,
};
export const STARTUP_UNIT: Record<StartupMetric, 'ms' | 'MB'> = {
  coldLoad: 'ms', warmStart: 'ms', memoryIdle: 'MB', memoryActive: 'MB',
};
/** The surfaces each start-up metric is measured on (the registry, infra/perf/budget.json, names the same). */
export const STARTUP_SURFACES: Record<StartupMetric, readonly string[]> = {
  coldLoad: ['chromium', 'firefox', 'webkit'],
  // WebKit on Linux is WebKitGTK, which ships OPFS switched off (G-02, docs/benchmarks/g02-local-store.md): no persisted
  // store, so no cached inbox to start into; Safari's warm start is the Apple Silicon Mac run (TODO P17.14).
  warmStart: ['chromium', 'firefox', 'electron'],
  memoryIdle: ['electron'],
  memoryActive: ['electron'],
};
export const MEMORY_REGRESSION_FACTOR = 1.25;
export const MEMORY_REGRESSION_SLACK_MB = 25;

export interface StartupVerdict {
  metric: StartupMetric;
  unit: 'ms' | 'MB';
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

export interface StartupBaseline {
  calibrationMs: number;
  metrics: Partial<Record<StartupMetric, BaselineEntry>>;
}
export type StartupBaselines = Record<string, StartupBaseline>;

/** The start-up metrics a surface measures, in STARTUP_METRICS order. */
export function startupMetricsOf(surface: string): StartupMetric[] {
  return STARTUP_METRICS.filter((m) => STARTUP_SURFACES[m].includes(surface));
}

/**
 * P17.20 — the web warm start is defined with the app-shell worker answering the build files (startup.spec.ts): a run
 * whose worker did not register, or in which any measured tab was not controlled by it, measured a different start and
 * fails. `sw` is the harness's registration state, `controlled` one entry per measured warm start. Null = ok.
 */
export function warmStartWorkerGap(sw: string, controlled: readonly boolean[]): string | null {
  if (sw !== 'registered') return `app-shell worker ${sw}, not registered`;
  if (controlled.length === 0) return 'no warm start measured';
  const n = controlled.filter(Boolean).length;
  return n === controlled.length ? null : `app-shell worker controlled ${n}/${controlled.length} warm starts`;
}

/** What one warm start loaded: same-origin build files (not the page, the worker script or the backend), and hits. */
export interface AppShellCacheProbe {
  /** Build files the warm start loaded. */
  readonly files: number;
  /** Of those, the files answered from the app-shell cache (`towhom-shell-<version>`; `warmStartCacheProbe`). */
  readonly hits: number;
}

/** One resource timing entry of a warm start: its URL and what initiated it. */
export interface LoadedResource {
  readonly name: string;
  readonly initiatorType: string;
}

/**
 * The build files a warm start loaded, by path, once each: same origin as `pageUrl`; not an .html page, the worker
 * script or the backend /api; and not the browser's own `/favicon.ico` request for a page that declares no icon
 * (Firefox makes it, initiator "other"; the build ships no such file and the page never asked for it). With an icon
 * link the page itself loads the file, and it counts.
 */
export function warmStartBuildFiles(entries: readonly LoadedResource[], pageUrl: string, iconLinked: boolean): string[] {
  const origin = new URL(pageUrl).origin;
  const loaded = new Set<string>();
  for (const e of entries) {
    const u = new URL(e.name, pageUrl);
    const p = u.pathname;
    if (u.origin !== origin || p === '/sw.js' || p.endsWith('.html') || p === '/api' || p.startsWith('/api/')) continue;
    if (p === '/favicon.ico' && !iconLinked) continue;
    loaded.add(p);
  }
  return [...loaded];
}

/**
 * P17.24 — which build files of one warm start the worker answered from the app-shell cache. The cache holding a file is
 * not enough: a worker that forwards the request leaves it there too. `network` is what the server was asked for during
 * this warm start; it serves the build `no-store` there (startup-support.ts `startBroadbandServer`), so a forwarded file
 * cannot hide in the HTTP cache. A hit is held by the cache and was not asked for; a file only the server saw (loaded by
 * the store Worker, outside the page's timeline) is a loaded file and a miss.
 */
export function warmStartCacheProbe(loaded: readonly string[], held: readonly string[], network: readonly string[]): AppShellCacheProbe {
  const files = [...new Set([...loaded, ...network])];
  return { files: files.length, hits: files.filter((f) => held.includes(f) && !network.includes(f)).length };
}

/**
 * P17.22 — a worker that registered and controls the tab still serves nothing when its precache manifest is missing or
 * empty (appShellWorker.ts installs no handler): the build files then come from the network or the HTTP cache, a
 * different start. Each measured warm start must have loaded build files, every one answered from the app-shell cache.
 * One probe per measured warm start. Null = ok.
 */
export function warmStartCacheGap(probes: readonly AppShellCacheProbe[]): string | null {
  if (probes.length === 0) return 'no warm start measured';
  const empty = probes.filter((p) => p.files === 0).length;
  if (empty > 0) return `${empty}/${probes.length} warm starts loaded no build file`;
  const missed = probes.filter((p) => p.hits < p.files).length;
  if (missed === 0) return null;
  const files = probes.reduce((n, p) => n + p.files, 0);
  const hits = probes.reduce((n, p) => n + Math.min(p.hits, p.files), 0);
  return `app-shell cache missed build files in ${missed}/${probes.length} warm starts (${hits}/${files} hits)`;
}

export function judgeStartup(metric: StartupMetric, s: Stats, baseline: BaselineEntry | null | undefined, o: JudgeOptions): StartupVerdict {
  const unit = STARTUP_UNIT[metric];
  const budget = STARTUP_BUDGET[metric];
  const overBudget = !(s.p95 <= budget);
  const baselineMedian = baseline ? baseline.median : null;
  const factor = unit === 'ms' && o.loadFactor !== undefined && Number.isFinite(o.loadFactor) && o.loadFactor > 1 ? o.loadFactor : 1;
  const regressionLimit = baselineMedian === null ? null
    : unit === 'ms' ? round(baselineMedian * factor * REGRESSION_FACTOR + REGRESSION_SLACK_MS)
      : round(baselineMedian * MEMORY_REGRESSION_FACTOR + MEMORY_REGRESSION_SLACK_MB);
  const base = { metric, unit, median: s.median, p95: s.p95, budget, overBudget, baselineMedian, loadFactor: factor, regressionLimit };
  if (s.n === 0 || !Number.isFinite(s.median)) return { ...base, ok: false, reason: 'no samples' };
  if (regressionLimit !== null && s.median > regressionLimit) {
    const rule = unit === 'ms'
      ? `baseline ${baselineMedian} ms × load ${factor} × ${REGRESSION_FACTOR} + ${REGRESSION_SLACK_MS} ms`
      : `baseline ${baselineMedian} MB × ${MEMORY_REGRESSION_FACTOR} + ${MEMORY_REGRESSION_SLACK_MB} MB`;
    // Memory is not a timing failure: no second run clears it (the reason does not start with "regression:").
    return { ...base, ok: false, reason: `${unit === 'ms' ? 'regression' : 'memory regression'}: median ${s.median} ${unit} over ${rule}` };
  }
  if (regressionLimit === null && o.requireBaseline) return { ...base, ok: false, reason: 'no baseline' };
  if (overBudget && o.enforceBudget) return { ...base, ok: false, reason: `p95 ${s.p95} ${unit} over the ${budget} ${unit} budget` };
  return { ...base, ok: true, reason: overBudget ? `ok (p95 over the ${budget} ${unit} budget: not a reference device)` : 'ok' };
}
