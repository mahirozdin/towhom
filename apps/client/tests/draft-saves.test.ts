// SPDX-License-Identifier: AGPL-3.0-only
// P21.05: drafts that no composer holds reach the provider's Drafts (src/sync/draftSaves.ts, docs/architecture/sync.md
// "Drafts"). Expected: only an editable draft whose content the provider lacks and whose addresses are whole; never one
// a composer owns; a refused save waits, a changed text does not; one changed elsewhere is never written over.
import { describe, expect, it, vi } from 'vitest';
import type { AutosaveApi } from '../src/composer/autosave';
import { newDraftId } from '../src/composer/draftId';
import { OpenDrafts } from '../src/composer/openDrafts';
import { ApiError } from '../src/generated/api';
import { type DraftAttachment, type DraftInput, MAX_RECIPIENTS, SEND_CLAIM_MS, typedRecipients } from '../src/store/drafts';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import { DraftSaver } from '../src/sync/draftSaves';
import { dispatchPendingSends, storeClientDraftQueue } from '../src/sync/drafts';
import { account, memDb } from './store-support';

const ACC = '01900000-0000-7000-8000-00000001a001';
const ID = newDraftId();
const text = (body: string, over: Partial<DraftInput> = {}): DraftInput =>
  ({ draftId: ID, accountId: ACC, to: ['ayşe@örnek.tr'], cc: [], subject: 'Çğış', body, ...over });

async function setup() {
  const store = await LocalStore.open({ db: await memDb(), profile: { instanceId: 'https://x.example', organizationId: 'o' }, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account(ACC));
  const calls: { op: string; base?: number; body: string }[] = [];
  const server = { revision: 0, lose: 0, reads: 0, madeBy: '', refuse: null as number | null };
  const answer = () => ({ draft_id: ID, account_id: ACC, revision: server.revision, held: false });
  const refusal = (status: number) => new ApiError({ status, code: status === 409 ? 'conflict' : status === 413 ? 'too_large' : 'bad_request', message: '', retryable: false } as never);
  const api: AutosaveApi = {
    createDraft: async ({ body }) => {
      calls.push({ op: 'create', body: body.content.body_text });
      if (server.refuse !== null) throw refusal(server.refuse);
      if (server.revision > 0) throw refusal(409);
      server.revision = 1;
      return answer();
    },
    getDraft: async ({ saveKey }) => {
      if (server.reads > 0) {
        server.reads -= 1;
        throw new TypeError('network');
      }
      return { ...answer(), ...(saveKey && saveKey === server.madeBy ? { attachments: [] } : {}) };
    },
    updateDraft: async ({ body, idempotencyKey }) => {
      calls.push({ op: 'update', base: body.base_revision, body: body.content.body_text });
      if (body.base_revision !== server.revision) throw refusal(409);
      server.revision += 1;
      server.madeBy = idempotencyKey;
      if (server.lose > 0) {
        server.lose -= 1;
        throw new TypeError('network');
      }
      return answer();
    },
  };
  const open = new OpenDrafts();
  let now = Date.parse('2026-12-25T10:00:00Z');
  const caller = { call: (m: string, ...a: unknown[]) => (store[m as 'listDrafts'] as (...x: unknown[]) => Promise<unknown>).apply(store, a) } as never;
  const saver = new DraftSaver({ api, store: caller, open, accountId: ACC, now: () => new Date(now) });
  const run = async () => {
    saver.start();
    for (let i = 0; i < 30; i++) await new Promise((res) => setTimeout(res, 1));
  };
  return { store, calls, server, open, run, later: (ms: number) => { now += ms; } };
}

describe('drafts nobody has open (P21.05)', () => {
  it('saves new content once, from the revision kept with the draft', async () => {
    const s = await setup();
    await s.store.saveDraft(text('bir'));
    await s.run();
    await s.store.saveDraft(text('bir')); // the same content again: nothing to save
    await s.run();
    expect(s.calls).toEqual([{ op: 'create', body: 'bir' }]);
    await s.store.saveDraft(text('iki'));
    await s.run();
    expect(s.calls.slice(1)).toEqual([{ op: 'update', base: 1, body: 'iki' }]);
    expect(await s.store.getDraft(ID)).toMatchObject({ body: 'iki', provider: { revision: 2, saved: 2 } });
  });

  it('leaves alone what a composer owns and a queued send', async () => {
    const s = await setup();
    await s.store.saveDraft(text('açık'));
    const release = s.open.own(ID);
    await s.run();
    expect(s.calls).toEqual([]);
    release();
    await s.store.queueSend(ID);
    await s.run();
    expect(s.calls).toEqual([]);
  });

  it('one changed elsewhere is a conflict: the text stays here and is not tried again', async () => {
    const s = await setup();
    await s.store.saveDraft(text('bir'));
    await s.run();
    s.server.revision = 5;
    await s.store.saveDraft(text('iki'));
    await s.run();
    await s.store.saveDraft(text('üç'));
    await s.run();
    expect(s.calls.map((c) => [c.op, c.base])).toEqual([['create', undefined], ['update', 1]]);
    expect(await s.store.getDraft(ID)).toMatchObject({ body: 'üç', provider: { conflict: true, revision: 1, saved: 1 } });
  });

  it('an update whose answer was lost is kept with the draft and settled by a later save (P21.15)', async () => {
    const s = await setup();
    await s.store.saveDraft(text('bir'));
    await s.run();
    s.server.lose = 1;
    s.server.reads = 1;
    await s.store.saveDraft(text('iki'));
    await s.run();
    expect(await s.store.getDraft(ID)).toMatchObject({ provider: { revision: 1, saved: 1, lostSaves: [{}] } });
    await s.store.saveDraft(text('üç'));
    await s.run();
    const kept = await s.store.getDraft(ID);
    expect(kept?.provider).toEqual({ revision: 3, saved: 3 });
    expect(s.calls.at(-1)).toEqual({ op: 'update', base: 2, body: 'üç' });
  });

  it('a refused save waits before it is tried again; a changed text is tried at once', async () => {
    const s = await setup();
    s.server.refuse = 400;
    await s.store.saveDraft(text('bir'));
    await s.run();
    s.later(30_000);
    await s.run();
    expect(s.calls).toHaveLength(1);
    s.later(31_000);
    await s.run();
    expect(s.calls).toHaveLength(2);
    s.server.refuse = null;
    await s.store.saveDraft(text('iki'));
    await s.run();
    expect(s.calls.at(-1)).toEqual({ op: 'create', body: 'iki' });
    expect(s.server.revision).toBe(1);
  });

  it('one too large for the mailbox is not tried again until its text changes (P21.06)', async () => {
    const s = await setup();
    s.server.refuse = 413;
    await s.store.saveDraft(text('büyük'));
    await s.run();
    s.later(24 * 60 * 60_000);
    await s.run();
    expect(s.calls).toHaveLength(1);
    s.server.refuse = null;
    await s.store.saveDraft(text('küçük'));
    await s.run();
    expect(s.calls.at(-1)).toEqual({ op: 'create', body: 'küçük' });
  });

  it('a cancelled send is edited from the revision its dispatch saved', async () => {
    const s = await setup();
    await s.store.saveDraft(text('bir'));
    const { sendKey } = await s.store.queueSend(ID);
    await s.store.pinSendRevision(ID, sendKey as string, 3);
    await s.store.releaseSend(ID, sendKey as string, true);
    await s.store.cancelSend(ID);
    s.server.revision = 3;
    await s.run();
    expect(s.calls).toEqual([]);
    await s.store.saveDraft(text('iki'));
    await s.run();
    expect(s.calls).toEqual([{ op: 'update', base: 3, body: 'iki' }]);
  });
});

describe('a draft that moves to another mailbox (P21.07)', () => {
  const OTHER = '01900000-0000-7000-8000-00000001a002';

  it('is saved there first; then the one before waits for its deletion, due at once', async () => {
    const s = await setup();
    await s.store.upsertAccount(account(OTHER));
    await s.store.saveDraft(text('bir'));
    const next = newDraftId();
    await s.store.moveDraft([ID, newDraftId()], text('iki', { draftId: next, accountId: OTHER }));
    expect(await s.store.getDraft(next)).toMatchObject({ accountId: OTHER, status: 'draft', body: 'iki' });
    expect(await s.store.getDraft(ID)).toMatchObject({ accountId: ACC, status: 'deleted', body: 'bir' });
    expect(await s.store.claimDelete(ID)).not.toBeNull();
  });

  it('that cannot be saved there leaves the one before as it was; a queued one is never deleted', async () => {
    const s = await setup();
    await s.store.upsertAccount(account(OTHER));
    await s.store.saveDraft(text('bir', { to: ['a@x.org'] }));
    const next = newDraftId();
    await expect(s.store.moveDraft([ID], text('x'.repeat(1024 * 1024 + 1), { draftId: next, accountId: OTHER }))).rejects.toThrow('too_large');
    expect(await s.store.getDraft(ID)).toMatchObject({ status: 'draft', body: 'bir' });
    await s.store.queueSend(ID);
    await s.store.moveDraft([ID], text('iki', { draftId: next, accountId: OTHER }));
    expect(await s.store.getDraft(ID)).toMatchObject({ status: 'pending_send' });
  });
});

describe('recipients as typed (P21.05)', () => {
  it('whole addresses keep no raw text; an unfinished one keeps all three fields', () => {
    expect(typedRecipients({ to: 'a@x.org; B@y.org, a@x.org', cc: '', bcc: ' ' })).toEqual({ to: ['a@x.org', 'B@y.org'], cc: [], bcc: [] });
    expect(typedRecipients({ to: 'a@x.org, half@', cc: 'c@z.org', bcc: 'şu' })).toEqual({
      to: ['a@x.org'], cc: ['c@z.org'], bcc: [], raw: { to: 'a@x.org, half@', cc: 'c@z.org', bcc: 'şu' },
    });
  });

  it('too many recipients are kept with the draft, and cannot be queued', async () => {
    const s = await setup();
    const many = (n: number) => Array.from({ length: n }, (_, i) => `k${i}@x.org`).join(',');
    expect(typedRecipients({ to: many(MAX_RECIPIENTS), cc: '', bcc: '' }).raw).toBeUndefined();
    const over = typedRecipients({ to: many(MAX_RECIPIENTS), cc: 'son@x.org', bcc: '' });
    expect([over.to.length, over.cc, over.raw?.cc]).toEqual([MAX_RECIPIENTS, [], 'son@x.org']);
    await s.store.saveDraft(text('çok', over));
    await expect(s.store.queueSend(ID)).rejects.toMatchObject({ problem: 'too_many_recipients' });
    await s.store.saveDraft(text('yarım', typedRecipients({ to: 'a@x.org, half@', cc: '', bcc: '' })));
    await expect(s.store.queueSend(ID)).rejects.toMatchObject({ problem: 'bad_address' });
  });
});

/**
 * P23.18: the app is closed (or killed) while a save is on its way. The backend finishes that request, this device never
 * reads the answer. Expected: the next start goes on with the same draft, because what the backend holds is this device's
 * own; before, it took it for another editor's, sent the text under a new ID and left the old draft at the provider.
 */
describe('the app is closed during a save (P23.18)', () => {
  const file = (name: string): DraftAttachment => ({ key: `k-${name}`, name, type: 'text/plain', size: 3, data: btoa(name.slice(0, 3)) });

  async function device() {
    const at = { db: await memDb(), profile: { instanceId: 'https://x.example', organizationId: 'o' }, keyStore: new MemoryKeyStore() };
    const server = { revision: 0, body: '', parts: [] as string[], madeBy: '', uploads: new Map<string, unknown>(), ops: [] as string[] };
    /** The next request of this kind is never answered; `arrives`: the backend does it all the same. */
    const cut = { op: '', arrives: true as boolean | 'late' };
    /** Requests the backend is still working on: done just before it takes the next update. */
    const late: (() => unknown)[] = [];
    const answer = () => ({
      draft_id: ID, account_id: ACC, revision: server.revision, held: false,
      attachments: server.parts.map((filename, i) => ({ part_id: String(i + 2), filename, content_type: 'text/plain', size: 3 })),
    });
    const conflict = () => new ApiError({ status: 409, code: 'conflict', message: '', retryable: false } as never);
    const request = async (op: string, run: () => unknown): Promise<never> => {
      if (cut.op !== op) return run() as never;
      cut.op = '';
      if (cut.arrives === 'late') late.push(run);
      else if (cut.arrives) run();
      return new Promise<never>(() => undefined);
    };
    const kept = (refs: { source: string; part_id: string }[] | undefined) => (refs ?? []).map((r) => server.parts[Number(r.part_id) - 2] ?? '?');
    const api: AutosaveApi = {
      createDraft: ({ body }) => request('create', () => {
        server.ops.push('create');
        if (server.revision > 0) throw conflict();
        Object.assign(server, { revision: 1, body: body.content.body_text });
        return answer();
      }),
      getDraft: async ({ saveKey }) => {
        const { attachments, ...bare } = answer();
        return saveKey === server.madeBy ? { ...bare, attachments } : bare;
      },
      updateDraft: ({ body, idempotencyKey }) => request('update', () => {
        for (const run of late.splice(0)) run();
        server.ops.push(`update ${body.base_revision}`);
        if (body.base_revision !== server.revision) throw conflict();
        Object.assign(server, { revision: server.revision + 1, body: body.content.body_text, madeBy: idempotencyKey, parts: kept(body.attachments as never) });
        return answer();
      }),
      addDraftAttachment: ({ baseRevision, idempotencyKey, attachmentName }) => request('upload', () => {
        const done = server.uploads.get(idempotencyKey);
        if (done) return done;
        server.ops.push(`upload ${decodeURIComponent(attachmentName ?? '')} ${baseRevision}`);
        if (baseRevision !== server.revision) throw conflict();
        server.revision += 1;
        server.parts.push(decodeURIComponent(attachmentName ?? ''));
        server.madeBy = '';
        server.uploads.set(idempotencyKey, answer());
        return answer();
      }),
    };
    const settled = async () => { for (let i = 0; i < 40; i++) await new Promise((res) => setTimeout(res, 1)); };
    /** Opens the app; what ran before gets no answer any more. */
    const start = async () => {
      const store = await LocalStore.open(at);
      await store.upsertAccount(account(ACC));
      const call = (m: string, ...a: unknown[]) => (store[m as 'listDrafts'] as (...x: unknown[]) => Promise<unknown>).apply(store, a);
      const saver = new DraftSaver({ api, store: { call } as never, open: new OpenDrafts(), accountId: ACC, now: () => new Date() });
      return { store, call, save: async () => { saver.start(); await settled(); } };
    };
    return { server, cut, start, api, settled };
  }

  it.each([true, false])('during the upload after the first save (it arrived: %s)', async (arrives) => {
    const d = await device();
    const before = await d.start();
    await before.store.saveDraft(text('bir', { attachments: [file('a.txt'), file('b.txt')] }));
    Object.assign(d.cut, { op: 'upload', arrives });
    await before.save();
    const after = await d.start();
    await after.save();
    const kept = await after.store.getDraft(ID);
    expect(kept?.provider).toEqual({ revision: d.server.revision, saved: 1 });
    expect(d.server.parts).toEqual(['a.txt', 'b.txt']);
    expect(kept?.attachments?.map((a) => a.part?.revision)).toEqual([d.server.revision, d.server.revision]);
    expect((await after.store.queueSend(ID)).draftId).toBe(ID); // the draft at the provider is the one that is sent
  });

  it.each([false, true])('during an upload the backend finishes only after the start (closed again meanwhile: %s)', async (again) => {
    const d = await device();
    const before = await d.start();
    await before.store.saveDraft(text('bir', { attachments: [file('a.txt'), file('b.txt')] }));
    Object.assign(d.cut, { op: 'upload', arrives: 'late' });
    await before.save();
    let after = await d.start();
    if (again) {
      Object.assign(d.cut, { op: 'update', arrives: 'late' });
      await after.save();
      after = await d.start();
    }
    await after.save();
    expect((await after.store.getDraft(ID))?.provider).toEqual({ revision: d.server.revision, saved: 1 });
    expect(d.server.parts).toEqual(['a.txt', 'b.txt']);
  });

  it('the bytes of a file are not copied to the store for a note', async () => {
    const d = await device();
    const app = await d.start();
    await app.store.saveDraft(text('bir', { attachments: [file('a.txt'), file('b.txt')] }));
    const notes: string[] = [];
    const call = (m: string, ...a: unknown[]) => {
      if (m === 'noteDraftSave') notes.push(JSON.stringify(a));
      return app.call(m, ...a);
    };
    new DraftSaver({ api: d.api, store: { call } as never, open: new OpenDrafts(), accountId: ACC, now: () => new Date() }).start();
    await d.settled();
    expect(d.server.parts).toEqual(['a.txt', 'b.txt']);
    expect(notes).toHaveLength(2);
    for (const n of notes) expect(n).not.toContain('"data"');
  });

  it('during the save of a changed text, and the text changes again after the start', async () => {
    const d = await device();
    const before = await d.start();
    await before.store.saveDraft(text('bir', { attachments: [file('a.txt')] }));
    await before.save();
    await before.store.saveDraft(text('iki', { attachments: [file('a.txt')] }));
    d.cut.op = 'update';
    await before.save();
    expect(d.server.body).toBe('iki');
    const after = await d.start();
    await after.store.saveDraft(text('üç', { attachments: [file('a.txt')] }));
    await after.save();
    expect((await after.store.getDraft(ID))?.provider).toEqual({ revision: d.server.revision, saved: 3 });
    expect([d.server.body, d.server.parts]).toEqual(['üç', ['a.txt']]);
  });

  it('during the upload of a file added later', async () => {
    const d = await device();
    const before = await d.start();
    await before.store.saveDraft(text('bir', { attachments: [file('a.txt')] }));
    await before.save();
    const placed = (await before.store.getDraft(ID))?.attachments ?? [];
    await before.store.saveDraft(text('iki', { attachments: [...placed, file('b.txt')] }));
    d.cut.op = 'upload';
    await before.save();
    const after = await d.start();
    await after.save();
    expect((await after.store.getDraft(ID))?.provider).toEqual({ revision: d.server.revision, saved: 2 });
    expect([d.server.body, d.server.parts]).toEqual(['iki', ['a.txt', 'b.txt']]);
  });

  it('while a queued send saves its draft: one draft, sent once', async () => {
    const d = await device();
    const before = await d.start();
    await before.store.saveDraft(text('bir', { attachments: [file('a.txt')] }));
    await before.store.queueSend(ID);
    d.cut.op = 'upload';
    const sent: string[] = [];
    const api = { ...d.api, sendDraft: async (o: { draftId: string }) => { sent.push(o.draftId); return { operation_id: 'op', status: 'accepted' } as never; } };
    void dispatchPendingSends(storeClientDraftQueue({ call: before.call } as never), api, { accountId: ACC });
    await d.settled();
    expect(sent).toEqual([]);
    const after = await d.start();
    // The claim of the page that ended runs out first.
    const row = await after.store.getDraft(ID);
    vi.useFakeTimers({ now: Date.parse(row?.claimedAt ?? '') + SEND_CLAIM_MS + 1000, toFake: ['Date'] });
    try {
      await dispatchPendingSends(storeClientDraftQueue({ call: after.call } as never), api, { accountId: ACC });
    } finally {
      vi.useRealTimers();
    }
    expect(sent).toEqual([ID]);
    expect(d.server.parts).toEqual(['a.txt']);
  });

  it('one that another device changed meanwhile is still a conflict', async () => {
    const d = await device();
    const before = await d.start();
    await before.store.saveDraft(text('bir', { attachments: [file('a.txt')] }));
    d.cut.op = 'upload';
    await before.save();
    Object.assign(d.server, { revision: 7, body: 'başka', uploads: new Map() });
    const after = await d.start();
    await after.save();
    expect((await after.store.getDraft(ID))?.provider).toMatchObject({ conflict: true });
    expect(d.server.body).toBe('başka');
  });
});
