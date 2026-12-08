// SPDX-License-Identifier: AGPL-3.0-only
// G-01 spike entry: renders one screen and publishes a machine-readable report that every shell's
// launch/test script reads (DOM for browser/Electron, console → logcat for Capacitor Android).
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { detectSurface } from './surface';

declare const __BUILD_ID__: string;

export interface SpikeReport {
  spike: 'G-01';
  buildId: string;
  surface: string;
  origin: string;
  userAgent: string;
  firstRenderMs: number;
  nodeGlobalsVisible: boolean;
  shellVersions: Record<string, string> | null;
}

function App({ report }: { report: SpikeReport }) {
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 16 }}>
      <h1>ToWhom G-01</h1>
      <p>
        Surface: <strong id="surface">{report.surface}</strong>
      </p>
      <p>
        Build: <code id="build-id">{report.buildId}</code>
      </p>
      <pre id="report" style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>
        {JSON.stringify(report, null, 2)}
      </pre>
    </main>
  );
}

const g = globalThis as Record<string, unknown>;
const report: SpikeReport = {
  spike: 'G-01',
  buildId: __BUILD_ID__,
  surface: detectSurface(),
  origin: window.location.origin,
  userAgent: navigator.userAgent,
  firstRenderMs: 0,
  nodeGlobalsVisible: typeof g.require !== 'undefined' || typeof g.process !== 'undefined',
  shellVersions: window.towhomShell?.versions ?? null,
};

const root = createRoot(document.getElementById('root')!);
flushSync(() => root.render(<StrictMode><App report={report} /></StrictMode>));
report.firstRenderMs = Math.round(performance.now());
flushSync(() => root.render(<StrictMode><App report={report} /></StrictMode>));
document.documentElement.dataset.g01 = 'ready';
console.log('G01_REPORT ' + JSON.stringify(report));
