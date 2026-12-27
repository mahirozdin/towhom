// SPDX-License-Identifier: AGPL-3.0-only
// P12.02 acceptance (pure parts + store): compose safety and Undo Send. Expected values come from docs/product/ux.md
// ("Compose": Reply-All preview, external-domain warning, BCC leak prevention, provider-specific size limits; "Mail
// actions and undo": Undo Send is a 5–30 s configurable pre-submission delay, not a recall) and blueprint §3.4:
//   * Reply all goes to Reply-To (or From) plus To, Cc kept, the user's own addresses never included, no duplicates;
//     replying to one's own message goes to its recipients; a copy received as Bcc is detected;
//   * external recipients only for an organization mailbox (a personal Gmail/Outlook mailbox has no boundary);
//   * a long visible list across several outside domains suggests Bcc;
//   * the size estimate counts binary parts base64-encoded; warn from 90 % of the limit, block over it;
//   * the Undo Send window is a whole number within 5–30 s (default 10 s);
//   * the store holds a queued send until its window ends: no dispatcher claims it earlier, a cancel within the window
//     always succeeds, the hold survives a restart, and it is capped at 30 s; it starts once the message is stored, also
//     when the device stopped between the two writes (P22.16).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bareAddress, bccLeak, domainOf, externalRecipients, receivedAsBcc, replyAllRecipients, sendReview,
} from '../src/composer/guards';
import { base64Size, dataUrlBytes, estimateMessageBytes, HEADER_ALLOWANCE, megabytes, sizeState } from '../src/composer/size';
import { secondsLeft, undoSendSeconds } from '../src/composer/undoSend';
import { MemoryKeyStore } from '../src/store/keyStore';
import { DraftError } from '../src/store/drafts';
import { LocalStore } from '../src/store/localStore';
import { account, folder, memDb, message, wrapDb } from './store-support';

const ME = 'ayse@acme.com.tr';

describe('addresses', () => {
  it('bare addresses and domains, display names and case folded, junk empty', () => {
    expect(bareAddress('  Ayşe Yılmaz <Ayse@ACME.com.tr> ')).toBe('ayse@acme.com.tr');
    expect(bareAddress('not an address')).toBe('');
    expect(domainOf('Bora <bora@Örnek.com.tr>')).toBe('örnek.com.tr');
    expect(domainOf('')).toBe('');
  });
});

describe('reply all', () => {
  const original = { from: ['Bora <bora@client.example>'], to: [ME, 'can@acme.com.tr'], cc: ['deniz@partner.example', 'BORA@client.example', ''] };

  it('goes to the sender plus To, keeps Cc, never to the user, no duplicates', () => {
    expect(replyAllRecipients(original, [ME])).toEqual({ to: ['bora@client.example', 'can@acme.com.tr'], cc: ['deniz@partner.example'] });
  });
  it('Reply-To replaces the sender; an alias of the user is dropped too', () => {
    const r = replyAllRecipients({ ...original, replyTo: ['list@lists.example'], cc: ['ayse.alias@acme.com.tr'] }, [ME, 'Ayse.Alias@acme.com.tr']);
    expect(r).toEqual({ to: ['list@lists.example', 'can@acme.com.tr'], cc: [] });
  });
  it('a reply to one’s own message goes to its recipients again', () => {
    expect(replyAllRecipients({ from: [ME], to: ['x@a.example', 'y@b.example'], cc: [] }, [ME])).toEqual({ to: ['x@a.example', 'y@b.example'], cc: [] });
  });
  it('detects a copy received as Bcc (only with known own addresses)', () => {
    expect(receivedAsBcc({ from: ['b@x.example'], to: ['c@y.example'], cc: [] }, [ME])).toBe(true);
    expect(receivedAsBcc(original, [ME])).toBe(false);
    expect(receivedAsBcc({ from: ['b@x.example'], to: ['c@y.example'], cc: [] }, [])).toBe(false);
  });
});

describe('external recipients and Bcc suggestion', () => {
  it('an organization mailbox lists recipients outside its domains', () => {
    const r = { to: ['can@acme.com.tr', 'Bora <bora@client.example>'], cc: ['deniz@partner.example', 'bora@client.example'] };
    expect(externalRecipients(r, [ME])).toEqual(['bora@client.example', 'deniz@partner.example']);
    expect(externalRecipients({ to: ['can@acme.com.tr'], cc: [] }, [ME])).toEqual([]);
  });
  it('a personal mailbox at a public mail service, or unknown own addresses: no boundary', () => {
    expect(externalRecipients({ to: ['bora@client.example'], cc: [] }, ['me@gmail.com'])).toEqual([]);
    expect(externalRecipients({ to: ['bora@client.example'], cc: [] }, [])).toEqual([]);
  });
  it('ten visible recipients across three outside domains suggest Bcc; nine, or two domains, do not', () => {
    const many = (n: number, domains: number) => Array.from({ length: n }, (_, i) => `p${i}@d${i % domains}.example`);
    expect(bccLeak({ to: many(10, 3), cc: [] }, [ME])).toBe(true);
    expect(bccLeak({ to: many(5, 3), cc: many(10, 3).slice(5) }, [])).toBe(true);
    expect(bccLeak({ to: many(9, 3), cc: [] }, [ME])).toBe(false);
    expect(bccLeak({ to: many(12, 2), cc: [] }, [ME])).toBe(false);
    // Hidden recipients are what Bcc is for: they never count.
    expect(bccLeak({ to: many(2, 2), cc: [], bcc: many(20, 5) }, [ME])).toBe(false);
  });
  it('the review: null when nothing needs confirming; a Reply all is always previewed', () => {
    expect(sendReview({ to: ['can@acme.com.tr'], cc: [] }, { own: [ME] })).toBeNull();
    const reply = sendReview({ to: ['can@acme.com.tr', 'Can@ACME.com.tr'], cc: [] }, { own: [ME], replyAllOf: { from: ['can@acme.com.tr'], to: [ME], cc: [] } });
    expect(reply).toEqual({ external: [], bccLeak: false, replyAll: { to: ['can@acme.com.tr'], cc: [] }, revealsBcc: false });
    expect(sendReview({ to: ['bora@client.example'], cc: [] }, { own: [ME] })?.external).toEqual(['bora@client.example']);
  });
});

describe('size limits', () => {
  it('base64 with line breaks; data: URL bytes', () => {
    expect(base64Size(3)).toBe(4 + 2);
    expect(base64Size(57)).toBe(76 + 2);
    expect(base64Size(58)).toBe(80 + 4);
    expect(dataUrlBytes('data:image/png;base64,AAAA')).toBe(3);
    expect(dataUrlBytes('data:image/png;base64,AA==')).toBe(1);
    expect(dataUrlBytes('https://example.org/x.png')).toBe(0);
  });
  it('estimate: header room + UTF-8 text + encoded parts', () => {
    expect(estimateMessageBytes({ subject: 'ğ', text: 'şı' })).toBe(HEADER_ALLOWANCE + 2 + 4);
    expect(estimateMessageBytes({ subject: '', text: '', inline: { a: 'data:image/png;base64,AAAA' }, attachments: [57] })).toBe(HEADER_ALLOWANCE + 6 + 78);
  });
  it('near from 90 % of the limit, over above it, no limit = ok', () => {
    expect(sizeState(899, 1000)).toBe('ok');
    expect(sizeState(900, 1000)).toBe('near');
    expect(sizeState(1000, 1000)).toBe('near');
    expect(sizeState(1001, 1000)).toBe('over');
    expect(sizeState(10 ** 9, undefined)).toBe('ok');
    expect(sizeState(10 ** 9, 0)).toBe('ok');
    expect(megabytes(25_000_000, 'en')).toBe('25.0');
    expect(megabytes(120_000, 'tr')).toBe('0,1');
    expect(megabytes(0, 'tr')).toBe('0,0');
  });
});

describe('Undo Send window', () => {
  it('a whole number of seconds within 5–30, default 10', () => {
    expect(undoSendSeconds(null)).toBe(10);
    expect(undoSendSeconds('20')).toBe(10);
    expect(undoSendSeconds(Number.NaN)).toBe(10);
    expect(undoSendSeconds(1)).toBe(5);
    expect(undoSendSeconds(45)).toBe(30);
    expect(undoSendSeconds(19.6)).toBe(20);
  });
  it('seconds left round up and stop at 0', () => {
    expect(secondsLeft(10_000, 0)).toBe(10);
    expect(secondsLeft(10_000, 1)).toBe(10);
    expect(secondsLeft(10_000, 9_001)).toBe(1);
    expect(secondsLeft(10_000, 12_000)).toBe(0);
  });
});

// A UUIDv7: a local draft under a version 4 UUID is re-keyed when the store reopens (P16.25).
const D1 = '00000000-0000-7000-8000-000000000001';
const T = (s: number) => new Date(Date.parse('2026-12-13T10:00:00Z') + s * 1000).toISOString();

async function openStore(db?: Awaited<ReturnType<typeof memDb>>, keyStore = new MemoryKeyStore()) {
  const d = db ?? await memDb();
  const store = await LocalStore.open({ db: d, profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore });
  return { store, db: d, keyStore };
}

describe('store: the Undo Send hold', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('no claim before the window ends; a cancel within it takes the send back', async () => {
    const { store } = await openStore();
    await store.upsertAccount(account('acc-1'));
    await store.saveDraft({ draftId: D1, accountId: 'acc-1', to: ['bora@client.example'], cc: [], subject: 'Teklif', body: 'Merhaba' }, T(0));
    const q = await store.queueSend(D1, T(0), 10_000);
    expect(q.sendAfter).toBe(T(10));
    expect(await store.claimSend(D1, q.sendKey as string, T(9.999))).toBeNull();
    const back = await store.cancelSend(D1, T(9.5));
    expect(back).toMatchObject({ status: 'draft', sendKey: null, sendAfter: null });
    // queued again without a hold: claimable at once (the dispatcher path is unchanged)
    const again = await store.queueSend(D1, T(20));
    expect(again.sendAfter).toBeNull();
    expect(await store.claimSend(D1, again.sendKey as string, T(20))).not.toBeNull();
    await store.close();
  });

  it('claimable once the window is over; the hold survives a restart; it is capped at 30 s', async () => {
    // a database that survives close, as the OPFS file does
    const first = await openStore(wrapDb(await memDb(), { close: () => undefined }));
    await first.store.upsertAccount(account('acc-1'));
    await first.store.saveDraft({ draftId: D1, accountId: 'acc-1', to: ['bora@client.example'], cc: [], subject: '', body: 'x' }, T(0));
    const q = await first.store.queueSend(D1, T(0), 120_000);
    expect(q.sendAfter).toBe(T(30));
    // a repeat press keeps the first key and window
    expect(await first.store.queueSend(D1, T(5), 5_000)).toMatchObject({ sendKey: q.sendKey, sendAfter: T(30) });
    await first.store.close();
    const { store } = await openStore(first.db, first.keyStore);
    expect((await store.getDraft(D1))?.sendAfter).toBe(T(30));
    expect(await store.claimSend(D1, q.sendKey as string, T(29))).toBeNull();
    const claimed = await store.claimSend(D1, q.sendKey as string, T(30));
    expect(claimed?.claimedAt).toBe(T(30));
    await expect(store.cancelSend(D1, T(31))).rejects.toBeInstanceOf(DraftError);
    await store.close();
  });

  it('own addresses: From of cached sent mail, normalized and de-duplicated; empty without sent mail', async () => {
    const { store } = await openStore();
    await store.upsertAccount(account('acc-1'));
    await store.upsertFolders('acc-1', [folder('in', 'Gelen', 'inbox'), folder('sent', 'Gönderilmiş', 'sent')]);
    expect(await store.ownAddresses('acc-1')).toEqual([]);
    await store.upsertMessages('acc-1', [message('s1', T(1), ['sent']), message('s2', T(2), ['sent']), message('i1', T(3), ['in'])]);
    await store.putEnvelope('s1', { sender: 'Ayşe <ayse@acme.com.tr>', subject: 'a', snippet: '' }, [{ role: 'from', address: 'Ayşe <AYSE@acme.com.tr>' }, { role: 'to', address: 'bora@client.example' }]);
    await store.putEnvelope('s2', { sender: 'Ayşe', subject: 'b', snippet: '' }, [{ role: 'from', address: 'satis@acme.com.tr' }]);
    await store.putEnvelope('i1', { sender: 'Bora', subject: 'c', snippet: '' }, [{ role: 'from', address: 'bora@client.example' }, { role: 'to', address: 'ayse@acme.com.tr' }]);
    expect((await store.ownAddresses('acc-1')).sort()).toEqual(['ayse@acme.com.tr', 'satis@acme.com.tr']);
    expect(await store.ownAddresses('acc-2')).toEqual([]);
    await store.close();
  });

  // P22.16: a large file takes seconds to store. A database whose writes of a draft take `ms` of the fake clock.
  async function slowDb(ms: number, broken: { hold: boolean } = { hold: false }) {
    const real = await memDb();
    return wrapDb(real, {
      close: () => undefined,
      exec: (sql, opts) => {
        if (broken.hold && sql.includes('INTO send_holds')) throw new Error('disk I/O error');
        if (sql.startsWith('INSERT INTO local_drafts')) vi.setSystemTime(Date.now() + ms);
        return opts ? real.exec(sql, opts) : real.exec(sql);
      },
    });
  }
  const save = (store: LocalStore) =>
    store.saveDraft({ draftId: D1, accountId: 'acc-1', to: ['bora@client.example'], cc: [], subject: 'Plan', body: 'Ekte' });

  it('the window starts when the message is stored, however long that took (P22.16)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(T(0)) });
    const { store, db, keyStore } = await openStore(await slowDb(8_000));
    await store.upsertAccount(account('acc-1'));
    await save(store); // until T(8)
    const q = await store.queueSend(D1, undefined, 5_000); // stored at T(16)
    expect(q).toMatchObject({ status: 'pending_send', sendAfter: T(21) });
    expect(await store.getDraft(D1)).toEqual(q);
    expect(await store.listDrafts('acc-1')).toEqual([q]);
    expect(await store.listDrafts()).toEqual([q]);
    expect(await store.claimSend(D1, q.sendKey as string, T(20.999))).toBeNull();
    await store.close();
    const again = await openStore(db, keyStore);
    expect((await again.store.getDraft(D1))?.sendAfter).toBe(T(21));
    // a later write of the row (what a save at the provider reached) keeps it
    await again.store.recordDraftProvider(D1, { revision: 1, saved: 1 });
    expect((await again.store.getDraft(D1))?.sendAfter).toBe(T(21));
    expect(await again.store.claimSend(D1, q.sendKey as string, T(21))).not.toBeNull();
    await again.store.close();
  });

  it('a cancelled send leaves no window behind for the next one (P22.16)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(T(0)) });
    const { store, db } = await openStore();
    await store.upsertAccount(account('acc-1'));
    await save(store);
    await store.queueSend(D1, undefined, 30_000);
    expect(await store.cancelSend(D1)).toMatchObject({ status: 'draft', sendAfter: null });
    expect(await store.getDraft(D1)).toMatchObject({ status: 'draft', sendAfter: null });
    const holds = () => db.selectValue('SELECT count(*) FROM send_holds');
    expect(holds()).toBe(0);
    await store.queueSend(D1, undefined, 30_000);
    expect(holds()).toBe(1);
    await store.deleteDraft(D1);
    expect(holds()).toBe(0);
    await save(store);
    const q = await store.queueSend(D1);
    expect((await store.getDraft(D1))?.sendAfter).toBeNull();
    expect(await store.claimSend(D1, q.sendKey as string)).not.toBeNull();
    await store.close();
  });

  it('interrupted between the message and its window: kept, held for a whole window after the restart, one key (P22.16)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(T(0)) });
    const broken = { hold: true };
    const { store, db, keyStore } = await openStore(await slowDb(0, broken));
    await store.upsertAccount(account('acc-1'));
    await save(store);
    const q = await store.queueSend(D1, undefined, 10_000);
    expect(q).toMatchObject({ status: 'pending_send', sendAfter: null });
    await store.close();
    broken.hold = false;
    vi.setSystemTime(T(3600));
    const again = await openStore(db, keyStore);
    const held = await again.store.getDraft(D1);
    expect(held).toMatchObject({ status: 'pending_send', sendKey: q.sendKey, subject: 'Plan', sendAfter: T(3610) });
    expect(await again.store.claimSend(D1, q.sendKey as string)).toBeNull();
    // a second restart does not start it over
    vi.setSystemTime(T(3605));
    await again.store.close();
    const third = await openStore(db, keyStore);
    expect((await third.store.getDraft(D1))?.sendAfter).toBe(T(3610));
    expect(await third.store.claimSend(D1, q.sendKey as string, T(3610))).toMatchObject({ sendKey: q.sendKey });
    expect(await third.store.claimSend(D1, q.sendKey as string, T(3611))).toBeNull();
    await third.store.close();
  });

  it('interrupted without a restart: nobody sends it before a whole window; it can be cancelled (P22.16)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(T(0)) });
    const broken = { hold: true };
    const { store } = await openStore(await slowDb(0, broken));
    await store.upsertAccount(account('acc-1'));
    await save(store);
    const q = await store.queueSend(D1, undefined, 10_000);
    broken.hold = false;
    expect(await store.claimSend(D1, q.sendKey as string, T(60))).toBeNull();
    expect((await store.getDraft(D1))?.sendAfter).toBe(T(70));
    expect(await store.claimSend(D1, q.sendKey as string, T(69))).toBeNull();
    expect(await store.cancelSend(D1, T(69))).toMatchObject({ status: 'draft', sendKey: null, sendAfter: null });
    await store.close();
  });
});
