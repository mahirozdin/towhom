// SPDX-License-Identifier: AGPL-3.0-only
// P6.01 acceptance: client SQLite schema (blueprint §9.5) and its migrations — fresh install, idempotent reopen,
// upgrade keeps data, a failing step rolls back whole, a newer database is refused, the list must be contiguous.
import { describe, expect, it } from 'vitest';
import { MIGRATIONS, migrate, schemaVersion, StoreSchemaTooNewError, type Migration } from '../src/store/migrations';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import { wakeActionsTx } from '../src/store/outboxApply';
import { type MailStoreCaller, cachedBody, fetchBody } from '../src/store/mailbox';
import { account, folder, memDb, message } from './store-support';

// docs/architecture/data-model.md#client-sqlite-schema (blueprint §9.5)
const SCHEMA_TABLES = ['accounts', 'folders', 'messages', 'message_locations', 'threads', 'participants', 'body_cache',
  'attachment_cache', 'classifications', 'smart_boxes', 'user_overrides', 'sync_cursors', 'pending_actions',
  'local_drafts', 'settings', 'fts_messages',
  // P6.04 sync engine state
  'sync_events',
  // P6.05 outbox message refs and optimistic projection
  'pending_action_messages', 'message_overlay', 'overlay_locations',
  // P11.08 attachment explorer and correspondents
  'attachments', 'correspondents', 'message_correspondents',
  // P11.09 offline scope and sync health
  'offline_scopes', 'sync_health',
  // P10.06 Screener sender choices
  'screener_senders',
  // P22.16 the end of an Undo Send window, P23.18 a draft save on its way
  'send_holds', 'draft_saves',
  // P25.05 the user's own folders, the places of messages in them, the queue
  'user_folders', 'folder_placements', 'pending_folder_ops',
  // P25.06 what their filters match, how far the scan is, what is to be tested again
  'folder_matches', 'folder_scans', 'folder_dirty'];

// v25 and v26, for the tests that go back to an older version
const FOLDERS = ['folder_matches', 'folder_scans', 'folder_dirty', 'user_folders', 'folder_placements', 'pending_folder_ops'];
const NO_TRIGGER = 'DROP TRIGGER messages_facts_changed';
const tables = (db: Awaited<ReturnType<typeof memDb>>) =>
  db.selectArrays("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'fts_messages_%'").map((r) => String(r[0]));

describe('local store migrations (P6.01)', () => {
  it('creates every §9.5 table on a fresh database and records the version', async () => {
    const db = await memDb();
    expect(migrate(db)).toEqual({ from: 0, to: MIGRATIONS.length });
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(tables(db).sort()).toEqual([...SCHEMA_TABLES].sort());
  });

  it('builds the FTS index contentless (no copy of the text) with the ADR-0002 tokenizer setting', async () => {
    const db = await memDb();
    migrate(db);
    const sql = String(db.selectValue("SELECT sql FROM sqlite_schema WHERE name = 'fts_messages'"));
    expect(sql).toContain("content=''");
    expect(sql).toContain('contentless_delete=1');
    expect(sql).toContain('remove_diacritics 0');
  });

  it('is idempotent: reopening a current database runs nothing and keeps rows', async () => {
    const db = await memDb();
    migrate(db);
    db.exec("INSERT INTO accounts (account_id, kind, protocol, provider_preset, connection_state, revision) VALUES ('a1', 'personal', 'imap', 'generic', 'connected', 1)");
    expect(migrate(db)).toEqual({ from: MIGRATIONS.length, to: MIGRATIONS.length });
    expect(db.selectValue('SELECT count(*) FROM accounts')).toBe(1);
  });

  it('upgrades an older database step by step and keeps its data', async () => {
    const db = await memDb();
    migrate(db);
    db.exec("INSERT INTO accounts (account_id, kind, protocol, provider_preset, connection_state, revision) VALUES ('a1', 'personal', 'imap', 'generic', 'connected', 7)");
    const next: Migration = { version: MIGRATIONS.length + 1, name: 'test: add column', sql: 'ALTER TABLE accounts ADD COLUMN color TEXT' };
    expect(migrate(db, [...MIGRATIONS, next])).toEqual({ from: MIGRATIONS.length, to: MIGRATIONS.length + 1 });
    expect(db.selectArrays('SELECT account_id, revision, color FROM accounts')).toEqual([['a1', 7, null]]);
  });

  it('rolls a failing migration back whole: version and schema stay at the previous step', async () => {
    const db = await memDb();
    migrate(db);
    const bad: Migration = {
      version: MIGRATIONS.length + 1, name: 'test: fails half way',
      sql: 'CREATE TABLE half_done (x INTEGER); INSERT INTO no_such_table VALUES (1);',
    };
    expect(() => migrate(db, [...MIGRATIONS, bad])).toThrow();
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(tables(db)).not.toContain('half_done');
  });

  it('refuses a database written by a newer build (the cache is rebuilt instead)', async () => {
    const db = await memDb();
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 3}`);
    expect(() => migrate(db)).toThrow(StoreSchemaTooNewError);
  });

  it('v13 keeps the envelopes of the previous version complete: nothing is downloaded again (P20.08)', async () => {
    const db = await memDb();
    migrate(db, MIGRATIONS.slice(0, 12));
    db.exec(`INSERT INTO accounts (account_id, kind, protocol, provider_preset, connection_state, revision) VALUES ('a1', 'personal', 'imap', 'generic', 'connected', 1);
      INSERT INTO threads (thread_id, account_id, last_received_at) VALUES ('t1', 'a1', '2026-12-01T00:00:00Z');`);
    const add = (id: string, envelope: string) => db.exec(`INSERT INTO messages (message_id, account_id, thread_id, received_at, seen, flagged, answered, draft, size, revision, envelope)
      VALUES ('${id}', 'a1', 't1', '2026-12-01T00:00:00Z', 0, 0, 0, 0, 100, 1, ${envelope})`);
    add('full', "X'0102'");
    add('none', 'NULL');
    expect(migrate(db)).toEqual({ from: 12, to: MIGRATIONS.length });
    // 0 none, 1 headers, 2 complete, 3 preview unavailable
    expect(db.selectArrays('SELECT message_id, envelope_state FROM messages ORDER BY message_id')).toEqual([['full', 2], ['none', 0]]);
    expect(db.selectValue("SELECT hex(envelope) FROM messages WHERE message_id = 'full'")).toBe('0102');
  });

  it('v15 opens the bodies of the previous version as text of an unknown kind; one fetch replaces them (P21.08)', async () => {
    const db = await memDb();
    const keyStore = new MemoryKeyStore();
    const profile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
    const before = await LocalStore.open({ db, profile, keyStore });
    await before.upsertAccount(account('a1'));
    await before.upsertMessages('a1', [message('m1', '2026-12-01T10:00:00Z', [])]);
    await before.putBody('m1', { kind: 'text', text: 'Fatura ₺120' }, '2026-12-01T11:00:00Z');
    // back to the schema of v14
    for (const c of ['kind', 'html', 'parts', 'headers']) db.exec(`ALTER TABLE body_cache DROP COLUMN ${c}`);
    db.exec('ALTER TABLE sync_cursors DROP COLUMN notify_since');
    db.exec(NO_TRIGGER);
    for (const t of ['send_holds', 'draft_saves', ...FOLDERS]) db.exec(`DROP TABLE ${t}`);
    db.exec('ALTER TABLE pending_actions DROP COLUMN also_folder_ids');
    db.exec('ALTER TABLE pending_actions DROP COLUMN from_folder_id');
    db.exec('ALTER TABLE folders DROP COLUMN path');
    for (const c of ['confirmed_at', 'pause_until']) db.exec(`ALTER TABLE pending_actions DROP COLUMN ${c}`);
    db.exec('PRAGMA user_version = 14');
    const store = await LocalStore.open({ db, profile, keyStore });
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(await store.getBody('m1')).toEqual({ kind: null, text: 'Fatura ₺120' });
    const caller = { call: (method: string, ...args: never[]) => (store as unknown as Record<string, (...a: never[]) => Promise<unknown>>)[method]?.(...args) } as unknown as MailStoreCaller;
    expect(await cachedBody(caller, 'm1')).toEqual({ body: { kind: 'text', content: 'Fatura ₺120' }, textOnly: 'unknown' });
    const html = '<table><tr><td>Fatura</td></tr></table>';
    await fetchBody(caller, async () => ({ kind: 'html', content: html }), { accountId: 'a1', messageId: 'm1' });
    expect(await cachedBody(caller, 'm1')).toEqual({ body: { kind: 'html', content: html }, textOnly: null });
  });

  it('v16: a mailbox that was complete starts to announce new mail now, one in its first snapshot not yet (P21.09)', async () => {
    const db = await memDb();
    migrate(db, MIGRATIONS.slice(0, 15));
    db.exec(`INSERT INTO accounts (account_id, kind, protocol, provider_preset, connection_state, revision) VALUES
      ('live', 'personal', 'imap', 'generic', 'connected', 1), ('first', 'personal', 'imap', 'generic', 'connected', 1),
      ('again', 'personal', 'imap', 'generic', 'connected', 1)`);
    db.exec(`INSERT INTO sync_cursors (account_id, cursor, updated_at, phase, snapshot_gen) VALUES
      ('live', 'c', '2026-12-01T10:00:00Z', 'live', 1), ('first', 'c', '2026-12-01T10:00:00Z', 'snapshot', 1),
      ('again', 'c', '2026-12-01T10:00:00Z', 'snapshot', 2)`);
    migrate(db);
    const since = Object.fromEntries(db.selectArrays('SELECT account_id, notify_since FROM sync_cursors'));
    expect(since['first']).toBeNull();
    for (const id of ['live', 'again']) expect(Math.abs(Date.parse(String(since[id])) - Date.now())).toBeLessThan(60_000);
  });

  it('v17: a body kept before header fields were opens without them (P21.12)', async () => {
    const db = await memDb();
    const keyStore = new MemoryKeyStore();
    const profile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
    const before = await LocalStore.open({ db, profile, keyStore });
    await before.upsertAccount(account('a1'));
    await before.upsertMessages('a1', [message('m1', '2026-12-01T10:00:00Z', [])]);
    await before.putBody('m1', { kind: 'html', text: 'Fatura', html: '<p>Fatura</p>' }, '2026-12-01T11:00:00Z');
    db.exec('ALTER TABLE body_cache DROP COLUMN headers');
    db.exec(NO_TRIGGER);
    for (const t of ['send_holds', 'draft_saves', ...FOLDERS]) db.exec(`DROP TABLE ${t}`);
    db.exec('ALTER TABLE pending_actions DROP COLUMN also_folder_ids');
    db.exec('ALTER TABLE pending_actions DROP COLUMN from_folder_id');
    db.exec('ALTER TABLE folders DROP COLUMN path');
    for (const c of ['confirmed_at', 'pause_until']) db.exec(`ALTER TABLE pending_actions DROP COLUMN ${c}`);
    db.exec('PRAGMA user_version = 16');
    const store = await LocalStore.open({ db, profile, keyStore });
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(await store.getBody('m1')).toEqual({ kind: 'html', text: 'Fatura', html: '<p>Fatura</p>' });
  });

  it('v18: a send held before this version keeps its time, its text and its key (P22.16)', async () => {
    const db = await memDb();
    const keyStore = new MemoryKeyStore();
    const profile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
    const draftId = '00000000-0000-7000-8000-000000000001';
    const before = await LocalStore.open({ db, profile, keyStore });
    await before.upsertAccount(account('a1'));
    await before.saveDraft({ draftId, accountId: 'a1', to: ['bora@client.example'], cc: [], subject: 'Teklif', body: 'Ekte' });
    const { sendKey, sendAfter } = await before.queueSend(draftId, '2030-01-07T09:00:00.000Z', 10_000);
    await before.recordDraftProvider(draftId, { revision: 1, saved: 1 }); // the sealed draft holds the time, as it did
    db.exec(NO_TRIGGER);
    for (const t of ['send_holds', 'draft_saves', ...FOLDERS]) db.exec(`DROP TABLE ${t}`);
    db.exec('ALTER TABLE pending_actions DROP COLUMN also_folder_ids');
    db.exec('ALTER TABLE pending_actions DROP COLUMN from_folder_id');
    db.exec('ALTER TABLE folders DROP COLUMN path');
    for (const c of ['confirmed_at', 'pause_until']) db.exec(`ALTER TABLE pending_actions DROP COLUMN ${c}`);
    db.exec('PRAGMA user_version = 17');
    const store = await LocalStore.open({ db, profile, keyStore });
    expect(sendAfter).toBe('2030-01-07T09:00:10.000Z');
    expect(await store.getDraft(draftId)).toMatchObject({ status: 'pending_send', subject: 'Teklif', sendKey, sendAfter });
  });

  it('v22: a pause the server asked for before this version stays, a backoff does not become one (P22.39)', async () => {
    const db = await memDb();
    migrate(db, MIGRATIONS.slice(0, 21));
    db.exec(`INSERT INTO accounts (account_id, kind, protocol, provider_preset, connection_state, revision) VALUES
      ('asked', 'personal', 'imap', 'generic', 'connected', 1), ('backoff', 'personal', 'imap', 'generic', 'connected', 1)`);
    db.exec(`INSERT INTO pending_actions (action_id, account_id, seq, kind, state, idempotency_key, attempts, not_before, throttled, payload, created_at, updated_at) VALUES
      ('p1', 'asked', 1, 'archive', 'RETRY_WAIT', 'p1', 0, '2026-12-28T10:05:00.000Z', 1, x'01', '2026-12-28T10:00:00.000Z', '2026-12-28T10:00:00.000Z'),
      ('p2', 'backoff', 1, 'archive', 'RETRY_WAIT', 'p2', 0, '2026-12-28T10:05:00.000Z', 0, x'01', '2026-12-28T10:00:00.000Z', '2026-12-28T10:00:00.000Z')`);
    migrate(db);
    const now = '2026-12-28T10:01:00.000Z';
    expect([wakeActionsTx(db, 'asked', now), wakeActionsTx(db, 'backoff', now)]).toEqual([0, 1]);
    expect(db.selectArrays('SELECT action_id, not_before FROM pending_actions ORDER BY action_id'))
      .toEqual([['p1', '2026-12-28T10:05:00.000Z'], ['p2', null]]);
  });

  it('v24: folders stay readable without a path, and every mailbox is read once more, because an older app ignored it (P24.02)', async () => {
    const db = await memDb();
    const keyStore = new MemoryKeyStore();
    const profile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
    const before = await LocalStore.open({ db, profile, keyStore });
    for (const id of ['live', 'first']) await before.upsertAccount(account(id));
    await before.upsertFolders('live', [folder('f', 'Fatura')]);
    await before.upsertMessages('live', [message('m1', '2026-12-01T10:00:00Z', ['f'])]);
    await before.putBody('m1', { kind: 'text', text: 'Fatura ₺120' }, '2026-12-01T11:00:00Z');
    db.exec(`INSERT INTO sync_cursors (account_id, cursor, updated_at, phase, last_seq, snapshot_gen, snapshot_token) VALUES
      ('live', 'c1', '2026-12-01T10:00:00Z', 'live', 7, 1, NULL), ('first', 'c2', '2026-12-01T10:00:00Z', 'snapshot', NULL, 1, 'page-2')`);
    db.exec('ALTER TABLE folders DROP COLUMN path');
    db.exec(NO_TRIGGER);
    for (const t of FOLDERS) db.exec(`DROP TABLE ${t}`);
    db.exec('PRAGMA user_version = 23');
    const store = await LocalStore.open({ db, profile, keyStore });
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    const [f] = await store.listMailboxFolders();
    expect(f).toMatchObject({ folderId: 'f', name: 'Fatura', total: 1 });
    expect(f).not.toHaveProperty('path');
    expect(await store.getBody('m1')).toEqual({ kind: 'text', text: 'Fatura ₺120' });
    // the folders come with the first page only, so an interrupted first snapshot begins again and stays a first one
    expect(await store.getSyncState('live')).toMatchObject({ phase: 'resync', snapshotToken: null });
    expect(await store.getSyncState('first')).toMatchObject({ phase: 'snapshot', snapshotToken: null });
  });

  it('rejects a migration list with a gap or a duplicate version', async () => {
    const db = await memDb();
    const gap: Migration[] = [{ version: 1, name: 'a', sql: 'SELECT 1' }, { version: 3, name: 'c', sql: 'SELECT 1' }];
    expect(() => migrate(db, gap)).toThrow(/not contiguous/);
    expect(schemaVersion(db)).toBe(0);
  });
});
