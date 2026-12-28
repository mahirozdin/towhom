// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the offline round trip (P6.10, E04). It mounts the real mail screen on a signed-in session made of
// the real parts — the store Worker on OPFS with the surface's key store, the backend-only network layer (I-03) and
// the mail runtime (outbox + change feed) — because the sign-in endpoints that create a real session are TODO P6.11.
// Only the session bootstrap is test scaffolding: a fixed account and organization, a short run interval and outbox
// backoff. The spec
// serves /v1/* from a fake provider through the browser's request routing (e2e/fake-backend.ts).
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MailScreen } from '../../src/features/mail/MailScreen';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import { buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import { UNDO_SEND_SETTING } from '../../src/composer/undoSend';
import { startLocalStoreWorker } from '../../src/store/client';
import { unavailableBodySource } from '../../src/store/mailbox';
import { backend } from '../../src/sync/network';
import { MailRuntime, type RuntimeStatus, type RuntimeStoreCaller } from '../../src/sync/runtime';

export const E2E_ACCOUNT = 'acc-e2e';
const ORG = 'org-e2e';

const store = startLocalStoreWorker();
const opened = store.open({ instanceId: globalThis.location.origin, organizationId: ORG }, { persistent: true })
  .then(() => store.call('setSetting', UNDO_SEND_SETTING, 5)); // the shortest undo delay
let bump: () => void = () => undefined;
const runtime = new MailRuntime({
  api: backend().client,
  store: store as unknown as RuntimeStoreCaller,
  accountId: E2E_ACCOUNT,
  intervalMs: 250,
  // The backoff is compressed ~300× for the test; the send budget is raised with it, so an outage of a few seconds
  // here stands for the minutes the default budget (8 sends from 1 s to 5 min) covers and never rolls the archive back.
  outbox: { baseDelayMs: 200, maxDelayMs: 1000, maxAttempts: 10_000 },
  connectivity: globalThis as unknown as Window,
  onChange: () => bump(),
});

// What the spec reads besides the DOM: the local outbox and drafts after a restart.
Object.assign(globalThis, {
  __towhomE2E: {
    opened,
    actions: () => store.call('listActions', E2E_ACCOUNT),
    drafts: () => store.call('listDrafts', E2E_ACCOUNT),
    status: () => runtime.status,
  },
});

function Harness() {
  const [refreshKey, setRefreshKey] = useState(0);
  const [inbox, setInbox] = useState<string | null>(null);
  const [status, setStatus] = useState<RuntimeStatus>('idle');
  useEffect(() => {
    let live = true;
    const findInbox = async () => {
      const folders = await store.call('listFolders', E2E_ACCOUNT);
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
        {inbox ? (
          <MailScreen store={store} accountId={E2E_ACCOUNT} folderId={inbox} bodySource={unavailableBodySource}
            refreshKey={refreshKey} onArchive={(m) => runtime.archive([m.messageId])} />
        ) : null}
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
