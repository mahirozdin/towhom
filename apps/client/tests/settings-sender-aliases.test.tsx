// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.21 acceptance — Settings → Sender addresses (owner decision KR39, ADR-0027; contracts/openapi.yaml
// `listSenderAddresses`, `addSenderAlias`, `verifySenderAlias`, `removeSenderAlias`). Expected behaviour from the
// owner decision and the contract, not from the implementation:
//   * each mailbox lists its own address, a JMAP mailbox's provider identities (no add form: they are managed at the
//     provider) or an IMAP/SMTP mailbox's declared aliases with their state;
//   * an alias is added unverified; Verify is the member's action and calls the backend once; an accepted alias is
//     verified, a refused one says the provider refused it and can be verified again; Remove calls the backend once and
//     an alias already gone counts as removed;
//   * backend refusals say why (invalid address, duplicate, no permission, provider unreachable);
//   * P21.07: the name recipients see is empty until the member writes one, is shown in a preview, and can be removed;
//   * every mutation carries an Idempotency-Key; the section is part of Settings only with its source; EN + TR.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SenderAliases } from '../src/features/settings/SenderAliases';
import { Settings } from '../src/features/settings/Settings';
import { createSenderAliasSource, fromChoices, type SenderAliasApi } from '../src/features/settings/senderAliases';
import { ApiError, type SenderAddress } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type Locale, catalogues } from '../src/i18n';
import type { ServerIdentity } from '../src/session/handshake';
import type { MailStoreCaller } from '../src/store/mailbox';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The catalogue text itself (no fallback), so a missing Turkish key fails. */
const t = (key: string, locale: Locale = 'en') => catalogues[locale][key] ?? `MISSING ${key}`;

const IMAP = 'acc-imap';
const JMAP = 'acc-jmap';
const OWN = 'ayse@acme.com.tr';
const ALIAS_ID = '01900000-0000-7000-8000-0000000a1001';

const apiError = (status: number, code: ApiError['code']) =>
  new ApiError({ status, code, message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });

const own = (address: string): SenderAddress => ({ address, source: 'account', status: 'verified', usable: true });

function fakeApi(opts: { verifyAs?: 'verified' | 'failed'; addError?: ApiError; verifyError?: ApiError; removeError?: ApiError; nameError?: ApiError } = {}) {
  const aliases = new Map<string, SenderAddress[]>([
    [IMAP, [{ alias_id: ALIAS_ID, address: 'satis@acme.com.tr', source: 'declared', status: 'unverified', usable: false }]],
  ]);
  let next = 2;
  let name = '';
  const named = (a: SenderAddress): SenderAddress => (name ? { ...a, name } : a);
  const keys: string[] = [];
  const api = {
    listSenderAddresses: vi.fn((o: Parameters<SenderAliasApi['listSenderAddresses']>[0]) => Promise.resolve(o.accountId === JMAP
      ? { declarable: false, addresses: [own('can@fastmail.test'), { address: 'destek@fastmail.test', name: 'Destek', source: 'provider', status: 'verified', usable: true } as SenderAddress] }
      : { declarable: true, addresses: [named(own(OWN)), ...(aliases.get(o.accountId) ?? [])] })),
    addSenderAlias: vi.fn((o: Parameters<SenderAliasApi['addSenderAlias']>[0]) => {
      keys.push(o.idempotencyKey);
      if (opts.addError) return Promise.reject(opts.addError);
      const a: SenderAddress = { alias_id: `01900000-0000-7000-8000-0000000a100${next++}`, address: o.body.address, source: 'declared', status: 'unverified', usable: false };
      aliases.set(o.accountId, [...(aliases.get(o.accountId) ?? []), a]);
      return Promise.resolve(a);
    }),
    verifySenderAlias: vi.fn((o: Parameters<SenderAliasApi['verifySenderAlias']>[0]) => {
      keys.push(o.idempotencyKey);
      if (opts.verifyError) return Promise.reject(opts.verifyError);
      const list = aliases.get(o.accountId) ?? [];
      const status = opts.verifyAs ?? 'verified';
      const a = list.find((x) => x.alias_id === o.aliasId);
      if (!a) return Promise.reject(apiError(404, 'not_found'));
      const updated: SenderAddress = { ...a, status, usable: status === 'verified', ...(status === 'verified' ? { verified_at: '2026-12-17T10:00:00Z' } : {}) };
      aliases.set(o.accountId, list.map((x) => (x.alias_id === o.aliasId ? updated : x)));
      return Promise.resolve(updated);
    }),
    removeSenderAlias: vi.fn((o: Parameters<SenderAliasApi['removeSenderAlias']>[0]) => {
      keys.push(o.idempotencyKey);
      if (opts.removeError) return Promise.reject(opts.removeError);
      aliases.set(o.accountId, (aliases.get(o.accountId) ?? []).filter((x) => x.alias_id !== o.aliasId));
      return Promise.resolve({ alias_id: o.aliasId });
    }),
    setSenderName: vi.fn((o: Parameters<SenderAliasApi['setSenderName']>[0]) => {
      keys.push(o.idempotencyKey);
      if (opts.nameError) return Promise.reject(opts.nameError);
      name = o.body.name;
      return Promise.resolve(named(own(OWN)));
    }),
  };
  return { api, keys };
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
});

const settle = async () => {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};

async function mount(node: React.ReactNode, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<I18nProvider locale={locale}>{node}</I18nProvider>));
  await settle();
  const el = host;
  const q = <T extends HTMLElement = HTMLElement>(sel: string) => el.querySelector<T>(sel);
  return {
    el, q,
    text: (sel: string) => q(sel)?.textContent ?? '',
    click: async (sel: string) => {
      const b = q(sel);
      if (!b) throw new Error(`missing ${sel}`);
      await act(async () => b.click());
      await settle();
    },
    type: async (sel: string, v: string) => {
      const i = q<HTMLInputElement>(sel);
      if (!i) throw new Error(`missing ${sel}`);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(i, v);
        i.dispatchEvent(new Event('input', { bubbles: true }));
      });
    },
  };
}

const ONLY_IMAP = { accountId: IMAP, label: 'Acme IMAP' };
const ACCOUNTS = [ONLY_IMAP, { accountId: JMAP, label: 'Fastmail' }];
const imap = `[data-account="${IMAP}"]`;
const jmap = `[data-account="${JMAP}"]`;

describe('Sender addresses in Settings', () => {
  it('lists each mailbox: own address, provider identities without an add form, declared aliases with state', async () => {
    const { api } = fakeApi();
    const v = await mount(<SenderAliases source={createSenderAliasSource(api)} accounts={ACCOUNTS} />);
    expect(v.text(`${imap} h3`)).toBe('Acme IMAP');
    expect(v.q(`${imap} li[data-sender="account"]`)?.textContent).toContain(OWN);
    expect(v.q(`${imap} li[data-sender="declared"][data-status="unverified"]`)?.textContent).toContain('Not verified yet');
    expect(v.q(`${imap} form.settings-senders-add`)).not.toBeNull();
    expect(v.q(`${jmap} li[data-sender="provider"]`)?.textContent).toContain('destek@fastmail.test');
    expect(v.q(`${jmap} form.settings-senders-add`)).toBeNull();
    expect(v.text(jmap)).toContain(t('settings.senders.providerManaged'));
    // Own and provider addresses have no Verify/Remove.
    expect(v.el.querySelectorAll('[data-action="sender-remove"]')).toHaveLength(1);
  });

  it('adds an alias unverified, verifies it with one call, then it is verified', async () => {
    const { api, keys } = fakeApi();
    const v = await mount(<SenderAliases source={createSenderAliasSource(api)} accounts={[ONLY_IMAP]} />);
    await v.type(`${imap} input[name="sender-alias"]`, '  destek@acme.com.tr ');
    await v.click(`${imap} [data-action="sender-add"]`);
    expect(api.addSenderAlias).toHaveBeenCalledTimes(1);
    expect(api.addSenderAlias.mock.calls[0]?.[0]).toMatchObject({ accountId: IMAP, body: { address: 'destek@acme.com.tr' } });
    expect(v.text('[data-sender-notice="added"]')).toBe('destek@acme.com.tr was added. Verify it before you use it.');
    expect(v.q<HTMLInputElement>(`${imap} input[name="sender-alias"]`)?.value).toBe('');
    expect(v.el.querySelectorAll(`${imap} li[data-status="unverified"]`)).toHaveLength(2);

    await v.click(`${imap} [aria-label="Verify satis@acme.com.tr"]`);
    expect(api.verifySenderAlias).toHaveBeenCalledTimes(1);
    expect(api.verifySenderAlias.mock.calls[0]?.[0]).toMatchObject({ accountId: IMAP, aliasId: ALIAS_ID });
    expect(v.text('[data-sender-notice="verified"]')).toBe('satis@acme.com.tr is verified and can be used in From.');
    const li = [...v.el.querySelectorAll(`${imap} li[data-sender="declared"]`)].find((x) => x.textContent?.includes('satis@'));
    expect(li?.getAttribute('data-status')).toBe('verified');
    expect(li?.querySelector('[data-action="sender-verify"]')).toBeNull();
    expect(new Set(keys).size).toBe(2);
  });

  it('the name recipients see: empty at first, previewed, saved with one call, removed by saving it empty', async () => {
    const { api, keys } = fakeApi();
    const v = await mount(<SenderAliases source={createSenderAliasSource(api)} accounts={[ONLY_IMAP]} />, 'tr');
    const field = `${imap} input[name="sender-name"]`;
    const save = () => v.q<HTMLButtonElement>(`${imap} [data-action="sender-name"]`);
    expect(v.q<HTMLInputElement>(field)?.value).toBe('');
    expect(v.text(`${imap} [data-part="sender-preview"]`)).toBe(`Alıcılar şunu görür: ${OWN}`);
    expect(save()?.getAttribute('aria-disabled')).toBe('true');
    await v.type(field, '  Ayşe Yılmaz ');
    expect(v.text(`${imap} [data-part="sender-preview"]`)).toBe(`Alıcılar şunu görür: Ayşe Yılmaz <${OWN}>`);
    await v.click(`${imap} [data-action="sender-name"]`);
    expect(api.setSenderName.mock.calls.map((c) => c[0])).toMatchObject([{ accountId: IMAP, body: { name: 'Ayşe Yılmaz' } }]);
    expect(v.text('[data-sender-notice="named"]')).toBe(`Alıcılar artık ${OWN} adresiyle birlikte bu adı görür.`);
    expect(v.q<HTMLInputElement>(field)?.value).toBe('Ayşe Yılmaz');
    await v.type(field, '');
    await v.click(`${imap} [data-action="sender-name"]`);
    expect(api.setSenderName.mock.calls[1]?.[0]).toMatchObject({ body: { name: '' } });
    expect(v.q('[data-sender-notice="unnamed"]')).not.toBeNull();
    expect(new Set(keys).size).toBe(2);
  });

  it('a refused name says that it is the name, and stays in the field', async () => {
    const { api } = fakeApi({ nameError: apiError(400, 'bad_request') });
    const v = await mount(<SenderAliases source={createSenderAliasSource(api)} accounts={[ONLY_IMAP]} />);
    await v.type(`${imap} input[name="sender-name"]`, 'A');
    await v.click(`${imap} [data-action="sender-name"]`);
    expect(v.text('[data-sender-problem="bad_name"]')).toBe(t('settings.senders.problem.bad_name'));
    expect(v.q<HTMLInputElement>(`${imap} input[name="sender-name"]`)?.value).toBe('A');
  });

  it('a refused alias says so and stays verifiable', async () => {
    const { api } = fakeApi({ verifyAs: 'failed' });
    const v = await mount(<SenderAliases source={createSenderAliasSource(api)} accounts={[ONLY_IMAP]} />);
    await v.click(`${imap} [data-action="sender-verify"]`);
    expect(v.text('[data-sender-notice="failed"]')).toContain('Your provider refused satis@acme.com.tr');
    expect(v.q(`${imap} li[data-status="failed"] [data-action="sender-verify"]`)).not.toBeNull();
  });

  it('removes an alias with one call; an alias already gone counts as removed', async () => {
    for (const removeError of [undefined, apiError(404, 'not_found')]) {
      const { api } = fakeApi(removeError ? { removeError } : {});
      const v = await mount(<SenderAliases source={createSenderAliasSource(api)} accounts={[ONLY_IMAP]} />);
      await v.click(`${imap} [aria-label="Remove satis@acme.com.tr"]`);
      expect(api.removeSenderAlias).toHaveBeenCalledTimes(1);
      expect(v.text('[data-sender-notice="removed"]')).toBe('satis@acme.com.tr was removed.');
      expect(v.q('[data-sender-problem]')).toBeNull();
      act(() => root?.unmount());
      root = null;
      host?.remove();
    }
  });

  it('says why the backend refused', async () => {
    const cases: [ApiError, string][] = [
      [apiError(400, 'bad_request'), 'invalid'],
      [apiError(409, 'conflict'), 'duplicate'],
      [apiError(403, 'scope_required'), 'not_allowed'],
      [apiError(500, 'internal'), 'failed'],
    ];
    for (const [addError, problem] of cases) {
      const { api } = fakeApi({ addError });
      const v = await mount(<SenderAliases source={createSenderAliasSource(api)} accounts={[ONLY_IMAP]} />);
      await v.type(`${imap} input[name="sender-alias"]`, OWN);
      await v.click(`${imap} [data-action="sender-add"]`);
      expect(v.q(`[data-sender-problem="${problem}"]`)?.textContent).toBe(t(`settings.senders.problem.${problem}`));
      act(() => root?.unmount());
      root = null;
      host?.remove();
    }
    const { api } = fakeApi({ verifyError: apiError(503, 'provider_unavailable') });
    const v = await mount(<SenderAliases source={createSenderAliasSource(api)} accounts={[ONLY_IMAP]} />);
    await v.click(`${imap} [data-action="sender-verify"]`);
    expect(v.q('[data-sender-problem="unavailable"]')).not.toBeNull();
    expect(v.q(`${imap} li[data-status="unverified"]`)).not.toBeNull();
  });

  it('a failed load says so', async () => {
    const source = { ...createSenderAliasSource(fakeApi().api), list: () => Promise.reject(new Error('offline')) };
    const v = await mount(<SenderAliases source={source} accounts={[ONLY_IMAP]} />);
    expect(v.text(`${imap} [role="alert"]`)).toBe(t('settings.senders.loadFailed'));
  });

  it('Turkish', async () => {
    const { api } = fakeApi();
    const v = await mount(<SenderAliases source={createSenderAliasSource(api)} accounts={ACCOUNTS} />, 'tr');
    expect(v.q(`${imap} [data-action="sender-verify"]`)?.textContent).toBe(catalogues.tr['settings.senders.verify']);
    expect(v.text(jmap)).toContain(catalogues.tr['settings.senders.providerManaged']);
  });
});

describe('From choices', () => {
  it('offers usable addresses only, the own address first, each once', () => {
    const list: SenderAddress[] = [
      { address: 'Destek@Acme.com.tr', source: 'provider', status: 'verified', usable: true },
      { address: 'yeni@acme.com.tr', source: 'declared', status: 'unverified', usable: false },
      own(OWN),
      { address: 'destek@acme.com.tr', source: 'declared', status: 'verified', usable: true },
      { address: 'red@acme.com.tr', source: 'declared', status: 'failed', usable: false },
    ];
    expect(fromChoices(list).map((a) => a.address)).toEqual([OWN, 'Destek@Acme.com.tr']);
    expect(fromChoices([])).toEqual([]);
  });
});

describe('Settings integration', () => {
  const server = {
    address: { kind: 'official' }, endpoint: { httpBase: 'https://api.example/v1', wsBase: 'wss://api.example/v1' },
    instanceId: 'official', name: 'ToWhom', official: true, apiVersion: '1', features: [], webPush: false, mobilePush: 'none',
  } as unknown as ServerIdentity;
  const store = { call: vi.fn((m: string) => Promise.resolve(m === 'listAccounts' ? [{ accountId: 'acc-a', providerPreset: 'other', connectionState: 'connected' }] : [])) } as unknown as MailStoreCaller;
  const manage = async (el: HTMLElement) => {
    await act(async () => el.querySelector<HTMLElement>('[data-action="account-manage"]')?.click());
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  };

  it('shows the section only with its source, in English and Turkish', async () => {
    for (const locale of ['en', 'tr'] as const) {
      const v = await mount(<Settings store={store} server={server} checkServer={vi.fn()} onSwitchServer={vi.fn()}
        senders={createSenderAliasSource(fakeApi().api)} />, locale);
      await manage(v.el);
      expect(v.q('#settings-senders-title')?.textContent).toBe(t('settings.senders.title', locale));
      act(() => root?.unmount());
      root = null;
      host?.remove();
    }
    const v = await mount(<Settings store={store} server={server} checkServer={vi.fn()} onSwitchServer={vi.fn()} />);
    await manage(v.el);
    expect(v.q('#settings-offline')).not.toBeNull();
    expect(v.q('#settings-senders')).toBeNull();
  });

  it('has every new string in both languages', () => {
    const keys = Object.keys(catalogues.en).filter((k) => k.startsWith('settings.senders.') || k === 'mail.compose.from');
    expect(keys.length).toBeGreaterThan(25);
    for (const k of keys) expect(catalogues.tr[k], k).toBeTruthy();
  });
});
