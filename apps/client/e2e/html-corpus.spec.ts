// SPDX-License-Identifier: AGPL-3.0-only
// P11.05 — Reader corpus gate (ADR-0003, .claude/rules/mime-reader.md, docs/quality/testing.md#html-reader-tests) in
// Chromium, Firefox and WebKit (playwright.corpus.config.ts; the Electron shell: html-corpus-electron.spec.ts). The real
// ReaderFrame renders the golden corpus of tests/html-corpus/ (e2e/harness/corpus.tsx). Expected on every engine:
//   * each message renders as counted by hand (mode, blocked remote references, cid: images, links, tags, RTL, text),
//     requests nothing remote, runs nothing, and matches its golden screenshot for that engine (visual regression);
//   * the 31 escape probes through the reader run no script, reach no beacon and navigate nothing; a clicked web link
//     only reaches the host's system-browser path;
//   * the same probes unprotected on a plain page fire on that engine (the control: detection is live).
import { test } from '@playwright/test';
import { CORPUS, checkCase, checkProbesControl, checkProbesFull, startBeacon, type Beacon } from './corpus-support';

let beacon: Beacon;
test.beforeAll(async () => {
  beacon = await startBeacon();
});
test.afterAll(async () => {
  await beacon.close();
});

for (const c of CORPUS) {
  test(`corpus ${c.id}: renders as expected, inert, matches the golden screenshot`, async ({ page, baseURL }) => {
    await checkCase(page, baseURL ?? '', c, beacon);
  });
}

test('escape probes through the reader: nothing runs, loads or navigates', async ({ page, baseURL }) => {
  await checkProbesFull(page, baseURL ?? '', beacon);
});

test('escape probes unprotected (control): the required probes fire on this engine', async ({ page }) => {
  await checkProbesControl(page, beacon);
});
