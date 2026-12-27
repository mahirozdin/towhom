// SPDX-License-Identifier: AGPL-3.0-only
// P17.12 — start-up and memory benches in the Electron shell (the browsers: startup.spec.ts; setup and gate:
// startup-support.ts). The real shell (apps/shell-electron/src/shell.cjs: renderer sandbox, app://towhom protocol, the
// safeStorage key vault) runs a production build of the start-up harness from a profile directory that outlives each
// launch. The first launch seeds the persisted store; then every launch is a warm start of the shell on that profile:
//   warmStart     process launch (before the executable starts) → the cached inbox's newest rows painted (wall clock)
//   memoryIdle    sum of the working sets of every process of app.getAppMetrics() (main, GPU, renderer, utility), the
//                 inbox shown and nothing happening for 3 s; the median of three readings 500 ms apart
//   memoryActive  the same after opening a thread (the golden-corpus newsletter in the sandboxed reader frame), Reply
//                 (the composer with that message as quoted history, expanded) and typing in the composer
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { benchTurn } from './bench-turn';
import { percentile } from './perf-gate';
import { buildHarness, launchShell, shellEnv, virtualDisplay } from './electron-support';
import {
  SAMPLES, STARTUP_HARNESS, STARTUP_MESSAGES, type StartupRun, WARMUP, buildLabel, calibrate, inboxMarks, recordStartup,
} from './startup-support';

const APP = 'app://towhom';
/** The test build's backend: a loopback origin nothing listens on (the harness never reaches a backend). */
const BACKEND = 'http://127.0.0.1:9';
const PAGE = `${STARTUP_HARNESS}?messages=${STARTUP_MESSAGES}`;

let work = '';
let x: Awaited<ReturnType<typeof virtualDisplay>> = null;
let app: ElectronApplication | null = null;

test.afterAll(async () => {
  await app?.close().catch(() => undefined);
  x?.stop();
  if (work) rmSync(work, { recursive: true, force: true });
});

/** The process tree's memory in MB: the working set of every process the app reports. */
async function treeMb(a: ElectronApplication): Promise<{ total: number; byType: Record<string, number> }> {
  // Typed by hand: in the backend image's client-only install `electron` (a shell-electron dependency) has no typings.
  type Metric = { type: string; memory: { workingSetSize: number } };
  const metrics: { type: string; kb: number }[] = await a.evaluate(({ app: e }) =>
    (e.getAppMetrics() as Metric[]).map((m: Metric) => ({ type: m.type, kb: m.memory.workingSetSize })));
  const byType: Record<string, number> = {};
  for (const m of metrics) byType[m.type] = Math.round(((byType[m.type] ?? 0) + m.kb / 1024) * 10) / 10;
  return { total: Math.round((metrics.reduce((s, m) => s + m.kb, 0) / 1024) * 10) / 10, byType };
}

async function settledMb(a: ElectronApplication, win: Page): Promise<{ mb: number; byType: Record<string, number> }> {
  const readings: { total: number; byType: Record<string, number> }[] = [];
  for (let i = 0; i < 3; i++) {
    if (i > 0) await win.waitForTimeout(500);
    readings.push(await treeMb(a));
  }
  const mb = percentile(readings.map((r) => r.total), 50);
  return { mb, byType: readings.find((r) => r.total === mb)?.byType ?? {} };
}

test('electron: warm start to the cached inbox and process-tree memory, idle and with a thread + composer', async () => {
  const info = test.info();
  test.setTimeout(2_400_000);
  work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-startup-'));
  x = await virtualDisplay();
  const dist = join(work, 'dist');
  await buildHarness(dist, STARTUP_HARNESS.slice(1), BACKEND);
  const env = shellEnv({ dist, userData: join(work, 'profile'), page: PAGE, work, display: x?.display ?? null });
  const errors: string[] = [];
  let electron: string;

  const launch = async (): Promise<{ win: Page; t0: number }> => {
    const t0 = Date.now();
    app = await launchShell(env);
    const win = await app.firstWindow();
    win.on('pageerror', (e) => errors.push(e.message));
    await win.waitForURL(new RegExp(`^${APP}${STARTUP_HARNESS.replace(/\./g, '\\.')}`));
    return { win, t0 };
  };
  const close = async () => {
    await app?.close();
    app = null;
  };

  // first launch of the profile: seed the persisted store
  {
    const { win } = await launch();
    const m = await inboxMarks(win, 900_000);
    expect(m.seedMs, 'the first launch seeds the store').not.toBeNull();
    electron = String(await (app as unknown as ElectronApplication).evaluate(() => process.versions.electron));
    await close();
  }
  const limit = info.timeout;
  await benchTurn(undefined, (ms) => info.setTimeout(limit + ms)); // P17.26: seeded beside the other surfaces, measured alone

  const measure = async (): Promise<StartupRun> => {
    const warm: number[] = [];
    const idle: number[] = [];
    const active: number[] = [];
    const calibration: number[] = [];
    const breakdown: Record<string, unknown>[] = [];
    for (let i = 0; i < SAMPLES.electronLaunches + WARMUP; i++) {
      const { win, t0 } = await launch();
      const a = app as unknown as ElectronApplication;
      const m = await inboxMarks(win);
      expect(m.seedMs, 'a warm start never seeds').toBeNull();
      // idle: the cached inbox, nothing happening
      await win.waitForTimeout(3000);
      const quiet = await settledMb(a, win);
      // active: a thread open (realistic HTML) and the reply composer with its quoted history, typing
      const row = win.locator('.inbox-row').nth(1);
      const id = (await row.getAttribute('data-message-id')) ?? '';
      await row.click();
      await expect(win.locator('#reader-subject')).toContainText(`#${id.slice(1)}`);
      await expect.poll(() => win.locator('iframe.reader-frame').getAttribute('srcdoc'), { timeout: 30_000 }).toContain('Five reads for your weekend');
      await win.locator('[data-action="reply"]').click();
      const quote = win.locator('form.composer details[data-part="quote"]');
      await expect(quote).toBeVisible({ timeout: 30_000 });
      await quote.locator('summary').click();
      const body = win.locator('#composer-body, form.composer [contenteditable="true"]').first();
      await body.click();
      await win.keyboard.type('Merhaba, teşekkürler — I will read it this weekend. ');
      await win.waitForTimeout(2000);
      const busy = await settledMb(a, win);
      calibration.push(...await calibrate(win));
      if (i >= WARMUP) {
        warm.push(m.inboxAt - t0);
        idle.push(quiet.mb);
        active.push(busy.mb);
        breakdown.push({ idle: quiet.byType, active: busy.byType });
      }
      await close();
    }
    return { samples: { warmStart: warm, memoryIdle: idle, memoryActive: active }, calibration, notes: { memoryByProcessType: breakdown } };
  };

  const first = await measure();
  await recordStartup({
    surface: 'electron', runtime: `electron ${electron}`, info, first, again: measure,
    setup: {
      build: buildLabel('Vite production build of the start-up harness in the shell test entry, app://'),
      corpus: `${STARTUP_MESSAGES} synthetic EN+TR messages in one persisted (OPFS) profile, threads of three, half Important; active: the golden-corpus newsletter open and quoted in a reply (e2e/harness/startup.tsx)`,
      cache: 'warm: a relaunch on a profile that already holds the store (OPFS) and its key in the safeStorage vault; OS file cache warm after the first launch and two warm-up launches',
      network: 'none: app:// serves the build from disk, no backend',
    },
  });
  expect(errors).toEqual([]);
});
