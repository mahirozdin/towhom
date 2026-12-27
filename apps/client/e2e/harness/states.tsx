// SPDX-License-Identifier: AGPL-3.0-only
// The mail workspace over a store that is empty, slow or broken (P22.08, e2e/states.spec.ts): what the shipped app shows only
// while something is wrong with the device. Query: state (empty, loading, error, nobody, offline, reauth), theme, dir, textScale, locale.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import { installStyles } from '../../src/design/install';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import { ReconnectContext, type Reconnector } from '../../src/features/mailboxes/reconnect';
import type { HealthRuntime } from '../../src/features/mail/SyncHealth';
import type { Locale } from '../../src/i18n';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import { type MailStoreCaller, unavailableBodySource } from '../../src/store/mailbox';

const params = new URLSearchParams(globalThis.location.search);
const state = params.get('state') ?? 'empty';
const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, {
  theme: params.get('theme') === 'dark' ? 'dark' : 'light', motion: 'reduced', textScale: Number(params.get('textScale') ?? '1'),
});
document.documentElement.dir = params.get('dir') === 'rtl' ? 'rtl' : 'ltr';
document.documentElement.lang = locale;
installStyles('tokens', buildStylesheet());
installStyles('app', buildLayoutStylesheet());

const ID = 'acc-1';
const accounts = state === 'nobody' ? [] : [{ accountId: ID, providerPreset: 'gmail', connectionState: state === 'reauth' ? 'auth_required' : 'connected' }];
const folders = [['in', 'Gelen Kutusu', 'inbox'], ['dr', 'Taslaklar', 'drafts'], ['user', 'Projeler', null]].map(([folderId, name, role]) => ({ accountId: ID, folderId, name, role, total: 0, unread: 0 }));
const answers: Record<string, () => unknown> = {
  listAccounts: () => accounts,
  listMailboxFolders: () => (state === 'nobody' ? [] : folders),
  boxCounts: () => ({ importantUnread: 0, review: 0 }),
  listInbox: () => (state === 'loading' ? new Promise(() => undefined) : state === 'error' ? Promise.reject(new Error('disk')) : []),
  getSetting: () => null,
  listSyncHealth: () => [{ accountId: ID, lastSuccessAt: '2026-12-24T07:00:00Z', lastAttemptAt: '2026-12-24T07:10:00Z', problem: null }],
  listActions: () => (state === 'offline' ? [1, 2].map((n) => ({ actionId: `a-${n}`, accountId: ID, kind: 'archive', state: 'QUEUED', messageIds: [`m-${n}`], errorCode: null, value: null })) : []),
};
const store = { call: async (m: string) => (m in answers ? answers[m]?.() : []) } as unknown as MailStoreCaller;
const runtime = { health: { accountId: ID, status: 'online', problem: state === 'offline' ? 'offline' : null, lastSuccessAt: null }, subscribe: () => () => undefined, kick: async () => undefined, retryNow: async () => undefined } as unknown as HealthRuntime;

const reconnector = { returning: () => false, forgetReturn: () => undefined } as unknown as Reconnector;

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <I18nProvider locale={locale}>
      <ReconnectContext value={reconnector}><main id="app-root" data-seeded="true" className="signed-in">
        <div className="signed-in-mail" data-mail-section="mail">
          <MailWorkspace store={store} bodySource={unavailableBodySource} classification={false} library={{ entries: ['drafts'], open: () => undefined }}
            addresses={new Map([[ID, 'deniz.aksoy@posta.example']])} search={{}} onSettings={() => undefined} {...(state === 'nobody' ? {} : { health: { runtimes: [runtime], now: () => new Date('2026-12-24T07:15:00Z') } })} />
        </div>
      </main></ReconnectContext>
    </I18nProvider>
  </StrictMode>,
);
