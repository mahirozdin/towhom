// SPDX-License-Identifier: AGPL-3.0-only
// Envelope filler (P16.22, ADR-0028): the production source of the message list's sender, subject, snippet and
// attachment metadata. The change feed is metadata only (I-06), so after each sync the runtime asks the backend
// (POST /v1/accounts/{account}/envelopes, through the generated client, I-03) for the envelopes of the messages the
// local store holds without one, newest first, at most 50 per request, and seals each into the store (putEnvelope:
// search index, attachment explorer, correspondents). The backend reads the provider transiently and keeps nothing.
// An ID the backend lists as missing (unknown, deleted, gone at the provider, unparseable) is not asked for again by
// this filler; a failed request rejects and changes nothing, so the next run asks again.
import type { ApiClient, ContextParticipant, MessageEnvelope as WireEnvelope } from '../generated/api';
import { MAX_ATTACHMENTS, type AttachmentMeta } from '../store/attachments';
import type { MessageEnvelope, Participant } from '../store/localStore';

export type EnvelopeApi = Pick<ApiClient, 'getMessageEnvelopes'>;

/** The store side: the LocalStore itself, or the Worker client (storeClientEnvelopeStore). */
export interface EnvelopeStore {
  listMissingEnvelopes(accountId: string, limit: number, exclude: readonly string[]): Promise<string[]>;
  putEnvelope(messageId: string, envelope: MessageEnvelope, participants: Participant[]): Promise<void>;
}

/** Minimal shape of the Worker client (store/client.ts LocalStoreClient.call). */
export interface EnvelopeStoreCaller {
  call(method: 'listMissingEnvelopes', accountId: string, limit: number, exclude: readonly string[]): Promise<string[]>;
  call(method: 'putEnvelope', messageId: string, envelope: MessageEnvelope, participants: Participant[]): Promise<void>;
}

export function storeClientEnvelopeStore(client: EnvelopeStoreCaller): EnvelopeStore {
  return {
    listMissingEnvelopes: (a, l, x) => client.call('listMissingEnvelopes', a, l, x),
    putEnvelope: (m, e, p) => client.call('putEnvelope', m, e, p),
  };
}

/** Most message IDs one request names (the contract's bound). */
export const ENVELOPE_BATCH = 50;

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

/** The store's envelope and participants of one wire envelope. */
export function envelopeFromWire(w: WireEnvelope): { envelope: MessageEnvelope; participants: Participant[] } {
  const first = w.from[0] ?? w.sender[0];
  const envelope: MessageEnvelope = {
    sender: first ? formatMailbox(first) : '',
    subject: w.subject ?? '',
    snippet: w.snippet ?? '',
  };
  if (w.attachments !== undefined) {
    envelope.attachments = w.attachments.slice(0, MAX_ATTACHMENTS).map((a) => {
      const meta: AttachmentMeta = { partId: a.part_id, filename: a.filename ?? '', mimeType: a.content_type, size: a.size };
      if (a.inline) meta.inline = true;
      return meta;
    });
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

export interface EnvelopeFillerOptions {
  api: EnvelopeApi;
  store: EnvelopeStore;
  accountId: string;
  organizationId?: string;
  /** Most requests of one fill (default 4, i.e. 200 messages); the next run continues. */
  maxRequests?: number;
  newKey?: () => string;
}

export class EnvelopeFiller {
  /** IDs the backend has no envelope for: never asked again by this filler. */
  private readonly missing = new Set<string>();

  constructor(private readonly opts: EnvelopeFillerOptions) {}

  /** Fills the envelopes still missing (newest first); resolves to how many were stored. */
  async fill(): Promise<number> {
    const { api, store, accountId } = this.opts;
    const org = this.opts.organizationId === undefined ? {} : { organizationId: this.opts.organizationId };
    const newKey = this.opts.newKey ?? (() => crypto.randomUUID());
    let stored = 0;
    for (let i = 0; i < (this.opts.maxRequests ?? 4); i++) {
      const ids = await store.listMissingEnvelopes(accountId, ENVELOPE_BATCH, [...this.missing]);
      if (ids.length === 0) break;
      const res = await api.getMessageEnvelopes({ ...org, accountId, idempotencyKey: newKey(), body: { message_ids: ids } });
      const asked = new Set(ids);
      const answered = new Set<string>();
      for (const w of res.envelopes) {
        if (!asked.has(w.message_id) || answered.has(w.message_id)) continue;
        answered.add(w.message_id);
        const { envelope, participants } = envelopeFromWire(w);
        try {
          await store.putEnvelope(w.message_id, envelope, participants);
          stored++;
        } catch {
          // A message removed meanwhile, or metadata the store refuses: skip it, never fail the others.
          this.missing.add(w.message_id);
        }
      }
      // Everything asked and not answered (listed missing, or left out) is not asked again.
      for (const id of ids) if (!answered.has(id)) this.missing.add(id);
      if (ids.length < ENVELOPE_BATCH) break;
    }
    return stored;
  }
}
