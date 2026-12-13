// SPDX-License-Identifier: AGPL-3.0-only
// P10.06 acceptance — Screener (UX-10). Expected behaviour from docs/product/ux.md (UX-10: "Default off. When on,
// first-time senders wait in a Screener view for allow/deny; nothing is deleted or moved at the provider"),
// docs/product/smart-boxes.md (Screener is a Focus view "when enabled"; Screener allow/deny is a user override, the
// newest explicit override wins) and ADR-0019 (allow/deny is a per-user sender decision stored as the override
// `screener_allow` / `screener_deny`; it never deletes mail and never moves anything at the provider):
//   * off by default: every view is as before, the Screener view is empty, no screener count;
//   * on: mail from a sender that is new to the user (no mail from them before the Screener was switched on, never
//     written to by the user, no decision) waits in the Screener view and is kept out of Important, Needs review and
//     All Inbox; known senders and senders the user wrote to are not screened; new mail whose sender is not known
//     yet (envelope not synced: snapshot and change sync carry no From) waits too until its sender is known (review
//     P10-R0-6: before, it skipped the Screener and showed in Important);
//   * the same address is one sender across mailboxes and letter case;
//   * allow lets every message of the sender into the inbox views, deny keeps them in "Screened out" (not deleted);
//     the newest choice wins; clearing a choice puts the sender back in the Screener;
//   * switching the Screener off shows everything again; switching it on later treats senders who already wrote as
//     known;
//   * nothing is moved, deleted or queued as a provider action (I-07, E09 on the client side);
//   * the decision reaches the backend as the documented override kind (`POST /v1/classifications/{id}/override`)
//     and the store records the server's answer.
import { describe, expect, it, vi } from 'vitest';
import { LocalStore, type StoredMessage } from '../src/store/localStore';
import { MemoryKeyStore } from '../src/store/keyStore';
import type { ClassificationInput } from '../src/store/importance';
import { ScreenerError } from '../src/store/screener';
import { createScreenerDecider } from '../src/sync/screener';
import type { LocalProfile } from '../src/store/profile';
import { account, containsText, fileBytes, folder, memDb, message } from './store-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const T0 = Date.parse('2026-12-01T00:00:00Z');
const iso = (i: number) => new Date(T0 + i * 60_000).toISOString();
const SINCE = iso(100);

const important = (messageId: string): ClassificationInput =>
  ({ messageId, decision: 'important', reasons: ['deadline'], score: 0.9, modelVersion: 'dm-1', revision: 1 });

/**
 * Mailbox A (inbox, sent) and B (inbox). The Screener is switched on at minute 100 by the tests that need it.
 *   old1  old@örnek.com.tr      A inbox  minute 10 (before the Screener: the sender is known)
 *   o2    old@örnek.com.tr      A inbox  minute 110
 *   s1    me → friend@example.org  A sent  minute 105 (the user wrote to friend)
 *   r1    friend@example.org    A inbox  minute 140
 *   n1    new@example.net       A inbox  minute 120 (important)
 *   n2    NEW@Example.NET       B inbox  minute 130 (same sender, other mailbox, other case)
 *   d1    spam@example.biz      A inbox  minute 150
 *   x1    (no envelope yet)     A inbox  minute 160 (after the switch: waits until its sender is known)
 */
async function fixture() {
  const db = await memDb();
  const store = await LocalStore.open({ db, profile: P, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc-a'));
  await store.upsertAccount(account('acc-b'));
  await store.upsertFolders('acc-a', [folder('a-in', 'Gelen Kutusu', 'inbox'), folder('a-sent', 'Gönderilmiş', 'sent')]);
  await store.upsertFolders('acc-b', [folder('b-in', 'INBOX', 'inbox')]);
  await store.upsertMessages('acc-a', [
    message('old1', iso(10), ['a-in']), message('o2', iso(110), ['a-in']), message('s1', iso(105), ['a-sent']),
    message('r1', iso(140), ['a-in']), message('n1', iso(120), ['a-in']), message('d1', iso(150), ['a-in']),
    message('x1', iso(160), ['a-in']),
  ]);
  await store.upsertMessages('acc-b', [message('n2', iso(130), ['b-in'])]);
  await store.putEnvelope('old1', { sender: 'Eski Dost <old@örnek.com.tr>', subject: 'Merhaba', snippet: '' });
  await store.putEnvelope('o2', { sender: 'Eski Dost <old@örnek.com.tr>', subject: 'Yine ben', snippet: '' });
  await store.putEnvelope('s1', { sender: 'Me <me@example.com>', subject: 'Hi friend', snippet: '' },
    [{ role: 'from', address: 'me@example.com' }, { role: 'to', address: 'Friend <friend@example.org>' }]);
  await store.putEnvelope('r1', { sender: 'Friend <friend@example.org>', subject: 'Re: Hi friend', snippet: '' });
  await store.putEnvelope('n1', { sender: 'Yeni Gönderen <new@example.net>', subject: 'İlk ileti', snippet: '' });
  await store.putEnvelope('n2', { sender: 'NEW@Example.NET', subject: 'İkinci ileti', snippet: '' });
  await store.putEnvelope('d1', { sender: 'Promo <spam@example.biz>', subject: 'You won', snippet: '' });
  await store.applyClassifications('acc-a', [important('n1'), important('o2')]);
  return { db, store };
}

const ids = (rows: readonly StoredMessage[]) => rows.map((m) => m.messageId);

describe('Screener — store views (UX-10)', () => {
  it('is off by default: inbox views are unchanged, the Screener view is empty, no screener count', async () => {
    const { store } = await fixture();
    expect(await store.getScreener()).toEqual({ enabled: false, since: null });
    expect(ids(await store.listInbox({ view: 'all' }))).toEqual(['x1', 'd1', 'r1', 'n2', 'n1', 'o2', 'old1']);
    expect(ids(await store.listInbox({ view: 'important' }))).toEqual(['n1', 'o2']);
    expect(ids(await store.listInbox({ view: 'screener' }))).toEqual([]);
    expect(ids(await store.listInbox({ view: 'screened_out' }))).toEqual([]);
    expect(await store.inboxCounts()).toEqual({ importantUnread: 2, review: 5 });
  });

  it('when on, first-time senders wait in the Screener and leave the inbox views', async () => {
    const { store } = await fixture();
    expect(await store.setScreener(true, SINCE)).toEqual({ enabled: true, since: SINCE });
    expect(ids(await store.listInbox({ view: 'screener' }))).toEqual(['x1', 'd1', 'n2', 'n1']);
    expect(ids(await store.listInbox({ view: 'screener', accountId: 'acc-b' }))).toEqual(['n2']);
    // known sender (wrote before), a sender the user wrote to: not screened; new mail without a known sender waits
    expect(ids(await store.listInbox({ view: 'all' }))).toEqual(['r1', 'o2', 'old1']);
    expect(ids(await store.listInbox({ view: 'important' }))).toEqual(['o2']);
    expect(ids(await store.listInbox({ view: 'review' }))).toEqual(['r1', 'old1']);
    expect(await store.inboxCounts()).toEqual({ importantUnread: 1, review: 2, screener: 4 });
    expect(await store.inboxCounts('acc-b')).toEqual({ importantUnread: 0, review: 0, screener: 1 });
    // switching on again keeps the first moment
    expect(await store.setScreener(true, iso(500))).toEqual({ enabled: true, since: SINCE });
  });

  it('allow lets the sender in everywhere, deny keeps the sender in "Screened out"; newest choice wins', async () => {
    const { store } = await fixture();
    await store.setScreener(true, SINCE);
    expect(await store.recordScreenerChoice('n2', 'allow', iso(200))).toBe(1);
    expect(ids(await store.listInbox({ view: 'screener' }))).toEqual(['x1', 'd1']);
    expect(ids(await store.listInbox({ view: 'important' }))).toEqual(['n1', 'o2']);
    expect(ids(await store.listInbox({ view: 'all' }))).toEqual(['r1', 'n2', 'n1', 'o2', 'old1']);

    await store.recordScreenerChoice('d1', 'deny', iso(201));
    expect(ids(await store.listInbox({ view: 'screener' }))).toEqual(['x1']);
    expect(ids(await store.listInbox({ view: 'screened_out' }))).toEqual(['d1']);
    expect(ids(await store.listInbox({ view: 'all' }))).not.toContain('d1');
    expect(await store.inboxCounts()).toEqual({ importantUnread: 2, review: 3, screener: 1 });

    // the newest choice wins: deny the allowed sender, then allow the denied one
    await store.recordScreenerChoice('n1', 'deny', iso(202));
    expect(ids(await store.listInbox({ view: 'screened_out' }))).toEqual(['d1', 'n2', 'n1']);
    await store.recordScreenerChoice('d1', 'allow', iso(203));
    expect(ids(await store.listInbox({ view: 'screened_out' }))).toEqual(['n2', 'n1']);
    expect(ids(await store.listInbox({ view: 'all' }))).toEqual(['d1', 'r1', 'o2', 'old1']);

    // clearing the choice puts the sender back in the Screener
    await store.recordScreenerChoice('n1', null, iso(204));
    expect(ids(await store.listInbox({ view: 'screener' }))).toEqual(['x1', 'n2', 'n1']);
    expect(ids(await store.listInbox({ view: 'screened_out' }))).toEqual([]);
  });

  it('new mail waits until its sender is known: classified important, it stays out of Important (P10-R0-6)', async () => {
    const { store } = await fixture();
    await store.setScreener(true, SINCE);
    await store.applyClassifications('acc-a', [important('x1')]);
    expect(ids(await store.listInbox({ view: 'important' }))).toEqual(['o2']);
    expect(ids(await store.listInbox({ view: 'all' }))).not.toContain('x1');
    expect(ids(await store.listInbox({ view: 'screener' }))).toContain('x1');
    // its envelope arrives: a first-time sender keeps it waiting …
    await store.putEnvelope('x1', { sender: 'Stranger <stranger@example.com>', subject: 'Hi', snippet: '' });
    expect(ids(await store.listInbox({ view: 'screener' }))).toContain('x1');
    // … a known sender lets it in
    await store.upsertMessages('acc-a', [message('x2', iso(170), ['a-in'])]);
    await store.applyClassifications('acc-a', [important('x2')]);
    expect(ids(await store.listInbox({ view: 'important' }))).toEqual(['o2']);
    await store.putEnvelope('x2', { sender: 'Eski Dost <old@örnek.com.tr>', subject: 'Selam', snippet: '' });
    expect(ids(await store.listInbox({ view: 'important' }))).toEqual(['x2', 'o2']);
    expect(ids(await store.listInbox({ view: 'screener' }))).not.toContain('x2');
    // mail from before the switch without a sender is not held
    await store.upsertMessages('acc-a', [message('x0', iso(50), ['a-in'])]);
    expect(ids(await store.listInbox({ view: 'all' }))).toContain('x0');
  });

  it('a decision on a message without a known sender, or an unknown message, is refused', async () => {
    const { store } = await fixture();
    await expect(store.recordScreenerChoice('x1', 'allow')).rejects.toBeInstanceOf(ScreenerError);
    await expect(store.recordScreenerChoice('nope', 'deny')).rejects.toBeInstanceOf(ScreenerError);
    await expect(store.recordScreenerChoice('n1', 'maybe' as never)).rejects.toBeInstanceOf(ScreenerError);
  });

  it('switching off shows every message again; switching on later treats senders who already wrote as known', async () => {
    const { store } = await fixture();
    await store.setScreener(true, SINCE);
    await store.recordScreenerChoice('d1', 'deny', iso(200));
    expect(await store.setScreener(false, iso(300))).toEqual({ enabled: false, since: null });
    expect(ids(await store.listInbox({ view: 'all' }))).toEqual(['x1', 'd1', 'r1', 'n2', 'n1', 'o2', 'old1']);
    expect(ids(await store.listInbox({ view: 'screened_out' }))).toEqual([]);
    expect(await store.inboxCounts()).toEqual({ importantUnread: 2, review: 5 });

    // on again: new@ wrote before this moment (known now); the deny choice is kept
    await store.upsertMessages('acc-a', [message('n3', iso(400), ['a-in'])]);
    await store.putEnvelope('n3', { sender: 'Another <another@example.net>', subject: 'Hello', snippet: '' });
    await store.setScreener(true, iso(350));
    expect(ids(await store.listInbox({ view: 'screener' }))).toEqual(['n3']);
    expect(ids(await store.listInbox({ view: 'screened_out' }))).toEqual(['d1']);
  });

  it('never moves, deletes or queues anything at the provider, and keeps no address in plain text', async () => {
    const { db, store } = await fixture();
    const before = await store.listMessages({ accountId: 'acc-a', folderId: 'a-in' });
    await store.setScreener(true, SINCE);
    await store.recordScreenerChoice('n1', 'allow', iso(200));
    await store.recordScreenerChoice('d1', 'deny', iso(201));
    const after = await store.listMessages({ accountId: 'acc-a', folderId: 'a-in' });
    expect(ids(after)).toEqual(ids(before));
    expect(after.map((m) => [m.messageId, m.folderIds, m.flags])).toEqual(before.map((m) => [m.messageId, m.folderIds, m.flags]));
    expect(await store.listActions()).toEqual([]);
    const bytes = await fileBytes(db);
    for (const probe of ['spam@example.biz', 'new@example.net', 'example.biz']) expect(containsText(bytes, probe), probe).toBe(false);
  });

  it('a purge forgets the Screener choices', async () => {
    const { db, store } = await fixture();
    await store.setScreener(true, SINCE);
    await store.recordScreenerChoice('d1', 'deny', iso(200));
    await store.purgeAll();
    expect(Number(db.selectValue('SELECT count(*) FROM screener_senders'))).toBe(0);
  });
});

describe('Screener — backend decision (POST /v1/classifications/{id}/override)', () => {
  it('sends the documented override kind with an idempotency key and returns the server\'s choice', async () => {
    const changeClassificationOverride = vi.fn(async (o: { messageId: string; body: { kind: string } }) =>
      ({ message_id: o.messageId, decision: 'pending' as const, reasons: [], provenance: 'model' as const,
        screener: o.body.kind === 'screener_allow' ? 'allow' as const : 'deny' as const }));
    const decide = createScreenerDecider({ changeClassificationOverride }, { organizationId: 'org-1', newKey: () => 'key-1' });
    expect(await decide('m-1', 'allow')).toBe('allow');
    expect(await decide('m-2', 'deny')).toBe('deny');
    expect(changeClassificationOverride.mock.calls.map(([o]) => o)).toEqual([
      { messageId: 'm-1', idempotencyKey: 'key-1', organizationId: 'org-1', body: { kind: 'screener_allow' } },
      { messageId: 'm-2', idempotencyKey: 'key-1', organizationId: 'org-1', body: { kind: 'screener_deny' } },
    ]);
  });

  it('an answer without a Screener choice is null (the server did not record it)', async () => {
    const decide = createScreenerDecider({
      changeClassificationOverride: async (o) => ({ message_id: o.messageId, decision: 'pending', reasons: [], provenance: 'model' }),
    });
    expect(await decide('m-1', 'allow')).toBeNull();
  });
});
