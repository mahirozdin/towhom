// SPDX-License-Identifier: AGPL-3.0-only
// UX-05 search flow (P11.07; docs/architecture/sync.md#local-full-text-search): local results first, then — only for
// the mailboxes the local cache cannot fully answer (syncing, envelopes or bodies missing) — the server-side provider
// search (`POST /v1/search`, scope mail:search) through a ServerSearchSource. The client never asks a provider itself
// (I-03). Every result set carries its coverage. Server hits are untrusted data: only hits for the mailboxes asked
// about are kept, each once, at most `limit`; a hit the device already has is shown from the local store.
// P21.03: a hit the device does not hold is `remoteOnly`: it opens and can be answered through the backend, with its
// headers read once (RemoteEnvelopeReader) and kept in memory only. Mail that is only in Spam or Trash is left out unless
// the query asks for it, on the device and in the request.
import type { MailStoreCaller } from '../../store/mailbox';
import { pendingImportance } from '../../store/importance';
import type { MessageEnvelope, Participant, StoredMessage } from '../../store/localStore';
import { checkSearchQuery, type LocalSearchResult, mailboxComplete, SEARCH_LIMIT, type SearchCoverage, type SearchQuery } from '../../store/search';

/** Body of `POST /v1/search` (contract `SearchRequest`, P8.21; docs/api/rest.md#provider-search). */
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
  exclude_junk_trash?: boolean;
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

/** The headers of a message this device does not hold (P21.03). */
export interface RemoteEnvelope {
  envelope: MessageEnvelope;
  participants: Participant[];
}

/** Reads them through the backend (I-03; `createEnvelopeReader`, src/sync/envelopes.ts); null = the backend has none. */
export type RemoteEnvelopeReader = (accountId: string, messageId: string) => Promise<RemoteEnvelope | null>;

export class ServerSearchUnavailableError extends Error {
  constructor() {
    super('server-side search is not available');
    this.name = 'ServerSearchUnavailableError';
  }
}

/** Source without a backend (tests, harnesses): the indicator says local results only. Production: `sync/search.ts`. */
export const unavailableServerSearch: ServerSearchSource = () => Promise.reject(new ServerSearchUnavailableError());

export type ServerPhase = 'not_needed' | 'searching' | 'done' | 'unavailable' | 'failed';

export interface SearchView {
  query: SearchQuery;
  /** Local matches, newest first. */
  local: StoredMessage[];
  /** Matches only the server found, newest first; `remoteOnly` when this device does not hold the message. */
  server: StoredMessage[];
  truncated: boolean;
  coverage: SearchCoverage;
  serverPhase: ServerPhase;
  /** Mailboxes the server search was asked about. */
  serverAccounts: string[];
  /** The server reported a complete search of those mailboxes. */
  serverComplete: boolean;
}

/**
 * One submitted search (P21.03). `refresh()` reads this device again (a sync, an action) and reports; the server is asked
 * once for each mailbox the device cannot fully answer, and its answer is kept: a refresh neither repeats the request, nor
 * ends one on its way, nor takes a result away. Only a request that failed is sent again by the next refresh.
 */
export class MailSearch {
  private readonly q: SearchQuery;
  private readonly ctl = new AbortController();
  private local: LocalSearchResult<StoredMessage> | null = null;
  /** What the server found so far, each once. */
  private hits: StoredMessage[] = [];
  private readonly asked = new Set<string>();
  private readonly answered = new Set<string>();
  private complete = true;
  private phase: ServerPhase = 'not_needed';
  /** A request is on its way. */
  private asking = false;
  private reads = 0;
  private reports = 0;

  /** Throws SearchQueryInvalid for an empty or inconsistent query. */
  constructor(
    private readonly store: MailStoreCaller,
    private readonly source: ServerSearchSource,
    query: SearchQuery,
    private readonly onUpdate: (view: SearchView) => void,
    /** The stopped run of the same search: what the server answered it stays (P22.02: the mail was behind another screen). */
    before?: MailSearch,
  ) {
    this.q = checkSearchQuery(query);
    if (!before) return;
    this.hits = before.hits;
    this.complete = before.complete;
    for (const id of before.answered) {
      this.answered.add(id);
      this.asked.add(id);
    }
    if (this.answered.size > 0) this.phase = 'done';
  }

  /** Reports nothing more and ends the request on its way. */
  stop(): void {
    this.ctl.abort();
  }

  /** Rejects when this device cannot be searched. */
  async refresh(): Promise<void> {
    const read = ++this.reads;
    const local = await this.store.call('searchMail', this.q);
    if (this.ctl.signal.aborted || read !== this.reads) return;
    this.local = local;
    const missing = this.unanswered();
    const ask = missing.length > 0 && !this.asking;
    if (ask) {
      // after a failure the line keeps saying so until there is an answer
      if (this.phase === 'not_needed' || this.phase === 'done') this.phase = 'searching';
      for (const id of missing) this.asked.add(id);
    }
    const reported = this.report();
    if (ask) void this.ask(missing);
    await reported;
  }

  /** The mailboxes the device cannot fully answer and the server did not answer for yet. */
  private unanswered(): string[] {
    return (this.local?.coverage.mailboxes ?? []).filter((m) => !mailboxComplete(m, this.q) && !this.answered.has(m.accountId)).map((m) => m.accountId);
  }

  private async ask(accountIds: string[]): Promise<void> {
    const { signal } = this.ctl;
    this.asking = true;
    try {
      const res = await this.source(serverRequest(this.q, accountIds), signal);
      if (signal.aborted) return;
      this.hits = [...this.hits, ...serverOnly(res, accountIds, this.hits, this.limit)];
      for (const id of accountIds) this.answered.add(id);
      this.complete &&= res.complete === true;
      this.phase = 'done';
    } catch (e) {
      if (signal.aborted) return;
      this.phase = e instanceof ServerSearchUnavailableError ? 'unavailable' : 'failed';
    } finally {
      this.asking = false;
    }
    // a mailbox may have fallen behind meanwhile
    if (this.phase === 'done' && this.unanswered().length > 0) await this.refresh().catch(() => undefined);
    else await this.report();
  }

  private get limit(): number {
    return this.q.limit ?? SEARCH_LIMIT;
  }

  private async report(): Promise<void> {
    const { local } = this;
    if (!local) return;
    const turn = ++this.reports;
    const here = new Set(local.messages.map((m) => m.messageId));
    const rest = this.hits.filter((m) => !here.has(m.messageId));
    const server = rest.length === 0 ? [] : await this.asHere(rest);
    if (this.ctl.signal.aborted || turn !== this.reports) return;
    this.onUpdate({
      query: this.q, local: local.messages, server: byDate(server).slice(0, this.limit), truncated: local.truncated, coverage: local.coverage,
      serverPhase: this.phase, serverAccounts: [...this.asked], serverComplete: this.phase === 'done' && this.complete,
    });
  }

  /** The hits as this device knows them: a message it holds is its own row, or gone when it no longer fits the search here. */
  private async asHere(hits: readonly StoredMessage[]): Promise<StoredMessage[]> {
    // when the store cannot say, the hit can still be read
    const { held, messages } = await this.store.call('matchHeld', this.q, hits.map((m) => m.messageId)).catch(() => ({ held: [], messages: [] }));
    const rows = new Map(messages.map((m) => [m.messageId, m]));
    const known = new Set<string>(held);
    return hits.flatMap((hit) => {
      if (!known.has(hit.messageId)) return hit;
      const row = rows.get(hit.messageId);
      return row ? { ...row, envelope: row.envelope ?? hit.envelope } : [];
    });
  }
}

export function serverRequest(q: SearchQuery, accountIds: string[]): ServerSearchRequest {
  const r: ServerSearchRequest = { account_ids: accountIds, limit: q.limit ?? SEARCH_LIMIT };
  if (q.folderId !== undefined) r.folder_id = q.folderId;
  for (const k of ['text', 'from', 'to', 'subject', 'after', 'before'] as const) if (q[k] !== undefined) r[k] = q[k];
  if (q.hasAttachment) r.has_attachment = true;
  if (q.unread) r.unread = true;
  if (q.folderId === undefined && !q.includeJunkTrash) r.exclude_junk_trash = true;
  return r;
}

const byDate = (rows: readonly StoredMessage[]) => [...rows].sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));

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
      pending: false, importance: pendingImportance(), remoteOnly: true,
    });
  }
  return byDate(out).slice(0, limit);
}
