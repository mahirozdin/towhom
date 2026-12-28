// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the composer in the mail screen (P22.05; e2e/composer.spec.ts, e2e/a11y.spec.ts): the real MailWorkspace with
// its actions, commands, send times, sender addresses and saved drafts over the real store Worker (an in-memory "public
// computer" profile) and a fake server for drafts. One message to four people and one in a second mailbox; the device knows
// more people than a list of suggestions shows. All data is invented. Query parameters: `locale=tr`, `theme=dark`,
// `contrast=more`, `density=compact`, `dir=rtl`, `textScale=0.85…2`; `failed=1` adds a message that was not sent and one
// that may have been.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AutosaveApi } from '../../src/composer/autosave';
import { newDraftId } from '../../src/composer/draftId';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import type { WorkspaceReminders } from '../../src/features/reminders/Reminders';
import type { AccountSummary, FolderMeta, MessageMeta } from '../../src/generated/api';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { startLocalStoreWorker } from '../../src/store/client';
import type { Participant } from '../../src/store/localStore';
import type { BodySource } from '../../src/store/mailbox';

const params = new URLSearchParams(globalThis.location.search);
const store = startLocalStoreWorker();
const T0 = Date.parse('2026-12-01T08:00:00Z');
const ME = 'deniz@example.org';
/** The IDs of the backend are UUIDs: a reply names the one it answers. */
const uuid = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const acct = (id: string): AccountSummary =>
  ({ account_id: id, kind: 'personal', protocol: 'imap', provider_preset: 'generic', connection_state: 'connected', revision: 1 });
const fold = (id: string, name: string, role: NonNullable<FolderMeta['role']>): FolderMeta => ({ folder_id: id, name, role, revision: 1 });
const msg = (n: number, folder = 'in'): MessageMeta => ({
  message_id: uuid(n), thread_id: `t-${n}`, received_at: new Date(T0 - n * 60_000).toISOString(), size: 2048, revision: 1, folder_ids: [folder],
  flags: { seen: true, flagged: false, answered: false, draft: false },
});
const person = (role: Participant['role'], ...addresses: string[]): Participant[] => addresses.map((address) => ({ role, address }));

const TEXT = `Deniz merhaba,

Güncel ölçüleri ekledim. Acil çıkış koridoru genişlediği için kuzey duvarı 40 cm kısaldı; büyük paneli iki parçaya böldük.

Matbaa dosyaları cuma saat 12.00'de alıyor. Uygunsa kısa bir "tamam" yeterli.

Sevgiler,
Selin`;
const bodySource: BodySource = async () => ({ kind: 'text', content: TEXT, headers: [] });

const revisions = new Map<string, number>();
const saved = (draftId: string, accountId: string) => {
  const revision = (revisions.get(draftId) ?? 0) + 1;
  revisions.set(draftId, revision);
  return { draft_id: draftId, account_id: accountId, revision, held: false };
};
const api = {
  createDraft: async ({ body }) => saved(body.draft_id, body.account_id),
  getDraft: async ({ draftId }) => ({ draft_id: draftId, account_id: 'acc-a', revision: revisions.get(draftId) ?? 1, held: false }),
  updateDraft: async ({ draftId }) => saved(draftId, 'acc-a'),
} as AutosaveApi;
const noHours = { enabled: false, timeZone: null, days: [], startMinute: null, endMinute: null, insideNow: true };
const REMINDERS: WorkspaceReminders = { pushAvailable: false, source: {
  list: async () => [],
  create: () => Promise.reject(new Error('not here')),
  cancel: () => Promise.reject(new Error('not here')),
  scheduledSends: async () => [],
  cancelSend: async () => undefined,
  workingHours: async () => noHours,
  setWorkingHours: async () => noHours,
} };
const ADDRESSES = new Map([['acc-a', ME], ['acc-b', 'deniz.aksoy@example.com']]);
/** `?nameless=1`: recipients see no name yet, so the composer asks for one (P22.36). */
const names = new Map<string, string>(params.get('nameless') === '1' ? [] : [...ADDRESSES.keys()].map((id) => [id, 'Deniz Aksoy']));
const sender = (id: string) => {
  const name = names.get(id);
  return { address: ADDRESSES.get(id) ?? '', source: 'account' as const, status: 'verified' as const, usable: true, ...(name ? { name } : {}) };
};
const SENDERS = {
  list: async (id: string) => ({ declarable: true, addresses: [sender(id)] }),
  setName: async (id: string, name: string) => {
    names.set(id, name);
    return sender(id);
  },
};

async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-composer' }, { persistent: false });
  await store.call('upsertAccount', acct('acc-a'));
  await store.call('upsertAccount', acct('acc-b'));
  await store.call('upsertFolders', 'acc-a', [fold('in', 'INBOX', 'inbox'), fold('sent', 'Gönderilmiş', 'sent'), fold('ar', 'Arşiv', 'archive'), fold('tr', 'Çöp Kutusu', 'trash')]);
  await store.call('upsertFolders', 'acc-b', [fold('b-in', 'INBOX', 'inbox')]);
  await store.call('upsertMessages', 'acc-a', [msg(1), msg(2), ...Array.from({ length: 6 }, (_, i) => msg(20 + i, 'ar')), msg(40, 'sent')]);
  await store.call('upsertMessages', 'acc-b', [msg(3, 'b-in')]);
  await store.call('putEnvelope', uuid(1), { sender: 'Selin Arıkan <selin@arikan.example>', subject: 'Sergi duvarı ölçüleri ve cuma teslimi', snippet: 'Güncel ölçüleri ekledim.' },
    [...person('from', 'Selin Arıkan <selin@arikan.example>'), ...person('to', ME, 'Baran Tekin <baran@izbaski.example>'), ...person('cc', 'matbaa@izbaski.example')]);
  await store.call('putEnvelope', uuid(2), { sender: 'Ayşe Demirtaş <ayse@example.com>', subject: 'Cumartesi akşamı için yer ayırttım', snippet: 'Sekiz kişilik masa.' }, [...person('from', 'Ayşe Demirtaş <ayse@example.com>'), ...person('to', ME)]);
  await store.call('putEnvelope', uuid(3), { sender: 'Priya Nair <priya@example.net>', subject: 'Lighting plan', snippet: 'Looks good.' }, [...person('from', 'Priya Nair <priya@example.net>'), ...person('to', 'deniz.aksoy@example.com')]);
  for (let i = 0; i < 6; i++) {
    const who = `Selma ${['Ak', 'Bal', 'Can', 'Dağ', 'Er', 'Fidan'][i]} <selma${i}@example.net>`;
    await store.call('putEnvelope', uuid(20 + i), { sender: who, subject: `Not ${i}`, snippet: '' }, [...person('from', who), ...person('to', ME)]);
  }
  await store.call('putEnvelope', uuid(40), { sender: ME, subject: 'Yanıt', snippet: '' }, [...person('from', ME), ...person('to', 'Selin Arıkan <selin@arikan.example>')]);
  if (params.get('failed') !== '1') return;
  for (const [subject, maybeSent] of [['Teklif — çğış', false], ['Belki giden', true]] as const) {
    const draftId = newDraftId();
    await store.call('saveDraft', { draftId, accountId: 'acc-a', to: ['can@example.org'], cc: [], subject, body: 'Yarın görüşelim.' });
    const { sendKey } = await store.call('queueSend', draftId);
    await store.call('failSend', draftId, sendKey as string, 'permission_denied', maybeSent);
  }
}

const seeded = seed();
Object.assign(globalThis, { __towhomE2E: { seeded, drafts: () => store.call('listDrafts') } });
const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, {
  theme: params.get('theme') === 'dark' ? 'dark' : 'light', contrast: params.get('contrast') === 'more' ? 'more' : 'standard',
  density: params.get('density') === 'compact' ? 'compact' : 'comfortable', motion: 'reduced', textScale: Number(params.get('textScale') ?? '1'),
});
document.documentElement.lang = locale;
document.documentElement.dir = params.get('dir') === 'rtl' ? 'rtl' : 'ltr';

function Harness() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let live = true;
    void seeded.then(() => live && setReady(true));
    return () => {
      live = false;
    };
  }, []);
  return (
    <main id="app-root" data-seeded={ready}>
      <I18nProvider locale={locale}>
        {ready ? (
          <MailWorkspace classification={false} store={store} bodySource={bodySource} actions={{ noticeMs: 0 }} commands={{ device: 'web' }} reminders={REMINDERS}
            addresses={ADDRESSES} senders={SENDERS} drafts={{ api, online: () => true }} library={{ entries: ['drafts'], open: () => undefined }} />
        ) : null}
      </I18nProvider>
    </main>
  );
}

const style = document.createElement('style');
style.textContent = buildStylesheet() + buildLayoutStylesheet();
document.head.append(style);
const container = document.getElementById('root');
if (!container) throw new Error('#root element missing');
createRoot(container).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
