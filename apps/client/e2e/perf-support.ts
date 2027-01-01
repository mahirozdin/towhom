// SPDX-License-Identifier: AGPL-3.0-only
// P11.10 — client performance benches (docs/benchmarks/client-perf.md; budgets: docs/benchmarks/performance-budget.md).
// The real MailWorkspace over the real store Worker with 100,000 seeded messages (e2e/harness/perf.tsx), measured in
// the page with performance.now() on Chromium, Firefox, WebKit (perf.spec.ts) and in the Electron shell
// (perf-electron.spec.ts), all four in verify:smoke (playwright.perf.config.ts). Each metric is the p95 of its samples
// (nearest rank) after two warm-up runs:
//   list        click a mailbox view or folder → the frame in which its newest rows are in the DOM          ≤ 50 ms
//   primary     as list, for Primary with 70 % of the mail in eight pinned folders (P26.01)                ≤ 50 ms
//   starred     as list, for the view Starred with 100 starred messages among 100,000 (P22.03): recorded, without a verdict
//   archive, gmailArchive   the store's answer with the first page of the shared Archive, 100 archived among 100,000, with an archive folder and
//               with Gmail's labels; and `boxCounts` of the same stores (P24.01): recorded, without a verdict
//   groupFew, groupMost   the store's answer with the first page of one folder row over three mailboxes, 100 or 90,000 of 100,000 messages in it (P24.03):
//               recorded, without a verdict
//   folderMany, folderFew, folderNone   the store's answer with the first page of one of the user's own folders with half the mail, 50
//               messages or none in it (P25.06)                                                             ≤ 50 ms
//   listWhileScan   the store's answer to a list while a filter is run over all mail (P25.06)                ≤ 100 ms
//               beside them, without a verdict: how long one filter and two together take, and all numbers of the sidebar
//   openCached  click a row whose body is cached → its body frame loaded, next frame                         ≤ 100 ms
//   openHtml    click a row the device has no body for → realistic HTML (golden-corpus newsletter) fetched
//               from an instant source, cached, sanitized, laid out in the sandboxed frame, next frame       ≤ 100 ms
//   searchSimple   one word over the 100k-message index, top 50 → results and coverage in the frame          ≤ 100 ms
//   searchComplex  word + from + unread + date range + mailbox + folder → results in the frame              ≤ 300 ms
//   frame       one scroll step of the list: new rows rendered and laid out (main-thread work of a frame)    ≤ 16.7 ms
//   dragFrame   one frame while a row is dragged over the sidebar, the strip and the list (P26.08): from the move of the pointer to the end of its frame's
//               work, layout included; [TARGET] 16.7 ms, recorded, without a verdict
// The verdict (perf-gate.ts): a median over the baseline of e2e/perf-baseline.json × load factor × 2 + 5 ms fails (load
// factor: an in-page CPU calibration timed between the scenarios, over the baseline run's, at least 1), a missing baseline
// fails; the p95 is recorded against the budget and fails only with PERF_ENFORCE_BUDGET=1 (reference device, P17.14).
// PERF_RECORD_BASELINE=1 writes this run's median and p95 as the surface's baseline (an explicit, reviewed change of
// e2e/perf-baseline.json; never automatic). Each run writes perf-<surface>.json (setup + numbers) to its output dir.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, platform, release, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page, type TestInfo } from '@playwright/test';
import { benchTurn } from './bench-turn';
import { type Baselines, METRICS, type Metric, judge, loadFactor, needsSecondRun, secondOpinion, stats } from './perf-gate';

export const HARNESS = '/e2e/harness/perf.html';
/** The corpus of the gate; PERF_ROWS (development only) measures a smaller one and never touches the baseline. */
export const GATE_ROWS = 100_000;
export const ROWS = Number(process.env['PERF_ROWS'] ?? GATE_ROWS);

const here = dirname(fileURLToPath(import.meta.url));
export const BASELINE_FILE = join(here, 'perf-baseline.json');

type FolderMetric = 'folderMany' | 'folderFew' | 'folderNone' | 'listWhileScan';
/** What `pageBench` measures. */
type Samples = Record<Exclude<Metric, FolderMetric>, number[]>;

export function readBaselines(): Baselines {
  return existsSync(BASELINE_FILE) ? (JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as Baselines) : {};
}

/** The recorded setup (performance-budget.md "Benchmark recording rules"). */
export function environment(runtime: string): Record<string, string | number> {
  const git = (args: string[]) => {
    try {
      return execFileSync('git', args, { cwd: here, encoding: 'utf8' }).trim();
    } catch {
      return 'unknown';
    }
  };
  const power = (() => {
    try {
      const dir = '/sys/class/power_supply';
      const out = execFileSync('sh', ['-c', `cat ${dir}/*/online ${dir}/*/status 2>/dev/null || true`], { encoding: 'utf8' }).trim();
      return out === '' ? 'no battery reported (mains)' : out.replace(/\s+/g, ' ');
    } catch {
      return 'unknown';
    }
  })();
  return {
    cpu: `${cpus()[0]?.model ?? 'unknown'} × ${cpus().length}`,
    memoryGiB: Math.round(totalmem() / 2 ** 30),
    os: `${platform()} ${release()}`,
    runtime,
    build: `${git(['rev-parse', '--short', 'HEAD'])}${git(['status', '--porcelain', '--', '.']) === '' ? '' : ' + local changes'} (Vite production build of the harness: vite preview in the browsers, app:// in Electron)`,
    power,
    corpus: `${ROWS} synthetic EN+TR messages, one mailbox, sealed envelopes indexed, half Important, 200 cached bodies (even messages among the newest 400) (e2e/harness/perf.tsx)`,
    cache: 'warm: in-memory store seeded before measuring; 2 warm-up runs per metric',
    network: 'none: no backend; bodies from an instant in-page source, server search unavailable',
    background: `shared host, load average ${loadavg().map((l) => l.toFixed(1)).join(' / ')}`,
  };
}

/** Waits for the seeded harness (100k rows take minutes to seed through the Worker protocol). */
export async function openHarness(page: Page, url: string): Promise<{ errors: string[]; seedMs: number }> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url);
  await expect(page.locator('#app-root')).toHaveAttribute('data-seeded', 'true', { timeout: 900_000 });
  await expect(page.locator('.inbox-row').first()).toBeVisible();
  await expect(page.locator('[data-section="accounts"] [data-account]').first()).toBeVisible({ timeout: 60_000 });
  const seedMs = await page.evaluate(() => (globalThis as unknown as { __towhomE2E: { timings: { seedMs: number } } }).__towhomE2E.timings.seedMs);
  return { errors, seedMs };
}

export interface BenchConfig { listRuns: number; openRuns: number; searchRuns: number; complexRuns: number; frameSteps: number }
export const BENCH: BenchConfig = { listRuns: 20, openRuns: 24, searchRuns: 20, complexRuns: 12, frameSteps: 150 };

/**
 * Runs every scenario inside the page (no protocol round trip in a measurement) and returns the raw samples.
 * Self-contained: Playwright serializes it into the page.
 */
export function pageBench(cfg: BenchConfig & { primaryNewest: string }): Promise<Samples & { starred: number[]; searchHits: number[]; calibration: number[] }> {
  const WARMUP = 2;
  const $ = <T extends Element = HTMLElement>(sel: string) => {
    const el = document.querySelector<T>(sel);
    if (!el) throw new Error(`perf: ${sel} not found`);
    return el;
  };
  const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
  /** ms from `act()` to the frame in which `done()` first holds (checked on every DOM change). */
  const timeUntil = (act: () => void, done: () => boolean, label: string) => new Promise<number>((resolve, reject) => {
    let finished = false;
    const timer = setTimeout(() => {
      mo.disconnect();
      reject(new Error(`perf: ${label} did not finish within 10 s`));
    }, 10_000);
    const check = () => {
      if (finished || !done()) return;
      finished = true;
      mo.disconnect();
      clearTimeout(timer);
      requestAnimationFrame(() => resolve(performance.now() - t0));
    };
    const mo = new MutationObserver(check);
    mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    const t0 = performance.now();
    act();
    queueMicrotask(check);
  });
  const settle = async () => {
    for (let i = 0; i < 3; i++) await nextFrame();
  };
  const setValue = (el: HTMLInputElement | HTMLSelectElement, v: string) => {
    const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el) as object, 'value');
    desc?.set?.call(el, v);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  };
  const setChecked = (el: HTMLInputElement, v: boolean) => {
    if (el.checked !== v) el.click();
  };
  /** The height of a row, which the app decides (P22.03): read once, when the list stands. */
  let ROW = 0;
  const firstRow = () => document.querySelector('.inbox-row')?.getAttribute('data-message-id') ?? null;
  const listReady = () => document.querySelector('.inbox')?.getAttribute('data-inbox') === 'ready';
  const scroller = () => $<HTMLDivElement>('.inbox');
  const keep = <T,>(arr: T[], i: number, v: T) => {
    if (i >= WARMUP) arr.push(v);
  };
  /** CPU calibration: a fixed main-thread workload (build, sort, serialize 40k records); its time follows host load. */
  const calibrate = (into: number[]) => {
    for (let n = 0; n < 3; n++) {
      const t0 = performance.now();
      const rows: { k: number; s: string }[] = [];
      for (let i = 0; i < 40_000; i++) rows.push({ k: (i * 2654435761) % 100_003, s: `row-${i}` });
      rows.sort((a, b) => a.k - b.k);
      if ((JSON.parse(JSON.stringify(rows)) as unknown[]).length !== rows.length) throw new Error('perf: calibration');
      into.push(performance.now() - t0);
    }
  };

  return (async () => {
    const out = { list: [] as number[], openCached: [] as number[], openHtml: [] as number[], searchSimple: [] as number[],
      searchComplex: [] as number[], frame: [] as number[], primary: [] as number[], starred: [] as number[], searchHits: [] as number[], calibration: [] as number[] };
    calibrate(out.calibration);

    // list: Archive (newest p9) ↔ All Inbox / Important (newest p0), so every switch changes rows. Inbox and Archive of one
    // mailbox have no row since P24.07
    const targets: [string, string][] = [['[data-view="archive"]', 'p9'], ['[data-view="all"]', 'p0'], ['[data-view="archive"]', 'p9'],
      ['[data-view="important"]', 'p0'], ['[data-view="archive"]', 'p9'], ['[data-view="all"]', 'p0']];
    for (let i = 0; i < cfg.listRuns + WARMUP; i++) {
      const [sel, newest] = targets[i % targets.length] as [string, string];
      const btn = $<HTMLButtonElement>(sel);
      const ms = await timeUntil(() => btn.click(), () => btn.getAttribute('aria-current') !== null && btn.getAttribute('aria-current') !== 'false'
        && firstRow() === newest && listReady(), `list ${sel}`);
      keep(out.list, i, ms);
      await settle();
    }

    for (let i = 0; i < cfg.listRuns + WARMUP; i++) {
      $<HTMLButtonElement>('[data-view="all"]').click();
      for (let n = 0; n < 600 && !(firstRow() === 'p0' && listReady()); n++) await nextFrame();
      await settle();
      keep(out.starred, i, await timeUntil(() => $<HTMLButtonElement>('[data-view="starred"]').click(), () => firstRow() === 'p500' && listReady(), 'list starred'));
      await settle();
    }

    // Primary can begin with the newest row of All Inbox: Archive stands between the two, so that each switch is seen
    const throughArchive = async () => {
      $<HTMLButtonElement>('[data-view="archive"]').click();
      for (let n = 0; n < 600 && !(firstRow() === 'p9' && listReady()); n++) await nextFrame();
      await settle();
    };
    for (let i = 0; i < cfg.listRuns + WARMUP; i++) {
      await throughArchive();
      const btn = $<HTMLButtonElement>('[data-view="primary"]');
      keep(out.primary, i, await timeUntil(() => btn.click(), () => btn.getAttribute('aria-current') === 'page' && firstRow() === cfg.primaryNewest && listReady(), 'list primary'));
      await settle();
    }
    await throughArchive();

    calibrate(out.calibration);
    // open: All Inbox; even messages < 400 have a cached body, odd ones are fetched as HTML (archived ones are not listed). The row is scrolled to the top
    // (not timed), then clicked; done = the subject shows #k and a body frame with this message's content has loaded.
    $<HTMLButtonElement>('[data-view="all"]').click();
    const until = async (cond: () => boolean, label: string) => {
      for (let n = 0; n < 600 && !cond(); n++) await nextFrame();
      if (!cond()) {
        const el = document.querySelector('.inbox');
        throw new Error(`perf: ${label} not reached (list ${el?.scrollTop}/${el?.scrollHeight}/${el?.clientHeight}, rows ${
          [...document.querySelectorAll('.inbox-row')].map((r) => r.getAttribute('data-message-id')).join(',')})`);
      }
    };
    await until(() => firstRow() === 'p0' && listReady(), 'All Inbox');
    ROW = $('.inbox li').getBoundingClientRect().height;
    const openOne = async (k: number, marker: string, label: string) => {
      const el = scroller();
      // All Inbox leaves out the archived messages (every i % 10 === 9): row index of p<k>
      const index = k - Math.floor((k + 1) / 10);
      await until(() => {
        el.scrollTop = index * ROW;
        return document.querySelector(`.inbox-row[data-message-id="p${k}"]`) !== null && listReady();
      }, `row p${k}`);
      await settle();
      const row = $<HTMLButtonElement>(`.inbox-row[data-message-id="p${k}"]`);
      let loaded = false;
      const onLoad = (e: Event) => {
        const f = e.target as HTMLIFrameElement | null;
        if (f?.tagName === 'IFRAME' && f.classList.contains('reader-frame') && (f.getAttribute('srcdoc') ?? '').includes(marker)) loaded = true;
      };
      document.addEventListener('load', onLoad, true);
      try {
        return await timeUntil(() => row.click(), () => loaded && (document.querySelector('#reader-subject')?.textContent ?? '').endsWith(`#${k}`), label);
      } finally {
        document.removeEventListener('load', onLoad, true);
      }
    };
    for (let i = 0; i < cfg.openRuns + WARMUP; i++) {
      const k = 2 + i * 4; // even → cached
      keep(out.openCached, i, await openOne(k, `message ${k}`, `open cached p${k}`));
      await settle();
      const u = [1, 3, 5, 7][i % 4] as number + 10 * Math.floor(i / 4); // odd, never archived → not cached: HTML
      keep(out.openHtml, i, await openOne(u, 'Five reads for your weekend', `open html p${u}`));
      await settle();
    }

    calibrate(out.calibration);
    // search: clear (not timed), type (not timed), submit (timed) → results and the coverage line in the frame
    const words = ['invoice', 'fatura', 'ışık', 'TOPLANTI', 'cicek', 'meeting', 'sözleşme', 'budget', 'kargo', 'weekly', 'ödeme', 'design'];
    const clearSearch = async () => {
      document.querySelector<HTMLButtonElement>('[data-action="search-open"]')?.click(); // open already: it stays
      document.querySelector<HTMLButtonElement>('[data-action="search-clear"]')?.click();
      await until(() => document.querySelector('.workspace')?.getAttribute('data-search') === 'off' && document.querySelector('.search-scope') !== null, 'search cleared');
      await settle();
    };
    const resultsShown = () => document.querySelector('.workspace')?.getAttribute('data-search') === 'active'
      && (document.querySelector('.mail-search-coverage [data-part="local"]')?.textContent ?? '') !== ''
      && document.querySelector('.mail-search-coverage')?.getAttribute('data-server') !== 'searching'
      && firstRow() !== null;
    const runSearch = async (label: string) => {
      const ms = await timeUntil(() => $<HTMLButtonElement>('[data-action="search"]').click(), resultsShown, label);
      out.searchHits.push(document.querySelectorAll('.inbox-row').length);
      return ms;
    };
    for (let i = 0; i < cfg.searchRuns + WARMUP; i++) {
      await clearSearch();
      setValue($<HTMLInputElement>('#mail-search-text'), words[i % words.length] ?? 'invoice');
      await settle();
      keep(out.searchSimple, i, await runSearch(`search ${words[i % words.length]}`));
    }
    const people = ['ornek.com.tr', 'bob@example.com', 'Ayşe', 'alice'];
    for (let i = 0; i < cfg.complexRuns + WARMUP; i++) {
      await clearSearch();
      // opening the filters is not timed
      if (document.querySelector('#mail-search-filters') === null) $<HTMLButtonElement>('[data-action="search-filters"]').click();
      await until(() => document.querySelector('#mail-search-filters') !== null, 'filters');
      const f = $<HTMLFieldSetElement>('#mail-search-filters');
      setValue($<HTMLInputElement>('#mail-search-text'), words[(i + 3) % words.length] ?? 'invoice');
      setValue(f.querySelector<HTMLInputElement>('input[name="from"]') as HTMLInputElement, people[i % people.length] ?? 'Ayşe');
      setValue(f.querySelector<HTMLInputElement>('input[name="after"]') as HTMLInputElement, `2025-0${1 + (i % 6)}-01`);
      setValue(f.querySelector<HTMLInputElement>('input[name="before"]') as HTMLInputElement, '2026-12-02');
      setChecked(f.querySelector<HTMLInputElement>('input[name="unread"]') as HTMLInputElement, true);
      setValue(f.querySelector<HTMLSelectElement>('select[name="accountId"]') as HTMLSelectElement, 'acc-perf');
      await settle();
      setValue(f.querySelector<HTMLSelectElement>('select[name="folderId"]') as HTMLSelectElement, i % 2 === 0 ? 'in' : 'ar');
      await settle();
      keep(out.searchComplex, i, await runSearch(`complex search ${i}`));
    }
    await clearSearch();
    $<HTMLButtonElement>('[data-action="search-close"]').click();

    calibrate(out.calibration);
    // frame: one scroll step = set scrollTop and dispatch the scroll event the list handles; done = the new window is
    // rendered (first row = start - overscan) and laid out (forced layout read). New pages load between steps (not timed).
    $<HTMLButtonElement>('[data-view="all"]').click();
    await until(() => firstRow() === 'p0' && listReady(), 'All Inbox');
    const el = scroller();
    el.scrollTop = 0;
    await settle();
    for (let i = 0; i < cfg.frameSteps + WARMUP; i++) {
      const target = (i + 1) * 2 * ROW;
      await until(() => el.scrollHeight >= target + el.clientHeight && listReady(), `scroll room ${target}`);
      await settle();
      const expectFirst = Math.max(0, Math.floor(target / ROW) - 5) + 1;
      const t0 = performance.now();
      el.scrollTop = target;
      el.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve, reject) => {
        const ok = () => document.querySelector('.inbox li')?.getAttribute('aria-posinset') === String(expectFirst);
        if (ok()) return resolve();
        const timer = setTimeout(() => reject(new Error(`perf: scroll step ${i} not rendered`)), 10_000);
        const mo = new MutationObserver(() => {
          if (!ok()) return;
          mo.disconnect();
          clearTimeout(timer);
          resolve();
        });
        mo.observe(el, { subtree: true, childList: true, attributes: true });
      });
      void el.getBoundingClientRect();
      void document.body.offsetHeight;
      keep(out.frame, i, performance.now() - t0);
    }
    calibrate(out.calibration);
    return out;
  })();
}

type SharedBoxes = Record<'archive' | 'gmailArchive', { list: ReturnType<typeof stats>; boxCounts: ReturnType<typeof stats> }>;

/** The shared Archive (P24.01), in two stores of their own beside the measured page (`sharedBox`, harness/perf.tsx). */
export async function measureSharedBoxes(page: Page, runs: number): Promise<SharedBoxes> {
  const one = async (kind: keyof SharedBoxes) => {
    const raw = await page.evaluate(([k, n]) => (globalThis as unknown as {
      __towhomE2E: { sharedBox(kind: string, runs: number): Promise<{ list: number[]; counts: number[]; first: string | null }> };
    }).__towhomE2E.sharedBox(k, n), [kind, runs] as const);
    expect(raw.first, `${kind}: the newest archived message`).toBe('p500');
    return { list: stats(raw.list), boxCounts: stats(raw.counts) };
  };
  return { archive: await one('archive'), gmailArchive: await one('gmailArchive') };
}

/** One folder row over three mailboxes (P24.03), in two stores of their own (`groupList`, harness/perf.tsx). */
export async function measureGroups(page: Page, runs: number): Promise<Record<'few' | 'most', ReturnType<typeof stats>>> {
  const one = async (kind: 'few' | 'most') => {
    const raw = await page.evaluate(([k, n]) => (globalThis as unknown as {
      __towhomE2E: { groupList(kind: string, runs: number): Promise<{ list: number[]; first: string | null; rows: number }> };
    }).__towhomE2E.groupList(k, n), [kind, runs] as const);
    expect(raw.first, `${kind}: the newest message of the row`).toBe(kind === 'few' ? 'p500' : 'p0');
    if (ROWS === GATE_ROWS) expect(raw.rows, `${kind}: a full page`).toBe(50);
    return stats(raw.list);
  };
  return { few: await one('few'), most: await one('most') };
}

interface OwnFolders extends Record<FolderMetric, number[]> {
  counts: number[]; ownCounts: number[]; scanAloneMs: number; scanTwoMs: number; rows: Record<string, number>; progress: { complete: boolean; done: number }[];
}

/** The user's own folders (P25.06), in the store of the gate after everything else in it was measured (`userFolders`, harness/perf.tsx). */
export async function measureOwnFolders(page: Page, runs: number): Promise<OwnFolders> {
  const raw = await page.evaluate((n) => (globalThis as unknown as { __towhomE2E: { userFolders(runs: number): Promise<OwnFolders> } }).__towhomE2E.userFolders(n), runs);
  expect(raw.rows, 'rows of the first pages').toEqual({ folderMany: 50, folderFew: 50, folderNone: 0 });
  expect(raw.progress.every((p) => p.complete && p.done === ROWS), 'every filter saw all mail').toBe(true);
  return raw;
}

/** The frames of a drag over all the mail (P26.08): after the other measurements of the page, because the mail actions go on for it. */
export async function measureDrag(page: Page, steps: number): Promise<ReturnType<typeof stats>> {
  await page.evaluate(() => (globalThis as unknown as { __towhomE2E: { forDragging(): Promise<void> } }).__towhomE2E.forDragging());
  await page.locator('.tree-item[data-view="all"]').click();
  await expect(page.locator('.folder-strip')).toBeVisible();
  await expect(page.locator('.inbox-row').nth(2)).toBeVisible();
  const samples = await page.evaluate(async (n) => {
    const middle = (el: Element | null) => {
      if (!el) throw new Error('nothing to drag over');
      const r = el.getBoundingClientRect();
      return { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    };
    const send = (type: string, on: Element, at: { clientX: number; clientY: number }, buttons = 1) =>
      on.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons, ...at }));
    const row = document.querySelectorAll('.inbox-row')[2] as HTMLElement;
    const list = document.querySelector('.mail-list') as HTMLElement;
    const from = middle(row);
    send('pointerdown', row, from);
    send('pointermove', list, { ...from, clientX: from.clientX + 20 });
    await new Promise((r) => { setTimeout(r, 300); });
    if (!document.querySelector('.drag-card')) throw new Error('nothing is dragged');
    const targets = [...document.querySelectorAll('.folder-strip li:not([hidden]), .mailbox-tree .tree-item, .inbox-row')].map(middle).filter((p) => p.clientY < innerHeight);
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const at = targets[(i * 7) % targets.length] ?? from;
      await new Promise(requestAnimationFrame);
      let start = 0;
      requestAnimationFrame(() => { start = performance.now(); }); // before the one the app asks for now
      const t0 = performance.now();
      send('pointermove', list, at);
      const sent = performance.now() - t0;
      out.push(await new Promise<number>((resolve) => {
        requestAnimationFrame(() => { // after it, and after what it drew
          void document.body.offsetHeight;
          resolve(sent + performance.now() - start);
        });
      }));
    }
    send('pointercancel', list, from, 0);
    return out;
  }, steps);
  return stats(samples);
}

/** Measures, records (attachment + JSON in the output dir + console line) and gates one surface. */
export async function runBench(page: Page, surface: string, runtime: string, url: string, info: TestInfo): Promise<void> {
  const { errors, seedMs } = await openHarness(page, url);
  const limit = info.timeout;
  await benchTurn(undefined, (ms) => info.setTimeout(limit + ms)); // P17.26: seeded beside the other surfaces, measured alone
  const gate = ROWS === GATE_ROWS;
  const recordBaseline = gate && process.env['PERF_RECORD_BASELINE'] === '1';
  const baselines = readBaselines();
  const opts = { enforceBudget: process.env['PERF_ENFORCE_BUDGET'] === '1', requireBaseline: gate && !recordBaseline };
  const base = gate && !recordBaseline ? baselines[surface] : undefined;
  const measure = async () => {
    const { newest, pinned } = await page.evaluate(() => (globalThis as unknown as { __towhomE2E: { primaryFacts(): Promise<{ newest: string | null; pinned: number }> } }).__towhomE2E.primaryFacts());
    expect(newest, 'the newest message of Primary').not.toBeNull();
    if (ROWS === GATE_ROWS) expect(Math.round((pinned / ROWS) * 100), 'percent of the mail in pinned folders').toBe(70);
    const bench = await page.evaluate(pageBench, { ...BENCH, primaryNewest: newest ?? '' });
    const dragFrame = await measureDrag(page, BENCH.frameSteps);
    const own = await measureOwnFolders(page, BENCH.listRuns);
    const raw = { ...bench, ...own };
    const metrics = Object.fromEntries(METRICS.map((m) => [m, stats(raw[m])])) as Record<Metric, ReturnType<typeof stats>>;
    const calibration = stats(raw.calibration);
    const factor = loadFactor(calibration.median, base?.calibrationMs);
    const verdicts = METRICS.map((m) => judge(m, metrics[m], base?.metrics[m], { ...opts, loadFactor: factor }));
    return { raw, metrics, calibration, factor, verdicts, dragFrame };
  };
  const first = await measure();
  const { raw, metrics, calibration, factor } = first;
  // Second opinion (perf-gate.ts): a metric over its regression limit is measured once more on a fresh, reseeded page
  // and fails only if it is over the limit there too (a baseline run has no limit, so it never needs one).
  let second: Awaited<ReturnType<typeof measure>> | null = null;
  if (needsSecondRun(first.verdicts)) {
    console.log(`perf ${surface}: over the regression limit in the first run (${first.verdicts.filter((v) => !v.ok).map((v) => `${v.metric} ${v.reason}`).join('; ')}); measuring once more on a fresh page`);
    await openHarness(page, url); // the first call's page-error listener still collects into `errors`
    second = await measure();
  }
  const boxes = await measureSharedBoxes(page, BENCH.listRuns);
  const groups = await measureGroups(page, BENCH.listRuns);
  const verdicts = secondOpinion(first.verdicts, second?.verdicts ?? null);
  const record = {
    surface, date: new Date().toISOString(), rows: ROWS, seedMs: Math.round(seedMs), env: environment(runtime),
    searchRowsShown: { min: Math.min(...raw.searchHits), max: Math.max(...raw.searchHits) },
    dragFrame: first.dragFrame, starred: stats(raw.starred), archive: boxes.archive.list, gmailArchive: boxes.gmailArchive.list,
    boxCounts: { archive: boxes.archive.boxCounts, gmailArchive: boxes.gmailArchive.boxCounts }, groupFew: groups.few, groupMost: groups.most,
    ownFolders: { scanAloneMs: Math.round(raw.scanAloneMs), scanTwoMs: Math.round(raw.scanTwoMs), counts: stats(raw.counts), ownCounts: stats(raw.ownCounts) }, calibration, baselineCalibrationMs: base?.calibrationMs ?? null, loadFactor: factor, metrics, verdicts,
    secondRun: second ? { calibration: second.calibration, loadFactor: second.factor, metrics: second.metrics, verdicts: second.verdicts } : null,
  };
  const json = JSON.stringify(record, null, 2);
  writeFileSync(info.outputPath(`perf-${surface}.json`), json);
  await info.attach(`perf-${surface}.json`, { body: json, contentType: 'application/json' });
  const rerun = second ? `; second run for the metrics over the limit: calibration ${second.calibration.median} ms, load factor ${second.factor}` : '';
  console.log(`perf ${surface} (${ROWS} rows, ${record.env.background}, calibration ${calibration.median} ms, load factor ${factor}${rerun}): dragFrame ${record.dragFrame.median} / ${record.dragFrame.p95} ms, starred ${record.starred.median} / ${record.starred.p95} ms, archive ${record.archive.median} / ${record.archive.p95} ms, gmailArchive ${record.gmailArchive.median} / ${record.gmailArchive.p95} ms, boxCounts ${record.boxCounts.archive.median} and ${record.boxCounts.gmailArchive.median} ms, groupFew ${record.groupFew.median} / ${record.groupFew.p95} ms, groupMost ${record.groupMost.median} / ${record.groupMost.p95} ms, one filter over all mail ${record.ownFolders.scanAloneMs} ms, two together ${record.ownFolders.scanTwoMs} ms, all numbers ${record.ownFolders.counts.median} / ${record.ownFolders.counts.p95} ms (folders ${record.ownFolders.ownCounts.median}); ${verdicts.map((v) =>
    `${v.metric} median ${v.median} / p95 ${v.p95} ms (budget ${v.budget}${v.overBudget ? ' OVER' : ''}, limit ${v.regressionLimit ?? '-'})`).join(' · ')}`);
  if (recordBaseline) {
    const next = readBaselines();
    next[surface] = {
      calibrationMs: calibration.median,
      metrics: Object.fromEntries(METRICS.map((m) => [m, { median: metrics[m].median, p95: metrics[m].p95 }])),
    };
    writeFileSync(BASELINE_FILE, `${JSON.stringify(next, null, 2)}\n`);
  }
  expect(errors).toEqual([]);
  expect(raw.searchHits.every((n) => n > 0), 'every search found something').toBe(true);
  for (const m of METRICS) expect(metrics[m].n, `${m} samples`).toBeGreaterThanOrEqual(10);
  expect(verdicts.filter((v) => !v.ok).map((v) => `${surface} ${v.metric}: ${v.reason}`)).toEqual([]);
}
