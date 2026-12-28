// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the reader in the mail screen (P22.04; e2e/reader-pane.spec.ts, e2e/a11y.spec.ts): the real MailWorkspace
// with its actions, commands, reminders, files and remote content over the real store Worker (an in-memory "public computer"
// profile). Messages: `text` (a text to two people, with files of every kind of preview), `news` (a 1200 px wide HTML
// newsletter with blocked images and one-click unsubscribe), `spoof` (a sender's name that shows another address), `long` (the
// last of nine messages of one conversation). All data is invented. Query parameters: `locale=tr`, `theme=dark|system`,
// `contrast=more`, `density=compact`, `dir=rtl`, `textScale=0.85…2`, `bodies=wide` (P22.31, e2e/reader-fit.spec.ts: messages
// of every width and length, WIDE below).
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import type { AttachmentServices } from '../../src/features/mail/attachmentFiles';
import type { RemoteContentSources } from '../../src/features/mail/MessageReader';
import type { WorkspaceReminders } from '../../src/features/reminders/Reminders';
import type { AccountSummary, FolderMeta, MessageMeta } from '../../src/generated/api';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { startLocalStoreWorker } from '../../src/store/client';
import type { Participant } from '../../src/store/localStore';
import type { BodySource, MessageBody } from '../../src/store/mailbox';

const store = startLocalStoreWorker();
const T0 = Date.parse('2026-12-01T08:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const ME = 'deniz@example.org';
const acct = (id: string): AccountSummary =>
  ({ account_id: id, kind: 'personal', protocol: 'imap', provider_preset: 'generic', connection_state: 'connected', revision: 1 });
const fold = (id: string, name: string, role?: NonNullable<FolderMeta['role']>): FolderMeta =>
  role === undefined ? { folder_id: id, name, revision: 1 } : { folder_id: id, name, role, revision: 1 };
const msg = (id: string, min: number, thread = `t-${id}`, folder = 'in'): MessageMeta => ({
  message_id: id, thread_id: thread, received_at: at(min), size: 2048, revision: 1, folder_ids: [folder],
  flags: { seen: true, flagged: false, answered: false, draft: false },
});

const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGO4YGAARAwQCgAjzgTBL1P/5wAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
const FILES = [
  { partId: '2', filename: 'Duvar ölçüleri v4 – kuzey koridoru ve giriş holü.pdf', mimeType: 'application/pdf', size: 2_400_000 },
  { partId: '3', filename: 'kuzey-duvari.png', mimeType: 'image/png', size: 860_000 },
  { partId: '4', filename: 'notlar.txt', mimeType: 'text/plain', size: 4_000 },
  { partId: '5', filename: 'panel-cizimleri.zip', mimeType: 'application/zip', size: 18_000_000 },
  { partId: '6', filename: 'olcu-aktarici.exe', mimeType: 'application/octet-stream', size: 4_200_000 },
];
const BYTES: Record<string, Uint8Array> = {
  3: PNG,
  4: new TextEncoder().encode(Array.from({ length: 80 }, (_, i) => `${i + 1}. satır: ŞÜKRÜ ışık <b>kalın değil</b>`).join('\n')),
  6: Uint8Array.from([0x4d, 0x5a, 0x90, 0]),
};
const LIST = [
  { name: 'From', value: 'Çınar Kitabevi <bulten@cinar.example>' },
  { name: 'List-Unsubscribe', value: '<https://liste.cinar.example/unsub/opaque>' },
  { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
  { name: 'DKIM-Signature', value: 'v=1; a=rsa-sha256; d=cinar.example; s=s1; h=From:Subject:List-Unsubscribe:List-Unsubscribe-Post; bh=x; b=y' },
];
const SOURCE = 'From: Selin Arıkan <selin@arikan.example>\r\nSubject: =?UTF-8?Q?=C3=96l=C3=A7=C3=BCler?=\r\n\r\nDeniz merhaba';
const BODIES: Record<string, MessageBody> = {
  text: { kind: 'text', source: SOURCE, headers: [{ name: 'From', value: 'Selin Arıkan <selin@arikan.example>' }], content: `Deniz merhaba,

Güncel ölçüleri ekledim. Acil çıkış koridoru genişlediği için kuzey duvarı 40 cm kısaldı; büyük paneli iki parçaya böldük.

Matbaa dosyaları cuma saat 12.00'de alıyor: https://matbaa.example/teslim

Uygunsa kısa bir "tamam" yeterli.

Sevgiler,
Selin

22 Ara 2026 tarihinde Deniz şunu yazdı:
> Selin merhaba, duvar kalınlıkları netleşince son ölçüleri paylaşır mısın?` },
  news: { kind: 'html', headers: LIST, source: SOURCE, content: '<table width="1200" bgcolor="#F3EDE2"><tr><td width="1200"><h1>Çınar Kitabevi</h1><p>Aralık bülteni</p>'
    + '<img data-towhom-remote="0" alt="kapak" width="600" height="80"></td></tr></table><p>Mimarlık ve sergi tasarımı üzerine on iki yeni kitap geldi.</p>' },
  spoof: { kind: 'text', headers: LIST, content: 'Sayın müşterimiz,\n\nÖdemeniz sistemimize ulaşmadı.\n\nhttps://fatura-onay.example/kart' },
  long: { kind: 'text', headers: [], content: 'Acil çıkış koridorunu 1,40 metreye çıkardım.\n\nKuzey duvarı 40 cm kısaldı.' },
};
const paragraphs = (n: number) => Array.from({ length: n }, (_, i) => `${i + 1}. Kuzey duvarındaki büyük paneli iki parçaya böldük; acil çıkış koridoru genişlediği için ölçüler değişti ve matbaa cuma günü bekliyor.`);
/** Every body ends with "the last line". */
const WIDE: Record<string, MessageBody> = {
  letter: { kind: 'text', headers: [], content: `${paragraphs(14).join('\n\n')}\n\nthe last line` },
  shop: { kind: 'html', headers: [], content: `<table width="600" align="center" cellpadding="0" cellspacing="0"><tr><td width="300">${paragraphs(3).join('<br>')}</td><td width="300" id="right" align="right">sağ kenar</td></tr>`
    + `<tr><td colspan="2">${paragraphs(4).join('<br>')}</td></tr></table><p>the last line</p>` },
  line: { kind: 'html', headers: [], content: `<div style="white-space: nowrap">${'uzun '.repeat(900)}</div><p>the last line</p>` },
  prose: { kind: 'html', headers: [], content: `${paragraphs(14).map((p) => `<p>${p}</p>`).join('')}<p>the last line</p>` },
  short: { kind: 'html', headers: [], content: '<div dir="ltr">Clause 7 looks too strict to me. the last line</div>' },
  tall: { kind: 'html', headers: [], content: '<div style="font-size: 10vh">Aralık indirimi başladı. the last line</div>' },
  banner: { kind: 'html', headers: [], content: `<h1 style="font-size: 10vh; margin: 0">Aralık</h1>${paragraphs(6).map((p) => `<p>${p}</p>`).join('')}<p>the last line</p>` },
  cover: { kind: 'html', headers: [], content: `<style>.cover { min-height: 100VH }</style><div class="cover">${paragraphs(2).join('<br>')}</div><p>the last line</p>` },
  full: { kind: 'html', headers: [], content: '<div style="height: 100%">Saat 10vh gibi uygun. the last line</div>' },
  arabic: { kind: 'text', headers: [], content: 'موعد الاجتماع غدا!\n\nHello, Deniz!' },
  links: { kind: 'text', source: 'Message-ID: <a1@arikanmimarlik.example>\r\n\r\nhttps://arikanmimarlik.example/', headers: [],
    content: 'Çizimler: https://arikanmimarlik.example/cizimler/kuzey-duvari?surum=4.\nBana yaz: selin@arikanmimarlik.example' },
};
Object.assign(BODIES, WIDE);
const bodySource: BodySource = async (_account, id) => BODIES[id] ?? { kind: 'text', content: `Koridor notu ${id}`, headers: [] };

const fetches: string[] = [];
const saves: string[] = [];
const files: AttachmentServices = {
  source: async ({ partId }) => {
    fetches.push(partId);
    const bytes = BYTES[partId];
    if (!bytes) throw new Error('no such part');
    return { bytes, type: 'application/octet-stream' };
  },
  save: (name) => {
    saves.push(name);
    return 'saved';
  },
};
const unsubscribed: string[] = [];
const remoteContent: RemoteContentSources = {
  images: async () => new Blob([PNG.slice().buffer], { type: 'image/png' }),
  unsubscribe: async (_account, id) => void unsubscribed.push(id),
};
const noHours = { enabled: false, timeZone: null, days: [], startMinute: null, endMinute: null, insideNow: true };
const reminders: string[] = [];
const REMINDERS: WorkspaceReminders = { pushAvailable: false, source: {
  list: async () => [],
  create: async (kind, accountId, target, due) => {
    reminders.push(`${kind} ${due.toISOString()}`);
    return { id: 'r', kind, accountId, messageId: 'messageId' in target ? target.messageId : null, threadId: null, dueAt: due.toISOString(), state: 'pending', reply: null, notified: false };
  },
  cancel: () => Promise.reject(new Error('not here')),
  scheduledSends: async () => [],
  cancelSend: async () => undefined,
  workingHours: async () => noHours,
  setWorkingHours: async () => noHours,
} };

const person = (role: Participant['role'], ...addresses: string[]): Participant[] => addresses.map((address) => ({ role, address }));

async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-reader-pane' }, { persistent: false });
  await store.call('upsertAccount', acct('acc-a'));
  await store.call('upsertAccount', acct('acc-b'));
  await store.call('upsertFolders', 'acc-a', [fold('in', 'INBOX', 'inbox'), fold('ar', 'Arşiv', 'archive'), fold('junk', 'Spam', 'junk'), fold('tr', 'Çöp Kutusu', 'trash'), fold('bills', 'Faturalar')]);
  await store.call('upsertFolders', 'acc-b', [fold('b-in', 'INBOX', 'inbox')]);
  await store.call('upsertMessages', 'acc-a', [msg('text', 60), msg('news', 50), msg('spoof', 40), msg('long', 30, 't-long'), ...Array.from({ length: 8 }, (_, i) => msg(`c${i + 1}`, i, 't-long', 'ar'))]);
  await store.call('putEnvelope', 'text', { sender: 'Selin Arıkan <selin@arikan.example>', subject: 'Sergi duvarı ölçüleri ve cuma teslimi', snippet: 'Güncel ölçüleri ekledim.', attachments: FILES },
    [...person('from', 'Selin Arıkan <selin@arikan.example>'), ...person('to', 'Baran Tekin <baran@example.com>', ME)]);
  await store.call('putEnvelope', 'news', { sender: 'Çınar Kitabevi <bulten@cinar.example>', subject: 'Yılın son seçkisi raflarda', snippet: 'Aralık bülteni' }, person('to', ME));
  await store.call('putEnvelope', 'spoof', { sender: '"destek@liman.example" <bildirim@fatura-onay.example>', subject: 'Hesabınız askıya alınacak', snippet: 'Sayın müşterimiz' },
    [...person('to', ME), ...person('reply_to', 'odeme@tahsilat.example')]);
  const names = ['Baran Tekin <baran@example.com>', `Deniz <${ME}>`];
  for (let i = 0; i < 8; i++) {
    await store.call('putEnvelope', `c${i + 1}`, { sender: names[i % 2] ?? '', subject: 'Zemin planı', snippet: 'Koridoru 1,40 yapalım, kuzey duvarından alırız; belediye bu genişliği onayladı.' });
  }
  await store.call('putEnvelope', 'long', { sender: 'Baran Tekin <baran@example.com>', subject: 'Zemin planı, son hâli', snippet: 'Koridoru 1,40 metreye çıkardım.' },
    person('to', ME, 'Selin Arıkan <selin@arikan.example>', 'can@example.com', 'ece@example.com'));
}

async function seedWide(): Promise<void> {
  await store.call('upsertMessages', 'acc-a', Object.keys(WIDE).map((id, i) => msg(id, 100 + i)));
  for (const id of Object.keys(WIDE)) await store.call('putEnvelope', id, { sender: 'Selin Arıkan <selin@arikan.example>', subject: `Genişlik: ${id}`, snippet: id }, person('to', ME));
}

const seeded = new URLSearchParams(globalThis.location.search).get('bodies') === 'wide' ? seed().then(seedWide) : seed();
Object.assign(globalThis, { __towhomE2E: { seeded, fetches, saves, unsubscribed, reminders } });
const opened: string[] = [];
Object.assign(globalThis, { __opened: opened });
globalThis.open = ((url: string) => {
  opened.push(url);
  return null;
}) as unknown as typeof globalThis.open;

const params = new URLSearchParams(globalThis.location.search);
const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, {
  theme: params.get('theme') === 'dark' ? 'dark' : params.get('theme') === 'system' ? 'system' : 'light', contrast: params.get('contrast') === 'more' ? 'more' : 'standard',
  density: params.get('density') === 'compact' ? 'compact' : 'comfortable', motion: 'reduced', textScale: Number(params.get('textScale') ?? '1'),
});
document.documentElement.lang = locale;
document.documentElement.dir = params.get('dir') === 'rtl' ? 'rtl' : 'ltr';
const ADDRESSES = new Map([['acc-a', ME], ['acc-b', 'deniz.aksoy@example.com']]);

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
            attachmentFiles={files} remoteContent={remoteContent} addresses={ADDRESSES} />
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
