// SPDX-License-Identifier: AGPL-3.0-only
// Query/state layer for the basic mail screen (P6.07). Feature code reads the inbox, message bodies and drafts only
// through this module; every call goes to the store Worker as paged DTOs (StoredMessage, LocalDraft), never SQL.
//   - MessagePager: cursor-paged list (keyset `before` = the last row), de-duplicated by message ID, newest first; a
//     refresh keeps the rows until it can replace them in one step (P21.08);
//   - openBody: local cache first; if the body is not cached the UI shows a skeleton while it is fetched through the
//     backend (BodySource), then cached sealed in the local store: its text for search and quoting, and the backend's
//     HTML as it came (ADR-0034), never images.
//     Opening never waits for a full sync (docs/product/ux.md).
import type { StoreApi, StoreMethod } from './host';
import type { InlinePart, MessageHeader } from './bodyCache';
import type { DraftInput, DraftProblem, LocalDraft } from './drafts';
import type { UserFolderQuery } from './folderMembers';
import type { InboxQuery } from './importance';
import type { GroupListQuery, ListQuery, StoredMessage } from './localStore';
import { simplifyText } from '../reader/policy';

/** What the query layer needs from the store: the Worker client (`LocalStoreClient.call`) or a test double. */
export interface MailStoreCaller {
  call<M extends StoreMethod>(method: M, ...args: Parameters<StoreApi[M]>): Promise<Awaited<ReturnType<StoreApi[M]>>>;
}

export interface MessageBody {
  kind: 'html' | 'text';
  content: string;
  /** Inline parts by Content-ID, as data: URLs. Never cached. */
  inline?: Readonly<Record<string, string>>;
  /** The inline parts the HTML may show; cached without their bytes. */
  parts?: readonly InlinePart[];
  /** The message's header fields in order, bounded (P21.12), when the server sent them; shown as text only. */
  headers?: readonly MessageHeader[];
  /** Header fields were left out or cut. */
  headersCut?: boolean;
  /**
   * The authentication result written by a server the backend trusts; '' = none (P21.14). Never taken from `headers`: the
   * sender can write those. Absent with `headers` = a copy from before, not asked yet.
   */
  checks?: string;
  /** The raw message source, when it is known already; shown escaped in the sandboxed frame, never cached. */
  source?: string;
}

/** The message source as text (P21.12), never cached. */
export interface MessageSource {
  text: string;
  /** Only its beginning is here. */
  cut: boolean;
}

/** Fetches one message body through the backend (I-03). Production: `createBodySource` (src/sync/streams.ts, P8.15). */
export interface BodySource {
  (accountId: string, messageId: string, signal?: AbortSignal): Promise<MessageBody>;
  /** The `cid:` images of a body that came from the cache, by Content-ID; what cannot be fetched is left out. */
  inline?(accountId: string, messageId: string, parts: readonly InlinePart[], signal?: AbortSignal): Promise<Readonly<Record<string, string>>>;
  /** The message source, asked for only when the user wants it (P21.12). */
  source?(accountId: string, messageId: string, signal?: AbortSignal): Promise<MessageSource>;
}

export class BodyUnavailableError extends Error {
  constructor() {
    super('message body: not available from the server');
    this.name = 'BodyUnavailableError';
  }
}

/** No server answered: the body is not on this device and needs a connection (P21.03). */
export class BodyOfflineError extends Error {
  constructor() {
    super('message body: no connection');
    this.name = 'BodyOfflineError';
  }
}

/** Nothing answered what the user asked for: there is no connection. */
export class UnansweredError extends Error {
  constructor() {
    super('no answer: a connection is needed');
    this.name = 'UnansweredError';
  }
}

/** Body source without a backend session: every uncached open reports unavailable. */
export const unavailableBodySource: BodySource = () => Promise.reject(new BodyUnavailableError());

export interface PagerState {
  readonly items: readonly StoredMessage[];
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly error: boolean;
}

export const PAGE_SIZE = 50;
/** The most rows the store answers at once (LocalStore MAX_PAGE). */
const MAX_READ = 500;

const cursor = (last: StoredMessage | undefined): ListQuery['before'] | undefined => (last ? { receivedAt: last.receivedAt, messageId: last.messageId } : undefined);
/** `a` stands at or below `b` in a newest-first list. */
const atOrBelow = (a: StoredMessage, b: StoredMessage) => a.receivedAt < b.receivedAt || (a.receivedAt === b.receivedAt && a.messageId <= b.messageId);

export class MessagePager {
  private state: PagerState = { items: [], hasMore: true, loading: false, error: false };
  private inflight: Promise<PagerState> | null = null;
  private generation = 0;
  private readonly listeners = new Set<() => void>();

  private readonly fetchPage: (before: ListQuery['before'] | undefined, limit: number) => Promise<StoredMessage[]>;

  /**
   * Pages one account/folder or folders of several accounts (`listMessages`, P24.03), an Important/review view across mailboxes
   * (`listInbox`, P11.01), or one of the user's own folders (`listUserFolder`, P25.06).
   */
  constructor(
    store: MailStoreCaller,
    query: Omit<ListQuery, 'before' | 'limit'> | Omit<GroupListQuery, 'before' | 'limit'> | { inbox: Omit<InboxQuery, 'before' | 'limit'> }
      | { userFolder: Omit<UserFolderQuery, 'before' | 'limit'> },
    private readonly pageSize = PAGE_SIZE,
  ) {
    this.fetchPage = 'inbox' in query
      ? (before, limit) => store.call('listInbox', before ? { ...query.inbox, limit, before } : { ...query.inbox, limit })
      : 'userFolder' in query
      ? (before, limit) => store.call('listUserFolder', before ? { ...query.userFolder, limit, before } : { ...query.userFolder, limit })
      : (before, limit) => store.call('listMessages', before ? { ...query, limit, before } : { ...query, limit });
  }

  get current(): PagerState {
    return this.state;
  }

  /** Change subscription (bound, so it can be handed to useSyncExternalStore). */
  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  readonly snapshot = (): PagerState => this.state;

  /** Loads the next page after the last row (single-flight; a no-op at the end of the list). */
  loadMore(): Promise<PagerState> {
    if (this.inflight) return this.inflight;
    if (!this.state.hasMore) return Promise.resolve(this.state);
    const gen = this.generation;
    const before = cursor(this.state.items.at(-1));
    this.set({ ...this.state, loading: true, error: false });
    const run = this.fetchPage(before, this.pageSize).then(
      (page) => {
        if (gen !== this.generation) return this.latest();
        const seen = new Set(this.state.items.map((m) => m.messageId));
        const fresh = page.filter((m) => !seen.has(m.messageId));
        return this.end({ items: [...this.state.items, ...fresh], hasMore: page.length >= this.pageSize, loading: false, error: false });
      },
      () => (gen !== this.generation ? this.latest() : this.end({ ...this.state, loading: false, error: true })),
    );
    this.inflight = run;
    return run;
  }

  /**
   * Reads the list again from the newest message (after a sync applied a page or an action changed the view). The rows
   * stay until as many (and at least down to the last one, so that new mail pushes none out) can replace them in one
   * step; after an error they stay. A refresh a newer one overtook answers when that one does.
   */
  refresh(): Promise<PagerState> {
    const gen = ++this.generation;
    this.inflight = null;
    const held = this.state.items;
    if (held.length === 0) {
      this.set({ items: [], hasMore: true, loading: false, error: false });
      return this.loadMore();
    }
    this.set({ ...this.state, loading: true, error: false });
    const run = this.reread(held, gen).then(
      (read) => (gen !== this.generation ? this.latest() : this.end({ ...read, loading: false, error: false })),
      () => (gen !== this.generation ? this.latest() : this.end({ ...this.state, loading: false, error: true })),
    );
    this.inflight = run;
    return run;
  }

  /** What the newest read brings. */
  private latest(): Promise<PagerState> | PagerState {
    return this.inflight ?? this.state;
  }

  private async reread(held: readonly StoredMessage[], gen: number): Promise<Pick<PagerState, 'items' | 'hasMore'>> {
    const want = Math.max(held.length, this.pageSize);
    const oldest = held.at(-1);
    const rows = new Map<string, StoredMessage>();
    let last: StoredMessage | undefined;
    let hasMore = true;
    while (hasMore && gen === this.generation) {
      const missing = want - rows.size;
      // at most MAX_READ rows more than before: a large import above the list does not read the whole mailbox
      if (missing <= 0 && (!last || !oldest || atOrBelow(last, oldest) || -missing >= MAX_READ)) break;
      const limit = missing > 0 ? Math.min(missing, MAX_READ) : this.pageSize;
      const page = await this.fetchPage(cursor(last), limit);
      for (const m of page) if (!rows.has(m.messageId)) rows.set(m.messageId, m);
      last = page.at(-1) ?? last;
      hasMore = page.length >= limit;
    }
    return { items: [...rows.values()], hasMore };
  }

  /** The newest read is over. It is so before anyone hears of it: a list at its end asks for the next page right then. */
  private end(s: PagerState): PagerState {
    this.inflight = null;
    return this.set(s);
  }

  private set(s: PagerState): PagerState {
    this.state = s;
    for (const fn of this.listeners) fn();
    return s;
  }
}

export type BodyOpen =
  | { readonly source: 'cache'; readonly body: MessageBody }
  | { readonly source: 'fetched'; readonly body: MessageBody };

export interface CachedOpen {
  readonly body: MessageBody;
  /**
   * The cache holds only the text and the message is to be fetched again: `unknown` = stored before the kind was kept,
   * `simplified` = an HTML message over the size limit of the cache. Null = the whole body.
   */
  readonly textOnly: 'unknown' | 'simplified' | null;
}

/** The cached body, or null when the UI must show a skeleton and call `fetchBody`. */
export async function cachedBody(store: MailStoreCaller, messageId: string): Promise<CachedOpen | null> {
  const row = await store.call('getBody', messageId);
  if (row === null) return null;
  const headers = row.headers ? { headers: row.headers.fields, ...(row.headers.cut ? { headersCut: true } : {}), ...(row.headers.checks === undefined ? {} : { checks: row.headers.checks }) } : {};
  if (row.html !== undefined) {
    return { body: { kind: 'html', content: row.html, ...(row.parts ? { parts: row.parts } : {}), ...headers }, textOnly: null };
  }
  return { body: { kind: 'text', content: row.text, ...headers }, textOnly: row.kind === 'text' ? null : row.kind === 'html' ? 'simplified' : 'unknown' };
}

/** Fetches a body through the backend and caches it sealed: its text, and the HTML as the backend returned it. */
export async function fetchBody(
  store: MailStoreCaller,
  source: BodySource,
  msg: Pick<StoredMessage, 'accountId' | 'messageId'>,
  signal?: AbortSignal,
  now: () => string = () => new Date().toISOString(),
): Promise<MessageBody> {
  const body = await source(msg.accountId, msg.messageId, signal);
  const headers = body.headers ? { headers: { fields: body.headers, cut: body.headersCut === true, ...(body.checks === undefined ? {} : { checks: body.checks }) } } : {};
  await store.call('putBody', msg.messageId, body.kind === 'html'
    ? { kind: 'html', text: bodyText(body), html: body.content, ...(body.parts ? { parts: body.parts } : {}), ...headers }
    : { kind: 'text', text: body.content, ...headers }, now());
  return body;
}

/** The text of a body, for search and quoting. */
export const bodyText = (body: MessageBody): string => (body.kind === 'html' ? simplifyText(body.content) : body.content);

/** Cache first, then the backend. */
export async function openBody(store: MailStoreCaller, source: BodySource, msg: Pick<StoredMessage, 'accountId' | 'messageId'>, signal?: AbortSignal): Promise<BodyOpen> {
  const cached = await cachedBody(store, msg.messageId);
  if (cached) return { source: 'cache', body: cached.body };
  return { source: 'fetched', body: await fetchBody(store, source, msg, signal) };
}

// ── Drafts (plain compose, offline pending send) ─────────────────────────────────────────────────────────────

export const saveDraft = (store: MailStoreCaller, d: DraftInput) => store.call('saveDraft', d);
export const moveDraft = (store: MailStoreCaller, from: readonly string[], d: DraftInput) => store.call('moveDraft', from, d);
/**
 * Queues a draft for sending; `holdMs` is the Undo Send window (P12.02), during which a cancel takes it back.
 * `sendAt` (P12.10) schedules it instead: the backend holds the send until that time (no Undo Send hold).
 * The store reads the clock itself: the window starts when the message is stored (P22.16).
 */
export const queueSend = (store: MailStoreCaller, draftId: string, holdMs = 0, sendAt?: Date) => {
  if (sendAt) return store.call('queueSend', draftId, undefined, 0, sendAt.toISOString());
  return holdMs > 0 ? store.call('queueSend', draftId, undefined, holdMs) : store.call('queueSend', draftId);
};
export const cancelSend = (store: MailStoreCaller, draftId: string) => store.call('cancelSend', draftId);
export const listPendingSends = async (store: MailStoreCaller, accountId: string): Promise<LocalDraft[]> =>
  (await store.call('listDrafts', accountId)).filter((d) => d.status === 'pending_send');

const PROBLEMS: readonly DraftProblem[] = ['no_recipient', 'bad_address', 'too_many_recipients', 'too_large', 'not_editable', 'unknown_draft', 'bad_send_time', 'bad_attachment'];

/** The draft problem behind an error from the store (also across the Worker boundary), or null. */
export function draftProblem(e: unknown): DraftProblem | null {
  if (!(e instanceof Error) || e.name !== 'DraftError') return null;
  const p = e.message.replace(/^draft: /, '');
  return PROBLEMS.find((x) => x === p) ?? null;
}
