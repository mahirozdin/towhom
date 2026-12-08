// SPDX-License-Identifier: AGPL-3.0-only
// G-01/G-02 kit (P1.03): storage probe — persistence state, quota and the OPFS worker round-trip.
// It answers only "is OPFS usable and persistent in this shell"; SQLite WASM + FTS5 on OPFS is P1.04.

export interface StorageReport {
  opfs: boolean;
  persistedBefore: boolean | null;
  persistGranted: boolean | null;
  quotaMB: number | null;
  usageMB: number | null;
  worker: Record<string, unknown> | null;
}

const mb = (n: number | undefined) => (typeof n === 'number' ? Math.round((n / 1048576) * 10) / 10 : null);

export async function probeStorage(): Promise<StorageReport> {
  const s = navigator.storage;
  const rep: StorageReport = {
    opfs: typeof s?.getDirectory === 'function',
    persistedBefore: s?.persisted ? await s.persisted() : null,
    persistGranted: null,
    quotaMB: null,
    usageMB: null,
    worker: null,
  };
  if (s?.persist) rep.persistGranted = await s.persist().catch(() => null);
  if (rep.opfs) {
    const w = new Worker(new URL('./opfsWorker.ts', import.meta.url), { type: 'module' });
    rep.worker = await new Promise<Record<string, unknown>>((resolve) => {
      const t = setTimeout(() => resolve({ error: 'worker timeout 15 s' }), 15000);
      w.onmessage = (e) => { clearTimeout(t); resolve(e.data as Record<string, unknown>); };
      w.onerror = (e) => { clearTimeout(t); resolve({ error: `worker error: ${e.message}` }); };
      w.postMessage('run');
    });
    w.terminate();
  }
  if (s?.estimate) {
    const est = await s.estimate();
    rep.quotaMB = mb(est.quota);
    rep.usageMB = mb(est.usage);
  }
  return rep;
}
