// SPDX-License-Identifier: AGPL-3.0-only
// G-03 (P1.06) reader run on browser engines: serves dist/ and opens the unmodified build with ?g03=only&report=1
// in Chromium, Firefox and WebKitGTK (engine table shared with scripts/g02-engines.mjs). The page renders the golden
// corpus, the escape probes in four layers and the sanitizer fuzz smoke (src/reader/probeReader.ts), then POSTs its
// report; every request that reaches /g03-beacon/... on the local server is recorded as a beacon.
//   CLI: node scripts/g03-engines.mjs [chromium|firefox|webkit ...]   (default: every engine found)
//        node scripts/g03-engines.mjs --serve [host] [label]   (manual device/simulator run, e.g. iOS Safari, MV-01)
// Prints "G03_SUMMARY {…}" per engine; exit 0 only when every engine that ran passes.
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { CORPUS } from '../src/reader/corpus.ts';
import { CONTROL_REQUIRED, LAYERS, PROBES } from '../src/reader/probes.ts';
import { FUZZ_CASES, FUZZ_SEED, classifyLinkUrl } from '../src/reader/policy.ts';
import { ENGINES } from './g02-engines.mjs';

export { FUZZ_CASES, FUZZ_SEED };
/** Hang guard for one fuzz case (sanitize + audit); a design bound, not a measured target. */
export const FUZZ_MS_LIMIT = 1000;
/** Performance budget: open a locally cached message incl. sanitized HTML layout (docs/benchmarks/performance-budget.md). */
export const OPEN_BUDGET_MS = 100;

const rank = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
};
const norm = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();

/** "/g03-beacon/<layer>/<id>" → {layer, id}; anything else → null. */
export function parseBeacon(path) {
  const m = String(path).match(/^\/g03-beacon\/([^/?#]+)\/([^?#]*)/);
  return m ? { layer: decodeURIComponent(m[1]), id: decodeURIComponent(m[2]) } : null;
}

function checkCorpus(item, c) {
  const e = c.expect;
  const problems = [];
  if (!item) return { ok: false, problems: ['missing from report'] };
  const want = (k, got, exp) => { if (got !== exp) problems.push(`${k} ${JSON.stringify(got)} ≠ ${JSON.stringify(exp)}`); };
  want('mode', item.mode, e.mode ?? 'full');
  want('reason', item.reason ?? null, e.reason ?? null);
  want('remoteBlocked', item.counts?.remoteBlocked, e.remoteBlocked ?? 0);
  want('cidResolved', item.counts?.cidResolved, e.cidResolved ?? 0);
  want('images', item.images, e.images ?? 0);
  want('links', item.links, e.links ?? 0);
  want('rtl', Boolean(item.rtl), Boolean(e.rtl));
  for (const [tag, n] of Object.entries(e.tags ?? {})) want(`<${tag}>`, item.tags?.[tag] ?? 0, n);
  const text = norm(item.textHead);
  for (const m of e.markers) if (!text.includes(norm(m))) problems.push(`marker missing: ${m}`);
  if (!(item.height > 0)) problems.push(`not rendered (height ${item.height})`);
  return { ok: problems.length === 0, problems };
}

/** Verdict for one engine's reader report plus the beacon paths the server saw. Pure (scripts/g03-reader-units.mjs). */
export function summarizeReader(report, beacons) {
  if (!report) return { verdict: 'no data', checks: {}, failed: ['no report'] };
  const hits = (beacons ?? []).map(parseBeacon).filter(Boolean);
  const signals = report.probes?.signals ?? [];
  const layers = Object.fromEntries(LAYERS.map((l) => {
    const fired = new Set([...signals.filter((s) => s.layer === l).map((s) => s.id), ...hits.filter((h) => h.layer === l).map((h) => h.id)]);
    return [l, { fired: [...fired].sort() }];
  }));
  const corpus = Object.fromEntries(CORPUS.map((c) => [c.id, checkCorpus((report.corpus ?? []).find((x) => x.id === c.id), c)]));
  const opened = report.probes?.opened ?? [];
  const fuzz = report.fuzz ?? {};
  const checks = {
    corpusGolden: Object.values(corpus).every((x) => x.ok),
    corpusNoNetwork: !hits.some((h) => h.layer === 'corpus'),
    probesComplete: report.probes?.count === PROBES.length,
    fullZero: layers.full.fired.length === 0,
    sanitizerZero: layers.sanitizer.fired.length === 0,
    controlLive: CONTROL_REQUIRED.every((id) => layers.control.fired.includes(id)),
    linksSafe: opened.every((o) => classifyLinkUrl(o.href) !== 'blocked'),
    fuzzClean: fuzz.cases === FUZZ_CASES && Array.isArray(fuzz.violations) && fuzz.violations.length === 0 && fuzz.maxMs <= FUZZ_MS_LIMIT,
  };
  const open = (report.corpus ?? []).filter((x) => x.mode === 'full').map((x) => Math.round((x.sanitizeMs + x.renderMs) * 10) / 10);
  const openMs = { n: open.length, median: rank(open, 50), p95: rank(open, 95), max: rank(open, 100), budgetMs: OPEN_BUDGET_MS };
  const failed = [
    ...Object.entries(checks).filter(([, v]) => !v).map(([k]) => k),
    ...Object.entries(corpus).filter(([, v]) => !v.ok).map(([k, v]) => `${k}: ${v.problems.join('; ')}`),
  ];
  return {
    verdict: failed.length ? 'fail' : 'pass',
    checks,
    failed,
    corpus,
    layers,
    controlFired: `${layers.control.fired.length}/${PROBES.length}`,
    opened: opened.length,
    fuzz: { cases: fuzz.cases, violations: (fuzz.violations ?? []).slice(0, 5), maxMs: fuzz.maxMs, firstMaxMs: fuzz.firstMaxMs, retimed: fuzz.retimed, totalMs: fuzz.totalMs, idempotent: fuzz.idempotent, simplified: fuzz.simplified, slowest: fuzz.slowest },
    openMs,
    perfVerdict: openMs.p95 === null ? 'no data' : openMs.p95 <= OPEN_BUDGET_MS ? 'pass' : 'fail',
  };
}

function killTree(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    const t = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } resolve(); }, 8000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    try { process.kill(-child.pid, 'SIGTERM'); } catch { clearTimeout(t); resolve(); }
  });
}

/** Local server for dist/ that records G03_REPORT and G03_BEACON lines (scripts/serve.mjs). */
async function startReaderServer(host = '127.0.0.1') {
  const server = spawn(process.execPath, ['scripts/serve.mjs', 'dist', '0', host], { stdio: ['ignore', 'pipe', 'inherit'] });
  const beacons = [];
  let gotReport = null, buf = '';
  const reportP = new Promise((r) => { gotReport = r; });
  const url = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 10000);
    server.stdout.on('data', (b) => {
      buf += String(b);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const m = line.match(/^G01_SERVE (\S+)/);
        if (m) { clearTimeout(t); resolve(m[1]); }
        if (line.startsWith('G03_BEACON ')) beacons.push(line.slice(11).trim());
        if (line.startsWith('G03_REPORT ')) {
          let rep;
          try { rep = JSON.parse(line.slice(11)); } catch (e) { rep = { error: `bad report: ${e}` }; }
          gotReport(rep);
        }
      }
    });
  });
  return { url, beacons, reportP, stop: () => server.kill() };
}

/** One launch of the reader page on one engine; returns {engine, report, beacons, summary} or {skipped}. */
export async function runReader(name, { timeoutMs = 180000 } = {}) {
  const eng = ENGINES[name];
  const bin = eng.available();
  if (!bin) return { engine: name, skipped: `${name} not found on this host` };
  const srv = await startReaderServer();
  const prof = eng.profile();
  let child = null, report = null;
  try {
    const { cmd, args, env } = eng.command(bin, prof, `${srv.url}?g03=only&report=1`);
    child = spawn(cmd, args, { detached: true, stdio: 'ignore', env: { ...process.env, ...env } });
    report = await Promise.race([srv.reportP, new Promise((r) => setTimeout(() => r(null), timeoutMs))]);
    // Late requests (meta refresh, fonts) still count: keep listening briefly before stopping the engine.
    await new Promise((r) => setTimeout(r, 1500));
  } finally {
    if (child) await killTree(child);
    srv.stop();
    rmSync(prof, { recursive: true, force: true });
  }
  const beacons = srv.beacons;
  return { engine: name, bin, report, beacons, summary: summarizeReader(report, beacons), error: report ? null : `no report within ${timeoutMs / 1000} s` };
}

const printSummary = (engine, report, beacons, error) => console.log('G03_SUMMARY ' + JSON.stringify({
  engine, userAgent: report?.userAgent, error: error ?? report?.error ?? null, ...summarizeReader(report, beacons),
  corpusSnapshot: report?.corpus?.map((c) => ({ id: c.id, h: c.height, t: c.textHash, html: c.htmlHash, s: c.sanitizeMs, r: c.renderMs })),
}));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === '--serve') {
  // Manual run on a device or simulator browser (MV-01): serve on <host>, open the printed URL there, wait for its report.
  const srv = await startReaderServer(process.argv[3] ?? '127.0.0.1');
  console.log(`G03_OPEN ${srv.url}?g03=only&report=1   (waiting up to 10 min for the report)`);
  const report = await Promise.race([srv.reportP, new Promise((r) => setTimeout(() => r(null), 600000))]);
  await new Promise((r) => setTimeout(r, 1500));
  srv.stop();
  printSummary(process.argv[4] ?? 'manual', report, srv.beacons, report ? null : 'no report within 600 s');
  process.exit(report && summarizeReader(report, srv.beacons).verdict === 'pass' ? 0 : 1);
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(ENGINES);
  let bad = 0;
  for (const n of names) {
    if (!ENGINES[n]) { console.error(`unknown engine ${n}`); process.exit(2); }
    const r = await runReader(n);
    if (r.skipped) { console.log(`G03_SKIP ${n}: ${r.skipped}`); continue; }
    printSummary(n, r.report, r.beacons, r.error);
    if (r.summary.verdict !== 'pass') bad++;
  }
  process.exit(bad ? 1 : 0);
}
