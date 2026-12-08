// SPDX-License-Identifier: AGPL-3.0-only
// G-01 spike entry: renders one screen and publishes a machine-readable report that every shell's
// launch/test script reads (DOM for browser/Electron, console → logcat for Capacitor Android).
// P1.02: the screen also holds a 100k-row windowed inbox list; once it is painted the page logs
// G01_START (list-ready time) and then runs the scroll benchmark, logging G01_SCROLL.
// P1.03: after the scroll benchmark the page probes storage (OPFS in a Worker), logging G01_STORAGE.
// P1.04: last, the G-02 local store (SQLite WASM + FTS5 on OPFS in a Worker) runs, logging G02_STORE.
//   URL flags (browser engine runs, scripts/g02-engines.mjs): ?g02=only skips the scroll and OPFS probe,
//   &wipe=1 wipes the store first (simulated eviction), &report=1 POSTs the store report to /g02-report.
// P1.06: ?g03=only runs only the G-03 reader spike (src/reader/), logging G03_READER; &report=1 POSTs it to
//   /g03-report; &beacon=<http origin> names the server that records escape-probe requests (default: this origin).
// P1.07: ?g04=only runs only the G-04 composer bake-off (src/composer/), logging G04_COMPOSER; &report=1 POSTs it to
//   /g04-report; &beacon= as for G-03. ?g04=cdp only installs window.__g04cdp for the CDP driver (trusted keys, IME).
import { StrictMode, createRef, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { detectSurface } from './surface';
import { InboxList } from './InboxList';
import { makeRows } from './rows';
import { runScrollBench, type ScrollReport } from './bench';
import { probeStorage, type StorageReport } from './storage';
import { probeStore, type StoreReport } from './store/probeStore';
import type { ReaderReport } from './reader/probeReader';
import type { ComposerReport } from './composer/probeComposer';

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
  /** Epoch ms of the page's navigation start (performance.timeOrigin): splits launch time into
   *  native shell + web view spin-up (launch → timeOrigin) and page work (listReadyMs). */
  timeOriginMs: number;
}

declare global {
  interface Window {
    __g01?: {
      start?: StartReport;
      scroll?: ScrollReport;
      scrollError?: string;
      storage?: StorageReport;
      storageError?: string;
      store?: StoreReport;
      storeError?: string;
      reader?: ReaderReport;
      readerError?: string;
      composer?: ComposerReport;
      composerError?: string;
    };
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

const params = new URLSearchParams(window.location.search);
const storeOnly = params.get('g02') === 'only';
const readerOnly = params.get('g03') === 'only';
const composerMode = params.get('g04');

function runComposerSpike(): Promise<void> {
  if (composerMode === 'cdp') {
    return import('./composer/probeComposer').then((m) => m.installCdpApi());
  }
  return import('./composer/probeComposer')
    .then((m) => m.runComposer({ beaconBase: params.get('beacon') ?? window.location.origin }))
    .then((r) => {
      results.composer = r;
      console.log('G04_COMPOSER ' + JSON.stringify(r));
    })
    .catch((e: unknown) => {
      results.composerError = String(e);
      console.log('G04_COMPOSER ' + JSON.stringify({ error: String(e) }));
    })
    .then(() => {
      document.documentElement.dataset.g04 = results.composer ? 'done' : 'fail';
      if (params.get('report') !== '1') return;
      return fetch('./g04-report', { method: 'POST', body: JSON.stringify(results.composer ?? { error: results.composerError }) })
        .then(() => undefined, () => undefined);
    });
}

function runReaderSpike(): Promise<void> {
  return import('./reader/probeReader')
    .then((m) => m.runReader({ beaconBase: params.get('beacon') ?? window.location.origin }))
    .then((r) => {
      results.reader = r;
      console.log('G03_READER ' + JSON.stringify(r));
    })
    .catch((e: unknown) => {
      results.readerError = String(e);
      console.log('G03_READER ' + JSON.stringify({ error: String(e) }));
    })
    .then(() => {
      document.documentElement.dataset.g03 = results.reader ? 'done' : 'fail';
      if (params.get('report') !== '1') return;
      return fetch('./g03-report', { method: 'POST', body: JSON.stringify(results.reader ?? { error: results.readerError }) })
        .then(() => undefined, () => undefined);
    });
}

function runStore(): Promise<void> {
  return probeStore(report.surface, { wipe: params.get('wipe') === '1' })
    .then((st) => {
      results.store = st;
      document.documentElement.dataset.g02Store = st.worker.ok ? 'ok' : 'fail';
      console.log('G02_STORE ' + JSON.stringify(st));
    })
    .catch((e: unknown) => {
      results.storeError = String(e);
      console.log('G02_STORE ' + JSON.stringify({ error: String(e) }));
    })
    .then(() => {
      if (params.get('report') !== '1') return;
      return fetch('./g02-report', { method: 'POST', body: JSON.stringify({ store: results.store ?? null, storeError: results.storeError ?? null }) })
        .then(() => undefined, () => undefined);
    });
}

// List ready = the frame after the first rows were committed has been produced.
requestAnimationFrame(() => {
  setTimeout(() => {
    results.start = {
      listReadyMs: Math.round(performance.now()),
      corpusMs,
      wallClockMs: Date.now(),
      timeOriginMs: Math.round(performance.timeOrigin),
    };
    console.log('G01_START ' + JSON.stringify(results.start));
    if (storeOnly) {
      void runStore();
      return;
    }
    if (readerOnly) {
      void runReaderSpike();
      return;
    }
    if (composerMode === 'only' || composerMode === 'cdp') {
      void runComposerSpike();
      return;
    }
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
        })
        // Storage runs after the scroll so it never disturbs the frame measurement.
        .then(() => probeStorage())
        .then((st) => {
          results.storage = st;
          document.documentElement.dataset.g01Storage = st.worker?.roundTrip === true ? 'ok' : 'fail';
          console.log('G01_STORAGE ' + JSON.stringify(st));
        })
        .catch((e: unknown) => {
          results.storageError = String(e);
          console.log('G01_STORAGE ' + JSON.stringify({ error: String(e) }));
        })
        .then(() => runStore());
    }, 500);
  }, 0);
});
