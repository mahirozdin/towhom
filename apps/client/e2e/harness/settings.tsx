// SPDX-License-Identifier: AGPL-3.0-only
// Settings with every source it can have (P22.07, e2e/settings.spec.ts): three mailboxes, one of which the provider refused,
// one agent request, tokens and webhooks. Query: page, theme, dir, textScale, locale.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyAppearance } from '../../src/design/appearance';
import { baseCss } from '../../src/design/css/base';
import { mailCss } from '../../src/design/css/mail';
import { installStyles } from '../../src/design/install';
import { buildStylesheet } from '../../src/design/stylesheet';
import { ReconnectContext, type Reconnector } from '../../src/features/mailboxes/reconnect';
import { AppLockStore } from '../../src/features/security/deviceSecurity';
import { SETTINGS_PAGES, Settings, type SettingsProps } from '../../src/features/settings/Settings';
import type { Locale } from '../../src/i18n';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { MailStoreCaller } from '../../src/store/mailbox';

const params = new URLSearchParams(globalThis.location.search);
const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, {
  theme: params.get('theme') === 'dark' ? 'dark' : 'light', motion: 'reduced', textScale: Number(params.get('textScale') ?? '1'),
});
document.documentElement.dir = params.get('dir') === 'rtl' ? 'rtl' : 'ltr';
document.documentElement.lang = locale;
installStyles('tokens', buildStylesheet());
installStyles('entry', baseCss);
installStyles('mail', mailCss);

const HOST = 'https://posta.kuzeyatolye.example';
const NOW = new Date('2026-12-24T12:00:00Z');
const never = () => Promise.reject(new Error('unused'));
const ACCOUNTS = [
  ['a-1', 'gmail', 'auth_required', 'deniz.aksoy@posta.example'],
  ['a-2', 'google_workspace', 'connected', 'deniz@kuzeyatolye.example'],
  ['a-3', 'fastmail', 'degraded', 'iletisim.ve.gonulluler.koordinasyonu@kiyidernegi-uzun-alan-adi.example'],
] as const;
const settings = new Map<string, unknown>([['compose.signature.a-1', 'Deniz Aksoy\nKuzey Atölye, sergi tasarımı']]);
const answers: Record<string, (...a: never[]) => unknown> = {
  listAccounts: () => ACCOUNTS.map(([accountId, providerPreset, connectionState]) => ({ accountId, providerPreset, connectionState })),
  listOfflineScopes: () => ACCOUNTS.map(([accountId]) => ({ accountId, scope: 90, explicit: true, cachedBodies: 1240, cachedBytes: 48_000_000 })),
  listSyncHealth: () => ACCOUNTS.map(([accountId], i) => ({ accountId, lastSuccessAt: i === 0 ? '2026-12-23T19:14:00Z' : '2026-12-24T11:59:50Z', lastAttemptAt: '2026-12-24T11:59:50Z', problem: null })),
  listDrafts: () => [{ status: 'draft' }],
  previewOfflineScope: (_id: string, scope: number) => ({ accountId: 'a-2', scope, purgedBodies: 812, purgedBytes: 30_000_000 }),
  getSetting: (k: string) => settings.get(k) ?? null,
  setSetting: (k: string, v: unknown) => void settings.set(k, v),
  getScreener: () => ({ enabled: false, since: null }),
  setScreener: (enabled: boolean) => ({ enabled, since: null }),
};
const store = { call: async (m: string, ...a: never[]) => answers[m]?.(...a) } as unknown as MailStoreCaller;
const reconnector: Reconnector = { returning: () => false, forgetReturn: () => undefined, renew: never, authorize: never, signInAgain: async () => true } as unknown as Reconnector;
const switchOf = (on: boolean) => ({ get: async () => on, set: async (v: boolean) => v });

const props: SettingsProps = {
  store, now: () => NOW, labels: new Map(ACCOUNTS.map(([id, , , address]) => [id, address])),
  page: SETTINGS_PAGES.find((p) => p === params.get('page')) ?? 'accounts',
  server: {
    address: { kind: 'custom', address: HOST }, endpoint: { origin: HOST, httpBase: `${HOST}/v1`, wsBase: `${HOST}/v1`.replace('https', 'wss') },
    instanceId: HOST, name: 'Kuzey Atölye', official: false, apiVersion: '1', features: ['ai'], webPush: true, mobilePush: 'none',
  } as unknown as SettingsProps['server'],
  checkServer: async () => ({ ...props.server, instanceId: 'other', name: 'Kıyı Derneği' }), onSwitchServer: () => undefined,
  disconnect: never, history: async () => null, surface: { webPush: true, nativePush: false, tray: false }, copyText: async () => true,
  appearance: localStorage,
  notifications: switchOf(false), newMail: switchOf(true),
  push: { available: true, active: async () => true, enable: async () => 'refused', disable: async () => undefined },
  ai: {
    consent: async () => ({ granted: true, version: '1' }), setConsent: never,
    listModels: async () => ({ revision: 1, models: [{ model_id: 'm', provider: 'örnek', display_name: 'Örnek Model', source: 'byok', available: true }] }),
  } as unknown as NonNullable<SettingsProps['ai']>,
  byok: { list: async () => [{ key_id: 'k', provider: 'ornek', base_url: 'https://api.ornek.example/v1', consented_at: '2026-12-10T10:00:00Z', consent_version: 'v1' }], add: never, remove: never } as unknown as NonNullable<SettingsProps['byok']>,
  telemetry: switchOf(false),
  accountData: { exportData: never, requestDeletion: never },
  senders: {
    list: async () => ({ declarable: true, addresses: [
      { address: 'deniz@kuzeyatolye.example', name: 'Deniz Aksoy', source: 'account', status: 'verified', usable: true },
      { address: 'teklif@kuzeyatolye.example', source: 'declared', status: 'unverified', usable: false, alias_id: 'al-1' },
    ] }), add: never, verify: never, remove: never, setName: never,
  },
  plan: {
    entitlements: async () => ({
      organization_id: 'o', plan: 'free', status: 'active', source: 'default', config_version: 1, provisional: true, classification: true, mailboxes: { unlimited: false, max: 2 },
      custom_smart_boxes: { unlimited: false, max: 3 }, byok_ai: true, managed_ai_credits: false, api_tier: 'low',
    }) as never, credits: never,
  },
  security: {
    sessions: { list: async () => [
      { session_id: 's-1', platform: 'web', current: true, authenticated_at: '2026-12-24T11:00:00Z' }, { session_id: 's-2', platform: 'windows', current: false, authenticated_at: '2026-12-23T11:00:00Z' },
    ], revoke: never } as never,
    appLock: new AppLockStore(localStorage, HOST, 1000), onSignedOut: () => undefined,
  },
  reading: { markRead: true, screener: true, commands: { device: 'web' } },
  hours: { workingHours: async () => ({ enabled: true, days: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1080, timeZone: 'Europe/Istanbul' }) as never, setWorkingHours: async (v) => v as never },
  waiting: 1,
  approvals: { now: () => NOW.getTime(), approvals: {
    list: async () => [
      { approval_id: 'ap-1', requester_name: 'Takvim ajanı', status: 'pending', payload_hash: 'h', expires_at: '2026-12-24T15:00:00Z' },
      { approval_id: 'ap-2', requester_name: 'Fatura aktarımı', status: 'used', payload_hash: 'h', expires_at: '2026-12-20T15:00:00Z' },
    ] as never,
    preview: async () => ({ approval: { payload_hash: 'h' }, from: 'deniz@kuzeyatolye.example', content: { to: ['baran@kuzeyatolye.example'], cc: [], subject: "Pazartesi toplantısı 10:30'a alındı", body_text: 'Merhaba Baran,\ntoplantıyı 10:30’a aldık.' } }) as never,
    decide: never,
  } },
  developer: {
    listGrants: async () => [
      { grant_id: 'g-1', principal_id: 'Takvim ajanı', audience: 'mcp', scopes: ['mail:metadata', 'mail:draft'], account_ids: ['a-2'], created_at: '2026-12-20T10:00:00Z', expires_at: '2027-01-23T10:00:00Z', revision: 1 },
      { grant_id: 'g-2', principal_id: 'Fatura aktarımı', audience: 'rest', scopes: ['mail:search'], account_ids: ['a-1', 'a-3'], created_at: '2026-10-20T10:00:00Z', expires_at: '2026-11-20T10:00:00Z', revision: 1 },
    ],
    issueGrant: async () => ({ token: 'tw_agent_example_only', grant: { grant_id: 'g-3', principal_id: 'Yeni', audience: 'mcp', scopes: ['mail:search'], account_ids: ['a-2'], created_at: '2026-12-24T10:00:00Z', revision: 1 } }),
    revokeGrant: never,
    listWebhooks: async () => [{ webhook_id: 'w-1', url: 'https://otomasyon.kuzeyatolye.example/towhom/bildirimler', event_types: ['message.received', 'approval.requested'], enabled: true }],
    createWebhook: never, rotateSecret: never, deleteWebhook: never,
    deliveries: async () => [{ delivery_id: 'd-1', event_type: 'message.received', status: 'dead', attempt: 8, error_code: 'network_error', updated_at: '2026-12-24T10:00:00Z' }],
    replay: never,
  } as unknown as NonNullable<SettingsProps['developer']>,
  onBack: () => undefined, onSignOut: () => undefined, onAddAccount: () => undefined,
};

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <I18nProvider locale={locale}>
      <ReconnectContext value={reconnector}>
        <main className="signed-in" data-screen="settings">
          <div className="signed-in-mail" data-mail-section="settings"><div className="settings-screen"><Settings {...props} /></div></div>
        </main>
      </ReconnectContext>
    </I18nProvider>
  </StrictMode>,
);
