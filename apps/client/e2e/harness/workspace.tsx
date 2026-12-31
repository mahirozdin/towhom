// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the mail workspace (P11.02, UX-02). It mounts the real MailWorkspace over the real store Worker (an
// in-memory "public computer" profile), seeded through the Worker protocol with what sync would have put there: three
// mailboxes (one disabled), the providers' folders (one Gmail folder literally called "Important"), message metadata,
// envelopes and the decision model's results. Query parameters: `locale=tr`, `theme=light|dark`,
// `density=compact|comfortable`, `dir=rtl` (layout mirroring; the strings stay EN/TR); P12.08 adds
// `contrast=standard|more|system`, `motion=full|reduced|system`, `transparency=…` and `textScale=0.85…2`; P21.05 adds `drafts=1`
// (the Library entry Drafts over two drafts); P21.06 adds `sends=1` (the outgoing bar over a held, a failed and an uncertain send); P22.03 adds `reminders=1` (a snoozed and a
// followed message, two scheduled sends); P21.08 adds `long=1` (200 more messages in Projeler/2026;
// `deliver(n)` puts n newer ones on top, as a sync does), and `density(name)` switches the density in place; P24.07 adds `labels=1` (40 folders
// more, some with awkward names, and the third mailbox) and `textScale(n)`; P26.14 adds `labels=n` (n of them) and `foot=1` (the foot of the sidebar); P25.07 adds `folders=1` (three folders of the user, one of them with a
// filter, and the offline source over them); P25.09 adds `folders=states` (one folder more for each state of its page) and `folders=public` (the
// same on a public computer); P26.03 adds `folders=pinned` (eight pinned folders for the strip, and one message with a text) and P26.04 `folders=ninth` (one more without a pin); P26.06 adds `folders=long` (names of 80 characters, one sender in seven filters), P26.16 `folders=line` (long filters, and rows in several folders), P26.17 `folders=room` (filters that need room in the editor, and mail that matches them), P26.07 `folders=ask` (47 messages of one sender and two of a public mail service, all mail read) and `actions=1` (mail actions, whose notices stay, and the search); P17.07 adds `commands=1` (the command layer: shortcuts, palette) for the keyboard-only journey of e2e/a11y.spec.ts.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import { OutgoingBar } from '../../src/features/mail/OutgoingBar';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet, saveAppearance } from '../../src/design';
import type { AccountSummary, FolderMeta, MessageMeta } from '../../src/generated/api';
import { startLocalStoreWorker } from '../../src/store/client';
import type { ClassificationInput, ImportanceDecision } from '../../src/store/importance';
import { UnansweredError, unavailableBodySource } from '../../src/store/mailbox';
import type { WorkspaceReminders } from '../../src/features/reminders/Reminders';
import type { ReminderKind, ReminderView, ScheduledSendView, WorkingHoursView } from '../../src/sync/reminders';
import { FolderScanner } from '../../src/sync/folderScan';
import { createUserFolderSource } from '../../src/sync/userFolders';
import { newDraftId } from '../../src/composer/draftId';

const store = startLocalStoreWorker();
const T0 = Date.parse('2026-12-01T08:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const acct = (id: string, preset: string, state: AccountSummary['connection_state'] = 'connected'): AccountSummary =>
  ({ account_id: id, kind: 'personal', protocol: 'imap', provider_preset: preset, connection_state: state, revision: 1 });
const fold = (id: string, name: string, role?: NonNullable<FolderMeta['role']>): FolderMeta =>
  role === undefined ? { folder_id: id, name, revision: 1 } : { folder_id: id, name, role, revision: 1 };
const msg = (id: string, min: number, folders: string[], seen = false): MessageMeta => ({
  message_id: id, thread_id: `t-${id}`, received_at: at(min), size: 2048, revision: 1, folder_ids: folders,
  flags: { seen, flagged: false, answered: false, draft: false },
});
const res = (id: string, decision: ImportanceDecision, reasons: string[] = []): ClassificationInput =>
  ({ messageId: id, decision, reasons, score: decision === 'pending' ? null : 0.9, modelVersion: 'dm-e2e', revision: 1 });

// [id, sender, subject, snippet]
const ENVELOPES: [string, string, string, string][] = [
  ['a1', 'Ayşe Yılmaz <ayse@örnek.com.tr>', 'Fatura: son ödeme çarşamba', 'Ekte bu ayın faturası var.'],
  ['a2', 'Mehmet Öztürk <mehmet@example.com.tr>', 'Toplantı notları', 'Dünkü toplantının özeti.'],
  ['a3', 'Can Demir <can@example.org>', 'Bir sorum var', 'Müsait olduğunda bakabilir misin?'],
  ['a4', 'Sistem <noreply@service.example>', 'Yeni giriş', 'Hesabınıza yeni bir cihazdan girildi.'],
  ['a5', 'Arşivlenmiş <old@example.org>', 'Geçen yılın raporu', 'Rapor ekte.'],
  ['a6', 'Spam <spam@example.biz>', 'You won', 'Claim now'],
  ['a7', 'Proje Ekibi <ekip@example.org>', 'Sprint planı', 'Bu haftanın işleri.'],
  ['a8', 'Ayşe Yılmaz <ayse@örnek.com.tr>', 'Re: Fatura', 'Gönderildi.'],
  ['b1', 'Tanaka 田中 <tanaka@example.jp>', '東京オフィスの件', '来週の予定について'],
  ['b2', 'Newsletter <news@example.com>', 'Weekly digest', 'Top stories of the week'],
  ['c1', 'Disabled <x@example.net>', 'From a disabled mailbox', ''],
];

const labels = Number(new URLSearchParams(globalThis.location.search).get('labels') ?? '0');
const withLabels = labels > 0;
async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-workspace' }, { persistent: false });
  await store.call('upsertAccount', acct('acc-a', 'gmail'));
  await store.call('upsertAccount', acct('acc-b', 'fastmail', withLong ? 'connected' : 'auth_required'));
  await store.call('upsertAccount', acct('acc-c', 'gmail', withLabels ? 'pending' : 'disabled'));
  await store.call('upsertFolders', 'acc-a', [
    fold('a-in', 'Gelen Kutusu', 'inbox'), fold('a-imp', 'Important', 'important'), fold('a-sent', 'Gönderilmiş', 'sent'),
    fold('a-ar', 'Arşiv', 'archive'), fold('a-junk', 'Spam', 'junk'), fold('a-tr', 'Çöp Kutusu', 'trash'), fold('a-user', 'Projeler/2026'),
    ...(withLabels ? [...Array.from({ length: labels === 1 ? 40 : labels }, (_, i) => fold(`a-l${i}`, `Etiket ${i + 1}`)), fold('a-tag', '<b>kalın</b>'), fold('a-rtl', 'مجلد العمل'), fold('a-long', 'Uzun'.repeat(75))] : []),
  ]);
  await store.call('upsertFolders', 'acc-b', [fold('b-in', 'INBOX', 'inbox')]);
  await store.call('upsertFolders', 'acc-c', [fold('c-in', 'INBOX', 'inbox')]);
  await store.call('upsertMessages', 'acc-a', [
    msg('a1', 50, ['a-in', 'a-imp']), msg('a2', 40, ['a-in'], true), msg('a3', 30, ['a-in']), msg('a4', 20, ['a-in']),
    msg('a5', 15, ['a-ar'], true), msg('a6', 10, ['a-junk']), msg('a7', 8, ['a-user']), msg('a8', 6, ['a-sent'], true),
  ]);
  await store.call('upsertMessages', 'acc-b', [msg('b1', 60, ['b-in']), msg('b2', 5, ['b-in'], true)]);
  await store.call('upsertMessages', 'acc-c', [msg('c1', 70, ['c-in'])]);
  for (const [id, sender, subject, snippet] of ENVELOPES) await store.call('putEnvelope', id, { sender, subject, snippet });
  await store.call('applyClassifications', 'acc-a', [
    res('a1', 'important', ['deadline']), res('a2', 'not_important'), res('a3', 'needs_review'), res('a6', 'important'),
  ]);
  await store.call('applyClassifications', 'acc-b', [res('b1', 'important', ['reply_expected']), res('b2', 'not_important')]);
}

async function seedDrafts(): Promise<void> {
  const draft = { cc: [], body: 'Yarın görüşelim.' };
  await store.call('saveDraft', { ...draft, draftId: newDraftId(), accountId: 'acc-a', to: ['can@example.org'], subject: 'Teklif — çğış' });
  await store.call('saveDraft', { ...draft, draftId: newDraftId(), accountId: 'acc-b', to: [], subject: '' });
}

async function seedSends(): Promise<void> {
  const send = async (subject: string) => {
    const draftId = newDraftId();
    await store.call('saveDraft', { draftId, accountId: 'acc-a', to: ['can@example.org'], cc: [], subject, body: 'Yarın görüşelim.' });
    return draftId;
  };
  await store.call('queueSend', await send('Bekleyen'), new Date().toISOString(), 30_000);
  for (const [subject, maybeSent] of [['Teklif — çğış', false], ['Belki giden', true]] as const) {
    const draftId = await send(subject);
    const { sendKey } = await store.call('queueSend', draftId);
    await store.call('failSend', draftId, sendKey as string, 'permission_denied', maybeSent);
  }
}

const LONG = 200;
const withLong = new URLSearchParams(globalThis.location.search).get('long') === '1';
let newest = 1000;
let synced: () => void = () => undefined;
/** `n` messages in Projeler/2026, each newer than all before. */
async function addLong(n: number): Promise<void> {
  const from = newest;
  newest += n;
  await store.call('upsertMessages', 'acc-a', Array.from({ length: n }, (_, i) => msg(`l${from + i}`, from + i, ['a-user'], true)));
}

const withSends = new URLSearchParams(globalThis.location.search).get('sends') === '1';
const withSenders = new URLSearchParams(globalThis.location.search).get('senders') === '1';
const sender = (address: string, source: 'account' | 'declared', name?: string) => ({ address, source, status: 'verified' as const, usable: true, ...(name ? { name } : {}) });
const SENDERS = {
  list: async (accountId: string) => ({ declarable: true, addresses: [
    sender(`${accountId}@example.org`, 'account', accountId === 'acc-b' ? 'Ayşe Yılmaz' : undefined), ...(accountId === 'acc-b' ? [sender('satis@example.org', 'declared')] : []),
  ] }),
};
const withReminders = new URLSearchParams(globalThis.location.search).get('reminders') === '1';
const reminder = (id: string, kind: ReminderKind, messageId: string): ReminderView => ({
  id, kind, accountId: 'acc-a', messageId, threadId: null, dueAt: '2030-01-07T09:00:00Z', state: 'pending', reply: kind === 'followup' ? 'none' : null, notified: false,
});
let reminderList: ReminderView[] = [reminder('r-1', 'snooze', 'a4'), reminder('r-2', 'followup', 'a2')];
const scheduledSend = (n: number, over: Partial<ScheduledSendView> = {}): ScheduledSendView =>
  ({ operationId: `op-${n}`, accountId: 'acc-a', draftId: `d-${n}`, sendAt: '2030-01-07T09:00:00Z', state: 'scheduled', resultCode: null, canCancel: true, ...over });
const noHours: WorkingHoursView = { enabled: false, timeZone: null, days: [], startMinute: null, endMinute: null, insideNow: true };
const REMINDERS: WorkspaceReminders = { pushAvailable: false, source: {
  list: async () => reminderList,
  create: async (kind, accountId, target, at) => {
    const made = { ...reminder(`r-${reminderList.length + 1}`, kind, 'messageId' in target ? target.messageId : ''), accountId, dueAt: at.toISOString() };
    reminderList = [...reminderList, made];
    return made;
  },
  cancel: async (id) => {
    const gone = { ...(reminderList.find((r) => r.id === id) as ReminderView), state: 'cancelled' as const };
    reminderList = reminderList.filter((r) => r.id !== id);
    return gone;
  },
  scheduledSends: async () => [scheduledSend(1), scheduledSend(2, { state: 'provider_draft', resultCode: 'draft_changed' })],
  cancelSend: async () => undefined,
  workingHours: async () => noHours,
  setWorkingHours: async () => noHours,
} };
const folderMode = new URLSearchParams(globalThis.location.search).get('folders');
const withFolders = folderMode !== null;
const withStates = folderMode === 'states' || folderMode === 'public';
async function seedFolders(): Promise<void> {
  const own = (position: number, name: string, color: number, senders: string[] = []) => ({
    folder_id: `uf-${position}`, name, icon: 'folder', color, position, notify: false, revision: 1,
    definition: JSON.stringify({ version: 1, senders: senders.map((value) => ({ kind: 'address', value })), cards: [], except: { senders: [], rows: [] } }),
  });
  await store.call('applyUserFolders', [own(1, 'Faturalar', 4, ['can@example.org', 'mehmet@example.com.tr']), own(2, 'Projeler/2026', 1), own(3, 'Sonra', 0)]);
  await store.call('setSetting', 'user_folders.offer', { fields: ['from', 'to_cc', 'subject', 'has_attachment', 'size', 'account'], changes: ['place', 'add', 'close', 'pause', 'resume', 'pin'], limits: {}, history_days: 90 });
  if (folderMode === 'pinned' || folderMode === 'ninth') {
    await store.call('applyUserFolders', [own(1, 'Faturalar', 4, ['can@example.org']), own(2, 'Projeler/2026', 1), own(3, 'Uzun adlı bir müşteri klasörü', 2), own(4, 'Seyahat planları', 5),
      own(5, 'Banka ve kartlar', 3), own(6, 'Bültenler', 0), own(7, 'Site yönetimi', 6), own(8, 'Servisler', 0, ['noreply@service.example']), ...(folderMode === 'ninth' ? [own(9, 'Okul', 2)] : [])].map((f, i) => (i < 8 ? { ...f, pin_position: i + 1 } : f)));
    await store.call('putBody', 'a2', { kind: 'text', text: 'Dünkü toplantının özeti.' }, at(41)); // a frame in the reader, to drag over (P26.08)
  }
  // the most a move has to say: the longest name as its target, and six more folders whose filters take the same sender
  if (folderMode === 'long') {
    const name = (start: string) => start.padEnd(80, ' müşteri sözleşmeleri ve ekleri').slice(0, 79) + '.';
    await store.call('putEnvelope', 'a2', { sender: 'Mehmet Öztürk <mehmet@example.com.tr>', subject: 'Toplantı notları ve sonraki adımlar '.repeat(8), snippet: '' });
    await store.call('applyUserFolders', [own(1, 'Faturalar', 4, ['can@example.org', 'mehmet@example.com.tr']), own(2, name('Projeler/2026'), 1),
      ...[3, 4, 5, 6, 7, 8].map((n) => own(n, name(`Arşiv ${n}`), 0, ['mehmet@example.com.tr']))]);
  }
  if (folderMode === 'ask') await seedAsk();
  if (folderMode === 'line') await seedLines();
  if (folderMode === 'room') await seedRoom();
  if (withStates) await seedStates();
  while ((await store.call('scanFolderChunk', 500)).more);
}
/** P26.16: filters that are too long for the line under the title, and rows that are in other folders too. */
async function seedLines(): Promise<void> {
  const id = (n: number) => `0193d3c2-7a10-7000-8000-${String(n).padStart(12, '0')}`;
  const senders = (...values: string[]) => values.map((value) => ({ kind: 'address', value }));
  const from = (...values: string[]) => ({ field: 'from', any: senders(...values) });
  const subject = (...any: string[]) => ({ field: 'subject', any });
  const filter = (list: string[], cards: object[][] = [], except: object[] = []) => ({
    version: 1, senders: senders(...list), cards: cards.map((rows, i) => ({ id: id(i + 1), rows })), except: { senders: [], rows: except.map((row, i) => ({ id: id(100 + i), ...row })) },
  });
  const two = (more: string[] = []) => filter(['muhasebe@firma.example', 'destek@firma.example'], [[from('bilgi@bulutbayi.example', 'fatura@limanenerji.example', 'post@nordlys.example'), subject('fatura', 'makbuz', ...more)]], [subject('reklam')]);
  const most = filter([], Array.from({ length: 16 }, (_, g) => [
    from(...Array.from({ length: 6 }, (_, i) => `kisi${i}.grup${g}@firma.example`)), subject('fatura', 'makbuz'), { field: 'to_cc', any: senders('ben@example.org', 'biz@example.org') }, { field: 'has_attachment', is: true },
    { field: 'size', larger_than: 5_000_000 }, subject('dekont'), subject('ödeme'), subject('tahsilat'),
  ]), Array.from({ length: 8 }, (_, i) => subject(`reklam ${i}`, 'kampanya')));
  const folders = (waits: object) => ([
    ['four', 'Dört gönderici', filter(['can@example.org', 'mehmet@example.com.tr', 'ayse.demirtas@posta.example', 'yonetim@kiyidernegi.example'])],
    ['many', 'Beş yüz', filter(Array.from({ length: 500 }, (_, i) => `kisi${i}@firma.example`))],
    ['two', 'İki grup', two()], ['paused', 'Durdurulmuş', two()], ['waits', 'Bekleyen', waits], ['most', 'En çok', most],
    ['long', 'Uzun', filter([`bilgi@${'uzun-bir-ad.'.repeat(6)}example`, 'can@baska.example'])],
    ['plain', 'Düz yazı', filter([], [[subject('<b>x</b> {count}', '\u05d7\u05e9\u05d1\u05d5\u05e0\u05d9\u05ea 7')]])],
    ['a', 'Müşteri sözleşmeleri ve ekleri', filter(['can@example.org'])], ['b', 'Seyahat planları ve biletler', filter(['can@example.org'])], ['c', 'Banka hesap özetleri', filter(['can@example.org'])], ['d', 'Vergi', filter(['mehmet@example.com.tr'])],
  ] as const).map(([key, name, definition], i) => ({
    folder_id: `uf-${key}`, name, icon: 'folder', color: i % 7, position: 1 + i, notify: false, revision: 1, definition: JSON.stringify(definition), ...(key === 'paused' ? { paused_at: '2026-12-28T09:00:00Z' } : {}),
  }));
  await store.call('applyUserFolders', folders(two()));
  await store.call('enqueueFolderOp', { kind: 'filter', folder: 'uf-waits', base: JSON.stringify(two()), definition: JSON.stringify(two(['dekont'])) });
  await store.call('applyUserFolders', folders(two(['ödeme'])));
  await store.call('claimFolderOp', new Date().toISOString());
}
/** P26.17: four senders, a label of 63 letters, three groups of three conditions, one group of two; six messages of the first sender. */
async function seedRoom(): Promise<void> {
  const senders = (...values: string[]) => values.map((value) => ({ kind: 'address', value }));
  const subject = (...any: string[]) => ({ field: 'subject', any });
  const from = (...values: string[]) => ({ field: 'from', any: senders(...values) });
  const filter = (list: string[], cards: object[][] = []) => JSON.stringify({
    version: 1, senders: senders(...list), cards: cards.map((rows, i) => ({ id: `0193d3c2-7a10-7000-8000-${String(i + 1).padStart(12, '0')}`, rows })), except: { senders: [], rows: [] },
  });
  await store.call('applyUserFolders', ([
    ['four', 'Dört gönderici', filter(['priya@nairlighting.example', 'can@example.org', 'mehmet@example.com.tr', 'ayse.demirtas@uzun-posta.example'])],
    ['label', 'Uzun', filter([`bilgi@${'a'.repeat(63)}.example`, 'priya@nairlighting.example'])],
    ['groups', 'Üç grup', filter([], ['aydınlatma', 'fatura', 'teklif'].map((word) => [from('priya@nairlighting.example'), subject(word, 'sipariş'), { field: 'size', larger_than: 1000 }]))],
    ['pair', 'İki koşul', filter([], [[from('priya@nairlighting.example'), subject('sipariş')]])],
  ] as const).map(([key, name, definition], i) => ({ folder_id: `uf-${key}`, name, icon: 'folder', color: i, position: 1 + i, notify: false, revision: 1, definition })));
  const ids = Array.from({ length: 6 }, (_, i) => `p${i + 1}`);
  await store.call('upsertMessages', 'acc-a', ids.map((id, i) => msg(id, 100 + i, ['a-in'], true)));
  for (const id of ids) await store.call('putEnvelope', id, { sender: 'Priya Nair <priya@nairlighting.example>', subject: `Sipariş ${id}: aydınlatma`, snippet: '' });
}
/** The newest message is one of 47 of its sender; every mailbox has read all of its mail, so that no number is "at least". */
async function seedAsk(): Promise<void> {
  await store.call('enqueueFolderOp', { kind: 'setting', folder: 'uf-1', set: { pinned: true } });
  const mails = [['g3', 'Emre Koçak <emre.kocak@gmail.com>', 'Merhaba'], ...Array.from({ length: 47 }, (_, i) => [`f${i + 1}`, 'Liman Enerji <fatura@posta.limanenerji.example>', `Fatura ${i + 1}`]), ['g1', 'Emre Koçak <emre.kocak@gmail.com>', 'Marangoz teklifi'], ['g2', 'Oğuz <oguz@yildirimlojistik.example>', 'Teslimat']] as const;
  await store.call('upsertMessages', 'acc-a', mails.map(([id], i) => msg(id as string, 100 + i, ['a-in'], true)));
  for (const [id, sender, subject] of mails) await store.call('putEnvelope', id as string, { sender: sender as string, subject: subject as string, snippet: '' });
  for (const id of ['acc-a', 'acc-b']) await store.call('setCursor', id, 'c0', new Date().toISOString());
}
/** A folder for each state of its page: paused, no match, scanning with and without a match, of a newer app, a filter that waits for an answer. */
async function seedStates(): Promise<void> {
  const from = (value: string) => ({ version: 1, senders: [{ kind: 'address', value }], cards: [] as object[], except: { senders: [], rows: [] } });
  const subject = (value: string) => JSON.stringify({ ...from(''), senders: [], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'subject', any: [value] }] }] });
  const newer = { ...from('can@example.org'), cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'newsletter', is: true }] }] };
  const states = (waits: string) => ([
    ['paused', JSON.stringify(from('can@example.org'))], ['nothing', JSON.stringify(from('kimse@example.org'))], ['scanning', JSON.stringify(from('kimse@example.org'))],
    ['partly', JSON.stringify(from('can@example.org'))], ['newer', JSON.stringify(newer)], ['waits', waits],
  ] as const).map(([state, definition], i) => ({
    folder_id: `uf-${state}`, name: `Durum ${state}`, icon: 'folder', color: i, position: 4 + i, notify: false, revision: 1, definition,
    ...(state === 'paused' ? { paused_at: '2026-12-28T09:00:00Z' } : {}),
  }));
  await store.call('applyUserFolders', states(subject('fatura')));
  // saved here while another device saved something else for the same condition
  await store.call('enqueueFolderOp', { kind: 'filter', folder: 'uf-waits', base: subject('fatura'), definition: subject('makbuz') });
  await store.call('applyUserFolders', states(subject('dekont')));
  await store.call('claimFolderOp', new Date().toISOString());
  // two scans that never end; the others are done, although no mailbox here ever took its snapshot
  const call = store.call.bind(store) as (...args: unknown[]) => Promise<unknown>;
  Object.assign(store, { call: async (...args: unknown[]) => {
    const answer = await call(...args);
    return args[0] !== 'folderScanProgress' ? answer
      : (answer as { folderId: string }[]).map((p) => ({ ...p, total: 20_000, ...(['uf-scanning', 'uf-partly'].includes(p.folderId) ? { done: 6400, complete: false } : { done: 20_000, complete: true }) }));
  } });
}
// no server answers here; the filters run over the mail as in the app
const scanner = new FolderScanner({ store, onChange: () => synced() });
/** What was done to the first folder, for its list of changes (P25.09). */
const HISTORY = [
  { operation_id: 'op-4', kind: 'pause' as const, changes: '{"version":1,"changes":[{"pause":{"folder":"uf-1","at":"2026-12-28T09:00:00Z"}}]}', message_count: 0, applied_at: '2026-12-28T09:00:00Z' },
  { operation_id: 'op-3', kind: 'move' as const, changes: '{"version":1,"changes":[{"place":{"messages":[],"to":"uf-1"}},{"add":{"folder":"uf-1","sender":{"kind":"address","value":"mehmet@example.com.tr"}}}]}', message_count: 3, applied_at: '2026-12-27T14:30:00Z' },
  { operation_id: 'op-2', kind: 'edit' as const, changes: '{"version":1,"changes":[{"edit":{"folder":"uf-1","removed":[],"added":[{"card":{"id":"0193d3c2-7a10-7000-8000-00000000c001","rows":[{"field":"subject","any":["fatura"]}]}}]}}]}', message_count: 0, applied_at: '2026-12-26T08:05:00Z', undone_at: '2026-12-26T08:06:00Z' },
  { operation_id: 'op-1', kind: 'create' as const, changes: '{"version":1,"changes":[{"create":{"folder":"uf-1"}}]}', message_count: 0, applied_at: '2026-12-25T10:00:00Z' },
];
const FOLDERS = createUserFolderSource(store, () => void scanner.run(), {
  history: async (id) => {
    if (withStates) throw new UnansweredError();
    return { operations: id === 'uf-1' ? HISTORY : [] };
  },
  temporary: folderMode === 'public',
});
const withDrafts = new URLSearchParams(globalThis.location.search).get('drafts') === '1';
const seeded = seed().then(() => (withDrafts ? seedDrafts() : withSends ? seedSends() : withLong ? addLong(LONG).then(() => (withFolders ? seedFolders() : undefined)) : withFolders ? seedFolders() : undefined));
Object.assign(globalThis, {
  __towhomE2E: {
    seeded,
    actions: () => store.call('listActions'),
    deliver: (n: number) => addLong(n).then(() => synced()),
    density: (density: 'compact' | 'comfortable') => saveAppearance(null, { density }),
    textScale: (textScale: number) => saveAppearance(null, { textScale }),
  },
});

const params = new URLSearchParams(globalThis.location.search);
const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
const actions = params.get('actions') === '1' ? { actions: { noticeMs: 0 }, search: {} } : undefined;
const commands = params.get('commands') === '1' ? { device: 'web' as const } : undefined;
const choice = <T extends string>(name: string, allowed: readonly T[], fallback: T): T =>
  (allowed as readonly string[]).includes(params.get(name) ?? '') ? (params.get(name) as T) : fallback;
applyAppearance(document.documentElement, {
  theme: params.get('theme') === 'dark' ? 'dark' : 'light',
  contrast: choice('contrast', ['standard', 'more', 'system'], 'standard'),
  density: params.get('density') === 'compact' ? 'compact' : 'comfortable',
  motion: choice('motion', ['full', 'reduced', 'system'], 'reduced'),
  transparency: choice('transparency', ['full', 'reduced', 'system'], 'system'),
  textScale: Number(params.get('textScale') ?? '1'),
});
document.documentElement.dir = params.get('dir') === 'rtl' ? 'rtl' : 'ltr';
document.documentElement.lang = locale;

function Harness() {
  const [ready, setReady] = useState(false);
  const [draftId, setDraftId] = useState<string | null>(null);
  const [list, setList] = useState<'unsent' | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  useEffect(() => {
    let live = true;
    synced = () => setRefreshKey((n) => n + 1);
    void seeded.then(() => live && setReady(true));
    return () => {
      live = false;
    };
  }, []);
  return (
    <main id="app-root" data-seeded={ready}>
      <I18nProvider locale={locale}>
        {ready ? <div className="signed-in"><div className="signed-in-mail" data-mail-section="mail"><MailWorkspace classification reopen={{ draftId, list, done: () => {
          setDraftId(null);
          setList(null);
        } }} store={store} bodySource={unavailableBodySource} refreshKey={refreshKey} {...(commands ? { commands } : {})} {...actions}
          {...(withReminders ? { reminders: REMINDERS } : {})}
          {...(withFolders ? { userFolders: FOLDERS } : {})}
          {...(params.get('foot') === '1' ? { onSettings: () => undefined } : {})}
          {...(withSenders ? { senders: SENDERS } : {})}
          {...(withDrafts || withSends ? { library: { entries: ['drafts'] as const, open: () => undefined } } : {})} />
          {withSends ? <div className="shell-notices"><OutgoingBar store={store} onOpen={setDraftId} onUnsent={() => setList('unsent')} /></div> : null}</div></div> : null}
      </I18nProvider>
    </main>
  );
}

const style = document.createElement('style');
style.textContent = buildStylesheet() + buildLayoutStylesheet();
document.head.append(style);
const container = document.getElementById('root');
if (!container) throw new Error('#root element missing');
createRoot(container).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
