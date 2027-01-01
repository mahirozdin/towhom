// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the connection / sync health and the offline scope (P11.09, UX-13). It mounts the real MailWorkspace
// with actions and the health line on over the real store Worker (an in-memory "public computer" profile) and two real
// MailRuntimes (one per mailbox). The backend is a switchable fake API in the page — `ok` (an empty change feed, every
// action accepted), `offline` (no response at all) or `down` (503) — so the runtimes run the production outbox, change
// feed and health code against it. Seed (dates relative to now): Gmail (iş) with a1 (2 days old), a2 (45 days), a3 (200
// days), each with a cached body, and Outlook with b1. Every mailbox keeps all mail offline at first ('full').
// Hooks: setNetwork(mode), kick() (one run of every runtime), degrade() (Outlook reported degraded by the backend),
// actions(), body(id). Query parameters: `locale=tr`, `net=offline|down` (the mode before the first run).
// A message that opens by itself after an archive is not marked read here: that change, and the run it starts, would come
// after two seconds, in a different step of the scenario on each machine.
import { StrictMode, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import {
  ApiError, type AccountSummary, type ChangePage, type FolderMeta, type MessageMeta, type Operation,
} from '../../src/generated/api';
import type { StorageStatus } from '../../src/platform/adapter';
import { startLocalStoreWorker } from '../../src/store/client';
import type { BodySource } from '../../src/store/mailbox';
import { MailRuntime, type RuntimeStoreCaller } from '../../src/sync/runtime';

const store = startLocalStoreWorker();
const params = new URLSearchParams(globalThis.location.search);
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const acct = (id: string, preset: string, state: AccountSummary['connection_state'] = 'connected', revision = 1): AccountSummary =>
  ({ account_id: id, kind: 'personal', protocol: 'imap', provider_preset: preset, connection_state: state, revision });
const fold = (id: string, name: string, role: NonNullable<FolderMeta['role']>): FolderMeta => ({ folder_id: id, name, role, revision: 1 });
const msg = (id: string, days: number, folders: string[]): MessageMeta => ({
  message_id: id, thread_id: `t-${id}`, received_at: ago(days), size: 2048, revision: 1, folder_ids: folders,
  flags: { seen: false, flagged: false, answered: false, draft: false },
});

/** `?signIn=1` or 2: so many mailboxes whose provider refused the sign-in; the first of them has a name of 60 characters. */
const signIn = Number(params.get('signIn') ?? '0');
const LONG_NAME = 'muhasebe.ve.tedarik.zinciri.birimi.kuzey@uzunkurumadi.example';
const width = Number(params.get('width') ?? '1280');

type Mode = 'ok' | 'offline' | 'down';
const net = { mode: (params.get('net') ?? 'ok') as Mode };
let ops = 0;
const gate = () => {
  if (net.mode === 'offline') throw new TypeError('Failed to fetch');
  if (net.mode === 'down') {
    throw new ApiError({ status: 503, code: 'unavailable' as never, message: 'unavailable', retryable: true, requestId: undefined, retryAfterSeconds: undefined });
  }
};
const op = (): Operation => ({ operation_id: `op-${++ops}`, status: 'accepted', provider_confirmed: false, revision: 1, request_id: `req-${ops}` });
const api = {
  getAccountSnapshot: async () => {
    gate();
    throw new Error('the harness seeds live mailboxes: no snapshot');
  },
  getAccountChanges: async (o: { cursor: string }): Promise<ChangePage> => (gate(), { changes: [], next_cursor: o.cursor, has_more: false }),
  createAction: async (): Promise<Operation> => (gate(), op()),
  getOperation: async (o: { operationId: string }): Promise<Operation> =>
    (gate(), { operation_id: o.operationId, status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'req-poll' }),
};

const caller = store as unknown as RuntimeStoreCaller;
const NEVER = { setInterval: () => 0, clearInterval: () => undefined };
const runtimes = ['acc-a', 'acc-b'].map((accountId) =>
  new MailRuntime({ api: api as never, store: caller, accountId, timers: NEVER, outbox: { random: () => 0.5, baseDelayMs: 50 } }));
const kick = () => Promise.all(runtimes.map((r) => r.kick()));

const bodySource: BodySource = async (_a, id) => ({ kind: 'text', content: `Fetched body of ${id}` });

async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-health' }, { persistent: false });
  await store.call('setOfflineScopeDefault', 'full');
  await store.call('upsertAccount', acct('acc-a', 'gmail', signIn > 1 ? 'auth_required' : 'connected'));
  await store.call('upsertAccount', acct('acc-b', 'outlook', signIn > 0 ? 'auth_required' : 'connected'));
  await store.call('upsertFolders', 'acc-a', [fold('a-in', 'Gelen Kutusu', 'inbox'), fold('a-ar', 'Arşiv', 'archive')]);
  await store.call('upsertFolders', 'acc-b', [fold('b-in', 'INBOX', 'inbox'), fold('b-ar', 'Archive', 'archive')]);
  await store.call('upsertMessages', 'acc-a', [msg('a1', 2, ['a-in']), msg('a2', 45, ['a-in']), msg('a3', 200, ['a-in'])]);
  await store.call('upsertMessages', 'acc-b', [msg('b1', 1, ['b-in'])]);
  for (const [id, sender, subject] of [
    ['a1', 'Ayşe Yılmaz <ayse@ornek.com.tr>', 'Fatura: son ödeme çarşamba'],
    ['a2', 'Mehmet Öztürk <mehmet@ornek.com.tr>', 'Toplantı notları'],
    ['a3', 'Can Demir <can@example.org>', 'Eski yazışma'],
    ['b1', 'Tanaka 田中 <tanaka@example.jp>', '東京オフィスの件'],
  ]) await store.call('putEnvelope', id as string, { sender: sender as string, subject: subject as string, snippet: '' });
  for (const id of ['a1', 'a2', 'a3']) await store.call('putBody', id, { kind: 'text', text: `Cached body of ${id}` }, new Date().toISOString());
  for (const a of ['acc-a', 'acc-b']) await store.call('setCursor', a, 'c-1', new Date().toISOString());
  await kick();
}

const seeded = seed();
Object.assign(globalThis, {
  __towhomE2E: {
    seeded,
    setNetwork: (mode: Mode) => void (net.mode = mode),
    kick: () => kick().then(() => undefined),
    degrade: async () => {
      await store.call('upsertAccount', acct('acc-b', 'outlook', 'degraded', 2));
      await kick();
    },
    actions: async () => (await store.call('listActions')).map((a) => [a.kind, a.accountId, a.state]),
    body: async (id: string) => (await store.call('getBody', id))?.text ?? null,
  },
});

const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, { theme: 'light', contrast: 'standard', density: 'comfortable', motion: 'reduced', textScale: Number(params.get('textScale') ?? '1') });
document.documentElement.lang = locale;

/** What the surface reports (never asks for persistence: that prompt belongs to the app's first run). */
async function storage(): Promise<StorageStatus> {
  const s = (navigator as { storage?: StorageManager }).storage;
  const persisted = (await s?.persisted?.().catch(() => false)) ?? false;
  const est = await s?.estimate?.().catch(() => undefined);
  return { persisted, ...(est?.quota === undefined ? {} : { quota: est.quota }), ...(est?.usage === undefined ? {} : { usage: est.usage }) };
}

const ADDRESSES = new Map([['acc-a', 'deniz@ornek.com.tr'], ['acc-b', LONG_NAME]]);

function Harness() {
  const [ready, setReady] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let live = true;
    void seeded.then(() => live && setReady(true));
    const offs = runtimes.map((r) => r.subscribe(() => r.status !== 'running' && setRefresh((n) => n + 1)));
    return () => {
      live = false;
      offs.forEach((off) => off());
    };
  }, []);
  const actions = useMemo(() => ({ onQueued: () => void kick(), noticeMs: 0, markReadDelayMs: 3_600_000 }), []);
  const health = useMemo(() => ({ runtimes, storage }), []);
  return (
    <main id="app-root" data-seeded={ready}>
      <I18nProvider locale={locale}>
        {ready ? <MailWorkspace classification store={store} bodySource={bodySource} actions={actions} health={health} refreshKey={refresh} width={width}
          {...(signIn > 0 ? { addresses: ADDRESSES, onSettings: () => undefined } : {})} /> : null}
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
