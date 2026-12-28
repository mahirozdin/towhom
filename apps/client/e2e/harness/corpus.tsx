// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the reader corpus gate (P11.05, ADR-0003): the real ReaderFrame (client sanitizer, sandboxed srcdoc
// frame, reader CSP, host click handler) on the golden corpus and the escape probes of tests/html-corpus/.
//   ?case=<id>&beacon=<origin>   one corpus message in a fixed 640 px box (#corpus-case), for the structure check and
//                                the screenshot; raw remote references point at the run's beacon server
//   ?probes=1&beacon=<origin>    every escape probe through the reader ("full" layer), one frame each
// `__corpusSignal(layer, id)` records a probe whose script reached this page. Opening a clicked link is recorded
// instead of handing it to the system browser (the adapter's openExternalLink is the path under test, not its effect).
import { StrictMode, useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ReaderFrame, type ReaderBody } from '../../src/reader/ReaderFrame';
import type { Sanitized } from '../../src/reader/sanitize';
import { buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import { installPlatform, platform } from '../../src/platform';
import type { PlatformAdapter } from '../../src/platform/adapter';
import { CORPUS, withBeacons } from '../../../../tests/html-corpus/corpus';
import { PROBES, probeHtml } from '../../../../tests/html-corpus/probes';

export interface CaseReport {
  id: string;
  mode: Sanitized['mode'];
  reason: Sanitized['reason'];
  counts: Sanitized['counts'];
  images: number;
  links: number;
  tags: Record<string, number>;
  rtl: boolean;
  text: string;
  height: number;
}

const params = new URLSearchParams(globalThis.location.search);
const beacon = params.get('beacon') ?? 'http://127.0.0.1:9';
const signals: string[] = [];
const opened: string[] = [];
const base = platform();
installPlatform(Object.assign(Object.create(base) as PlatformAdapter, {
  openExternalLink: async (url: string) => {
    opened.push(url);
  },
}));
const reports: Record<string, CaseReport> = {};
Object.assign(globalThis, {
  __corpusSignal: (layer: string, id: string) => signals.push(`${layer}/${id}`),
  __corpusE2E: { signals, opened, reports },
});

const TAGS = ['style', 'table', 'pre', 'b', 'blockquote', 'meta', 'form', 'input', 'button', 'a', 'div', 'p'];

function report(id: string, frame: HTMLIFrameElement | null, s: Sanitized): CaseReport {
  const doc = frame?.contentDocument;
  const body = doc?.body;
  const tags: Record<string, number> = {};
  for (const t of TAGS) tags[t] = body ? body.getElementsByTagName(t).length : -1;
  const win = doc?.defaultView;
  const rtl = !!body && !!win && Array.from(body.querySelectorAll('*')).some((el) => win.getComputedStyle(el).direction === 'rtl');
  return {
    id, mode: s.mode, reason: s.reason, counts: { ...s.counts },
    images: body ? body.getElementsByTagName('img').length : -1,
    links: body ? body.querySelectorAll('a[href]').length : -1,
    tags, rtl,
    text: (body?.textContent ?? '').slice(0, 4000),
    height: doc?.documentElement.scrollHeight ?? 0,
  };
}

function CorpusCase({ id }: { id: string }) {
  const msg = CORPUS.find((c) => c.id === id);
  const [body] = useState<ReaderBody | null>(() => msg
    ? { kind: msg.kind, content: withBeacons(msg.body(), beacon, msg.id), ...(msg.inline ? { inline: msg.inline } : {}) }
    : null);
  const [ready, setReady] = useState(false);
  const onSanitized = useCallback((s: Sanitized) => {
    reports[id] = report(id, document.querySelector<HTMLIFrameElement>('#corpus-case iframe'), s);
    setReady(true);
  }, [id]);
  if (!body) return <p id="corpus-error">unknown case {id}</p>;
  // The frame stands on a text line of the page, so the app's own type size would change the height of the screenshot.
  // It is fixed here: these images judge the message in the frame, not the app around it (P22.01).
  return (
    <div id="corpus-case" data-case={id} data-ready={ready} style={{ width: 640, maxHeight: 960, overflow: 'hidden', fontSize: '0.9375rem', lineHeight: 1.5 }}>
      <ReaderFrame body={body} title={`corpus ${id}`} onSanitized={onSanitized} />
    </div>
  );
}

const PROBE_BODIES: { id: string; body: ReaderBody }[] =
  PROBES.map((p) => ({ id: p.id, body: { kind: 'html', content: probeHtml(p, 'full', beacon) } }));

function Probes() {
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const done = (id: string) => setLoaded((s) => (s.has(id) ? s : new Set(s).add(id)));
  return (
    <div id="corpus-probes" data-ready={loaded.size === PROBE_BODIES.length}>
      {PROBE_BODIES.map(({ id, body }) => (
        <section key={id} data-probe={id}>
          <ReaderFrame body={body} title={`probe ${id}`} onSanitized={() => done(id)} />
        </section>
      ))}
    </div>
  );
}

// the app's stylesheet (design tokens + layout: the reader frame spans its column), as the app mounts it
const tokenStyle = document.createElement('style');
// The images were taken when a frame was never lower than a browser's own 150 px; the app gives a short mail less (P22.31).
tokenStyle.textContent = `${buildStylesheet()}${buildLayoutStylesheet()}#corpus-case > iframe { min-block-size: 150px; }`;
document.head.append(tokenStyle);
const container = document.getElementById('root');
if (!container) throw new Error('#root element missing');
const caseId = params.get('case');
createRoot(container).render(
  <StrictMode>
    {caseId ? <CorpusCase id={caseId} /> : <Probes />}
  </StrictMode>,
);
