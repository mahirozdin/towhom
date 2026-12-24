// SPDX-License-Identifier: AGPL-3.0-only
// P16.22 acceptance (ADR-0028): the production source of message envelopes. The change feed carries no sender,
// subject, snippet or attachment metadata (I-06), so after each sync the client asks the backend
// (POST /v1/accounts/{account}/envelopes, through the generated client only, I-03) for the envelopes of the messages
// it holds without one, newest first, in batches of at most 50, and seals them into the local store. Expected values
// come from ADR-0028 and the contract:
//   * the list then shows the real sender and subject instead of "(unknown sender)" / "(no subject)", search finds
//     subject, sender and snippet words (Turkish casing), and the attachment explorer lists the files;
//   * a header-only envelope (no snippet, attachments not known) leaves the attachment flag unknown;
//   * messages that already have an envelope are never asked for again; an ID the backend lists as missing is not
//     asked for again by the same runtime;
//   * a failing envelope request never fails the sync run, and no run waits for the envelopes (P20.05, ADR-0032).
import { describe, expect, it } from 'vitest';
import type { EnvelopeList, GetMessageEnvelopesOptions, MessageEnvelope as WireEnvelope } from '../src/generated/api';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { LocalProfile } from '../src/store/profile';
import { EnvelopeFiller, envelopeFromWire, formatMailbox } from '../src/sync/envelopes';
import { MailRuntime, type RuntimeStoreCaller } from '../src/sync/runtime';
import { account, folder, memDb, message } from './store-support';
import { FakeBackend, rng } from './sync-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const ACC = 'acc-1';

const wire = (id: string, over: Partial<WireEnvelope> = {}): WireEnvelope => ({
  message_id: id, from: [], sender: [], to: [], cc: [], bcc: [], reply_to: [], ...over,
});

const ayse = (id: string): WireEnvelope => wire(id, {
  subject: 'Yenileme özeti',
  from: [{ name: 'Ayşe Yılmaz', address: 'ayse@ornek.com.tr' }],
  to: [{ name: 'Bora', address: 'bora@ornek.com.tr' }],
  cc: [{ name: '', address: 'cem@ornek.com.tr' }],
  reply_to: [{ name: '', address: 'finans@ornek.com.tr' }],
  snippet: 'Lütfen IŞIK raporunu cuma gününden önce onaylayın.',
  attachments: [
    { part_id: '2', filename: 'Teklif.pdf', content_type: 'application/pdf', size: 52_000, inline: false },
    { part_id: '3', filename: 'logo.png', content_type: 'image/png', size: 900, inline: true },
  ],
});

async function store(n = 3) {
  const s = await LocalStore.open({ db: await memDb(), profile: P, keyStore: new MemoryKeyStore() });
  await s.upsertAccount(account(ACC));
  await s.upsertFolders(ACC, [folder('in', 'Gelen', 'inbox')]);
  await s.upsertMessages(ACC, Array.from({ length: n }, (_, i) =>
    message(`m${String(i).padStart(3, '0')}`, new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(), ['in'])));
  return s;
}

/** A fake backend endpoint: answers from `known`, records every request. */
function backend(known: (id: string) => WireEnvelope | null) {
  const calls: GetMessageEnvelopesOptions[] = [];
  let fail = false;
  return {
    calls,
    failNext() { fail = true; },
    api: {
      getMessageEnvelopes: async (o: GetMessageEnvelopesOptions): Promise<EnvelopeList> => {
        calls.push(o);
        if (fail) { fail = false; throw new TypeError('Failed to fetch'); }
        const envelopes: WireEnvelope[] = [];
        const missing: string[] = [];
        for (const id of o.body.message_ids) {
          const e = known(id);
          if (e) envelopes.push(e); else missing.push(id);
        }
        return { envelopes, missing };
      },
    },
  };
}

describe('envelopeFromWire', () => {
  it('names the sender, keeps every participant role and the attachment metadata', () => {
    const { envelope, participants } = envelopeFromWire(ayse('m1'));
    expect(envelope).toEqual({
      sender: '"Ayşe Yılmaz" <ayse@ornek.com.tr>',
      subject: 'Yenileme özeti',
      snippet: 'Lütfen IŞIK raporunu cuma gününden önce onaylayın.',
      attachments: [
        { partId: '2', filename: 'Teklif.pdf', mimeType: 'application/pdf', size: 52_000 },
        { partId: '3', filename: 'logo.png', mimeType: 'image/png', size: 900, inline: true },
      ],
    });
    expect(participants).toEqual([
      { role: 'from', address: '"Ayşe Yılmaz" <ayse@ornek.com.tr>' },
      { role: 'to', address: '"Bora" <bora@ornek.com.tr>' },
      { role: 'cc', address: 'cem@ornek.com.tr' },
      { role: 'reply_to', address: 'finans@ornek.com.tr' },
    ]);
  });

  it('falls back to Sender, leaves a header-only envelope without attachment knowledge', () => {
    const { envelope } = envelopeFromWire(wire('m1', { sender: [{ name: '', address: 'list@example.org' }] }));
    expect(envelope).toEqual({ sender: 'list@example.org', subject: '', snippet: '' });
    expect('hasAttachments' in envelope).toBe(false);
    expect('attachments' in envelope).toBe(false);
  });

  it('quotes names so a comma, quote or angle bracket cannot change the address', () => {
    expect(formatMailbox({ name: 'Yılmaz, "Ayşe" <x@evil.test>', address: 'ayse@ornek.com.tr' }))
      .toBe('"Yılmaz, \\"Ayşe\\" <x@evil.test>" <ayse@ornek.com.tr>');
    expect(formatMailbox({ name: 'Sadece Ad', address: '' })).toBe('Sadece Ad');
    expect(formatMailbox({ name: '', address: '' })).toBe('');
  });
});

describe('EnvelopeFiller', () => {
  it('fills the envelopes of messages without one, newest first, in batches of at most 50', async () => {
    const s = await store(120);
    const b = backend((id) => ayse(id));
    const filler = new EnvelopeFiller({ api: b.api, store: s, accountId: ACC, organizationId: 'org-1' });
    expect(await filler.fill()).toBe(120);
    expect(b.calls.map((c) => c.body.message_ids.length)).toEqual([50, 50, 20]);
    expect(b.calls[0]?.body.message_ids[0]).toBe('m119');
    expect(b.calls.every((c) => c.accountId === ACC && c.organizationId === 'org-1' && c.idempotencyKey !== '')).toBe(true);

    const m = await s.getMessage('m005');
    expect(m?.envelope?.sender).toBe('"Ayşe Yılmaz" <ayse@ornek.com.tr>');
    expect(m?.envelope?.subject).toBe('Yenileme özeti');
    expect(m?.envelope?.hasAttachments).toBe(true);
    // Search reads the sealed envelope: subject, sender and snippet words, with Turkish casing.
    const hits = await s.searchMail({ text: 'ışık', limit: 500 });
    expect(hits.messages.length).toBe(120);
    expect((await s.searchMail({ subject: 'YENİLEME', limit: 500 })).messages.length).toBe(120);
    // The explorer lists the file, never the inline logo.
    const files = await s.listAttachments({ accountId: ACC, limit: 500 });
    expect(files.items.filter((a) => a.messageId === 'm005').map((a) => a.attachment.filename)).toEqual(['Teklif.pdf']);

    // Nothing is left to ask for.
    expect(await filler.fill()).toBe(0);
    expect(b.calls.length).toBe(3);
  });

  it('does not ask again for missing messages and keeps header-only envelopes as attachment-unknown', async () => {
    const s = await store(3);
    const b = backend((id) => (id === 'm000' ? null : id === 'm001' ? wire(id, { subject: 'Büyük dosya' }) : ayse(id)));
    const filler = new EnvelopeFiller({ api: b.api, store: s, accountId: ACC });
    expect(await filler.fill()).toBe(2);
    expect((await s.getMessage('m001'))?.envelope).toEqual({ sender: '', subject: 'Büyük dosya', snippet: '' });
    expect((await s.getMessage('m000'))?.envelope).toBeNull();
    expect(await filler.fill()).toBe(0);
    expect(b.calls.length).toBe(1);
  });

  it('a failed request fills nothing and the next fill retries', async () => {
    const s = await store(2);
    const b = backend((id) => ayse(id));
    const filler = new EnvelopeFiller({ api: b.api, store: s, accountId: ACC });
    b.failNext();
    await expect(filler.fill()).rejects.toThrow('Failed to fetch');
    expect((await s.getMessage('m000'))?.envelope).toBeNull();
    expect(await filler.fill()).toBe(2);
  });
});

describe('MailRuntime', () => {
  const NEVER = { setInterval: () => 0, clearInterval: () => undefined };
  const caller = (s: LocalStore): RuntimeStoreCaller =>
    ({ call: (method: string, ...args: unknown[]) => (s as unknown as Record<string, (...a: unknown[]) => unknown>)[method]?.(...args) }) as never;

  async function setup() {
    const s = await LocalStore.open({ db: await memDb(), profile: P, keyStore: new MemoryKeyStore() });
    const fake = new FakeBackend(ACC, rng(7));
    await s.upsertAccount(fake.account);
    const inbox = fake.addFolder('Gelen Kutusu', 'inbox');
    const now = Date.now();
    const ms = [0, 1].map((i) => fake.createMessage(now - (i + 1) * 60_000, [inbox.folder_id]));
    const b = backend((id) => ayse(id));
    const api = {
      getAccountSnapshot: fake.getAccountSnapshot.bind(fake), getAccountChanges: fake.getAccountChanges.bind(fake),
      createAction: fake.createAction.bind(fake), getOperation: fake.getOperation.bind(fake),
      createDraft: async () => { throw new Error('unused'); }, getDraft: async () => { throw new Error('unused'); },
      updateDraft: async () => { throw new Error('unused'); }, sendDraft: async () => { throw new Error('unused'); },
      getMessageEnvelopes: b.api.getMessageEnvelopes,
    };
    return { s, b, ms, api };
  }

  it('fills the envelopes of synced messages after the run, without blocking it; a failure never fails the run', async () => {
    const { s, b, ms, api } = await setup();
    const id = ms[0]?.message_id ?? '';
    b.failNext();
    const rt = new MailRuntime({ api: api as never, store: caller(s), accountId: ACC, timers: NEVER });
    expect(await rt.kick()).toMatchObject({ online: true });
    await rt.fillEnded();
    expect(rt.health).toMatchObject({ status: 'online', problem: null });
    expect((await s.getMessage(id))?.envelope).toBeNull();
    expect(await rt.kick()).toMatchObject({ online: true });
    await rt.fillEnded();
    const m = await s.getMessage(id);
    expect(m?.envelope?.subject).toBe('Yenileme özeti');
    expect(m?.envelope?.sender).toBe('"Ayşe Yılmaz" <ayse@ornek.com.tr>');
  });
});
