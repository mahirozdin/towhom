// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the reader (P11.03, UX-03). It mounts the real MessageReader over the real store Worker (an in-memory
// "public computer" profile) seeded with one three-message thread, plus a message of another account that shares the
// thread ID (it must never show). The body source stands in for the backend body stream (TODO P8.15): HTML with a
// Gmail quote, header fields and the raw source, carrying script and remote-image probes. `?locale=tr` renders Turkish.
// Probes record into `__towhomE2E.signals` if anything in a reader frame ever runs.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MessageReader } from '../../src/features/mail/MessageReader';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import type { Locale } from '../../src/i18n';
import { buildStylesheet } from '../../src/design';
import type { AccountSummary, FolderMeta, MessageMeta } from '../../src/generated/api';
import { startLocalStoreWorker } from '../../src/store/client';
import type { StoredMessage } from '../../src/store/localStore';
import type { BodySource, MessageBody } from '../../src/store/mailbox';

const store = startLocalStoreWorker();
const T0 = Date.parse('2026-12-01T08:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const acct = (id: string): AccountSummary =>
  ({ account_id: id, kind: 'personal', protocol: 'imap', provider_preset: 'generic', connection_state: 'connected', revision: 1 });
const fold = (id: string): FolderMeta => ({ folder_id: id, name: 'INBOX', role: 'inbox', revision: 1 });
const msg = (id: string, min: number, folder: string, thread: string): MessageMeta => ({
  message_id: id, thread_id: thread, received_at: at(min), size: 2048, revision: 1, folder_ids: [folder],
  flags: { seen: false, flagged: false, answered: false, draft: false },
});

const signals: string[] = [];
const S = 'parent.__towhomE2E.signals.push(1)';
const BODIES: Record<string, MessageBody> = {
  r1: { kind: 'text', content: 'Merhaba,\nfatura ekte.\n\nİyi çalışmalar' },
  r2: {
    kind: 'html',
    content: `<p>Ödeme bilgileri değişti, lütfen yeni hesaba yatırın.</p><img src="https://tracker.example/p.gif" width="1">` +
      `<img src=x onerror="${S}"><div class="gmail_quote"><div class="gmail_attr">On Mon, Ayşe wrote:</div>` +
      `<blockquote>Eski fatura metni<script>${S}</script></blockquote></div>`,
    headers: [
      { name: 'From', value: '"support@bank.example" <billing@evil.example>' },
      { name: 'Reply-To', value: 'collect@evil.example' },
      { name: 'X-Probe', value: `<img src=x onerror="${S}">` },
    ],
    source: `From: "support@bank.example" <billing@evil.example>\r\nReply-To: collect@evil.example\r\n\r\n<script>${S}</script>`,
  },
  r3: { kind: 'text', content: 'Tamam.\n\n8 Ara 2026 tarihinde Ayşe şunu yazdı:\n> Fatura ekte.' },
};
const bodySource: BodySource = async (_acc, id) => {
  const b = BODIES[id];
  if (!b) throw new Error('no body');
  return b;
};

async function seed(): Promise<StoredMessage> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-reader' }, { persistent: false });
  await store.call('upsertAccount', acct('acc-a'));
  await store.call('upsertAccount', acct('acc-b'));
  await store.call('upsertFolders', 'acc-a', [fold('a-in')]);
  await store.call('upsertFolders', 'acc-b', [fold('b-in')]);
  await store.call('upsertMessages', 'acc-a', [msg('r1', 0, 'a-in', 't-1'), msg('r2', 10, 'a-in', 't-1'), msg('r3', 20, 'a-in', 't-1')]);
  await store.call('upsertMessages', 'acc-b', [msg('x1', 15, 'b-in', 't-1')]);
  await store.call('putEnvelope', 'r1', { sender: 'Ayşe Yılmaz <ayse@örnek.com.tr>', subject: 'Fatura', snippet: 'Merhaba, fatura ekte.' }, [
    { role: 'from', address: 'ayse@örnek.com.tr' },
  ]);
  await store.call('putEnvelope', 'r2', { sender: '"support@bank.example" <billing@evil.example>', subject: 'Fatura', snippet: 'Ödeme bilgileri' }, [
    { role: 'from', address: 'billing@evil.example' }, { role: 'reply_to', address: 'collect@evil.example' },
  ]);
  await store.call('putEnvelope', 'r3', { sender: 'Can Demir <can@example.org>', subject: 'Fatura', snippet: 'Tamam.' }, [
    { role: 'from', address: 'can@example.org' },
  ]);
  await store.call('putEnvelope', 'x1', { sender: 'Other <other@example.net>', subject: 'Fatura', snippet: 'başka hesap' });
  const opened = await store.call('getMessage', 'r2');
  if (!opened) throw new Error('seed failed');
  return opened;
}

const seeded = seed();
Object.assign(globalThis, { __towhomE2E: { seeded, signals, actions: () => store.call('listActions') } });

const locale: Locale = new URLSearchParams(globalThis.location.search).get('locale') === 'tr' ? 'tr' : 'en';

function Harness() {
  const [opened, setOpened] = useState<StoredMessage | null>(null);
  useEffect(() => {
    let live = true;
    void seeded.then((m) => live && setOpened(m));
    return () => {
      live = false;
    };
  }, []);
  return (
    <main id="app-root" data-seeded={opened !== null}>
      <I18nProvider locale={locale}>
        {opened ? <MessageReader message={opened} store={store} bodySource={bodySource} /> : null}
      </I18nProvider>
    </main>
  );
}

const tokenStyle = document.createElement('style');
tokenStyle.textContent = buildStylesheet();
document.head.append(tokenStyle);
const container = document.getElementById('root');
if (!container) throw new Error('#root element missing');
createRoot(container).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
