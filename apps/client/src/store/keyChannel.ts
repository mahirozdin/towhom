// SPDX-License-Identifier: AGPL-3.0-only
// The store Worker's key store is the surface's (P6.08): LocalStore runs in the Worker, but the surface's key storage
// may exist only on the page (the Electron safeStorage vault is reachable only through the window's preload bridge).
// So the Worker asks the page over its message channel: RemoteKeyStore (Worker side) ↔ serveKeyStore (page side, the
// PlatformAdapter's KeyStore). Keys travel as non-extractable CryptoKey objects (structured clone keeps them so);
// errors come back as { name, message } only.
import type { LocalKeys } from './crypto';
import { createKeys, type KeyStore } from './keyStore';

type KeyOp = 'load' | 'save' | 'drop' | 'create';

export interface KeyRequest {
  keyReq: number;
  op: KeyOp;
  profile: string;
  keys?: LocalKeys;
}

export type KeyReply =
  | { keyReply: number; ok: true; value: LocalKeys | null }
  | { keyReply: number; ok: false; error: { name: string; message: string } };

export interface KeyPort {
  postMessage(msg: unknown): void;
  addEventListener(type: 'message', fn: (e: MessageEvent) => void): void;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
export const isKeyRequest = (v: unknown): v is KeyRequest => isObj(v) && typeof v['keyReq'] === 'number';
export const isKeyReply = (v: unknown): v is KeyReply => isObj(v) && typeof v['keyReply'] === 'number';

/** Worker side: a KeyStore whose every call is answered by the page. */
export class RemoteKeyStore implements KeyStore {
  private next = 1;
  private readonly pending = new Map<number, { resolve(v: LocalKeys | null): void; reject(e: Error): void }>();

  constructor(private readonly port: KeyPort) {
    port.addEventListener('message', (e) => {
      if (!isKeyReply(e.data)) return;
      const r = e.data;
      const p = this.pending.get(r.keyReply);
      if (!p) return;
      this.pending.delete(r.keyReply);
      if (r.ok) p.resolve(r.value);
      else {
        const err = new Error(r.error.message);
        err.name = r.error.name;
        p.reject(err);
      }
    });
  }

  private ask(op: KeyOp, profile: string, keys?: LocalKeys): Promise<LocalKeys | null> {
    const keyReq = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(keyReq, { resolve, reject });
      this.port.postMessage({ keyReq, op, profile, ...(keys && { keys }) } satisfies KeyRequest);
    });
  }

  load(profile: string): Promise<LocalKeys | null> {
    return this.ask('load', profile);
  }
  async save(profile: string, keys: LocalKeys): Promise<void> {
    await this.ask('save', profile, keys);
  }
  async drop(profile: string): Promise<void> {
    await this.ask('drop', profile);
  }
  async create(profile: string): Promise<LocalKeys> {
    const keys = await this.ask('create', profile);
    if (!keys) throw new Error('key store: create returned no keys');
    return keys;
  }
}

/** Page side: answers the Worker's key requests from `store` (the PlatformAdapter's KeyStore). */
export function serveKeyStore(port: KeyPort, store: KeyStore): void {
  port.addEventListener('message', (e) => {
    if (!isKeyRequest(e.data)) return;
    const { keyReq, op, profile, keys } = e.data;
    const run = async (): Promise<LocalKeys | null> => {
      switch (op) {
        case 'load':
          return store.load(profile);
        case 'create':
          return createKeys(store, profile);
        case 'save':
          if (!keys) throw new Error('key store: save without keys');
          await store.save(profile, keys);
          return null;
        case 'drop':
          await store.drop(profile);
          return null;
        default:
          throw new Error('key store: unknown operation');
      }
    };
    run().then(
      (value) => port.postMessage({ keyReply: keyReq, ok: true, value } satisfies KeyReply),
      (err: unknown) => {
        const x = err instanceof Error ? err : new Error(String(err));
        port.postMessage({ keyReply: keyReq, ok: false, error: { name: x.name, message: x.message } } satisfies KeyReply);
      },
    );
  });
}
