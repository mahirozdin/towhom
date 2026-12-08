#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// G-01/G-02 Apple run kit (P1.03): turns the output of run-ios.sh / run-macos.sh into the numbers the
// MV-01 checklist records. Input lines (anything else is ignored):
//   KIT {"surface":"ios"|"macos", ...environment...}
//   RUN {"kind":"cold"|"warm","launchToListMs":n,"launchToPageMs":n,"listReadyMs":n,"scroll":{…ScrollReport},"storage":{…StorageReport}}
// Budgets are the [TARGET] values of docs/benchmarks/performance-budget.md (p95, nearest rank over runs).
// Usage: node scripts/kit-summary.mjs <kit-output.log>   (prints JSON; exit 1 when the log holds no valid run)
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const START_BUDGET_MS = { ios: 800, macos: 1000 };
export const FRAME_BUDGET_MS = 16.7;

/** Nearest-rank percentile (same definition as src/frameStats.ts). */
export function rankPercentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
}

export function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round(((s[m - 1] + s[m]) / 2) * 10) / 10;
}

const num = (v) => typeof v === 'number' && Number.isFinite(v);

/** Parses kit output; malformed or incomplete RUN lines are counted, never guessed. */
export function parseKitLog(text) {
  let kit = null;
  const runs = [];
  let invalid = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const m = line.match(/^(KIT|RUN) (.*)$/);
    if (!m) continue;
    let obj;
    try { obj = JSON.parse(m[2]); } catch { obj = null; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { if (m[1] === 'RUN') invalid++; continue; }
    if (m[1] === 'KIT') { kit = obj; continue; }
    if ((obj.kind === 'cold' || obj.kind === 'warm') && num(obj.launchToListMs) && obj.launchToListMs > 0) runs.push(obj);
    else invalid++;
  }
  return { kit, runs, invalid };
}

export function summarize(text) {
  const { kit, runs, invalid } = parseKitLog(text);
  const surface = kit?.surface ?? null;
  const startBudget = START_BUDGET_MS[surface] ?? null;
  const kinds = {};
  for (const kind of ['cold', 'warm']) {
    const rs = runs.filter((r) => r.kind === kind);
    if (!rs.length) continue;
    const start = rs.map((r) => r.launchToListMs);
    const p95s = rs.map((r) => r.scroll?.stats?.p95).filter(num);
    const missed = rs.map((r) => r.scroll?.stats?.missedPct).filter(num);
    const startP95 = rankPercentile(start, 95);
    const frameP95 = p95s.length ? Math.max(...p95s) : null;
    kinds[kind] = {
      runs: rs.length,
      launchToListMs: { min: Math.min(...start), median: median(start), p95: startP95, max: Math.max(...start) },
      launchToPageMsMedian: median(rs.map((r) => r.launchToPageMs).filter(num)),
      listReadyMsMedian: median(rs.map((r) => r.listReadyMs).filter(num)),
      startVerdict: startBudget === null ? 'no budget' : startP95 <= startBudget ? 'pass' : 'fail',
      scrollRuns: p95s.length,
      scrollP95WorstMs: frameP95,
      missedVsyncPctMedian: median(missed),
      frameVerdict: frameP95 === null ? 'no data' : frameP95 <= FRAME_BUDGET_MS ? 'pass' : 'fail',
    };
  }
  // OPFS: every run must round-trip, and the launch counter must rise by exactly one per run
  // (data written by one launch is still there at the next).
  const st = runs.map((r) => r.storage?.worker ?? null);
  const roundTrips = st.filter((w) => w?.roundTrip === true).length;
  const counters = st.map((w) => w?.previousLaunches);
  const persists = runs.length > 1 && counters.every(num) && counters.every((c, i) => i === 0 || c === counters[i - 1] + 1);
  const storage = {
    runs: runs.length,
    roundTrips,
    persistsAcrossLaunches: persists,
    persistGranted: runs.length ? runs.every((r) => r.storage?.persistGranted === true) : null,
    quotaMB: median(runs.map((r) => r.storage?.quotaMB).filter(num)),
    verdict: runs.length > 1 && roundTrips === runs.length && persists ? 'pass' : runs.length ? 'fail' : 'no data',
  };
  return { surface, startBudgetMs: startBudget, frameBudgetMs: FRAME_BUDGET_MS, kit, invalidLines: invalid, kinds, storage };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = process.argv[2];
  if (!file) { console.error('usage: node scripts/kit-summary.mjs <kit-output.log>'); process.exit(2); }
  const s = summarize(readFileSync(file, 'utf8'));
  console.log(JSON.stringify(s, null, 2));
  process.exit(Object.keys(s.kinds).length ? 0 : 1);
}
