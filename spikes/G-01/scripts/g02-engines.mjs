// SPDX-License-Identifier: AGPL-3.0-only
// G-02 (P1.04) browser-engine runner: serves dist/ and opens the unmodified build in Chromium, Firefox and
// WebKit (WebKitGTK MiniBrowser) with a throwaway profile, three launches per engine on the same profile:
//   fresh  — empty profile: the store Worker seeds 100k rows into SQLite on OPFS and benchmarks queries;
//   reuse  — relaunch: the rows must still be there (no re-seed) and the launch counter must read 1;
//   wipe   — relaunch with &wipe=1: the store is wiped first (simulated eviction) and must rebuild.
// Each launch loads ?g02=only&report=1 and the page POSTs its report to the server (scripts/serve.mjs).
//   CLI: node scripts/g02-engines.mjs [chromium|firefox|webkit ...]   (default: every engine found)
//        node scripts/g02-engines.mjs --summarize <log>   (G02_RUN lines, e.g. from measure-android-g02.sh)
// On Android (measure-android-g02.sh) the wipe step clears the app data instead (run.cleared = true).
// Prints "G02_RUN {engine, step, report}" per launch and "G02_SUMMARY {…}" per engine.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const STEPS = ['fresh', 'reuse', 'wipe'];
export const ROWS = 100000;

/** Verdict for one engine from its three launches. Pure (unit-tested in scripts/test.mjs). */
export function summarizeEngine(runs) {
  const by = Object.fromEntries(runs.map((r) => [r.step, r.report?.store?.worker ?? null]));
  const cleared = runs.find((r) => r.step === 'wipe')?.cleared === true;
  const st = runs.map((r) => r.report?.store).find(Boolean) ?? null;
  const fresh = by.fresh, reuse = by.reuse, wipe = by.wipe;
  const seeded = (w) => Boolean(w?.ok && w.seed?.rows === ROWS && w.query?.count === ROWS);
  const checks = {
    fts5: Boolean(fresh?.ok && fresh.fts5 === true),
    freshSeeds: seeded(fresh) && fresh.reusedRows === 0 && fresh.previousLaunches === 0,
    persists: Boolean(reuse?.ok && reuse.seed === null && reuse.reusedRows === ROWS && reuse.previousLaunches === 1 && reuse.query?.count === ROWS),
    rebuildsAfterWipe: seeded(wipe) && (wipe.wiped === true || cleared) && wipe.reusedRows === 0 && wipe.previousLaunches === 0,
  };
  const errors = runs.map((r) => r.error ?? r.report?.storeError ?? r.report?.store?.worker?.error).filter(Boolean);
  const pass = Object.values(checks).every(Boolean);
  // P1.05: the encrypted store with the surface's key — created on the fresh launch, reused (canary decrypts,
  // no re-seed) on the relaunch, dropped with the wipe (new key, rebuilt store); no probe word in the file.
  const sec = Object.fromEntries(runs.map((r) => [r.step, r.report?.store?.worker?.secure ?? null]));
  const secSeeded = (x) => Boolean(x?.ok && x.seed?.rows === ROWS && x.count === ROWS && x.sampleOk === true && Array.isArray(x.leaks) && x.leaks.length === 0);
  const secureChecks = {
    freshKeyAndSeed: secSeeded(sec.fresh) && sec.fresh.keyCreated === true && sec.fresh.keyExtractable === false,
    keyPersists: Boolean(sec.reuse?.ok && sec.reuse.keyCreated === false && sec.reuse.canaryOk === true && sec.reuse.seed === null
      && sec.reuse.reusedRows === ROWS && sec.reuse.sampleOk === true && sec.reuse.leaks?.length === 0),
    wipeErases: secSeeded(sec.wipe) && sec.wipe.keyCreated === true && sec.wipe.canaryOk === null,
  };
  const secErrors = Object.values(sec).map((x) => x?.error).filter(Boolean);
  return {
    verdict: runs.length === 0 ? 'no data' : pass ? 'pass' : 'fail',
    checks,
    errors,
    secureVerdict: Object.values(sec).every((x) => x === null) ? 'no data' : Object.values(secureChecks).every(Boolean) ? 'pass' : 'fail',
    secureChecks,
    secureErrors: secErrors,
    secureSeed: sec.fresh?.seed ?? null,
    secureDbMB: sec.fresh?.dbBytes ? Math.round((sec.fresh.dbBytes / 1048576) * 10) / 10 : null,
    secureReuse: sec.reuse ? { keyMs: sec.reuse.keyMs, firstPageMs: sec.reuse.firstPageMs, search: sec.reuse.search } : null,
    persist: st?.persist ?? null,
    quotaMB: st?.quotaMB ?? null,
    seed: fresh?.seed ?? null,
    dbMB: fresh?.query ? Math.round((fresh.query.dbBytes / 1048576) * 10) / 10 : null,
    reuseOpenMs: reuse?.openMs ?? null,
    reuseQuery: reuse?.query ?? null,
  };
}

function findChrome() {
  if (process.env.G01_CHROME) return process.env.G01_CHROME;
  const base = join(homedir(), '.cache', 'ms-playwright');
  const dirs = existsSync(base) ? readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort() : [];
  const c = dirs.length ? join(base, dirs.at(-1), 'chrome-linux64', 'chrome') : null;
  return c && existsSync(c) ? c : null;
}
const which = (c) => spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim() || null;
const MINIBROWSER = ['/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser', '/usr/lib/x86_64-linux-gnu/webkitgtk-6.0/MiniBrowser'].find(existsSync) ?? null;

export const WEBKIT_FEATURES = '+FileSystem,+AccessHandle,+FileSystemWritableStream,+StorageAPI,+StorageAPIEstimate';

/** Engine table: binary lookup, profile directory and launch command. */
export const ENGINES = {
  chromium: {
    available: () => findChrome(),
    profile: () => mkdtempSync(join(tmpdir(), 'g02-chromium-')),
    // --no-sandbox: see scripts/test.mjs (userns-restricted hosts). TMPDIR=/tmp: singleton socket path length.
    command: (bin, prof, url) => ({ cmd: bin, args: ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', `--user-data-dir=${prof}`, url], env: { TMPDIR: '/tmp' } }),
  },
  firefox: {
    available: () => which('firefox'),
    // The Firefox snap can only use a profile in its own data folder (not a hidden directory).
    profile: () => {
      const base = join(homedir(), 'snap', 'firefox', 'common');
      mkdirSync(base, { recursive: true });
      return mkdtempSync(join(base, 'g02-firefox-'));
    },
    command: (bin, prof, url) => ({ cmd: bin, args: ['--headless', '--no-remote', '--profile', prof, url], env: {} }),
  },
  webkit: {
    available: () => (MINIBROWSER && which('xvfb-run') ? MINIBROWSER : null),
    profile: () => mkdtempSync(join(tmpdir(), 'g02-webkit-')),
    // MiniBrowser keeps website data under the XDG directories: point them at the throwaway profile.
    // The GTK port ships the Storage API and OPFS (FileSystem) switched off; Safari and WKWebView ship them
    // on, so the run enables exactly those features (WEBKIT_FEATURES in the report says so).
    command: (bin, prof, url) => ({
      cmd: 'xvfb-run', args: ['-a', bin, `--features=${WEBKIT_FEATURES}`, url],
      env: { XDG_DATA_HOME: join(prof, 'data'), XDG_CACHE_HOME: join(prof, 'cache'), XDG_CONFIG_HOME: join(prof, 'config'), WAYLAND_DISPLAY: '' },
    }),
  },
};

async function startServer() {
  const server = spawn(process.execPath, ['scripts/serve.mjs', 'dist', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const reports = [];
  let waiter = null;
  let buf = '';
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
        if (line.startsWith('G02_REPORT ')) {
          let rep;
          try { rep = JSON.parse(line.slice(11)); } catch (e) { rep = { storeError: `bad report: ${e}` }; }
          if (waiter) { waiter(rep); waiter = null; } else reports.push(rep);
        }
      }
    });
  });
  const nextReport = (ms) => new Promise((resolve) => {
    if (reports.length) { resolve(reports.shift()); return; }
    const t = setTimeout(() => { waiter = null; resolve(null); }, ms);
    waiter = (r) => { clearTimeout(t); resolve(r); };
  });
  return { url, nextReport, stop: () => server.kill() };
}

function killTree(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    const t = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } resolve(); }, 8000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    try { process.kill(-child.pid, 'SIGTERM'); } catch { clearTimeout(t); resolve(); }
  });
}

/** Runs the three launches on one engine; returns [{engine, step, report, error?}]. */
export async function runEngine(name, { timeoutMs = 240000, log = () => {} } = {}) {
  const eng = ENGINES[name];
  const bin = eng.available();
  if (!bin) return { engine: name, skipped: `${name} not found on this host`, runs: [] };
  const srv = await startServer();
  const prof = eng.profile();
  const runs = [];
  try {
    for (const step of STEPS) {
      const url = `${srv.url}?g02=only&report=1${step === 'wipe' ? '&wipe=1' : ''}`;
      const { cmd, args, env } = eng.command(bin, prof, url);
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore', env: { ...process.env, ...env } });
      const report = await srv.nextReport(timeoutMs);
      // Let the engine finish writing before it is stopped (the store closed its database already).
      await new Promise((r) => setTimeout(r, 1500));
      await killTree(child);
      const run = { engine: name, step, report, ...(report ? {} : { error: `no report within ${timeoutMs / 1000} s` }) };
      log(run);
      runs.push(run);
    }
  } finally {
    srv.stop();
    rmSync(prof, { recursive: true, force: true });
  }
  return { engine: name, bin, runs, summary: summarizeEngine(runs) };
}

/** G02_RUN lines of a log → runs grouped by engine; malformed lines are counted, never guessed. */
export function parseRunLog(text) {
  const engines = {};
  let invalid = 0;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith('G02_RUN ')) continue;
    try {
      const r = JSON.parse(line.slice(8));
      if (!r || typeof r.engine !== 'string' || !STEPS.includes(r.step)) throw new Error('shape');
      (engines[r.engine] ??= []).push(r);
    } catch { invalid++; }
  }
  return { engines, invalid };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === '--summarize') {
  const { engines, invalid } = parseRunLog(readFileSync(process.argv[3] ?? 0, 'utf8'));
  for (const [n, runs] of Object.entries(engines)) console.log('G02_SUMMARY ' + JSON.stringify({ engine: n, ...summarizeEngine(runs) }));
  if (invalid) console.log(`G02_INVALID ${invalid} malformed G02_RUN line(s)`);
  process.exit(Object.keys(engines).length && Object.values(engines).every((r) => summarizeEngine(r).verdict === 'pass') ? 0 : 1);
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(ENGINES);
  let bad = 0;
  for (const n of names) {
    if (!ENGINES[n]) { console.error(`unknown engine ${n}`); process.exit(2); }
    const r = await runEngine(n, { log: (run) => console.log('G02_RUN ' + JSON.stringify(run)) });
    if (r.skipped) { console.log(`G02_SKIP ${n}: ${r.skipped}`); continue; }
    console.log('G02_SUMMARY ' + JSON.stringify({ engine: n, ...r.summary }));
    if (r.summary.verdict !== 'pass') bad++;
  }
  process.exit(bad ? 1 : 0);
}
