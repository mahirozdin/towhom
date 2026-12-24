// SPDX-License-Identifier: AGPL-3.0-only
// The product session's record on this device (P20.03, ADR-0029): one IndexedDB row per backend instance, sealed with
// AES-GCM (store/crypto.ts) under a key of its own from the surface's KeyStore. It holds the refresh token with its
// expiry and pending Idempotency-Key, the server identity and the organization — never the access token. The seal is
// bound to the instance, and a record is used only with the server it names (I-12).
// Nothing here ends a session: a failed write leaves the session in memory, an unreadable record means "sign in".
import { type LocalKeys, sealJson, unsealJson } from '../store/crypto';
import { type KeyStore, createKeys } from '../store/keyStore';
import { sessionKeyName } from '../store/profile';
import type { ServerIdentity } from './handshake';
import type { RefreshCredentials } from './signIn';

const DB = 'towhom-session';
const STORE = 'sessions';
/** A storage that neither answers nor fails must not hold the start back. */
const READ_TIMEOUT_MS = 5000;

export interface StoredSession extends RefreshCredentials {
  readonly server: ServerIdentity;
  /** The organization whose local store the session opens; null until the backend named it. */
  readonly organizationId: string | null;
}

export type SessionRead =
  | { readonly state: 'none' }
  /** The key store failed for now: the record is still there, trying again may read it. */
  | { readonly state: 'unavailable' }
  | { readonly state: 'session'; readonly session: StoredSession; readonly record: SessionRecord };

/** One session's hold on the record of its server. */
export interface SessionRecord {
  /** Writes what changed; settles always, and does nothing once the record was removed or belongs to a newer session. */
  save(change: Partial<StoredSession>): Promise<void>;
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v !== '';

function checked(v: unknown, instanceId: string): StoredSession | null {
  const s = v as Partial<StoredSession> | null;
  if (typeof s !== 'object' || s === null || !isStr(s.refreshToken) || !isStr(s.idempotencyKey)) return null;
  if (typeof s.refreshExpiresAt !== 'number' || (s.organizationId !== null && !isStr(s.organizationId))) return null;
  const server = s.server as Partial<ServerIdentity> | undefined;
  if (server?.instanceId !== instanceId || !isStr(server.name) || !isStr(server.apiVersion) || !Array.isArray(server.features)) return null;
  return s as StoredSession;
}

export class SessionRecords {
  /** Reads, writes and deletes run one after the other. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly owners = new Map<string, SessionRecord>();

  constructor(private readonly keys: KeyStore) {}

  private run<T>(job: () => Promise<T>): Promise<T> {
    const done = this.queue.then(job);
    this.queue = done.catch(() => undefined);
    return done;
  }

  private async tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      return await new Promise<T>((resolve, reject) => {
        // Strict: the pending key must be on the disk before the request that uses it leaves.
        const t = db.transaction(STORE, mode, { durability: 'strict' });
        const req = fn(t.objectStore(STORE));
        t.oncomplete = () => resolve(req.result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    } finally {
      db.close();
    }
  }

  private scope(instanceId: string): string {
    return `session:${instanceId}`;
  }

  private open(instanceId: string, keys: LocalKeys | null, stored: Partial<StoredSession>): SessionRecord {
    let current = stored;
    let sealing = keys;
    const record: SessionRecord = {
      save: (change) => {
        current = { ...current, ...change };
        return this.run(async () => {
          if (this.owners.get(instanceId) !== record || !isStr(current.refreshToken)) return;
          // A new sign-in gets a new key, so nothing of the record before it stays readable.
          sealing ??= await createKeys(this.keys, await sessionKeyName(instanceId));
          const blob = await sealJson(sealing, this.scope(instanceId), current);
          await this.tx('readwrite', (s) => s.put(blob, instanceId));
        }).catch(() => undefined);
      },
    };
    this.owners.set(instanceId, record);
    return record;
  }

  /** The record of a session that just signed in to `server`; it replaces the one before with its first save. */
  create(server: ServerIdentity): SessionRecord {
    return this.open(server.instanceId, null, { server, organizationId: null });
  }

  /** The session stored for `instanceId`. */
  read(instanceId: string): Promise<SessionRead> {
    const before = this.owners.get(instanceId);
    const read = this.run(async (): Promise<SessionRead> => {
      const blob = await this.tx('readonly', (s) => s.get(instanceId) as IDBRequest<unknown>).catch(() => undefined);
      if (!ArrayBuffer.isView(blob)) return { state: 'none' };
      let keys: LocalKeys | null;
      try {
        keys = await this.keys.load(await sessionKeyName(instanceId));
      } catch {
        return { state: 'unavailable' };
      }
      if (!keys) return { state: 'none' };
      const session = await unsealJson<unknown>(keys, this.scope(instanceId), blob as Uint8Array)
        .then((v) => checked(v, instanceId), () => null);
      // A sign-in finished meanwhile: the record is that session's now.
      if (this.owners.get(instanceId) !== before) return { state: 'none' };
      return session ? { state: 'session', session, record: this.open(instanceId, keys, session) } : { state: 'none' };
    });
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ state: 'unavailable' }), READ_TIMEOUT_MS);
      void read.catch((): SessionRead => ({ state: 'none' })).then((r) => {
        clearTimeout(timer);
        resolve(r);
      });
    });
  }

  /** Deletes the record and its key; a session still writing to it no longer can. Settles always. */
  remove(instanceId: string): Promise<void> {
    this.owners.delete(instanceId);
    return this.run(async () => {
      const name = await sessionKeyName(instanceId);
      await Promise.allSettled([this.tx('readwrite', (s) => s.delete(instanceId)), this.keys.drop(name)]);
    }).catch(() => undefined);
  }

  /** Deletes the record of every server. */
  async removeAll(): Promise<void> {
    const all = await this.run(() => this.tx('readonly', (s) => s.getAllKeys())).catch(() => []);
    await Promise.all(all.map((k) => this.remove(String(k))));
  }

  /** Settles once everything asked for so far is done. */
  async settled(): Promise<void> {
    await this.queue;
  }
}
