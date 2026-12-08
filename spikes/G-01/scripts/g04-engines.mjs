// SPDX-License-Identifier: AGPL-3.0-only
// G-04 (P1.07) composer bake-off on browser engines: serves dist/ and opens the unmodified build with ?g04=only&report=1
// in Chromium, Firefox and WebKitGTK (engine table shared with scripts/g02-engines.mjs). The page runs paste hygiene,
// RTL, cid: images and typing latency against TipTap and Lexical (src/composer/probeComposer.ts) and POSTs its report;
// a request under /g04-beacon/... is a remote image the editor fetched.
// Chromium also gets a CDP run (?g04=cdp): trusted keystrokes (Input.dispatchKeyEvent) for the typing latency and IME
// composition (Input.imeSetComposition + Input.insertText) — the input paths a script inside the page cannot produce.
//   CLI: node scripts/g04-engines.mjs [chromium|firefox|webkit|cdp ...]   (default: every engine found + cdp)
//        node scripts/g04-engines.mjs --serve [host] [label]   (manual device/simulator run, e.g. iOS Safari, MV-01)
// Prints "G04_SUMMARY {…}" per engine and "G04_CDP {…}"; exit 0 only when every run passes for the selected library.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  IME_CASES, LIBS, PASTES, PASTE_GUARD_MS, SCENARIOS, TYPED, TYPING_BUDGET_MS, latencyStats,
} from '../src/composer/policy.ts';
import { ENGINES } from './g02-engines.mjs';

/** The library ADR-0004 selects (decided from the bake-off numbers in docs/benchmarks/g04-composer.md): Lexical, the
 *  blueprint fallback — TipTap passed every functional check but typed at 1.1–1.7 s per key in WebKitGTK with the
 *  quoted history inside the document and over budget in WebKitGTK with it outside. */
export const SELECTED = 'lexical';
/** Expected computed direction of the RTL_DOC paragraphs: English, explicit-rtl Arabic, Hebrew without dir, mixed LTR line. */
export const RTL_EXPECTED = ['ltr', 'rtl', 'rtl', 'ltr'];

/** "/g04-beacon/<lib>/<mode>/<id>/<what>" → {lib, mode, id}; anything else → null. */
export function parseBeacon(path) {
  const m = String(path).match(/^\/g04-beacon\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)/);
  return m ? { lib: m[1], mode: m[2], id: m[3] } : null;
}

/** Per-library verdict from one engine's page report plus the beacon paths the server saw. Pure (g04-composer-units). */
export function summarizeLib(lib, beacons, signals) {
  if (!lib) return { verdict: 'no data', checks: {}, failed: ['no report'] };
  const hits = (beacons ?? []).map(parseBeacon).filter((b) => b && b.lib === lib.lib);
  const sigs = (signals ?? []).filter((s) => String(s).startsWith(`${lib.lib}/`));
  const byMode = (mode) => (lib.paste ?? []).filter((p) => p.mode === mode);
  const hyg = byMode('hygiene');
  const raw = byMode('raw');
  const pasteIds = [...PASTES.map((p) => p.id), 'large'];
  const clean = (p) => !p.error && p.missing.length === 0 && (p.formatMissing ?? []).length === 0 && p.exported.violations.length === 0 && p.live.violations.length === 0
    && p.exported.residue.style === 0 && p.exported.residue.class === 0 && p.exported.residue.attrs === 0 && p.ms >= 0 && p.ms <= PASTE_GUARD_MS;
  const dataImg = hyg.find((p) => p.id === 'dataImage');
  const rtl = lib.rtl ?? {};
  const cid = lib.cid ?? {};
  const typing = lib.typing ?? {};
  const checks = {
    pasteComplete: pasteIds.every((id) => hyg.some((p) => p.id === id) && raw.some((p) => p.id === id)),
    pasteHygieneClean: hyg.length > 0 && hyg.every(clean),
    pasteNoRequest: !hits.some((h) => h.mode === 'hygiene'),
    pasteNoHandler: !sigs.some((s) => s.includes('/hygiene/')) && !sigs.some((s) => s.includes('/raw/')),
    pasteInlineImage: Boolean(dataImg && dataImg.inlineParts === 1 && dataImg.exported.cidImages === 1),
    rtlRendered: JSON.stringify(rtl.computed) === JSON.stringify(RTL_EXPECTED),
    rtlExported: ['rtl', 'auto'].includes(rtl.exportedDirs?.[1]) && ['rtl', 'auto'].includes(rtl.exportedDirs?.[2]),
    rtlTyped: rtl.typedOk === true && rtl.typedDir === 'rtl',
    cidShown: cid.shown === true,
    cidSent: cid.exportedCid === true && cid.exportedData === false,
    cidEditUndo: cid.afterTypingCid === true && cid.undoRemovedTyping === true && cid.afterUndoCid === true,
    typingCorrect: SCENARIOS.every((s) => typing[s]?.typedOk === true && typing[s]?.historyKept === true && typing[s]?.stats?.n === [...TYPED].length),
  };
  const lat = Object.fromEntries(SCENARIOS.map((s) => [s, { ...typing[s]?.stats, setupMs: typing[s]?.setupMs }]));
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  return {
    verdict: failed.length ? 'fail' : 'pass',
    checks,
    failed,
    version: lib.version,
    errors: lib.errors ?? [],
    rawFindings: raw.filter((p) => !clean(p)).map((p) => ({ id: p.id, violations: [...new Set([...p.exported.violations, ...p.live.violations])], residue: p.exported.residueNames, missing: p.missing, format: p.formatMissing, error: p.error })),
    rawRequests: hits.filter((h) => h.mode === 'raw').map((h) => h.id),
    hygieneFailures: hyg.filter((p) => !clean(p)).map((p) => ({ id: p.id, exported: p.exported.violations, live: p.live.violations, residue: p.exported.residueNames, missing: p.missing, format: p.formatMissing, ms: p.ms, sample: p.sample, error: p.error })),
    pasteMs: Object.fromEntries(hyg.map((p) => [p.id, p.ms])),
    rtl: { computed: rtl.computed, exportedDirs: rtl.exportedDirs, typedDir: rtl.typedDir, typedHtml: rtl.typedHtml },
    cid,
    typing: lat,
    perfVerdict: typing.quotedOutside?.stats?.p95 == null ? 'no data' : typing.quotedOutside.stats.p95 <= TYPING_BUDGET_MS ? 'pass' : 'fail',
    insideVerdict: typing.quotedInside?.stats?.p95 == null ? 'no data' : typing.quotedInside.stats.p95 <= TYPING_BUDGET_MS ? 'pass' : 'fail',
  };
}

export function summarizeComposer(report, beacons) {
  if (!report || report.error) return { verdict: 'no data', error: report?.error ?? 'no report', libs: {} };
  const libs = Object.fromEntries(LIBS.map((l) => [l, summarizeLib((report.libs ?? []).find((x) => x.lib === l), beacons, report.signals)]));
  const complete = LIBS.every((l) => libs[l].verdict !== 'no data');
  return { verdict: complete && libs[SELECTED].verdict === 'pass' ? 'pass' : 'fail', selected: SELECTED, libs, thread: report.thread, largePasteBytes: report.largePasteBytes, totalMs: report.totalMs };
}

/** Per-library verdict of the CDP run (trusted keys + IME). Pure. */
export function summarizeCdp(cdp) {
  if (!cdp || cdp.error) return { verdict: 'no data', error: cdp?.error ?? 'no run', libs: {} };
  const libs = {};
  for (const l of LIBS) {
    const r = cdp.libs?.[l];
    if (!r) { libs[l] = { verdict: 'no data' }; continue; }
    const ime = Object.fromEntries(IME_CASES.map((c) => [c.id, r.ime?.[c.id]?.text === c.expect]));
    const typingOk = SCENARIOS.every((s) => r.typing?.[s]?.typedOk === true && r.typing?.[s]?.stats?.n === [...TYPED].length);
    const failed = [...Object.entries(ime).filter(([, v]) => !v).map(([k]) => `ime:${k}`), ...(typingOk ? [] : ['typing'])];
    libs[l] = {
      verdict: failed.length ? 'fail' : 'pass', failed, ime, imeText: Object.fromEntries(Object.entries(r.ime ?? {}).map(([k, v]) => [k, v.text])),
      typing: Object.fromEntries(SCENARIOS.map((s) => [s, r.typing?.[s]?.stats])),
      perfVerdict: r.typing?.quotedOutside?.stats?.p95 == null ? 'no data' : r.typing.quotedOutside.stats.p95 <= TYPING_BUDGET_MS ? 'pass' : 'fail',
      insideVerdict: r.typing?.quotedInside?.stats?.p95 == null ? 'no data' : r.typing.quotedInside.stats.p95 <= TYPING_BUDGET_MS ? 'pass' : 'fail',
    };
  }
  return { verdict: libs[SELECTED]?.verdict === 'pass' ? 'pass' : 'fail', selected: SELECTED, userAgent: cdp.userAgent, libs };
}

function killTree(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    const t = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } resolve(); }, 8000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    try { process.kill(-child.pid, 'SIGTERM'); } catch { clearTimeout(t); resolve(); }
  });
}

/** Local server for dist/ that records G04_REPORT and G04_BEACON lines (scripts/serve.mjs). */
async function startServer(host = '127.0.0.1') {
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
        if (line.startsWith('G04_BEACON ')) beacons.push(line.slice(11).trim());
        if (line.startsWith('G04_REPORT ')) {
          let rep;
          try { rep = JSON.parse(line.slice(11)); } catch (e) { rep = { error: `bad report: ${e}` }; }
          gotReport(rep);
        }
      }
    });
  });
  return { url, beacons, reportP, stop: () => server.kill() };
}

/** One launch of the composer page on one engine; returns {engine, report, beacons, summary} or {skipped}. */
export async function runComposerEngine(name, { timeoutMs = 300000 } = {}) {
  const eng = ENGINES[name];
  const bin = eng.available();
  if (!bin) return { engine: name, skipped: `${name} not found on this host` };
  const srv = await startServer();
  const prof = eng.profile();
  let child = null, report = null;
  try {
    const { cmd, args, env } = eng.command(bin, prof, `${srv.url}?g04=only&report=1`);
    child = spawn(cmd, args, { detached: true, stdio: 'ignore', env: { ...process.env, ...env } });
    report = await Promise.race([srv.reportP, new Promise((r) => setTimeout(() => r(null), timeoutMs))]);
    await new Promise((r) => setTimeout(r, 1000));
  } finally {
    if (child) await killTree(child);
    srv.stop();
    rmSync(prof, { recursive: true, force: true });
  }
  return { engine: name, bin, report, beacons: srv.beacons, summary: summarizeComposer(report, srv.beacons), error: report ? null : `no report within ${timeoutMs / 1000} s` };
}

// ---- CDP driver (Chromium) ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP websocket failed')); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data));
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); if (msg.error) p.rej(new Error(msg.error.message)); else p.res(msg.result); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  return { send, evaluate, close: () => ws.close() };
}

async function typeKeys(c, text, gapMs = 30) {
  for (const ch of text) {
    const code = ch === ' ' ? 'Space' : /^[a-z]$/i.test(ch) ? `Key${ch.toUpperCase()}` : '';
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, code, text: ch, unmodifiedText: ch });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code });
    await sleep(gapMs);
  }
}

/** Trusted typing + IME on Chromium over CDP; returns the raw run ({libs: {tiptap: {typing, ime}, …}}). */
export async function runCdp({ timeoutMs = 300000 } = {}) {
  const eng = ENGINES.chromium;
  const bin = eng.available();
  if (!bin) return { skipped: 'chromium not found on this host' };
  const srv = await startServer();
  const prof = eng.profile();
  const { cmd, args, env } = eng.command(bin, prof, `${srv.url}?g04=cdp`);
  const child = spawn(cmd, ['--remote-debugging-port=0', ...args], { detached: true, stdio: 'ignore', env: { ...process.env, ...env } });
  const deadline = Date.now() + timeoutMs;
  let c = null;
  try {
    const portFile = join(prof, 'DevToolsActivePort');
    while (!existsSync(portFile) || !readFileSync(portFile, 'utf8').includes('\n')) { if (Date.now() > deadline) throw new Error('no DevToolsActivePort'); await sleep(100); }
    const port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
    let page = null;
    while (!page) {
      if (Date.now() > deadline) throw new Error('no page target');
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => []);
      page = list.find((t) => t.type === 'page' && String(t.url).includes('g04=cdp'));
      if (!page) await sleep(100);
    }
    c = await cdpConnect(page.webSocketDebuggerUrl);
    while ((await c.evaluate("document.documentElement.dataset.g04 || ''")) !== 'cdp-ready') { if (Date.now() > deadline) throw new Error('page API not ready'); await sleep(100); }
    const userAgent = await c.evaluate('navigator.userAgent');
    const libs = {};
    for (const lib of LIBS) {
      const typing = {};
      for (const s of SCENARIOS) {
        const html = await c.evaluate(`window.__g04cdp.scenarioHtml(${JSON.stringify(s)})`);
        const prep = await c.evaluate(`window.__g04cdp.prepare(${JSON.stringify(lib)}, ${JSON.stringify(html)}, 'start', ${s === 'quotedOutside'})`);
        await c.evaluate('window.__g04cdp.keylog(true)');
        await typeKeys(c, TYPED);
        await sleep(200);
        const samples = await c.evaluate('window.__g04cdp.keylog(false)');
        const first = String(await c.evaluate('window.__g04cdp.text()')).split('\n')[0].replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
        typing[s] = { setupMs: prep.setupMs, focused: prep.focused, stats: latencyStats(samples), samples, typedOk: first === TYPED.trim() };
      }
      const ime = {};
      for (const k of IME_CASES) {
        await c.evaluate(`window.__g04cdp.prepare(${JSON.stringify(lib)}, ${JSON.stringify(k.html)}, ${JSON.stringify(k.at)}, false)`);
        for (const st of k.steps) {
          if ('compose' in st) await c.send('Input.imeSetComposition', { text: st.compose, selectionStart: st.compose.length, selectionEnd: st.compose.length });
          else await c.send('Input.insertText', { text: st.commit });
          await sleep(60);
        }
        await sleep(150);
        ime[k.id] = { text: String(await c.evaluate('window.__g04cdp.text()')).replace(/ /g, ' '), html: await c.evaluate('window.__g04cdp.exportHtml()') };
      }
      libs[lib] = { typing, ime };
    }
    return { userAgent, libs };
  } catch (e) {
    return { error: String(e) };
  } finally {
    c?.close();
    await killTree(child);
    srv.stop();
    rmSync(prof, { recursive: true, force: true });
  }
}

const printSummary = (engine, report, beacons, error) => console.log('G04_SUMMARY ' + JSON.stringify({ engine, userAgent: report?.userAgent, error: error ?? report?.error ?? null, ...summarizeComposer(report, beacons) }));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === '--serve') {
  // Manual run on a device or simulator browser (MV-01): serve on <host>, open the printed URL there, wait for its report.
  const srv = await startServer(process.argv[3] ?? '127.0.0.1');
  console.log(`G04_OPEN ${srv.url}?g04=only&report=1   (waiting up to 10 min for the report)`);
  const report = await Promise.race([srv.reportP, new Promise((r) => setTimeout(() => r(null), 600000))]);
  await sleep(1000);
  srv.stop();
  printSummary(process.argv[4] ?? 'manual', report, srv.beacons, report ? null : 'no report within 600 s');
  process.exit(report && summarizeComposer(report, srv.beacons).verdict === 'pass' ? 0 : 1);
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : [...Object.keys(ENGINES), 'cdp'];
  let bad = 0;
  for (const n of names) {
    if (n === 'cdp') {
      const r = await runCdp();
      if (r.skipped) { console.log(`G04_SKIP cdp: ${r.skipped}`); continue; }
      const s = summarizeCdp(r);
      console.log('G04_CDP ' + JSON.stringify(s));
      if (s.verdict !== 'pass') bad++;
      continue;
    }
    if (!ENGINES[n]) { console.error(`unknown engine ${n}`); process.exit(2); }
    const r = await runComposerEngine(n);
    if (r.skipped) { console.log(`G04_SKIP ${n}: ${r.skipped}`); continue; }
    printSummary(n, r.report, r.beacons, r.error);
    if (r.summary.verdict !== 'pass') bad++;
  }
  process.exit(bad ? 1 : 0);
}
