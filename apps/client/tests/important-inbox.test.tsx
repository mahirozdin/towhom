// SPDX-License-Identifier: AGPL-3.0-only
// P11.01 acceptance — UX-01 Important + Unified Inbox. Expected behaviour from docs/product/ux.md (UX-01: "Important
// mail from all active mailboxes; account filter; pending/needs-review surface; unread counter; 'Why important?' on
// every item") and docs/product/smart-boxes.md ("Mail outside the provider inbox does not fall back into Important";
// "Spam and Trash are excluded from Important"; "pending classification is always visible, never silently hidden";
// "Uncertain inferences are never presented as certain"; views never mutate the provider, I-07):
//   * Important lists `important` mail of every active mailbox, only from provider inboxes, newest first, keyset-paged;
//   * the account filter narrows to one mailbox; a disabled mailbox is not part of the Unified Inbox;
//   * the review surface holds needs-review, pending and not-yet-classified mail;
//   * the unread counter counts unread Important mail and follows optimistic mark-read / archive;
//   * results are codes only, validated; an older-revision result never replaces a newer one;
//   * every row has "Why important?", which explains in EN + TR and flags the signals as uncertain.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { UnifiedInboxHeader, WhyImportant, mailboxLabels } from '../src/features/mail/ImportantInbox';
import { InboxList } from '../src/features/mail/InboxList';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { translate, type Locale } from '../src/i18n';
import { ClassificationError, type ClassificationInput, type ImportanceDecision, type MailboxAccount } from '../src/store/importance';
import { LocalStore, type StoredMessage } from '../src/store/localStore';
import { MemoryKeyStore } from '../src/store/keyStore';
import { MessagePager } from '../src/store/mailbox';
import type { LocalProfile } from '../src/store/profile';
import { account, folder, memDb, message } from './store-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const T0 = Date.parse('2026-12-01T00:00:00Z');
const iso = (i: number) => new Date(T0 + i * 60_000).toISOString();
const NOW = '2026-12-09T10:00:00.000Z';

const result = (messageId: string, decision: ImportanceDecision, reasons: string[] = [], revision = 1): ClassificationInput =>
  ({ messageId, decision, reasons, score: decision === 'pending' ? null : 0.9, modelVersion: 'dm-1', revision });

/**
 * Two active mailboxes (A: Gmail-like, B: generic) and one disabled (C). Messages by minute; `s` = seen.
 *   A inbox: a1 important (unread), a2 important (seen), a3 not_important, a4 needs_review, a5 pending, a6 no result
 *   A archive: a7 important     A junk: a8 important     A trash: a9 important
 *   B inbox: b1 important (unread, newest of all), b2 needs_review
 *   C inbox: c1 important (mailbox disabled)
 */
async function fixture() {
  const store = await LocalStore.open({ db: await memDb(), profile: P, keyStore: new MemoryKeyStore() });
  await store.upsertAccount({ ...account('acc-a'), provider_preset: 'gmail' });
  await store.upsertAccount({ ...account('acc-b'), provider_preset: 'generic' });
  await store.upsertAccount({ ...account('acc-c'), provider_preset: 'gmail', connection_state: 'disabled' });
  await store.upsertFolders('acc-a', [folder('a-in', 'Gelen Kutusu', 'inbox'), folder('a-ar', 'Arşiv', 'archive'),
    folder('a-junk', 'Spam', 'junk'), folder('a-tr', 'Çöp', 'trash')]);
  await store.upsertFolders('acc-b', [folder('b-in', 'INBOX', 'inbox')]);
  await store.upsertFolders('acc-c', [folder('c-in', 'INBOX', 'inbox')]);
  const seen = { seen: true, flagged: false, answered: false, draft: false };
  await store.upsertMessages('acc-a', [
    message('a1', iso(10), ['a-in']), message('a2', iso(9), ['a-in'], { flags: seen }), message('a3', iso(8), ['a-in']),
    message('a4', iso(7), ['a-in']), message('a5', iso(6), ['a-in']), message('a6', iso(5), ['a-in']),
    message('a7', iso(4), ['a-ar']), message('a8', iso(3), ['a-junk']), message('a9', iso(2), ['a-tr']),
  ]);
  await store.upsertMessages('acc-b', [message('b1', iso(20), ['b-in']), message('b2', iso(1), ['b-in'])]);
  await store.upsertMessages('acc-c', [message('c1', iso(30), ['c-in'])]);
  await store.putEnvelope('a1', { sender: 'Ayşe Yılmaz <ayse@örnek.com.tr>', subject: 'Fatura son ödeme: çarşamba', snippet: '' });
  await store.applyClassifications('acc-a', [
    result('a1', 'important', ['deadline', 'action_required']), result('a2', 'important'), result('a3', 'not_important'),
    result('a4', 'needs_review'), result('a5', 'pending'), result('a7', 'important'), result('a8', 'important'), result('a9', 'important'),
  ]);
  await store.applyClassifications('acc-b', [result('b1', 'important', ['reply_expected']), result('b2', 'needs_review')]);
  await store.applyClassifications('acc-c', [result('c1', 'important')]);
  return store;
}

const ids = (rows: readonly StoredMessage[]) => rows.map((m) => m.messageId);

describe('Important + Unified Inbox — store views (UX-01)', () => {
  it('Important spans every active mailbox, only provider inboxes, newest first', async () => {
    const store = await fixture();
    expect(ids(await store.listInbox({ view: 'important' }))).toEqual(['b1', 'a1', 'a2']);
    const a1 = (await store.listInbox({ view: 'important' }))[1];
    expect(a1?.importance).toEqual({ decision: 'important', reasons: ['deadline', 'action_required'] });
    expect(a1?.envelope?.subject).toBe('Fatura son ödeme: çarşamba');
  });

  it('the account filter narrows to one mailbox; a disabled mailbox is neither listed nor filterable', async () => {
    const store = await fixture();
    expect(ids(await store.listInbox({ view: 'important', accountId: 'acc-a' }))).toEqual(['a1', 'a2']);
    expect(ids(await store.listInbox({ view: 'important', accountId: 'acc-b' }))).toEqual(['b1']);
    expect(ids(await store.listInbox({ view: 'important', accountId: 'acc-c' }))).toEqual([]);
    expect((await store.listAccounts()).map((a) => a.accountId)).toEqual(['acc-a', 'acc-b']);
  });

  it('the review surface holds needs-review, pending and not-yet-classified inbox mail', async () => {
    const store = await fixture();
    expect(ids(await store.listInbox({ view: 'review' }))).toEqual(['a4', 'a5', 'a6', 'b2']);
    const rows = await store.listInbox({ view: 'review', accountId: 'acc-a' });
    expect(rows.map((m) => [m.messageId, m.importance.decision])).toEqual([['a4', 'needs_review'], ['a5', 'pending'], ['a6', 'pending']]);
  });

  it('counts unread Important mail and the review surface, per filter', async () => {
    const store = await fixture();
    expect(await store.inboxCounts()).toEqual({ importantUnread: 2, review: 4 });
    expect(await store.inboxCounts('acc-a')).toEqual({ importantUnread: 1, review: 3 });
    expect(await store.inboxCounts('acc-b')).toEqual({ importantUnread: 1, review: 1 });
    expect(await store.inboxCounts('acc-c')).toEqual({ importantUnread: 0, review: 0 });
  });

  it('the counter and the list follow optimistic mark-read and archive (pending actions)', async () => {
    const store = await fixture();
    await store.enqueueAction({ accountId: 'acc-a', kind: 'set_read', value: true, messageIds: ['a1'] }, NOW);
    expect(await store.inboxCounts()).toEqual({ importantUnread: 1, review: 4 });
    await store.enqueueAction({ accountId: 'acc-a', kind: 'archive', messageIds: ['a1'] }, NOW);
    expect(ids(await store.listInbox({ view: 'important' }))).toEqual(['b1', 'a2']);
    expect(await store.inboxCounts()).toEqual({ importantUnread: 1, review: 4 });
    await store.enqueueAction({ accountId: 'acc-a', kind: 'move', targetFolderId: 'a-junk', messageIds: ['a4'] }, NOW);
    expect(ids(await store.listInbox({ view: 'review' }))).toEqual(['a5', 'a6', 'b2']);
  });

  it('pages the view with the keyset cursor through MessagePager, without duplicates', async () => {
    const store = await LocalStore.open({ db: await memDb(), profile: P, keyStore: new MemoryKeyStore() });
    await store.upsertAccount(account('acc-a'));
    await store.upsertAccount(account('acc-b'));
    await store.upsertFolders('acc-a', [folder('a-in', 'Inbox', 'inbox')]);
    await store.upsertFolders('acc-b', [folder('b-in', 'Inbox', 'inbox')]);
    // Two mailboxes share received times, so ties break on the message ID across accounts.
    const a = Array.from({ length: 13 }, (_, i) => message(`a-${String(i).padStart(2, '0')}`, iso(Math.floor(i / 2)), ['a-in']));
    const b = Array.from({ length: 13 }, (_, i) => message(`b-${String(i).padStart(2, '0')}`, iso(Math.floor(i / 2)), ['b-in']));
    await store.upsertMessages('acc-a', a);
    await store.upsertMessages('acc-b', b);
    await store.applyClassifications('acc-a', a.map((m) => result(m.message_id, 'important')));
    await store.applyClassifications('acc-b', b.filter((_, i) => i % 2 === 0).map((m) => result(m.message_id, 'important')));
    const caller = { call: (method: string, ...args: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[method]?.(...args) };
    const pager = new MessagePager(caller as never, { inbox: { view: 'important' } }, 4);
    let s = await pager.loadMore();
    while (s.hasMore) s = await pager.loadMore();
    expect(s.items).toHaveLength(13 + 7);
    expect(new Set(ids(s.items)).size).toBe(20);
    const keys = s.items.map((m) => `${m.receivedAt}|${m.messageId}`);
    expect(keys).toEqual([...keys].sort().reverse());
  });

  it('reading the views never writes: no outbox action, no flag or folder change (I-07)', async () => {
    const store = await fixture();
    const before = await store.listMessages({ accountId: 'acc-a', limit: 50 });
    await store.listInbox({ view: 'important' });
    await store.listInbox({ view: 'review', accountId: 'acc-a' });
    await store.inboxCounts();
    expect(await store.listActions()).toEqual([]);
    expect(await store.listMessages({ accountId: 'acc-a', limit: 50 })).toEqual(before);
  });
});

describe('classification results in the local store', () => {
  it('an older-revision result never replaces a newer one; other accounts and unknown messages are skipped', async () => {
    const store = await fixture();
    expect(await store.applyClassifications('acc-a', [result('a4', 'important', [], 2)])).toBe(1);
    expect(await store.applyClassifications('acc-a', [result('a4', 'not_important', [], 1)])).toBe(0);
    expect((await store.getMessage('a4'))?.importance.decision).toBe('important');
    expect(await store.applyClassifications('acc-a', [result('b2', 'important'), result('nope', 'important')])).toBe(0);
    expect((await store.getMessage('b2'))?.importance.decision).toBe('needs_review');
  });

  it('accepts codes only: text, too many reasons, unknown decisions and bad scores are refused', async () => {
    const store = await fixture();
    const bad: ClassificationInput[] = [
      result('a6', 'important', ['Fatura son ödeme çarşamba']),
      result('a6', 'important', ['ÖDEME']),
      result('a6', 'important', Array.from({ length: 9 }, (_, i) => `r${i}`)),
      { ...result('a6', 'important'), decision: 'very_important' as ImportanceDecision },
      { ...result('a6', 'important'), score: 1.5 },
      { ...result('a6', 'important'), revision: 0 },
    ];
    for (const b of bad) await expect(store.applyClassifications('acc-a', [b])).rejects.toBeInstanceOf(ClassificationError);
    expect((await store.getMessage('a6'))?.importance).toEqual({ decision: 'pending', reasons: [] });
  });

  it('not-important results carry no reasons; duplicate codes collapse', async () => {
    const store = await fixture();
    await store.applyClassifications('acc-a', [result('a3', 'not_important', ['urgent'], 2), result('a6', 'important', ['urgent', 'urgent', 'deadline'])]);
    expect((await store.getMessage('a3'))?.importance).toEqual({ decision: 'not_important', reasons: [] });
    expect((await store.getMessage('a6'))?.importance).toEqual({ decision: 'important', reasons: ['urgent', 'deadline'] });
  });
});

describe('Unified Inbox components (EN + TR)', () => {
  const t = (locale: Locale) => (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate(locale, key, params);
  const accounts: MailboxAccount[] = [
    { accountId: 'acc-a', providerPreset: 'gmail', connectionState: 'connected' },
    { accountId: 'acc-b', providerPreset: 'generic', connectionState: 'degraded' },
    { accountId: 'acc-d', providerPreset: 'gmail', connectionState: 'connected' },
  ];
  const msg = (id: string, decision: ImportanceDecision, reasons: string[] = [], over: Partial<StoredMessage> = {}): StoredMessage => ({
    messageId: id, accountId: 'acc-a', threadId: `t-${id}`, receivedAt: iso(1), size: 1, revision: 1, folderIds: ['a-in'], pending: false,
    flags: { seen: false, flagged: false, answered: false, draft: false }, envelope: { sender: 'Ayşe', subject: `Konu ${id}`, snippet: '' },
    importance: { decision, reasons }, ...over,
  });

  it('labels mailboxes by preset, numbered when two share one', () => {
    expect([...mailboxLabels(accounts, t('en')).values()]).toEqual(['gmail 1', 'generic', 'gmail 2']);
  });

  it('header: views with the unread counter, review count and the account filter', () => {
    const render = (locale: Locale) => renderToStaticMarkup(
      <I18nProvider locale={locale}>
        <UnifiedInboxHeader view="important" counts={{ importantUnread: 3, review: 12 }} accounts={accounts}
          labels={mailboxLabels(accounts, t(locale))} accountFilter="acc-b" onView={() => undefined} onFilter={() => undefined} onCompose={() => undefined} />
      </I18nProvider>);
    const en = render('en');
    expect(en).toContain('data-view="important" aria-pressed="true"');
    expect(en).toContain('data-count="important-unread" aria-label="3 unread">3</span>');
    expect(en).toContain('data-count="review" aria-label="12 waiting for review">12</span>');
    expect(en).toContain('<option value="">All mailboxes</option>');
    expect(en).toContain('<option value="acc-b" selected="">generic</option>');
    expect(en).toContain('<option value="acc-d">gmail 2</option>');
    const tr = render('tr');
    expect(tr).toContain('Önemli');
    expect(tr).toContain('aria-label="3 okunmamış"');
    expect(tr).toContain('Tüm posta kutuları');
  });

  it('header: no counter badge when nothing is unread or waiting', () => {
    const html = renderToStaticMarkup(
      <I18nProvider locale="en">
        <UnifiedInboxHeader view="review" counts={{ importantUnread: 0, review: 0 }} accounts={accounts}
          labels={new Map()} accountFilter={null} onView={() => undefined} onFilter={() => undefined} />
      </I18nProvider>);
    expect(html).not.toContain('inbox-count');
    expect(html).toContain('data-view="review" aria-pressed="true"');
    expect(html).not.toContain('New message');
  });

  it('every row carries "Why important?", its mailbox and, on review, its uncertain state', () => {
    const items = [msg('m1', 'needs_review', [], { accountId: 'acc-b' }), msg('m2', 'pending'), msg('m3', 'important')];
    const html = (locale: Locale) => renderToStaticMarkup(
      <I18nProvider locale={locale}>
        <InboxList state={{ items, hasMore: false, loading: false, error: false }} selectedId={null} onOpen={() => undefined}
          onLoadMore={() => undefined} account={(id) => ({ label: id, short: id === 'acc-b' ? 'generic' : 'gmail 1', index: 0 })} showImportance
          rowAside={(m) => <button type="button" data-action="why" data-message-id={m.messageId}>{translate(locale, 'mail.why.open')}</button>} />
      </I18nProvider>);
    const en = html('en');
    expect(en.match(/data-action="why"/g)).toHaveLength(3);
    expect(en.match(/Why important\?/g)).toHaveLength(3);
    expect(en).toContain('data-importance="needs_review"');
    expect(en).toMatch(/class="inbox-account".*?<span>generic<\/span>/);
    expect(en).toContain('Needs review');
    expect(en).toContain('Not classified yet');
    const tr = html('tr');
    expect(tr.match(/Neden önemli\?/g)).toHaveLength(3);
    expect(tr).toContain('Henüz sınıflandırılmadı');
  });

  it('"Why important?" names the signals in plain words and never as certain', () => {
    const why = (m: StoredMessage, locale: Locale = 'en', view: 'important' | 'review' = 'important') => renderToStaticMarkup(
      <I18nProvider locale={locale}><WhyImportant message={m} view={view} onClose={() => undefined} /></I18nProvider>);
    const withReasons = why(msg('m1', 'important', ['deadline', 'action_required', 'future_code']));
    expect(withReasons).toContain('<li data-reason="deadline">Mentions a deadline</li>');
    expect(withReasons).toContain('<li data-reason="action_required">Seems to ask you to do something</li>');
    expect(withReasons).toContain('<li data-reason="future_code">Another signal from the model</li>');
    expect(withReasons).toContain('not certainties');
    expect(why(msg('m2', 'important'))).toContain('no single signal stood out');
    expect(why(msg('m3', 'needs_review'), 'en', 'review')).toContain('not sure whether this message is important');
    expect(why(msg('m3', 'needs_review'), 'en', 'review')).toContain('Why is this here?');
    expect(why(msg('m4', 'pending'), 'en', 'review')).toContain('has not read this message yet');
    const tr = why(msg('m1', 'important', ['security_alert']), 'tr');
    expect(tr).toContain('Neden önemli?');
    expect(tr).toContain('güvenlik uyarısına benziyor');
    expect(tr).toContain('kesin bilgi değildir');
  });
});
