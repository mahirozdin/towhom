// SPDX-License-Identifier: AGPL-3.0-only
// The screens before a session and onboarding (P22.06): `state` = one of STATES; the test presses its way from there. They run on the styles the app has at that moment, which
// are the tokens and the rules of the entry. Query: state, theme, dir, textScale, locale.
import { type ReactNode, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AppShell, type AppShellProps } from '../../src/app/AppShell';
import { applyAppearance } from '../../src/design/appearance';
import { entryCss } from '../../src/design/css/entry';
import { installStyles } from '../../src/design/install';
import { buildStylesheet } from '../../src/design/stylesheet';
import { McpConsent, McpConsentSignIn } from '../../src/features/mcp/McpConsent';
import type { McpConsentSource } from '../../src/features/mcp/mcpConsent';
import { AppLockGate } from '../../src/features/security/AppLockGate';
import { AppLockStore } from '../../src/features/security/deviceSecurity';
import { AccountDeletionInfo } from '../../src/features/settings/AccountDeletionInfo';
import { Onboarding, type OnboardingProps } from '../../src/features/onboarding/Onboarding';
import type { AccountSummary, ConnectionState } from '../../src/generated/api';
import type { Locale } from '../../src/i18n';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import { HandshakeError, type ServerIdentity } from '../../src/session/handshake';

const params = new URLSearchParams(globalThis.location.search);
const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, {
  theme: params.get('theme') === 'dark' ? 'dark' : 'light', motion: 'reduced', textScale: Number(params.get('textScale') ?? '1'),
});
document.documentElement.dir = params.get('dir') === 'rtl' ? 'rtl' : 'ltr';
document.documentElement.lang = locale;
installStyles('tokens', buildStylesheet());
installStyles('entry', entryCss);

const HOST = 'https://posta.kuzeyatolye.example';
const own = {
  address: { kind: 'custom', address: HOST }, endpoint: { origin: HOST, httpBase: HOST, wsBase: HOST.replace('https', 'wss') },
  instanceId: HOST, name: 'Kuzey Atölye', official: false, apiVersion: '1', features: [], webPush: false, mobilePush: 'none',
} as unknown as ServerIdentity;
const shell = (over: Partial<AppShellProps> = {}) => (
  <AppShell session={null} initialAddress={HOST} connect={() => Promise.resolve(own)} signIn={() => undefined} {...over} />
);
const account = (id: string, preset: string): AccountSummary => ({
  account_id: id, kind: 'personal', protocol: 'imap', provider_preset: preset, connection_state: 'connected', revision: 1,
});
const consent: McpConsentSource = {
  load: async () => ({
    client_name: 'Örnek Asistan', redirect_uri: 'http://127.0.0.1:43117/callback', requested_scopes: ['mail:search', 'mail:draft', 'mail:send'],
    grantable_scopes: ['mail:search', 'mail:draft', 'mail:send'], resource: `${HOST}/mcp`, expires_at: '2026-12-18T10:10:00.000Z',
  }),
  organizations: async () => [
    { organization_id: 'o-1', kind: 'personal', name: 'Deniz Aksoy', role: 'owner' }, { organization_id: 'o-2', kind: 'company', name: 'Kuzey Atölye', role: 'member' },
  ],
  accounts: async () => [account('a-1', 'gmail'), account('a-2', 'fastmail')],
  address: async (id) => (id === 'a-1' ? 'deniz.aksoy@gmail.example' : 'deniz@kuzeyatolye.example'),
  approve: async () => '', deny: async () => '',
};

/** Onboarding against a server that refuses the first password and takes the next one. `connection` is the mailbox's state. */
function onboarding(connection: ConnectionState = 'connected', over: Partial<OnboardingProps> = {}): ReactNode {
  let tries = 0;
  const state = () => ({ ...account('a-1', 'gmail'), connection_state: connection });
  const api = {
    connectAccount: async (o: { body: { auth_method: string } }) => {
      if (o.body.auth_method === 'oauth2') return { account: { ...state(), connection_state: 'auth_required' }, next: 'oauth_authorization' };
      if (tries++ === 0) throw Object.assign(new Error('refused'), { name: 'ApiError', status: 400 });
      return { account: state(), next: 'none' };
    },
    discoverAccountSettings: async () => ({
      result: 'imap', provider_preset: 'other', source: 'guess', confirm: true,
      servers: { imap: { host: 'imap.kiyidernegi.example', port: 993, security: 'implicit_tls' }, smtp: { host: 'smtp.kiyidernegi.example', port: 465, security: 'implicit_tls' } },
    }),
    authorizeAccountOAuth: async () => ({ authorization_url: 'https://login.example/authorize', purpose: 'connect', expires_in: 600 }),
    getAccountSnapshot: async () => ({ account: { ...state(), ...(params.get('wait') ? { connection_state: 'auth_required' } : {}) }, folders: [], messages: [], cursor: 'c' }),
    getBackfill: async () => ({ account_id: 'a-1', status: 'running', stage: 'recent', stage_done: 70, stage_total: 100, stages_done: 0, stages_total: 2, fetched: 70, skipped: 0 }),
    getAiConsent: async () => ({ granted: false, version: '1' }),
    setAiConsent: async (o: { body: { granted: boolean } }) => ({ granted: o.body.granted, version: '1' }),
    getEntitlements: async () => ({ managed_ai_credits: true, ai_trial_days: 7 }),
    listSenderAddresses: async () => ({ declarable: true, addresses: [] }),
    setSenderName: async (o: { body: { name: string } }) => ({ address: 'deniz@gmail.example', source: 'account', status: 'verified', usable: true, name: o.body.name }),
  } as unknown as OnboardingProps['api'];
  return (
    <div className="onboarding-screen">
      <Onboarding api={api} openExternal={() => Promise.resolve(true)} copyText={() => Promise.resolve(true)} redirectUri="https://app.example/auth/callback"
        classification ai server="posta.kuzeyatolye.example" onSignOut={() => undefined} onFinish={() => undefined} {...over} />
    </div>
  );
}

async function locked(): Promise<ReactNode> {
  const store = new AppLockStore(localStorage, 'harness', 1_000);
  await store.enable('2468');
  store.countWrong();
  return <AppLockGate store={store} startLocked onLockout={() => undefined}>{null}</AppLockGate>;
}

const STATES: Record<string, () => ReactNode | Promise<ReactNode>> = {
  default: () => shell({ initialAddress: '' }),
  remembered: () => shell(),
  server: () => shell({ initialAddress: '', autoConnect: true, connect: () => Promise.reject(new HandshakeError('incompatible', 'x')) }),
  checking: () => shell({ autoConnect: true, connect: () => new Promise(() => undefined) }),
  setup: () => shell({ autoConnect: true }),
  refused: () => shell({ signInError: 'signin.error.expired' }),
  expired: () => shell({ sessionEnded: 'signin.expired.body', leftBehind: true, removeLocalData: () => Promise.resolve(true) }),
  revoked: () => shell({ sessionEnded: 'signin.ended.revokedKept', leftBehind: true, removeLocalData: () => Promise.resolve(true) }),
  deletion: () => shell({ above: <AccountDeletionInfo /> }),
  'consent-first': () => shell({ above: <McpConsentSignIn /> }),
  consent: () => <McpConsent source={consent} navigate={() => undefined} onClose={() => undefined} />,
  returned: () => shell({ mailboxReturned: true }),
  locked,
  onboarding: () => onboarding(),
  'onboarding-add': () => onboarding('connected', { back: { go: () => undefined, label: 'shell.backToSettings' } }),
  'onboarding-refused': () => onboarding('auth_required'),
};

const container = document.getElementById('root');
if (!container) throw new Error('#root element missing');
const content = await STATES[params.get('state') ?? 'default']?.();
createRoot(container).render(
  <StrictMode>
    <I18nProvider locale={locale}><main id="app-root" data-seeded="true">{content}</main></I18nProvider>
  </StrictMode>,
);
