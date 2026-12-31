// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P11.09 acceptance, component layer — UX-13 "Offline state, last successful sync, pending operations, reconnect,
// provider outage, retry, human-readable errors" and the per-mailbox offline cache scope (§6.4) in the UI, over a real
// LocalStore. Expected:
//   * P22.03: the foot says in a few words how the sync stands and opens the details; over the list only a problem shows;
//   * the notice says offline / server unavailable / provider outage in plain words with the last sync and what
//     is waiting; "Retry now" runs every mailbox's sync;
//   * details list each mailbox's state and last sync, the pending counts and each rolled-back change with its reason,
//     Try again (back in the queue, the mailbox's sync runs) and Dismiss (gone);
//   * storage shows the reported quota and, unless storage is persistent, that the device may clear the offline copy;
//   * narrowing a mailbox's scope first says how many messages leave this device and that nothing changes on the
//     server; Cancel keeps everything, confirming removes them; widening needs no confirmation; EN and TR.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SyncFoot, SyncHealthProvider, SyncProblem, type HealthRuntime } from '../src/features/mail/SyncHealth';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import type { StorageStatus } from '../src/platform/adapter';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { RuntimeHealth } from '../src/sync/runtime';
import { account, folder, memDb, message, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date('2026-12-09T12:00:00.000Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();

let host: HTMLElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
});
const settle = () => act(async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
});

class FakeRuntime implements HealthRuntime {
  private readonly fns = new Set<() => void>();
  kicks = 0;
  constructor(public health: RuntimeHealth) {}
  subscribe(fn: () => void) {
    this.fns.add(fn);
    return () => void this.fns.delete(fn);
  }
  set(h: Partial<RuntimeHealth>) {
    this.health = { ...this.health, ...h };
    this.fns.forEach((f) => f());
  }
  retries = 0;
  async kick() {
    this.kicks++;
  }
  async retryNow() {
    this.retries++;
  }
}

/**
 * jsdom swaps the global typed-array constructors, so the store's byte values (made by Node's TextEncoder and
 * WebCrypto) fail SQLite WASM's bind type check; re-wrap them in the current realm's Uint8Array (test plumbing only).
 */
async function jsdomDb() {
  const real = await memDb();
  const fix = (bind: unknown) => (Array.isArray(bind)
    ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
  return wrapDb(real, {
    exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? real.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : real.exec(sql))) as never,
  });
}

async function seededStore() {
  const store = await LocalStore.open({ db: await jsdomDb(), profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc-a'));
  await store.upsertAccount({ ...account('acc-b'), provider_preset: 'outlook', connection_state: 'degraded' });
  await store.upsertFolders('acc-a', [folder('a-in', 'Gelen Kutusu', 'inbox'), folder('a-ar', 'Arşiv', 'archive')]);
  await store.upsertFolders('acc-b', [folder('b-in', 'INBOX', 'inbox')]);
  await store.setOfflineScopeDefault('full');
  const days = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
  for (const [id, d] of [['a1', 1], ['a40', 40], ['a50', 50]] as const) {
    await store.upsertMessages('acc-a', [message(id, days(d), ['a-in'])]);
    await store.putBody(id, { kind: 'text', text: `gövde ${id}` }, NOW.toISOString());
  }
  await store.upsertMessages('acc-b', [message('b1', days(3), ['b-in'])]);
  await store.recordSyncResult('acc-a', { ok: true, at: ago(5) });
  await store.recordSyncResult('acc-b', { ok: true, at: ago(90) });
  return store;
}

const caller = (store: LocalStore): MailStoreCaller =>
  ({ call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a) }) as MailStoreCaller;

async function render(store: LocalStore, runtimes: HealthRuntime[], opts: { locale?: Locale; labels?: ReadonlyMap<string, string>; storage?: () => Promise<StorageStatus> } = {}) {
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const labels = opts.labels ?? new Map([['acc-a', 'Gmail (iş)'], ['acc-b', 'Outlook']]);
  await act(async () => root.render(
    <I18nProvider locale={opts.locale ?? 'en'}>
      <SyncHealthProvider store={caller(store)} runtimes={runtimes} labels={labels} now={() => NOW} {...(opts.storage ? { storage: opts.storage } : {})}>
        <SyncFoot /><SyncProblem />
      </SyncHealthProvider>
    </I18nProvider>,
  ));
  await settle();
  const el = host;
  return {
    el,
    text: (sel: string) => el.querySelector(sel)?.textContent ?? null,
    click: async (sel: string) => {
      const b = el.querySelector<HTMLElement>(sel);
      if (!b) throw new Error(`no ${sel}`);
      await act(async () => b.click());
      await settle();
    },
    choose: async (accountId: string, value: string) => {
      const s = el.querySelector<HTMLSelectElement>(`.sync-health-scopes li[data-account-id="${accountId}"] select`);
      if (!s) throw new Error('no scope select');
      await act(async () => {
        s.value = value;
        s.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await settle();
    },
  };
}

const rt = (accountId: string, h: Partial<RuntimeHealth> = {}) =>
  new FakeRuntime({ accountId, status: 'online', problem: null, lastSuccessAt: null, ...h });

describe('sync health panel (P11.09, UX-13)', () => {
  it('offline: says so in plain words with the last sync and the waiting changes; Retry now runs every mailbox', async () => {
    const store = await seededStore();
    await store.enqueueAction({ accountId: 'acc-a', kind: 'archive', messageIds: ['a1'] });
    const a = rt('acc-a', { status: 'offline', problem: 'offline' });
    const b = rt('acc-b', { status: 'offline', problem: 'offline' });
    const ui = await render(store, [a, b]);
    expect(ui.el.querySelector('.sync-health')?.getAttribute('data-level')).toBe('offline');
    expect(ui.text('.sync-health-status')).toBe('Offline. Last synced 90 minutes ago. Changes waiting to be sent: 1.');
    expect(ui.text('.sync-health-explain')).toMatch(/saved here and sent when the connection is back/);
    await ui.click('[data-action="sync-retry"]');
    expect([a.retries, b.retries]).toEqual([1, 1]);
    // the connection is back: the runtime reports online, the line follows
    await act(async () => {
      a.set({ status: 'online', problem: null, lastSuccessAt: ago(0) });
      b.set({ status: 'online', problem: null, lastSuccessAt: ago(0) });
    });
    await settle();
    expect(ui.el.querySelector('.sync-health')?.getAttribute('data-level')).toBe('provider_outage'); // acc-b is degraded
    expect(ui.text('.sync-health-level')).toBe('A mail provider is having problems.');
  });

  it('up to date with changes that wait: the foot says so, and Offline as soon as the browser is (P22.34)', async () => {
    const store = await seededStore();
    await store.upsertAccount({ ...account('acc-b'), provider_preset: 'outlook', connection_state: 'connected', revision: 9 });
    const ui = await render(store, [rt('acc-a'), rt('acc-b')], { locale: 'tr' });
    expect(ui.text('[data-sync-foot]')).toBe('Güncel, 90 dakika önce');
    const onLine = vi.spyOn(globalThis.navigator, 'onLine', 'get');
    try {
      onLine.mockReturnValue(false);
      await act(async () => void globalThis.dispatchEvent(new Event('offline')));
      expect(ui.text('[data-sync-foot]')).toBe('Çevrimdışı');
      expect(ui.el.querySelector('.sync-health')?.getAttribute('data-level')).toBe('offline');
      expect(ui.text('[data-sync-status]')).toBe('Çevrimdışı.');
      onLine.mockReturnValue(true);
      await act(async () => void globalThis.dispatchEvent(new Event('online')));
      expect(ui.text('[data-sync-foot]')).toBe('Güncel, 90 dakika önce');
    } finally {
      onLine.mockRestore();
    }
    await store.enqueueAction({ accountId: 'acc-a', kind: 'archive', messageIds: ['a1'] });
    host?.remove();
    const waits = await render(store, [rt('acc-a'), rt('acc-b')]);
    expect(waits.text('[data-sync-foot]')).toBe('Changes waiting to be sent: 1');
  });

  it('one mailbox that needs a sign-in is named, several are counted; the name is cut in its middle only (P26.18)', async () => {
    const LONG = 'muhasebe.ve.tedarik.zinciri.birimi.kuzey@uzunkurumadi.example'; // 60 characters and more
    for (const [locale, one, both] of [
      ['en', ': sign-in needed', '2 accounts need a sign-in'], ['tr', ': oturum açılması gerekiyor', '2 hesapta oturum açılması gerekiyor'],
    ] as const) {
      const store = await seededStore();
      await store.upsertAccount({ ...account('acc-b'), provider_preset: 'outlook', connection_state: 'auth_required', revision: 9 });
      const ui = await render(store, [rt('acc-a'), rt('acc-b')], { locale, labels: new Map([['acc-a', 'Gmail (iş)'], ['acc-b', LONG]]) });
      expect(ui.text('[data-sync-foot]')).toBe(`${LONG}${one}`);
      // the end of the name has its own part, with the sign after it: only the part before gives way
      expect(ui.text('[data-sync-foot] .cut-start')).toBe(LONG.slice(0, -6));
      expect(ui.text('[data-sync-foot] .cut-end')).toBe(`${LONG.slice(-6)}:`);
      host?.remove();
      await store.upsertAccount({ ...account('acc-a'), connection_state: 'auth_required', revision: 9 });
      expect((await render(store, [rt('acc-a'), rt('acc-b')], { locale })).text('[data-sync-foot]')).toBe(both);
      host?.remove();
    }
  });

  it('details: mailbox states, pending counts, rolled-back changes with reason, Try again and Dismiss', async () => {
    const store = await seededStore();
    const failed = await store.enqueueAction({ accountId: 'acc-a', kind: 'archive', messageIds: ['a1', 'a40'] });
    const claimed = await store.claimNextActions(NOW.toISOString());
    expect(claimed.map((c) => c.action.actionId)).toEqual([failed.actionId]);
    await store.settleAction(failed.actionId, { type: 'conflict', code: 'conflict' }, NOW.toISOString());
    await store.enqueueAction({ accountId: 'acc-a', kind: 'set_read', messageIds: ['a50'], value: true });
    const a = rt('acc-a');
    const ui = await render(store, [a, rt('acc-b')]);
    await ui.click('[data-action="sync-details"]');
    const rows = [...ui.el.querySelectorAll('.sync-health-mailboxes li')].map((li) => li.textContent);
    expect(rows).toEqual(['Gmail (iş) Connected Last synced 5 minutes ago.', 'Outlook Provider is having problems Last synced 90 minutes ago.']);
    expect(ui.text('[data-count="waiting"]')).toBe('Waiting to be sent: 1');
    expect(ui.text('.rolled-back-text')).toBe('Archive (2 messages, Gmail (iş)) was not made: the message changed on the server in the meantime.');
    await ui.click('[data-action="action-retry"]');
    expect(a.kicks).toBe(1);
    expect((await store.listActions('acc-a')).find((x) => x.actionId === failed.actionId)?.state).toBe('QUEUED');
    expect(ui.el.querySelector('.sync-health-rolled-back')).toBeNull();
    expect(ui.text('[data-count="waiting"]')).toBe('Waiting to be sent: 2');
  });

  it('dismiss removes a rolled-back change; Turkish text', async () => {
    const store = await seededStore();
    const x = await store.enqueueAction({ accountId: 'acc-a', kind: 'set_flagged', messageIds: ['a1'], value: true });
    await store.claimNextActions(NOW.toISOString());
    await store.settleAction(x.actionId, { type: 'failed', code: 'retries_exhausted' }, NOW.toISOString());
    const ui = await render(store, [rt('acc-a'), rt('acc-b')], { locale: 'tr' });
    expect(ui.text('.sync-health-level')).toBe('Bir e-posta sağlayıcısında sorun var.');
    await ui.click('[data-action="sync-details"]');
    expect(ui.text('.rolled-back-text')).toBe('Yıldızla (1 ileti, Gmail (iş)) yapılamadı: sunucu birkaç denemeden sonra da kabul etmedi.');
    await ui.click('[data-action="action-dismiss"]');
    expect(await store.listActions()).toEqual([]);
    expect(ui.el.querySelector('.sync-health-rolled-back')).toBeNull();
  });

  it('storage: reported quota, and the eviction notice unless storage is persistent', async () => {
    const store = await seededStore();
    const storage = vi.fn(async (): Promise<StorageStatus> => ({ persisted: false, quota: 2_000_000_000, usage: 3_500_000 }));
    const ui = await render(store, [rt('acc-a'), rt('acc-b')], { storage });
    await ui.click('[data-action="sync-details"]');
    expect(storage).toHaveBeenCalled();
    expect(ui.text('.sync-health-storage')).toMatch(/This app uses 3\.5 MB of 2 GB available\.$/);
    expect(ui.text('.sync-health-eviction')).toBe('This device may clear the offline copy when space runs low. Your mail stays on the server and downloads again.');
    host?.remove();
    const persisted = await render(store, [rt('acc-a'), rt('acc-b')], { storage: async () => ({ persisted: true }) });
    await persisted.click('[data-action="sync-details"]');
    expect(persisted.el.querySelector('.sync-health-eviction')).toBeNull();
  });

  it('narrowing the offline scope asks first and removes only from this device; widening does not ask', async () => {
    const store = await seededStore();
    const ui = await render(store, [rt('acc-a'), rt('acc-b')]);
    await ui.click('[data-action="sync-details"]');
    const options = [...ui.el.querySelectorAll('.sync-health-scopes li[data-account-id="acc-a"] option')].map((o) => o.textContent);
    expect(options).toEqual(['Last 7 days', 'Last 30 days', 'Last 90 days', 'Last year', 'All mail']);
    expect(ui.text('.sync-health-scopes li[data-account-id="acc-a"] .scope-held')).toMatch(/^3 messages on this device/);

    await ui.choose('acc-a', '30');
    expect(ui.text('.scope-confirm p')).toMatch(/^"Last 30 days" removes 2 messages \(.+\) from this device only\. Nothing changes on the server or at your mail provider\.$/);
    await ui.click('[data-action="scope-cancel"]');
    expect((await store.getBody('a40'))?.text).toBe('gövde a40');
    expect(ui.el.querySelector('.sync-health-scopes li[data-account-id="acc-a"]')?.getAttribute('data-scope')).toBe('full');

    await ui.choose('acc-a', '30');
    await ui.click('[data-action="scope-confirm"]');
    expect(ui.text('.scope-result')).toBe('Saved. 2 messages were removed from this device.');
    expect(await store.getBody('a40')).toBeNull();
    expect((await store.getBody('a1'))?.text).toBe('gövde a1');
    expect(ui.el.querySelector('.sync-health-scopes li[data-account-id="acc-a"]')?.getAttribute('data-scope')).toBe('30');
    expect(await store.listActions()).toEqual([]);

    await ui.choose('acc-a', 'full');
    expect(ui.el.querySelector('.scope-confirm')).toBeNull();
    expect(ui.el.querySelector('.sync-health-scopes li[data-account-id="acc-a"]')?.getAttribute('data-scope')).toBe('full');
  });
});
