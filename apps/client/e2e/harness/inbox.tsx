// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the Important + Unified Inbox (P11.01, UX-01). It mounts the real ImportantInbox over the real store
// Worker (an in-memory "public computer" profile), seeded through the Worker protocol with what sync would have put
// there: three mailboxes (one disabled), provider folders, message metadata, envelopes and the decision model's
// results (codes only). Seeding is the test scaffolding: classification results reach the client through the sync
// contract of TODO P10.01. `?locale=tr` renders the Turkish UI.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ImportantInbox } from '../../src/features/mail/ImportantInbox';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import type { AccountSummary, FolderMeta, MessageMeta } from '../../src/generated/api';
import { startLocalStoreWorker } from '../../src/store/client';
import type { ClassificationInput, ImportanceDecision } from '../../src/store/importance';
import { unavailableBodySource } from '../../src/store/mailbox';

const store = startLocalStoreWorker();
const T0 = Date.parse('2026-12-01T08:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const acct = (id: string, preset: string, state: AccountSummary['connection_state'] = 'connected'): AccountSummary =>
  ({ account_id: id, kind: 'personal', protocol: 'imap', provider_preset: preset, connection_state: state, revision: 1 });
const fold = (id: string, name: string, role: NonNullable<FolderMeta['role']>): FolderMeta => ({ folder_id: id, name, role, revision: 1 });
const msg = (id: string, min: number, folder: string, seen = false): MessageMeta => ({
  message_id: id, thread_id: `t-${id}`, received_at: at(min), size: 2048, revision: 1, folder_ids: [folder],
  flags: { seen, flagged: false, answered: false, draft: false },
});
const res = (id: string, decision: ImportanceDecision, reasons: string[] = []): ClassificationInput =>
  ({ messageId: id, decision, reasons, score: decision === 'pending' ? null : 0.9, modelVersion: 'dm-e2e', revision: 1 });

// [id, sender, subject]
const ENVELOPES: [string, string, string][] = [
  ['a1', 'Ayşe Yılmaz <ayse@örnek.com.tr>', 'Fatura: son ödeme çarşamba'],
  ['a2', 'Mehmet Öztürk <mehmet@example.com.tr>', 'Toplantı notları'],
  ['a3', 'Kampanya <noreply@shop.example>', 'Büyük indirim!'],
  ['a4', 'Can Demir <can@example.org>', 'Bir sorum var'],
  ['a5', 'Sistem <noreply@service.example>', 'Yeni giriş'],
  ['a7', 'Arşivlenmiş <old@example.org>', 'Eski önemli ileti'],
  ['a8', 'Spam <spam@example.biz>', 'You won'],
  ['b1', 'Tanaka 田中 <tanaka@example.jp>', '東京オフィスの件'],
  ['b2', 'Newsletter <news@example.com>', 'Weekly digest'],
  ['c1', 'Disabled <x@example.net>', 'From a disabled mailbox'],
];

async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-inbox' }, { persistent: false });
  await store.call('upsertAccount', acct('acc-a', 'gmail'));
  await store.call('upsertAccount', acct('acc-b', 'fastmail'));
  await store.call('upsertAccount', acct('acc-c', 'gmail', 'disabled'));
  await store.call('upsertFolders', 'acc-a', [fold('a-in', 'Gelen Kutusu', 'inbox'), fold('a-ar', 'Arşiv', 'archive'), fold('a-junk', 'Spam', 'junk')]);
  await store.call('upsertFolders', 'acc-b', [fold('b-in', 'INBOX', 'inbox')]);
  await store.call('upsertFolders', 'acc-c', [fold('c-in', 'INBOX', 'inbox')]);
  await store.call('upsertMessages', 'acc-a', [
    msg('a1', 50, 'a-in'), msg('a2', 40, 'a-in', true), msg('a3', 35, 'a-in'), msg('a4', 30, 'a-in'), msg('a5', 20, 'a-in'),
    msg('a7', 15, 'a-ar'), msg('a8', 10, 'a-junk'),
  ]);
  await store.call('upsertMessages', 'acc-b', [msg('b1', 60, 'b-in'), msg('b2', 5, 'b-in')]);
  await store.call('upsertMessages', 'acc-c', [msg('c1', 70, 'c-in')]);
  for (const [id, sender, subject] of ENVELOPES) await store.call('putEnvelope', id, { sender, subject, snippet: '' });
  await store.call('applyClassifications', 'acc-a', [
    res('a1', 'important', ['deadline', 'action_required']), res('a2', 'important'), res('a3', 'not_important'),
    res('a4', 'needs_review'), res('a5', 'pending'), res('a7', 'important'), res('a8', 'important'),
  ]);
  await store.call('applyClassifications', 'acc-b', [res('b1', 'important', ['reply_expected']), res('b2', 'needs_review')]);
  await store.call('applyClassifications', 'acc-c', [res('c1', 'important')]);
}

const seeded = seed();
Object.assign(globalThis, {
  __towhomE2E: {
    seeded,
    actions: () => store.call('listActions'),
  },
});

const locale: Locale = new URLSearchParams(globalThis.location.search).get('locale') === 'tr' ? 'tr' : 'en';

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
        {ready ? <ImportantInbox store={store} bodySource={unavailableBodySource} /> : null}
      </I18nProvider>
    </main>
  );
}

const tokenStyle = document.createElement('style');
tokenStyle.textContent = buildStylesheet() + buildLayoutStylesheet();
document.head.append(tokenStyle);
const container = document.getElementById('root');
if (!container) throw new Error('#root element missing');
createRoot(container).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
