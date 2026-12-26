// SPDX-License-Identifier: AGPL-3.0-only
// P22.11: a second dev server of one checkout (verify:smoke beside a developer's) names a dependency cache of its own;
// in the shared one it would throw away what the first server still serves.
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveConfig } from 'vite';
import { afterEach, expect, test, vi } from 'vitest';

const CLIENT = resolve(import.meta.dirname, '..');
const SHARED = join(CLIENT, 'node_modules', '.vite');
const cacheDir = async () => (await resolveConfig({ configFile: join(CLIENT, 'vite.config.ts'), root: CLIENT, logLevel: 'silent' }, 'serve')).cacheDir;

afterEach(() => vi.unstubAllEnvs());

test('TOWHOM_VITE_CACHE_DIR moves the cache of the dev server', async () => {
  const own = join(tmpdir(), 'towhom-vite-cache');
  vi.stubEnv('TOWHOM_VITE_CACHE_DIR', own);
  expect(await cacheDir()).toBe(own);
});

test.each([undefined, ''])('without it (%j) the cache stays where Vite keeps it', async (value) => {
  vi.stubEnv('TOWHOM_VITE_CACHE_DIR', value);
  expect(await cacheDir()).toBe(SHARED);
});
