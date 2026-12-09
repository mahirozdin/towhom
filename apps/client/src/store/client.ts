// SPDX-License-Identifier: AGPL-3.0-only
// Main-thread handle of the store Worker: request/response over a MessagePort-like channel. The query/state layer
// uses this; feature code never talks to the Worker or SQL directly (ARCH-FEATURE).
import type { OpenResult, StoreApi, StoreMethod, StoreRequest, StoreResponse } from './host';
import type { SignOutMode } from './localStore';
import type { LocalProfile } from './profile';

export interface StorePort {
  postMessage(msg: StoreRequest): void;
  addEventListener(type: 'message', fn: (e: MessageEvent<StoreResponse>) => void): void;
}

export class LocalStoreError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

type Body<R> = R extends { id: number } ? Omit<R, 'id'> : never;

export class LocalStoreClient {
  private next = 1;
  private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();

  constructor(private readonly port: StorePort) {
    port.addEventListener('message', (e) => {
      const res = e.data;
      const p = this.pending.get(res.id);
      if (!p) return;
      this.pending.delete(res.id);
      if (res.ok) p.resolve(res.value);
      else p.reject(new LocalStoreError(res.error.name, res.error.message));
    });
  }

  private send<T>(body: Body<StoreRequest>): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject });
      this.port.postMessage({ ...body, id } as StoreRequest);
    });
  }

  /** Opens the profile's store; `persistent: false` is the "public computer" mode (memory only). */
  open(profile: LocalProfile, opts: { persistent: boolean }): Promise<OpenResult> {
    return this.send({ op: 'open', profile, persistent: opts.persistent });
  }

  call<M extends StoreMethod>(method: M, ...args: Parameters<StoreApi[M]>): Promise<Awaited<ReturnType<StoreApi[M]>>> {
    return this.send({ op: 'call', method, args });
  }

  signOut(mode: SignOutMode = 'delete'): Promise<void> {
    return this.send({ op: 'signOut', mode });
  }

  close(): Promise<void> {
    return this.send({ op: 'close' });
  }
}

/** Starts the store Worker (bundled by Vite as an ES module worker) and returns its client. */
export function startLocalStoreWorker(): LocalStoreClient {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  return new LocalStoreClient(worker as unknown as StorePort);
}
