// SPDX-License-Identifier: AGPL-3.0-only
// Main-thread handle of the store Worker: request/response over a MessagePort-like channel. The query/state layer
// uses this; feature code never talks to the Worker or SQL directly (ARCH-FEATURE).
import { platform } from '../platform';
import { serveKeyStore, type KeyPort } from './keyChannel';
import type { KeyStore } from './keyStore';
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

  /** `keyStore`: the surface's key store the Worker's persistent profiles use (served over the same channel). */
  constructor(private readonly port: StorePort, keyStore?: KeyStore) {
    if (keyStore) serveKeyStore(port as unknown as KeyPort, keyStore);
    port.addEventListener('message', (e) => {
      const res = e.data;
      if (typeof res?.id !== 'number') return; // a key request from the Worker (keyChannel.ts)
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

  /**
   * Wipes (keys dropped, file deleted) every persistent profile on the device whose key is not in `keep` (P8.36) and
   * that holds no draft, queued send or outbox action of another server (P8 review r1). P8.38: a profile stamped with
   * `instanceId` (the signing-out server) or from before the stamp is wiped even with such work (KR45);
   * resolves to the wiped keys.
   */
  wipeProfiles(keep: readonly string[], instanceId?: string): Promise<string[]> {
    return this.send({ op: 'wipeProfiles', keep: [...keep], ...(instanceId === undefined ? {} : { instanceId }) });
  }
}

/** How a session's store opens: in memory only for a "public computer" sign-in (P12.07, ADR-0002, ADR-0022). */
export function sessionStoreOptions(publicComputer: boolean): { persistent: boolean } {
  return { persistent: !publicComputer };
}

/**
 * The one way the app opens a signed-in session's store (P12.07, ADR-0022): a "public computer" session gets an
 * in-memory database and memory keys, so nothing survives sign-out or closing the tab.
 */
export function openSessionStore(
  client: Pick<LocalStoreClient, 'open'>, profile: LocalProfile, session: { publicComputer: boolean },
): Promise<OpenResult> {
  return client.open(profile, sessionStoreOptions(session.publicComputer));
}

/**
 * Starts the store Worker (bundled by Vite as an ES module worker) and returns its client. The Worker keeps persistent
 * profile keys in the surface's key store (web: IndexedDB; Electron: the safeStorage vault).
 */
export function startLocalStoreWorker(keyStore: KeyStore = platform().keyStore()): LocalStoreClient {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  return new LocalStoreClient(worker as unknown as StorePort, keyStore);
}
