// SPDX-License-Identifier: AGPL-3.0-only
// P11.10 — client performance benches in the browsers (Chromium, Firefox, WebKit: projects of playwright.perf.config.ts);
// scenarios, budgets and the regression gate: perf-support.ts; the Electron shell: perf-electron.spec.ts.
// P11.11 review: the browsers measure a Vite production build of the bench harness, served by `vite preview` on a free
// loopback port, as the Electron shell does — not the dev server, whose React development build added ~50 ms to every
// open (docs/benchmarks/client-perf.md). SMOKE_WEB_URL is not used here.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import type { PreviewServer } from 'vite';
import { buildHarness, CLIENT } from './electron-support';
import { HARNESS, ROWS, runBench } from './perf-support';
import { test } from './network-change';

/** The build's backend: a loopback origin nothing listens on (the harness never reaches a backend). */
const BACKEND = 'http://127.0.0.1:9';

let work = '';
let server: PreviewServer | null = null;

test.afterAll(async () => {
  await server?.close().catch(() => undefined);
  if (work) rmSync(work, { recursive: true, force: true });
});

test('list, open, search and scroll frame within budget and baseline (100k messages)', async ({ page, browser }, info) => {
  test.setTimeout(2_400_000);
  const surface = info.project.name;
  work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-perf-'));
  const dist = join(work, 'dist');
  await buildHarness(dist, 'e2e/harness/perf.html', BACKEND);
  const { preview } = await import('vite');
  server = await preview({
    configFile: join(CLIENT, 'vite.config.ts'),
    root: CLIENT,
    logLevel: 'warn',
    build: { outDir: dist },
    preview: { host: '127.0.0.1', port: 0, strictPort: true, open: false },
  });
  const origin = server.resolvedUrls?.local[0]?.replace(/\/$/, '');
  expect(origin, 'preview server URL').toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  await runBench(page, surface, `${surface} ${browser.version()}`, `${origin}${HARNESS}?rows=${ROWS}`, info);
});
