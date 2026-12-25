// SPDX-License-Identifier: AGPL-3.0-only
// The fake provider behind the backend API for the offline e2e (P6.10). The unit tests' FakeBackend (change feed,
// snapshot, idempotent POST /v1/actions, operations) answers the browser's /v1/* requests through Playwright request
// routing, so the page's real network layer, CSP and generated client are exercised. `online = false` makes every
// request fail as a dropped connection before it arrives; `loseNextActionResponse` lets the next action reach the
// backend and be applied, then drops the response (the client cannot know it arrived). Drafts and sends (P8.16,
// P8 review r1): POST/GET/PATCH /v1/drafts and POST /v1/drafts/{id}/send keep the drafts and record every send
// request once per Idempotency-Key (a replay returns the first operation). P12.09 (E01 journeys): message bodies through
// the stream endpoints — GET …/stream-grant (target=body) issues a grant bound to the message, GET …/body serves the
// text set in `bodies` only for that grant.
import type { Route } from '@playwright/test';
import { ApiError, type MailActionRequest } from '../src/generated/api';
import { FakeBackend, rng } from '../tests/sync-support';

export class E2EBackend {
  readonly b: FakeBackend;
  readonly inbox: string;
  readonly archive: string;
  online = true;
  loseNextActionResponse = false;
  /** Requests that reached the backend, by path (no query). */
  readonly hits: string[] = [];
  /** Drafts the backend holds (content is not kept). */
  readonly drafts = new Map<string, { account_id: string; revision: number; held: boolean }>();
  /** Recorded sends, one per Idempotency-Key. */
  readonly sends: { draftId: string; key: string; revision: number; operation: string }[] = [];
  /** Plain-text bodies served through the stream endpoints, by message ID. */
  readonly bodies = new Map<string, string>();

  constructor(accountId: string) {
    this.b = new FakeBackend(accountId, rng(7));
    this.inbox = this.b.addFolder('Gelen Kutusu', 'inbox').folder_id;
    this.archive = this.b.addFolder('Arşiv', 'archive').folder_id;
    this.b.addFolder('Çöp Kutusu', 'trash');
    const t0 = Date.parse('2026-12-08T09:00:00Z');
    for (let i = 0; i < 3; i++) this.b.createMessage(t0 + i * 60_000, [this.inbox]);
  }

  readonly handle = async (route: Route): Promise<void> => {
    if (!this.online) return route.abort('internetdisconnected');
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^.*?(?=\/v1\/)/, '');
    this.hits.push(path);
    const q = (k: string) => url.searchParams.get(k) ?? undefined;
    const num = (k: string) => (q(k) === undefined ? {} : { limit: Number(q(k)) });
    const reply = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });
    try {
      let m: RegExpExecArray | null;
      if (req.method() === 'GET' && (m = /^\/v1\/accounts\/([^/]+)\/snapshot$/.exec(path))) {
        const page = q('page_token');
        return reply(200, await this.b.getAccountSnapshot({ accountId: decodeURIComponent(m[1] as string), ...num('limit'), ...(page === undefined ? {} : { pageToken: page }) }));
      }
      if (req.method() === 'GET' && (m = /^\/v1\/accounts\/([^/]+)\/changes$/.exec(path))) {
        return reply(200, await this.b.getAccountChanges({ accountId: decodeURIComponent(m[1] as string), cursor: q('cursor') ?? '', ...num('limit') }));
      }
      if (req.method() === 'GET' && (m = /^\/v1\/operations\/([^/]+)$/.exec(path))) {
        const operationId = decodeURIComponent(m[1] as string);
        // P21.06: the provider has accepted a send by the time the client asks for it
        if (this.sends.some((x) => x.operation === operationId)) return reply(200, { ...sendOp(operationId), send_state: 'accepted' });
        return reply(200, await this.b.getOperation({ operationId }));
      }
      if (req.method() === 'GET' && (m = /^\/v1\/accounts\/([^/]+)\/messages\/([^/]+)\/(stream-grant|body)$/.exec(path))) {
        const id = decodeURIComponent(m[2] as string);
        const text = this.bodies.get(id);
        if (text === undefined) return reply(404, err('not_found', false));
        const grant = `grant-${id}`;
        if (m[3] === 'stream-grant') {
          if (q('target') !== 'body') return reply(400, err('bad_request', false));
          return reply(200, { grant, url: `${path.replace(/stream-grant$/, 'body')}?grant=${grant}`, expires_at: '2099-01-01T00:00:00Z' });
        }
        if (q('grant') !== grant) return reply(403, err('forbidden', false));
        return reply(200, { kind: 'text', content: text, simplified: false, remote_images: 0, inline: [] });
      }
      if (req.method() === 'POST' && path === '/v1/actions') {
        const key = req.headers()['idempotency-key'];
        if (!key) return reply(400, err('bad_request', false));
        const op = await this.b.createAction({ idempotencyKey: key, body: req.postDataJSON() as MailActionRequest });
        if (this.loseNextActionResponse) {
          this.loseNextActionResponse = false;
          return route.abort('connectionreset');
        }
        return reply(202, op);
      }
      if (req.method() === 'POST' && path === '/v1/drafts') {
        const body = req.postDataJSON() as { draft_id: string; account_id: string };
        if (this.drafts.has(body.draft_id)) return reply(409, err('conflict', false));
        this.drafts.set(body.draft_id, { account_id: body.account_id, revision: 1, held: false });
        return reply(201, this.draftView(body.draft_id));
      }
      if ((m = /^\/v1\/drafts\/([^/]+)(\/send)?$/.exec(path))) {
        const id = decodeURIComponent(m[1] as string);
        const d = this.drafts.get(id);
        if (!d) return reply(404, err('not_found', false));
        if (req.method() === 'GET' && !m[2]) return reply(200, this.draftView(id));
        if (req.method() === 'PATCH' && !m[2]) {
          if (d.held) return reply(409, err('conflict', false));
          d.revision += 1;
          return reply(200, this.draftView(id));
        }
        if (req.method() === 'POST' && m[2]) {
          const key = req.headers()['idempotency-key'] ?? '';
          const revision = (req.postDataJSON() as { draft_revision: number }).draft_revision;
          const prev = this.sends.find((x) => x.key === key);
          if (prev) return prev.draftId === id && prev.revision === revision ? reply(202, sendOp(prev.operation)) : reply(409, err('conflict', false));
          if (d.held || revision !== d.revision) return reply(409, err('conflict', false));
          d.held = true;
          const operation = `op-send-${this.sends.length + 1}`;
          this.sends.push({ draftId: id, key, revision, operation });
          return reply(202, sendOp(operation));
        }
      }
      return reply(404, err('not_found', false));
    } catch (e) {
      if (e instanceof ApiError) return reply(e.status, err(e.code, e.retryable));
      return reply(500, err('internal', true));
    }
  };

  private draftView(id: string) {
    const d = this.drafts.get(id) as { account_id: string; revision: number; held: boolean };
    return { draft_id: id, account_id: d.account_id, revision: d.revision, held: d.held };
  }

  /** Folder IDs of a message at the provider. */
  foldersOf(messageId: string): string[] {
    return [...(this.b.messages.get(messageId)?.folder_ids ?? [])];
  }
}

const sendOp = (operation: string) => ({
  operation_id: operation, status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'req_e2e', send_state: 'pending_undo',
});

const err = (code: string, retryable: boolean) => ({ error: { code, message: code, retryable, request_id: 'req_e2e' } });
