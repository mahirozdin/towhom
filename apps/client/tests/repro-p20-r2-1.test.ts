// SPDX-License-Identifier: AGPL-3.0-only
// Referee repro of P20-R2-1: the remembered silence of GET /health turns a write of a really offline device into a
// "maybe applied" one, so its undo moves a JMAP message out of its second folder. Green on the phase base f2ce8f00.
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import { SyncEngine } from '../src/sync/engine';
import { OutboxDispatcher } from '../src/sync/outbox';
import { createBackendClient, resolveBackend } from '../src/sync/network';
import { memDb } from './store-support';
import { FakeBackend, rng } from './sync-support';

const ACC = 'acc-1';
const NOW = '2026-12-09T10:00:00.000Z';
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  ['the server took a write while /health stayed silent, then the connection is lost', true],
  ['control: the connection is lost from the start', false],
])('undo of an archive that never left the device keeps both folders: %s', async (_l, near) => {
  const b = new FakeBackend(ACC, rng(11));
  const inbox = b.addFolder('Gelen Kutusu', 'inbox').folder_id;
  b.addFolder('Arşiv', 'archive');
  const work = b.addFolder('İş').folder_id;
  const first = b.createMessage(Date.parse(NOW) - 120_000, [inbox]).message_id;
  const m = b.createMessage(Date.parse(NOW) - 60_000, [inbox, work]).message_id;
  const both = [inbox, work].sort();
  const store = await LocalStore.open({ db: await memDb(), profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
  await new SyncEngine({ api: b, store }).sync(ACC);

  let t = Date.parse(NOW);
  let net: 'silent health' | 'dead' | 'up' = near ? 'silent health' : 'dead';
  const reached: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (net === 'dead') throw new TypeError('Failed to fetch'); // ERR_INTERNET_DISCONNECTED: never leaves the device
    if (new URL(String(input)).pathname === '/health') {
      return net === 'up' ? new Response('{}') : new Promise<Response>(() => {});
    }
    const body = JSON.parse(String(init?.body));
    reached.push(body.action);
    return new Response(JSON.stringify(await b.createAction({ idempotencyKey: new Headers(init?.headers).get('Idempotency-Key') ?? '', body })), { status: 202 });
  }) as typeof fetch;
  const client = createBackendClient(resolveBackend('https://mail.example.org', 'https://mail.example.org'), { fetch: fetchFn });
  const outbox = new OutboxDispatcher({ api: { createAction: (o) => client.createAction(o), getOperation: (o) => b.getOperation(o) }, store, now: () => new Date(t) });

  vi.stubGlobal('navigator', { onLine: false });
  if (near) {
    await store.enqueueAction({ actionId: uuid(1), accountId: ACC, kind: 'archive', messageIds: [first] }, NOW);
    await outbox.flush();
    expect(reached).toEqual(['archive']);
  }
  net = 'dead';
  await store.enqueueAction({ actionId: uuid(2), accountId: ACC, kind: 'archive', messageIds: [m] }, NOW);
  await outbox.flush();
  const undo = await store.undoAction({ actionId: uuid(2), accountId: ACC, kind: 'archive', prior: [{ messageId: m, seen: false, flagged: false, folderIds: both }] }, NOW);

  net = 'up';
  vi.stubGlobal('navigator', { onLine: true });
  for (let i = 0; i < 3; i++) { t += 300_000; await outbox.flush(); }
  expect({ undo: undo.outcome, reached, folders: b.messages.get(m)?.folder_ids.slice().sort() })
    .toEqual({ undo: 'cancelled', reached: near ? ['archive'] : [], folders: both });
}, 15_000);
