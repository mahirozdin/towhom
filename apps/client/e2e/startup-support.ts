// SPDX-License-Identifier: AGPL-3.0-only
// P17.12 — start-up and desktop memory benches (docs/benchmarks/startup-memory.md; budgets:
// docs/benchmarks/performance-budget.md; verdict: perf-gate.ts `judgeStartup`). The browsers (startup.spec.ts) and the
// Electron shell (startup-electron.spec.ts) run a production build holding the shipped index.html and the start-up
// harness (e2e/harness/startup.tsx); in the browsers it is served by a loopback server that plays the broadband profile
// (`BROADBAND`: every request waits one round trip, a new connection one more, and every response body shares one
// 10 Mbit/s downlink; gzip, as a deployment serves it). Each run writes startup-<surface>.json (setup + numbers) to its
// output dir; PERF_RECORD_BASELINE=1 writes this run's medians as the surface's baseline in e2e/startup-baseline.json
// (an explicit, reviewed change, never automatic); PERF_ENFORCE_BUDGET=1 fails a p95 over its budget (reference device).
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { expect, type Page, type TestInfo } from '@playwright/test';
import { APP_SHELL_CACHE_PREFIX } from '../src/sync/appShellWorker';
import {
  type AppShellCacheProbe, type StartupBaselines, type StartupMetric, type StartupVerdict, judgeStartup, loadFactor, needsSecondRun, secondOpinion, startupMetricsOf,
  stats, type Stats, warmStartBuildFiles, warmStartCacheProbe,
} from './perf-gate';
import { environment } from './perf-support';
import { CLIENT } from './electron-support';

export const STARTUP_HARNESS = '/e2e/harness/startup.html';
/** The cached inbox of the warm start and memory benches: messages in the persisted store. */
export const STARTUP_MESSAGES = 5_000;
/** Measured samples per time metric after WARMUP runs that are not kept. */
export const SAMPLES = { coldLoad: 15, warmStart: 15, electronLaunches: 10 } as const;
export const WARMUP = 2;
/** The broadband profile (Lighthouse's desktop throttling): 40 ms round trip, 10 Mbit/s down. */
export const BROADBAND = { rttMs: 40, downKbps: 10_240 } as const;

const here = dirname(fileURLToPath(import.meta.url));
export const STARTUP_BASELINE_FILE = join(here, 'startup-baseline.json');

export function readStartupBaselines(): StartupBaselines {
  return existsSync(STARTUP_BASELINE_FILE) ? (JSON.parse(readFileSync(STARTUP_BASELINE_FILE, 'utf8')) as StartupBaselines) : {};
}

/**
 * A production build of the shipped index.html beside the start-up harness, as the web build ships it: no build-time
 * backend (the same-origin /api prefix). Electron builds through electron-support.ts `buildHarness` (app:// needs one).
 */
export async function buildWeb(outDir: string): Promise<void> {
  const keep = { b: process.env['VITE_TOWHOM_BACKEND'], o: process.env['TOWHOM_BACKEND_ORIGIN'] };
  delete process.env['VITE_TOWHOM_BACKEND'];
  delete process.env['TOWHOM_BACKEND_ORIGIN'];
  try {
    const { build } = await import('vite');
    await build({
      configFile: join(CLIENT, 'vite.config.ts'),
      root: CLIENT,
      logLevel: 'warn',
      build: { outDir, emptyOutDir: true, sourcemap: false, rollupOptions: { input: [join(CLIENT, 'index.html'), join(CLIENT, STARTUP_HARNESS.slice(1))] } },
    });
  } finally {
    if (keep.b !== undefined) process.env['VITE_TOWHOM_BACKEND'] = keep.b;
    if (keep.o !== undefined) process.env['TOWHOM_BACKEND_ORIGIN'] = keep.o;
  }
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};

/**
 * Serves `dist` on a free loopback port over the broadband profile. The backend prefix (/api) answers 503 at once
 * after its round trip: the start page's backend check is not part of being interactive, and nothing else is served.
 * `buildFiles: 'no-store'` (P17.24, the warm start's server) keeps the hashed files out of the HTTP cache, so a build file
 * the app-shell worker does not answer from its own cache always reaches this server; `takeBuildRequests` returns the
 * paths of the build files asked for since the last call.
 */
export async function startBroadbandServer(dist: string, o: { buildFiles: 'immutable' | 'no-store' } = { buildFiles: 'immutable' }): Promise<{
  origin: string; takeBuildRequests(): string[]; close(): Promise<void>;
}> {
  let buildRequests: string[] = [];
  const root = normalize(dist + sep);
  const cache = new Map<string, { plain: Buffer; gzip: Buffer; type: string } | null>();
  const file = (path: string) => {
    if (!cache.has(path)) {
      const full = normalize(join(root, decodeURIComponent(path)));
      const ok = full.startsWith(root) && existsSync(full) && statSync(full).isFile();
      const plain = ok ? readFileSync(full) : null;
      cache.set(path, plain ? { plain, gzip: gzipSync(plain), type: TYPES[extname(full)] ?? 'application/octet-stream' } : null);
    }
    return cache.get(path) ?? null;
  };
  const bytesPerMs = (BROADBAND.downKbps * 1024) / 8 / 1000;
  const CHUNK = 16 * 1024;
  let linkFree = 0;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
  const connected = new WeakSet<Socket>();
  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://loopback').pathname;
      // index.html, the harness page and the service worker revalidate; the others are the hashed build files
      const fresh = path === '/' || path.endsWith('.html') || path === '/sw.js';
      const api = path === '/api' || path.startsWith('/api/');
      // noted on arrival, before the simulated round trip: a request still waiting is already a request
      if (!fresh && !api && file(path)) buildRequests.push(path);
      // one round trip for the request; a new connection pays its handshake round trip first
      let wait = BROADBAND.rttMs;
      if (!connected.has(req.socket)) {
        connected.add(req.socket);
        wait += BROADBAND.rttMs;
      }
      await sleep(wait);
      if (api) {
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end('{}');
        return;
      }
      const f = file(path === '/' ? '/index.html' : path);
      if (!f || req.method !== 'GET') {
        res.writeHead(f ? 405 : 404).end();
        return;
      }
      const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
      const body = gzip ? f.gzip : f.plain;
      res.writeHead(200, {
        'content-type': f.type, 'content-length': String(body.length), vary: 'accept-encoding',
        'cache-control': fresh ? 'no-cache' : o.buildFiles === 'no-store' ? 'no-store' : 'public, max-age=31536000, immutable',
        ...(gzip ? { 'content-encoding': 'gzip' } : {}),
      });
      for (let off = 0; off < body.length; off += CHUNK) {
        const part = body.subarray(off, off + CHUNK);
        const now = performance.now();
        linkFree = Math.max(now, linkFree) + part.length / bytesPerMs;
        await sleep(linkFree - now);
        if (!res.write(part)) await new Promise<void>((r) => res.once('drain', () => r()));
      }
      res.end();
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('startup: no server address');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    takeBuildRequests: () => {
      const taken = buildRequests;
      buildRequests = [];
      return taken;
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/**
 * Init script of a cold load (runs before the page's own scripts): marks, relative to navigation start, when the
 * sign-in form is interactive — the server address field and its button are in the DOM and enabled, a frame was
 * painted with them and the first task after that frame ran (the main thread is free for the user's input).
 */
export function coldLoadMarks(): void {
  const w = globalThis as unknown as { __towhomStartup: { interactiveMs: number | null } };
  w.__towhomStartup = { interactiveMs: null };
  const ready = () => {
    const field = document.getElementById('signin-server-address') as HTMLInputElement | null;
    const button = document.querySelector<HTMLButtonElement>('form.signin-server button[type="submit"]');
    return field !== null && button !== null && !field.disabled && !button.disabled;
  };
  const mo = new MutationObserver(() => {
    if (!ready()) return;
    mo.disconnect();
    requestAnimationFrame(() => setTimeout(() => {
      w.__towhomStartup.interactiveMs = performance.now();
    }, 0));
  });
  mo.observe(document, { subtree: true, childList: true, attributes: true });
}

/** The cold-load mark of the page (`coldLoadMarks`), once set. */
export async function interactiveMs(page: Page): Promise<number> {
  const handle = await page.waitForFunction(() => (globalThis as unknown as { __towhomStartup?: { interactiveMs: number | null } })
    .__towhomStartup?.interactiveMs ?? null, undefined, { timeout: 60_000 });
  return (await handle.jsonValue()) as number;
}

interface HarnessState {
  ready: Promise<void>;
  marks: { inboxMs: number | null; inboxAt: number | null };
  timings: { seedMs: number | null; openMs: number | null };
  serviceWorker: Promise<string>;
  controlled(): boolean;
}

/** What a page without its inbox mark shows: no rows (the store's answer is missing or an error) or no frame (rows, no mark). */
function inboxFacts(page: Page): Promise<string> {
  const facts = page.evaluate(async () => {
    const list = document.querySelector('[data-inbox]');
    const frame = await Promise.race([
      new Promise<string>((r) => requestAnimationFrame(() => r('drawn'))), new Promise<string>((r) => setTimeout(() => r('none within 2 s'), 2_000)),
    ]);
    return JSON.stringify({
      inbox: list?.getAttribute('data-inbox') ?? 'not rendered', rows: document.querySelectorAll('.inbox-row').length,
      alerts: [...document.querySelectorAll('[role="alert"]')].map((x) => x.textContent), page: document.visibilityState, frame, sinceNavigationMs: Math.round(performance.now()),
    });
  }).catch((e: unknown) => String(e));
  return Promise.race([facts, new Promise<string>((r) => setTimeout(() => r('the page did not answer within 10 s'), 10_000))]);
}

/** Waits for the harness's cached inbox and returns its marks (relative ms and wall-clock ms) and load facts. */
export async function inboxMarks(page: Page, timeout = 60_000): Promise<{ inboxMs: number; inboxAt: number; seedMs: number | null; controlled: boolean }> {
  // the store either opens (data-ready) or fails (data-failed holds the error): never wait out the timeout on a failure
  const root = page.locator('#app-root');
  await expect(root.and(page.locator('[data-ready="true"], [data-failed]:not([data-failed=""])'))).toHaveCount(1, { timeout });
  expect(await root.getAttribute('data-failed'), 'the persisted store opened').toBe('');
  const h = await page.waitForFunction(() => {
    const s = (globalThis as unknown as { __towhomE2E?: HarnessState }).__towhomE2E;
    return s?.marks.inboxMs != null ? { ...s.marks, seedMs: s.timings.seedMs, controlled: s.controlled() } : null;
  }, undefined, { timeout }).catch(async (e: unknown) => {
    throw new Error(`the store opened, but the inbox was not marked as painted: ${await inboxFacts(page)}`, { cause: e });
  });
  return (await h.jsonValue()) as { inboxMs: number; inboxAt: number; seedMs: number | null; controlled: boolean };
}

/** The service worker registration result of the harness ('registered', 'unsupported' or 'failed'). */
export function serviceWorkerState(page: Page): Promise<string> {
  return page.evaluate(() => (globalThis as unknown as { __towhomE2E: HarnessState }).__towhomE2E.serviceWorker);
}

/**
 * P17.22 — the build files this page loaded (perf-gate.ts `warmStartBuildFiles`: same origin; not an .html page, the
 * worker script, the backend /api or the browser's own favicon request) and how many of them the worker answered from the
 * app-shell cache (`towhom-shell-*`, src/sync/appShellWorker.ts: a precached file, by path): the cache holds the file and
 * `takeNetwork`, the build files the `no-store` server was asked for during this warm start, does not name it (P17.24,
 * perf-gate.ts `warmStartCacheProbe`). A worker without a precache manifest installs no such cache: zero hits.
 */
export async function appShellCacheProbe(page: Page, takeNetwork: () => readonly string[]): Promise<AppShellCacheProbe> {
  const seen = await page.evaluate(() => ({
    href: location.href,
    iconLinked: document.querySelector('link[rel~="icon"]') !== null,
    entries: performance.getEntriesByType('resource').map((e) => ({ name: e.name, initiatorType: (e as PerformanceResourceTiming).initiatorType })),
  }));
  const loaded = warmStartBuildFiles(seen.entries, seen.href, seen.iconLinked);
  const held = await page.evaluate(async ({ prefix, loaded }) => {
    const shells = await Promise.all((await caches.keys()).filter((k) => k.startsWith(prefix)).map((k) => caches.open(k)));
    const found: string[] = [];
    for (const p of loaded) {
      for (const c of shells) {
        if (await c.match(p)) {
          found.push(p);
          break;
        }
      }
    }
    return found;
  }, { prefix: APP_SHELL_CACHE_PREFIX, loaded });
  return warmStartCacheProbe(loaded, held, takeNetwork());
}

/** CPU calibration, the same fixed main-thread workload as the list benches (perf-support.ts): three timings. */
export function calibrate(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const out: number[] = [];
    for (let n = 0; n < 3; n++) {
      const t0 = performance.now();
      const rows: { k: number; s: string }[] = [];
      for (let i = 0; i < 40_000; i++) rows.push({ k: (i * 2654435761) % 100_003, s: `row-${i}` });
      rows.sort((a, b) => a.k - b.k);
      if ((JSON.parse(JSON.stringify(rows)) as unknown[]).length !== rows.length) throw new Error('startup: calibration');
      out.push(performance.now() - t0);
    }
    return out;
  });
}

export type StartupSamples = Partial<Record<StartupMetric, number[]>>;

export interface StartupRun { samples: StartupSamples; calibration: number[]; notes: Record<string, unknown> }

/**
 * Judges, records (startup-<surface>.json in the output dir + attachment + console line) and gates one surface.
 * `again` measures the time metrics once more on a fresh start when the first run is over a regression limit
 * (the second opinion of perf-gate.ts; memory never gets one).
 */
export async function recordStartup(o: {
  surface: string; runtime: string; info: TestInfo; first: StartupRun; again: () => Promise<StartupRun>;
  setup: { cache: string; network: string; corpus: string; build: string };
}): Promise<void> {
  const { surface, info } = o;
  const metrics = startupMetricsOf(surface);
  const recordBaseline = process.env['PERF_RECORD_BASELINE'] === '1';
  const base = recordBaseline ? undefined : readStartupBaselines()[surface];
  const opts = { enforceBudget: process.env['PERF_ENFORCE_BUDGET'] === '1', requireBaseline: !recordBaseline };
  const judgeRun = (run: StartupRun) => {
    const calibration = stats(run.calibration);
    const factor = loadFactor(calibration.median, base?.calibrationMs);
    const numbers = Object.fromEntries(metrics.map((m) => [m, stats(run.samples[m] ?? [])])) as Record<StartupMetric, Stats>;
    const verdicts = metrics.map((m) => judgeStartup(m, numbers[m], base?.metrics[m], { ...opts, loadFactor: factor }));
    return { calibration, factor, numbers, verdicts };
  };
  const first = judgeRun(o.first);
  let second: ReturnType<typeof judgeRun> | null = null;
  if (needsSecondRun(first.verdicts)) {
    console.log(`startup ${surface}: over the regression limit in the first run (${first.verdicts.filter((v) => !v.ok).map((v) => `${v.metric} ${v.reason}`).join('; ')}); measuring once more`);
    second = judgeRun(await o.again());
  }
  const verdicts: StartupVerdict[] = secondOpinion(first.verdicts, second?.verdicts ?? null);
  const env: Record<string, string | number> = { ...environment(o.runtime), build: o.setup.build, corpus: o.setup.corpus, cache: o.setup.cache, network: o.setup.network };
  const record = {
    surface, date: new Date().toISOString(), messages: STARTUP_MESSAGES, env, notes: o.first.notes,
    calibration: first.calibration, baselineCalibrationMs: base?.calibrationMs ?? null, loadFactor: first.factor,
    metrics: first.numbers, samples: o.first.samples, verdicts,
    secondRun: second ? { calibration: second.calibration, loadFactor: second.factor, metrics: second.numbers, verdicts: second.verdicts } : null,
  };
  const json = JSON.stringify(record, null, 2);
  writeFileSync(info.outputPath(`startup-${surface}.json`), json);
  await info.attach(`startup-${surface}.json`, { body: json, contentType: 'application/json' });
  console.log(`startup ${surface} (${STARTUP_MESSAGES} cached messages, ${env['background']}, calibration ${first.calibration.median} ms, load factor ${first.factor}): ${verdicts.map((v) =>
    `${v.metric} median ${v.median} / p95 ${v.p95} ${v.unit} (budget ${v.budget}${v.overBudget ? ' OVER' : ''}, limit ${v.regressionLimit ?? '-'})`).join(' · ')}`);
  if (recordBaseline) {
    const next = readStartupBaselines();
    next[surface] = {
      calibrationMs: first.calibration.median,
      metrics: Object.fromEntries(metrics.map((m) => [m, { median: first.numbers[m].median, p95: first.numbers[m].p95 }])),
    };
    writeFileSync(STARTUP_BASELINE_FILE, `${JSON.stringify(next, null, 2)}\n`);
  }
  for (const m of metrics) expect(first.numbers[m].n, `${surface} ${m} samples`).toBeGreaterThanOrEqual(m.startsWith('memory') ? 5 : 10);
  expect(verdicts.filter((v) => !v.ok).map((v) => `${surface} ${v.metric}: ${v.reason}`)).toEqual([]);
}

/** The recorded build (performance-budget.md recording rules): the commit, clean or not, and what was measured. */
export function buildLabel(what: string): string {
  const env = environment('-');
  return String(env['build']).replace(/\(.*\)$/, `(${what})`);
}
