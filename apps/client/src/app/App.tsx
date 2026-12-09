// SPDX-License-Identifier: AGPL-3.0-only
// Application root.
// P4.05: the start page checks the backend once and exposes the result as data-backend (verify:smoke).
// P6.03: through the backend-only network layer (src/sync/network.ts, I-03).
// P6.07: mounts the app shell (sign-in until a session exists, then inbox / reader / composer).
import { useEffect, useMemo, useState } from 'react';
import { I18nProvider } from '../i18n/I18nProvider';
import { resolveLocale } from '../i18n';
import { platform } from '../platform';
import { connectToServer } from '../session/connect';
import { type KeyValueStorage, ServerAddressStore, addressText } from '../session/serverAddress';
import { beginSignIn } from '../session/signIn';
import { backend as backendConnection } from '../sync/network';
import { AppShell } from './AppShell';
import { type BackendStatus, checkBackend } from './backendStatus';

function storage(kind: 'localStorage' | 'sessionStorage'): KeyValueStorage | undefined {
  try {
    return globalThis[kind] ?? undefined;
  } catch {
    return undefined;
  }
}

export function App() {
  const [backend, setBackend] = useState<BackendStatus>('checking');
  useEffect(() => {
    const ctrl = new AbortController();
    void checkBackend(backendConnection().client, ctrl.signal).then((s) => {
      if (!ctrl.signal.aborted) setBackend(s);
    });
    return () => ctrl.abort();
  }, []);
  const addresses = useMemo(() => new ServerAddressStore(storage('localStorage')), []);
  const locale = useMemo(() => resolveLocale(globalThis.navigator?.languages ?? []), []);
  const pending = storage('sessionStorage');
  return (
    <main id="app-root" data-backend={backend}>
      <I18nProvider locale={locale}>
        <AppShell
          session={null}
          initialAddress={addressText(addresses.load())}
          connect={(input) => connectToServer(input, { store: addresses, pageOrigin: globalThis.location.origin })}
          signIn={(server) => {
            if (!pending) return;
            void beginSignIn(server, {
              pending,
              openSystemBrowser: (url) => platform().openSystemBrowser(url),
              redirectUri: platform().authRedirectUri(),
              device: { id: crypto.randomUUID(), platform: 'client' },
            });
          }}
        />
      </I18nProvider>
    </main>
  );
}
