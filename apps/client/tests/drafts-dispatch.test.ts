// SPDX-License-Identifier: AGPL-3.0-only
// P8.16 acceptance (client half): queued sends (`pending_send`, one send key) reach the backend only through the
// generated client (I-03). Expected behaviour from docs/architecture/sync.md (drafts, send chain) and
// contracts/openapi.yaml: the draft is created with its local ID and plain-text content, then sent with the draft's
// send key as Idempotency-Key and the revision the backend returned; the provider's copy is
// brought up to date only from the revision this device saved, else the text goes out under a new draft ID, and a send
// waits for this device's own save of its draft (P21 review r1); a lost send response replays
// under the same key and the revision first sent (one send at the backend, P8 review r1); a cancel cannot race a
// dispatch in flight; the local draft goes once the provider accepted the send (P21.06); network failures and retryable
// errors keep it queued with the same key; other refusals make it a failed send and report the code; plain drafts and
// other accounts are never sent (I-08).
import { describe, expect, it } from 'vitest';
import { createApiClient, type SendState } from '../src/generated/api';
import type { DraftProvider, LocalDraft } from '../src/store/drafts';
import { OpenDrafts } from '../src/composer/openDrafts';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import { dispatchPendingSends, type DraftQueue } from '../src/sync/drafts';
import { account, memDb } from './store-support';

const ACC = '01900000-0000-7000-8000-00000001a001';
const ACC2 = '01900000-0000-7000-8000-00000001a002';
const ORG = '01900000-0000-7000-8000-00000000a0a0';
const BASE = 'https://mail.example.org';
const D1 = '01900000-0000-7000-8000-0000000de001';
const D2 = '01900000-0000-7000-8000-0000000de002';
const D3 = '01900000-0000-7000-8000-0000000de003';

function draft(id: string, over: Partial<LocalDraft> = {}): LocalDraft {
  return {
    draftId: id, accountId: ACC, to: ['ayşe@örnek.tr'], cc: ['b@example.test'], subject: 'Toplantı', body: 'Yarın 10:00',
    status: 'pending_send', sendKey: `key-${id}`, queuedAt: '2026-12-12T08:00:00Z', updatedAt: '2026-12-12T08:00:00Z',
    ...over,
  };
}

class Queue {
  constructor(public drafts: LocalDraft[]) {}
  listDrafts(accountId?: string) {
    return Promise.resolve(this.drafts.filter((d) => accountId === undefined || d.accountId === accountId));
  }
  private find(id: string, key: string) {
    return this.drafts.find((d) => d.draftId === id && d.status === 'pending_send' && d.sendKey === key);
  }
  claimSend(id: string, key: string) {
    const d = this.find(id, key);
    if (!d || d.claimedAt) return Promise.resolve(null);
    d.claimedAt = '2026-12-12T08:01:00Z';
    return Promise.resolve({ ...d });
  }
  moveSend(id: string, key: string) {
    const d = this.find(id, key);
    if (!d) return Promise.resolve(null);
    const { provider: _provider, ...rest } = d;
    void _provider;
    const moved: LocalDraft = { ...rest, draftId: '01900000-0000-7000-8000-0000000de0ff' };
    this.drafts = this.drafts.map((x) => (x === d ? moved : x));
    return Promise.resolve({ ...moved });
  }
  recordDraftProvider(id: string, provider: DraftProvider) {
    Object.assign(this.drafts.find((d) => d.draftId === id) ?? {}, { provider });
    return Promise.resolve();
  }
  pinSendRevision(id: string, key: string, revision: number) {
    const d = this.find(id, key);
    if (!d) return Promise.resolve(null);
    d.sendRevision ??= revision;
    return Promise.resolve(d.sendRevision);
  }
  releaseSend(id: string, key: string, unpin = false) {
    const d = this.find(id, key);
    if (d) {
      d.claimedAt = null;
      if (unpin) d.sendRevision = null;
    }
    return Promise.resolve();
  }
  finishSend(id: string, key: string) {
    if (this.find(id, key)) this.drafts = this.drafts.filter((d) => d.draftId !== id);
    return Promise.resolve(undefined);
  }
  failSend(id: string, key: string, code: string, maybeSent = false) {
    Object.assign(this.find(id, key) ?? {}, { status: maybeSent ? 'unknown' : 'failed', resultCode: code });
    return Promise.resolve();
  }
}

interface Call { method: string; path: string; key: string | null; org: string | null; body: unknown }

/** A backend that keeps drafts and sends like the contract says (revision, held, idempotent send per key). */
function backend(opts: {
  loseFirstSendResponse?: boolean;
  failCreate?: () => Response | 'network' | undefined;
  /** Runs (and is awaited) when a draft create arrives, before it is answered. */
  onCreate?: () => Promise<void>;
  /** Runs (and is awaited) when a send request arrives, before it is handled. */
  onSend?: () => Promise<void>;
  /** A definite refusal of the send request (nothing recorded). */
  refuseSend?: () => Response | undefined;
  /** Updates that are made while their answers are lost, and reads that get none. */
  lose?: { updates: number; reads: number };
  /** A refusal of an attachment upload (nothing stored). */
  refuseUpload?: () => Response | undefined;
} = {}) {
  const calls: Call[] = [];
  const drafts = new Map<string, { revision: number; held: boolean; account: string; content: unknown; madeBy?: string | null }>();
  const sends = new Map<string, { op: string; draft: string; revision: number }>();
  let lost = opts.loseFirstSendResponse ?? false;
  const fetchFn = (async (input: string, init: RequestInit) => {
    if (!new URL(input).pathname.match(/^\/v1\/drafts\/./) && init.method === 'POST') await opts.onCreate?.();
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method ?? 'GET', path: url.pathname, key: headers.get('idempotency-key'), org: headers.get('x-organization-id'), body });
    const upload = drafts.get(url.pathname.match(/^\/v1\/drafts\/([^/]+)\/attachments$/)?.[1] ?? '');
    if (upload) {
      const refused = opts.refuseUpload?.();
      if (refused) return refused;
      if (Number(url.searchParams.get('base_revision')) !== upload.revision) return err(409, 'conflict');
      upload.revision += 1;
      return json(200, view(url.pathname.split('/')[3] as string));
    }
    const m = url.pathname.match(/^\/v1\/drafts(?:\/([^/]+))?(\/send)?$/);
    if (!m) return Promise.resolve(err(404, 'not_found'));
    const [, id, send] = m;
    if (!id && init.method === 'POST') {
      const f = opts.failCreate?.();
      if (f === 'network') return Promise.reject(new TypeError('network down'));
      if (f) return Promise.resolve(f);
      if (drafts.has(body.draft_id)) return Promise.resolve(err(409, 'conflict'));
      drafts.set(body.draft_id, { revision: 1, held: false, account: body.account_id, content: body.content });
      return Promise.resolve(json(201, view(body.draft_id)));
    }
    const d = id ? drafts.get(id) : undefined;
    if (!id || !d) return Promise.resolve(err(404, 'not_found'));
    if (send) {
      await opts.onSend?.();
      const refused = opts.refuseSend?.();
      if (refused) return Promise.resolve(refused);
      const key = headers.get('idempotency-key') ?? '';
      const prev = sends.get(key);
      if (prev) return Promise.resolve(prev.draft === id && prev.revision === body.draft_revision ? json(202, op(prev.op)) : err(409, 'conflict'));
      if (d.held || body.draft_revision !== d.revision) return Promise.resolve(err(409, 'conflict'));
      const o = `op-${sends.size + 1}`;
      sends.set(key, { op: o, draft: id, revision: body.draft_revision });
      d.held = true;
      if (lost) {
        lost = false;
        return Promise.reject(new TypeError('connection reset'));
      }
      return Promise.resolve(json(202, op(o)));
    }
    if (init.method === 'PATCH') {
      if (d.held) return Promise.resolve(err(409, 'conflict'));
      if (body.base_revision !== d.revision) return Promise.resolve(err(409, 'conflict'));
      d.revision += 1;
      d.content = body.content;
      d.madeBy = headers.get('idempotency-key');
      if (opts.lose?.updates) {
        opts.lose.updates -= 1;
        return Promise.reject(new TypeError('connection reset'));
      }
      return Promise.resolve(json(200, view(id)));
    }
    if (opts.lose?.reads) {
      opts.lose.reads -= 1;
      return Promise.reject(new TypeError('network down'));
    }
    const key = url.searchParams.get('save_key');
    return Promise.resolve(json(200, { ...view(id), ...(key && key === d.madeBy && !d.held ? { attachments: [] } : {}) }));
  }) as unknown as typeof fetch;
  function view(id: string) {
    const d = drafts.get(id);
    if (!d) throw new Error(`no draft ${id}`);
    return { draft_id: id, account_id: d.account, revision: d.revision, held: d.held };
  }
  const api = createApiClient({ baseUrl: BASE, fetch: fetchFn, token: () => 'twa_session' });
  return { api, calls, drafts, sends };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function err(status: number, code: string): Response {
  return json(status, { error: { code, message: 'x', retryable: code === 'provider_unavailable' || code === 'rate_limited', request_id: 'r' } });
}

function op(id: string) {
  return { operation_id: id, status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'r', send_state: 'pending_undo' };
}

describe('dispatchPendingSends', () => {
  it('creates the draft and sends it under its send key, then drops the local copy', async () => {
    const b = backend();
    const q = new Queue([draft(D1), draft(D2, { status: 'draft', sendKey: null })]);
    const out = await dispatchPendingSends(q, b.api, { organizationId: ORG });
    expect(out).toEqual([{ draftId: D1, outcome: 'sent', operation: expect.objectContaining({ operation_id: 'op-1', send_state: 'pending_undo' }) }]);
    expect(b.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /v1/drafts', `POST /v1/drafts/${D1}/send`]);
    expect(b.calls.at(0)?.body).toEqual({
      draft_id: D1, account_id: ACC,
      content: { to: ['ayşe@örnek.tr'], cc: ['b@example.test'], subject: 'Toplantı', body_text: 'Yarın 10:00' },
    });
    expect(b.calls.at(1)).toMatchObject({ key: `key-${D1}`, org: ORG, body: { draft_revision: 1, undo_window_seconds: 0 } });
    expect(b.calls.every((c) => c.org === ORG)).toBe(true);
    // The plain draft stays local and is never sent (no human Send, I-08).
    expect(q.drafts.map((d) => d.draftId)).toEqual([D2]);
    expect(b.sends.size).toBe(1);
  });

  it('P12.01: blind recipients go to the backend draft as bcc', async () => {
    const b = backend();
    const q = new Queue([draft(D1, { bcc: ['gizli@örnek.tr'] })]);
    await dispatchPendingSends(q, b.api);
    expect(b.calls.at(0)?.body).toMatchObject({
      content: { to: ['ayşe@örnek.tr'], cc: ['b@example.test'], bcc: ['gizli@örnek.tr'] },
    });
  });

  it('a lost send response is retried under the same key: one send, then the draft is gone', async () => {
    const b = backend({ loseFirstSendResponse: true });
    const q = new Queue([draft(D1)]);
    expect(await dispatchPendingSends(q, b.api)).toEqual([{ draftId: D1, outcome: 'retry' }]);
    expect(q.drafts).toHaveLength(1);
    const second = await dispatchPendingSends(q, b.api);
    expect(second).toEqual([{ draftId: D1, outcome: 'sent', operation: expect.objectContaining({ operation_id: 'op-1' }) }]);
    // Second run: the revision pinned before the first send request is replayed as is (no save, no edit).
    expect(b.calls.slice(2).map((c) => `${c.method} ${c.path}`)).toEqual([`POST /v1/drafts/${D1}/send`]);
    expect(b.calls.at(-1)?.body).toEqual({ draft_revision: 1, undo_window_seconds: 0 });
    expect(b.calls.filter((c) => c.path.endsWith('/send')).map((c) => c.key)).toEqual([`key-${D1}`, `key-${D1}`]);
    expect(b.sends.size).toBe(1);
    expect(q.drafts).toEqual([]);
  });

  it('the revision this device saved last is brought up to date before sending', async () => {
    const b = backend();
    b.drafts.set(D1, { revision: 3, held: false, account: ACC, content: { to: [], cc: [], subject: 'old', body_text: 'old' } });
    const q = new Queue([draft(D1, { provider: { revision: 3, saved: 1 } })]);
    const out = await dispatchPendingSends(q, b.api);
    expect(out.at(0)?.outcome).toBe('sent');
    const patch = b.calls.find((c) => c.method === 'PATCH');
    expect(patch?.body).toMatchObject({ base_revision: 3, content: { subject: 'Toplantı', body_text: 'Yarın 10:00' } });
    expect(b.calls.at(-1)).toMatchObject({ key: `key-${D1}`, body: { draft_revision: 4, undo_window_seconds: 0 } });
  });

  it('keeps drafts queued on network and retryable failures, reports refusals, and filters by account', async () => {
    const answers: (Response | 'network' | undefined)[] = ['network', err(503, 'provider_unavailable'), err(403, 'scope_required')];
    const b = backend({ failCreate: () => answers.shift() });
    const q = new Queue([draft(D1), draft(D2), draft(D3), draft('01900000-0000-7000-8000-0000000de004', { accountId: ACC2 })]);
    const out = await dispatchPendingSends(q, b.api, { accountId: ACC });
    expect(out).toEqual([
      { draftId: D1, outcome: 'retry' },
      { draftId: D2, outcome: 'retry', code: 'provider_unavailable' },
      { draftId: D3, outcome: 'failed', code: 'scope_required' },
    ]);
    expect(q.drafts).toHaveLength(4);
    expect(b.sends.size).toBe(0);
    expect(b.calls.every((c) => new URL(BASE).origin === BASE && c.path.startsWith('/v1/'))).toBe(true);
  });

  it('a lost send response replays under the recorded revision even after the operation failed for good', async () => {
    // P8 review r1: the backend recorded the send of revision 1, the response was lost and the operation then became
    // permanent (the draft is no longer held). The retry must replay that operation, not edit the draft to a new
    // revision (a new digest under the same key is a 409 forever).
    const b = backend({ loseFirstSendResponse: true });
    const q = new Queue([draft(D1)]);
    expect(await dispatchPendingSends(q, b.api)).toEqual([{ draftId: D1, outcome: 'retry' }]);
    const held = b.drafts.get(D1);
    if (!held) throw new Error('no backend draft');
    held.held = false;
    const second = await dispatchPendingSends(q, b.api);
    expect(second).toEqual([{ draftId: D1, outcome: 'sent', operation: expect.objectContaining({ operation_id: 'op-1' }) }]);
    expect(b.calls.some((c) => c.method === 'PATCH')).toBe(false);
    expect(b.calls.filter((c) => c.path.endsWith('/send')).map((c) => c.body)).toEqual([{ draft_revision: 1, undo_window_seconds: 0 }, { draft_revision: 1, undo_window_seconds: 0 }]);
    expect(b.sends.size).toBe(1);
    expect(q.drafts).toEqual([]);
  });

  it('a pinned revision the backend never recorded is dropped and the next run sends under a new draft ID and the same key', async () => {
    const b = backend();
    b.drafts.set(D1, { revision: 3, held: false, account: ACC, content: { to: [], cc: [], subject: 'old', body_text: 'old' } });
    const q = new Queue([draft(D1, { sendRevision: 2, provider: { revision: 2, saved: 1 } })]);
    expect(await dispatchPendingSends(q, b.api)).toEqual([{ draftId: D1, outcome: 'retry', code: 'conflict' }]);
    expect(q.drafts.at(0)).toMatchObject({ status: 'pending_send', sendKey: `key-${D1}`, sendRevision: null });
    const second = await dispatchPendingSends(q, b.api);
    expect(second.at(0)?.outcome).toBe('sent');
    expect(b.calls.at(-1)).toMatchObject({ key: `key-${D1}`, body: { draft_revision: 1, undo_window_seconds: 0 } });
    // P21 review r1: revision 3 is another editor's version
    expect(b.drafts.get(D1)).toMatchObject({ revision: 3, held: false, content: { subject: 'old' } });
    expect(b.sends.size).toBe(1);
  });
});

/** A real local store (in-memory SQLite) with one queued draft per id. */
async function realStore(ids: string[]) {
  const store = await LocalStore.open({ db: await memDb(), profile: { instanceId: BASE, organizationId: ORG }, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account(ACC));
  for (const id of ids) {
    await store.saveDraft({ draftId: id, accountId: ACC, to: ['ayşe@örnek.tr'], cc: [], subject: 'Toplantı', body: 'Yarın 10:00' });
    await store.queueSend(id);
  }
  return store;
}

describe('dispatchPendingSends against the local store (cancel races, P8 review r1)', () => {
  it('a send cancelled after the dispatcher listed it is not sent and the editable draft stays', async () => {
    const store = await realStore([D1]);
    const b = backend();
    // The user cancels right after the dispatcher read the queue (its snapshot still says pending_send).
    const racing: DraftQueue = Object.assign(Object.create(store) as LocalStore, {
      listDrafts: async (accountId?: string) => {
        const list = await store.listDrafts(accountId);
        await store.cancelSend(D1);
        return list;
      },
    });
    expect(await dispatchPendingSends(racing, b.api)).toEqual([]);
    expect(b.sends.size).toBe(0);
    expect(await store.getDraft(D1)).toMatchObject({ status: 'draft', sendKey: null });
  });

  it('a cancel while the dispatcher holds the draft is refused: one send, no restored draft deleted', async () => {
    const store = await realStore([D1]);
    let cancel: unknown = 'not tried';
    const b = backend({
      onCreate: async () => {
        cancel = await store.cancelSend(D1).then(() => 'cancelled', (e: unknown) => (e as Error).message);
      },
    });
    const out = await dispatchPendingSends(store, b.api);
    expect(cancel).toBe('draft: not_editable');
    expect(out).toEqual([{ draftId: D1, outcome: 'sent', operation: expect.objectContaining({ operation_id: 'op-1' }) }]);
    expect(b.sends.size).toBe(1);
    expect(await store.getDraft(D1)).toMatchObject({ status: 'sending', operationId: 'op-1' });
  });

  it('after a failed dispatch the claim is released and the user can cancel again', async () => {
    const store = await realStore([D1]);
    const b = backend({ failCreate: () => err(503, 'provider_unavailable') });
    expect(await dispatchPendingSends(store, b.api)).toEqual([{ draftId: D1, outcome: 'retry', code: 'provider_unavailable' }]);
    expect(await store.cancelSend(D1)).toMatchObject({ status: 'draft', sendKey: null });
    expect(b.sends.size).toBe(0);
  });
});

describe('a send request that may have reached the backend cannot be cancelled locally (P8 review r2)', () => {
  it('after a lost send response the claim ends but the local cancel is refused; the next run replays the send', async () => {
    const store = await realStore([D1]);
    const b = backend({ loseFirstSendResponse: true });
    expect(await dispatchPendingSends(store, b.api)).toEqual([{ draftId: D1, outcome: 'retry' }]);
    expect(b.sends.size).toBe(1);
    await expect(store.cancelSend(D1)).rejects.toThrow('draft: not_editable');
    expect(await store.getDraft(D1)).toMatchObject({ status: 'pending_send', sendKey: expect.any(String) });
    const second = await dispatchPendingSends(store, b.api);
    expect(second).toEqual([{ draftId: D1, outcome: 'sent', operation: expect.objectContaining({ operation_id: 'op-1' }) }]);
    expect(b.sends.size).toBe(1);
  });

  it('a send request that outlasts the claim still refuses a local cancel', async () => {
    const store = await realStore([D1]);
    let cancel: unknown = 'not tried';
    const late = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const b = backend({
      onSend: async () => {
        cancel = await store.cancelSend(D1, late).then(() => 'cancelled', (e: unknown) => (e as Error).message);
      },
    });
    const out = await dispatchPendingSends(store, b.api);
    expect(cancel).toBe('draft: not_editable');
    expect(out.at(0)?.outcome).toBe('sent');
    expect(await store.getDraft(D1)).toMatchObject({ status: 'sending', operationId: 'op-1' });
  });

  it('a definite refusal of the send request is a failed send the user can edit as a new draft (P21.06)', async () => {
    const store = await realStore([D1]);
    const b = backend({ refuseSend: () => err(403, 'scope_required') });
    expect(await dispatchPendingSends(store, b.api)).toEqual([{ draftId: D1, outcome: 'failed', code: 'scope_required' }]);
    expect(await store.getDraft(D1)).toMatchObject({ status: 'failed', resultCode: 'scope_required' });
    expect(await dispatchPendingSends(store, b.api)).toEqual([]);
    const again = await store.reopenSend(D1);
    expect(again).toMatchObject({ status: 'draft', sendKey: null, subject: 'Toplantı', body: 'Yarın 10:00' });
    expect(again.draftId).not.toBe(D1);
    expect(await store.getDraft(D1)).toBeNull();
    expect(b.sends.size).toBe(0);
  });
});

describe('what became of a send (P21.06)', () => {
  const answer = (state: SendState, resultCode: string | null = null, operationId = 'op-1') => ({ operationId, state, resultCode });
  /** The local draft after the backend took the send and then said this. */
  async function after(...answers: ReturnType<typeof answer>[]) {
    const store = await realStore([D1]);
    await dispatchPendingSends(store, backend().api);
    for (const a of answers) await store.settleSend(D1, a);
    return store.getDraft(D1);
  }

  it.each<[SendState, string | null, string | null]>([
    ['scheduled', null, 'sending'], ['pending_undo', null, 'sending'], ['submitting', null, 'sending'], ['retry_wait', 'transient', 'sending'],
    ['accepted', null, null], ['sent_reconciled', null, null],
    ['permanent', 'permission_denied', 'failed'], ['provider_draft', 'draft_changed', 'failed'], ['unknown_outcome', 'ambiguous_submission', 'unknown'],
    ['cancelled', 'plan_downgraded', 'failed'], ['cancelled', 'credentials_revoked', 'failed'], ['cancelled', 'account_disconnected', 'failed'],
    ['cancelled', null, 'draft'], ['cancelled', 'transient', 'draft'],
  ])('%s (%s) → %s', async (state, code, status) => {
    const d = await after(answer(state, code));
    expect(d?.status ?? null).toBe(status);
    if (status === 'failed' || status === 'unknown') expect(d?.resultCode).toBe(code);
    if (status === 'draft') expect(d).toMatchObject({ sendKey: null, operationId: null, sendRevision: null, body: 'Yarın 10:00' });
  });

  it('only its Sent copy settles an uncertain send, and another operation settles nothing', async () => {
    expect(await after(answer('unknown_outcome'), answer('permanent'), answer('cancelled'))).toMatchObject({ status: 'unknown' });
    expect(await after(answer('unknown_outcome'), answer('sent_reconciled'))).toBeNull();
    expect(await after(answer('accepted', null, 'op-9'))).toMatchObject({ status: 'sending' });
  });

  it('a refusal of a replayed request leaves the send uncertain, never failed', async () => {
    const store = await realStore([D1]);
    let refuse = false;
    const b = backend({ loseFirstSendResponse: true, refuseSend: () => (refuse ? err(403, 'scope_required') : undefined) });
    await dispatchPendingSends(store, b.api);
    refuse = true;
    await dispatchPendingSends(store, b.api);
    expect(await store.getDraft(D1)).toMatchObject({ status: 'unknown', resultCode: 'scope_required' });
    expect(await dispatchPendingSends(store, b.api)).toEqual([]);
  });

  it('a session that is over keeps the send queued', async () => {
    const store = await realStore([D1]);
    await dispatchPendingSends(store, backend({ failCreate: () => err(401, 'unauthorized') }).api);
    expect(await store.getDraft(D1)).toMatchObject({ status: 'pending_send', waiting: true });
  });

  it('a new draft from a failed send uploads its files again; a send in any other state is not reopened or dismissed', async () => {
    const store = await realStore([]);
    const file = { key: 'k1', name: 'rapor.pdf', type: 'application/pdf', size: 3, data: 'YWJj', part: { id: '2', revision: 2 } };
    await store.saveDraft({ draftId: D1, accountId: ACC, to: ['ayşe@örnek.tr'], cc: [], subject: 'Rapor', body: 'Ekte', attachments: [file] });
    const { sendKey } = await store.queueSend(D1);
    await expect(store.reopenSend(D1)).rejects.toThrow('draft: not_editable');
    await store.dismissSend(D1);
    expect(await store.getDraft(D1)).not.toBeNull();
    await store.claimSend(D1, sendKey as string);
    await store.failSend(D1, sendKey as string, 'bad_request');
    await expect(store.cancelSend(D1)).rejects.toThrow('draft: not_editable');
    await expect(store.queueSend(D1)).rejects.toThrow('draft: not_editable');
    const again = await store.reopenSend(D1);
    const { part: _part, ...bytes } = file;
    void _part;
    expect(again.attachments).toEqual([bytes]);
    expect(again.provider).toBeUndefined();
    expect((await store.queueSend(again.draftId)).sendKey).not.toBe(sendKey);
  });
});

describe('a send never writes over a version this device did not save (P21 review r1)', () => {
  const other = { to: [], cc: [], subject: 'agent', body_text: 'changed elsewhere' };

  it.each([
    ['this device saved revision 3, another editor revision 4', 3, 4],
    ['this device never saved it, the backend is past the first revision', null, 2],
  ])('%s: the text goes out under a new draft ID', async (_name, known, now) => {
    const store = await realStore([D1]);
    if (known !== null) await store.recordDraftProvider(D1, { revision: known, saved: 0 });
    const b = backend();
    b.drafts.set(D1, { revision: now, held: false, account: ACC, content: other });
    const out = await dispatchPendingSends(store, b.api);
    expect(out).toEqual([{ draftId: expect.not.stringMatching(D1), outcome: 'sent', operation: expect.anything() }]);
    expect(b.drafts.get(D1)).toEqual({ revision: now, held: false, account: ACC, content: other });
    const id = out.at(0)?.draftId as string;
    expect(b.drafts.get(id)?.content).toMatchObject({ subject: 'Toplantı', body_text: 'Yarın 10:00' });
    expect((await store.listDrafts()).map((d) => [d.draftId, d.status])).toEqual([[id, 'sending']]);
    expect(b.sends.size).toBe(1);
  });

  it('an editor that saves between the save and the send request: the next run sends under a new ID', async () => {
    const store = await realStore([D1]);
    let raced = false;
    const b = backend({
      onSend: async () => {
        const d = b.drafts.get(D1);
        if (raced || !d) return;
        raced = true;
        Object.assign(d, { revision: d.revision + 1, content: other });
      },
    });
    expect(await dispatchPendingSends(store, b.api)).toEqual([{ draftId: D1, outcome: 'retry', code: 'conflict' }]);
    expect((await dispatchPendingSends(store, b.api)).at(0)?.outcome).toBe('sent');
    expect(b.drafts.get(D1)).toMatchObject({ revision: 2, held: false, content: other });
    expect(b.sends.size).toBe(1);
  });

  it('a draft a send of someone else holds is refused once, not tried forever', async () => {
    const store = await realStore([D1]);
    const b = backend();
    b.drafts.set(D1, { revision: 1, held: true, account: ACC, content: other });
    expect(await dispatchPendingSends(store, b.api)).toEqual([{ draftId: D1, outcome: 'failed', code: 'conflict' }]);
    expect(b.sends.size).toBe(0);
  });

  it('a provider copy that is gone does not stop the send', async () => {
    const store = await realStore([D1]);
    await store.recordDraftProvider(D1, { revision: 3, saved: 0 });
    const b = backend();
    expect((await dispatchPendingSends(store, b.api)).at(0)?.outcome).toBe('sent');
    expect(b.sends.size).toBe(1);
  });

  it('its own save that stopped half way is no other version: the next run goes on from it', async () => {
    const store = await realStore([]);
    const file = { key: 'k1', name: 'rapor.pdf', type: 'application/pdf', size: 3, data: 'YWJj' };
    await store.saveDraft({ draftId: D1, accountId: ACC, to: ['ayşe@örnek.tr'], cc: [], subject: 'Rapor', body: 'Ekte', attachments: [file, { ...file, key: 'k2' }] });
    await store.queueSend(D1);
    const uploads = [undefined, err(503, 'provider_unavailable')];
    const b = backend({ refuseUpload: () => uploads.shift() });
    expect(await dispatchPendingSends(store, b.api)).toEqual([{ draftId: D1, outcome: 'retry', code: 'provider_unavailable' }]);
    expect(b.drafts.get(D1)?.revision).toBe(2);
    expect((await dispatchPendingSends(store, b.api)).at(0)).toMatchObject({ draftId: D1, outcome: 'sent' });
    expect(b.drafts.size).toBe(1);
  });
});

describe('a lost answer to the update before a send (P21.15)', () => {
  const lostUpdate = async (reads: number) => {
    const lose = { updates: 1, reads };
    const b = backend({ lose });
    b.drafts.set(D1, { revision: 3, held: false, account: ACC, content: 'eski' });
    const q = new Queue([draft(D1, { provider: { revision: 3, saved: 1 }, edit: 2 })]);
    return { b, q };
  };

  it('is settled at once: one draft, one send', async () => {
    const { b, q } = await lostUpdate(0);
    expect(await dispatchPendingSends(q, b.api)).toMatchObject([{ draftId: D1, outcome: 'sent' }]);
    expect([...b.drafts.keys()]).toEqual([D1]);
    expect([...b.sends.values()]).toEqual([{ op: 'op-1', draft: D1, revision: 4 }]);
  });

  it('is settled by the next run: the send keeps its draft and no copy stays in Drafts', async () => {
    const { b, q } = await lostUpdate(1);
    expect(await dispatchPendingSends(q, b.api)).toMatchObject([{ draftId: D1, outcome: 'retry' }]);
    expect(q.drafts[0]?.provider).toMatchObject({ revision: 3, lostSaves: [{}] });
    expect(await dispatchPendingSends(q, b.api)).toMatchObject([{ draftId: D1, outcome: 'sent' }]);
    expect([...b.drafts.keys()]).toEqual([D1]);
    expect(b.sends.size).toBe(1);
  });

  it('a version another editor saved meanwhile still stays, and the send moves on', async () => {
    const { b, q } = await lostUpdate(1);
    await dispatchPendingSends(q, b.api);
    Object.assign(b.drafts.get(D1) ?? {}, { revision: 5, content: 'başka', madeBy: 'another device' });
    const [sent] = await dispatchPendingSends(q, b.api);
    expect(sent).toMatchObject({ outcome: 'sent' });
    expect(sent?.draftId).not.toBe(D1);
    expect(b.drafts.get(D1)).toMatchObject({ revision: 5, content: 'başka' });
  });
});

describe("a send waits for this device's own save of the draft (P21 review r1)", () => {
  it('Send pressed while the autosave is on its way goes out after it, from the revision it reached', async () => {
    const store = await realStore([D1]);
    const b = backend();
    b.drafts.set(D1, { revision: 1, held: false, account: ACC, content: {} });
    const open = new OpenDrafts();
    let finish = () => {};
    void open.exclusive(D1, async () => {
      await new Promise<void>((r) => { finish = r; });
      Object.assign(b.drafts.get(D1) as object, { revision: 2 });
      await store.recordDraftProvider(D1, { revision: 2, saved: 1 });
    });
    const run = dispatchPendingSends(store, b.api, { open });
    await new Promise((r) => setTimeout(r, 20));
    expect(b.calls).toEqual([]);
    finish();
    expect(await run).toMatchObject([{ draftId: D1, outcome: 'sent' }]);
    expect(b.drafts.get(D1)).toMatchObject({ revision: 3, content: { subject: 'Toplantı' } });
    expect(b.sends.size).toBe(1);
  });

  it('a cancel while it waits takes the send back', async () => {
    const store = await realStore([D1]);
    const b = backend();
    const open = new OpenDrafts();
    let finish = () => {};
    void open.exclusive(D1, () => new Promise<void>((r) => { finish = r; }));
    const run = dispatchPendingSends(store, b.api, { open });
    await new Promise((r) => setTimeout(r, 20));
    await store.cancelSend(D1);
    finish();
    expect(await run).toEqual([]);
    expect(b.calls).toEqual([]);
  });

  it('a conflict that save found sends under a new ID', async () => {
    const store = await realStore([D1]);
    await store.recordDraftProvider(D1, { revision: 1, saved: 0, conflict: true });
    const b = backend();
    b.drafts.set(D1, { revision: 2, held: false, account: ACC, content: 'other' });
    expect((await dispatchPendingSends(store, b.api)).at(0)?.outcome).toBe('sent');
    expect(b.drafts.get(D1)).toMatchObject({ revision: 2, held: false, content: 'other' });
  });
});

describe('a claim left by a closed or crashed app does not hold the queued send after a restart (P6 review r1)', () => {
  async function reopened(dieAfterPin: boolean) {
    const db = await memDb();
    const keyStore = new MemoryKeyStore();
    const profile = { instanceId: BASE, organizationId: ORG };
    const first = await LocalStore.open({ db, profile, keyStore });
    await first.upsertAccount(account(ACC));
    await first.saveDraft({ draftId: D1, accountId: ACC, to: ['ayşe@örnek.tr'], cc: [], subject: 'Teklif: çğıöşü', body: 'Çevrimdışı yazıldı' });
    const { sendKey } = await first.queueSend(D1);
    // the dispatcher of the first session claims the send and dies before releasing it (app closed mid-request)
    expect(await first.claimSend(D1, sendKey as string)).not.toBeNull();
    if (dieAfterPin) expect(await first.pinSendRevision(D1, sendKey as string, 1)).toBe(1);
    return { store: await LocalStore.open({ db, profile, keyStore }), sendKey: sendKey as string };
  }

  it('the next run right after the restart sends it once under its unchanged key', async () => {
    const { store, sendKey } = await reopened(false);
    const b = backend();
    const out = await dispatchPendingSends(store, b.api);
    expect(out).toEqual([{ draftId: D1, outcome: 'sent', operation: expect.objectContaining({ operation_id: 'op-1' }) }]);
    expect(b.calls.filter((c) => c.key === sendKey)).toHaveLength(1);
    expect(b.sends.size).toBe(1);
    expect(await store.getDraft(D1)).toMatchObject({ status: 'sending', operationId: 'op-1' });
  });

  it('a send that may have left before the crash stays uncancellable and is replayed with its pinned revision', async () => {
    const { store, sendKey } = await reopened(true);
    await expect(store.cancelSend(D1)).rejects.toThrow('draft: not_editable');
    const b = backend();
    b.drafts.set(D1, { revision: 1, held: false, account: ACC, content: {} }); // the create reached the backend
    const out = await dispatchPendingSends(store, b.api);
    expect(out.at(0)?.outcome).toBe('sent');
    expect(b.calls.at(-1)).toMatchObject({ key: sendKey, body: { draft_revision: 1, undo_window_seconds: 0 } });
    expect(b.sends.size).toBe(1);
  });
});
