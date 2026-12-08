// SPDX-License-Identifier: AGPL-3.0-only
// G-01/G-02 kit (P1.03): OPFS probe inside a dedicated Worker — the path SQLite WASM's OPFS VFS uses
// (createSyncAccessHandle exists only in workers). Writes 1 MiB, flushes, reads it back and compares;
// a launch counter file proves data survives an app restart. Synthetic bytes only, never mail.
import { checksum, fillPattern } from './storageCheck';

const SIZE = 1 << 20;

self.onmessage = async () => {
  const out: Record<string, unknown> = { syncAccessHandle: false };
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('g01-kit', { create: true });
    // Launch counter: read the previous value, write +1.
    const counterFile = await dir.getFileHandle('launches.txt', { create: true });
    const prev = Number((await (await counterFile.getFile()).text()) || '0') || 0;
    const file = await dir.getFileHandle('blob.bin', { create: true });
    const handle = await (file as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
    out.syncAccessHandle = true;
    const data = fillPattern(SIZE, prev + 1);
    const t0 = performance.now();
    handle.truncate(0);
    handle.write(data, { at: 0 });
    handle.flush();
    const t1 = performance.now();
    const back = new Uint8Array(SIZE);
    const read = handle.read(back, { at: 0 });
    const t2 = performance.now();
    handle.close();
    const counter = await (counterFile as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
    const enc = new TextEncoder().encode(String(prev + 1));
    counter.truncate(0);
    counter.write(enc, { at: 0 });
    counter.flush();
    counter.close();
    Object.assign(out, {
      previousLaunches: prev,
      bytes: SIZE,
      roundTrip: read === SIZE && checksum(back) === checksum(data),
      writeMs: Math.round((t1 - t0) * 10) / 10,
      readMs: Math.round((t2 - t1) * 10) / 10,
    });
  } catch (e) {
    out.error = String(e);
  }
  (self as unknown as Worker).postMessage(out);
};

interface SyncHandle {
  truncate(n: number): void;
  write(b: Uint8Array, o: { at: number }): number;
  read(b: Uint8Array, o: { at: number }): number;
  flush(): void;
  close(): void;
}
