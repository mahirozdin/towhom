// SPDX-License-Identifier: AGPL-3.0-only
// P17.12 — start-up benches in the browsers (Chromium, Firefox, WebKit: projects of playwright.startup.config.ts);
// the setup, the broadband server and the gate: startup-support.ts; the Electron shell: startup-electron.spec.ts.
//   coldLoad   a fresh browser context per sample (no HTTP cache, no service worker, no storage) loads the shipped
//              index.html of the production build over the broadband profile → the sign-in form is interactive
//   warmStart  (Chromium, Firefox; WebKitGTK has no OPFS, perf-gate.ts STARTUP_SURFACES) one context: the first load of the start-up harness seeds the persisted store and registers the app-shell
//              worker; then every sample closes the tab and, a second later, opens the page in a new one → the cached
//              inbox's newest rows painted, from navigation start (the worker answers the build files, the store opens
//              from OPFS); every measured tab must be controlled by the worker (P17.20) and get each build file it loaded
//              from the worker's app-shell cache (P17.22): this context has its own server, which keeps the build files
//              out of the HTTP cache and notes every one it is asked for, so a forwarded file is seen (P17.24); Chromium's
//              context is a profile on disk, which keeps the store however long the bench turn takes (P17.35, warm-profile.ts)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { benchTurn } from './bench-turn';
import {
  BROADBAND, SAMPLES, appShellCacheProbe, STARTUP_HARNESS, STARTUP_MESSAGES, type StartupRun, WARMUP, buildLabel, buildWeb, calibrate, coldLoadMarks, inboxMarks,
  interactiveMs, recordStartup, serviceWorkerState, startBroadbandServer,
} from './startup-support';
import { type AppShellCacheProbe, startupMetricsOf, warmStartCacheGap, warmStartWorkerGap } from './perf-gate';
import { openWarmProfile, warmProfileGap } from './warm-profile';

let work = '';
type BroadbandServer = Awaited<ReturnType<typeof startBroadbandServer>>;
let server: BroadbandServer | null = null;
let warmServer: BroadbandServer | null = null;

test.afterAll(async () => {
  await server?.close().catch(() => undefined);
  await warmServer?.close().catch(() => undefined);
  if (work) rmSync(work, { recursive: true, force: true });
});

const VIEWPORT = { width: 1280, height: 900 };

async function coldLoads(browser: Browser, origin: string, errors: string[]): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < SAMPLES.coldLoad + WARMUP; i++) {
    const context = await browser.newContext({ viewport: VIEWPORT });
    try {
      await context.addInitScript(coldLoadMarks);
      const page = await context.newPage();
      page.on('pageerror', (e) => errors.push(`cold load: ${e.message}`));
      await page.goto(`${origin}/`);
      const ms = await interactiveMs(page);
      await expect(page.locator('[data-action="signin-continue"]')).toBeVisible();
      if (i >= WARMUP) out.push(ms);
    } finally {
      await context.close();
    }
  }
  return out;
}

/**
 * Warm starts in the context that holds the worker and the store: each sample closes the tab, waits a second (the
 * closed tab's store Worker lets go of its OPFS access handles, as when a user reopens the app) and opens a new one.
 */
async function warmStarts(context: BrowserContext, first: Page, warm: BroadbandServer, url: string, errors: string[]): Promise<{ samples: number[]; controlled: boolean[]; cache: AppShellCacheProbe[] }> {
  const samples: number[] = [];
  const controlled: boolean[] = [];
  const cache: AppShellCacheProbe[] = [];
  let page = first;
  for (let i = 0; i < SAMPLES.warmStart + WARMUP; i++) {
    await page.close();
    await new Promise((r) => setTimeout(r, 1000));
    warm.takeBuildRequests(); // what the first load, the precache or the tab before asked for is not this start's
    page = await context.newPage();
    page.on('pageerror', (e) => errors.push(`warm start: ${e.message}`));
    await page.goto(url);
    const m = await inboxMarks(page);
    expect(m.seedMs, 'a warm start never seeds').toBeNull();
    if (i >= WARMUP) {
      samples.push(m.inboxMs);
      controlled.push(m.controlled);
      // after the mark, outside the timing: which build files this tab loaded and whether the worker's cache answered them
      cache.push(await appShellCacheProbe(page, warm.takeBuildRequests));
    }
  }
  await page.close();
  return { samples, controlled, cache };
}

test('start-up: cold first load to interactive and warm start to the cached inbox', async ({ browser }, info) => {
  test.setTimeout(2_400_000);
  const surface = info.project.name;
  work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-startup-'));
  const dist = join(work, 'dist');
  await buildWeb(dist);
  server = await startBroadbandServer(dist);
  const origin = server.origin;
  const warmSrv = await startBroadbandServer(dist, { buildFiles: 'no-store' });
  warmServer = warmSrv;
  const url = `${warmSrv.origin}${STARTUP_HARNESS}?messages=${STARTUP_MESSAGES}`;
  const errors: string[] = [];

  const warmToo = startupMetricsOf(surface).includes('warmStart');
  // the warm profile: the first load seeds the store and installs the app-shell worker (its precache over the same link)
  const seedProfile = async () => {
    const { context, dir } = await openWarmProfile(browser, { viewport: VIEWPORT, launchOptions: info.project.use.launchOptions ?? {} }, work);
    try {
      const page = await context.newPage();
      page.on('pageerror', (e) => errors.push(`warm start: ${e.message}`));
      await page.goto(url);
      const { seedMs } = await inboxMarks(page, 900_000);
      expect(warmProfileGap(dir), `${surface} warm profile`).toBeNull();
      const sw = await serviceWorkerState(page);
      if (sw === 'registered') await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
      return { context, page, seedMs, sw };
    } catch (e) {
      await context.close();
      throw e;
    }
  };
  let profile = warmToo ? await seedProfile() : null;
  const limit = info.timeout;
  await benchTurn(undefined, (ms) => info.setTimeout(limit + ms)); // P17.26: seeded beside the other surfaces, measured alone

  const calPage = await browser.newPage();
  const calibration = [...await calibrate(calPage)];
  const measure = async (): Promise<StartupRun & { seedMs: number | null; sw: string }> => {
    const cold = await coldLoads(browser, origin, errors);
    calibration.push(...await calibrate(calPage));
    if (!warmToo) {
      return { samples: { coldLoad: cold }, calibration: [...calibration], notes: { warmStart: 'not measured: no persisted store on this engine (perf-gate.ts STARTUP_SURFACES)' }, seedMs: null, sw: 'not measured' };
    }
    const { context, page, seedMs, sw } = profile ?? await seedProfile(); // a second run starts from a fresh profile
    profile = null;
    try {
      const warm = await warmStarts(context, page, warmSrv, url, errors);
      // P17.20: a warm start the app-shell worker did not answer is not the measured start: no verdict from it
      expect(warmStartWorkerGap(sw, warm.controlled), `${surface} warm start without the app-shell worker`).toBeNull();
      // P17.22: a controlling worker without a precache serves nothing: the build files must come from its cache
      // (P17.24: answered from it, not only held by it while the worker forwards the request)
      expect(warmStartCacheGap(warm.cache), `${surface} warm start not served from the app-shell cache`).toBeNull();
      const cacheHits = warm.cache.reduce((n, p) => n + p.hits, 0);
      const cacheFiles = warm.cache.reduce((n, p) => n + p.files, 0);
      calibration.push(...await calibrate(calPage));
      return {
        samples: { coldLoad: cold, warmStart: warm.samples }, calibration: [...calibration],
        notes: { serviceWorker: sw, controlledWarmStarts: warm.controlled.filter(Boolean).length, warmStarts: warm.controlled.length, appShellCacheHits: `${cacheHits}/${cacheFiles}`, seedMs },
        seedMs, sw,
      };
    } finally {
      await context.close();
    }
  };
  const t0 = Date.now();
  const first = await measure();
  console.log(`startup ${surface}: measured in ${Math.round((Date.now() - t0) / 1000)} s after seeding for ${Math.round((first.seedMs ?? 0) / 1000)} s`);
  if (warmToo) expect(first.seedMs, 'the first load of a fresh profile seeds the store').not.toBeNull();
  await recordStartup({
    surface, runtime: `${surface} ${browser.version()}`, info, first,
    again: async () => {
      calibration.length = 0;
      calibration.push(...await calibrate(calPage));
      return measure();
    },
    setup: {
      build: buildLabel('Vite production build of the shipped index.html and the start-up harness, broadband loopback server'),
      corpus: `coldLoad: the shipped start page (sign-in); warmStart: ${STARTUP_MESSAGES} synthetic EN+TR messages in one persisted (OPFS) profile, threads of three, half Important (e2e/harness/startup.tsx)`,
      cache: `coldLoad: cold (a new browser context per sample: no HTTP cache, service worker or storage); warmStart: ${warmToo
        ? `warm (same context; app-shell worker ${first.sw}, controlling ${String(first.notes['controlledWarmStarts'])}/${SAMPLES.warmStart} samples, app-shell cache hits ${String(first.notes['appShellCacheHits'])} build files; store persisted on OPFS)`
        : 'not measured on this engine (no OPFS)'}`,
      network: `broadband profile on loopback: ${BROADBAND.rttMs} ms round trip per request (+1 per new connection), ${BROADBAND.downKbps} kbit/s shared downlink, gzip; build files immutable for coldLoad, no-store for warmStart (the app-shell cache alone holds them); backend /api answers 503`,
    },
  });
  expect(errors).toEqual([]);
});
