// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P17.15 acceptance — the client's product telemetry opt-in. Expected behaviour comes from the task ("the client
// opt-in setting (EN+TR, default off)"), docs/operations/observability.md (telemetry is opt-in aggregate usage
// counts, never body, subject or sender; I-15) and contracts/openapi.yaml (`getTelemetryConsent`,
// `setTelemetryConsent` with an Idempotency-Key) — not from the implementation:
//   * the switch starts off when the member never chose, and shows the backend's recorded choice otherwise;
//   * turning it on or off records the choice at the backend once (idempotency key, the acting organization) and
//     the switch shows what the backend now holds; a failed load or save says so and leaves the choice unchanged;
//   * the switch lives in the Privacy section only with a source; its text says it is off by default and never
//     sends mail, subjects or senders — in English and Turkish.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Settings } from '../src/features/settings/Settings';
import { type TelemetryConsentApi, createTelemetryConsentSource } from '../src/features/settings/settings';
import { ApiError, type TelemetryConsent } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type Locale, catalogues } from '../src/i18n';
import type { ServerIdentity } from '../src/session/handshake';
import type { MailStoreCaller } from '../src/store/mailbox';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VERSION = 'product-telemetry/1';
const ORG = '01900000-0000-7000-8000-00000000a001';

function telemetryApi(initial: boolean, o: { failGet?: boolean; failSet?: boolean } = {}) {
  let opted = initial;
  const api = {
    getTelemetryConsent: vi.fn((req?: Parameters<TelemetryConsentApi['getTelemetryConsent']>[0]): Promise<TelemetryConsent> => (o.failGet || req?.signal?.aborted
      ? Promise.reject(new ApiError({ status: 500, code: 'internal', message: 'x', retryable: true, requestId: undefined, retryAfterSeconds: undefined }))
      : Promise.resolve({ opted_in: opted, version: VERSION }))),
    setTelemetryConsent: vi.fn((req: Parameters<TelemetryConsentApi['setTelemetryConsent']>[0]): Promise<TelemetryConsent> => {
      if (o.failSet) return Promise.reject(new Error('offline'));
      opted = req.body.opted_in;
      return Promise.resolve({ opted_in: opted, version: VERSION });
    }),
  };
  return api;
}

const server = {
  address: { kind: 'official' }, endpoint: { httpBase: 'https://api.example/v1', wsBase: 'wss://api.example/v1' },
  instanceId: 'official', name: 'ToWhom', official: true, apiVersion: '1', features: [], webPush: false, mobilePush: 'none',
} as unknown as ServerIdentity;
const store = { call: vi.fn(() => Promise.resolve([])) } as unknown as MailStoreCaller;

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

async function mount(api: ReturnType<typeof telemetryApi> | null, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  let n = 0;
  const source = api ? createTelemetryConsentSource(api, { organizationId: ORG, newKey: () => `key-${++n}` }) : undefined;
  await act(async () => root?.render(
    <I18nProvider locale={locale}>
      <Settings page="privacy" store={store} server={server} checkServer={vi.fn()} onSwitchServer={vi.fn()}
        {...(source ? { telemetry: source } : {})} />
    </I18nProvider>,
  ));
  await settle();
  const el = host;
  const box = () => el.querySelector<HTMLInputElement>('#settings-privacy input[name="product-telemetry"]');
  return {
    el, box,
    toggle: async () => {
      const b = box();
      if (!b) throw new Error('no switch');
      await act(async () => b.click());
      await settle();
    },
  };
}

describe('product telemetry opt-in', () => {
  it('starts off for a member who never chose and records an opt-in once', async () => {
    const api = telemetryApi(false);
    const v = await mount(api);
    expect(v.box()?.checked).toBe(false);
    expect(api.setTelemetryConsent).not.toHaveBeenCalled();
    await v.toggle();
    expect(api.setTelemetryConsent).toHaveBeenCalledTimes(1);
    expect(api.setTelemetryConsent).toHaveBeenCalledWith({ idempotencyKey: 'key-1', organizationId: ORG, body: { opted_in: true } });
    expect(v.box()?.checked).toBe(true);
    expect(api.getTelemetryConsent.mock.calls[0]?.[0]).toMatchObject({ organizationId: ORG });
  });

  it('shows a recorded opt-in and withdraws it with a fresh key', async () => {
    const api = telemetryApi(true);
    const v = await mount(api);
    expect(v.box()?.checked).toBe(true);
    await v.toggle();
    expect(api.setTelemetryConsent).toHaveBeenCalledWith({ idempotencyKey: 'key-1', organizationId: ORG, body: { opted_in: false } });
    expect(v.box()?.checked).toBe(false);
  });

  it('says so when the choice cannot be loaded or saved, and keeps the recorded choice', async () => {
    const lost = telemetryApi(false, { failGet: true });
    const down = await mount(lost);
    expect(down.box()?.disabled).toBe(true); // P22.07: the switch waits instead of being absent
    expect(down.el.querySelector('#settings-privacy [role="alert"]')?.textContent).toBe(`${catalogues.en['settings.privacy.telemetry.failed']} Try again`);
    // read again on the spot (P22 review r1)
    await act(async () => down.el.querySelector<HTMLElement>('#settings-privacy .settings-telemetry [role="alert"] button')?.click());
    expect(lost.getTelemetryConsent).toHaveBeenCalledTimes(2);
    act(() => root?.unmount());
    host?.remove();

    const api = telemetryApi(false, { failSet: true });
    const v = await mount(api);
    await v.toggle();
    expect(api.setTelemetryConsent).toHaveBeenCalledTimes(1);
    expect(v.el.querySelector('#settings-privacy [role="alert"]')?.textContent).toBe(catalogues.en['settings.privacy.telemetry.failed']);
    expect(v.box()?.checked).toBe(false);
  });

  it('is part of Privacy only with a source, in English and Turkish', async () => {
    for (const locale of ['en', 'tr'] as const) {
      const v = await mount(telemetryApi(false), locale);
      const section = v.el.querySelector('#settings-privacy');
      expect(section?.textContent).toContain(catalogues[locale]['settings.privacy.telemetry.label']);
      expect(section?.textContent).toContain(catalogues[locale]['settings.privacy.telemetry.hint']);
      act(() => root?.unmount());
      host?.remove();
    }
    const v = await mount(null);
    expect(v.box()).toBeNull();
    expect(v.el.querySelector('#settings-privacy')).not.toBeNull();
  });

  it('states default off and no mail content, in both languages', () => {
    const keys = Object.keys(catalogues.en).filter((k) => k.startsWith('settings.privacy.telemetry.'));
    expect(keys.sort()).toEqual(['settings.privacy.telemetry.failed', 'settings.privacy.telemetry.hint', 'settings.privacy.telemetry.label']);
    for (const k of keys) {
      expect(catalogues.tr[k], k).toBeTruthy();
      expect(catalogues.tr[k], k).not.toBe(catalogues.en[k]);
    }
    expect(catalogues.en['settings.privacy.telemetry.hint']).toMatch(/^Off unless you turn it on\./);
    expect(catalogues.en['settings.privacy.telemetry.hint']).toMatch(/never your mail, subjects or senders/);
    expect(catalogues.tr['settings.privacy.telemetry.hint']).toMatch(/^Siz açmadıkça kapalıdır\./);
    expect(catalogues.tr['settings.privacy.telemetry.hint']).toMatch(/asla gönderilmez/);
  });
});
