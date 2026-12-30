// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the optimistic mail actions (P11.06). It mounts the real MailWorkspace with actions on over the real
// store Worker (an in-memory "public computer" profile), seeded through the Worker protocol: a Gmail-like mailbox and a
// Fastmail one. Bodies of a1/a2 are cached; the body source (the backend stream in production) answers after 400 ms
// and records each call, so a test can tell a cache-first open from a fetch. Nothing sends the outbox: actions stay on
// the device (as offline), where undo cancels them. Query parameters: `three` (a third mailbox), `folders` (two folders of the user, P26.06), `locale=tr`, `markRead=open|delay|manual`,
// `theme=dark`, `density=compact`.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import type { AccountSummary, FolderMeta, MessageMeta } from '../../src/generated/api';
import { startLocalStoreWorker } from '../../src/store/client';
import type { BodySource } from '../../src/store/mailbox';
import { createUserFolderSource } from '../../src/sync/userFolders';

const store = startLocalStoreWorker();
const T0 = Date.parse('2026-12-01T08:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const acct = (id: string, preset: string): AccountSummary =>
  ({ account_id: id, kind: 'personal', protocol: 'imap', provider_preset: preset, connection_state: 'connected', revision: 1 });
const fold = (id: string, name: string, role?: NonNullable<FolderMeta['role']>): FolderMeta =>
  role === undefined ? { folder_id: id, name, revision: 1 } : { folder_id: id, name, role, revision: 1 };
const msg = (id: string, min: number, folders: string[], seen = false): MessageMeta => ({
  message_id: id, thread_id: `t-${id}`, received_at: at(min), size: 2048, revision: 1, folder_ids: folders,
  flags: { seen, flagged: false, answered: false, draft: false },
});

// [id, sender, subject, snippet]
const ENVELOPES: [string, string, string, string][] = [
  ['a1', 'Ayşe Yılmaz <ayse@örnek.com.tr>', 'Fatura: son ödeme çarşamba', 'Ekte bu ayın faturası var.'],
  ['a2', 'Mehmet Öztürk <mehmet@example.com.tr>', 'Toplantı notları', 'Dünkü toplantının özeti.'],
  ['a3', 'Can Demir <can@example.org>', 'Bir sorum var', 'Müsait olduğunda bakabilir misin?'],
  ['a4', 'Proje Ekibi <ekip@example.org>', 'Sprint planı', 'Bu haftanın işleri.'],
  ['b1', 'Tanaka 田中 <tanaka@example.jp>', '東京オフィスの件', '来週の予定について'],
  ['b2', 'Newsletter <news@example.com>', 'Weekly digest', 'Top stories of the week'],
];

const bodyCalls: string[] = [];
const bodySource: BodySource = async (_acc, id) => {
  bodyCalls.push(id);
  await new Promise((r) => setTimeout(r, 400));
  return { kind: 'text', content: `Fetched body of ${id}` };
};
let queued = 0;
const withFolders = new URLSearchParams(globalThis.location.search).has('folders');
const FOLDERS = createUserFolderSource(store, () => undefined);

async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-actions' }, { persistent: false });
  await store.call('upsertAccount', acct('acc-a', 'gmail'));
  await store.call('upsertAccount', acct('acc-b', 'fastmail'));
  await store.call('upsertFolders', 'acc-a', [
    fold('a-in', 'Gelen Kutusu', 'inbox'), fold('a-ar', 'Arşiv', 'archive'), fold('a-tr', 'Çöp Kutusu', 'trash'), fold('a-user', 'Projeler/2026'),
  ]);
  await store.call('upsertFolders', 'acc-b', [fold('b-in', 'INBOX', 'inbox'), fold('b-ar', 'Archive', 'archive')]);
  await store.call('upsertMessages', 'acc-a', [
    msg('a1', 50, ['a-in']), msg('a2', 40, ['a-in'], true), msg('a3', 30, ['a-in']), msg('a4', 20, ['a-in']),
  ]);
  await store.call('upsertMessages', 'acc-b', [msg('b1', 60, ['b-in']), msg('b2', 5, ['b-in'], true)]);
  if (new URLSearchParams(globalThis.location.search).has('three')) {
    // P24.04: a third mailbox, and one folder of the same name in all of them
    await store.call('upsertAccount', { ...acct('acc-c', 'fastmail'), protocol: 'jmap' });
    await store.call('upsertFolders', 'acc-c', [fold('c-in', 'Inbox', 'inbox')]);
    await store.call('upsertMessages', 'acc-c', [msg('c1', 55, ['c-in'])]);
    for (const [account, name] of [['a', 'Faturalar'], ['b', 'FATURALAR'], ['c', 'faturalar']] as const) {
      await store.call('upsertFolders', `acc-${account}`, [{ ...fold(`${account}-fa`, name), path: [name] }]);
    }
  }
  if (withFolders) {
    await store.call('applyUserFolders', ['Faturalar', 'Gezi'].map((name, i) => ({
      folder_id: `uf-${i + 1}`, name, icon: 'folder', color: i + 1, position: i + 1, pin_position: i + 1, notify: false, revision: 1, definition: '{"version":1,"senders":[],"cards":[],"except":{"senders":[],"rows":[]}}',
    })));
    await store.call('setSetting', 'user_folders.offer', { fields: [], changes: ['place'], limits: {}, history_days: 90 });
  }
  for (const [id, sender, subject, snippet] of ENVELOPES) await store.call('putEnvelope', id, { sender, subject, snippet });
  await store.call('putBody', 'a1', { kind: 'text', text: 'Cached body of a1' }, at(51));
  await store.call('putBody', 'a2', { kind: 'text', text: 'Cached body of a2' }, at(41));
  const params = new URLSearchParams(globalThis.location.search);
  const pref = params.get('markRead');
  if (pref !== null) await store.call('setSetting', 'mail.markRead', pref);
}

const seeded = seed();
let refresh: () => void = () => undefined;
Object.assign(globalThis, {
  __towhomE2E: {
    seeded,
    actions: () => store.call('listActions'),
    message: (id: string) => store.call('getMessage', id),
    removeMessages: (ids: string[]) => store.call('removeMessages', ids),
    setting: (k: string) => store.call('getSetting', k),
    /** What Settings does (P22.03: the choice is there and not beside the mail). */
    set: (k: string, v: string) => store.call('setSetting', k, v).then(() => refresh()),
    bodyCalls: () => [...bodyCalls],
    queued: () => queued,
    folderOps: () => store.call('listFolderOps'),
  },
});

const params = new URLSearchParams(globalThis.location.search);
const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, {
  theme: params.get('theme') === 'dark' ? 'dark' : 'light',
  contrast: 'standard',
  density: params.get('density') === 'compact' ? 'compact' : 'comfortable',
  motion: 'reduced',
});
document.documentElement.lang = locale;

const ACTIONS = { onQueued: () => void queued++, markReadDelayMs: 1000, noticeMs: 0 };

function Harness() {
  const [ready, setReady] = useState(false);
  const [key, setKey] = useState(0);
  useEffect(() => {
    let live = true;
    refresh = () => setKey((n) => n + 1);
    void seeded.then(() => live && setReady(true));
    return () => {
      live = false;
    };
  }, []);
  return (
    <main id="app-root" data-seeded={ready}>
      <I18nProvider locale={locale}>
        {ready ? <MailWorkspace classification store={store} bodySource={bodySource} actions={ACTIONS} width={1280} refreshKey={key} {...(withFolders ? { userFolders: FOLDERS, commands: { device: 'web' as const } } : {})} /> : null}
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
