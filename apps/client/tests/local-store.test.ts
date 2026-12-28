// SPDX-License-Identifier: AGPL-3.0-only
// P6.01 acceptance: LocalStore (ADR-0002) on the official SQLite WASM + FTS5 build — encrypted rows and hashed
// index (no mail word in the file), Turkish/CJK search, one store and one key pair per instance + organization,
// transactional purge with crypto-erase, wipe on lost/mismatched keys, revision ordering, keyset paging.
import { describe, expect, it } from 'vitest';
import { MAX_CACHED_HTML_BYTES } from '../src/store/bodyCache';
import { generateLocalKeys, unseal } from '../src/store/crypto';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore, ProfileMismatchError, StoreClosedError } from '../src/store/localStore';
import { DATA_TABLES } from '../src/store/migrations';
import { InvalidProfileError, profileKey, type LocalProfile } from '../src/store/profile';
import type { SqlDb } from '../src/store/sql';
import { account, containsText, fileBytes, folder, memDb, message, wrapDb, type MemDb } from './store-support';
import { identitySetting, nameAskedSetting } from '../src/store/mailboxes';

const A: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const B: LocalProfile = { instanceId: 'https://other.example.net', organizationId: 'org-1' };

async function seeded(profile = A, keyStore = new MemoryKeyStore(), db?: MemDb) {
  const d = db ?? (await memDb());
  const store = await LocalStore.open({ db: d, profile, keyStore });
  await store.upsertAccount(account('acc-1'));
  await store.upsertFolders('acc-1', [folder('f-in', 'Gelen Kutusu', 'inbox'), folder('f-x', 'Projeler/Kırmızı')]);
  await store.upsertMessages('acc-1', [
    message('m1', '2026-12-01T10:00:00Z', ['f-in']),
    message('m2', '2026-12-02T10:00:00Z', ['f-in', 'f-x']),
    message('m3', '2026-12-03T10:00:00Z', ['f-x']),
  ]);
  await store.putEnvelope('m1', { sender: 'Ayşe Yılmaz', subject: 'KIRMIZI elbise faturası', snippet: 'Toplantı notları ektedir' },
    [{ role: 'from', address: 'ayse@example.com' }]);
  await store.putEnvelope('m2', { sender: 'Bob', subject: 'Quarterly invoice', snippet: 'Please see attached' });
  await store.putEnvelope('m3', { sender: '山田', subject: '東京会議の議事録', snippet: '확인 부탁드립니다' });
  await store.putBody('m2', { kind: 'text', text: 'The meeting moved to İstanbul next week.' }, '2026-12-02T11:00:00Z');
  return { db: d, store, keyStore };
}

const ids = (rows: { messageId: string }[]) => rows.map((r) => r.messageId);
const count = (db: SqlDb, t: string) => Number(db.selectValue(`SELECT count(*) FROM ${t}`));

describe('LocalStore (P6.01)', () => {
  it('round-trips metadata, envelope, participants and body, decrypted on read', async () => {
    const { store } = await seeded();
    const m1 = await store.getMessage('m1');
    expect(m1?.envelope).toEqual({ sender: 'Ayşe Yılmaz', subject: 'KIRMIZI elbise faturası', snippet: 'Toplantı notları ektedir' });
    expect(m1?.folderIds).toEqual(['f-in']);
    expect(await store.getParticipants('m1')).toEqual([{ role: 'from', address: 'ayse@example.com' }]);
    expect((await store.getBody('m2'))?.text).toBe('The meeting moved to İstanbul next week.');
    expect(await store.getBody('m1')).toBeNull();
    expect((await store.listFolders('acc-1')).map((f) => f.name)).toEqual(['Gelen Kutusu', 'Projeler/Kırmızı']);
  });

  it('keeps no mail word in the database file: text is sealed, the index holds keyed hashes only', async () => {
    const { db, store } = await seeded();
    await store.setSetting('signature', 'Saygılarımla Ayşe');
    const bytes = await fileBytes(db);
    for (const probe of ['Ayşe', 'Yılmaz', 'KIRMIZI', 'kirmizi', 'faturas', 'Toplant', 'toplanti', 'Quarterly', 'invoice',
      'meeting', 'stanbul', 'istanbul', 'ayse@example.com', 'Gelen Kutusu', 'Projeler', 'Saygılarımla', '東京', '확인']) {
      expect(containsText(bytes, probe), probe).toBe(false);
    }
  });

  it('keeps the HTML of a body sealed beside its text, bound to its message and its field (P21.08, ADR-0034)', async () => {
    const { db, store } = await seeded();
    const html = '<table><tr><td>Gizemli çilek</td></tr></table>';
    const parts = [{ contentId: 'logo@kargo', partId: '2', type: 'image/png', size: 9 }];
    expect(await store.putBody('m1', { kind: 'html', text: 'Gizemli çilek', html, parts }, '2026-12-02T11:00:00Z')).toBe(true);
    expect(await store.getBody('m1')).toEqual({ kind: 'html', text: 'Gizemli çilek', html, parts });
    const bytes = await fileBytes(db);
    for (const probe of ['Gizemli', 'ilek', '<table', '<td>', 'logo@kargo', 'image/png']) expect(containsText(bytes, probe), probe).toBe(false);
    // the text is what is searched, never the markup
    expect(ids(await store.search('gizemli'))).toEqual(['m1']);
    expect(ids(await store.search('table'))).toEqual([]);
    db.exec("UPDATE body_cache SET html = body WHERE message = (SELECT id FROM messages WHERE message_id = 'm1')");
    await expect(store.getBody('m1')).rejects.toThrow();
  });

  it('keeps the header fields sealed with the body, for text too, counted and gone with it (P21.12, ADR-0034)', async () => {
    const { db, store } = await seeded();
    const headers = { fields: [{ name: 'X-Gizli', value: 'mx.ornek; dkim=pass' }, { name: 'X-Gizli', value: '' }], cut: true };
    expect(await store.putBody('m1', { kind: 'text', text: 'abc', headers }, '2026-12-02T11:00:00Z')).toBe(true);
    expect(await store.getBody('m1')).toEqual({ kind: 'text', text: 'abc', headers });
    const bytes = await fileBytes(db);
    for (const probe of ['X-Gizli', 'mx.ornek', 'dkim=pass']) expect(containsText(bytes, probe), probe).toBe(false);
    expect(ids(await store.search('gizli'))).toEqual([]);
    await store.putBody('m2', { kind: 'text', text: 'abc' }, '2026-12-02T11:00:00Z');
    const size = 6 + JSON.stringify(headers).length;
    expect(await store.listOfflineScopes()).toEqual([expect.objectContaining({ cachedBodies: 2, cachedBytes: size })]);
    // a later body without them does not keep the old ones
    await store.putBody('m1', { kind: 'text', text: 'abc' }, '2026-12-02T12:00:00Z');
    expect(await store.getBody('m1')).toEqual({ kind: 'text', text: 'abc' });
    await store.putBody('m1', { kind: 'text', text: 'abc', headers }, '2026-12-02T12:00:00Z');
    db.exec("UPDATE body_cache SET headers = body WHERE message = (SELECT id FROM messages WHERE message_id = 'm1')");
    await expect(store.getBody('m1')).rejects.toThrow();
  });

  it('counts text and HTML, and narrowing the offline scope removes both (P21.08)', async () => {
    const { db, store } = await seeded();
    const text = 'çilek';
    const html = '<b>çilek</b>';
    await store.putBody('m1', { kind: 'html', text, html }, '2026-12-02T11:00:00Z');
    await store.putBody('m2', { kind: 'text', text: 'abc' }, '2026-12-02T11:00:00Z');
    const size = 6 + 13 + 3; // UTF-8 bytes: ç is two
    expect(await store.listOfflineScopes()).toEqual([expect.objectContaining({ cachedBodies: 2, cachedBytes: size })]);
    expect(await store.setOfflineScope('acc-1', 7, '2027-01-01T00:00:00Z')).toMatchObject({ purgedBodies: 2, purgedBytes: size });
    expect(count(db, 'body_cache')).toBe(0);
    expect(await store.getBody('m1')).toBeNull();
    // outside the scope nothing is stored
    expect(await store.putBody('m1', { kind: 'html', text, html }, '2027-01-01T00:00:00Z')).toBe(false);
    expect(count(db, 'body_cache')).toBe(0);
  });

  it('keeps only the text of HTML over the limit (P21.08)', async () => {
    const { store } = await seeded();
    const parts = [{ contentId: 'a', partId: '2', type: 'image/png', size: 9 }];
    const at = '2026-12-02T11:00:00Z';
    const exact = 'ç'.repeat(MAX_CACHED_HTML_BYTES / 2);
    await store.putBody('m1', { kind: 'html', text: 'x', html: exact }, at);
    expect((await store.getBody('m1'))?.html).toBe(exact);
    await store.putBody('m1', { kind: 'html', text: 'kısa', html: `${exact}a`, parts }, at);
    expect(await store.getBody('m1')).toEqual({ kind: 'html', text: 'kısa' });
  });

  it('does not keep the body of a message it does not hold, and does not fail (P21.03)', async () => {
    const { db, store } = await seeded();
    const before = count(db, 'body_cache');
    expect(await store.putBody('m-unknown', { kind: 'text', text: 'Eski fatura' }, '2026-12-02T11:00:00Z')).toBe(false);
    expect(count(db, 'body_cache')).toBe(before);
    expect(await store.getBody('m-unknown')).toBeNull();
    expect(ids(await store.search('eski'))).toEqual([]);
  });

  it('searches with the ADR-0002 tokenizer: Turkish case/diacritic folding, CJK substrings, body text', async () => {
    const { store } = await seeded();
    expect(ids(await store.search('kırmızı'))).toEqual(['m1']);
    expect(ids(await store.search('kirmizi FATURASI'))).toEqual(['m1']);
    expect(ids(await store.search('toplanti notlari'))).toEqual(['m1']);
    expect(ids(await store.search('istanbul'))).toEqual(['m2']);
    expect(ids(await store.search('ISTANBUL'))).toEqual(['m2']);
    expect(ids(await store.search('会議'))).toEqual(['m3']);
    expect(ids(await store.search('확인'))).toEqual(['m3']);
    expect(ids(await store.search('invoice', { accountId: 'acc-other' }))).toEqual([]);
    expect(await store.search('   ')).toEqual([]);
    expect(await store.search('" OR NEAR(* ')).toEqual([]);
  });

  it('binds a sealed blob to its row: copied to another row it does not decrypt', async () => {
    const { db, store } = await seeded();
    db.exec("UPDATE messages SET envelope = (SELECT envelope FROM messages WHERE message_id = 'm1') WHERE message_id = 'm2'");
    await expect(store.getMessage('m2')).rejects.toThrow();
    expect((await store.getMessage('m1'))?.envelope?.sender).toBe('Ayşe Yılmaz');
  });

  it('pages newest first by keyset, filters by folder and clamps the page size', async () => {
    const { store } = await seeded();
    const first = await store.listMessages({ accountId: 'acc-1', limit: 2 });
    expect(ids(first)).toEqual(['m3', 'm2']);
    const last = first[first.length - 1];
    if (!last) throw new Error('empty first page');
    const rest = await store.listMessages({ accountId: 'acc-1', limit: 2, before: { receivedAt: last.receivedAt, messageId: last.messageId } });
    expect(ids(rest)).toEqual(['m1']);
    expect(ids(await store.listMessages({ accountId: 'acc-1', folderId: 'f-x' }))).toEqual(['m3', 'm2']);
    expect(ids(await store.listMessages({ accountId: 'acc-1', limit: 0 }))).toEqual(['m3']);
  });

  it('ignores an older revision of a message and keeps its cached envelope on a newer one', async () => {
    const { store } = await seeded();
    await store.upsertMessages('acc-1', [message('m1', '2026-12-01T10:00:00Z', ['f-in'], { revision: 5, flags: { seen: true, flagged: true, answered: false, draft: false } })]);
    await store.upsertMessages('acc-1', [message('m1', '2026-12-01T10:00:00Z', ['f-x'], { revision: 4 })]);
    const m1 = await store.getMessage('m1');
    expect(m1?.revision).toBe(5);
    expect(m1?.flags.seen).toBe(true);
    expect(m1?.folderIds).toEqual(['f-in']);
    expect(m1?.envelope?.sender).toBe('Ayşe Yılmaz');
  });

  it('never writes a message or folder location across accounts', async () => {
    const { store } = await seeded();
    await store.upsertAccount(account('acc-2'));
    await store.upsertMessages('acc-2', [message('m1', '2026-12-09T10:00:00Z', ['f-in'], { revision: 9 }), message('m9', '2026-12-09T10:00:00Z', ['f-in'])]);
    expect((await store.getMessage('m1'))?.accountId).toBe('acc-1');
    expect((await store.getMessage('m9'))?.folderIds).toEqual([]);
  });

  it('removes messages together with their index entries', async () => {
    const { db, store } = await seeded();
    await store.removeMessages(['m2', 'missing']);
    expect(await store.getMessage('m2')).toBeNull();
    expect(await store.search('invoice')).toEqual([]);
    expect(count(db, 'body_cache')).toBe(0);
  });

  it('keeps one store and one key pair per instance + organization (E03)', async () => {
    const keyStore = new MemoryKeyStore();
    const { db } = await seeded(A, keyStore);
    await expect(LocalStore.open({ db, profile: B, keyStore })).rejects.toThrow(ProfileMismatchError);
    await expect(LocalStore.open({ db, profile: { ...A, organizationId: 'org-2' }, keyStore })).rejects.toThrow(ProfileMismatchError);
    const kA = await profileKey(A);
    const kB = await profileKey(B);
    expect(kA).not.toBe(kB);
    expect(kA).toMatch(/^p-[0-9a-f]{32}$/);
    expect(await profileKey({ instanceId: 'a:b', organizationId: 'c' })).not.toBe(await profileKey({ instanceId: 'a', organizationId: 'b:c' }));
    const other = await LocalStore.open({ db: await memDb(), profile: B, keyStore });
    expect(await other.search('kırmızı')).toEqual([]);
    expect(await keyStore.load(kA)).not.toBe(await keyStore.load(kB));
    await expect(profileKey({ instanceId: ' ', organizationId: 'o' })).rejects.toThrow(InvalidProfileError);
    await expect(profileKey({ instanceId: 'i', organizationId: '' })).rejects.toThrow(InvalidProfileError);
  });

  it('reopens with the same keys and reuses the cache', async () => {
    const keyStore = new MemoryKeyStore();
    const { db, store } = await seeded(A, keyStore);
    expect(store.outcome).toBe('fresh');
    const again = await LocalStore.open({ db, profile: A, keyStore });
    expect(again.outcome).toBe('reused');
    expect(ids(await again.search('kirmizi'))).toEqual(['m1']);
  });

  it('wipes the cache on open when the keys are gone or do not match, instead of half-reading it', async () => {
    const keyStore = new MemoryKeyStore();
    const { db } = await seeded(A, keyStore);
    await keyStore.drop(await profileKey(A));
    const lost = await LocalStore.open({ db, profile: A, keyStore });
    expect(lost.outcome).toBe('wiped_keys_missing');
    expect(count(db, 'messages')).toBe(0);

    const k2 = new MemoryKeyStore();
    const { db: db2 } = await seeded(A, k2);
    const foreign = new MemoryKeyStore();
    await foreign.save(await profileKey(A), await generateLocalKeys());
    const wrong = await LocalStore.open({ db: db2, profile: A, keyStore: foreign });
    expect(wrong.outcome).toBe('wiped_keys_mismatch');
    expect(count(db2, 'messages')).toBe(0);
    expect(await wrong.search('kirmizi')).toEqual([]);
  });

  it('purges everything in one transaction, then crypto-erases by key rotation', async () => {
    const keyStore = new MemoryKeyStore();
    const { db, store } = await seeded(A, keyStore);
    const key = await profileKey(A);
    const oldKeys = await keyStore.load(key);
    const oldBlob = db.selectValue("SELECT envelope FROM messages WHERE message_id = 'm1'") as Uint8Array;
    await store.purgeAll();
    for (const t of DATA_TABLES) if (t !== 'settings' && t !== 'fts_messages') expect(count(db, t), t).toBe(0);
    expect(await store.search('kirmizi')).toEqual([]);
    const newKeys = await keyStore.load(key);
    if (!newKeys) throw new Error('no keys after purge');
    expect(newKeys).not.toBe(oldKeys);
    await expect(unseal(newKeys, 'messages:m1', oldBlob)).rejects.toThrow();
    await store.upsertAccount(account('acc-1'));
    await store.upsertMessages('acc-1', [message('n1', '2026-12-09T10:00:00Z', [])]);
    await store.putEnvelope('n1', { sender: 'x', subject: 'yeni', snippet: '' });
    expect(ids(await store.search('yeni'))).toEqual(['n1']);
  });

  it('keeps every row when a purge fails half way (transactional)', async () => {
    const keyStore = new MemoryKeyStore();
    const real = await memDb();
    let failOn: string | null = null;
    const flaky = wrapDb(real, {
      exec(sql, opts) {
        if (failOn && sql.includes(failOn)) throw new Error('disk I/O error (injected)');
        return opts ? real.exec(sql, opts) : real.exec(sql);
      },
    });
    const { store } = await seeded(A, keyStore, flaky);
    const before = await keyStore.load(await profileKey(A));
    failOn = 'DELETE FROM folders';
    await expect(store.purgeAll()).rejects.toThrow(/injected/);
    failOn = null;
    expect(count(real, 'messages')).toBe(3);
    expect(count(real, 'body_cache')).toBe(1);
    expect(await keyStore.load(await profileKey(A))).toBe(before);
    expect(ids(await store.search('kirmizi'))).toEqual(['m1']);
  });

  it('purges one account and its index entries, leaving the other account', async () => {
    const { db, store } = await seeded();
    await store.upsertAccount(account('acc-2'));
    await store.upsertMessages('acc-2', [message('z1', '2026-12-04T10:00:00Z', [])]);
    await store.putEnvelope('z1', { sender: 'Zed', subject: 'invoice two', snippet: '' });
    for (const id of ['acc-1', 'acc-2']) await store.setSetting(identitySetting(id), { address: `${id}@example.org` });
    await store.setSetting(nameAskedSetting('acc-1'), true);
    await store.purgeAccount('acc-1');
    expect(ids(await store.search('invoice'))).toEqual(['z1']);
    // its own address goes with it (P21.07)
    expect(await store.getSetting(identitySetting('acc-1'))).toBeNull();
    expect(await store.getSetting(nameAskedSetting('acc-1'))).toBeNull();
    expect(await store.getSetting(identitySetting('acc-2'))).toEqual({ address: 'acc-2@example.org' });
    expect(count(db, 'folders')).toBe(0);
    expect(count(db, 'messages')).toBe(1);
  });

  it('takes over the account list: tells what changed, hides an unlisted account and keeps its data (P20.05b)', async () => {
    const { store } = await seeded();
    const D = '01900000-0000-7000-8000-0000000de0b5';
    await store.saveDraft({ draftId: D, accountId: 'acc-1', to: ['ayşe@örnek.tr'], cc: [], subject: 'Toplantı', body: 'Yarın' });
    const listed = async () => (await store.listAccounts()).map((a) => a.accountId);
    expect(await store.applyAccountList([account('acc-1')])).toBe(false); // nothing new
    expect(await store.applyAccountList([account('acc-1'), account('acc-2')])).toBe(true);
    expect(await listed()).toEqual(['acc-1', 'acc-2']);
    expect(await store.applyAccountList([{ ...account('acc-1', 2), connection_state: 'auth_required' }, account('acc-2')])).toBe(true);
    expect((await store.listAccounts())[0]?.connectionState).toBe('auth_required');
    // An older summary than the stored one changes nothing.
    expect(await store.applyAccountList([account('acc-1', 1), account('acc-2')])).toBe(false);
    // Gone from the list: hidden, but its mail and the unsent draft stay on the device.
    expect(await store.applyAccountList([account('acc-2')])).toBe(true);
    expect(await store.applyAccountList([account('acc-2')])).toBe(false);
    expect(await listed()).toEqual(['acc-2']);
    expect((await store.getDraft(D))?.subject).toBe('Toplantı');
    // Listed again with the revision the store holds: back with its mail.
    expect(await store.applyAccountList([{ ...account('acc-1', 2), connection_state: 'auth_required' }, account('acc-2')])).toBe(true);
    expect(await listed()).toEqual(['acc-1', 'acc-2']);
    expect(await store.getMessage('m1')).not.toBeNull();
    expect(await store.applyAccountList([])).toBe(true);
    expect(await listed()).toEqual([]);
  });

  it('signs out by default with delete: rows and keys gone, store closed', async () => {
    const keyStore = new MemoryKeyStore();
    const { db, store } = await seeded(A, keyStore);
    const raw = db.raw as { exec(s: string): unknown; selectValue(s: string): unknown; isOpen(): boolean };
    await store.signOut();
    expect(raw.isOpen()).toBe(false);
    expect(await keyStore.load(await profileKey(A))).toBeNull();
    await expect(store.listMessages({ accountId: 'acc-1' })).rejects.toThrow(StoreClosedError);
  });

  it('keeps file and keys on "keep locked offline archive" sign-out', async () => {
    const keyStore = new MemoryKeyStore();
    const real = await memDb();
    const keepOpen = wrapDb(real, { close: () => undefined /* the file stays */ });
    const { store } = await seeded(A, keyStore, keepOpen);
    await store.signOut('keep_locked_archive');
    const back = await LocalStore.open({ db: keepOpen, profile: A, keyStore });
    expect(back.outcome).toBe('reused');
    expect(ids(await back.search('kirmizi'))).toEqual(['m1']);
  });

  it('seals user settings and reserves internal keys', async () => {
    const { store } = await seeded();
    await store.setSetting('cacheScope', { 'acc-1': 30 });
    expect(await store.getSetting('cacheScope')).toEqual({ 'acc-1': 30 });
    expect(await store.getSetting('missing')).toBeNull();
    await expect(store.setSetting('_profile', 'x')).rejects.toThrow(/reserved/);
    expect(await store.getSetting('_canary')).toBeNull();
    await store.setCursor('acc-1', 'cur-1', '2026-12-09T00:00:00Z');
    expect(await store.getCursor('acc-1')).toBe('cur-1');
    expect(await store.getCursor('acc-x')).toBeNull();
  });
});
