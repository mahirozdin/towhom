// SPDX-License-Identifier: AGPL-3.0-only
// Search query and coverage (P11.07, UX-05; docs/architecture/sync.md#local-full-text-search). The query is checked
// here (pure, no SQL) and turned into a parameterized WHERE plus an FTS5 MATCH built from keyed token hashes
// (searchText.ts + crypto.ts): user text never reaches SQL or FTS5 syntax. Coverage says what the local result set
// could see, per mailbox, so the UI can state it and decide whether the server-side provider search must complete it.
import { queryTokenGroups } from './searchText';
import type { SqlValue } from './sql';

/** The UX-05 filters. Every field is optional; at least one must narrow the search. */
export interface SearchQuery {
  /** Free text: subject, body text and participants (every term must match). */
  text?: string;
  /** Sender name or address. */
  from?: string;
  /** Recipient (To, Cc, Bcc) address. */
  to?: string;
  /** Words of the subject. */
  subject?: string;
  /** Received at or after this instant (RFC 3339). */
  after?: string;
  /** Received before this instant (RFC 3339, exclusive). */
  before?: string;
  hasAttachment?: boolean;
  unread?: boolean;
  /** One mailbox; omitted = every active mailbox. */
  accountId?: string;
  /** One provider folder (with its mailbox). */
  folderId?: string;
  limit?: number;
}

export type SearchQueryError = 'empty' | 'bad_date' | 'bad_range' | 'folder_without_account';

export class SearchQueryInvalid extends Error {
  constructor(readonly code: SearchQueryError) {
    super(`search query: ${code}`);
    this.name = 'SearchQueryInvalid';
  }
}

export type MailboxSyncState = 'live' | 'syncing' | 'not_synced';

/** What the local store could search in one mailbox. */
export interface MailboxCoverage {
  accountId: string;
  sync: MailboxSyncState;
  /** Messages known locally (metadata). */
  messages: number;
  /** Of those, messages whose sender/subject/participants are indexed. */
  indexed: number;
  /** Of those, messages whose body text is cached and indexed. */
  bodies: number;
  /** Oldest locally known message (RFC 3339), null when none. */
  oldest: string | null;
}

export interface SearchCoverage {
  mailboxes: MailboxCoverage[];
  /** The query searches body text (free text), so missing bodies are a gap. */
  needsBodies: boolean;
  /** Nothing the query asks about is missing locally: no server-side search is needed. */
  complete: boolean;
}

export interface LocalSearchResult<M> {
  messages: M[];
  /** More local matches exist than `limit`. */
  truncated: boolean;
  coverage: SearchCoverage;
}

export const SEARCH_LIMIT = 50;
export const MAX_SEARCH_LIMIT = 500;
const MAX_TERM = 500;

const instant = (s: string | undefined): number | null => {
  if (s === undefined) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s)) throw new SearchQueryInvalid('bad_date');
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new SearchQueryInvalid('bad_date');
  return t;
};

const clean = (s: string | undefined): string | undefined => {
  const v = s?.slice(0, MAX_TERM).trim();
  return v ? v : undefined;
};

/** Normalizes a query (trims, drops empty fields, canonical UTC instants) or throws SearchQueryInvalid. */
export function checkSearchQuery(q: SearchQuery): SearchQuery {
  const after = instant(clean(q.after));
  const before = instant(clean(q.before));
  if (after !== null && before !== null && after >= before) throw new SearchQueryInvalid('bad_range');
  const out: SearchQuery = {};
  for (const k of ['text', 'from', 'to', 'subject'] as const) {
    const v = clean(q[k]);
    // a term without a letter or digit cannot match anything: it counts as empty
    if (v !== undefined && queryTokenGroups(v).length > 0) out[k] = v;
  }
  if (after !== null) out.after = new Date(after).toISOString();
  if (before !== null) out.before = new Date(before).toISOString();
  if (q.hasAttachment === true) out.hasAttachment = true;
  if (q.unread === true) out.unread = true;
  const account = clean(q.accountId);
  const folder = clean(q.folderId);
  if (folder !== undefined && account === undefined) throw new SearchQueryInvalid('folder_without_account');
  if (account !== undefined) out.accountId = account;
  if (folder !== undefined) out.folderId = folder;
  out.limit = Math.min(Math.max(1, Math.floor(q.limit ?? SEARCH_LIMIT)), MAX_SEARCH_LIMIT);
  const narrows = out.text ?? out.from ?? out.to ?? out.subject ?? out.after ?? out.before;
  if (narrows === undefined && !out.hasAttachment && !out.unread) throw new SearchQueryInvalid('empty');
  return out;
}

/** FTS5 columns of `fts_messages` a filter may target (allowlist; `text` targets every column). */
export const FTS_FIELDS = { text: null, from: 'sender', to: 'recipients', subject: 'subject' } as const;

/**
 * FTS5 MATCH from hashed token groups per field: each group a quoted phrase (optionally limited to one column), all
 * ANDed. Hashes are hex, so the only syntax here is ours.
 */
export function fieldMatch(parts: { column: string | null; groups: string[][] }[]): string | null {
  const phrases = parts.flatMap(({ column, groups }) => groups.map((g) => {
    const phrase = `"${g.join(' ').replace(/"/g, '""')}"`;
    return column === null ? phrase : `${column} : ${phrase}`;
  }));
  return phrases.length === 0 ? null : phrases.join(' AND ');
}

/** Metadata filters as SQL over `m` (messages) and `o` (overlay), on the optimistic projection. */
export function searchWhere(q: SearchQuery): { where: string[]; bind: SqlValue[] } {
  const where = ["a.connection_state <> 'disabled'"];
  const bind: SqlValue[] = [];
  if (q.accountId !== undefined) {
    where.push('m.account_id = ?');
    bind.push(q.accountId);
  }
  if (q.folderId !== undefined) {
    where.push(`(CASE WHEN o.has_locations = 1
      THEN EXISTS (SELECT 1 FROM overlay_locations l WHERE l.message = m.id AND l.folder_id = ?)
      ELSE EXISTS (SELECT 1 FROM message_locations l WHERE l.message = m.id AND l.folder_id = ?) END)`);
    bind.push(q.folderId, q.folderId);
  }
  if (q.after !== undefined) {
    where.push('julianday(m.received_at) >= julianday(?)');
    bind.push(q.after);
  }
  if (q.before !== undefined) {
    where.push('julianday(m.received_at) < julianday(?)');
    bind.push(q.before);
  }
  if (q.unread) where.push('coalesce(o.seen, m.seen) = 0');
  if (q.hasAttachment) where.push('m.has_attachments = 1');
  return { where, bind };
}

/** Coverage of the mailboxes a query spans; `complete` when no mailbox is syncing and nothing asked for is missing. */
export function buildCoverage(mailboxes: MailboxCoverage[], q: SearchQuery): SearchCoverage {
  return { mailboxes, needsBodies: q.text !== undefined, complete: mailboxes.every((m) => mailboxComplete(m, q)) };
}

/**
 * A mailbox is fully searched locally when it is live (no snapshot or resync running) and every message carries what
 * the query reads: indexed envelope and participants for text filters, cached body text for free text.
 */
export function mailboxComplete(m: MailboxCoverage, q: SearchQuery): boolean {
  const textual = q.text !== undefined || q.from !== undefined || q.to !== undefined || q.subject !== undefined;
  return m.sync === 'live' && (!textual || m.indexed === m.messages) && (q.text === undefined || m.bodies === m.messages);
}
