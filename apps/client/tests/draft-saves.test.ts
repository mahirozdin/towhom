// SPDX-License-Identifier: AGPL-3.0-only
// P21.05: drafts that no composer holds reach the provider's Drafts (src/sync/draftSaves.ts, docs/architecture/sync.md
// "Drafts"). Expected: only an editable draft whose content the provider lacks and whose addresses are whole; never one
// a composer owns; a refused save waits, a changed text does not; one changed elsewhere is never written over.
import { describe, expect, it } from 'vitest';
import type { AutosaveApi } from '../src/composer/autosave';
import { newDraftId } from '../src/composer/draftId';
import { OpenDrafts } from '../src/composer/openDrafts';
import { ApiError } from '../src/generated/api';
import { type DraftInput, MAX_RECIPIENTS, typedRecipients } from '../src/store/drafts';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import { DraftSaver } from '../src/sync/draftSaves';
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
