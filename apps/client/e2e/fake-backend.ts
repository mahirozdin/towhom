// SPDX-License-Identifier: AGPL-3.0-only
// The fake provider behind the backend API for the offline e2e (P6.10). The unit tests' FakeBackend (change feed,
// snapshot, idempotent POST /v1/actions, operations) answers the browser's /v1/* requests through Playwright request
// routing, so the page's real network layer, CSP and generated client are exercised. `online = false` makes every
// request fail as a dropped connection before it arrives; `loseNextActionResponse` lets the next action reach the
// backend and be applied, then drops the response (the client cannot know it arrived).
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
        return reply(200, await this.b.getOperation({ operationId: decodeURIComponent(m[1] as string) }));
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
      return reply(404, err('not_found', false));
    } catch (e) {
      if (e instanceof ApiError) return reply(e.status, err(e.code, e.retryable));
      return reply(500, err('internal', true));
    }
  };

  /** Folder IDs of a message at the provider. */
  foldersOf(messageId: string): string[] {
    return [...(this.b.messages.get(messageId)?.folder_ids ?? [])];
  }
}

const err = (code: string, retryable: boolean) => ({ error: { code, message: code, retryable, request_id: 'req_e2e' } });
