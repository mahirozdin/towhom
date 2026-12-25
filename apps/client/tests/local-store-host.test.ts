// SPDX-License-Identifier: AGPL-3.0-only
// P6.01 acceptance: the store Worker protocol (host.ts ↔ client.ts) over a real MessageChannel — open, typed calls,
// errors without stacks, sign-out delete removes keys and file, "keep locked offline archive" keeps both, the
// "public computer" mode keeps nothing, a profile switch opens a separate store.
// P12.07 / ADR-0022: a session's store opens through `openSessionStore`, so a "public computer" session (threat model
// "shared browser": no persistent cache) opens in memory with memory keys and leaves nothing behind; no production
// code opens the store any other way.
// P8.36: `wipeProfiles(keep)` crypto-erases and deletes every persistent profile database not kept (by file name only).
// P8.38: every profile database is stamped with its server (a hash); `wipeProfiles(keep, instanceId)` wipes an unrecorded
// profile of the signing-out server even with a draft or queued send (ADR-0002 sign-out default), and one from before
// the stamp too (owner decision KR45: the sign-out wipe wins); another server's profile with such work stays.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalStoreClient, LocalStoreError, openSessionStore, type StorePort } from '../src/store/client';
import { createStoreHost, type StoreRequest } from '../src/store/host';
import { MemoryKeyStore } from '../src/store/keyStore';
import { profileDbFile, profileKey, SERVER_STAMP_SETTING, serverStamp, type LocalProfile } from '../src/store/profile';
import type { SqlDb } from '../src/store/sql';
import { account, memDb, message, wrapDb, type MemDb } from './store-support';

const A: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const B: LocalProfile = { instanceId: 'https://self-hosted.example.net', organizationId: 'org-1' };

const channels: MessageChannel[] = [];
afterEach(() => channels.splice(0).forEach((c) => { c.port1.close(); c.port2.close(); }));

/** A fake OPFS: persistent files survive close until deleted; memory databases are fresh every time. */
function setup() {
  const files = new Map<string, MemDb>();
  const opened: { file: string; persistent: boolean }[] = [];
  const deleted: string[] = [];
  const keyStore = new MemoryKeyStore();
  // A transient SQLite write error injected into persistent files: `fail(sql, bind)` true makes that statement throw.
  const faults: { fail: ((sql: string, bind: readonly unknown[]) => boolean) | null } = { fail: null };
  const handle = createStoreHost({
    async openDb(file, persistent): Promise<SqlDb> {
      opened.push({ file, persistent });
      if (!persistent) return memDb();
      let real = files.get(file);
      if (!real) files.set(file, (real = await memDb()));
      const db = real;
      return wrapDb(db, {
        close: () => undefined,
        exec(sql, opts) {
          if (faults.fail?.(sql, opts?.bind ?? [])) throw new Error('disk I/O error (injected)');
          return opts ? db.exec(sql, opts) : db.exec(sql);
        },
      });
    },
    async deleteDb(file) {
      files.get(file)?.close();
      files.delete(file);
      deleted.push(file);
    },
    // The pool also holds files that are not profile databases (a journal left by a crash, a foreign name).
    listDbs: async () => [...files.keys(), '/p-0123.sqlite3-journal', 'notes.txt'],
    keyStore,
    memoryKeyStore: () => new MemoryKeyStore(),
  });
  const ch = new MessageChannel();
  channels.push(ch);
  ch.port2.onmessage = async (e: MessageEvent<StoreRequest>) => ch.port2.postMessage(await handle(e.data));
  ch.port1.start();
  const client = new LocalStoreClient(ch.port1 as unknown as StorePort);
  return { client, files, opened, deleted, keyStore, faults };
}

async function fill(client: LocalStoreClient) {
  await client.call('upsertAccount', account('acc-1'));
  await client.call('upsertMessages', 'acc-1', [message('m1', '2026-12-01T10:00:00Z', [])]);
  await client.call('putEnvelope', 'm1', { sender: 'Ayşe', subject: 'Kırmızı fatura', snippet: '' });
}

describe('local store Worker protocol (P6.01)', () => {
  it('opens a profile in its own file and answers typed calls', async () => {
    const { client, opened } = await setup();
    const res = await client.open(A, { persistent: true });
    expect(res).toEqual({ profile: await profileKey(A), outcome: 'fresh', persistent: true });
    expect(opened).toEqual([{ file: profileDbFile(await profileKey(A)), persistent: true }]);
    await fill(client);
    const hits = await client.call('search', 'KIRMIZI');
    expect(hits.map((h) => h.messageId)).toEqual(['m1']);
  });

  it('returns errors as name + message, and refuses calls without an open profile or to unknown methods', async () => {
    const { client } = await setup();
    await expect(client.call('getCursor', 'acc-1')).rejects.toThrow(/no profile is open/);
    await client.open(A, { persistent: true });
    const err = await client.call('putBody', 'missing', { kind: 'text', text: 'x' }, '2026-12-09T00:00:00Z').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LocalStoreError);
    expect((err as Error).message).toBe('local store: unknown message');
    await expect((client.call as (m: string) => Promise<unknown>)('close')).rejects.toThrow(/unknown method/);
  });

  it('sign-out (default delete) drops the keys and deletes the database file', async () => {
    const { client, files, deleted, keyStore } = await setup();
    await client.open(A, { persistent: true });
    await fill(client);
    await client.signOut();
    const file = profileDbFile(await profileKey(A));
    expect(deleted).toEqual([file]);
    expect(files.has(file)).toBe(false);
    expect(await keyStore.load(await profileKey(A))).toBeNull();
    await expect(client.call('getCursor', 'acc-1')).rejects.toThrow(/no profile is open/);
    expect((await client.open(A, { persistent: true })).outcome).toBe('fresh');
  });

  it('"keep locked offline archive" keeps file and keys for the next sign-in', async () => {
    const { client, deleted } = await setup();
    await client.open(A, { persistent: true });
    await fill(client);
    await client.signOut('keep_locked_archive');
    expect(deleted).toEqual([]);
    expect((await client.open(A, { persistent: true })).outcome).toBe('reused');
    expect((await client.call('search', 'kirmizi')).map((h) => h.messageId)).toEqual(['m1']);
  });

  it('"public computer" mode keeps nothing: memory database, memory keys, empty on the next open', async () => {
    const { client, files, keyStore } = await setup();
    await client.open(A, { persistent: false });
    await fill(client);
    await client.close();
    expect(files.size).toBe(0);
    expect(await keyStore.load(await profileKey(A))).toBeNull();
    expect((await client.open(A, { persistent: false })).outcome).toBe('fresh');
    expect(await client.call('search', 'kirmizi')).toEqual([]);
  });

  it('switching the server address opens a separate store; the first one is untouched (E03)', async () => {
    const { client, files } = await setup();
    await client.open(A, { persistent: true });
    await fill(client);
    await client.open(B, { persistent: true });
    expect(await client.call('search', 'kirmizi')).toEqual([]);
    expect(files.size).toBe(2);
    expect((await client.open(A, { persistent: true })).outcome).toBe('reused');
    expect((await client.call('search', 'kirmizi')).map((h) => h.messageId)).toEqual(['m1']);
  });
});

describe('wiping the persistent profiles nobody recorded (P8.36)', () => {
  it('drops the keys and deletes the file of every profile database not kept; kept ones and other files stay', async () => {
    const { client, files, deleted, keyStore } = await setup();
    await client.open(A, { persistent: true });
    await fill(client);
    await client.open(B, { persistent: true });
    await client.close();
    const [ka, kb] = [await profileKey(A), await profileKey(B)];
    expect(await client.wipeProfiles([kb])).toEqual([ka]);
    expect(deleted).toEqual([profileDbFile(ka)]);
    expect(await keyStore.load(ka)).toBeNull();
    expect(await keyStore.load(kb)).not.toBeNull();
    expect([...files.keys()]).toEqual([profileDbFile(kb)]);
    expect((await client.open(A, { persistent: true })).outcome).toBe('fresh');
    expect(await client.call('search', 'kirmizi')).toEqual([]);
  });

  it('closes the open profile first when it is one of the wiped ones', async () => {
    const { client, deleted } = await setup();
    await client.open(A, { persistent: true });
    const ka = await profileKey(A);
    expect(await client.wipeProfiles([])).toEqual([ka]);
    expect(deleted).toEqual([profileDbFile(ka)]);
    await expect(client.call('getCursor', 'acc-1')).rejects.toThrow(/no profile is open/);
  });

  // P8 review r1: an unrecorded profile may belong to another server and hold a draft or a queued send that exists
  // only on this device; wiping it would lose the user's work, so such a profile stays (keys and file).
  it('keeps an unrecorded profile that holds a draft or a queued send that has not left the device', async () => {
    const { client, files, deleted, keyStore } = await setup();
    const D = '01900000-0000-7000-8000-0000000de001';
    await client.open(A, { persistent: true });
    await fill(client);
    await client.call('saveDraft', { draftId: D, accountId: 'acc-1', to: ['ayşe@örnek.tr'], cc: [], subject: 'Teklif: çğıöşü', body: 'Çevrimdışı yazıldı' });
    await client.call('queueSend', D);
    await client.open(B, { persistent: true });
    await fill(client);
    await client.call('saveDraft', { draftId: D, accountId: 'acc-1', to: [], cc: [], subject: '', body: 'yarım' });
    await client.close();
    const [ka, kb] = [await profileKey(A), await profileKey(B)];
    expect(await client.wipeProfiles([])).toEqual([]);
    expect(deleted).toEqual([]);
    expect(await keyStore.load(ka)).not.toBeNull();
    expect(await keyStore.load(kb)).not.toBeNull();
    expect(files.size).toBe(2);
    expect((await client.open(A, { persistent: true })).outcome).toBe('reused');
    expect(await client.call('getDraft', D)).toMatchObject({ status: 'pending_send', subject: 'Teklif: çğıöşü' });
  });

  it('keeps an unrecorded profile that holds an outbox action not yet applied by the server', async () => {
    const { client, deleted } = await setup();
    await client.open(A, { persistent: true });
    await fill(client);
    await client.call('enqueueAction', { actionId: '00000000-0000-4000-8000-000000000001', accountId: 'acc-1', kind: 'set_read', value: true, messageIds: ['m1'] });
    await client.open(B, { persistent: true });
    await fill(client);
    await client.close();
    const kb = await profileKey(B);
    expect(await client.wipeProfiles([])).toEqual([kb]);
    expect(deleted).toEqual([profileDbFile(kb)]);
  });
});

describe('the server stamp decides an unrecorded profile holding a draft (P8.38)', () => {
  const D = '01900000-0000-7000-8000-0000000de038';
  // A second organization on server A: the profile the offline sign-out of A did not record.
  const A2: LocalProfile = { instanceId: A.instanceId, organizationId: 'org-2' };

  async function withQueuedSend(client: LocalStoreClient, p: LocalProfile, subject: string) {
    await client.open(p, { persistent: true });
    await fill(client);
    await client.call('saveDraft', { draftId: D, accountId: 'acc-1', to: ['ayşe@örnek.tr'], cc: [], subject, body: 'Çevrimdışı' });
    await client.call('queueSend', D);
  }

  const stampOf = (db: MemDb | undefined) => {
    const v = db?.selectValue('SELECT v FROM settings WHERE k = ?', [SERVER_STAMP_SETTING]);
    return v instanceof Uint8Array ? new TextDecoder().decode(v) : (v ?? null);
  };

  it('stamps every profile database with a hash of its server, never the address', async () => {
    const { client, files } = await setup();
    await client.open(A, { persistent: true });
    await client.close();
    const stamp = stampOf(files.get(profileDbFile(await profileKey(A))));
    expect(stamp).toBe(await serverStamp(A.instanceId));
    expect(stamp).toMatch(/^s-[0-9a-f]{32}$/);
    expect(stamp).not.toBe(await serverStamp(B.instanceId));
  });

  it('wipes an unrecorded profile of the signing-out server even with a queued send; another server\'s stays', async () => {
    const { client, files, deleted, keyStore } = await setup();
    await withQueuedSend(client, A2, 'Aynı sunucu');
    await withQueuedSend(client, B, 'Başka sunucu');
    await client.close();
    const [ka2, kb] = [await profileKey(A2), await profileKey(B)];
    expect(await client.wipeProfiles([], A.instanceId)).toEqual([ka2]);
    expect(deleted).toEqual([profileDbFile(ka2)]);
    expect(await keyStore.load(ka2)).toBeNull();
    expect(await keyStore.load(kb)).not.toBeNull();
    expect([...files.keys()]).toEqual([profileDbFile(kb)]);
    expect((await client.open(A2, { persistent: true })).outcome).toBe('fresh');
    expect(await client.call('getDraft', D)).toBeNull();
    expect((await client.open(B, { persistent: true })).outcome).toBe('reused');
    expect(await client.call('getDraft', D)).toMatchObject({ status: 'pending_send', subject: 'Başka sunucu' });
  });

  it('wipes a profile from before the stamp even with a queued send (KR45: it cannot be tied to a server)', async () => {
    const { client, files, deleted, keyStore } = await setup();
    await withQueuedSend(client, B, 'Eski profil');
    await client.close();
    const kb = await profileKey(B);
    files.get(profileDbFile(kb))?.exec(`DELETE FROM settings WHERE k = '${SERVER_STAMP_SETTING}'`);
    expect(await client.wipeProfiles([], A.instanceId)).toEqual([kb]);
    expect(deleted).toEqual([profileDbFile(kb)]);
    expect(await keyStore.load(kb)).toBeNull();
  });

  it('a purged open profile keeps its stamp, so a draft saved after the purge stays at another server\'s sign-out', async () => {
    const { client, files, deleted } = await setup();
    await client.open(B, { persistent: true });
    await fill(client);
    await client.call('purgeAll');
    await client.call('upsertAccount', account('acc-1'));
    await client.call('saveDraft', { draftId: D, accountId: 'acc-1', to: ['ayşe@örnek.tr'], cc: [], subject: 'Temizlikten sonra', body: 'Çevrimdışı' });
    await client.call('queueSend', D);
    await client.close();
    const kb = await profileKey(B);
    expect(stampOf(files.get(profileDbFile(kb)))).toBe(await serverStamp(B.instanceId));
    expect(await client.wipeProfiles([], A.instanceId)).toEqual([]);
    expect(deleted).toEqual([]);
    expect((await client.open(B, { persistent: true })).outcome).toBe('reused');
    expect(await client.call('getDraft', D)).toMatchObject({ status: 'pending_send', subject: 'Temizlikten sonra' });
  });

  it('a purge whose stamp write fails leaves the stamp in place, so a later draft stays at another server\'s sign-out', async () => {
    const { client, files, deleted, faults } = await setup();
    await client.open(B, { persistent: true });
    await fill(client);
    faults.fail = (sql, bind) => sql.includes('INSERT INTO settings') && bind[0] === SERVER_STAMP_SETTING;
    await expect(client.call('purgeAll')).rejects.toThrow(/injected/);
    faults.fail = null;
    await client.call('upsertAccount', account('acc-2'));
    await client.call('saveDraft', { draftId: D, accountId: 'acc-2', to: ['ayşe@örnek.tr'], cc: [], subject: 'Yazma hatasından sonra', body: 'Çevrimdışı' });
    await client.call('queueSend', D);
    await client.close();
    const kb = await profileKey(B);
    expect(stampOf(files.get(profileDbFile(kb)))).toBe(await serverStamp(B.instanceId));
    expect(await client.wipeProfiles([], A.instanceId)).toEqual([]);
    expect(deleted).toEqual([]);
    expect((await client.open(B, { persistent: true })).outcome).toBe('reused');
    expect(await client.call('getDraft', D)).toMatchObject({ status: 'pending_send', subject: 'Yazma hatasından sonra' });
  });

  it('a profile from before the stamp is stamped on its next open and then kept as another server\'s', async () => {
    const { client, files, deleted } = await setup();
    await withQueuedSend(client, B, 'Eski profil');
    await client.close();
    const kb = await profileKey(B);
    files.get(profileDbFile(kb))?.exec(`DELETE FROM settings WHERE k = '${SERVER_STAMP_SETTING}'`);
    expect((await client.open(B, { persistent: true })).outcome).toBe('reused');
    await client.close();
    expect(stampOf(files.get(profileDbFile(kb)))).toBe(await serverStamp(B.instanceId));
    expect(await client.wipeProfiles([], A.instanceId)).toEqual([]);
    expect(deleted).toEqual([]);
  });
});

describe('a session opens its store through openSessionStore (P12.07, ADR-0022)', () => {
  it('a "public computer" session opens in memory and leaves no file, no keys and no data for the next open', async () => {
    const { client, files, opened, keyStore } = await setup();
    const res = await openSessionStore(client, A, { publicComputer: true });
    expect(res.persistent).toBe(false);
    expect(opened).toEqual([{ file: profileDbFile(await profileKey(A)), persistent: false }]);
    await fill(client);
    await client.signOut();
    expect(files.size).toBe(0);
    expect(await keyStore.load(await profileKey(A))).toBeNull();
    expect((await openSessionStore(client, A, { publicComputer: true })).outcome).toBe('fresh');
    expect(await client.call('search', 'kirmizi')).toEqual([]);
  });

  it('a normal session opens the persistent store', async () => {
    const { client, files, opened, keyStore } = await setup();
    const res = await openSessionStore(client, A, { publicComputer: false });
    expect(res.persistent).toBe(true);
    expect(opened).toEqual([{ file: profileDbFile(await profileKey(A)), persistent: true }]);
    await fill(client);
    expect(files.size).toBe(1);
    expect(await keyStore.load(await profileKey(A))).not.toBeNull();
  });

  it('no production code outside the store layer opens the store except through openSessionStore', () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => {
      const f = join(d, n);
      return statSync(f).isDirectory() ? walk(f) : /\.tsx?$/.test(n) ? [f] : [];
    });
    const offenders = walk(src)
      .filter((f) => !relative(src, f).startsWith(`store${sep}`))
      .filter((f) => /\.open\([^)]*\bpersistent\s*:/.test(readFileSync(f, 'utf8')) || /\bop:\s*'open'/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(src, f));
    expect(offenders).toEqual([]);
  });
});
