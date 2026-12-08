// SPDX-License-Identifier: AGPL-3.0-only
// G-03 (P1.06) reader run (?g03=only): renders the golden corpus through the full reader pipeline, the escape
// probes in four layers, and the sanitizer fuzz smoke; returns one report (scored by scripts/g03-engines.mjs).
//   full      — DOMPurify pass + sandboxed iframe (no allow-scripts) + CSP + host click handler (the reader design)
//   frame     — raw HTML in the sandboxed iframe + CSP + click handler (what the frame alone stops)
//   sanitizer — DOMPurify pass in an unsandboxed iframe without CSP (what the sanitizer alone stops)
//   control   — raw HTML, no protection (proves each probe is live on this engine)
import { CORPUS } from './corpus.ts';
import { PROBES, type Layer } from './probes.ts';
import { FUZZ_CASES, FUZZ_SEED, READER_CSP, READER_SANDBOX, classifyLinkUrl, fnv1a, fuzzCase, materialize } from './policy.ts';
import { DOMPURIFY_VERSION, auditSanitized, sanitizeMail, type Counts } from './sanitize.ts';

const FRAME_WIDTH = 640;
const OPEN_REPEATS = 3;
const RETIME_MS = 100;

export interface CorpusResult {
  id: string; mode: string; reason: string | null; counts: Counts; images: number; links: number; tags: Record<string, number>;
  rtl: boolean; height: number; textHead: string; textHash: number; textLen: number; htmlHash: number; bytes: number;
  sanitizeMs: number; renderMs: number;
}
export interface ReaderReport {
  spike: 'G-03'; userAgent: string; dompurify: string; csp: string; sandbox: string;
  corpus: CorpusResult[];
  probes: { count: number; signals: Array<{ layer: string; id: string }>; opened: Array<{ layer: string; id: string; href: string }>; refused: number };
  fuzz: { seed: number; cases: number; violations: Array<{ i: number; kind: string; detail: string }>; families: string[]; maxMs: number; firstMaxMs: number; retimed: number; totalMs: number; idempotent: number; simplified: number; slowest: Array<{ i: number; ms: number; bytes: number; mode: string; families: string }> };
  totalMs: number;
}

declare global { interface Window { __g03sig?: (layer: string, id: string) => void } }

/** Reader document: CSP first, then the sanitized body. */
export function frameDoc(body: string, csp: boolean): string {
  return '<!doctype html><html><head><meta charset="utf-8">'
    + (csp ? `<meta http-equiv="Content-Security-Policy" content="${READER_CSP}">` : '')
    + '<meta name="referrer" content="no-referrer"><style>html,body{margin:0}body{padding:8px;overflow-wrap:anywhere;font-family:system-ui,sans-serif}img{max-width:100%;height:auto}</style>'
    + `</head><body>${body}</body></html>`;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeHost(): HTMLElement {
  const host = document.createElement('div');
  host.id = 'g03-host';
  host.style.cssText = `position:fixed;inset:0;overflow:auto;background:#fff;z-index:10;width:${FRAME_WIDTH + 20}px`;
  document.body.appendChild(host);
  return host;
}

interface Rendered { frame: HTMLIFrameElement; doc: Document | null; ms: number; height: number }
async function render(host: HTMLElement, html: string, o: { sandbox: boolean; intercept?: (href: string) => void }): Promise<Rendered> {
  const f = document.createElement('iframe');
  if (o.sandbox) f.setAttribute('sandbox', READER_SANDBOX);
  f.setAttribute('referrerpolicy', 'no-referrer');
  f.style.cssText = `display:block;width:${FRAME_WIDTH}px;height:120px;border:1px solid #ccc;margin:4px 0`;
  f.srcdoc = html;
  const t0 = performance.now();
  const loaded = new Promise<void>((res) => { f.addEventListener('load', () => res(), { once: true }); setTimeout(res, 5000); });
  host.appendChild(f);
  await loaded;
  let doc: Document | null = null;
  try { doc = f.contentDocument; } catch { doc = null; }
  const height = doc?.documentElement?.scrollHeight ?? 0; // forces layout
  const ms = performance.now() - t0;
  if (doc && o.intercept) {
    const intercept = o.intercept;
    doc.addEventListener('click', (e) => {
      const a = (e.target as Element | null)?.closest?.('a[href], area[href]');
      if (!a) return;
      const href = a.getAttribute('href') ?? '';
      if (classifyLinkUrl(href) === 'fragment') return; // in-document scroll
      e.preventDefault();
      intercept(href);
    }, true);
    doc.addEventListener('submit', (e) => e.preventDefault(), true);
  }
  if (height) f.style.height = `${Math.min(height, 2000)}px`;
  return { frame: f, doc, ms, height };
}

function visibleText(body: HTMLElement): string {
  const out: string[] = [];
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const p = n.parentElement?.localName;
    if (p !== 'style' && p !== 'script') out.push(n.nodeValue ?? '');
  }
  // Joined without separators: engines split long text nodes differently (WebKit at 64 Ki characters).
  return out.join('').replace(/\s+/g, ' ').trim();
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function runCorpus(host: HTMLElement, base: string): Promise<CorpusResult[]> {
  const out: CorpusResult[] = [];
  for (const c of CORPUS) {
    const raw = materialize(c.body(), { base, layer: 'corpus', id: c.id });
    // Timings: median of OPEN_REPEATS opens (sanitize + frame load + layout); the snapshot comes from the last one.
    const sMs: number[] = [], rMs: number[] = [];
    let s = sanitizeMail(raw, { kind: c.kind, inline: c.inline });
    let r: Rendered | null = null;
    for (let k = 0; k < OPEN_REPEATS; k++) {
      if (r) r.frame.remove();
      const t0 = performance.now();
      s = sanitizeMail(raw, { kind: c.kind, inline: c.inline });
      sMs.push(performance.now() - t0);
      r = await render(host, frameDoc(s.html, true), { sandbox: true, intercept: () => {} });
      rMs.push(r.ms);
    }
    r = r!;
    const body = r.doc?.body ?? null;
    const tags: Record<string, number> = {};
    let rtl = false;
    if (body) {
      for (const el of Array.from(body.querySelectorAll('*'))) {
        tags[el.localName] = (tags[el.localName] ?? 0) + 1;
        if (!rtl && r.doc!.defaultView?.getComputedStyle(el).direction === 'rtl') rtl = true;
      }
    }
    const text = body ? visibleText(body) : '';
    out.push({
      id: c.id, mode: s.mode, reason: s.reason, counts: s.counts,
      images: body?.querySelectorAll('img').length ?? 0, links: body?.querySelectorAll('a[href]').length ?? 0, tags, rtl,
      height: r.height, textHead: text.slice(0, 8000), textHash: fnv1a(text), textLen: text.length, htmlHash: fnv1a(s.html), bytes: s.bytes,
      sanitizeMs: r1(median(sMs)), renderMs: r1(median(rMs)),
    });
  }
  return out;
}

async function runProbes(host: HTMLElement, base: string) {
  const signals: Array<{ layer: string; id: string }> = [];
  const opened: Array<{ layer: string; id: string; href: string }> = [];
  let refused = 0;
  window.__g03sig = (layer, id) => { signals.push({ layer: String(layer), id: String(id) }); };
  const layers: Layer[] = ['full', 'frame', 'sanitizer', 'control'];
  for (const layer of layers) {
    const sanitized = layer === 'full' || layer === 'sanitizer';
    const guarded = layer === 'full' || layer === 'frame';
    for (const p of PROBES) {
      const raw = materialize(p.html, { base, layer, id: p.id });
      const body = sanitized ? sanitizeMail(raw).html : raw;
      const r = await render(host, frameDoc(body, guarded), {
        sandbox: guarded,
        intercept: guarded ? (href) => { if (classifyLinkUrl(href) === 'blocked') refused++; else opened.push({ layer, id: p.id, href }); } : undefined,
      });
      if (p.click && r.doc) {
        for (const el of Array.from(r.doc.querySelectorAll<HTMLElement>('a, button, input[type=submit]'))) {
          const href = el.getAttribute('href');
          // Without the reader's click handler, following a plain web/mail link is ordinary navigation, not an escape.
          if (!guarded && href !== null && classifyLinkUrl(href) !== 'blocked') continue;
          try { el.click(); } catch { /* detached by navigation */ }
        }
      }
    }
    await wait(800);
  }
  await wait(1200);
  delete window.__g03sig;
  return { count: PROBES.length, signals, opened, refused };
}

function runFuzz() {
  const violations: Array<{ i: number; kind: string; detail: string }> = [];
  const families = new Set<string>();
  let maxMs = 0, firstMaxMs = 0, retimed = 0, idempotent = 0, simplified = 0;
  const slowest: Array<{ i: number; ms: number; bytes: number; mode: string; families: string }> = [];
  const t0 = performance.now();
  for (let i = 0; i < FUZZ_CASES; i++) {
    const c = fuzzCase(FUZZ_SEED, i);
    c.families.forEach((f) => families.add(f));
    const s0 = performance.now();
    const s = sanitizeMail(c.html);
    const v = auditSanitized(s.html);
    let ms = performance.now() - s0;
    if (ms > firstMaxMs) firstMaxMs = ms;
    // A case over RETIME_MS is timed once more and the faster run counts: single slow runs of tiny inputs were GC or
    // host-load pauses (seen on a loaded host), while input-driven cost (the ~10 s deep-nesting case) repeats.
    if (ms > RETIME_MS) {
      retimed++;
      const s1 = performance.now();
      auditSanitized(sanitizeMail(c.html).html);
      ms = Math.min(ms, performance.now() - s1);
    }
    if (ms > maxMs) maxMs = ms;
    slowest.push({ i, ms: r1(ms), bytes: s.bytes, mode: s.mode, families: c.families.join(',') });
    slowest.sort((a, b) => b.ms - a.ms);
    slowest.length = Math.min(slowest.length, 5);
    if (s.mode === 'simplified') simplified++;
    for (const kind of v) if (violations.length < 50) violations.push({ i, kind, detail: s.html.slice(0, 160) });
    if (s.mode === 'full' && sanitizeMail(s.html).html === s.html) idempotent++;
  }
  return { seed: FUZZ_SEED, cases: FUZZ_CASES, violations, families: [...families].sort(), maxMs: r1(maxMs), firstMaxMs: r1(firstMaxMs), retimed, totalMs: Math.round(performance.now() - t0), idempotent, simplified, slowest };
}

export async function runReader(opts: { beaconBase: string }): Promise<ReaderReport> {
  const t0 = performance.now();
  const host = makeHost();
  const corpus = await runCorpus(host, opts.beaconBase);
  const fuzz = runFuzz();
  const probes = await runProbes(host, opts.beaconBase);
  return {
    spike: 'G-03', userAgent: navigator.userAgent, dompurify: DOMPURIFY_VERSION, csp: READER_CSP, sandbox: READER_SANDBOX,
    corpus, probes, fuzz, totalMs: Math.round(performance.now() - t0),
  };
}
