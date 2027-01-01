// SPDX-License-Identifier: AGPL-3.0-only
// P10.11 acceptance — box groups with consistent counts (blueprint §4.1; docs/product/smart-boxes.md "Box groups";
// owner decision KR41 / ADR-0025: the Smart group has one box per category of the decision model's taxonomy v1, incident,
// support and legal included). Expected values are worked by hand from the fixture below, not read from the code:
//   * sync delivers the user's categories (the model's at the calibrated cut-off, or the user's correction); a later
//     change replaces them, a change without categories (not decided) clears them, unknown labels are dropped;
//   * `boxCounts` gives every Focus and Smart count from one read of the store, in the same scope as the views
//     (provider inbox of the active mailboxes; Spam never counts), so each count equals what its list shows;
//   * without any decided category the Smart group is absent (never a guessed threshold, never shown empty);
//   * while the Screener is on, waiting mail is counted only in the Screener, in Smart boxes too;
//   * the tree shows the combined boxes / Focus / Smart / Library / the accounts in that order (P22.03), every name in English and Turkish;
//   * nothing here queues a provider action (I-07).
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Change, MessageClassification, MessageMeta } from '../src/generated/api';
import { MailboxTree, buildMailboxTree, type MailboxSelection } from '../src/features/mail/MailboxTree';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { type BoxCounts, type MailboxAccount, SMART_CATEGORIES, categoryView } from '../src/store/importance';
import { LocalStore, type StoredMessage } from '../src/store/localStore';
import { MemoryKeyStore } from '../src/store/keyStore';
import type { MailboxFolder } from '../src/store/mailboxes';
import type { LocalProfile } from '../src/store/profile';
import { account, folder, memDb, message } from './store-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const ACC = 'acc-a';
const NOW = new Date('2026-12-10T12:00:00Z');
/** `h` hours before NOW, in the stored format. */
const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString().replace('.000Z', 'Z');

const k = (over: Partial<MessageClassification> = {}): MessageClassification => ({
  decision: 'not_important', reasons: [], provenance: 'model', score: 0.1, model_version: 'dm-1', message_revision: 1, screener: 'none',
  ...over,
});
const withK = (m: MessageMeta, c?: MessageClassification): MessageMeta => (c ? { ...m, classification: c } : m);
const read = { flags: { seen: true, flagged: false, answered: false, draft: false } };

let seq = 0;
const priority = (messageId: string, c: MessageClassification): Change => {
  seq += 1;
  return { seq, event_id: `ev-${seq}`, kind: 'priority.updated', entity_id: messageId, entity_revision: 1, fields: [], classification: c };
};

/**
 * Account A: Inbox, Spam, Sent. All within the last two days.
 *   inv    inbox unread  important (action_required, deadline)   finance + receipt
 *   ship   inbox read    not important                            receipt
 *   promo  inbox unread  not important                            promotion + newsletter
 *   ask    inbox unread  needs review 0.6 (reply_expected)        support
 *   deal   inbox unread  important                                legal + business
 *   pend   inbox unread  (no classification yet)
 *   junk   spam unread   not important                            promotion
 */
async function fixture(categorized = true) {
  seq = 0;
  const db = await memDb();
  const store = await LocalStore.open({ db, profile: P, keyStore: new MemoryKeyStore() });
  const cats = (c: NonNullable<MessageClassification['categories']>): Partial<MessageClassification> => (categorized ? { categories: c } : {});
  await store.applySnapshotPage(ACC, {
    account: account(ACC),
    folders: [folder('in', 'Gelen Kutusu', 'inbox'), folder('spam', 'Önemsiz', 'junk'), folder('sent', 'Gönderilmiş', 'sent')],
    messages: [
      withK(message('pend', ago(1), ['in'])),
      withK(message('deal', ago(2), ['in']), k({ decision: 'important', score: 0.9, ...cats(['legal', 'business']), category_provenance: 'model' })),
      withK(message('ask', ago(3), ['in']), k({ decision: 'needs_review', score: 0.6, reasons: ['reply_expected'], ...cats(['support']) })),
      withK(message('promo', ago(4), ['in']), k(cats(['promotion', 'newsletter']))),
      withK(message('ship', ago(5), ['in'], read), k(cats(['receipt']))),
      withK(message('inv', ago(6), ['in']), k({ decision: 'important', score: 0.95, reasons: ['action_required', 'deadline'], ...cats(['receipt', 'finance']) })),
      withK(message('junk', ago(7), ['spam']), k(cats(['promotion']))),
    ],
    cursor: 'cur.0',
  }, true);
  return { db, store };
}

const zero = Object.fromEntries(SMART_CATEGORIES.map((c) => [c, 0])) as Record<(typeof SMART_CATEGORIES)[number], number>;
const ids = (rows: readonly StoredMessage[]) => rows.map((m) => m.messageId);
const unread = (rows: readonly StoredMessage[]) => rows.filter((m) => !m.flags.seen).length;

describe('box groups — categories in the store (P10.11)', () => {
  it('counts every Focus view and Smart box from one read, in the views\' scope', async () => {
    const { store } = await fixture();
    expect(await store.boxCounts(undefined, NOW)).toEqual({
      importantUnread: 2, review: 2, actionRequired: 1, awaitingReply: 1, possiblyMissed: 1, allUnread: 5, primaryUnread: 5, archiveUnread: 0, junkUnread: 1, trashUnread: 0,
      categories: { ...zero, business: 1, finance: 1, receipt: 1, promotion: 1, newsletter: 1, support: 1, legal: 1 },
    } satisfies BoxCounts);
    // one account filter: the other account's mail would not count; here the same account
    expect((await store.boxCounts(ACC, NOW)).allUnread).toBe(5);
    expect((await store.boxCounts('acc-none', NOW)).categories).toBeNull();
  });

  it('each Smart box lists exactly the mail its count is about (taxonomy order, Spam never)', async () => {
    const { store } = await fixture();
    expect(ids(await store.listInbox({ view: 'category_receipt' }))).toEqual(['ship', 'inv']);
    expect(ids(await store.listInbox({ view: 'category_promotion' }))).toEqual(['promo']);
    expect(ids(await store.listInbox({ view: 'category_legal' }))).toEqual(['deal']);
    expect(ids(await store.listInbox({ view: 'category_incident' }))).toEqual([]);
    const counts = await store.boxCounts(undefined, NOW);
    for (const c of SMART_CATEGORIES) {
      expect([c, unread(await store.listInbox({ view: categoryView(c) }))]).toEqual([c, counts.categories?.[c]]);
    }
    expect(unread(await store.listInbox({ view: 'all' }))).toBe(counts.allUnread);
    expect((await store.listInbox({ view: 'action_required' })).length).toBe(counts.actionRequired);
    expect((await store.listInbox({ view: 'awaiting_reply' })).length).toBe(counts.awaitingReply);
    expect((await store.listInbox({ view: 'review' })).length).toBe(counts.review);
    expect(await store.listActions()).toEqual([]);
  });

  it('a correction from sync replaces the categories, an undecided result clears them, unknown labels are dropped', async () => {
    const { store } = await fixture();
    const page = (changes: Change[]) => store.applyChangePage(ACC, { changes, next_cursor: `cur.${seq}`, has_more: false });
    await page([
      priority('promo', k({ categories: [], category_provenance: 'user_override' })),
      priority('ship', k({ categories: ['personal'], category_provenance: 'user_override' })),
      priority('inv', k({ decision: 'important', score: 0.95, reasons: ['action_required'] })),
      priority('ask', k({ decision: 'needs_review', score: 0.6, reasons: ['reply_expected'], categories: ['travel' as 'legal', 'support', 'support', 'incident'] })),
    ]);
    expect(await store.boxCounts(undefined, NOW)).toMatchObject({
      allUnread: 5,
      categories: { ...zero, business: 1, support: 1, incident: 1, legal: 1 },
    });
    expect(ids(await store.listInbox({ view: 'category_promotion' }))).toEqual([]);
    expect(ids(await store.listInbox({ view: 'category_personal' }))).toEqual(['ship']);
    expect(ids(await store.listInbox({ view: 'category_finance' }))).toEqual([]);
    expect(ids(await store.listInbox({ view: 'category_incident' }))).toEqual(['ask']);
  });

  it('without any decided category there is no Smart group; the Focus counts stay', async () => {
    const { store } = await fixture(false);
    expect(await store.boxCounts(undefined, NOW)).toEqual({
      importantUnread: 2, review: 2, actionRequired: 1, awaitingReply: 1, possiblyMissed: 1, allUnread: 5, primaryUnread: 5,
      archiveUnread: 0, junkUnread: 1, trashUnread: 0, categories: null,
    });
    expect(ids(await store.listInbox({ view: 'category_finance' }))).toEqual([]);
  });

  it('while the Screener is on, waiting mail counts only in the Screener, Smart boxes included', async () => {
    const { store } = await fixture();
    await store.putEnvelope('deal', { sender: 'Avukat <avukat@örnek.com.tr>', subject: 'Sözleşme', snippet: '' });
    await store.setScreener(true, ago(48));
    // no sender wrote before the switch: every inbox message waits (no envelope = waiting when new)
    const counts = await store.boxCounts(undefined, NOW);
    expect(counts).toEqual({
      importantUnread: 0, review: 0, actionRequired: 0, awaitingReply: 0, possiblyMissed: 0, allUnread: 0, primaryUnread: 0, screener: 6,
      archiveUnread: 0, junkUnread: 1, trashUnread: 0, // the shared boxes: the Screener does not filter them (P24.01)
      categories: zero,
    });
    await store.recordScreenerChoice('deal', 'allow', ago(0));
    expect((await store.boxCounts(undefined, NOW)).categories).toEqual({ ...zero, business: 1, legal: 1 });
    expect(ids(await store.listInbox({ view: 'category_legal' }))).toEqual(['deal']);
  });
});

const ACCOUNTS: MailboxAccount[] = [{ accountId: ACC, providerPreset: 'generic', connectionState: 'connected' }];
const FOLDERS: MailboxFolder[] = [
  { accountId: ACC, folderId: 'in', name: 'Gelen Kutusu', role: 'inbox', unread: 9, total: 9 },
  { accountId: ACC, folderId: 'sent', name: 'Gönderilmiş', role: 'sent', unread: 0, total: 3 },
];
const COUNTS: BoxCounts = {
  importantUnread: 2, review: 2, actionRequired: 1, awaitingReply: 1, possiblyMissed: 1, allUnread: 5, primaryUnread: 5, archiveUnread: 0, junkUnread: 1, trashUnread: 0,
  categories: { ...zero, finance: 1, receipt: 1, incident: 3 },
};

describe('box groups — the tree (P10.11)', () => {
  it('Focus counts come from the same read (All Inbox included); Smart has the eleven taxonomy boxes in order', () => {
    const tree = buildMailboxTree(ACCOUNTS, FOLDERS, COUNTS, new Map(), true, true, ['boxes']);
    expect(tree.views.map((v) => [v.view, v.count])).toEqual([['primary', 5], ['all', 5], ['starred', 0], ['sent', 0], ['archive', 0], ['junk', 1], ['trash', 0]]);
    expect(tree.focus.map((v) => [v.view, v.count])).toEqual([
      ['important', 2], ['review', 2], ['action_required', 1], ['awaiting_reply', 1], ['possibly_missed', 1],
    ]);
    expect(tree.smart.map((v) => [v.view, v.count])).toEqual([
      ['category_personal', 0], ['category_business', 0], ['category_finance', 1], ['category_security', 0],
      ['category_incident', 3], ['category_receipt', 1], ['category_promotion', 0], ['category_newsletter', 0],
      ['category_social', 0], ['category_support', 0], ['category_legal', 0],
    ]);
    expect(tree.library).toEqual(['boxes']);
    // both are shown by the boxes over all mailboxes
    expect(tree.groups).toEqual([]);
    expect(tree.accounts.map((a) => a.accountId)).toEqual([ACC]);
    expect(buildMailboxTree(ACCOUNTS, FOLDERS, { ...COUNTS, categories: null }, new Map(), true).smart).toEqual([]);
    expect(buildMailboxTree(ACCOUNTS, FOLDERS, COUNTS, new Map(), true).library).toEqual([]);
  });

  const render = (locale: Locale, selected: MailboxSelection, counts: BoxCounts = COUNTS) => renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <MailboxTree tree={buildMailboxTree(ACCOUNTS, FOLDERS, counts, new Map([[ACC, 'iş']]), true, false, ['boxes'])}
        selected={selected} onSelect={() => undefined} onEntry={() => undefined} />
    </I18nProvider>,
  );
  const sections = (html: string) => [...html.matchAll(/<h2[^>]*class="tree-heading[^"]*"[^>]*>([^<]*)<\/h2>/g)].map((m) => m[1]);

  it('shows the combined boxes, Focus, Smart, Library and the accounts in that order, in English', () => {
    const html = render('en', { kind: 'view', view: 'category_incident' });
    expect(sections(html)).toEqual(['Views', 'Focus', 'Smart', 'Library', 'Accounts']);
    expect(html).toMatch(/<section[^>]*data-section="smart"/);
    expect(html).toMatch(/<button[^>]*data-view="category_incident"[^>]*aria-current="page"/);
    for (const name of ['Personal', 'Business', 'Finance &amp; Invoices', 'Security &amp; Accounts', 'Incidents &amp; Outages',
      'Orders &amp; Deliveries', 'Promotions', 'Newsletters', 'Social', 'Support', 'Legal', 'Custom boxes']) {
      expect(html).toContain(`>${name}<`);
    }
    expect(html).toMatch(/<span class="tree-count" data-count="smart" aria-hidden="true">3<\/span><span class="visually-hidden">3 unread<\/span>/);
    expect(html).toMatch(/<button[^>]*data-kind="library"[^>]*data-library="boxes"/);
    expect(html).toContain('Your provider folders are never changed.');
  });

  it('is fully translated in Turkish; no Smart section without decided categories', () => {
    const html = render('tr', { kind: 'view', view: 'all' });
    expect(sections(html)).toEqual(['Görünümler', 'Odak', 'Akıllı kutular', 'Kitaplık', 'Hesaplar']);
    for (const name of ['Kişisel', 'İş', 'Finans ve Faturalar', 'Güvenlik ve Hesaplar', 'Olaylar ve Kesintiler',
      'Siparişler ve Teslimatlar', 'Kampanyalar', 'Bültenler', 'Sosyal', 'Destek', 'Hukuk', 'Özel kutular']) {
      expect(html).toContain(`>${name}<`);
    }
    expect(html).toContain('>3 okunmamış<');
    const plain = render('tr', { kind: 'view', view: 'all' }, { ...COUNTS, categories: null });
    expect(plain).not.toContain('data-section="smart"');
    expect(sections(plain)).toEqual(['Görünümler', 'Odak', 'Kitaplık', 'Hesaplar']);
  });
});
