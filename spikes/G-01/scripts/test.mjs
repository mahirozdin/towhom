// SPDX-License-Identifier: AGPL-3.0-only
// Assertions for scripts/test.sh. Exit 0 only when every shell check passes.
// P1.07 adds the G-04 composer bake-off (section 4).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { deepStrictEqual } from 'node:assert';
import { frameIntervals, frameStats, percentile } from '../src/frameStats.ts';
import { makeRow, makeRows, visibleRange } from '../src/rows.ts';
import { checksum, fillPattern } from '../src/storageCheck.ts';
import { median, parseKitLog, rankPercentile, summarize } from './kit-summary.mjs';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { ftsMatch, listPage, queryBench, rowTuple, searchCount, searchIds, seedStore, seededRows, SEARCH_TERMS } from '../src/store/schema.ts';
import { parseRunLog, runEngine, summarizeEngine } from './g02-engines.mjs';
import { searchUnits } from './g02-search-units.mjs';
import { readerUnits } from './g03-reader-units.mjs';
import { runReader, summarizeReader } from './g03-engines.mjs';
import { gzipSync } from 'node:zlib';
import { composerUnits } from './g04-composer-units.mjs';
import { SELECTED, runCdp, runComposerEngine, summarizeCdp, summarizeComposer } from './g04-engines.mjs';

const failures = [];
const check = (ok, msg) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`);
  if (!ok) failures.push(msg);
};

function manifest(dir) {
  const out = new Map();
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.set(relative(dir, p), createHash('sha256').update(readFileSync(p)).digest('hex'));
    }
  };
  walk(dir);
  return out;
}

function parseDom(html) {
  const pick = (id) => html.match(new RegExp(`id="${id}"[^>]*>([^<]*)<`))?.[1] ?? null;
  return { surface: pick('surface'), buildId: pick('build-id'), ready: /data-g01="ready"/.test(html) };
}

const throws = (fn) => { try { fn(); return false; } catch { return true; } };
const eq = (a, b) => { try { deepStrictEqual(a, b); return true; } catch { return false; } };

// 0. P1.02 benchmark logic (pure, runs under Node type stripping). Expected values worked out by hand.
function units() {
  const s20 = Array.from({ length: 20 }, (_, i) => i + 1);
  check(percentile(s20, 50) === 10 && percentile(s20, 95) === 19 && percentile(s20, 99) === 20,
    'percentile is nearest-rank (1..20 → p50 10, p95 19, p99 20)');
  check(eq(frameIntervals([0, 16, 32, 32, NaN, 50, 40, 66]), [16, 16, 18, 16]),
    'frame intervals drop duplicate, non-finite and backwards timestamps');
  const st = frameStats([16, 16.7, 17, 33.4, 16]);
  check(st.frames === 5 && st.overBudget === 2 && st.overBudgetPct === 40 && st.max === 33.4 && st.p50 === 16.7,
    `frame stats count only frames > 16.7 ms as over budget (${JSON.stringify(st)})`);
  check(st.missed === 1 && st.missedPct === 20 && frameStats([16.8, 16.6, 16.75, 25.1]).missed === 1,
    `frame stats count a missed vsync only past 1.5 × budget (25.05 ms), not 16.8 ms jitter (${st.missed})`);
  check(throws(() => frameStats([])), 'frame stats refuse an empty sample');
  check(eq(visibleRange(0, 720, 100000), { start: 0, end: 16 }), 'window at top mounts 10 visible + 6 overscan rows');
  check(eq(visibleRange(7200, 720, 100000), { start: 94, end: 116 }), 'window mid-list mounts rows 94..115');
  check(eq(visibleRange(1e9, 720, 100000), { start: 99984, end: 100000 }), 'window clamps past the end of the list');
  check(eq(visibleRange(-50, 720, 100000), visibleRange(0, 720, 100000)) && eq(visibleRange(0, 720, 0), { start: 0, end: 0 }),
    'window clamps negative scroll (overscroll bounce) and an empty list');
  const rows = makeRows();
  check(rows.length === 100000 && rows.every((r, i) => r.id === i) && eq(makeRow(4242), rows[4242]),
    'corpus is 100k deterministic rows with sequential ids');
  check(rows.some((r) => /[çğıöşüİŞ]/.test(r.sender + r.snippet)), 'corpus includes Turkish characters');
}

// 0b. P1.03 Apple run kit: summary of run-ios.sh / run-macos.sh output. Expected values worked out by hand.
function kitUnits() {
  const run = (kind, ms, p95, missed, prev, extra = {}) => 'RUN ' + JSON.stringify({ kind, launchToListMs: ms, listReadyMs: 300,
    scroll: { stats: { p95, missedPct: missed } },
    storage: { persistGranted: true, quotaMB: 1000, worker: { roundTrip: true, previousLaunches: prev } }, ...extra });
  const log = [
    'Build succeeded', '⚡️  [log] - G01_START {"listReadyMs":1}',
    'KIT {"surface":"ios","model":"Mahir’s iPhone İ","os":"iOS 27.2"}',
    run('warm', 500, 16.7, 0, 3), run('warm', 700, 20, 2, 4), run('warm', 900, 16, 1, 5),
    'RUN {"kind":"warm","launchToListMs":', 'RUN null', 'RUN {"kind":"warm","launchToListMs":-5}', 'RUN {"kind":"warm","launchToListMs":"600"}',
    'SKIP kind=warm no G01_START within 90 s',
  ].join('\r\n');
  const s = summarize(log);
  const w = s.kinds.warm;
  check(s.surface === 'ios' && s.startBudgetMs === 800 && s.invalidLines === 4 && s.kit.model === 'Mahir’s iPhone İ' && !s.kinds.cold,
    `kit summary reads KIT/RUN lines, counts 4 malformed RUN lines, ignores noise (${JSON.stringify({ i: s.invalidLines, k: Object.keys(s.kinds) })})`);
  check(eq(w.launchToListMs, { min: 500, median: 700, p95: 900, max: 900 }) && w.runs === 3 && w.startVerdict === 'fail',
    `kit start: 500/700/900 ms → p95 900 > 800 iOS budget = fail (${JSON.stringify(w.launchToListMs)} ${w.startVerdict})`);
  check(w.scrollP95WorstMs === 20 && w.missedVsyncPctMedian === 1 && w.frameVerdict === 'fail',
    `kit frame verdict uses the worst run p95 (20 > 16.7 = fail; ${w.scrollP95WorstMs}, ${w.frameVerdict})`);
  check(s.storage.roundTrips === 3 && s.storage.persistsAcrossLaunches === true && s.storage.verdict === 'pass' && s.storage.quotaMB === 1000,
    `kit OPFS: 3 round-trips, launch counter 3→4→5 persists = pass (${JSON.stringify(s.storage)})`);
  const mac = summarize(['KIT {"surface":"macos"}', run('warm', 900, 16.6, 0, 0, { launchToPageMs: 400 }), run('warm', 950, 16.7, 0, 1, { launchToPageMs: 500 })].join('\n'));
  check(mac.startBudgetMs === 1000 && mac.kinds.warm.launchToListMs.median === 925 && mac.kinds.warm.startVerdict === 'pass' && mac.kinds.warm.frameVerdict === 'pass',
    `kit macOS: budget 1000 ms, even-count median 925, 16.7 ms is within budget (${JSON.stringify(mac.kinds.warm)})`);
  check(mac.kinds.warm.launchToPageMsMedian === 450 && mac.kinds.warm.listReadyMsMedian === 300 && w.launchToPageMsMedian === null,
    'kit start split: launch → page median 450, page → list median 300; absent split stays null');
  const dup = summarize(['KIT {"surface":"ios"}', run('warm', 500, 16, 0, 3), run('warm', 500, 16, 0, 3)].join('\n'));
  check(dup.storage.persistsAcrossLaunches === false && dup.storage.verdict === 'fail',
    'kit OPFS: a duplicated RUN line (counter 3, 3) is not evidence of persistence = fail');
  const lost = summarize(['KIT {"surface":"ios"}', run('warm', 500, 16, 0, 3), run('cold', 1500, 16, 0, 4, { storage: { error: 'NotAllowedError' } })].join('\n'));
  check(lost.storage.roundTrips === 1 && lost.storage.verdict === 'fail' && lost.kinds.cold.launchToListMs.p95 === 1500,
    'kit OPFS: one run without a worker result fails the storage verdict; cold runs are summarised separately');
  const empty = summarize('');
  check(eq(empty.kinds, {}) && empty.storage.verdict === 'no data' && empty.surface === null && parseKitLog('KIT {bad').kit === null,
    'kit summary of an empty or broken log has no runs and no verdict');
  check(rankPercentile([], 95) === null && median([]) === null && rankPercentile([5], 95) === 5,
    'kit percentile/median of empty and single samples');
  const a = fillPattern(4096, 1), b = fillPattern(4096, 2);
  check(a.length === 4096 && a[1] === 38 && checksum(a) !== checksum(b) && checksum(a) === checksum(fillPattern(4096, 1)) && checksum(new Uint8Array(0)) === 0x811c9dc5,
    'OPFS probe pattern changes per launch and the checksum is deterministic (FNV-1a offset basis for empty input)');
}

// 0c. Kit scripts: valid bash, refuse to run off macOS with a pointer to the checklist, ios/ never committed.
function kitScripts() {
  for (const f of ['prepare-ios.sh', 'run-ios.sh', 'run-macos.sh']) {
    check(spawnSync('bash', ['-n', join('scripts', f)]).status === 0, `kit script ${f} parses (bash -n)`);
  }
  if (process.platform !== 'darwin') {
    for (const f of ['run-ios.sh', 'run-macos.sh']) {
      const r = spawnSync('bash', [join('scripts', f), '1'], { encoding: 'utf8' });
      check(r.status === 1 && /runs on macOS/.test(r.stderr) && /g01-apple-run-kit\.md/.test(r.stderr),
        `kit ${f} refuses to run off macOS (exit ${r.status}: ${r.stderr.trim()})`);
    }
  }
  // run-ios.sh waits for the page's last line (G02_STORE, printed after G01_STORAGE) and copies it to the
  // kit output (MV-01 reads G02_STORE from iphone.log). The wait helper is exercised here with a log that
  // gets G01_STORAGE first and G02_STORE one second later.
  const store = '{"worker":{"ok":true,"secure":{"ok":true}}}';
  const w = spawnSync('bash', ['-c', `source scripts/common.sh
    log=$(mktemp); (printf 'G01_START {}\nG01_STORAGE {}\n' >> "$log"; sleep 1; printf '⚡️  [log] - G02_STORE %s\r\n' '${store}' >> "$log"; sleep 30) & pid=$!
    kit_wait_log "$log" "$pid" 10; echo "wait=$?"; kit_store_line "$log"; kill "$pid"; : > "$log"
    (sleep 30) & pid=$!; printf 'G01_STORAGE {}\n' > "$log"; kit_wait_log "$log" "$pid" 1; echo "wait=$?"; kit_store_line "$log"; kill "$pid"; rm -f "$log"`],
  { encoding: 'utf8' });
  check(w.stdout === `wait=0\nG02_STORE ${store}\nwait=1\nG02_STORE {"error":"no G02_STORE line"}\n`,
    `kit wait helper waits past G01_STORAGE for G02_STORE and prints it; a missing one is an error line (${JSON.stringify(w.stdout + w.stderr)})`);
  const ios = readFileSync(join('scripts', 'run-ios.sh'), 'utf8');
  check(!/grep -q 'G01_STORAGE /.test(ios) && /kit_wait_log /.test(ios) && /kit_store_line /.test(ios),
    'run-ios.sh stops a launch only after G02_STORE and emits the G02_STORE line');
  const ignored = spawnSync('git', ['check-ignore', '-q', 'ios/App/App/AppDelegate.swift']).status === 0;
  check(ignored, 'generated ios/ project is gitignored');
}


// 0d. P1.04 G-02 store logic under Node (official sqlite-wasm build, in-memory DB): schema, seeding, FTS5,
// persistence detection, query sanitising. Expected values come from the corpus itself (an independent
// word split in JS), never from the store's own output.
const words = (r) => `${r.subject} ${r.snippet} ${r.sender}`.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const fold = (w) => w.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
async function storeUnits() {
  const sqlite3 = await sqlite3InitModule();
  const db = new sqlite3.oo1.DB(':memory:');
  check(seededRows(db) === 0, 'G-02 store: an empty database reports 0 seeded rows');
  const N = 5000;
  const corpus = makeRows(N);
  const seed = seedStore(db, corpus, 1000);
  check(seed.rows === N && seededRows(db) === N, `G-02 store: seeding ${N} rows in batches of 1000 is detected as complete (${JSON.stringify(seed)})`);
  check(db.selectArrays('PRAGMA compile_options').some((r) => r[0] === 'ENABLE_FTS5'), 'G-02 store: the sqlite-wasm build has FTS5 compiled in');
  const expectHits = (q) => {
    const terms = q.toLowerCase().split(/\s+/).map(fold);
    return corpus.filter((r) => { const ws = new Set(words(r).map(fold)); return terms.every((t) => ws.has(t)); }).length;
  };
  for (const term of SEARCH_TERMS) {
    const want = expectHits(term), got = searchCount(db, term);
    check(got === want && want > 0, `G-02 FTS5 "${term}": ${got} hits = ${want} rows containing every term (diacritics folded)`);
  }
  check(searchCount(db, 'cicek') === searchCount(db, 'çiçek'), 'G-02 FTS5 with remove_diacritics folds ç→c (provisional tokenizer, P1.05 decides)');
  const top = searchIds(db, 'invoice');
  check(top.length === 50 && top.every((id) => /^Invoice #/.test(corpus[id].subject)), 'G-02 search returns the top 50 hits, each a matching row');
  check(ftsMatch('   ') === null && searchCount(db, '  ') === 0 && ftsMatch('a "b') === '"a" """b"' && ftsMatch('Toplantı  notları') === '"Toplantı" "notları"',
    'G-02 ftsMatch quotes each term (embedded quotes doubled) and ANDs them; blank input searches nothing');
  let injected = null;
  try { injected = searchCount(db, 'fox OR NEAR( subject: *'); } catch (e) { injected = String(e); }
  check(injected === 0, `G-02 FTS5 syntax in user input is searched literally, never parsed (${injected})`);
  // Newest first: date DESC then id DESC. Largest day is 28 (i % 28 === 27); largest such id below 5000 is 4983.
  const page = listPage(db, 0);
  check(page.length === 50 && page[0][0] === 4983 && page[1][0] === 4955 && page[0][4] === '2026-11-28', `G-02 list page is newest first (ids ${page[0][0]}, ${page[1][0]})`);
  check(listPage(db, N - 10).length === 10 && listPage(db, N).length === 0, 'G-02 list page at the end of the store is short, past it empty');
  const q = queryBench(db, 2);
  check(q.count === N && q.unread === corpus.filter((r) => r.unread).length && eq(q.sample, rowTuple(corpus[4242])) && q.dbBytes > 0,
    `G-02 query bench: count, unread count and row 4242 match the generator (${q.count}, ${q.unread})`);
  db.exec('DELETE FROM messages WHERE id = 7');
  check(seededRows(db) === 0, 'G-02 store: a partially present store (one row missing) is not treated as seeded');
  db.close();

  // Engine verdicts from hand-made launch reports.
  const w = (o) => ({ ok: true, fts5: true, reusedRows: 0, previousLaunches: 0, seed: { rows: 100000 }, query: { count: 100000, dbBytes: 28 * 1048576 }, ...o });
  const run = (step, worker) => ({ step, report: { store: { persist: 'denied', quotaMB: 10240, worker } } });
  const good = [run('fresh', w({})), run('reuse', w({ seed: null, reusedRows: 100000, previousLaunches: 1 })), run('wipe', w({ wiped: true }))];
  const sg = summarizeEngine(good);
  check(sg.verdict === 'pass' && sg.dbMB === 28 && sg.persist === 'denied', `G-02 engine summary: fresh seed, reuse without re-seed (counter 1), rebuild after wipe = pass (${JSON.stringify(sg.checks)})`);
  const reseeded = summarizeEngine([good[0], run('reuse', w({ previousLaunches: 1 })), good[2]]);
  check(reseeded.verdict === 'fail' && reseeded.checks.persists === false, 'G-02 engine summary: a relaunch that had to re-seed is not persistence = fail');
  const stale = summarizeEngine([good[0], good[1], run('wipe', w({ wiped: true, previousLaunches: 2 }))]);
  check(stale.verdict === 'fail' && stale.checks.rebuildsAfterWipe === false, 'G-02 engine summary: a wipe that leaves the launch counter is not a clean rebuild = fail');
  const broken = summarizeEngine([{ step: 'fresh', report: null, error: 'no report within 240 s' }, run('reuse', { ok: false, error: 'Missing required OPFS APIs.' })]);
  const android = [good[0], good[1], { ...run('wipe', w({})), cleared: true }];
  check(summarizeEngine(android).verdict === 'pass' && summarizeEngine([good[0], good[1], run('wipe', w({}))]).verdict === 'fail',
    'G-02 engine summary: on Android a cleared-app-data relaunch counts as the wipe step; an unwiped "wipe" step does not');
  const plog = parseRunLog(['DEVICE x', ...android.map((r) => 'G02_RUN ' + JSON.stringify({ engine: 'android-webview', ...r })), 'G02_RUN {"engine":"x","step":"later"}', 'G02_RUN {bad'].join('\r\n'));
  check(plog.engines['android-webview']?.length === 3 && plog.invalid === 2 && summarizeEngine(plog.engines['android-webview']).verdict === 'pass',
    `G-02 run log parser reads G02_RUN lines (CRLF too) and counts 2 malformed ones (${plog.invalid})`);
  check(spawnSync('bash', ['-n', join('scripts', 'measure-android-g02.sh')]).status === 0, 'G-02 Android script parses (bash -n)');
  // P1.05 encrypted-store verdict from hand-made reports.
  const sx = (o) => ({ ok: true, keyCreated: false, keyExtractable: false, canaryOk: true, seed: null, reusedRows: 100000, count: 100000, sampleOk: true, leaks: [], ...o });
  const withSec = (runs, secs) => runs.map((r, i) => ({ ...r, report: { store: { ...r.report.store, worker: { ...r.report.store.worker, secure: secs[i] } } } }));
  const sFresh = sx({ keyCreated: true, canaryOk: null, seed: { rows: 100000 }, reusedRows: 0 });
  const sWipe = sx({ keyCreated: true, canaryOk: null, seed: { rows: 100000 }, reusedRows: 0 });
  const secOk = summarizeEngine(withSec(good, [sFresh, sx({}), sWipe]));
  check(secOk.verdict === 'pass' && secOk.secureVerdict === 'pass', `G-02 secure summary: key created, reused with canary, dropped on wipe = pass (${JSON.stringify(secOk.secureChecks)})`);
  const lostKey = summarizeEngine(withSec(good, [sFresh, sx({ keyCreated: true, canaryOk: false, seed: { rows: 100000 }, reusedRows: 0 }), sWipe]));
  check(lostKey.secureVerdict === 'fail' && lostKey.secureChecks.keyPersists === false, 'G-02 secure summary: a relaunch that had to create a new key (canary fails) = fail');
  const leaky = summarizeEngine(withSec(good, [{ ...sFresh, leaks: ['Invoice'] }, sx({}), sWipe]));
  const kept = summarizeEngine(withSec(good, [sFresh, sx({}), { ...sWipe, keyCreated: false }]));
  check(leaky.secureVerdict === 'fail' && kept.secureVerdict === 'fail' && summarizeEngine(good).secureVerdict === 'no data',
    'G-02 secure summary: a probe word in the file, or a wipe that keeps the old key, = fail; P1.04 reports without it = no data');
  check(broken.verdict === 'fail' && broken.errors.length === 2 && summarizeEngine([]).verdict === 'no data', 'G-02 engine summary: missing reports and worker errors fail and are listed');
}

// 0e. P1.04 G-02 in real browser engines (scripts/g02-engines.mjs): Chromium required, Firefox when installed.
async function storeEngines() {
  for (const name of ['chromium', 'firefox']) {
    const r = await runEngine(name);
    if (r.skipped) {
      check(name !== 'chromium', `G-02 ${name}: ${r.skipped}`);
      if (name !== 'chromium') console.log(`NOTE G-02 ${name} NOT RUN: ${r.skipped}`);
      continue;
    }
    const s = r.summary;
    check(s.verdict === 'pass', `G-02 ${name}: SQLite WASM + FTS5 on OPFS seeds 100k rows, persists across a relaunch, rebuilds after a wipe (${JSON.stringify({ checks: s.checks, errors: s.errors, seed: s.seed, dbMB: s.dbMB, persist: s.persist, quotaMB: s.quotaMB })})`);
    check(s.secureVerdict === 'pass', `G-02 ${name} encrypted store: IndexedDB key persists, 100k rows encrypted + hashed index, no plaintext probe word, wipe drops the key (${JSON.stringify({ checks: s.secureChecks, errors: s.secureErrors, seed: s.secureSeed, dbMB: s.secureDbMB })})`);
    if (s.secureSeed) console.log(`INFO G-02 ${name} encrypted seed: ${JSON.stringify(s.secureSeed)}, file ${s.secureDbMB} MiB`);
    if (s.secureReuse) console.log(`INFO G-02 ${name} encrypted warm: key load ${s.secureReuse.keyMs} ms, first page ${s.secureReuse.firstPageMs?.median} ms, ${Object.entries(s.secureReuse.search ?? {}).map(([t, v]) => `"${t}" ${v.hits} hits ${v.ms.median} ms`).join(', ')}`);
    if (s.reuseQuery) console.log(`INFO G-02 ${name} warm queries: first page ${s.reuseQuery.firstPageMs.median} ms, search "invoice" ${s.reuseQuery.search.invoice.ms.median} ms, "fox" ${s.reuseQuery.search.fox.ms.median} ms`);
  }
}

// 0f. P1.06 G-03 reader on real engines (scripts/g03-engines.mjs): Chromium required, Firefox and WebKitGTK when
// installed. Each run renders the golden corpus, the escape probes in four layers and the fuzz smoke.
const readerSnapshots = {};
function readerVerdict(name, s, rep, beacons) {
  check(s.verdict === 'pass', `G-03 ${name}: golden corpus as expected, no request or script from the full pipeline or DOMPurify alone, `
    + `controls live, ${rep?.fuzz?.cases} fuzz cases clean (${JSON.stringify({ failed: s.failed, checks: s.checks })})`);
  if (!rep) return;
  readerSnapshots[name] = Object.fromEntries(rep.corpus.map((c) => [c.id, c]));
  console.log(`INFO G-03 ${name}: control fired ${s.controlFired}; frame-only layer fired [${s.layers.frame.fired.join(', ')}]; `
    + `links opened by host handler ${s.opened}; open median ${s.openMs.median} ms, p95 ${s.openMs.p95} ms (budget ${s.openMs.budgetMs}); `
    + `fuzz max ${s.fuzz.maxMs} ms (first timing ${s.fuzz.firstMaxMs} ms, ${s.fuzz.retimed} re-timed), total ${s.fuzz.totalMs} ms, idempotent ${s.fuzz.idempotent}/${s.fuzz.cases}; beacons ${beacons.length}`);
}
async function readerEngines() {
  for (const name of ['chromium', 'firefox', 'webkit']) {
    const r = await runReader(name);
    if (r.skipped) {
      check(name !== 'chromium', `G-03 ${name}: ${r.skipped}`);
      if (name !== 'chromium') console.log(`NOTE G-03 ${name} NOT RUN: ${r.skipped}`);
      continue;
    }
    readerVerdict(name, r.summary, r.report, r.beacons);
  }
}

// Cross-engine snapshot: the sanitized HTML and the rendered text of every corpus message are identical on every
// engine (layout height differs with fonts and is reported, not compared).
function readerSnapshotsMatch() {
  const engines = Object.keys(readerSnapshots);
  const ref = readerSnapshots.chromium;
  if (!ref) return;
  const diff = [];
  for (const id of Object.keys(ref)) {
    for (const e of engines) {
      const x = readerSnapshots[e][id];
      if (!x || x.htmlHash !== ref[id].htmlHash || x.textHash !== ref[id].textHash) diff.push(`${e}/${id}`);
    }
  }
  check(diff.length === 0 && engines.length >= 2, `G-03 snapshot: sanitized HTML and rendered text identical on ${engines.join(', ')} (${diff.join(', ') || 'no differences'})`);
  const ratio = (id) => engines.map((e) => `${e} ${readerSnapshots[e][id]?.height}`).join(' / ');
  console.log(`INFO G-03 heights px: ${['newsletter', 'receipt', 'quoted-thread'].map((id) => `${id}: ${ratio(id)}`).join('; ')}`);
}

// The single build and its build id (baked in at build time).
const dist = manifest('dist');
const bundle = [...dist.keys()].find((k) => k.startsWith('assets/index-') && k.endsWith('.js'));
const buildId = readFileSync(join('dist', bundle), 'utf8').match(
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
)?.[0];
check(Boolean(buildId), `one build in dist/ (${dist.size} files, build id ${buildId})`);

// 1. Browser: headless Chromium against the static server.
async function browser() {
  const server = spawn(process.execPath, ['scripts/serve.mjs', 'dist', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const url = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('server did not start')), 10000);
      server.stdout.on('data', (b) => {
        const m = String(b).match(/G01_SERVE (\S+)/);
        if (m) { clearTimeout(t); resolve(m[1]); }
      });
    });
    const profile = mkdtempSync(join(tmpdir(), 'g01-chrome-'));
    const r = spawnSync(
      process.env.G01_CHROME,
      // --no-sandbox: hosts that restrict unprivileged user namespaces (Ubuntu 24+ AppArmor) kill
      // Chromium's OS sandbox; this check is about rendering the build, not the OS sandbox.
      ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', `--user-data-dir=${profile}`,
        '--virtual-time-budget=5000', '--dump-dom', url],
      // Chromium's singleton socket must fit in sun_path (108 bytes); a deep TMPDIR breaks it.
      { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: '/tmp' } },
    );
    rmSync(profile, { recursive: true, force: true });
    const dom = parseDom(r.stdout ?? '');
    check(dom.ready && dom.surface === 'browser', `browser renders the app (surface=${dom.surface})`);
    check(dom.buildId === buildId, `browser loads the same build (${dom.buildId})`);
    const html = r.stdout ?? '';
    const mounted = (html.match(/data-row="/g) ?? []).length;
    check(/data-rows-total="100000"/.test(html) && mounted > 0 && mounted < 60,
      `browser list holds 100k rows but mounts only a window (${mounted} row nodes)`);
  } finally {
    server.kill();
  }
}

// 2. Electron: hardened window on app://, report printed by the main process.
// Electron's OS-level sandbox needs either unprivileged user namespaces or a setuid-root
// chrome-sandbox. When the host allows neither, run with --no-sandbox and say so; the renderer
// settings checked below (contextIsolation, sandbox, nodeIntegration) are what the shell configures.
function osSandboxAvailable() {
  try {
    if (readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() !== '1') return true;
  } catch {
    return true;
  }
  const st = statSync(join('node_modules', 'electron', 'dist', 'chrome-sandbox'));
  return st.uid === 0 && (st.mode & 0o4000) !== 0;
}

function electron() {
  const osSandbox = osSandboxAvailable();
  if (!osSandbox) console.log('NOTE electron OS sandbox unavailable on this host (userns restricted, chrome-sandbox not setuid); running with --no-sandbox');
  const xvfb = spawnSync('sh', ['-c', 'command -v xvfb-run']).status === 0;
  const electronBin = join('node_modules', '.bin', 'electron');
  const cmd = xvfb ? 'xvfb-run' : electronBin;
  const eArgs = osSandbox ? ['.'] : ['.', '--no-sandbox'];
  const args = xvfb ? ['-a', electronBin, ...eArgs] : eArgs;
  const userData = mkdtempSync(join(tmpdir(), 'g01-electron-'));
  const env = { ...process.env, G01_REPORT: '1', G01_USER_DATA: userData };
  if (xvfb) { delete env.WAYLAND_DISPLAY; env.XDG_SESSION_TYPE = 'x11'; env.ELECTRON_OZONE_PLATFORM_HINT = 'x11'; }
  const launch = () => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 240000, env });
    const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('G01_REPORT '));
    if (!line) check(false, `electron printed a report (exit ${r.status}): ${(r.stderr ?? '').slice(-400)}`);
    return line ? JSON.parse(line.slice('G01_REPORT '.length)) : null;
  };
  // Two launches on the same profile: the second proves the G-02 store persisted (P1.04).
  const rep = launch();
  const rep2 = rep ? launch() : null;
  rmSync(userData, { recursive: true, force: true });
  if (!rep) return;
  check(rep.surface === 'electron', `electron renders the app (surface=${rep.surface})`);
  check(rep.buildId === buildId, `electron loads the same build (${rep.buildId})`);
  check(rep.report.origin === 'app://towhom', `electron serves the bundle from app:// (${rep.report.origin})`);
  const p = rep.webPreferences;
  check(p.contextIsolation === true && p.sandbox === true && p.nodeIntegration === false,
    `electron hardening contextIsolation/sandbox on, nodeIntegration off (${JSON.stringify(p)})`);
  check(rep.report.nodeGlobalsVisible === false, 'electron page sees no Node globals');
  const sc = rep.scroll;
  check(Boolean(sc) && sc.rowsTotal === 100000 && sc.stats.frames >= 300 && sc.idle?.frames >= 100 && sc.startIndex === 50000 && sc.lastIndex > 50300 && sc.maxMounted < 60,
    `electron runs the 100k-row scroll benchmark to completion (${sc ? `${sc.stats.frames} frames, last row ${sc.lastIndex}, max mounted ${sc.maxMounted}, p95 ${sc.stats.p95} ms` : `no scroll report (${rep.scrollError})`})`);
  check(Boolean(rep.start) && rep.start.listReadyMs > 0, `electron reports list-ready time (${rep.start?.listReadyMs} ms, informational)`);
  const st = rep.storage, wk = st?.worker;
  check(Boolean(st) && st.opfs === true && wk?.syncAccessHandle === true && wk?.roundTrip === true && wk?.bytes === 1048576 && wk?.previousLaunches === 0,
    `electron OPFS probe: worker sync access handle writes and reads back 1 MiB on a fresh profile (${JSON.stringify(st ?? rep.storageError)})`);
  check(typeof st?.quotaMB === 'number' && st.quotaMB > 0, `electron reports storage quota (${st?.quotaMB} MB, informational)`);
  const s1 = rep.store?.worker, s2 = rep2?.store?.worker;
  check(s1?.ok === true && s1.fts5 === true && s1.seed?.rows === 100000 && s1.query?.count === 100000 && s1.previousLaunches === 0 && eq(s1.query?.sample, rowTuple(makeRow(4242))),
    `electron G-02 store: SQLite WASM + FTS5 on OPFS seeds 100k rows on a fresh profile (${JSON.stringify(s1 ? { seed: s1.seed, vfs: s1.vfs, error: s1.error } : rep.storeError)})`);
  check(s2?.ok === true && s2.seed === null && s2.reusedRows === 100000 && s2.previousLaunches === 1 && s2.query?.count === 100000,
    `electron G-02 store persists across a relaunch without re-seeding (${JSON.stringify(s2 ? { reusedRows: s2.reusedRows, previousLaunches: s2.previousLaunches, openMs: s2.openMs, error: s2.error } : rep2?.storeError ?? 'no second report')})`);
  const e1 = s1?.secure, e2 = s2?.secure;
  check(e1?.ok === true && e1.keyCreated === true && e1.keyExtractable === false && e1.seed?.rows === 100000 && e1.sampleOk === true && e1.leaks?.length === 0
    && e2?.ok === true && e2.keyCreated === false && e2.canaryOk === true && e2.seed === null && e2.sampleOk === true,
    `electron G-02 encrypted store: key created then reused across a relaunch, rows decrypt, no plaintext probe word (${JSON.stringify({ fresh: e1 && { seed: e1.seed, leaks: e1.leaks, error: e1.error }, reuse: e2 && { canaryOk: e2.canaryOk, error: e2.error } })})`);
  if (e1?.seed && e2?.search) console.log(`INFO G-02 electron encrypted: seed ${e1.seed.totalMs} ms (crypto ${e1.seed.cryptoMs}, insert ${e1.seed.insertMs}), file ${Math.round((e1.dbBytes / 1048576) * 10) / 10} MiB, warm key load ${e2.keyMs} ms, first page ${e2.firstPageMs?.median} ms, ${Object.entries(e2.search).map(([t, v]) => `"${t}" ${v.hits} hits ${v.ms.median} ms`).join(', ')}`);
  const ss = rep.safeStorage;
  check(Boolean(ss) && typeof ss.available === 'boolean' && (ss.available ? ss.roundTrip === true && typeof ss.backend === 'string' : true),
    `electron safeStorage probe ran in the main process (${JSON.stringify(ss)})`);
  if (s2?.query) console.log(`INFO G-02 electron warm queries: first page ${s2.query.firstPageMs.median} ms, search "invoice" ${s2.query.search.invoice.ms.median} ms, persist ${rep2.store.persist}, quota ${rep2.store.quotaMB} MB`);
}

// 2b. Electron G-03 reader: the same hardened window, page ?g03=only, beacons recorded by the main process.
function electronReader() {
  const osSandbox = osSandboxAvailable();
  const xvfb = spawnSync('sh', ['-c', 'command -v xvfb-run']).status === 0;
  const electronBin = join('node_modules', '.bin', 'electron');
  const eArgs = osSandbox ? ['.'] : ['.', '--no-sandbox'];
  const userData = mkdtempSync(join(tmpdir(), 'g03-electron-'));
  const env = { ...process.env, G01_REPORT: '1', G01_PAGE: 'g03', G01_USER_DATA: userData };
  if (xvfb) { delete env.WAYLAND_DISPLAY; env.XDG_SESSION_TYPE = 'x11'; env.ELECTRON_OZONE_PLATFORM_HINT = 'x11'; }
  const r = spawnSync(xvfb ? 'xvfb-run' : electronBin, xvfb ? ['-a', electronBin, ...eArgs] : eArgs, { encoding: 'utf8', timeout: 240000, env, maxBuffer: 64 * 1024 * 1024 });
  rmSync(userData, { recursive: true, force: true });
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('G03_ELECTRON '));
  if (!line) { check(false, `electron G-03 printed a reader report (exit ${r.status}): ${(r.stderr ?? '').slice(-400)}`); return; }
  const rep = JSON.parse(line.slice('G03_ELECTRON '.length));
  check(rep.surface === 'electron' && rep.buildId === buildId, `electron G-03 runs in the same build (${rep.surface}, ${rep.buildId})`);
  readerVerdict('electron', summarizeReader(rep.reader, rep.beacons), rep.reader, rep.beacons);
}

// 4. P1.07 G-04 composer bake-off (scripts/g04-engines.mjs): TipTap vs Lexical on Chromium (required), Firefox and
// WebKitGTK (when installed) and Electron — paste hygiene, RTL, cid: images, typing correctness; the library ADR-0004
// selects must pass every check, the other is reported. Chromium also gets trusted keystrokes and IME over CDP.
// Latency numbers are printed (INFO) and judged in docs/benchmarks/g04-composer.md, not gated here (loaded host).
function composerVerdict(name, s, extra = '') {
  const libs = Object.entries(s.libs ?? {});
  check(s.verdict === 'pass' && libs.length === 2 && libs.every(([, v]) => v.verdict !== 'no data'),
    `G-04 ${name}: ${SELECTED} passes paste hygiene, RTL, cid: images and typing; both candidates ran${extra} `
    + `(${JSON.stringify({ error: s.error, failed: Object.fromEntries(libs.map(([k, v]) => [k, v.failed])) })})`);
  for (const [k, v] of libs) {
    if (!v.typing) continue;
    const t = (sc) => `${v.typing[sc]?.median}/${v.typing[sc]?.p95}`;
    console.log(`INFO G-04 ${name} ${k} ${v.version}: ${v.verdict}${v.failed.length ? ` (${v.failed.join(', ')})` : ''}; typing median/p95 ms blank ${t('blank')}, `
      + `quoted outside ${t('quotedOutside')} (${v.perfVerdict}), quoted inside ${t('quotedInside')} (${v.insideVerdict}); large paste ${v.pasteMs?.large} ms; `
      + `raw-mode findings ${v.rawFindings.map((f) => `${f.id}[${[...f.violations, ...f.residue].join(' ')}]`).join(', ') || 'none'}; raw remote requests ${v.rawRequests.length}`);
  }
}
async function composerEngines() {
  for (const name of ['chromium', 'firefox', 'webkit']) {
    const r = await runComposerEngine(name);
    if (r.skipped) {
      check(name !== 'chromium', `G-04 ${name}: ${r.skipped}`);
      if (name !== 'chromium') console.log(`NOTE G-04 ${name} NOT RUN: ${r.skipped}`);
      continue;
    }
    composerVerdict(name, r.error ? { ...r.summary, error: r.error } : r.summary);
  }
}
async function composerCdp() {
  const r = await runCdp();
  check(!r.skipped && !r.error, `G-04 CDP run on Chromium (${r.skipped ?? r.error ?? 'ran'})`);
  if (r.skipped || r.error) return;
  const s = summarizeCdp(r);
  check(s.verdict === 'pass', `G-04 CDP: ${SELECTED} keeps trusted keystrokes and IME composition (ja, ko, zh, cancel) exact (${JSON.stringify(Object.fromEntries(Object.entries(s.libs).map(([k, v]) => [k, v.failed])))})`);
  for (const [k, v] of Object.entries(s.libs)) {
    const t = (sc) => `${v.typing?.[sc]?.median}/${v.typing?.[sc]?.p95}`;
    console.log(`INFO G-04 cdp ${k}: ${v.verdict}${v.failed?.length ? ` (${v.failed.join(', ')})` : ''}; trusted typing median/p95 ms blank ${t('blank')}, quoted outside ${t('quotedOutside')} (${v.perfVerdict}), quoted inside ${t('quotedInside')} (${v.insideVerdict})`);
  }
}
function electronComposer() {
  const osSandbox = osSandboxAvailable();
  const xvfb = spawnSync('sh', ['-c', 'command -v xvfb-run']).status === 0;
  const electronBin = join('node_modules', '.bin', 'electron');
  const eArgs = osSandbox ? ['.'] : ['.', '--no-sandbox'];
  const userData = mkdtempSync(join(tmpdir(), 'g04-electron-'));
  const env = { ...process.env, G01_REPORT: '1', G01_PAGE: 'g04', G01_USER_DATA: userData };
  if (xvfb) { delete env.WAYLAND_DISPLAY; env.XDG_SESSION_TYPE = 'x11'; env.ELECTRON_OZONE_PLATFORM_HINT = 'x11'; }
  const r = spawnSync(xvfb ? 'xvfb-run' : electronBin, xvfb ? ['-a', electronBin, ...eArgs] : eArgs, { encoding: 'utf8', timeout: 360000, env, maxBuffer: 64 * 1024 * 1024 });
  rmSync(userData, { recursive: true, force: true });
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('G04_ELECTRON '));
  if (!line) { check(false, `electron G-04 printed a composer report (exit ${r.status}): ${(r.stderr ?? '').slice(-400)}`); return; }
  const rep = JSON.parse(line.slice('G04_ELECTRON '.length));
  check(rep.surface === 'electron' && rep.buildId === buildId, `electron G-04 runs in the same build (${rep.surface}, ${rep.buildId})`);
  composerVerdict('electron', summarizeComposer(rep.composer ?? { error: rep.composerError }, rep.beacons));
}
// Both editors are code-split out of the entry bundle (entry bundle budget); sizes are reported for the ADR.
function composerBundle() {
  const files = readdirSync(join('dist', 'assets'));
  const size = (prefix) => {
    const f = files.find((x) => x.startsWith(prefix) && x.endsWith('.js'));
    if (!f) return null;
    const b = readFileSync(join('dist', 'assets', f));
    return { file: f, kb: Math.round(b.length / 102.4) / 10, gzipKb: Math.round(gzipSync(b, { level: 9 }).length / 102.4) / 10 };
  };
  const tip = size('tiptap-');
  const lex = size('lexical-');
  const entry = readFileSync(join('dist', bundle), 'utf8');
  check(Boolean(tip && lex) && !entry.includes('ProseMirror-separator') && !entry.includes('data-lexical-text'),
    `G-04 both editors are separate chunks, none in the entry bundle (${tip?.file}, ${lex?.file})`);
  console.log(`INFO G-04 bundle: tiptap ${tip?.kb} KB (${tip?.gzipKb} KB gzip), lexical ${lex?.kb} KB (${lex?.gzipKb} KB gzip)`);
}

// 3. Capacitor Android and iOS: the web assets in the generated projects are the dist/ bytes, unmodified.
function capacitor() {
  const pub = manifest('android/app/src/main/assets/public');
  const missing = [...dist].filter(([f, h]) => pub.get(f) !== h).map(([f]) => f);
  check(missing.length === 0, `capacitor android ships dist/ byte-identical (${dist.size} files${missing.length ? `; differ: ${missing.join(', ')}` : ''})`);
  const extra = [...pub.keys()].filter((f) => !dist.has(f));
  check(extra.every((f) => /^cordova(_plugins)?\.js$/.test(f) || f.startsWith('plugins/')),
    `capacitor adds only its own bridge files (${extra.join(', ') || 'none'})`);
  const ios = manifest('ios/App/App/public');
  const iosDiff = [...dist].filter(([f, h]) => ios.get(f) !== h).map(([f]) => f);
  check(iosDiff.length === 0, `capacitor ios ships dist/ byte-identical (${dist.size} files${iosDiff.length ? `; differ: ${iosDiff.join(', ')}` : ''})`);
  const iosExtra = [...ios.keys()].filter((f) => !dist.has(f));
  check(iosExtra.every((f) => /^cordova(_plugins)?\.js$/.test(f) || f.startsWith('plugins/')),
    `capacitor ios adds only its own bridge files (${iosExtra.join(', ') || 'none'})`);
  const natives = spawnSync('git', ['ls-files', '--', '.'], { encoding: 'utf8' }).stdout
    .split('\n').filter((f) => /\.(java|kt|kts|swift|m|mm)$/.test(f));
  check(natives.length === 0, `no native source committed in the spike (${natives.join(', ') || 'none'})`);
}

units();
kitUnits();
kitScripts();
await storeUnits();
await searchUnits(check);
await readerUnits(check);
await browser();
await storeEngines();
electron();
await readerEngines();
electronReader();
readerSnapshotsMatch();
await composerUnits(check);
composerBundle();
await composerEngines();
await composerCdp();
electronComposer();
capacitor();
console.log(failures.length ? `G-01 test: ${failures.length} FAIL` : 'G-01 test: all PASS');
process.exit(failures.length ? 1 : 0);
