// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of mail search (P11.07, UX-05). It mounts the real MailWorkspace with search on over the real store
// Worker (an in-memory "public computer" profile), seeded through the Worker protocol: a live Turkish mailbox and a
// live Japanese/English one, with participants, attachment flags and some cached bodies, plus a disabled mailbox.
// The server search (`POST /v1/search` in production) is a fake that answers after 300 ms (after `holdServer()` only once
// `releaseServer()` is called) and records each request: for
// the word "ışık" (any casing) it finds t1 (which the device has) and one older message the device does not have, for
// anything else nothing; `server=none` makes it unavailable. Query parameters: `locale=tr`, `theme=dark`.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import { type ServerSearchRequest, type ServerSearchSource, unavailableServerSearch } from '../../src/features/mail/mailSearch';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import type { AccountSummary, FolderMeta, MessageMeta } from '../../src/generated/api';
import { startLocalStoreWorker } from '../../src/store/client';
import type { Participant } from '../../src/store/localStore';
import { foldText } from '../../src/store/searchText';
import { unavailableBodySource } from '../../src/store/mailbox';

const store = startLocalStoreWorker();
const acct = (id: string, preset: string, state: AccountSummary['connection_state'] = 'connected'): AccountSummary =>
  ({ account_id: id, kind: 'personal', protocol: 'imap', provider_preset: preset, connection_state: state, revision: 1 });
const fold = (id: string, name: string, role?: NonNullable<FolderMeta['role']>): FolderMeta =>
  role === undefined ? { folder_id: id, name, revision: 1 } : { folder_id: id, name, role, revision: 1 };
const msg = (id: string, at: string, folders: string[], seen = false): MessageMeta => ({
  message_id: id, thread_id: `t-${id}`, received_at: at, size: 2048, revision: 1, folder_ids: folders,
  flags: { seen, flagged: false, answered: false, draft: false },
});

// [id, sender, subject, snippet, attachments, participants]
const ENVELOPES: [string, string, string, string, boolean, Participant[]][] = [
  ['t1', 'Ayşe Yılmaz', 'IŞIK faturası', 'Ekte bu ayın faturası var.', true,
    [{ role: 'from', address: 'ayse@ornek.com.tr' }, { role: 'to', address: 'mehmet@ornek.com.tr' }]],
  ['t2', 'Mehmet Öztürk', 'Toplantı notları', 'Işık ayarlarını konuştuk.', false,
    [{ role: 'from', address: 'mehmet@ornek.com.tr' }, { role: 'to', address: 'ayse@ornek.com.tr' }]],
  ['t3', 'Şükrü Güneş', 'Gözlük siparişi', '', false, [{ role: 'to', address: 'ekip@ornek.com.tr' }]],
  ['j1', '山田太郎', '東京会議の議事録', '확인 부탁드립니다', false, [{ role: 'to', address: 'tanaka@example.jp' }]],
  ['j2', 'Bob <bob@example.com>', 'Invoice for October', '', true,
    [{ role: 'from', address: 'bob@example.com' }, { role: 'to', address: 'ayse@ornek.com.tr' }]],
  ['x1', 'Ayşe Yılmaz', 'IŞIK faturası (kapalı kutu)', '', false, []],
];

const serverCalls: ServerSearchRequest[] = [];
let held: Promise<void> = Promise.resolve();
let release = (): void => undefined;
const fakeServer: ServerSearchSource = async (req) => {
  serverCalls.push(req);
  await Promise.all([held, new Promise((r) => setTimeout(r, 300))]);
  return {
    complete: true,
    hits: [
      { account_id: 'acc-tr', message_id: 't1', thread_id: 't-t1', received_at: '2026-11-03T09:00:00Z', sender: 'dup', subject: 'dup' },
      { account_id: 'acc-tr', message_id: 'old-1', thread_id: 't-old', received_at: '2024-02-01T09:00:00Z', sender: 'Arşiv Ekibi', subject: 'Eski ışık faturası' },
    ].filter((h) => foldText(req.text ?? '') === 'isik' && req.account_ids.includes(h.account_id)),
  };
};

async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-search' }, { persistent: false });
  await store.call('upsertAccount', acct('acc-tr', 'gmail'));
  await store.call('upsertAccount', acct('acc-jp', 'fastmail'));
  await store.call('upsertAccount', acct('acc-off', 'gmail', 'disabled'));
  await store.call('upsertFolders', 'acc-tr', [fold('tr-in', 'Gelen Kutusu', 'inbox'), fold('tr-ar', 'Arşiv', 'archive')]);
  await store.call('upsertFolders', 'acc-jp', [fold('jp-in', 'INBOX', 'inbox')]);
  await store.call('upsertFolders', 'acc-off', [fold('off-in', 'INBOX', 'inbox')]);
  await store.call('upsertMessages', 'acc-tr', [
    msg('t1', '2026-11-03T09:00:00Z', ['tr-in']), msg('t2', '2026-11-10T09:00:00Z', ['tr-in'], true), msg('t3', '2026-11-20T09:00:00Z', ['tr-ar']),
  ]);
  await store.call('upsertMessages', 'acc-jp', [msg('j1', '2026-12-01T09:00:00Z', ['jp-in']), msg('j2', '2026-11-15T09:00:00Z', ['jp-in'])]);
  await store.call('upsertMessages', 'acc-off', [msg('x1', '2026-12-05T09:00:00Z', ['off-in'])]);
  for (const [id, sender, subject, snippet, hasAttachments, parts] of ENVELOPES) {
    await store.call('putEnvelope', id, { sender, subject, snippet, hasAttachments }, parts);
  }
  await store.call('putBody', 't1', { kind: 'text', text: 'Çağrı merkezi İSTANBUL şubesi' }, '2026-11-03T10:00:00Z');
  await store.call('putBody', 't3', { kind: 'text', text: 'istanbul deposundan' }, '2026-11-20T10:00:00Z');
  for (const a of ['acc-tr', 'acc-jp', 'acc-off']) await store.call('setCursor', a, 'c-1', '2026-12-09T00:00:00Z');
}

const seeded = seed();
Object.assign(globalThis, { __towhomE2E: {
  seeded,
  serverCalls: () => [...serverCalls],
  holdServer: () => { held = new Promise((r) => { release = r; }); },
  releaseServer: () => release(),
} });

const params = new URLSearchParams(globalThis.location.search);
const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, { theme: params.get('theme') === 'dark' ? 'dark' : 'light', contrast: 'standard', density: 'comfortable', motion: 'reduced' });
document.documentElement.lang = locale;
const SEARCH = {
  server: params.get('server') === 'none' ? unavailableServerSearch : fakeServer,
  // the headers of the message this device does not have
  envelope: () => Promise.resolve({
    envelope: { sender: '"Arşiv Ekibi" <arsiv@ornek.com.tr>', subject: 'Eski ışık faturası', snippet: '', attachments: [] },
    participants: [{ role: 'from' as const, address: '"Arşiv Ekibi" <arsiv@ornek.com.tr>' }],
  }),
};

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
        {ready ? <MailWorkspace classification store={store} bodySource={unavailableBodySource} search={SEARCH} width={1280} /> : null}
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
