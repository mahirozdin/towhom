// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the action views (P10.07, UX-08). It mounts the real MailWorkspace over the real store Worker (an
// in-memory profile), seeded through the Worker protocol with what sync would have put there: one mailbox (inbox,
// archive) whose messages carry the decision model's results (decision, reason codes, calibrated score). The backend
// override (`POST /v1/classifications/{id}/override`) is a stand-in that records every request and answers like the
// backend: the task's reason code leaves the caller's priority, the decision stays; `?fail=1` makes it fail.
// Query parameters: `locale=tr`, `fail=1`.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import type { AccountSummary, ChangeClassificationOverrideOptions, FolderMeta, ImportanceDecision, MessageMeta, MessagePriority } from '../../src/generated/api';
import { startLocalStoreWorker } from '../../src/store/client';
import type { ClassificationInput } from '../../src/store/importance';
import { unavailableBodySource } from '../../src/store/mailbox';
import { createTaskCorrector } from '../../src/sync/taskCorrection';

const params = new URLSearchParams(globalThis.location.search);
const store = startLocalStoreWorker();
const DAY = 86_400_000;
const T0 = Date.now();
const at = (days: number) => new Date(T0 - days * DAY).toISOString().replace(/\.\d{3}Z$/, 'Z');
const acct: AccountSummary = { account_id: 'acc-a', kind: 'personal', protocol: 'imap', provider_preset: 'gmail', connection_state: 'connected', revision: 1 };
const fold = (id: string, name: string, role: NonNullable<FolderMeta['role']>): FolderMeta => ({ folder_id: id, name, role, revision: 1 });
const msg = (id: string, days: number, folder: string): MessageMeta => ({
  message_id: id, thread_id: `t-${id}`, received_at: at(days), size: 2048, revision: 1, folder_ids: [folder],
  flags: { seen: false, flagged: false, answered: false, draft: false },
});
// [id, days ago, folder, subject, decision, reasons, score]
const MAIL: [string, number, string, string, ImportanceDecision, string[], number | null][] = [
  ['a1', 1, 'a-in', 'Fatura: son ödeme çarşamba', 'important', ['action_required', 'deadline'], 0.92],
  ['a2', 2, 'a-in', 'Sözleşmeyi imzalar mısınız?', 'needs_review', ['action_required'], 0.6],
  ['a3', 1.5, 'a-in', 'Haftalık bülten', 'not_important', [], 0.05],
  ['a4', 3, 'a-in', 'Toplantı saati uyar mı?', 'important', ['reply_expected'], 0.88],
  ['a5', 20, 'a-in', 'Proje teklifi — geri dönüş', 'important', ['action_required', 'reply_expected'], 0.9],
  ['a6', 10, 'a-in', 'Kargo adresi doğrulama', 'needs_review', [], 0.55],
  ['a7', 1.2, 'a-ar', 'Arşivdeki görev', 'important', ['action_required'], 0.9],
];
const requests: ChangeClassificationOverrideOptions[] = [];
const reasons = new Map(MAIL.map(([id, , , , , r]) => [id, r]));
const decisions = new Map(MAIL.map(([id, , , , d]) => [id, d]));
const correct = createTaskCorrector({
  changeClassificationOverride: async (o): Promise<MessagePriority> => {
    requests.push(o);
    if (params.get('fail') === '1') throw new Error('backend unavailable');
    const off = new Set<string>(o.body.tasks ?? []);
    const left = (reasons.get(o.messageId) ?? []).filter((r) => !off.has(r));
    reasons.set(o.messageId, left);
    return { message_id: o.messageId, decision: decisions.get(o.messageId) ?? 'pending', reasons: left, provenance: 'model' };
  },
}, { newKey: () => `key-${requests.length + 1}` });

async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-action-views' }, { persistent: false });
  await store.call('upsertAccount', acct);
  await store.call('upsertFolders', 'acc-a', [fold('a-in', 'Gelen Kutusu', 'inbox'), fold('a-ar', 'Arşiv', 'archive')]);
  await store.call('upsertMessages', 'acc-a', MAIL.map(([id, d, f]) => msg(id, d, f)));
  for (const [id, , , subject] of MAIL) await store.call('putEnvelope', id, { sender: 'Ayşe Yılmaz <ayse@örnek.com.tr>', subject, snippet: '' });
  await store.call('applyClassifications', 'acc-a', MAIL.map(([id, , , , decision, r, score]): ClassificationInput =>
    ({ messageId: id, decision, reasons: r, score, modelVersion: 'dm-e2e', revision: 1 })));
}

const seeded = seed();
const actionViews = { correct };
Object.assign(globalThis, {
  __towhomE2E: {
    seeded,
    actions: () => store.call('listActions'),
    requests: () => requests.map((r) => ({ messageId: r.messageId, kind: r.body.kind, tasks: r.body.tasks, idempotencyKey: r.idempotencyKey })),
  },
});

const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, { theme: 'light', contrast: 'standard', density: 'comfortable', motion: 'reduced' });
document.documentElement.lang = locale;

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
        {ready ? <MailWorkspace classification store={store} bodySource={unavailableBodySource} width={1280} actionViews={actionViews} /> : null}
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
