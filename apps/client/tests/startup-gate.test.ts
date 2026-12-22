// SPDX-License-Identifier: AGPL-3.0-only
// P17.12 — the verdict of the start-up and desktop memory benches (e2e/perf-gate.ts, docs/benchmarks/startup-memory.md):
// the §16.1 [TARGET] budgets (web first load ≤ 2.5 s, web/desktop warm start ≤ 1 s, Electron idle ≤ 300 MB and active
// ≤ 500 MB), the surfaces each one is measured on, and the regression rule — times like every client metric (median over
// baseline × load factor × 2 + 5 ms fails), memory over baseline × 1.25 + 25 MB without a load factor (memory does not
// follow the host's CPU load) and never cleared by a second run. Expected values come from those rules.
import { describe, expect, it } from 'vitest';
import {
  STARTUP_BUDGET, STARTUP_METRICS, STARTUP_SURFACES, STARTUP_UNIT, judgeStartup, needsSecondRun, secondOpinion, startupMetricsOf, stats,
  warmStartBuildFiles, warmStartCacheGap, warmStartCacheProbe, warmStartWorkerGap,
} from '../e2e/perf-gate';

const GATE = { enforceBudget: false, requireBaseline: true };

describe('start-up budgets and surfaces', () => {
  it('match performance-budget.md §16.1', () => {
    expect(STARTUP_BUDGET).toEqual({ coldLoad: 2500, warmStart: 1000, memoryIdle: 300, memoryActive: 500 });
    expect(STARTUP_UNIT).toEqual({ coldLoad: 'ms', warmStart: 'ms', memoryIdle: 'MB', memoryActive: 'MB' });
    expect([...STARTUP_METRICS]).toEqual(Object.keys(STARTUP_BUDGET));
  });
  it('cold load in the browsers, warm start where a store persists (not WebKitGTK: no OPFS), memory in Electron only', () => {
    expect(STARTUP_SURFACES.coldLoad).toEqual(['chromium', 'firefox', 'webkit']);
    expect(STARTUP_SURFACES.warmStart).toEqual(['chromium', 'firefox', 'electron']);
    expect(startupMetricsOf('chromium')).toEqual(['coldLoad', 'warmStart']);
    expect(startupMetricsOf('webkit')).toEqual(['coldLoad']);
    expect(startupMetricsOf('electron')).toEqual(['warmStart', 'memoryIdle', 'memoryActive']);
    expect(startupMetricsOf('android')).toEqual([]);
  });
});

describe('judgeStartup: times', () => {
  const base = { median: 400, p95: 450 };
  it('passes within baseline × 2 + 5 ms, fails above it, exactly at it passes', () => {
    expect(judgeStartup('coldLoad', stats([805]), base, GATE)).toMatchObject({ ok: true, regressionLimit: 805, unit: 'ms' });
    const v = judgeStartup('coldLoad', stats([805.2]), base, GATE);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('regression: median 805.2 ms over baseline 400 ms × load 1 × 2 + 5 ms');
  });
  it('a busier host widens the limit by the load factor, a quieter one never narrows it', () => {
    expect(judgeStartup('warmStart', stats([1200]), base, { ...GATE, loadFactor: 1.5 })).toMatchObject({ ok: true, regressionLimit: 1205 });
    expect(judgeStartup('warmStart', stats([805.2]), base, { ...GATE, loadFactor: 0.5 })).toMatchObject({ ok: false, regressionLimit: 805 });
  });
  it('an over-budget p95 is recorded on a development host and fails only on a reference-device run', () => {
    const slow = stats([2400, 2600]);
    const dev = judgeStartup('coldLoad', slow, { median: 2000, p95: 2200 }, GATE);
    expect(dev).toMatchObject({ ok: true, overBudget: true, budget: 2500 });
    expect(dev.reason).toBe('ok (p95 over the 2500 ms budget: not a reference device)');
    const ref = judgeStartup('coldLoad', slow, { median: 2000, p95: 2200 }, { ...GATE, enforceBudget: true });
    expect(ref).toMatchObject({ ok: false, reason: 'p95 2600 ms over the 2500 ms budget' });
    expect(judgeStartup('warmStart', stats([1000]), { median: 600, p95: 650 }, { ...GATE, enforceBudget: true }).ok).toBe(true);
  });
  it('fails without a baseline when one is required, and with no samples', () => {
    expect(judgeStartup('warmStart', stats([300]), null, GATE)).toMatchObject({ ok: false, reason: 'no baseline' });
    expect(judgeStartup('warmStart', stats([300]), null, { ...GATE, requireBaseline: false }).ok).toBe(true);
    expect(judgeStartup('warmStart', stats([]), base, GATE)).toMatchObject({ ok: false, reason: 'no samples' });
  });
});

describe('judgeStartup: memory', () => {
  const base = { median: 240, p95: 250 };
  it('fails over baseline × 1.25 + 25 MB, at it passes; the load factor does not apply', () => {
    expect(judgeStartup('memoryIdle', stats([325]), base, { ...GATE, loadFactor: 3 })).toMatchObject({ ok: true, regressionLimit: 325, loadFactor: 1, unit: 'MB' });
    const v = judgeStartup('memoryIdle', stats([325.1]), base, { ...GATE, loadFactor: 3 });
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('memory regression: median 325.1 MB over baseline 240 MB × 1.25 + 25 MB');
  });
  it('budgets in MB: idle 300, active 500, enforced only on a reference device', () => {
    const idle = judgeStartup('memoryIdle', stats([310]), { median: 300, p95: 300 }, GATE);
    expect(idle).toMatchObject({ ok: true, overBudget: true, budget: 300 });
    expect(idle.reason).toBe('ok (p95 over the 300 MB budget: not a reference device)');
    expect(judgeStartup('memoryActive', stats([510]), { median: 480, p95: 490 }, { ...GATE, enforceBudget: true }))
      .toMatchObject({ ok: false, reason: 'p95 510 MB over the 500 MB budget' });
    expect(judgeStartup('memoryActive', stats([500]), { median: 480, p95: 490 }, { ...GATE, enforceBudget: true }).ok).toBe(true);
  });
  it('a memory regression is not a timing failure: no second run clears it', () => {
    const first = [judgeStartup('memoryActive', stats([700]), { median: 400, p95: 410 }, GATE)];
    expect(needsSecondRun(first)).toBe(false);
    const second = [judgeStartup('memoryActive', stats([400]), { median: 400, p95: 410 }, GATE)];
    expect(secondOpinion(first, second)[0]?.ok).toBe(false);
  });
  it('a start-up time over its limit gets the second run, whose verdict stands', () => {
    const first = [judgeStartup('warmStart', stats([900]), { median: 300, p95: 320 }, GATE)];
    expect(needsSecondRun(first)).toBe(true);
    const second = [judgeStartup('warmStart', stats([350]), { median: 300, p95: 320 }, GATE)];
    const v = secondOpinion(first, second)[0];
    expect(v?.ok).toBe(true);
    expect(v?.reason).toBe('ok (second run; first run: regression: median 900 ms over baseline 300 ms × load 1 × 2 + 5 ms)');
  });
});

// P17.20 — the web warm start is measured with the app-shell worker answering the build files: a run whose worker did
// not register, or whose measured tabs were not all controlled by it, measured something else and has no verdict.
describe('warmStartWorkerGap: the web warm start requires the app-shell worker', () => {
  it('passes only when the worker registered and controlled every measured warm start', () => {
    expect(warmStartWorkerGap('registered', [true, true, true])).toBeNull();
  });
  it('fails a run in which no tab was controlled', () => {
    expect(warmStartWorkerGap('registered', [false, false, false])).toBe('app-shell worker controlled 0/3 warm starts');
  });
  it('fails a run in which a single tab was not controlled', () => {
    expect(warmStartWorkerGap('registered', [true, false, true])).toBe('app-shell worker controlled 2/3 warm starts');
  });
  it('fails a run whose worker did not register, whatever the tabs report', () => {
    expect(warmStartWorkerGap('failed', [true, true])).toBe('app-shell worker failed, not registered');
    expect(warmStartWorkerGap('unsupported', [])).toBe('app-shell worker unsupported, not registered');
  });
  it('fails a run without measured warm starts', () => {
    expect(warmStartWorkerGap('registered', [])).toBe('no warm start measured');
  });
});

// P17.22 — a registered worker that controls the tab is not enough: with a missing or empty precache manifest it installs
// no cache and answers nothing (appShellWorker.ts), so the build files came from the network or the HTTP cache. Every
// measured warm start must have loaded build files and found each one in the app-shell cache the worker serves from.
describe('warmStartCacheGap: the web warm start requires app-shell cache hits', () => {
  it('passes only when every measured warm start found each build file it loaded in the app-shell cache', () => {
    expect(warmStartCacheGap([{ files: 4, hits: 4 }, { files: 4, hits: 4 }])).toBeNull();
  });
  it('fails a worker without a precache: controlled tabs, no cache hit', () => {
    expect(warmStartCacheGap([{ files: 4, hits: 0 }, { files: 4, hits: 0 }, { files: 4, hits: 0 }]))
      .toBe('app-shell cache missed build files in 3/3 warm starts (0/12 hits)');
  });
  it('fails a run in which a single warm start missed a single file', () => {
    expect(warmStartCacheGap([{ files: 4, hits: 4 }, { files: 4, hits: 3 }, { files: 4, hits: 4 }]))
      .toBe('app-shell cache missed build files in 1/3 warm starts (11/12 hits)');
  });
  it('fails a warm start that loaded no build file: nothing shows the worker served the shell', () => {
    expect(warmStartCacheGap([{ files: 4, hits: 4 }, { files: 0, hits: 0 }])).toBe('1/2 warm starts loaded no build file');
  });
  it('fails a run without measured warm starts', () => {
    expect(warmStartCacheGap([])).toBe('no warm start measured');
  });
});

// P17.24 — Cache Storage holding a file does not show the worker answered from it: a worker that forwards the request
// leaves the file in the cache all the same. The warm start's server lets no HTTP cache keep a build file, so a forwarded
// one reaches it: a hit is a file the app-shell cache holds and the server was not asked for.
describe('warmStartCacheProbe: a hit was answered from the app-shell cache, not only held by it', () => {
  const loaded = ['/assets/startup-B3.js', '/assets/design-D5.js'];
  it('counts the files the cache holds and the server never saw', () => {
    expect(warmStartCacheProbe(loaded, loaded, [])).toEqual({ files: 2, hits: 2 });
  });
  it('a worker that forwards every request has no hit, although the cache holds every file', () => {
    const probe = warmStartCacheProbe(loaded, loaded, loaded);
    expect(probe).toEqual({ files: 2, hits: 0 });
    expect(warmStartCacheGap([probe])).toBe('app-shell cache missed build files in 1/1 warm starts (0/2 hits)');
  });
  it('a single forwarded file is a miss, however often the server was asked for it', () => {
    expect(warmStartCacheProbe(loaded, loaded, ['/assets/design-D5.js', '/assets/design-D5.js'])).toEqual({ files: 2, hits: 1 });
  });
  it('a file the cache does not hold is a miss even when the server was not asked for it', () => {
    expect(warmStartCacheProbe(loaded, ['/assets/startup-B3.js'], [])).toEqual({ files: 2, hits: 1 });
  });
  it('a build file only the server saw (loaded by the store Worker, not in the page timeline) counts as a miss', () => {
    expect(warmStartCacheProbe(loaded, [...loaded, '/assets/sqlite3-k2.wasm'], ['/assets/sqlite3-k2.wasm'])).toEqual({ files: 3, hits: 2 });
  });
  it('a start that loaded nothing has no file and no hit', () => {
    expect(warmStartCacheProbe([], loaded, [])).toEqual({ files: 0, hits: 0 });
  });
});

// P17 review r1 — Firefox fetches /favicon.ico on its own for a page that declares no icon (resource timing initiator
// "other"); the build ships no such file, the worker never answers it, so the probe counted it as a missed build file in
// every Firefox warm start (6/7 hits each, 90/105 in the K2 run). Only the files the page itself loaded are build files.
describe('warmStartBuildFiles: the build files a warm start loaded', () => {
  const page = 'http://127.0.0.1:4000/e2e/harness/startup.html?messages=5000';
  const firefoxWarmStart = [
    { name: 'http://127.0.0.1:4000/assets/startup-B3.js', initiatorType: 'script' },
    { name: 'http://127.0.0.1:4000/assets/design-D5.js', initiatorType: 'link' },
    { name: 'http://127.0.0.1:4000/favicon.ico', initiatorType: 'other' },
    { name: 'http://127.0.0.1:4000/assets/worker-B8.js', initiatorType: 'other' },
  ];
  it('leaves out the browser\'s own favicon request when the page declares no icon', () => {
    expect(warmStartBuildFiles(firefoxWarmStart, page, false)).toEqual(['/assets/startup-B3.js', '/assets/design-D5.js', '/assets/worker-B8.js']);
  });
  it('keeps /favicon.ico when the page links an icon: then the page loads it and the build must ship it', () => {
    expect(warmStartBuildFiles(firefoxWarmStart, page, true)).toContain('/favicon.ico');
  });
  it('leaves out other origins, pages, the worker script and the backend; counts a file once', () => {
    expect(warmStartBuildFiles([
      { name: 'https://cdn.example.com/x.js', initiatorType: 'script' },
      { name: 'http://127.0.0.1:4000/sw.js', initiatorType: 'other' },
      { name: 'http://127.0.0.1:4000/e2e/harness/startup.html', initiatorType: 'navigation' },
      { name: 'http://127.0.0.1:4000/api/health', initiatorType: 'fetch' },
      { name: 'http://127.0.0.1:4000/api', initiatorType: 'fetch' },
      { name: 'http://127.0.0.1:4000/assets/a.js', initiatorType: 'script' },
      { name: 'http://127.0.0.1:4000/assets/a.js', initiatorType: 'link' },
      { name: 'http://127.0.0.1:4000/assets/sqlite3-k2.wasm', initiatorType: 'fetch' },
    ], page, false)).toEqual(['/assets/a.js', '/assets/sqlite3-k2.wasm']);
  });
});
