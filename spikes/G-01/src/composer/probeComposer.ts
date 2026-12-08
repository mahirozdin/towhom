// SPDX-License-Identifier: AGPL-3.0-only
// G-04 (P1.07) composer bake-off run (?g04=only): every scenario against both candidates through one adapter
// interface, scored by scripts/g04-engines.mjs. In-page input is the browser's own editing path
// (document.execCommand('insertText') and dispatched paste events); trusted keystrokes and IME composition are
// driven from outside over CDP on Chromium (?g04=cdp, window.__g04cdp, scripts/g04-engines.mjs).
//   paste   — 6 payloads + a large thread paste, raw (editor defaults) and hygiene (composer paste policy):
//             outgoing HTML and live DOM audited, content markers checked, handler signals and beacons recorded
//   rtl     — computed direction per paragraph, dir in outgoing HTML, an Arabic paragraph typed into an LTR draft
//   cid     — a cid: image shown from its inline part, sent as cid:, kept through typing + undo
//   typing  — input → next paint latency per character: blank reply, quoted history outside the editor (the ADR
//             design, expanded on the page), quoted history inside the editable document (stress)
import { auditHtml, type Audit } from './hygiene.ts';
import type { ComposerHandle, Mount } from './adapter.ts';
import {
  CID, CID_DOC, LARGE_PASTE, LIBS, PASTES, PASTE_GUARD_MS, PNG_1X1, RTL_DOC, RTL_TYPED, SCENARIOS, THREAD, TYPED,
  latencyStats, makeQuotedThread, type LatencyStats, type Lib, type PastePayload, type Scenario,
} from './policy.ts';

export interface PasteResult {
  id: string; mode: 'raw' | 'hygiene'; ms: number; missing: string[]; formatMissing: string[]; exported: Audit; live: Audit; inlineParts: number; sample: string; error?: string;
}
export interface RtlResult { computed: string[]; exportedDirs: Array<string | null>; typedDir: string | null; typedOk: boolean; typedHtml: string; error?: string }
export interface CidResult { shown: boolean; exportedCid: boolean; exportedData: boolean; afterTypingCid: boolean; undoRemovedTyping: boolean; afterUndoCid: boolean; error?: string }
export interface TypingResult { setupMs: number; bytes: number; stats: LatencyStats; samples: number[]; typedOk: boolean; historyKept: boolean; error?: string }
export interface LibReport { lib: Lib; version: string; paste: PasteResult[]; rtl: RtlResult | null; cid: CidResult | null; typing: Partial<Record<Scenario, TypingResult>>; errors: string[] }
export interface ComposerReport {
  spike: 'G-04'; userAgent: string; thread: { bytes: number; messages: number; paragraphs: number; blockquotes: number };
  largePasteBytes: number; libs: LibReport[]; signals: string[]; totalMs: number;
}

declare global { interface Window { __g04sig?: (id: string) => void; __g04cdp?: CdpApi } }

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Resolves after the next frame was produced and the task after it ran (input → paint). */
export const paint = () => new Promise<void>((r) => requestAnimationFrame(() => { const mc = new MessageChannel(); mc.port1.onmessage = () => r(); mc.port2.postMessage(0); }));
const settle = async () => { await paint(); await wait(0); };
const r1 = (n: number) => Math.round(n * 10) / 10;
const norm = (s: string) => s.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();

export async function loadMount(lib: Lib): Promise<Mount> {
  return lib === 'tiptap' ? (await import('./tiptap.ts')).mountTiptap : (await import('./lexical.ts')).mountLexical;
}

function makeHost(): HTMLElement {
  const host = document.createElement('div');
  host.id = 'g04-host';
  host.style.cssText = 'position:fixed;inset:0;overflow:auto;background:#fff;z-index:10;padding:8px;font:15px system-ui,sans-serif';
  document.body.appendChild(host);
  return host;
}

function pasteEvent(dt: DataTransfer): Event {
  let ev: Event;
  try { ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }); } catch { ev = new Event('paste', { bubbles: true, cancelable: true }); }
  if ((ev as ClipboardEvent).clipboardData?.types?.length !== dt.types.length) Object.defineProperty(ev, 'clipboardData', { value: dt });
  return ev;
}

function materialize(s: string, lib: Lib, mode: string, id: string, beacon: string): string {
  return s.replaceAll('{{R}}', `${beacon}/g04-beacon/${lib}/${mode}/${id}`).replaceAll('{{S}}', `top.__g04sig('${lib}/${mode}/${id}')`);
}

/** Formatting expectations of a payload against the outgoing HTML: "bold:<text>" etc. for every one that fails. */
export function formatProblems(html: string, p: PastePayload): string[] {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const find = (t: string): Element | null => {
    const w = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) if ((n.textContent ?? '').includes(t)) return n.parentElement;
    return null;
  };
  const out: string[] = [];
  for (const t of p.bold ?? []) if (!find(t)?.closest('strong, b')) out.push(`bold:${t}`);
  for (const t of p.italic ?? []) if (!find(t)?.closest('em, i')) out.push(`italic:${t}`);
  for (const t of p.notBold ?? []) { const e = find(t); if (!e || e.closest('strong, b')) out.push(`notBold:${t}`); }
  return out;
}

async function runPaste(mount: Mount, lib: Lib, host: HTMLElement, p: PastePayload, mode: 'raw' | 'hygiene', beacon: string): Promise<PasteResult> {
  const inline = new Map<string, string>();
  const h = mount(host, { hygiene: mode === 'hygiene', inline });
  try {
    h.setHtml('<p>Before paste</p>');
    h.caret('end');
    await settle();
    const dt = new DataTransfer();
    if (p.html) dt.setData('text/html', materialize(p.html, lib, mode, p.id, beacon));
    dt.setData('text/plain', p.text);
    const t0 = performance.now();
    h.root.dispatchEvent(pasteEvent(dt));
    await settle();
    const ms = r1(performance.now() - t0);
    await wait(150); // let a rendered remote image or a late handler show up
    const text = norm(h.text());
    const out = h.exportHtml();
    return {
      id: p.id, mode, ms, missing: ['Before paste', ...p.markers].filter((m) => !text.includes(norm(m))), formatMissing: formatProblems(out, p),
      exported: auditHtml(out), live: auditHtml(h.root.innerHTML, { live: true }), inlineParts: inline.size,
      sample: p.id === 'large' ? out.slice(0, 160) : out.slice(0, 600),
    };
  } catch (e) {
    return { id: p.id, mode, ms: -1, missing: p.markers, formatMissing: [], exported: auditHtml(''), live: auditHtml(''), inlineParts: 0, sample: '', error: String(e) };
  } finally {
    h.destroy();
  }
}

/** Types one character through the browser's editing path and returns input → next paint (ms). */
async function typeChar(ch: string): Promise<number> {
  const t0 = performance.now();
  document.execCommand('insertText', false, ch);
  await paint();
  return performance.now() - t0;
}

async function runRtl(mount: Mount, host: HTMLElement): Promise<RtlResult> {
  const h = mount(host, { hygiene: true, inline: new Map() });
  try {
    h.setHtml(RTL_DOC);
    await settle();
    const computed = Array.from(h.root.querySelectorAll('p')).map((p) => getComputedStyle(p).direction);
    const out = new DOMParser().parseFromString(h.exportHtml(), 'text/html');
    const exportedDirs = Array.from(out.querySelectorAll('p')).map((p) => p.getAttribute('dir'));
    h.caret('end');
    h.splitBlock();
    await settle();
    for (const ch of RTL_TYPED) await typeChar(ch);
    await settle();
    const ps = Array.from(h.root.querySelectorAll('p'));
    const last = ps[ps.length - 1];
    return { computed, exportedDirs, typedDir: last ? getComputedStyle(last).direction : null, typedOk: norm(last?.textContent ?? '') === RTL_TYPED, typedHtml: (last?.outerHTML ?? '').slice(0, 200) };
  } catch (e) {
    return { computed: [], exportedDirs: [], typedDir: null, typedOk: false, typedHtml: '', error: String(e) };
  } finally {
    h.destroy();
  }
}

async function runCid(mount: Mount, host: HTMLElement): Promise<CidResult> {
  const h = mount(host, { hygiene: true, inline: new Map([[CID, PNG_1X1]]) });
  const hasCid = (html: string) => html.includes(`src="cid:${CID}"`);
  try {
    h.setHtml(CID_DOC);
    await settle();
    const img = h.root.querySelector('img');
    const shown = Boolean(img && img.getAttribute('src') === PNG_1X1 && img.complete && img.naturalWidth === 1);
    const out1 = h.exportHtml();
    h.caret('end');
    for (const ch of ' extra') await typeChar(ch);
    await settle();
    const out2 = h.exportHtml();
    await wait(50);
    h.undo();
    await settle();
    const out3 = h.exportHtml();
    return {
      shown, exportedCid: hasCid(out1), exportedData: out1.includes('data:'), afterTypingCid: hasCid(out2) && out2.includes('extra'),
      undoRemovedTyping: !out3.includes('extra'), afterUndoCid: hasCid(out3),
    };
  } catch (e) {
    return { shown: false, exportedCid: false, exportedData: false, afterTypingCid: false, undoRemovedTyping: false, afterUndoCid: false, error: String(e) };
  } finally {
    h.destroy();
  }
}

const REPLY = '<p></p><p>Thanks, see my notes below.</p><p>Ada</p>';
function scenarioHtml(s: Scenario, threadHtml: string): string {
  return s === 'quotedInside' ? REPLY + threadHtml : s === 'quotedOutside' ? REPLY : '<p></p>';
}

async function runTyping(mount: Mount, host: HTMLElement, s: Scenario, thread: { html: string; bytes: number; marker: string }): Promise<TypingResult> {
  const h = mount(host, { hygiene: true, inline: new Map() });
  let quoted: HTMLElement | null = null;
  try {
    const t0 = performance.now();
    h.setHtml(scenarioHtml(s, thread.html));
    if (s === 'quotedOutside') {
      // The ADR design: quoted history outside the editable area. Shown expanded (worst case for layout).
      quoted = document.createElement('div');
      quoted.setAttribute('aria-label', 'Quoted history');
      quoted.style.cssText = 'border-left:2px solid #ccc;padding-left:8px;color:#555';
      quoted.innerHTML = thread.html;
      host.appendChild(quoted);
    }
    await settle();
    const setupMs = r1(performance.now() - t0);
    h.caret('start');
    await settle();
    await wait(100);
    const samples: number[] = [];
    for (const ch of TYPED) { samples.push(r1(await typeChar(ch))); await wait(15); }
    await settle();
    const first = norm(h.text().split('\n')[0] ?? '');
    const out = s === 'quotedInside' ? h.exportHtml() : '';
    return {
      setupMs, bytes: s === 'blank' ? 0 : thread.bytes, stats: latencyStats(samples), samples, typedOk: first === norm(TYPED),
      historyKept: s !== 'quotedInside' || (out.includes(thread.marker) && out.includes('q0p0')),
    };
  } catch (e) {
    return { setupMs: -1, bytes: thread.bytes, stats: latencyStats([]), samples: [], typedOk: false, historyKept: false, error: String(e) };
  } finally {
    h.destroy();
    quoted?.remove();
  }
}

export async function runComposer(o: { beaconBase: string }): Promise<ComposerReport> {
  const t0 = performance.now();
  const signals: string[] = [];
  window.__g04sig = (id: string) => { signals.push(String(id)); };
  const thread = makeQuotedThread(THREAD.messages, THREAD.paragraphs);
  const big = makeQuotedThread(LARGE_PASTE.messages, LARGE_PASTE.paragraphs, 7);
  const large: PastePayload = { id: 'large', html: big.html, text: 'large', markers: ['q0p0', big.marker] };
  const host = makeHost();
  const libs: LibReport[] = [];
  for (const lib of LIBS) {
    const rep: LibReport = { lib, version: '', paste: [], rtl: null, cid: null, typing: {}, errors: [] };
    libs.push(rep);
    try {
      const mount = await loadMount(lib);
      const probe = mount(host, { hygiene: false, inline: new Map() });
      rep.version = probe.version;
      probe.destroy();
      for (const p of [...PASTES, large]) for (const mode of ['raw', 'hygiene'] as const) rep.paste.push(await runPaste(mount, lib, host, p, mode, o.beaconBase));
      rep.rtl = await runRtl(mount, host);
      rep.cid = await runCid(mount, host);
      for (const s of SCENARIOS) rep.typing[s] = await runTyping(mount, host, s, thread);
    } catch (e) {
      rep.errors.push(String(e));
    }
  }
  host.remove();
  return {
    spike: 'G-04', userAgent: navigator.userAgent,
    thread: { bytes: thread.bytes, messages: thread.messages, paragraphs: thread.paragraphs, blockquotes: thread.blockquotes },
    largePasteBytes: big.bytes, libs, signals, totalMs: Math.round(performance.now() - t0),
  };
}

// ---- CDP-driven run (?g04=cdp): the driver sends trusted keystrokes and IME composition (Input.* domain). ----
export interface CdpApi {
  prepare(lib: Lib, html: string, at: 'start' | 'end', quotedOutside: boolean): Promise<{ ok: boolean; focused: boolean; setupMs: number }>;
  text(): string;
  exportHtml(): string;
  keylog(on: boolean): number[];
  thread(): { html: string; bytes: number; marker: string };
  scenarioHtml(s: Scenario): string;
}

export function installCdpApi(): void {
  const host = makeHost();
  let h: ComposerHandle | null = null;
  let quoted: HTMLElement | null = null;
  let samples: number[] = [];
  const thread = makeQuotedThread(THREAD.messages, THREAD.paragraphs);
  const onKey = (e: KeyboardEvent) => {
    const ts = e.timeStamp;
    void paint().then(() => { samples.push(r1(performance.now() - ts)); });
  };
  window.__g04cdp = {
    async prepare(lib, html, at, quotedOutside) {
      h?.destroy();
      quoted?.remove();
      quoted = null;
      const mount = await loadMount(lib);
      const t0 = performance.now();
      h = mount(host, { hygiene: true, inline: new Map() });
      h.setHtml(html);
      if (quotedOutside) {
        quoted = document.createElement('div');
        quoted.innerHTML = thread.html;
        host.appendChild(quoted);
      }
      await settle();
      const setupMs = r1(performance.now() - t0);
      h.caret(at);
      await settle();
      await wait(100);
      return { ok: true, focused: document.activeElement === h.root, setupMs };
    },
    text: () => (h ? h.text() : ''),
    exportHtml: () => (h ? h.exportHtml() : ''),
    keylog(on) {
      if (on) { samples = []; document.addEventListener('keydown', onKey, true); return []; }
      document.removeEventListener('keydown', onKey, true);
      return samples;
    },
    thread: () => ({ html: '', bytes: thread.bytes, marker: thread.marker }),
    scenarioHtml: (s) => scenarioHtml(s, thread.html),
  };
  document.documentElement.dataset.g04 = 'cdp-ready';
}
