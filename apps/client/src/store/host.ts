// SPDX-License-Identifier: AGPL-3.0-only
// The Worker side of the local store protocol: one open profile at a time, every LocalStore method reachable by
// name, errors returned as { name, message } (never a stack or row content). worker.ts wires it to SQLite WASM on
// OPFS and the IndexedDB key store; the unit tests wire it to an in-memory database.
import type { KeyStore } from './keyStore';
import { LocalStore, type OpenOutcome, type SignOutMode } from './localStore';
import { profileDbFile, profileKey, SERVER_STAMP_SETTING, serverStamp, type LocalProfile } from './profile';
import { asBytes, type SqlDb } from './sql';

/** LocalStore methods callable over the protocol. */
export const STORE_METHODS = [
  'upsertAccount', 'applyAccountList', 'accountRenewed', 'upsertFolders', 'listFolders', 'upsertMessages', 'removeMessages', 'putEnvelope', 'putEnvelopes', 'listMissingEnvelopes', 'markEnvelopesMissing', 'putBody',
  'getBody', 'getParticipants', 'listMessages', 'getMessage', 'listThread', 'search', 'setCursor', 'getCursor', 'setSetting',
  'getSetting', 'purgeAccount', 'purgeAll', 'getSyncState', 'requestResync', 'applySnapshotPage', 'applyChangePage',
  'enqueueAction', 'listActions', 'claimNextActions', 'settleAction', 'wakeActions', 'dropConfirmed', 'retryAction', 'dismissAction', 'undoAction',
  'saveDraft', 'moveDraft', 'recordDraftProvider', 'noteDraftSave', 'queueSend', 'cancelSend', 'claimSend', 'moveSend', 'pinSendRevision', 'releaseSend', 'finishSend', 'settleSend', 'failSend', 'reopenSend', 'dismissSend', 'getDraft',
  'listDrafts', 'deleteDraft', 'discardDraft', 'restoreDraft', 'claimDelete', 'settleDelete', 'ownAddresses',
  'listAccounts', 'listInbox', 'inboxCounts', 'boxCounts', 'applyClassifications', 'listMailboxFolders', 'searchMail', 'matchHeld',
  'listAttachments', 'listContacts', 'contactHistory', 'recipientBook',
  'setOfflineScopeDefault', 'listOfflineScopes', 'previewOfflineScope', 'setOfflineScope', 'enforceOfflineScopes',
  'recordSyncResult', 'listSyncHealth',
  'getScreener', 'setScreener', 'recordScreenerChoice', 'recordPriority',
  'applyUserFolders', 'setFoldersKept', 'listUserFolders', 'enqueueFolderOp', 'answerFolderOp', 'listFolderOps', 'claimFolderOp', 'settleFolderOp',
  'listUserFolder', 'countUserFolder', 'countFolderInPrimary', 'previewFolderChunk', 'listSenders', 'userFolderCounts', 'scanFolderChunk', 'folderScanProgress', 'mailPlace', 'mailSpots', 'senderMail',
] as const;
export type StoreMethod = (typeof STORE_METHODS)[number];
export type StoreApi = Pick<LocalStore, StoreMethod>;

export type StoreRequest =
  | { id: number; op: 'open'; profile: LocalProfile; persistent: boolean }
  | { id: number; op: 'call'; method: StoreMethod; args: unknown[] }
  | { id: number; op: 'signOut'; mode: SignOutMode }
  | { id: number; op: 'wipeProfiles'; keep: string[]; instanceId?: string }
  | { id: number; op: 'close' };

export type StoreResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: { name: string; message: string } };

export interface OpenResult {
  profile: string;
  outcome: OpenOutcome;
  persistent: boolean;
}

export interface HostDeps {
  /** Opens a database: the OPFS file when `persistent`, an in-memory database otherwise ("public computer"). */
  openDb(file: string, persistent: boolean): Promise<SqlDb>;
  /** Removes a persistent database file (sign-out delete). */
  deleteDb(file: string): Promise<void>;
  /** Names of the persistent database files on the device (P8.36); without it `wipeProfiles` finds nothing. */
  listDbs?(): Promise<string[]>;
  /** Key store for persistent profiles; ephemeral profiles always get a fresh memory store. */
  keyStore: KeyStore;
  memoryKeyStore(): KeyStore;
  /** Lets go of the device's database files after a `close` (P20.03: another tab may open them); reopened on demand. */
  release?(): Promise<void>;
}

/** A profile database file name (`profileDbFile`): the profile key, or null for any other file of the pool. */
function profileOfFile(name: string): string | null {
  return /^\/?(p-[0-9a-f]{32})\.sqlite3$/.exec(name)?.[1] ?? null;
}

const td = new TextDecoder();

/**
 * Whether an unrecorded profile database must stay on the device at an offline sign-out. It stays when it holds work
 * that exists only here — a draft or queued send (`local_drafts`), an outbox action (`pending_actions`) or a waiting
 * operation on the user's own folders (`pending_folder_ops`, P25.05; a file from before it has no such table) — and its
 * server stamp names another server (P8 review r1: that work exists nowhere else). Read from plaintext rows, so no key
 * is needed. P8.38: a profile stamped with the signing-out server is wiped whatever it holds (ADR-0002 sign-out
 * default), and so is one from before the stamp, which cannot be tied to any server (owner decision KR45: the sign-out
 * wipe wins). An unreadable file stays (never wiped blind).
 */
async function mustKeep(deps: HostDeps, file: string, stamp: string | null): Promise<boolean> {
  const db = await deps.openDb(file, true);
  try {
    const tables = ['local_drafts', 'pending_actions'];
    if (db.selectValue("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'pending_folder_ops'")) tables.push('pending_folder_ops');
    const n = Number(db.selectValue(`SELECT ${tables.map((t) => `(SELECT count(*) FROM ${t})`).join(' + ')}`));
    if (!Number.isFinite(n)) return true;
    if (n === 0) return false;
    const v = asBytes(db.selectValue('SELECT v FROM settings WHERE k = ?', [SERVER_STAMP_SETTING]));
    if (v === null) return false;
    const own = td.decode(v);
    return own !== stamp;
  } catch {
    return true;
  } finally {
    db.close();
  }
}

export function createStoreHost(deps: HostDeps): (req: StoreRequest) => Promise<StoreResponse> {
  let current: { store: LocalStore; file: string; persistent: boolean } | null = null;

  const closeCurrent = async () => {
    if (current) await current.store.close();
    current = null;
  };

  const handle = async (req: StoreRequest): Promise<unknown> => {
    switch (req.op) {
      case 'open': {
        await closeCurrent();
        const key = await profileKey(req.profile);
        const file = profileDbFile(key);
        const db = await deps.openDb(file, req.persistent);
        const keyStore = req.persistent ? deps.keyStore : deps.memoryKeyStore();
        try {
          const store = await LocalStore.open({ db, profile: req.profile, keyStore });
          current = { store, file, persistent: req.persistent };
          return { profile: key, outcome: store.outcome, persistent: req.persistent } satisfies OpenResult;
        } catch (err) {
          db.close();
          throw err;
        }
      }
      case 'call': {
        if (!current) throw new Error('local store: no profile is open');
        if (!(STORE_METHODS as readonly string[]).includes(req.method)) throw new Error('local store: unknown method');
        const fn = current.store[req.method] as (...a: unknown[]) => Promise<unknown>;
        return fn.apply(current.store, req.args);
      }
      case 'signOut': {
        if (!current) return null;
        const { store, file, persistent } = current;
        current = null;
        await store.signOut(req.mode);
        if (persistent && req.mode === 'delete') await deps.deleteDb(file);
        return null;
      }
      case 'close':
        await closeCurrent();
        await deps.release?.();
        return null;
      case 'wipeProfiles': {
        // P8.36: crypto-erase and delete every persistent profile database not in `keep`, opened by nothing but its
        // file name (the keys are stored under the profile key). One failure does not stop the others.
        // P8 review r1: a profile holding a draft, a queued send or an outbox action that has not left the device is
        // kept — it may be another server's, and that work exists nowhere else (the rest of the cache is rebuildable).
        // P8.38: `instanceId` names the signing-out server; its unrecorded profiles are wiped even with a draft.
        const keep = new Set(req.keep);
        const stamp = req.instanceId === undefined ? null : await serverStamp(req.instanceId);
        const wiped: string[] = [];
        for (const name of (await deps.listDbs?.()) ?? []) {
          const key = profileOfFile(name);
          if (key === null || keep.has(key)) continue;
          const file = profileDbFile(key);
          try {
            if (current?.persistent && current.file === file) await closeCurrent();
            if (await mustKeep(deps, file, stamp)) continue;
            await deps.keyStore.drop(key);
            await deps.deleteDb(file);
            wiped.push(key);
          } catch {
            // Stays on the device; the next offline sign-out tries again.
          }
        }
        return wiped;
      }
    }
  };

  // Requests are handled in arrival order, so an `open` or `signOut` never overtakes a call sent before it.
  let queue: Promise<unknown> = Promise.resolve();
  return (req) => {
    const res = queue.then(async (): Promise<StoreResponse> => {
      try {
        return { id: req.id, ok: true, value: await handle(req) };
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        return { id: req.id, ok: false, error: { name: e.name, message: e.message } };
      }
    });
    queue = res;
    return res;
  };
}
