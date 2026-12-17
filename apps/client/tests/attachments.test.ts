// SPDX-License-Identifier: AGPL-3.0-only
// P11.08 acceptance — UX-11 attachment explorer and correspondents, store side (docs/product/ux.md UX-11: "Locally
// searchable correspondent history and attachment metadata; no attachment copies on the server"; sync.md
// "Attachments": "sanitized filenames; declared vs sniffed MIME check; … sandboxed preview; no auto-open of
// executables"). Expected values come from those sentences:
//   * the explorer lists attachments (never inline parts) of active mailboxes, newest message first, with the message
//     they came with; file-name words are found with the search folding (Turkish casing/diacritics, CJK), kind,
//     mailbox and sender narrow it; the names are sealed in the file (no plain file name or address on disk);
//   * kinds: an executable stays an executable whatever its name pretends (double extension, trailing dot, bidi
//     override, macro-enabled Office, declared program type); previews only for raster images and plain text;
//   * display names drop directories, control and bidi characters;
//   * correspondents: every sender and recipient address once (case-insensitive), with the newest display name,
//     counts and last contact, most recent first; searchable by name or address words; a history lists the messages
//     with their roles, newest first; disabled mailboxes never; removing mail removes its correspondents.
import { describe, expect, it } from 'vitest';
import {
  AttachmentMetaInvalid, attachmentKind, checkAttachments, displayFilename, isExecutable, previewKind, type AttachmentMeta,
} from '../src/store/attachments';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { LocalProfile } from '../src/store/profile';
import { account, containsText, fileBytes, folder, memDb, message, wrapDb, type MemDb } from './store-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const att = (partId: string, filename: string, mimeType: string, size = 1000, inline = false): AttachmentMeta =>
  (inline ? { partId, filename, mimeType, size, inline } : { partId, filename, mimeType, size });

/**
 * acc-tr: t1 2026-11-03 Ayşe Yılmaz <ayse@ornek.com.tr> → mehmet@  [Kasım_Faturası.pdf, logo.png (inline)]
 *         t2 2026-11-10 Mehmet Öztürk <mehmet@ornek.com.tr> → AYSE@ORNEK.COM.TR  [IŞIK ölçümü.xlsx]
 *         t3 2026-11-20 "Ayşe Y." <ayse@ornek.com.tr> → ekip@, cc bob@  [kurulum.exe, 東京会議資料.docx]
 * acc-en: e1 2026-11-15 Bob <bob@example.com> → ayse@  [invoice.pdf.exe, photo.jpg]
 *         e2 2026-11-30 Alice <alice@example.com> → bob@  (no attachments)
 * acc-off (disabled): x1 2026-12-05 Ayşe <ayse@ornek.com.tr>  [gizli_fatura.pdf]
 */
async function fixture(db?: MemDb) {
  const store = await LocalStore.open({ db: db ?? (await memDb()), profile: P, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc-tr'));
  await store.upsertAccount(account('acc-en'));
  await store.upsertAccount({ ...account('acc-off'), connection_state: 'disabled' });
  await store.upsertFolders('acc-tr', [folder('tr-in', 'Gelen', 'inbox')]);
  await store.upsertFolders('acc-en', [folder('en-in', 'INBOX', 'inbox')]);
  await store.upsertFolders('acc-off', [folder('off-in', 'INBOX', 'inbox')]);
  await store.upsertMessages('acc-tr', [
    message('t1', '2026-11-03T09:00:00Z', ['tr-in']), message('t2', '2026-11-10T09:00:00Z', ['tr-in']),
    message('t3', '2026-11-20T09:00:00Z', ['tr-in']),
  ]);
  await store.upsertMessages('acc-en', [message('e1', '2026-11-15T09:00:00Z', ['en-in']), message('e2', '2026-11-30T09:00:00Z', ['en-in'])]);
  await store.upsertMessages('acc-off', [message('x1', '2026-12-05T09:00:00Z', ['off-in'])]);
  await store.putEnvelope('t1', {
    sender: 'Ayşe Yılmaz <ayse@ornek.com.tr>', subject: 'Fatura', snippet: '',
    attachments: [att('2', 'Kasım_Faturası.pdf', 'application/pdf', 52_000), att('3', 'logo.png', 'image/png', 900, true)],
  }, [{ role: 'from', address: 'ayse@ornek.com.tr' }, { role: 'to', address: 'mehmet@ornek.com.tr' }]);
  await store.putEnvelope('t2', {
    sender: 'Mehmet Öztürk <mehmet@ornek.com.tr>', subject: 'Ölçüm', snippet: '',
    attachments: [att('2', 'IŞIK ölçümü.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 8000)],
  }, [{ role: 'from', address: 'mehmet@ornek.com.tr' }, { role: 'to', address: 'AYSE@ORNEK.COM.TR' }]);
  await store.putEnvelope('t3', {
    sender: '"Ayşe Y." <ayse@ornek.com.tr>', subject: 'Kurulum', snippet: '',
    attachments: [att('2', 'kurulum.exe', 'application/octet-stream', 4_000_000), att('3', '東京会議資料.docx', 'application/msword', 30_000)],
  }, [{ role: 'from', address: 'ayse@ornek.com.tr' }, { role: 'to', address: 'ekip@ornek.com.tr' }, { role: 'cc', address: 'bob@example.com' }]);
  await store.putEnvelope('e1', {
    sender: 'Bob <bob@example.com>', subject: 'Invoice', snippet: '',
    attachments: [att('2', 'invoice.pdf.exe', 'application/pdf', 70_000), att('3', 'photo.jpg', 'image/jpeg', 120_000)],
  }, [{ role: 'from', address: 'bob@example.com' }, { role: 'to', address: 'ayse@ornek.com.tr' }]);
  await store.putEnvelope('e2', { sender: 'Alice <alice@example.com>', subject: 'Lunch', snippet: '' },
    [{ role: 'from', address: 'alice@example.com' }, { role: 'to', address: 'bob@example.com' }]);
  await store.putEnvelope('x1', {
    sender: 'Ayşe <ayse@ornek.com.tr>', subject: 'Gizli', snippet: '', attachments: [att('2', 'gizli_fatura.pdf', 'application/pdf')],
  }, [{ role: 'from', address: 'ayse@ornek.com.tr' }]);
  return store;
}

const names = (l: { items: { attachment: { filename: string } }[] }) => l.items.map((i) => i.attachment.filename);

describe('attachment explorer (P11.08)', () => {
  it('lists attachments of active mailboxes, newest message first, without inline parts, with their message', async () => {
    const store = await fixture();
    const all = await store.listAttachments();
    expect(names(all)).toEqual(['kurulum.exe', '東京会議資料.docx', 'invoice.pdf.exe', 'photo.jpg', 'IŞIK ölçümü.xlsx', 'Kasım_Faturası.pdf']);
    expect(all.truncated).toBe(false);
    const first = all.items[0];
    expect(first).toMatchObject({ messageId: 't3', accountId: 'acc-tr', subject: 'Kurulum', sender: '"Ayşe Y." <ayse@ornek.com.tr>' });
    expect(first?.attachment).toEqual({ partId: '2', filename: 'kurulum.exe', mimeType: 'application/octet-stream', size: 4_000_000, kind: 'executable' });
    expect((await store.getMessage('t1'))?.envelope?.hasAttachments).toBe(true);
    expect((await store.getMessage('e2'))?.envelope?.hasAttachments).toBeUndefined();
    const limited = await store.listAttachments({ limit: 2 });
    expect(names(limited)).toEqual(['kurulum.exe', '東京会議資料.docx']);
    expect(limited.truncated).toBe(true);
  });

  it('finds file-name words with Turkish casing/diacritics and CJK folding; filters by kind, mailbox and sender', async () => {
    const store = await fixture();
    expect(names(await store.listAttachments({ text: 'faturasi' }))).toEqual(['Kasım_Faturası.pdf']);
    expect(names(await store.listAttachments({ text: 'KASIM' }))).toEqual(['Kasım_Faturası.pdf']);
    expect(names(await store.listAttachments({ text: 'ışık OLCUMU' }))).toEqual(['IŞIK ölçümü.xlsx']);
    expect(names(await store.listAttachments({ text: '会議' }))).toEqual(['東京会議資料.docx']);
    expect(names(await store.listAttachments({ text: 'pdf' }))).toEqual(['invoice.pdf.exe', 'Kasım_Faturası.pdf']);
    expect(names(await store.listAttachments({ text: 'gizli' }))).toEqual([]);
    expect(names(await store.listAttachments({ text: 'logo' }))).toEqual([]);
    expect(names(await store.listAttachments({ kind: 'executable' }))).toEqual(['kurulum.exe', 'invoice.pdf.exe']);
    expect(names(await store.listAttachments({ kind: 'pdf' }))).toEqual(['Kasım_Faturası.pdf']);
    expect(names(await store.listAttachments({ kind: 'image' }))).toEqual(['photo.jpg']);
    expect(names(await store.listAttachments({ accountId: 'acc-en' }))).toEqual(['invoice.pdf.exe', 'photo.jpg']);
    const ayse = (await store.listContacts({ text: 'ayse' })).contacts[0];
    expect(ayse?.address).toBe('ayse@ornek.com.tr');
    expect(names(await store.listAttachments({ contactId: ayse?.contactId ?? '' })))
      .toEqual(['kurulum.exe', '東京会議資料.docx', 'Kasım_Faturası.pdf']);
  });

  it('keeps file names and addresses sealed in the database file', async () => {
    const db = await memDb();
    await fixture(db);
    const bytes = await fileBytes(db);
    for (const plain of ['Kasım_Faturası', 'kurulum', 'invoice.pdf', 'ayse@ornek.com.tr', 'bob@example.com', 'Mehmet']) {
      expect(containsText(bytes, plain), plain).toBe(false);
    }
  });

  it('rejects malformed attachment metadata', async () => {
    const store = await fixture();
    const bad = [
      [{ partId: '', filename: 'a', mimeType: 'text/plain', size: 1 }],
      [{ partId: '1', filename: 'a', mimeType: 'text/plain', size: -1 }],
      [{ partId: '1', filename: 'a', mimeType: 'text/plain', size: 1 }, { partId: '1', filename: 'b', mimeType: 'text/plain', size: 1 }],
      'not a list',
    ];
    for (const attachments of bad) {
      await expect(store.putEnvelope('e2', { sender: 'x', subject: 'y', snippet: '', attachments: attachments as AttachmentMeta[] }))
        .rejects.toBeInstanceOf(AttachmentMetaInvalid);
    }
    expect(checkAttachments(undefined)).toEqual([]);
  });

  it('re-derives the explorer and correspondents from sealed rows when the index is rebuilt', async () => {
    const db = wrapDb(await memDb(), { close: () => undefined });
    const keyStore = new MemoryKeyStore();
    const store = await LocalStore.open({ db, profile: P, keyStore });
    await store.upsertAccount(account('acc-tr'));
    await store.upsertMessages('acc-tr', [message('t1', '2026-11-03T09:00:00Z', [])]);
    await store.putEnvelope('t1', { sender: 'Ayşe <ayse@ornek.com.tr>', subject: 'x', snippet: '', attachments: [att('2', 'rapor.pdf', 'application/pdf')] });
    db.exec('DELETE FROM attachments; DELETE FROM message_correspondents; DELETE FROM correspondents');
    db.exec("INSERT INTO settings (k, v) VALUES ('_fts_reindex', X'01')");
    await store.close();
    const again = await LocalStore.open({ db, profile: P, keyStore });
    expect(names(await again.listAttachments())).toEqual(['rapor.pdf']);
    expect((await again.listContacts()).contacts.map((c) => c.address)).toEqual(['ayse@ornek.com.tr']);
  });

  it('keeps a retained correspondent name through the index rebuild of the v8 re-key (P11.15)', async () => {
    // The name came only with t1; t1 is gone and t2 (address only) still links the address, so the contact keeps the
    // name. The rebuild the re-key schedules must not lose it: a contact search for the name still finds it.
    const db = wrapDb(await memDb(), { close: () => undefined });
    const keyStore = new MemoryKeyStore();
    const store = await LocalStore.open({ db, profile: P, keyStore });
    await store.upsertAccount(account('acc-tr'));
    await store.upsertMessages('acc-tr', [message('t1', '2026-11-03T09:00:00Z', []), message('t2', '2026-11-10T09:00:00Z', []),
      message('t3', '2026-11-12T09:00:00Z', [])]);
    await store.putEnvelope('t1', { sender: 'Ayşe Yılmaz <ayse@ornek.com.tr>', subject: 'x', snippet: '' });
    await store.putEnvelope('t2', { sender: 'ayse@ornek.com.tr', subject: 'y', snippet: '' });
    await store.putEnvelope('t3', { sender: 'Gone <gone@example.com>', subject: 'z', snippet: '' });
    await store.removeMessages(['t1']);
    expect((await store.listContacts({ text: 'yilmaz' })).contacts.map((c) => c.name)).toEqual(['Ayşe Yılmaz']);
    // a correspondent left behind without any message link is dropped by the rebuild
    db.exec("DELETE FROM message_correspondents WHERE correspondent IN (SELECT c.id FROM correspondents c JOIN message_correspondents mc ON mc.correspondent = c.id JOIN messages m ON m.id = mc.message WHERE m.message_id = 't3')");
    db.exec("DELETE FROM messages WHERE message_id = 't3'");
    db.exec("INSERT INTO settings (k, v) VALUES ('_fts_reindex', X'01')");
    await store.close();
    const again = await LocalStore.open({ db, profile: P, keyStore });
    const found = (await again.listContacts({ text: 'yilmaz' })).contacts;
    expect(found.map((c) => [c.address, c.name, c.messages])).toEqual([['ayse@ornek.com.tr', 'Ayşe Yılmaz', 1]]);
    expect((await again.listContacts()).contacts.map((c) => c.address)).toEqual(['ayse@ornek.com.tr']);
    expect(Number(db.selectValue('SELECT count(*) FROM correspondents'))).toBe(1);
  });
});

describe('attachment kinds, previews and names (P11.08)', () => {
  const k = (filename: string, mimeType = 'application/octet-stream') => attachmentKind({ filename, mimeType });
  const pv = (filename: string, mimeType: string) => previewKind({ filename, mimeType });

  it('an executable stays an executable whatever it pretends to be', () => {
    for (const [name, type] of [
      ['setup.exe', 'application/octet-stream'], ['invoice.pdf.exe', 'application/pdf'], ['Fatura.PDF.EXE', 'application/pdf'],
      ['run.exe.', 'application/pdf'], ['run.exe  ', 'application/pdf'], ['report\u202Efdp.exe', 'application/pdf'],
      ['budget.xlsm', 'application/vnd.ms-excel'], ['letter.docm', 'application/msword'], ['x.js', 'text/plain'],
      ['script.ps1', 'text/plain'], ['photo.jpg', 'application/x-msdownload'], ['app.apk', 'application/zip'], ['a.lnk', ''],
      ['installer', 'application/x-msi'], ['tool.jar', 'application/zip'], ['b.hta', 'text/html'], ['c.scr', 'image/png'],
    ] as const) {
      expect(k(name, type), name).toBe('executable');
      expect(isExecutable({ filename: name, mimeType: type }), name).toBe(true);
      expect(pv(name, type), name).toBe('none');
    }
  });

  it('sorts other files into the explorer kinds by name, then declared type', () => {
    expect(k('Kasım_Faturası.pdf')).toBe('pdf');
    expect(k('a.PNG')).toBe('image');
    expect(k('drawing.svg', 'image/svg+xml')).toBe('image');
    expect(k('IŞIK ölçümü.xlsx')).toBe('spreadsheet');
    expect(k('veri.csv')).toBe('spreadsheet');
    expect(k('sunum.pptx')).toBe('presentation');
    expect(k('mektup.docx')).toBe('document');
    expect(k('notlar.txt')).toBe('text');
    expect(k('arşiv.tar.gz')).toBe('archive');
    expect(k('ses.m4a')).toBe('audio');
    expect(k('film.mp4')).toBe('video');
    expect(k('davet.ics')).toBe('calendar');
    expect(k('noname', 'application/pdf')).toBe('pdf');
    expect(k('noname', 'image/webp; name=x')).toBe('image');
    expect(k('page.html', 'text/html')).toBe('other');
    expect(k('', '')).toBe('other');
  });

  it('previews only raster images and plain text, never SVG, HTML, PDF or a name/type mismatch', () => {
    expect(pv('photo.jpg', 'image/jpeg')).toBe('image');
    expect(pv('a.PNG', 'image/png')).toBe('image');
    expect(pv('anim.gif', 'image/gif')).toBe('image');
    expect(pv('pic.webp', 'image/webp')).toBe('image');
    expect(pv('noname', 'image/png')).toBe('image');
    expect(pv('notlar.txt', 'text/plain; charset=utf-8')).toBe('text');
    expect(pv('veri.csv', 'text/csv')).toBe('text');
    expect(pv('drawing.svg', 'image/svg+xml')).toBe('none');
    expect(pv('page.html', 'text/html')).toBe('none');
    expect(pv('page.html', 'text/plain')).toBe('none');
    expect(pv('photo.html', 'image/png')).toBe('none');
    expect(pv('doc.pdf', 'application/pdf')).toBe('none');
    expect(pv('photo.jpg', 'application/octet-stream')).toBe('none');
    expect(pv('arşiv.zip', 'application/zip')).toBe('none');
  });

  it('display names drop directories, control, bidi and zero-width characters and bound the length', () => {
    expect(displayFilename('../../etc/passwd')).toBe('passwd');
    expect(displayFilename('C:\\Users\\x\\rapor.pdf')).toBe('rapor.pdf');
    expect(displayFilename('report\u202Efdp.exe')).toBe('reportfdp.exe');
    expect(displayFilename('a\u0000b\u200Bc\u2066.txt')).toBe('abc.txt');
    expect(displayFilename('run.exe. . ')).toBe('run.exe');
    expect(displayFilename('Kasım_Faturası.pdf')).toBe('Kasım_Faturası.pdf');
    expect(displayFilename('東京会議資料.docx')).toBe('東京会議資料.docx');
    const long = displayFilename(`${'ş'.repeat(400)}.pdf`);
    expect([...long].length).toBe(255);
    expect(long.endsWith('.pdf')).toBe(true);
    expect(displayFilename('../')).toBe('');
  });
});

describe('correspondents (P11.08)', () => {
  it('lists every sender and recipient once, newest contact first, with counts and the newest name', async () => {
    const store = await fixture();
    const { contacts, truncated } = await store.listContacts();
    expect(truncated).toBe(false);
    // most recent contact first; contacts with the same last contact (alice/bob in e2, ayse/ekip in t3) in any order
    expect(contacts.map((c) => c.lastAt)).toEqual([...contacts.map((c) => c.lastAt)].sort().reverse());
    expect(contacts.map((c) => [c.lastAt, c.address]).sort()).toEqual([
      ['2026-11-10T09:00:00Z', 'mehmet@ornek.com.tr'], ['2026-11-20T09:00:00Z', 'ayse@ornek.com.tr'],
      ['2026-11-20T09:00:00Z', 'ekip@ornek.com.tr'], ['2026-11-30T09:00:00Z', 'alice@example.com'],
      ['2026-11-30T09:00:00Z', 'bob@example.com'],
    ]);
    const by = new Map(contacts.map((c) => [c.address, c]));
    // ayse: sent t1, t3; received t2 (as AYSE@…), e1 — x1 is in a disabled mailbox
    expect(by.get('ayse@ornek.com.tr')).toMatchObject({
      messages: 4, sent: 2, received: 2, firstAt: '2026-11-03T09:00:00Z', lastAt: '2026-11-20T09:00:00Z', accountIds: ['acc-en', 'acc-tr'],
    });
    expect(['Ayşe Y.', 'Ayşe Yılmaz', 'Ayşe']).toContain(by.get('ayse@ornek.com.tr')?.name);
    expect(by.get('bob@example.com')).toMatchObject({ name: 'Bob', messages: 3, sent: 1, received: 2, lastAt: '2026-11-30T09:00:00Z' });
    expect(by.get('mehmet@ornek.com.tr')).toMatchObject({ name: 'Mehmet Öztürk', messages: 2, sent: 1, received: 1 });
    expect(by.get('ekip@ornek.com.tr')).toMatchObject({ name: '', messages: 1, sent: 0, received: 1 });
    const en = (await store.listContacts({ accountId: 'acc-en' })).contacts.map((c) => c.address);
    expect(en.slice(0, 2).sort()).toEqual(['alice@example.com', 'bob@example.com']);
    expect(en[2]).toBe('ayse@ornek.com.tr');
    expect(en).toHaveLength(3);
    const two = await store.listContacts({ limit: 2 });
    expect(two.contacts).toHaveLength(2);
    expect(two.truncated).toBe(true);
  });

  it('finds contacts by words of the name or address (Turkish folding)', async () => {
    const store = await fixture();
    const find = async (text: string) => (await store.listContacts({ text })).contacts.map((c) => c.address).sort();
    expect(await find('ÖZTÜRK')).toEqual(['mehmet@ornek.com.tr']);
    expect(await find('ozturk')).toEqual(['mehmet@ornek.com.tr']);
    expect(await find('ornek')).toEqual(['ayse@ornek.com.tr', 'ekip@ornek.com.tr', 'mehmet@ornek.com.tr']);
    expect(await find('example')).toEqual(['alice@example.com', 'bob@example.com']);
    expect(await find('nobody')).toEqual([]);
  });

  it('a history lists the messages with the roles the contact had, newest first, without disabled mailboxes', async () => {
    const store = await fixture();
    const bob = (await store.listContacts({ text: 'bob' })).contacts[0];
    const history = await store.contactHistory(bob?.contactId ?? '');
    expect(history.map((h) => [h.message.messageId, h.roles])).toEqual([['e2', ['to']], ['t3', ['cc']], ['e1', ['from']]]);
    expect(history[0]?.message.envelope?.subject).toBe('Lunch');
    const page = await store.contactHistory(bob?.contactId ?? '', { limit: 1, before: { receivedAt: '2026-11-30T09:00:00Z', messageId: 'e2' } });
    expect(page.map((h) => h.message.messageId)).toEqual(['t3']);
    const ayse = (await store.listContacts({ text: 'ayse' })).contacts[0];
    expect((await store.contactHistory(ayse?.contactId ?? '')).map((h) => h.message.messageId)).toEqual(['t3', 'e1', 't2', 't1']);
    expect(await store.contactHistory('unknown')).toEqual([]);
  });

  it('removing mail removes its attachments and correspondents', async () => {
    const db = await memDb();
    const store = await fixture(db);
    await store.removeMessages(['e2']);
    expect((await store.listContacts()).contacts.map((c) => c.address)).not.toContain('alice@example.com');
    await store.purgeAccount('acc-en');
    expect(names(await store.listAttachments())).toEqual(['kurulum.exe', '東京会議資料.docx', 'IŞIK ölçümü.xlsx', 'Kasım_Faturası.pdf']);
    const left = (await store.listContacts()).contacts.map((c) => c.address).sort();
    expect(left).toEqual(['ayse@ornek.com.tr', 'bob@example.com', 'ekip@ornek.com.tr', 'mehmet@ornek.com.tr']);
    await store.purgeAccount('acc-tr');
    await store.purgeAccount('acc-off');
    expect(Number(db.selectValue('SELECT count(*) FROM correspondents'))).toBe(0);
    expect(Number(db.selectValue('SELECT count(*) FROM attachments'))).toBe(0);
  });
});
