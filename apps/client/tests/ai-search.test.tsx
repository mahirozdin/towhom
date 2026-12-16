// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P13.07 acceptance — AI search in the client (UX-14; docs/architecture/ai-gateway.md#ai-search,
// docs/architecture/sync.md#ai-search, contracts/openapi.yaml `AiSearchRequest`/`AiSearchResult`). Expected values come
// from those documents:
//   * the local lexical candidates are the search's local hits of one mailbox (best first, at most 20) and the search
//     text goes along for the provider's search; the client runs no model and keeps no embedding (I-02);
//   * the device states its index answered the whole mailbox only when it really did (fully indexed for the query, not
//     narrowed to a folder or dates, nothing left out) — never over-claimed;
//   * the answer is read-only, untrusted plain text: markup never renders, only returned candidates count as sources;
//   * `searched_scope` and `coverage` are shown; an incomplete search names its gaps and never claims all mail.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiSearch } from '../src/features/ai/AiSearch';
import type { AiSource } from '../src/features/ai/aiPanel';
import { AiSearchInvalid, MAX_LOCAL_CANDIDATES, buildAiSearchRequest, localComplete, toSearchAnswer } from '../src/features/ai/aiSearch';
import type { SearchView } from '../src/features/mail/mailSearch';
import { ApiError, type AiSearchRequest, type AiSearchResult } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { MailboxCoverage, SearchQuery } from '../src/store/search';
import { createAiSource } from '../src/sync/ai';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const msg = (id: string, accountId: string, subject: string): StoredMessage => ({
  messageId: id, accountId, threadId: `t-${id}`, receivedAt: '2026-12-09T10:00:00Z',
  flags: { seen: true, flagged: false, answered: false, draft: false }, size: 0, revision: 0, folderIds: [],
  envelope: { sender: 'Ayşe', subject, snippet: '' }, pending: false, importance: pendingImportance(),
});

const mailbox = (accountId: string, full: boolean): MailboxCoverage => ({
  accountId, sync: 'live', messages: 10, indexed: full ? 10 : 7, attachmentsKnown: full ? 10 : 7, bodies: full ? 10 : 7, oldest: '2026-01-01T00:00:00Z',
});

function view(o: { query?: SearchQuery; local?: StoredMessage[]; server?: StoredMessage[]; full?: boolean; truncated?: boolean } = {}): SearchView {
  const local = o.local ?? [msg('m1', 'acc-a', 'Lunch'), msg('m2', 'acc-a', 'Renewal')];
  return {
    query: o.query ?? { text: 'renewal' }, local, server: o.server ?? [], truncated: o.truncated ?? false,
    coverage: { mailboxes: [mailbox('acc-a', o.full ?? true), mailbox('acc-b', true)], needsBodies: true, complete: o.full ?? true },
    serverPhase: 'not_needed', serverAccounts: [], serverComplete: false,
  };
}

const result = (o: Partial<AiSearchResult> = {}): AiSearchResult => ({
  results: [
    { message_id: 'm2', origin: 'local', score: 0.9 },
    { message_id: 'p9', origin: 'provider', score: 0.5, sender: 'Bora', subject: 'Contract', received_at: '2026-12-08T09:00:00Z', thread_id: 't9' },
    { message_id: 'm1', origin: 'local', score: 0.1 },
  ],
  searched_scope: {
    account_id: 'acc-a', local_candidates: 2, local_complete: false, provider_searched: true, provider_complete: true,
    candidates: 3, answered_from: 3, reranked: true,
  },
  coverage: { complete: true, gaps: [] },
  answer: {
    model_id: 'm/ranker', provider: 'm', source: 'managed', selection: 'auto', provider_switched: false,
    text: 'Due Friday. <img src="https://evil.test/x.png">', finish: 'complete', sources: ['m2', 'p9', 'evil-id'],
    usage: { input_tokens: 100, output_tokens: 20, estimated: true }, credits: { reserved: 20, charged: 12, reconcile: false },
  },
  ...o,
});

describe('AI search request', () => {
  it('sends the local hits of one mailbox, the search text and an honest local coverage', () => {
    const v = view({ local: [msg('m1', 'acc-a', 'a'), msg('x1', 'acc-b', 'b'), msg('m2', 'acc-a', 'c'), msg('m1', 'acc-a', 'a')] });
    const body = buildAiSearchRequest(v, 'acc-a', '  When is the renewal due?  ');
    expect(body).toEqual({
      account_id: 'acc-a', question: 'When is the renewal due?', local_message_ids: ['m1', 'm2'], local_complete: true,
      max_output_tokens: 1024, query: 'renewal',
    });
    // Subject-only searches send the subject as the provider's search text.
    expect(buildAiSearchRequest(view({ query: { subject: 'Rapor' } }), 'acc-a', 'q').query).toBe('Rapor');
    // At most 20 local candidates, best first; more is not complete.
    const many = Array.from({ length: 25 }, (_, i) => msg(`m${i}`, 'acc-a', 's'));
    const capped = buildAiSearchRequest(view({ local: many }), 'acc-a', 'q');
    expect(capped.local_message_ids).toEqual(many.slice(0, MAX_LOCAL_CANDIDATES).map((m) => m.messageId));
    expect(capped.local_complete).toBe(false);
  });

  it('never over-claims local coverage', () => {
    expect(localComplete(view(), 'acc-a', 2)).toBe(true);
    expect(localComplete(view({ full: false }), 'acc-a', 2)).toBe(false);
    expect(localComplete(view({ truncated: true }), 'acc-a', 2)).toBe(false);
    expect(localComplete(view({ query: { text: 'x', folderId: 'f1' } }), 'acc-a', 2)).toBe(false);
    expect(localComplete(view({ query: { text: 'x', after: '2026-01-01T00:00:00Z' } }), 'acc-a', 2)).toBe(false);
    expect(localComplete(view(), 'acc-unknown', 0)).toBe(false);
  });

  it('refuses a blank or too long question and a missing mailbox', () => {
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return e instanceof AiSearchInvalid ? e.code : 'other';
      }
      return null;
    };
    expect(code(() => buildAiSearchRequest(view(), 'acc-a', '   '))).toBe('empty_question');
    expect(code(() => buildAiSearchRequest(view(), 'acc-a', 'x'.repeat(2001)))).toBe('question_too_long');
    expect(code(() => buildAiSearchRequest(view(), '', 'q'))).toBe('no_account');
  });
});

describe('AI search answer (untrusted)', () => {
  it('keeps only returned candidates as sources and labels them', () => {
    const a = toSearchAnswer(result(), view().local);
    expect(a.sources.map((s) => s.messageId)).toEqual(['m2', 'p9']);
    expect(a.sources.map((s) => s.label)).toEqual(['Ayşe · Renewal', 'Bora · Contract']);
    expect(a.candidates.map((c) => [c.messageId, c.origin])).toEqual([['m2', 'local'], ['p9', 'provider'], ['m1', 'local']]);
    expect(a.complete).toBe(true);
    expect(a.scope).toEqual({ candidates: 3, local: 2, providerSearched: true, reranked: true });
    expect(a.credits).toEqual({ reserved: 20, charged: 12, reconcile: false });
  });

  it('is complete only when the server says so without gaps, and drops unknown gaps', () => {
    expect(toSearchAnswer(result({ coverage: { complete: true, gaps: ['candidates_cut'] } }), []).complete).toBe(false);
    const a = toSearchAnswer(result({ coverage: { complete: false, gaps: ['local_partial', 'all_mail' as never, 'provider_not_searched'] } }), []);
    expect(a.complete).toBe(false);
    expect(a.gaps).toEqual(['local_partial', 'provider_not_searched']);
    const empty = toSearchAnswer({ results: [], searched_scope: result().searched_scope, coverage: { complete: true, gaps: [] } }, []);
    expect(empty.text).toBe('');
    expect(empty.sources).toEqual([]);
  });
});

describe('production AiSource search (backend only)', () => {
  it('calls POST /v1/ai/search with a fresh Idempotency-Key and the organization, and is absent without it', async () => {
    const base = {
      listModels: vi.fn(async () => ({ revision: 0, models: [] })),
      getAiConsent: vi.fn(async () => ({ granted: true, version: 'ai-processing/1' })),
      setAiConsent: vi.fn(async () => ({ granted: true, version: 'ai-processing/1' })),
      createAiRequest: vi.fn(),
    };
    expect(createAiSource(base).search).toBeUndefined();
    const aiSearch = vi.fn(async () => result());
    let n = 0;
    const source = createAiSource({ ...base, aiSearch }, { organizationId: 'org-1', newKey: () => `key-${++n}` });
    const body: AiSearchRequest = { account_id: 'acc-a', question: 'q' };
    await source.search?.(body);
    await source.search?.(body);
    expect(aiSearch.mock.calls.map((c) => (c as unknown as [unknown])[0])).toEqual([
      { idempotencyKey: 'key-1', body, organizationId: 'org-1' }, { idempotencyKey: 'key-2', body, organizationId: 'org-1' },
    ]);
  });
});

// ---- UI ----

let host: HTMLElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
});
const settle = () => act(async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
});

function fakeSource(o: { granted?: boolean; answer?: AiSearchResult } = {}) {
  let granted = o.granted ?? true;
  const searches: AiSearchRequest[] = [];
  const source: AiSource = {
    listModels: async () => ({ revision: 0, models: [] }),
    consent: async () => ({ granted, version: 'ai-processing/1' }),
    setConsent: async (g) => {
      granted = g;
      return { granted, version: 'ai-processing/1' };
    },
    request: async () => {
      throw new Error('not used');
    },
    search: async (body) => {
      searches.push(body);
      if (!granted) throw new ApiError({ status: 403, code: 'consent_required', message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });
      return o.answer ?? result();
    },
  };
  return { source, searches };
}

async function render(node: React.ReactNode, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<I18nProvider locale={locale}>{node}</I18nProvider>));
  await settle();
  const el = host;
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  const type = async (sel: string, value: string) => {
    const i = el.querySelector<HTMLTextAreaElement | HTMLSelectElement>(sel);
    if (!i) throw new Error(`missing ${sel}`);
    const proto = i instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLSelectElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(i, value);
      i.dispatchEvent(new Event(i instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
  };
  const text = (sel: string) => el.querySelector(sel)?.textContent ?? null;
  return { el, click, type, text, unmount: () => act(() => root.unmount()) };
}

const LABELS = new Map([['acc-a', 'Work'], ['acc-b', 'Home']]);

describe('AI search box (UX-14)', () => {
  it('answers read-only with sources, scope and complete coverage; markup stays text', async () => {
    const { source, searches } = fakeSource();
    const ui = await render(<AiSearch source={source} view={view()} labels={LABELS} />);
    // One mailbox in the results: no choice needed.
    expect(ui.el.querySelector('select[name="ai-search-account"]')).toBeNull();
    await ui.type('textarea[name="ai-search-question"]', 'When is the renewal due?');
    await ui.click('[data-action="ai-search-run"]');
    expect(searches).toHaveLength(1);
    expect(searches[0]?.account_id).toBe('acc-a');
    expect(ui.el.querySelector('img')).toBeNull();
    expect(ui.text('.ai-preview-text')).toContain('<img src="https://evil.test/x.png">');
    expect(ui.text('[data-part="sources"]')).toBe('Based on: Ayşe · Renewal, Bora · Contract');
    expect(ui.text('[data-part="scope"]')).toContain('Looked at 3 messages (2 found on this device, the rest by the provider');
    expect(ui.text('[data-part="scope"]')).toContain('nothing was stored');
    expect(ui.el.querySelector('[data-part="coverage"]')?.getAttribute('data-complete')).toBe('yes');
    expect(ui.text('[data-part="read-only"]')).toContain('read-only');
    await ui.unmount();
  });

  it('names the gaps of an incomplete search instead of claiming all mail (Turkish)', async () => {
    const { source } = fakeSource({
      answer: result({
        coverage: { complete: false, gaps: ['local_partial', 'provider_not_searched'] },
        searched_scope: { ...result().searched_scope, provider_searched: false, reranked: false },
      }),
    });
    const ui = await render(<AiSearch source={source} view={view({ full: false })} labels={LABELS} />, 'tr');
    await ui.type('textarea[name="ai-search-question"]', 'Sözleşme ne zaman?');
    await ui.click('[data-action="ai-search-run"]');
    const cov = ui.el.querySelector('[data-part="coverage"]');
    expect(cov?.getAttribute('data-complete')).toBe('no');
    expect(cov?.textContent).toBe(
      'Bu posta kutusundaki iletilerin tamamı dikkate alınmadı: Bu cihazda posta kutusunun tamamı dizinlenmiş değil. Sağlayıcıda arama yapılmadı.',
    );
    expect(ui.text('[data-part="scope"]')).toContain('Arama sırası korundu.');
    await ui.unmount();
  });

  it('asks which mailbox when the results span several, and for consent when needed', async () => {
    const { source, searches } = fakeSource({ granted: false });
    const v = view({ server: [msg('p1', 'acc-b', 'Other')] });
    const ui = await render(<AiSearch source={source} view={v} labels={LABELS} />);
    await ui.type('textarea[name="ai-search-question"]', 'q');
    await ui.click('[data-action="ai-search-run"]');
    expect(ui.el.querySelector('[data-error]')?.getAttribute('data-error')).toBe('no_account');
    expect(searches).toEqual([]);
    await ui.type('select[name="ai-search-account"]', 'acc-b');
    await ui.click('[data-action="ai-search-run"]');
    expect(searches[0]?.account_id).toBe('acc-b');
    expect(searches[0]?.local_message_ids).toEqual([]);
    expect(ui.el.querySelector('[data-problem]')?.getAttribute('data-problem')).toBe('consent_required');
    await ui.click('[data-action="ai-consent"]');
    await ui.click('[data-action="ai-search-run"]');
    expect(searches).toHaveLength(2);
    expect(ui.el.querySelector('[data-part="coverage"]')).not.toBeNull();
    await ui.unmount();
  });

  it('still runs with no hits at all: the searched mailboxes come from the coverage (P13 review r1)', async () => {
    const { source, searches } = fakeSource();
    // Several mailboxes searched, nothing found locally or by the server: the user picks one.
    const ui = await render(<AiSearch source={source} view={view({ local: [], server: [], full: false })} labels={LABELS} />);
    const options = [...ui.el.querySelectorAll('select[name="ai-search-account"] option')].map((o) => o.textContent);
    expect(options).toEqual(['Choose a mailbox', 'Work', 'Home']);
    await ui.type('textarea[name="ai-search-question"]', 'When is the renewal due?');
    await ui.type('select[name="ai-search-account"]', 'acc-a');
    await ui.click('[data-action="ai-search-run"]');
    expect(searches).toHaveLength(1);
    expect(searches[0]?.account_id).toBe('acc-a');
    expect(searches[0]?.local_message_ids).toEqual([]);
    expect(ui.el.querySelector('[data-error]')).toBeNull();
    await ui.unmount();

    // One mailbox searched, no hits: no choice needed, the search runs on it.
    const one = fakeSource();
    const v = { ...view({ local: [], server: [] }), coverage: { mailboxes: [mailbox('acc-b', false)], needsBodies: true, complete: false } };
    const ui2 = await render(<AiSearch source={one.source} view={v} labels={LABELS} />);
    expect(ui2.el.querySelector('select[name="ai-search-account"]')).toBeNull();
    await ui2.type('textarea[name="ai-search-question"]', 'q');
    await ui2.click('[data-action="ai-search-run"]');
    expect(one.searches[0]?.account_id).toBe('acc-b');
    await ui2.unmount();
  });

  it('is not offered without a search-capable source', async () => {
    const { source } = fakeSource();
    const plain: AiSource = { listModels: source.listModels, consent: source.consent, setConsent: source.setConsent, request: source.request };
    const ui = await render(<AiSearch source={plain} view={view()} labels={LABELS} />);
    expect(ui.el.querySelector('.ai-search')).toBeNull();
    await ui.unmount();
  });
});
