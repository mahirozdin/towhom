// SPDX-License-Identifier: AGPL-3.0-only
// The store Worker's OPFS pool install (ADR-0002, "opfs-sahpool" VFS), kept out of worker.ts so a test can drive it
// against the real SQLite WASM build.
import type sqlite3InitModule from '@sqlite.org/sqlite-wasm';

type Sqlite3 = Awaited<ReturnType<typeof sqlite3InitModule>>;
export type OpfsPool = Awaited<ReturnType<Sqlite3['installOpfsSAHPoolVfs']>>;

export const OPFS_POOL = 'towhom-local';

type InstallOptions = Parameters<Sqlite3['installOpfsSAHPoolVfs']>[0] & {
  /** Documented by SQLite (default false) but missing from the package's types. */
  forceReinitIfPreviouslyFailed?: boolean;
};

/**
 * Installs (or returns the already installed) OPFS pool. SQLite caches a failed install per pool name and hands every
 * later call that cached rejection, so a tab that failed while another same-origin tab held the pool could never open
 * it, even after that tab closed (P8.37): `forceReinitIfPreviouslyFailed` makes a call after a failure try again.
 * `preserveOnInitFailure` keeps a failed install from deleting the pool's storage, which the other tab still uses.
 * Callers share one pending attempt through `retryingLazy` (worker.ts), so the forced retry never races itself.
 */
export function installOpfsPool(sqlite3: Sqlite3): Promise<OpfsPool> {
  const options: InstallOptions = {
    name: OPFS_POOL,
    forceReinitIfPreviouslyFailed: true,
    preserveOnInitFailure: true,
  };
  return sqlite3.installOpfsSAHPoolVfs(options);
}
