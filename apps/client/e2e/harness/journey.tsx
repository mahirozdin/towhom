// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the read → compose → send half of the six-surface journey (P12.09, E01). The shipped app does not
// open a mail session after onboarding yet (AppShell gets `session={null}`, TODO P8.33 / P12.13), so this page mounts
// the real mail screen on the parts that session would use: the store Worker (in-memory profile), the backend-only
// network layer (I-03), the mail runtime (change feed + outbox + queued sends) and the production body source over the
// backend's stream grants (src/sync/streams.ts). Only the session bootstrap is scaffolding: a fixed account and
// organization and a short run interval. The spec serves /v1/* from the fake provider through request routing
// (e2e/fake-backend.ts) and reads what the surface's adapter reports (`capabilities`, for the capability matrix).
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MailScreen } from '../../src/features/mail/MailScreen';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import { buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import { platform } from '../../src/platform';
import { UNDO_SEND_SETTING } from '../../src/composer/undoSend';
import { startLocalStoreWorker } from '../../src/store/client';
import { backend } from '../../src/sync/network';
import { MailRuntime, type RuntimeStatus, type RuntimeStoreCaller } from '../../src/sync/runtime';
import { createBodySource } from '../../src/sync/streams';

export const JOURNEY_ACCOUNT = 'acc-journey';

const store = startLocalStoreWorker();
const opened = store.open({ instanceId: globalThis.location.origin, organizationId: 'org-journey' }, { persistent: false })
  .then(() => store.call('setSetting', UNDO_SEND_SETTING, 5)); // the shortest undo delay
let bump: () => void = () => undefined;
const runtime = new MailRuntime({
  api: backend().client,
  store: store as unknown as RuntimeStoreCaller,
  accountId: JOURNEY_ACCOUNT,
  intervalMs: 250,
  connectivity: globalThis as unknown as Window,
  onChange: () => bump(),
});
const bodySource = createBodySource(backend().client);

Object.assign(globalThis, {
  __towhomE2E: {
    opened,
    drafts: () => store.call('listDrafts', JOURNEY_ACCOUNT),
    capabilities: () => ({ ...platform().capabilities }),
  },
});

function Harness() {
  const [refreshKey, setRefreshKey] = useState(0);
  const [inbox, setInbox] = useState<string | null>(null);
  const [status, setStatus] = useState<RuntimeStatus>('idle');
  useEffect(() => {
    let live = true;
    const findInbox = async () => {
      const folders = await store.call('listFolders', JOURNEY_ACCOUNT);
      const id = folders.find((f) => f.role === 'inbox')?.folderId ?? null;
      if (live) setInbox(id);
    };
    bump = () => {
      setRefreshKey((n) => n + 1);
      setStatus(runtime.status);
      void findInbox();
    };
    void opened.then(async () => {
      await findInbox();
      await runtime.start();
      if (live) bump();
    });
    const tick = setInterval(() => live && setStatus(runtime.status), 100);
    return () => {
      live = false;
      clearInterval(tick);
      runtime.stop();
    };
  }, []);
  return (
    <main id="app-root" data-runtime={status} data-inbox-folder={inbox ?? ''}>
      <I18nProvider locale="en">
        {inbox ? <MailScreen store={store} accountId={JOURNEY_ACCOUNT} folderId={inbox} bodySource={bodySource} refreshKey={refreshKey} /> : null}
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
