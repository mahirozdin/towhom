// SPDX-License-Identifier: AGPL-3.0-only
// Query/state layer for the basic mail screen (P6.07). Feature code reads the inbox, message bodies and drafts only
// through this module; every call goes to the store Worker as paged DTOs (StoredMessage, LocalDraft), never SQL.
//   - MessagePager: cursor-paged list (keyset `before` = the last row), de-duplicated by message ID, newest first;
//   - openBody: local cache first; if the body is not cached the UI shows a skeleton while it is fetched through the
//     backend (BodySource), then cached sealed in the local store (plain text for search and offline reading).
//     Opening never waits for a full sync (docs/product/ux.md).
import type { StoreApi, StoreMethod } from './host';
import type { DraftInput, DraftProblem, LocalDraft } from './drafts';
import type { InboxQuery } from './importance';
import type { ListQuery, StoredMessage } from './localStore';
import { simplifyText } from '../reader/policy';

/** What the query layer needs from the store: the Worker client (`LocalStoreClient.call`) or a test double. */
export interface MailStoreCaller {
  call<M extends StoreMethod>(method: M, ...args: Parameters<StoreApi[M]>): Promise<Awaited<ReturnType<StoreApi[M]>>>;
}

export interface MessageBody {
  kind: 'html' | 'text';
  content: string;
  /** Inline parts by Content-ID, as data: URLs. */
  inline?: Readonly<Record<string, string>>;
  /**
   * The message's header fields in order (P11.03 headers view), when the backend stream delivered them. Shown as text
   * only, never cached: the local cache keeps the body text alone.
   */
  headers?: readonly MessageHeader[];
  /** The raw message source (P11.03 source view), when delivered; shown escaped in the sandboxed frame, never cached. */
  source?: string;
}

export interface MessageHeader {
  name: string;
  value: string;
}

/** Fetches one message body through the backend (I-03). Production: `createBodySource` (src/sync/streams.ts, P8.15). */
export type BodySource = (accountId: string, messageId: string, signal?: AbortSignal) => Promise<MessageBody>;

export class BodyUnavailableError extends Error {
  constructor() {
    super('message body: not available from the server');
    this.name = 'BodyUnavailableError';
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

export class MessagePager {
  private state: PagerState = { items: [], hasMore: true, loading: false, error: false };
  private inflight: Promise<PagerState> | null = null;
  private generation = 0;
  private readonly listeners = new Set<() => void>();

  private readonly fetchPage: (before: ListQuery['before'] | undefined, limit: number) => Promise<StoredMessage[]>;

  /** Pages one account/folder (`listMessages`), or an Important/review view across mailboxes (`listInbox`, P11.01). */
  constructor(
    store: MailStoreCaller,
    query: Omit<ListQuery, 'before' | 'limit'> | { inbox: Omit<InboxQuery, 'before' | 'limit'> },
    private readonly pageSize = PAGE_SIZE,
  ) {
    this.fetchPage = 'inbox' in query
      ? (before, limit) => store.call('listInbox', before ? { ...query.inbox, limit, before } : { ...query.inbox, limit })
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
    const last = this.state.items[this.state.items.length - 1];
    const before = last ? { receivedAt: last.receivedAt, messageId: last.messageId } : undefined;
    this.set({ ...this.state, loading: true, error: false });
    const run = this.fetchPage(before, this.pageSize).then(
      (page) => {
        if (gen !== this.generation) return this.state;
        const seen = new Set(this.state.items.map((m) => m.messageId));
        const fresh = page.filter((m) => !seen.has(m.messageId));
        return this.set({ items: [...this.state.items, ...fresh], hasMore: page.length >= this.pageSize, loading: false, error: false });
      },
      () => (gen !== this.generation ? this.state : this.set({ ...this.state, loading: false, error: true })),
    ).finally(() => {
      if (gen === this.generation) this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  /** Starts over from the newest message (after a sync applied a page or an action changed the view). */
  refresh(): Promise<PagerState> {
    this.generation++;
    this.inflight = null;
    this.set({ items: [], hasMore: true, loading: false, error: false });
    return this.loadMore();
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

/** The cached body, or null when the UI must show a skeleton and call `fetchBody`. */
export async function cachedBody(store: MailStoreCaller, messageId: string): Promise<MessageBody | null> {
  const text = await store.call('getBody', messageId);
  return text === null ? null : { kind: 'text', content: text };
}

/** Fetches a body through the backend and caches its text (sealed) for search and offline reading. */
export async function fetchBody(
  store: MailStoreCaller,
  source: BodySource,
  msg: Pick<StoredMessage, 'accountId' | 'messageId'>,
  signal?: AbortSignal,
  now: () => string = () => new Date().toISOString(),
): Promise<MessageBody> {
  const body = await source(msg.accountId, msg.messageId, signal);
  const text = body.kind === 'html' ? simplifyText(body.content) : body.content;
  await store.call('putBody', msg.messageId, text, now());
  return body;
}

/** Cache first, then the backend. */
export async function openBody(store: MailStoreCaller, source: BodySource, msg: Pick<StoredMessage, 'accountId' | 'messageId'>, signal?: AbortSignal): Promise<BodyOpen> {
  const cached = await cachedBody(store, msg.messageId);
  if (cached) return { source: 'cache', body: cached };
  return { source: 'fetched', body: await fetchBody(store, source, msg, signal) };
}

// ── Drafts (plain compose, offline pending send) ─────────────────────────────────────────────────────────────

export const saveDraft = (store: MailStoreCaller, d: DraftInput) => store.call('saveDraft', d);
export const moveDraft = (store: MailStoreCaller, from: readonly string[], d: DraftInput) => store.call('moveDraft', from, d);
/**
 * Queues a draft for sending; `holdMs` is the Undo Send window (P12.02), during which a cancel takes it back.
 * `sendAt` (P12.10) schedules it instead: the backend holds the send until that time (no Undo Send hold).
 */
export const queueSend = (store: MailStoreCaller, draftId: string, holdMs = 0, sendAt?: Date) => {
  if (sendAt) return store.call('queueSend', draftId, new Date().toISOString(), 0, sendAt.toISOString());
  return holdMs > 0 ? store.call('queueSend', draftId, new Date().toISOString(), holdMs) : store.call('queueSend', draftId);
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
