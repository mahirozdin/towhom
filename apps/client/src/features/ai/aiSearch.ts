// SPDX-License-Identifier: AGPL-3.0-only
// AI search flow (P13.07, UX-14; docs/architecture/ai-gateway.md#ai-search, docs/architecture/sync.md#ai-search). The
// user asks a question about the results of a search (UX-05) in one mailbox: the client sends its local full-text hits
// of that mailbox (best first, at most 20) and its search text; the backend adds the provider's server search, reranks
// transiently and answers (`POST /v1/ai/search`). The client runs no model and keeps no embedding (I-02); it talks only
// to the backend (I-03). The answer is read-only, untrusted plain text: only sources among the returned candidates
// survive, and the completeness indicator is shown as the server states it — never "all mail" unless complete.
import type { AiSearchGap, AiSearchRequest, AiSearchResult } from '../../generated/api';
import type { StoredMessage } from '../../store/localStore';
import { mailboxComplete } from '../../store/search';
import type { SearchView } from '../mail/mailSearch';
import { MAX_INSTRUCTION, PANEL_MAX_OUTPUT_TOKENS } from './aiPanel';

/** The server considers at most 20 candidates per AI search. */
export const MAX_LOCAL_CANDIDATES = 20;

export type AiSearchInputError = 'empty_question' | 'question_too_long' | 'no_account';

export class AiSearchInvalid extends Error {
  constructor(readonly code: AiSearchInputError) {
    super(code);
    this.name = 'AiSearchInvalid';
  }
}

/**
 * Whether the device's index answered the search for this mailbox as a whole: the mailbox is fully indexed for the
 * query, the query is not narrowed to a folder or dates, and no local hit was left out. Anything else is reported as
 * partial (never over-claimed).
 */
export function localComplete(view: SearchView, accountId: string, hits: number): boolean {
  const q = view.query;
  const m = view.coverage.mailboxes.find((c) => c.accountId === accountId);
  if (!m || !mailboxComplete(m, q)) return false;
  if (q.folderId !== undefined || q.after !== undefined || q.before !== undefined) return false;
  return !view.truncated && hits <= MAX_LOCAL_CANDIDATES;
}

/** The search's lexical text, for the provider's server search. */
export function searchText(view: SearchView): string | undefined {
  const q = view.query;
  return q.text ?? q.subject ?? q.from ?? q.to;
}

/** The question about a search view's results in one mailbox → contract request (throws AiSearchInvalid). */
export function buildAiSearchRequest(view: SearchView, accountId: string, question: string): AiSearchRequest {
  const text = question.trim();
  if (text === '') throw new AiSearchInvalid('empty_question');
  if (text.length > MAX_INSTRUCTION) throw new AiSearchInvalid('question_too_long');
  if (accountId === '') throw new AiSearchInvalid('no_account');
  const mine = [...new Set(view.local.filter((m) => m.accountId === accountId).map((m) => m.messageId))];
  const body: AiSearchRequest = {
    account_id: accountId,
    question: text,
    local_message_ids: mine.slice(0, MAX_LOCAL_CANDIDATES),
    local_complete: localComplete(view, accountId, mine.length),
    max_output_tokens: PANEL_MAX_OUTPUT_TOKENS,
  };
  const lexical = searchText(view);
  if (lexical !== undefined && lexical.trim() !== '') body.query = lexical.trim().slice(0, 256);
  return body;
}

const GAPS: readonly AiSearchGap[] = ['local_partial', 'provider_not_searched', 'provider_partial', 'candidates_cut', 'unreadable_candidates'];

export interface AiSearchCandidate {
  messageId: string;
  origin: 'local' | 'provider' | 'both';
  /** What the user sees for it: the local envelope, else what the provider search showed. */
  label: string;
}

export interface AiSearchAnswer {
  /** Plain text ('' when there was nothing to answer from). */
  text: string;
  /** Candidates the answer names, in its order (only returned candidates survive). */
  sources: AiSearchCandidate[];
  /** Every candidate, best first. */
  candidates: AiSearchCandidate[];
  complete: boolean;
  gaps: AiSearchGap[];
  scope: { candidates: number; local: number; providerSearched: boolean; reranked: boolean };
  model: string | null;
  credits: { reserved: number; charged: number; reconcile: boolean } | null;
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const str = (v: unknown): v is string => typeof v === 'string';

/** Contract result → what the panel shows. The result is untrusted: malformed entries and foreign sources are dropped. */
export function toSearchAnswer(result: AiSearchResult, local: readonly StoredMessage[]): AiSearchAnswer {
  const known = new Map(local.map((m) => [m.messageId, `${m.envelope?.sender ?? ''} · ${m.envelope?.subject ?? ''}`]));
  const candidates: AiSearchCandidate[] = [];
  for (const r of Array.isArray(result?.results) ? result.results : []) {
    if (!r || !str(r.message_id) || candidates.some((c) => c.messageId === r.message_id)) continue;
    const origin = r.origin === 'provider' || r.origin === 'both' ? r.origin : 'local';
    const label = known.get(r.message_id) ?? `${str(r.sender) ? r.sender : ''} · ${str(r.subject) ? r.subject : ''}`;
    candidates.push({ messageId: r.message_id, origin, label });
  }
  const a = result?.answer;
  const sources: AiSearchCandidate[] = [];
  for (const s of Array.isArray(a?.sources) ? a.sources : []) {
    const c = candidates.find((x) => x.messageId === s);
    if (c && !sources.includes(c)) sources.push(c);
  }
  const cov = result?.coverage;
  const gaps = (Array.isArray(cov?.gaps) ? cov.gaps : []).filter((g): g is AiSearchGap => GAPS.includes(g));
  const scope = result?.searched_scope;
  const c = a?.credits;
  return {
    text: a && str(a.text) ? a.text : '',
    sources,
    candidates,
    // Complete only when the server says so and names no gap.
    complete: cov?.complete === true && gaps.length === 0,
    gaps,
    scope: {
      candidates: count(scope?.candidates),
      local: count(scope?.local_candidates),
      providerSearched: scope?.provider_searched === true,
      reranked: scope?.reranked === true,
    },
    model: a && str(a.model_id) ? a.model_id : null,
    credits: c && typeof c === 'object' ? { reserved: count(c.reserved), charged: count(c.charged), reconcile: c.reconcile === true } : null,
  };
}
