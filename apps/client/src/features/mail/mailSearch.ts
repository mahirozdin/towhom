// SPDX-License-Identifier: AGPL-3.0-only
// UX-05 search flow (P11.07; docs/architecture/sync.md#local-full-text-search): local results first, then — only for
// the mailboxes the local cache cannot fully answer (syncing, envelopes or bodies missing) — the server-side provider
// search (`POST /v1/search`, scope mail:search) through a ServerSearchSource. The client never asks a provider itself
// (I-03). Every result set carries its coverage. Server hits are untrusted data: only hits for the mailboxes asked
// about are kept, each once, at most `limit`; a hit the device already has is shown from the local store.
import type { MailStoreCaller } from '../../store/mailbox';
import { pendingImportance } from '../../store/importance';
import type { StoredMessage } from '../../store/localStore';
import { checkSearchQuery, mailboxComplete, type SearchCoverage, type SearchQuery } from '../../store/search';

/** Body of `POST /v1/search` (docs/api/rest.md endpoint map; contract lands with the backend, TODO P8.21). */
export interface ServerSearchRequest {
  account_ids: string[];
  folder_id?: string;
  text?: string;
  from?: string;
  to?: string;
  subject?: string;
  after?: string;
  before?: string;
  has_attachment?: boolean;
  unread?: boolean;
  limit: number;
}

export interface ServerSearchHit {
  account_id: string;
  message_id: string;
  thread_id: string;
  received_at: string;
  sender: string;
  subject: string;
  snippet?: string;
  seen?: boolean;
}

export interface ServerSearchResponse {
  hits: ServerSearchHit[];
  /** The provider searched everything asked for (false: a mailbox could not be searched or the result was cut). */
  complete: boolean;
}

export type ServerSearchSource = (request: ServerSearchRequest, signal?: AbortSignal) => Promise<ServerSearchResponse>;

export class ServerSearchUnavailableError extends Error {
  constructor() {
    super('server-side search is not available');
    this.name = 'ServerSearchUnavailableError';
  }
}

/** Source used until the backend serves `POST /v1/search` (TODO P8.21): the indicator says local results only. */
export const unavailableServerSearch: ServerSearchSource = () => Promise.reject(new ServerSearchUnavailableError());

export type ServerPhase = 'not_needed' | 'searching' | 'done' | 'unavailable' | 'failed';

export interface SearchView {
  query: SearchQuery;
  /** Local matches, newest first. */
  local: StoredMessage[];
  /** Matches only the server found (not on this device), newest first. */
  server: StoredMessage[];
  truncated: boolean;
  coverage: SearchCoverage;
  serverPhase: ServerPhase;
  /** Mailboxes the server search was asked to complete. */
  serverAccounts: string[];
  /** The server reported a complete search of those mailboxes. */
  serverComplete: boolean;
}

/** Local results, then server completion: `onUpdate` sees the local view first and the merged view after. */
export async function runSearch(
  store: MailStoreCaller, source: ServerSearchSource, query: SearchQuery, onUpdate: (view: SearchView) => void, signal?: AbortSignal,
): Promise<SearchView> {
  const q = checkSearchQuery(query);
  const local = await store.call('searchMail', q);
  const gaps = local.coverage.mailboxes.filter((m) => !mailboxComplete(m, q)).map((m) => m.accountId);
  let view: SearchView = {
    query: q, local: local.messages, server: [], truncated: local.truncated, coverage: local.coverage,
    serverPhase: gaps.length === 0 ? 'not_needed' : 'searching', serverAccounts: gaps, serverComplete: false,
  };
  if (signal?.aborted) return view;
  onUpdate(view);
  if (gaps.length === 0) return view;
  try {
    const res = await source(serverRequest(q, gaps), signal);
    if (signal?.aborted) return view;
    view = { ...view, server: serverOnly(res, gaps, local.messages, q.limit ?? 50), serverPhase: 'done', serverComplete: res.complete === true };
  } catch (e) {
    if (signal?.aborted) return view;
    view = { ...view, serverPhase: e instanceof ServerSearchUnavailableError ? 'unavailable' : 'failed' };
  }
  onUpdate(view);
  return view;
}

export function serverRequest(q: SearchQuery, accountIds: string[]): ServerSearchRequest {
  const r: ServerSearchRequest = { account_ids: accountIds, limit: q.limit ?? 50 };
  if (q.folderId !== undefined) r.folder_id = q.folderId;
  for (const k of ['text', 'from', 'to', 'subject', 'after', 'before'] as const) if (q[k] !== undefined) r[k] = q[k];
  if (q.hasAttachment) r.has_attachment = true;
  if (q.unread) r.unread = true;
  return r;
}

const str = (v: unknown): v is string => typeof v === 'string';

/** Server hits not already on this device, for the asked mailboxes only, each once, newest first, at most `limit`. */
export function serverOnly(res: ServerSearchResponse, accountIds: readonly string[], local: readonly StoredMessage[], limit: number): StoredMessage[] {
  const seen = new Set(local.map((m) => m.messageId));
  const out: StoredMessage[] = [];
  for (const h of Array.isArray(res?.hits) ? res.hits : []) {
    if (!h || !str(h.message_id) || !str(h.account_id) || !str(h.thread_id) || !str(h.received_at) || Number.isNaN(Date.parse(h.received_at))) continue;
    if (!accountIds.includes(h.account_id) || seen.has(h.message_id)) continue;
    seen.add(h.message_id);
    out.push({
      messageId: h.message_id, accountId: h.account_id, threadId: h.thread_id, receivedAt: h.received_at,
      flags: { seen: h.seen !== false, flagged: false, answered: false, draft: false }, size: 0, revision: 0, folderIds: [],
      envelope: { sender: str(h.sender) ? h.sender : '', subject: str(h.subject) ? h.subject : '', snippet: str(h.snippet) ? h.snippet : '' },
      pending: false, importance: pendingImportance(),
    });
  }
  out.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
  return out.slice(0, limit);
}
