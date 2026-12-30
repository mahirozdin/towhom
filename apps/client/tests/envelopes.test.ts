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
//   * P20.08 (ADR-0032): two steps. `headers` for up to 50 messages at once, shown at once: the attachment flag stays
//     unknown and nothing says "no attachments". Then `preview`, one request at a time, the rows on screen first, then
//     newest first: snippet, attachments, search. The step a message has survives a reload; an older backend that
//     ignores `parts` still fills both at once; 429 and 503 pause the lane;
//   * P21.18: while headers are missing only rows on screen get a preview, and batches in quick succession refresh the
//     list once;
//   * a failing envelope request never fails the sync run, and no run waits for the envelopes (P20.05, ADR-0032).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type EnvelopeList, type GetMessageEnvelopesOptions, type MessageEnvelope as WireEnvelope } from '../src/generated/api';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { LocalProfile } from '../src/store/profile';
import { EnvelopeFiller, envelopeFromWire, formatMailbox } from '../src/sync/envelopes';
import { MailRuntime, type RuntimeStoreCaller } from '../src/sync/runtime';
import { account, folder, type MemDb, memDb, message, wrapDb } from './store-support';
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

/** What the header step answers for `e`: no snippet, no attachments. */
function headersOf(e: WireEnvelope): WireEnvelope {
  const h = { ...e };
  delete h.snippet;
  delete h.attachments;
  return h;
}

/** The requests as `step:count`. */
const steps = (calls: GetMessageEnvelopesOptions[]) => calls.map((c) => `${c.body.parts ?? 'full'}:${c.body.message_ids.length}`);

async function store(n = 3, on: { db: MemDb; keyStore: MemoryKeyStore } | null = null) {
  const s = await LocalStore.open({ ...(on ?? { db: await memDb(), keyStore: new MemoryKeyStore() }), profile: P });
  await s.upsertAccount(account(ACC));
  await s.upsertFolders(ACC, [folder('in', 'Gelen', 'inbox')]);
  await s.upsertMessages(ACC, Array.from({ length: n }, (_, i) =>
    message(`m${String(i).padStart(3, '0')}`, new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(), ['in'])));
  return s;
}

/**
 * A fake backend endpoint: answers from `known`, records every request. `old`: a backend from before `parts`, which
 * ignores the field and always answers the full envelope.
 */
function backend(known: (id: string) => WireEnvelope | null, old = false) {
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
          if (!e) missing.push(id);
          else if (o.body.parts === 'headers' && !old) envelopes.push(headersOf(e));
          else envelopes.push(e);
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
    expect(await filler.fill()).toBe(240); // 120 messages, two steps each
    expect(steps(b.calls).slice(0, 3)).toEqual(['headers:50', 'headers:50', 'headers:20']);
    expect(steps(b.calls).slice(3)).toEqual(Array(12).fill('preview:10'));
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
    expect(b.calls.length).toBe(15);
  }, 20_000); // 240 sealed writes: over the default 5 s on a loaded machine

  it('shows the headers at once with unknown attachments, then snippet, attachments and search (P20.08)', async () => {
    const s = await store(1);
    const b = backend((id) => ayse(id));
    const seen: unknown[] = [];
    const filler = new EnvelopeFiller({
      store: s, accountId: ACC,
      api: { getMessageEnvelopes: async (o) => {
        if (o.body.parts === 'preview') {
          // Between the steps: what the list, the filter and the search say about a pending preview.
          const m = await s.getMessage('m000');
          const by = await s.searchMail({ hasAttachment: true });
          seen.push(m?.envelope, by.messages.length, by.coverage.mailboxes[0]?.attachmentsKnown,
            (await s.searchMail({ text: 'ışık' })).messages.length, (await s.searchMail({ subject: 'yenileme' })).messages.length);
        }
        return b.api.getMessageEnvelopes(o);
      } },
    });
    await filler.fill();
    expect(steps(b.calls)).toEqual(['headers:1', 'preview:1']);
    expect(seen).toEqual([{ sender: '"Ayşe Yılmaz" <ayse@ornek.com.tr>', subject: 'Yenileme özeti', snippet: '' }, 0, 0, 0, 1]);
    const m = await s.getMessage('m000');
    expect(m?.envelope).toMatchObject({ snippet: 'Lütfen IŞIK raporunu cuma gününden önce onaylayın.', hasAttachments: true });
    expect((await s.searchMail({ text: 'ışık' })).messages).toHaveLength(1);
    expect((await s.searchMail({ hasAttachment: true })).messages).toHaveLength(1);
    expect((await s.listAttachments({ accountId: ACC })).items.map((a) => a.attachment.filename)).toEqual(['Teklif.pdf']);
  });

  it('asks for the previews of the rows on screen before newer hidden ones', async () => {
    const s = await store(30);
    const b = backend((id) => ayse(id));
    const filler = new EnvelopeFiller({ api: b.api, store: s, accountId: ACC });
    await filler.fill({ visible: () => ['m003', 'other-account', 'm002'] });
    const previews = b.calls.filter((c) => c.body.parts === 'preview').map((c) => c.body.message_ids);
    expect(previews[0]).toEqual(['m003', 'm002']); // alone: nothing else delays them
    expect(previews[1]?.[0]).toBe('m029');
    expect(previews.flat()).toHaveLength(30);
  });

  it('asks for the headers of the rows on screen before those of newer messages (P22.32)', async () => {
    const s = await store(120);
    const b = backend((id) => ayse(id));
    await new EnvelopeFiller({ api: b.api, store: s, accountId: ACC, maxRequests: 2 }).fill({ visible: () => ['m003', 'other-account', 'm003', 'm002'] });
    const [first, second] = b.calls.map((c) => c.body.message_ids);
    expect(first).toHaveLength(50);
    expect(new Set(first).size).toBe(50);
    expect(first?.slice(0, 3)).toEqual(['m003', 'm002', 'm119']);
    expect(second?.[0]).toBe('m071');
  });

  it('a long mailbox: rows on screen get a preview before every header is there', async () => {
    const s = await store(260);
    const b = backend((id) => ayse(id));
    // Only the requests this test is about: filling all 260 previews took longer than the test's time limit under load.
    await new EnvelopeFiller({ api: b.api, store: s, accountId: ACC, maxRequests: 7 }).fill({ visible: () => ['m259'] });
    expect(steps(b.calls)).toEqual(['headers:50', 'headers:50', 'headers:50', 'headers:50', 'preview:1', 'headers:50', 'headers:10']);
  });

  it('rows far from the screen get no preview while headers are missing (P21.18)', async () => {
    const s = await store(260);
    const b = backend((id) => ayse(id));
    await new EnvelopeFiller({ api: b.api, store: s, accountId: ACC, maxRequests: 7 }).fill();
    expect(steps(b.calls)).toEqual(['headers:50', 'headers:50', 'headers:50', 'headers:50', 'headers:50', 'headers:10', 'preview:10']);
  });

  it('new mail gets its headers before the next preview request', async () => {
    const s = await store(15);
    const b = backend((id) => ayse(id));
    const filler = new EnvelopeFiller({
      store: s, accountId: ACC,
      api: { getMessageEnvelopes: async (o) => {
        if (b.calls.length === 1) await s.upsertMessages(ACC, [message('new', '2026-12-02T00:00:00Z', ['in'])]);
        return b.api.getMessageEnvelopes(o);
      } },
    });
    await filler.fill();
    expect(steps(b.calls)).toEqual(['headers:15', 'preview:10', 'headers:1', 'preview:6']);
  });

  it('new mail that arrives while a preview request is chosen does not wait for it either (P23.17)', async () => {
    const s = await store(15);
    const b = backend((id) => ayse(id));
    let looked = 0;
    let beside: Promise<number> | undefined;
    let answer: () => void = () => undefined;
    const held = new Promise<void>((r) => { answer = r; });
    const filler: EnvelopeFiller = new EnvelopeFiller({
      accountId: ACC,
      api: { getMessageEnvelopes: async (o) => {
        const res = await b.api.getMessageEnvelopes(o);
        if (o.body.parts === 'preview') await held;
        return res;
      } },
      store: {
        listMissingEnvelopes: async (a, l, x, step, first) => {
          const ids = await s.listMissingEnvelopes(a, l, x, step, first);
          if (step === 'preview' && looked++ === 0) {
            await s.upsertMessages(ACC, [message('new', '2026-12-02T00:00:00Z', ['in'])]);
            beside = filler.fillNew();
          }
          return ids;
        },
        putEnvelopes: s.putEnvelopes.bind(s), markEnvelopesMissing: s.markEnvelopesMissing.bind(s),
      },
    });
    const filled = filler.fill();
    await vi.waitFor(async () => expect((await s.getMessage('new'))?.envelope?.subject).toBe('Yenileme özeti'), 3000);
    expect(await beside).toBe(1);
    answer();
    await filled;
    expect(steps(b.calls)).toEqual(['headers:15', 'preview:10', 'headers:1', 'preview:6']);
  });

  it('a reload between the steps continues with the previews; a preview the provider cannot give is not asked again', async () => {
    const at = { db: await memDb(), keyStore: new MemoryKeyStore() };
    const s = await store(3, at);
    const b = backend((id) => (id === 'm001' ? wire(id, { subject: 'Büyük dosya' }) : ayse(id)));
    const filler = new EnvelopeFiller({ api: b.api, store: s, accountId: ACC });
    await expect(filler.fill({ onStored: () => { b.failNext(); } })).rejects.toThrow('Failed to fetch');
    expect(steps(b.calls)).toEqual(['headers:3', 'preview:3']);

    const reopened = await LocalStore.open({ ...at, profile: P });
    b.calls.length = 0;
    await new EnvelopeFiller({ api: b.api, store: reopened, accountId: ACC }).fill();
    expect(steps(b.calls)).toEqual(['preview:3']);
    expect((await reopened.getMessage('m000'))?.envelope?.snippet).toContain('IŞIK');
    // m001 is over the size bound: header-only for good. Its attachments stay unknown and nobody asks again.
    expect((await reopened.getMessage('m001'))?.envelope).toEqual({ sender: '', subject: 'Büyük dosya', snippet: '' });
    expect(await new EnvelopeFiller({ api: b.api, store: reopened, accountId: ACC }).fill()).toBe(0);
    expect(b.calls).toHaveLength(1);
  });

  it('writes the 50 envelopes of an answer in one transaction; one the store refuses is left out alone and not asked for again (P25.06)', async () => {
    const db = await memDb();
    const sql: string[] = [];
    const s = await store(50, { db: wrapDb(db, { exec: ((q: string, o?: { bind?: never }) => {
      sql.push(q);
      return o ? db.exec(q, o) : db.exec(q);
    }) as never }), keyStore: new MemoryKeyStore() });
    // more attachments' worth of nonsense than the store takes: a size that is no number of octets
    const b = backend((id) => (id === 'm030' ? { ...ayse(id), attachments: [{ part_id: '2', filename: 'x', content_type: 'a/b', size: -1, inline: false }] } : ayse(id)), true);
    const filler = new EnvelopeFiller({ api: b.api, store: s, accountId: ACC });
    sql.length = 0;
    const seen: number[] = [];
    expect(await filler.fill({ onStored: (n) => seen.push(n) })).toBe(49);
    expect(seen).toEqual([49]);
    expect(sql.filter((q) => q.startsWith('DELETE FROM correspondents'))).toHaveLength(1);
    const from = sql.findIndex((q) => q.startsWith('UPDATE messages SET envelope'));
    const last = sql.findLastIndex((q) => q.startsWith('UPDATE messages SET envelope ='));
    expect(sql.filter((q) => q.startsWith('UPDATE messages SET envelope ='))).toHaveLength(49);
    expect(sql.slice(from, last)).not.toContain('COMMIT');
    expect((await s.getMessage('m030'))?.envelope).toBeNull();
    expect((await s.getMessage('m031'))?.envelope?.subject).toBe('Yenileme özeti');
    await filler.fill();
    expect(b.calls).toHaveLength(1);
  });

  it('a store that is closing fails the fill: no message is taken for one without an envelope', async () => {
    const at = { db: await memDb(), keyStore: new MemoryKeyStore() };
    const s = await store(2, { ...at, db: wrapDb(at.db, { close: () => undefined }) });
    const b = backend(ayse);
    const api = { getMessageEnvelopes: async (o: GetMessageEnvelopesOptions) => {
      const res = await b.api.getMessageEnvelopes(o);
      await s.close();
      return res;
    } };
    await expect(new EnvelopeFiller({ api, store: s, accountId: ACC }).fill()).rejects.toThrow('closed');
    const again = await LocalStore.open({ ...at, profile: P });
    expect(await again.listMissingEnvelopes(ACC)).toEqual(['m001', 'm000']);
  });

  it('headers that arrive late never replace a full envelope', async () => {
    const s = await store(1);
    const full = envelopeFromWire(ayse('m000'));
    await s.putEnvelope('m000', full.envelope, full.participants);
    const late = envelopeFromWire(headersOf(ayse('m000')));
    await s.putEnvelope('m000', late.envelope, late.participants, 'headers');
    expect((await s.getMessage('m000'))?.envelope).toMatchObject({ snippet: full.envelope.snippet, hasAttachments: true });
    expect(await s.listMissingEnvelopes(ACC, 50, [], 'preview')).toEqual([]);
  });

  it('an older backend that ignores the step fills both with one request', async () => {
    const s = await store(2);
    const b = backend((id) => ayse(id), true);
    expect(await new EnvelopeFiller({ api: b.api, store: s, accountId: ACC }).fill()).toBe(2);
    expect(steps(b.calls)).toEqual(['headers:2']);
    expect((await s.getMessage('m000'))?.envelope?.hasAttachments).toBe(true);
  });

  it('does not ask again for missing messages and keeps header-only envelopes as attachment-unknown', async () => {
    const s = await store(3);
    const b = backend((id) => (id === 'm000' ? null : id === 'm001' ? wire(id, { subject: 'Büyük dosya' }) : ayse(id)));
    const filler = new EnvelopeFiller({ api: b.api, store: s, accountId: ACC });
    expect(await filler.fill()).toBe(4);
    expect((await s.getMessage('m001'))?.envelope).toEqual({ sender: '', subject: 'Büyük dosya', snippet: '' });
    expect((await s.getMessage('m000'))?.envelope).toBeNull();
    expect(await filler.fill()).toBe(0);
    expect(steps(b.calls)).toEqual(['headers:3', 'preview:2']);
  });

  it('tells the store and the list which messages have no envelope; the next runtime asks once more (P22.32)', async () => {
    const at = { db: await memDb(), keyStore: new MemoryKeyStore() };
    const s = await store(1, at);
    const none = backend(() => null);
    const told = vi.fn();
    expect(await s.getMessage('m000')).not.toHaveProperty('envelopeMissing');
    const filler = new EnvelopeFiller({ api: none.api, store: s, accountId: ACC });
    expect(await filler.fill({ onStored: told })).toBe(0);
    expect(told).toHaveBeenCalledTimes(1);
    expect(await s.getMessage('m000')).toMatchObject({ envelope: null, envelopeMissing: true });

    const reopened = await LocalStore.open({ ...at, profile: P });
    expect(await reopened.getMessage('m000')).toMatchObject({ envelopeMissing: true });
    await new EnvelopeFiller({ api: none.api, store: reopened, accountId: ACC }).fill({ onStored: told });
    expect(told).toHaveBeenCalledTimes(1); // nothing new
    const b = backend((id) => ayse(id));
    await new EnvelopeFiller({ api: b.api, store: reopened, accountId: ACC, maxRequests: 1 }).fill();
    const m = await reopened.getMessage('m000');
    expect(m?.envelope?.subject).toBe('Yenileme özeti');
    expect(m).not.toHaveProperty('envelopeMissing');
  });

  it('a message in Sent or Drafts says whom it goes to, any other does not (P22.32)', async () => {
    const s = await store(1);
    await s.upsertFolders(ACC, [folder('sent', 'Gönderilmiş', 'sent'), folder('drafts', 'Taslaklar', 'drafts')]);
    await s.upsertMessages(ACC, ['s-to', 's-cc', 's-none', 's-wait'].map((id) => message(id, '2026-12-02T00:00:00Z', [id === 's-cc' ? 'drafts' : 'sent'])));
    const known: Record<string, WireEnvelope> = {
      m000: ayse('m000'), 's-to': ayse('s-to'), 's-none': wire('s-none', { subject: 'x' }),
      's-cc': wire('s-cc', { from: [{ name: '', address: 'ben@ornek.com.tr' }], cc: [{ name: '', address: 'cem@ornek.com.tr' }], bcc: [{ name: 'Gizli', address: 'g@ornek.com.tr' }] }),
    };
    await new EnvelopeFiller({ api: backend((id) => known[id] ?? null).api, store: s, accountId: ACC }).fill();
    const of = async (id: string) => (await s.getMessage(id))?.recipients;
    expect(await of('m000')).toBeUndefined();
    expect(await of('s-to')).toEqual(['"Bora" <bora@ornek.com.tr>']);
    expect(await of('s-cc')).toEqual(['cem@ornek.com.tr', '"Gizli" <g@ornek.com.tr>']);
    expect(await of('s-none')).toEqual([]);
    expect(await of('s-wait')).toBeUndefined();
  });

  it('a failed request fills nothing and the next fill retries', async () => {
    const s = await store(2);
    const b = backend((id) => ayse(id));
    const filler = new EnvelopeFiller({ api: b.api, store: s, accountId: ACC });
    b.failNext();
    await expect(filler.fill()).rejects.toThrow('Failed to fetch');
    expect((await s.getMessage('m000'))?.envelope).toBeNull();
    expect(await filler.fill()).toBe(4);
  });
});

describe('MailRuntime', () => {
  afterEach(() => vi.useRealTimers());
  const NEVER = { setInterval: () => 0, clearInterval: () => undefined };
  const caller = (s: LocalStore): RuntimeStoreCaller =>
    ({ call: (method: string, ...args: unknown[]) => (s as unknown as Record<string, (...a: unknown[]) => unknown>)[method]?.(...args) }) as never;

  async function setup(count = 2) {
    const s = await LocalStore.open({ db: await memDb(), profile: P, keyStore: new MemoryKeyStore() });
    const fake = new FakeBackend(ACC, rng(7));
    await s.upsertAccount(fake.account);
    const inbox = fake.addFolder('Gelen Kutusu', 'inbox');
    const now = Date.now();
    const ms = Array.from({ length: count }, (_, i) => fake.createMessage(now - (i + 1) * 60_000, [inbox.folder_id]));
    const b = backend((id) => ayse(id));
    const api = {
      getAccountSnapshot: fake.getAccountSnapshot.bind(fake), getAccountChanges: fake.getAccountChanges.bind(fake),
      createAction: fake.createAction.bind(fake), getOperation: fake.getOperation.bind(fake),
      createDraft: async () => { throw new Error('unused'); }, getDraft: async () => { throw new Error('unused'); },
      updateDraft: async () => { throw new Error('unused'); }, sendDraft: async () => { throw new Error('unused'); },
      getMessageEnvelopes: b.api.getMessageEnvelopes,
    };
    return { s, b, ms, api, arrives: () => fake.createMessage(Date.now(), [inbox.folder_id]).message_id };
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

  it('batches in quick succession refresh the list once, and a stopped runtime not at all (P21.18)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); // the window of 200 ms does not pass by itself
    const { s, b, ms, api } = await setup(40);
    const oldest = ms[39]?.message_id ?? '';
    const real = api.getMessageEnvelopes;
    let stopping = false;
    api.getMessageEnvelopes = async (o) => {
      if (stopping && o.body.parts === 'preview') rt.stop();
      return real(o);
    };
    const reads: Promise<unknown>[] = [];
    const onChange = vi.fn(() => void reads.push(s.getMessage(oldest).then((m) => m?.envelope?.snippet)));
    const rt: MailRuntime = new MailRuntime({ api: api as never, store: caller(s), accountId: ACC, timers: NEVER, onChange });
    await rt.kick();
    onChange.mockClear();
    reads.length = 0;
    await rt.fillEnded();
    vi.advanceTimersByTime(1000);
    expect(b.calls.length).toBeGreaterThanOrEqual(5);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(await Promise.all(reads)).toEqual([ayse(oldest).snippet]); // nothing stored after it stays unseen

    await s.upsertMessages(ACC, [message('late', new Date().toISOString(), [])]);
    stopping = true;
    rt.showing(['late']);
    await rt.fillEnded();
    vi.advanceTimersByTime(1000);
    expect((await s.getMessage('late'))?.envelope?.subject).toBe('Yenileme özeti');
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('a batch is shown while the next request still waits for its answer (P21.18)', async () => {
    const { s, api } = await setup();
    const real = api.getMessageEnvelopes;
    api.getMessageEnvelopes = (o) => (o.body.parts === 'preview' ? new Promise(() => undefined) : real(o));
    const onChange = vi.fn();
    const rt = new MailRuntime({ api: api as never, store: caller(s), accountId: ACC, timers: NEVER, onChange });
    await rt.kick();
    onChange.mockClear();
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1), 3000);
    rt.stop();
  });

  it('new mail gets its headers while a preview request still waits for its answer (P23.17)', async () => {
    const { s, b, api, arrives } = await setup();
    const real = api.getMessageEnvelopes;
    let answer: () => void = () => undefined;
    let held = new Promise<void>((r) => { answer = r; });
    api.getMessageEnvelopes = async (o) => {
      const res = await real(o);
      if (o.body.parts === 'preview') await held;
      return res;
    };
    const onChange = vi.fn();
    const rt = new MailRuntime({ api: api as never, store: caller(s), accountId: ACC, timers: NEVER, onChange });
    await rt.kick();
    await vi.waitFor(() => expect(steps(b.calls)).toEqual(['headers:2', 'preview:2']), 3000);
    const id = arrives();
    await rt.kick();
    onChange.mockClear();
    await vi.waitFor(async () => expect((await s.getMessage(id))?.envelope?.subject).toBe('Yenileme özeti'), 3000);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled(), 3000); // the list shows it
    expect(steps(b.calls)).toEqual(['headers:2', 'preview:2', 'headers:1']);
    await rt.kick(); // nothing new: nothing is asked beside the preview
    expect(b.calls).toHaveLength(3);
    held = Promise.resolve();
    answer();
    await rt.fillEnded();
    expect(steps(b.calls)).toEqual(['headers:2', 'preview:2', 'headers:1', 'preview:1']); // each asked once
    expect((await s.getMessage(id))?.envelope?.snippet).toContain('IŞIK');
    rt.stop();
  });

  it('a 503 for new mail beside a preview pauses the lane too, and the stopped runtime waits for both (P23.17)', async () => {
    const { s, b, api, arrives } = await setup();
    const real = api.getMessageEnvelopes;
    let answer: () => void = () => undefined;
    const held = new Promise<void>((r) => { answer = r; });
    let down = false;
    api.getMessageEnvelopes = async (o) => {
      if (down) {
        b.calls.push(o);
        throw new ApiError({ status: 503, code: 'provider_unavailable', message: 'x', retryable: true, requestId: undefined, retryAfterSeconds: undefined });
      }
      const res = await real(o);
      if (o.body.parts === 'preview') await held;
      return res;
    };
    const rt = new MailRuntime({ api: api as never, store: caller(s), accountId: ACC, timers: NEVER });
    await rt.kick();
    await vi.waitFor(() => expect(b.calls).toHaveLength(2), 3000);
    down = true;
    const id = arrives();
    expect(await rt.kick()).toMatchObject({ online: true });
    await vi.waitFor(() => expect(steps(b.calls)).toEqual(['headers:2', 'preview:2', 'headers:1']), 3000);
    answer();
    await rt.fillEnded();
    down = false;
    await rt.kick();
    await rt.fillEnded();
    expect(b.calls).toHaveLength(3); // paused
    expect((await s.getMessage(id))?.envelope).toBeNull();
    rt.stop();
  });

  it('headers that answer after the fill they ran beside are followed by their preview (P23.17)', async () => {
    const { s, b, api, arrives } = await setup();
    const real = api.getMessageEnvelopes;
    const answers: (() => void)[] = [];
    api.getMessageEnvelopes = async (o) => {
      const res = await real(o);
      const held = b.calls.length === 2 || b.calls.length === 3;
      if (held) await new Promise<void>((r) => { answers.push(r); });
      return res;
    };
    const rt = new MailRuntime({ api: api as never, store: caller(s), accountId: ACC, timers: NEVER });
    await rt.kick();
    await vi.waitFor(() => expect(answers).toHaveLength(1), 3000);
    const id = arrives();
    await rt.kick();
    await vi.waitFor(() => expect(answers).toHaveLength(2), 3000);
    answers[0]?.();
    await new Promise((r) => { setTimeout(r, 50); }); // the fill is over, the headers are not there yet
    expect(steps(b.calls)).toEqual(['headers:2', 'preview:2', 'headers:1']);
    answers[1]?.();
    await vi.waitFor(async () => expect((await s.getMessage(id))?.envelope?.snippet).toContain('IŞIK'), 3000);
    await rt.fillEnded();
    expect(steps(b.calls)).toEqual(['headers:2', 'preview:2', 'headers:1', 'preview:1']);
    rt.stop();
  });

  it('a later failure never shortens the pause, and the lane goes on by itself when it ends (P23.17)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { s, b, ms, api, arrives } = await setup();
    const real = api.getMessageEnvelopes;
    const refused = (status: number, retryAfterSeconds?: number) =>
      new ApiError({ status, code: status === 429 ? 'rate_limited' : 'provider_unavailable', message: 'x', retryable: true, requestId: undefined, retryAfterSeconds });
    let fail: () => void = () => undefined;
    let down = true;
    api.getMessageEnvelopes = async (o) => {
      if (!down || b.calls.length === 0) return real(o);
      b.calls.push(o);
      if (o.body.parts === 'headers') throw refused(429, 60);
      return new Promise((_, reject) => { fail = () => reject(refused(503)); });
    };
    const at = { t: Date.now() };
    const pass = (seconds: number) => { at.t += seconds * 1000; vi.advanceTimersByTime(seconds * 1000); };
    const settled = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => { setImmediate(r); }); };
    const rt = new MailRuntime({ api: api as never, store: caller(s), accountId: ACC, timers: NEVER, now: () => new Date(at.t) });
    await rt.kick();
    await settled();
    arrives();
    await rt.kick();
    await settled();
    expect(steps(b.calls)).toEqual(['headers:2', 'preview:2', 'headers:1']);
    fail();
    await rt.fillEnded();
    down = false;
    pass(59);
    await settled();
    expect(b.calls).toHaveLength(3);
    at.t -= 5_000; // the wall clock is set back
    pass(1);
    await settled();
    expect(b.calls).toHaveLength(3);
    pass(5);
    await settled();
    await rt.fillEnded();
    expect((await s.getMessage(ms[0]?.message_id ?? ''))?.envelope?.snippet).toContain('IŞIK');
    rt.stop();
  });

  it('stop() ends the headers of new mail also when the fill they ran beside is over (P23.17)', async () => {
    const { s, b, api, arrives } = await setup();
    const real = api.getMessageEnvelopes;
    let answer: () => void = () => undefined;
    const held = new Promise<void>((r) => { answer = r; });
    let signal: AbortSignal | undefined;
    api.getMessageEnvelopes = async (o) => {
      const res = await real(o);
      if (o.body.parts === 'preview') await held;
      else if (b.calls.length > 2) {
        signal = o.signal;
        await new Promise(() => undefined); // never answered
      }
      return res;
    };
    const rt = new MailRuntime({ api: api as never, store: caller(s), accountId: ACC, timers: NEVER });
    await rt.kick();
    await vi.waitFor(() => expect(b.calls).toHaveLength(2), 3000);
    const id = arrives();
    await rt.kick();
    await vi.waitFor(() => expect(signal).toBeDefined(), 3000);
    answer();
    await vi.waitFor(async () => expect((await s.getMessage(b.calls[1]?.body.message_ids[0] ?? ''))?.envelope?.snippet).toContain('IŞIK'), 3000);
    await new Promise((r) => { setTimeout(r, 50); }); // the first fill is over
    await rt.kick(); // and another one ran
    await new Promise((r) => { setTimeout(r, 50); });
    expect(steps(b.calls)).toEqual(['headers:2', 'preview:2', 'headers:1']); // no second question for the same message
    rt.stop();
    expect(signal?.aborted).toBe(true);
    await rt.fillEnded();
    expect((await s.getMessage(id))?.envelope).toBeNull();
  });

  it('showing() fetches the previews of the rows on screen without waiting for a run', async () => {
    const { s, b, ms, api } = await setup();
    const id = ms[1]?.message_id ?? '';
    const real = api.getMessageEnvelopes;
    let refuse = true;
    api.getMessageEnvelopes = async (o) => {
      if (o.body.parts === 'preview' && refuse) throw new TypeError('Failed to fetch');
      return real(o);
    };
    const rt = new MailRuntime({ api: api as never, store: caller(s), accountId: ACC, timers: NEVER });
    await rt.kick();
    await rt.fillEnded();
    expect((await s.getMessage(id))?.envelope).toMatchObject({ subject: 'Yenileme özeti', snippet: '' });
    refuse = false;
    rt.showing([id]);
    await rt.fillEnded();
    const previews = b.calls.filter((c) => c.body.parts === 'preview').map((c) => c.body.message_ids);
    expect(previews[0]).toEqual([id]);
    expect((await s.getMessage(id))?.envelope?.snippet).toContain('IŞIK');
    rt.stop();
  });

  it('a 503 pauses the lane like a 429: 30 s when the backend names no delay', async () => {
    const { s, ms, api } = await setup();
    let asked = 0;
    let down = true;
    const real = api.getMessageEnvelopes;
    api.getMessageEnvelopes = async (o) => {
      asked++;
      if (down) throw new ApiError({ status: 503, code: 'provider_unavailable', message: 'x', retryable: true, requestId: undefined, retryAfterSeconds: undefined });
      return real(o);
    };
    const at = { t: Date.now() };
    const rt = new MailRuntime({ api: api as never, store: caller(s), accountId: ACC, timers: NEVER, now: () => new Date(at.t) });
    await rt.kick();
    await rt.fillEnded();
    expect(asked).toBe(1);
    down = false;
    at.t += 29_000;
    await rt.kick();
    rt.showing([ms[0]?.message_id ?? '']);
    await rt.fillEnded();
    expect(asked).toBe(1);
    at.t += 1_000;
    await rt.kick();
    await rt.fillEnded();
    expect((await s.getMessage(ms[0]?.message_id ?? ''))?.envelope?.hasAttachments).toBe(true);
    rt.stop();
  });
});
