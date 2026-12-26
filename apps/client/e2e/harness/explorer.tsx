// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the attachment explorer and contacts (P11.08, UX-11). It mounts the real AttachmentExplorer,
// ContactsExplorer and MessageReader over the real store Worker (an in-memory "public computer" profile), seeded
// through the Worker protocol: a live Turkish mailbox, a live English one and a disabled one, with attachment metadata
// and participants. The attachment source (the backend stream in production) is a fake that answers after 100 ms and
// records each request: a real 2×2 PNG, a JPEG-named program (MZ bytes), a text file holding markup, a program; every
// other part is unavailable. The saver records what it was given (name, size); `saver=download` uses the real browser
// download path instead. "Open message" shows the message in the reader below. Query parameter: `locale=tr`.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AttachmentExplorer } from '../../src/features/mail/AttachmentExplorer';
import { ContactsExplorer } from '../../src/features/mail/ContactsExplorer';
import { MessageReader } from '../../src/features/mail/MessageReader';
import {
  AttachmentUnavailableError, downloadSaver, type AttachmentRef, type AttachmentServices,
} from '../../src/features/mail/attachmentFiles';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import type { AccountSummary, FolderMeta, MessageMeta } from '../../src/generated/api';
import type { AttachmentMeta } from '../../src/store/attachments';
import { startLocalStoreWorker } from '../../src/store/client';
import type { MailboxAccount } from '../../src/store/importance';
import type { Participant, StoredMessage } from '../../src/store/localStore';
import { unavailableBodySource } from '../../src/store/mailbox';

const store = startLocalStoreWorker();
const acct = (id: string, preset: string, state: AccountSummary['connection_state'] = 'connected'): AccountSummary =>
  ({ account_id: id, kind: 'personal', protocol: 'imap', provider_preset: preset, connection_state: state, revision: 1 });
const fold = (id: string, name: string, role?: NonNullable<FolderMeta['role']>): FolderMeta =>
  role === undefined ? { folder_id: id, name, revision: 1 } : { folder_id: id, name, role, revision: 1 };
const msg = (id: string, at: string, folders: string[]): MessageMeta => ({
  message_id: id, thread_id: `t-${id}`, received_at: at, size: 2048, revision: 1, folder_ids: folders,
  flags: { seen: true, flagged: false, answered: false, draft: false },
});
const att = (partId: string, filename: string, mimeType: string, size: number, inline = false): AttachmentMeta =>
  (inline ? { partId, filename, mimeType, size, inline } : { partId, filename, mimeType, size });

// [id, account, received, sender, subject, attachments, participants]
const MESSAGES: [string, string, string, string, string, AttachmentMeta[], Participant[]][] = [
  ['t1', 'acc-tr', '2026-11-03T09:00:00Z', 'Ayşe Yılmaz <ayse@ornek.com.tr>', 'Kasım faturası',
    [att('2', 'Kasım_Faturası.pdf', 'application/pdf', 52_000), att('3', 'logo.png', 'image/png', 900, true)],
    [{ role: 'from', address: 'ayse@ornek.com.tr' }, { role: 'to', address: 'mehmet@ornek.com.tr' }]],
  ['t2', 'acc-tr', '2026-11-10T09:00:00Z', 'Mehmet Öztürk <mehmet@ornek.com.tr>', 'Ölçüm sonuçları',
    [att('2', 'IŞIK ölçümü.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 8_000)],
    [{ role: 'from', address: 'mehmet@ornek.com.tr' }, { role: 'to', address: 'AYSE@ORNEK.COM.TR' }]],
  ['t3', 'acc-tr', '2026-11-20T09:00:00Z', 'Ayşe Yılmaz <ayse@ornek.com.tr>', 'Kurulum ve fotoğraflar',
    [att('2', 'kurulum.exe', 'application/octet-stream', 4_000_000), att('3', 'ofis.png', 'image/png', 75),
      att('4', 'tatil.jpg', 'image/jpeg', 8), att('5', 'notlar.txt', 'text/plain', 64), att('6', '東京会議資料.docx', 'application/msword', 30_000)],
    [{ role: 'from', address: 'ayse@ornek.com.tr' }, { role: 'to', address: 'ekip@ornek.com.tr' }, { role: 'cc', address: 'bob@example.com' }]],
  ['e1', 'acc-en', '2026-11-15T09:00:00Z', 'Bob <bob@example.com>', 'Invoice',
    [att('2', 'invoice.pdf‮exe.scr', 'application/pdf', 70_000), att('3', 'photo.jpg', 'image/jpeg', 120_000)],
    [{ role: 'from', address: 'bob@example.com' }, { role: 'to', address: 'ayse@ornek.com.tr' }]],
  ['e2', 'acc-en', '2026-11-30T09:00:00Z', 'Alice <alice@example.com>', 'Lunch', [],
    [{ role: 'from', address: 'alice@example.com' }, { role: 'to', address: 'bob@example.com' }]],
  ['x1', 'acc-off', '2026-12-05T09:00:00Z', 'Gizli <gizli@example.net>', 'Kapalı kutu',
    [att('2', 'gizli_fatura.pdf', 'application/pdf', 1_000)], [{ role: 'from', address: 'gizli@example.net' }]],
];

const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGO4YGAARAwQCgAjzgTBL1P/5wAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
const MZ = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
const TEXT = new TextEncoder().encode('Notlar: <img src=x onerror="parent.document.title=\'pwned\'"> ŞÜKRÜ ışık');
const BYTES: Record<string, Uint8Array> = { 't3/2': MZ, 't3/3': PNG, 't3/4': MZ, 't3/5': TEXT };

const fetches: string[] = [];
const saves: [string, number][] = [];
const params = new URLSearchParams(globalThis.location.search);
const services: AttachmentServices = {
  source: async (ref: AttachmentRef) => {
    fetches.push(`${ref.messageId}/${ref.partId}`);
    await new Promise((r) => setTimeout(r, 100));
    const b = BYTES[`${ref.messageId}/${ref.partId}`];
    if (!b) throw new AttachmentUnavailableError();
    return { bytes: b, type: 'application/octet-stream' };
  },
  save: params.get('saver') === 'download'
    ? (name, b) => {
      saves.push([name, b.length]);
      return downloadSaver(name, b);
    }
    : (name, b) => {
      saves.push([name, b.length]);
      return 'saved';
    },
};

async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-explorer' }, { persistent: false });
  await store.call('upsertAccount', acct('acc-tr', 'gmail'));
  await store.call('upsertAccount', acct('acc-en', 'fastmail'));
  await store.call('upsertAccount', acct('acc-off', 'gmail', 'disabled'));
  await store.call('upsertFolders', 'acc-tr', [fold('tr-in', 'Gelen Kutusu', 'inbox')]);
  await store.call('upsertFolders', 'acc-en', [fold('en-in', 'INBOX', 'inbox')]);
  await store.call('upsertFolders', 'acc-off', [fold('off-in', 'INBOX', 'inbox')]);
  const folderOf: Record<string, string> = { 'acc-tr': 'tr-in', 'acc-en': 'en-in', 'acc-off': 'off-in' };
  for (const [id, account, at] of MESSAGES) await store.call('upsertMessages', account, [msg(id, at, [folderOf[account] ?? ''])]);
  for (const [id, , , sender, subject, attachments, parts] of MESSAGES) {
    await store.call('putEnvelope', id, { sender, subject, snippet: '', attachments }, parts);
  }
  for (const a of ['acc-tr', 'acc-en', 'acc-off']) await store.call('setCursor', a, 'c-1', '2026-12-09T00:00:00Z');
}

const seeded = seed();
Object.assign(globalThis, { __towhomE2E: { seeded, fetches: () => [...fetches], saves: () => [...saves] } });

const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, { theme: 'light', contrast: 'standard', density: 'comfortable', motion: 'reduced' });
document.documentElement.lang = locale;
const LABELS = new Map([['acc-tr', 'Gmail (iş)'], ['acc-en', 'Fastmail']]);

function Harness() {
  const [accounts, setAccounts] = useState<MailboxAccount[] | null>(null);
  const [open, setOpen] = useState<StoredMessage | null>(null);
  useEffect(() => {
    let live = true;
    void seeded.then(() => store.call('listAccounts')).then((a) => live && setAccounts(a));
    return () => {
      live = false;
    };
  }, []);
  const openMessage = (id: string) => void store.call('getMessage', id).then((m) => setOpen(m));
  return (
    <main id="app-root" data-seeded={accounts !== null} data-open={open?.messageId ?? ''}>
      <I18nProvider locale={locale}>
        {accounts ? (
          <>
            <div id="attachments-pane" className="workspace-pane">
              <AttachmentExplorer store={store} services={services} accounts={accounts} labels={LABELS} onOpenMessage={(e) => openMessage(e.messageId)} />
            </div>
            <div id="contacts-pane" className="workspace-pane">
              <ContactsExplorer store={store} services={services} labels={LABELS} onOpenMessage={(m) => openMessage(m.messageId)} />
            </div>
            <div id="reader-pane" className="workspace-pane">
              {open ? <MessageReader key={open.messageId} message={open} store={store} bodySource={unavailableBodySource} attachmentFiles={services} /> : null}
            </div>
          </>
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
