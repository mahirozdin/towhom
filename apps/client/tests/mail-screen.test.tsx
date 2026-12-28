// SPDX-License-Identifier: AGPL-3.0-only
// P6.07 acceptance: basic inbox, reader, compose. Expected behaviour from docs/product/ux.md ("Lists are virtualized
// with cursor pagination"; "Opening a message renders from local cache … If the body is not cached: skeleton, then
// fetch through the backend. Opening never waits for a full sync"), blueprint §8.4/§8.5 and I-08:
//   * the inbox is a cursor-paged list of Worker DTOs: keyset pages, newest first, no duplicates, single-flight;
//   * only the visible window of rows is rendered, whatever the list length;
//   * the reader opens from cache, otherwise shows a skeleton and fetches through the backend body source, then caches;
//   * compose saves a sealed local draft; Send queues it offline with one stable send key; the queued send survives a
//     restart, a repeat never creates a second send, and nothing goes to the network from the composer.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ComposerView, type ComposerStatus } from '../src/features/mail/Composer';
import { rowHeight } from '../src/design/appearance';
import { InboxList } from '../src/features/mail/InboxList';
import { MessageReaderView } from '../src/features/mail/MessageReader';
import { shouldLoadMore, visibleRange } from '../src/features/mail/virtualList';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { createStoreHost, type StoreRequest } from '../src/store/host';
import { LocalStoreClient, type StorePort } from '../src/store/client';
import { MemoryKeyStore } from '../src/store/keyStore';
import { DraftError, MAX_RECIPIENTS, isAddress, parseRecipients, type DraftInput } from '../src/store/drafts';
import { LocalStore, type StoredMessage } from '../src/store/localStore';
import {
  BodyUnavailableError, type BodySource, type MailStoreCaller, MessagePager, type PagerState, draftProblem, listPendingSends,
  openBody, queueSend, saveDraft, unavailableBodySource,
} from '../src/store/mailbox';
import type { LocalProfile } from '../src/store/profile';
import { account, containsText, fileBytes, folder, memDb, message, wrapDb } from './store-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const ACC = 'acc-1';
const T0 = Date.parse('2026-12-01T00:00:00Z');
const iso = (i: number) => new Date(T0 + i * 60_000).toISOString();
// UUIDv7 draft IDs: a local draft under a version 4 UUID is re-keyed when the store reopens (P16.25).
const uuid = (n: number) => `00000000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;

/** The store as feature code reaches it: the Worker protocol (host ↔ client) over an in-memory database. */
async function storeWithMessages(n: number) {
  const keyStore = new MemoryKeyStore();
  const real = await memDb();
  const db = wrapDb(real, { close: () => undefined });
  const direct = await LocalStore.open({ db, profile: P, keyStore });
  await direct.upsertAccount(account(ACC));
  await direct.upsertFolders(ACC, [folder('f-in', 'Gelen Kutusu', 'inbox'), folder('f-ar', 'Arşiv', 'archive')]);
  // Several messages share one received_at so the keyset cursor must break ties on the message ID.
  const metas = Array.from({ length: n }, (_, i) => message(`m-${String(i).padStart(5, '0')}`, iso(Math.floor(i / 3)), [i % 7 === 0 ? 'f-ar' : 'f-in']));
  for (let i = 0; i < metas.length; i += 500) await direct.upsertMessages(ACC, metas.slice(i, i + 500));
  for (const m of metas.slice(0, 3)) await direct.putEnvelope(m.message_id, { sender: 'Ayşe Yılmaz <ayse@örnek.com.tr>', subject: `Konu ${m.message_id}`, snippet: 'Merhaba' });
  await direct.close();
  const host = createStoreHost({
    openDb: async () => db, deleteDb: async () => undefined, keyStore, memoryKeyStore: () => new MemoryKeyStore(),
  });
  const listeners: ((e: MessageEvent) => void)[] = [];
  const port: StorePort = {
    postMessage: (req: StoreRequest) => void host(req).then((res) => listeners.forEach((l) => l({ data: res } as MessageEvent))),
    addEventListener: (_t, fn) => listeners.push(fn as (e: MessageEvent) => void),
  };
  const client = new LocalStoreClient(port);
  await client.open(P, { persistent: true });
  return { client, real, db, keyStore, metas };
}

const expectedOrder = (metas: { message_id: string; received_at: string }[]) =>
  [...metas].sort((a, b) => (a.received_at === b.received_at ? (a.message_id < b.message_id ? 1 : -1) : a.received_at < b.received_at ? 1 : -1))
    .map((m) => m.message_id);

describe('inbox: cursor-paged list of Worker DTOs', () => {
  it('pages through every message newest first, each exactly once, then stops', async () => {
    const { client, metas } = await storeWithMessages(230);
    const pager = new MessagePager(client, { accountId: ACC }, 50);
    let s: PagerState = pager.current;
    let pages = 0;
    while (s.hasMore) {
      s = await pager.loadMore();
      pages++;
      expect(pages).toBeLessThan(10);
    }
    expect(pages).toBe(5);
    expect(s.items.map((m) => m.messageId)).toEqual(expectedOrder(metas));
    expect(new Set(s.items.map((m) => m.messageId)).size).toBe(230);
    expect(s.items[0]?.envelope).toBeNull();
    // At the end, loadMore is a no-op.
    const spy = vi.spyOn(client, 'call');
    await pager.loadMore();
    expect(spy).not.toHaveBeenCalled();
  });

  it('filters by folder and is single-flight (concurrent calls share one page)', async () => {
    const { client, metas } = await storeWithMessages(70);
    const pager = new MessagePager(client, { accountId: ACC, folderId: 'f-ar' }, 4);
    const spy = vi.spyOn(client, 'call');
    const [a, b] = await Promise.all([pager.loadMore(), pager.loadMore()]);
    expect(a).toBe(b);
    expect(spy).toHaveBeenCalledTimes(1);
    while (pager.current.hasMore) await pager.loadMore();
    expect(pager.current.items.map((m) => m.messageId)).toEqual(expectedOrder(metas.filter((m) => m.folder_ids.includes('f-ar'))));
  });

  it('refresh starts over and drops a page that was in flight', async () => {
    const { client } = await storeWithMessages(20);
    const pager = new MessagePager(client, { accountId: ACC }, 5);
    const stale = pager.loadMore();
    const fresh = pager.refresh();
    await stale;
    const s = await fresh;
    expect(s.items.map((m) => m.messageId)).toEqual(expectedOrder((await storeWithMessages(20)).metas).slice(0, 5));
  });

  it('a store failure surfaces as an error state, not a crash', async () => {
    const failing: MailStoreCaller = { call: () => Promise.reject(new Error('worker gone')) };
    const s = await new MessagePager(failing, { accountId: ACC }).loadMore();
    expect(s).toMatchObject({ error: true, loading: false, items: [] });
  });
});

describe('virtualized list', () => {
  it('renders only the viewport plus overscan, at any list length', () => {
    expect(visibleRange({ count: 0, rowHeight: 64, viewportHeight: 640, scrollTop: 0 })).toEqual({ start: 0, end: 0, offset: 0, total: 0 });
    expect(visibleRange({ count: 100_000, rowHeight: 64, viewportHeight: 640, scrollTop: 0, overscan: 5 }))
      .toEqual({ start: 0, end: 16, offset: 0, total: 6_400_000 });
    // Scrolled to row 1000: rows 995..1016.
    expect(visibleRange({ count: 100_000, rowHeight: 64, viewportHeight: 640, scrollTop: 64_000, overscan: 5 }))
      .toEqual({ start: 995, end: 1016, offset: 995 * 64, total: 6_400_000 });
    // Scroll past the end (elastic scroll) clamps to the last window.
    const end = visibleRange({ count: 30, rowHeight: 64, viewportHeight: 640, scrollTop: 99_999, overscan: 2 });
    expect(end.end).toBe(30);
    expect(end.start).toBe(18);
  });

  it('asks for the next page only near the end of the loaded rows, not while loading', () => {
    const r = visibleRange({ count: 50, rowHeight: 64, viewportHeight: 640, scrollTop: 0 });
    expect(shouldLoadMore(r, 50, true, false)).toBe(false);
    const near = visibleRange({ count: 50, rowHeight: 64, viewportHeight: 640, scrollTop: 30 * 64 });
    expect(shouldLoadMore(near, 50, true, false)).toBe(true);
    expect(shouldLoadMore(near, 50, true, true)).toBe(false);
    expect(shouldLoadMore(near, 50, false, false)).toBe(false);
  });

  const stored = (i: number, over: Partial<StoredMessage> = {}): StoredMessage => ({
    messageId: `m-${i}`, accountId: ACC, threadId: `t-${i}`, receivedAt: iso(i), size: 1, revision: 1, folderIds: ['f-in'],
    flags: { seen: i % 2 === 0, flagged: false, answered: false, draft: false }, pending: false, importance: { decision: 'pending', reasons: [] },
    envelope: { sender: `Gönderen ${i}`, subject: `Konu ${i}`, snippet: '' }, ...over,
  });
  const render = (state: PagerState, locale: Locale = 'en') => renderToStaticMarkup(
    <I18nProvider locale={locale}><InboxList state={state} selectedId={null} onOpen={() => undefined} onLoadMore={() => undefined} viewportHeight={640} /></I18nProvider>,
  );

  it('the DOM holds the visible window only (10 000 loaded rows → about 16)', () => {
    const items = Array.from({ length: 10_000 }, (_, i) => stored(i));
    const html = render({ items, hasMore: true, loading: false, error: false });
    const rows = html.match(/data-message-id=/g) ?? [];
    expect(rows.length).toBe(Math.ceil(640 / rowHeight()) + 1 + 5);
    expect(html).toContain(`height:${10_000 * rowHeight()}px`);
    expect(html).toContain('Gönderen 0');
    expect(html).not.toContain('Gönderen 9999');
  });

  it('shows pending, missing-envelope and empty states in English and Turkish', () => {
    const html = render({ items: [stored(1, { pending: true, envelope: null, envelopeMissing: true }), stored(2, { envelope: null })], hasMore: false, loading: false, error: false }, 'tr');
    expect(html).toContain('(bilinmeyen gönderen)');
    expect(html).toContain('(konu yok)');
    expect(html.match(/İleti yükleniyor…/g)).toHaveLength(1); // P22.32: headers on their way are not missing
    expect(html).toContain('Değişiklik bekliyor');
    expect(render({ items: [], hasMore: false, loading: false, error: false })).toContain('No messages here yet.');
  });
});

describe('reader: cache first, else skeleton then backend fetch', () => {
  it('fetches an uncached body through the backend once, caches it sealed, then opens from cache', async () => {
    const { client, real } = await storeWithMessages(3);
    const msg = { accountId: ACC, messageId: 'm-00001' };
    const HTML = '<p>Toplantı <b>yarın</b> saat 10:00’da</p><script>x()</script>';
    const source = vi.fn<BodySource>(async () => ({ kind: 'html', content: HTML }));
    const first = await openBody(client, source, msg);
    expect(first.source).toBe('fetched');
    expect(source).toHaveBeenCalledWith(ACC, 'm-00001', undefined);
    const second = await openBody(client, source, msg);
    expect(second).toEqual({ source: 'cache', body: { kind: 'html', content: HTML } });
    expect((await client.call('getBody', 'm-00001'))?.text).toBe('Toplantı yarın saat 10:00’da');
    expect(source).toHaveBeenCalledTimes(1);
    expect(containsText(await fileBytes(real), 'Toplantı')).toBe(false);
  });

  it('a body the server cannot provide is reported, not cached', async () => {
    const { client } = await storeWithMessages(2);
    await expect(openBody(client, unavailableBodySource, { accountId: ACC, messageId: 'm-00000' })).rejects.toBeInstanceOf(BodyUnavailableError);
    expect(await client.call('getBody', 'm-00000')).toBeNull();
  });

  const msg: StoredMessage = {
    messageId: 'm-1', accountId: ACC, threadId: 't', receivedAt: iso(1), size: 1, revision: 1, folderIds: [], pending: false, importance: { decision: 'pending', reasons: [] },
    flags: { seen: false, flagged: false, answered: false, draft: false }, envelope: { sender: 'a@b.example', subject: 'Fatura', snippet: '' },
  };
  const view = (state: Parameters<typeof MessageReaderView>[0]['state'], locale: Locale = 'en') =>
    renderToStaticMarkup(<I18nProvider locale={locale}><MessageReaderView message={msg} state={state} onRetry={() => undefined} /></I18nProvider>);

  it('the skeleton shows at once with the cached envelope; errors are localized with retry', () => {
    const sk = view({ step: 'skeleton' });
    expect(sk).toContain('data-reader="skeleton"');
    expect(sk).toContain('Fatura');
    expect(sk).not.toContain('<iframe');
    expect(view({ step: 'error', reason: 'unavailable' }, 'tr')).toContain('Bu ileti bu cihazda kayıtlı değil');
    expect(view({ step: 'error', reason: 'failed' })).toContain('Try again');
  });

  it('P6.10: Archive shows only when the screen can archive, localized EN + TR', () => {
    expect(view({ step: 'skeleton' })).not.toContain('data-action="archive"');
    const withArchive = (locale: Locale) => renderToStaticMarkup(
      <I18nProvider locale={locale}><MessageReaderView message={msg} state={{ step: 'skeleton' }} onArchive={() => undefined} /></I18nProvider>);
    expect(withArchive('en')).toMatch(/<button type="button" class="btn btn-secondary" data-action="archive">Archive<\/button>/);
    expect(withArchive('tr')).toMatch(/<button type="button" class="btn btn-secondary" data-action="archive">Arşivle<\/button>/);
  });
});

describe('compose: local draft and offline pending send', () => {
  const draft = (over: Partial<DraftInput> = {}): DraftInput => ({
    draftId: uuid(1), accountId: ACC, to: ['ayşe@örnek.com.tr'], cc: [], subject: 'Toplantı', body: 'Yarın 10:00 uygun mu?\nİyi çalışmalar', ...over,
  });

  it('parses recipient fields and validates addresses (internationalized allowed, display names and junk not)', () => {
    expect(parseRecipients(' a@x.org, b@y.org; A@X.org\n\n c@z.org ,')).toEqual(['a@x.org', 'b@y.org', 'c@z.org']);
    expect(isAddress('ayşe@örnek.com.tr')).toBe(true);
    expect(isAddress('田中@例え.jp')).toBe(true);
    for (const bad of ['', 'a', 'a@b', '@b.org', 'a@@b.org', 'Ayşe <a@b.org>', 'a b@c.org', 'a@b.org\r\nBcc: x@y.org']) expect(isAddress(bad)).toBe(false);
  });

  it('Send while offline queues the draft sealed with one send key; a repeat and a restart keep exactly one send', async () => {
    const { client, real, db, keyStore } = await storeWithMessages(1);
    const saved = await saveDraft(client, draft({ cc: ['AYŞE@örnek.com.tr', 'b@x.org'] }));
    expect(saved).toMatchObject({ status: 'draft', sendKey: null, cc: ['b@x.org'] });
    const queued = await queueSend(client, uuid(1));
    expect(queued.status).toBe('pending_send');
    expect(queued.sendKey).toMatch(/^[0-9a-f-]{36}$/);
    const again = await queueSend(client, uuid(1));
    expect(again.sendKey).toBe(queued.sendKey);
    // Editing a queued send is refused until it is cancelled.
    await expect(saveDraft(client, draft({ body: 'changed' }))).rejects.toSatisfy((e) => draftProblem(e) === 'not_editable');
    // Sealed at rest.
    const bytes = await fileBytes(real);
    expect(containsText(bytes, 'Toplantı')).toBe(false);
    expect(containsText(bytes, 'örnek.com.tr')).toBe(false);
    // Restart: reopen the same file and keys.
    await client.close();
    const reopened = await LocalStore.open({ db, profile: P, keyStore });
    const pending = await listPendingSends({ call: (m, ...a) => (reopened[m] as (...x: unknown[]) => Promise<never>)(...a) } as MailStoreCaller, ACC);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ draftId: uuid(1), sendKey: queued.sendKey, subject: 'Toplantı', to: ['ayşe@örnek.com.tr'] });
    // Cancel returns it to an editable draft; queueing again issues a new key (a new user action).
    const back = await reopened.cancelSend(uuid(1));
    expect(back).toMatchObject({ status: 'draft', sendKey: null });
    const requeued = await reopened.queueSend(uuid(1));
    expect(requeued.sendKey).not.toBe(queued.sendKey);
  });

  it('refuses a send without recipients and bad or too many addresses', async () => {
    const { client } = await storeWithMessages(1);
    await saveDraft(client, draft({ to: [], draftId: uuid(2) }));
    await expect(queueSend(client, uuid(2))).rejects.toSatisfy((e) => draftProblem(e) === 'no_recipient');
    await expect(saveDraft(client, draft({ to: ['not an address'] }))).rejects.toSatisfy((e) => draftProblem(e) === 'bad_address');
    const many = Array.from({ length: MAX_RECIPIENTS + 1 }, (_, i) => `u${i}@x.org`);
    await expect(saveDraft(client, draft({ to: many }))).rejects.toSatisfy((e) => draftProblem(e) === 'too_many_recipients');
    await expect(queueSend(client, uuid(9))).rejects.toSatisfy((e) => draftProblem(e) === 'unknown_draft');
    expect(draftProblem(new DraftError('too_large'))).toBe('too_large');
    expect(draftProblem(new Error('x'))).toBeNull();
  });

  it('composer view: plain fields, queued state read-only with cancel, localized problems', () => {
    const fields = { to: 'a@x.org', cc: 'b@x.org', subject: 'S', body: 'B' };
    const render = (status: ComposerStatus, locale: Locale = 'en') => renderToStaticMarkup(
      <I18nProvider locale={locale}><ComposerView fields={fields} status={status} onChange={() => undefined} onSave={() => undefined}
        onSend={() => undefined} onCancelSend={() => undefined} /></I18nProvider>);
    const editing = render({ step: 'editing' });
    expect(editing).toContain('<textarea');
    expect(editing).toContain('>Send<');
    expect(editing).not.toContain('contenteditable');
    const queued = render({ step: 'queued' }, 'tr');
    expect(queued).toContain('Gönderimi iptal et');
    expect(queued).toContain('Gönderim sırasında');
    expect(queued).not.toContain('>Gönder<');
    expect((queued.match(/readOnly=""|readonly=""/gi) ?? []).length).toBe(4);
    expect(render({ step: 'error', problem: 'no_recipient' })).toContain('Add at least one recipient.');
  });
});
