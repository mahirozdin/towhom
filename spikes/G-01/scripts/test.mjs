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
  const env = { ...process.env, G01_REPORT: '1' };
  if (xvfb) { delete env.WAYLAND_DISPLAY; env.XDG_SESSION_TYPE = 'x11'; env.ELECTRON_OZONE_PLATFORM_HINT = 'x11'; }
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 120000, env });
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
}

// 3. Capacitor Android: the web assets in the generated project are the dist/ bytes, unmodified.
function capacitor() {
  const pub = manifest('android/app/src/main/assets/public');
  const missing = [...dist].filter(([f, h]) => pub.get(f) !== h).map(([f]) => f);
  check(missing.length === 0, `capacitor android ships dist/ byte-identical (${dist.size} files${missing.length ? `; differ: ${missing.join(', ')}` : ''})`);
  const extra = [...pub.keys()].filter((f) => !dist.has(f));
  check(extra.every((f) => /^cordova(_plugins)?\.js$/.test(f) || f.startsWith('plugins/')),
    `capacitor adds only its own bridge files (${extra.join(', ') || 'none'})`);
  const natives = spawnSync('git', ['ls-files', '--', '.'], { encoding: 'utf8' }).stdout
    .split('\n').filter((f) => /\.(java|kt|kts|swift|m|mm)$/.test(f));
  check(natives.length === 0, `no native source committed in the spike (${natives.join(', ') || 'none'})`);
}

units();
await browser();
electron();
capacitor();
console.log(failures.length ? `G-01 test: ${failures.length} FAIL` : 'G-01 test: all PASS');
process.exit(failures.length ? 1 : 0);
