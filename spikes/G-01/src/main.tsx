// SPDX-License-Identifier: AGPL-3.0-only
// G-01 spike entry: renders one screen and publishes a machine-readable report that every shell's
// launch/test script reads (DOM for browser/Electron, console → logcat for Capacitor Android).
// P1.02: the screen also holds a 100k-row windowed inbox list; once it is painted the page logs
// G01_START (list-ready time) and then runs the scroll benchmark, logging G01_SCROLL.
import { StrictMode, createRef, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { detectSurface } from './surface';
import { InboxList } from './InboxList';
import { makeRows } from './rows';
import { runScrollBench, type ScrollReport } from './bench';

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

export interface StartReport {
  /** performance.now() when the first list rows are painted (ms since the page's navigation start). */
  listReadyMs: number;
  /** Time spent generating the in-memory 100k-row corpus. */
  corpusMs: number;
  wallClockMs: number;
}

declare global {
  interface Window {
    __g01?: { start?: StartReport; scroll?: ScrollReport; scrollError?: string };
  }
}

const t0 = performance.now();
const rows = makeRows();
const corpusMs = Math.round(performance.now() - t0);
const results: NonNullable<Window['__g01']> = (window.__g01 = {});

function App({ report, listRef }: { report: SpikeReport; listRef: RefObject<HTMLDivElement | null> }) {
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', height: '100vh', display: 'flex', flexDirection: 'column' }}>
      <header style={{ padding: '8px 16px', borderBottom: '1px solid #ccc' }}>
        <strong>ToWhom G-01</strong> · Surface: <strong id="surface">{report.surface}</strong> · Build:{' '}
        <code id="build-id">{report.buildId}</code>
        <details>
          <summary>Report</summary>
          <pre id="report" style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>
            {JSON.stringify(report, null, 2)}
          </pre>
        </details>
      </header>
      <InboxList ref={listRef} rows={rows} />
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

const listRef = createRef<HTMLDivElement>();
const ListApp = () => <App report={report} listRef={listRef} />;

const root = createRoot(document.getElementById('root')!);
flushSync(() => root.render(<StrictMode><ListApp /></StrictMode>));
report.firstRenderMs = Math.round(performance.now());
flushSync(() => root.render(<StrictMode><ListApp /></StrictMode>));
document.documentElement.dataset.g01 = 'ready';
console.log('G01_REPORT ' + JSON.stringify(report));

// List ready = the frame after the first rows were committed has been produced.
requestAnimationFrame(() => {
  setTimeout(() => {
    results.start = { listReadyMs: Math.round(performance.now()), corpusMs, wallClockMs: Date.now() };
    console.log('G01_START ' + JSON.stringify(results.start));
    const scroller = listRef.current;
    if (!scroller) {
      results.scrollError = 'list element missing';
      return;
    }
    setTimeout(() => {
      runScrollBench(scroller, rows.length)
        .then((r) => {
          results.scroll = r;
          document.documentElement.dataset.g01Scroll = 'done';
          console.log('G01_SCROLL ' + JSON.stringify(r));
        })
        .catch((e: unknown) => {
          results.scrollError = String(e);
        });
    }, 500);
  }, 0);
});
