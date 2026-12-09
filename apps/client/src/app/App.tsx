// SPDX-License-Identifier: AGPL-3.0-only
// Application root. Screens, the query/state layer and localization arrive in later tasks
// (P4.08 i18n, P4.09 design tokens); no user-facing string lives here until then (I-14).
// P4.05: the start page checks the backend once and exposes the result as data-backend (verify:smoke).
// P6.03: through the backend-only network layer (src/sync/network.ts, I-03).
import { useEffect, useState } from 'react';
import { backend as backendConnection } from '../sync/network';
import { type BackendStatus, checkBackend } from './backendStatus';

export function App() {
  const [backend, setBackend] = useState<BackendStatus>('checking');
  useEffect(() => {
    const ctrl = new AbortController();
    void checkBackend(backendConnection().client, ctrl.signal).then((s) => {
      if (!ctrl.signal.aborted) setBackend(s);
    });
    return () => ctrl.abort();
  }, []);
  return <main id="app-root" data-backend={backend} />;
}
