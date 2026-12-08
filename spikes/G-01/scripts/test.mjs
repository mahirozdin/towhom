// SPDX-License-Identifier: AGPL-3.0-only
// Assertions for scripts/test.sh. Exit 0 only when every shell check passes.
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
  const ignored = spawnSync('git', ['check-ignore', '-q', 'ios/App/App/AppDelegate.swift']).status === 0;
  check(ignored, 'generated ios/ project is gitignored');
}

// The single build and its build id (baked in at build time).
const dist = manifest('dist');
const bundle = [...dist.keys()].find((k) => k.startsWith('assets/') && k.endsWith('.js'));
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
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 120000, env });
  rmSync(userData, { recursive: true, force: true });
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('G01_REPORT '));
  if (!line) {
    check(false, `electron printed a report (exit ${r.status}): ${(r.stderr ?? '').slice(-400)}`);
    return;
  }
  const rep = JSON.parse(line.slice('G01_REPORT '.length));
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
await browser();
electron();
capacitor();
console.log(failures.length ? `G-01 test: ${failures.length} FAIL` : 'G-01 test: all PASS');
process.exit(failures.length ? 1 : 0);
