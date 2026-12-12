// SPDX-License-Identifier: AGPL-3.0-only
// P8.16 acceptance (client half): queued sends (`pending_send`, one send key) reach the backend only through the
// generated client (I-03). Expected behaviour from docs/architecture/sync.md (drafts, send chain) and
// contracts/openapi.yaml: the draft is created with its local ID and plain-text content, then sent with the draft's
// send key as Idempotency-Key and the revision the backend returned; a draft the backend already holds (an earlier
// dispatch got that far) is read back and brought up to date unless a send holds it; a lost send response replays
// under the same key (one send at the backend); accepted removes the local draft; network failures and retryable
// errors keep it queued with the same key; other refusals keep it queued and report the code; plain drafts and
// other accounts are never sent (I-08).
import { describe, expect, it } from 'vitest';
import { createApiClient } from '../src/generated/api';
import type { LocalDraft } from '../src/store/drafts';
import { dispatchPendingSends } from '../src/sync/drafts';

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
  deleteDraft(id: string) {
    this.drafts = this.drafts.filter((d) => d.draftId !== id);
    return Promise.resolve();
  }
}

interface Call { method: string; path: string; key: string | null; org: string | null; body: unknown }

/** A backend that keeps drafts and sends like the contract says (revision, held, idempotent send per key). */
function backend(opts: { loseFirstSendResponse?: boolean; failCreate?: () => Response | 'network' | undefined } = {}) {
  const calls: Call[] = [];
  const drafts = new Map<string, { revision: number; held: boolean; account: string; content: unknown }>();
  const sends = new Map<string, { op: string; draft: string; revision: number }>();
  let lost = opts.loseFirstSendResponse ?? false;
  const fetchFn = ((input: string, init: RequestInit) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? 'GET', path: url.pathname, key: headers.get('idempotency-key'), org: headers.get('x-organization-id'), body });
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
      return Promise.resolve(json(200, view(id)));
    }
    return Promise.resolve(json(200, view(id)));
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
    expect(b.calls.at(1)).toMatchObject({ key: `key-${D1}`, org: ORG, body: { draft_revision: 1 } });
    expect(b.calls.every((c) => c.org === ORG)).toBe(true);
    // The plain draft stays local and is never sent (no human Send, I-08).
    expect(q.drafts.map((d) => d.draftId)).toEqual([D2]);
    expect(b.sends.size).toBe(1);
  });

  it('a lost send response is retried under the same key: one send, then the draft is gone', async () => {
    const b = backend({ loseFirstSendResponse: true });
    const q = new Queue([draft(D1)]);
    expect(await dispatchPendingSends(q, b.api)).toEqual([{ draftId: D1, outcome: 'retry' }]);
    expect(q.drafts).toHaveLength(1);
    const second = await dispatchPendingSends(q, b.api);
    expect(second).toEqual([{ draftId: D1, outcome: 'sent', operation: expect.objectContaining({ operation_id: 'op-1' }) }]);
    // Second run: create → 409, read back (held, revision 1), no edit of a held draft, send replays.
    expect(b.calls.slice(2).map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /v1/drafts', `GET /v1/drafts/${D1}`, `POST /v1/drafts/${D1}/send`,
    ]);
    expect(b.calls.filter((c) => c.path.endsWith('/send')).map((c) => c.key)).toEqual([`key-${D1}`, `key-${D1}`]);
    expect(b.sends.size).toBe(1);
    expect(q.drafts).toEqual([]);
  });

  it('a draft the backend already holds unsent is brought up to date before sending', async () => {
    const b = backend();
    b.drafts.set(D1, { revision: 3, held: false, account: ACC, content: { to: [], cc: [], subject: 'old', body_text: 'old' } });
    const q = new Queue([draft(D1)]);
    const out = await dispatchPendingSends(q, b.api);
    expect(out.at(0)?.outcome).toBe('sent');
    const patch = b.calls.find((c) => c.method === 'PATCH');
    expect(patch?.body).toMatchObject({ base_revision: 3, content: { subject: 'Toplantı', body_text: 'Yarın 10:00' } });
    expect(b.calls.at(-1)).toMatchObject({ key: `key-${D1}`, body: { draft_revision: 4 } });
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
});
