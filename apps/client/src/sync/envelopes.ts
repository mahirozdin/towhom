// SPDX-License-Identifier: AGPL-3.0-only
// Envelope filler (P16.22, ADR-0028): the production source of the message list's sender, subject, snippet and
// attachment metadata. The change feed is metadata only (I-06), so after each sync the runtime asks the backend
// (POST /v1/accounts/{account}/envelopes, through the generated client, I-03) for the envelopes of the messages the
// local store holds without one and seals each into the store (putEnvelope: search index, attachment explorer,
// correspondents). The backend reads the provider transiently and keeps nothing.
// Two steps (P20.08, ADR-0032), one request at a time:
//   1. `headers`: addresses, subject and date of up to 50 messages, the rows on screen first (P22.32), then newest first; the list shows them at once. The store
//      keeps "headers only": snippet and attachments are unknown, not absent.
//   2. `preview`: the full envelope, in small requests so new mail never waits long for its headers: the rows on screen
//      (`visible`) first and alone, then newest first. While a long mailbox still misses headers, only rows on screen get
//      one, after every HEADERS_PER_PREVIEW header requests; the others wait for the last header (P21.18). An answer without attachment metadata is final (over the
//      backend's size bound): kept as header-only, not asked again. A backend from before the steps answers step 1 with
//      the full envelope, which is stored as complete.
// An ID the backend lists as missing (unknown, deleted, gone at the provider, unparseable) is not asked for again by
// this filler, and the store is told, so that no row waits for it (P22.32); a failed request rejects and changes nothing, so a later fill asks again. The mail runtime runs the fill
// in its own lane (P20.05, ADR-0032): `onStored` reports every stored answer, `signal` ends the fill at once.
import type { ApiClient, AttachmentPart, ContextParticipant, MessageEnvelope as WireEnvelope } from '../generated/api';
import { MAX_ATTACHMENTS, type AttachmentMeta } from '../store/attachments';
import type { RemoteEnvelopeReader } from '../features/mail/mailSearch';
import type { EnvelopeState, EnvelopeStep, MessageEnvelope, Participant } from '../store/localStore';

export type EnvelopeApi = Pick<ApiClient, 'getMessageEnvelopes'>;

/** The store side: the LocalStore itself, or the Worker client (storeClientEnvelopeStore). */
export interface EnvelopeStore {
  listMissingEnvelopes(accountId: string, limit: number, exclude: readonly string[], step: EnvelopeStep, first?: readonly string[]): Promise<string[]>;
  putEnvelope(messageId: string, envelope: MessageEnvelope, participants: Participant[], state: EnvelopeState): Promise<void>;
  markEnvelopesMissing(accountId: string, messageIds: readonly string[]): Promise<number>;
}

/** Minimal shape of the Worker client (store/client.ts LocalStoreClient.call). */
export interface EnvelopeStoreCaller {
  call(method: 'listMissingEnvelopes', accountId: string, limit: number, exclude: readonly string[], step: EnvelopeStep, first?: readonly string[]): Promise<string[]>;
  call(method: 'putEnvelope', messageId: string, envelope: MessageEnvelope, participants: Participant[], state: EnvelopeState): Promise<void>;
  call(method: 'markEnvelopesMissing', accountId: string, messageIds: readonly string[]): Promise<number>;
}

export function storeClientEnvelopeStore(client: EnvelopeStoreCaller): EnvelopeStore {
  return {
    listMissingEnvelopes: (a, l, x, s, f) => client.call('listMissingEnvelopes', a, l, x, s, f),
    putEnvelope: (m, e, p, s) => client.call('putEnvelope', m, e, p, s),
    markEnvelopesMissing: (a, m) => client.call('markEnvelopesMissing', a, m),
  };
}

/** Most message IDs one request names (the contract's bound). */
export const ENVELOPE_BATCH = 50;
/** Message IDs of one preview request: each costs the backend a whole-message read, and new mail waits for the answer. */
export const PREVIEW_BATCH = 10;
/** Header requests between two preview requests while headers are still missing. */
const HEADERS_PER_PREVIEW = 4;

/**
 * One mailbox as the store keeps it: `"Name" <address>` (the name quoted, so a comma, quote or angle bracket in it
 * cannot change the address), the bare address, or the name alone when there is no address.
 */
export function formatMailbox(p: ContextParticipant): string {
  const name = p.name.replace(/[\r\n\t]+/g, ' ').trim();
  const address = p.address.trim();
  if (address === '') return name;
  if (name === '') return address;
  return `"${name.replace(/(["\\])/g, '\\$1')}" <${address}>`;
}

/** Attachment descriptors as the store keeps them. */
export function attachmentsFromWire(parts: readonly AttachmentPart[]): AttachmentMeta[] {
  return parts.slice(0, MAX_ATTACHMENTS).map((a) => {
    const meta: AttachmentMeta = { partId: a.part_id, filename: a.filename ?? '', mimeType: a.content_type, size: a.size };
    if (a.inline) meta.inline = true;
    return meta;
  });
}

/** The store's envelope and participants of one wire envelope. */
export function envelopeFromWire(w: WireEnvelope): { envelope: MessageEnvelope; participants: Participant[] } {
  const first = w.from[0] ?? w.sender[0];
  const envelope: MessageEnvelope = {
    sender: first ? formatMailbox(first) : '',
    subject: w.subject ?? '',
    snippet: w.snippet ?? '',
  };
  if (w.attachments !== undefined) {
    envelope.attachments = attachmentsFromWire(w.attachments);
  }
  const participants: Participant[] = [];
  const roles: [Participant['role'], ContextParticipant[]][] = [
    ['from', w.from], ['to', w.to], ['cc', w.cc], ['bcc', w.bcc], ['reply_to', w.reply_to],
  ];
  for (const [role, list] of roles) {
    for (const p of list) {
      const address = formatMailbox(p);
      if (address !== '') participants.push({ role, address });
    }
  }
  return { envelope, participants };
}

/** The production RemoteEnvelopeReader (P21.03): one message the local store does not hold; nothing is stored. */
export function createEnvelopeReader(api: EnvelopeApi, o: { organizationId?: string; newKey?: () => string } = {}): RemoteEnvelopeReader {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  return async (accountId, messageId) => {
    const res = await api.getMessageEnvelopes({
      ...(o.organizationId === undefined ? {} : { organizationId: o.organizationId }),
      accountId, idempotencyKey: newKey(), body: { message_ids: [messageId], parts: 'preview' },
    });
    const wire = res.envelopes.find((e) => e.message_id === messageId);
    return wire ? envelopeFromWire(wire) : null;
  };
}

export interface EnvelopeFillerOptions {
  api: EnvelopeApi;
  store: EnvelopeStore;
  accountId: string;
  organizationId?: string;
  /** Most requests of one fill (default 60); the next run continues. */
  maxRequests?: number;
  newKey?: () => string;
}

export interface FillOptions {
  /** Ends the fill: the request is aborted, `fill` rejects at once and nothing more is written, whatever still answers. */
  signal?: AbortSignal;
  /** Called after each answer that changed the store, with how many envelopes it stored. */
  onStored?(count: number): void;
  /** The message IDs on screen now, asked before every request (IDs of other accounts are ignored). */
  visible?(): readonly string[];
}

/** `p`, or a rejection as soon as `signal` aborts: a transport may ignore the signal or answer late. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export class EnvelopeFiller {
  /** IDs the backend has no envelope for: never asked again by this filler. */
  private readonly missing = new Set<string>();

  constructor(private readonly opts: EnvelopeFillerOptions) {}

  /** The next request: headers first, a preview in between (file header); null when nothing is missing. */
  private async next(headersInARow: number, visible: readonly string[]): Promise<{ step: EnvelopeStep; ids: string[] } | null> {
    const { store, accountId } = this.opts;
    const missing = [...this.missing];
    const headers = () => store.listMissingEnvelopes(accountId, ENVELOPE_BATCH, missing, 'headers', visible);
    const previews = () => store.listMissingEnvelopes(accountId, PREVIEW_BATCH, missing, 'preview', visible);
    if (headersInARow >= HEADERS_PER_PREVIEW && visible.length > 0) {
      const ids = await previews();
      if (ids.some((id) => visible.includes(id))) return { step: 'preview', ids };
    }
    const first = await headers();
    if (first.length > 0) return { step: 'headers', ids: first };
    const ids = await previews();
    return ids.length > 0 ? { step: 'preview', ids } : null;
  }

  /** Fills what is still missing, step by step; resolves to how many answers were stored. */
  async fill({ signal, onStored, visible }: FillOptions = {}): Promise<number> {
    const { api, store, accountId } = this.opts;
    const org = this.opts.organizationId === undefined ? {} : { organizationId: this.opts.organizationId };
    const newKey = this.opts.newKey ?? (() => crypto.randomUUID());
    let stored = 0;
    let headersInARow = 0;
    for (let i = 0; i < (this.opts.maxRequests ?? 60); i++) {
      const next = await this.next(headersInARow, visible?.() ?? []);
      signal?.throwIfAborted();
      if (next === null) break;
      const { step, ids } = next;
      headersInARow = step === 'headers' ? headersInARow + 1 : 0;
      const res = await untilAborted(api.getMessageEnvelopes({
        ...org, accountId, idempotencyKey: newKey(), body: { message_ids: ids, parts: step }, ...(signal ? { signal } : {}),
      }), signal);
      const before = stored;
      const asked = new Set(ids);
      const answered = new Set<string>();
      for (const w of res.envelopes) {
        if (!asked.has(w.message_id) || answered.has(w.message_id)) continue;
        answered.add(w.message_id);
        const { envelope, participants } = envelopeFromWire(w);
        const state = w.attachments !== undefined ? 'complete' : step === 'headers' ? 'headers' : 'preview_unavailable';
        try {
          await store.putEnvelope(w.message_id, envelope, participants, state);
          stored++;
        } catch {
          signal?.throwIfAborted(); // the store is closing: that says nothing about the message
          // A message removed meanwhile, or metadata the store refuses: skip it, never fail the others.
          this.missing.add(w.message_id);
        }
        signal?.throwIfAborted();
      }
      // Everything asked and not answered (listed missing, or left out) is not asked again.
      for (const id of ids) if (!answered.has(id)) this.missing.add(id);
      const gone = ids.filter((id) => this.missing.has(id));
      const marked = gone.length === 0 ? 0 : await store.markEnvelopesMissing(accountId, gone);
      signal?.throwIfAborted();
      if (stored > before || marked > 0) onStored?.(stored - before);
    }
    return stored;
  }
}
