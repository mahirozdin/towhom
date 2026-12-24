// SPDX-License-Identifier: AGPL-3.0-only
// P8.37: a second tab fails the OPFS pool install while the first tab holds the pool. `retryingLazy` (worker.ts) forgets
// that failure, but SQLite WASM itself caches a rejected installOpfsSAHPoolVfs per pool name unless
// `forceReinitIfPreviouslyFailed` is set — so after the first tab closed, a sign-in in the second tab still got the old
// rejection. Driven against the real SQLite WASM browser build (the one the Worker loads; Node's build has no OPFS
// VFS): the first install fails (no OPFS in Node), then the environment changes and the retry must reach the
// environment again instead of returning the cached failure.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type OpfsPool, installOpfsPool, releasablePool } from '../src/store/opfsPool';

type Sqlite3 = Awaited<ReturnType<typeof sqlite3InitModule>>;
const dist = join(dirname(createRequire(import.meta.url).resolve('@sqlite.org/sqlite-wasm/package.json')), 'dist');

/** A fresh browser-build module: its per-pool-name install cache starts empty. */
async function browserSqlite(): Promise<Sqlite3> {
  const mod = (await import(/* @vite-ignore */ pathToFileURL(join(dist, 'index.mjs')).href)) as {
    default: (opts: { wasmBinary: Uint8Array }) => Promise<Sqlite3>;
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); // the other OPFS VFSes skip in Node
  try {
    return await mod.default({ wasmBinary: readFileSync(join(dist, 'sqlite3.wasm')) });
  } finally {
    warn.mockRestore();
  }
}

const RETRIED = 'second install attempt reached OPFS';

/** Just enough of the OPFS surface for the library's API check to pass; the directory itself is out of reach. */
function stubOpfs() {
  const fileHandle = function FileSystemFileHandle() {} as unknown as { prototype: object };
  fileHandle.prototype = { createSyncAccessHandle: () => Promise.reject(new Error('unused')) };
  vi.stubGlobal('FileSystemHandle', function FileSystemHandle() {});
  vi.stubGlobal('FileSystemDirectoryHandle', function FileSystemDirectoryHandle() {});
  vi.stubGlobal('FileSystemFileHandle', fileHandle);
  vi.stubGlobal('navigator', { storage: { getDirectory: () => Promise.reject(new Error(RETRIED)) } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OPFS pool install retry (P8.37)', () => {
  it('the library caches a failed install by default (the bug this task works around)', async () => {
    const s = await browserSqlite();
    await expect(s.installOpfsSAHPoolVfs({ name: 'p8-37-control' })).rejects.toThrow(/Missing required OPFS APIs/);
    stubOpfs();
    await expect(s.installOpfsSAHPoolVfs({ name: 'p8-37-control' })).rejects.toThrow(/Missing required OPFS APIs/);
  });

  it('a retry after a failed install runs a new install instead of returning the cached rejection', async () => {
    const s = await browserSqlite();
    await expect(installOpfsPool(s)).rejects.toThrow(/Missing required OPFS APIs/);
    stubOpfs();
    await expect(installOpfsPool(s)).rejects.toThrow(RETRIED);
  });

  it('a failed install keeps the pool storage the other tab still uses', async () => {
    const s = await browserSqlite();
    const install = vi.spyOn(s, 'installOpfsSAHPoolVfs');
    await expect(installOpfsPool(s)).rejects.toThrow(/Missing required OPFS APIs/);
    expect(install).toHaveBeenCalledWith(expect.objectContaining({ name: 'towhom-local', preserveOnInitFailure: true }));
  });
});

describe('the pool is let go when the store closes (P20.03)', () => {
  it('release pauses it once, the next use takes the files back, a failed return is tried again', async () => {
    const log: string[] = [];
    let paused = false;
    let busy = false;
    const p = {
      isPaused: () => paused,
      pauseVfs: () => void (log.push('pause'), (paused = true)),
      unpauseVfs: async () => {
        log.push('unpause');
        if (busy) throw new Error('another tab holds the files');
        paused = false;
      },
    } as unknown as OpfsPool;
    const pool = releasablePool(async () => p);
    await pool.release(); // never used (an in-memory session): nothing to let go
    expect(log).toEqual([]);
    expect(await pool.get()).toBe(p);
    await pool.release();
    await pool.release();
    expect(log).toEqual(['pause']);
    busy = true;
    await expect(pool.get()).rejects.toThrow('another tab');
    busy = false;
    expect(await pool.get()).toBe(p);
    expect(log).toEqual(['pause', 'unpause', 'unpause']);
  });
});
