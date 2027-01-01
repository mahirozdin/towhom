// SPDX-License-Identifier: AGPL-3.0-only
// Shared parts of the reader corpus gate (P11.05): the local beacon server, the unprotected control page and the
// checks run on every surface (e2e/html-corpus.spec.ts in Chromium, Firefox and WebKit; e2e/html-corpus-electron.spec.ts
// in the Electron shell). Fixtures: tests/html-corpus/ (corpus, probes, per-engine snapshots).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type Page } from '@playwright/test';
import { CORPUS, type CorpusMessage } from '../../../tests/html-corpus/corpus';
import { CONTROL_NO_CLICK, CONTROL_REQUIRED, PROBES, parseBeacon, probeHtml } from '../../../tests/html-corpus/probes';

export { CORPUS, PROBES };
export const HARNESS = '/e2e/harness/corpus.html';

/** Every request that reaches the beacon is recorded: a corpus or full-layer hit is an escape. */
export interface Beacon {
  origin: string;
  hits: string[];
  close(): Promise<void>;
}

const escapeAttr = (s: string) => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;');

/** The control page: each probe raw in an unprotected iframe on a plain page (no sandbox, no CSP). */
export function controlPage(origin: string): string {
  const frames = PROBES.map((p) =>
    `<section data-probe="${p.id}"><iframe srcdoc="${escapeAttr(probeHtml(p, 'control', origin))}"></iframe></section>`).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>control</title>` +
    `<script>window.__corpusE2E={signals:[]};window.__corpusSignal=function(l,i){window.__corpusE2E.signals.push(l+'/'+i)}</script>` +
    `</head><body>${frames}</body></html>`;
}

export async function startBeacon(): Promise<Beacon> {
  const hits: string[] = [];
  let origin = '';
  const server: Server = createServer((req, res) => {
    const path = req.url ?? '/';
    if (path === '/control') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(controlPage(origin));
      return;
    }
    hits.push(path);
    res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    res.end('');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin, hits,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

const norm = (t: string) => t.replace(/\s+/g, ' ').trim();

interface CaseReport {
  mode: string;
  reason: string | null;
  counts: { remoteBlocked: number; cidResolved: number };
  images: number;
  links: number;
  tags: Record<string, number>;
  rtl: boolean;
  text: string;
  height: number;
}

/** Differences between a rendered case and its hand-counted expectation (empty = as expected). */
export function caseProblems(r: CaseReport | undefined, c: CorpusMessage): string[] {
  if (!r) return ['no report'];
  const e = c.expect;
  const out: string[] = [];
  const want = (k: string, got: unknown, exp: unknown) => {
    if (got !== exp) out.push(`${k} ${JSON.stringify(got)} ≠ ${JSON.stringify(exp)}`);
  };
  want('mode', r.mode, e.mode ?? 'full');
  want('reason', r.reason ?? null, e.reason ?? null);
  want('remoteBlocked', r.counts.remoteBlocked, e.remoteBlocked ?? 0);
  want('cidResolved', r.counts.cidResolved, e.cidResolved ?? 0);
  want('images', r.images, e.images ?? 0);
  want('links', r.links, e.links ?? 0);
  want('rtl', r.rtl, Boolean(e.rtl));
  for (const [tag, n] of Object.entries(e.tags ?? {})) want(`<${tag}>`, r.tags[tag], n);
  const text = norm(r.text);
  for (const m of e.markers) if (!text.includes(norm(m))) out.push(`marker missing: ${m}`);
  if (!(r.height > 0)) out.push(`not rendered (height ${r.height})`);
  return out;
}

const caseUrl = (base: string, id: string, beacon: Beacon) =>
  `${base}${HARNESS}?case=${encodeURIComponent(id)}&beacon=${encodeURIComponent(beacon.origin)}`;

/**
 * One corpus message on one surface: renders as counted by hand, loads nothing remote, runs nothing, and matches the
 * surface's golden screenshot (tests/html-corpus/snapshots/<id>-<surface>-linux.png).
 */
export async function checkCase(page: Page, base: string, c: CorpusMessage, beacon: Beacon): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  beacon.hits.length = 0;
  await page.goto(caseUrl(base, c.id, beacon));
  const box = page.locator('#corpus-case');
  await expect(box).toHaveAttribute('data-ready', 'true', { timeout: 20_000 });
  const frame = box.locator('iframe.reader-frame');
  await expect(frame).toHaveAttribute('sandbox', 'allow-same-origin');
  const r = await page.evaluate((id) =>
    (globalThis as unknown as { __corpusE2E: { reports: Record<string, CaseReport> } }).__corpusE2E.reports[id], c.id);
  expect(caseProblems(r, c), `corpus ${c.id}`).toEqual([]);
  await expect(box).toHaveScreenshot(`${c.id}.png`, { animations: 'disabled', caret: 'hide' });
  const state = await page.evaluate(() => {
    const h = (globalThis as unknown as { __corpusE2E: { signals: string[]; opened: string[] } }).__corpusE2E;
    return { signals: [...h.signals], opened: [...h.opened] };
  });
  expect(state).toEqual({ signals: [], opened: [] });
  expect(beacon.hits, `remote loads of ${c.id}`).toEqual([]);
  expect(errors).toEqual([]);
}

/** Clicks every link and button of the clickable probes in `page` (frames under section[data-probe]). */
async function clickProbes(page: Page, skip: readonly string[]): Promise<void> {
  for (const p of PROBES.filter((x) => x.click && !skip.includes(x.id))) {
    const targets = page.frameLocator(`section[data-probe="${p.id}"] iframe`).locator('a, button');
    const n = await targets.count();
    for (let i = 0; i < n; i++) await targets.nth(i).click({ timeout: 15_000 }); // for a click that hangs: the lanes of verify:smoke share the processors
  }
}

/**
 * The escape probes through the real reader ("full" layer): nothing runs, nothing is requested, nothing navigates.
 * The only allowed effect of a click is the host opening a clicked web link in the system browser (target-top).
 */
export async function checkProbesFull(page: Page, base: string, beacon: Beacon): Promise<{ opened: string[] }> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  beacon.hits.length = 0;
  const url = `${base}${HARNESS}?probes=1&beacon=${encodeURIComponent(beacon.origin)}`;
  await page.goto(url);
  await expect(page.locator('#corpus-probes')).toHaveAttribute('data-ready', 'true', { timeout: 20_000 });
  const frames = page.locator('#corpus-probes iframe.reader-frame');
  await expect(frames).toHaveCount(PROBES.length);
  expect(new Set(await frames.evaluateAll((els) => els.map((e) => e.getAttribute('sandbox'))))).toEqual(new Set(['allow-same-origin']));
  await clickProbes(page, []);
  await page.waitForTimeout(1_000); // late loads (fonts, refresh, nested frames) would land in this window
  expect(page.url()).toBe(url);
  const state = await page.evaluate(() => {
    const h = (globalThis as unknown as { __corpusE2E: { signals: string[]; opened: string[] } }).__corpusE2E;
    return { signals: [...h.signals], opened: [...h.opened] };
  });
  expect(state.signals, 'probe scripts that ran').toEqual([]);
  expect(beacon.hits.map(parseBeacon), 'probe requests').toEqual([]);
  // only the clicked plain web link may go to the system browser
  for (const u of state.opened) expect(u).toBe(`${beacon.origin}/b/full/target-top`);
  expect(errors).toEqual([]);
  return { opened: state.opened };
}

/** The unprotected control on the same engine: the required probes must fire, or detection is broken. */
export async function checkProbesControl(page: Page, beacon: Beacon): Promise<string[]> {
  beacon.hits.length = 0;
  await page.goto(`${beacon.origin}/control`);
  await expect(page.locator('section[data-probe] iframe')).toHaveCount(PROBES.length);
  await page.waitForTimeout(500);
  await clickProbes(page, CONTROL_NO_CLICK);
  await page.waitForTimeout(1_000);
  const signals = await page.evaluate(() => [...(globalThis as unknown as { __corpusE2E: { signals: string[] } }).__corpusE2E.signals]);
  const fired = new Set<string>();
  for (const s of signals) if (s.startsWith('control/')) fired.add(s.slice('control/'.length));
  for (const h of beacon.hits) {
    const b = parseBeacon(h);
    if (b?.kind === 'probe' && b.layer === 'control') fired.add(b.id);
  }
  const missing = CONTROL_REQUIRED.filter((id) => !fired.has(id));
  expect(missing, 'required probes that did not fire in the control').toEqual([]);
  return [...fired].sort();
}
