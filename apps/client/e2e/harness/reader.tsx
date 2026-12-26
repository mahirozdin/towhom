// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the reader (P11.03, UX-03). It mounts the real MessageReader over the real store Worker (an in-memory
// "public computer" profile) seeded with one three-message thread, plus a message of another account that shares the
// thread ID (it must never show). The body source stands in for the backend body stream (TODO P8.15): HTML with a
// Gmail quote, header fields and the raw source, carrying script and remote-image probes. `?locale=tr` renders Turkish.
// Probes record into `__towhomE2E.signals` if anything in a reader frame ever runs.
// P11.04: `?open=n1` opens a newsletter (two remote-image placeholders, a link, RFC 8058 headers) and `?open=s1` the
// same newsletter in the Spam folder. The remote-content sources stand in for the backend image proxy and the one-click
// unsubscribe endpoint (TODO P8.20) and record what they were asked; `window.open` (the web adapter's system-browser
// path) is recorded instead of opening a tab.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MessageReader } from '../../src/features/mail/MessageReader';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import type { AccountSummary, FolderMeta, MessageMeta } from '../../src/generated/api';
import { startLocalStoreWorker } from '../../src/store/client';
import type { StoredMessage } from '../../src/store/localStore';
import type { BodySource, MessageBody } from '../../src/store/mailbox';
import type { RemoteContentSources } from '../../src/features/mail/MessageReader';

const store = startLocalStoreWorker();
const T0 = Date.parse('2026-12-01T08:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const acct = (id: string): AccountSummary =>
  ({ account_id: id, kind: 'personal', protocol: 'imap', provider_preset: 'generic', connection_state: 'connected', revision: 1 });
const fold = (id: string, role: FolderMeta['role'] = 'inbox'): FolderMeta => ({ folder_id: id, name: role === 'junk' ? 'Spam' : 'INBOX', role, revision: 1 });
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
const NEWSLETTER: MessageBody = {
  kind: 'html',
  content: '<h1>Haftalık bülten</h1><img data-towhom-remote="0" alt="banner" width="40" height="40">' +
    '<p><a href="https://shop.example/kampanya">Kampanyaya git</a> · <a href="javascript:parent.__towhomE2E.signals.push(1)">x</a></p>' +
    '<img data-towhom-remote="1" alt="ürün">',
  headers: [
    { name: 'From', value: 'Bülten <news@shop.example>' },
    { name: 'List-Unsubscribe', value: '<mailto:unsub@shop.example>, <https://shop.example/unsub/opaque>' },
    { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
    { name: 'DKIM-Signature', value: 'v=1; a=rsa-sha256; d=shop.example; s=s1; h=From:Subject:List-Unsubscribe:List-Unsubscribe-Post; bh=x; b=y' },
  ],
};
BODIES.n1 = NEWSLETTER;
BODIES.s1 = NEWSLETTER;
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const proxied: unknown[][] = [];
const unsubscribed: unknown[][] = [];
const openedLinks: string[] = [];
const remoteContent: RemoteContentSources = {
  images: async (acc, id, index) => {
    proxied.push([acc, id, index]);
    return new Blob([Uint8Array.from(atob(PNG_1X1), (c) => c.charCodeAt(0))], { type: 'image/png' });
  },
  unsubscribe: async (acc, id) => {
    unsubscribed.push([acc, id]);
  },
};
globalThis.open = ((url?: string | URL) => {
  openedLinks.push(String(url));
  return null;
}) as typeof globalThis.open;
const bodySource: BodySource = async (_acc, id) => {
  const b = BODIES[id];
  if (!b) throw new Error('no body');
  return b;
};

async function seed(): Promise<StoredMessage> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-reader' }, { persistent: false });
  await store.call('upsertAccount', acct('acc-a'));
  await store.call('upsertAccount', acct('acc-b'));
  await store.call('upsertFolders', 'acc-a', [fold('a-in'), fold('a-spam', 'junk')]);
  await store.call('upsertFolders', 'acc-b', [fold('b-in')]);
  await store.call('upsertMessages', 'acc-a', [msg('r1', 0, 'a-in', 't-1'), msg('r2', 10, 'a-in', 't-1'), msg('r3', 20, 'a-in', 't-1')]);
  await store.call('upsertMessages', 'acc-b', [msg('x1', 15, 'b-in', 't-1')]);
  await store.call('upsertMessages', 'acc-a', [msg('n1', 30, 'a-in', 't-2'), msg('s1', 40, 'a-spam', 't-3')]);
  for (const id of ['n1', 's1']) {
    await store.call('putEnvelope', id, { sender: 'Bülten <news@shop.example>', subject: 'Haftalık bülten', snippet: 'Bülten' }, [
      { role: 'from', address: 'news@shop.example' },
    ]);
  }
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
  const open = new URLSearchParams(globalThis.location.search).get('open') ?? 'r2';
  const first = await store.call('getMessage', open);
  if (!first) throw new Error('seed failed');
  return first;
}

const seeded = seed();
Object.assign(globalThis, { __towhomE2E: { seeded, signals, proxied, unsubscribed, opened: openedLinks, actions: () => store.call('listActions') } });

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
        {opened ? <MessageReader message={opened} store={store} bodySource={bodySource} remoteContent={remoteContent} /> : null}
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
