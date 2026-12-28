// SPDX-License-Identifier: AGPL-3.0-only
// P23.01c, failure case: a step fails while real mail is on the screen → the terminal shows the step number only. The real
// Playwright runs the live config with a failing step, as live.sh walk does; no browser is needed, the error quotes "mail".
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const CLIENT = resolve(import.meta.dirname, '..');
const url = (path: string) => pathToFileURL(join(CLIENT, path)).href;
const MAIL = 'Zeynep Gizli: Faturanız ₺1.250';
const TIMEOUT = 60_000;
let work = '';
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'towhom-live-reporter-'));
  mkdirSync(join(work, 'state'));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** The live config over `spec`; what the terminal shows, and what .state keeps. */
function walk(spec: string) {
  writeFileSync(join(work, 'live.spec.mjs'), `import { expect, test } from '${url('node_modules/@playwright/test/index.mjs')}';\n${spec}`);
  writeFileSync(join(work, 'config.mjs'), `import live from '${url('playwright.live.config.ts')}';
    export default { ...live, testDir: '.', testMatch: 'live.spec.mjs', reporter: live.reporter.map(([, o]) => ['${join(CLIENT, 'e2e/live-reporter.ts')}', o]) };`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VITEST|NODE_OPTIONS|PLAYWRIGHT|PW_|CI$|DEBUG$)/.test(k)));
  const r = spawnSync(process.execPath, [join(CLIENT, 'node_modules/@playwright/test/cli.js'), 'test', '-c', join(work, 'config.mjs'), '--project', 'web'], {
    cwd: work, env: { ...env, LIVE_STATE_DIR: join(work, 'state') }, encoding: 'utf8', timeout: TIMEOUT,
  });
  return { code: r.status, out: r.stdout, err: r.stderr, log: () => readFileSync(join(work, 'state', 'walk.log'), 'utf8') };
}

it('a failed step shows its number and no word of the page', () => {
  const r = walk(`
    test('4 [W] ok', () => {});
    test('5 [W D] ${MAIL}', async () => {
      console.log('${MAIL}');
      console.error('${MAIL}');
      await test.step('${MAIL}', () => expect('${MAIL}').toBe('something else'));
    });
    test('6 [W] later', () => { test.skip(true, '${MAIL}'); });
  `);
  expect(r.out, r.err).toBe('web step 4 PASS\nweb step 5 FAIL\nweb step 6 NOT RUN\n');
  expect(r.err).toBe('');
  expect(r.code).toBe(1);
  // the reason is kept where `live.sh down` deletes it
  expect(r.log()).toContain(MAIL);
  expect(statSync(join(work, 'state', 'walk.log')).mode & 0o777).toBe(0o600);
}, TIMEOUT);

it('a step can only ask the peer for a message or for what arrived', () => {
  const r = walk(`test('28 [W] x', () => {
    console.log('the peer confirms now: web 23 3f2a');
    console.log('the peer confirms now: web 23 3f2a ${MAIL}');
    console.log('the peer confirms now: ${MAIL}');
    console.log('the peer sends now: Yeni web 2');
    console.log('the peer sends now: ${MAIL}');
    console.log('the peer sends now: Yeni web 2\\n${MAIL}');
  });`);
  expect(r.out, r.err).toBe('the peer confirms now: web 23 3f2a\nthe peer sends now: Yeni web 2\nweb step 28 PASS\n');
}, TIMEOUT);

it('an error outside a step says only that the run failed', () => {
  const r = walk(`test('5 [W] x', () => {});\nthrow new Error('${MAIL}');`);
  expect(r.out, r.err).toBe('the run itself FAILED\n');
  expect(r.err).toBe('');
  expect(r.code).toBe(1);
  expect(r.log()).toContain(MAIL);
}, TIMEOUT);
