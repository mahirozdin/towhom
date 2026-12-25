// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.11 acceptance — Settings: BYOK keys and account export / deletion (UX-12). Expected behaviour comes from the task
// (docs/todo/open-detail.md#p1211: "key added with consent, never shown again; export download; deletion confirmed,
// with the retention rule of ADR-0015"), docs/architecture/ai-gateway.md (BYOK only with explicit consent, never
// echoed), ADR-0015 (deletion completed within 30 days; billing and audit retention are the legal exceptions) and
// contracts/openapi.yaml (`listByokKeys`, `putByokKey`, `revokeByokKey`, `exportAccountData`,
// `requestAccountDeletion` with 401 step_up_required) — not from the implementation:
//   * stored keys are listed by provider, custom URL and the date of consent, never the key; removing one calls the
//     backend once and an already removed one counts as removed;
//   * a key is sent only with the consent ticked (bound to the consent text version) and a plausible shape; after
//     it is stored the key field is empty and the key is nowhere on screen; backend refusals say why;
//   * the export downloads the backend's document as `towhom-export-<date>.json`; a failure says so;
//   * deletion states the 30-day rule and the legal exceptions first, needs an explicit confirmation, can be kept,
//     calls the backend once, then tells the completion date and hands over to sign-out; a stale sign-in asks for a
//     fresh one and does not sign out;
//   * the sections are part of Settings when their sources exist; every string exists in English and Turkish.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountData, ByokKeys } from '../src/features/settings/AccountData';
import { Settings } from '../src/features/settings/Settings';
import {
  BYOK_CONSENT_VERSION, type AccountDataApi, type ByokApi, createAccountDataSource, createByokSource, exportFileName,
} from '../src/features/settings/accountData';
import { ApiError, type AccountDeletion, type AccountExport, type ByokKey } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type Locale, catalogues } from '../src/i18n';
import type { ServerIdentity } from '../src/session/handshake';
import type { MailStoreCaller } from '../src/store/mailbox';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SECRET = 'sk-canary-p1211-Ünlü-free-9f2c';
const VALID = 'sk-canary-p1211-9f2c7a';

const apiError = (status: number, code: ApiError['code']) =>
  new ApiError({ status, code, message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });

const KEY_OWN: ByokKey = {
  key_id: '01900000-0000-7000-8000-0000000b0001', provider: 'own', base_url: 'https://models.example.com/v1',
  consent_version: BYOK_CONSENT_VERSION, consented_at: '2026-12-10T08:00:00.000Z',
};

function byokApi(initial: ByokKey[] = [KEY_OWN]) {
  let keys = [...initial];
  const api = {
    listByokKeys: vi.fn(() => Promise.resolve({ keys: [...keys] })),
    putByokKey: vi.fn((o: Parameters<ByokApi['putByokKey']>[0]) => {
      const stored: ByokKey = {
        key_id: '01900000-0000-7000-8000-0000000b0002', provider: o.provider, consent_version: o.body.consent.version,
        consented_at: '2026-12-17T09:00:00.000Z', ...(o.body.base_url ? { base_url: o.body.base_url } : {}),
      };
      keys = [...keys.filter((k) => k.provider !== o.provider), stored];
      return Promise.resolve(stored);
    }),
    revokeByokKey: vi.fn((o: Parameters<ByokApi['revokeByokKey']>[0]) => {
      keys = keys.filter((k) => k.provider !== o.provider);
      return Promise.resolve({ provider: o.provider });
    }),
  };
  return api;
}

const EXPORT: AccountExport = {
  format: 'towhom.account-export.v1', generated_at: '2026-12-17T10:11:12.000Z',
  profile: { user_id: 'u-1', locale: 'tr', organization_id: 'org-1', organizations: [] },
  accounts: [], consents: [], sessions: [], byok_keys: [KEY_OWN],
};
const DELETION: AccountDeletion = {
  deletion_id: '01900000-0000-7000-8000-0000000d0001', state: 'requested', requested_at: '2026-12-17T10:00:00.000Z',
  complete_by: '2027-01-16T10:00:00.000Z', sessions_revoked: 2,
};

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
      if (!b) throw new Error(`no ${sel}`);
      await act(async () => b.click());
      await settle();
    },
    type: async (sel: string, value: string) => {
      const input = q<HTMLInputElement>(sel);
      if (!input) throw new Error(`no ${sel}`);
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      await act(async () => {
        setter?.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    },
    submit: async (sel: string) => {
      const f = q<HTMLFormElement>(sel);
      if (!f) throw new Error(`no ${sel}`);
      await act(async () => f.requestSubmit());
      await settle();
    },
  };
}

const t = (key: string, params: Record<string, string | number> = {}, locale: Locale = 'en') =>
  Object.entries(params).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), catalogues[locale][key] ?? `MISSING ${key}`);

describe('BYOK keys', () => {
  it('lists stored keys by provider, URL and consent date, never the key', async () => {
    const api = byokApi();
    const v = await mount(<ByokKeys source={createByokSource(api)} providers={['own']} />);
    const row = v.q('[data-provider="own"]');
    expect(row?.textContent).toContain('own');
    expect(row?.textContent).toContain('https://models.example.com/v1');
    expect(row?.textContent).toContain('Dec 10, 2026');
    expect(v.el.textContent).not.toContain(SECRET);
    expect(v.q<HTMLInputElement>('input[name="byok-key"]')?.type).toBe('password');
    // The server's BYOK provider is offered.
    expect(v.q<HTMLInputElement>('input[name="byok-provider"]')?.value).toBe('own');
  });

  it('sends a key only with consent and a plausible shape', async () => {
    const api = byokApi([]);
    const v = await mount(<ByokKeys source={createByokSource(api)} providers={['own']} />);
    expect(v.text('.settings-byok')).toContain(t('settings.byok.none'));
    expect(v.q<HTMLButtonElement>('[data-action="byok-save"]')?.disabled).toBe(true);
    await v.type('input[name="byok-key"]', VALID);
    // No consent: nothing is sent.
    await v.submit('form.settings-byok-add');
    expect(v.q('[data-byok-problem]')?.textContent).toBe(t('settings.byok.problem.consent'));
    expect(api.putByokKey).not.toHaveBeenCalled();
    // Consent, but a key with a space and a plaintext URL: nothing is sent.
    await v.click('input[name="byok-consent"]');
    await v.type('input[name="byok-key"]', 'sk has space 123');
    await v.submit('form.settings-byok-add');
    expect(v.q('[data-byok-problem]')?.textContent).toBe(t('settings.byok.problem.invalid'));
    await v.type('input[name="byok-key"]', VALID);
    await v.type('input[name="byok-base-url"]', 'http://models.example.com/v1');
    await v.submit('form.settings-byok-add');
    expect(v.q('[data-byok-problem]')?.textContent).toBe(t('settings.byok.problem.invalid'));
    expect(api.putByokKey).not.toHaveBeenCalled();
  });

  it('stores a key with consent and never shows it again', async () => {
    const api = byokApi([]);
    const v = await mount(<ByokKeys source={createByokSource(api, { organizationId: 'org-1', newKey: () => 'k-1' })} providers={[]} />);
    await v.type('input[name="byok-provider"]', 'own');
    await v.type('input[name="byok-key"]', VALID);
    await v.type('input[name="byok-base-url"]', 'https://models.example.com/v1');
    await v.click('input[name="byok-consent"]');
    await v.submit('form.settings-byok-add');
    expect(api.putByokKey).toHaveBeenCalledTimes(1);
    expect(api.putByokKey.mock.calls[0]?.[0]).toEqual({
      provider: 'own', idempotencyKey: 'k-1', organizationId: 'org-1',
      body: { key: VALID, base_url: 'https://models.example.com/v1', consent: { accepted: true, version: BYOK_CONSENT_VERSION } },
    });
    expect(v.q('[data-byok-notice="saved"]')?.textContent).toBe(t('settings.byok.saved', { provider: 'own' }));
    expect(v.q<HTMLInputElement>('input[name="byok-key"]')?.value).toBe('');
    expect(v.q<HTMLInputElement>('input[name="byok-consent"]')?.checked).toBe(false);
    expect(v.q('[data-provider="own"]')).not.toBeNull();
    expect(v.el.innerHTML).not.toContain(VALID);
  });

  it('says why the backend refused a key', async () => {
    for (const [err, key] of [
      [apiError(403, 'consent_required'), 'settings.byok.problem.consent'],
      [apiError(403, 'ai_unavailable'), 'settings.byok.problem.not_allowed'],
      [apiError(400, 'bad_request'), 'settings.byok.problem.invalid'],
      [apiError(503, 'provider_unavailable'), 'settings.byok.problem.unavailable'],
      [new Error('network'), 'settings.byok.problem.failed'],
    ] as const) {
      const api = byokApi([]);
      api.putByokKey.mockImplementationOnce(() => Promise.reject(err));
      const v = await mount(<ByokKeys source={createByokSource(api)} providers={['own']} />);
      await v.type('input[name="byok-key"]', VALID);
      await v.click('input[name="byok-consent"]');
      await v.submit('form.settings-byok-add');
      expect(v.q('[data-byok-problem]')?.textContent).toBe(t(key));
      // The member can correct and retry: the key stays in the field until it is stored.
      expect(v.q<HTMLInputElement>('input[name="byok-key"]')?.value).toBe(VALID);
      act(() => root?.unmount());
      host?.remove();
    }
  });

  it('removes a key at once; one already gone counts as removed', async () => {
    const api = byokApi();
    const v = await mount(<ByokKeys source={createByokSource(api, { newKey: () => 'k-r' })} providers={[]} />);
    await v.click('[data-action="byok-remove"]');
    expect(api.revokeByokKey).toHaveBeenCalledWith({ provider: 'own', idempotencyKey: 'k-r' });
    expect(v.q('[data-byok-notice="removed"]')?.textContent).toBe(t('settings.byok.removed', { provider: 'own' }));
    expect(v.q('[data-provider="own"]')).toBeNull();

    const gone = byokApi();
    gone.revokeByokKey.mockImplementationOnce(() => Promise.reject(apiError(404, 'not_found')));
    await expect(createByokSource(gone).remove('own')).resolves.toBeUndefined();
    const failing = byokApi();
    failing.revokeByokKey.mockImplementationOnce(() => Promise.reject(apiError(500, 'internal')));
    await expect(createByokSource(failing).remove('own')).rejects.toBeInstanceOf(ApiError);
  });
});

function dataApi() {
  return {
    exportAccountData: vi.fn<AccountDataApi['exportAccountData']>(() => Promise.resolve(EXPORT)),
    requestAccountDeletion: vi.fn<AccountDataApi['requestAccountDeletion']>(() => Promise.resolve(DELETION)),
  };
}

describe('Your data', () => {
  it('downloads the export as a dated JSON file', async () => {
    const api = dataApi();
    const save = vi.fn();
    const v = await mount(<AccountData source={createAccountDataSource(api, { organizationId: 'org-1', newKey: () => 'k-e' })} save={save} />);
    await v.click('[data-action="data-export"]');
    expect(api.exportAccountData).toHaveBeenCalledWith({ idempotencyKey: 'k-e', organizationId: 'org-1' });
    expect(save).toHaveBeenCalledTimes(1);
    const [name, text] = save.mock.calls[0] as [string, string];
    expect(name).toBe('towhom-export-2026-12-17.json');
    expect(JSON.parse(text)).toEqual(EXPORT);
    expect(v.q('[data-export="done"]')?.textContent).toBe(t('settings.data.export.done'));
    expect(exportFileName({ generated_at: 'garbage' })).toBe('towhom-export-data.json');
  });

  it('says so when the export fails', async () => {
    const api = dataApi();
    api.exportAccountData.mockImplementationOnce(() => Promise.reject(apiError(500, 'internal')));
    const save = vi.fn();
    const v = await mount(<AccountData source={createAccountDataSource(api)} save={save} />);
    await v.click('[data-action="data-export"]');
    expect(save).not.toHaveBeenCalled();
    expect(v.text('[role="alert"]')).toBe(t('settings.data.export.failed'));
  });

  it('states the retention rule, confirms, then requests deletion once and hands over to sign-out', async () => {
    const api = dataApi();
    const onDeleted = vi.fn();
    const v = await mount(<AccountData source={createAccountDataSource(api, { newKey: () => 'k-d' })} save={vi.fn()} onDeleted={onDeleted} />);
    expect(v.el.textContent).toContain(t('settings.data.delete.retention', { days: 30 }));
    expect(v.el.textContent).toContain(t('settings.data.delete.provider'));
    // Keep my account: nothing happens.
    await v.click('[data-action="data-delete"]');
    expect(v.q('[role="alertdialog"]')).not.toBeNull();
    await v.click('[data-action="data-delete-cancel"]');
    expect(v.q('[role="alertdialog"]')).toBeNull();
    expect(api.requestAccountDeletion).not.toHaveBeenCalled();
    // The confirmation needs the explicit tick.
    await v.click('[data-action="data-delete"]');
    expect(v.q<HTMLButtonElement>('[data-action="data-delete-confirm"]')?.disabled).toBe(true);
    await v.click('input[name="delete-understood"]');
    await v.click('[data-action="data-delete-confirm"]');
    expect(api.requestAccountDeletion).toHaveBeenCalledTimes(1);
    expect(api.requestAccountDeletion).toHaveBeenCalledWith({ idempotencyKey: 'k-d' });
    expect(v.q('[data-deletion="requested"]')?.textContent).toBe(t('settings.data.delete.requested', { date: 'Jan 16, 2027' }));
    expect(onDeleted).toHaveBeenCalledWith(DELETION);
  });

  it('asks for a fresh sign-in on step-up and does not sign out', async () => {
    const api = dataApi();
    api.requestAccountDeletion.mockImplementationOnce(() => Promise.reject(apiError(401, 'step_up_required')));
    const onDeleted = vi.fn();
    const v = await mount(<AccountData source={createAccountDataSource(api)} save={vi.fn()} onDeleted={onDeleted} />);
    await v.click('[data-action="data-delete"]');
    await v.click('input[name="delete-understood"]');
    await v.click('[data-action="data-delete-confirm"]');
    expect(v.q('[data-deletion="step_up"]')?.textContent).toBe(t('settings.data.delete.problem.step_up'));
    expect(v.q('[data-deletion="step_up"]')?.textContent).toContain('did not confirm a recent sign-in'); // P20.15
    expect(onDeleted).not.toHaveBeenCalled();
    // The member can try again after signing in.
    expect(v.q('[data-action="data-delete"]')).not.toBeNull();
  });

  it('tells the owner of a team with other members to remove them first and does not sign out (KR44)', async () => {
    const api = dataApi();
    api.requestAccountDeletion.mockImplementationOnce(() => Promise.reject(apiError(409, 'owner_of_team')));
    const onDeleted = vi.fn();
    const v = await mount(<AccountData source={createAccountDataSource(api)} save={vi.fn()} onDeleted={onDeleted} />);
    await v.click('[data-action="data-delete"]');
    await v.click('input[name="delete-understood"]');
    await v.click('[data-action="data-delete-confirm"]');
    expect(v.q('[data-deletion="owner_of_team"]')?.textContent).toBe(t('settings.data.delete.problem.owner_of_team'));
    expect(onDeleted).not.toHaveBeenCalled();
  });
});

describe('Settings integration', () => {
  const server: ServerIdentity = {
    address: { kind: 'official' }, endpoint: { httpBase: 'https://api.example/v1', wsBase: 'wss://api.example/v1' } as ServerIdentity['endpoint'],
    instanceId: 'official', name: 'ToWhom', official: true, apiVersion: '1', features: ['ai'], webPush: false,
    mobilePush: 'none' as ServerIdentity['mobilePush'],
  } as ServerIdentity;
  const store = { call: vi.fn(() => Promise.resolve([])) } as unknown as MailStoreCaller;
  const ai = {
    consent: () => Promise.resolve({ granted: false, version: 'ai-1' }),
    setConsent: () => Promise.resolve({ granted: true, version: 'ai-1' }),
    listModels: () => Promise.resolve({ revision: 1, models: [] }),
  } as never;

  it('shows the key and data sections only with their sources, in English and Turkish', async () => {
    for (const locale of ['en', 'tr'] as const) {
      const v = await mount(
        <Settings store={store} server={server} checkServer={vi.fn()} onSwitchServer={vi.fn()} ai={ai}
          byok={createByokSource(byokApi())} accountData={createAccountDataSource(dataApi())} />, locale);
      expect(v.q('#settings-data')).not.toBeNull();
      expect(v.text('#settings-data-title')).toBe(t('settings.data.title', {}, locale));
      expect(v.q('#settings-ai .settings-byok')).not.toBeNull();
      expect(v.q('nav a[href="#settings-data"]')).not.toBeNull();
      act(() => root?.unmount());
      host?.remove();
    }
    const v = await mount(<Settings store={store} server={server} checkServer={vi.fn()} onSwitchServer={vi.fn()} ai={ai} />);
    expect(v.q('#settings-data')).toBeNull();
    expect(v.q('.settings-byok')).toBeNull();
  });

  it('has every new string in both languages', () => {
    const keys = Object.keys(catalogues.en).filter((k) => k.startsWith('settings.byok.') || k.startsWith('settings.data.'));
    expect(keys.length).toBeGreaterThan(30);
    for (const k of keys) {
      expect(catalogues.tr[k], k).toBeTruthy();
      expect(catalogues.tr[k], k).not.toBe(catalogues.en[k]);
    }
  });
});
