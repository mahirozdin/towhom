// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the box groups (P10.11, blueprint §4.1, docs/product/smart-boxes.md "Box groups"). It mounts the real
// MailWorkspace over the real store Worker (an in-memory profile), seeded through the Worker protocol with what sync
// would have put there: one mailbox (inbox, spam, sent) whose messages carry the user's classification with
// categories (the model's at the calibrated cut-off, or the user's correction). `__towhomE2E.applyChanges` applies a
// change page as sync would (a category correction from another device). Query parameters: `locale=tr`,
// `categories=0` (no category decided yet).
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import type { AccountSummary, Change, FolderMeta, MessageClassification, MessageMeta } from '../../src/generated/api';
import { startLocalStoreWorker } from '../../src/store/client';
import { unavailableBodySource } from '../../src/store/mailbox';

const params = new URLSearchParams(globalThis.location.search);
const categorized = params.get('categories') !== '0';
const store = startLocalStoreWorker();
const HOUR = 3_600_000;
const T0 = Date.now();
const at = (h: number) => new Date(T0 - h * HOUR).toISOString().replace(/\.\d{3}Z$/, 'Z');
const acct: AccountSummary = { account_id: 'acc-a', kind: 'personal', protocol: 'imap', provider_preset: 'gmail', connection_state: 'connected', revision: 1 };
const fold = (id: string, name: string, role: NonNullable<FolderMeta['role']>): FolderMeta => ({ folder_id: id, name, role, revision: 1 });
type Cat = NonNullable<MessageClassification['categories']>[number];
// [id, hours ago, folder, seen, subject, decision, reasons, categories]
const MAIL: [string, number, string, boolean, string, MessageClassification['decision'], string[], Cat[]][] = [
  ['inv', 1, 'b-in', false, 'Fatura 2026-114: son ödeme çarşamba', 'important', ['action_required'], ['finance', 'receipt']],
  ['ship', 2, 'b-in', true, 'Kargonuz yola çıktı', 'not_important', [], ['receipt']],
  ['out', 3, 'b-in', false, 'Servis kesintisi: API yanıt vermiyor', 'important', [], ['incident']],
  ['tick', 4, 'b-in', false, 'Destek talebiniz #4521', 'needs_review', ['reply_expected'], ['support']],
  ['promo', 5, 'b-in', false, 'Yılbaşı indirimi', 'not_important', [], ['promotion']],
  ['junk', 6, 'b-spam', false, 'Kazandınız!', 'not_important', [], ['promotion']],
];
const meta = (id: string, h: number, folder: string, seen: boolean): MessageMeta => ({
  message_id: id, thread_id: `t-${id}`, received_at: at(h), size: 2048, revision: 1, folder_ids: [folder],
  flags: { seen, flagged: false, answered: false, draft: false },
});
const classification = (decision: MessageClassification['decision'], reasons: string[], categories: Cat[] | null): MessageClassification => ({
  decision, reasons, provenance: 'model', score: decision === 'needs_review' ? 0.6 : 0.9, model_version: 'dm-e2e', message_revision: 1,
  screener: 'none', ...(categories === null ? {} : { categories, category_provenance: 'model' as const }),
});

async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-box-groups' }, { persistent: false });
  await store.call('applySnapshotPage', 'acc-a', {
    account: acct,
    folders: [fold('b-in', 'Gelen Kutusu', 'inbox'), fold('b-spam', 'Önemsiz', 'junk'), fold('b-sent', 'Gönderilmiş', 'sent')],
    messages: MAIL.map(([id, h, f, seen, , d, r, c]) => ({ ...meta(id, h, f, seen), classification: classification(d, r, categorized ? c : null) })),
    cursor: 'cur.0',
  }, true);
  for (const [id, , , , subject] of MAIL) await store.call('putEnvelope', id, { sender: 'Ayşe Yılmaz <ayse@örnek.com.tr>', subject, snippet: '' });
}

let seq = 0;
const seeded = seed();
const listeners = new Set<() => void>();
Object.assign(globalThis, {
  __towhomE2E: {
    seeded,
    actions: () => store.call('listActions'),
    folder: (id: string) => store.call('listMessages', { accountId: 'acc-a', folderId: id }).then((rows) => rows.map((m) => m.messageId)),
    /** A category correction made on another device, as sync delivers it. */
    correct: async (messageId: string, categories: Cat[]) => {
      const [, , , , , d, r] = MAIL.find((m) => m[0] === messageId) ?? [];
      seq += 1;
      const change: Change = {
        seq, event_id: `ev-${seq}`, kind: 'priority.updated', entity_id: messageId, entity_revision: 1, fields: [],
        classification: { ...classification(d ?? 'pending', r ?? [], categories), category_provenance: 'user_override' },
      };
      await store.call('applyChangePage', 'acc-a', { changes: [change], next_cursor: `cur.${seq}`, has_more: false });
      for (const l of listeners) l();
    },
  },
});

const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, { theme: 'light', contrast: 'standard', density: 'comfortable', motion: 'reduced' });
document.documentElement.lang = locale;

function Harness() {
  const [ready, setReady] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [opened, setOpened] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void seeded.then(() => live && setReady(true));
    const bump = () => setRefresh((n) => n + 1);
    listeners.add(bump);
    return () => {
      live = false;
      listeners.delete(bump);
    };
  }, []);
  return (
    <main id="app-root" data-seeded={ready} data-opened={opened ?? 'none'}>
      <I18nProvider locale={locale}>
        {ready ? (
          <MailWorkspace classification store={store} bodySource={unavailableBodySource} width={1280} refreshKey={refresh}
            actionViews={{ correct: () => Promise.reject(new Error('not in this harness')) }}
            library={{ entries: ['boxes'], open: (e) => setOpened(e) }} />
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
