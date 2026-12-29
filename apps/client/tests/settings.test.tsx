// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.05 acceptance — Settings (UX-12: server address, accounts, offline cache scope, notifications, AI/BYOK,
// privacy, plan) over a real LocalStore. Expected behaviour comes from docs/product/ux.md, ADR-0013 (I-12),
// contracts/openapi.yaml (`disconnectAccount`, `getAiConsent`/`setAiConsent`, `listModels`) and the P10.08 consent
// rule for notification previews (default not granted):
//   * the server section names the server in use; a custom one says nothing goes to the official cloud; another
//     address is checked first, a refused one shows the sign-in error, the same server offers no switch, a different
//     one offers "Switch and sign in" which hands the verified server over;
//   * every mailbox is listed with its state; Disconnect is confirmed first (Keep it changes nothing); a confirmed
//     disconnect calls the backend once with an Idempotency-Key and then removes the mailbox from this device;
//     step-up, permission and other errors say so and keep the mailbox; not_found (already gone) counts as done;
//   * offline scope per mailbox narrows only after confirmation (shared with the sync health panel);
//   * notification previews are off by default, change only through the backend choice, and say so when the server
//     does not offer them; a failed save keeps the old state;
//   * AI consent can be granted and withdrawn; only available models are listed, each managed or BYOK;
//   * every string exists in English and Turkish.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Settings, type SettingsProps } from '../src/features/settings/Settings';
import type { DeveloperSource } from '../src/features/developer/developerSettings';
import { createAccountDisconnector, createHistoryChooser, disconnectOutcome, type NotificationPreviewSource } from '../src/features/settings/settings';
import { ApiError, type AiConsent, type Backfill, type Model, type ModelList } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type Locale, catalogues } from '../src/i18n';
import { HandshakeError, type ServerIdentity } from '../src/session/handshake';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { account, folder, memDb, message, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date('2026-12-13T12:00:00.000Z');
const days = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

const apiError = (status: number, code: ApiError['code']) =>
  new ApiError({ status, code, message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });

function identity(over: Partial<ServerIdentity> = {}): ServerIdentity {
  return {
    address: { kind: 'custom', address: 'https://mail.example.org' },
    endpoint: { httpBase: 'https://mail.example.org/v1', wsBase: 'wss://mail.example.org/v1' } as ServerIdentity['endpoint'],
    instanceId: 'https://mail.example.org/v1', name: 'Örnek Posta', official: false, apiVersion: '1',
    features: [], webPush: false, mobilePush: 'none' as ServerIdentity['mobilePush'], ...over,
  };
}

/** jsdom swaps the typed-array constructors; re-wrap bind values for SQLite WASM (test plumbing, as in sync-health-ui). */
async function jsdomDb() {
  const real = await memDb();
  const fix = (bind: unknown) => (Array.isArray(bind)
    ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
  return wrapDb(real, {
    exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? real.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : real.exec(sql))) as never,
  });
}

async function seededStore() {
  const store = await LocalStore.open({ db: await jsdomDb(), profile: { instanceId: 'https://mail.example.org/v1', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc-a'));
  await store.upsertAccount({ ...account('acc-b'), provider_preset: 'outlook', connection_state: 'auth_required' });
  await store.upsertFolders('acc-a', [folder('a-in', 'Gelen Kutusu', 'inbox')]);
  await store.upsertFolders('acc-b', [folder('b-in', 'INBOX', 'inbox')]);
  await store.setOfflineScopeDefault('full');
  for (const [id, d] of [['a1', 2], ['a2', 40], ['a3', 120]] as const) {
    await store.upsertMessages('acc-a', [message(id, days(d), ['a-in'])]);
    await store.putBody(id, { kind: 'text', text: `gövde ${id}` }, NOW.toISOString());
  }
  await store.upsertMessages('acc-b', [message('b1', days(3), ['b-in'])]);
  return store;
}

const caller = (store: LocalStore): MailStoreCaller =>
  ({ call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a) }) as MailStoreCaller;

let host: HTMLElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};

type Extra = Partial<SettingsProps> & { locale?: Locale };

async function render(store: LocalStore, extra: Extra = {}) {
  const { locale = 'en', ...rest } = extra;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const props: SettingsProps = {
    store: caller(store),
    server: identity(),
    checkServer: vi.fn(() => Promise.resolve(identity())),
    onSwitchServer: vi.fn(),
    labels: new Map([['acc-a', 'Gmail (iş)'], ['acc-b', 'Outlook']]),
    now: () => NOW,
    ...rest,
  };
  await act(async () => root?.render(<I18nProvider locale={locale}><Settings {...props} /></I18nProvider>));
  await settle();
  const el = host;
  const q = (sel: string) => el.querySelector<HTMLElement>(sel);
  return {
    el, props,
    text: (sel: string) => q(sel)?.textContent ?? '',
    click: async (sel: string) => {
      const b = q(sel);
      if (!b) throw new Error(`no ${sel}`);
      await act(async () => b.click());
      await settle();
    },
  };
}

/** The element, or a test failure naming the missing one. */
function must<T>(el: T | null): T {
  if (el === null) throw new Error('element missing');
  return el;
}

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit(form: HTMLFormElement) {
  await act(async () => form.requestSubmit());
  await settle();
}

describe('Settings sections (UX-12)', () => {
  it('one page at a time, each chosen by keyboard; no section is on two pages, in Turkish', async () => {
    const r = await render(await seededStore(), { locale: 'tr' });
    const way = () => [...r.el.querySelectorAll<HTMLButtonElement>('nav [data-settings-page]')];
    expect(way().map((b) => b.textContent)).toEqual(['Hesaplar', 'Görünüm ve dil', 'Okuma ve yazma', 'İmza', 'Bildirimler', 'Gizlilik ve veri', 'Sunucu']);
    const found: Record<string, (string | null)[]> = {};
    for (const b of way()) {
      b.focus();
      await act(async () => b.click()); // Enter on a button
      await settle();
      expect(document.activeElement?.id).toBe('settings-title');
      expect(r.text('h1')).toBe(b.textContent);
      expect(way().filter((x) => x.getAttribute('aria-current') === 'page')).toEqual([b]);
      found[b.dataset['settingsPage'] ?? ''] = [...r.el.querySelectorAll('[data-section]')].map((x) => x.getAttribute('data-section'));
    }
    expect(found).toEqual({
      accounts: ['mailboxes'], appearance: ['appearance'], reading: ['reading'], signature: ['signature'], notifications: ['notifications'], privacy: ['privacy', 'ai'], server: ['server'],
    });
  });

  it('one mailbox opens with its offline window and leads back to the button it was opened with', async () => {
    const r = await render(await seededStore());
    await r.click('[data-account-id="acc-b"] [data-action="account-manage"]');
    expect(document.activeElement?.id).toBe('settings-account-title');
    expect(r.text('#settings-account-title')).toBe('Outlook');
    expect([...r.el.querySelectorAll('[data-section="offline"] select')]).toHaveLength(1);
    await r.click('[data-action="accounts-all"]');
    expect(document.activeElement).toBe(r.el.querySelector('[data-account-id="acc-b"] [data-action="account-manage"]'));
  });

  it('has every settings string in both catalogues', () => {
    const en = Object.keys(catalogues.en).filter((k) => k.startsWith('settings.'));
    const tr = Object.keys(catalogues.tr).filter((k) => k.startsWith('settings.'));
    expect(en.length).toBeGreaterThan(40);
    expect(tr.sort()).toEqual(en.sort());
    // a language by its own name; "Normal" is the Turkish word too
    const same = ['settings.language.en', 'settings.language.tr', 'settings.textSize.normal'];
    for (const k of en.filter((x) => !same.includes(x))) expect((catalogues.tr as Record<string, string>)[k]).not.toBe((catalogues.en as Record<string, string>)[k]);
  });
});

describe('Server address (I-12)', () => {
  it('names a custom server and says nothing goes to the official cloud', async () => {
    const r = await render(await seededStore(), { page: 'server' });
    expect(r.text('[data-current-server]')).toContain('Örnek Posta');
    expect(r.text('[data-current-server]')).toContain('https://mail.example.org');
    expect(r.text('[data-section="server"]')).toContain('Nothing is sent to the official ToWhom cloud');
  });

  it('names the official cloud without the custom-server note', async () => {
    const r = await render(await seededStore(), { page: 'server', server: identity({ official: true, address: { kind: 'official' } }) });
    expect(r.el.querySelector('[data-current-server]')?.getAttribute('data-current-server')).toBe('official');
    expect(r.text('[data-section="server"]')).not.toContain('Nothing is sent to the official ToWhom cloud');
  });

  it('checks another address first and hands over only a verified, different server', async () => {
    const other = identity({ instanceId: 'https://other.example.net/v1', name: 'Diğer', address: { kind: 'custom', address: 'https://other.example.net' } });
    const checkServer = vi.fn((input: string) => Promise.resolve(input.includes('other') ? other : identity()));
    const onSwitchServer = vi.fn();
    const r = await render(await seededStore(), { page: 'server', checkServer, onSwitchServer });
    const input = must(r.el.querySelector<HTMLInputElement>('#settings-server-address'));
    const form = must(r.el.querySelector<HTMLFormElement>('form.settings-server'));

    await typeInto(input, 'https://mail.example.org');
    await submit(form);
    expect(r.text('[data-checked-server]')).toBe('This is the server you use now.');
    expect(r.el.querySelector('[data-action="server-switch"]')).toBeNull();

    await typeInto(input, 'https://other.example.net');
    await submit(form);
    expect(checkServer).toHaveBeenLastCalledWith('https://other.example.net');
    expect(r.text('[data-checked-server]')).toContain('Diğer');
    expect(onSwitchServer).not.toHaveBeenCalled();
    await r.click('[data-action="server-switch"]');
    expect(onSwitchServer).toHaveBeenCalledWith(other);
  });

  it('shows the sign-in error for a refused address and offers no switch', async () => {
    const checkServer = vi.fn(() => Promise.reject(new HandshakeError('not_towhom', 'x')));
    const r = await render(await seededStore(), { page: 'server', checkServer });
    await typeInto(must(r.el.querySelector<HTMLInputElement>('#settings-server-address')), 'https://example.com');
    await submit(must(r.el.querySelector<HTMLFormElement>('form.settings-server')));
    expect(r.text('[data-section="server"] [role="alert"]')).toBe(catalogues.en['signin.error.not_towhom']);
    expect(r.el.querySelector('[data-action="server-switch"]')).toBeNull();
  });
});

describe('Mailboxes and disconnect', () => {
  it('lists every mailbox with its state; no Disconnect without a backend source', async () => {
    const r = await render(await seededStore());
    const rows = [...r.el.querySelectorAll('.settings-mailboxes li')];
    expect(rows.map((li) => li.getAttribute('data-account-id'))).toEqual(['acc-a', 'acc-b']);
    expect(rows[0]?.textContent).toContain('Gmail (iş)');
    expect(rows[0]?.textContent).toContain('Connected');
    expect(rows[1]?.textContent).toContain('Sign-in needed');
    await r.click('[data-account-id="acc-a"] [data-action="account-manage"]');
    expect(r.el.querySelector('[data-action="mailbox-disconnect"]')).toBeNull();
  });

  it('confirms first; Keep it changes nothing', async () => {
    const store = await seededStore();
    const disconnect = vi.fn(() => Promise.resolve({ account_id: 'acc-a', credential_deleted: true, jobs_cancelled: 0, agent_grants_changed: 0, webhook_endpoints_changed: 0 }));
    const r = await render(store, { disconnect });
    await r.click('[data-account-id="acc-a"] [data-action="account-manage"]');
    await r.click('[data-account-id="acc-a"] [data-action="mailbox-disconnect"]');
    expect(r.text('[data-account-id="acc-a"] [role="alertdialog"]')).toContain('Your mail at the provider does not change');
    await r.click('[data-action="mailbox-disconnect-cancel"]');
    expect(disconnect).not.toHaveBeenCalled();
    expect((await store.listAccounts()).map((a) => a.accountId)).toEqual(['acc-a', 'acc-b']);
  });

  it('a confirmed disconnect calls the backend, then removes the mailbox and its mail from this device', async () => {
    const store = await seededStore();
    const onChanged = vi.fn();
    const disconnect = vi.fn(() => Promise.resolve({ account_id: 'acc-a', credential_deleted: true, jobs_cancelled: 1, agent_grants_changed: 0, webhook_endpoints_changed: 0 }));
    const r = await render(store, { disconnect, onChanged });
    await r.click('[data-account-id="acc-a"] [data-action="account-manage"]');
    await r.click('[data-account-id="acc-a"] [data-action="mailbox-disconnect"]');
    await r.click('[data-action="mailbox-disconnect-confirm"]');
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledWith('acc-a');
    expect((await store.listAccounts()).map((a) => a.accountId)).toEqual(['acc-b']);
    expect(await store.getMessage('a1')).toBeNull();
    expect(await store.getMessage('b1')).not.toBeNull();
    expect(r.text('[data-section="mailboxes"] [role="status"]')).toBe('Gmail (iş) is disconnected.');
    expect(r.el.querySelector('.settings-mailboxes [data-account-id="acc-a"]')).toBeNull();
    expect(onChanged).toHaveBeenCalled();
    expect(document.activeElement?.id).toBe('settings-title'); // P22.19: its row is gone
  });

  it.each([
    ['step_up_required', 401, 'sign in again'],
    ['step_up_required', 401, 'did not confirm a recent sign-in'], // P20.15: why it can come back after a sign-in
    ['scope_required', 403, 'do not have permission'],
    ['internal', 500, 'Nothing changed'],
  ] as const)('%s keeps the mailbox and says why', async (code, status, words) => {
    const store = await seededStore();
    const disconnect = vi.fn(() => Promise.reject(apiError(status, code)));
    const r = await render(store, { disconnect });
    await r.click('[data-account-id="acc-a"] [data-action="account-manage"]');
    await r.click('[data-account-id="acc-a"] [data-action="mailbox-disconnect"]');
    await r.click('[data-action="mailbox-disconnect-confirm"]');
    expect(r.text('[data-account-id="acc-a"] [role="alert"]')).toContain(words);
    expect((await store.listAccounts()).map((a) => a.accountId)).toEqual(['acc-a', 'acc-b']);
    expect(await store.getMessage('a1')).not.toBeNull();
  });

  it('maps answers: not_found (already disconnected) is done, a network failure is a failure', () => {
    expect(disconnectOutcome(apiError(404, 'not_found'))).toBe('disconnected');
    expect(disconnectOutcome(apiError(401, 'step_up_required'))).toBe('step_up');
    expect(disconnectOutcome(apiError(403, 'scope_required'))).toBe('not_allowed');
    expect(disconnectOutcome(new TypeError('fetch failed'))).toBe('failed');
  });

  it('the production disconnector sends one DELETE with a fresh Idempotency-Key and the organization', async () => {
    const api = { disconnectAccount: vi.fn(() => Promise.resolve({ account_id: 'acc-a', credential_deleted: true, jobs_cancelled: 0, agent_grants_changed: 0, webhook_endpoints_changed: 0 })) };
    let n = 0;
    const d = createAccountDisconnector(api, { organizationId: 'org-9', newKey: () => `k-${++n}` });
    await d('acc-a');
    await d('acc-a');
    expect(api.disconnectAccount.mock.calls).toEqual([
      [{ accountId: 'acc-a', idempotencyKey: 'k-1', organizationId: 'org-9' }],
      [{ accountId: 'acc-a', idempotencyKey: 'k-2', organizationId: 'org-9' }],
    ]);
  });
});

describe('Offline cache scope', () => {
  const pick = async (r: Awaited<ReturnType<typeof render>>, value: string) => {
    const select = must(r.el.querySelector<HTMLSelectElement>('[data-section="offline"] [data-account-id="acc-a"] select'));
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    return must(r.el.querySelector<HTMLSelectElement>('[data-section="offline"] select')).value;
  };
  const manage = async (store: LocalStore, over: Extra = {}) => {
    const r = await render(store, over);
    await r.click('[data-account-id="acc-a"] [data-action="account-manage"]');
    return r;
  };

  it('narrowing asks first, removes only after confirmation, and asks the server for nothing', async () => {
    const store = await seededStore();
    const history = vi.fn(() => Promise.resolve(null));
    const r = await manage(store, { history });
    expect(await pick(r, '30')).toBe('full');
    expect(r.text('[data-section="offline"] [role="alertdialog"]')).toContain('2');
    expect(await store.getBody('a2')).not.toBeNull();
    await r.click('[data-section="offline"] [data-action="scope-confirm"]');
    expect(await store.getBody('a2')).toBeNull();
    expect(await store.getBody('a1')).not.toBeNull();
    expect(history).not.toHaveBeenCalled();
  });

  it('P22.07: a wider window asks the server once for the older mail; a refusal changes nothing and says so', async () => {
    const store = await seededStore();
    await store.setOfflineScope('acc-a', 30, NOW.toISOString());
    const setBackfillPlan = vi.fn<(o: object) => Promise<Backfill>>(() => Promise.resolve({} as Backfill));
    const history = createHistoryChooser({ setBackfillPlan }, { organizationId: 'org-9', newKey: () => 'k-1', now: () => NOW });
    const r = await manage(store, { history });
    expect(await pick(r, '90')).toBe('90');
    expect(setBackfillPlan.mock.calls).toEqual([[{ accountId: 'acc-a', idempotencyKey: 'k-1', organizationId: 'org-9', body: { recent_since: days(90), full_archive: false } }]]);
    setBackfillPlan.mockImplementationOnce(() => Promise.reject(new TypeError('offline')));
    expect(await pick(r, 'full')).toBe('90');
    expect(r.text('[data-section="offline"] [role="alert"]')).toBe(catalogues.en['settings.offline.refused']);
    expect(await pick(r, 'full')).toBe('full');
    expect(setBackfillPlan.mock.lastCall?.[0]).toMatchObject({ body: { recent_since: days(30), full_archive: true } });
    expect(r.el.querySelector('[data-section="offline"] [role="alert"]')).toBeNull();
  });

  it('P22.07: a member who may only read the mailbox still widens what this device keeps', async () => {
    const store = await seededStore();
    await store.setOfflineScope('acc-a', 30, NOW.toISOString());
    const history = createHistoryChooser({ setBackfillPlan: () => Promise.reject(apiError(403, 'scope_required')) });
    expect(await pick(await manage(store, { history }), '365')).toBe('365');
  });
});

describe('Signature and reading (P22.07)', () => {
  const change = async (r: Awaited<ReturnType<typeof render>>, sel: string, value: string) => {
    const x = must(r.el.querySelector<HTMLSelectElement | HTMLTextAreaElement>(sel));
    const proto = x instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLSelectElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(x, value);
      x.dispatchEvent(new Event(x instanceof HTMLTextAreaElement ? 'input' : 'change', { bubbles: true }));
    });
    await settle();
  };
  const save = (r: Awaited<ReturnType<typeof render>>) => must(r.el.querySelector<HTMLButtonElement>('[data-action="save-signature"]'));

  it('one signature per mailbox, cleaned and saved only after a change', async () => {
    const store = await seededStore();
    await store.setSetting('compose.signature.acc-b', 'Örnek Ltd.');
    const r = await render(store, { page: 'signature' });
    expect(save(r).getAttribute('aria-disabled')).toBe('true');
    await change(r, '#settings-signature', '-- \n Ayşe Yılmaz \n');
    await change(r, '#settings-signature-account', 'acc-b');
    expect(must(r.el.querySelector<HTMLTextAreaElement>('#settings-signature')).value).toBe('Örnek Ltd.');
    expect(save(r).getAttribute('aria-disabled')).toBe('true');
    // what was typed for the other mailbox is still there
    await change(r, '#settings-signature-account', 'acc-a');
    expect(save(r).hasAttribute('aria-disabled')).toBe(false);
    await submit(must(r.el.querySelector<HTMLFormElement>('form.settings-signature')));
    expect(await store.getSetting('compose.signature.acc-a')).toBe('Ayşe Yılmaz');
    expect(await store.getSetting('compose.signature.acc-b')).toBe('Örnek Ltd.');
    expect(r.text('.settings-signature [role="status"]')).toBe('Signature saved.');
    expect(save(r).getAttribute('aria-disabled')).toBe('true');
  });

  it('P22.19: a typed signature is still there after another page, also when Settings was closed; a saved one is not kept twice', async () => {
    const store = await seededStore();
    let kept: Readonly<Record<string, string>> = {};
    const onSignatures = (change: (s: typeof kept) => typeof kept) => { kept = change(kept); };
    const r = await render(store, { page: 'signature', onSignatures });
    const field = () => must(r.el.querySelector<HTMLTextAreaElement>('#settings-signature'));
    await change(r, '#settings-signature', 'Ayşe Yılmaz');
    await r.click('[data-settings-page="reading"]');
    await r.click('[data-settings-page="signature"]');
    expect(field().value).toBe('Ayşe Yılmaz');
    expect(save(r).hasAttribute('aria-disabled')).toBe(false);
    expect(kept).toEqual({ 'acc-a': 'Ayşe Yılmaz' });
    act(() => root?.unmount());
    host?.remove();
    const again = await render(store, { page: 'signature', signatures: kept, onSignatures });
    expect(must(again.el.querySelector<HTMLTextAreaElement>('#settings-signature')).value).toBe('Ayşe Yılmaz');
    await submit(must(again.el.querySelector<HTMLFormElement>('form.settings-signature')));
    expect(await store.getSetting('compose.signature.acc-a')).toBe('Ayşe Yılmaz');
    expect(kept).toEqual({});
  });

  it('a choice this device cannot keep goes back and says why', async () => {
    const store = await seededStore();
    const real = caller(store);
    const broken = { call: (m: string, ...a: unknown[]) => (m === 'setSetting' || m === 'setScreener' ? Promise.reject(new Error('disk full')) : (real.call as (...x: unknown[]) => Promise<unknown>)(m, ...a)) } as MailStoreCaller;
    const r = await render(store, { store: broken, page: 'reading', reading: { markRead: true, screener: true } });
    await r.click('#screener-enabled');
    expect(must(r.el.querySelector<HTMLInputElement>('#screener-enabled')).checked).toBe(false);
    expect(r.text('[role="alert"]')).toBe(catalogues.en['settings.notSaved']);
    await change(r, '#mark-read-preference', 'manual');
    expect(must(r.el.querySelector<HTMLSelectElement>('#mark-read-preference')).value).toBe('open');
    expect(r.el.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });
});

describe('Notification previews (opt-in)', () => {
  const source = (initial: boolean, setFails = false) => {
    let value = initial;
    return {
      get: vi.fn(() => Promise.resolve(value)),
      set: vi.fn((v: boolean) => (setFails ? Promise.reject(new Error('down')) : Promise.resolve((value = v)))),
    } satisfies NotificationPreviewSource;
  };

  it('says previews are not offered when the server has no consent endpoint', async () => {
    const r = await render(await seededStore(), { page: 'notifications' });
    expect(r.el.querySelector('[data-notifications="unavailable"]')).not.toBeNull();
    expect(r.el.querySelector('input[name="notification-previews"]')).toBeNull();
  });

  it('is off by default and turns on only through the backend choice', async () => {
    const s = source(false);
    const r = await render(await seededStore(), { page: 'notifications', notifications: s });
    const box = must(r.el.querySelector<HTMLInputElement>('input[name="notification-previews"]'));
    expect(box.checked).toBe(false);
    await r.click('input[name="notification-previews"]');
    expect(s.set).toHaveBeenCalledWith(true);
    expect(must(r.el.querySelector<HTMLInputElement>('input[name="notification-previews"]')).checked).toBe(true);
  });

  it('a choice that could not be read can be read again on the spot', async () => {
    const s = source(true);
    s.get.mockRejectedValueOnce(new Error('down'));
    const r = await render(await seededStore(), { page: 'notifications', notifications: s });
    const box = () => must(r.el.querySelector<HTMLInputElement>('input[name="notification-previews"]'));
    expect(box().disabled).toBe(true);
    expect(r.text('[data-section="notifications"] [role="alert"]')).toContain('could not be loaded or saved');
    await r.click('[data-section="notifications"] .settings-row-after button');
    expect(box().disabled).toBe(false);
    expect(box().checked).toBe(true);
    expect(r.el.querySelector('[data-section="notifications"] [role="alert"]')).toBeNull();
  });

  it('a failed save keeps the previous choice and says so', async () => {
    const s = source(false, true);
    const r = await render(await seededStore(), { page: 'notifications', notifications: s });
    await r.click('input[name="notification-previews"]');
    expect(must(r.el.querySelector<HTMLInputElement>('input[name="notification-previews"]')).checked).toBe(false);
    expect(r.text('[data-section="notifications"] [role="alert"]')).toContain('could not be loaded or saved');
  });

  // P10.13: background push on this device is turned on by a click (the permission prompt comes from it, never on
  // load), off again through the backend; no switch where push is unavailable.
  it('turns background push on and off on this device only through the switch', async () => {
    const push = { available: true, active: vi.fn(() => Promise.resolve(false)), enable: vi.fn(() => Promise.resolve('enabled' as const)), disable: vi.fn(() => Promise.resolve()) };
    const r = await render(await seededStore(), { page: 'notifications', push, locale: 'tr' });
    const box = () => must(r.el.querySelector<HTMLInputElement>('input[name="notify-push"]'));
    expect(push.enable).not.toHaveBeenCalled();
    expect(box().checked).toBe(false);
    expect(must(box().labels?.[0] ?? null).textContent).toBe('Arka planda haber ver');
    await r.click('input[name="notify-push"]');
    expect(push.enable).toHaveBeenCalledTimes(1);
    expect(box().checked).toBe(true);
    await r.click('input[name="notify-push"]');
    expect(push.disable).toHaveBeenCalledTimes(1);
    expect(box().checked).toBe(false);
  });

  it('shows what this browser is, says so when the permission is refused, and shows no switch without push', async () => {
    const push = { available: true, active: vi.fn(() => Promise.resolve(true)), enable: vi.fn(() => Promise.resolve('refused' as const)), disable: vi.fn(() => Promise.resolve()) };
    const r = await render(await seededStore(), { page: 'notifications', push });
    expect(must(r.el.querySelector<HTMLInputElement>('input[name="notify-push"]')).checked).toBe(true);
    await r.click('input[name="notify-push"]');
    await r.click('input[name="notify-push"]');
    expect(must(r.el.querySelector<HTMLInputElement>('input[name="notify-push"]')).checked).toBe(false);
    expect(r.text('[data-section="notifications"] [role="alert"]')).toContain('not allowed');
    act(() => root?.unmount());
    host?.remove();
    const none = await render(await seededStore(), { page: 'notifications', push: { ...push, available: false } });
    expect(none.el.querySelector('input[name="notify-push"]')).toBeNull();
  });
});

describe('AI consent and models', () => {
  const model = (id: string, source: Model['source'], available = true): Model => ({
    model_id: id, provider: 'p', display_name: `Model ${id}`, source, available,
    capabilities: { complete: true, structured_output: true, rank: false, stream: false, max_context_tokens: 1000 } as Model['capabilities'],
  });
  const aiSource = (granted: boolean) => {
    let c: AiConsent = { granted, version: 'v1' };
    const list: ModelList = { revision: 1, models: [model('m1', 'managed'), model('m2', 'byok'), model('m3', 'managed', false)] };
    return {
      consent: vi.fn(() => Promise.resolve(c)),
      setConsent: vi.fn((g: boolean) => Promise.resolve((c = { granted: g, version: 'v1' }))),
      listModels: vi.fn(() => Promise.resolve(list)),
    };
  };

  it('a consent that cannot be withdrawn stays shown with the reason, on a server without AI (P21.11)', async () => {
    const ai = aiSource(true);
    ai.setConsent.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    const r = await render(await seededStore(), { page: 'privacy', ai });
    expect(ai.listModels).not.toHaveBeenCalled();
    await r.click('[data-action="ai-withdraw"]');
    expect(r.text('[data-section="ai"] [role="alert"]')).toBe(catalogues.en['ai.consent.failed']);
    await r.click('[data-action="ai-withdraw"]');
    expect(ai.setConsent).toHaveBeenLastCalledWith(false);
    expect(r.el.querySelector('[data-action="ai-withdraw"]')).toBeNull();
  });

  it('says AI is not offered without a source', async () => {
    const r = await render(await seededStore(), { page: 'privacy' });
    expect(r.el.querySelector('[data-ai="unavailable"]')).not.toBeNull();
  });

  it('grants and withdraws consent through the backend', async () => {
    const ai = aiSource(false);
    const r = await render(await seededStore(), { page: 'privacy', ai, server: identity({ features: ['ai'] }) });
    expect(r.el.querySelector('[data-ai-consent]')?.getAttribute('data-ai-consent')).toBe('not_granted');
    await r.click('[data-action="ai-allow"]');
    expect(ai.setConsent).toHaveBeenLastCalledWith(true);
    expect(r.el.querySelector('[data-ai-consent]')?.getAttribute('data-ai-consent')).toBe('granted');
    await r.click('[data-action="ai-withdraw"]');
    expect(ai.setConsent).toHaveBeenLastCalledWith(false);
    expect(r.el.querySelector('[data-ai-consent]')?.getAttribute('data-ai-consent')).toBe('not_granted');
  });

  it('lists only available models, each managed or BYOK', async () => {
    const r = await render(await seededStore(), { page: 'privacy', ai: aiSource(true), server: identity({ features: ['ai'] }) });
    const rows = [...r.el.querySelectorAll('.settings-models li')];
    expect(rows.map((li) => [li.getAttribute('data-model-id'), li.getAttribute('data-source')])).toEqual([['m1', 'managed'], ['m2', 'byok']]);
    expect(rows[1]?.textContent).toContain('Uses your own key');
  });
});

// P14.06: agent access (UX-15) is reached from Settings only when its REST façade (a DeveloperSource) is passed.
describe('Agent access (P14.06, ADR-0020 slice)', () => {
  const developer = (): DeveloperSource => ({
    listGrants: vi.fn(() => Promise.resolve([])),
    issueGrant: vi.fn(() => Promise.reject(new Error('unused'))),
    revokeGrant: vi.fn(() => Promise.reject(new Error('unused'))),
    listWebhooks: vi.fn(() => Promise.resolve([])),
    createWebhook: vi.fn(() => Promise.reject(new Error('unused'))),
    rotateSecret: vi.fn(() => Promise.reject(new Error('unused'))),
    deleteWebhook: vi.fn(() => Promise.reject(new Error('unused'))),
    deliveries: vi.fn(() => Promise.resolve([])),
    replay: vi.fn(() => Promise.reject(new Error('unused'))),
  });

  it('adds the agent access page, with the local mailboxes to grant', async () => {
    const source = developer();
    const r = await render(await seededStore(), { page: 'agents', developer: source, locale: 'tr' });
    expect(r.text('nav [data-settings-page="agents"]')).toBe('Ajan erişimi');
    expect(r.text('h1')).toBe('Ajan erişimi');
    expect([...r.el.querySelectorAll('[data-section]')].map((x) => x.getAttribute('data-section'))).toEqual(['developer']);
    expect(source.listGrants).toHaveBeenCalled();
    expect(source.listWebhooks).toHaveBeenCalled();
    await r.click('[data-action="grant-new"]');
    const grantable = [...r.el.querySelectorAll<HTMLInputElement>('input[name="grant-account"]')].map((i) => i.value);
    expect(grantable.sort()).toEqual(['acc-a', 'acc-b']);
    expect(r.text('[data-mcp="full"]')).toBe('https://mail.example.org/mcp');
  });

  it('has no agent access section without a source', async () => {
    const r = await render(await seededStore(), { page: 'agents' });
    expect(r.el.querySelector('[data-settings-page="agents"]')).toBeNull();
    expect(r.el.querySelector('[data-section="developer"]')).toBeNull();
    expect(r.el.querySelector('[data-developer]')).toBeNull();
  });
});
