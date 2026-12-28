// SPDX-License-Identifier: AGPL-3.0-only
// P11.09 acceptance, unit layer — offline scope and sync health (UX-13; blueprint §6.4, ADR-0002; docs/architecture/
// client.md "Local storage and offline"). Expected (from the docs, not from the code):
//   * scope choices are 7 / 30 / 90 / 365 days or full, per mailbox; default 30 days on web/mobile, 90 on desktop;
//   * narrowing the scope purges local data only: bodies (and their search text) of older messages leave this device in
//     one step, the message metadata stays listed, nothing is queued for the server or the provider; widening or the
//     same scope removes nothing; a body outside the scope is not kept when it is opened; the window moves with time;
//   * sync health: a run without any response says offline, a 5xx says the server is unavailable, 401 says signed
//     out; the last successful sync time survives a failed run and a restart (it is in the store);
//   * the view model: offline beats everything; a provider outage is the mailbox's `degraded` state; rolled-back
//     actions need attention with a reason; waiting / retrying / confirming / queued sends are counted; the last sync
//     shown is the stalest mailbox's (a mailbox never synced → never); disabled mailboxes are left out.
import { describe, expect, it } from 'vitest';
import { ApiError, type CreateActionOptions, type GetAccountChangesOptions, type GetAccountSnapshotOptions, type GetOperationOptions } from '../src/generated/api';
import { buildSyncHealth, relativeTime, rollbackReason } from '../src/features/mail/syncHealth';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { LocalDraft } from '../src/store/drafts';
import type { MailboxAccount } from '../src/store/importance';
import {
  OFFLINE_SCOPES, defaultOfflineScope, isNarrower, scopeCutoff, type SyncHealthRecord,
} from '../src/store/offlineScope';
import type { LocalAction, LocalActionState } from '../src/store/outboxApply';
import { SessionUnavailableError } from '../src/sync/network';
import { MailRuntime, classifySyncError, type RuntimeHealth, type RuntimeStoreCaller } from '../src/sync/runtime';
import { account, folder, memDb, message } from './store-support';
import { FakeBackend, rng } from './sync-support';

const NOW = '2026-12-09T12:00:00.000Z';
const daysAgo = (d: number) => new Date(Date.parse(NOW) - d * 86_400_000).toISOString();

async function open() {
  const store = await LocalStore.open({ db: await memDb(), profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc-a'));
  await store.upsertAccount(account('acc-b'));
  await store.upsertFolders('acc-a', [folder('a-in', 'Gelen Kutusu', 'inbox')]);
  await store.upsertFolders('acc-b', [folder('b-in', 'INBOX', 'inbox')]);
  // acc-a: 2, 20, 45, 200 and 400 days old; acc-b: 100 days old. Every one has a cached body.
  const ages: [string, string, number][] = [['a2', 'acc-a', 2], ['a20', 'acc-a', 20], ['a45', 'acc-a', 45], ['a200', 'acc-a', 200], ['a400', 'acc-a', 400], ['b100', 'acc-b', 100]];
  for (const [id, acc, age] of ages) {
    await store.upsertMessages(acc, [message(id, daysAgo(age), [acc === 'acc-a' ? 'a-in' : 'b-in'])]);
    await store.putEnvelope(id, { sender: 'Ayşe <ayse@ornek.com.tr>', subject: `Konu ${id}`, snippet: '' });
  }
  return store;
}

const ids = (xs: { messageId: string }[]) => xs.map((m) => m.messageId).sort();

describe('offline cache scope (P11.09, §6.4)', () => {
  it('offers 7 / 30 / 90 / 365 days or full; defaults 30 days web/mobile and 90 days desktop', () => {
    expect([...OFFLINE_SCOPES]).toEqual([7, 30, 90, 365, 'full']);
    expect(defaultOfflineScope({ tray: false })).toBe(30);
    expect(defaultOfflineScope({ tray: true })).toBe(90);
    expect(scopeCutoff('full', new Date(NOW))).toBeNull();
    expect(scopeCutoff(30, new Date(NOW))).toBe('2026-11-09T12:00:00.000Z');
    expect(isNarrower(7, 30)).toBe(true);
    expect(isNarrower(365, 'full')).toBe(true);
    expect(isNarrower('full', 7)).toBe(false);
    expect(isNarrower(90, 90)).toBe(false);
    expect(isNarrower(90, 30)).toBe(false);
  });

  it('keeps only bodies inside the scope; a mailbox without a choice follows the surface default', async () => {
    const store = await open();
    // before the surface states its default nothing is dropped (a caller that never chose keeps the pre-P11.09 cache)
    expect((await store.listOfflineScopes()).map((s) => s.scope)).toEqual(['full', 'full']);
    await store.setOfflineScopeDefault(30);
    expect((await store.listOfflineScopes()).map((s) => s.scope)).toEqual([30, 30]);
    expect(await store.putBody('a45', { kind: 'text', text: 'eski' }, NOW)).toBe(false);
    expect(await store.getBody('a45')).toBeNull();
    await store.setOfflineScopeDefault('full');
    for (const id of ['a2', 'a20', 'a45', 'a200', 'a400', 'b100']) expect(await store.putBody(id, { kind: 'text', text: `gövde ${id} kırmızı` }, NOW)).toBe(true);
    expect(await store.listOfflineScopes()).toEqual([
      expect.objectContaining({ accountId: 'acc-a', scope: 'full', explicit: false, cachedBodies: 5 }),
      expect.objectContaining({ accountId: 'acc-b', scope: 'full', explicit: false, cachedBodies: 1 }),
    ]);
    await store.setOfflineScopeDefault(90);
    // the default moved to 90 days: a new body of a 200-day-old message is shown but not kept
    expect(await store.putBody('a200', { kind: 'text', text: 'yeni gövde' }, NOW)).toBe(false);
    expect((await store.getBody('a200'))?.text).toBe('gövde a200 kırmızı'); // the earlier copy stays until the scope is enforced
  });

  it('narrowing purges local bodies and their search text only; metadata stays and nothing is queued', async () => {
    const store = await open();
    await store.setOfflineScopeDefault('full');
    for (const id of ['a2', 'a20', 'a45', 'a200', 'a400', 'b100']) await store.putBody(id, { kind: 'text', text: `gövde ${id} kırmızı` }, NOW);
    const preview = await store.previewOfflineScope('acc-a', 30, NOW);
    expect(preview).toMatchObject({ accountId: 'acc-a', scope: 30, purgedBodies: 3 });
    expect(await store.getBody('a45')).not.toBeNull(); // a preview changes nothing

    const change = await store.setOfflineScope('acc-a', 30, NOW);
    expect(change).toMatchObject({ accountId: 'acc-a', scope: 30, purgedBodies: 3 });
    expect(change.purgedBytes).toBe(preview.purgedBytes);
    for (const id of ['a45', 'a200', 'a400']) expect(await store.getBody(id)).toBeNull();
    expect((await store.getBody('a2'))?.text).toBe('gövde a2 kırmızı');
    expect((await store.getBody('a20'))?.text).toBe('gövde a20 kırmızı');
    expect((await store.getBody('b100'))?.text).toBe('gövde b100 kırmızı'); // another mailbox is untouched
    // the messages are still listed; body words of purged messages are no longer found, metadata still is
    expect(ids(await store.listMessages({ accountId: 'acc-a' }))).toEqual(['a2', 'a20', 'a200', 'a400', 'a45']);
    expect(ids(await store.search('kirmizi'))).toEqual(['a2', 'a20', 'b100']);
    expect(ids(await store.search('konu a400'))).toEqual(['a400']);
    expect(await store.listActions()).toEqual([]); // local only: nothing for the server or the provider

    expect(await store.listOfflineScopes()).toEqual([
      expect.objectContaining({ accountId: 'acc-a', scope: 30, explicit: true, cachedBodies: 2 }),
      expect.objectContaining({ accountId: 'acc-b', scope: 'full', explicit: false, cachedBodies: 1 }),
    ]);
    // widening removes nothing; a body of an old message is kept again under 'full'
    expect(await store.setOfflineScope('acc-a', 'full', NOW)).toMatchObject({ purgedBodies: 0, purgedBytes: 0 });
    expect(await store.putBody('a400', { kind: 'text', text: 'geri geldi' }, NOW)).toBe(true);
    await expect(store.setOfflineScope('acc-x', 7, NOW)).rejects.toThrow(/unknown mailbox/);
    await expect(store.setOfflineScope('acc-a', 14 as never, NOW)).rejects.toThrow(/unknown offline scope/);
  });

  it('the window moves with time: enforcing at a later date removes copies that aged out', async () => {
    const store = await open();
    await store.setOfflineScopeDefault('full');
    await store.putBody('a20', { kind: 'text', text: 'gövde' }, NOW);
    await store.putBody('a2', { kind: 'text', text: 'gövde' }, NOW);
    await store.setOfflineScope('acc-a', 30, NOW);
    expect(await store.enforceOfflineScopes(NOW)).toBe(0);
    const later = new Date(Date.parse(NOW) + 15 * 86_400_000).toISOString(); // a20 is now 35 days old
    expect(await store.enforceOfflineScopes(later)).toBe(1);
    expect(await store.getBody('a20')).toBeNull();
    expect((await store.getBody('a2'))?.text).toBe('gövde');
  });

  it('a mailbox removed takes its scope and health rows with it', async () => {
    const store = await open();
    await store.setOfflineScope('acc-b', 7, NOW);
    await store.recordSyncResult('acc-b', { ok: true, at: NOW });
    await store.purgeAccount('acc-b');
    expect((await store.listOfflineScopes()).map((s) => s.accountId)).toEqual(['acc-a']);
    expect(await store.listSyncHealth()).toEqual([]);
  });
});

describe('sync health records and the runtime (P11.09, UX-13)', () => {
  const err = (status: number, code: string, retryable = false) =>
    new ApiError({ status, code: code as never, message: code, retryable, requestId: undefined, retryAfterSeconds: undefined });

  it('classifies a failed run in words the user can act on', () => {
    expect(classifySyncError(new TypeError('Failed to fetch'))).toBe('offline');
    expect(classifySyncError(new SessionUnavailableError())).toBe('offline'); // P20.01: a waiting session is not signed out
    expect(classifySyncError(err(0, 'unexpected_response'))).toBe('offline');
    expect(classifySyncError(err(503, 'unavailable', true))).toBe('server_unavailable');
    expect(classifySyncError(err(429, 'rate_limited', true))).toBe('server_unavailable');
    expect(classifySyncError(err(401, 'unauthenticated'))).toBe('signed_out');
    expect(classifySyncError(err(403, 'forbidden'))).toBe('signed_out');
    expect(classifySyncError(err(400, 'bad_request'))).toBe('error');
  });

  it('keeps the last successful sync across failed runs and restarts; an unknown mailbox is not recorded', async () => {
    const store = await open();
    await store.recordSyncResult('acc-a', { ok: true, at: '2026-12-09T10:00:00.000Z' });
    await store.recordSyncResult('acc-a', { ok: false, at: '2026-12-09T11:00:00.000Z', problem: 'offline' });
    await store.recordSyncResult('acc-b', { ok: false, at: '2026-12-09T11:00:00.000Z', problem: 'bogus' as never });
    await store.recordSyncResult('acc-zz', { ok: true, at: NOW });
    expect(await store.listSyncHealth()).toEqual([
      { accountId: 'acc-a', lastSuccessAt: '2026-12-09T10:00:00.000Z', lastAttemptAt: '2026-12-09T11:00:00.000Z', problem: 'offline' },
      { accountId: 'acc-b', lastSuccessAt: null, lastAttemptAt: '2026-12-09T11:00:00.000Z', problem: 'error' },
    ]);
    await store.recordSyncResult('acc-a', { ok: true, at: NOW });
    expect((await store.listSyncHealth())[0]).toEqual({ accountId: 'acc-a', lastSuccessAt: NOW, lastAttemptAt: NOW, problem: null });
  });

  it('a runtime run records offline, server unavailable and success, and notifies its subscribers', async () => {
    const b = new FakeBackend('acc-r', rng(9));
    const inbox = b.addFolder('Gelen Kutusu', 'inbox');
    b.createMessage(Date.parse('2026-12-01T00:00:00Z'), [inbox.folder_id]);
    const store = await LocalStore.open({ db: await memDb(), profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
    const caller = { call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a) } as unknown as RuntimeStoreCaller;
    let mode: 'ok' | 'offline' | 'down' = 'ok';
    const gate = () => {
      if (mode === 'offline') throw new TypeError('Failed to fetch');
      if (mode === 'down') throw err(503, 'unavailable', true);
    };
    const api = {
      getAccountSnapshot: async (o: GetAccountSnapshotOptions) => (gate(), b.getAccountSnapshot(o)),
      getAccountChanges: async (o: GetAccountChangesOptions) => (gate(), b.getAccountChanges(o)),
      getOperation: async (o: GetOperationOptions) => (gate(), b.getOperation(o)),
      createAction: async (o: CreateActionOptions) => (gate(), b.createAction(o)),
      // No draft is queued in this test: the runtime's send dispatch never reaches these.
      createDraft: () => Promise.reject(new Error('no queued send')),
      getDraft: () => Promise.reject(new Error('no queued send')),
      updateDraft: () => Promise.reject(new Error('no queued send')),
      sendDraft: () => Promise.reject(new Error('no queued send')),
    };
    const clock = { t: Date.parse('2026-12-09T09:00:00Z') };
    const rt = new MailRuntime({ api, store: caller, accountId: 'acc-r', timers: { setInterval: () => 1, clearInterval: () => undefined }, now: () => new Date(clock.t) });
    const seen: RuntimeHealth[] = [];
    rt.subscribe(() => seen.push(rt.health));
    expect(rt.health).toEqual({ accountId: 'acc-r', status: 'idle', problem: null, lastSuccessAt: null });

    await rt.kick();
    expect(rt.health).toEqual({ accountId: 'acc-r', status: 'online', problem: null, lastSuccessAt: '2026-12-09T09:00:00.000Z' });
    expect(seen.map((h) => h.status)).toEqual(['running', 'online']);

    mode = 'offline';
    clock.t += 60_000;
    await rt.kick();
    expect(rt.health).toMatchObject({ status: 'offline', problem: 'offline', lastSuccessAt: '2026-12-09T09:00:00.000Z' });
    mode = 'down';
    clock.t += 60_000;
    await rt.kick();
    expect(rt.health.problem).toBe('server_unavailable');
    expect(await store.listSyncHealth()).toEqual([
      { accountId: 'acc-r', lastSuccessAt: '2026-12-09T09:00:00.000Z', lastAttemptAt: '2026-12-09T09:02:00.000Z', problem: 'server_unavailable' },
    ]);
    mode = 'ok';
    clock.t += 60_000;
    await rt.kick();
    expect(rt.health).toMatchObject({ status: 'online', problem: null, lastSuccessAt: '2026-12-09T09:03:00.000Z' });
  });
});

describe('sync health view model (P11.09, UX-13)', () => {
  const acct = (accountId: string, connectionState: MailboxAccount['connectionState'] = 'connected'): MailboxAccount =>
    ({ accountId, providerPreset: 'gmail', connectionState });
  const rec = (accountId: string, lastSuccessAt: string | null, problem: SyncHealthRecord['problem'] = null): SyncHealthRecord =>
    ({ accountId, lastSuccessAt, lastAttemptAt: NOW, problem });
  let n = 0;
  const action = (accountId: string, state: LocalActionState, errorCode: string | null = null): LocalAction => ({
    actionId: `x${++n}`, accountId, seq: n, kind: 'archive', value: null, targetFolderId: null, alsoFolderIds: [], fromFolderId: null, messageIds: ['m1', 'm2'],
    baseRevisions: [1, 1], state, idempotencyKey: `x${n}`, attempts: 0, notBefore: null, operationId: null, confirmedAt: null, errorCode, createdAt: NOW, updatedAt: NOW,
  });
  const draft = (accountId: string, status: LocalDraft['status']) => ({ accountId, status }) as LocalDraft;
  const rt = (accountId: string, status: RuntimeHealth['status'], problem: RuntimeHealth['problem'] = null): RuntimeHealth =>
    ({ accountId, status, problem, lastSuccessAt: null });

  it('is up to date with nothing waiting; the last sync is the stalest mailbox', () => {
    const v = buildSyncHealth({
      runtimes: [rt('a', 'online'), rt('b', 'online')], accounts: [acct('a'), acct('b'), acct('off', 'disabled')],
      records: [rec('a', '2026-12-09T11:00:00Z'), rec('b', '2026-12-09T10:00:00Z')], actions: [], drafts: [],
    });
    expect(v).toMatchObject({ level: 'ok', lastSyncAt: '2026-12-09T10:00:00Z', waiting: 0, queuedSends: 0, rolledBack: [] });
    expect(v.mailboxes.map((m) => m.accountId)).toEqual(['a', 'b']);
  });

  it('offline beats everything; counts waiting, retrying, confirming and queued sends; disabled mailboxes ignored', () => {
    const v = buildSyncHealth({
      runtimes: [rt('a', 'offline', 'offline')], accounts: [acct('a', 'degraded'), acct('off', 'disabled')],
      records: [rec('a', null)],
      actions: [action('a', 'QUEUED'), action('a', 'RETRY_WAIT'), action('a', 'ACCEPTED'), action('a', 'FAILED', 'retries_exhausted'), action('off', 'QUEUED')],
      drafts: [draft('a', 'pending_send'), draft('a', 'draft'), draft('off', 'pending_send')],
    });
    expect(v).toMatchObject({ level: 'offline', lastSyncAt: null, waiting: 2, retrying: 1, confirming: 1, queuedSends: 1 });
    expect(v.rolledBack.map((a) => a.state)).toEqual(['FAILED']);
  });

  it('a mail that was not sent, or may have been, needs attention; one on its way waits; one held for later does not (P21.06)', () => {
    const health = (...drafts: LocalDraft[]) => buildSyncHealth({
      runtimes: [rt('a', 'online')], accounts: [acct('a')], records: [rec('a', '2026-12-09T10:00:00Z')], actions: [], drafts,
    });
    expect(health(draft('a', 'failed'), draft('a', 'unknown'))).toMatchObject({ level: 'attention', failedSends: 2, queuedSends: 0 });
    expect(health(draft('a', 'sending'))).toMatchObject({ level: 'ok', failedSends: 0, queuedSends: 1 });
    const waits = (waitCode: string | null) => health({ ...draft('a', 'pending_send'), waiting: true, waitCode });
    expect(waits('provider_unavailable')).toMatchObject({ level: 'provider_outage', mailboxes: [{ issue: 'provider_outage' }] }); // P23.06
    expect(waits(null)).toMatchObject({ level: 'ok', mailboxes: [{ issue: null }] });
    expect(health({ ...draft('a', 'sending'), sendAt: '2999-01-01T00:00:00Z' })).toMatchObject({ level: 'ok', queuedSends: 0 });
  });

  it('a stored problem shows after a restart until the runtime has run; then the runtime decides', () => {
    const accounts = [acct('a')];
    const records = [rec('a', '2026-12-09T10:00:00Z', 'server_unavailable')];
    expect(buildSyncHealth({ runtimes: [rt('a', 'idle')], accounts, records, actions: [], drafts: [] }).level).toBe('server_unavailable');
    expect(buildSyncHealth({ runtimes: [rt('a', 'online')], accounts, records, actions: [], drafts: [] }).level).toBe('ok');
    expect(buildSyncHealth({ runtimes: [rt('a', 'offline', 'signed_out')], accounts, records, actions: [], drafts: [] }).level).toBe('signed_out');
  });

  it('a degraded mailbox is a provider outage; sign-in needed and rolled-back changes need attention; a run is syncing', () => {
    const base = { runtimes: [rt('a', 'online'), rt('b', 'online')], records: [], drafts: [] };
    expect(buildSyncHealth({ ...base, accounts: [acct('a'), acct('b', 'degraded')], actions: [] }))
      .toMatchObject({ level: 'provider_outage', mailboxes: [{ issue: null }, { accountId: 'b', issue: 'provider_outage' }] });
    expect(buildSyncHealth({ ...base, accounts: [acct('a', 'auth_required')], actions: [] }).level).toBe('attention');
    expect(buildSyncHealth({ ...base, accounts: [acct('a')], actions: [action('a', 'CONFLICT', 'conflict')] }).level).toBe('attention');
    expect(buildSyncHealth({ ...base, runtimes: [rt('a', 'running')], accounts: [acct('a')], actions: [] }).level).toBe('syncing');
  });

  it('names why a change was rolled back, and the time since the last sync', () => {
    expect(rollbackReason('conflict')).toBe('changed');
    expect(rollbackReason('not_found')).toBe('changed');
    expect(rollbackReason('retries_exhausted')).toBe('retries');
    expect(rollbackReason('unknown_outcome')).toBe('unknown');
    expect(rollbackReason('failed')).toBe('failed');
    expect(rollbackReason(null)).toBe('failed');
    const now = new Date(NOW);
    expect(relativeTime('2026-12-09T11:59:30.000Z', now, 'en')).toBeNull();
    expect(relativeTime('2026-12-09T11:55:00.000Z', now, 'en')).toBe('5 minutes ago');
    expect(relativeTime('2026-12-09T09:00:00.000Z', now, 'en')).toBe('3 hours ago');
    expect(relativeTime('2026-12-07T12:00:00.000Z', now, 'tr')).toBe('2 gün önce');
  });
});
