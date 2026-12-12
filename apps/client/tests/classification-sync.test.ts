// SPDX-License-Identifier: AGPL-3.0-only
// P10.10 acceptance — classification to the client. Expected behaviour from TODO P10.10 ("Decision + reason codes in
// sync → applyClassifications; the caller's Screener choices too → recordScreenerChoice, so a choice made on another
// device applies here"), docs/architecture/sync.md (snapshot pages and change pages are applied in one local
// transaction; unknown kinds are ignored) and docs/product/ux.md (UX-01 Important / review surface, UX-10 Screener):
//   * a snapshot message's classification lands in the store: Important, the review surface and "Why important?"
//     reason codes follow it; a message without one stays pending on the review surface;
//   * a `priority.updated` change replaces the result (an override on another device, VIP included) and its Screener
//     state is recorded for the sender: deny keeps the sender's mail in "Screened out", none clears the choice;
//   * a Screener choice whose sender is not known yet applies once the envelope arrives;
//   * a stale result (older message revision) never replaces a newer one; an invalid result (text instead of codes)
//     or an unknown message is skipped without failing the page; the cursor still advances;
//   * nothing is queued as a provider action (I-07).
import { describe, expect, it } from 'vitest';
import type { Change, MessageClassification, MessageMeta } from '../src/generated/api';
import { LocalStore, type StoredMessage } from '../src/store/localStore';
import { MemoryKeyStore } from '../src/store/keyStore';
import type { LocalProfile } from '../src/store/profile';
import { account, folder, memDb, message } from './store-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const ACC = 'acc-a';
const T0 = Date.parse('2026-12-01T00:00:00Z');
const iso = (i: number) => new Date(T0 + i * 60_000).toISOString();

const k = (over: Partial<MessageClassification> = {}): MessageClassification => ({
  decision: 'important', reasons: ['deadline'], provenance: 'model', score: 0.91, model_version: 'dm-1',
  message_revision: 1, screener: 'none', ...over,
});

let seq = 0;
const priority = (messageId: string, c: MessageClassification | undefined, revision = 1): Change => {
  seq += 1;
  return {
    seq, event_id: `ev-${seq}`, kind: 'priority.updated', entity_id: messageId, entity_revision: revision, fields: [],
    ...(c ? { classification: c } : {}),
  };
};

const withK = (m: MessageMeta, c?: MessageClassification): MessageMeta => (c ? { ...m, classification: c } : m);

/**
 * Account A, inbox. One snapshot page:
 *   imp   boss@example.com      important (deadline)
 *   news  promo@örnek.com.tr    not important
 *   unk   (no classification yet)
 *   late  promo@örnek.com.tr    needs review; its envelope arrives after the classification
 */
async function fixture() {
  seq = 0;
  const db = await memDb();
  const store = await LocalStore.open({ db, profile: P, keyStore: new MemoryKeyStore() });
  await store.applySnapshotPage(ACC, {
    account: account(ACC),
    folders: [folder('in', 'Gelen Kutusu', 'inbox')],
    messages: [
      withK(message('late', iso(40), ['in']), k({ decision: 'needs_review', reasons: [], score: 0.5 })),
      withK(message('unk', iso(30), ['in'])),
      withK(message('news', iso(20), ['in']), k({ decision: 'not_important', reasons: [], score: 0.04 })),
      withK(message('imp', iso(10), ['in']), k()),
    ],
    cursor: 'cur.0',
  }, true);
  await store.putEnvelope('imp', { sender: 'Patron <boss@example.com>', subject: 'Teklif', snippet: '' });
  await store.putEnvelope('news', { sender: 'Kampanya <promo@örnek.com.tr>', subject: 'İndirim', snippet: '' });
  await store.putEnvelope('unk', { sender: 'Bilinmeyen <who@example.net>', subject: 'Selam', snippet: '' });
  return { db, store };
}

const ids = (rows: readonly StoredMessage[]) => rows.map((m) => m.messageId);

describe('classification to the client (P10.10)', () => {
  it('a snapshot delivers decision and reason codes into Important and the review surface', async () => {
    const { store } = await fixture();
    expect(ids(await store.listInbox({ view: 'important' }))).toEqual(['imp']);
    expect(ids(await store.listInbox({ view: 'review' }))).toEqual(['late', 'unk']);
    expect((await store.getMessage('imp'))?.importance).toEqual({ decision: 'important', reasons: ['deadline'] });
    expect((await store.getMessage('news'))?.importance).toEqual({ decision: 'not_important', reasons: [] });
    expect((await store.getMessage('unk'))?.importance).toEqual({ decision: 'pending', reasons: [] });
    expect(await store.inboxCounts()).toEqual({ importantUnread: 1, review: 2 });
  });

  it('a priority change from another device replaces the result: VIP, a correction, a late classification', async () => {
    const { store } = await fixture();
    const res = await store.applyChangePage(ACC, {
      changes: [
        priority('news', k({ decision: 'important', reasons: ['vip_sender'], provenance: 'user_override', score: 0.04 })),
        priority('imp', k({ decision: 'not_important', reasons: [], provenance: 'user_override' })),
        priority('unk', k({ decision: 'important', reasons: ['reply_expected', 'urgent'] })),
      ],
      next_cursor: 'cur.3', has_more: false,
    });
    expect(res).toEqual({ applied: 3, skipped: 0, resync: false });
    expect(ids(await store.listInbox({ view: 'important' }))).toEqual(['unk', 'news']);
    expect((await store.getMessage('news'))?.importance).toEqual({ decision: 'important', reasons: ['vip_sender'] });
    expect((await store.getMessage('unk'))?.importance).toEqual({ decision: 'important', reasons: ['reply_expected', 'urgent'] });
    expect((await store.getSyncState(ACC))?.cursor).toBe('cur.3');
  });

  it('a Screener deny made on another device keeps the sender screened out here; none clears it', async () => {
    const { store } = await fixture();
    await store.setScreener(true, iso(0));
    // every message of the sender is new after iso(0): both wait in the Screener ('late' too: its sender is not
    // known yet, and new mail waits until it is, review P10-R0-6)
    expect(ids(await store.listInbox({ view: 'screener' }))).toEqual(['late', 'unk', 'news', 'imp']);
    await store.applyChangePage(ACC, {
      changes: [priority('news', k({ decision: 'not_important', reasons: [], screener: 'deny' }))],
      next_cursor: 'cur.1', has_more: false,
    });
    expect(ids(await store.listInbox({ view: 'screened_out' }))).toEqual(['news']);
    expect(ids(await store.listInbox({ view: 'screener' }))).toEqual(['late', 'unk', 'imp']);
    await store.applyChangePage(ACC, {
      changes: [priority('imp', k({ screener: 'allow' })), priority('news', k({ decision: 'not_important', reasons: [], screener: 'none' }))],
      next_cursor: 'cur.2', has_more: false,
    });
    expect(ids(await store.listInbox({ view: 'screened_out' }))).toEqual([]);
    expect(ids(await store.listInbox({ view: 'screener' }))).toEqual(['late', 'unk', 'news']);
    expect(ids(await store.listInbox({ view: 'important' }))).toEqual(['imp']);
    expect(await store.listActions()).toEqual([]);
  });

  it('a Screener choice whose sender is not known yet applies when the envelope arrives', async () => {
    const { store } = await fixture();
    await store.setScreener(true, iso(0));
    await store.applyChangePage(ACC, {
      changes: [priority('late', k({ decision: 'needs_review', reasons: [], screener: 'deny' }))],
      next_cursor: 'cur.1', has_more: false,
    });
    expect(ids(await store.listInbox({ view: 'screened_out' }))).toEqual([]);
    await store.putEnvelope('late', { sender: 'PROMO@örnek.com.tr', subject: 'Son gün', snippet: '' });
    // the same sender (other letter case): both of its messages are screened out
    expect(ids(await store.listInbox({ view: 'screened_out' }))).toEqual(['late', 'news']);
  });

  it('skips stale, invalid and unknown results without failing the page', async () => {
    const { store } = await fixture();
    await store.applyChangePage(ACC, {
      changes: [priority('imp', k({ decision: 'needs_review', reasons: [], message_revision: 3 }), 3)],
      next_cursor: 'cur.1', has_more: false,
    });
    const res = await store.applyChangePage(ACC, {
      changes: [
        priority('imp', k({ decision: 'important', message_revision: 2 }), 2),
        priority('news', k({ reasons: ['Fatura son ödeme çarşamba'] })),
        priority('nope', k()),
        priority('unk', undefined),
      ],
      next_cursor: 'cur.5', has_more: false,
    });
    expect(res).toEqual({ applied: 0, skipped: 4, resync: false });
    expect((await store.getMessage('imp'))?.importance).toEqual({ decision: 'needs_review', reasons: [] });
    expect((await store.getMessage('news'))?.importance).toEqual({ decision: 'not_important', reasons: [] });
    expect((await store.getMessage('unk'))?.importance).toEqual({ decision: 'pending', reasons: [] });
    expect((await store.getSyncState(ACC))?.cursor).toBe('cur.5');
  });
});
