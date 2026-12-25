// SPDX-License-Identifier: AGPL-3.0-only
// P11.07 acceptance — UX-05 search (docs/product/ux.md: "Local full-text; date, from/to, subject, attachment, account,
// folder, unread filters; local results first; coverage indicator; server-side provider search fallback";
// docs/architecture/sync.md: "Turkish casing and diacritics (ı/İ, ş, ğ, ç, ö, ü) and CJK tokenization are
// release-tested … Missing date ranges or mailboxes are completed by server-side provider search. Every result set
// states its coverage"; E12 Turkish/English search tokenization). Expected values come from those sentences:
//   * Turkish: any casing of ı/I/i/İ finds the same word, ş ğ ç ö ü match their plain letters both ways;
//   * CJK: a word inside an unsegmented Han/kana/Hangul run is found; a different kana is not the same letter;
//   * each filter narrows exactly as named (from = sender, to = recipients, subject = subject only, dates are a
//     half-open range, unread follows the optimistic flag, attachment, mailbox, folder); disabled mailboxes never;
//   * coverage per mailbox; local results first, the server only for the mailboxes the device cannot fully answer,
//     server hits deduplicated, limited to the asked mailboxes; unavailable/failed server says so.
import { describe, expect, it, vi } from 'vitest';
import { MailSearch, serverOnly, ServerSearchUnavailableError, type ServerSearchSource, type SearchView } from '../src/features/mail/mailSearch';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore, type StoredMessage } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { LocalProfile } from '../src/store/profile';
import { checkSearchQuery, SearchQueryInvalid, type SearchQuery } from '../src/store/search';
import { account, folder, memDb, message, type MemDb } from './store-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const ids = (rows: readonly { messageId: string }[]) => rows.map((m) => m.messageId);
const seen = { seen: true, flagged: false, answered: false, draft: false };

/**
 * acc-tr (live): t1..t6, acc-en (live): e1..e3, acc-off (disabled): x1.
 *   t1 2026-11-03 Ayşe Yılmaz → mehmet@ornek.com.tr  "IŞIK faturası"   body: "Çağrı merkezi İSTANBUL şubesi"  attachment
 *   t2 2026-11-10 Mehmet Öztürk → ayse@ornek.com.tr  "Toplantı"         snippet: "ışık ayarları" (seen)
 *   t3 2026-11-20 Şükrü Güneş → ekip@ornek.com.tr    "Gözlük siparişi" body: "istanbul deposundan" folder Arşiv
 *   t4 2026-12-01 山田太郎 → tanaka@example.jp        "東京会議の議事録" snippet: "확인 부탁드립니다"
 *   t5 2026-12-02 カタログ <cat@example.jp>           "ガイド"
 *   t6 2026-12-03 Can Demir → ayse@ornek.com.tr cc bob@example.com  "Re: Toplantı"   no attachment
 *   e1 2026-11-15 Bob <bob@example.com> → ayse@ornek.com.tr  "Invoice for October" body: "The invoice is attached" attachment
 *   e2 2026-11-30 Alice → bob@example.com "Lunch"        (seen)
 *   e3 2026-12-04 Newsletter → list@example.com "Weekly invoice digest"
 *   x1 (disabled mailbox) "IŞIK faturası"
 * Attachment flag: acc-en every message states it; acc-tr t3, t4, t5 envelopes do not (has_attachments unknown).
 */
async function fixture(db?: MemDb, keyStore = new MemoryKeyStore()) {
  const store = await LocalStore.open({ db: db ?? (await memDb()), profile: P, keyStore });
  await store.upsertAccount(account('acc-tr'));
  await store.upsertAccount(account('acc-en'));
  await store.upsertAccount({ ...account('acc-off'), connection_state: 'disabled' });
  await store.upsertFolders('acc-tr', [folder('tr-in', 'Gelen Kutusu', 'inbox'), folder('tr-ar', 'Arşiv', 'archive')]);
  await store.upsertFolders('acc-en', [folder('en-in', 'INBOX', 'inbox')]);
  await store.upsertFolders('acc-off', [folder('off-in', 'INBOX', 'inbox')]);
  await store.upsertMessages('acc-tr', [
    message('t1', '2026-11-03T09:00:00Z', ['tr-in']), message('t2', '2026-11-10T09:00:00Z', ['tr-in'], { flags: seen }),
    message('t3', '2026-11-20T09:00:00Z', ['tr-ar']), message('t4', '2026-12-01T00:00:00Z', ['tr-in']),
    message('t5', '2026-12-02T09:00:00Z', ['tr-in']), message('t6', '2026-12-03T09:00:00Z', ['tr-in']),
  ]);
  await store.upsertMessages('acc-en', [
    message('e1', '2026-11-15T09:00:00Z', ['en-in']), message('e2', '2026-11-30T09:00:00Z', ['en-in'], { flags: seen }),
    message('e3', '2026-12-04T09:00:00Z', ['en-in']),
  ]);
  await store.upsertMessages('acc-off', [message('x1', '2026-12-05T09:00:00Z', ['off-in'])]);
  await store.putEnvelope('t1', { sender: 'Ayşe Yılmaz', subject: 'IŞIK faturası', snippet: 'Ekte', hasAttachments: true },
    [{ role: 'from', address: 'ayse@ornek.com.tr' }, { role: 'to', address: 'mehmet@ornek.com.tr' }]);
  await store.putEnvelope('t2', { sender: 'Mehmet Öztürk', subject: 'Toplantı', snippet: 'ışık ayarları', hasAttachments: false },
    [{ role: 'from', address: 'mehmet@ornek.com.tr' }, { role: 'to', address: 'ayse@ornek.com.tr' }]);
  await store.putEnvelope('t3', { sender: 'Şükrü Güneş', subject: 'Gözlük siparişi', snippet: '' },
    [{ role: 'to', address: 'ekip@ornek.com.tr' }]);
  await store.putEnvelope('t4', { sender: '山田太郎', subject: '東京会議の議事録', snippet: '확인 부탁드립니다' },
    [{ role: 'to', address: 'tanaka@example.jp' }]);
  await store.putEnvelope('t5', { sender: 'カタログ <cat@example.jp>', subject: 'ガイド', snippet: '' });
  await store.putEnvelope('t6', { sender: 'Can Demir', subject: 'Re: Toplantı', snippet: '', hasAttachments: false },
    [{ role: 'to', address: 'ayse@ornek.com.tr' }, { role: 'cc', address: 'bob@example.com' }]);
  await store.putEnvelope('e1', { sender: 'Bob <bob@example.com>', subject: 'Invoice for October', snippet: '', hasAttachments: true },
    [{ role: 'from', address: 'bob@example.com' }, { role: 'to', address: 'ayse@ornek.com.tr' }]);
  await store.putEnvelope('e2', { sender: 'Alice', subject: 'Lunch', snippet: '', hasAttachments: false }, [{ role: 'to', address: 'bob@example.com' }]);
  await store.putEnvelope('e3', { sender: 'Newsletter', subject: 'Weekly invoice digest', snippet: '', hasAttachments: false }, [{ role: 'to', address: 'list@example.com' }]);
  await store.putEnvelope('x1', { sender: 'Ayşe Yılmaz', subject: 'IŞIK faturası', snippet: '' });
  await store.putBody('t1', { kind: 'text', text: 'Çağrı merkezi İSTANBUL şubesi' }, '2026-11-03T10:00:00Z');
  await store.putBody('t3', { kind: 'text', text: 'istanbul deposundan' }, '2026-11-20T10:00:00Z');
  await store.putBody('e1', { kind: 'text', text: 'The invoice is attached' }, '2026-11-15T10:00:00Z');
  for (const a of ['acc-tr', 'acc-en', 'acc-off']) await store.setCursor(a, 'c-1', '2026-12-09T00:00:00Z');
  return store;
}

const find = async (store: LocalStore, q: SearchQuery) => ids((await store.searchMail(q)).messages);

describe('search tokenization: Turkish casing/diacritics and CJK (E12)', () => {
  it('finds a Turkish word in any casing of ı/I/i/İ and with or without ş ğ ç ö ü', async () => {
    const store = await fixture();
    // t1 subject "IŞIK", t2 snippet "ışık": dotless and dotted forms fold together, newest first
    for (const q of ['ışık', 'IŞIK', 'Işık', 'isik', 'ISIK', 'İşik']) expect(await find(store, { text: q }), q).toEqual(['t2', 't1']);
    for (const q of ['çağrı', 'CAGRI', 'Çağri', 'cagri']) expect(await find(store, { text: q }), q).toEqual(['t1']);
    // "İSTANBUL" in t1's body, "istanbul" in t3's: one word
    expect(await find(store, { text: 'istanbul' })).toEqual(['t3', 't1']);
    expect(await find(store, { text: 'İstanbul' })).toEqual(['t3', 't1']);
    expect(await find(store, { text: 'gozluk' })).toEqual(['t3']);
    expect(await find(store, { text: 'ŞÜKRÜ' })).toEqual(['t3']);
    expect(await find(store, { text: 'ozturk' })).toEqual(['t2']);
    // every term must match
    expect(await find(store, { text: 'ışık faturası' })).toEqual(['t1']);
    expect(await find(store, { text: 'ışık lunch' })).toEqual([]);
  });

  it('finds CJK words inside unsegmented runs (Han, kana, Hangul) and keeps different kana apart', async () => {
    const store = await fixture();
    expect(await find(store, { text: '会議' })).toEqual(['t4']);
    expect(await find(store, { text: '東京' })).toEqual(['t4']);
    expect(await find(store, { text: '議事録' })).toEqual(['t4']);
    expect(await find(store, { text: '확인' })).toEqual(['t4']);
    expect(await find(store, { from: '山田' })).toEqual(['t4']);
    expect(await find(store, { text: 'ガイド' })).toEqual(['t5']);
    expect(await find(store, { text: 'カイド' })).toEqual([]); // カ ≠ ガ
    expect(await find(store, { text: '会京' })).toEqual([]); // characters present, not as a phrase
  });
});

describe('search filters (UX-05)', () => {
  it('from = sender name or From address, to = To/Cc/Bcc, subject = subject only', async () => {
    const store = await fixture();
    expect(await find(store, { from: 'ayşe' })).toEqual(['t1']); // x1 is in a disabled mailbox
    expect(await find(store, { from: 'ayse@ornek.com.tr' })).toEqual(['t1']);
    expect(await find(store, { from: 'bob' })).toEqual(['e1']);
    expect(await find(store, { to: 'ayse@ornek.com.tr' })).toEqual(['t6', 'e1', 't2']);
    expect(await find(store, { to: 'bob@example.com' })).toEqual(['t6', 'e2']); // cc counts, the From of e1 does not
    expect(await find(store, { subject: 'invoice' })).toEqual(['e3', 'e1']);
    expect(await find(store, { subject: 'attached' })).toEqual([]); // body word, not in a subject
    expect(await find(store, { text: 'attached' })).toEqual(['e1']);
    expect(await find(store, { subject: 'toplanti', to: 'bob' })).toEqual(['t6']);
    expect(await find(store, { from: 'toplantı' })).toEqual([]); // a subject word is not a sender
  });

  it('dates are a half-open range [after, before); unread follows the optimistic flag; attachment; mailbox; folder', async () => {
    const store = await fixture();
    expect(await find(store, { after: '2026-12-01T00:00:00Z' })).toEqual(['e3', 't6', 't5', 't4']);
    expect(await find(store, { before: '2026-12-01T00:00:00Z', from: 'bob' })).toEqual(['e1']);
    expect(await find(store, { after: '2026-11-10T00:00:00+03:00', before: '2026-11-20T09:00:00Z' })).toEqual(['e1', 't2']);
    expect(await find(store, { text: 'toplantı', unread: true })).toEqual(['t6']);
    expect(await find(store, { hasAttachment: true })).toEqual(['e1', 't1']);
    expect(await find(store, { text: 'invoice', accountId: 'acc-tr' })).toEqual([]);
    expect(await find(store, { text: 'istanbul', accountId: 'acc-tr', folderId: 'tr-ar' })).toEqual(['t3']);
    expect(await find(store, { unread: true, accountId: 'acc-en' })).toEqual(['e3', 'e1']);
    expect(await find(store, { accountId: 'acc-off', text: 'ışık' })).toEqual([]);
    // a pending "mark read" is what the user sees: e3 is no longer unread
    await store.enqueueAction({ accountId: 'acc-en', kind: 'set_read', value: true, messageIds: ['e3'] }, '2026-12-09T00:00:00Z');
    expect(await find(store, { unread: true, accountId: 'acc-en' })).toEqual(['e1']);
  });

  it('finds a Gmail message with four labels once, in the whole mailbox and in each label (P20.11)', async () => {
    const store = await fixture();
    await store.upsertAccount(account('acc-g'));
    const roles = [['g-in', 'inbox'], ['g-all', 'all'], ['g-imp', 'important'], ['g-l', undefined]] as const;
    await store.upsertFolders('acc-g', roles.map(([id, role]) => folder(id, id, role)));
    await store.upsertMessages('acc-g', [message('g1', '2026-12-05T09:00:00Z', roles.map(([id]) => id))]);
    await store.putEnvelope('g1', { sender: 'Ece', subject: 'Kira sözleşmesi', snippet: '' });
    expect(await find(store, { text: 'kira' })).toEqual(['g1']);
    for (const [folderId] of roles) expect(await find(store, { text: 'kira', accountId: 'acc-g', folderId })).toEqual(['g1']);
  });

  it('leaves out mail that is only in Spam or Trash, unless that folder or all of it is asked for (P21.03)', async () => {
    const store = await fixture();
    await store.upsertFolders('acc-tr', [folder('tr-junk', 'Spam', 'junk'), folder('tr-bin', 'Çöp', 'trash')]);
    const at = (d: number) => `2026-12-1${d}T09:00:00Z`;
    await store.upsertMessages('acc-tr', [
      message('s1', at(1), ['tr-junk']), message('s2', at(2), ['tr-bin']), message('s3', at(3), ['tr-junk', 'tr-bin']),
      message('s4', at(4), ['tr-in', 'tr-junk']), message('s5', at(5), []),
    ]);
    for (const id of ['s1', 's2', 's3', 's4', 's5']) await store.putEnvelope(id, { sender: 'Piyango', subject: 'Büyük ödül', snippet: '' });
    expect(await find(store, { text: 'ödül' })).toEqual(['s5', 's4']);
    expect(await find(store, { unread: true, after: at(0) })).toEqual(['s5', 's4']);
    expect(await find(store, { text: 'ödül', includeJunkTrash: true })).toEqual(['s5', 's4', 's3', 's2', 's1']);
    expect(await find(store, { text: 'ödül', accountId: 'acc-tr', folderId: 'tr-junk' })).toEqual(['s4', 's3', 's1']);
    // what an action just did counts at once, before the provider did it
    await store.enqueueAction({ accountId: 'acc-tr', kind: 'trash', messageIds: ['s4'] }, at(6));
    await store.enqueueAction({ accountId: 'acc-tr', kind: 'move', messageIds: ['s2'], targetFolderId: 'tr-in' }, at(6));
    expect(await find(store, { text: 'ödül' })).toEqual(['s5', 's2']);
    expect(checkSearchQuery({ text: 'x', accountId: 'a', folderId: 'f', includeJunkTrash: true })).toEqual({ text: 'x', accountId: 'a', folderId: 'f', limit: 50 });
  });

  it('says which hits of the server it holds, and shows those that fit the filters here (P21.03)', async () => {
    const store = await fixture();
    const asked = ['t2', 'nowhere', 't4', 'x1', 't4'];
    const of = async (q: SearchQuery) => {
      const r = await store.matchHeld(q, asked);
      return { held: [...r.held].sort(), rows: ids(r.messages) };
    };
    // held although the device could not match the text itself; x1 is in a disabled mailbox
    expect(await of({ text: 'yalnız gövdede' })).toEqual({ held: ['t2', 't4', 'x1'], rows: ['t4', 't2'] });
    expect(await of({ text: 'a', unread: true })).toEqual({ held: ['t2', 't4', 'x1'], rows: ['t4'] });
    // the server checked the attachment; here it may not be known yet
    expect(await of({ hasAttachment: true })).toEqual({ held: ['t2', 't4', 'x1'], rows: ['t4', 't2'] });
    expect(await store.matchHeld({ text: 'a' }, [])).toEqual({ held: [], messages: [] });
  });

  it('refuses empty and inconsistent queries; FTS syntax in user text is only text', async () => {
    const store = await fixture();
    const code = async (q: SearchQuery) => store.searchMail(q).then(() => 'ok', (e: unknown) => (e instanceof SearchQueryInvalid ? e.code : String(e)));
    expect(await code({})).toBe('empty');
    expect(await code({ text: '   ', from: '"*' })).toBe('empty');
    expect(await code({ after: '2026-12-02T00:00:00Z', before: '2026-12-01T00:00:00Z' })).toBe('bad_range');
    expect(await code({ after: '2026-12-01T00:00:00Z', before: '2026-12-01T00:00:00Z' })).toBe('bad_range');
    expect(await code({ after: '1 Dec 2026' })).toBe('bad_date');
    expect(await code({ before: '2026-13-01T00:00:00Z' })).toBe('bad_date');
    expect(await code({ folderId: 'tr-ar', text: 'x' })).toBe('folder_without_account');
    expect(await find(store, { text: '"ışık*' })).toEqual(['t2', 't1']); // quote and star are not syntax
    expect(await find(store, { text: 'ışık OR lunch' })).toEqual([]); // OR is a word that must match, not an operator
    expect(await find(store, { text: 'subject:invoice' })).toEqual([]); // no operator: "subject" is just a word
    expect(await find(store, { from: 'sender : bob' })).toEqual([]);
    expect(checkSearchQuery({ text: '  ışık  ', limit: 10_000 })).toEqual({ text: 'ışık', limit: 500 });
  });

  it('caps the result and says so', async () => {
    const store = await fixture();
    const r = await store.searchMail({ after: '2026-11-01T00:00:00Z', limit: 3 });
    expect(ids(r.messages)).toEqual(['e3', 't6', 't5']);
    expect(r.truncated).toBe(true);
    expect((await store.searchMail({ after: '2026-11-01T00:00:00Z', limit: 9 })).truncated).toBe(false);
  });

  it('re-indexes the existing cache after the index schema changed (migration v5), from the sealed rows', async () => {
    const db = await memDb();
    const keyStore = new MemoryKeyStore();
    const store = await fixture(db, keyStore);
    // what an upgraded v4 database looks like: the rebuilt, empty index and the re-index marker
    db.exec("INSERT INTO fts_messages (fts_messages) VALUES ('delete-all')");
    db.exec("INSERT INTO settings (k, v) VALUES ('_fts_reindex', X'01')");
    expect(await find(store, { to: 'bob@example.com' })).toEqual([]);
    const again = await LocalStore.open({ db, profile: P, keyStore });
    expect(await find(again, { to: 'bob@example.com' })).toEqual(['t6', 'e2']);
    expect(await find(again, { text: 'istanbul' })).toEqual(['t3', 't1']);
    expect(db.selectValue("SELECT count(*) FROM settings WHERE k = '_fts_reindex'")).toBe(0);
  });
});

/** One search until the server step is over. */
async function runSearch(store: MailStoreCaller, source: ServerSearchSource, query: SearchQuery, onUpdate: (v: SearchView) => void, signal?: AbortSignal) {
  let last: SearchView | undefined;
  const search = new MailSearch(store, source, query, (v) => {
    last = v;
    onUpdate(v);
  });
  signal?.addEventListener('abort', () => search.stop());
  await search.refresh();
  await vi.waitFor(() => {
    if (!signal?.aborted && last?.serverPhase === 'searching') throw new Error('still searching');
  });
  return last as SearchView;
}

describe('coverage and server completion (local first)', () => {
  const caller = (store: LocalStore): MailStoreCaller => ({
    call: (method, ...args) => (store[method] as (...a: unknown[]) => Promise<never>).apply(store, args),
  });

  it('states per mailbox what was searched on this device', async () => {
    const store = await fixture();
    await store.requestResync('acc-en');
    const r = await store.searchMail({ text: 'toplantı' });
    expect(r.coverage.needsBodies).toBe(true);
    expect(r.coverage.complete).toBe(false);
    expect(r.coverage.mailboxes).toEqual([
      { accountId: 'acc-en', sync: 'syncing', messages: 3, indexed: 3, attachmentsKnown: 3, bodies: 1, oldest: '2026-11-15T09:00:00Z' },
      { accountId: 'acc-tr', sync: 'live', messages: 6, indexed: 6, attachmentsKnown: 3, bodies: 2, oldest: '2026-11-03T09:00:00Z' },
    ]);
    // metadata-only filters need neither envelopes nor bodies: a live mailbox is complete
    const meta = await store.searchMail({ unread: true, accountId: 'acc-tr' });
    expect(meta.coverage).toMatchObject({ needsBodies: false, complete: true });
  });

  it('an attachment search is incomplete while envelopes are missing; unread needs only the flags (P11.13)', async () => {
    const store = await fixture();
    // a live mailbox whose metadata arrived but whose envelopes did not: the attachment flag is unknown (NULL)
    await store.upsertMessages('acc-tr', [message('t7', '2026-12-06T09:00:00Z', ['tr-in'])]);
    const attach = await store.searchMail({ hasAttachment: true, accountId: 'acc-tr' });
    expect(ids(attach.messages)).toEqual(['t1']);
    expect(attach.coverage).toMatchObject({ needsBodies: false, complete: false });
    expect(attach.coverage.mailboxes).toMatchObject([{ accountId: 'acc-tr', sync: 'live', messages: 7, indexed: 6 }]);
    const both = await store.searchMail({ hasAttachment: true, unread: true, accountId: 'acc-tr' });
    expect(both.coverage.complete).toBe(false);
    // the seen flag is message metadata, known without an envelope: an unread-only search stays complete
    const unread = await store.searchMail({ unread: true, accountId: 'acc-tr' });
    expect(ids(unread.messages)).toEqual(['t7', 't6', 't5', 't4', 't3', 't1']);
    expect(unread.coverage.complete).toBe(true);
    // the attachment search over every mailbox asks the server only for the one with the gap
    const server = vi.fn<ServerSearchSource>(() => Promise.resolve({ complete: true, hits: [] }));
    const out = await runSearch(caller(store), server, { hasAttachment: true }, () => undefined);
    expect(out.serverPhase).toBe('done');
    expect(server.mock.calls[0]?.[0].account_ids).toEqual(['acc-tr']);
  });

  it('an attachment search is incomplete while an indexed envelope does not state its attachment flag (P11.17)', async () => {
    const store = await fixture();
    // acc-tr: every envelope arrived (indexed = messages), but t3, t4, t5 said nothing about attachments
    const attach = await store.searchMail({ hasAttachment: true, accountId: 'acc-tr' });
    expect(ids(attach.messages)).toEqual(['t1']);
    expect(attach.coverage.mailboxes).toEqual([
      { accountId: 'acc-tr', sync: 'live', messages: 6, indexed: 6, attachmentsKnown: 3, bodies: 2, oldest: '2026-11-03T09:00:00Z' },
    ]);
    expect(attach.coverage.complete).toBe(false);
    // the flag is not read by other filters: a subject search over the same mailbox stays complete
    expect((await store.searchMail({ subject: 'toplantı', accountId: 'acc-tr' })).coverage.complete).toBe(true);
    // over every mailbox the server is asked for acc-tr only (acc-en states every flag)
    const server = vi.fn<ServerSearchSource>(() => Promise.resolve({ complete: true, hits: [] }));
    const out = await runSearch(caller(store), server, { hasAttachment: true }, () => undefined);
    expect(out.serverPhase).toBe('done');
    expect(server.mock.calls[0]?.[0].account_ids).toEqual(['acc-tr']);
    // attachment metadata without the flag decides it (no non-inline part = no attachment); an explicit flag too
    await store.putEnvelope('t3', { sender: 'Şükrü Güneş', subject: 'Gözlük siparişi', snippet: '', attachments: [] },
      [{ role: 'to', address: 'ekip@ornek.com.tr' }]);
    await store.putEnvelope('t4', { sender: '山田太郎', subject: '東京会議の議事録', snippet: '확인 부탁드립니다', hasAttachments: false },
      [{ role: 'to', address: 'tanaka@example.jp' }]);
    const partial = await store.searchMail({ hasAttachment: true, accountId: 'acc-tr' });
    expect(partial.coverage.mailboxes[0]?.attachmentsKnown).toBe(5);
    expect(partial.coverage.complete).toBe(false);
    await store.putEnvelope('t5', { sender: 'カタログ <cat@example.jp>', subject: 'ガイド', snippet: '', hasAttachments: true });
    const full = await store.searchMail({ hasAttachment: true, accountId: 'acc-tr' });
    expect(ids(full.messages)).toEqual(['t5', 't1']);
    expect(full.coverage).toMatchObject({ needsBodies: false, complete: true });
  });

  it('shows local results first, then asks the server only for the mailboxes the device cannot answer', async () => {
    const store = await fixture();
    const server = vi.fn<ServerSearchSource>(() => Promise.resolve({
      complete: true,
      hits: [
        { account_id: 'acc-tr', message_id: 't1', thread_id: 't-t1', received_at: '2026-11-03T09:00:00Z', sender: 'dup', subject: 'dup' },
        { account_id: 'acc-tr', message_id: 'old-1', thread_id: 't-old', received_at: '2024-02-01T09:00:00Z', sender: 'Ayşe', subject: 'Eski ışık faturası', seen: false },
        { account_id: 'acc-other', message_id: 'leak', thread_id: 't-l', received_at: '2026-01-01T00:00:00Z', sender: 'x', subject: 'x' },
        { account_id: 'acc-tr', message_id: 'old-1', thread_id: 't-old', received_at: '2024-02-01T09:00:00Z', sender: 'again', subject: 'again' },
        { account_id: 'acc-tr', message_id: 'bad-date', thread_id: 't-b', received_at: 'yesterday', sender: 'x', subject: 'x' },
      ],
    }));
    const views: SearchView[] = [];
    const final = await runSearch(caller(store), server, { text: 'ışık', accountId: 'acc-tr' }, (v) => views.push(v));
    expect(views.map((v) => [v.serverPhase, ids(v.local), ids(v.server)])).toEqual([
      ['searching', ['t2', 't1'], []],
      ['done', ['t2', 't1'], ['old-1']],
    ]);
    expect(server).toHaveBeenCalledTimes(1);
    expect(server.mock.calls[0]?.[0]).toEqual({ account_ids: ['acc-tr'], text: 'ışık', limit: 50, exclude_junk_trash: true });
    expect(final.server[0]).toMatchObject({ accountId: 'acc-tr', flags: { seen: false }, envelope: { sender: 'Ayşe', subject: 'Eski ışık faturası', snippet: '' } });
    expect(final.serverComplete).toBe(true);
  });

  it('skips the server when the device has everything; says when the server is unavailable or failed', async () => {
    const store = await fixture();
    const server = vi.fn<ServerSearchSource>(() => Promise.reject(new ServerSearchUnavailableError()));
    const local = await runSearch(caller(store), server, { unread: true }, () => undefined);
    expect(local.serverPhase).toBe('not_needed');
    expect(server).not.toHaveBeenCalled();
    const unavailable = await runSearch(caller(store), server, { text: 'invoice' }, () => undefined);
    expect([unavailable.serverPhase, ids(unavailable.local)]).toEqual(['unavailable', ['e3', 'e1']]);
    expect(server.mock.calls[0]?.[0].account_ids).toEqual(['acc-en', 'acc-tr']); // bodies missing in both
    const failed = await runSearch(caller(store), () => Promise.reject(new Error('503')), { text: 'invoice' }, () => undefined);
    expect(failed.serverPhase).toBe('failed');
  });

  it('an aborted search reports nothing more', async () => {
    const store = await fixture();
    const ctl = new AbortController();
    const views: SearchView[] = [];
    const server: ServerSearchSource = () => {
      ctl.abort();
      return Promise.resolve({ complete: true, hits: [] });
    };
    await runSearch(caller(store), server, { text: 'invoice' }, (v) => views.push(v), ctl.signal);
    expect(views.map((v) => v.serverPhase)).toEqual(['searching']);
  });

  it('server hits are capped, newest first, and never duplicate a local hit', () => {
    const local = [{ messageId: 'a' }] as StoredMessage[];
    const hit = (id: string, at: string) => ({ account_id: 'm', message_id: id, thread_id: 't', received_at: at, sender: 's', subject: 's' });
    const out = serverOnly({ complete: false, hits: [hit('a', '2026-01-03T00:00:00Z'), hit('b', '2026-01-01T00:00:00Z'), hit('c', '2026-01-02T00:00:00Z'), hit('d', '2025-01-01T00:00:00Z')] },
      ['m'], local, 2);
    expect(ids(out)).toEqual(['c', 'b']);
    expect(serverOnly({ complete: true, hits: null as never }, ['m'], [], 5)).toEqual([]);
  });
});
