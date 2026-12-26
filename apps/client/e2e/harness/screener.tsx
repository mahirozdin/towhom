// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the Screener (P10.06, UX-10). It mounts the real MailWorkspace over the real store Worker (an
// in-memory profile), seeded through the Worker protocol with what sync would have put there: one mailbox with an
// inbox and a Sent folder, earlier mail from a known correspondent and a message the user sent. `deliver()` then
// stands in for a sync that brings new mail after the Screener was switched on: from the known correspondent, from
// someone the user wrote to, and from two first-time senders (one of them twice, in another letter case). The backend override (`POST /v1/classifications/{id}/override`) is a stand-in
// that records every request and answers like the backend (the answer's `screener` = the choice); `?fail=1` makes it
// fail. Query parameters: `locale=tr`, `fail=1`.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import type { AccountSummary, ChangeClassificationOverrideOptions, FolderMeta, MessageMeta, MessagePriority } from '../../src/generated/api';
import { startLocalStoreWorker } from '../../src/store/client';
import type { ClassificationInput } from '../../src/store/importance';
import { unavailableBodySource } from '../../src/store/mailbox';
import { createScreenerDecider } from '../../src/sync/screener';

const params = new URLSearchParams(globalThis.location.search);
const store = startLocalStoreWorker();
const T0 = Date.now();
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const acct: AccountSummary = { account_id: 'acc-a', kind: 'personal', protocol: 'imap', provider_preset: 'gmail', connection_state: 'connected', revision: 1 };
const fold = (id: string, name: string, role: NonNullable<FolderMeta['role']>): FolderMeta => ({ folder_id: id, name, role, revision: 1 });
const msg = (id: string, min: number, folder: string): MessageMeta => ({
  message_id: id, thread_id: `t-${id}`, received_at: at(min), size: 2048, revision: 1, folder_ids: [folder],
  flags: { seen: false, flagged: false, answered: false, draft: false },
});
const important = (id: string): ClassificationInput =>
  ({ messageId: id, decision: 'important', reasons: ['deadline'], score: 0.9, modelVersion: 'dm-e2e', revision: 1 });
// [id, minute from page load, folder, sender, subject]: k1 before the Screener is switched on, the rest delivered later
const EARLIER: [string, number, string, string, string][] = [['k1', -600, 'a-in', 'Ayşe Yılmaz <ayse@örnek.com.tr>', 'Eski yazışma']];
const MAIL: [string, number, string, string, string][] = [
  ['k2', 120, 'a-in', 'Ayşe Yılmaz <ayse@örnek.com.tr>', 'Fatura: son ödeme çarşamba'],
  ['f1', 130, 'a-in', 'Friend <friend@example.org>', 'Re: Lunch'],
  ['n1', 140, 'a-in', 'Yeni Müşteri <yeni@example.net>', 'Teklif talebi'],
  ['n2', 150, 'a-in', 'Promo Deals <deals@example.biz>', 'You won a prize'],
  ['n3', 160, 'a-in', 'YENI@Example.NET', 'İkinci ileti'],
];

const requests: ChangeClassificationOverrideOptions[] = [];
const decide = createScreenerDecider({
  changeClassificationOverride: async (o): Promise<MessagePriority> => {
    requests.push(o);
    if (params.get('fail') === '1') throw new Error('backend unavailable');
    return { message_id: o.messageId, decision: 'pending', reasons: [], provenance: 'model',
      screener: o.body.kind === 'screener_allow' ? 'allow' : 'deny' };
  },
}, { newKey: () => `key-${requests.length + 1}` });

async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-screener' }, { persistent: false });
  await store.call('upsertAccount', acct);
  await store.call('upsertFolders', 'acc-a', [fold('a-in', 'Gelen Kutusu', 'inbox'), fold('a-sent', 'Gönderilmiş', 'sent')]);
  await store.call('upsertMessages', 'acc-a', [...EARLIER.map(([id, min, f]) => msg(id, min, f)), msg('s1', -500, 'a-sent')]);
  for (const [id, , , sender, subject] of EARLIER) await store.call('putEnvelope', id, { sender, subject, snippet: '' });
  await store.call('putEnvelope', 's1', { sender: 'Me <me@example.com>', subject: 'Lunch?', snippet: '' },
    [{ role: 'from', address: 'me@example.com' }, { role: 'to', address: 'friend@example.org' }]);
}

let refresh: (() => void) | null = null;
/** New mail arrives (what sync would apply), then the workspace reloads. */
async function deliver(): Promise<void> {
  await store.call('upsertMessages', 'acc-a', MAIL.map(([id, min, f]) => msg(id, min, f)));
  for (const [id, , , sender, subject] of MAIL) await store.call('putEnvelope', id, { sender, subject, snippet: '' });
  await store.call('applyClassifications', 'acc-a', [important('k2'), important('n1'), important('n2')]);
  refresh?.();
}

const seeded = seed();
const screener = { decide };
Object.assign(globalThis, {
  __towhomE2E: {
    seeded,
    deliver,
    actions: () => store.call('listActions'),
    folder: (folderId: string) => store.call('listMessages', { accountId: 'acc-a', folderId }),
    requests: () => requests.map((r) => ({ messageId: r.messageId, kind: r.body.kind, idempotencyKey: r.idempotencyKey })),
    screener: () => store.call('getScreener'),
    /** The switch, which is in Settings (P22.03). */
    turn: (on: boolean) => store.call('setScreener', on).then(() => refresh?.()),
  },
});

const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, { theme: 'light', contrast: 'standard', density: 'comfortable', motion: 'reduced' });
document.documentElement.lang = locale;

function Harness() {
  const [ready, setReady] = useState(false);
  const [key, setKey] = useState(0);
  useEffect(() => {
    refresh = () => setKey((k) => k + 1);
    return () => {
      refresh = null;
    };
  }, []);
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
        {ready ? <MailWorkspace classification store={store} bodySource={unavailableBodySource} width={1280} refreshKey={key} screener={screener} /> : null}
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
