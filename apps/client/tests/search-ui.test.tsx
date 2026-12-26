// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P11.07 acceptance — UX-05 search in the mail workspace (docs/product/ux.md): a search form with the filters, local
// results first with a coverage indicator, then what the server search added (marked), in English and Turkish;
// local calendar days in the date filters (the end day is included); invalid input explained, nothing searched.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fieldsToQuery, EMPTY_FIELDS, localDayStart } from '../src/features/mail/MailSearch';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { type ServerSearchSource, ServerSearchUnavailableError } from '../src/features/mail/mailSearch';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { type MailboxAccount, pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import { type MailStoreCaller, unavailableBodySource } from '../src/store/mailbox';
import type { MailboxFolder } from '../src/store/mailboxes';
import { buildCoverage, checkSearchQuery, type LocalSearchResult, type MailboxCoverage, type SearchQuery } from '../src/store/search';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const msg = (id: string, accountId: string, receivedAt: string, sender: string, subject: string, folder: string, seen = false): StoredMessage => ({
  messageId: id, accountId, threadId: `t-${id}`, receivedAt, flags: { seen, flagged: false, answered: false, draft: false }, size: 1,
  revision: 1, folderIds: [folder], envelope: { sender, subject, snippet: '' }, pending: false, importance: pendingImportance(),
});
const A1 = msg('a1', 'acc-a', '2026-12-01T09:00:00Z', 'Ayşe Yılmaz', 'IŞIK faturası', 'a-in');
const A2 = msg('a2', 'acc-a', '2026-12-02T09:00:00Z', 'Mehmet', 'Işık ayarları', 'a-ar');
const B1 = msg('b1', 'acc-b', '2026-12-03T09:00:00Z', 'Bob', 'Lunch', 'b-in', true);
const cover = (accountId: string, messages: number): MailboxCoverage => ({ accountId, sync: 'live', messages, indexed: messages, attachmentsKnown: messages, bodies: 0, oldest: '2026-12-01T09:00:00Z' });

/**
 * A fake store (the real LocalStore cannot bind jsdom-realm byte arrays; its search is covered in search.test.ts):
 * two live mailboxes, envelopes indexed, no bodies cached. `searchMail` answers from a table keyed by the query and
 * records every query it got.
 */
function fixture() {
  const queries: SearchQuery[] = [];
  const answer = (q: SearchQuery): LocalSearchResult<StoredMessage> => {
    const mailboxes = q.accountId === undefined ? [cover('acc-a', 2), cover('acc-b', 1)] : [cover(q.accountId, q.accountId === 'acc-a' ? 2 : 1)];
    const hits = q.text === 'isik' ? [A2, A1] : q.from === 'bob' || q.text === 'lunch' ? [B1] : q.folderId === 'a-ar' ? [A2] : [];
    return { messages: hits, truncated: false, coverage: buildCoverage(mailboxes, q) };
  };
  const api: Record<string, (...a: never[]) => unknown> = {
    listAccounts: (): MailboxAccount[] => [
      { accountId: 'acc-a', providerPreset: 'gmail', connectionState: 'connected' },
      { accountId: 'acc-b', providerPreset: 'fastmail', connectionState: 'connected' },
    ],
    listMailboxFolders: (): MailboxFolder[] => [
      { accountId: 'acc-a', folderId: 'a-in', name: 'Gelen Kutusu', role: 'inbox', unread: 1, total: 1 },
      { accountId: 'acc-a', folderId: 'a-ar', name: 'Arşiv', role: 'archive', unread: 1, total: 1 },
      { accountId: 'acc-b', folderId: 'b-in', name: 'INBOX', role: 'inbox', unread: 0, total: 1 },
    ],
    inboxCounts: () => ({ importantUnread: 0, review: 0 }),
    boxCounts: () => ({ importantUnread: 0, review: 0, actionRequired: 0, awaitingReply: 0, possiblyMissed: 0, allUnread: 0, categories: null }),
    listInbox: () => [],
    getSetting: () => null,
    searchMail: (q: SearchQuery) => {
      queries.push(q);
      return answer(checkSearchQuery(q));
    },
  };
  const caller = {
    call: (method: string, ...args: never[]) => {
      const f = api[method];
      return f ? Promise.resolve(f(...args)) : Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as MailStoreCaller;
  return { caller, queries };
}

let host: HTMLElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
});

const settle = () => act(async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
});

async function mount(server: ServerSearchSource, locale: Locale = 'en') {
  const { caller: store, queries } = fixture();
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <I18nProvider locale={locale}>
        <MailWorkspace classification store={store} bodySource={unavailableBodySource} width={1280} search={{ server }} actions={{}} />
      </I18nProvider>,
    );
  });
  await settle();
  const el = host;
  // P22.03: the form opens in place of the list head
  await act(async () => el.querySelector<HTMLElement>('[data-action="search-open"]')?.click());
  const input = (sel: string, value: string) => act(async () => {
    const i = el.querySelector<HTMLInputElement>(sel);
    if (!i) throw new Error(`missing ${sel}`);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(i, value);
    i.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  const rows = () => [...el.querySelectorAll('.inbox-row')].map((r) => r.getAttribute('data-message-id'));
  return { el, input, click, rows, queries, unmount: () => act(() => root.unmount()) };
}

describe('workspace search (UX-05)', () => {
  it('local results first under a coverage line, then the server hits, marked', async () => {
    let release: () => void = () => undefined;
    const server = vi.fn<ServerSearchSource>(() => new Promise((resolve) => {
      release = () => resolve({ complete: true, hits: [{ account_id: 'acc-a', message_id: 'old', thread_id: 't-old', received_at: '2024-01-01T00:00:00Z', sender: 'Arşiv', subject: 'Eski ışık' }] });
    }));
    const { el, input, click, rows, unmount } = await mount(server);
    expect(el.querySelector('.workspace')?.getAttribute('data-search')).toBe('off');
    await input('#mail-search-text', 'isik');
    await click('[data-action="search"]');
    expect(el.querySelector('.workspace')?.getAttribute('data-search')).toBe('active');
    expect(el.querySelector('#workspace-list-title')?.textContent).toBe('Search results');
    expect(rows()).toEqual(['a2', 'a1']);
    const cov = el.querySelector('.mail-search-coverage');
    expect(cov?.getAttribute('data-server')).toBe('searching');
    expect(cov?.querySelector('[data-part="local"]')?.textContent)
      .toBe('2 found on this device, in 2 mailboxes with 3 messages. Full text is on this device for 0 of 3 messages.');
    expect(server.mock.calls[0]?.[0]).toEqual({ account_ids: ['acc-a', 'acc-b'], text: 'isik', limit: 50, exclude_junk_trash: true });
    await act(async () => release());
    await settle();
    expect(rows()).toEqual(['a2', 'a1', 'old']);
    expect(el.querySelector('.inbox-row[data-message-id="old"] .inbox-source')?.textContent).toBe('From the server');
    expect(el.querySelector('.inbox-row[data-message-id="a1"] .inbox-source')).toBeNull();
    expect(cov?.querySelector('[data-part="server"]')?.textContent).toBe('The server added 1 more. The search is complete.');
    await click('[data-action="search-clear"]');
    expect(el.querySelector('.workspace')?.getAttribute('data-search')).toBe('off');
    expect(el.querySelector('.mail-search-coverage')).toBeNull();
    await unmount();
  });

  it('filters: mailbox + folder, unread; the server is not asked when the device has everything (Turkish UI)', async () => {
    const server = vi.fn<ServerSearchSource>(() => Promise.reject(new ServerSearchUnavailableError()));
    const { el, click, rows, queries, unmount } = await mount(server, 'tr');
    await click('[data-action="search-filters"]');
    const select = async (name: string, value: string) => act(async () => {
      const s = el.querySelector<HTMLSelectElement>(`select[name="${name}"]`);
      if (!s) throw new Error(name);
      s.value = value;
      s.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await select('accountId', 'acc-a');
    await select('folderId', 'a-ar');
    await click('input[name="unread"]');
    await click('[data-action="search"]');
    expect(queries).toEqual([{ unread: true, accountId: 'acc-a', folderId: 'a-ar', limit: 50 }]);
    expect(rows()).toEqual(['a2']);
    expect(server).not.toHaveBeenCalled();
    expect(el.querySelector('#workspace-list-title')?.textContent).toBe('Arama sonuçları');
    expect(el.querySelector('.mail-search-coverage [data-part="server"]')?.textContent).toBe('Bu aramanın ihtiyaç duyduğu her şey bu cihazda.');
    await unmount();
  });

  it('says why nothing was searched; an unavailable server is stated, local results stay', async () => {
    const server = vi.fn<ServerSearchSource>(() => Promise.reject(new ServerSearchUnavailableError()));
    const { el, input, click, rows, queries, unmount } = await mount(server);
    await click('[data-action="search"]');
    expect(el.querySelector('.mail-search-error')?.textContent).toBe('Enter a search term or choose a filter.');
    expect(el.querySelector('.workspace')?.getAttribute('data-search')).toBe('off');
    await click('[data-action="search-filters"]');
    await input('input[name="after"]', '2026-12-05');
    await input('input[name="before"]', '2026-12-01');
    await click('[data-action="search"]');
    expect(el.querySelector('.mail-search-error')?.getAttribute('data-error')).toBe('bad_range');
    expect(queries).toEqual([]);
    await input('input[name="after"]', '');
    await input('input[name="before"]', '');
    await input('input[name="from"]', 'bob');
    await click('[data-action="search"]');
    expect(el.querySelector('.mail-search-error')).toBeNull();
    expect(rows()).toEqual(['b1']);
    expect(el.querySelector('.mail-search-coverage')?.getAttribute('data-server')).toBe('not_needed');
    await input('#mail-search-text', 'lunch');
    await click('[data-action="search"]');
    expect(el.querySelector('.mail-search-coverage [data-part="server"]')?.textContent)
      .toBe('Server search is not available: these are only the results on this device.');
    expect(rows()).toEqual(['b1']);
    await unmount();
  });
});

describe('date filters are local calendar days, the end day included', () => {
  it('turns days into a half-open instant range', () => {
    expect(localDayStart('2026-12-01')).toBe(new Date(2026, 11, 1).toISOString());
    expect(localDayStart('2026-12-31', true)).toBe(new Date(2027, 0, 1).toISOString());
    expect(localDayStart('2028-02-28', true)).toBe(new Date(2028, 1, 29).toISOString());
    expect(() => localDayStart('2026-02-30')).toThrow();
    expect(() => localDayStart('01.12.2026')).toThrow();
    const q = fieldsToQuery({ ...EMPTY_FIELDS, after: '2026-12-01', before: '2026-12-01' });
    expect(q.after).toBe(new Date(2026, 11, 1).toISOString());
    expect(q.before).toBe(new Date(2026, 11, 2).toISOString()); // the same day is a one-day range, not empty
  });
});
