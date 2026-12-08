// SPDX-License-Identifier: AGPL-3.0-only
// G-02 spike (P1.04), main thread: asks for persistent storage, records quota and usage before and after,
// and runs the store Worker (storeWorker.ts). persist() is raced against a timeout because some engines
// answer it with a permission prompt that never resolves in a headless or embedded run.
import type { StoreWorkerReport } from './storeWorker';

export interface StoreReport {
  surface: string;
  userAgent: string;
  persistedBefore: boolean | null;
  persist: 'granted' | 'denied' | 'timeout' | 'unsupported' | 'error';
  quotaMB: number | null;
  usageBeforeMB: number | null;
  usageAfterMB: number | null;
  totalMs: number;
  worker: StoreWorkerReport;
}

const mb = (n: number | undefined) => (typeof n === 'number' ? Math.round((n / 1048576) * 10) / 10 : null);

async function persistState(): Promise<StoreReport['persist']> {
  const s = navigator.storage;
  if (!s?.persist) return 'unsupported';
  try {
    const r = await Promise.race([s.persist(), new Promise<'timeout'>((res) => setTimeout(() => res('timeout'), 3000))]);
    return r === 'timeout' ? 'timeout' : r ? 'granted' : 'denied';
  } catch {
    return 'error';
  }
}

async function estimate() {
  try {
    return (await navigator.storage?.estimate?.()) ?? {};
  } catch {
    return {};
  }
}

export async function probeStore(surface: string, opts: { wipe?: boolean; rows?: number; timeoutMs?: number } = {}): Promise<StoreReport> {
  const t0 = performance.now();
  const persistedBefore = navigator.storage?.persisted ? await navigator.storage.persisted().catch(() => null) : null;
  const persist = await persistState();
  const before = await estimate();
  const w = new Worker(new URL('./storeWorker.ts', import.meta.url), { type: 'module' });
  const worker = await new Promise<StoreWorkerReport>((resolve) => {
    const limit = opts.timeoutMs ?? 180_000;
    const t = setTimeout(() => resolve({ ok: false, error: `store worker timeout ${limit / 1000} s` }), limit);
    w.onmessage = (e) => { clearTimeout(t); resolve(e.data as StoreWorkerReport); };
    w.onerror = (e) => { clearTimeout(t); resolve({ ok: false, error: `worker error: ${e.message}` }); };
    w.postMessage({ wipe: opts.wipe === true, rows: opts.rows });
  });
  w.terminate();
  const after = await estimate();
  return {
    surface,
    userAgent: navigator.userAgent,
    persistedBefore,
    persist,
    quotaMB: mb(after.quota ?? before.quota),
    usageBeforeMB: mb(before.usage),
    usageAfterMB: mb(after.usage),
    totalMs: Math.round(performance.now() - t0),
    worker,
  };
}
